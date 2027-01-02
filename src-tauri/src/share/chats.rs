//! The chat a share remembers: the newest messages of each room, limited in number and in bytes, and
//! the reactions to them, which are kept in the message and go with it.

use super::{HostChatItem, MAX_CHATS};
use crate::share::emoji::emoji_key;
use crate::share::{ChatItem, Reaction, ReactionChange};
use std::collections::{HashMap, VecDeque};
use std::time::Instant;

/// The messages of one room as a guest is sent them. A newcomer waits for two rooms at most, with
/// their reactions: 768 KB in one message, which has ten seconds to be sent.
const MAX_ROOM_BYTES: usize = 256 * 1024;
/// The reactions in one room as they are sent. Apart from the messages, so that they never push one
/// out.
const MAX_ROOM_REACTION_BYTES: usize = 128 * 1024;
/// Of all 1:1 rooms of a share together, reactions included.
const MAX_DIRECT_BYTES: usize = 16 * 1024 * 1024;

/// Different emoji on one message.
const MAX_EMOJI: usize = 20;
/// Different emoji of one person on one message: the whole quick row.
const MAX_OWN_EMOJI: usize = 6;
/// People on one emoji.
const MAX_REACTING: usize = 100;
/// Reactions of one guest in one room. The host is not held back.
const MAX_OWN_IN_ROOM: usize = 100;

/// Why a reaction was not taken.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum NoReaction {
    /// The message is not kept (any more).
    Gone,
    /// One of the limits.
    Full,
}

struct Kept {
    /// Counts all messages of the share, so that rooms can be put together in order.
    number: u64,
    /// On the wire, without the reactions.
    bytes: usize,
    /// What the reactions add to that.
    reaction_bytes: usize,
    item: HostChatItem,
}

#[derive(Default)]
struct Log {
    /// Oldest first.
    items: VecDeque<Kept>,
    bytes: usize,
    reaction_bytes: usize,
}

impl Log {
    fn push(&mut self, kept: Kept) {
        self.bytes += kept.bytes;
        self.items.push_back(kept);
        while self.items.len() > MAX_CHATS || self.bytes > MAX_ROOM_BYTES {
            self.drop_oldest();
        }
    }

    fn drop_oldest(&mut self) {
        if let Some(oldest) = self.items.pop_front() {
            self.bytes -= oldest.bytes;
            self.reaction_bytes -= oldest.reaction_bytes;
        }
    }

    fn has(&self, message: &str) -> bool {
        self.items.iter().any(|kept| kept.item.id == message)
    }
}

#[derive(Default)]
pub(super) struct Chats {
    group: Log,
    /// By participant.
    direct: HashMap<String, Log>,
    said: u64,
}

impl Chats {
    /// `left`: `None` for a participant who is here, else since when he is gone, and `Some(None)`
    /// for one who was thrown out. When all 1:1 rooms together are too large, the rooms of those
    /// go first.
    pub fn keep(&mut self, item: HostChatItem, left: impl Fn(&str) -> Option<Option<Instant>>) {
        self.said += 1;
        let bytes = serde_json::to_string(&item.for_guest()).map_or(0, |text| text.len() + 1);
        let peer = item.peer.clone();
        let kept = Kept { number: self.said, bytes, reaction_bytes: 0, item };
        let Some(peer) = peer else {
            self.group.push(kept);
            return;
        };
        self.direct.entry(peer.clone()).or_default().push(kept);
        while self.direct_bytes() > MAX_DIRECT_BYTES {
            let others = self.direct.keys().filter(|id| **id != peer);
            let longest_gone = others.filter_map(|id| Some((left(id)?, id))).min().map(|(_, id)| id.clone());
            if let Some(id) = longest_gone {
                self.direct.remove(&id);
            } else {
                let first = |room: &&mut Log| room.items.front().map_or(u64::MAX, |kept| kept.number);
                self.direct.values_mut().min_by_key(first).into_iter().for_each(Log::drop_oldest);
            }
        }
    }

    fn direct_bytes(&self) -> usize {
        self.direct.values().map(|room| room.bytes + room.reaction_bytes).sum()
    }

    pub fn forget(&mut self, participant: &str) {
        self.direct.remove(participant);
    }

    /// Where a message is: `Some(None)` for the group room, else the participant of the 1:1. A guest
    /// (`reader`) finds one of somebody else's 1:1 as little as one that is gone; the host, `None`,
    /// finds them all.
    pub fn room_of(&self, reader: Option<&str>, message: &str) -> Option<Option<String>> {
        if self.group.has(message) {
            return Some(None);
        }
        let mut rooms = self.direct.iter().filter(|(peer, _)| reader.is_none_or(|reader| reader == peer.as_str()));
        rooms.find(|(_, room)| room.has(message)).map(|(peer, _)| Some(peer.clone()))
    }

    /// Makes a reaction as `wanted` says, in the room that [`Chats::room_of`] found. What everybody
    /// has to be told, with the emoji in the form that came first; `None` when it was so already.
    pub fn react(&mut self, room: Option<&str>, wanted: ReactionChange) -> Result<Option<ReactionChange>, NoReaction> {
        let direct_bytes = room.map(|_| self.direct_bytes());
        let log = match room {
            None => &mut self.group,
            Some(peer) => self.direct.get_mut(peer).ok_or(NoReaction::Gone)?,
        };
        let at = log.items.iter().position(|kept| kept.item.id == wanted.reference).ok_or(NoReaction::Gone)?;
        let mut reactions = log.items[at].item.reactions.clone();
        let is_own = |reaction: &Reaction| reaction.by.iter().any(|person| person.id == wanted.by.id);
        let key = emoji_key(&wanted.emoji);
        let found = reactions.iter().position(|reaction| emoji_key(&reaction.emoji) == key);
        if found.is_some_and(|n| is_own(&reactions[n])) == wanted.on {
            return Ok(None);
        }
        let emoji = found.map_or_else(|| wanted.emoji.clone(), |n| reactions[n].emoji.clone());
        if wanted.on {
            let own = |reactions: &[Reaction]| reactions.iter().filter(|reaction| is_own(reaction)).count();
            let in_room = || log.items.iter().map(|kept| own(&kept.item.reactions)).sum::<usize>();
            let is_full = found.map_or(reactions.len() >= MAX_EMOJI, |n| reactions[n].by.len() >= MAX_REACTING);
            if is_full || own(&reactions) >= MAX_OWN_EMOJI || (wanted.by.host.is_none() && in_room() >= MAX_OWN_IN_ROOM) {
                return Err(NoReaction::Full);
            }
            match found {
                Some(n) => reactions[n].by.push(wanted.by.clone()),
                None => reactions.push(Reaction { emoji: emoji.clone(), by: vec![wanted.by.clone()] }),
            }
        } else if let Some(n) = found {
            reactions[n].by.retain(|person| person.id != wanted.by.id);
            if reactions[n].by.is_empty() {
                reactions.remove(n);
            }
        }
        let (before, bytes) = (log.items[at].reaction_bytes, bytes_of(&reactions));
        let is_too_much = |all: usize, most| all - before + bytes > most;
        if wanted.on
            && (is_too_much(log.reaction_bytes, MAX_ROOM_REACTION_BYTES)
                || direct_bytes.is_some_and(|all| is_too_much(all, MAX_DIRECT_BYTES)))
        {
            return Err(NoReaction::Full);
        }
        log.reaction_bytes = log.reaction_bytes - before + bytes;
        let kept = &mut log.items[at];
        (kept.reaction_bytes, kept.item.reactions) = (bytes, reactions);
        Ok(Some(ReactionChange { emoji, ..wanted }))
    }

    /// What this guest may see: the group room and the own 1:1, oldest first.
    pub fn of(&self, participant: &str) -> Vec<ChatItem> {
        let own = self.direct.get(participant);
        in_order(own.into_iter().chain([&self.group])).map(HostChatItem::for_guest).collect()
    }

    pub fn all(&self) -> Vec<HostChatItem> {
        in_order(self.direct.values().chain([&self.group])).cloned().collect()
    }
}

/// What they add to a message on the wire.
fn bytes_of(reactions: &[Reaction]) -> usize {
    if reactions.is_empty() {
        return 0;
    }
    serde_json::to_string(reactions).map_or(0, |text| text.len() + r#","reactions":"#.len())
}

fn in_order<'a>(rooms: impl Iterator<Item = &'a Log>) -> impl Iterator<Item = &'a HostChatItem> {
    let mut items: Vec<_> = rooms.flat_map(|room| &room.items).collect();
    items.sort_unstable_by_key(|kept| kept.number);
    items.into_iter().map(|kept| &kept.item)
}

#[cfg(test)]
mod tests {
    use super::super::HostRoom;
    use super::*;
    use crate::share::ChatAuthor;
    use std::time::Duration;

    fn item(peer: Option<&str>, id: String, text: &str) -> HostChatItem {
        let room = if peer.is_some() { HostRoom::Direct } else { HostRoom::All };
        let peer = peer.map(str::to_string);
        HostChatItem { id, at: 1, room, peer, from: host(), text: text.into(), reactions: Vec::new() }
    }

    fn host() -> ChatAuthor {
        ChatAuthor { id: "host".into(), name: "Host".into(), host: Some(true), common: None }
    }

    fn person(id: &str) -> ChatAuthor {
        ChatAuthor { id: id.into(), name: format!("Name of {id}"), host: None, common: Some(true) }
    }

    fn change(message: &str, emoji: &str, on: bool, by: ChatAuthor) -> ReactionChange {
        ReactionChange { reference: message.into(), emoji: emoji.into(), on, by }
    }

    /// In the group room.
    fn add(chats: &mut Chats, message: &str, emoji: &str, by: &str) -> Result<bool, NoReaction> {
        chats.react(None, change(message, emoji, true, person(by))).map(|told| told.is_some())
    }

    /// Each emoji with the ids of its people.
    fn pills(chats: &Chats, message: &str) -> Vec<(String, Vec<String>)> {
        let item = chats.all().into_iter().find(|item| item.id == message).unwrap();
        let ids = |r: Reaction| (r.emoji, r.by.into_iter().map(|person| person.id).collect());
        item.reactions.into_iter().map(ids).collect()
    }

    /// The counters against what is really there.
    fn assert_counted(chats: &Chats) {
        for room in chats.direct.values().chain([&chats.group]) {
            assert_eq!(room.bytes, room.items.iter().map(|kept| kept.bytes).sum::<usize>());
            assert_eq!(room.reaction_bytes, room.items.iter().map(|kept| kept.reaction_bytes).sum::<usize>());
            for kept in &room.items {
                let sent = serde_json::to_string(&kept.item.for_guest()).unwrap().len();
                assert_eq!(kept.bytes + kept.reaction_bytes, sent + 1, "{}", kept.item.id);
            }
        }
    }

    const EMOJI: [&str; 21] = [
        "😀", "😃", "😄", "😁", "😆", "😅", "😂", "🤣", "😊", "😇", "🙂", "🙃", "😉", "😌", "😍", "🥰", "😘", "😋", "😛", "😜", "🤪",
    ];

    #[test]
    fn a_reaction_is_set_and_taken_back_and_the_order_is_that_of_the_first_use() {
        let mut chats = Chats::default();
        chats.keep(item(None, "m1".into(), "hi"), |_| None);
        for (emoji, by) in [("❤", "p1"), ("👍", "p1"), ("❤\u{fe0f}", "p2"), ("👍🏽", "p2")] {
            assert_eq!(add(&mut chats, "m1", emoji, by), Ok(true));
            assert_counted(&chats);
        }
        let ids = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
        let all = [("❤".to_string(), ids(&["p1", "p2"])), ("👍".into(), ids(&["p1"])), ("👍🏽".into(), ids(&["p2"]))];
        assert_eq!(pills(&chats, "m1"), all);
        // Again, and in the other form: it is so already.
        assert_eq!([add(&mut chats, "m1", "❤", "p2"), add(&mut chats, "m1", "❤\u{fe0f}", "p1")], [Ok(false); 2]);
        assert_eq!(pills(&chats, "m1"), all);
        assert_eq!(chats.react(None, change("m1", "😮", false, person("p1"))), Ok(None), "never there");

        // Taken back in the other form, and told in the first one.
        let told = chats.react(None, change("m1", "❤\u{fe0f}", false, person("p1"))).unwrap().unwrap();
        assert_eq!((told.emoji.as_str(), told.on, told.by.id.as_str()), ("❤", false, "p1"));
        assert_eq!(pills(&chats, "m1")[0], ("❤".to_string(), ids(&["p2"])));
        assert!(chats.react(None, change("m1", "❤", false, person("p2"))).unwrap().is_some());
        assert_eq!(pills(&chats, "m1"), all[1..], "gone with its last one");
        assert_eq!(add(&mut chats, "m1", "❤\u{fe0f}", "p1"), Ok(true));
        assert_eq!(pills(&chats, "m1")[2], ("❤\u{fe0f}".to_string(), ids(&["p1"])), "at the end, in its new form");
        for (emoji, by) in [("👍", "p1"), ("👍🏽", "p2"), ("❤", "p1")] {
            assert!(chats.react(None, change("m1", emoji, false, person(by))).unwrap().is_some());
            assert_counted(&chats);
        }
        assert_eq!((pills(&chats, "m1").len(), chats.group.reaction_bytes), (0, 0));
        assert!(!serde_json::to_string(&chats.of("p1")).unwrap().contains("reactions"));
    }

    #[test]
    fn a_message_takes_so_many_emoji_and_people() {
        let mut chats = Chats::default();
        for id in ["m1", "m2", "m3"] {
            chats.keep(item(None, id.into(), "hi"), |_| None);
        }
        // 6 of one person, the host too.
        for by in [person("p1"), host()] {
            let mut all = EMOJI[..7].iter().map(|emoji| chats.react(None, change("m1", emoji, true, by.clone())));
            assert!(all.by_ref().take(6).all(|told| told.unwrap().is_some()));
            assert_eq!(all.next(), Some(Err(NoReaction::Full)));
        }
        assert_eq!(add(&mut chats, "m1", EMOJI[5], "p1"), Ok(false), "what is there is no more of it");
        assert!(chats.react(None, change("m1", EMOJI[0], false, person("p1"))).unwrap().is_some());
        assert_eq!(add(&mut chats, "m1", EMOJI[6], "p1"), Ok(true));

        // 20 of all.
        for (n, emoji) in EMOJI.iter().enumerate() {
            let expected = if n < 20 { Ok(true) } else { Err(NoReaction::Full) };
            assert_eq!(add(&mut chats, "m2", emoji, &format!("p{n}")), expected, "{n}");
        }
        assert_eq!(add(&mut chats, "m2", EMOJI[0], "late"), Ok(true), "one that is there still takes people");

        // 100 on one.
        for n in 0..=100 {
            let expected = if n < 100 { Ok(true) } else { Err(NoReaction::Full) };
            assert_eq!(add(&mut chats, "m3", "👍", &format!("p{n}")), expected, "{n}");
        }
        assert_eq!(chats.react(None, change("m3", "👍", true, host())), Err(NoReaction::Full));
        assert_eq!(add(&mut chats, "m3", "👎", "p100"), Ok(true));
        assert_counted(&chats);
    }

    #[test]
    fn a_guest_has_a_hundred_in_a_room_and_the_host_as_many_as_he_likes() {
        let mut chats = Chats::default();
        for n in 0..18 {
            chats.keep(item(None, format!("m{n}"), "hi"), |_| None);
        }
        chats.keep(item(Some("p1"), "own".into(), "hi"), |_| None);
        let place = |n: usize| (format!("m{}", n / 6), EMOJI[n % 6]);
        for n in 0..102 {
            let (message, emoji) = place(n);
            let expected = if n < 100 { Ok(true) } else { Err(NoReaction::Full) };
            assert_eq!(add(&mut chats, &message, emoji, "p1"), expected, "{n}");
            assert!(chats.react(None, change(&message, emoji, true, host())).unwrap().is_some());
        }
        assert!(chats.react(Some("p1"), change("own", "👍", true, person("p1"))).unwrap().is_some(), "another room");
        assert_eq!(add(&mut chats, "m17", "👍", "p2"), Ok(true), "another guest");
        assert!(chats.react(None, change("m0", EMOJI[0], false, person("p1"))).unwrap().is_some());
        assert_eq!(add(&mut chats, "m17", "👍", "p1"), Ok(true), "room again");
        assert_eq!(add(&mut chats, "m17", "👎", "p1"), Err(NoReaction::Full));
    }

    #[test]
    fn reactions_have_bytes_of_their_own_and_leave_with_their_message() {
        let mut chats = Chats::default();
        // As many bytes of messages as fit, more or less.
        let long = "\"".repeat(2_000);
        for n in 0..60 {
            chats.keep(item(None, format!("m{n}"), &long), |_| None);
        }
        let ids = |chats: &Chats| chats.all().into_iter().map(|item| item.id).collect::<Vec<_>>();
        let before = ids(&chats);
        let mut added = 0;
        let full = 'full: loop {
            for message in &before {
                // The longest name there is.
                let by = ChatAuthor { name: "\"𝒜".repeat(30), ..person(&format!("{added:032}")) };
                match chats.react(None, change(message, EMOJI[added % 20], true, by)) {
                    Ok(told) => assert!(told.is_some()),
                    Err(why) => break 'full why,
                }
                added += 1;
            }
        };
        assert_eq!(full, NoReaction::Full);
        assert!(added >= 400, "{added}");
        let bytes = chats.group.reaction_bytes;
        assert!(bytes <= MAX_ROOM_REACTION_BYTES && bytes > MAX_ROOM_REACTION_BYTES - 400, "{bytes}");
        assert_eq!(ids(&chats), before, "no message made room for them");
        assert_counted(&chats);

        // New messages push old ones out, with all that hangs on them.
        chats.keep(item(None, "new".into(), &long), |_| None);
        while ids(&chats).contains(&before[0]) {
            chats.keep(item(None, "new".into(), &long), |_| None);
        }
        assert!(chats.group.reaction_bytes < bytes);
        assert_counted(&chats);
        assert_eq!(chats.room_of(None, &before[0]), None);
        assert_eq!(add(&mut chats, &before[0], "👍", "p1"), Err(NoReaction::Gone));
        assert_eq!(add(&mut chats, "new", "👍", "p1"), Ok(true), "and there is room again");
        for n in 0..MAX_CHATS {
            chats.keep(item(None, format!("n{n}"), "x"), |_| None);
        }
        assert_eq!(chats.group.reaction_bytes, 0);
    }

    #[test]
    fn a_guest_finds_the_messages_of_two_rooms() {
        let mut chats = Chats::default();
        for (peer, id) in [(None, "all"), (Some("p1"), "one"), (Some("p2"), "two")] {
            chats.keep(item(peer, id.into(), "hi"), |_| None);
        }
        let find = |reader| ["all", "one", "two", "none"].map(|id| chats.room_of(reader, id));
        let [one, two] = ["p1", "p2"].map(|id| Some(Some(id.to_string())));
        assert_eq!(find(Some("p1")), [Some(None), one.clone(), None, None]);
        assert_eq!(find(Some("p3")), [Some(None), None, None, None]);
        assert_eq!(find(None), [Some(None), one, two, None]);
    }

    #[test]
    fn reactions_in_private_rooms_count_toward_the_limit_of_all_of_them() {
        let long = "가".repeat(2_000);
        let mut chats = Chats::default();
        let fill = |chats: &mut Chats, n: usize| {
            chats.keep(item(Some(&format!("p{}", n / 42)), format!("m{n}"), &long), |_| None);
        };
        let mut n = 0;
        while chats.direct_bytes() + 6_200 < MAX_DIRECT_BYTES {
            fill(&mut chats, n);
            n += 1;
        }
        chats.keep(item(None, "group".into(), "hi"), |_| None);
        let count = chats.all().len();
        let mut reactions = 0..;
        let full = reactions.find_map(|k: usize| {
            let by = ChatAuthor { name: "가".repeat(60), ..person(&format!("q{k}")) };
            chats.react(Some("p0"), change(&format!("m{}", k % 42), "👍", true, by)).err()
        });
        assert_eq!(full, Some(NoReaction::Full));
        assert!(chats.direct_bytes() <= MAX_DIRECT_BYTES && chats.direct_bytes() > MAX_DIRECT_BYTES - 400);
        assert!(chats.direct["p0"].reaction_bytes < MAX_ROOM_REACTION_BYTES / 2, "it was the other limit");
        assert_eq!(chats.all().len(), count);
        assert_eq!(add(&mut chats, "group", "👍", "p1"), Ok(true));
        fill(&mut chats, n);
        assert!(chats.direct_bytes() <= MAX_DIRECT_BYTES);
        assert_counted(&chats);
    }

    #[test]
    fn a_room_is_limited_in_bytes_as_they_are_sent() {
        // Twice as long on the wire.
        let long = "\"".repeat(2_000);
        let mut chats = Chats::default();
        chats.keep(item(Some("p1"), "own".into(), "hi"), |_| None);
        for n in 0..150 {
            chats.keep(item(None, format!("m{n}"), &long), |_| None);
        }
        let seen = chats.of("p1");
        assert_eq!((seen[0].id.as_str(), seen.last().unwrap().id.as_str()), ("own", "m149"));
        let sent = serde_json::to_string(&seen[1..]).unwrap().len();
        assert!(sent <= MAX_ROOM_BYTES + 2 && sent > MAX_ROOM_BYTES - 5_000, "{sent}");
        assert_eq!(chats.of("p2").len() + 1, seen.len(), "without what is not his");
    }

    #[test]
    fn all_private_rooms_together_are_limited_and_those_of_the_absent_go_first() {
        let (long, start) = ("가".repeat(2_000), Instant::now());
        let mut chats = Chats::default();
        // 0 was thrown out, 1 left after 2, the others are here.
        let left = |id: &str| match id {
            "p0" => Some(None),
            "p1" => Some(Some(start + Duration::from_secs(9))),
            "p2" => Some(Some(start)),
            _ => None,
        };
        let has = |chats: &Chats| [0, 1, 2, 3].map(|n| chats.direct.contains_key(&format!("p{n}")));
        let mut seen = vec![has(&chats)];
        for n in 0..70 {
            for m in 0..42 {
                chats.keep(item(Some(&format!("p{n}")), format!("m{n}-{m}"), &long), left);
                if n > 3 && seen.last() != Some(&has(&chats)) {
                    seen.push(has(&chats));
                }
            }
        }
        assert_eq!(seen[1..], [
            [true, true, true, true],
            [false, true, true, true],
            [false, true, false, true],
            [false, false, false, true],
        ]);
        let bytes: usize = chats.direct.values().map(|room| room.bytes).sum();
        assert!(bytes <= MAX_DIRECT_BYTES && bytes > MAX_DIRECT_BYTES - 10_000, "{bytes}");
        assert_eq!(chats.of("p69").len(), 42);
        assert!(chats.of("p3").len() < 42, "with nobody gone the oldest messages go");
    }
}
