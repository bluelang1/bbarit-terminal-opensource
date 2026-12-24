//! Runs sharing on the host's side: the server listens only while at least one share is live, and
//! the tunnel is open only while one of those is meant for people outside. The registry decides
//! who may watch; this decides whether anybody can get here at all, and keeps the registry's
//! saved copy up to date.

use super::assets::GuestPage;
use super::registry::{is_shell, CreateError, GuestRef, InviteView, NewShare, Registry, ShareEvent, ShareView};
use super::server::{self, ScreenSource, ShareServer};
use super::store::{self, Store};
use super::tunnel::{Launcher, Tunnel, TunnelCheck, TunnelError};
use super::{EndReason, HistoryItem, Status};
use futures::future::BoxFuture;
use serde::Serialize;
use std::collections::HashSet;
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
    /// The share is paused or lost its connection: resume it first.
    Paused,
    /// The tab's share was ended or paused while this was still starting.
    Cancelled,
    TooManyInvites,
    /// The saved shares are not loaded yet.
    NotReady,
    /// Development build without `npm run build:share`.
    GuestPageMissing,
    PortBusy,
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
    /// Out of reach for the tunnel; the link works on this computer only.
    pub local_only: bool,
    /// Only while live.
    pub link: Option<String>,
    /// How many are watching now.
    pub guests: usize,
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
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestView {
    pub terminal_id: String,
    pub share_id: String,
    pub invite_id: String,
    pub name: String,
}

impl From<GuestRef> for GuestView {
    fn from(who: GuestRef) -> Self {
        let GuestRef { terminal_id, share_id, invite_id, name } = who;
        Self { terminal_id, share_id, invite_id, name }
    }
}

/// What the app is told.
pub enum News {
    State(HostView),
    Notice(Notice),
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

pub struct NewGuest {
    pub terminal_id: String,
    pub tab_name: String,
    pub cli_type: String,
    pub guest_name: String,
    /// False shares the tab on this computer only. It cannot take back that the tab is shared
    /// through the tunnel already; true does open a local share to it.
    pub tunnel: bool,
}

/// What the tab is now: another program may run in it than when it was paused.
pub struct Resume {
    pub share_id: String,
    pub tab_name: String,
    pub cli_type: String,
    /// Decides anew whether the share is a local one.
    pub tunnel: bool,
}

/// What the host needs from the app.
pub struct Parts {
    pub source: Arc<dyn ScreenSource>,
    /// May block.
    pub terminal_exists: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    /// May block. Asked once per server start.
    pub page: Arc<dyn Fn() -> Result<GuestPage, String> + Send + Sync>,
    pub store: Arc<dyn Store>,
    /// How long a change may stay unsaved before the next try.
    pub save_retry: Duration,
    pub launcher: Launcher,
    /// The share port, `None` when it is taken.
    pub bind: Arc<dyn Fn() -> BoxFuture<'static, Option<TcpListener>> + Send + Sync>,
    pub tell: Box<dyn Fn(News) + Send + Sync>,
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
    unsaved: bool,
    /// Shares that were live when the tunnel broke.
    lost: HashSet<String>,
    host_name: String,
    /// Where the running server reads that name.
    server_name: Option<Arc<RwLock<String>>>,
    tunnels: u64,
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

pub struct ShareHost {
    registry: Registry,
    parts: Parts,
    /// Held while the server or the tunnel starts or stops, which can take most of a minute.
    /// Nothing that takes access away waits for it.
    run: tokio::sync::Mutex<Option<Running>>,
    /// So that ending or pausing also stops what is not in the registry yet.
    starts: Mutex<Vec<Weak<Start>>>,
    shown: Mutex<Shown>,
    /// The text that is known to be in the store.
    saved: tokio::sync::Mutex<Option<String>>,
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
                unsaved: false,
                lost: HashSet::new(),
                host_name: String::new(),
                server_name: None,
                tunnels: 0,
            }),
            saved: tokio::sync::Mutex::new(None),
            ready: watch::channel(false).0,
            telling: Mutex::new(()),
        })
    }

    /// Loads the saved shares, all paused, and follows the registry from then on. Runs as long as
    /// the app does.
    pub async fn work(self: Arc<Self>) {
        let me = self.clone();
        let _ = tokio::task::spawn_blocking(move || me.parts.launcher.kill_leftover()).await;
        tokio::join!(self.keep_saved(), self.pass_on_news());
    }

    async fn keep_saved(&self) {
        let mut events = self.registry.subscribe();
        loop {
            match self.parts.store.load().await {
                Ok(text) => {
                    self.registry.load(text.as_deref().map(store::decode).unwrap_or_default());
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
        let text = store::encode(self.registry.stored());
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
                Ok(ShareEvent::Changed) | Err(RecvError::Lagged(_)) => None,
                Ok(ShareEvent::Connected(who)) => Some(Notice::Connected { guest: who.into() }),
                Ok(ShareEvent::Replaced(who)) => Some(Notice::Replaced { guest: who.into() }),
                Ok(ShareEvent::Disconnected(who, reason)) => {
                    Some(Notice::Disconnected { guest: who.into(), reason })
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
            let state = match s.paused {
                false => ShareState::Live,
                true if shown.lost.contains(&s.share_id) => ShareState::Lost,
                true => ShareState::Paused,
            };
            let base = if s.local_only { &shown.local_base } else { &shown.public_base };
            let base = base.as_deref().filter(|_| state == ShareState::Live);
            SharedTab {
                link: base.map(|base| format!("{base}/share/{}", s.share_id)),
                guests: s.invites.iter().filter(|i| i.connected).count(),
                state,
                local_only: s.local_only,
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
        self.loaded().await?;
        // Whatever can be refused is refused before a tunnel opens for it.
        if is_shell(&new.cli_type) {
            return Err(CreateError::Shell.into());
        }
        let start = self.starting(&new.terminal_id);
        self.unless_cancelled(&start, || Ok(())).await?;
        if self.registry.states().iter().any(|s| s.terminal_id == new.terminal_id && s.paused) {
            return Err(CreateError::Paused.into());
        }
        let mut run = self.run_for(&start).await?;
        let created = async {
            self.unless_cancelled(&start, || Ok(())).await?;
            self.start(&mut run, new.tunnel, &start).await?;
            let NewGuest { terminal_id, tab_name, cli_type, guest_name, tunnel } = &new;
            let share = NewShare { terminal_id, tab_name, cli_type, guest_name, local_only: !tunnel };
            self.unless_cancelled(&start, || Ok(self.registry.create(share)?)).await
        }
        .await;
        self.stop_if_idle(&mut run).await;
        let created = created?;
        Ok(Invitation {
            link: self.link(&created.share_id).ok_or_else(ShareError::not_found)?,
            share_id: created.share_id,
            invite_id: created.invite_id,
            token: created.token.expose().to_string(),
        })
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
        let Some(share) = share.filter(|s| self.registry.revoke(&s.share_id, invite_id)) else {
            return Err(ShareError::new(ErrorCode::NotFound, "there is no such invite"));
        };
        self.save().await;
        if self.share(&share.share_id).is_err() {
            self.settle().await;
        }
        Ok(())
    }

    /// Makes a paused or lost share live again, at a new address. The invites stay as they are.
    /// Without its terminal a share stays paused: after a restart of the app a tab only starts
    /// when it is opened, so this is no reason to end anything.
    pub async fn resume(self: &Arc<Self>, again: Resume) -> Result<Resumed, ShareError> {
        self.loaded().await?;
        let Resume { share_id, tab_name, cli_type, tunnel } = again;
        let share = self.share(&share_id)?;
        if is_shell(&cli_type) {
            return Err(CreateError::Shell.into());
        }
        let start = self.starting(&share.terminal_id);
        self.unless_cancelled(&start, || Ok(())).await?;
        let mut run = self.run_for(&start).await?;
        let resumed = async {
            self.unless_cancelled(&start, || Ok(())).await?;
            self.start(&mut run, tunnel, &start).await?;
            let go = || {
                // While it is still paused, so nobody gets in on the old terms.
                if !self.registry.update(&share_id, &tab_name, &cli_type, !tunnel) {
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
        self.loaded().await?;
        self.cancel_starts(&self.share(share_id)?.terminal_id);
        if self.registry.pause(share_id) {
            self.settle().await;
        }
        Ok(())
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
        shown.host_name = name;
    }

    pub async fn check_tunnel(&self) -> TunnelCheck {
        self.parts.launcher.check().await
    }

    /// The app quits or relaunches: no tunnel of ours may outlive it, and none may start any
    /// more. Does not wait for anything that is under way.
    pub fn close(&self) {
        self.parts.launcher.close();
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
        for start in locked(&self.starts).iter().filter_map(Weak::upgrade) {
            if start.terminal_id == terminal_id {
                start.cancelled.send_replace(true);
            }
        }
    }

    /// Runs `go` if the terminal is there and nobody ended or paused its share meanwhile.
    async fn unless_cancelled<T>(
        &self,
        start: &Start,
        go: impl FnOnce() -> Result<T, ShareError>,
    ) -> Result<T, ShareError> {
        let (exists, id) = (self.parts.terminal_exists.clone(), start.terminal_id.clone());
        if !tokio::task::spawn_blocking(move || exists(&id)).await.unwrap_or(false) {
            return Err(ShareError::new(ErrorCode::TerminalGone, "this terminal does not run"));
        }
        let _nobody_cancels = locked(&self.starts);
        if *start.cancelled.borrow() {
            return Err(ShareError::cancelled());
        }
        go()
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
        tunnel: bool,
        start: &Start,
    ) -> Result<(), ShareError> {
        let running = match run {
            Some(running) => running,
            None => run.insert(self.start_server().await?),
        };
        if !tunnel || running.tunnel.is_some() {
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
                shown.tunnel = if shown.lost.is_empty() { TunnelState::Off } else { TunnelState::Lost };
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
        let me = self.clone();
        let stopping = tokio::spawn(async move {
            let mut run = me.run.lock().await;
            me.stop_if_idle(&mut run).await;
        });
        let _ = timeout(STOP_PATIENCE, stopping).await;
    }

    /// Closes the tunnel when no live share needs it, and the server when nothing is live.
    async fn stop_if_idle(&self, run: &mut Option<Running>) {
        let (paused, live): (Vec<_>, Vec<_>) = self.registry.states().into_iter().partition(|s| s.paused);
        let public = live.iter().any(|s| !s.local_only);
        {
            let mut shown = locked(&self.shown);
            shown.lost.retain(|id| paused.iter().any(|s| s.share_id == *id));
            if !public {
                shown.public_base = None;
                shown.tunnel = if shown.lost.is_empty() { TunnelState::Off } else { TunnelState::Lost };
            }
            if live.is_empty() {
                shown.local_base = None;
                shown.server_name = None;
            }
        }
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
        let mut cut = self.registry.states();
        cut.retain(|s| !s.paused && !s.local_only);
        {
            let mut shown = locked(&self.shown);
            shown.tunnel = TunnelState::Lost;
            shown.public_base = None;
            shown.lost.extend(cut.iter().map(|s| s.share_id.clone()));
        }
        for share in &cut {
            self.registry.pause(&share.share_id);
        }
        self.stop_if_idle(&mut run).await;
        (self.parts.tell)(News::Notice(Notice::TunnelLost));
    }
}

#[cfg(all(test, unix))]
#[path = "host_tests.rs"]
mod tests;
