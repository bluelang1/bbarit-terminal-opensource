//! What a guest may do with a request of his own while it waits: take it back, or have it typed
//! now. And the line itself, as the app's main window publishes it.
//!
//! Whose request it is, is checked here by the connection, whatever the page shows. The rest is for
//! the main window to decide: it gets a [`ShareEvent::Order`] and answers with
//! [`Registry::answer_order`]. What is refused here never gets to it.

use super::super::registry::{random_id, replace_if_new, Entry, Live, Registry, ShareEvent};
use super::super::{Queue, RefusedReason};
use super::{done, post, refusal, speaker};
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::watch;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderKind {
    Cancel,
    Send,
}

/// What the author of a waiting request wants, on its way to the app.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestOrder {
    /// For the answer. One request can have several orders.
    pub order_id: String,
    pub share_id: String,
    pub terminal_id: String,
    pub request_id: String,
    pub what: OrderKind,
}

/// The app has not answered it yet. Kept apart from the request, which is gone once it is cancelled.
struct Pending {
    id: String,
    connection: u64,
    participant: String,
    what: OrderKind,
    request_id: String,
    until: Instant,
}

pub struct Orders {
    pending: Vec<Pending>,
    queue: watch::Sender<Arc<Queue>>,
}

impl Default for Orders {
    fn default() -> Self {
        Self { pending: Vec::new(), queue: watch::channel(Arc::default()).0 }
    }
}

impl Orders {
    /// For a new guest, who has to be told only when somebody waits.
    pub fn watch_queue(&self) -> watch::Receiver<Arc<Queue>> {
        let mut queue = self.queue.subscribe();
        let is_empty = queue.borrow().ids.is_empty();
        if !is_empty {
            queue.mark_changed();
        }
        queue
    }

    pub fn ends(&self) -> impl Iterator<Item = Instant> + '_ {
        self.pending.iter().map(|order| order.until)
    }

    /// Nobody answered those in time.
    pub(super) fn refuse_late(&mut self, live: &BTreeMap<u64, Live>, now: Instant) {
        let (late, pending) = std::mem::take(&mut self.pending).into_iter().partition(|order| order.until <= now);
        self.pending = pending;
        let late: Vec<Pending> = late;
        for order in late {
            post(live, order.connection, refusal(order.request_id, RefusedReason::NoWriter));
        }
    }
}

impl Registry {
    /// The author wants something done with a waiting request. The answer comes through the mail.
    pub fn order(&self, connection: u64, what: OrderKind, request_id: &str) {
        self.order_at(connection, what, request_id, Instant::now());
    }

    fn order_at(&self, connection: u64, what: OrderKind, request_id: &str, now: Instant) {
        let mut inner = self.lock();
        let patience = inner.patience;
        let Some((entry, live, id)) = speaker(&mut inner, connection) else {
            return;
        };
        let room = &mut entry.room;
        let checked = (|| {
            if !room.may_ask(&id) {
                return Err(RefusedReason::NotAllowed);
            }
            // Before the line is looked at, so that guessing ids is limited too.
            let person = room.person_mut(&id).ok_or(RefusedReason::NotAllowed)?;
            if !person.orders.take(now) {
                return Err(RefusedReason::Rate);
            }
            let request = room.waiting.iter().find(|w| w.taken && w.id == request_id).ok_or(RefusedReason::Gone)?;
            if request.participant != id {
                return Err(RefusedReason::NotAllowed);
            }
            random_id::<12>().map_err(|_| RefusedReason::NoWriter)
        })();
        match checked {
            Err(reason) => post(live, connection, refusal(request_id.to_string(), reason)),
            Ok(order_id) => {
                let request_id = request_id.to_string();
                room.orders.pending.push(Pending {
                    id: order_id.clone(),
                    connection,
                    participant: id,
                    what,
                    request_id: request_id.clone(),
                    until: now + patience.answer,
                });
                self.emit(ShareEvent::Order(GuestOrder {
                    order_id,
                    share_id: entry.share.share_id.clone(),
                    terminal_id: entry.share.terminal_id.clone(),
                    request_id,
                    what,
                }));
                inner.to_tidy.send_replace(());
            }
        }
    }

    /// The app's answer. False when it comes too late, or a second time.
    pub fn answer_order(&self, order_id: &str, refused: Option<RefusedReason>) -> bool {
        self.answer_order_at(order_id, refused, Instant::now())
    }

    fn answer_order_at(&self, order_id: &str, refused: Option<RefusedReason>, now: Instant) -> bool {
        let mut inner = self.lock();
        let inner = &mut *inner;
        for Entry { room, .. } in inner.shares.values_mut() {
            let pending = &mut room.orders.pending;
            let Some(at) = pending.iter().position(|order| order.id == order_id) else {
                continue;
            };
            let Pending { connection, participant, what, request_id, .. } = pending.remove(at);
            if what == OrderKind::Cancel && refused.is_none() {
                if let Some(person) = room.person_mut(&participant) {
                    person.cancelled.push_back(now);
                }
            }
            let answer = match refused {
                None => done(request_id.clone(), request_id),
                Some(reason) => refusal(request_id, reason),
            };
            post(&inner.live, connection, answer);
            return true;
        }
        false
    }

    /// The whole line each time. False when the terminal is not shared.
    pub fn publish_queue(&self, terminal_id: &str, queue: Queue) -> bool {
        let inner = self.lock();
        let entry = inner.shares.values().find(|e| e.share.terminal_id == terminal_id);
        entry.map(|e| replace_if_new(&e.room.orders.queue, Arc::new(queue))).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::registry::{Guest, NewShare, Reach};
    use super::super::super::{QueueHead, ServerMsg};
    use super::*;
    use serde_json::json;
    use std::time::Duration;
    use OrderKind::{Cancel, Send};

    /// One share that takes requests of those with an invite.
    struct Desk {
        registry: Registry,
        share_id: String,
        events: tokio::sync::broadcast::Receiver<ShareEvent>,
        start: Instant,
    }

    fn desk() -> (Desk, Guest, Guest) {
        let registry = Registry::new();
        let events = registry.subscribe();
        let new = |guest_name| NewShare { terminal_id: "t1", tab_name: "api", cli_type: "claude", guest_name, reach: Reach::Local };
        let [mina, juno] = ["Mina", "Juno"].map(|name| registry.create(new(name)).unwrap());
        let share_id = mina.share_id.clone();
        let [mina, juno] = [mina, juno].map(|i| registry.authenticate(&share_id, i.token.expose()).unwrap());
        registry.allow_requests(&share_id, true).unwrap();
        (Desk { registry, share_id, events, start: Instant::now() }, mina, juno)
    }

    impl Desk {
        /// A request that the app has taken, or was only asked to take. Its id.
        fn ask(&mut self, guest: &mut Guest, is_taken: bool) -> String {
            self.registry.request(guest.connection, "c1", "run it");
            let events = std::iter::from_fn(|| self.events.try_recv().ok());
            let ids = events.filter_map(|e| if let ShareEvent::Request(r) = e { Some(r.request_id) } else { None });
            let id = ids.last().unwrap();
            if is_taken {
                assert!(self.registry.answer_request(&id, None));
            }
            results(guest);
            id
        }

        /// `s` seconds after the start, so that it is not too fast.
        fn order(&self, guest: &Guest, what: OrderKind, id: &str, s: u64) {
            self.registry.order_at(guest.connection, what, id, self.start + Duration::from_secs(s));
        }

        fn orders(&mut self) -> Vec<GuestOrder> {
            let events = std::iter::from_fn(|| self.events.try_recv().ok());
            events.filter_map(|e| if let ShareEvent::Order(order) = e { Some(order) } else { None }).collect()
        }
    }

    /// The answers: the id, and why not.
    fn results(guest: &mut Guest) -> Vec<(String, Option<RefusedReason>)> {
        let letters = std::iter::from_fn(|| guest.mail.try_recv().ok());
        let result = |msg| if let ServerMsg::Result { id, reason, .. } = msg { Some((id, reason)) } else { None };
        letters.filter_map(result).collect()
    }

    #[test]
    fn the_author_may_cancel_and_send_and_hears_what_the_app_said() {
        let (mut desk, mut mina, mut juno) = desk();
        let id = desk.ask(&mut mina, true);
        desk.order(&mina, Send, &id, 10);
        desk.order(&mina, Cancel, &id, 11);
        let orders = desk.orders();
        assert_eq!(orders.iter().map(|o| (o.what, &o.request_id)).collect::<Vec<_>>(), [(Send, &id), (Cancel, &id)]);
        assert_eq!(
            serde_json::to_value(&orders[1]).unwrap(),
            json!({
                "orderId": orders[1].order_id, "shareId": desk.share_id, "terminalId": "t1", "requestId": id,
                "what": "cancel",
            })
        );
        assert!(results(&mut mina).is_empty(), "nothing is said before the app has answered");

        assert!(desk.registry.answer_order(&orders[0].order_id, Some(RefusedReason::NotNow)));
        // The app says first that a cancelled request is over.
        desk.registry.request_done(&id, Some(RefusedReason::Cancelled));
        assert!(desk.registry.answer_order(&orders[1].order_id, None));
        assert!(!desk.registry.answer_order(&orders[1].order_id, None), "once");
        let over = ("c1".to_string(), Some(RefusedReason::Cancelled));
        assert_eq!(results(&mut mina), [(id.clone(), Some(RefusedReason::NotNow)), over, (id, None)]);
        assert!(results(&mut juno).is_empty());
    }

    #[test]
    fn nobody_else_may_and_the_app_does_not_hear_of_it() {
        let (mut desk, mut mina, mut juno) = desk();
        let id = desk.ask(&mut mina, true);
        desk.order(&juno, Cancel, &id, 10);
        desk.order(&juno, Send, &id, 11);
        desk.order(&juno, Cancel, "nothing", 12);
        let no = |id: &str, reason| (id.to_string(), Some(reason));
        assert_eq!(
            results(&mut juno),
            [no(&id, RefusedReason::NotAllowed), no(&id, RefusedReason::NotAllowed), no("nothing", RefusedReason::Gone)]
        );
        // Nor one that the app has not taken, or that is over.
        let asked = desk.ask(&mut juno, false);
        desk.order(&juno, Cancel, &asked, 20);
        desk.registry.request_done(&id, None);
        results(&mut mina);
        desk.order(&mina, Cancel, &id, 20);
        assert_eq!(results(&mut juno), [no(&asked, RefusedReason::Gone)]);
        assert_eq!(results(&mut mina), [no(&id, RefusedReason::Gone)]);
        assert_eq!(desk.orders(), []);
    }

    #[test]
    fn who_is_muted_or_thrown_out_may_not_either() {
        let (mut desk, mut mina, mut juno) = desk();
        let ids = [desk.ask(&mut mina, true), desk.ask(&mut juno, true)];
        desk.registry.mute(&desk.share_id, &mina.who.participant_id, true).unwrap();
        desk.order(&mina, Cancel, &ids[0], 10);
        desk.order(&mina, Send, &ids[0], 11);
        let no = (ids[0].clone(), Some(RefusedReason::NotAllowed));
        let over = ("c1".to_string(), Some(RefusedReason::Cancelled));
        assert_eq!(results(&mut mina), [over, no.clone(), no]);
        assert!(desk.registry.revoke(&desk.share_id, &juno.who.participant_id));
        desk.order(&juno, Cancel, &ids[1], 10);
        // The connection is being cut, which says enough.
        assert_eq!(results(&mut juno), []);
        assert_eq!(desk.orders(), []);
    }

    #[test]
    fn too_many_are_refused_and_so_is_one_that_nobody_answers() {
        let (mut desk, mut mina, _juno) = desk();
        let id = desk.ask(&mut mina, true);
        (0..7).for_each(|_| desk.order(&mina, Send, &id, 10));
        let orders = desk.orders();
        assert_eq!(orders.len(), 5);
        let rate = (id.clone(), Some(RefusedReason::Rate));
        assert_eq!(results(&mut mina), [rate.clone(), rate]);

        assert!(desk.registry.answer_order(&orders[0].order_id, None));
        results(&mut mina);
        let next = desk.registry.tidy(desk.start + Duration::from_secs(11));
        assert_eq!(next, Some(desk.start + Duration::from_secs(13)));
        desk.registry.tidy(desk.start + Duration::from_secs(13));
        let late = (id, Some(RefusedReason::NoWriter));
        assert_eq!(results(&mut mina), vec![late; 4]);
        assert!(!desk.registry.answer_order(&orders[1].order_id, None));
    }

    #[test]
    fn who_has_just_sent_three_requests_can_cancel_them_at_once() {
        let (mut desk, mut mina, _juno) = desk();
        let ids = [(); 3].map(|()| desk.ask(&mut mina, true));
        ids.iter().for_each(|id| desk.order(&mina, Cancel, id, 0));
        assert_eq!(results(&mut mina), []);
        assert_eq!(desk.orders().into_iter().map(|o| o.request_id).collect::<Vec<_>>(), ids);
        // Nor does that count as asking: one second later there is room for one request again.
        ids.iter().for_each(|id| desk.registry.request_done(id, Some(RefusedReason::Cancelled)));
        results(&mut mina);
        desk.registry.request_at(mina.connection, "c2", "x", Instant::now() + Duration::from_secs(1));
        assert_eq!(results(&mut mina), [], "the app is asked");
    }

    /// Each of them has made the app write a row and take it out again.
    #[test]
    fn who_has_cancelled_five_requests_within_a_minute_waits_before_the_next_one() {
        let (mut desk, mut mina, mut juno) = desk();
        let at = |desk: &Desk, s| desk.start + Duration::from_secs(s);
        let ask = |desk: &mut Desk, guest: &Guest, s| {
            desk.registry.request_at(guest.connection, "c1", "run it", at(desk, s));
            let events = std::iter::from_fn(|| desk.events.try_recv().ok());
            events.filter_map(|e| if let ShareEvent::Request(r) = e { Some(r.request_id) } else { None }).last()
        };
        let round = |desk: &mut Desk, guest: &Guest, what, refused, s| {
            let id = ask(desk, guest, s).expect("the app is asked");
            assert!(desk.registry.answer_request(&id, None));
            desk.order(guest, what, &id, s);
            let order = desk.orders().remove(0);
            desk.registry.request_done(&id, None);
            assert!(desk.registry.answer_order_at(&order.order_id, refused, at(desk, s)));
        };
        // What was sent, or could not be cancelled, does not count.
        (0..5).for_each(|i| round(&mut desk, &mina, Send, None, 10 + 2 * i));
        (0..5).for_each(|i| round(&mut desk, &mina, Cancel, Some(RefusedReason::TooLate), 30 + 2 * i));
        (0..5).for_each(|i| round(&mut desk, &mina, Cancel, None, 100 + 2 * i));
        results(&mut mina);
        for s in [110, 130, 159] {
            assert_eq!(ask(&mut desk, &mina, s), None, "{s}");
            assert_eq!(results(&mut mina), [("c1".to_string(), Some(RefusedReason::Rate))], "{s}");
        }
        assert!(ask(&mut desk, &juno, 130).is_some(), "only that guest waits");
        assert_eq!(results(&mut juno), []);
        // The first of the five is a minute old: there is room for one.
        round(&mut desk, &mina, Cancel, None, 160);
        assert_eq!(ask(&mut desk, &mina, 161), None);
        assert!(ask(&mut desk, &mina, 162).is_some());
    }

    #[test]
    fn guests_get_the_line_when_it_changes_and_a_new_one_only_when_somebody_waits() {
        let (desk, mut mina, _juno) = desk();
        assert!(!mina.queue.has_changed().unwrap());
        let head = Some(QueueHead { reference: "rq1".into(), author_can_send: false });
        let line = Queue { ids: vec!["rq1".into(), "rq2".into()], head };
        assert!(desk.registry.publish_queue("t1", line.clone()) && !desk.registry.publish_queue("t2", line.clone()));
        assert_eq!(**mina.queue.borrow_and_update(), line);
        desk.registry.publish_queue("t1", line);
        assert!(!mina.queue.has_changed().unwrap());

        let new = NewShare { terminal_id: "t1", tab_name: "api", cli_type: "claude", guest_name: "Sora", reach: Reach::Local };
        let sora = desk.registry.create(new).unwrap();
        let come = || desk.registry.authenticate(&desk.share_id, sora.token.expose()).unwrap();
        assert!(come().queue.has_changed().unwrap());
        desk.registry.publish_queue("t1", Queue::default());
        assert!(!come().queue.has_changed().unwrap());
    }
}
