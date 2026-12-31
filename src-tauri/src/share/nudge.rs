//! A guest calls the host, because the agent in the tab waits for an answer that only the host may
//! give. The app gets a [`ShareEvent::Nudge`] and shows a notice. That is all: nothing is typed, and
//! nothing here answers the agent.
//!
//! The limits are here and not in the page, which a guest can change.

use super::super::registry::{Registry, ShareEvent};
use super::super::ServerMsg;
use super::{invite_word, post, speaker, RequestAuthor, Room, TalkError};
use serde::Serialize;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// Between two calls of the same guest.
const OWN_GAP: Duration = Duration::from_secs(30);
/// Calls of all guests of a share within [`SHARE_WINDOW`].
const MAX_SHARE_NUDGES: usize = 3;
const SHARE_WINDOW: Duration = Duration::from_secs(60);

/// Who calls, on the way to the app.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nudge {
    pub share_id: String,
    pub terminal_id: String,
    /// See [`Room::question`]. Calls about the same one belong together.
    pub question: u64,
    pub author: RequestAuthor,
}

pub struct Nudges {
    on: bool,
    /// The last calls that went to the app, at most [`MAX_SHARE_NUDGES`]. As many as that take a
    /// minute at least, so everybody's call of the last [`OWN_GAP`] is among them.
    lately: VecDeque<(Instant, String)>,
    questions: u64,
}

impl Default for Nudges {
    fn default() -> Self {
        Self { on: true, lately: VecDeque::with_capacity(MAX_SHARE_NUDGES), questions: 0 }
    }
}

impl Nudges {
    /// How long until this guest may call (again).
    fn wait(&self, id: &str, now: Instant) -> Duration {
        let left = |at: Instant, whole: Duration| whole.saturating_sub(now.saturating_duration_since(at));
        let own = self.lately.iter().rev().find(|(_, who)| who == id).map(|(at, _)| left(*at, OWN_GAP));
        let full = self.lately.len() >= MAX_SHARE_NUDGES;
        let all = self.lately.front().filter(|_| full).map(|(at, _)| left(*at, SHARE_WINDOW));
        own.max(all).unwrap_or_default()
    }

    fn note(&mut self, id: &str, now: Instant) {
        if self.lately.len() >= MAX_SHARE_NUDGES {
            self.lately.pop_front();
        }
        self.lately.push_back((now, id.to_string()));
    }
}

impl Room {
    pub fn allows_nudge(&self) -> bool {
        self.nudges.on
    }

    /// The number of the agent's last question: how often it has begun to wait for an answer.
    pub fn question(&self) -> u64 {
        self.nudges.questions
    }

    pub fn next_question(&mut self) {
        self.nudges.questions += 1;
    }

    /// As far as the host is concerned. Whether there is anything to answer is another question.
    pub(super) fn may_nudge(&self, id: &str) -> bool {
        self.nudges.on && self.person(id).is_some_and(|p| !p.muted)
    }
}

/// In whole seconds, never too few.
fn answer(ok: bool, wait: Duration) -> ServerMsg {
    ServerMsg::Nudge { ok, wait: wait.as_millis().div_ceil(1_000) as u32 }
}

impl Registry {
    /// A guest calls the host. The answer comes through its mail.
    pub fn nudge(&self, connection: u64) {
        self.nudge_at(connection, Instant::now());
    }

    fn nudge_at(&self, connection: u64, now: Instant) {
        let mut inner = self.lock();
        let Some((entry, live, id)) = speaker(&mut inner, connection) else {
            return;
        };
        let waits = entry.waits_for_host();
        let room = &mut entry.room;
        let Some(person) = room.person(&id).filter(|_| waits && room.may_nudge(&id)) else {
            post(live, connection, answer(false, Duration::ZERO));
            return;
        };
        let author = RequestAuthor { id: id.clone(), name: person.name.clone(), invite: invite_word(person.common) };
        let wait = room.nudges.wait(&id, now);
        if !wait.is_zero() {
            post(live, connection, answer(false, wait));
            return;
        }
        room.nudges.note(&id, now);
        post(live, connection, answer(true, room.nudges.wait(&id, now)));
        self.emit(ShareEvent::Nudge(Nudge {
            share_id: entry.share.share_id.clone(),
            terminal_id: entry.share.terminal_id.clone(),
            question: entry.room.question(),
            author,
        }));
    }

    /// Whether guests may call the host at all.
    pub fn allow_nudge(&self, share_id: &str, on: bool) -> Result<(), TalkError> {
        self.change(share_id, |entry, _| {
            entry.room.nudges.on = on;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::registry::{Caller, Guest, NewShare, Reach, Way};
    use super::super::super::{Status, StatusKind};
    use super::*;

    struct Desk {
        registry: Registry,
        share_id: String,
        events: tokio::sync::broadcast::Receiver<ShareEvent>,
        start: Instant,
    }

    fn new_share(guest_name: &str) -> NewShare<'_> {
        NewShare { terminal_id: "t1", tab_name: "api", cli_type: "claude", guest_name, reach: Reach::Local }
    }

    /// One share whose agent waits for an answer, and its guests.
    fn desk<const N: usize>(names: [&str; N]) -> (Desk, [Guest; N]) {
        let registry = Registry::new();
        let invites = names.map(|name| registry.create(new_share(name)).unwrap());
        let share_id = invites[0].share_id.clone();
        let guests = invites.map(|invite| registry.authenticate(&share_id, invite.token.expose()).unwrap());
        let desk = Desk { events: registry.subscribe(), registry, share_id, start: Instant::now() };
        desk.agent(StatusKind::Blocked);
        (desk, guests)
    }

    impl Desk {
        fn agent(&self, state: StatusKind) {
            assert!(self.registry.publish_status("t1", Some(Status { state, kind: None })));
        }

        /// `ms` after the start: the answer.
        fn nudge(&self, guest: &mut Guest, ms: u64) -> (bool, u32) {
            self.registry.nudge_at(guest.connection, self.start + Duration::from_millis(ms));
            let letters = std::iter::from_fn(|| guest.mail.try_recv().ok());
            let answers: Vec<_> =
                letters.filter_map(|m| if let ServerMsg::Nudge { ok, wait } = m { Some((ok, wait)) } else { None }).collect();
            assert_eq!(answers.len(), 1);
            answers[0]
        }

        /// The calls the app was told of since the last time.
        fn calls(&mut self) -> Vec<Nudge> {
            let events = std::iter::from_fn(|| self.events.try_recv().ok());
            events.filter_map(|e| if let ShareEvent::Nudge(nudge) = e { Some(nudge) } else { None }).collect()
        }

        fn told(&mut self) -> Vec<String> {
            self.calls().into_iter().map(|nudge| nudge.author.name).collect()
        }

        fn question(&self) -> Option<u64> {
            self.registry.states()[0].question
        }
    }

    #[test]
    fn a_guest_calls_once_in_30_seconds() {
        let (mut desk, [mut mina]) = desk(["Mina"]);
        assert_eq!(desk.nudge(&mut mina, 0), (true, 30));
        assert_eq!(desk.nudge(&mut mina, 1_000), (false, 29));
        assert_eq!(desk.nudge(&mut mina, 29_500), (false, 1), "never 0 while it is refused");
        assert_eq!(desk.told(), ["Mina"], "what is refused does not get to the app");
        assert_eq!(desk.nudge(&mut mina, 30_000), (true, 30));
        assert_eq!(desk.told(), ["Mina"]);
    }

    #[test]
    fn all_guests_together_call_three_times_a_minute() {
        let (mut desk, [mut a, mut b, mut c, mut d]) = desk(["A", "B", "C", "D"]);
        assert_eq!(desk.nudge(&mut a, 0), (true, 30));
        assert_eq!(desk.nudge(&mut b, 1_000), (true, 30));
        assert_eq!(desk.nudge(&mut c, 2_000), (true, 58), "until the first of the three is a minute old");
        assert_eq!(desk.nudge(&mut d, 3_000), (false, 57));
        assert_eq!(desk.nudge(&mut a, 31_000), (false, 29), "his own 30 seconds are over");
        assert_eq!(desk.told(), ["A", "B", "C"]);
        assert_eq!(desk.nudge(&mut d, 60_000), (true, 30));
        assert_eq!(desk.nudge(&mut a, 60_500), (false, 1));
        assert_eq!(desk.nudge(&mut a, 61_000), (true, 30));
        assert_eq!(desk.told(), ["D", "A"]);
    }

    #[test]
    fn people_with_the_common_invite_have_the_same_limits() {
        let (mut desk, []) = {
            let registry = Registry::new();
            let desk = Desk { events: registry.subscribe(), registry, share_id: String::new(), start: Instant::now() };
            (desk, [] as [Guest; 0])
        };
        let (share_id, token) = desk.registry.create_common(new_share(""), None).unwrap();
        desk.share_id = share_id;
        desk.agent(StatusKind::Blocked);
        let registry = desk.registry.clone();
        let come = |n: u8, name: &str| {
            let key = format!("guest-key-of-g{n}-aaaaaaaaaa");
            let caller = Caller { token: token.expose(), guest: Some(&key), name: Some(name) };
            registry.admit(&registry.states()[0].share_id, caller, Way::Local).unwrap()
        };
        let (mut mina, mut juno) = (come(1, "Mina"), come(2, "Juno"));
        assert_eq!(desk.nudge(&mut mina, 0), (true, 30));
        assert_eq!(desk.nudge(&mut juno, 1_000), (true, 30), "each has 30 seconds of his own");
        let mut mina_again = come(1, "Mina");
        assert_eq!(desk.nudge(&mut mina_again, 2_000), (false, 28), "a new connection changes nothing");
        let mut other_browser = come(3, "Mina");
        assert_eq!(desk.nudge(&mut other_browser, 3_000), (true, 57), "another browser is another person");
        assert_eq!(desk.nudge(&mut juno, 40_000), (false, 20), "and takes from what all have together");
        assert_eq!(desk.told().len(), 3);

        desk.registry.kick(&desk.share_id, &juno.who.participant_id).unwrap();
        desk.registry.nudge_at(juno.connection, desk.start + Duration::from_secs(120));
        while let Ok(letter) = juno.mail.try_recv() {
            assert!(!matches!(letter, ServerMsg::Nudge { ok: true, .. }));
        }
        assert!(desk.told().is_empty(), "somebody who was thrown out calls nobody");
    }

    #[test]
    fn every_question_has_a_number_of_its_own() {
        let (mut desk, [mut mina]) = desk(["Mina"]);
        assert_eq!(desk.question(), Some(1));
        desk.agent(StatusKind::Blocked);
        assert_eq!(desk.question(), Some(1), "the same one, said again");
        desk.nudge(&mut mina, 0);
        desk.agent(StatusKind::Working);
        assert_eq!(desk.question(), None);
        desk.agent(StatusKind::Blocked);
        desk.nudge(&mut mina, 30_000);
        assert_eq!(desk.calls().iter().map(|call| call.question).collect::<Vec<_>>(), [1, 2]);
        desk.agent(StatusKind::Idle);
        assert!(matches!(desk.events.try_recv(), Ok(ShareEvent::Asks)), "the app hears that it is over");
        desk.agent(StatusKind::Blocked);
        assert_eq!(desk.question(), Some(3));
        desk.registry.pause(&desk.share_id);
        assert_eq!(desk.question(), None, "nobody can call while it is paused");
    }

    #[test]
    fn nobody_calls_who_may_not_or_while_there_is_nothing_to_answer() {
        let (mut desk, [mut mina, mut juno]) = desk(["Mina", "Juno"]);
        let no = (false, 0);
        for state in [StatusKind::Working, StatusKind::Done, StatusKind::Idle] {
            desk.agent(state);
            assert_eq!(desk.nudge(&mut mina, 0), no);
        }
        desk.registry.publish_status("t1", None);
        assert_eq!(desk.nudge(&mut mina, 0), no);
        desk.agent(StatusKind::Blocked);

        let juno_id = juno.who.participant_id.clone();
        desk.registry.mute(&desk.share_id, &juno_id, true).unwrap();
        assert_eq!((juno.perm.borrow().nudge, mina.perm.borrow().nudge), (false, true));
        assert_eq!(desk.nudge(&mut juno, 0), no);

        assert!(desk.registry.states()[0].allow_nudge, "on at first");
        desk.registry.allow_nudge(&desk.share_id, false).unwrap();
        assert!(!desk.registry.states()[0].allow_nudge && !mina.perm.borrow().nudge);
        assert_eq!(desk.nudge(&mut mina, 0), no);
        assert!(desk.told().is_empty());

        desk.registry.allow_nudge(&desk.share_id, true).unwrap();
        assert_eq!(desk.nudge(&mut mina, 0), (true, 30), "a refusal costs nothing");
        assert_eq!(desk.told(), ["Mina"]);
        assert_eq!(desk.registry.allow_nudge("gone", true), Err(TalkError::NoShare));

        // Whoever is still connected while the share pauses is on the way out, and is told nothing.
        assert!(desk.registry.pause(&desk.share_id));
        while mina.mail.try_recv().is_ok() {}
        desk.registry.nudge_at(mina.connection, desk.start + Duration::from_secs(60));
        assert!(mina.mail.try_recv().is_err() && desk.told().is_empty());
    }
}
