//! Runs sharing on the host's side: the server listens only while at least one share is live, and
//! the tunnel is open only while one of those is meant for people outside. In the same way it
//! listens at a private address only while a live share uses that one. The registry decides
//! who may watch; this decides whether anybody can get here at all, and keeps the registry's
//! saved copy up to date.

use super::assets::GuestPage;
use super::foreground::Foreground;
use super::network::{is_private, PrivateAddress};
use super::registry::{
    is_shell, CommonView, CreateError, GuestRef, InviteView, NewShare, Reach, Registry, ShareEvent, ShareView,
};
use super::server::{self, ScreenSource, ShareServer};
use super::store::{self, Store};
use super::talk::{GuestRequest, HostChatItem, ParticipantView};
use super::tls::{Certificates, CustomTls, Identity, PrivateTls};
use super::tunnel::{Launcher, Look, Tunnel, TunnelCheck, TunnelError};
use super::{EndReason, HistoryItem, Status};
use futures::future::{join_all, BoxFuture};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, MutexGuard, RwLock, Weak};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::watch;
use tokio::time::{sleep, sleep_until, timeout, Instant};

const LOAD_RETRY: Duration = Duration::from_secs(5);
/// How long a command waits for the saved shares, right after the start of the app.
const LOAD_PATIENCE: Duration = Duration::from_secs(10);
/// How long ending or pausing waits for the server to be gone; that goes on by itself.
const STOP_PATIENCE: Duration = Duration::from_secs(5);
/// One look at a terminal's foreground takes microseconds, one at this computer's addresses a few
/// milliseconds.
const LOOK_PATIENCE: Duration = Duration::from_millis(500);
/// Making or reading a certificate takes milliseconds.
const DISK_PATIENCE: Duration = Duration::from_secs(5);
/// How many looks in a row have to find the shell. One alone could fall between two programs, or
/// into a restart of the terminal.
const SHELL_LOOKS: u32 = 2;
/// So many looks in a row that did not find a program pause a share as well: they failed, took too
/// long or had no answer. Not on a system that never has one (`Foreground::can_tell`).
const UNSURE_LOOKS: u32 = 5;
/// So many lookups of this computer's addresses in a row without an answer pause the private
/// shares. An answer without the address does it at once.
const UNANSWERED_LOOKUPS: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// An argument the app's own UI would not send.
    Invalid,
    /// No such share or invite (any more).
    NotFound,
    /// The terminal does not run (yet). A share it has stays as it is.
    TerminalGone,
    /// A plain shell is never shared.
    Shell,
    /// The tab shows its shell's prompt.
    NoAgent,
    /// The system does not say what is in front of the tab, on Windows never, so guests' requests
    /// cannot be allowed.
    NoLook,
    /// The share is paused or lost its connection: resume it first.
    Paused,
    /// The tab's share was ended or paused while this was still starting.
    Cancelled,
    TooManyInvites,
    /// The saved shares are not loaded yet.
    NotReady,
    /// Development build without `npm run build:share`.
    GuestPageMissing,
    /// No such guest (any more).
    ParticipantNotFound,
    /// The share has no common token.
    CommonOff,
    /// Empty, or with control characters.
    TextInvalid,
    TextTooLong,
    ChatOff,
    /// The message to react to is not kept any more.
    MessageGone,
    /// It takes no more reactions, or its room does not.
    ReactionsFull,
    PortBusy,
    /// The address is not a private one, or this computer does not have it (any more).
    PrivateAddressMissing,
    /// The live share is reached in another way, and its guests would lose their link: pause it
    /// and resume it in the new way. Also when another tab is shared at the same private address
    /// with HTTPS and this one is to be without, or the other way round.
    ReachMismatch,
    /// The certificate for HTTPS could not be made or saved, or took too long to read.
    TlsFailed,
    /// The rest is about the host's own certificate. None is set.
    TlsNotSet,
    /// Not the full path of a file.
    TlsPathInvalid,
    /// Not a plain DNS name.
    TlsHostNameInvalid,
    TlsCertUnreadable,
    TlsKeyUnreadable,
    TlsNotACertificate,
    /// Also for an encrypted key, or one of a kind that is not supported.
    TlsNotAKey,
    TlsKeyMismatch,
    TlsExpired,
    TlsNotYetValid,
    /// The certificate is not for the host name.
    TlsNameMismatch,
    /// Nothing is wrong with it, but another tab is still shared at this address with the one from
    /// before, and its guests would lose their link.
    TlsEarlierInUse,
    /// cloudflared is not installed.
    TunnelMissing,
    TunnelTimeout,
    TunnelFailed,
    /// The app is quitting.
    Closing,
    Internal,
}

/// What a command rejects with.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ShareError {
    pub code: ErrorCode,
    /// English, for a log or as a last resort.
    pub message: String,
}

impl ShareError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    fn not_found() -> Self {
        Self::new(ErrorCode::NotFound, "there is no such share")
    }

    fn cancelled() -> Self {
        Self::new(ErrorCode::Cancelled, "sharing this tab was stopped meanwhile")
    }
}

impl From<CreateError> for ShareError {
    fn from(error: CreateError) -> Self {
        let code = match error {
            CreateError::Shell => ErrorCode::Shell,
            CreateError::BadName => ErrorCode::Invalid,
            CreateError::OtherReach => ErrorCode::ReachMismatch,
            CreateError::Paused => ErrorCode::Paused,
            CreateError::TooManyInvites => ErrorCode::TooManyInvites,
            CreateError::Random => ErrorCode::Internal,
        };
        Self::new(code, error.to_string())
    }
}

impl From<TunnelError> for ShareError {
    fn from(error: TunnelError) -> Self {
        match error {
            TunnelError::Missing => Self::new(ErrorCode::TunnelMissing, "cloudflared is not installed"),
            TunnelError::Timeout => Self::new(ErrorCode::TunnelTimeout, "cloudflared gave no address in time"),
            TunnelError::Failed(why) => {
                Self::new(ErrorCode::TunnelFailed, format!("cloudflared did not start: {why}"))
            }
            TunnelError::Cancelled => Self::cancelled(),
            TunnelError::Closed => Self::new(ErrorCode::Closing, "the app is quitting"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TunnelState {
    /// Not needed: nothing is shared, or only on this computer.
    Off,
    Starting,
    On,
    /// It broke while a tab was shared; those shares wait for the host.
    Lost,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ShareState {
    Live,
    /// Loaded after a restart, or paused by the host.
    Paused,
    /// Paused because the tunnel broke.
    Lost,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PausedBy {
    /// Loaded from an earlier run of the app.
    Restart,
    Host,
    /// The agent quit, was killed or suspended: guests would see the shell.
    AgentQuit,
    /// Nobody could tell any more whether an agent runs there: it did not report, or the terminal
    /// could not be looked at.
    AgentUnknown,
    TunnelLost,
    /// This computer no longer has the share's private address.
    AddressGone,
}

/// Everything the UI shows. No tokens and no hashes.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostView {
    /// False until the saved shares are loaded.
    pub ready: bool,
    pub tunnel: TunnelState,
    /// Where public links start, without a slash at the end; without a tunnel, the address on
    /// this computer. `None` while nothing is shared.
    pub link_base: Option<String>,
    /// The last change could not be saved; it is tried again by itself.
    pub unsaved: bool,
    pub shares: Vec<SharedTab>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedTab {
    pub terminal_id: String,
    pub share_id: String,
    pub tab_name: String,
    pub cli_type: String,
    pub state: ShareState,
    /// `None` while live.
    pub paused_by: Option<PausedBy>,
    /// `tunnel`, `private` or `local`.
    pub reach: &'static str,
    /// For `private`.
    pub private_address: Option<Ipv4Addr>,
    /// For `private`: `off`, `self` or `custom`.
    pub private_tls: Option<&'static str>,
    /// Of the certificate guests are shown, for the host to read out. Only while live, and only
    /// for `self`.
    pub cert_fingerprint: Option<String>,
    /// The link works on this computer only: true exactly for `local`.
    pub local_only: bool,
    /// Only while live.
    pub link: Option<String>,
    /// How many are watching now.
    pub guests: usize,
    /// Guests may ask for something to be typed. False whenever it is not live.
    pub allow_requests: bool,
    /// Which guests: `personal` or `all`. `personal` while they are off.
    pub requests_from: super::talk::RequestsFrom,
    pub allow_chat: bool,
    /// Guests may call the host while the agent waits for an answer.
    pub allow_nudge: bool,
    /// While the agent waits for an answer: the number of that question, as in a call of a guest.
    pub question: Option<u64>,
    /// Everybody who was here since the share exists, without those thrown out.
    pub participants: Vec<ParticipantView>,
    pub common: Option<CommonView>,
    pub invites: Vec<InviteView>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Notice {
    Connected { guest: GuestView },
    /// The same invite connected from somewhere else; the older connection was dropped.
    Replaced { guest: GuestView },
    /// `reason` is empty when the guest left by itself.
    Disconnected { guest: GuestView, reason: Option<EndReason> },
    TunnelLost,
    /// Not by the host: `reason` is `agentQuit`, `agentUnknown` or `addressGone`.
    Paused { tab: TabView, reason: PausedBy },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabView {
    pub terminal_id: String,
    pub share_id: String,
    pub tab_name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestView {
    pub terminal_id: String,
    pub share_id: String,
    pub invite_id: String,
    pub name: String,
    /// These two only for a guest with the common token.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub participant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub common: Option<bool>,
}

impl From<GuestRef> for GuestView {
    fn from(who: GuestRef) -> Self {
        let GuestRef { terminal_id, share_id, participant_id, name, common } = who;
        let (invite_id, participant_id) =
            if common { (COMMON_INVITE.to_string(), Some(participant_id)) } else { (participant_id, None) };
        Self { terminal_id, share_id, invite_id, name, participant_id, common: common.then_some(true) }
    }
}

/// Stands for the common token where a notice has the id of a personal invite. No such id is
/// that short.
const COMMON_INVITE: &str = "common";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingNews {
    pub share_id: String,
    pub ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatNews {
    pub share_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item: Option<HostChatItem>,
    /// Instead of an item: somebody reacted to one, or took it back.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reaction: Option<super::ReactionChange>,
    /// Instead of both: some were missed, and the window has to read all of them again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reload: Option<bool>,
}

/// What the app is told.
pub enum News {
    State(HostView),
    Notice(Notice),
    /// For the main window alone.
    Request(GuestRequest),
    /// For the main window alone, too.
    Withdrawn(super::talk::Withdrawn),
    /// And this.
    Order(super::talk::GuestOrder),
    Typing(TypingNews),
    Chat(ChatNews),
    /// For the main window alone: one notice for one call.
    Nudge(super::talk::Nudge),
}

/// One of the two answers that hold a token. No `Debug`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub share_id: String,
    pub invite_id: String,
    pub link: String,
    pub token: String,
}

/// The other one.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Secret {
    /// `None` while the share is not live: there is no address then.
    pub link: Option<String>,
    pub token: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resumed {
    pub share_id: String,
    pub link: String,
}

/// The host's own certificate is fine now.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTlsCheck {
    /// Milliseconds since the epoch.
    pub expires_at: i64,
}

pub struct NewGuest {
    pub terminal_id: String,
    pub tab_name: String,
    pub cli_type: String,
    pub guest_name: String,
    /// For a tab that is shared already see [`Reach::with`].
    pub reach: Reach,
    /// The share this is for, when the window has no fresh report of the agent. It must not start
    /// a new one then.
    pub only_into: Option<String>,
}

/// What the tab is now: another program may run in it than when it was paused.
pub struct Resume {
    pub share_id: String,
    pub tab_name: String,
    pub cli_type: String,
    /// Decided anew, unless the share is live already.
    pub reach: Reach,
}

/// What the host needs from the app.
pub struct Parts {
    pub source: Arc<dyn ScreenSource>,
    /// May block.
    pub terminal_exists: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    pub foreground: Arc<dyn Foreground>,
    /// How often the live shares are looked at. The second look in a row that finds the shell
    /// pauses the share.
    pub look_every: Duration,
    /// May block. Asked once per server start.
    pub page: Arc<dyn Fn() -> Result<GuestPage, String> + Send + Sync>,
    pub store: Arc<dyn Store>,
    /// How long a change may stay unsaved before the next try.
    pub save_retry: Duration,
    pub launcher: Launcher,
    /// The share port, `None` when it is taken.
    pub bind: Arc<dyn Fn() -> BoxFuture<'static, Option<TcpListener>> + Send + Sync>,
    /// The same at this private address.
    pub bind_private: Arc<dyn Fn(Ipv4Addr) -> BoxFuture<'static, Option<TcpListener>> + Send + Sync>,
    /// Those this computer has now. May block.
    pub private_addresses: Arc<dyn Fn() -> Vec<PrivateAddress> + Send + Sync>,
    /// For HTTPS at private addresses.
    pub certificates: Certificates,
    pub tell: Box<dyn Fn(News) + Send + Sync>,
}

/// The server listens at a private address.
struct Listening {
    /// Where links start.
    base: String,
    tls: PrivateTls,
    /// What it shows its guests, whatever has become of the files since. `None` without HTTPS.
    identity: Option<Identity>,
    /// True stops it.
    closing: watch::Sender<bool>,
}

struct Running {
    server: ShareServer,
    /// Which of our tunnels leads here.
    tunnel: Option<u64>,
}

struct Shown {
    tunnel: TunnelState,
    /// The server's address on this computer, while it runs.
    local_base: Option<String>,
    /// The tunnel's, while it is open.
    public_base: Option<String>,
    /// Those that are closing too, until somebody who holds `run` has tidied up.
    private: HashMap<Ipv4Addr, Listening>,
    /// Where the start that holds `run` needs the server, before its share is live.
    opening: Option<Ipv4Addr>,
    /// The app is quitting.
    closed: bool,
    unsaved: bool,
    /// Why shares are paused, by share id. Those that are not in here were loaded that way.
    paused: HashMap<String, PausedBy>,
    host_name: String,
    /// Where the running server reads that name.
    server_name: Option<Arc<RwLock<String>>>,
    tunnels: u64,
}

impl Shown {
    fn tunnel_is_gone(&mut self) {
        let lost = self.paused.values().any(|by| *by == PausedBy::TunnelLost);
        self.tunnel = if lost { TunnelState::Lost } else { TunnelState::Off };
    }
}

/// An invite or a resume that is under way.
struct Start {
    terminal_id: String,
    cancelled: watch::Sender<bool>,
}

impl Start {
    /// Done once somebody cancels it, right away when that happened before.
    async fn cancelled(&self) {
        // An error would mean the sender is gone, and `self` holds it.
        let _ = self.cancelled.subscribe().wait_for(|cancelled| *cancelled).await;
    }
}

fn cancel(starts: &[Weak<Start>], terminal_id: &str) {
    for start in starts.iter().filter_map(Weak::upgrade) {
        if start.terminal_id == terminal_id {
            start.cancelled.send_replace(true);
        }
    }
}

pub struct ShareHost {
    registry: Registry,
    parts: Parts,
    /// Held while the server or the tunnel starts or stops, which can take most of a minute.
    /// Nothing that takes access away waits for it.
    run: tokio::sync::Mutex<Option<Running>>,
    /// So that ending or pausing also stops what is not in the registry yet.
    starts: Mutex<Vec<Weak<Start>>>,
    shown: Mutex<Shown>,
    /// Where the host's own certificate is. Saved with the shares.
    custom_tls: Mutex<Option<CustomTls>>,
    /// The text that is known to be in the store.
    saved: tokio::sync::Mutex<Option<String>>,
    /// Something that the registry does not know of could not be saved.
    unsaved: tokio::sync::Notify,
    ready: watch::Sender<bool>,
    /// So that the newest state is also the last one told.
    telling: Mutex<()>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ShareHost {
    pub fn new(registry: Registry, parts: Parts) -> Arc<Self> {
        Arc::new(Self {
            registry,
            parts,
            run: tokio::sync::Mutex::new(None),
            starts: Mutex::default(),
            shown: Mutex::new(Shown {
                tunnel: TunnelState::Off,
                local_base: None,
                public_base: None,
                private: HashMap::new(),
                opening: None,
                closed: false,
                unsaved: false,
                paused: HashMap::new(),
                host_name: String::new(),
                server_name: None,
                tunnels: 0,
            }),
            custom_tls: Mutex::default(),
            saved: tokio::sync::Mutex::new(None),
            unsaved: tokio::sync::Notify::new(),
            ready: watch::channel(false).0,
            telling: Mutex::new(()),
        })
    }

    /// Loads the saved shares, all paused, and follows the registry from then on. Runs as long as
    /// the app does.
    pub async fn work(self: Arc<Self>) {
        let me = self.clone();
        let _ = tokio::task::spawn_blocking(move || me.parts.launcher.kill_leftover()).await;
        tokio::join!(self.keep_saved(), self.pass_on_news(), self.watch_agents());
    }

    /// Whether the shell is in front, `None` also when the look itself failed or did not end in
    /// time, and whether that is only assumed because the terminal is out of reach.
    async fn look(&self, terminal_id: &str) -> (Option<bool>, bool) {
        let (foreground, id) = (self.parts.foreground.clone(), terminal_id.to_string());
        let look = tokio::task::spawn_blocking(move || {
            let shell = foreground.shell_in_foreground(&id);
            (shell, shell == Some(true) && foreground.out_of_reach(&id))
        });
        match timeout(LOOK_PATIENCE, look).await {
            Ok(Ok(seen)) => return seen,
            Ok(Err(e)) => crate::safe_eprintln!("[share] looking at terminal {terminal_id} failed: {e}"),
            Err(_) => crate::safe_eprintln!("[share] looking at terminal {terminal_id} takes too long"),
        }
        (None, false)
    }

    /// Pauses a live share whose tab shows its shell, or cannot be looked at for a while, whether
    /// a window has that terminal or not. Looks at nothing while nothing is live.
    async fn watch_agents(self: &Arc<Self>) {
        // By share: how many of the last looks in a row found the shell, and how many no program.
        let mut before = HashMap::<String, (u32, u32)>::new();
        // How many of the last lookups of the addresses in a row had no answer.
        let mut unanswered = 0;
        loop {
            // First, so that no share that goes live is missed.
            let mut events = self.registry.subscribe();
            if self.registry.states().iter().all(|s| s.paused) {
                before.clear();
                unanswered = 0;
                if let Err(RecvError::Closed) = events.recv().await {
                    return;
                }
                continue;
            }
            sleep(self.parts.look_every).await;
            let mut shares = self.registry.states();
            shares.retain(|s| !s.paused);
            // All at once, so that one that hangs does not hold up the others.
            let looks = join_all(shares.iter().map(|s| self.look(&s.terminal_id)));
            let (looks, ()) = tokio::join!(looks, self.pause_without_address(&shares, &mut unanswered));
            let can_tell = self.parts.foreground.can_tell();
            let mut paused = false;
            let mut now = HashMap::new();
            for (share, (shell, assumed)) in shares.iter().zip(looks).filter(|(_, (shell, _))| *shell != Some(false)) {
                let (shells, unsure) = before.get(&share.share_id).copied().unwrap_or_default();
                let (shells, unsure) = (if shell.is_some() { shells + 1 } else { 0 }, unsure + 1);
                if shells >= SHELL_LOOKS || (can_tell && unsure >= UNSURE_LOOKS) {
                    let quit = shells >= SHELL_LOOKS && !assumed;
                    paused |= self.pause_now(share, if quit { PausedBy::AgentQuit } else { PausedBy::AgentUnknown });
                } else {
                    now.insert(share.share_id.clone(), (shells, unsure));
                }
            }
            if paused {
                // Not waited for: the other shares are still to be looked at.
                tokio::spawn({
                    let me = self.clone();
                    async move { me.settle().await }
                });
            }
            before = now;
        }
    }

    async fn keep_saved(&self) {
        let mut events = self.registry.subscribe();
        loop {
            match self.parts.store.load().await {
                Ok(text) => {
                    *locked(&self.custom_tls) = text.as_deref().and_then(store::decode_custom_tls);
                    {
                        let mut shown = locked(&self.shown);
                        let by_host = text.as_deref().map(store::decode_host_paused).unwrap_or_default();
                        shown.paused.extend(by_host.into_iter().map(|id| (id, PausedBy::Host)));
                        self.registry.load(text.as_deref().map(store::decode).unwrap_or_default());
                    }
                    *self.saved.lock().await = text;
                    break;
                }
                Err(e) => crate::safe_eprintln!("[share] {e}"),
            }
            sleep(LOAD_RETRY).await;
        }
        self.ready.send_replace(true);
        self.tell_state();

        let mut retry_at = None;
        loop {
            let retry = async {
                match retry_at {
                    Some(at) => sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                event = events.recv() => match event {
                    Ok(ShareEvent::Changed) | Err(RecvError::Lagged(_)) => {}
                    Ok(_) => continue,
                    Err(RecvError::Closed) => return,
                },
                () = self.unsaved.notified() => {}
                _ = retry => {}
            }
            retry_at = (!self.save().await).then(|| Instant::now() + self.parts.save_retry);
        }
    }

    /// Writes the shares as they are now, unless the store has them already. False when that
    /// failed; `keep_saved` tries again.
    async fn save(&self) -> bool {
        // Before the first load, saving would wipe what is there.
        if !*self.ready.borrow() {
            return true;
        }
        let mut saved = self.saved.lock().await;
        let custom_tls = locked(&self.custom_tls).clone();
        let host_paused = {
            let shown = locked(&self.shown);
            // The reason of one that was resumed may still be in there.
            let by_host = |s: &ShareView| s.paused && shown.paused.get(&s.share_id) == Some(&PausedBy::Host);
            self.registry.states().into_iter().filter(by_host).map(|s| s.share_id).collect()
        };
        let text = store::encode(self.registry.stored(), custom_tls, host_paused);
        let result = match &*saved {
            Some(old) if *old == text => Ok(()),
            _ => self.parts.store.save(text.clone()).await,
        };
        let ok = result.is_ok();
        match result {
            Ok(()) => *saved = Some(text),
            Err(e) => {
                // It may have been written after all.
                *saved = None;
                crate::safe_eprintln!("[share] {e}");
            }
        }
        let changed = std::mem::replace(&mut locked(&self.shown).unsaved, !ok) == ok;
        if changed {
            self.tell_state();
        }
        ok
    }

    async fn pass_on_news(&self) {
        let mut events = self.registry.subscribe();
        loop {
            let notice = match events.recv().await {
                Ok(ShareEvent::Changed | ShareEvent::Asks) => None,
                // Chat may have been among what was lost.
                Err(RecvError::Lagged(_)) => {
                    self.tell_state();
                    for share in self.registry.states() {
                        let news = ChatNews { share_id: share.share_id, item: None, reaction: None, reload: Some(true) };
                        (self.parts.tell)(News::Chat(news));
                    }
                    continue;
                }
                Ok(ShareEvent::Connected(who)) => Some(Notice::Connected { guest: who.into() }),
                Ok(ShareEvent::Replaced(who)) => Some(Notice::Replaced { guest: who.into() }),
                Ok(ShareEvent::Disconnected(who, reason)) => {
                    Some(Notice::Disconnected { guest: who.into(), reason })
                }
                // The rest changes nothing in the state.
                Ok(ShareEvent::Request(request)) => {
                    (self.parts.tell)(News::Request(request));
                    continue;
                }
                Ok(ShareEvent::Order(order)) => {
                    (self.parts.tell)(News::Order(order));
                    continue;
                }
                Ok(ShareEvent::Withdrawn(withdrawn)) => {
                    (self.parts.tell)(News::Withdrawn(withdrawn));
                    continue;
                }
                Ok(ShareEvent::Typing { share_id, ids }) => {
                    (self.parts.tell)(News::Typing(TypingNews { share_id, ids }));
                    continue;
                }
                Ok(ShareEvent::Chat { share_id, item }) => {
                    let news = ChatNews { share_id, item: Some(item), reaction: None, reload: None };
                    (self.parts.tell)(News::Chat(news));
                    continue;
                }
                Ok(ShareEvent::Reaction { share_id, change }) => {
                    let news = ChatNews { share_id, item: None, reaction: Some(change), reload: None };
                    (self.parts.tell)(News::Chat(news));
                    continue;
                }
                Ok(ShareEvent::Nudge(nudge)) => {
                    (self.parts.tell)(News::Nudge(nudge));
                    continue;
                }
                Err(RecvError::Closed) => return,
            };
            self.tell_state();
            if let Some(notice) = notice {
                (self.parts.tell)(News::Notice(notice));
            }
        }
    }

    fn tell_state(&self) {
        let _in_order = locked(&self.telling);
        (self.parts.tell)(News::State(self.state()));
    }

    pub fn state(&self) -> HostView {
        let shares = self.registry.states();
        let shown = locked(&self.shown);
        let view = |s: ShareView| {
            let why = || shown.paused.get(&s.share_id).copied().unwrap_or(PausedBy::Restart);
            let paused_by = s.paused.then(why);
            let state = match paused_by {
                None => ShareState::Live,
                Some(PausedBy::TunnelLost) => ShareState::Lost,
                Some(_) => ShareState::Paused,
            };
            let listening = s.reach.private_address().and_then(|address| shown.private.get(&address));
            let listening = listening.filter(|_| state == ShareState::Live);
            let base = match s.reach {
                Reach::Tunnel => shown.public_base.as_deref(),
                Reach::Private(..) => listening.map(|l| l.base.as_str()),
                Reach::Local => shown.local_base.as_deref(),
            };
            let base = base.filter(|_| state == ShareState::Live);
            SharedTab {
                private_tls: s.reach.private_tls().map(PrivateTls::name),
                cert_fingerprint: listening.and_then(|l| l.identity.as_ref()?.fingerprint.clone()),
                link: base.map(|base| format!("{base}/share/{}", s.share_id)),
                guests: s.participants.iter().filter(|p| p.connected).count(),
                allow_requests: s.allow_requests,
                requests_from: s.requests_from,
                allow_chat: s.allow_chat,
                allow_nudge: s.allow_nudge,
                question: s.question,
                participants: s.participants,
                common: s.common,
                state,
                paused_by,
                reach: s.reach.name(),
                private_address: s.reach.private_address(),
                local_only: s.reach == Reach::Local,
                terminal_id: s.terminal_id,
                share_id: s.share_id,
                tab_name: s.tab_name,
                cli_type: s.cli_type,
                invites: s.invites,
            }
        };
        let mut shares: Vec<_> = shares.into_iter().map(view).collect();
        shares.sort_by(|a, b| a.share_id.cmp(&b.share_id));
        HostView {
            ready: *self.ready.borrow(),
            tunnel: shown.tunnel,
            link_base: shown.public_base.clone().or_else(|| shown.local_base.clone()),
            unsaved: shown.unsaved,
            shares,
        }
    }

    /// Invites somebody. The first invite of a tab starts sharing it.
    pub async fn invite(self: &Arc<Self>, new: NewGuest) -> Result<Invitation, ShareError> {
        let created = self.let_in(&new, |share| self.registry.create(share)).await?;
        Ok(Invitation {
            link: self.link(&created.share_id).ok_or_else(ShareError::not_found)?,
            share_id: created.share_id,
            invite_id: created.invite_id,
            token: created.token.expose().to_string(),
        })
    }

    /// Everything a new token needs. `create` puts it into the registry.
    async fn let_in<T>(
        self: &Arc<Self>,
        new: &NewGuest,
        create: impl FnOnce(NewShare<'_>) -> Result<T, CreateError>,
    ) -> Result<T, ShareError> {
        self.loaded().await?;
        // Whatever can be refused is refused before a tunnel opens for it.
        if is_shell(&new.cli_type) {
            return Err(CreateError::Shell.into());
        }
        let start = self.starting(&new.terminal_id);
        self.unless_cancelled(&start, || self.may_invite(new)).await?;
        self.check_address(new.reach).await?;
        let mut run = self.run_for(&start).await?;
        let created = async {
            self.unless_cancelled(&start, || Ok(())).await?;
            self.start(&mut run, new.reach, &start).await?;
            let NewGuest { terminal_id, tab_name, cli_type, guest_name, reach, .. } = new;
            let share = NewShare { terminal_id, tab_name, cli_type, guest_name, reach: *reach };
            let go = || {
                // Again: from here on a revoke waits, see `revoke_now`.
                self.may_invite(new)?;
                Ok(create(share)?)
            };
            self.unless_cancelled(&start, go).await
        }
        .await;
        self.stop_if_idle(&mut run).await;
        created
    }

    fn may_invite(&self, new: &NewGuest) -> Result<(), ShareError> {
        let share = self.registry.states().into_iter().find(|s| s.terminal_id == new.terminal_id);
        if new.only_into.is_some() && new.only_into.as_ref() != share.as_ref().map(|s| &s.share_id) {
            return Err(ShareError::not_found());
        }
        if share.as_ref().is_some_and(|s| s.paused) {
            return Err(CreateError::Paused.into());
        }
        // `create` looks once more.
        if share.is_some_and(|s| s.reach.with(new.reach).is_none()) {
            return Err(CreateError::OtherReach.into());
        }
        Ok(())
    }

    /// The link and token of an invite once more, `None` when it is from an earlier run.
    pub fn secret(&self, invite_id: &str) -> Option<Secret> {
        let token = self.registry.token(invite_id)?.expose().to_string();
        let states = self.registry.states();
        let share = states.iter().find(|s| s.invites.iter().any(|i| i.id == invite_id))?;
        Some(Secret { link: self.link(&share.share_id), token })
    }

    /// With its last usable invite the share ends: nobody could watch it any more.
    pub async fn revoke(self: &Arc<Self>, invite_id: &str) -> Result<(), ShareError> {
        self.loaded().await?;
        let states = self.registry.states();
        let share = states.iter().find(|s| s.invites.iter().any(|i| i.id == invite_id));
        // First the access, then the saved copy: a crash in between is the only way back.
        let Some(share) = share.filter(|s| self.revoke_now(s, invite_id)) else {
            return Err(ShareError::new(ErrorCode::NotFound, "there is no such invite"));
        };
        self.save().await;
        if self.share(&share.share_id).is_err() {
            self.settle().await;
        }
        Ok(())
    }

    /// When the share ends with this invite, so does what is still starting for its tab. A window
    /// let that pass without a fresh report of the agent, because the share was live.
    fn revoke_now(&self, share: &ShareView, invite_id: &str) -> bool {
        // Held over both, or a start could make a new share in between.
        let starts = locked(&self.starts);
        let revoked = self.registry.revoke(&share.share_id, invite_id);
        if revoked && self.share(&share.share_id).is_err() {
            cancel(&starts, &share.terminal_id);
        }
        revoked
    }

    /// Makes a paused or lost share live again, at a new address. The invites stay as they are.
    /// Without its terminal a share stays paused: after a restart of the app a tab only starts
    /// when it is opened, so this is no reason to end anything.
    pub async fn resume(self: &Arc<Self>, again: Resume) -> Result<Resumed, ShareError> {
        self.loaded().await?;
        let Resume { share_id, tab_name, cli_type, reach } = again;
        let share = self.share(&share_id)?;
        if is_shell(&cli_type) {
            return Err(CreateError::Shell.into());
        }
        // One that is live already may only be opened, as by an invite: its guests keep their
        // link. To make it narrower is refused too, or it would look as if that had been done.
        let allowed = || {
            let share = self.share(&share_id)?;
            if !share.paused && share.reach.with(reach) != Some(reach) {
                return Err(CreateError::OtherReach.into());
            }
            Ok(())
        };
        let start = self.starting(&share.terminal_id);
        self.unless_cancelled(&start, allowed).await?;
        self.check_address(reach).await?;
        let mut run = self.run_for(&start).await?;
        let resumed = async {
            self.unless_cancelled(&start, allowed).await?;
            self.start(&mut run, reach, &start).await?;
            let go = || {
                allowed()?;
                // While it is still paused, so nobody gets in on the old terms.
                if !self.registry.update(&share_id, &tab_name, &cli_type, reach) {
                    return Err(ShareError::not_found());
                }
                // False when it is live already.
                self.registry.resume(&share_id);
                Ok(())
            };
            self.unless_cancelled(&start, go).await
        }
        .await;
        self.stop_if_idle(&mut run).await;
        resumed?;
        let link = self.link(&share_id).ok_or_else(ShareError::not_found)?;
        Ok(Resumed { share_id, link })
    }

    /// Cuts every guest; the invites stay valid.
    pub async fn pause(self: &Arc<Self>, share_id: &str) -> Result<(), ShareError> {
        self.pause_by(share_id, PausedBy::Host).await
    }

    pub async fn pause_by(self: &Arc<Self>, share_id: &str, by: PausedBy) -> Result<(), ShareError> {
        self.loaded().await?;
        if self.pause_now(&self.share(share_id)?, by) {
            self.settle().await;
        }
        Ok(())
    }

    /// False when it was not live. The windows hear of an agent that quit once, whoever saw it
    /// first: one of them, or `watch_agents`.
    fn pause_now(&self, share: &ShareView, by: PausedBy) -> bool {
        self.cancel_starts(&share.terminal_id);
        {
            let mut shown = locked(&self.shown);
            if !self.registry.pause(&share.share_id) {
                return false;
            }
            shown.paused.insert(share.share_id.clone(), by);
        }
        if matches!(by, PausedBy::AgentQuit | PausedBy::AgentUnknown | PausedBy::AddressGone) {
            self.tell_state();
            let ShareView { terminal_id, share_id, tab_name, .. } = share.clone();
            let tab = TabView { terminal_id, share_id, tab_name };
            (self.parts.tell)(News::Notice(Notice::Paused { tab, reason: by }));
        }
        true
    }

    /// Ends a share for good: its tokens never work again.
    pub async fn end(self: &Arc<Self>, share_id: &str) -> Result<(), ShareError> {
        self.loaded().await?;
        self.cancel_starts(&self.share(share_id)?.terminal_id);
        if !self.registry.end(share_id) {
            return Err(ShareError::not_found());
        }
        self.save().await;
        self.settle().await;
        Ok(())
    }

    /// The same for a tab, and for an invite to it that is still starting. False when it was not
    /// shared, which is no error: every tab that closes asks.
    pub async fn end_for_terminal(self: &Arc<Self>, terminal_id: &str) -> Result<bool, ShareError> {
        self.cancel_starts(terminal_id);
        self.loaded().await?;
        // A start that was itself waiting for the load registers only after it: cancel again.
        self.cancel_starts(terminal_id);
        let ended = self.registry.end_for_terminal(terminal_id);
        if ended {
            self.save().await;
            self.settle().await;
        }
        Ok(ended)
    }

    /// `status`: `None` leaves it, `Some(None)` clears it. False when the tab is not shared.
    pub fn publish(
        &self,
        terminal_id: &str,
        status: Option<Option<Status>>,
        history: Option<Vec<HistoryItem>>,
    ) -> bool {
        let told = status.map(|status| self.registry.publish_status(terminal_id, status));
        let listed = history.map(|items| self.registry.publish_history(terminal_id, items));
        told.or(listed).unwrap_or(false)
    }

    /// The name guests see, for those who connect from now on.
    pub fn set_host_name(&self, name: String) {
        let mut shown = locked(&self.shown);
        if let Some(server) = &shown.server_name {
            *server.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = name.clone();
        }
        // No guest may call himself that.
        self.registry.set_host_name(&name);
        shown.host_name = name;
    }

    pub async fn check_tunnel(&self, look: Look) -> TunnelCheck {
        self.parts.launcher.check(look).await
    }

    /// The app quits or relaunches: no tunnel of ours may outlive it, and none may start any
    /// more; the same for listening at private addresses. Does not wait for anything that is
    /// under way.
    pub fn close(&self) {
        self.parts.launcher.close();
        let mut shown = locked(&self.shown);
        shown.closed = true;
        for listening in shown.private.values() {
            listening.closing.send_replace(true);
        }
    }

    /// Pauses the live shares whose private address this computer has lost. One look is enough:
    /// the next network may give it the same address again, with other people in it. Only a look
    /// without an answer gets [`UNANSWERED_LOOKUPS`] chances.
    async fn pause_without_address(self: &Arc<Self>, live: &[ShareView], unanswered: &mut u32) {
        if live.iter().all(|s| s.reach.private_address().is_none()) {
            *unanswered = 0;
            return;
        }
        let answer = self.private_addresses().await;
        *unanswered = if answer.is_some() { 0 } else { *unanswered + 1 };
        if (1..UNANSWERED_LOOKUPS).contains(unanswered) {
            return;
        }
        *unanswered = 0;
        let ours = answer.unwrap_or_default();
        let lost = |s: &&ShareView| s.reach.private_address().is_some_and(|address| !ours.contains(&address));
        let mut paused = false;
        for share in live.iter().filter(lost) {
            // Unless it was resumed at another address meanwhile.
            if self.share(&share.share_id).is_ok_and(|now| now.reach == share.reach) {
                paused |= self.pause_now(share, PausedBy::AddressGone);
            }
        }
        if paused {
            let me = self.clone();
            tokio::spawn(async move { me.settle().await });
        }
    }

    /// `None` when the lookup panicked or did not end in time. A lookup the system refused comes
    /// back empty, see `network::private_addresses`.
    async fn private_addresses(&self) -> Option<HashSet<Ipv4Addr>> {
        let list = self.parts.private_addresses.clone();
        let look = move || list().into_iter().map(|found| found.address).collect();
        match timeout(LOOK_PATIENCE, tokio::task::spawn_blocking(look)).await {
            Ok(Ok(found)) => return Some(found),
            Ok(Err(e)) => crate::safe_eprintln!("[share] looking for this computer's addresses failed: {e}"),
            Err(_) => crate::safe_eprintln!("[share] looking for this computer's addresses takes too long"),
        }
        None
    }

    async fn check_address(&self, reach: Reach) -> Result<(), ShareError> {
        let Some(address) = reach.private_address() else {
            return Ok(());
        };
        if is_private(address) && self.private_addresses().await.is_some_and(|ours| ours.contains(&address)) {
            return Ok(());
        }
        // Also without an answer: nothing opens at an address nobody can confirm.
        Err(ShareError::new(ErrorCode::PrivateAddressMissing, "this computer has no such private address"))
    }

    pub async fn custom_tls(&self) -> Result<Option<CustomTls>, ShareError> {
        self.loaded().await?;
        Ok(locked(&self.custom_tls).clone())
    }

    /// Whether a share could start with these files now.
    pub async fn check_custom_tls(&self, files: CustomTls) -> Result<CustomTlsCheck, ShareError> {
        let certificates = self.parts.certificates.clone();
        let look = tokio::task::spawn_blocking(move || certificates.custom(&files));
        match timeout(DISK_PATIENCE, look).await {
            Ok(Ok(found)) => found.map(|(_, until)| CustomTlsCheck { expires_at: until.unix_timestamp() * 1000 }),
            _ => Err(ShareError::new(ErrorCode::TlsFailed, "reading the certificate failed or takes too long")),
        }
    }

    /// Only files that are fine are kept. A listener that is open keeps what it started with.
    pub async fn set_custom_tls(&self, files: CustomTls) -> Result<CustomTlsCheck, ShareError> {
        self.loaded().await?;
        let check = self.check_custom_tls(files.clone()).await?;
        self.keep_custom_tls(Some(files)).await;
        Ok(check)
    }

    pub async fn clear_custom_tls(&self) -> Result<(), ShareError> {
        self.loaded().await?;
        self.keep_custom_tls(None).await;
        Ok(())
    }

    async fn keep_custom_tls(&self, files: Option<CustomTls>) {
        *locked(&self.custom_tls) = files;
        if !self.save().await {
            self.unsaved.notify_one();
        }
    }

    /// What guests are shown at this address, nothing without HTTPS. A cancelled start does not
    /// wait for the disk.
    async fn identity(
        &self,
        address: Ipv4Addr,
        tls: PrivateTls,
        start: &Start,
    ) -> Result<Option<Identity>, ShareError> {
        let certificates = self.parts.certificates.clone();
        let made = match tls {
            PrivateTls::Off => return Ok(None),
            PrivateTls::SelfMade => tokio::task::spawn_blocking(move || certificates.self_made(address)),
            PrivateTls::Custom => {
                let files = locked(&self.custom_tls).clone();
                let not_set = || ShareError::new(ErrorCode::TlsNotSet, "no certificate of your own is set");
                let files = files.ok_or_else(not_set)?;
                tokio::task::spawn_blocking(move || certificates.custom(&files).map(|(identity, _)| identity))
            }
        };
        let made = tokio::select! {
            biased;
            () = start.cancelled() => return Err(ShareError::cancelled()),
            made = timeout(DISK_PATIENCE, made) => made,
        };
        match made {
            Ok(Ok(made)) => made.map(Some),
            _ => Err(ShareError::new(ErrorCode::TlsFailed, "getting the certificate failed or takes too long")),
        }
    }

    /// Unless the server listens there in this way already. A cancelled start does not wait for
    /// the port.
    async fn open_private(
        &self,
        server: &mut ShareServer,
        address: Ipv4Addr,
        tls: PrivateTls,
        start: &Start,
    ) -> Result<(), ShareError> {
        // There is one listener per address, and the guests of another tab would lose their link.
        // Shares go live only while `run` is held, so none does from here on.
        let mut here = self.registry.states();
        here.retain(|s| !s.paused && s.reach.private_address() == Some(address));
        if here.iter().any(|s| s.reach.private_tls() != Some(tls)) {
            let why = "another tab is shared at this address, with HTTPS or without; pause it or share this one alike";
            return Err(ShareError::new(ErrorCode::ReachMismatch, why));
        }
        // More guests for a share that is live see what its other guests see.
        let mine = here.iter().any(|s| s.terminal_id == start.terminal_id);
        let open = {
            let mut shown = locked(&self.shown);
            // From here until `stop_if_idle`, `close_unused` leaves it open.
            shown.opening = Some(address);
            shown.private.get(&address).map(|listening| listening.tls == tls && !*listening.closing.borrow())
        };
        match open {
            Some(true) if mine || tls != PrivateTls::Custom => return Ok(()),
            // The host may have replaced the files, perhaps because somebody else has the key.
            Some(true) if !here.is_empty() => {
                let saved = self.identity(address, tls, start).await?;
                let shown = locked(&self.shown);
                let used = shown.private.get(&address).and_then(|listening| listening.identity.as_ref());
                if used.zip(saved.as_ref()).is_some_and(|(used, saved)| used.looks_like(saved)) {
                    return Ok(());
                }
                let why = "another tab is still shared at this address with the certificate from before";
                return Err(ShareError::new(ErrorCode::TlsEarlierInUse, why));
            }
            // The port has to be free first.
            Some(_) => server.close_private(address).await,
            None => {}
        }
        let identity = self.identity(address, tls, start).await?;
        let bound = tokio::select! {
            biased;
            () = start.cancelled() => return Err(ShareError::cancelled()),
            bound = (self.parts.bind_private)(address) => bound,
        };
        let Some(tcp) = bound else {
            // The address may have gone since it was checked.
            self.check_address(Reach::Private(address, tls)).await?;
            return Err(ShareError::new(ErrorCode::PortBusy, "the port for sharing is taken at this address"));
        };
        let mut shown = locked(&self.shown);
        if shown.closed {
            return Err(TunnelError::Closed.into());
        }
        let opened = server.open_private(address, tcp, identity.as_ref());
        let (base, closing) = opened.map_err(|e| ShareError::new(ErrorCode::Internal, e.to_string()))?;
        shown.private.insert(address, Listening { base, tls, identity, closing });
        Ok(())
    }

    /// Whether the terminal runs, `None` when there is no answer in time.
    async fn runs(&self, terminal_id: &str) -> Option<bool> {
        let (exists, id) = (self.parts.terminal_exists.clone(), terminal_id.to_string());
        let exists = timeout(LOOK_PATIENCE, tokio::task::spawn_blocking(move || exists(&id))).await;
        Some(exists.ok()?.unwrap_or(false))
    }

    async fn loaded(&self) -> Result<(), ShareError> {
        let mut ready = self.ready.subscribe();
        let loaded = timeout(LOAD_PATIENCE, ready.wait_for(|ready| *ready)).await;
        match loaded {
            Ok(Ok(_)) => Ok(()),
            _ => Err(ShareError::new(ErrorCode::NotReady, "the saved shares are not loaded yet")),
        }
    }

    fn share(&self, share_id: &str) -> Result<ShareView, ShareError> {
        self.registry.states().into_iter().find(|s| s.share_id == share_id).ok_or_else(ShareError::not_found)
    }

    /// `None` when the share is not live.
    fn link(&self, share_id: &str) -> Option<String> {
        self.state().shares.into_iter().find(|s| s.share_id == share_id)?.link
    }

    /// From here until the result is dropped, ending or pausing the tab's share stops this too.
    fn starting(&self, terminal_id: &str) -> Arc<Start> {
        let start = Arc::new(Start { terminal_id: terminal_id.to_string(), cancelled: watch::channel(false).0 });
        let mut starts = locked(&self.starts);
        starts.retain(|other| other.strong_count() > 0);
        starts.push(Arc::downgrade(&start));
        start
    }

    /// Always before the change in the registry. So either `unless_cancelled` sees this, or the
    /// change finds what that made.
    fn cancel_starts(&self, terminal_id: &str) {
        cancel(&locked(&self.starts), terminal_id);
    }

    /// Runs `go` if the terminal is there, does not show its shell, and nobody ended or paused
    /// its share meanwhile. Not either when the system should know about the shell and does not
    /// answer in time.
    async fn unless_cancelled<T>(
        &self,
        start: &Start,
        go: impl FnOnce() -> Result<T, ShareError>,
    ) -> Result<T, ShareError> {
        let no_answer = || ShareError::new(ErrorCode::Internal, "the app cannot tell what runs in this tab now");
        if !self.runs(&start.terminal_id).await.ok_or_else(no_answer)? {
            return Err(ShareError::new(ErrorCode::TerminalGone, "this terminal does not run"));
        }
        let (shell, _) = self.look(&start.terminal_id).await;
        let _nobody_cancels = locked(&self.starts);
        if *start.cancelled.borrow() {
            return Err(ShareError::cancelled());
        }
        match shell {
            Some(true) => Err(ShareError::new(ErrorCode::NoAgent, "no agent runs in this tab")),
            None if self.parts.foreground.can_tell() => Err(no_answer()),
            _ => go(),
        }
    }

    /// `run`, unless the start is cancelled while somebody else holds it.
    async fn run_for(&self, start: &Start) -> Result<tokio::sync::MutexGuard<'_, Option<Running>>, ShareError> {
        tokio::select! {
            biased;
            () = start.cancelled() => Err(ShareError::cancelled()),
            run = self.run.lock() => Ok(run),
        }
    }

    /// Server up, and the tunnel too when asked for. What is up already stays. A cancelled start
    /// does not wait for the tunnel's address, so `run` is free again at once.
    async fn start(
        self: &Arc<Self>,
        run: &mut Option<Running>,
        reach: Reach,
        start: &Start,
    ) -> Result<(), ShareError> {
        let running = match run {
            Some(running) => running,
            None => run.insert(self.start_server().await?),
        };
        if let Reach::Private(address, tls) = reach {
            return self.open_private(&mut running.server, address, tls, start).await;
        }
        if reach != Reach::Tunnel || running.tunnel.is_some() {
            return Ok(());
        }
        locked(&self.shown).tunnel = TunnelState::Starting;
        self.tell_state();
        let opened = self.parts.launcher.start(running.server.port(), start.cancelled()).await;
        let opened = opened.map_err(ShareError::from).and_then(|tunnel| {
            let set = running.server.set_tunnel_host(Some(&tunnel.host));
            set.map(|()| tunnel).map_err(|e| ShareError::new(ErrorCode::TunnelFailed, e))
        });
        let mut shown = locked(&self.shown);
        let Tunnel { host, gone } = match opened {
            Ok(tunnel) => tunnel,
            Err(e) => {
                shown.tunnel_is_gone();
                drop(shown);
                self.parts.launcher.stop();
                self.tell_state();
                return Err(e);
            }
        };
        shown.tunnels += 1;
        let id = shown.tunnels;
        shown.tunnel = TunnelState::On;
        shown.public_base = Some(format!("https://{host}"));
        drop(shown);
        running.tunnel = Some(id);
        self.tell_state();
        let me = self.clone();
        tokio::spawn(async move {
            if gone.await.is_ok() {
                me.tunnel_lost(id).await;
            }
        });
        Ok(())
    }

    async fn start_server(&self) -> Result<Running, ShareError> {
        let read = self.parts.page.clone();
        let page = tokio::task::spawn_blocking(move || read()).await;
        let page = page
            .map_err(|e| ShareError::new(ErrorCode::Internal, e.to_string()))?
            .map_err(|e| ShareError::new(ErrorCode::GuestPageMissing, e))?;
        let listener = (self.parts.bind)().await;
        let listener = listener
            .ok_or_else(|| ShareError::new(ErrorCode::PortBusy, "the port for sharing is taken by another program"))?;
        let server = server::serve(listener, self.registry.clone(), self.parts.source.clone(), &page)
            .map_err(|e| ShareError::new(ErrorCode::Internal, e.to_string()))?;
        let mut shown = locked(&self.shown);
        server.set_host_name(&shown.host_name);
        shown.server_name = Some(server.host_name());
        shown.local_base = Some(format!("http://127.0.0.1:{}", server.port()));
        Ok(Running { server, tunnel: None })
    }

    /// After something stopped being live. In a task of its own, because whoever holds `run` may
    /// be waiting for a tunnel; the caller has done the important part already.
    async fn settle(self: &Arc<Self>) {
        self.close_unused();
        let me = self.clone();
        let stopping = tokio::spawn(async move {
            let mut run = me.run.lock().await;
            me.stop_if_idle(&mut run).await;
        });
        let _ = timeout(STOP_PATIENCE, stopping).await;
    }

    /// Stops listening at the private addresses no live share uses, without waiting for `run`.
    /// `stop_if_idle` does the rest.
    fn close_unused(&self) {
        let shown = locked(&self.shown);
        let states = self.registry.states();
        for (address, listening) in &shown.private {
            let used = states.iter().any(|s| !s.paused && s.reach.private_address() == Some(*address));
            if !used && shown.opening != Some(*address) {
                listening.closing.send_replace(true);
            }
        }
    }

    /// Closes the tunnel and each private address when no live share needs it, and the server when
    /// nothing is live. Whoever holds `run` calls it last.
    async fn stop_if_idle(&self, run: &mut Option<Running>) {
        let (live, public, unused) = {
            // Before the registry is read, or a pause in between would lose its reason.
            let mut shown = locked(&self.shown);
            shown.opening = None;
            let (paused, live): (Vec<_>, Vec<_>) = self.registry.states().into_iter().partition(|s| s.paused);
            let public = live.iter().any(|s| s.reach == Reach::Tunnel);
            shown.paused.retain(|id, _| paused.iter().any(|s| s.share_id == *id));
            if !public {
                shown.public_base = None;
                shown.tunnel_is_gone();
            }
            if live.is_empty() {
                shown.local_base = None;
                shown.server_name = None;
            }
            let mut unused: Vec<_> = shown.private.keys().copied().collect();
            unused.retain(|address| !live.iter().any(|s| s.reach.private_address() == Some(*address)));
            for listening in unused.iter().filter_map(|address| shown.private.remove(address)) {
                // Now, and not only once the tunnel has been left.
                listening.closing.send_replace(true);
            }
            (live, public, unused)
        };
        // The server first, both times, so that guests still hear why.
        if live.is_empty() {
            if let Some(Running { server, .. }) = run.take() {
                server.shutdown().await;
                self.parts.launcher.stop();
            }
        } else if let Some(running) = run.as_mut().filter(|r| !public && r.tunnel.is_some()) {
            running.tunnel = None;
            running.server.leave_tunnel().await;
            self.parts.launcher.stop();
        }
        if let Some(running) = run {
            for address in unused {
                running.server.close_private(address).await;
            }
        }
        self.tell_state();
    }

    /// Nothing restarts by itself: the address would be a new one, which the host has to send to
    /// the guests anyway. Local shares never needed it and go on.
    async fn tunnel_lost(&self, id: u64) {
        let mut run = self.run.lock().await;
        let Some(running) = run.as_mut().filter(|r| r.tunnel == Some(id)) else {
            return;
        };
        running.tunnel = None;
        let _ = running.server.set_tunnel_host(None);
        {
            let mut shown = locked(&self.shown);
            shown.tunnel = TunnelState::Lost;
            shown.public_base = None;
            for share in self.registry.states().into_iter().filter(|s| !s.paused && s.reach == Reach::Tunnel) {
                if self.registry.pause(&share.share_id) {
                    shown.paused.insert(share.share_id, PausedBy::TunnelLost);
                }
            }
        }
        self.stop_if_idle(&mut run).await;
        (self.parts.tell)(News::Notice(Notice::TunnelLost));
    }
}

#[path = "host_talk.rs"]
pub mod host_talk;

#[cfg(all(test, unix))]
#[path = "host_tests.rs"]
mod tests;
