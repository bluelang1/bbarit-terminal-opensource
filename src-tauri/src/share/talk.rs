//! What guests may do besides watching: ask for something to be typed, and chat. All of it is in
//! memory, belongs to one share and goes with it.
//!
//! Nothing here types anything. A request that passes the checks becomes a
//! [`ShareEvent::Request`] for the app's main window, which answers with
//! [`Registry::answer_request`]; the guest hears of it only then, or that nobody answered. Chat
//! never gets near a terminal.
//!
//! It is all done under the registry's lock, so a request can never slip past a pause, a kick or
//! the switch, and it has exactly one answer.

use super::registry::{cut, now_ms, random_id, Entry, Inner, Live, Registry, ShareEvent, MAX_CONNECTS, MAX_NAME_CHARS};
use super::words::{clean_chat_text, clean_text, name_key, Bucket, TextFault, MAX_CHAT_CHARS, MAX_REQUEST_CHARS};
use super::{ChatAuthor, ChatItem, ChatRoom, EndReason, Person, Reaction, RefusedReason, ServerMsg};
use chats::Chats;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[path = "chats.rs"]
mod chats;
#[path = "orders.rs"]
mod orders;
#[path = "reactions.rs"]
mod reactions;
pub use orders::{GuestOrder, OrderKind};
#[path = "nudge.rs"]
mod nudge;
pub use nudge::Nudge;

/// Requests of one guest that wait for an answer or for their turn.
pub const MAX_WAITING: usize = 3;
/// The same for all guests of a share: one agent works them off.
pub const MAX_SHARE_WAITING: usize = 20;
/// The last of those places are for guests with a personal invite: enough for two of them, however
/// many names somebody with the common token goes by.
const KEPT_WAITING: usize = 2 * MAX_WAITING;
/// Who has cancelled so many own requests within this time can ask for nothing until the first of
/// them is that old.
const MAX_CANCELS: usize = 5;
const CANCEL_WINDOW: Duration = Duration::from_secs(60);
/// Messages kept of the group room, and of each 1:1.
pub const MAX_CHATS: usize = 200;
/// People remembered who came with the common token. Somebody new takes the place of who is gone
/// longest.
const MAX_COMMON_PEOPLE: usize = 100;
/// Answers and chat waiting for one guest. Who is further behind does not read.
pub(super) const MAX_MAIL: usize = 256;

/// How long things last without news.
#[derive(Clone, Copy)]
pub(super) struct Patience {
    /// For the app's answer to a request.
    pub answer: Duration,
    /// Until a request that nobody reports done is over. The app ends one of that age by itself
    /// (`MAX_LINE_AGE_MS` in collabQueue.ts); this is also for a window that went away.
    pub slot: Duration,
    pub typing: Duration,
}

impl Default for Patience {
    fn default() -> Self {
        Self { answer: Duration::from_secs(3), slot: Duration::from_secs(2 * 60 * 60), typing: Duration::from_secs(6) }
    }
}

/// What this guest may send right now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Perm {
    pub request: bool,
    pub chat: bool,
    /// To call the host, whenever the agent waits for an answer.
    pub nudge: bool,
}

/// Everybody who was let in, by the same id for as long as the share exists.
pub(super) struct Participant {
    /// For a personal invite its id.
    pub id: String,
    pub name: String,
    /// What [`name_key`] says of it, which takes long for some names.
    name_key: String,
    pub common: bool,
    /// The hash of the key the guest's page came with. Only that of a common guest lets anybody in.
    pub key: Option<String>,
    /// The host blocked what this guest sends, chat and requests.
    muted: bool,
    /// Accepted connections inside the window.
    pub connects: VecDeque<Instant>,
    pub replaced_told: Option<Instant>,
    /// When the last connection went.
    pub gone: Option<Instant>,
    requests: Bucket,
    /// To cancel or send what waits. Of its own: who has just asked three times can take it back.
    orders: Bucket,
    /// Own requests taken back within the last [`CANCEL_WINDOW`].
    cancelled: VecDeque<Instant>,
    chats: Bucket,
    /// Of their own: they never use up messages.
    reactions: Bucket,
    typed: Bucket,
    typing_until: Option<Instant>,
}

impl Participant {
    /// `name` with its key.
    fn new(id: String, (name, name_key): (String, String), common: bool, key: Option<String>) -> Self {
        Self {
            id,
            name,
            name_key,
            common,
            key,
            muted: false,
            connects: VecDeque::with_capacity(MAX_CONNECTS),
            replaced_told: None,
            gone: None,
            requests: Bucket::new(3, 60),
            orders: Bucket::new(5, 60),
            cancelled: VecDeque::new(),
            chats: Bucket::new(5, 60),
            reactions: Bucket::new(10, 60),
            typed: Bucket::new(2, 120),
            typing_until: None,
        }
    }

    /// The last connection is gone.
    pub fn leave(&mut self) {
        self.gone = Some(Instant::now());
        self.typing_until = None;
    }

    /// A request that is cancelled gives its place back at once. The app writes the history for each
    /// one twice, so who only asks and cancels has to wait for a while.
    fn cancels_too_much(&mut self, now: Instant) -> bool {
        self.cancelled.retain(|at| now.saturating_duration_since(*at) < CANCEL_WINDOW);
        self.cancelled.len() >= MAX_CANCELS
    }

    fn author(&self) -> ChatAuthor {
        ChatAuthor { id: self.id.clone(), name: self.name.clone(), host: None, common: self.common.then_some(true) }
    }
}

/// A request that the app has, or was asked to take.
struct Waiting {
    id: String,
    participant: String,
    /// Where the answer goes, and the guest's own word for the request.
    connection: u64,
    asked_as: String,
    /// The app took it.
    taken: bool,
    /// The end of our patience: for the answer first, then for the slot.
    until: Instant,
    free_at: Instant,
}

/// Whose requests the host takes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequestsFrom {
    /// Only of those with an invite of their own.
    #[default]
    Personal,
    All,
}

#[derive(Clone, Copy)]
pub(super) struct Allowed {
    pub from: RequestsFrom,
    /// The process group that was in front of the tab when the host said so: the agent's.
    front: i32,
}

pub(super) struct Room {
    /// `None`: guests may not ask for anything.
    pub requests: Option<Allowed>,
    /// Goes up with everything that stops requests or narrows who may ask, so that allowing them,
    /// which takes a look at the tab first, never undoes what came in between.
    stops: u64,
    allow_chat: bool,
    pub people: Vec<Participant>,
    waiting: Vec<Waiting>,
    /// Who was writing when the app was last told.
    typing_told: Vec<String>,
    /// People with the common token whom we did not know. A new key costs nothing, so the limits
    /// for each guest do not hold them back.
    pub newcomers: Bucket,
    /// Messages of all guests together.
    talked: Bucket,
    /// And their reactions.
    reacted: Bucket,
    chats: Chats,
    pub orders: orders::Orders,
    nudges: nudge::Nudges,
}

impl Default for Room {
    fn default() -> Self {
        Self {
            orders: orders::Orders::default(),
            nudges: nudge::Nudges::default(),
            requests: None,
            stops: 0,
            allow_chat: true,
            people: Vec::new(),
            waiting: Vec::new(),
            typing_told: Vec::new(),
            newcomers: Bucket::new(10, 10),
            talked: Bucket::new(20, 600),
            reacted: Bucket::new(40, 600),
            chats: Chats::default(),
        }
    }
}

/// A guest's request on its way to the app.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestRequest {
    pub request_id: String,
    pub share_id: String,
    pub terminal_id: String,
    pub at: i64,
    pub text: String,
    pub author: RequestAuthor,
    pub via: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RequestAuthor {
    pub id: String,
    pub name: String,
    /// `personal` or `common`.
    pub invite: &'static str,
}

impl std::fmt::Debug for GuestRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GuestRequest").field("request_id", &self.request_id).finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostRoom {
    All,
    Direct,
}

/// A chat message as the host sees it, with the guest at the other end of a 1:1.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct HostChatItem {
    pub id: String,
    pub at: i64,
    pub room: HostRoom,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer: Option<String>,
    pub from: ChatAuthor,
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<Reaction>,
}

impl std::fmt::Debug for HostChatItem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostChatItem").field("id", &self.id).field("room", &self.room).finish_non_exhaustive()
    }
}

/// The host as the one who wrote a message or reacted to one.
fn host_author(name: &str) -> ChatAuthor {
    ChatAuthor { id: "host".into(), name: name.to_string(), host: Some(true), common: None }
}

impl HostChatItem {
    fn for_guest(&self) -> ChatItem {
        ChatItem {
            id: self.id.clone(),
            at: self.at,
            room: if self.room == HostRoom::All { ChatRoom::All } else { ChatRoom::Host },
            from: self.from.clone(),
            text: self.text.clone(),
            reactions: self.reactions.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParticipantView {
    pub id: String,
    pub name: String,
    /// `personal` or `common`.
    pub invite: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_id: Option<String>,
    pub connected: bool,
    /// Requests are blocked with it.
    pub chat_muted: bool,
    pub waiting: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TalkError {
    NoShare,
    Paused,
    /// Requests were stopped while the host was allowing them.
    Cancelled,
    NoParticipant,
    ChatOff,
    Text(TextFault),
    /// A reaction that is not one emoji.
    NoEmoji,
    /// The message is not kept any more.
    MessageGone,
    /// It takes no more reactions, or its room does not.
    ReactionsFull,
    /// The OS gave no random bytes.
    Random,
}

/// Why a guest's text must not be typed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GateReason {
    /// Not live, or no such share any more.
    Paused,
    NotAllowed,
    /// This request was taken back, or is over, or was never taken.
    Withdrawn,
    /// Another program is in front than when the host allowed requests. They are off now.
    Changed,
    Shell,
    /// The system should know what runs there and does not say.
    Unknown,
}

/// Why requests were taken back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TakenBack {
    /// Who asked was thrown out or blocked, or lost the way in.
    Removed,
    Off,
    /// The share paused or ended.
    Paused,
    /// Something else runs in the tab.
    Changed,
}

/// Requests the app had taken and must not type any more, whatever is switched on later.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Withdrawn {
    pub share_id: String,
    pub request_ids: Vec<String>,
    pub why: TakenBack,
}

#[derive(Clone, Copy)]
pub(super) enum Whose<'a> {
    Everybodys,
    /// Of those who came with the common token.
    Common,
    Of(&'a str),
}

/// Whom [`Registry::kick`] found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kicked {
    /// Nothing was done yet: the invite has to be revoked.
    Personal,
    Common,
}

fn invite_word(common: bool) -> &'static str {
    if common { "common" } else { "personal" }
}

impl From<TextFault> for RefusedReason {
    fn from(fault: TextFault) -> Self {
        match fault {
            TextFault::Invalid => Self::Invalid,
            TextFault::TooLong => Self::TooLong,
        }
    }
}

impl Room {
    fn person(&self, id: &str) -> Option<&Participant> {
        self.people.iter().find(|p| p.id == id)
    }

    pub fn person_mut(&mut self, id: &str) -> Option<&mut Participant> {
        self.people.iter_mut().find(|p| p.id == id)
    }

    /// Who else is in with the same page, which may have an invite and the common token.
    fn same_page(&self, id: &str) -> impl Iterator<Item = &Participant> {
        let key = self.person(id).and_then(|p| p.key.as_ref());
        let id = id.to_string();
        self.people.iter().filter(move |p| p.key.is_some() && p.key.as_ref() == key && p.id != id)
    }

    fn may_ask(&self, id: &str) -> bool {
        let takes = |p: &Participant| match self.requests.map(|allowed| allowed.from) {
            None => false,
            Some(RequestsFrom::Personal) => !p.common && !p.muted,
            Some(RequestsFrom::All) => !p.muted,
        };
        self.person(id).is_some_and(takes)
    }

    /// The one of this personal invite, from the first time on.
    pub fn invited(&mut self, id: &str, name: &str) -> &mut Participant {
        let at = self.people.iter().position(|p| p.id == id).unwrap_or_else(|| {
            let name = (name.to_string(), name_key(name));
            self.people.push(Participant::new(id.to_string(), name, false, None));
            self.people.len() - 1
        });
        &mut self.people[at]
    }

    /// Somebody new with the common token. `taken`: the keys of names nobody else may have.
    pub fn newcomer(&mut self, id: String, name: &str, key: Option<String>, taken: &[String]) -> &mut Participant {
        self.make_room();
        let name = self.free_name(name, taken, None);
        self.people.push(Participant::new(id, name, true, key));
        let last = self.people.len() - 1;
        &mut self.people[last]
    }

    fn make_room(&mut self) {
        while self.people.iter().filter(|p| p.common).count() >= MAX_COMMON_PEOPLE {
            // One the host has muted stays as long as there is another; so does one who waits.
            let busy = |p: &Participant| p.muted || self.waiting.iter().any(|w| w.participant == p.id);
            let oldest = self.people.iter().filter(|p| p.common && p.gone.is_some()).min_by_key(|p| (busy(p), p.gone));
            let Some(id) = oldest.map(|p| p.id.clone()) else {
                return;
            };
            self.forget(&id);
            self.chats.forget(&id);
        }
    }

    /// The person and what waits for him, not what he said.
    pub fn forget(&mut self, id: &str) {
        self.people.retain(|p| p.id != id);
        self.waiting.retain(|w| w.participant != id);
    }

    /// `wanted`, with a number when somebody else than `except` has it, and its key. At most
    /// [`MAX_NAME_CHARS`] long. Everybody waits for this, so no key is made twice.
    fn free_name(&self, wanted: &str, taken: &[String], except: Option<&str>) -> (String, String) {
        let others = self.people.iter().filter(|p| Some(p.id.as_str()) != except).map(|p| &p.name_key);
        // Compared, not hashed: that would read all of every long key.
        let used: Vec<&String> = others.chain(taken).collect();
        let key = name_key(wanted);
        if !used.contains(&&key) {
            return (wanted.to_string(), key);
        }
        let (mut n, mut length, mut base, mut numbers) = (1, 0, String::new(), HashSet::<usize>::new());
        loop {
            n += 1;
            let suffix = format!(" ({n})");
            if suffix.len() != length {
                length = suffix.len();
                base = wanted.chars().take(MAX_NAME_CHARS - length).collect::<String>().trim_end().to_string();
                let key = name_key(&base);
                let number = |used: &&String| {
                    used.strip_prefix(key.as_str())?.strip_prefix(" (")?.strip_suffix(')')?.parse().ok()
                };
                numbers = used.iter().filter_map(number).collect();
            }
            if numbers.contains(&n) {
                continue;
            }
            // The numbers only save work. This is what counts.
            let name = format!("{base}{suffix}");
            let key = name_key(&name);
            if !used.contains(&&key) {
                return (name, key);
            }
        }
    }

    /// Self-chosen names make way for a new invite, or a new name of the host.
    pub fn make_way(&mut self, taken: &[String]) -> bool {
        let clashing = |p: &&Participant| p.common && taken.contains(&p.name_key);
        let ids: Vec<_> = self.people.iter().filter(clashing).map(|p| (p.id.clone(), p.name.clone())).collect();
        for (id, name) in &ids {
            let name = self.free_name(name, taken, Some(id));
            if let Some(person) = self.person_mut(id) {
                (person.name, person.name_key) = name;
            }
        }
        !ids.is_empty()
    }

    fn keep(&mut self, item: HostChatItem) {
        let people = &self.people;
        let left = |id: &str| people.iter().find(|p| p.id == id).map_or(Some(None), |p| p.gone.map(Some));
        self.chats.keep(item, left);
    }

    /// What this guest may see: the group room and the own 1:1, oldest first.
    pub fn chats_of(&self, id: &str) -> Vec<ChatItem> {
        self.chats.of(id)
    }

    fn all_chats(&self) -> Vec<HostChatItem> {
        self.chats.all()
    }

    pub fn views(&self, connected: impl Fn(&str) -> bool) -> Vec<ParticipantView> {
        let view = |p: &Participant| ParticipantView {
            id: p.id.clone(),
            name: p.name.clone(),
            invite: invite_word(p.common),
            invite_id: (!p.common).then(|| p.id.clone()),
            connected: connected(&p.id),
            chat_muted: p.muted,
            // Not the ones the app is being asked about: it counts for itself then.
            waiting: self.waiting.iter().filter(|w| w.taken && w.participant == p.id).count(),
        };
        self.people.iter().map(view).collect()
    }

    pub fn allows_chat(&self) -> bool {
        self.allow_chat
    }
}

fn refusal(id: String, reason: RefusedReason) -> ServerMsg {
    ServerMsg::Result { id, ok: false, reason: Some(reason), reference: None }
}

fn done(id: String, reference: String) -> ServerMsg {
    ServerMsg::Result { id, ok: true, reason: None, reference: Some(reference) }
}

/// Never waits. A guest whose mail piles up is as slow as one who does not read the output.
fn post(live: &BTreeMap<u64, Live>, connection: u64, msg: ServerMsg) {
    if let Some(guest) = live.get(&connection) {
        if matches!(guest.mail.try_send(msg), Err(tokio::sync::mpsc::error::TrySendError::Full(_))) {
            cut(guest, EndReason::Slow);
        }
    }
}

/// To everybody in the group room, or to the guest at the other end of a 1:1.
fn deliver(live: &BTreeMap<u64, Live>, share_id: &str, peer: Option<&str>, msg: &ServerMsg) {
    let to = |l: &Live| l.share_id == share_id && peer.is_none_or(|peer| peer == l.participant);
    let guests: Vec<_> = live.iter().filter(|(_, l)| to(l)).map(|(connection, _)| *connection).collect();
    for connection in guests {
        post(live, connection, msg.clone());
    }
}

/// The share and the participant behind a connection, unless it is being cut or the share is
/// paused.
fn speaker<'a>(inner: &'a mut Inner, connection: u64) -> Option<(&'a mut Entry, &'a BTreeMap<u64, Live>, String)> {
    let Inner { shares, live, .. } = inner;
    let guest = live.get(&connection).filter(|l| l.kill.borrow().is_none())?;
    let entry = shares.get_mut(&guest.share_id).filter(|e| !e.paused)?;
    entry.room.person(&guest.participant)?;
    Some((entry, live, guest.participant.clone()))
}

impl Registry {
    /// Tells everybody in the share what has changed for them, and the app who is writing.
    pub(super) fn refresh(&self, inner: &mut Inner, share_id: &str) {
        let Inner { shares, live, .. } = inner;
        let Some(Entry { room, paused, .. }) = shares.get_mut(share_id) else {
            return;
        };
        let here = || live.values().filter(|l| l.share_id == share_id);
        let mut people = Vec::<Person>::new();
        for guest in here() {
            if people.iter().any(|p| p.id == guest.participant) {
                continue;
            }
            if let Some(p) = room.person(&guest.participant) {
                people.push(Person { id: p.id.clone(), name: p.name.clone(), common: p.common.then_some(true) });
            }
        }
        let people = Arc::new(people);
        let writing = room.people.iter().filter(|p| p.typing_until.is_some());
        let typing: Vec<String> = writing.map(|p| p.id.clone()).collect();
        for guest in here() {
            let Some(person) = room.person(&guest.participant) else {
                continue;
            };
            let perm = Perm {
                request: !*paused && room.may_ask(&person.id),
                chat: room.allow_chat && !person.muted,
                nudge: !*paused && room.may_nudge(&person.id),
            };
            super::registry::replace_if_new(&guest.perm, perm);
            super::registry::replace_if_new(&guest.people, people.clone());
            let others = typing.iter().filter(|id| **id != guest.participant).cloned().collect();
            super::registry::replace_if_new(&guest.typing, others);
        }
        if typing != room.typing_told {
            room.typing_told.clone_from(&typing);
            self.emit(ShareEvent::Typing { share_id: share_id.to_string(), ids: typing });
        }
    }

    /// For a share that is gone: nobody writes there any more.
    pub(super) fn typing_ended(&self, share_id: &str, room: &Room) {
        if !room.typing_told.is_empty() {
            self.emit(ShareEvent::Typing { share_id: share_id.to_string(), ids: Vec::new() });
        }
    }

    /// Takes requests back for good. The app is told of those it had taken, and their guests that they
    /// are cancelled. Of the others it gets no yes any more, and those guests are told `reason`.
    /// `None` for guests who are being cut: they are told nothing.
    pub(super) fn take_back(
        &self,
        entry: &mut Entry,
        live: &BTreeMap<u64, Live>,
        whose: Whose<'_>,
        why: TakenBack,
        reason: Option<RefusedReason>,
    ) {
        let Room { people, waiting, .. } = &mut entry.room;
        let theirs = |w: &Waiting| match whose {
            Whose::Everybodys => true,
            Whose::Common => people.iter().any(|p| p.common && p.id == w.participant),
            Whose::Of(id) => w.participant == id,
        };
        let (back, stay): (Vec<_>, Vec<_>) = std::mem::take(waiting).into_iter().partition(theirs);
        *waiting = stay;
        let mut request_ids = Vec::new();
        for request in back {
            if let Some(reason) = reason {
                // What the app writes into the history of those it had.
                let reason = if request.taken { RefusedReason::Cancelled } else { reason };
                post(live, request.connection, refusal(request.asked_as, reason));
            }
            if request.taken {
                request_ids.push(request.id);
            }
        }
        if !request_ids.is_empty() {
            let share_id = entry.share.share_id.clone();
            self.emit(ShareEvent::Withdrawn(Withdrawn { share_id, request_ids, why }));
        }
    }

    /// No more requests until the host allows them again.
    pub(super) fn stop_requests(
        &self,
        entry: &mut Entry,
        live: &BTreeMap<u64, Live>,
        why: TakenBack,
        reason: RefusedReason,
    ) {
        entry.room.requests = None;
        entry.room.stops += 1;
        entry.room.people.iter_mut().for_each(|p| p.typing_until = None);
        self.take_back(entry, live, Whose::Everybodys, why, Some(reason));
    }

    /// Those with the common token may not ask any more, or not yet.
    fn only_invited(&self, entry: &mut Entry, live: &BTreeMap<u64, Live>) {
        entry.room.people.iter_mut().filter(|p| p.common).for_each(|p| p.typing_until = None);
        self.take_back(entry, live, Whose::Common, TakenBack::Off, Some(RefusedReason::NotAllowed));
    }

    /// The common token lets in other people than before. The host said yes to everyone when it was
    /// those, so from now on only personal guests may ask, until the host says it again.
    pub(super) fn others_may_come(&self, entry: &mut Entry, live: &BTreeMap<u64, Live>) {
        entry.room.stops += 1;
        if let Some(now) = entry.room.requests.as_mut().filter(|now| now.from == RequestsFrom::All) {
            now.from = RequestsFrom::Personal;
            self.only_invited(entry, live);
        }
    }

    /// The first half of allowing requests: the app has to look what is in front of the tab, and
    /// passes the answer on to [`Registry::allow_requests_of`]. `None` when nothing is left to do,
    /// because fewer guests than now may ask: no look may stand in the way of that. Either way the
    /// looks that are still under way for earlier calls count for nothing any more.
    pub fn before_allowing(&self, share_id: &str, from: RequestsFrom) -> Result<Option<u64>, TalkError> {
        let mut stops = None;
        self.change(share_id, |entry, live| {
            if entry.paused {
                return Err(TalkError::Paused);
            }
            entry.room.stops += 1;
            match &mut entry.room.requests {
                Some(now) if now.from == RequestsFrom::All && from == RequestsFrom::Personal => {
                    now.from = from;
                    self.only_invited(entry, live);
                }
                _ => stops = Some(entry.room.stops),
            }
            Ok(())
        })?;
        Ok(stops)
    }

    /// `front`: the process group in front of the tab. `stops`: from [`Registry::before_allowing`].
    pub fn allow_requests_of(
        &self,
        share_id: &str,
        from: RequestsFrom,
        front: i32,
        stops: u64,
    ) -> Result<(), TalkError> {
        self.change(share_id, |entry, live| {
            if entry.paused {
                return Err(TalkError::Paused);
            }
            if entry.room.stops != stops {
                return Err(TalkError::Cancelled);
            }
            // What waits was meant for the program before.
            if entry.room.requests.is_some_and(|now| now.front != front) {
                self.stop_requests(entry, live, TakenBack::Changed, RefusedReason::Cancelled);
            }
            entry.room.requests = Some(Allowed { from, front });
            if from == RequestsFrom::Personal {
                self.only_invited(entry, live);
            }
            Ok(())
        })
    }

    /// Takes back everything that waits, too.
    pub fn forbid_requests(&self, share_id: &str) -> Result<(), TalkError> {
        self.change(share_id, |entry, live| {
            if entry.paused {
                return Err(TalkError::Paused);
            }
            self.stop_requests(entry, live, TakenBack::Off, RefusedReason::NotAllowed);
            Ok(())
        })
    }

    #[cfg(test)]
    pub fn allow_requests(&self, share_id: &str, on: bool) -> Result<(), TalkError> {
        if !on {
            return self.forbid_requests(share_id);
        }
        match self.before_allowing(share_id, RequestsFrom::All)? {
            Some(stops) => self.allow_requests_of(share_id, RequestsFrom::All, 100, stops),
            None => Ok(()),
        }
    }

    pub fn allow_chat(&self, share_id: &str, on: bool) -> Result<(), TalkError> {
        self.change(share_id, |entry, _| {
            entry.room.allow_chat = on;
            Ok(())
        })
    }

    /// Blocks everything this guest sends, chat and requests, and takes back what waits. With the
    /// common token, which a personal guest may have too, he could come back as somebody else. So
    /// that takes nobody new from then on, also after he is unblocked, until the host opens it.
    /// Both ways it goes for whoever else is in with the same page now.
    pub fn mute(&self, share_id: &str, participant: &str, muted: bool) -> Result<(), TalkError> {
        self.change(share_id, |entry, live| {
            entry.room.person(participant).ok_or(TalkError::NoParticipant)?;
            let mut ids: Vec<_> = entry.room.same_page(participant).map(|p| p.id.clone()).collect();
            ids.push(participant.to_string());
            for id in &ids {
                let Some(person) = entry.room.person_mut(id) else { continue };
                person.muted = muted;
                if muted {
                    person.typing_until = None;
                    let reason = Some(RefusedReason::NotAllowed);
                    self.take_back(entry, live, Whose::Of(id), TakenBack::Removed, reason);
                }
            }
            if let Some(token) = entry.share.common.as_mut().filter(|_| muted) {
                token.open = false;
            }
            Ok(())
        })
    }

    fn change(
        &self,
        share_id: &str,
        change: impl FnOnce(&mut Entry, &BTreeMap<u64, Live>) -> Result<(), TalkError>,
    ) -> Result<(), TalkError> {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        change(shares.get_mut(share_id).ok_or(TalkError::NoShare)?, live)?;
        self.refresh(&mut inner, share_id);
        self.emit(ShareEvent::Changed);
        Ok(())
    }

    /// Throws somebody with the common token out, whose key opens nothing until the share ends.
    /// A personal guest is only named, see [`Registry::revoke`].
    pub fn kick(&self, share_id: &str, participant: &str) -> Result<Kicked, TalkError> {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let entry = shares.get_mut(share_id).ok_or(TalkError::NoShare)?;
        let person = entry.room.person(participant).ok_or(TalkError::NoParticipant)?;
        if !person.common {
            return Ok(Kicked::Personal);
        }
        self.throw_out(entry, live, participant);
        self.refresh(&mut inner, share_id);
        self.emit(ShareEvent::Changed);
        Ok(Kicked::Common)
    }

    /// His key opens nothing any more. A new one costs him nothing, so the common token takes
    /// nobody new until the host opens it again. The same for a personal guest whose key we do not
    /// know, now or since the app started: he may have the common token as well.
    pub(super) fn throw_out(&self, entry: &mut Entry, live: &BTreeMap<u64, Live>, participant: &str) {
        let key = entry.room.person(participant).and_then(|p| p.key.clone());
        let mut out: Vec<_> = entry.room.same_page(participant).filter(|p| p.common).map(|p| p.id.clone()).collect();
        out.push(participant.to_string());
        for id in &out {
            self.take_back(entry, live, Whose::Of(id), TakenBack::Removed, None);
            entry.room.forget(id);
            live.values().filter(|l| l.participant == *id).for_each(|l| cut(l, EndReason::Revoked));
        }
        if let Some(token) = &mut entry.share.common {
            token.open = false;
        }
        let kicked = &mut entry.share.kicked.0;
        kicked.extend(key.filter(|key| !kicked.contains(key)));
    }

    /// Why the app must not type this request now, `None` when nothing here speaks against it.
    pub fn shut(&self, share_id: &str, request_id: &str) -> Option<GateReason> {
        self.closed(share_id, Some(request_id))
    }

    /// The same for a text of the host's own, which has no request here.
    pub fn shut_for_host(&self, share_id: &str) -> Option<GateReason> {
        self.closed(share_id, None)
    }

    fn closed(&self, share_id: &str, request_id: Option<&str>) -> Option<GateReason> {
        let inner = self.lock();
        let Some(Entry { room, .. }) = inner.shares.get(share_id).filter(|e| !e.paused) else {
            return Some(GateReason::Paused);
        };
        if room.requests.is_none() {
            return Some(GateReason::NotAllowed);
        }
        let taken = request_id.is_none_or(|id| room.waiting.iter().any(|w| w.taken && w.id == id));
        (!taken).then_some(GateReason::Withdrawn)
    }

    /// Whether this process group in front of the tab is another one than when the host allowed
    /// requests. That was for the agent of then, so they are off from now on.
    pub fn front_changed(&self, share_id: &str, front: i32) -> bool {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let other = |e: &Entry| e.room.requests.is_some_and(|allowed| allowed.front != front);
        let Some(entry) = shares.get_mut(share_id).filter(|e| other(e)) else {
            return false;
        };
        self.stop_requests(entry, live, TakenBack::Changed, RefusedReason::Cancelled);
        self.refresh(&mut inner, share_id);
        self.emit(ShareEvent::Changed);
        true
    }

    /// A guest asks for something to be typed. The answer comes through its mail.
    pub fn request(&self, connection: u64, asked_as: &str, text: &str) {
        self.request_at(connection, asked_as, text, Instant::now());
    }

    pub(super) fn request_at(&self, connection: u64, asked_as: &str, text: &str, now: Instant) {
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
            let own = room.waiting.iter().filter(|w| w.participant == id).count();
            let all = room.waiting.len();
            let person = room.person_mut(&id).ok_or(RefusedReason::NotAllowed)?;
            let places = if person.common { MAX_SHARE_WAITING - KEPT_WAITING } else { MAX_SHARE_WAITING };
            let full = own >= MAX_WAITING || all >= places;
            if !person.requests.take(now) || person.cancels_too_much(now) {
                return Err(RefusedReason::Rate);
            }
            let text = clean_text(text, MAX_REQUEST_CHARS)?;
            if full {
                return Err(RefusedReason::QueueFull);
            }
            let author = RequestAuthor { id: id.clone(), name: person.name.clone(), invite: invite_word(person.common) };
            Ok((text, author, random_id::<12>().map_err(|_| RefusedReason::NoWriter)?))
        })();
        match checked {
            Err(reason) => post(live, connection, refusal(asked_as.to_string(), reason)),
            Ok((text, author, request_id)) => {
                room.waiting.push(Waiting {
                    id: request_id.clone(),
                    participant: id,
                    connection,
                    asked_as: asked_as.to_string(),
                    taken: false,
                    until: now + patience.answer,
                    free_at: now + patience.slot,
                });
                self.emit(ShareEvent::Request(GuestRequest {
                    request_id,
                    share_id: entry.share.share_id.clone(),
                    terminal_id: entry.share.terminal_id.clone(),
                    at: now_ms(),
                    text,
                    author,
                    via: "web",
                }));
                inner.to_tidy.send_replace(());
            }
        }
    }

    /// The app's answer. False when it comes too late: the guest was told otherwise, or the
    /// request was taken back, and it must never be typed. So it is for a second answer.
    pub fn answer_request(&self, request_id: &str, refused: Option<RefusedReason>) -> bool {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        for entry in shares.values_mut() {
            let waiting = &mut entry.room.waiting;
            let Some(at) = waiting.iter().position(|w| w.id == request_id && !w.taken) else {
                continue;
            };
            if let Some(reason) = refused {
                let Waiting { asked_as, connection, .. } = waiting.remove(at);
                post(live, connection, refusal(asked_as, reason));
                return true;
            }
            let request = &mut waiting[at];
            request.taken = true;
            request.until = request.free_at;
            post(live, request.connection, done(request.asked_as.clone(), request.id.clone()));
            self.emit(ShareEvent::Changed);
            return true;
        }
        false
    }

    /// It was typed or refused: the guest may ask for something else, and hears it with a second
    /// answer, because the history may have no row of it. Nothing happens when it is known already.
    pub fn request_done(&self, request_id: &str, refused: Option<RefusedReason>) {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        for entry in shares.values_mut() {
            let waiting = &mut entry.room.waiting;
            let Some(at) = waiting.iter().position(|w| w.id == request_id && w.taken) else {
                continue;
            };
            let Waiting { id, asked_as, connection, .. } = waiting.remove(at);
            post(live, connection, match refused {
                Some(reason) => refusal(asked_as, reason),
                None => done(asked_as, id),
            });
            self.emit(ShareEvent::Changed);
            return;
        }
    }

    /// The window starts anew, and has forgotten what it had taken: nobody will say how that ended.
    /// What it has not answered yet stays.
    pub fn free_taken_requests(&self) {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let mut freed = false;
        for entry in shares.values_mut() {
            entry.room.waiting.retain(|w| {
                if w.taken {
                    post(live, w.connection, refusal(w.asked_as.clone(), RefusedReason::Cancelled));
                }
                freed |= w.taken;
                !w.taken
            });
        }
        if freed {
            self.emit(ShareEvent::Changed);
        }
    }

    pub fn typing(&self, connection: u64, on: bool) {
        self.typing_at(connection, on, Instant::now());
    }

    pub(super) fn typing_at(&self, connection: u64, on: bool, now: Instant) {
        let mut inner = self.lock();
        let until = now + inner.patience.typing;
        let Some((entry, _, id)) = speaker(&mut inner, connection) else {
            return;
        };
        let share_id = entry.share.share_id.clone();
        let allowed = entry.room.may_ask(&id);
        let Some(person) = entry.room.person_mut(&id).filter(|_| allowed) else {
            return;
        };
        // There is never more than one end for each start, so only those are counted.
        if on && !person.typed.take(now) {
            return;
        }
        let before = std::mem::replace(&mut person.typing_until, on.then_some(until));
        if before.is_some() != on {
            self.refresh(&mut inner, &share_id);
        }
        if on {
            inner.to_tidy.send_replace(());
        }
    }

    /// Ends what has lasted too long. When to look again, `None` when nothing is under way.
    pub fn tidy(&self, now: Instant) -> Option<Instant> {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let (mut next, mut to_refresh, mut freed) = (None::<Instant>, Vec::new(), false);
        for (share_id, Entry { room, .. }) in shares {
            let (over, waiting): (Vec<_>, Vec<_>) =
                std::mem::take(&mut room.waiting).into_iter().partition(|w| w.until <= now);
            room.waiting = waiting;
            for request in over {
                freed |= request.taken;
                let reason = if request.taken { RefusedReason::Cancelled } else { RefusedReason::NoWriter };
                post(live, request.connection, refusal(request.asked_as, reason));
            }
            for person in &mut room.people {
                if person.typing_until.is_some_and(|until| until <= now) {
                    person.typing_until = None;
                    to_refresh.push(share_id.clone());
                }
            }
            room.orders.refuse_late(live, now);
            let waits = room.waiting.iter().map(|w| w.until).chain(room.orders.ends());
            next = waits.chain(room.people.iter().filter_map(|p| p.typing_until)).chain(next).min();
        }
        for share_id in to_refresh {
            self.refresh(&mut inner, &share_id);
        }
        if freed {
            self.emit(ShareEvent::Changed);
        }
        next
    }

    /// Changes when something new needs [`Registry::tidy`].
    pub fn to_tidy(&self) -> tokio::sync::watch::Receiver<()> {
        self.lock().to_tidy.subscribe()
    }

    /// A guest's chat message. The answer, and the message itself, come through its mail.
    pub fn chat(&self, connection: u64, asked_as: &str, room: ChatRoom, text: &str) {
        self.chat_at(connection, asked_as, room, text, Instant::now());
    }

    pub(super) fn chat_at(&self, connection: u64, asked_as: &str, to: ChatRoom, text: &str, now: Instant) {
        let mut inner = self.lock();
        let Some((entry, live, id)) = speaker(&mut inner, connection) else {
            return;
        };
        let room = &mut entry.room;
        let allowed = room.allow_chat;
        let checked = (|| {
            let person = room.person_mut(&id).filter(|p| allowed && !p.muted).ok_or(RefusedReason::NotAllowed)?;
            if !person.chats.take(now) {
                return Err(RefusedReason::Rate);
            }
            let text = clean_chat_text(text, MAX_CHAT_CHARS)?;
            let (place, peer) = match to {
                ChatRoom::All => (HostRoom::All, None),
                ChatRoom::Host => (HostRoom::Direct, Some(id.clone())),
            };
            let from = person.author();
            if !room.talked.take(now) {
                return Err(RefusedReason::Rate);
            }
            let id = random_id::<12>().map_err(|_| RefusedReason::Invalid)?;
            Ok(HostChatItem { id, at: now_ms(), room: place, peer, from, text, reactions: Vec::new() })
        })();
        match checked {
            Err(reason) => post(live, connection, refusal(asked_as.to_string(), reason)),
            Ok(item) => {
                post(live, connection, done(asked_as.to_string(), item.id.clone()));
                self.pass_on(entry, live, item);
            }
        }
    }

    fn pass_on(&self, entry: &mut Entry, live: &BTreeMap<u64, Live>, item: HostChatItem) {
        let share_id = &entry.share.share_id;
        deliver(live, share_id, item.peer.as_deref(), &ServerMsg::Chat { item: item.for_guest() });
        entry.room.keep(item.clone());
        self.emit(ShareEvent::Chat { share_id: share_id.clone(), item });
    }

    /// The host's own message, to everybody or to one participant.
    pub fn host_chat(&self, share_id: &str, to: Option<&str>, text: &str) -> Result<HostChatItem, TalkError> {
        let mut inner = self.lock();
        let Inner { shares, live, host_name, .. } = &mut *inner;
        let entry = shares.get_mut(share_id).ok_or(TalkError::NoShare)?;
        if entry.paused {
            return Err(TalkError::Paused);
        }
        if !entry.room.allow_chat {
            return Err(TalkError::ChatOff);
        }
        if to.is_some_and(|id| entry.room.person(id).is_none()) {
            return Err(TalkError::NoParticipant);
        }
        let item = HostChatItem {
            text: clean_chat_text(text, MAX_CHAT_CHARS).map_err(TalkError::Text)?,
            id: random_id::<12>().map_err(|_| TalkError::Random)?,
            at: now_ms(),
            room: if to.is_some() { HostRoom::Direct } else { HostRoom::All },
            peer: to.map(str::to_string),
            from: host_author(host_name),
            reactions: Vec::new(),
        };
        self.pass_on(entry, live, item.clone());
        Ok(item)
    }

    /// Everything in memory, oldest first.
    pub fn chats(&self, share_id: &str) -> Result<Vec<HostChatItem>, TalkError> {
        self.lock().shares.get(share_id).map(|e| e.room.all_chats()).ok_or(TalkError::NoShare)
    }

    /// The host's name, which no guest may take.
    pub fn set_host_name(&self, name: &str) {
        let mut inner = self.lock();
        inner.host_name = name.to_string();
        let key = name_key(name);
        let share_ids: Vec<_> = inner.shares.keys().cloned().collect();
        for share_id in share_ids {
            self.make_way(&mut inner, &share_id, &key);
        }
    }

    /// Nobody with a self-chosen name keeps one that is this one now.
    pub(super) fn make_way(&self, inner: &mut Inner, share_id: &str, key: &str) {
        let host = name_key(&inner.host_name);
        let Some(entry) = inner.shares.get_mut(share_id) else {
            return;
        };
        let taken = entry.taken_names(host);
        if taken.iter().any(|name| name == key) && entry.room.make_way(&taken) {
            self.refresh(inner, share_id);
            self.emit(ShareEvent::Changed);
        }
    }

    #[cfg(test)]
    pub(super) fn set_patience(&self, patience: Patience) {
        self.lock().patience = patience;
    }
}

#[cfg(test)]
#[path = "talk_tests.rs"]
mod tests;
