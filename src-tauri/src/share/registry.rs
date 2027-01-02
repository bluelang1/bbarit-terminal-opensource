//! Who may watch which terminal: shares, their personal invites, and the connections open on
//! them right now.
//!
//! One lock covers checking a token and registering its connection, so a revoke can never slip
//! in between: it either makes the token invalid first or finds the connection and cuts it.
//!
//! Saving is left to a subscriber: on every [`ShareEvent::Changed`] (or a lagged receiver) it
//! writes [`Registry::stored`] somewhere, and gives that back to [`Registry::load`] at startup.

use super::talk::{GuestRequest, HostChatItem, Participant, ParticipantView, Patience, Perm, Room, TakenBack, Whose};
use super::talk::MAX_MAIL;
use super::tls::PrivateTls;
use super::words::{clean_own_name, is_guest_key, name_key};
use super::{ChatItem, EndReason, HistoryItem, Person, RefusedReason, ServerMsg, Status};
use crate::agent_gateway::ct_eq;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rand::RngCore as _;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::net::Ipv4Addr;
use std::ops::RangeInclusive;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, watch};

/// How many people may be connected with the common token at once. Each has one connection.
pub const COMMON_MAX: RangeInclusive<usize> = 2..=50;
const COMMON_MAX_DEFAULT: usize = 10;

/// Usable (not revoked) invites per tab.
pub const MAX_INVITES: usize = 20;
pub const MAX_NAME_CHARS: usize = 60;
const EVENT_CAPACITY: usize = 256;

/// How often one invite may connect: each time costs a full copy of the screen.
pub const MAX_CONNECTS: usize = 6;
const CONNECT_WINDOW: Duration = Duration::from_secs(60);

/// What a guest gets of the request history: the newest items, long texts cut.
pub const MAX_HISTORY_ITEMS: usize = 200;
pub const MAX_HISTORY_TEXT_CHARS: usize = 2_000;
/// Ids and the status kind are short words of ours.
const MAX_WORD_CHARS: usize = 64;

/// A shared tab, in the form that is saved. It holds token hashes, never tokens.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub terminal_id: String,
    pub share_id: String,
    pub tab_name: String,
    pub cli_type: String,
    #[serde(flatten)]
    pub reach: Reach,
    pub invites: Vec<Invite>,
    /// Missing in what app versions without a common token saved. One that cannot be read is
    /// left out, so that it does not cost the personal invites.
    #[serde(default, deserialize_with = "readable", skip_serializing_if = "Option::is_none")]
    pub common: Option<Common>,
    /// Keys of guests of the common token that open nothing any more, whatever the token is.
    #[serde(default, skip_serializing_if = "KickedKeys::is_empty")]
    pub kicked: KickedKeys,
}

/// One token for everybody who gets it. Its guests choose their names.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Common {
    /// SHA-256 of the token, base64url.
    pub token_hash: String,
    /// Within [`COMMON_MAX`].
    pub max: usize,
    /// Milliseconds since the epoch.
    pub created_at: i64,
    /// False since somebody was thrown out: only people we know get in, until the host opens it
    /// again. Missing in what earlier builds saved.
    #[serde(default = "yes")]
    pub open: bool,
}

fn yes() -> bool {
    true
}

impl std::fmt::Debug for Common {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut shown = f.debug_struct("Common");
        shown.field("max", &self.max).field("created_at", &self.created_at).finish_non_exhaustive()
    }
}

fn readable<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Common>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(value)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// Hashes, in the same form as those of tokens.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct KickedKeys(pub Vec<String>);

impl KickedKeys {
    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl std::fmt::Debug for KickedKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} kicked", self.0.len())
    }
}

/// From where a share can be watched, besides this computer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "SavedReach", into = "SavedReach")]
pub enum Reach {
    /// Through the tunnel, so from anywhere.
    Tunnel,
    /// At this address of ours, by those in the same private network, and encrypted like this.
    Private(Ipv4Addr, PrivateTls),
    /// From nowhere else.
    Local,
}

impl Reach {
    /// The word the app's windows know it by.
    pub fn name(self) -> &'static str {
        match self {
            Self::Tunnel => "tunnel",
            Self::Private(..) => "private",
            Self::Local => "local",
        }
    }

    pub fn private_address(self) -> Option<Ipv4Addr> {
        match self {
            Self::Private(address, _) => Some(address),
            _ => None,
        }
    }

    pub fn private_tls(self) -> Option<PrivateTls> {
        match self {
            Self::Private(_, tls) => Some(tls),
            _ => None,
        }
    }

    /// What a live share becomes with one more invite. That can open a local share, and one for
    /// this computer changes nothing. `None`: the guests it has would lose their link.
    pub fn with(self, new: Self) -> Option<Self> {
        match (self, new) {
            (Self::Local, _) => Some(new),
            (_, Self::Local) => Some(self),
            _ => (self == new).then_some(self),
        }
    }
}

/// Words that say nothing we know mean the narrowest reach.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedReach {
    /// Missing in what app versions without private networks saved.
    #[serde(default)]
    reach: Option<String>,
    #[serde(default)]
    private_address: Option<String>,
    /// Missing in what app versions without HTTPS saved: they had plain http only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_tls: Option<String>,
    /// All that the versions before those read. They must not take a private share for a public one, so it
    /// is true for every share but a public one.
    #[serde(default)]
    local_only: bool,
}

impl From<SavedReach> for Reach {
    fn from(saved: SavedReach) -> Self {
        let address = saved.private_address.and_then(|a| a.parse().ok());
        let tls = saved.private_tls.map_or(Some(PrivateTls::Off), |tls| PrivateTls::named(&tls));
        match (saved.reach.as_deref(), address, tls) {
            (None, ..) if !saved.local_only => Self::Tunnel,
            (Some("tunnel"), ..) => Self::Tunnel,
            (Some("private"), Some(address), Some(tls)) => Self::Private(address, tls),
            _ => Self::Local,
        }
    }
}

impl From<Reach> for SavedReach {
    fn from(reach: Reach) -> Self {
        Self {
            reach: Some(reach.name().into()),
            private_address: reach.private_address().map(|a| a.to_string()),
            private_tls: reach.private_tls().map(|tls| tls.name().into()),
            local_only: reach != Reach::Tunnel,
        }
    }
}

/// How a guest got to the server.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Way {
    /// Straight to the loopback address.
    Local,
    /// Through the tunnel, or anything else that passes requests on.
    Public,
    /// Straight to this private address of ours, encrypted like this. A share with HTTPS never
    /// opens for a connection that was accepted without, not even while its listener changes.
    Private(Ipv4Addr, PrivateTls),
}

/// One person's access to one tab. For storage only; everybody else gets an [`InviteView`].
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub id: String,
    /// Chosen by the host, so a guest cannot pose as somebody else.
    pub name: String,
    /// SHA-256 of the token, base64url.
    pub token_hash: String,
    /// Milliseconds since the epoch.
    pub created_at: i64,
    pub revoked_at: Option<i64>,
}

impl std::fmt::Debug for Invite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Invite")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("token_hash", &"[hidden]")
            .field("created_at", &self.created_at)
            .field("revoked_at", &self.revoked_at)
            .finish()
    }
}

/// A plain token. `Debug` hides it; there is no `Display` and no `Serialize`.
#[derive(Clone)]
pub struct Token(String);

impl Token {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token([hidden])")
    }
}

#[derive(Clone, Debug)]
pub struct NewInvite {
    pub share_id: String,
    pub invite_id: String,
    pub token: Token,
}

#[derive(Clone, Debug)]
pub struct NewShare<'a> {
    pub terminal_id: &'a str,
    pub tab_name: &'a str,
    pub cli_type: &'a str,
    pub guest_name: &'a str,
    /// Counts when it starts the share. For a later invite see [`Reach::with`].
    pub reach: Reach,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CreateError {
    /// A plain shell is never shared.
    Shell,
    BadName,
    /// The share was loaded from storage and the host has not resumed it.
    Paused,
    TooManyInvites,
    /// The share is live in another way, see [`Reach::with`].
    OtherReach,
    /// The OS gave no random bytes.
    Random,
}

impl std::fmt::Display for CreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Shell => "a plain shell tab cannot be shared",
            Self::BadName => "the guest name is empty, too long or has control characters",
            Self::Paused => "this share is paused; resume it first",
            Self::TooManyInvites => "this tab already has the maximum number of invites",
            Self::OtherReach => "this tab is shared in another way; pause it and resume it in the new one",
            Self::Random => "no random bytes from the operating system",
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// The token does not open this share. Deliberately says nothing about why.
    Token,
    /// A valid token, but it connected [`MAX_CONNECTS`] times within a minute. The connection it
    /// may already have stays.
    TooOften,
    /// A valid token, but the host paused the share.
    Paused,
    /// The common token, and as many others as the host allows are connected with it.
    Full,
    /// The common token, and somebody we do not know who gave no usable name.
    Name,
    /// The common token, and somebody we do not know while it takes nobody new.
    Closed,
}

/// What a guest says of himself. No `Debug`: it holds the token.
#[derive(Clone, Copy)]
pub struct Caller<'a> {
    pub token: &'a str,
    /// These two count only with the common token.
    pub guest: Option<&'a str>,
    pub name: Option<&'a str>,
}

impl<'a> From<&'a str> for Caller<'a> {
    fn from(token: &'a str) -> Self {
        Self { token, guest: None, name: None }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuestRef {
    pub terminal_id: String,
    pub share_id: String,
    /// For a personal invite its id.
    pub participant_id: String,
    pub name: String,
    /// Came with the common token.
    pub common: bool,
}

/// What the host is told. Per participant, `Connected` and `Disconnected` always alternate;
/// `Replaced` comes in between and means "still connected, but from a new connection"; it is
/// reported once a minute per participant at most.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ShareEvent {
    Connected(GuestRef),
    Replaced(GuestRef),
    /// `reason` is empty when the guest left by itself or broke the protocol.
    Disconnected(GuestRef, Option<EndReason>),
    /// Shares, invites, participants or what they may do changed: read [`Registry::stored`] and
    /// [`Registry::states`] again.
    Changed,
    /// For the main window alone, which has to answer in time.
    Request(GuestRequest),
    /// For the main window too.
    Withdrawn(super::talk::Withdrawn),
    /// What the author of a waiting request wants. For the main window, which has to answer.
    Order(super::talk::GuestOrder),
    /// The participants who are writing a request now.
    Typing { share_id: String, ids: Vec<String> },
    Chat { share_id: String, item: HostChatItem },
    /// Somebody reacted to a chat message, or took it back.
    Reaction { share_id: String, change: super::ReactionChange },
    /// A guest calls the host to the tab. For the main window, which shows it.
    Nudge(super::talk::Nudge),
    /// The agent of a share began or stopped waiting for an answer: read [`Registry::states`] again.
    /// Nothing that is saved changed.
    Asks,
}

/// A share as the UI and commands may see it: no tokens and no hashes.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareView {
    pub terminal_id: String,
    pub share_id: String,
    pub tab_name: String,
    pub cli_type: String,
    pub reach: Reach,
    pub paused: bool,
    pub invites: Vec<InviteView>,
    pub allow_requests: bool,
    /// `Personal` while they are off.
    pub requests_from: super::talk::RequestsFrom,
    pub allow_chat: bool,
    /// Guests may call the host while the agent waits for an answer.
    pub allow_nudge: bool,
    /// The number of the question that the agent waits with, see [`Room::question`].
    pub question: Option<u64>,
    pub participants: Vec<ParticipantView>,
    pub common: Option<CommonView>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommonView {
    pub created_at: i64,
    pub max: usize,
    /// People, which is what `max` limits.
    pub connected: usize,
    /// False: nobody new gets in, see [`Common::open`].
    pub open: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteView {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
    pub connected: bool,
}

pub(super) struct Entry {
    pub share: Share,
    pub paused: bool,
    /// Who was here and what they said. Gone with the share, and with the app.
    pub room: Room,
    /// The plain common token, only when it was made in this run.
    common_token: Option<Token>,
    status: watch::Sender<Option<Status>>,
    history: watch::Sender<Arc<Vec<HistoryItem>>>,
    /// Changes when the app says the terminal started (again).
    started: watch::Sender<()>,
}

impl Entry {
    /// The keys of the names that a guest cannot choose. `host`: the key of the host's name.
    pub fn taken_names(&self, host: String) -> Vec<String> {
        let invited = self.share.invites.iter().filter(|i| i.revoked_at.is_none()).map(|i| name_key(&i.name));
        invited.chain([host]).filter(|key| !key.is_empty()).collect()
    }

    /// The agent asks something, as the app said last. Only the host may answer it.
    pub fn waits_for_host(&self) -> bool {
        self.status.borrow().as_ref().is_some_and(|status| status.state == super::StatusKind::Blocked)
    }

    /// Nobody could get in any more.
    fn is_useless(&self) -> bool {
        self.share.common.is_none() && self.share.invites.iter().all(|i| i.revoked_at.is_some())
    }

    /// Who has this key, or somebody new.
    fn common_guest(
        &mut self,
        caller: Caller<'_>,
        host: String,
        live: &BTreeMap<u64, Live>,
        now: Instant,
    ) -> Result<&mut Participant, Refused> {
        let (max, open) = self.share.common.as_ref().map_or((0, false), |c| (c.max, c.open));
        if caller.guest.is_some_and(|key| !is_guest_key(key)) {
            return Err(Refused::Token);
        }
        // Without a key it is somebody new each time.
        let key = caller.guest.map(hash);
        if key.as_ref().is_some_and(|key| self.share.kicked.0.contains(key)) {
            return Err(Refused::Token);
        }
        let known = self.room.people.iter().position(|p| p.common && p.key.is_some() && p.key == key);
        if known.is_none() && !open {
            return Err(Refused::Closed);
        }
        // His own connection is the one that this one takes the place of.
        let own = known.map(|at| self.room.people[at].id.as_str());
        let other = |l: &&Live| l.counts_as_common(&self.share.share_id) && Some(l.participant.as_str()) != own;
        let full = live.values().filter(other).count() >= max;
        if let Some(at) = known {
            return if full { Err(Refused::Full) } else { Ok(&mut self.room.people[at]) };
        }
        let name = caller.name.and_then(clean_own_name).filter(|name| name_key(name) != host);
        let name = name.ok_or(Refused::Name)?;
        if full {
            return Err(Refused::Full);
        }
        if !self.room.newcomers.take(now) {
            return Err(Refused::TooOften);
        }
        // Not made from the key, or two shares could tell that it is the same person.
        let id = random_id::<12>().map_err(|_| Refused::Full)?;
        let taken = self.taken_names(host);
        Ok(self.room.newcomer(id, &name, key, &taken))
    }

    fn new(share: Share, paused: bool) -> Self {
        Self {
            share,
            paused,
            room: Room::default(),
            common_token: None,
            status: watch::channel(None).0,
            history: watch::channel(Arc::default()).0,
            started: watch::channel(()).0,
        }
    }

    fn is_open_to(&self, way: Way) -> bool {
        match way {
            Way::Local => true,
            Way::Public => self.share.reach == Reach::Tunnel,
            Way::Private(address, tls) => self.share.reach == Reach::Private(address, tls),
        }
    }
}

/// An open connection, and what is on its way to it.
pub(super) struct Live {
    pub share_id: String,
    pub participant: String,
    common: bool,
    pub kill: watch::Sender<Option<EndReason>>,
    pub perm: watch::Sender<Perm>,
    pub people: watch::Sender<Arc<Vec<Person>>>,
    pub typing: watch::Sender<Vec<String>>,
    pub mail: mpsc::Sender<ServerMsg>,
}

impl Live {
    fn counts_as_common(&self, share_id: &str) -> bool {
        self.common && self.share_id == share_id && self.kill.borrow().is_none()
    }
}

/// The registration itself ends when the connection is really gone (see `Guest::drop`). A guest
/// who was thrown out hears that, and nothing that came after it.
pub(super) fn cut(live: &Live, reason: EndReason) {
    live.kill.send_if_modified(|current| {
        let new = *current != Some(EndReason::Revoked);
        if new {
            *current = Some(reason);
        }
        new
    });
}

#[derive(Default)]
pub(super) struct Inner {
    /// By share id.
    pub shares: HashMap<String, Entry>,
    /// Open connections by their number, so in the order they came. One per participant.
    pub live: BTreeMap<u64, Live>,
    /// Plain tokens by invite id, only for invites created in this run.
    tokens: HashMap<String, Token>,
    next_connection: u64,
    pub host_name: String,
    pub patience: Patience,
    pub to_tidy: watch::Sender<()>,
}

/// Cheap to clone; all clones are the same registry.
#[derive(Clone)]
pub struct Registry {
    inner: Arc<Mutex<Inner>>,
    events: broadcast::Sender<ShareEvent>,
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

impl Registry {
    pub fn new() -> Self {
        Self { inner: Arc::default(), events: broadcast::channel(EVENT_CAPACITY).0 }
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Always called with the lock held, so events come in the order things happened.
    pub(super) fn emit(&self, event: ShareEvent) {
        let _ = self.events.send(event);
    }

    /// After `RecvError::Lagged`, read [`Registry::states`] and [`Registry::stored`] again.
    pub fn subscribe(&self) -> broadcast::Receiver<ShareEvent> {
        self.events.subscribe()
    }

    /// Adds shares saved by an earlier run. They stay paused until [`Registry::resume`].
    pub fn load(&self, saved: Vec<Share>) {
        let mut inner = self.lock();
        for mut share in saved {
            if let Some(common) = &mut share.common {
                common.max = common.max.clamp(*COMMON_MAX.start(), *COMMON_MAX.end());
            }
            let known = inner.shares.contains_key(&share.share_id)
                || inner.shares.values().any(|e| e.share.terminal_id == share.terminal_id);
            if !known && !is_shell(&share.cli_type) {
                inner.shares.insert(share.share_id.clone(), Entry::new(share, true));
            }
        }
    }

    /// What to save, paused shares included.
    pub fn stored(&self) -> Vec<Share> {
        self.lock().shares.values().map(|e| e.share.clone()).collect()
    }

    /// Everything a UI needs to show.
    pub fn states(&self) -> Vec<ShareView> {
        let inner = self.lock();
        let connected = |id: &str| inner.live.values().any(|l| l.participant == id);
        let common = |e: &Entry| {
            let Common { max, created_at, open, .. } = *e.share.common.as_ref()?;
            let connected = inner.live.values().filter(|l| l.counts_as_common(&e.share.share_id)).count();
            Some(CommonView { created_at, max, connected, open })
        };
        let view = |e: &Entry| ShareView {
            allow_requests: e.room.requests.is_some(),
            requests_from: e.room.requests.map(|allowed| allowed.from).unwrap_or_default(),
            allow_chat: e.room.allows_chat(),
            allow_nudge: e.room.allows_nudge(),
            question: (!e.paused && e.waits_for_host()).then(|| e.room.question()),
            participants: e.room.views(connected),
            common: common(e),
            terminal_id: e.share.terminal_id.clone(),
            share_id: e.share.share_id.clone(),
            tab_name: e.share.tab_name.clone(),
            cli_type: e.share.cli_type.clone(),
            reach: e.share.reach,
            paused: e.paused,
            invites: e
                .share
                .invites
                .iter()
                .map(|i| InviteView {
                    id: i.id.clone(),
                    name: i.name.clone(),
                    created_at: i.created_at,
                    revoked_at: i.revoked_at,
                    connected: connected(&i.id),
                })
                .collect(),
        };
        inner.shares.values().map(view).collect()
    }

    /// Invites one person to a tab, and starts sharing the tab if it is not shared yet.
    pub fn create(&self, new: NewShare<'_>) -> Result<NewInvite, CreateError> {
        if is_shell(new.cli_type) {
            return Err(CreateError::Shell);
        }
        let name = new.guest_name.trim();
        if name.is_empty() || name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
            return Err(CreateError::BadName);
        }
        let token = Token(format!("bbs_{}", random_id::<24>()?));
        let invite = Invite {
            id: random_id::<12>()?,
            name: name.to_string(),
            token_hash: hash(token.expose()),
            created_at: now_ms(),
            revoked_at: None,
        };
        let new_share_id = random_id::<12>()?;

        let mut inner = self.lock();
        let entry = self.open(&mut inner, &new, new_share_id, MAX_INVITES)?;
        let share_id = entry.share.share_id.clone();
        let (invite_id, key) = (invite.id.clone(), name_key(&invite.name));
        entry.share.invites.push(invite);
        inner.tokens.insert(invite_id.clone(), token.clone());
        self.emit(ShareEvent::Changed);
        self.make_way(&mut inner, &share_id, &key);
        self.refresh(&mut inner, &share_id);
        Ok(NewInvite { share_id, invite_id, token })
    }

    /// Makes the one token for everybody, and starts sharing the tab if it is not shared yet. The
    /// one before it stops working and its guests are cut. The guest name in `new` counts for
    /// nothing; without `max` it stays as it was. A yes to requests of everyone does not hold for
    /// this token, whether or not there was one before.
    pub fn create_common(&self, new: NewShare<'_>, max: Option<usize>) -> Result<(String, Token), CreateError> {
        if is_shell(new.cli_type) {
            return Err(CreateError::Shell);
        }
        let token = Token(format!("bbg_{}", random_id::<24>()?));
        let new_share_id = random_id::<12>()?;
        let mut inner = self.lock();
        // The limit is one for personal invites.
        let entry = self.open(&mut inner, &new, new_share_id, usize::MAX)?;
        let share_id = entry.share.share_id.clone();
        let before = entry.share.common.as_ref().map(|c| c.max);
        let max = max.or(before).unwrap_or(COMMON_MAX_DEFAULT).clamp(*COMMON_MAX.start(), *COMMON_MAX.end());
        // Whoever was thrown out does not have this one.
        entry.share.common = Some(Common { token_hash: hash(token.expose()), max, created_at: now_ms(), open: true });
        entry.common_token = Some(token.clone());
        self.cut_common(&mut inner, &share_id);
        self.refresh(&mut inner, &share_id);
        self.emit(ShareEvent::Changed);
        Ok((share_id, token))
    }

    /// Whether the common token lets in people we do not know, see [`Common::open`]. False when
    /// there is no common token.
    ///
    /// Opening it lets in people the host has not seen, maybe the one who was thrown out. If
    /// everybody may send requests, that goes back to those with a personal invite.
    pub fn set_common_open(&self, share_id: &str, open: bool) -> bool {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let Some((entry, was_open)) = shares.get_mut(share_id).and_then(|e| {
            let was_open = std::mem::replace(&mut e.share.common.as_mut()?.open, open);
            Some((e, was_open))
        }) else {
            return false;
        };
        if open && !was_open {
            self.others_may_come(entry, live);
            self.refresh(&mut inner, share_id);
        }
        self.emit(ShareEvent::Changed);
        true
    }

    /// The tab's share, ready for one more invite; a new one when there is none yet.
    fn open<'a>(
        &self,
        inner: &'a mut Inner,
        new: &NewShare<'_>,
        new_id: String,
        max_invites: usize,
    ) -> Result<&'a mut Entry, CreateError> {
        let share_id = inner.of_terminal(new.terminal_id).map_or(new_id, |e| e.share.share_id.clone());
        let Inner { shares, live, .. } = inner;
        let entry = shares.entry(share_id.clone()).or_insert_with(|| {
            Entry::new(
                Share {
                    terminal_id: new.terminal_id.to_string(),
                    share_id,
                    tab_name: String::new(),
                    cli_type: String::new(),
                    reach: Reach::Local,
                    invites: Vec::new(),
                    common: None,
                    kicked: KickedKeys::default(),
                },
                false,
            )
        });
        if entry.paused {
            return Err(CreateError::Paused);
        }
        if entry.share.invites.iter().filter(|i| i.revoked_at.is_none()).count() >= max_invites {
            return Err(CreateError::TooManyInvites);
        }
        // A new entry is a local one, so this never leaves one without invites behind.
        let reach = entry.share.reach.with(new.reach).ok_or(CreateError::OtherReach)?;
        // Requests were allowed for what ran there, and for those who could get in.
        if entry.share.cli_type != new.cli_type {
            self.stop_requests(entry, live, TakenBack::Changed, RefusedReason::Cancelled);
        } else if entry.share.reach != reach {
            self.stop_requests(entry, live, TakenBack::Off, RefusedReason::Cancelled);
        }
        entry.share.reach = reach;
        entry.share.tab_name = new.tab_name.to_string();
        entry.share.cli_type = new.cli_type.to_string();
        Ok(entry)
    }

    /// Their token works no more, and nothing they asked for is typed. Who has another one, now or
    /// later, may not ask before the host says so.
    fn cut_common(&self, inner: &mut Inner, share_id: &str) {
        let Inner { shares, live, .. } = inner;
        if let Some(entry) = shares.get_mut(share_id) {
            // First, since they were thrown out and are not only refused.
            self.take_back(entry, live, Whose::Common, TakenBack::Removed, None);
            self.others_may_come(entry, live);
        }
        live.values().filter(|l| l.counts_as_common(share_id)).for_each(|l| cut(l, EndReason::Revoked));
    }

    /// The plain common token again, `None` when it is from an earlier run.
    pub fn common_token(&self, share_id: &str) -> Option<Token> {
        self.lock().shares.get(share_id)?.common_token.clone()
    }

    /// Whoever is connected stays. False when there is no common token.
    pub fn set_common_max(&self, share_id: &str, max: usize) -> bool {
        let mut inner = self.lock();
        let Some(common) = inner.shares.get_mut(share_id).and_then(|e| e.share.common.as_mut()) else {
            return false;
        };
        common.max = max.clamp(*COMMON_MAX.start(), *COMMON_MAX.end());
        self.emit(ShareEvent::Changed);
        true
    }

    /// The common token stops working and its guests are cut. The share ends when nobody has an
    /// invite either. False when there was no common token.
    pub fn end_common(&self, share_id: &str) -> bool {
        let mut inner = self.lock();
        let Some(entry) = inner.shares.get_mut(share_id).filter(|e| e.share.common.is_some()) else {
            return false;
        };
        entry.share.common = None;
        entry.common_token = None;
        let last = entry.is_useless();
        self.cut_common(&mut inner, share_id);
        if last {
            self.end_locked(&mut inner, share_id);
        } else {
            self.emit(ShareEvent::Changed);
        }
        true
    }

    /// The plain token again, so the host can copy it a second time. Only for invites created in
    /// this run and still usable.
    pub fn token(&self, invite_id: &str) -> Option<Token> {
        self.lock().tokens.get(invite_id).cloned()
    }

    /// What runs in the tab now, and who can get to it from now on. A share that is no longer
    /// reached the old way cuts its guests with `closing`, since some may have come that way.
    /// False when there is no such share, or when it would be a plain shell.
    pub fn update(&self, share_id: &str, tab_name: &str, cli_type: &str, reach: Reach) -> bool {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let Some(entry) = shares.get_mut(share_id).filter(|_| !is_shell(cli_type)) else {
            return false;
        };
        let closed = entry.share.reach != Reach::Local && entry.share.reach != reach;
        let why = if entry.share.cli_type == cli_type { TakenBack::Off } else { TakenBack::Changed };
        entry.share.tab_name = tab_name.to_string();
        entry.share.cli_type = cli_type.to_string();
        entry.share.reach = reach;
        // Allowed for what ran there before.
        self.stop_requests(entry, live, why, RefusedReason::Cancelled);
        if closed {
            inner.cut_all(share_id, EndReason::Closing);
        }
        self.refresh(&mut inner, share_id);
        self.emit(ShareEvent::Changed);
        true
    }

    /// Makes a paused share live again. False when there is no such paused share.
    pub fn resume(&self, share_id: &str) -> bool {
        self.set_paused(share_id, false)
    }

    /// Cuts every guest with `closing` and refuses new ones until [`Registry::resume`]. The
    /// invites stay valid. False when there is no such live share.
    pub fn pause(&self, share_id: &str) -> bool {
        self.set_paused(share_id, true)
    }

    fn set_paused(&self, share_id: &str, paused: bool) -> bool {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let Some(entry) = shares.get_mut(share_id).filter(|e| e.paused != paused) else {
            return false;
        };
        entry.paused = paused;
        // Off after a pause and after a resume alike: the host has to allow it anew.
        self.stop_requests(entry, live, TakenBack::Paused, RefusedReason::Cancelled);
        if paused {
            inner.cut_all(share_id, EndReason::Closing);
        }
        self.refresh(&mut inner, share_id);
        self.emit(ShareEvent::Changed);
        true
    }

    /// Invalidates one invite and cuts its connection. The share ends with its last usable
    /// invite. False when there was nothing to revoke.
    pub fn revoke(&self, share_id: &str, invite_id: &str) -> bool {
        let mut inner = self.lock();
        let Inner { shares, live, .. } = &mut *inner;
        let Some(entry) = shares.get_mut(share_id) else {
            return false;
        };
        let invites = &mut entry.share.invites;
        let Some(invite) = invites.iter_mut().find(|i| i.id == invite_id && i.revoked_at.is_none()) else {
            return false;
        };
        invite.revoked_at = Some(now_ms());
        self.throw_out(entry, live, invite_id);
        let last = entry.is_useless();
        inner.tokens.remove(invite_id);
        if last {
            self.end_locked(&mut inner, share_id);
        } else {
            self.refresh(&mut inner, share_id);
            self.emit(ShareEvent::Changed);
        }
        true
    }

    /// Ends the whole share: every token stops working and every guest is cut.
    pub fn end(&self, share_id: &str) -> bool {
        self.end_locked(&mut self.lock(), share_id)
    }

    /// The same for the tab with this terminal, live or paused. False when it was not shared.
    pub fn end_for_terminal(&self, terminal_id: &str) -> bool {
        let mut inner = self.lock();
        let share_id = inner.of_terminal(terminal_id).map(|e| e.share.share_id.clone());
        share_id.is_some_and(|id| self.end_locked(&mut inner, &id))
    }

    fn end_locked(&self, inner: &mut Inner, share_id: &str) -> bool {
        let Some(mut entry) = inner.shares.remove(share_id) else {
            return false;
        };
        self.stop_requests(&mut entry, &inner.live, TakenBack::Paused, RefusedReason::Cancelled);
        for invite in &entry.share.invites {
            inner.tokens.remove(&invite.id);
        }
        inner.cut_all(share_id, EndReason::Ended);
        self.typing_ended(share_id, &entry.room);
        self.emit(ShareEvent::Changed);
        true
    }

    /// Tell this whenever a terminal starts or restarts, whether it is shared or not. Guests who
    /// are waiting for it look within a second; without this call they only look for a few seconds
    /// after the old one ended, and never after it was lost. False when it is not shared.
    pub fn terminal_started(&self, terminal_id: &str) -> bool {
        let inner = self.lock();
        inner.of_terminal(terminal_id).map(|e| e.started.send_replace(())).is_some()
    }

    /// Is there such a share for somebody who came this way, and not paused?
    pub fn is_live(&self, share_id: &str, way: Way) -> bool {
        self.lock().shares.get(share_id).is_some_and(|e| !e.paused && e.is_open_to(way))
    }

    /// Checks a token and, in the same step, registers the connection. An older connection of the
    /// same participant is told `replaced` and cut. Dropping the [`Guest`] ends the registration.
    /// A share that is not open to those who come this way is one that does not exist.
    ///
    /// The participant is the one of the personal invite. With the common token it is whoever has
    /// the caller's key, and without a key somebody new each time.
    pub fn admit<'a>(&self, share_id: &str, caller: impl Into<Caller<'a>>, way: Way) -> Result<Guest, Refused> {
        self.admit_at(share_id, caller, way, Instant::now())
    }

    #[cfg(test)]
    pub fn authenticate(&self, share_id: &str, token: &str) -> Result<Guest, Refused> {
        self.admit(share_id, token, Way::Local)
    }

    pub(super) fn admit_at<'a>(
        &self,
        share_id: &str,
        caller: impl Into<Caller<'a>>,
        way: Way,
        now: Instant,
    ) -> Result<Guest, Refused> {
        let caller = caller.into();
        let hashed = hash(caller.token);
        let mut inner = self.lock();
        let Inner { shares, live, next_connection, host_name, .. } = &mut *inner;
        let entry = shares.get_mut(share_id).filter(|e| e.is_open_to(way)).ok_or(Refused::Token)?;
        // Every hash is compared, so the time does not tell which one was close.
        let mut found = None;
        for invite in &entry.share.invites {
            if ct_eq(&invite.token_hash, &hashed) && invite.revoked_at.is_none() {
                found = Some((invite.id.clone(), invite.name.clone()));
            }
        }
        let common = entry.share.common.as_ref().is_some_and(|c| ct_eq(&c.token_hash, &hashed));
        if found.is_none() && !common {
            return Err(Refused::Token);
        }
        if entry.paused {
            return Err(Refused::Paused);
        }
        let terminal_id = entry.share.terminal_id.clone();
        let person = match found {
            Some((id, name)) => {
                let person = entry.room.invited(&id, &name);
                // For a revoke: the common token must not let him in again.
                if let Some(key) = caller.guest.filter(|key| is_guest_key(key)) {
                    person.key = Some(hash(key));
                }
                person
            }
            None => entry.common_guest(caller, name_key(host_name), live, now)?,
        };
        person.connects.retain(|at| now.saturating_duration_since(*at) < CONNECT_WINDOW);
        if person.connects.len() >= MAX_CONNECTS {
            return Err(Refused::TooOften);
        }
        person.connects.push_back(now);
        person.gone = None;
        let who = GuestRef {
            terminal_id,
            share_id: share_id.to_string(),
            participant_id: person.id.clone(),
            name: person.name.clone(),
            common: person.common,
        };

        let older = live.iter().find(|(_, l)| l.participant == who.participant_id).map(|(number, _)| *number);
        match older {
            None => self.emit(ShareEvent::Connected(who.clone())),
            Some(older) => {
                if let Some(older) = live.remove(&older) {
                    cut(&older, EndReason::Replaced);
                }
                if person.replaced_told.is_none_or(|at| now.saturating_duration_since(at) >= CONNECT_WINDOW) {
                    person.replaced_told = Some(now);
                    self.emit(ShareEvent::Replaced(who.clone()));
                }
            }
        }

        let (kill, killed) = watch::channel(None);
        let (perm, may) = watch::channel(Perm::default());
        let (people, others) = watch::channel(Arc::default());
        let (typing, writing) = watch::channel(Vec::new());
        let (mail, letters) = mpsc::channel(MAX_MAIL);
        *next_connection += 1;
        let connection = *next_connection;
        let guest = Guest {
            tab_name: entry.share.tab_name.clone(),
            cli_type: entry.share.cli_type.clone(),
            killed,
            status: entry.status.subscribe(),
            history: entry.history.subscribe(),
            queue: entry.room.orders.watch_queue(),
            started: entry.started.subscribe(),
            perm: may,
            people: others,
            typing: writing,
            // In the same step as the registration: nothing is missing and nothing comes twice.
            chats: entry.room.chats_of(&who.participant_id),
            mail: letters,
            reason: None,
            connection,
            registry: self.clone(),
            who,
        };
        let (share_id, participant) = (share_id.to_string(), guest.who.participant_id.clone());
        let common = guest.who.common;
        live.insert(connection, Live { share_id, participant, common, kill, perm, people, typing, mail });
        self.refresh(&mut inner, &guest.who.share_id);
        Ok(guest)
    }

    /// Only the newest value is kept; a guest who joins later gets it too. Guests hear about it
    /// only when it differs from the last one. False when the terminal is not shared.
    pub fn publish_status(&self, terminal_id: &str, mut status: Option<Status>) -> bool {
        if let Some(kind) = status.as_mut().and_then(|s| s.kind.as_mut()) {
            cut_chars(kind, MAX_WORD_CHARS);
        }
        let mut inner = self.lock();
        let Some(entry) = inner.shares.values_mut().find(|e| e.share.terminal_id == terminal_id) else {
            return false;
        };
        let waited = entry.waits_for_host();
        replace_if_new(&entry.status, status);
        let waits = entry.waits_for_host();
        if waits && !waited {
            entry.room.next_question();
        }
        if waits != waited {
            self.emit(ShareEvent::Asks);
        }
        true
    }

    /// The whole list each time, with the same rules as [`Registry::publish_status`]. Only the
    /// newest [`MAX_HISTORY_ITEMS`] are kept, in the order given, and texts longer than
    /// [`MAX_HISTORY_TEXT_CHARS`] are cut and marked `truncated`.
    pub fn publish_history(&self, terminal_id: &str, items: Vec<HistoryItem>) -> bool {
        let items = Arc::new(trim_history(items));
        let inner = self.lock();
        inner.of_terminal(terminal_id).map(|e| replace_if_new(&e.history, items)).is_some()
    }
}

pub(super) fn replace_if_new<T: PartialEq>(channel: &watch::Sender<T>, value: T) {
    channel.send_if_modified(|current| {
        let new = *current != value;
        if new {
            *current = value;
        }
        new
    });
}

fn trim_history(mut items: Vec<HistoryItem>) -> Vec<HistoryItem> {
    if items.len() > MAX_HISTORY_ITEMS {
        let mut times: Vec<i64> = items.iter().map(|i| i.at).collect();
        times.sort_unstable_by(|a, b| b.cmp(a));
        let oldest = times[MAX_HISTORY_ITEMS - 1];
        items.retain(|i| i.at >= oldest);
        // Several may share the oldest time; those are the ones to drop, wherever they are.
        let mut extra = items.len().saturating_sub(MAX_HISTORY_ITEMS);
        items.retain(|i| {
            let drop = extra > 0 && i.at == oldest;
            extra -= usize::from(drop);
            !drop
        });
    }
    for item in &mut items {
        cut_chars(&mut item.id, MAX_WORD_CHARS);
        cut_chars(&mut item.name, MAX_NAME_CHARS);
        if let Some(from) = &mut item.from {
            cut_chars(from, MAX_WORD_CHARS);
        }
        if cut_chars(&mut item.text, MAX_HISTORY_TEXT_CHARS) {
            item.truncated = Some(true);
        }
    }
    items
}

/// True when something was cut off.
fn cut_chars(text: &mut String, max: usize) -> bool {
    match text.char_indices().nth(max) {
        Some((end, _)) => {
            // Not `truncate`, which would keep the memory of the long text.
            *text = text[..end].to_string();
            true
        }
        None => false,
    }
}

impl Inner {
    fn of_terminal(&self, terminal_id: &str) -> Option<&Entry> {
        self.shares.values().find(|e| e.share.terminal_id == terminal_id)
    }

    fn cut_all(&self, share_id: &str, reason: EndReason) {
        self.live.values().filter(|l| l.share_id == share_id).for_each(|l| cut(l, reason));
    }
}

/// One admitted connection.
pub struct Guest {
    pub who: GuestRef,
    pub tab_name: String,
    pub cli_type: String,
    /// Becomes `Some` when this connection must be cut.
    pub killed: watch::Receiver<Option<EndReason>>,
    pub status: watch::Receiver<Option<Status>>,
    pub history: watch::Receiver<Arc<Vec<HistoryItem>>>,
    /// The requests that wait.
    pub queue: watch::Receiver<Arc<super::Queue>>,
    pub started: watch::Receiver<()>,
    pub perm: watch::Receiver<Perm>,
    /// Everybody who is connected, in the order they came.
    pub people: watch::Receiver<Arc<Vec<Person>>>,
    /// The others who are writing a request.
    pub typing: watch::Receiver<Vec<String>>,
    /// What was said before this connection.
    pub chats: Vec<ChatItem>,
    /// Answers and chat, from then on.
    pub mail: mpsc::Receiver<ServerMsg>,
    /// Set by the server before it lets go, for `ShareEvent::Disconnected`.
    pub reason: Option<EndReason>,
    pub connection: u64,
    registry: Registry,
}

impl Drop for Guest {
    fn drop(&mut self) {
        let mut inner = self.registry.lock();
        // A replaced connection is out already and must not report the new one as gone.
        if inner.live.remove(&self.connection).is_none() {
            return;
        }
        let GuestRef { share_id, participant_id, .. } = &self.who;
        if inner.live.values().any(|l| l.participant == *participant_id) {
            self.registry.emit(ShareEvent::Changed);
        } else {
            let mut who = self.who.clone();
            let room = inner.shares.get_mut(share_id).map(|e| &mut e.room);
            if let Some(person) = room.and_then(|room| room.person_mut(participant_id)) {
                person.leave();
                who.name.clone_from(&person.name);
            }
            self.registry.emit(ShareEvent::Disconnected(who, self.reason));
        }
        self.registry.refresh(&mut inner, share_id);
    }
}

/// The app leaves the type out for a plain shell, so an empty one counts as a shell.
pub(super) fn is_shell(cli_type: &str) -> bool {
    let cli_type = cli_type.trim();
    cli_type.is_empty() || cli_type.eq_ignore_ascii_case("shell")
}

/// The form in which tokens and guest keys are kept.
pub(super) fn hash(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

pub(super) fn random_id<const BYTES: usize>() -> Result<String, CreateError> {
    let mut bytes = [0u8; BYTES];
    rand::rngs::OsRng.try_fill_bytes(&mut bytes).map_err(|_| CreateError::Random)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::PrivateTls::{Off, SelfMade};
    use super::*;

    fn new_share<'a>(terminal_id: &'a str, guest_name: &'a str) -> NewShare<'a> {
        NewShare { terminal_id, tab_name: "api", cli_type: "claude", guest_name, reach: Reach::Tunnel }
    }

    #[test]
    fn a_private_share_exists_only_at_its_address_and_on_this_computer() {
        let [a, b] = [Ipv4Addr::new(100, 64, 0, 7), Ipv4Addr::new(10, 0, 0, 8)];
        let registry = Registry::new();
        let new = |reach| NewShare { reach, ..new_share("t1", "Mina") };
        let invite = registry.create(new(Reach::Private(a, Off))).unwrap();
        let (id, token) = (invite.share_id.as_str(), invite.token.expose());
        let refused = |way| registry.admit(id, token, way).err();
        for way in [Way::Public, Way::Private(b, Off), Way::Private(a, SelfMade)] {
            assert_eq!(refused(way), Some(Refused::Token), "{way:?}");
            registry.pause(id);
            assert_eq!(refused(way), Some(Refused::Token), "{way:?}: not even that it is paused");
            registry.resume(id);
            assert!(!registry.is_live(id, way), "{way:?}");
        }
        for way in [Way::Local, Way::Private(a, Off)] {
            assert!(registry.is_live(id, way) && refused(way).is_none(), "{way:?}");
        }

        // One more invite never takes the link away from those who have one.
        for other in [Reach::Tunnel, Reach::Private(b, Off), Reach::Private(a, SelfMade)] {
            assert_eq!(registry.create(new(other)).unwrap_err(), CreateError::OtherReach);
        }
        registry.create(new(Reach::Local)).unwrap();
        registry.create(new(Reach::Private(a, Off))).unwrap();
        let state = registry.states().remove(0);
        assert_eq!((state.reach, state.invites.len()), (Reach::Private(a, Off), 3));

        // Every change of the reach cuts, unless it only adds a way.
        for (from, to, cut) in [
            (Reach::Private(a, Off), Reach::Private(a, Off), false),
            (Reach::Private(a, Off), Reach::Private(a, SelfMade), true),
            (Reach::Private(a, Off), Reach::Private(b, Off), true),
            (Reach::Private(b, Off), Reach::Tunnel, true),
            (Reach::Tunnel, Reach::Private(a, Off), true),
            (Reach::Private(a, Off), Reach::Local, true),
            (Reach::Local, Reach::Private(a, Off), false),
        ] {
            let registry = Registry::new();
            let invite = registry.create(new(from)).unwrap();
            let guest = registry.authenticate(&invite.share_id, invite.token.expose()).unwrap();
            assert!(registry.update(&invite.share_id, "api", "claude", to));
            assert_eq!(guest.killed.borrow().is_some(), cut, "{from:?} to {to:?}");
        }
    }

    #[test]
    fn a_tunnel_or_private_share_is_not_open_to_the_other_kind() {
        let address = Ipv4Addr::new(100, 64, 0, 7);
        let registry = Registry::new();
        let (public, local) = (new_share("t1", "Mina"), NewShare { reach: Reach::Local, ..new_share("t2", "Mina") });
        for (new, ways) in [(public, [true, true, false]), (local, [true, false, false])] {
            let id = registry.create(new).unwrap().share_id;
            let open = [Way::Local, Way::Public, Way::Private(address, Off)].map(|way| registry.is_live(&id, way));
            assert_eq!(open, ways);
        }
    }

    #[test]
    fn a_local_share_does_not_exist_for_the_outside() {
        let registry = Registry::new();
        let new = NewShare { reach: Reach::Local, ..new_share("t1", "Mina") };
        let invite = registry.create(new.clone()).unwrap();
        let (id, token) = (invite.share_id.as_str(), invite.token.expose());
        let outside = || registry.admit(id, token, Way::Public).err();
        assert_eq!(outside(), Some(Refused::Token));
        registry.pause(id);
        assert_eq!(outside(), Some(Refused::Token), "not even that it is paused");
        registry.resume(id);
        assert!(registry.is_live(id, Way::Local) && !registry.is_live(id, Way::Public));
        let local = registry.admit(id, token, Way::Local).unwrap();
        let saved = serde_json::to_value(registry.stored()).unwrap();
        assert_eq!(saved[0]["localOnly"], true);

        // A public invite opens it for all, and a local one does not close it again.
        registry.create(new_share("t1", "Joon")).unwrap();
        registry.create(new).unwrap();
        assert_eq!(registry.states()[0].reach, Reach::Tunnel);
        assert_eq!(*local.killed.borrow(), None);
        let public = registry.admit(id, token, Way::Public).unwrap();

        assert!(!registry.update(id, "sh", "shell", Reach::Local));
        assert!(registry.update(id, "web", "codex", Reach::Local));
        assert_eq!(*public.killed.borrow(), Some(EndReason::Closing));
        assert_eq!(outside(), Some(Refused::Token));
        let state = registry.states().remove(0);
        assert_eq!((state.tab_name.as_str(), state.cli_type.as_str(), state.reach), ("web", "codex", Reach::Local));
    }

    #[test]
    fn a_share_ends_with_its_last_usable_invite() {
        let registry = Registry::new();
        let a = registry.create(new_share("t1", "Mina")).unwrap();
        let b = registry.create(new_share("t1", "Joon")).unwrap();
        let guest = registry.authenticate(&b.share_id, b.token.expose()).unwrap();
        assert!(registry.revoke(&a.share_id, &a.invite_id));
        assert_eq!(registry.states().len(), 1);
        assert!(registry.revoke(&b.share_id, &b.invite_id));
        assert!(registry.states().is_empty());
        assert_eq!(*guest.killed.borrow(), Some(EndReason::Revoked));
    }

    fn refused(registry: &Registry, share_id: &str, token: &str) -> bool {
        registry.authenticate(share_id, token).is_err()
    }

    #[test]
    fn a_token_is_random_and_only_its_hash_is_stored() {
        let registry = Registry::new();
        let a = registry.create(new_share("t1", "Mina")).unwrap();
        let b = registry.create(new_share("t1", "Joon")).unwrap();
        assert_eq!(a.share_id, b.share_id);
        assert_ne!(a.token.expose(), b.token.expose());
        let raw = a.token.expose().strip_prefix("bbs_").unwrap();
        assert_eq!(URL_SAFE_NO_PAD.decode(raw).unwrap().len(), 24);

        let stored = serde_json::to_string(&registry.stored()).unwrap();
        assert!(!stored.contains(raw));
        assert!(stored.contains(&hash(a.token.expose())));
        assert_eq!(registry.token(&a.invite_id).unwrap().expose(), a.token.expose());
    }

    #[test]
    fn a_token_opens_only_its_own_share() {
        let registry = Registry::new();
        let one = registry.create(new_share("t1", "Mina")).unwrap();
        let two = registry.create(new_share("t2", "Mina")).unwrap();
        assert!(registry.authenticate(&one.share_id, one.token.expose()).is_ok());
        assert!(refused(&registry, &two.share_id, one.token.expose()));
        assert!(refused(&registry, "no-such-share", one.token.expose()));
        assert!(refused(&registry, &one.share_id, "tok-of-t1"));
        assert!(refused(&registry, &one.share_id, ""));
        // The stored hash is not a token.
        assert!(refused(&registry, &one.share_id, &hash(one.token.expose())));
    }

    #[test]
    fn revoke_stops_one_invite_and_end_stops_them_all() {
        let registry = Registry::new();
        let a = registry.create(new_share("t1", "Mina")).unwrap();
        let b = registry.create(new_share("t1", "Joon")).unwrap();
        let guest = registry.authenticate(&a.share_id, a.token.expose()).unwrap();

        assert!(registry.revoke(&a.share_id, &a.invite_id));
        assert!(!registry.revoke(&a.share_id, &a.invite_id));
        assert_eq!(*guest.killed.borrow(), Some(EndReason::Revoked));
        assert!(refused(&registry, &a.share_id, a.token.expose()));
        assert!(registry.token(&a.invite_id).is_none());

        let guest = registry.authenticate(&b.share_id, b.token.expose()).unwrap();
        assert!(registry.end(&b.share_id));
        assert!(!registry.end(&b.share_id));
        assert_eq!(*guest.killed.borrow(), Some(EndReason::Ended));
        assert!(refused(&registry, &b.share_id, b.token.expose()));
        assert!(registry.token(&b.invite_id).is_none());
        assert!(registry.stored().is_empty());
    }

    #[test]
    fn loaded_shares_stay_paused_until_resumed() {
        let before = Registry::new();
        let invite = before.create(new_share("t1", "Mina")).unwrap();
        let revoked = before.create(new_share("t1", "Joon")).unwrap();
        before.revoke(&revoked.share_id, &revoked.invite_id);
        let saved = serde_json::to_string(&before.stored()).unwrap();

        let registry = Registry::new();
        registry.load(serde_json::from_str(&saved).unwrap());
        assert!(registry.states()[0].paused);
        assert!(refused(&registry, &invite.share_id, invite.token.expose()));
        assert_eq!(registry.create(new_share("t1", "Sora")).unwrap_err(), CreateError::Paused);
        assert!(registry.token(&invite.invite_id).is_none());

        assert!(registry.resume(&invite.share_id));
        assert!(!registry.resume(&invite.share_id));
        assert!(registry.authenticate(&invite.share_id, invite.token.expose()).is_ok());
        assert!(refused(&registry, &invite.share_id, revoked.token.expose()));
    }

    #[test]
    fn load_skips_shells_and_never_overwrites() {
        let registry = Registry::new();
        let live = registry.create(new_share("t1", "Mina")).unwrap();
        let share = |terminal_id: &str, share_id: &str, cli_type: &str| Share {
            terminal_id: terminal_id.into(),
            share_id: share_id.into(),
            tab_name: "x".into(),
            cli_type: cli_type.into(),
            reach: Reach::Tunnel,
            invites: Vec::new(),
            common: None,
            kicked: KickedKeys::default(),
        };
        registry.load(vec![
            share("t1", "s1", "claude"),
            share("t2", &live.share_id, "claude"),
            share("t3", "s3", "shell"),
        ]);
        assert_eq!(registry.stored().len(), 1);
        assert!(registry.authenticate(&live.share_id, live.token.expose()).is_ok());
    }

    #[test]
    fn shells_bad_names_and_the_twenty_first_invite_are_refused() {
        let registry = Registry::new();
        for cli_type in ["shell", " Shell ", ""] {
            let new = NewShare { cli_type, ..new_share("t1", "Mina") };
            assert_eq!(registry.create(new).unwrap_err(), CreateError::Shell);
        }
        let long = "x".repeat(MAX_NAME_CHARS + 1);
        for name in ["", "  ", "a\u{1b}[2J", long.as_str()] {
            assert_eq!(registry.create(new_share("t1", name)).unwrap_err(), CreateError::BadName);
        }
        assert!(registry.stored().is_empty());

        let invites: Vec<_> =
            (0..MAX_INVITES).map(|i| registry.create(new_share("t1", &format!("g{i}"))).unwrap()).collect();
        assert_eq!(registry.create(new_share("t1", "one more")).unwrap_err(), CreateError::TooManyInvites);
        assert!(registry.create(new_share("t2", "other tab")).is_ok());
        registry.revoke(&invites[0].share_id, &invites[0].invite_id);
        assert!(registry.create(new_share("t1", "one more")).is_ok());
    }

    #[test]
    fn events_follow_connect_replace_disconnect_and_every_saved_change() {
        let registry = Registry::new();
        let mut events = registry.subscribe();
        let invite = registry.create(new_share("t1", "Mina")).unwrap();
        assert_eq!(events.try_recv().unwrap(), ShareEvent::Changed);

        let first = registry.authenticate(&invite.share_id, invite.token.expose()).unwrap();
        let who = first.who.clone();
        assert_eq!(who.name, "Mina");
        assert_eq!(events.try_recv().unwrap(), ShareEvent::Connected(who.clone()));

        let mut second = registry.authenticate(&invite.share_id, invite.token.expose()).unwrap();
        assert_eq!(events.try_recv().unwrap(), ShareEvent::Replaced(who.clone()));
        assert_eq!(*first.killed.borrow(), Some(EndReason::Replaced));
        assert_eq!(*second.killed.borrow(), None);
        drop(first);
        assert!(events.try_recv().is_err());
        assert!(registry.states()[0].invites[0].connected);

        registry.end(&invite.share_id);
        assert_eq!(events.try_recv().unwrap(), ShareEvent::Changed);
        second.reason = Some(EndReason::Ended);
        drop(second);
        assert_eq!(events.try_recv().unwrap(), ShareEvent::Disconnected(who, Some(EndReason::Ended)));
    }

    #[test]
    fn one_invite_may_connect_six_times_a_minute_and_is_reported_replaced_once() {
        let registry = Registry::new();
        let invite = registry.create(new_share("t1", "Mina")).unwrap();
        let other = registry.create(new_share("t1", "Joon")).unwrap();
        let mut events = registry.subscribe();
        let start = Instant::now();
        let connect = |after: u64| {
            let now = start + Duration::from_secs(after);
            registry.admit_at(&invite.share_id, invite.token.expose(), Way::Local, now)
        };
        let guests: Vec<_> = (0..6).map(|i| connect(i).unwrap()).collect();
        assert_eq!(connect(59).err(), Some(Refused::TooOften));
        // The refused one did not push out the connection that is there.
        assert_eq!(*guests[5].killed.borrow(), None);
        assert!(registry.authenticate(&other.share_id, other.token.expose()).is_ok());
        // One slot at a time comes back, and refused tries do not count.
        let _seventh = connect(60).unwrap();
        assert_eq!(connect(60).err(), Some(Refused::TooOften));
        let _eighth = connect(61).unwrap();

        let replaced = std::iter::from_fn(|| events.try_recv().ok())
            .filter(|e| matches!(e, ShareEvent::Replaced(_)))
            .count();
        assert_eq!(replaced, 2, "once in the first minute, once in the second");
    }

    #[test]
    fn pause_cuts_guests_but_keeps_their_invites() {
        let registry = Registry::new();
        let invite = registry.create(new_share("t1", "Mina")).unwrap();
        let guest = registry.authenticate(&invite.share_id, invite.token.expose()).unwrap();
        assert!(!registry.pause("no-such-share"));
        assert!(registry.pause(&invite.share_id));
        assert!(!registry.pause(&invite.share_id));
        assert_eq!(*guest.killed.borrow(), Some(EndReason::Closing));
        assert!(registry.states()[0].paused && !registry.is_live(&invite.share_id, Way::Local));
        // Only somebody with a valid token learns that it is paused.
        let answer = |token: &str| registry.authenticate(&invite.share_id, token).err();
        assert_eq!(answer(invite.token.expose()), Some(Refused::Paused));
        assert_eq!(answer("tok-of-t1"), Some(Refused::Token));
        assert!(registry.token(&invite.invite_id).is_some());
        assert!(registry.resume(&invite.share_id));
        assert!(!refused(&registry, &invite.share_id, invite.token.expose()));
    }

    #[test]
    fn closing_a_tab_ends_its_share_even_when_paused() {
        let registry = Registry::new();
        let one = registry.create(new_share("t1", "Mina")).unwrap();
        let two = registry.create(new_share("t2", "Mina")).unwrap();
        let guest = registry.authenticate(&one.share_id, one.token.expose()).unwrap();
        registry.pause(&two.share_id);
        assert!(!registry.end_for_terminal("t3"));
        assert!(registry.end_for_terminal("t1"));
        assert_eq!(*guest.killed.borrow(), Some(EndReason::Ended));
        assert!(refused(&registry, &one.share_id, one.token.expose()));
        assert_eq!(registry.states().len(), 1);
        assert!(registry.end_for_terminal("t2"));
        assert!(!registry.end_for_terminal("t2"));
        assert!(registry.states().is_empty() && registry.token(&two.invite_id).is_none());
    }

    #[test]
    fn published_values_are_capped_and_equal_ones_are_not_repeated() {
        let registry = Registry::new();
        let invite = registry.create(new_share("t1", "Mina")).unwrap();
        let mut guest = registry.authenticate(&invite.share_id, invite.token.expose()).unwrap();
        let item = |at: i64, text: &str| HistoryItem {
            id: format!("r{at}"),
            at,
            name: "Host".into(),
            host: true,
            text: text.into(),
            ..HistoryItem::default()
        };
        let limit = MAX_HISTORY_ITEMS as i64;

        // Newest first or last, the newest ones stay and the order does too.
        for newest_first in [true, false] {
            let mut items: Vec<_> = (0..limit + 50).map(|at| item(at, "x")).collect();
            if newest_first {
                items.reverse();
            }
            registry.publish_history("t1", items);
            let mut times: Vec<_> = guest.history.borrow_and_update().iter().map(|i| i.at).collect();
            if newest_first {
                times.reverse();
            }
            assert_eq!(times, (50..limit + 50).collect::<Vec<_>>());
        }

        let fits = "가".repeat(MAX_HISTORY_TEXT_CHARS);
        let list = vec![item(1, &fits), item(2, &format!("{fits}나"))];
        registry.publish_history("t1", list.clone());
        let got = guest.history.borrow_and_update().clone();
        assert_eq!((got[0].text == fits, got[0].truncated), (true, None));
        assert_eq!((got[1].text == fits, got[1].truncated), (true, Some(true)));
        registry.publish_history("t1", list);
        assert!(!guest.history.has_changed().unwrap());

        let status = Status { state: super::super::StatusKind::Blocked, kind: Some("k".repeat(5_000)) };
        registry.publish_status("t1", Some(status.clone()));
        let kind = guest.status.borrow_and_update().clone().unwrap().kind.unwrap();
        assert_eq!(kind.len(), MAX_WORD_CHARS);
        registry.publish_status("t1", Some(status));
        assert!(!guest.status.has_changed().unwrap());
    }

    #[test]
    fn simultaneous_connections_leave_one_and_a_revoke_leaves_none() {
        for round in 0..200 {
            let registry = Registry::new();
            let invite = registry.create(new_share("t1", "Mina")).unwrap();
            let gate = std::sync::Barrier::new(5);
            let connect = || {
                gate.wait();
                registry.authenticate(&invite.share_id, invite.token.expose()).ok()
            };
            let guests: Vec<Guest> = std::thread::scope(|scope| {
                let tries: Vec<_> = (0..4).map(|_| scope.spawn(connect)).collect();
                gate.wait();
                if round % 2 == 1 {
                    registry.revoke(&invite.share_id, &invite.invite_id);
                }
                tries.into_iter().filter_map(|t| t.join().unwrap()).collect()
            });
            let alive = guests.iter().filter(|g| g.killed.borrow().is_none()).count();
            assert_eq!(alive, if round % 2 == 1 { 0 } else { 1 });
        }
    }

    #[test]
    fn views_and_debug_output_have_no_hash() {
        let registry = Registry::new();
        let invite = registry.create(new_share("t1", "Mina")).unwrap();
        let hashed = hash(invite.token.expose());
        let shown = serde_json::to_string(&registry.states()).unwrap()
            + &format!("{:?} {:?}", registry.states(), registry.stored());
        assert!(shown.contains("Mina"));
        assert!(!shown.contains(&hashed) && !shown.contains(&invite.token.expose()[4..]));
        assert!(!serde_json::to_string(&registry.states()).unwrap().to_lowercase().contains("hash"));
    }

    #[test]
    fn nothing_printable_contains_a_token() {
        let registry = Registry::new();
        let mut events = registry.subscribe();
        let invite = registry.create(new_share("t1", "Mina")).unwrap();
        let guest = registry.authenticate(&invite.share_id, invite.token.expose()).unwrap();
        let mut printed = format!("{invite:?} {:?} {:?} {:?}", registry.states(), registry.stored(), guest.who);
        printed += &format!("{:?}", registry.authenticate(&invite.share_id, "tok-of-t1").err());
        drop(guest);
        registry.revoke(&invite.share_id, &invite.invite_id);
        while let Ok(event) = events.try_recv() {
            printed += &format!("{event:?}");
        }
        for error in [
            CreateError::Shell,
            CreateError::BadName,
            CreateError::Paused,
            CreateError::TooManyInvites,
            CreateError::Random,
        ] {
            printed += &format!("{error} {error:?}");
        }
        assert!(printed.contains("Token([hidden])"));
        assert!(!printed.contains(&invite.token.expose()[4..]));
        assert!(!printed.contains("tok-of-t1"));
    }
}
