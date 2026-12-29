//! The chat a share remembers: the newest messages of each room, limited in number and in bytes.

use super::{HostChatItem, MAX_CHATS};
use crate::share::ChatItem;
use std::collections::{HashMap, VecDeque};
use std::time::Instant;

/// Of one room as a guest is sent it, so a newcomer never waits for more than two of these.
const MAX_ROOM_BYTES: usize = 256 * 1024;
/// Of all 1:1 rooms of a share together.
const MAX_DIRECT_BYTES: usize = 16 * 1024 * 1024;

struct Kept {
    /// Counts all messages of the share, so that rooms can be put together in order.
    number: u64,
    /// On the wire.
    bytes: usize,
    item: HostChatItem,
}

#[derive(Default)]
struct Log {
    /// Oldest first.
    items: VecDeque<Kept>,
    bytes: usize,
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
        }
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
        let kept = Kept { number: self.said, bytes, item };
        let Some(peer) = peer else {
            self.group.push(kept);
            return;
        };
        self.direct.entry(peer.clone()).or_default().push(kept);
        while self.direct.values().map(|room| room.bytes).sum::<usize>() > MAX_DIRECT_BYTES {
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

    pub fn forget(&mut self, participant: &str) {
        self.direct.remove(participant);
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
        let from = ChatAuthor { id: "host".into(), name: "Host".into(), host: Some(true), common: None };
        let room = if peer.is_some() { HostRoom::Direct } else { HostRoom::All };
        HostChatItem { id, at: 1, room, peer: peer.map(str::to_string), from, text: text.into() }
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
