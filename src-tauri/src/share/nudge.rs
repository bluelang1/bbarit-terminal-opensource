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
    pub author: RequestAuthor,
}

pub struct Nudges {
    on: bool,
    /// The last calls that went to the app, at most [`MAX_SHARE_NUDGES`]. As many as that take a
    /// minute at least, so everybody's call of the last [`OWN_GAP`] is among them.
    lately: VecDeque<(Instant, String)>,
}

impl Default for Nudges {
    fn default() -> Self {
        Self { on: true, lately: VecDeque::with_capacity(MAX_SHARE_NUDGES) }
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
    use super::super::super::registry::{Guest, NewShare, Reach};
    use super::super::super::{Status, StatusKind};
    use super::*;

    struct Desk {
        registry: Registry,
        share_id: String,
        events: tokio::sync::broadcast::Receiver<ShareEvent>,
        start: Instant,
    }

    /// One share whose agent waits for an answer, and its guests.
    fn desk<const N: usize>(names: [&str; N]) -> (Desk, [Guest; N]) {
        let registry = Registry::new();
        let invites = names.map(|guest_name| {
            let new = NewShare { terminal_id: "t1", tab_name: "api", cli_type: "claude", guest_name, reach: Reach::Local };
            registry.create(new).unwrap()
        });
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

        /// The names of those the app was told of since the last time.
        fn told(&mut self) -> Vec<String> {
            let events = std::iter::from_fn(|| self.events.try_recv().ok());
            events.filter_map(|e| if let ShareEvent::Nudge(nudge) = e { Some(nudge.author.name) } else { None }).collect()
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
