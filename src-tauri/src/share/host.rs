//! Runs sharing on the host's side: the server listens, and the tunnel is open, only while at
//! least one share is live. The registry decides who may watch; this decides whether anybody can
//! get here at all, and keeps the registry's saved copy up to date.

use super::assets::GuestPage;
use super::registry::{CreateError, GuestRef, InviteView, NewShare, Registry, ShareEvent};
use super::server::{self, ScreenSource, ShareServer};
use super::store::{self, Store};
use super::tunnel::{Launcher, Tunnel, TunnelCheck, TunnelError};
use super::{EndReason, HistoryItem, Status};
use futures::future::BoxFuture;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};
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
    /// The terminal does not run. `share_resume` has ended its share.
    TerminalGone,
    /// A plain shell is never shared.
    Shell,
    /// The share is paused or lost its connection: resume it first.
    Paused,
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
            TunnelError::Closed => Self::new(ErrorCode::Closing, "the app is quitting"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TunnelState {
    /// Not needed, or the server is for this computer only.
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
    /// Where links start, without a slash at the end. `None` while nothing is shared.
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
    link_base: Option<String>,
    unsaved: bool,
    /// Shares that were live when the tunnel broke.
    lost: HashSet<String>,
    host_name: String,
    tunnels: u64,
}

pub struct ShareHost {
    registry: Registry,
    parts: Parts,
    /// Held while the server or the tunnel starts or stops, which can take most of a minute.
    /// Nothing that takes access away waits for it.
    run: tokio::sync::Mutex<Option<Running>>,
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
            shown: Mutex::new(Shown {
                tunnel: TunnelState::Off,
                link_base: None,
                unsaved: false,
                lost: HashSet::new(),
                host_name: String::new(),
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
        let view = |s: super::registry::ShareView| {
            let state = match s.paused {
                false => ShareState::Live,
                true if shown.lost.contains(&s.share_id) => ShareState::Lost,
                true => ShareState::Paused,
            };
            let base = shown.link_base.as_deref().filter(|_| state == ShareState::Live);
            SharedTab {
                link: base.map(|base| link(base, &s.share_id)),
                guests: s.invites.iter().filter(|i| i.connected).count(),
                state,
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
            link_base: shown.link_base.clone(),
            unsaved: shown.unsaved,
            shares,
        }
    }

    /// Invites somebody. The first invite of a tab starts sharing it.
    pub async fn invite(self: &Arc<Self>, new: NewGuest) -> Result<Invitation, ShareError> {
        self.loaded().await?;
        // Whatever can be refused is refused before a tunnel opens for it.
        if super::registry::is_shell(&new.cli_type) {
            return Err(CreateError::Shell.into());
        }
        if !self.terminal_exists(&new.terminal_id).await {
            return Err(ShareError::new(ErrorCode::TerminalGone, "this terminal does not run"));
        }
        if self.registry.states().iter().any(|s| s.terminal_id == new.terminal_id && s.paused) {
            return Err(CreateError::Paused.into());
        }
        let mut run = self.run.lock().await;
        let started = self.start(&mut run, new.tunnel).await;
        let created = started.and_then(|()| {
            let NewGuest { terminal_id, tab_name, cli_type, guest_name, .. } = &new;
            Ok(self.registry.create(NewShare { terminal_id, tab_name, cli_type, guest_name })?)
        });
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

    pub async fn revoke(&self, invite_id: &str) -> Result<(), ShareError> {
        self.loaded().await?;
        let states = self.registry.states();
        let share = states.iter().find(|s| s.invites.iter().any(|i| i.id == invite_id));
        // First the access, then the saved copy: a crash in between is the only way back.
        if !share.is_some_and(|s| self.registry.revoke(&s.share_id, invite_id)) {
            return Err(ShareError::new(ErrorCode::NotFound, "there is no such invite"));
        }
        self.save().await;
        Ok(())
    }

    /// Makes a paused or lost share live again, at a new address. The invites stay as they are.
    /// A share whose terminal is gone is ended instead.
    pub async fn resume(self: &Arc<Self>, share_id: &str, tunnel: bool) -> Result<Resumed, ShareError> {
        self.loaded().await?;
        let states = self.registry.states();
        let share = states.iter().find(|s| s.share_id == share_id).ok_or_else(ShareError::not_found)?;
        if !self.terminal_exists(&share.terminal_id).await {
            self.end(share_id).await?;
            return Err(ShareError::new(
                ErrorCode::TerminalGone,
                "this terminal does not run any more; its share was ended",
            ));
        }
        let mut run = self.run.lock().await;
        let started = self.start(&mut run, tunnel).await;
        if started.is_ok() {
            // False when it is live already, or was ended meanwhile.
            self.registry.resume(share_id);
        }
        self.stop_if_idle(&mut run).await;
        started?;
        let link = self.link(share_id).ok_or_else(ShareError::not_found)?;
        Ok(Resumed { share_id: share_id.to_string(), link })
    }

    /// Cuts every guest; the invites stay valid.
    pub async fn pause(self: &Arc<Self>, share_id: &str) -> Result<(), ShareError> {
        self.loaded().await?;
        let states = self.registry.states();
        states.iter().find(|s| s.share_id == share_id).ok_or_else(ShareError::not_found)?;
        self.registry.pause(share_id);
        self.settle().await;
        Ok(())
    }

    /// Ends a share for good: its tokens never work again.
    pub async fn end(self: &Arc<Self>, share_id: &str) -> Result<(), ShareError> {
        self.loaded().await?;
        if !self.registry.end(share_id) {
            return Err(ShareError::not_found());
        }
        self.save().await;
        self.settle().await;
        Ok(())
    }

    /// The same for a tab. False when it was not shared, which is no error: every tab that closes
    /// asks.
    pub async fn end_for_terminal(self: &Arc<Self>, terminal_id: &str) -> Result<bool, ShareError> {
        self.loaded().await?;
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
    pub async fn set_host_name(&self, name: String) {
        locked(&self.shown).host_name = name.clone();
        if let Some(running) = &*self.run.lock().await {
            running.server.set_host_name(&name);
        }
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

    async fn terminal_exists(&self, terminal_id: &str) -> bool {
        let (exists, id) = (self.parts.terminal_exists.clone(), terminal_id.to_string());
        tokio::task::spawn_blocking(move || exists(&id)).await.unwrap_or(false)
    }

    /// `None` when the share is not live.
    fn link(&self, share_id: &str) -> Option<String> {
        let base = locked(&self.shown).link_base.clone()?;
        self.registry.is_live(share_id).then(|| link(&base, share_id))
    }

    /// Server up, and the tunnel too when asked for. One that is open already stays, also for a
    /// caller who needs only this computer: the server answers to a single address.
    async fn start(self: &Arc<Self>, run: &mut Option<Running>, tunnel: bool) -> Result<(), ShareError> {
        let running = match run {
            Some(running) => running,
            None => run.insert(self.start_server().await?),
        };
        if !tunnel || running.tunnel.is_some() {
            return Ok(());
        }
        locked(&self.shown).tunnel = TunnelState::Starting;
        self.tell_state();
        let opened = self.parts.launcher.start(running.server.port()).await;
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
        shown.link_base = Some(format!("https://{host}"));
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
        shown.link_base = Some(format!("http://127.0.0.1:{}", server.port()));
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

    async fn stop_if_idle(&self, run: &mut Option<Running>) {
        let paused: HashSet<_> =
            self.registry.states().into_iter().filter(|s| s.paused).map(|s| s.share_id).collect();
        let idle = !self.registry.states().iter().any(|s| !s.paused);
        let stopped = run.take_if(|_| idle);
        {
            let mut shown = locked(&self.shown);
            shown.lost.retain(|id| paused.contains(id));
            if idle {
                shown.link_base = None;
                shown.tunnel = if shown.lost.is_empty() { TunnelState::Off } else { TunnelState::Lost };
            }
        }
        if let Some(Running { server, .. }) = stopped {
            // The server first, so that guests still hear why.
            server.shutdown().await;
            self.parts.launcher.stop();
        }
        self.tell_state();
    }

    /// Nothing restarts by itself: the address would be a new one, which the host has to send to
    /// the guests anyway.
    async fn tunnel_lost(&self, id: u64) {
        let mut run = self.run.lock().await;
        let Some(running) = run.as_mut().filter(|r| r.tunnel == Some(id)) else {
            return;
        };
        running.tunnel = None;
        let _ = running.server.set_tunnel_host(None);
        let live: Vec<_> =
            self.registry.states().into_iter().filter(|s| !s.paused).map(|s| s.share_id).collect();
        {
            let mut shown = locked(&self.shown);
            shown.tunnel = TunnelState::Lost;
            shown.link_base = None;
            shown.lost.extend(live.iter().cloned());
        }
        for share_id in &live {
            self.registry.pause(share_id);
        }
        self.stop_if_idle(&mut run).await;
        (self.parts.tell)(News::Notice(Notice::TunnelLost));
    }
}

fn link(base: &str, share_id: &str) -> String {
    format!("{base}/share/{share_id}")
}

#[cfg(all(test, unix))]
#[path = "host_tests.rs"]
mod tests;
