//! The server guests reach through the tunnel: one static page and one WebSocket, both for
//! watching a shared terminal. It is the only thing on its port, so a tunnel to it exposes
//! nothing else of the app.
//!
//! One task per guest does everything in order (send, wait, read). Every wait, sends included,
//! also watches for "cut this guest" and for input from the guest, so a socket whose client
//! stopped reading can still be ended at once.

use super::connection::{Conn, Entrance, GuardedListener};
use super::lobby::{Lobby, Seat};
use super::network::is_private;
use super::registry::{Caller, Guest, Refused, Registry, Way};
use super::tls::Identity;
use super::talk::{OrderKind, Perm};
use super::words::is_message_id;
use super::{ClientMsg, EndReason, ServerMsg, PROTOCOL_VERSION};
use axum::body::Bytes;
use axum::extract::rejection::PathRejection;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use futures::stream::{SplitSink, SplitStream};
use futures::{FutureExt as _, SinkExt as _, StreamExt as _};
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::future::{pending, poll_fn};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::{Arc, Mutex, RwLock};
use std::task::Poll;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
use tokio::time::{interval_at, sleep_until, timeout, timeout_at, Instant, MissedTickBehavior};

/// Loopback port of the share server (debug builds use their own, like the other bridges).
#[cfg(debug_assertions)]
pub const SHARE_PORT: u16 = 19996;
#[cfg(not(debug_assertions))]
pub const SHARE_PORT: u16 = 19995;

/// The largest message a guest may send: a request of 4,000 characters fits in any script.
const MAX_INBOUND_BYTES: usize = 24 * 1024;
/// The first one is a token, a key and a name.
const MAX_AUTH_BYTES: usize = 4 * 1024;
/// Messages of any kind that a guest may send in `Limits::control_window`. Each kind has a
/// stricter limit of its own, whose excess is answered or dropped; this one ends the connection.
const MAX_MESSAGES: usize = 1_800;
/// Read and write buffer of a WebSocket. The library's default is 128 KB each.
const SOCKET_BUFFER_BYTES: usize = 8 * 1024;

/// The most output in one message; more is split, a snapshot too. So the time limit for sending,
/// and the buffer each socket keeps, are about this much and not about a whole snapshot.
const MAX_OUT_BYTES: usize = 64 * 1024;
/// Of a longer snapshot only the end is sent.
const MAX_SNAPSHOT_BYTES: usize = 1024 * 1024;
/// How far to look for a clean start of a cut snapshot.
const MAX_SKIP_BYTES: usize = 4 * 1024;
const MAX_MODES: usize = 64;
/// Output waiting for one guest. A guest further behind than this starts over from a snapshot.
const MAX_BACKLOG_BYTES: usize = 4 * 1024 * 1024;
/// What an event costs besides its text, so that very many tiny ones count too.
const EVENT_OVERHEAD_BYTES: usize = 64;

const MAX_REWATCH_DELAY: Duration = Duration::from_secs(2);

const CLOSE_NORMAL: u16 = 1000;
const CLOSE_GOING_AWAY: u16 = 1001;
const CLOSE_POLICY: u16 = 1008;
const CLOSE_TRY_LATER: u16 = 1013;

/// How the server sees terminals: it can look, and nothing else.
pub trait ScreenSource: Send + Sync + 'static {
    /// The screen so far plus everything after it, without a gap or a repeat. Called on a
    /// blocking thread. An error means there is no such terminal right now.
    fn watch(&self, terminal_id: &str) -> Result<ScreenWatch, String>;
}

/// The server does not rely on any size in here: it cuts a snapshot to its last 1 MiB, splits
/// output over 64 KiB, and takes events out of the channel as they come, keeping at most 4 MiB
/// per guest. The channel may have any depth.
pub struct ScreenWatch {
    /// Recent raw output.
    pub snapshot: String,
    /// DEC private modes to switch on before the snapshot is written, such as 1049 (alternate
    /// screen). Not the current ones: later changes are in the snapshot itself.
    pub modes: Vec<u16>,
    pub cols: u16,
    pub rows: u16,
    /// `RecvError::Lagged` here and too much waiting output are handled alike: a new snapshot.
    pub events: broadcast::Receiver<ScreenEvent>,
}

/// What the terminals themselves report, so nobody has to translate or copy it on the way. After
/// `Lost`, guests keep the screen they have until [`Registry::terminal_started`].
pub use crate::pty_backend::WatchEvent as ScreenEvent;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShareFile {
    Page,
    Script,
    Style,
}

/// The three files of the guest page (share.html, share.js and share.css of dist/share-assets).
/// Each is read once, when the server starts. `None` is answered with 404.
pub trait ShareAssets {
    fn read(&self, file: ShareFile) -> Option<Vec<u8>>;
}

impl<F: Fn(ShareFile) -> Option<Vec<u8>>> ShareAssets for F {
    fn read(&self, file: ShareFile) -> Option<Vec<u8>> {
        self(file)
    }
}

#[derive(Clone, Copy)]
struct Limits {
    /// TCP connections of any kind.
    connections: usize,
    /// For a connection that is not (yet) a WebSocket, from accept to the end of the response.
    http_time: Duration,
    /// WebSockets that showed a valid token, until their task is over.
    guests: usize,
    /// WebSockets that have not (yet), once for live shares and once for all other ids. The
    /// oldest makes room for a new one.
    lobby: usize,
    auth_timeout: Duration,
    /// Pings and pongs a guest may send in `control_window`. Answering our pings takes three a
    /// minute.
    control_frames: usize,
    control_window: Duration,
    /// One message that takes longer than this ends the guest.
    send_timeout: Duration,
    ping_every: Duration,
    /// The n-th lag inside the window ends the guest; earlier ones get a fresh snapshot.
    max_lags: usize,
    lag_window: Duration,
    /// Wait before looking for a restarted terminal; doubles on each try, up to
    /// `MAX_REWATCH_DELAY`.
    rewatch_delay: Duration,
    /// All those waits together.
    rewatch_for: Duration,
    /// A terminal that lived this long gets the full `rewatch_for` again when it ends. One that
    /// keeps dying sooner does not, so a crash loop is not followed forever.
    settled_after: Duration,
    /// The least time between two looks of one guest at a terminal that ended, also when the app
    /// reports one start after the other.
    look_gap: Duration,
    /// For [`ScreenSource::watch`], waiting for one's turn included.
    watch_timeout: Duration,
    /// To deliver the last message and the close handshake.
    close_grace: Duration,
}

const LIMITS: Limits = Limits {
    // All guests, both lobbies, and as many again for the page and its files.
    connections: 256,
    http_time: Duration::from_secs(10),
    guests: 64,
    lobby: 32,
    auth_timeout: Duration::from_secs(4),
    control_frames: 20,
    control_window: Duration::from_secs(60),
    send_timeout: Duration::from_secs(10),
    ping_every: Duration::from_secs(20),
    max_lags: 3,
    lag_window: Duration::from_secs(60),
    rewatch_delay: Duration::from_millis(250),
    rewatch_for: Duration::from_secs(10),
    settled_after: Duration::from_secs(5),
    look_gap: Duration::from_secs(1),
    watch_timeout: Duration::from_secs(5),
    close_grace: Duration::from_secs(1),
};

/// Where we can be reached: always at the loopback address, and through a tunnel if there is one.
struct Front {
    tunnel_host: Option<String>,
    tunnel_csp: Option<HeaderValue>,
    local_csp: HeaderValue,
}

impl Front {
    fn new(tunnel_host: Option<String>, port: u16) -> Result<Self, String> {
        let tunnel_csp = tunnel_host.as_ref().map(|host| policy(&format!("wss://{host}"))).transpose()?;
        Ok(Self { tunnel_host, tunnel_csp, local_csp: policy(&format!("ws://127.0.0.1:{port}"))? })
    }

    /// The policy for a page loaded from this host: it may connect only there.
    fn csp(&self, host: Option<&HeaderValue>) -> HeaderValue {
        let tunnel = self.tunnel_host.as_ref().map(|name| name.as_bytes());
        let by_tunnel = tunnel.is_some() && host.map(|h| h.as_bytes()) == tunnel;
        self.tunnel_csp.as_ref().filter(|_| by_tunnel).unwrap_or(&self.local_csp).clone()
    }
}

/// It names the WebSocket too, because older Safari does not count that as `'self'`.
fn policy(socket: &str) -> Result<HeaderValue, String> {
    let csp = format!(
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
         connect-src 'self' {socket}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    );
    HeaderValue::from_str(&csp).map_err(|_| "not a host name".into())
}

struct Shared {
    registry: Registry,
    source: Arc<dyn ScreenSource>,
    page: Option<Bytes>,
    script: Option<Bytes>,
    style: Option<Bytes>,
    port: u16,
    front: RwLock<Front>,
    host_name: Arc<RwLock<String>>,
    /// How many WebSockets are open that did not come straight to the loopback address.
    remote_sockets: watch::Sender<HashMap<Way, usize>>,
    guests: Arc<Semaphore>,
    /// For the ids of live shares. Their 96 random bits are known only to people with a link.
    known_lobby: Arc<Lobby>,
    other_lobby: Arc<Lobby>,
    /// By terminal id: whose turn it is to call [`ScreenSource::watch`].
    watching: Mutex<HashMap<String, Arc<Semaphore>>>,
    limits: Limits,
    /// True once the server stops.
    closing: watch::Sender<bool>,
    /// Open WebSockets of any kind.
    sockets: watch::Sender<usize>,
}

impl Shared {
    /// `None` when there is no such terminal, or no answer in time. One call per terminal at a
    /// time: when the source hangs, everybody else waits here instead of blocking more threads.
    async fn watch(&self, terminal_id: &str) -> Option<ScreenWatch> {
        let turn = {
            let mut watching = self.watching.lock().unwrap_or_else(|e| e.into_inner());
            watching.retain(|_, turn| Arc::strong_count(turn) > 1);
            let turn = watching.entry(terminal_id.to_string());
            turn.or_insert_with(|| Arc::new(Semaphore::new(1))).clone()
        };
        let (source, id) = (self.source.clone(), terminal_id.to_string());
        let watched = async move {
            let turn = turn.acquire_owned().await.ok()?;
            let watching = tokio::task::spawn_blocking(move || {
                let watched = source.watch(&id);
                // Only now, even if nobody waits for the answer any more.
                drop(turn);
                watched.ok()
            });
            watching.await.ok()?
        };
        timeout(self.limits.watch_timeout, watched).await.ok()?
    }
}

/// A running share server. Dropping it stops it; [`ShareServer::shutdown`] also waits until the
/// guests have been told.
pub struct ShareServer {
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<()>,
    /// Where it listens besides loopback.
    doors: HashMap<Ipv4Addr, Door>,
}

/// A listening socket at a private address.
struct Door {
    closing: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

/// Binds the share port on loopback, `None` when it stays taken.
pub async fn bind() -> Option<TcpListener> {
    crate::browser_bridge::bind_with_retry(&format!("127.0.0.1:{SHARE_PORT}"), "share").await
}

/// The same at one of our private addresses, never at any other.
pub async fn bind_private(address: Ipv4Addr) -> Option<TcpListener> {
    if !is_private(address) {
        return None;
    }
    crate::browser_bridge::bind_with_retry(&format!("{address}:{SHARE_PORT}"), "share, private network").await
}

/// Answers on one listening socket until `closing`. Each has its own number of connections, so
/// nobody in a private network can keep the others out.
fn answer(
    shared: &Arc<Shared>,
    tcp: TcpListener,
    private: Option<Arc<Entrance>>,
    mut closing: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    let app = router(shared.clone()).into_make_service_with_connect_info::<Conn>();
    let Limits { connections, http_time, .. } = shared.limits;
    let listener = GuardedListener::new(tcp, private, connections, http_time, closing.clone());
    tokio::spawn(async move {
        let stop = async move { stopping(&mut closing).await };
        if let Err(e) = axum::serve(listener, app).with_graceful_shutdown(stop).await {
            crate::safe_eprintln!("[share] server stopped: {e}");
        }
    })
}

async fn finished(task: &mut tokio::task::JoinHandle<()>, limit: Duration) {
    if timeout(limit, &mut *task).await.is_err() {
        task.abort();
    }
}

/// Starts serving. Must be called inside a tokio runtime. Reads the assets before it returns.
pub fn serve(
    listener: TcpListener,
    registry: Registry,
    source: Arc<dyn ScreenSource>,
    assets: &dyn ShareAssets,
) -> std::io::Result<ShareServer> {
    serve_with(listener, registry, source, assets, LIMITS)
}

fn serve_with(
    listener: TcpListener,
    registry: Registry,
    source: Arc<dyn ScreenSource>,
    assets: &dyn ShareAssets,
    limits: Limits,
) -> std::io::Result<ShareServer> {
    let port = listener.local_addr()?.port();
    let shared = Arc::new(Shared {
        registry,
        source,
        page: assets.read(ShareFile::Page).map(Bytes::from),
        script: assets.read(ShareFile::Script).map(Bytes::from),
        style: assets.read(ShareFile::Style).map(Bytes::from),
        port,
        front: RwLock::new(Front::new(None, port).map_err(std::io::Error::other)?),
        host_name: Arc::default(),
        remote_sockets: watch::Sender::default(),
        guests: Arc::new(Semaphore::new(limits.guests)),
        known_lobby: Lobby::new(limits.lobby),
        other_lobby: Lobby::new(limits.lobby),
        watching: Mutex::default(),
        limits,
        closing: watch::channel(false).0,
        sockets: watch::channel(0).0,
    });
    let task = answer(&shared, listener, None, shared.closing.subscribe());
    tokio::spawn(tidy_up(shared.registry.clone(), shared.closing.subscribe()));
    Ok(ShareServer { shared, task, doors: HashMap::new() })
}

/// Ends what has lasted too long: requests the app does not answer, and typing marks. Only while
/// the server runs, since a paused share has neither.
async fn tidy_up(registry: Registry, mut closing: watch::Receiver<bool>) {
    let mut news = registry.to_tidy();
    loop {
        let next = registry.tidy(std::time::Instant::now());
        let later = async {
            match next {
                Some(at) => sleep_until(at.into()).await,
                None => pending().await,
            }
        };
        tokio::select! {
            biased;
            _ = stopping(&mut closing) => return,
            _ = news.changed() => {}
            () = later => {}
        }
    }
}

impl ShareServer {
    pub fn port(&self) -> u16 {
        self.shared.port
    }

    /// The name guests see, to change it without a hold of the server.
    pub fn host_name(&self) -> Arc<RwLock<String>> {
        self.shared.host_name.clone()
    }

    /// Takes nobody from the tunnel any more, and waits, a few seconds at most, until those who
    /// came that way have been told why they are cut. Cutting them is up to the registry.
    pub async fn leave_tunnel(&self) {
        let _ = self.set_tunnel_host(None);
        self.nobody_left(|way| way == Way::Public).await;
    }

    async fn nobody_left(&self, came: impl Fn(Way) -> bool) {
        let mut open = self.shared.remote_sockets.subscribe();
        let limit = self.shared.limits.close_grace * 2;
        let _ = timeout(limit, open.wait_for(|open| !open.keys().any(|way| came(*way)))).await;
    }

    /// Listens at this private address too, with HTTPS if there is an identity to show. Whoever
    /// comes in there is told apart by that alone, and has to name what is returned here: where
    /// links start, with the port of `tcp`. Sending true stops the listening at once, without a
    /// hold of the server.
    pub fn open_private(
        &mut self,
        address: Ipv4Addr,
        tcp: TcpListener,
        identity: Option<&Identity>,
    ) -> std::io::Result<(String, watch::Sender<bool>)> {
        let at = SocketAddrV4::new(address, tcp.local_addr()?.port());
        let entrance = Arc::new(Entrance::new(at, identity));
        let base = entrance.base();
        let (closing, closed) = watch::channel(false);
        let task = answer(&self.shared, tcp, Some(entrance), closed);
        self.doors.insert(address, Door { closing: closing.clone(), task });
        Ok((base, closing))
    }

    /// Frees the port there at once, and waits like [`ShareServer::leave_tunnel`].
    pub async fn close_private(&mut self, address: Ipv4Addr) {
        let Some(mut door) = self.doors.remove(&address) else {
            return;
        };
        door.closing.send_replace(true);
        self.nobody_left(|way| matches!(way, Way::Private(at, _) if at == address)).await;
        finished(&mut door.task, self.shared.limits.close_grace * 2).await;
    }

    /// The public host name of the tunnel, without scheme or path. WebSockets are accepted for
    /// that host too then, next to loopback on this port. `None` means loopback alone.
    pub fn set_tunnel_host(&self, host: Option<&str>) -> Result<(), String> {
        let host = host.map(|h| h.trim().to_ascii_lowercase());
        if let Some(host) = &host {
            let ok = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':');
            if host.is_empty() || !host.chars().all(ok) {
                return Err("not a host name".into());
            }
        }
        let front = Front::new(host, self.shared.port)?;
        *self.shared.front.write().unwrap_or_else(|e| e.into_inner()) = front;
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
        let mut doors = std::mem::take(&mut self.doors);
        for door in doors.values() {
            door.closing.send_replace(true);
        }
        let mut sockets = self.shared.sockets.subscribe();
        let limit = self.shared.limits.close_grace * 2;
        let _ = timeout(limit, sockets.wait_for(|open| *open == 0)).await;
        finished(&mut self.task, limit).await;
        for door in doors.values_mut() {
            finished(&mut door.task, limit).await;
        }
    }
}

/// Resolves once the server stops. The lock guard `wait_for` returns is dropped in here, since it
/// may not be held across an await.
pub(super) async fn stopping(closing: &mut watch::Receiver<bool>) {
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
        .with_state(shared.clone())
        .layer(axum::middleware::from_fn_with_state(shared, add_headers))
}

async fn add_headers(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(conn): ConnectInfo<Conn>,
    request: Request,
    next: Next,
) -> Response {
    let csp = {
        let front = shared.front.read().unwrap_or_else(|e| e.into_inner());
        front.csp(request.headers().get(header::HOST))
    };
    let private = conn.entrance();
    let csp = private.and_then(|at| policy(&at.socket_base()).ok()).unwrap_or(csp);
    // At a private address not even the page is for those who name another host: a web page of
    // somebody else's could have its own name lead there.
    let mut response = match private {
        Some(at) if !is_straight_to(request.headers(), at) => StatusCode::FORBIDDEN.into_response(),
        _ => next.run(request).await,
    };
    let upgraded = response.status() == StatusCode::SWITCHING_PROTOCOLS;
    let headers = response.headers_mut();
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    if !upgraded {
        // One request per connection, so none is cut by its time limit while it is reused.
        headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    response
}

async fn not_found() -> StatusCode {
    StatusCode::NOT_FOUND
}

/// The same bytes for every id, so the page does not tell which shares exist.
async fn page(State(shared): State<Arc<Shared>>) -> Response {
    asset(&shared.page, "text/html; charset=utf-8")
}

async fn script(State(shared): State<Arc<Shared>>) -> Response {
    asset(&shared.script, "text/javascript; charset=utf-8")
}

async fn style(State(shared): State<Arc<Shared>>) -> Response {
    asset(&shared.style, "text/css; charset=utf-8")
}

fn asset(file: &Option<Bytes>, content_type: &'static str) -> Response {
    match file {
        Some(bytes) => ([(header::CONTENT_TYPE, content_type)], bytes.clone()).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn socket(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(conn): ConnectInfo<Conn>,
    share_id: Result<Path<String>, PathRejection>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let Ok(Path(share_id)) = share_id else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let way = if let Some(at) = conn.entrance() {
        private_way_in(&headers, at)
    } else {
        let front = shared.front.read().unwrap_or_else(|e| e.into_inner());
        way_in(&headers, front.tunnel_host.as_deref(), shared.port)
    };
    let Some(way) = way else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let Ok(upgrade) = upgrade else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // Guests of a live share do not compete with people who guess ids. The answer is the same.
    let known = shared.registry.is_live(&share_id, way);
    let seat = if known { &shared.known_lobby } else { &shared.other_lobby }.enter();
    upgrade
        .read_buffer_size(SOCKET_BUFFER_BYTES)
        .write_buffer_size(SOCKET_BUFFER_BYTES)
        .max_message_size(MAX_INBOUND_BYTES)
        .max_frame_size(MAX_INBOUND_BYTES)
        .on_upgrade(move |socket| async move {
            let _open = OpenSocket::new(&shared, way);
            conn.is_guest();
            guest_connection(socket, conn, &shared, &share_id, way, seat).await;
        })
}

/// Host must be the tunnel's or loopback on our port, and Origin must be exactly that host's
/// page. A guest's browser always sends both; anything else (`None`) has no business here.
///
/// The address a request comes from says nothing: cloudflared connects from this computer too.
/// Only for the loopback address; what came in at a private one goes to [`private_way_in`].
fn way_in(headers: &HeaderMap, tunnel_host: Option<&str>, port: u16) -> Option<Way> {
    let (host, origin) = (only(headers, header::HOST)?, only(headers, header::ORIGIN)?);
    if tunnel_host == Some(host) {
        return (origin == format!("https://{host}")).then_some(Way::Public);
    }
    let loopback = host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}");
    if !loopback || origin != format!("http://{host}") {
        return None;
    }
    Some(if was_passed_on(headers) { Way::Public } else { Way::Local })
}

/// For what was accepted at this private address of ours: Host must be exactly that, and Origin
/// its page.
fn private_way_in(headers: &HeaderMap, at: &Entrance) -> Option<Way> {
    let own_page = only(headers, header::ORIGIN)? == at.base();
    (own_page && is_straight_to(headers, at)).then(|| at.way())
}

fn is_straight_to(headers: &HeaderMap, at: &Entrance) -> bool {
    only(headers, header::HOST).is_some_and(|host| at.is_called(host)) && !was_passed_on(headers)
}

/// The header's value, `None` also when it is there more than once.
fn only(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next().and_then(|v| v.to_str().ok());
    first.filter(|_| values.next().is_none())
}

/// Whatever Host it was given, a request with one of these was passed on by somebody.
fn was_passed_on(headers: &HeaderMap) -> bool {
    headers.keys().any(|name| {
        let name = name.as_str();
        name.starts_with("cf-")
            || name.starts_with("x-forwarded-")
            || matches!(name, "forwarded" | "via" | "x-real-ip" | "cdn-loop" | "true-client-ip")
    })
}

/// Counts a guest socket for as long as its task runs, however that ends.
struct OpenSocket(Arc<Shared>, Way);

impl OpenSocket {
    fn new(shared: &Arc<Shared>, way: Way) -> Self {
        shared.sockets.send_modify(|open| *open += 1);
        if way != Way::Local {
            shared.remote_sockets.send_modify(|open| *open.entry(way).or_default() += 1);
        }
        Self(shared.clone(), way)
    }
}

impl Drop for OpenSocket {
    fn drop(&mut self) {
        self.0.sockets.send_modify(|open| *open -= 1);
        if self.1 != Way::Local {
            self.0.remote_sockets.send_modify(|open| {
                if let Some(count) = open.get_mut(&self.1) {
                    *count -= 1;
                }
                open.retain(|_, count| *count > 0);
            });
        }
    }
}

/// Why a guest's connection is over.
enum Stop {
    /// Say why, then close.
    End(EndReason),
    /// The guest sent something after the token, or no token in time. Close without a word.
    Input,
    /// The guest is already gone, or has to go this moment.
    Gone,
}

type Outbound = SplitSink<WebSocket, Message>;

/// What the guest sends, with pings and pongs counted and left out.
struct Inbound {
    frames: SplitStream<WebSocket>,
    conn: Conn,
    limits: Limits,
    /// Both since `counting_since`.
    control_frames: usize,
    messages: usize,
    counting_since: Instant,
    /// Where what the guest says goes, once it was let in.
    guest: Option<(Registry, u64)>,
}

/// The first message, without its version. No `Debug`: it holds the token.
struct Knock {
    token: String,
    guest: Option<String>,
    name: Option<String>,
}

enum Received {
    Text(Utf8Bytes),
    /// Anything else we never want: binary, too large, unfinished, too many pings, not WebSocket.
    Unwanted,
    Gone,
}

impl Inbound {
    async fn next(&mut self) -> Received {
        loop {
            let (frames, conn) = (&mut self.frames, &self.conn);
            let frame = poll_fn(|cx| match frames.poll_next_unpin(cx) {
                // The library waits for the rest of a message; we do not.
                Poll::Pending if conn.unwanted_frame() => Poll::Ready(Err(())),
                Poll::Pending => Poll::Pending,
                Poll::Ready(frame) => Poll::Ready(frame.transpose().map_err(|_| ())),
            })
            .await;
            match frame {
                Ok(Some(Message::Ping(_) | Message::Pong(_))) => {
                    self.count_anew_in_time();
                    self.control_frames += 1;
                    if self.control_frames > self.limits.control_frames {
                        return Received::Unwanted;
                    }
                }
                Ok(Some(Message::Text(text))) => {
                    self.count_anew_in_time();
                    self.messages += 1;
                    return if self.messages > MAX_MESSAGES { Received::Unwanted } else { Received::Text(text) };
                }
                Ok(Some(Message::Binary(_))) | Err(()) => return Received::Unwanted,
                Ok(Some(Message::Close(_)) | None) => return Received::Gone,
            }
        }
    }

    fn count_anew_in_time(&mut self) {
        if self.counting_since.elapsed() >= self.limits.control_window {
            self.counting_since = Instant::now();
            self.control_frames = 0;
            self.messages = 0;
        }
    }

    /// The token, when the first message is the one message we accept. The parse error is
    /// dropped on purpose: its text could quote the token.
    async fn knock(&mut self) -> Option<Knock> {
        let Received::Text(text) = self.next().await else {
            return None;
        };
        if text.len() > MAX_AUTH_BYTES {
            return None;
        }
        let ClientMsg::Auth { v, token, guest, name } = serde_json::from_str(&text).ok()? else {
            return None;
        };
        (v == PROTOCOL_VERSION).then_some(Knock { token, guest, name })
    }

    /// Passes on what a guest may say. Resolves when it sends anything else (which ends it), or
    /// leaves. Can be dropped at any time: a message is handled in one go as soon as it is there.
    async fn unwanted(&mut self) -> Stop {
        loop {
            match self.next().await {
                Received::Text(text) if self.pass_on(&text) => {}
                Received::Text(_) | Received::Unwanted => return Stop::Input,
                Received::Gone => return Stop::Gone,
            }
        }
    }

    /// False for what no guest page of ours sends. The answers come through the guest's mail.
    fn pass_on(&self, text: &str) -> bool {
        let Some((registry, guest)) = &self.guest else {
            return false;
        };
        match serde_json::from_str(text) {
            Ok(ClientMsg::Request { id, text }) if is_message_id(&id) => registry.request(*guest, &id, &text),
            Ok(ClientMsg::Chat { id, room, text }) if is_message_id(&id) => registry.chat(*guest, &id, room, &text),
            Ok(ClientMsg::React { id, reference, emoji, on }) if is_message_id(&id) && is_message_id(&reference) => {
                registry.react(*guest, &id, &reference, &emoji, on);
            }
            Ok(ClientMsg::Typing { on }) => registry.typing(*guest, on),
            Ok(ClientMsg::Nudge {}) => registry.nudge(*guest),
            Ok(ClientMsg::Cancel { reference }) if is_message_id(&reference) => {
                registry.order(*guest, OrderKind::Cancel, &reference);
            }
            Ok(ClientMsg::Send { reference }) if is_message_id(&reference) => {
                registry.order(*guest, OrderKind::Send, &reference);
            }
            _ => return false,
        }
        true
    }

    /// Reads on until the guest has closed too: closing with unread input would reset the
    /// connection and could lose our last message. Not for somebody who keeps sending.
    async fn drain(&mut self) {
        for _ in 0..1_000 {
            if !matches!(self.frames.next().await, Some(Ok(_))) {
                return;
            }
        }
    }
}

async fn guest_connection(
    socket: WebSocket,
    conn: Conn,
    shared: &Arc<Shared>,
    share_id: &str,
    way: Way,
    mut seat: Seat,
) {
    let limits = shared.limits;
    let (mut tx, frames) = socket.split();
    let counting_since = Instant::now();
    let mut rx = Inbound { frames, conn, limits, control_frames: 0, messages: 0, counting_since, guest: None };
    let mut closing = shared.closing.subscribe();

    // Answers other than `refused` leave the guest page its token, which may be a good one.
    let admitted = tokio::select! {
        biased;
        _ = stopping(&mut closing) => Err(Stop::End(EndReason::Closing)),
        // Without a word: the guest page tries again by itself.
        _ = seat.lost() => Err(Stop::Gone),
        knock = timeout(limits.auth_timeout, rx.knock()) => match knock {
            Err(_) => Err(Stop::Input),
            Ok(None) => Err(Stop::End(EndReason::Refused)),
            Ok(Some(knock)) => admit(shared, share_id, &knock, way).map_err(Stop::End),
        },
    };
    let (mut guest, _slot) = match admitted {
        Ok(admitted) => admitted,
        Err(stop) => {
            // Still in the lobby, so a flood of bad tokens does not pile up here either.
            tokio::select! {
                biased;
                _ = seat.lost() => {}
                _ = finish(tx, rx, stop, limits.close_grace) => {}
            }
            return;
        }
    };
    drop(seat);
    // Before the guest hears that it may speak.
    rx.conn.is_admitted();
    rx.guest = Some((shared.registry.clone(), guest.connection));

    let mut wire = Wire {
        tx: &mut tx,
        rx: &mut rx,
        cut: Cut { killed: guest.killed.clone(), closing },
        feed: Feed::default(),
        send_timeout: limits.send_timeout,
    };
    let Err(stop) = show_terminal(&mut wire, &mut guest, shared).await;
    drop(wire);
    if let Stop::End(reason) = &stop {
        guest.reason = Some(*reason);
    }
    finish(tx, rx, stop, limits.close_grace).await;
}

fn admit(
    shared: &Shared,
    share_id: &str,
    Knock { token, guest, name }: &Knock,
    way: Way,
) -> Result<(Guest, OwnedSemaphorePermit), EndReason> {
    // Before the token is looked at: a full house says the same to everybody.
    let slot = shared.guests.clone().try_acquire_owned().map_err(|_| EndReason::Busy)?;
    // Everybody the common token gets around to must not keep out who has an invite: the last
    // seats are for those. The registry gives only common tokens this start.
    const KEPT_SEATS: usize = 8;
    if token.starts_with("bbg_") && shared.guests.available_permits() < KEPT_SEATS {
        return Err(EndReason::Busy);
    }
    let caller = Caller { token, guest: guest.as_deref(), name: name.as_deref() };
    match shared.registry.admit(share_id, caller, way) {
        Ok(guest) => Ok((guest, slot)),
        Err(Refused::Token) => Err(EndReason::Refused),
        // Closed too: the page keeps its token and tries again, and the host may open the door.
        Err(Refused::TooOften | Refused::Full | Refused::Closed) => Err(EndReason::Busy),
        Err(Refused::Paused) => Err(EndReason::Closing),
        Err(Refused::Name) => Err(EndReason::Name),
    }
}

/// Last words, then the close handshake, all within `grace`. Dropping the socket afterwards
/// closes it even when the client never read any of this.
async fn finish(mut tx: Outbound, mut rx: Inbound, stop: Stop, grace: Duration) {
    let until = Instant::now() + grace;
    // A replaced connection makes room at once: it is told only if nothing is stuck before that.
    let patient = !matches!(stop, Stop::End(EndReason::Replaced));
    let (end, code) = match stop {
        Stop::Gone => return,
        Stop::Input => (None, CLOSE_POLICY),
        Stop::End(reason) => {
            let code = match reason {
                EndReason::Ended | EndReason::Revoked | EndReason::Replaced => CLOSE_NORMAL,
                EndReason::Closing => CLOSE_GOING_AWAY,
                EndReason::Slow | EndReason::Refused | EndReason::Name => CLOSE_POLICY,
                EndReason::Busy => CLOSE_TRY_LATER,
            };
            (Some(ServerMsg::End { reason }), code)
        }
    };
    let last_words = async {
        if let Some(end) = end {
            tx.send(encode(&end)).await?;
        }
        tx.send(Message::Close(Some(CloseFrame { code, reason: "".into() }))).await
    };
    let sent = if patient {
        timeout_at(until, last_words).await.ok()
    } else {
        // Unconstrained, or a used-up task budget would look like a stuck socket.
        tokio::task::unconstrained(last_words).now_or_never()
    };
    if matches!(sent, Some(Ok(()))) {
        let _ = timeout_at(until, rx.drain()).await;
    }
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

/// The terminal's events on their way to one guest. They leave the shared channel at once and
/// wait here, where they can be counted in bytes.
#[derive(Default)]
struct Feed {
    /// `None` when nothing more will come.
    events: Option<broadcast::Receiver<ScreenEvent>>,
    backlog: VecDeque<ScreenEvent>,
    bytes: usize,
    lagged: bool,
}

enum FeedStep {
    Event(ScreenEvent),
    /// Something was lost. Only a new feed continues.
    Lagged,
}

impl Feed {
    fn new(events: broadcast::Receiver<ScreenEvent>) -> Self {
        Self { events: Some(events), ..Self::default() }
    }

    /// Waits forever once the terminal has ended.
    async fn next(&mut self) -> FeedStep {
        loop {
            if self.lagged {
                return FeedStep::Lagged;
            }
            if let Some(event) = self.backlog.pop_front() {
                self.bytes -= weight(&event);
                return FeedStep::Event(event);
            }
            self.receive().await;
        }
    }

    /// Keeps receiving while the guest is busy with something else. Never done.
    async fn fill(&mut self) -> Infallible {
        loop {
            self.receive().await;
        }
    }

    /// Loses nothing when it is dropped half way: it waits in one place, before it has an event.
    async fn receive(&mut self) {
        let Some(events) = &mut self.events else {
            return pending().await;
        };
        let event = match events.recv().await {
            Ok(event) => event,
            Err(RecvError::Closed) => ScreenEvent::Exited,
            Err(RecvError::Lagged(_)) => return self.lose(),
        };
        if matches!(event, ScreenEvent::Exited | ScreenEvent::Lost) {
            self.events = None;
        }
        self.bytes += weight(&event);
        if self.bytes > MAX_BACKLOG_BYTES {
            return self.lose();
        }
        self.backlog.push_back(event);
    }

    fn lose(&mut self) {
        *self = Self { lagged: true, ..Self::default() };
    }
}

fn weight(event: &ScreenEvent) -> usize {
    let text = match event {
        ScreenEvent::Output(data) => data.len(),
        ScreenEvent::Size(..) | ScreenEvent::Exited | ScreenEvent::Lost => 0,
    };
    text + EVENT_OVERHEAD_BYTES
}

/// Cuts text into pieces of at most `max` bytes, between characters.
fn pieces(mut text: &str, max: usize) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || {
        let mut end = max.min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        let (piece, rest) = text.split_at(end);
        text = rest;
        (!piece.is_empty()).then_some(piece)
    })
}

/// The last `max` bytes at most. A cut text starts with a new line or an escape sequence if one is
/// near, so that the rest of a broken sequence does not show up as text.
fn tail(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    let near = &text.as_bytes()[start..text.len().min(start + MAX_SKIP_BYTES)];
    // Both are single bytes, so this is still between characters.
    match near.iter().position(|b| matches!(b, b'\n' | 0x1b)) {
        Some(at) if near[at] == b'\n' => &text[start + at + 1..],
        Some(at) => &text[start + at..],
        None => &text[start..],
    }
}

struct Wire<'a> {
    tx: &'a mut Outbound,
    rx: &'a mut Inbound,
    cut: Cut,
    feed: Feed,
    send_timeout: Duration,
}

impl Wire<'_> {
    async fn send(&mut self, msg: Message) -> Result<(), Stop> {
        tokio::select! {
            biased;
            stop = self.cut.wait() => Err(stop),
            stop = self.rx.unwanted() => Err(stop),
            sent = timeout(self.send_timeout, self.tx.send(msg)) => match sent {
                Ok(Ok(())) => Ok(()),
                Ok(Err(_)) => Err(Stop::Gone),
                Err(_) => Err(Stop::End(EndReason::Slow)),
            },
            never = self.feed.fill() => match never {},
        }
    }

    async fn say(&mut self, msg: ServerMsg) -> Result<(), Stop> {
        self.send(encode(&msg)).await
    }

    async fn say_output(&mut self, data: &str) -> Result<(), Stop> {
        for piece in pieces(data, MAX_OUT_BYTES) {
            self.say(ServerMsg::Out { data: piece.to_string() }).await?;
        }
        Ok(())
    }

    async fn say_status(&mut self, guest: &mut Guest) -> Result<(), Stop> {
        let status = guest.status.borrow_and_update().clone();
        self.say(ServerMsg::Status { status }).await
    }

    async fn say_history(&mut self, guest: &mut Guest) -> Result<(), Stop> {
        let items = guest.history.borrow_and_update().to_vec();
        self.say(ServerMsg::History { items }).await
    }

    async fn say_perm(&mut self, guest: &mut Guest) -> Result<(), Stop> {
        let Perm { request, chat, nudge } = *guest.perm.borrow_and_update();
        self.say(ServerMsg::Perm { request, chat, nudge }).await
    }

    async fn say_people(&mut self, guest: &mut Guest) -> Result<(), Stop> {
        let list = guest.people.borrow_and_update().to_vec();
        self.say(ServerMsg::People { list }).await
    }

    /// Watches the terminal and sends its snapshot: the first piece as `snapshot`, which clears the
    /// guest's screen, the rest as output. False when there is no terminal.
    async fn open_screen(&mut self, shared: &Shared, terminal_id: &str) -> Result<bool, Stop> {
        self.feed = Feed::default();
        let watched = tokio::select! {
            biased;
            stop = self.cut.wait() => return Err(stop),
            stop = self.rx.unwanted() => return Err(stop),
            watched = shared.watch(terminal_id) => watched,
        };
        let Some(ScreenWatch { snapshot, modes: mut decset, cols, rows, events }) = watched else {
            return Ok(false);
        };
        self.feed = Feed::new(events);
        decset.truncate(MAX_MODES);
        let text = tail(&snapshot, MAX_SNAPSHOT_BYTES);
        let first = pieces(text, MAX_OUT_BYTES).next().unwrap_or_default();
        self.say(ServerMsg::Snapshot { cols, rows, decset, data: first.to_string() }).await?;
        self.say_output(&text[first.len()..]).await?;
        Ok(true)
    }
}

/// What the guest is looking at right now.
#[derive(Clone, Copy)]
enum Screen {
    Live { since: Instant },
    /// The terminal ended; look for a restarted one at this time.
    Retry(Instant),
    /// It did not come back in time, or was lost. The guest stays connected and sees nothing new
    /// until [`Registry::terminal_started`].
    Gone,
}

impl Screen {
    async fn retry(self) {
        match self {
            Self::Retry(at) => sleep_until(at).await,
            Self::Live { .. } | Self::Gone => pending().await,
        }
    }
}

/// Looking for a restarted terminal, with growing pauses and an end.
struct Rewatch {
    limits: Limits,
    last_look: Instant,
    /// Only time spent looking; a terminal that was there for a moment does not use it up.
    waited: Duration,
    delay: Duration,
}

impl Rewatch {
    fn new(limits: Limits) -> Self {
        let delay = limits.rewatch_delay;
        Self { limits, last_look: Instant::now(), waited: Duration::ZERO, delay }
    }

    fn start_over(&mut self) {
        self.waited = Duration::ZERO;
        self.delay = self.limits.rewatch_delay;
    }

    fn after(&self, delay: Duration) -> Screen {
        Screen::Retry((Instant::now() + delay).max(self.last_look + self.limits.look_gap))
    }

    /// The terminal ended or was not there.
    fn again(&mut self) -> Screen {
        let delay = self.delay;
        self.waited += delay;
        self.delay = (delay * 2).min(MAX_REWATCH_DELAY);
        if self.waited > self.limits.rewatch_for {
            Screen::Gone
        } else {
            self.after(delay)
        }
    }

    /// The app says that it is there.
    fn soon(&mut self) -> Screen {
        self.start_over();
        self.after(Duration::ZERO)
    }
}

/// Runs until something ends the connection.
async fn show_terminal(
    wire: &mut Wire<'_>,
    guest: &mut Guest,
    shared: &Shared,
) -> Result<Infallible, Stop> {
    let limits = shared.limits;
    let terminal_id = guest.who.terminal_id.clone();
    let host = shared.host_name.read().unwrap_or_else(|e| e.into_inner()).clone();
    wire.say(ServerMsg::Hello {
        v: PROTOCOL_VERSION,
        guest: guest.who.name.clone(),
        host,
        tab: guest.tab_name.clone(),
        cli: guest.cli_type.clone(),
        you: guest.who.participant_id.clone(),
        common: guest.who.common.then_some(true),
        queue: Some(true),
        react: Some(true),
    })
    .await?;

    let mut rewatch = Rewatch::new(limits);
    let mut lags = VecDeque::new();
    let mut screen = if wire.open_screen(shared, &terminal_id).await? {
        Screen::Live { since: Instant::now() }
    } else {
        rewatch.again()
    };
    // The app reported a start while we still showed the terminal before it.
    let mut started_meanwhile = false;
    wire.say_status(guest).await?;
    wire.say_history(guest).await?;
    wire.say_perm(guest).await?;
    wire.say_people(guest).await?;
    wire.say(ServerMsg::Chats { items: std::mem::take(&mut guest.chats) }).await?;

    let mut ping = interval_at(Instant::now() + limits.ping_every, limits.ping_every);
    // After a long send, one ping is enough.
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        // Output comes last: a busy terminal must not hold back anything above it.
        let step = tokio::select! {
            biased;
            stop = wire.cut.wait() => return Err(stop),
            stop = wire.rx.unwanted() => return Err(stop),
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
            // After the history, which has the texts. A new guest gets the line here too.
            changed = guest.queue.changed() => {
                changed.map_err(|_| Stop::End(EndReason::Ended))?;
                let queue = guest.queue.borrow_and_update().as_ref().clone();
                wire.say(ServerMsg::Queue(queue)).await?;
                continue;
            }
            changed = guest.perm.changed() => {
                changed.map_err(|_| Stop::End(EndReason::Ended))?;
                wire.say_perm(guest).await?;
                continue;
            }
            changed = guest.people.changed() => {
                changed.map_err(|_| Stop::End(EndReason::Ended))?;
                wire.say_people(guest).await?;
                continue;
            }
            changed = guest.typing.changed() => {
                changed.map_err(|_| Stop::End(EndReason::Ended))?;
                let ids = guest.typing.borrow_and_update().clone();
                wire.say(ServerMsg::Typing { ids }).await?;
                continue;
            }
            letter = guest.mail.recv() => {
                wire.say(letter.ok_or(Stop::End(EndReason::Ended))?).await?;
                continue;
            }
            started = guest.started.changed() => {
                started.map_err(|_| Stop::End(EndReason::Ended))?;
                if matches!(screen, Screen::Live { .. }) {
                    // Already on the new one, or the end of the old one is still to come.
                    started_meanwhile = true;
                } else {
                    screen = rewatch.soon();
                }
                continue;
            }
            _ = screen.retry() => None,
            step = wire.feed.next() => Some(step),
        };
        match step {
            Some(FeedStep::Event(ScreenEvent::Output(data))) => {
                wire.say_output(&data).await?;
                continue;
            }
            Some(FeedStep::Event(ScreenEvent::Size(cols, rows))) => {
                wire.say(ServerMsg::Size { cols, rows }).await?;
                continue;
            }
            Some(FeedStep::Event(end @ (ScreenEvent::Exited | ScreenEvent::Lost))) => {
                if matches!(screen, Screen::Live { since } if since.elapsed() >= limits.settled_after) {
                    rewatch.start_over();
                }
                screen = match end {
                    _ if started_meanwhile => rewatch.soon(),
                    ScreenEvent::Lost => Screen::Gone,
                    _ => rewatch.again(),
                };
                continue;
            }
            Some(FeedStep::Lagged) => {
                let now = Instant::now();
                lags.retain(|at| now.duration_since(*at) < limits.lag_window);
                lags.push_back(now);
                if lags.len() >= limits.max_lags {
                    return Err(Stop::End(EndReason::Slow));
                }
            }
            None => {}
        }
        // A lag is the same terminal, so it does not start the clock again.
        let since = match screen {
            Screen::Live { since } => since,
            Screen::Retry(_) | Screen::Gone => Instant::now(),
        };
        rewatch.last_look = Instant::now();
        // Before the look: a start reported during it may be a newer one.
        started_meanwhile = false;
        screen = if wire.open_screen(shared, &terminal_id).await? {
            Screen::Live { since }
        } else {
            rewatch.again()
        };
    }
}

#[cfg(test)]
mod tests {
    use super::super::registry::{GuestRef, NewInvite, NewShare, Reach, ShareEvent};
    use super::super::tls::tests::{encrypted_to, Desk};
    use super::super::tls::PrivateTls;
    use super::super::{HistoryItem, Status, StatusKind};
    use super::*;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpStream;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::{Data, OpCode};
    use tokio_tungstenite::tungstenite::protocol::frame::Frame as RawFrame;
    use tokio_tungstenite::tungstenite::{self, Message as Frame};
    use tokio_tungstenite::WebSocketStream;

    type Client = WebSocketStream<TcpStream>;

    /// Long enough for a loaded CI machine, short enough to notice a hang.
    const PATIENCE: Duration = Duration::from_secs(5);

    struct FakeTerminal {
        snapshot: String,
        events: broadcast::Sender<ScreenEvent>,
    }

    /// The terminals, and how often one was looked for.
    #[derive(Default)]
    struct FakeSource(Mutex<HashMap<String, FakeTerminal>>, AtomicUsize);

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
            self.1.fetch_add(1, Relaxed);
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
            serve_with(listener, registry.clone(), source.clone(), &fake_assets, limits).unwrap();
        server.set_host_name("Host");
        Rig { server, registry, source, events }
    }

    async fn rig() -> Rig {
        rig_with(LIMITS).await
    }

    impl Rig {
        fn invite(&self, terminal_id: &str) -> NewInvite {
            self.invite_to(terminal_id, Reach::Tunnel)
        }

        fn invite_to(&self, terminal_id: &str, reach: Reach) -> NewInvite {
            let new = NewShare { terminal_id, tab_name: "api", cli_type: "claude", guest_name: "Mina", reach };
            self.registry.create(new).unwrap()
        }

        /// The same with HTTPS, for 100.64.0.7. Gives the port and the certificate.
        async fn open_https(&mut self, desk: &Desk) -> (u16, Vec<u8>) {
            let address = Ipv4Addr::new(100, 64, 0, 7);
            let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = tcp.local_addr().unwrap().port();
            let identity = desk.certificates.self_made(address).unwrap();
            self.server.open_private(address, tcp, Some(&identity)).unwrap();
            (port, std::fs::read(desk.dir.join("own/100.64.0.7.der")).unwrap())
        }

        /// A listener on a free loopback port that stands in for one at this private address.
        async fn open_private(&mut self, address: &str) -> SocketAddrV4 {
            let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = self.server.open_private(address.parse().unwrap(), tcp, None).unwrap().0;
            base.strip_prefix("http://").unwrap().parse().unwrap()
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
            for kind in ["hello", "snapshot", "status", "history", "perm", "people", "chats"] {
                assert_eq!(message(&mut client).await["t"], kind);
            }
            client
        }

        async fn event(&mut self) -> ShareEvent {
            loop {
                let event = timeout(PATIENCE, self.events.recv()).await.expect("no event").unwrap();
                if !matches!(event, ShareEvent::Changed | ShareEvent::Asks) {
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
        Frame::text(json!({ "t": "auth", "v": 2, "token": token }).to_string())
    }

    fn who(invite: &NewInvite, terminal_id: &str) -> GuestRef {
        GuestRef {
            terminal_id: terminal_id.into(),
            share_id: invite.share_id.clone(),
            participant_id: invite.invite_id.clone(),
            name: "Mina".into(),
            common: false,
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

    /// The next one, whatever it is about.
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

    /// The same for one of several guests, who hears when the others come and go.
    async fn assert_ends_among_others(client: &mut Client, reason: &str, code: u16) {
        let (mut messages, closed) = rest(client).await;
        messages.retain(|message| message["t"] != "people");
        assert_eq!((messages, closed), (vec![json!({ "t": "end", "reason": reason })], Some(code)));
    }

    /// More than the socket buffers of both sides can hold, slowly enough that the guest is not
    /// behind until its socket is full.
    async fn flood(events: &broadcast::Sender<ScreenEvent>) {
        let megabyte: Arc<str> = "x".repeat(1024 * 1024).into();
        for _ in 0..24 {
            let _ = events.send(ScreenEvent::Output(megabyte.clone()));
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    /// The start of a text message that never ends.
    fn unfinished() -> Frame {
        Frame::Frame(RawFrame::message("l", OpCode::Data(Data::Text), false))
    }

    /// Nothing of the server is left: no task, no connection.
    async fn assert_all_gone(shared: std::sync::Weak<Shared>) {
        let gone = async {
            while shared.strong_count() > 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        timeout(PATIENCE, gone).await.expect("a task still holds the server");
    }

    async fn half_a_request(port: u16) -> TcpStream {
        let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tcp.write_all(b"GET /share/s1 HTTP/1.1\r\nHost: x\r\n").await.unwrap();
        tcp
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
            json!({
                "t": "hello", "v": 2, "guest": "Mina", "host": "Host", "tab": "api", "cli": "claude",
                "you": invite.invite_id, "queue": true, "react": true,
            })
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
        assert_eq!(message(&mut client).await, json!({ "t": "perm", "request": false, "chat": true, "nudge": true }));
        let mina = json!({ "id": invite.invite_id, "name": "Mina" });
        assert_eq!(message(&mut client).await, json!({ "t": "people", "list": [mina] }));
        assert_eq!(message(&mut client).await, json!({ "t": "chats", "items": [] }));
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
            text: "run the tests".into(),
            ..HistoryItem::default()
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
        let new = NewShare { terminal_id: "t4", tab_name: "api", cli_type: "claude", guest_name: "Mina", reach: Reach::Tunnel };
        let paused = earlier_run.create(new).unwrap();
        rig.registry.load(earlier_run.stored());

        for (share_id, token) in [
            ("no-such-share", one.token.expose()),
            (one.share_id.as_str(), "tok-of-t1"),
            (one.share_id.as_str(), two.token.expose()),
            (revoked.share_id.as_str(), revoked.token.expose()),
            (ended.share_id.as_str(), ended.token.expose()),
            (paused.share_id.as_str(), one.token.expose()),
        ] {
            let mut client = rig.open(share_id).await;
            client.send(auth(token)).await.unwrap();
            assert_ends(&mut client, "refused", CLOSE_POLICY).await;
        }

        // The good token of a paused share must survive: `refused` would make the page drop it.
        let mut client = rig.join(&paused).await;
        assert_ends(&mut client, "closing", CLOSE_GOING_AWAY).await;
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
            Frame::text(json!({ "t": "auth", "v": 1, "token": token }).to_string()),
            Frame::text(json!({ "t": "auth", "v": 2, "token": token, "input": "ls" }).to_string()),
            Frame::text(json!({ "t": "input", "v": 2, "token": token }).to_string()),
            Frame::text(json!({ "t": "request", "id": "c1", "text": "ls" }).to_string()),
            Frame::binary(json!({ "t": "auth", "v": 2, "token": token }).to_string().into_bytes()),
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
        assert_eq!(rest(&mut client).await, (vec![], Some(CLOSE_POLICY)));
        assert_eq!(LIMITS.auth_timeout, Duration::from_secs(4));
    }

    #[tokio::test]
    async fn the_oldest_silent_socket_makes_room_for_a_new_one() {
        let rig = rig_with(Limits { lobby: 2, ..LIMITS }).await;
        rig.source.start("t1", "", 256);
        let mut watching = Vec::new();
        for _ in 0..3 {
            // With a valid token it is out of the lobby and cannot be pushed out.
            watching.push(rig.watching(&rig.invite("t1")).await);
        }
        let share_id = rig.registry.states()[0].share_id.clone();
        let mut waiting = Vec::new();
        for id in ["s1", share_id.as_str()] {
            let mut first = rig.open(id).await;
            waiting.push(rig.open(id).await);
            waiting.push(rig.open(id).await);
            assert_eq!(rest(&mut first).await, (vec![], None));
        }
        for client in &mut waiting {
            assert!(timeout(Duration::from_millis(50), client.next()).await.is_err());
        }
        // Three guests, and two in each lobby: neither pushed out the other.
        assert_eq!(*rig.server.shared.sockets.borrow(), 3 + 2 + 2);
        for client in &mut watching {
            // They hear of those who came after them, and nothing else.
            while let Ok(frame) = timeout(Duration::from_millis(50), client.next()).await {
                assert!(frame.unwrap().unwrap().to_text().unwrap().contains(r#""t":"people""#));
            }
        }
    }

    #[tokio::test]
    async fn silent_sockets_do_not_keep_a_guest_out() {
        for known in [false, true] {
            let rig = Arc::new(rig().await);
            rig.source.start("t1", "", 256);
            let invites: Vec<_> = (0..10).map(|_| rig.invite("t1")).collect();
            let target = if known { invites[0].share_id.clone() } else { "nope".to_string() };
            let attack: Vec<_> = (0..40)
                .map(|i| {
                    let (rig, target) = (rig.clone(), target.clone());
                    tokio::spawn(async move {
                        let mut held = Vec::new();
                        tokio::time::sleep(Duration::from_millis(7 * i)).await;
                        loop {
                            held.push(rig.open(&target).await);
                            tokio::time::sleep(Duration::from_millis(300)).await;
                        }
                    })
                })
                .collect();
            // Until the lobby is full.
            tokio::time::sleep(Duration::from_millis(400)).await;
            let mut guests = Vec::new();
            for invite in &invites {
                guests.push(rig.watching(invite).await);
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let open = *rig.server.shared.sockets.borrow();
            assert!(open >= LIMITS.lobby && open <= LIMITS.lobby + invites.len() + 1, "{open}");
            attack.iter().for_each(|loop_| loop_.abort());
        }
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
        client.send(padded(MAX_AUTH_BYTES)).await.unwrap();
        assert_eq!(message(&mut client).await["t"], "hello");
        for bytes in [MAX_AUTH_BYTES + 1, MAX_INBOUND_BYTES + 1] {
            let mut client = rig.open(&invite.share_id).await;
            client.send(padded(bytes)).await.unwrap();
            assert_ends(&mut client, "refused", CLOSE_POLICY).await;
        }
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
        assert_ends_among_others(&mut first, "revoked", CLOSE_NORMAL).await;
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&a, "t1"), Some(EndReason::Revoked)));

        rig.registry.end(&b.share_id);
        assert_ends_among_others(&mut second, "ended", CLOSE_NORMAL).await;
        assert_eq!(rig.event().await, ShareEvent::Disconnected(who(&b, "t1"), Some(EndReason::Ended)));
    }

    #[tokio::test]
    async fn revoke_cuts_a_guest_that_is_not_reading() {
        let mut rig = rig().await;
        let output = rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let _client = rig.watching(&invite).await;
        rig.event().await;
        // Until the server is stuck in a send.
        flood(&output).await;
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
        flood(&output).await;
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
            look_gap: Duration::ZERO,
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
            // Loopback goes on working next to the tunnel, but not mixed with it.
            (local.clone(), Some(format!("http://{local}")), true),
            (local.clone(), Some(format!("https://{tunnel}")), false),
            (tunnel.to_string(), Some(format!("http://{local}")), false),
        ] {
            assert_eq!(allowed(host.clone(), origin.clone()).await, expected, "{host} {origin:?}");
        }

        for bad in ["", "https://x.example", "x.example/path", "x y"] {
            assert!(rig.server.set_tunnel_host(Some(bad)).is_err(), "{bad}");
        }
        rig.server.set_tunnel_host(None).unwrap();
        assert!(allowed(local.clone(), Some(format!("http://{local}"))).await);
        assert!(!allowed(tunnel.to_string(), Some(format!("https://{tunnel}"))).await);
    }

    const VPN: &str = "100.64.0.7";
    const LAN: &str = "10.0.0.8";
    const TUNNEL: &str = "quiet-river.trycloudflare.com";

    /// Asks for the WebSocket on this port with these headers; the status when that is refused.
    async fn knock(port: u16, share_id: &str, headers: &[(&'static str, &str)]) -> Result<Client, u16> {
        let mut request = format!("ws://x/share/{share_id}/ws").into_client_request().unwrap();
        for (name, value) in headers {
            request.headers_mut().insert(*name, value.parse().unwrap());
        }
        let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        match tokio_tungstenite::client_async(request, tcp).await {
            Ok((client, _)) => Ok(client),
            Err(tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
            Err(other) => panic!("{other}"),
        }
    }

    #[tokio::test]
    async fn every_share_is_open_only_to_its_own_way_and_to_loopback() {
        let mut rig = rig().await;
        let (vpn, lan) = (rig.open_private(VPN).await, rig.open_private(LAN).await);
        rig.server.set_tunnel_host(Some(TUNNEL)).unwrap();
        let shares = [
            ("t1", Reach::Local),
            ("t2", Reach::Tunnel),
            ("t3", Reach::Private(*vpn.ip(), PrivateTls::Off)),
            ("t4", Reach::Private(*lan.ip(), PrivateTls::Off)),
        ]
        .map(|(id, reach)| {
            rig.source.start(id, "", 256);
            rig.invite_to(id, reach)
        });
        let port = rig.server.port();
        let loopback = format!("127.0.0.1:{port}");
        for (at, host, scheme, open) in [
            (port, loopback, "http", [true, true, true, true]),
            (port, TUNNEL.to_string(), "https", [false, true, false, false]),
            (vpn.port(), vpn.to_string(), "http", [false, false, true, false]),
            (lan.port(), lan.to_string(), "http", [false, false, false, true]),
        ] {
            let origin = format!("{scheme}://{host}");
            let knock = |share_id| {
                let headers = [("host", host.clone()), ("origin", origin.clone())];
                async move { knock(at, share_id, &headers.each_ref().map(|(n, v)| (*n, v.as_str()))).await.unwrap() }
            };
            // What somebody gets who has a good token for a share that is not there.
            let mut nobody = knock("no-such-share").await;
            nobody.send(auth("tok-of-t1")).await.unwrap();
            let nothing = rest(&mut nobody).await;
            assert_eq!(nothing, (vec![json!({ "t": "end", "reason": "refused" })], Some(CLOSE_POLICY)));
            for (invite, open) in shares.iter().zip(open) {
                let mut client = knock(&invite.share_id).await;
                client.send(auth(invite.token.expose())).await.unwrap();
                if open {
                    assert_eq!(message(&mut client).await["t"], "hello", "{host}");
                } else {
                    assert_eq!(rest(&mut client).await, nothing, "{host}");
                }
            }
        }
    }

    #[tokio::test]
    async fn a_private_address_wants_its_own_host_and_origin_and_nobody_in_between() {
        let mut rig = rig().await;
        let (vpn, lan) = (rig.open_private(VPN).await, rig.open_private(LAN).await);
        rig.server.set_tunnel_host(Some(TUNNEL)).unwrap();
        let (own, page) = (vpn.to_string(), format!("http://{vpn}"));
        let good = [("host", own.as_str()), ("origin", page.as_str())];
        assert!(knock(vpn.port(), "s1", &good).await.is_ok());

        let loopback = format!("127.0.0.1:{}", rig.server.port());
        let at_door = format!("127.0.0.1:{}", vpn.port());
        for host in [
            &loopback, &at_door, &lan.to_string(), TUNNEL, VPN, &format!("{VPN}:1"), &format!("localhost:{}", vpn.port()),
            &format!("{own}.evil.example"), "evil.example",
        ] {
            for scheme in ["http", "https"] {
                let origin = format!("{scheme}://{host}");
                assert_eq!(knock(vpn.port(), "s1", &[("host", host), ("origin", &origin)]).await.err(), Some(403), "{host}");
            }
            assert_eq!(knock(vpn.port(), "s1", &[("host", host), ("origin", &page)]).await.err(), Some(403), "{host}");
        }
        for origin in ["null", VPN, &format!("https://{vpn}"), &format!("http://{VPN}"), &format!("http://{lan}"), "https://evil.example"] {
            assert_eq!(knock(vpn.port(), "s1", &[("host", &own), ("origin", origin)]).await.err(), Some(403), "{origin}");
        }
        assert_eq!(knock(vpn.port(), "s1", &[("host", &own)]).await.err(), Some(403));
        // Naming a private address does not help anywhere else.
        assert_eq!(knock(rig.server.port(), "s1", &good).await.err(), Some(403));
        assert_eq!(knock(lan.port(), "s1", &good).await.err(), Some(403));

        for name in [
            "cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "via",
            "x-real-ip", "cdn-loop", "true-client-ip",
        ] {
            assert_eq!(knock(vpn.port(), "s1", &[good[0], good[1], (name, "1")]).await.err(), Some(403), "{name}");
        }

        // The page has the same rules, and may connect only to where it came from.
        for (host, more, status) in
            [(own.as_str(), "", 200), (&loopback, "", 403), ("evil.example", "", 403), (&own, "Via: x\r\n", 403)]
        {
            let mut tcp = TcpStream::connect(("127.0.0.1", vpn.port())).await.unwrap();
            let request = format!("GET /share/s1 HTTP/1.1\r\nHost: {host}\r\n{more}\r\n");
            tcp.write_all(request.as_bytes()).await.unwrap();
            let mut response = String::new();
            timeout(PATIENCE, tcp.read_to_string(&mut response)).await.unwrap().unwrap();
            assert!(response.starts_with(&format!("HTTP/1.1 {status}")), "{host}: {response}");
            assert_eq!(response.ends_with("guest page"), status == 200);
            assert!(response.contains(&csp(&format!("ws://{vpn}"))), "{response}");
        }
    }

    #[tokio::test]
    async fn a_private_address_closes_alone_and_with_the_server() {
        let mut rig = rig().await;
        rig.source.start("t1", "", 256);
        rig.source.start("t2", "", 256);
        let (vpn, lan) = (rig.open_private(VPN).await, rig.open_private(LAN).await);
        let join = |at: SocketAddrV4, invite: NewInvite| async move {
            let (host, origin) = (at.to_string(), format!("http://{at}"));
            let mut client = knock(at.port(), &invite.share_id, &[("host", &host), ("origin", &origin)]).await.unwrap();
            client.send(auth(invite.token.expose())).await.unwrap();
            for kind in ["hello", "snapshot", "status", "history", "perm", "people", "chats"] {
                assert_eq!(message(&mut client).await["t"], kind);
            }
            client
        };
        let listens = |port: u16| async move { TcpStream::connect(("127.0.0.1", port)).await.is_ok() };
        let one = rig.invite_to("t1", Reach::Private(*vpn.ip(), PrivateTls::Off));
        let two = rig.invite_to("t2", Reach::Private(*lan.ip(), PrivateTls::Off));
        let (mut there, mut elsewhere) = (join(vpn, one.clone()).await, join(lan, two).await);

        rig.registry.pause(&one.share_id);
        let started = Instant::now();
        tokio::join!(rig.server.close_private(*vpn.ip()), assert_ends(&mut there, "closing", CLOSE_GOING_AWAY));
        assert!(started.elapsed() < LIMITS.close_grace, "it waits only for its own guests");
        assert!(!listens(vpn.port()).await);
        assert!(listens(lan.port()).await && listens(rig.server.port()).await);

        let shared = Arc::downgrade(&rig.server.shared);
        tokio::join!(rig.server.shutdown(), assert_ends(&mut elsewhere, "closing", CLOSE_GOING_AWAY));
        assert!(!listens(lan.port()).await);
        assert_all_gone(shared).await;
    }

    #[tokio::test]
    async fn the_share_port_is_never_bound_at_other_addresses() {
        for address in ["0.0.0.0", "127.0.0.1", "169.254.0.1", "8.8.8.8", "255.255.255.255"] {
            assert!(bind_private(address.parse().unwrap()).await.is_none(), "{address}");
        }
    }

    #[test]
    fn repeated_host_or_origin_headers_are_refused() {
        let mut headers = HeaderMap::new();
        headers.append(header::HOST, "x.example".parse().unwrap());
        headers.append(header::ORIGIN, "https://x.example".parse().unwrap());
        assert_eq!(way_in(&headers, Some("x.example"), 1), Some(Way::Public));
        headers.append(header::ORIGIN, "https://evil.example".parse().unwrap());
        assert_eq!(way_in(&headers, Some("x.example"), 1), None);
    }

    #[test]
    fn a_request_that_was_passed_on_is_not_local() {
        for tunnel in [None, Some("x.example")] {
            for host in ["127.0.0.1:1", "localhost:1"] {
                let mut headers = HeaderMap::new();
                headers.append(header::HOST, host.parse().unwrap());
                headers.append(header::ORIGIN, format!("http://{host}").parse().unwrap());
                assert_eq!(way_in(&headers, tunnel, 1), Some(Way::Local));
                for name in ["Cf-Connecting-Ip", "CF-Ray", "X-Forwarded-For", "x-forwarded-proto", "Forwarded"] {
                    let mut headers = headers.clone();
                    headers.append(name.parse::<HeaderName>().unwrap(), "1".parse().unwrap());
                    assert_eq!(way_in(&headers, tunnel, 1), Some(Way::Public), "{name}");
                }
            }
        }
    }

    #[test]
    fn a_page_may_connect_only_to_where_it_came_from() {
        let front = Front::new(Some("x.example".into()), 1).unwrap();
        for (host, socket) in [
            (Some("x.example"), "wss://x.example"),
            (Some("127.0.0.1:1"), "ws://127.0.0.1:1"),
            (None, "ws://127.0.0.1:1"),
        ] {
            let csp = front.csp(host.map(HeaderValue::from_static).as_ref());
            assert!(csp.to_str().unwrap().contains(&format!("connect-src 'self' {socket};")), "{csp:?}");
        }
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
                csp(&format!("ws://127.0.0.1:{}", rig.server.port())),
                "connection: close".into(),
            ] {
                assert!(response.contains(&format!("\r\n{line}\r\n")), "{path}: no {line}");
            }
            assert!(!response.contains("access-control-"), "{path}");
        }

        // A tunnel changes nothing for a page from the loopback address.
        rig.server.set_tunnel_host(Some("quiet-river.trycloudflare.com")).unwrap();
        assert_eq!(body_and_type(&rig.request("GET", "/share/no-such-share").await), body_and_type(&unknown));
        rig.server.set_tunnel_host(None).unwrap();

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
            "/share/%FF/ws",
        ] {
            let response = rig.request("GET", path).await;
            assert!(response.starts_with("HTTP/1.1 404"), "{path}: {response}");
            assert_guarded(&response);
        }
        for path in ["/share/s1", "/share/s1/ws", "/share-assets/share.js", "/api/invoke"] {
            for method in ["POST", "OPTIONS"] {
                let response = rig.request(method, path).await;
                assert!(response.starts_with("HTTP/1.1 404"), "{method} {path}: {response}");
                assert_guarded(&response);
            }
        }
        // HEAD is GET without the body.
        let head = rig.request("HEAD", "/share/s1").await;
        assert!(head.starts_with("HTTP/1.1 200") && head.ends_with("\r\n\r\n"), "{head}");
        assert_guarded(&head);
        assert!(rig.request("HEAD", "/web").await.starts_with("HTTP/1.1 404"));
        let refused = rig.request("GET", "/share/s1/ws").await;
        assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
        assert_guarded(&refused);
    }

    fn csp(socket: &str) -> String {
        format!(
            "content-security-policy: default-src 'none'; script-src 'self'; \
             style-src 'self' 'unsafe-inline'; connect-src 'self' {socket}; base-uri 'none'; \
             form-action 'none'; frame-ancestors 'none'"
        )
    }

    fn assert_guarded(response: &str) {
        for name in ["content-security-policy: ", "referrer-policy: ", "x-content-type-options: "] {
            assert!(response.contains(&format!("\r\n{name}")), "no {name}in {response}");
        }
    }

    #[tokio::test]
    async fn one_token_cannot_pile_up_sockets_or_screen_copies() {
        let mut rig = rig().await;
        rig.source.start("t1", "screen", 256);
        let invite = rig.invite("t1");
        let (mut clients, mut most) = (Vec::new(), 0);
        for _ in 0..300 {
            clients.push(rig.join(&invite).await);
            most = most.max(*rig.server.shared.sockets.borrow());
        }
        // The lobby, the six that got in, and one on its way.
        assert!(most <= LIMITS.lobby + 7, "{most} sockets");

        // Six got in and pushed each other out; the rest never cost a look at the terminal.
        let (mut busy, mut replaced, mut alive) = (0, 0, 0);
        for client in &mut clients {
            let last = loop {
                match timeout(Duration::from_millis(500), client.next()).await {
                    Ok(Some(Ok(Frame::Text(text)))) if text.contains("\"end\"") => break Some(text),
                    Ok(Some(Ok(_))) => {}
                    Ok(_) => panic!("closed without a reason"),
                    Err(_) => break None,
                }
            };
            match last {
                Some(text) if text.contains("busy") => busy += 1,
                Some(text) if text.contains("replaced") => replaced += 1,
                Some(other) => panic!("{other}"),
                None => alive += 1,
            }
        }
        assert_eq!((alive, replaced, busy), (1, 5, 294));
        assert!(rig.source.1.load(Relaxed) <= 6);
        assert_eq!(rig.event().await, ShareEvent::Connected(who(&invite, "t1")));
        assert_eq!(rig.event().await, ShareEvent::Replaced(who(&invite, "t1")));
        assert!(rig.events.try_recv().is_err());
    }

    #[tokio::test]
    async fn there_is_a_limit_for_all_guests_together() {
        let rig = rig_with(Limits { guests: 2, ..LIMITS }).await;
        rig.source.start("t1", "", 256);
        let mut first = rig.watching(&rig.invite("t1")).await;
        let _second = rig.watching(&rig.invite("t1")).await;
        assert_ends(&mut rig.join(&rig.invite("t1")).await, "busy", CLOSE_TRY_LATER).await;
        // Whether the token is right is not said then.
        let mut client = rig.open(&rig.registry.states()[0].share_id).await;
        client.send(auth("tok-of-t1")).await.unwrap();
        assert_ends(&mut client, "busy", CLOSE_TRY_LATER).await;
        first.close(None).await.unwrap();
        rest(&mut first).await;
        let mut sockets = rig.server.shared.sockets.subscribe();
        timeout(PATIENCE, sockets.wait_for(|open| *open == 1)).await.unwrap().unwrap();
        rig.watching(&rig.invite("t1")).await;
        assert!(LIMITS.connections >= 2 * (LIMITS.guests + 2 * LIMITS.lobby));
    }

    #[tokio::test]
    async fn a_stuck_connection_is_gone_as_soon_as_it_is_replaced() {
        let limits = Limits { close_grace: Duration::from_secs(60), ..LIMITS };
        let rig = rig_with(limits).await;
        let output = rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let _stuck = rig.watching(&invite).await;
        flood(&output).await;
        let _new = rig.watching(&invite).await;
        let mut sockets = rig.server.shared.sockets.subscribe();
        timeout(PATIENCE, sockets.wait_for(|open| *open == 1)).await.expect("two sockets").unwrap();
    }

    #[tokio::test]
    async fn too_many_pings_end_the_connection() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let mut waiting = rig.open("s1").await;
        let mut watching = rig.watching(&rig.invite("t1")).await;
        for _ in 0..LIMITS.control_frames + 1 {
            waiting.send(Frame::Ping(Default::default())).await.unwrap();
            watching.send(Frame::Pong(Default::default())).await.unwrap();
        }
        assert_ends(&mut waiting, "refused", CLOSE_POLICY).await;
        assert_eq!(rest(&mut watching).await, (vec![], Some(CLOSE_POLICY)));
    }

    #[tokio::test]
    async fn an_unfinished_message_ends_the_connection_at_once() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let mut client = rig.watching(&invite).await;
        client.send(unfinished()).await.unwrap();
        assert_eq!(rest(&mut client).await, (vec![], Some(CLOSE_POLICY)));

        let mut client = rig.open(&invite.share_id).await;
        client.send(unfinished()).await.unwrap();
        assert_ends(&mut client, "refused", CLOSE_POLICY).await;
    }

    #[tokio::test]
    async fn half_a_request_is_cut_and_only_so_many_connections_are_open() {
        let limits = Limits { http_time: Duration::from_millis(300), connections: 1, ..LIMITS };
        let rig = rig_with(limits).await;
        let mut half = half_a_request(rig.server.port()).await;
        let started = Instant::now();
        // Served, but only after the first connection has used up its time.
        assert!(rig.request("GET", "/share/s1").await.starts_with("HTTP/1.1 200"));
        assert!(started.elapsed() >= Duration::from_millis(200), "{:?}", started.elapsed());
        let mut left = Vec::new();
        let _ = timeout(PATIENCE, half.read_to_end(&mut left)).await.expect("still open");

        // A guest is not an HTTP request: it outlives that time.
        rig.source.start("t1", "", 256);
        let mut client = rig.watching(&rig.invite("t1")).await;
        assert!(timeout(Duration::from_millis(600), client.next()).await.is_err());
    }

    /// What still comes from the other side until it is gone.
    async fn until_gone(mut stream: impl tokio::io::AsyncRead + Unpin) -> String {
        let mut left = Vec::new();
        // An error is an end too.
        let _ = timeout(PATIENCE, stream.read_to_end(&mut left)).await.expect("still open");
        String::from_utf8_lossy(&left).into_owned()
    }

    async fn https_page((port, cert): &(u16, Vec<u8>)) -> String {
        let guest = encrypted_to("100.64.0.7".try_into().unwrap(), cert.clone().into(), *port);
        let mut stream = timeout(PATIENCE, guest).await.expect("no handshake").unwrap();
        let head = format!("GET /share/s1 HTTP/1.1\r\nHost: 100.64.0.7:{port}\r\n\r\n");
        stream.write_all(head.as_bytes()).await.unwrap();
        until_gone(stream).await
    }

    #[tokio::test]
    async fn a_handshake_that_stalls_is_cut_and_gives_its_place_back() {
        // Enough for the guest who does nothing wrong, on a busy computer too.
        let http_time = Duration::from_secs(1);
        let limits = Limits { http_time, connections: 1, ..LIMITS };
        let (mut rig, desk) = (rig_with(limits).await, Desk::new());
        let door = rig.open_https(&desk).await;
        // Nothing at all, and the start of a hello.
        for sent in [&[][..], &[0x16, 3, 1, 2, 0, 1]] {
            let started = Instant::now();
            let mut stalled = TcpStream::connect(("127.0.0.1", door.0)).await.unwrap();
            stalled.write_all(sent).await.unwrap();
            assert!(https_page(&door).await.starts_with("HTTP/1.1 200"));
            assert!(started.elapsed() >= http_time, "{:?}", started.elapsed());
            assert_eq!(until_gone(stalled).await, "");
        }
    }

    #[tokio::test]
    async fn the_wrong_protocol_ends_by_itself_and_holds_no_place() {
        // The time limit would come too late for this test.
        let limits = Limits { http_time: PATIENCE * 10, connections: 1, ..LIMITS };
        let (mut rig, desk) = (rig_with(limits).await, Desk::new());
        let door = rig.open_https(&desk).await;
        let mut plain = TcpStream::connect(("127.0.0.1", door.0)).await.unwrap();
        plain.write_all(b"GET /share/s1 HTTP/1.1\r\nHost: x\r\n\r\n").await.unwrap();
        assert!(!until_gone(plain).await.contains("HTTP/"));
        assert!(https_page(&door).await.starts_with("HTTP/1.1 200"));

        let hello = encrypted_to("100.64.0.7".try_into().unwrap(), door.1.into(), rig.server.port());
        assert!(timeout(PATIENCE, hello).await.expect("still open").is_err());
        assert!(rig.request("GET", "/share/s1").await.starts_with("HTTP/1.1 200"));
    }

    #[tokio::test]
    async fn stopping_leaves_no_task_behind() {
        for polite in [true, false] {
            let rig = rig().await;
            rig.source.start("t1", "", 256);
            let shared = Arc::downgrade(&rig.server.shared);
            let _half = half_a_request(rig.server.port()).await;
            let _waiting = rig.open("s1").await;
            let _watching = rig.watching(&rig.invite("t1")).await;
            if polite {
                rig.server.shutdown().await;
            } else {
                drop(rig.server);
            }
            assert_all_gone(shared).await;
        }
    }

    #[tokio::test]
    async fn sizes_from_the_source_are_not_trusted() {
        let rig = rig().await;
        // One byte off, so that a cut falls inside a character.
        let long = format!("x{}", "가".repeat(MAX_SNAPSHOT_BYTES / 3));
        let output = rig.source.start("t1", &long, 1024);
        let mut client = rig.join(&rig.invite("t1")).await;
        assert_eq!(message(&mut client).await["t"], "hello");
        // The first piece clears the screen, the others are output, and then comes the rest.
        let first = message(&mut client).await;
        assert_eq!((&first["t"], &first["cols"], &first["decset"]), (&json!("snapshot"), &json!(80), &json!([1049])));
        let mut snapshot = first["data"].as_str().unwrap().to_string();
        assert!(snapshot.len() <= MAX_OUT_BYTES);
        let status = loop {
            let next = message(&mut client).await;
            if next["t"] != "out" {
                break next;
            }
            let piece = next["data"].as_str().unwrap();
            assert!(piece.len() <= MAX_OUT_BYTES);
            snapshot += piece;
        };
        assert_eq!(status["t"], "status");
        for kind in ["history", "perm", "people", "chats"] {
            assert_eq!(message(&mut client).await["t"], kind);
        }
        assert!(snapshot.len() <= MAX_SNAPSHOT_BYTES && snapshot.len() > MAX_SNAPSHOT_BYTES - 4);
        assert!(long.ends_with(&snapshot));

        output.send(ScreenEvent::Output(long[..200_000 + 2].into())).unwrap();
        let mut got = String::new();
        while got.len() < 200_002 {
            let piece = message(&mut client).await;
            let piece = piece["data"].as_str().unwrap();
            assert!(!piece.is_empty() && piece.len() <= MAX_OUT_BYTES);
            got += piece;
        }
        assert_eq!(got, long[..200_002]);

        // Too much for the backlog in one event: a new snapshot instead.
        output.send(ScreenEvent::Output("x".repeat(MAX_BACKLOG_BYTES).into())).unwrap();
        assert_eq!(message(&mut client).await["t"], "snapshot");
    }

    #[test]
    fn a_cut_snapshot_starts_cleanly_when_it_can() {
        // Cut inside the colour sequence.
        assert_eq!(tail("ab\x1b[31mred\nnext\x1b[0m", 14), "next\x1b[0m");
        assert_eq!(tail("ab\x1b[31mred\x1b[0m", 9), "\x1b[0m");
        assert_eq!(tail("whole\x1b[0m", 9), "whole\x1b[0m");
        assert_eq!(tail("no clean start", 5), "start");
        let far = format!("{}\nend", "가".repeat(MAX_SKIP_BYTES));
        assert_eq!(tail(&far, far.len() - 1), &far[3..]);
        assert_eq!(tail("가나", 4), "나");
        assert_eq!(tail("가나\n", 1), "");
    }

    #[tokio::test]
    async fn a_slow_guest_gets_the_whole_snapshot_piece_by_piece() {
        // Far less time than the whole snapshot takes, but enough for each piece.
        let limits = Limits { send_timeout: Duration::from_millis(500), ..LIMITS };
        let rig = rig_with(limits).await;
        rig.source.start("t1", &"\x1b".repeat(MAX_SNAPSHOT_BYTES), 256);
        let mut client = rig.join(&rig.invite("t1")).await;
        assert_eq!(message(&mut client).await["t"], "hello");
        let (mut got, started) = (0, Instant::now());
        while got < MAX_SNAPSHOT_BYTES {
            tokio::time::sleep(Duration::from_millis(60)).await;
            got += message(&mut client).await["data"].as_str().unwrap().len();
        }
        assert!(started.elapsed() > limits.send_timeout);
        assert_eq!(message(&mut client).await["t"], "status");
    }

    #[tokio::test]
    async fn a_hanging_source_blocks_one_thread_and_nobody_for_long() {
        /// Hangs until it is let go, and counts the calls.
        struct Stuck(Mutex<std::sync::mpsc::Receiver<()>>, AtomicUsize);
        impl ScreenSource for Stuck {
            fn watch(&self, _: &str) -> Result<ScreenWatch, String> {
                self.1.fetch_add(1, Relaxed);
                let _ = self.0.lock().unwrap().recv();
                Err("no such terminal".into())
            }
        }
        let (let_go, hang) = std::sync::mpsc::channel();
        let source = Arc::new(Stuck(Mutex::new(hang), AtomicUsize::new(0)));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let limits = Limits {
            watch_timeout: Duration::from_millis(100),
            rewatch_delay: Duration::from_millis(10),
            look_gap: Duration::from_millis(10),
            ..LIMITS
        };
        let registry = Registry::new();
        let events = registry.subscribe();
        let server =
            serve_with(listener, registry.clone(), source.clone(), &fake_assets, limits).unwrap();
        let rig = Rig { server, registry, source: Arc::default(), events };
        let mut guests = Vec::new();
        for _ in 0..4 {
            guests.push(rig.join(&rig.invite("t1")).await);
        }
        // They hear that there is no screen, and go on looking without calling again.
        for guest in &mut guests {
            for kind in ["hello", "status", "history", "perm", "people", "chats"] {
                assert_eq!(message(guest).await["t"], kind);
            }
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(source.1.load(Relaxed), 1);
        // A cut does not wait for the source either.
        rig.registry.end_for_terminal("t1");
        for guest in &mut guests {
            assert_ends_among_others(guest, "ended", CLOSE_NORMAL).await;
        }
        drop(let_go);
    }

    #[tokio::test]
    async fn the_last_seats_are_kept_for_those_with_an_invite() {
        let rig = rig_with(Limits { guests: 10, ..LIMITS }).await;
        rig.source.start("t1", "", 256);
        let new = NewShare { terminal_id: "t1", tab_name: "api", cli_type: "claude", guest_name: "", reach: Reach::Tunnel };
        let (share_id, token) = rig.registry.create_common(new, Some(50)).unwrap();
        let join = async |name: &str| {
            let mut client = rig.open(&share_id).await;
            let auth = json!({ "t": "auth", "v": 2, "token": token.expose(), "name": name });
            client.send(Frame::text(auth.to_string())).await.unwrap();
            client
        };
        let mut inside = Vec::new();
        for name in ["Juno", "Sora"] {
            let mut client = join(name).await;
            assert_eq!(message(&mut client).await["t"], "hello");
            inside.push(client);
        }
        assert_ends(&mut join("Late").await, "busy", CLOSE_TRY_LATER).await;
        for _ in 0..8 {
            inside.push(rig.watching(&rig.invite("t1")).await);
        }
        assert_ends(&mut rig.join(&rig.invite("t1")).await, "busy", CLOSE_TRY_LATER).await;
    }

    #[tokio::test]
    async fn a_lost_terminal_keeps_its_screen_until_the_app_finds_it_again() {
        let limits = Limits {
            rewatch_delay: Duration::from_millis(10),
            look_gap: Duration::from_millis(10),
            ..LIMITS
        };
        let rig = rig_with(limits).await;
        let output = rig.source.start("t1", "before", 256);
        let mut client = rig.watching(&rig.invite("t1")).await;
        output.send(ScreenEvent::Lost).unwrap();
        // Nobody looks, although the source would answer.
        assert!(timeout(Duration::from_millis(300), client.next()).await.is_err());
        assert_eq!(rig.source.1.load(Relaxed), 1);
        rig.registry.terminal_started("t1");
        assert_eq!(message(&mut client).await["data"], "before");

        // Found again before the guest has heard that it was lost: that start still counts.
        rig.registry.terminal_started("t1");
        tokio::time::sleep(Duration::from_millis(50)).await;
        output.send(ScreenEvent::Lost).unwrap();
        assert_eq!(message(&mut client).await["data"], "before");
        assert_eq!(rig.source.1.load(Relaxed), 3);
    }

    #[tokio::test]
    async fn reported_starts_do_not_make_a_guest_look_more_than_once_a_second() {
        let rig = rig_with(Limits { look_gap: Duration::from_millis(300), ..LIMITS }).await;
        rig.source.start("t1", "", 256);
        let mut client = rig.watching(&rig.invite("t1")).await;
        let started = Instant::now();
        while started.elapsed() < Duration::from_millis(1_000) {
            rig.source.stop("t1");
            rig.source.start("t1", "", 256);
            rig.registry.terminal_started("t1");
            let _ = timeout(Duration::from_millis(10), client.next()).await;
        }
        let looks = rig.source.1.load(Relaxed);
        assert!((3..=5).contains(&looks), "{looks} looks");
        assert_eq!(LIMITS.look_gap, Duration::from_secs(1));
    }

    #[tokio::test]
    async fn waiting_output_is_limited_in_bytes() {
        // The PTY tap: 1024 events of 64 KB, 64 MB in all. And the opposite, events of one byte.
        for (size, limit) in [(64 * 1024, 63), (1, MAX_BACKLOG_BYTES / 65)] {
            let (events, _keep) = broadcast::channel(1024);
            let mut feed = Feed::new(events.subscribe());
            let text: Arc<str> = "x".repeat(size).into();
            let mut sent = 0;
            while !feed.lagged {
                events.send(ScreenEvent::Output(text.clone())).unwrap();
                sent += 1;
                feed.receive().await;
                assert!(feed.bytes <= MAX_BACKLOG_BYTES);
            }
            assert_eq!(sent, limit + 1);
            assert!(feed.backlog.is_empty() && feed.backlog.capacity() == 0);
            assert!(matches!(feed.next().await, FeedStep::Lagged));
        }
    }

    #[tokio::test]
    async fn a_second_restart_after_a_quiet_while_is_followed_too() {
        let limits = Limits {
            rewatch_delay: Duration::from_millis(20),
            rewatch_for: Duration::from_millis(50),
            settled_after: Duration::from_millis(100),
            look_gap: Duration::ZERO,
            ..LIMITS
        };
        let rig = rig_with(limits).await;
        rig.source.start("t1", "0", 256);
        let mut client = rig.watching(&rig.invite("t1")).await;
        for round in 1..=4 {
            rig.source.stop("t1");
            // All its output is in the snapshot; nothing comes after it.
            rig.source.start("t1", &round.to_string(), 256);
            assert_eq!(message(&mut client).await["data"], round.to_string());
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    #[tokio::test]
    async fn a_late_restart_is_followed_once_the_app_says_so() {
        let limits = Limits {
            rewatch_delay: Duration::from_millis(10),
            rewatch_for: Duration::from_millis(50),
            look_gap: Duration::ZERO,
            ..LIMITS
        };
        let rig = rig_with(limits).await;
        rig.source.start("t1", "old", 256);
        let mut client = rig.watching(&rig.invite("t1")).await;
        // While it is there, this changes nothing.
        assert!(rig.registry.terminal_started("t1"));
        assert!(!rig.registry.terminal_started("t2"));
        rig.source.stop("t1");
        tokio::time::sleep(Duration::from_millis(200)).await;
        rig.source.start("t1", "new", 256);
        assert!(timeout(Duration::from_millis(200), client.next()).await.is_err());
        rig.registry.terminal_started("t1");
        assert_eq!(message(&mut client).await["data"], "new");

        // A terminal that keeps dying at once is given up on, until the app says otherwise.
        let mut snapshots = 0;
        loop {
            rig.source.stop("t1");
            rig.source.start("t1", "again", 256);
            match timeout(Duration::from_millis(200), client.next()).await {
                Ok(_) => snapshots += 1,
                Err(_) => break,
            }
            assert!(snapshots < 10, "followed forever");
        }
        rig.registry.terminal_started("t1");
        assert_eq!(message(&mut client).await["data"], "again");
    }

    #[tokio::test]
    async fn without_a_terminal_a_guest_gets_everything_but_a_snapshot() {
        let limits = Limits { rewatch_for: Duration::ZERO, ..LIMITS };
        let rig = rig_with(limits).await;
        let mut client = rig.join(&rig.invite("t1")).await;
        for kind in ["hello", "status", "history", "perm", "people", "chats"] {
            assert_eq!(message(&mut client).await["t"], kind);
        }
        rig.source.start("t1", "here now", 256);
        rig.registry.terminal_started("t1");
        assert_eq!(message(&mut client).await["data"], "here now");
    }

    #[tokio::test]
    async fn a_guest_cancels_and_sends_a_waiting_request_and_gets_the_line_after_the_history() {
        async fn result(client: &mut Client) -> Value {
            loop {
                let message = message(client).await;
                if message["t"] == "result" {
                    return message;
                }
            }
        }
        let mut rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        rig.registry.allow_requests(&invite.share_id, true).unwrap();
        let mut client = rig.watching(&invite).await;
        client.send(Frame::text(r#"{"t":"request","id":"c1","text":"run it"}"#)).await.unwrap();
        let id = loop {
            if let ShareEvent::Request(request) = rig.event().await {
                break request.request_id;
            }
        };
        assert!(rig.registry.answer_request(&id, None));
        assert_eq!(result(&mut client).await, json!({ "t": "result", "id": "c1", "ok": true, "ref": id }));

        let refused = json!({ "t": "result", "id": id, "ok": false, "reason": "notNow" });
        let done = json!({ "t": "result", "id": id, "ok": true, "ref": id });
        for (word, kind, answer, told) in [
            ("send", OrderKind::Send, Some(super::super::RefusedReason::NotNow), refused),
            ("cancel", OrderKind::Cancel, None, done),
        ] {
            client.send(Frame::text(json!({ "t": word, "ref": id }).to_string())).await.unwrap();
            let order = loop {
                if let ShareEvent::Order(order) = rig.event().await {
                    break order;
                }
            };
            assert_eq!((order.what, &order.request_id, order.terminal_id.as_str()), (kind, &id, "t1"), "{word}");
            assert!(rig.registry.answer_order(&order.order_id, answer));
            assert_eq!(result(&mut client).await, told, "{word}");
        }
        drop(client);

        // Like all else that no page of ours sends: it ends the connection, and the app hears nothing.
        for bad in [json!({ "t": "cancel", "ref": "a b" }), json!({ "t": "send", "ref": "" }), json!({ "t": "cancel", "ref": 7 })] {
            let mut client = rig.watching(&invite).await;
            client.send(Frame::text(bad.to_string())).await.unwrap();
            assert_eq!(rest(&mut client).await, (vec![], Some(CLOSE_POLICY)), "{bad}");
        }
        while let Ok(event) = rig.events.try_recv() {
            assert!(!matches!(event, ShareEvent::Order(_)), "{event:?}");
        }

        let head = Some(super::super::QueueHead { reference: id.clone(), author_can_send: true });
        assert!(rig.registry.publish_queue("t1", super::super::Queue { ids: vec![id.clone(), "rq2".into()], head }));
        // `watching` reads the history, and all else that comes first.
        let mut client = rig.watching(&invite).await;
        let line = json!({ "t": "queue", "ids": [id, "rq2"], "head": { "ref": id, "authorCanSend": true } });
        assert_eq!(message(&mut client).await, line);
    }

    #[tokio::test]
    async fn nothing_the_server_sends_contains_the_token() {
        let rig = rig().await;
        rig.source.start("t1", "", 256);
        let invite = rig.invite("t1");
        let token = invite.token.expose();
        let mut client = rig.join(&invite).await;
        for _ in 0..7 {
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
