//! The server guests reach through the tunnel: one static page and one WebSocket, both for
//! watching a shared terminal. It is the only thing on its port, so a tunnel to it exposes
//! nothing else of the app.
//!
//! One task per guest does everything in order (send, wait, read). Every wait, sends included,
//! also watches for "cut this guest" and for input from the guest, so a socket whose client
//! stopped reading can still be ended at once.

use super::registry::{Guest, Registry};
use super::{ClientMsg, EndReason, ServerMsg, PROTOCOL_VERSION};
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::serve::ListenerExt as _;
use axum::Router;
use futures::stream::{SplitSink, SplitStream};
use futures::{SinkExt as _, StreamExt as _};
use std::collections::VecDeque;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
use tokio::time::{interval_at, sleep_until, timeout, Instant};

/// Loopback port of the share server (debug builds use their own, like the other bridges).
#[cfg(debug_assertions)]
pub const SHARE_PORT: u16 = 19996;
#[cfg(not(debug_assertions))]
pub const SHARE_PORT: u16 = 19995;

/// The largest message a guest may send. The token message is under 100 bytes.
const MAX_INBOUND_BYTES: usize = 4 * 1024;

const CLOSE_NORMAL: u16 = 1000;
const CLOSE_GOING_AWAY: u16 = 1001;
const CLOSE_POLICY: u16 = 1008;

const CSP: &str = "default-src 'none'; script-src 'self'; connect-src 'self'; \
    style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// How the server sees terminals: it can look, and nothing else.
pub trait ScreenSource: Send + Sync + 'static {
    /// The screen so far plus everything after it, without a gap or a repeat. Called on a
    /// blocking thread. An error means there is no such terminal right now.
    fn watch(&self, terminal_id: &str) -> Result<ScreenWatch, String>;
}

pub struct ScreenWatch {
    /// Recent raw output.
    pub snapshot: String,
    /// DEC private modes that are on, such as 1049 (alternate screen).
    pub modes: Vec<u16>,
    pub cols: u16,
    pub rows: u16,
    /// A guest that falls behind sees `RecvError::Lagged` here. The channel's capacity is the
    /// bound on what is queued for one guest; 256 events is the intended size.
    pub events: broadcast::Receiver<ScreenEvent>,
}

#[derive(Clone, Debug)]
pub enum ScreenEvent {
    Output(Arc<str>),
    Size(u16, u16),
    Exited,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShareFile {
    Page,
    Script,
    Style,
}

/// The three files of the guest page. `None` is answered with 404.
pub trait ShareAssets: Send + Sync + 'static {
    fn read(&self, file: ShareFile) -> Option<Vec<u8>>;
}

impl<F: Fn(ShareFile) -> Option<Vec<u8>> + Send + Sync + 'static> ShareAssets for F {
    fn read(&self, file: ShareFile) -> Option<Vec<u8>> {
        self(file)
    }
}

#[derive(Clone, Copy)]
struct Limits {
    /// Sockets that have not shown a valid token yet.
    unauthenticated: usize,
    auth_timeout: Duration,
    /// One message that takes longer than this ends the guest.
    send_timeout: Duration,
    ping_every: Duration,
    /// The n-th lag inside the window ends the guest; earlier ones get a fresh snapshot.
    max_lags: usize,
    lag_window: Duration,
    /// Wait before looking for a restarted terminal; doubles on each try.
    rewatch_delay: Duration,
    rewatch_for: Duration,
    /// To deliver the last message and the close handshake.
    close_grace: Duration,
}

const LIMITS: Limits = Limits {
    unauthenticated: 32,
    auth_timeout: Duration::from_secs(10),
    send_timeout: Duration::from_secs(10),
    ping_every: Duration::from_secs(20),
    max_lags: 3,
    lag_window: Duration::from_secs(60),
    rewatch_delay: Duration::from_millis(250),
    rewatch_for: Duration::from_secs(10),
    close_grace: Duration::from_secs(1),
};

struct Shared {
    registry: Registry,
    source: Arc<dyn ScreenSource>,
    assets: Arc<dyn ShareAssets>,
    port: u16,
    tunnel_host: RwLock<Option<String>>,
    host_name: RwLock<String>,
    unauthenticated: Arc<Semaphore>,
    limits: Limits,
    /// True once the server stops.
    closing: watch::Sender<bool>,
    /// Open guest sockets.
    sockets: watch::Sender<usize>,
}

/// A running share server. Dropping it stops it; [`ShareServer::shutdown`] also waits until the
/// guests have been told.
pub struct ShareServer {
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<()>,
}

/// Binds the share port on loopback, `None` when it stays taken.
pub async fn bind() -> Option<TcpListener> {
    crate::browser_bridge::bind_with_retry(&format!("127.0.0.1:{SHARE_PORT}"), "share").await
}

/// Starts serving. Must be called inside a tokio runtime.
pub fn serve(
    listener: TcpListener,
    registry: Registry,
    source: Arc<dyn ScreenSource>,
    assets: Arc<dyn ShareAssets>,
) -> std::io::Result<ShareServer> {
    serve_with(listener, registry, source, assets, LIMITS)
}

fn serve_with(
    listener: TcpListener,
    registry: Registry,
    source: Arc<dyn ScreenSource>,
    assets: Arc<dyn ShareAssets>,
    limits: Limits,
) -> std::io::Result<ShareServer> {
    let shared = Arc::new(Shared {
        registry,
        source,
        assets,
        port: listener.local_addr()?.port(),
        tunnel_host: RwLock::new(None),
        host_name: RwLock::new(String::new()),
        unauthenticated: Arc::new(Semaphore::new(limits.unauthenticated)),
        limits,
        closing: watch::channel(false).0,
        sockets: watch::channel(0).0,
    });
    let app = router(shared.clone());
    let mut closing = shared.closing.subscribe();
    let listener = listener.tap_io(|tcp| {
        // Terminal output is many small messages; do not hold them back.
        let _ = tcp.set_nodelay(true);
    });
    let task = tokio::spawn(async move {
        let stop = async move { stopping(&mut closing).await };
        if let Err(e) = axum::serve(listener, app).with_graceful_shutdown(stop).await {
            crate::safe_eprintln!("[share] server stopped: {e}");
        }
    });
    Ok(ShareServer { shared, task })
}

impl ShareServer {
    pub fn port(&self) -> u16 {
        self.shared.port
    }

    /// The public host name of the tunnel, without scheme or path. From then on WebSockets are
    /// accepted only for that host. `None` accepts only loopback on this port.
    pub fn set_tunnel_host(&self, host: Option<&str>) -> Result<(), String> {
        let host = host.map(|h| h.trim().to_ascii_lowercase());
        if let Some(host) = &host {
            let ok = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':');
            if host.is_empty() || !host.chars().all(ok) {
                return Err("not a host name".into());
            }
        }
        *self.shared.tunnel_host.write().unwrap_or_else(|e| e.into_inner()) = host;
        Ok(())
    }

    /// The host's display name, sent to guests who connect from now on.
    pub fn set_host_name(&self, name: &str) {
        *self.shared.host_name.write().unwrap_or_else(|e| e.into_inner()) = name.to_string();
    }

    /// Tells every guest `closing`, frees the port and waits for both, a few seconds at most.
    /// The invites stay valid in the registry.
    pub async fn shutdown(mut self) {
        self.shared.closing.send_replace(true);
        let mut sockets = self.shared.sockets.subscribe();
        let limit = self.shared.limits.close_grace * 2;
        let _ = timeout(limit, sockets.wait_for(|open| *open == 0)).await;
        if timeout(limit, &mut self.task).await.is_err() {
            self.task.abort();
        }
    }
}

/// Resolves once the server stops. The lock guard `wait_for` returns is dropped in here, since it
/// may not be held across an await.
async fn stopping(closing: &mut watch::Receiver<bool>) {
    let _ = closing.wait_for(|closing| *closing).await;
}

impl Drop for ShareServer {
    fn drop(&mut self) {
        self.shared.closing.send_replace(true);
    }
}

fn router(shared: Arc<Shared>) -> Router {
    Router::new()
        .route("/share/{id}", get(page))
        .route("/share-assets/share.js", get(script))
        .route("/share-assets/share.css", get(style))
        .route("/share/{id}/ws", get(socket))
        .fallback(not_found)
        .method_not_allowed_fallback(not_found)
        .with_state(shared)
        .layer(axum::middleware::map_response(add_headers))
}

async fn add_headers(mut response: Response) -> Response {
    const HEADERS: [(HeaderName, &str); 4] = [
        (header::REFERRER_POLICY, "no-referrer"),
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::CONTENT_SECURITY_POLICY, CSP),
    ];
    for (name, value) in HEADERS {
        response.headers_mut().insert(name, HeaderValue::from_static(value));
    }
    response
}

async fn not_found() -> StatusCode {
    StatusCode::NOT_FOUND
}

/// The same bytes for every id, so the page does not tell which shares exist.
async fn page(State(shared): State<Arc<Shared>>) -> Response {
    asset(&shared, ShareFile::Page, "text/html; charset=utf-8")
}

async fn script(State(shared): State<Arc<Shared>>) -> Response {
    asset(&shared, ShareFile::Script, "text/javascript; charset=utf-8")
}

async fn style(State(shared): State<Arc<Shared>>) -> Response {
    asset(&shared, ShareFile::Style, "text/css; charset=utf-8")
}

fn asset(shared: &Shared, file: ShareFile, content_type: &'static str) -> Response {
    match shared.assets.read(file) {
        Some(bytes) => ([(header::CONTENT_TYPE, content_type)], bytes).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn socket(
    State(shared): State<Arc<Shared>>,
    Path(share_id): Path<String>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let tunnel = shared.tunnel_host.read().unwrap_or_else(|e| e.into_inner()).clone();
    if !same_origin(&headers, tunnel.as_deref(), shared.port) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(upgrade) = upgrade else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // Held until the guest shows a valid token or the socket is gone.
    let Ok(permit) = shared.unauthenticated.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    upgrade
        .max_message_size(MAX_INBOUND_BYTES)
        .max_frame_size(MAX_INBOUND_BYTES)
        .on_upgrade(move |socket| async move {
            let _open = OpenSocket::new(&shared);
            guest_connection(socket, &shared, &share_id, permit).await;
        })
}

/// Host must be the tunnel's (or loopback on our port without a tunnel) and Origin must be
/// exactly that host's page. A guest's browser always sends both; anything else has no
/// business here.
fn same_origin(headers: &HeaderMap, tunnel_host: Option<&str>, port: u16) -> bool {
    let only = |name: HeaderName| {
        let mut values = headers.get_all(name).iter();
        let first = values.next().and_then(|v| v.to_str().ok());
        first.filter(|_| values.next().is_none())
    };
    let (Some(host), Some(origin)) = (only(header::HOST), only(header::ORIGIN)) else {
        return false;
    };
    match tunnel_host {
        Some(tunnel) => host == tunnel && origin == format!("https://{tunnel}"),
        None => {
            (host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}"))
                && origin == format!("http://{host}")
        }
    }
}

/// Counts a guest socket for as long as its task runs, however that ends.
struct OpenSocket(Arc<Shared>);

impl OpenSocket {
    fn new(shared: &Arc<Shared>) -> Self {
        shared.sockets.send_modify(|open| *open += 1);
        Self(shared.clone())
    }
}

impl Drop for OpenSocket {
    fn drop(&mut self) {
        self.0.sockets.send_modify(|open| *open -= 1);
    }
}

/// Why a guest's connection is over.
enum Stop {
    /// Say why, then close.
    End(EndReason),
    /// The guest sent something after the token. Close without a word.
    Input,
    /// The guest is already gone.
    Gone,
}

type Outbound = SplitSink<WebSocket, Message>;
type Inbound = SplitStream<WebSocket>;

async fn guest_connection(
    socket: WebSocket,
    shared: &Arc<Shared>,
    share_id: &str,
    permit: OwnedSemaphorePermit,
) {
    let limits = shared.limits;
    let (mut tx, mut rx) = socket.split();
    let mut closing = shared.closing.subscribe();

    let token = tokio::select! {
        biased;
        _ = stopping(&mut closing) => {
            return finish(tx, rx, Stop::End(EndReason::Closing), limits.close_grace).await;
        }
        token = timeout(limits.auth_timeout, first_message(&mut rx)) => token.ok().flatten(),
    };
    let guest = token.and_then(|token| shared.registry.authenticate(share_id, &token).ok());
    let Some(mut guest) = guest else {
        return finish(tx, rx, Stop::End(EndReason::Refused), limits.close_grace).await;
    };
    drop(permit);

    let mut wire = Wire {
        tx: &mut tx,
        rx: &mut rx,
        cut: Cut { killed: guest.killed.clone(), closing },
        send_timeout: limits.send_timeout,
    };
    let Err(stop) = show_terminal(&mut wire, &mut guest, shared).await;
    if let Stop::End(reason) = &stop {
        guest.reason = Some(*reason);
    }
    finish(tx, rx, stop, limits.close_grace).await;
}

/// The token, when the first message is the one message we accept. The parse error is dropped on
/// purpose: its text could quote the token.
async fn first_message(rx: &mut Inbound) -> Option<String> {
    loop {
        match rx.next().await?.ok()? {
            Message::Ping(_) | Message::Pong(_) => {}
            Message::Text(text) => {
                let ClientMsg::Auth { v, token } = serde_json::from_str(&text).ok()?;
                return (v == PROTOCOL_VERSION).then_some(token);
            }
            Message::Binary(_) | Message::Close(_) => return None,
        }
    }
}

/// Last words, then the close handshake, all within `grace`. Dropping the socket afterwards
/// closes it even when the client never read any of this.
async fn finish(mut tx: Outbound, mut rx: Inbound, stop: Stop, grace: Duration) {
    let (end, code) = match stop {
        Stop::Gone => return,
        Stop::Input => (None, CLOSE_POLICY),
        Stop::End(reason) => {
            let code = match reason {
                EndReason::Ended | EndReason::Revoked | EndReason::Replaced => CLOSE_NORMAL,
                EndReason::Closing => CLOSE_GOING_AWAY,
                EndReason::Slow | EndReason::Refused => CLOSE_POLICY,
            };
            (Some(ServerMsg::End { reason }), code)
        }
    };
    let _ = timeout(grace, async {
        if let Some(end) = end {
            tx.send(encode(&end)).await?;
        }
        tx.send(Message::Close(Some(CloseFrame { code, reason: "".into() }))).await?;
        // Closing with unread input would reset the connection and could lose the message above.
        while let Some(Ok(_)) = rx.next().await {}
        Ok::<_, axum::Error>(())
    })
    .await;
}

fn encode(msg: &ServerMsg) -> Message {
    // Plain structs of strings and numbers: serialising them cannot fail.
    Message::Text(serde_json::to_string(msg).unwrap_or_default().into())
}

/// Resolves when this guest must be cut, no matter what else is going on.
struct Cut {
    killed: watch::Receiver<Option<EndReason>>,
    closing: watch::Receiver<bool>,
}

impl Cut {
    async fn wait(&mut self) -> Stop {
        let killed = async {
            match self.killed.wait_for(Option::is_some).await {
                Ok(reason) => reason.unwrap_or(EndReason::Ended),
                Err(_) => EndReason::Ended,
            }
        };
        tokio::select! {
            biased;
            reason = killed => Stop::End(reason),
            _ = stopping(&mut self.closing) => Stop::End(EndReason::Closing),
        }
    }
}

/// Resolves when the guest sends anything (which ends it) or leaves. Pongs are fine.
async fn unwanted_input(rx: &mut Inbound) -> Stop {
    loop {
        match rx.next().await {
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(Message::Text(_) | Message::Binary(_))) => return Stop::Input,
            Some(Ok(Message::Close(_))) | None => return Stop::Gone,
            // Too large or not WebSocket framing; on a dead connection the close just fails.
            Some(Err(_)) => return Stop::Input,
        }
    }
}

struct Wire<'a> {
    tx: &'a mut Outbound,
    rx: &'a mut Inbound,
    cut: Cut,
    send_timeout: Duration,
}

impl Wire<'_> {
    async fn send(&mut self, msg: Message) -> Result<(), Stop> {
        tokio::select! {
            biased;
            stop = self.cut.wait() => Err(stop),
            stop = unwanted_input(self.rx) => Err(stop),
            sent = timeout(self.send_timeout, self.tx.send(msg)) => match sent {
                Ok(Ok(())) => Ok(()),
                Ok(Err(_)) => Err(Stop::Gone),
                Err(_) => Err(Stop::End(EndReason::Slow)),
            },
        }
    }

    async fn say(&mut self, msg: ServerMsg) -> Result<(), Stop> {
        self.send(encode(&msg)).await
    }

    async fn say_status(&mut self, guest: &mut Guest) -> Result<(), Stop> {
        let status = guest.status.borrow_and_update().clone();
        self.say(ServerMsg::Status { status }).await
    }

    async fn say_history(&mut self, guest: &mut Guest) -> Result<(), Stop> {
        let items = guest.history.borrow_and_update().to_vec();
        self.say(ServerMsg::History { items }).await
    }

    /// Watches the terminal and sends its snapshot. `None` when there is no terminal.
    async fn open_screen(
        &mut self,
        source: &Arc<dyn ScreenSource>,
        terminal_id: &str,
    ) -> Result<Option<broadcast::Receiver<ScreenEvent>>, Stop> {
        let (source, id) = (source.clone(), terminal_id.to_string());
        let watching = tokio::task::spawn_blocking(move || source.watch(&id));
        let watched = tokio::select! {
            biased;
            stop = self.cut.wait() => return Err(stop),
            stop = unwanted_input(self.rx) => return Err(stop),
            watched = watching => watched,
        };
        let Ok(Ok(screen)) = watched else {
            return Ok(None);
        };
        let ScreenWatch { snapshot, modes, cols, rows, events } = screen;
        self.say(ServerMsg::Snapshot { cols, rows, decset: modes, data: snapshot }).await?;
        Ok(Some(events))
    }
}

/// Where the terminal's output comes from right now.
enum Screen {
    Live(broadcast::Receiver<ScreenEvent>),
    /// The terminal ended; look for a restarted one at this time.
    Retry(Instant),
    /// It did not come back. The guest stays connected and sees nothing new.
    Gone,
}

enum ScreenStep {
    Event(Result<ScreenEvent, RecvError>),
    Retry,
}

impl Screen {
    async fn next(&mut self) -> ScreenStep {
        match self {
            Self::Live(events) => ScreenStep::Event(events.recv().await),
            Self::Retry(at) => {
                sleep_until(*at).await;
                ScreenStep::Retry
            }
            Self::Gone => std::future::pending().await,
        }
    }
}

/// Looking for a restarted terminal, with growing pauses and an end.
struct Rewatch {
    until: Instant,
    delay: Duration,
}

fn look_again(rewatch: &mut Option<Rewatch>, limits: &Limits) -> Screen {
    let now = Instant::now();
    let rewatch = rewatch
        .get_or_insert(Rewatch { until: now + limits.rewatch_for, delay: limits.rewatch_delay });
    let at = now + rewatch.delay;
    rewatch.delay *= 2;
    if at > rewatch.until {
        Screen::Gone
    } else {
        Screen::Retry(at)
    }
}

/// Runs until something ends the connection.
async fn show_terminal(
    wire: &mut Wire<'_>,
    guest: &mut Guest,
    shared: &Shared,
) -> Result<std::convert::Infallible, Stop> {
    let limits = shared.limits;
    let terminal_id = guest.who.terminal_id.clone();
    let host = shared.host_name.read().unwrap_or_else(|e| e.into_inner()).clone();
    wire.say(ServerMsg::Hello {
        v: PROTOCOL_VERSION,
        guest: guest.who.name.clone(),
        host,
        tab: guest.tab_name.clone(),
        cli: guest.cli_type.clone(),
    })
    .await?;

    let mut rewatch = None;
    let mut lags = VecDeque::new();
    let mut screen = match wire.open_screen(&shared.source, &terminal_id).await? {
        Some(events) => Screen::Live(events),
        None => look_again(&mut rewatch, &limits),
    };
    wire.say_status(guest).await?;
    wire.say_history(guest).await?;

    let mut ping = interval_at(Instant::now() + limits.ping_every, limits.ping_every);
    loop {
        // Output comes last: a busy terminal must not hold back anything above it.
        let step = tokio::select! {
            biased;
            stop = wire.cut.wait() => return Err(stop),
            stop = unwanted_input(wire.rx) => return Err(stop),
            _ = ping.tick() => {
                wire.send(Message::Ping(Default::default())).await?;
                continue;
            }
            changed = guest.status.changed() => {
                changed.map_err(|_| Stop::End(EndReason::Ended))?;
                wire.say_status(guest).await?;
                continue;
            }
            changed = guest.history.changed() => {
                changed.map_err(|_| Stop::End(EndReason::Ended))?;
                wire.say_history(guest).await?;
                continue;
            }
            step = screen.next() => step,
        };
        let reopen = match step {
            ScreenStep::Event(Ok(ScreenEvent::Output(data))) => {
                rewatch = None;
                wire.say(ServerMsg::Out { data: data.to_string() }).await?;
                false
            }
            ScreenStep::Event(Ok(ScreenEvent::Size(cols, rows))) => {
                wire.say(ServerMsg::Size { cols, rows }).await?;
                false
            }
            ScreenStep::Event(Ok(ScreenEvent::Exited) | Err(RecvError::Closed)) => {
                screen = look_again(&mut rewatch, &limits);
                false
            }
            ScreenStep::Event(Err(RecvError::Lagged(_))) => {
                let now = Instant::now();
                lags.retain(|at| now.duration_since(*at) < limits.lag_window);
                lags.push_back(now);
                if lags.len() >= limits.max_lags {
                    return Err(Stop::End(EndReason::Slow));
                }
                true
            }
            ScreenStep::Retry => true,
        };
        if reopen {
            screen = match wire.open_screen(&shared.source, &terminal_id).await? {
                Some(events) => Screen::Live(events),
                None => look_again(&mut rewatch, &limits),
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::registry::{GuestRef, NewInvite, NewShare, ShareEvent};
    use super::super::{HistoryItem, Status, StatusKind};
    use super::*;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpStream;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
    use tokio_tungstenite::tungstenite::{self, Message as Frame};
    use tokio_tungstenite::WebSocketStream;

    type Client = WebSocketStream<TcpStream>;

    /// Long enough for a loaded CI machine, short enough to notice a hang.
    const PATIENCE: Duration = Duration::from_secs(5);

    struct FakeTerminal {
        snapshot: String,
        events: broadcast::Sender<ScreenEvent>,
    }

    #[derive(Default)]
    struct FakeSource(Mutex<HashMap<String, FakeTerminal>>);

    impl FakeSource {
        fn start(&self, id: &str, snapshot: &str, capacity: usize) -> broadcast::Sender<ScreenEvent> {
            let events = broadcast::channel(capacity).0;
            let terminal = FakeTerminal { snapshot: snapshot.into(), events: events.clone() };
            self.0.lock().unwrap().insert(id.into(), terminal);
            events
        }

        fn stop(&self, id: &str) {
            let terminal = self.0.lock().unwrap().remove(id).unwrap();
            let _ = terminal.events.send(ScreenEvent::Exited);
        }
    }

    impl ScreenSource for FakeSource {
        fn watch(&self, terminal_id: &str) -> Result<ScreenWatch, String> {
            let terminals = self.0.lock().unwrap();
            let terminal = terminals.get(terminal_id).ok_or("no such terminal")?;
            Ok(ScreenWatch {
                snapshot: terminal.snapshot.clone(),
                modes: vec![1049],
                cols: 80,
                rows: 24,
                events: terminal.events.subscribe(),
            })
        }
    }

    struct Rig {
        server: ShareServer,
        registry: Registry,
        source: Arc<FakeSource>,
        events: broadcast::Receiver<ShareEvent>,
    }

    fn fake_assets(file: ShareFile) -> Option<Vec<u8>> {
        Some(match file {
            ShareFile::Page => b"<!doctype html>guest page".to_vec(),
            ShareFile::Script => b"let page;".to_vec(),
            ShareFile::Style => b"body{}".to_vec(),
        })
    }

    async fn rig_with(limits: Limits) -> Rig {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let registry = Registry::new();
        let events = registry.subscribe();
        let source = Arc::new(FakeSource::default());
        let server =
            serve_with(listener, registry.clone(), source.clone(), Arc::new(fake_assets), limits).unwrap();
        server.set_host_name("Host");
        Rig { server, registry, source, events }
    }

    async fn rig() -> Rig {
        rig_with(LIMITS).await
    }

    impl Rig {
        fn invite(&self, terminal_id: &str) -> NewInvite {
            let new = NewShare { terminal_id, tab_name: "api", cli_type: "claude", guest_name: "Mina" };
            self.registry.create(new).unwrap()
        }

        async fn open_with(
            &self,
            share_id: &str,
            host: &str,
            origin: Option<&str>,
        ) -> Result<Client, tungstenite::Error> {
            let mut request = format!("ws://{host}/share/{share_id}/ws").into_client_request().unwrap();
            if let Some(origin) = origin {
                request.headers_mut().insert("Origin", origin.parse().unwrap());
            }
            let tcp = TcpStream::connect(("127.0.0.1", self.server.port())).await.unwrap();
            tokio_tungstenite::client_async(request, tcp).await.map(|(client, _)| client)
        }

        async fn open(&self, share_id: &str) -> Client {
            let host = format!("127.0.0.1:{}", self.server.port());
            self.open_with(share_id, &host, Some(&format!("http://{host}"))).await.unwrap()
        }

        async fn join(&self, invite: &NewInvite) -> Client {
            let mut client = self.open(&invite.share_id).await;
            client.send(auth(invite.token.expose())).await.unwrap();
            client
        }

        /// Joins and reads up to where live output starts.
        async fn watching(&self, invite: &NewInvite) -> Client {
            let mut client = self.join(invite).await;
            for kind in ["hello", "snapshot", "status", "history"] {
                assert_eq!(message(&mut client).await["t"], kind);
            }
            client
        }

        async fn event(&mut self) -> ShareEvent {
            loop {
                let event = timeout(PATIENCE, self.events.recv()).await.expect("no event").unwrap();
                if event != ShareEvent::Changed {
                    return event;
                }
            }
        }

        async fn request(&self, method: &str, path: &str) -> String {
            let mut tcp = TcpStream::connect(("127.0.0.1", self.server.port())).await.unwrap();
            let request = format!(
                "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                self.server.port()
            );
            tcp.write_all(request.as_bytes()).await.unwrap();
            let mut response = String::new();
            timeout(PATIENCE, tcp.read_to_string(&mut response)).await.unwrap().unwrap();
            response
        }
    }

    fn auth(token: &str) -> Frame {
        Frame::text(json!({ "t": "auth", "v": 1, "token": token }).to_string())
    }

    fn who(invite: &NewInvite, terminal_id: &str) -> GuestRef {
        GuestRef {
            terminal_id: terminal_id.into(),
            share_id: invite.share_id.clone(),
            invite_id: invite.invite_id.clone(),
            name: "Mina".into(),
        }
    }

    async fn frame(client: &mut Client) -> Option<Frame> {
        loop {
            match timeout(PATIENCE, client.next()).await.expect("server is silent") {
                Some(Ok(Frame::Ping(_) | Frame::Pong(_))) => {}
                Some(Ok(frame)) => return Some(frame),
                Some(Err(_)) | None => return None,
            }
        }
    }

    async fn message(client: &mut Client) -> Value {
        match frame(client).await {
            Some(Frame::Text(text)) => serde_json::from_str(&text).unwrap(),
            other => panic!("expected a message, got {other:?}"),
        }
    }

    /// Reads to the end: every message, then the close code.
    async fn rest(client: &mut Client) -> (Vec<Value>, Option<u16>) {
        let (mut messages, mut code) = (Vec::new(), None);
        while let Some(frame) = frame(client).await {
            match frame {
                Frame::Text(text) => messages.push(serde_json::from_str(&text).unwrap()),
                Frame::Close(close) => code = close.map(|c| u16::from(c.code)),
                other => panic!("unexpected {other:?}"),
            }
        }
        (messages, code)
    }

    async fn assert_ends(client: &mut Client, reason: &str, code: u16) {
        assert_eq!(rest(client).await, (vec![json!({ "t": "end", "reason": reason })], Some(code)));
    }

    /// More than the socket buffers of both sides can hold.
    fn flood(events: &broadcast::Sender<ScreenEvent>) {
        let megabyte: Arc<str> = "x".repeat(1024 * 1024).into();
        for _ in 0..64 {
            events.send(ScreenEvent::Output(megabyte.clone())).unwrap();
        }
    }

    /// Overruns a small channel. The test runtime has one thread, so the guest's task cannot run
    /// in between.
    fn burst(events: &broadcast::Sender<ScreenEvent>) {
        for _ in 0..50 {
            events.send(ScreenEvent::Output("x".into())).unwrap();
        }
    }

    #[tokio::test]
    async fn a_guest_sees_the_screen_and_what_happens_next() {
        let mut rig = rig().await;
        let output = rig.source.start("t1", "before", 256);
        let invite = rig.invite("t1");
        let blocked = Status { state: StatusKind::Blocked, kind: Some("permission".into()) };
        assert!(rig.registry.publish_status("t1", Some(blocked)));
        assert!(!rig.registry.publish_status("t2", None));

        let mut client = rig.join(&invite).await;
        assert_eq!(
            message(&mut client).await,
            json!({ "t": "hello", "v": 1, "guest": "Mina", "host": "Host", "tab": "api", "cli": "claude" })
        );
        assert_eq!(
            message(&mut client).await,
            json!({ "t": "snapshot", "cols": 80, "rows": 24, "decset": [1049], "data": "before" })
        );
        assert_eq!(
            message(&mut client).await,
            json!({ "t": "status", "status": { "state": "blocked", "kind": "permission" } })
        );
        assert_eq!(message(&mut client).await, json!({ "t": "history", "items": [] }));
        assert_eq!(rig.event().await, ShareEvent::Connected(who(&invite, "t1")));

        output.send(ScreenEvent::Output("after".into())).unwrap();
        assert_eq!(message(&mut client).await, json!({ "t": "out", "data": "after" }));
        output.send(ScreenEvent::Size(100, 30)).unwrap();
        assert_eq!(message(&mut client).await, json!({ "t": "size", "cols": 100, "rows": 30 }));
        rig.registry.publish_status("t1", None);
        assert_eq!(message(&mut client).await, json!({ "t": "status", "status": null }));
        let item = HistoryItem {
            id: "r1".into(),
            at: 5,
            name: "Host".into(),
            host: true,
            automatic: None,
            text: "run the tests".into(),
            truncated: None,
        };
        assert!(rig.registry.publish_history("t1", vec![item]));
        assert_eq!(
            message(&mut client).await["items"],
            json!([{ "id": "r1", "at": 5, "name": "Host", "host": true, "text": "run the tests" }])
        );

        client.close(None).await.unwrap();
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&invite, "t1"), None));
    }

    #[tokio::test]
    async fn every_bad_token_gets_the_same_answer() {
        let rig = rig().await;
        rig.source.start("t1", "secret screen", 256);
        rig.source.start("t2", "secret screen", 256);
        let one = rig.invite("t1");
        let two = rig.invite("t2");
        let revoked = rig.invite("t1");
        rig.registry.revoke(&revoked.share_id, &revoked.invite_id);
        let ended = rig.invite("t3");
        rig.registry.end(&ended.share_id);
        let earlier_run = Registry::new();
        let new = NewShare { terminal_id: "t4", tab_name: "api", cli_type: "claude", guest_name: "Mina" };
        let paused = earlier_run.create(new).unwrap();
        rig.registry.load(earlier_run.stored());

        for (share_id, token) in [
            ("no-such-share", one.token.expose()),
            (one.share_id.as_str(), "tok-of-t1"),
            (one.share_id.as_str(), two.token.expose()),
            (revoked.share_id.as_str(), revoked.token.expose()),
            (ended.share_id.as_str(), ended.token.expose()),
            (paused.share_id.as_str(), paused.token.expose()),
        ] {
            let mut client = rig.open(share_id).await;
            client.send(auth(token)).await.unwrap();
            assert_ends(&mut client, "refused", CLOSE_POLICY).await;
        }

        rig.registry.resume(&paused.share_id);
        let mut client = rig.join(&paused).await;
        assert_eq!(message(&mut client).await["t"], "hello");
    }

    #[tokio::test]
    async fn the_first_message_must_be_exactly_the_token_message() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let token = invite.token.expose();
        for first in [
            Frame::text(token),
            Frame::text(json!({ "t": "auth", "v": 2, "token": token }).to_string()),
            Frame::text(json!({ "t": "auth", "v": 1, "token": token, "input": "ls" }).to_string()),
            Frame::text(json!({ "t": "input", "v": 1, "token": token }).to_string()),
            Frame::binary(json!({ "t": "auth", "v": 1, "token": token }).to_string().into_bytes()),
        ] {
            let mut client = rig.open(&invite.share_id).await;
            client.send(first).await.unwrap();
            assert_ends(&mut client, "refused", CLOSE_POLICY).await;
        }
    }

    #[tokio::test]
    async fn a_socket_without_a_token_is_closed_after_the_timeout() {
        let rig = rig_with(Limits { auth_timeout: Duration::from_millis(100), ..LIMITS }).await;
        let mut client = rig.open("s1").await;
        assert_ends(&mut client, "refused", CLOSE_POLICY).await;
    }

    #[tokio::test]
    async fn only_so_many_sockets_may_wait_without_a_token() {
        let rig = rig_with(Limits { unauthenticated: 2, ..LIMITS }).await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let first = rig.open("s1").await;
        let mut second = rig.open("s1").await;
        let host = format!("127.0.0.1:{}", rig.server.port());
        let origin = format!("http://{host}");
        match rig.open_with("s1", &host, Some(&origin)).await {
            Err(tungstenite::Error::Http(response)) => assert_eq!(response.status(), 503),
            other => panic!("expected 503, got {:?}", other.map(|_| "a socket")),
        }

        // A guest with a valid token no longer counts, and neither does one that left.
        drop(first);
        second.close(None).await.unwrap();
        rest(&mut second).await;
        let mut watching = Vec::new();
        for terminal_id in ["t1", "t2", "t3"] {
            rig.source.start(terminal_id, "", 256);
            let invite = if terminal_id == "t1" { invite.clone() } else { rig.invite(terminal_id) };
            watching.push(rig.watching(&invite).await);
        }
        assert_eq!(LIMITS.unauthenticated, 32);
    }

    #[tokio::test]
    async fn any_input_closes_the_socket() {
        let rig = rig().await;
        let output = rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        for input in [
            Frame::text("ls\r"),
            Frame::text(""),
            Frame::binary(vec![3]),
            auth(invite.token.expose()),
            Frame::text("x".repeat(MAX_INBOUND_BYTES + 1)),
        ] {
            let mut client = rig.watching(&invite).await;
            client.send(input).await.unwrap();
            assert_eq!(rest(&mut client).await, (vec![], Some(CLOSE_POLICY)));
        }
        // Ping and pong are not input.
        let mut client = rig.watching(&invite).await;
        client.send(Frame::Ping(Default::default())).await.unwrap();
        client.send(Frame::Pong(Default::default())).await.unwrap();
        output.send(ScreenEvent::Output("still here".into())).unwrap();
        assert_eq!(message(&mut client).await["data"], "still here");
    }

    #[tokio::test]
    async fn an_oversized_first_message_is_refused() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        // Trailing spaces are valid JSON, so only the size makes the difference.
        let padded = |bytes: usize| {
            let text = auth(invite.token.expose()).into_text().unwrap().to_string();
            Frame::text(format!("{text:<bytes$}"))
        };
        let mut client = rig.open(&invite.share_id).await;
        client.send(padded(MAX_INBOUND_BYTES)).await.unwrap();
        assert_eq!(message(&mut client).await["t"], "hello");
        let mut client = rig.open(&invite.share_id).await;
        client.send(padded(MAX_INBOUND_BYTES + 1)).await.unwrap();
        assert_ends(&mut client, "refused", CLOSE_POLICY).await;
    }

    #[tokio::test]
    async fn a_second_connection_replaces_the_first() {
        let mut rig = rig().await;
        let output = rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let mut first = rig.watching(&invite).await;
        let mut second = rig.watching(&invite).await;
        assert_ends(&mut first, "replaced", CLOSE_NORMAL).await;
        assert_eq!(rig.event().await, ShareEvent::Connected(who(&invite, "t1")));
        assert_eq!(rig.event().await, ShareEvent::Replaced(who(&invite, "t1")));

        output.send(ScreenEvent::Output("for the second".into())).unwrap();
        assert_eq!(message(&mut second).await["data"], "for the second");
        drop(second);
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&invite, "t1"), None));
    }

    #[tokio::test]
    async fn revoke_cuts_one_guest_and_end_cuts_the_rest() {
        let mut rig = rig().await;
        rig.source.start("t1", "", 256);
        let (a, b) = (rig.invite("t1"), rig.invite("t1"));
        let (mut first, mut second) = (rig.watching(&a).await, rig.watching(&b).await);
        rig.event().await;
        rig.event().await;

        rig.registry.revoke(&a.share_id, &a.invite_id);
        assert_ends(&mut first, "revoked", CLOSE_NORMAL).await;
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&a, "t1"), Some(EndReason::Revoked)));

        rig.registry.end(&b.share_id);
        assert_ends(&mut second, "ended", CLOSE_NORMAL).await;
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&b, "t1"), Some(EndReason::Ended)));
    }

    #[tokio::test]
    async fn revoke_cuts_a_guest_that_is_not_reading() {
        let mut rig = rig().await;
        let output = rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let _client = rig.watching(&invite).await;
        rig.event().await;
        flood(&output);
        // Until the server is stuck in a send.
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(rig.events.try_recv().is_err(), "the guest must still be connected");

        let asked = Instant::now();
        rig.registry.revoke(&invite.share_id, &invite.invite_id);
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&invite, "t1"), Some(EndReason::Revoked)));
        // Well under the 10 s send timeout: it is the kill signal that ended the send.
        assert!(asked.elapsed() < Duration::from_secs(3), "{:?}", asked.elapsed());
    }

    #[tokio::test]
    async fn a_send_that_takes_too_long_drops_the_guest() {
        let limits = Limits { send_timeout: Duration::from_millis(300), ..LIMITS };
        let mut rig = rig_with(limits).await;
        let output = rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let _client = rig.watching(&invite).await;
        rig.event().await;
        flood(&output);
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&invite, "t1"), Some(EndReason::Slow)));
    }

    #[tokio::test]
    async fn a_lagging_guest_gets_two_new_snapshots_and_is_dropped_the_third_time() {
        let rig = rig().await;
        let output = rig.source.start("t1", "screen", 4);
        let invite = rig.invite("t1");
        let mut client = rig.watching(&invite).await;
        for _ in 0..2 {
            burst(&output);
            assert_eq!(message(&mut client).await["t"], "snapshot");
        }
        burst(&output);
        assert_ends(&mut client, "slow", CLOSE_POLICY).await;
    }

    #[tokio::test]
    async fn old_lags_do_not_count() {
        let rig = rig_with(Limits { lag_window: Duration::from_millis(50), ..LIMITS }).await;
        let output = rig.source.start("t1", "screen", 4);
        let invite = rig.invite("t1");
        let mut client = rig.watching(&invite).await;
        for _ in 0..4 {
            burst(&output);
            assert_eq!(message(&mut client).await["t"], "snapshot");
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }

    #[tokio::test]
    async fn a_restarted_terminal_comes_back_with_a_new_snapshot() {
        let limits = Limits { rewatch_delay: Duration::from_millis(20), ..LIMITS };
        let rig = rig_with(limits).await;
        rig.source.start("t1", "old", 256);
        let invite = rig.invite("t1");
        let mut client = rig.watching(&invite).await;
        rig.source.stop("t1");
        tokio::time::sleep(Duration::from_millis(100)).await;
        let output = rig.source.start("t1", "new", 256);
        assert_eq!(message(&mut client).await["data"], "new");
        output.send(ScreenEvent::Output("more".into())).unwrap();
        assert_eq!(message(&mut client).await["data"], "more");
    }

    #[tokio::test]
    async fn a_guest_of_a_gone_terminal_stays_connected() {
        let limits = Limits {
            rewatch_delay: Duration::from_millis(10),
            rewatch_for: Duration::from_millis(50),
            ..LIMITS
        };
        let rig = rig_with(limits).await;
        rig.source.start("t1", "old", 256);
        let invite = rig.invite("t1");
        let mut client = rig.watching(&invite).await;
        rig.source.stop("t1");
        assert!(timeout(Duration::from_millis(300), client.next()).await.is_err(), "nothing new to see");
        rig.registry.end(&invite.share_id);
        assert_ends(&mut client, "ended", CLOSE_NORMAL).await;
    }

    #[tokio::test]
    async fn the_server_pings_a_quiet_guest() {
        let rig = rig_with(Limits { ping_every: Duration::from_millis(50), ..LIMITS }).await;
        rig.source.start("t1", "", 256);
        let mut client = rig.watching(&rig.invite("t1")).await;
        let frame = timeout(PATIENCE, client.next()).await.unwrap().unwrap().unwrap();
        assert!(frame.is_ping());
    }

    #[tokio::test]
    async fn shutdown_tells_everybody_and_frees_the_port() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let port = rig.server.port();
        let mut waiting = rig.open("s1").await;
        let mut watching = rig.watching(&invite).await;
        let guests = async {
            tokio::join!(
                assert_ends(&mut waiting, "closing", CLOSE_GOING_AWAY),
                assert_ends(&mut watching, "closing", CLOSE_GOING_AWAY),
            )
        };
        tokio::join!(rig.server.shutdown(), guests);
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        // The invite outlives the server.
        assert!(rig.registry.authenticate(&invite.share_id, invite.token.expose()).is_ok());
    }

    #[tokio::test]
    async fn host_and_origin_must_match_exactly() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let port = rig.server.port();
        let local = format!("127.0.0.1:{port}");
        let localhost = format!("localhost:{port}");
        let tunnel = "quiet-river.trycloudflare.com";
        let allowed = |host: String, origin: Option<String>| {
            let rig = &rig;
            async move {
                match rig.open_with("s1", &host, origin.as_deref()).await {
                    Ok(_) => true,
                    Err(tungstenite::Error::Http(response)) => {
                        assert_eq!(response.status(), 403);
                        false
                    }
                    Err(other) => panic!("{other}"),
                }
            }
        };

        for (host, origin, expected) in [
            (local.clone(), Some(format!("http://{local}")), true),
            (localhost.clone(), Some(format!("http://{localhost}")), true),
            (local.clone(), None, false),
            (local.clone(), Some("null".into()), false),
            (local.clone(), Some(format!("http://{localhost}")), false),
            (local.clone(), Some(format!("https://{local}")), false),
            (local.clone(), Some("http://127.0.0.1".into()), false),
            (local.clone(), Some("https://evil.example".into()), false),
            (local.clone(), Some(format!("http://{local}.evil.example")), false),
            ("localhost.evil.example".into(), Some("http://localhost.evil.example".into()), false),
            (format!("localhost.evil.example:{port}"), Some(format!("http://localhost.evil.example:{port}")), false),
            ("127.0.0.1:1".into(), Some("http://127.0.0.1:1".into()), false),
            (tunnel.into(), Some(format!("https://{tunnel}")), false),
        ] {
            assert_eq!(allowed(host.clone(), origin.clone()).await, expected, "{host} {origin:?}");
        }

        rig.server.set_tunnel_host(Some(tunnel)).unwrap();
        for (host, origin, expected) in [
            (tunnel.to_string(), Some(format!("https://{tunnel}")), true),
            (tunnel.to_string(), None, false),
            (tunnel.to_string(), Some(format!("http://{tunnel}")), false),
            (tunnel.to_string(), Some("https://other.trycloudflare.com".into()), false),
            (tunnel.to_string(), Some(format!("https://{tunnel}.evil.example")), false),
            ("other.trycloudflare.com".into(), Some("https://other.trycloudflare.com".into()), false),
            (local.clone(), Some(format!("http://{local}")), false),
        ] {
            assert_eq!(allowed(host.clone(), origin.clone()).await, expected, "{host} {origin:?}");
        }

        for bad in ["", "https://x.example", "x.example/path", "x y"] {
            assert!(rig.server.set_tunnel_host(Some(bad)).is_err(), "{bad}");
        }
        rig.server.set_tunnel_host(None).unwrap();
        assert!(allowed(local.clone(), Some(format!("http://{local}"))).await);
    }

    #[test]
    fn repeated_host_or_origin_headers_are_refused() {
        let mut headers = HeaderMap::new();
        headers.append(header::HOST, "x.example".parse().unwrap());
        headers.append(header::ORIGIN, "https://x.example".parse().unwrap());
        assert!(same_origin(&headers, Some("x.example"), 1));
        headers.append(header::ORIGIN, "https://evil.example".parse().unwrap());
        assert!(!same_origin(&headers, Some("x.example"), 1));
    }

    #[tokio::test]
    async fn only_the_page_and_its_two_files_are_served() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let real = rig.request("GET", &format!("/share/{}", invite.share_id)).await;
        assert!(real.starts_with("HTTP/1.1 200"), "{real}");
        assert!(real.ends_with("guest page"));
        let body_and_type = |response: &str| {
            let lines: Vec<_> = response.lines().filter(|l| !l.starts_with("date:")).collect();
            lines.join("\n")
        };
        let unknown = rig.request("GET", "/share/no-such-share").await;
        assert_eq!(body_and_type(&real), body_and_type(&unknown));

        for (path, content_type, body) in [
            ("/share/s1", "text/html; charset=utf-8", "guest page"),
            ("/share-assets/share.js", "text/javascript; charset=utf-8", "let page;"),
            ("/share-assets/share.css", "text/css; charset=utf-8", "body{}"),
        ] {
            let response = rig.request("GET", path).await;
            assert!(response.starts_with("HTTP/1.1 200"), "{path}: {response}");
            assert!(response.ends_with(body), "{path}");
            for line in [
                format!("content-type: {content_type}"),
                "referrer-policy: no-referrer".into(),
                "cache-control: no-store".into(),
                "x-content-type-options: nosniff".into(),
                format!("content-security-policy: {CSP}"),
            ] {
                assert!(response.contains(&format!("\r\n{line}\r\n")), "{path}: no {line}");
            }
            assert!(!response.contains("access-control-"), "{path}");
        }
        assert!(CSP.starts_with("default-src 'none';"));

        for path in [
            "/",
            "/web",
            "/api/invoke",
            "/api/claude-session",
            "/gateway",
            "/gateway/ui",
            "/editor",
            "/share",
            "/share/",
            "/share/x/",
            "/share/x/other",
            "/share/x/ws/other",
            "/share-assets/",
            "/share-assets/other.js",
            "/share-assets/../web",
        ] {
            let response = rig.request("GET", path).await;
            assert!(response.starts_with("HTTP/1.1 404"), "{path}: {response}");
        }
        for path in ["/share/s1", "/share/s1/ws", "/share-assets/share.js", "/api/invoke"] {
            let response = rig.request("POST", path).await;
            assert!(response.starts_with("HTTP/1.1 404"), "POST {path}: {response}");
        }
    }

    #[tokio::test]
    async fn nothing_the_server_sends_contains_the_token() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let token = invite.token.expose();
        let mut client = rig.join(&invite).await;
        for _ in 0..4 {
            assert!(!message(&mut client).await.to_string().contains(token));
        }
        client.send(auth(token)).await.unwrap();
        assert_eq!(rest(&mut client).await, (vec![], Some(CLOSE_POLICY)));

        let mut client = rig.open(&invite.share_id).await;
        client.send(Frame::text(format!("{{\"t\":\"auth\",\"v\":1,\"tokn\":\"{token}\"}}"))).await.unwrap();
        let (messages, _) = rest(&mut client).await;
        assert!(!format!("{messages:?}").contains(token));
    }
}
