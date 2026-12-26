//! Limits below HTTP and WebSocket, where axum has no setting for them: how many TCP
//! connections there may be, how long one may take to ask for something, and a look at the
//! WebSocket frames themselves, because the library reports a message only once it is complete.

use super::registry::Way;
use super::server::stopping;
use super::tls::{Identity, PrivateTls};
use axum::extract::connect_info::Connected;
use axum::serve::{IncomingStream, Listener};
use std::future::Future;
use std::io::{self, IoSlice};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::Arc;
use std::task::{ready, Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
use tokio_rustls::{server::TlsStream, Accept, TlsAcceptor};

/// How guests get in at a private address of ours, and what they have to call it.
pub struct Entrance {
    address: Ipv4Addr,
    tls: PrivateTls,
    /// Host and port, as in the links.
    authority: String,
    acceptor: Option<TlsAcceptor>,
}

impl Entrance {
    /// Without an identity it is plain http.
    pub fn new(at: SocketAddrV4, identity: Option<&Identity>) -> Self {
        let name = identity.and_then(|identity| identity.host_name.as_ref());
        Self {
            address: *at.ip(),
            tls: identity.map_or(PrivateTls::Off, |identity| identity.tls),
            authority: name.map_or_else(|| at.to_string(), |name| format!("{name}:{}", at.port())),
            acceptor: identity.map(|identity| identity.config.clone().into()),
        }
    }

    /// Where the links start, which is also the origin of the pages here.
    pub fn base(&self) -> String {
        format!("{}://{}", if self.acceptor.is_some() { "https" } else { "http" }, self.authority)
    }

    /// The same for WebSockets.
    pub fn socket_base(&self) -> String {
        format!("{}://{}", if self.acceptor.is_some() { "wss" } else { "ws" }, self.authority)
    }

    pub fn is_called(&self, host: &str) -> bool {
        host.eq_ignore_ascii_case(&self.authority)
    }

    pub fn way(&self) -> Way {
        Way::Private(self.address, self.tls)
    }
}

/// The part of a connection the request handler can reach (as `ConnectInfo`).
#[derive(Clone)]
pub struct Conn(Arc<Flags>, Option<Arc<Entrance>>);

#[derive(Default)]
struct Flags {
    guest: AtomicBool,
    admitted: AtomicBool,
    unwanted: AtomicBool,
}

impl Conn {
    /// Where it was accepted, if that was not at the loopback address. Known from the listening
    /// socket and not from anything the other side says.
    pub fn entrance(&self) -> Option<&Entrance> {
        self.1.as_deref()
    }

    /// The WebSocket task took over: from now on it does the timing.
    pub fn is_guest(&self) {
        self.0.guest.store(true, Relaxed);
    }

    /// The token was right: from now on more than one message may come.
    pub fn is_admitted(&self) {
        self.0.admitted.store(true, Relaxed);
    }

    /// The guest started a second data message before it was let in, or a message in pieces.
    /// Neither is ever wanted, so nobody has to wait for the rest of it.
    pub fn unwanted_frame(&self) -> bool {
        self.0.unwanted.load(Relaxed)
    }
}

impl Connected<IncomingStream<'_, GuardedListener>> for Conn {
    fn connect_info(stream: IncomingStream<'_, GuardedListener>) -> Self {
        stream.io().conn.clone()
    }
}

trait Bytes: AsyncRead + AsyncWrite + Send + Unpin {}
impl Bytes for TcpStream {}
impl Bytes for TlsStream<TcpStream> {}

/// What was accepted, without its encryption. The handshake is part of the first read or write:
/// so it does not hold up the next guest, and the time limit counts for it too.
enum Wire {
    Handshake(Box<Accept<TcpStream>>),
    Open(Box<dyn Bytes>),
    /// No handshake came about.
    Failed,
}

impl Wire {
    fn new(tcp: TcpStream, acceptor: Option<&TlsAcceptor>) -> Self {
        match acceptor {
            Some(acceptor) => Self::Handshake(Box::new(acceptor.accept(tcp))),
            None => Self::Open(Box::new(tcp)),
        }
    }

    fn poll_open(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<Pin<&mut dyn Bytes>>> {
        if let Self::Handshake(accept) = self {
            let accepted = ready!(Pin::new(accept).poll(cx));
            *self = Self::Failed;
            *self = Self::Open(Box::new(accepted?));
        }
        Poll::Ready(match self {
            Self::Open(bytes) => Ok(Pin::new(&mut **bytes)),
            _ => Err(io::ErrorKind::NotConnected.into()),
        })
    }
}

pub struct GuardedListener {
    tcp: TcpListener,
    private: Option<Arc<Entrance>>,
    slots: Arc<Semaphore>,
    http_time: Duration,
    closing: watch::Receiver<bool>,
}

impl GuardedListener {
    /// At most `connections` at once; more wait in the system's queue. A connection that has not
    /// become a guest's WebSocket is cut after `http_time`, or as soon as the server closes.
    /// `private` is what [`Conn::entrance`] says of all of them.
    pub fn new(
        tcp: TcpListener,
        private: Option<Arc<Entrance>>,
        connections: usize,
        http_time: Duration,
        closing: watch::Receiver<bool>,
    ) -> Self {
        Self { tcp, private, slots: Arc::new(Semaphore::new(connections)), http_time, closing }
    }
}

impl Listener for GuardedListener {
    type Io = GuardedIo;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (GuardedIo, SocketAddr) {
        // Never closed, so this only waits.
        let slot = self.slots.clone().acquire_owned().await.ok();
        let (tcp, addr) = Listener::accept(&mut self.tcp).await;
        // Terminal output is many small messages; do not hold them back.
        let _ = tcp.set_nodelay(true);
        let (http_time, mut closing) = (self.http_time, self.closing.clone());
        let give_up = Box::pin(async move {
            tokio::select! {
                _ = tokio::time::sleep(http_time) => {}
                _ = stopping(&mut closing) => {}
            }
        });
        let io = GuardedIo {
            wire: Wire::new(tcp, self.private.as_ref().and_then(|entrance| entrance.acceptor.as_ref())),
            conn: Conn(Arc::default(), self.private.clone()),
            give_up: Some(give_up),
            frames: FrameWatch::default(),
            _slot: slot,
        };
        (io, addr)
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.tcp.local_addr()
    }
}

pub struct GuardedIo {
    wire: Wire,
    conn: Conn,
    /// `None` once it has fired.
    give_up: Option<Pin<Box<dyn Future<Output = ()> + Send>>>,
    frames: FrameWatch,
    _slot: Option<OwnedSemaphorePermit>,
}

impl GuardedIo {
    /// Checked on every read and write, one of which is always pending on an HTTP connection.
    fn check_time(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if self.conn.0.guest.load(Relaxed) {
            return Ok(());
        }
        if let Some(give_up) = &mut self.give_up {
            if give_up.as_mut().poll(cx).is_pending() {
                return Ok(());
            }
            self.give_up = None;
        }
        Err(io::ErrorKind::TimedOut.into())
    }
}

impl AsyncRead for GuardedIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.check_time(cx)?;
        let before = buf.filled().len();
        let read = ready!(self.wire.poll_open(cx))?.poll_read(cx, buf);
        self.frames.admitted = self.conn.0.admitted.load(Relaxed);
        if self.frames.unwanted(&buf.filled()[before..]) {
            self.conn.0.unwanted.store(true, Relaxed);
        }
        read
    }
}

impl AsyncWrite for GuardedIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.check_time(cx)?;
        ready!(self.wire.poll_open(cx))?.poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.check_time(cx)?;
        ready!(self.wire.poll_open(cx))?.poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        matches!(&self.wire, Wire::Open(bytes) if bytes.is_write_vectored())
    }

    /// Before the handshake nothing has been written.
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.check_time(cx)?;
        match &mut self.wire {
            Wire::Open(bytes) => Pin::new(bytes).poll_flush(cx),
            _ => Poll::Ready(Ok(())),
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.check_time(cx)?;
        match &mut self.wire {
            Wire::Open(bytes) => Pin::new(bytes).poll_shutdown(cx),
            other => {
                *other = Wire::Failed;
                Poll::Ready(Ok(()))
            }
        }
    }
}

/// Follows the client's bytes just far enough to see where each WebSocket frame starts: past the
/// request head, then frame header by frame header. Every response but the upgrade closes its
/// connection, so there is only one request head. The result is meaningless on a connection that
/// never upgrades, and nobody asks for it there.
#[derive(Default)]
struct FrameWatch {
    /// Where in the request head we are; it ends with an empty line.
    head: HeadState,
    /// The current frame header, at most 2 + 8 bytes; the mask is counted as payload.
    header: [u8; 10],
    have: usize,
    /// Payload bytes left to pass over.
    skip: u64,
    data_frames: u32,
    /// Any number of whole messages is fine.
    admitted: bool,
}

#[derive(Default, PartialEq)]
enum HeadState {
    #[default]
    BeforeStart,
    InLine,
    LineStart,
    Over,
}

impl FrameWatch {
    /// Takes the next bytes. True once there was a second data frame or an unfinished one.
    fn unwanted(&mut self, mut bytes: &[u8]) -> bool {
        let mut unwanted = false;
        while let Some((&byte, rest)) = bytes.split_first() {
            if self.head != HeadState::Over {
                bytes = rest;
                self.head = match (&self.head, byte) {
                    (HeadState::LineStart, b'\n') => HeadState::Over,
                    (HeadState::InLine, b'\n') => HeadState::LineStart,
                    (HeadState::LineStart, b'\r') => HeadState::LineStart,
                    (HeadState::BeforeStart, b'\r' | b'\n') => HeadState::BeforeStart,
                    _ => HeadState::InLine,
                };
                continue;
            }
            if self.skip > 0 {
                let passed = self.skip.min(bytes.len() as u64);
                self.skip -= passed;
                bytes = &bytes[passed as usize..];
                continue;
            }
            bytes = rest;
            self.header[self.have] = byte;
            self.have += 1;
            if self.have == 1 {
                let (finished, is_data) = (byte & 0x80 != 0, byte & 0x08 == 0);
                self.data_frames = self.data_frames.saturating_add(is_data.into());
                unwanted |= !finished || (is_data && self.data_frames > 1 && !self.admitted);
                continue;
            }
            let long = match self.header[1] & 0x7f {
                126 => 2,
                127 => 8,
                _ => 0,
            };
            if self.have == 2 + long {
                let length = match long {
                    0 => u64::from(self.header[1] & 0x7f),
                    _ => self.header[2..2 + long].iter().fold(0, |n, b| n << 8 | u64::from(*b)),
                };
                let mask = if self.header[1] & 0x80 != 0 { 4 } else { 0 };
                self.skip = length.saturating_add(mask);
                self.have = 0;
            }
        }
        unwanted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: &[u8] = b"GET /share/s1/ws HTTP/1.1\r\nHost: x\r\n\r\n";

    fn frame(first: u8, payload: usize) -> Vec<u8> {
        let mut frame = vec![first];
        match payload {
            0..=125 => frame.push(0x80 | payload as u8),
            126..=65535 => {
                frame.push(0x80 | 126);
                frame.extend((payload as u16).to_be_bytes());
            }
            _ => {
                frame.push(0x80 | 127);
                frame.extend((payload as u64).to_be_bytes());
            }
        }
        // Mask and payload; 0x01 would look like an unfinished text frame if misread as a header.
        frame.extend(vec![0x01; 4 + payload]);
        frame
    }

    /// The same answer no matter how the bytes are cut up.
    fn unwanted(frames: &[Vec<u8>]) -> bool {
        let bytes = [HEAD.to_vec(), frames.concat()].concat();
        let answers: Vec<bool> = [1, 2, 7, bytes.len()]
            .iter()
            .map(|size| {
                let mut watch = FrameWatch::default();
                // No short circuit: every piece has to be seen.
                bytes.chunks(*size).fold(false, |seen, piece| watch.unwanted(piece) | seen)
            })
            .collect();
        assert!(answers.iter().all(|a| *a == answers[0]), "{answers:?}");
        answers[0]
    }

    #[test]
    fn one_whole_message_and_any_control_frames_are_fine() {
        const TEXT: u8 = 0x81;
        const PING: u8 = 0x89;
        const PONG: u8 = 0x8a;
        const CLOSE: u8 = 0x88;
        assert!(!unwanted(&[]));
        for size in [0, 100, 125, 126, 4096, 70_000] {
            assert!(!unwanted(&[frame(PONG, 0), frame(TEXT, size), frame(PING, 5), frame(CLOSE, 2)]));
        }
    }

    #[test]
    fn a_guest_who_was_let_in_may_send_more_but_only_whole_messages() {
        let mut watch = FrameWatch { admitted: true, ..FrameWatch::default() };
        let whole = [HEAD.to_vec(), frame(0x81, 100), frame(0x81, 3), frame(0x81, 300)].concat();
        assert!(!watch.unwanted(&whole));
        assert!(watch.unwanted(&[0x01]));
    }

    #[test]
    fn a_second_or_unfinished_data_frame_is_seen_from_its_first_byte() {
        assert!(unwanted(&[frame(0x81, 100), frame(0x81, 3)]));
        assert!(unwanted(&[frame(0x81, 300), frame(0x8a, 0), frame(0x82, 3)]));
        assert!(unwanted(&[frame(0x81, 100), vec![0x81]]));
        assert!(unwanted(&[vec![0x01]]));
        assert!(unwanted(&[frame(0x81, 100), vec![0x01]]));
    }
}
