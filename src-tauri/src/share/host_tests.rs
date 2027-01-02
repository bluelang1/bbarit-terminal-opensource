//! The whole of it on loopback: real terminals of the in-app backend, the real server on a free
//! port, a WebSocket client, a store in memory, and a shell script in the place of cloudflared.

use super::super::foreground::TabShells;
use super::super::network::NetworkKind;
use super::super::server::SHARE_PORT;
use super::super::source::PtyScreens;
use super::super::tls::tests::{encrypted_to, own_files, write_pair};
use super::*;
use crate::pty_backend::{InProcessBackend, PtyBackend as _, SpawnRequest};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::WebSocketStream;

const PATIENCE: Duration = Duration::from_secs(10);

#[derive(Default)]
struct Memory {
    text: Mutex<Option<String>>,
    broken: AtomicBool,
    saves: AtomicUsize,
}

impl Store for Memory {
    fn load(&self) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async { Ok(locked(&self.text).clone()) })
    }
    fn save(&self, text: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.saves.fetch_add(1, SeqCst);
            if self.broken.load(SeqCst) {
                return Err("disk full".into());
            }
            *locked(&self.text) = Some(text);
            Ok(())
        })
    }
}

/// Says that a program runs in every tab, until told otherwise.
#[derive(Default)]
struct Front {
    /// The answers to come for "t1"; the last one stays.
    says: Mutex<Vec<Option<bool>>>,
    looks: AtomicUsize,
    /// Once set, the terminals themselves are asked.
    real: std::sync::OnceLock<TabShells>,
    /// A look at "t1" panics, or does not return.
    panics: AtomicBool,
    stuck: AtomicBool,
    /// Every other tab shows its shell.
    others_shell: AtomicBool,
    /// Like Windows.
    never_tells: AtomicBool,
    /// How often another program took the place of the one in front of "t1".
    programs: AtomicUsize,
    /// The connection to every terminal is lost.
    lost: AtomicBool,
}

impl Foreground for Front {
    fn can_tell(&self) -> bool {
        !self.never_tells.load(SeqCst)
    }

    fn out_of_reach(&self, id: &str) -> bool {
        self.lost.load(SeqCst) || self.real.get().is_some_and(|real| real.out_of_reach(id))
    }

    /// Takes no answer away from the looks for the shell.
    fn front_group(&self, id: &str) -> Option<i32> {
        if let Some(real) = self.real.get() {
            return real.front_group(id);
        }
        match locked(&self.says).first() {
            _ if self.never_tells.load(SeqCst) || self.lost.load(SeqCst) => None,
            Some(None) => None,
            Some(Some(true)) => Some(1),
            _ => Some(100 + self.programs.load(SeqCst) as i32),
        }
    }

    fn shell_in_foreground(&self, id: &str) -> Option<bool> {
        self.looks.fetch_add(1, SeqCst);
        if let Some(real) = self.real.get() {
            return real.shell_in_foreground(id);
        }
        while id == "t1" && self.stuck.load(SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(id != "t1" || !self.panics.load(SeqCst), "made-up panic of a look");
        let mut says = locked(&self.says);
        match says.len() {
            _ if id != "t1" => Some(self.others_shell.load(SeqCst)),
            0 => Some(false),
            1 => says[0],
            _ => says.remove(0),
        }
    }
}

impl Front {
    fn say(&self, answers: &[Option<bool>]) {
        *locked(&self.says) = answers.to_vec();
    }
}

const LOOK_EVERY: Duration = Duration::from_millis(20);

struct Rig {
    front: Arc<Front>,
    host: Arc<ShareHost>,
    terminals: Arc<InProcessBackend>,
    store: Arc<Memory>,
    /// Every state and notice the app was told, as the UI gets it.
    told: Arc<Mutex<Vec<Value>>>,
    network: Arc<Network>,
    dir: PathBuf,
}

const VPN: Ipv4Addr = Ipv4Addr::new(100, 64, 0, 7);
const LAN: Ipv4Addr = Ipv4Addr::new(10, 0, 0, 8);
const PUBLIC_IP: Ipv4Addr = Ipv4Addr::new(8, 8, 8, 8);

/// The private addresses of this computer. A free loopback port stands in for each.
struct Network {
    /// The last one should never be in there, and must not count.
    addresses: Mutex<Vec<Ipv4Addr>>,
    port: Mutex<Port>,
    lookups: AtomicUsize,
    /// A lookup of the addresses does not return.
    stuck: AtomicBool,
}

#[derive(Clone, Copy)]
enum Port {
    Free,
    Taken,
    /// Taken, and the addresses are gone afterwards.
    Vanishes,
    /// Neither free nor taken for a long time.
    Hangs,
}

impl Default for Network {
    fn default() -> Self {
        Self {
            addresses: Mutex::new(vec![VPN, LAN, PUBLIC_IP]),
            port: Mutex::new(Port::Free),
            lookups: AtomicUsize::new(0),
            stuck: AtomicBool::new(false),
        }
    }
}

impl Network {
    fn list(&self) -> Vec<PrivateAddress> {
        self.lookups.fetch_add(1, SeqCst);
        while self.stuck.load(SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let kind = NetworkKind::Vpn;
        locked(&self.addresses).iter().map(|a| PrivateAddress { address: *a, interface: "utun4".into(), kind }).collect()
    }

    async fn bind(self: Arc<Self>) -> Option<TcpListener> {
        let port = *locked(&self.port);
        match port {
            Port::Free => TcpListener::bind("127.0.0.1:0").await.ok(),
            Port::Taken => None,
            Port::Vanishes => {
                locked(&self.addresses).clear();
                None
            }
            Port::Hangs => std::future::pending().await,
        }
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.host.close();
        // The runtime waits for every look.
        self.front.stuck.store(false, SeqCst);
        self.network.stuck.store(false, SeqCst);
        for terminal in self.terminals.list() {
            let _ = self.terminals.close(&terminal.id);
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// `cloudflared` as a shell script; `None` when it is not installed.
fn rig_with(store: Arc<Memory>, cloudflared: Option<&str>) -> Rig {
    let dir = std::env::temp_dir().join(format!("bbarit-share-host-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let program = cloudflared.map(|script| {
        let file = dir.join("cloudflared");
        std::fs::write(&file, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file
    });
    let terminals = Arc::new(InProcessBackend::default());
    let (exists, told) = (terminals.clone(), Arc::new(Mutex::new(Vec::new())));
    let telling = told.clone();
    let front = Arc::<Front>::default();
    let network = Arc::<Network>::default();
    let (binding, listing) = (network.clone(), network.clone());
    let host = ShareHost::new(
        Registry::new(),
        Parts {
            foreground: front.clone(),
            look_every: LOOK_EVERY,
            source: Arc::new(PtyScreens(terminals.clone())),
            terminal_exists: Arc::new(move |id| exists.pid(id).is_ok()),
            page: Arc::new(|| GuestPage::load(|name| Some(name.as_bytes().to_vec()))),
            store: store.clone(),
            save_retry: Duration::from_millis(100),
            launcher: Launcher::with(dir.clone(), Arc::new(move |_| program.clone()), PATIENCE),
            bind: Arc::new(|| Box::pin(async { TcpListener::bind("127.0.0.1:0").await.ok() })),
            bind_private: Arc::new(move |_| Box::pin(binding.clone().bind())),
            private_addresses: Arc::new(move || listing.list()),
            certificates: Certificates::with(dir.join("tls"), Arc::new(time::OffsetDateTime::now_utc)),
            tell: Box::new(move |news| {
                let news = match news {
                    News::State(state) => serde_json::to_value(state),
                    News::Notice(notice) => serde_json::to_value(notice),
                    News::Request(request) => serde_json::to_value(request),
                    News::Withdrawn(gone) => serde_json::to_value(gone),
                    News::Order(order) => serde_json::to_value(order),
                    News::Typing(typing) => serde_json::to_value(typing),
                    News::Chat(chat) => serde_json::to_value(chat),
                    News::Nudge(nudge) => serde_json::to_value(nudge),
                };
                locked(&telling).push(news.unwrap());
            }),
        },
    );
    tokio::spawn(host.clone().work());
    Rig { front, host, terminals, store, told, network, dir }
}

fn rig() -> Rig {
    rig_with(Arc::default(), None)
}

fn reach(tunnel: bool) -> Reach {
    if tunnel { Reach::Tunnel } else { Reach::Local }
}

fn guest(terminal_id: &str, tunnel: bool) -> NewGuest {
    NewGuest {
        terminal_id: terminal_id.into(),
        tab_name: "api".into(),
        cli_type: "claude".into(),
        guest_name: "Mina".into(),
        reach: reach(tunnel),
        only_into: None,
    }
}

fn again(share_id: &str, tunnel: bool) -> Resume {
    Resume { share_id: share_id.into(), tab_name: "api".into(), cli_type: "claude".into(), reach: reach(tunnel) }
}

/// The loopback port that stands in for the private address of this link.
fn door(link: &str) -> u16 {
    origin(link).rsplit(':').next().unwrap().parse().unwrap()
}

fn door_origin(link: &str) -> String {
    format!("http://127.0.0.1:{}", door(link))
}

impl Rig {
    fn terminal(&self, id: &str, script: &str) {
        let mut cmd = portable_pty::CommandBuilder::new("/bin/sh");
        cmd.args(["-c", script]);
        let scope_token = "share-host-test".into();
        let request = SpawnRequest { terminal_id: id.into(), cmd, rows: 24, cols: 80, scope_token, replace: false };
        self.terminals.spawn(request).unwrap();
    }

    async fn invite(&self, terminal_id: &str, tunnel: bool) -> Result<Invitation, ShareError> {
        self.host.invite(guest(terminal_id, tunnel)).await
    }

    async fn resume(&self, share_id: &str, tunnel: bool) -> Result<Resumed, ShareError> {
        self.host.resume(again(share_id, tunnel)).await
    }

    async fn invite_private(&self, terminal_id: &str, address: Ipv4Addr) -> Result<Invitation, ShareError> {
        let reach = Reach::Private(address, PrivateTls::Off);
        self.host.invite(NewGuest { reach, ..guest(terminal_id, false) }).await
    }

    async fn resume_private(&self, share_id: &str, address: Ipv4Addr) -> Result<Resumed, ShareError> {
        let reach = Reach::Private(address, PrivateTls::Off);
        self.host.resume(Resume { reach, ..again(share_id, false) }).await
    }

    async fn invite_https(&self, terminal_id: &str, address: Ipv4Addr) -> Result<Invitation, ShareError> {
        let reach = Reach::Private(address, PrivateTls::SelfMade);
        self.host.invite(NewGuest { reach, ..guest(terminal_id, false) }).await
    }

    async fn resume_https(&self, share_id: &str, address: Ipv4Addr) -> Result<Resumed, ShareError> {
        let reach = Reach::Private(address, PrivateTls::SelfMade);
        self.host.resume(Resume { reach, ..again(share_id, false) }).await
    }

    /// As a guest who trusts the app's certificate for this address, and no other.
    async fn encrypted(&self, address: Ipv4Addr, port: u16) -> std::io::Result<Encrypted> {
        let cert = std::fs::read(self.dir.join(format!("tls/{address}.der"))).unwrap().into();
        encrypted_to(rustls::pki_types::ServerName::IpAddress(std::net::IpAddr::V4(address).into()), cert, port).await
    }

    async fn resume_custom(&self, share_id: &str) -> Result<Resumed, ShareError> {
        let reach = Reach::Private(VPN, PrivateTls::Custom);
        self.host.resume(Resume { reach, ..again(share_id, false) }).await
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn another_tab_never_gets_a_certificate_that_is_not_the_saved_one() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.terminal("t2", PRINTS);
    let files = own_files(&rig.dir, "share.example.test");
    let other = CustomTls { host_name: "other.example.test".into(), ..files.clone() };
    let names = [files.host_name.as_str(), &other.host_name];
    write_pair(&files, &names, 90);
    rig.host.set_custom_tls(files.clone()).await.unwrap();
    let reach = Reach::Private(VPN, PrivateTls::Custom);
    let invite = |id| rig.host.invite(NewGuest { reach, ..guest(id, false) });
    let refused = async || invite("t2").await.err().map(|e| e.code);
    let one = invite("t1").await.unwrap();

    rig.host.set_custom_tls(other.clone()).await.unwrap();
    assert_eq!(refused().await, Some(ErrorCode::TlsEarlierInUse));
    rig.host.clear_custom_tls().await.unwrap();
    assert_eq!(refused().await, Some(ErrorCode::TlsNotSet));
    // One more guest of the share that is live sees what the first one sees.
    assert_eq!(invite("t1").await.unwrap().link, one.link);

    rig.host.set_custom_tls(files.clone()).await.unwrap();
    let two = invite("t2").await.unwrap();
    assert_eq!(origin(&two.link), origin(&one.link));
    rig.host.end(&two.share_id).await.unwrap();

    // Another key and certificate in the same files, saved again or not.
    let new = write_pair(&files, &names, 90);
    assert_eq!(refused().await, Some(ErrorCode::TlsEarlierInUse));
    rig.host.set_custom_tls(files.clone()).await.unwrap();
    assert_eq!(refused().await, Some(ErrorCode::TlsEarlierInUse));
    assert_eq!(invite("t1").await.unwrap().link, one.link);
    let good = [&files.cert_path, &files.key_path].map(|path| (path, std::fs::read(path).unwrap()));
    write_pair(&files, &names, -1);
    assert_eq!(refused().await, Some(ErrorCode::TlsExpired));
    // The files are not even looked at for the share that is live.
    assert_eq!(invite("t1").await.unwrap().link, one.link);
    assert_eq!(rig.share().state, ShareState::Live);

    for (path, bytes) in good {
        std::fs::write(path, bytes).unwrap();
    }
    rig.host.end(&one.share_id).await.unwrap();
    let port = door(&invite("t2").await.unwrap().link);
    let name = rustls::pki_types::ServerName::try_from("share.example.test").unwrap();
    assert!(encrypted_to(name, new, port).await.is_ok(), "the new certificate, once nobody uses the old one");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_certificate_of_ones_own_is_shown_under_its_name() {
    const NAME: &str = "share.example.test";
    let store = Arc::<Memory>::default();
    let rig = rig_with(store.clone(), None);
    rig.terminal("t1", PRINTS);
    rig.terminal("t2", PRINTS);
    let name = rustls::pki_types::ServerName::try_from(NAME).unwrap();
    let files = own_files(&rig.dir, NAME);
    let first = write_pair(&files, &[NAME], 90);
    let invite = |id, tls| rig.host.invite(NewGuest { reach: Reach::Private(VPN, tls), ..guest(id, false) });

    assert_eq!(invite("t1", PrivateTls::Custom).await.err().unwrap().code, ErrorCode::TlsNotSet);
    assert!(rig.host.run.lock().await.is_none() && rig.host.state().shares.is_empty());
    let wrong = CustomTls { host_name: "other.example.test".into(), ..files.clone() };
    assert_eq!(rig.host.set_custom_tls(wrong).await.unwrap_err().code, ErrorCode::TlsNameMismatch);
    assert_eq!(rig.host.custom_tls().await.unwrap(), None, "what is not fine is not kept");
    let check = rig.host.set_custom_tls(files.clone()).await.unwrap();
    assert_eq!(rig.host.check_custom_tls(files.clone()).await.unwrap(), check);
    assert_eq!(rig.host.custom_tls().await.unwrap(), Some(files.clone()));

    let one = invite("t1", PrivateTls::Custom).await.unwrap();
    let port = door(&one.link);
    let (own, base, address) = (format!("{NAME}:{port}"), format!("https://{NAME}:{port}"), format!("{VPN}:{port}"));
    assert_eq!(one.link, format!("{base}/share/{}", one.share_id));
    let share = rig.share();
    assert_eq!((share.private_tls, share.private_address, share.cert_fingerprint), (Some("custom"), Some(VPN), None));

    for (host, status) in [
        (own.as_str(), 200), (&own.to_uppercase(), 200), (&address, 403), (NAME, 403), (&format!("evil.example:{port}"), 403),
    ] {
        let stream = encrypted_to(name.clone(), first.clone(), port).await.unwrap();
        let page = page_over(stream, &format!("Host: {host}\r\n")).await;
        assert!(page.starts_with(&format!("HTTP/1.1 {status}")), "{host}: {page}");
        assert!(page.contains(&format!("connect-src 'self' wss://{own};")), "{page}");
    }
    let by_address = format!("https://{address}");
    for (host, origin, open) in
        [(&own, &base, true), (&own, &by_address, false), (&address, &by_address, false), (&address, &base, false)]
    {
        let stream = encrypted_to(name.clone(), first.clone(), port).await.unwrap();
        let socket = socket_over(stream, &one.share_id, &[("host", host), ("origin", origin)]).await;
        assert_eq!(socket.err(), (!open).then_some(403), "{host} {origin}");
    }

    for other in [PrivateTls::Off, PrivateTls::SelfMade] {
        assert_eq!(invite("t2", other).await.err().unwrap().code, ErrorCode::ReachMismatch);
    }
    let two = invite("t2", PrivateTls::Custom).await.unwrap();
    assert_eq!(origin(&two.link), base);
    rig.host.end(&two.share_id).await.unwrap();

    // Renewed: used from the next start on.
    let second = write_pair(&files, &[NAME], 60);
    assert!(encrypted_to(name.clone(), second.clone(), port).await.is_err());
    rig.host.pause(&one.share_id).await.unwrap();
    let port = door(&rig.resume_custom(&one.share_id).await.unwrap().link);
    assert!(encrypted_to(name.clone(), second, port).await.is_ok());
    assert!(encrypted_to(name.clone(), first, port).await.is_err());

    // Not fine any more: the share stays paused.
    rig.host.pause(&one.share_id).await.unwrap();
    write_pair(&files, &[NAME], -1);
    assert_eq!(rig.resume_custom(&one.share_id).await.unwrap_err().code, ErrorCode::TlsExpired);
    assert_eq!(rig.share().state, ShareState::Paused);
    assert!(rig.host.run.lock().await.is_none());

    let saved = || locked(&store.text).clone().unwrap();
    assert!(saved().contains(&files.key_path) && !saved().contains("PRIVATE KEY"));
    let later = rig_with(store.clone(), None);
    assert_eq!(later.host.custom_tls().await.unwrap(), Some(files.clone()), "it is there after a restart");
    drop(later);

    // The registry knows nothing of this, and it is still tried again.
    store.broken.store(true, SeqCst);
    rig.host.clear_custom_tls().await.unwrap();
    assert_eq!(rig.resume_custom(&one.share_id).await.unwrap_err().code, ErrorCode::TlsNotSet);
    assert!(rig.host.state().unsaved && saved().contains(NAME));
    store.broken.store(false, SeqCst);
    rig.until("saved", |r| !r.host.state().unsaved).await;
    assert!(!saved().contains(NAME) && saved().contains(&one.share_id));
}

impl Rig {
    fn share(&self) -> SharedTab {
        let mut shares = self.host.state().shares;
        assert_eq!(shares.len(), 1, "{shares:?}");
        shares.remove(0)
    }

    fn share_of(&self, terminal_id: &str) -> SharedTab {
        self.host.state().shares.into_iter().find(|s| s.terminal_id == terminal_id).unwrap()
    }

    async fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
        let done = async {
            while !done(self) {
                sleep(Duration::from_millis(10)).await;
            }
        };
        assert!(timeout(PATIENCE, done).await.is_ok(), "{what} never happened; {:?}", self.host.state());
    }

    fn told_kind(&self, kind: &str) -> bool {
        locked(&self.told).iter().any(|news| news["kind"] == kind)
    }
}

type Client = WebSocketStream<TcpStream>;
type Encrypted = tokio_rustls::client::TlsStream<TcpStream>;

/// Asks for the page; the whole answer.
async fn page_over(mut stream: impl AsyncRead + AsyncWrite + Unpin, headers: &str) -> String {
    let request = format!("GET /share/s1 HTTP/1.1\r\n{headers}\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = String::new();
    timeout(PATIENCE, stream.read_to_string(&mut answer)).await.unwrap().unwrap();
    answer
}

/// Asks for the WebSocket; the status when that is refused.
async fn socket_over(
    stream: Encrypted,
    share_id: &str,
    headers: &[(&'static str, &str)],
) -> Result<WebSocketStream<Encrypted>, u16> {
    let mut request = format!("ws://x/share/{share_id}/ws").into_client_request().unwrap();
    for (name, value) in headers {
        request.headers_mut().insert(*name, value.parse().unwrap());
    }
    match tokio_tungstenite::client_async(request, stream).await {
        Ok((client, _)) => Ok(client),
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
        Err(other) => panic!("{other}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn https_at_a_private_address_has_the_same_rules() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let invite = rig.invite_https("t1", VPN).await.unwrap();
    let port = door(&invite.link);
    let (own, base) = (format!("{VPN}:{port}"), format!("https://{VPN}:{port}"));
    assert_eq!(invite.link, format!("{base}/share/{}", invite.share_id));

    // The certificate is the one the host reads out.
    let stream = rig.encrypted(VPN, port).await.unwrap();
    let shown = stream.get_ref().1.peer_certificates().unwrap()[0].clone();
    let hash = <sha2::Sha256 as sha2::Digest>::digest(&shown);
    let print = hash.iter().map(|byte| format!("{byte:02X}")).collect::<Vec<_>>().join(":");
    let state = serde_json::to_value(rig.host.state()).unwrap();
    assert_eq!(state["shares"][0]["privateTls"], "self");
    assert_eq!(state["shares"][0]["certFingerprint"], json!(print));

    let page = page_over(stream, &format!("Host: {own}\r\n")).await;
    assert!(page.starts_with("HTTP/1.1 200") && page.ends_with("share.html"), "{page}");
    assert!(page.contains(&format!("connect-src 'self' wss://{own};")), "{page}");
    for headers in ["Host: evil.example\r\n".into(), format!("Host: 127.0.0.1:{port}\r\n"), format!("Host: {own}\r\nVia: x\r\n")] {
        let page = page_over(rig.encrypted(VPN, port).await.unwrap(), &headers).await;
        assert!(page.starts_with("HTTP/1.1 403") && !page.contains("share.html"), "{headers}: {page}");
    }

    let plain_origin = format!("http://{own}");
    for headers in [
        &[("host", own.as_str()), ("origin", plain_origin.as_str())][..],
        &[("host", &own), ("origin", "https://evil.example")],
        &[("host", &own)],
        &[("host", "evil.example"), ("origin", &base)],
        &[("host", &own), ("origin", &base), ("x-forwarded-for", "1")],
    ] {
        let stream = rig.encrypted(VPN, port).await.unwrap();
        assert_eq!(socket_over(stream, &invite.share_id, headers).await.err(), Some(403), "{headers:?}");
    }

    // Somebody who connects and says nothing does not hold up the next one.
    let _silent = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let stream = rig.encrypted(VPN, port).await.unwrap();
    let mut there = socket_over(stream, &invite.share_id, &[("host", &own), ("origin", &base)]).await.unwrap();
    let auth = json!({ "t": "auth", "v": 2, "token": invite.token });
    there.send(Frame::text(auth.to_string())).await.unwrap();
    let hello = timeout(PATIENCE, there.next()).await.unwrap().unwrap().unwrap();
    assert!(hello.to_text().unwrap().contains(r#""t":"hello""#), "{hello:?}");

    // Without HTTPS there is no answer there, and with it none for another address.
    let mut plain = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    plain.write_all(format!("GET /share/s1 HTTP/1.1\r\nHost: {own}\r\n\r\n").as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    let _ = timeout(PATIENCE, plain.read_to_end(&mut answer)).await.unwrap();
    assert!(!answer.starts_with(b"HTTP"), "{answer:?}");

    // This computer goes on without.
    let local = format!("{}/share/{}", state["linkBase"].as_str().unwrap(), invite.share_id);
    let mut here = join(&local, &invite.token).await;
    read_until(&mut here, |m| m["t"] == "hello").await;
    rig.host.end(&invite.share_id).await.unwrap();
    assert_closed(&door_origin(&invite.link)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn one_address_is_shared_with_https_or_without() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.terminal("t2", PRINTS);
    let print = |rig: &Rig| rig.share_of("t1").cert_fingerprint;
    let one = rig.invite_https("t1", VPN).await.unwrap();
    let first = print(&rig);
    assert!(first.is_some());
    // Neither the same tab nor another one, and nothing changes for those who are there.
    for id in ["t1", "t2"] {
        assert_eq!(rig.invite_private(id, VPN).await.err().unwrap().code, ErrorCode::ReachMismatch, "{id}");
    }
    assert_eq!(rig.resume_private(&one.share_id, VPN).await.unwrap_err().code, ErrorCode::ReachMismatch);
    assert_eq!(rig.share().link, Some(one.link.clone()));
    let other = rig.invite_private("t2", LAN).await.unwrap();
    assert!(other.link.starts_with("http://10.0.0.8:"));
    assert_eq!(rig.share_of("t2").private_tls, Some("off"));
    assert_eq!(rig.share_of("t2").cert_fingerprint, None);

    // A paused one may come back in any way, unless another tab is there by then.
    rig.host.pause(&one.share_id).await.unwrap();
    assert_eq!((print(&rig), rig.share_of("t1").private_tls), (None, Some("self")));
    assert_eq!(rig.resume_https(&one.share_id, LAN).await.unwrap_err().code, ErrorCode::ReachMismatch);
    assert_eq!(rig.share_of("t1").state, ShareState::Paused);
    let plain = rig.resume_private(&one.share_id, VPN).await.unwrap();
    assert!(plain.link.starts_with("http://100.64.0.7:"));
    let mut there = join_at(door(&plain.link), &plain.link, &one.token).await;
    read_until(&mut there, |m| m["t"] == "history").await;
    rig.host.pause(&one.share_id).await.unwrap();
    let again = rig.resume_https(&one.share_id, VPN).await.unwrap();
    assert!(again.link.starts_with("https://100.64.0.7:"));
    assert_eq!(print(&rig), first, "the certificate stays the same");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_certificate_nothing_opens() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    std::fs::write(rig.dir.join("tls"), "in the way").unwrap();
    assert_eq!(rig.invite_https("t1", VPN).await.err().unwrap().code, ErrorCode::TlsFailed);
    assert!(rig.host.run.lock().await.is_none() && rig.host.state().shares.is_empty());
}

/// `http://127.0.0.1:<port>` of a link.
fn origin(link: &str) -> &str {
    link.split_once("/share/").unwrap().0
}

fn port(link: &str) -> u16 {
    origin(link).strip_prefix("http://127.0.0.1:").unwrap().parse().unwrap()
}

async fn listens(origin: &str) -> bool {
    TcpStream::connect(origin.strip_prefix("http://").unwrap()).await.is_ok()
}

/// Not at once: a child some other test is just starting has a copy of the listening socket from
/// its fork to its exec (measured: up to 34 ms). Nobody accepts connections on that copy.
async fn assert_closed(origin: &str) {
    let closed = async {
        while listens(origin).await {
            sleep(Duration::from_millis(10)).await;
        }
    };
    assert!(timeout(Duration::from_secs(2), closed).await.is_ok(), "{origin} still listens");
}

async fn join(link: &str, token: &str) -> Client {
    join_at(port(link), link, token).await
}

/// The way cloudflared does it: a connection to our port that names the link's own host.
async fn join_at(port: u16, link: &str, token: &str) -> Client {
    join_with(port, link, json!({ "t": "auth", "v": 2, "token": token })).await
}

#[path = "host_talk_tests.rs"]
mod talk;

async fn join_with(port: u16, link: &str, auth: Value) -> Client {
    let address = format!("ws://{}/ws", link.split_once("://").unwrap().1);
    let mut request = address.into_client_request().unwrap();
    request.headers_mut().insert("Origin", origin(link).parse().unwrap());
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut client = tokio_tungstenite::client_async(request, tcp).await.unwrap().0;
    client.send(Frame::text(auth.to_string())).await.unwrap();
    client
}

/// Messages up to and including the first for which `last` is true.
async fn read_until(client: &mut Client, last: impl Fn(&Value) -> bool) -> Vec<Value> {
    let mut seen = Vec::new();
    loop {
        let frame = timeout(PATIENCE, client.next()).await.unwrap_or_else(|_| panic!("silence after {seen:?}"));
        match frame {
            Some(Ok(Frame::Text(text))) => {
                let message: Value = serde_json::from_str(&text).unwrap();
                let done = last(&message);
                seen.push(message);
                if done {
                    return seen;
                }
            }
            Some(Ok(Frame::Ping(_) | Frame::Pong(_))) => {}
            other => panic!("{other:?} after {seen:?}"),
        }
    }
}

async fn end_reason(client: &mut Client) -> Value {
    read_until(client, |m| m["t"] == "end").await.pop().unwrap()["reason"].take()
}

fn screen_text(messages: &[Value]) -> String {
    messages.iter().filter_map(|m| m["data"].as_str()).collect()
}

const PRINTS: &str = "printf 'before\\n'; while :; do sleep 0.1; done";

#[tokio::test(flavor = "multi_thread")]
async fn invite_watch_revoke_pause_resume_end() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.host.set_host_name("Host".into());
    let (mina, juno) = (rig.invite("t1", false).await.unwrap(), rig.invite("t1", false).await.unwrap());
    assert_eq!(mina.share_id, juno.share_id);
    assert_eq!(rig.share().link.as_deref(), Some(mina.link.as_str()));

    let mut one = join(&mina.link, &mina.token).await;
    let seen = read_until(&mut one, |m| m["data"].as_str().is_some_and(|d| d.contains("before"))).await;
    assert_eq!((&seen[0]["t"], &seen[0]["host"]), (&json!("hello"), &json!("Host")));
    assert_eq!(seen[1]["t"], "snapshot");
    assert!(screen_text(&seen).contains("before"));
    let mut two = join(&juno.link, &juno.token).await;
    read_until(&mut two, |m| m["t"] == "history").await;
    rig.until("two guests", |r| r.share().guests == 2).await;

    rig.host.revoke(&mina.invite_id).await.unwrap();
    assert_eq!(end_reason(&mut one).await, "revoked");
    assert_eq!(rig.host.revoke(&mina.invite_id).await.unwrap_err().code, ErrorCode::NotFound);

    rig.host.pause(&juno.share_id).await.unwrap();
    assert_eq!(end_reason(&mut two).await, "closing");
    assert_closed(origin(&juno.link)).await;
    let share = rig.share();
    assert_eq!((share.state, share.link), (ShareState::Paused, None));
    assert_eq!(rig.invite("t1", false).await.err().unwrap().code, ErrorCode::Paused);

    let resumed = rig.resume(&juno.share_id, false).await.unwrap();
    let mut two = join(&resumed.link, &juno.token).await;
    let seen = read_until(&mut two, |m| m["t"] == "history").await;
    assert!(screen_text(&seen).contains("before"));
    let mut one = join(&resumed.link, &mina.token).await;
    assert_eq!(end_reason(&mut one).await, "refused");

    assert!(rig.host.end_for_terminal("t1").await.unwrap());
    assert!(!rig.host.end_for_terminal("t1").await.unwrap());
    assert_eq!(end_reason(&mut two).await, "ended");
    assert_closed(origin(&resumed.link)).await;
    assert!(rig.host.state().shares.is_empty());
    for kind in ["connected", "disconnected"] {
        rig.until(kind, |r| r.told_kind(kind)).await;
    }

    // Neither the UI's view, nor what it was told, nor the store ever had a token.
    let stored = locked(&rig.store.text).clone().unwrap();
    let told = format!("{:?}{:?}{stored}", rig.host.state(), locked(&rig.told));
    for invite in [&mina, &juno] {
        assert!(!told.contains(&invite.token) && !told.contains("bbs_"));
    }
    assert!(!format!("{:?}", locked(&rig.told)).to_lowercase().contains("hash"));
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_listens_unless_something_is_live() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.terminal("t2", PRINTS);
    rig.until("loaded", |r| r.host.state().ready).await;
    let idle = rig.host.state();
    assert_eq!((idle.link_base, idle.tunnel), (None, TunnelState::Off));
    assert!(rig.host.run.lock().await.is_none());
    // Refusals start nothing either.
    assert_eq!(rig.invite("t9", false).await.err().unwrap().code, ErrorCode::TerminalGone);
    let shell = NewGuest { cli_type: "shell".into(), ..guest("t1", false) };
    assert_eq!(rig.host.invite(shell).await.err().unwrap().code, ErrorCode::Shell);
    assert_eq!(rig.invite("t1", true).await.err().unwrap().code, ErrorCode::TunnelMissing);
    assert!(rig.host.run.lock().await.is_none(), "the server goes when the tunnel did not come");
    assert_eq!(rig.host.state().tunnel, TunnelState::Off);
    assert!(rig.host.state().shares.is_empty());

    let (one, two) = (rig.invite("t1", false).await.unwrap(), rig.invite("t2", false).await.unwrap());
    let origin = origin(&one.link);
    assert!(listens(origin).await);
    rig.host.end(&one.share_id).await.unwrap();
    assert!(listens(origin).await, "the other tab is still shared");
    rig.host.pause(&two.share_id).await.unwrap();
    assert!(rig.host.run.lock().await.is_none());
    assert_closed(origin).await;
    // Production uses the fixed port; no test may ever open it.
    assert!(!origin.ends_with(&SHARE_PORT.to_string()));
}

/// No cloudflared is installed here: whatever asked for a tunnel would fail.
#[tokio::test(flavor = "multi_thread")]
async fn a_private_address_is_open_while_a_live_share_uses_it() {
    let rig = rig();
    for id in ["t1", "t2", "t3"] {
        rig.terminal(id, PRINTS);
    }
    let one = rig.invite_private("t1", VPN).await.unwrap();
    assert_eq!(one.link, format!("http://{VPN}:{}/share/{}", door(&one.link), one.share_id));
    let state = serde_json::to_value(rig.host.state()).unwrap();
    let share = &state["shares"][0];
    assert_eq!((&share["reach"], &share["privateAddress"]), (&json!("private"), &json!("100.64.0.7")));
    assert_eq!((&share["localOnly"], &share["link"], &state["tunnel"]), (&json!(false), &json!(one.link), &json!("off")));
    let mut there = join_at(door(&one.link), &one.link, &one.token).await;
    read_until(&mut there, |m| m["t"] == "history").await;

    let two = rig.invite_private("t2", VPN).await.unwrap();
    assert_eq!(origin(&two.link), origin(&one.link), "one listener for both");
    let other = rig.invite_private("t3", LAN).await.unwrap();
    assert!(other.link.starts_with("http://10.0.0.8:") && door(&other.link) != door(&one.link));

    rig.host.pause(&one.share_id).await.unwrap();
    assert_eq!(end_reason(&mut there).await, "closing");
    let share = rig.share_of("t1");
    assert_eq!((share.reach, share.private_address, share.link), ("private", Some(VPN), None));
    assert!(listens(&door_origin(&two.link)).await, "the other tab still uses it");
    rig.host.end(&two.share_id).await.unwrap();
    assert_closed(&door_origin(&two.link)).await;
    assert!(listens(&door_origin(&other.link)).await);

    // Resumed at another address. While it is live it keeps that one, and its guests.
    let resumed = rig.resume_private(&one.share_id, LAN).await.unwrap();
    assert_eq!(origin(&resumed.link), origin(&other.link));
    let mut there = join_at(door(&resumed.link), &resumed.link, &one.token).await;
    read_until(&mut there, |m| m["t"] == "history").await;
    for reach in [Reach::Private(VPN, PrivateTls::Off), Reach::Tunnel, Reach::Local] {
        let error = rig.host.resume(Resume { reach, ..again(&one.share_id, false) }).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::ReachMismatch, "{reach:?}");
    }
    assert_eq!(rig.resume_private(&one.share_id, LAN).await.unwrap(), resumed);
    let share = rig.share_of("t1");
    assert_eq!((share.guests, share.link.as_ref()), (1, Some(&resumed.link)));
    rig.host.pause(&one.share_id).await.unwrap();
    assert_eq!(end_reason(&mut there).await, "closing");
    let moved = rig.resume_private(&one.share_id, VPN).await.unwrap();
    assert!(listens(&door_origin(&moved.link)).await && listens(&door_origin(&other.link)).await);
    rig.host.pause(&one.share_id).await.unwrap();
    let local = rig.resume(&one.share_id, false).await.unwrap();
    assert_closed(&door_origin(&moved.link)).await;
    assert!(rig.share_of("t1").local_only && listens(origin(&local.link)).await);

    rig.host.end(&other.share_id).await.unwrap();
    assert_closed(&door_origin(&other.link)).await;
    rig.host.end(&one.share_id).await.unwrap();
    assert!(rig.host.run.lock().await.is_none());
    assert_closed(origin(&local.link)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_private_share_needs_an_address_this_computer_has() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let refused = |result: Result<Invitation, ShareError>| serde_json::to_value(result.err().unwrap().code).unwrap();
    for address in [PUBLIC_IP, Ipv4Addr::UNSPECIFIED, Ipv4Addr::LOCALHOST, Ipv4Addr::new(10, 0, 0, 9)] {
        assert_eq!(refused(rig.invite_private("t1", address).await), "privateAddressMissing", "{address}");
    }
    for (port, code) in [(Port::Taken, "portBusy"), (Port::Vanishes, "privateAddressMissing")] {
        *locked(&rig.network.port) = port;
        assert_eq!(refused(rig.invite_private("t1", VPN).await), code);
        assert!(rig.host.run.lock().await.is_none() && rig.host.state().shares.is_empty());
    }

    *locked(&rig.network.addresses) = vec![VPN, LAN];
    *locked(&rig.network.port) = Port::Free;
    let invite = rig.invite_private("t1", VPN).await.unwrap();
    // One more invite may not take the link away from those who have one.
    assert_eq!(refused(rig.invite_private("t1", LAN).await), "reachMismatch");
    assert_eq!(refused(rig.invite("t1", true).await), "reachMismatch");
    assert_eq!(rig.invite("t1", false).await.unwrap().link, invite.link);
    assert_eq!(rig.share().invites.len(), 2);

    rig.host.pause(&invite.share_id).await.unwrap();
    *locked(&rig.network.addresses) = vec![LAN];
    let error = rig.resume_private(&invite.share_id, VPN).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::PrivateAddressMissing);
    let share = rig.share();
    assert_eq!((share.state, share.private_address), (ShareState::Paused, Some(VPN)));
    assert!(rig.host.run.lock().await.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_share_is_paused_when_its_private_address_is_gone() {
    let rig = rig();
    for id in ["t1", "t2", "t3"] {
        rig.terminal(id, PRINTS);
    }
    let gone = rig.invite_private("t1", VPN).await.unwrap();
    let (kept, local) = (rig.invite_private("t2", LAN).await.unwrap(), rig.invite("t3", false).await.unwrap());
    let mut there = join_at(door(&gone.link), &gone.link, &gone.token).await;
    read_until(&mut there, |m| m["t"] == "history").await;
    sleep(LOOK_EVERY * 5).await;
    assert_eq!(rig.share_of("t1").state, ShareState::Live, "the address is there");

    *locked(&rig.network.addresses) = vec![LAN];
    assert_eq!(end_reason(&mut there).await, "closing");
    assert_closed(&door_origin(&gone.link)).await;
    let share = serde_json::to_value(rig.share_of("t1")).unwrap();
    assert_eq!((&share["state"], &share["pausedBy"]), (&json!("paused"), &json!("addressGone")));
    rig.until("the notice", |r| r.told_kind("paused")).await;
    let told: Vec<_> = locked(&rig.told).iter().filter(|news| news["kind"] == "paused").cloned().collect();
    let tab = json!({ "terminalId": "t1", "shareId": gone.share_id, "tabName": "api" });
    assert_eq!(told, [json!({ "kind": "paused", "tab": tab, "reason": "addressGone" })]);

    // The others go on, and the address alone brings nothing back.
    *locked(&rig.network.addresses) = vec![VPN, LAN];
    sleep(LOOK_EVERY * 5).await;
    assert_eq!(rig.share_of("t1").state, ShareState::Paused);
    assert!(listens(&door_origin(&kept.link)).await && listens(origin(&local.link)).await);
    assert_eq!((rig.share_of("t2").state, rig.share_of("t3").state), (ShareState::Live, ShareState::Live));
    let resumed = rig.resume_private(&gone.share_id, VPN).await.unwrap();
    assert!(listens(&door_origin(&resumed.link)).await);
}

/// Neither its address, nor its agent, nor another reason to pause changes anything.
#[tokio::test(flavor = "multi_thread")]
async fn a_share_the_host_paused_stays_so_until_the_host_resumes_it() {
    let rig = rig();
    for id in ["t1", "t2"] {
        rig.terminal(id, PRINTS);
    }
    let invite = rig.invite_private("t1", VPN).await.unwrap();
    // Keeps the watch over agents and addresses going.
    let other = rig.invite_private("t2", LAN).await.unwrap();
    let mut there = join_at(door(&invite.link), &invite.link, &invite.token).await;
    read_until(&mut there, |m| m["t"] == "history").await;

    rig.host.pause(&invite.share_id).await.unwrap();
    assert_eq!(end_reason(&mut there).await, "closing");
    assert_closed(&door_origin(&invite.link)).await;
    let by_host = |when: &str| {
        let share = serde_json::to_value(rig.share_of("t1")).unwrap();
        assert_eq!((&share["state"], &share["pausedBy"]), (&json!("paused"), &json!("host")), "{when}");
    };
    by_host("at once");
    for (addresses, shell) in [(vec![LAN], true), (vec![VPN, LAN], false)] {
        *locked(&rig.network.addresses) = addresses;
        rig.front.say(&[Some(shell)]);
        let lookups = rig.network.lookups.load(SeqCst);
        rig.until("more lookups", |r| r.network.lookups.load(SeqCst) > lookups + 3).await;
        by_host("after the watch");
    }
    // A window that sees the agent quit now.
    rig.host.pause_by(&invite.share_id, PausedBy::AgentQuit).await.unwrap();
    by_host("after a window");
    assert!(!rig.told_kind("paused"), "the host knows that already");
    assert_eq!(rig.share_of("t2").state, ShareState::Live);
    assert!(listens(&door_origin(&other.link)).await);

    let resumed = rig.resume_private(&invite.share_id, VPN).await.unwrap();
    assert_eq!(rig.share_of("t1").paused_by, None);
    let mut back = join_at(door(&resumed.link), &resumed.link, &invite.token).await;
    read_until(&mut back, |m| m["t"] == "history").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lookup_of_the_addresses_that_hangs_holds_nothing_up() {
    let rig = rig();
    for id in ["t1", "t2", "t3"] {
        rig.terminal(id, PRINTS);
    }
    let private = rig.invite_private("t2", VPN).await.unwrap();
    rig.invite("t1", false).await.unwrap();

    // One without an answer pauses nothing.
    let before = rig.network.lookups.load(SeqCst);
    rig.network.stuck.store(true, SeqCst);
    // The one that was under way may have been counted already, so one of these is a whole one.
    rig.until("a second lookup that hangs", |r| r.network.lookups.load(SeqCst) >= before + 2).await;
    rig.network.stuck.store(false, SeqCst);
    sleep(LOOK_EVERY * 5).await;
    assert_eq!(rig.share_of("t2").state, ShareState::Live);

    // An agent that quits is still caught, and before the private share is given up.
    rig.front.say(&[Some(true)]);
    rig.network.stuck.store(true, SeqCst);
    rig.until("the pause of the other tab", |r| r.share_of("t1").state == ShareState::Paused).await;
    assert_eq!(rig.share_of("t1").paused_by, Some(PausedBy::AgentQuit));
    assert_eq!(rig.share_of("t2").state, ShareState::Live);
    rig.until("the pause of the private share", |r| r.share_of("t2").state == ShareState::Paused).await;
    assert_eq!(rig.share_of("t2").paused_by, Some(PausedBy::AddressGone));

    // Nothing starts at an address nobody can confirm, and the answer comes soon.
    let soon = Duration::from_secs(3);
    let resumed = timeout(soon, rig.resume_private(&private.share_id, VPN)).await.expect("resume hangs");
    assert_eq!(resumed.unwrap_err().code, ErrorCode::PrivateAddressMissing);
    let invited = timeout(soon, rig.invite_private("t3", VPN)).await.expect("invite hangs");
    assert_eq!(invited.err().unwrap().code, ErrorCode::PrivateAddressMissing);

    rig.network.stuck.store(false, SeqCst);
    rig.resume_private(&private.share_id, VPN).await.unwrap();
}

/// The share a start makes is not in the registry yet when somebody else tidies up.
#[tokio::test(flavor = "multi_thread")]
async fn a_private_address_stays_open_for_the_share_that_is_starting_there() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let invite = rig.invite_private("t1", VPN).await.unwrap();
    // As if a start were under way, which found the address open.
    let _run = rig.host.run.lock().await;
    locked(&rig.host.shown).opening = Some(VPN);
    assert!(rig.host.registry.pause(&invite.share_id));
    rig.host.close_unused();
    sleep(Duration::from_millis(100)).await;
    assert!(listens(&door_origin(&invite.link)).await);
    locked(&rig.host.shown).opening = None;
    rig.host.close_unused();
    assert_closed(&door_origin(&invite.link)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_closed_tab_or_app_does_not_wait_for_a_private_address() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    *locked(&rig.network.port) = Port::Hangs;
    let (host, new) = (rig.host.clone(), NewGuest { reach: Reach::Private(VPN, PrivateTls::Off), ..guest("t1", false) });
    let inviting = tokio::spawn(async move { host.invite(new).await });
    rig.until("the server", |r| r.host.state().link_base.is_some()).await;
    assert!(!rig.host.end_for_terminal("t1").await.unwrap());
    let result = timeout(Duration::from_secs(2), inviting).await.expect("it still waits").unwrap();
    assert_eq!(result.err().unwrap().code, ErrorCode::Cancelled);
    assert!(rig.host.run.lock().await.is_none());

    // The app's exit frees the address without waiting, and nothing opens it again.
    *locked(&rig.network.port) = Port::Free;
    let invite = rig.invite_private("t1", VPN).await.unwrap();
    rig.host.close();
    assert_closed(&door_origin(&invite.link)).await;
    rig.terminal("t2", PRINTS);
    assert_eq!(rig.invite_private("t2", LAN).await.err().unwrap().code, ErrorCode::Closing);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_private_share_keeps_its_address_over_a_restart() {
    let store = Arc::<Memory>::default();
    let invite = {
        let rig = rig_with(store.clone(), None);
        rig.terminal("t1", PRINTS);
        rig.invite_private("t1", VPN).await.unwrap()
    };
    // Written by a task of its own.
    let written = async {
        while !locked(&store.text).as_ref().is_some_and(|text| text.contains(&invite.share_id)) {
            sleep(Duration::from_millis(10)).await;
        }
    };
    timeout(PATIENCE, written).await.expect("never saved");
    let rig = rig_with(store, None);
    rig.terminal("t1", PRINTS);
    rig.until("loaded", |r| r.host.state().ready).await;
    let share = rig.share();
    assert_eq!((share.state, share.reach, share.private_address), (ShareState::Paused, "private", Some(VPN)));
    assert!(rig.host.run.lock().await.is_none(), "nothing listens until the host resumes");
    let resumed = rig.resume_private(&invite.share_id, VPN).await.unwrap();
    let mut there = join_at(door(&resumed.link), &resumed.link, &invite.token).await;
    read_until(&mut there, |m| m["t"] == "history").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pause_by_the_host_is_still_one_after_a_restart() {
    let store = Arc::<Memory>::default();
    let saved = |needle: String| {
        let store = store.clone();
        async move {
            let written = async {
                while !locked(&store.text).as_ref().is_some_and(|text| text.contains(&needle)) {
                    sleep(Duration::from_millis(10)).await;
                }
            };
            timeout(PATIENCE, written).await.expect("never saved");
        }
    };
    let ids = {
        let rig = rig_with(store.clone(), None);
        let mut ids = Vec::new();
        for id in ["t1", "t2", "t3"] {
            rig.terminal(id, PRINTS);
            ids.push(rig.invite(id, false).await.unwrap().share_id);
        }
        // t1 by the host, t2 not by the host, t3 by the host and then resumed.
        rig.host.pause(&ids[2]).await.unwrap();
        rig.resume(&ids[2], false).await.unwrap();
        rig.host.pause_by(&ids[1], PausedBy::AgentQuit).await.unwrap();
        rig.host.pause(&ids[0]).await.unwrap();
        ids
    };
    saved(format!("\"hostPaused\":[\"{}\"]", ids[0])).await;

    let rig = rig_with(store.clone(), None);
    rig.terminal("t1", PRINTS);
    rig.until("loaded", |r| r.host.state().ready).await;
    let why = |id| (rig.share_of(id).state, rig.share_of(id).paused_by);
    assert_eq!(why("t1"), (ShareState::Paused, Some(PausedBy::Host)));
    for id in ["t2", "t3"] {
        assert_eq!(why(id), (ShareState::Paused, Some(PausedBy::Restart)), "{id}");
    }
    // Forgotten once it is live again.
    rig.resume(&ids[0], false).await.unwrap();
    assert_eq!(why("t1"), (ShareState::Live, None));
    assert!(rig.host.save().await);
    assert!(!locked(&store.text).as_ref().unwrap().contains("hostPaused"));
}

/// What the docs say about a renewal: one tab that is still live keeps the certificate from before.
#[tokio::test(flavor = "multi_thread")]
async fn a_renewed_certificate_is_shown_once_every_tab_at_the_address_was_paused() {
    let rig = rig();
    let files = own_files(&rig.dir, "share.example.test");
    let other = CustomTls { host_name: "other.example.test".into(), ..files.clone() };
    let names = [files.host_name.as_str(), &other.host_name];
    let old = write_pair(&files, &names, 60);
    rig.host.set_custom_tls(files.clone()).await.unwrap();
    let mut invites = Vec::new();
    for id in ["t1", "t2"] {
        rig.terminal(id, PRINTS);
        let reach = Reach::Private(VPN, PrivateTls::Custom);
        invites.push(rig.host.invite(NewGuest { reach, ..guest(id, false) }).await.unwrap());
    }
    let ids = [&invites[0].share_id, &invites[1].share_id];
    let name = |name: &str| rustls::pki_types::ServerName::try_from(name.to_string()).unwrap();
    let shown = async |link: &str, host: &str, cert: &rustls::pki_types::CertificateDer<'static>| {
        encrypted_to(name(host), cert.clone(), door(link)).await.is_ok()
    };

    let new = write_pair(&files, &names, 90);
    rig.host.pause(ids[0]).await.unwrap();
    assert_eq!(rig.resume_custom(ids[0]).await.unwrap_err().code, ErrorCode::TlsEarlierInUse);
    let live = rig.share_of("t2").link.unwrap();
    assert!(shown(&live, "share.example.test", &old).await && !shown(&live, "share.example.test", &new).await);
    assert_eq!(rig.share_of("t1").paused_by, Some(PausedBy::Host));

    rig.host.pause(ids[1]).await.unwrap();
    for (id, tab) in [(ids[0], "t1"), (ids[1], "t2")] {
        let link = rig.resume_custom(id).await.unwrap().link;
        assert!(shown(&link, "share.example.test", &new).await && !shown(&link, "share.example.test", &old).await);
        assert_eq!(rig.share_of(tab).link, Some(link));
    }

    // Another name while everything is paused: the links have it from then on.
    for id in ids {
        rig.host.pause(id).await.unwrap();
    }
    rig.host.set_custom_tls(other).await.unwrap();
    let link = rig.resume_custom(ids[0]).await.unwrap().link;
    assert!(link.starts_with("https://other.example.test:") && link.ends_with(ids[0]), "{link}");
    assert_eq!(rig.share_of("t1").link.as_ref(), Some(&link));
    assert!(shown(&link, "other.example.test", &new).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn revoking_the_last_invite_ends_the_share() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let invite = rig.invite("t1", false).await.unwrap();
    let mut client = join(&invite.link, &invite.token).await;
    read_until(&mut client, |m| m["t"] == "history").await;
    rig.host.revoke(&invite.invite_id).await.unwrap();
    assert_eq!(end_reason(&mut client).await, "revoked");
    assert!(rig.host.state().shares.is_empty());
    assert!(rig.host.run.lock().await.is_none());
    assert_closed(origin(&invite.link)).await;
    assert!(!locked(&rig.store.text).as_ref().unwrap().contains(&invite.share_id));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tab_that_became_a_shell_is_not_resumed() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let invite = rig.invite("t1", false).await.unwrap();
    rig.host.pause(&invite.share_id).await.unwrap();
    for cli_type in ["shell", ""] {
        let shell = Resume { cli_type: cli_type.into(), ..again(&invite.share_id, false) };
        assert_eq!(rig.host.resume(shell).await.unwrap_err().code, ErrorCode::Shell);
    }
    let share = rig.share();
    assert_eq!((share.state, share.cli_type.as_str()), (ShareState::Paused, "claude"));
    assert!(rig.host.run.lock().await.is_none());

    let other = Resume { tab_name: "web".into(), cli_type: "codex".into(), ..again(&invite.share_id, false) };
    rig.host.resume(other).await.unwrap();
    let share = rig.share();
    assert_eq!((share.tab_name.as_str(), share.cli_type.as_str()), ("web", "codex"));
    assert_eq!(share.state, ShareState::Live);
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_restart_shares_are_paused_until_their_terminal_runs_and_the_host_resumes() {
    let store = Arc::<Memory>::default();
    let (kept, unstarted, revoked, ended) = {
        let rig = rig_with(store.clone(), None);
        for id in ["t1", "t2", "t3"] {
            rig.terminal(id, PRINTS);
        }
        let kept = rig.invite("t1", false).await.unwrap();
        let revoked = rig.invite("t1", false).await.unwrap();
        let unstarted = rig.invite("t2", false).await.unwrap();
        let ended = rig.invite("t3", false).await.unwrap();
        assert_eq!(rig.host.secret(&kept.invite_id).unwrap().token, kept.token);
        rig.host.revoke(&revoked.invite_id).await.unwrap();
        rig.host.end(&ended.share_id).await.unwrap();
        // Both waited for the store: whatever happens to the app now, neither comes back.
        let text = locked(&store.text).clone().unwrap();
        assert!(!text.contains(&revoked.invite_id) && !text.contains(&ended.share_id));
        (kept, unstarted, revoked, ended)
    };

    let rig = rig_with(store.clone(), None);
    rig.terminal("t1", PRINTS);
    rig.until("loaded", |r| r.host.state().ready).await;
    let shares = rig.host.state().shares;
    assert_eq!(shares.len(), 2);
    assert!(shares.iter().all(|s| s.state == ShareState::Paused && s.link.is_none() && s.local_only));
    assert!(rig.host.secret(&kept.invite_id).is_none(), "the token was never saved");
    assert_eq!(rig.resume(&ended.share_id, false).await.unwrap_err().code, ErrorCode::NotFound);

    // Tabs start when they are opened: until then nothing works, and nothing is lost.
    assert_eq!(rig.resume(&unstarted.share_id, false).await.unwrap_err().code, ErrorCode::TerminalGone);
    assert_eq!(rig.invite("t2", false).await.err().unwrap().code, ErrorCode::TerminalGone);
    assert!(rig.host.run.lock().await.is_none());
    let share = rig.share_of("t2");
    assert_eq!(share.state, ShareState::Paused);
    assert_eq!(share.invites.len(), 1);
    assert!(share.invites[0].id == unstarted.invite_id && share.invites[0].revoked_at.is_none());
    assert!(locked(&store.text).as_ref().unwrap().contains(&unstarted.invite_id));
    rig.terminal("t2", PRINTS);
    let resumed = rig.resume(&unstarted.share_id, false).await.unwrap();
    let mut client = join(&resumed.link, &unstarted.token).await;
    read_until(&mut client, |m| m["t"] == "history").await;

    let resumed = rig.resume(&kept.share_id, false).await.unwrap();
    let mut client = join(&resumed.link, &revoked.token).await;
    assert_eq!(end_reason(&mut client).await, "refused");
    let mut client = join(&resumed.link, &kept.token).await;
    read_until(&mut client, |m| m["t"] == "history").await;
}

#[tokio::test]
async fn a_failed_save_shows_and_is_tried_again() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let invite = rig.invite("t1", false).await.unwrap();
    rig.until("saved", |r| locked(&r.store.text).as_ref().is_some_and(|t| t.contains(&invite.invite_id))).await;
    rig.store.broken.store(true, SeqCst);
    rig.host.revoke(&invite.invite_id).await.unwrap();
    assert!(rig.host.state().unsaved);
    rig.until("the UI hears", |r| locked(&r.told).iter().any(|news| news["unsaved"] == true)).await;
    let tries = rig.store.saves.load(SeqCst);
    rig.until("more tries", |r| r.store.saves.load(SeqCst) > tries + 2).await;
    assert!(rig.host.state().unsaved);

    rig.store.broken.store(false, SeqCst);
    rig.until("a retry", |r| !r.host.state().unsaved).await;
    assert!(!locked(&rig.store.text).as_ref().unwrap().contains(&invite.invite_id));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tab_that_shows_its_shell_is_neither_shared_nor_resumed() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.front.say(&[Some(true)]);
    assert_eq!(rig.invite("t1", false).await.err().unwrap().code, ErrorCode::NoAgent);
    assert!(rig.host.state().shares.is_empty() && rig.host.run.lock().await.is_none());

    // A system that cannot tell leaves it to the windows.
    rig.front.never_tells.store(true, SeqCst);
    rig.front.say(&[None]);
    let invite = rig.invite("t1", false).await.unwrap();
    rig.host.pause(&invite.share_id).await.unwrap();
    rig.front.never_tells.store(false, SeqCst);
    assert_eq!(rig.share().paused_by, Some(PausedBy::Host));
    assert!(!rig.told_kind("paused"), "the host knows that already");

    rig.front.say(&[Some(true)]);
    let refused = rig.resume(&invite.share_id, false).await.unwrap_err();
    assert_eq!(serde_json::to_value(refused).unwrap()["code"], "noAgent");
    // Also when the agent quits after the first look.
    rig.front.say(&[Some(false), Some(true)]);
    assert_eq!(rig.resume(&invite.share_id, false).await.unwrap_err().code, ErrorCode::NoAgent);
    assert_eq!((rig.share().state, rig.share().invites.len()), (ShareState::Paused, 1));
    assert!(rig.host.run.lock().await.is_none());
    rig.front.say(&[Some(false)]);
    rig.resume(&invite.share_id, false).await.unwrap();
    assert_eq!(rig.share().paused_by, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_shell_in_front_twice_in_a_row_pauses_a_live_share() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.terminal("t2", PRINTS);
    rig.until("loaded", |r| r.host.state().ready).await;
    sleep(LOOK_EVERY * 5).await;
    assert_eq!(rig.front.looks.load(SeqCst), 0, "nothing is live");
    let invite = rig.invite("t1", false).await.unwrap();
    let mut client = join(&invite.link, &invite.token).await;
    read_until(&mut client, |m| m["t"] == "history").await;

    // Never twice in a row.
    rig.front.say(&[Some(true), Some(false), Some(true), None, Some(true), None, Some(false)]);
    let looks = rig.front.looks.load(SeqCst);
    rig.until("more looks", |r| r.front.looks.load(SeqCst) > looks + 10).await;
    assert_eq!(rig.share().state, ShareState::Live);

    // What the page says is not asked for: no window has this terminal.
    rig.front.say(&[Some(true)]);
    assert_eq!(end_reason(&mut client).await, "closing");
    rig.until("the notice", |r| r.told_kind("paused")).await;
    assert_eq!((rig.share().state, rig.share().paused_by), (ShareState::Paused, Some(PausedBy::AgentQuit)));
    let notices: Vec<_> = locked(&rig.told).iter().filter(|news| news["kind"] == "paused").cloned().collect();
    let tab = json!({ "terminalId": "t1", "shareId": invite.share_id, "tabName": "api" });
    assert_eq!(notices, [json!({ "kind": "paused", "reason": "agentQuit", "tab": tab })]);
    assert!(!format!("{:?}", locked(&rig.told)).contains("bbs_"));

    // The server is gone, nobody looks any more, and a window that saw it too changes nothing.
    assert_closed(origin(&invite.link)).await;
    rig.host.pause_by(&invite.share_id, PausedBy::AgentQuit).await.unwrap();
    let looks = rig.front.looks.load(SeqCst);
    sleep(LOOK_EVERY * 5).await;
    assert_eq!(rig.front.looks.load(SeqCst), looks);
    assert_eq!(locked(&rig.told).iter().filter(|news| news["kind"] == "paused").count(), 1);

    // It looks again as soon as something is live, and another tab is not touched.
    let other = rig.invite("t2", false).await.unwrap();
    let looks = rig.front.looks.load(SeqCst);
    rig.until("looks at the other tab", |r| r.front.looks.load(SeqCst) > looks + 5).await;
    assert_eq!(rig.share_of("t2").state, ShareState::Live);
    // A window can be first, too; the others hear of it the same way.
    rig.host.pause_by(&other.share_id, PausedBy::AgentQuit).await.unwrap();
    assert_eq!(locked(&rig.told).iter().filter(|news| news["kind"] == "paused").count(), 2);
}

/// A window that has no fresh report of the agent says which share it means.
#[tokio::test(flavor = "multi_thread")]
async fn an_invite_into_a_share_that_ended_starts_no_new_one() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let one = rig.invite("t1", false).await.unwrap();
    let into = |share_id: &str| NewGuest { only_into: Some(share_id.into()), ..guest("t1", false) };
    let two = rig.host.invite(into(&one.share_id)).await.unwrap();
    assert_eq!(two.share_id, one.share_id);

    rig.host.revoke(&one.invite_id).await.unwrap();
    rig.host.revoke(&two.invite_id).await.unwrap();
    assert_eq!(rig.host.invite(into(&one.share_id)).await.err().unwrap().code, ErrorCode::NotFound);
    assert!(rig.host.state().shares.is_empty() && rig.host.run.lock().await.is_none());

    // Not into the next share of the tab either.
    let next = rig.invite("t1", false).await.unwrap();
    assert_eq!(rig.host.invite(into(&one.share_id)).await.err().unwrap().code, ErrorCode::NotFound);
    assert_eq!(rig.share().invites.len(), 1);
    rig.host.pause(&next.share_id).await.unwrap();
    assert_eq!(rig.host.invite(into(&next.share_id)).await.err().unwrap().code, ErrorCode::Paused);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_that_cannot_look_at_the_terminal_is_refused() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.terminal("t2", PRINTS);
    let invite = rig.invite("t1", false).await.unwrap();
    rig.host.pause(&invite.share_id).await.unwrap();

    rig.front.say(&[None]);
    assert_eq!(rig.resume(&invite.share_id, false).await.unwrap_err().code, ErrorCode::Internal);
    rig.front.panics.store(true, SeqCst);
    assert_eq!(rig.resume(&invite.share_id, false).await.unwrap_err().code, ErrorCode::Internal);
    rig.front.panics.store(false, SeqCst);
    // A look that does not end. Other tabs can still be shared.
    rig.front.say(&[Some(false)]);
    rig.front.stuck.store(true, SeqCst);
    let refused = timeout(LOOK_PATIENCE * 4, rig.resume(&invite.share_id, false)).await.expect("no end");
    assert_eq!(refused.unwrap_err().code, ErrorCode::Internal);
    rig.invite("t2", false).await.unwrap();
    assert_eq!(rig.share_of("t1").state, ShareState::Paused);
    rig.front.stuck.store(false, SeqCst);
    rig.resume(&invite.share_id, false).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_share_that_cannot_be_looked_at_is_paused() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.terminal("t2", PRINTS);
    let invite = rig.invite("t1", false).await.unwrap();
    rig.invite("t2", false).await.unwrap();

    // Not one more than is allowed, twice.
    let mut answers = vec![None; UNSURE_LOOKS as usize - 1];
    answers.push(Some(false));
    rig.front.say(&answers.repeat(2));
    let looks = rig.front.looks.load(SeqCst);
    rig.until("more looks", |r| r.front.looks.load(SeqCst) > looks + 30).await;
    assert_eq!(rig.share_of("t1").state, ShareState::Live);

    rig.front.say(&[None]);
    rig.until("a pause without an answer", |r| r.share_of("t1").state == ShareState::Paused).await;
    assert_eq!(rig.share_of("t1").paused_by, Some(PausedBy::AgentUnknown), "nobody saw it quit");
    rig.until("the notice", |r| r.told_kind("paused")).await;
    assert!(locked(&rig.told).iter().any(|news| news["kind"] == "paused" && news["reason"] == "agentUnknown"));
    rig.front.say(&[Some(false)]);
    rig.resume(&invite.share_id, false).await.unwrap();

    rig.front.panics.store(true, SeqCst);
    rig.until("a pause after panics", |r| r.share_of("t1").state == ShareState::Paused).await;
    rig.front.panics.store(false, SeqCst);
    rig.resume(&invite.share_id, false).await.unwrap();

    // The other tab is still looked at meanwhile.
    rig.front.stuck.store(true, SeqCst);
    rig.front.others_shell.store(true, SeqCst);
    rig.until("the other's pause", |r| r.share_of("t2").state == ShareState::Paused).await;
    assert_eq!(rig.share_of("t1").state, ShareState::Live);
    rig.until("a pause after looks without an end", |r| r.share_of("t1").state == ShareState::Paused).await;
}

/// On Windows no look ever has an answer, so there only the windows pause.
#[tokio::test(flavor = "multi_thread")]
async fn a_system_that_never_tells_pauses_nothing() {
    let rig = rig();
    rig.front.never_tells.store(true, SeqCst);
    rig.front.say(&[None]);
    rig.terminal("t1", PRINTS);
    let invite = rig.invite("t1", false).await.unwrap();
    let looks = rig.front.looks.load(SeqCst);
    rig.until("more looks", |r| r.front.looks.load(SeqCst) > looks + UNSURE_LOOKS as usize * 3).await;
    assert_eq!(rig.share().state, ShareState::Live);
    rig.host.pause_by(&invite.share_id, PausedBy::AgentQuit).await.unwrap();
    assert_eq!(rig.share().state, ShareState::Paused);
}

/// The way it is in the app, with a program that a real shell runs.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test(flavor = "multi_thread")]
async fn a_killed_program_pauses_the_share_of_its_terminal() {
    let rig = rig();
    let _ = rig.front.real.set(TabShells(rig.terminals.clone()));
    rig.terminal("t1", "exec env -u ENV /bin/sh -i");
    assert_eq!(rig.invite("t1", false).await.err().unwrap().code, ErrorCode::NoAgent);

    let ended = rig.dir.join("end");
    let program = format!("/bin/sh -c 'while [ ! -e \"{}\" ]; do sleep 0.02; done; kill -9 $$'\r", ended.display());
    rig.terminals.write("t1", &program).unwrap();
    rig.until("the program", |r| r.front.shell_in_foreground("t1") == Some(false)).await;
    let invite = rig.invite("t1", false).await.unwrap();
    let mut client = join(&invite.link, &invite.token).await;
    read_until(&mut client, |m| m["t"] == "history").await;
    sleep(LOOK_EVERY * 10).await;
    assert_eq!(rig.share().state, ShareState::Live);

    std::fs::write(ended, "").unwrap();
    assert_eq!(end_reason(&mut client).await, "closing");
    assert_eq!(rig.share().paused_by, Some(PausedBy::AgentQuit));
    assert_eq!(rig.resume(&invite.share_id, false).await.unwrap_err().code, ErrorCode::NoAgent);
}

/// The same when a holder process has the terminals, as in release builds. Here it is a thread. The
/// app's own backend only stands in for the screen, which this is not about.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test(flavor = "multi_thread")]
async fn a_killed_program_in_a_holders_terminal_pauses_the_share() {
    use crate::pty_holder::{client::HolderBackend, new_instance_id, proto, server};

    struct Serving(Arc<server::Holder>, PathBuf);
    impl Drop for Serving {
        fn drop(&mut self) {
            self.0.kill_all_for_test();
            let _ = std::fs::remove_dir_all(&self.1);
        }
    }
    // Short, because the path of a socket has a limit.
    let dir = PathBuf::from(format!("/tmp/bbsh-{}", new_instance_id()));
    let socket = dir.join("h.sock");
    let listener = server::bind(&socket).unwrap();
    let holder = server::Holder::new(server::Config {
        idle_exit: Duration::from_secs(60),
        allowed_uid: server::current_uid(),
        instance: "share-test".into(),
        version: proto::PROTOCOL_VERSION,
    });
    let serving = Serving(holder.clone(), dir);
    std::thread::spawn(move || holder.serve(listener));
    let held = Arc::new(HolderBackend::connect(&socket).unwrap());
    let mut cmd = portable_pty::CommandBuilder::new("/bin/sh");
    cmd.arg("-i");
    cmd.env_remove("ENV");
    let scope_token = "share-holder-test".into();
    held.spawn(SpawnRequest { terminal_id: "t1".into(), cmd, rows: 24, cols: 80, scope_token, replace: false }).unwrap();

    let rig = rig();
    let _ = rig.front.real.set(TabShells(held.clone()));
    rig.terminal("t1", PRINTS);
    assert_eq!(rig.invite("t1", false).await.err().unwrap().code, ErrorCode::NoAgent);
    let ended = rig.dir.join("end");
    let program = format!("/bin/sh -c 'while [ ! -e \"{}\" ]; do sleep 0.02; done; kill -9 $$'\r", ended.display());
    held.write("t1", &program).unwrap();
    rig.until("the program", |r| r.front.shell_in_foreground("t1") == Some(false)).await;
    let invite = rig.invite("t1", false).await.unwrap();
    sleep(LOOK_EVERY * 10).await;
    assert_eq!(rig.share().state, ShareState::Live);
    std::fs::write(ended, "").unwrap();
    rig.until("the pause", |r| r.share().paused_by == Some(PausedBy::AgentQuit)).await;

    // The holder forgets the pid of a shell that ended.
    held.write("t1", "exit\r").unwrap();
    rig.until("the end of the shell", |_| held.pid("t1") == Ok(None) && !held.alive("t1")).await;
    assert_eq!(rig.resume(&invite.share_id, false).await.unwrap_err().code, ErrorCode::NoAgent);
    assert!(!rig.front.out_of_reach("t1"));

    // Another app takes the holder over. The program may still run there.
    let mut cmd = portable_pty::CommandBuilder::new("/bin/sh");
    cmd.arg("-i");
    cmd.env_remove("ENV");
    let scope_token = "share-holder-test".into();
    held.spawn(SpawnRequest { terminal_id: "t2".into(), cmd, rows: 24, cols: 80, scope_token, replace: false }).unwrap();
    rig.terminal("t2", PRINTS);
    held.write("t2", "sleep 300\r").unwrap();
    rig.until("the other program", |r| r.front.shell_in_foreground("t2") == Some(false)).await;
    rig.invite("t2", false).await.unwrap();
    let _other_app = HolderBackend::connect(&socket).unwrap();
    rig.until("the other pause", |r| r.share_of("t2").state == ShareState::Paused).await;
    assert_eq!(rig.share_of("t2").paused_by, Some(PausedBy::AgentUnknown));
    drop(serving);
}

mod with_tunnel {
    use super::*;
    use crate::share::tunnel::tests::{runs, GOOD};

    #[tokio::test(flavor = "multi_thread")]
    async fn an_agent_that_quits_while_the_tunnel_starts_is_not_shared() {
        let rig = slow_rig();
        rig.terminal("t1", PRINTS);
        let inviting = rig.inviting("t1").await;
        rig.front.say(&[Some(true)]);
        rig.let_tunnels_open(true);
        assert_eq!(inviting.await.unwrap().err().unwrap().code, ErrorCode::NoAgent);
        assert!(rig.host.state().shares.is_empty());
        rig.assert_all_stopped().await;
    }

    const PUBLIC: &str = "https://two-calm-words.trycloudflare.com";
    /// For what must not wait for a tunnel's address.
    const AT_ONCE: Duration = Duration::from_secs(1);

    fn tunnel_pid(rig: &Rig) -> Option<u32> {
        let files = std::fs::read_dir(&rig.dir).unwrap().flatten();
        let file = files.map(|f| f.path()).find(|f| f.extension().is_some_and(|e| e == "json"))?;
        let record: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
        Some(record["pid"].as_u64()? as u32)
    }

    async fn upgrade_status(port: u16, host: &str) -> bool {
        let mut request = format!("ws://{host}/share/x/ws").into_client_request().unwrap();
        request.headers_mut().insert("Origin", format!("https://{host}").parse().unwrap());
        let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio_tungstenite::client_async(request, tcp).await.is_ok()
    }

    /// A tunnel that gets no address before [`Rig::let_tunnels_open`].
    fn slow_rig() -> Rig {
        let script = format!("while [ ! -e \"$(dirname \"$0\")/go\" ]; do sleep 0.02; done\n{GOOD}");
        rig_with(Arc::default(), Some(&script))
    }

    impl Rig {
        fn let_tunnels_open(&self, open: bool) {
            let go = self.dir.join("go");
            if open {
                std::fs::write(go, "").unwrap();
            } else {
                std::fs::remove_file(go).unwrap();
            }
        }

        /// An invite through a tunnel, on its way until that opens.
        async fn inviting(&self, terminal_id: &str) -> tokio::task::JoinHandle<Result<Invitation, ShareError>> {
            let (host, new) = (self.host.clone(), guest(terminal_id, true));
            let inviting = tokio::spawn(async move { host.invite(new).await });
            self.until("starting", |r| tunnel_pid(r).is_some()).await;
            inviting
        }

        async fn assert_all_stopped(&self) {
            assert!(self.host.run.lock().await.is_none());
            assert!(tunnel_pid(self).is_none());
            let state = self.host.state();
            assert_eq!((state.tunnel, state.link_base), (TunnelState::Off, None));
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_tab_that_closes_while_its_tunnel_starts_is_not_shared() {
        let rig = slow_rig();
        rig.terminal("t1", PRINTS);
        let inviting = rig.inviting("t1").await;
        let pid = tunnel_pid(&rig).unwrap();
        let closed = Instant::now();
        assert!(!rig.host.end_for_terminal("t1").await.unwrap(), "there is no share yet");
        // It gets no address, and the launcher would wait for one for all of PATIENCE.
        assert_eq!(inviting.await.unwrap().err().unwrap().code, ErrorCode::Cancelled);
        let took = closed.elapsed();
        assert!(took < AT_ONCE, "{took:?}");
        eprintln!("cancelled start: done after {took:?}, pid {pid} gone");
        assert!(!runs(pid));
        assert!(rig.host.state().shares.is_empty());
        rig.assert_all_stopped().await;

        // Another tab gets its tunnel right after.
        rig.let_tunnels_open(true);
        rig.terminal("t2", PRINTS);
        let other = rig.invite("t2", true).await.unwrap();
        assert!(other.link.starts_with(PUBLIC));
        rig.host.end(&other.share_id).await.unwrap();
        rig.assert_all_stopped().await;

        // The other order. It also shows that the next invite is not affected.
        rig.invite("t1", true).await.unwrap();
        assert!(rig.host.end_for_terminal("t1").await.unwrap());
        assert!(rig.host.state().shares.is_empty());
        rig.assert_all_stopped().await;

        // And when nobody says that the terminal is gone.
        rig.let_tunnels_open(false);
        let inviting = rig.inviting("t1").await;
        rig.terminals.close("t1").unwrap();
        rig.until("the terminal goes", |r| r.terminals.pid("t1").is_err()).await;
        rig.let_tunnels_open(true);
        assert_eq!(inviting.await.unwrap().err().unwrap().code, ErrorCode::TerminalGone);
        assert!(rig.host.state().shares.is_empty());
        rig.assert_all_stopped().await;
    }

    /// The windows let a second invite pass without a fresh report only because the share is live.
    #[tokio::test(flavor = "multi_thread")]
    async fn revoking_the_last_invite_stops_another_one_that_is_still_starting() {
        let rig = slow_rig();
        rig.terminal("t1", PRINTS);
        let (one, two) = (rig.invite("t1", false).await.unwrap(), rig.invite("t1", false).await.unwrap());
        let inviting = rig.inviting("t1").await;
        rig.host.revoke(&one.invite_id).await.unwrap();
        sleep(Duration::from_millis(100)).await;
        assert!(!inviting.is_finished(), "the share goes on with the other invite");

        rig.host.revoke(&two.invite_id).await.unwrap();
        let third = timeout(AT_ONCE, inviting).await.expect("it must not wait for the tunnel");
        assert_eq!(third.unwrap().err().unwrap().code, ErrorCode::Cancelled);
        assert!(rig.host.state().shares.is_empty());
        rig.assert_all_stopped().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cancelling_one_of_two_starts_leaves_the_other_alone() {
        let rig = slow_rig();
        rig.terminal("t1", PRINTS);
        rig.terminal("t2", PRINTS);
        let first = rig.inviting("t1").await;
        let pid = tunnel_pid(&rig).unwrap();
        // The second one waits for the first; closing its tab ends that wait only.
        let (host, new) = (rig.host.clone(), guest("t2", true));
        let second = tokio::spawn(async move { host.invite(new).await });
        rig.until("queued", |r| locked(&r.host.starts).iter().filter(|s| s.strong_count() > 0).count() == 2).await;
        rig.host.end_for_terminal("t2").await.unwrap();
        let second = timeout(AT_ONCE, second).await.expect("it must not wait for the first");
        assert_eq!(second.unwrap().err().unwrap().code, ErrorCode::Cancelled);
        assert!(!first.is_finished() && runs(pid));

        // The other way round: with the first one gone, the second starts a tunnel of its own.
        let (host, new) = (rig.host.clone(), guest("t2", true));
        let second = tokio::spawn(async move { host.invite(new).await });
        rig.until("queued", |r| locked(&r.host.starts).iter().filter(|s| s.strong_count() > 0).count() == 2).await;
        rig.host.end_for_terminal("t1").await.unwrap();
        assert_eq!(first.await.unwrap().err().unwrap().code, ErrorCode::Cancelled);
        assert!(!runs(pid));
        rig.let_tunnels_open(true);
        assert!(second.await.unwrap().unwrap().link.starts_with(PUBLIC));
        assert_eq!(rig.share().terminal_id, "t2");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_pause_wins_over_a_resume_that_is_still_starting() {
        let rig = slow_rig();
        rig.let_tunnels_open(true);
        rig.terminal("t1", PRINTS);
        let invite = rig.invite("t1", true).await.unwrap();
        rig.host.pause(&invite.share_id).await.unwrap();
        rig.assert_all_stopped().await;

        rig.let_tunnels_open(false);
        let (host, share) = (rig.host.clone(), again(&invite.share_id, true));
        let resuming = tokio::spawn(async move { host.resume(share).await });
        rig.until("starting", |r| tunnel_pid(r).is_some()).await;
        rig.host.pause(&invite.share_id).await.unwrap();
        let resumed = timeout(AT_ONCE, resuming).await.expect("it must not wait for the tunnel");
        assert_eq!(resumed.unwrap().unwrap_err().code, ErrorCode::Cancelled);
        let share = rig.share();
        assert_eq!((share.state, share.invites.len()), (ShareState::Paused, 1));
        rig.assert_all_stopped().await;
        rig.let_tunnels_open(true);
        rig.resume(&invite.share_id, true).await.unwrap();
        assert_eq!(rig.share().state, ShareState::Live);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_new_host_name_does_not_wait_for_a_tunnel() {
        let rig = slow_rig();
        rig.terminal("t1", PRINTS);
        rig.terminal("t2", PRINTS);
        let local = rig.invite("t1", false).await.unwrap();
        let inviting = rig.inviting("t2").await;
        rig.host.set_host_name("Sora".into());
        let mut client = join(&local.link, &local.token).await;
        assert_eq!(read_until(&mut client, |m| m["t"] == "hello").await[0]["host"], "Sora");
        assert!(!inviting.is_finished());
        rig.let_tunnels_open(true);
        inviting.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_tunnel_lives_as_long_as_the_last_live_share() {
        let rig = rig_with(Arc::default(), Some(GOOD));
        rig.terminal("t1", PRINTS);
        let invite = rig.invite("t1", true).await.unwrap();
        let host = "two-calm-words.trycloudflare.com";
        assert_eq!(invite.link, format!("https://{host}/share/{}", invite.share_id));
        assert_eq!(rig.host.state().tunnel, TunnelState::On);
        let port = rig.host.run.lock().await.as_ref().unwrap().server.port();
        assert!(upgrade_status(port, host).await);
        assert!(!upgrade_status(port, "other.trycloudflare.com").await);

        let pid = tunnel_pid(&rig).unwrap();
        assert!(runs(pid));
        rig.host.pause(&invite.share_id).await.unwrap();
        assert!(!runs(pid));
        assert_eq!(rig.host.state().tunnel, TunnelState::Off);

        rig.resume(&invite.share_id, true).await.unwrap();
        let pid = tunnel_pid(&rig).unwrap();
        rig.host.close();
        assert!(!runs(pid), "the app's exit takes it along");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_local_share_is_out_of_the_tunnels_reach_and_does_not_keep_it() {
        let rig = rig_with(Arc::default(), Some(GOOD));
        rig.terminal("t1", PRINTS);
        rig.terminal("t2", PRINTS);
        let local = rig.invite("t1", false).await.unwrap();
        assert!(tunnel_pid(&rig).is_none());
        let port = port(&local.link);
        let public = rig.invite("t2", true).await.unwrap();
        assert_eq!(public.link, format!("{PUBLIC}/share/{}", public.share_id));
        let state = rig.host.state();
        assert_eq!((state.tunnel, state.link_base.as_deref()), (TunnelState::On, Some(PUBLIC)));
        let (one, two) = (rig.share_of("t1"), rig.share_of("t2"));
        assert_eq!((one.local_only, one.link.as_ref()), (true, Some(&local.link)));
        assert_eq!((two.local_only, two.link.as_ref()), (false, Some(&public.link)));

        // The local link goes on working, and the public address does not lead to that share.
        let mut here = join(&local.link, &local.token).await;
        read_until(&mut here, |m| m["t"] == "history").await;
        let outside = format!("{PUBLIC}/share/{}", local.share_id);
        assert_eq!(end_reason(&mut join_at(port, &outside, &local.token).await).await, "refused");
        let mut there = join_at(port, &public.link, &public.token).await;
        read_until(&mut there, |m| m["t"] == "history").await;

        // The tunnel goes with the last share that uses it; the other one does not notice.
        let pid = tunnel_pid(&rig).unwrap();
        rig.host.pause(&public.share_id).await.unwrap();
        assert_eq!(end_reason(&mut there).await, "closing");
        assert!(!runs(pid));
        let state = rig.host.state();
        assert_eq!((state.tunnel, state.link_base.as_deref()), (TunnelState::Off, Some(origin(&local.link))));
        assert_eq!(rig.share_of("t1").guests, 1);

        // Every resume decides anew. One of a live share can only open it, like an invite.
        let resumed = rig.resume(&public.share_id, false).await.unwrap();
        assert_eq!(origin(&resumed.link), origin(&local.link));
        assert!(rig.share_of("t2").local_only && tunnel_pid(&rig).is_none());
        assert_eq!(rig.resume(&public.share_id, true).await.unwrap().link, public.link);
        let pid = tunnel_pid(&rig).unwrap();
        assert_eq!(rig.resume(&public.share_id, false).await.unwrap_err().code, ErrorCode::ReachMismatch);
        assert!(runs(pid) && !rig.share_of("t2").local_only);
        rig.host.pause(&public.share_id).await.unwrap();
        assert_eq!(rig.resume(&public.share_id, false).await.unwrap().link, resumed.link);
        assert!(!runs(pid));

        // A tunnel that breaks takes only its own shares with it.
        rig.resume(&public.share_id, true).await.unwrap();
        assert_eq!(unsafe { libc::kill(tunnel_pid(&rig).unwrap() as i32, libc::SIGKILL) }, 0);
        rig.until("lost", |r| r.told_kind("tunnelLost")).await;
        assert_eq!(rig.host.state().tunnel, TunnelState::Lost);
        assert_eq!((rig.share_of("t1").state, rig.share_of("t2").state), (ShareState::Live, ShareState::Lost));
        assert_eq!(rig.share_of("t1").guests, 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_unused_private_address_closes_while_a_tunnel_starts() {
        let rig = slow_rig();
        for id in ["t1", "t2", "t3"] {
            rig.terminal(id, PRINTS);
        }
        let (left, used) = (rig.invite_private("t1", VPN).await.unwrap(), rig.invite_private("t3", LAN).await.unwrap());
        let inviting = rig.inviting("t2").await;
        // Wants the same address, and gets its turn before the pause below can clean up.
        rig.terminal("t4", PRINTS);
        let (host, new) = (rig.host.clone(), NewGuest { reach: Reach::Private(VPN, PrivateTls::Off), ..guest("t4", false) });
        let next = tokio::spawn(async move { host.invite(new).await });
        sleep(Duration::from_millis(200)).await;

        let (host, id) = (rig.host.clone(), left.share_id.clone());
        let pausing = tokio::spawn(async move { host.pause(&id).await });
        assert_closed(&door_origin(&left.link)).await;
        assert!(rig.host.run.try_lock().is_err(), "the tunnel is still starting");
        assert!(listens(&door_origin(&used.link)).await);

        // It opens anew for the next one.
        rig.let_tunnels_open(true);
        inviting.await.unwrap().ok().unwrap();
        pausing.await.unwrap().unwrap();
        let next = next.await.unwrap().ok().unwrap();
        let mut there = join_at(door(&next.link), &next.link, &next.token).await;
        read_until(&mut there, |m| m["t"] == "history").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_private_share_has_nothing_to_do_with_the_tunnel() {
        let rig = rig_with(Arc::default(), Some(GOOD));
        rig.terminal("t1", PRINTS);
        rig.terminal("t2", PRINTS);
        let private = rig.invite_private("t1", VPN).await.unwrap();
        assert!(tunnel_pid(&rig).is_none());
        let mut there = join_at(door(&private.link), &private.link, &private.token).await;
        read_until(&mut there, |m| m["t"] == "history").await;

        let public = rig.invite("t2", true).await.unwrap();
        assert_eq!(rig.invite_private("t2", VPN).await.err().unwrap().code, ErrorCode::ReachMismatch);
        let pid = tunnel_pid(&rig).unwrap();
        rig.host.pause(&public.share_id).await.unwrap();
        assert!(!runs(pid), "a private share does not keep it");

        rig.resume(&public.share_id, true).await.unwrap();
        assert_eq!(unsafe { libc::kill(tunnel_pid(&rig).unwrap() as i32, libc::SIGKILL) }, 0);
        rig.until("lost", |r| r.told_kind("tunnelLost")).await;
        assert_eq!((rig.share_of("t1").state, rig.share_of("t2").state), (ShareState::Live, ShareState::Lost));
        assert_eq!(rig.share_of("t1").guests, 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_lost_tunnel_pauses_everything_until_the_host_resumes() {
        let rig = rig_with(Arc::default(), Some(GOOD));
        rig.terminal("t1", PRINTS);
        let invite = rig.invite("t1", true).await.unwrap();
        let everybody = crate::share::talk::RequestsFrom::All;
        rig.host.allow_requests(&invite.share_id, true, everybody).await.unwrap();
        assert!(rig.share().allow_requests);
        let pid = tunnel_pid(&rig).unwrap();
        assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);

        rig.until("lost", |r| r.told_kind("tunnelLost")).await;
        let state = rig.host.state();
        assert_eq!((state.tunnel, state.link_base), (TunnelState::Lost, None));
        assert_eq!((rig.share().state, rig.share().allow_requests), (ShareState::Lost, false));
        assert!(rig.host.run.lock().await.is_none());
        sleep(WAIT_FOR_NO_RESTART).await;
        assert!(tunnel_pid(&rig).is_none(), "it must not come back by itself");

        let resumed = rig.resume(&invite.share_id, true).await.unwrap();
        assert!(resumed.link.starts_with("https://"));
        assert_eq!(rig.share().state, ShareState::Live);
        assert_eq!(rig.host.state().tunnel, TunnelState::On);
        assert_eq!(rig.host.secret(&invite.invite_id).unwrap().token, invite.token);
    }

    const WAIT_FOR_NO_RESTART: Duration = Duration::from_millis(500);

    #[tokio::test(flavor = "multi_thread")]
    async fn ending_does_not_wait_for_a_tunnel_that_is_starting() {
        let rig = slow_rig();
        rig.terminal("t1", PRINTS);
        rig.terminal("t2", PRINTS);
        let local = rig.invite("t1", false).await.unwrap();
        let mut guest = join(&local.link, &local.token).await;
        read_until(&mut guest, |m| m["t"] == "history").await;
        let starting = rig.inviting("t2").await;

        let host = rig.host.clone();
        let ending = tokio::spawn(async move { host.end_for_terminal("t1").await });
        assert_eq!(end_reason(&mut guest).await, "ended");
        assert!(!starting.is_finished());
        rig.host.close();
        assert_eq!(starting.await.unwrap().err().unwrap().code, ErrorCode::TunnelFailed);
        assert!(ending.await.unwrap().unwrap());
        assert!(rig.host.run.lock().await.is_none());
    }
}
