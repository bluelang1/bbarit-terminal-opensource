//! Who may watch which terminal: shares, their personal invites, and the connections open on
//! them right now.
//!
//! One lock covers checking a token and registering its connection, so a revoke can never slip
//! in between: it either makes the token invalid first or finds the connection and cuts it.
//!
//! Saving is left to a subscriber: on every [`ShareEvent::Changed`] (or a lagged receiver) it
//! writes [`Registry::stored`] somewhere, and gives that back to [`Registry::load`] at startup.

use super::{EndReason, HistoryItem, Status};
use crate::agent_gateway::ct_eq;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rand::RngCore as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::{broadcast, watch};

/// Usable (not revoked) invites per tab.
pub const MAX_INVITES: usize = 20;
const MAX_NAME_CHARS: usize = 60;
const EVENT_CAPACITY: usize = 256;

/// A shared tab, in the form that is saved. It holds token hashes, never tokens.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub terminal_id: String,
    pub share_id: String,
    pub tab_name: String,
    pub cli_type: String,
    pub invites: Vec<Invite>,
}

/// One person's access to one tab.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CreateError {
    /// A plain shell is never shared.
    Shell,
    BadName,
    /// The share was loaded from storage and the host has not resumed it.
    Paused,
    TooManyInvites,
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
            Self::Random => "no random bytes from the operating system",
        })
    }
}

/// The token does not open this share. Deliberately says nothing about why.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refused;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuestRef {
    pub terminal_id: String,
    pub share_id: String,
    pub invite_id: String,
    pub name: String,
}

/// What the host is told. Per invite, `Connected` and `Disconnected` always alternate;
/// `Replaced` comes in between and means "still connected, but from a new connection".
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ShareEvent {
    Connected(GuestRef),
    Replaced(GuestRef),
    /// `reason` is empty when the guest left by itself or broke the protocol.
    Disconnected(GuestRef, Option<EndReason>),
    /// Something that is saved changed: read [`Registry::stored`] again.
    Changed,
}

#[derive(Clone, Debug)]
pub struct ShareState {
    pub share: Share,
    pub paused: bool,
    /// Ids of the invites with an open connection.
    pub connected: Vec<String>,
}

struct Entry {
    share: Share,
    paused: bool,
    status: watch::Sender<Option<Status>>,
    history: watch::Sender<Arc<Vec<HistoryItem>>>,
}

impl Entry {
    fn new(share: Share, paused: bool) -> Self {
        Self {
            share,
            paused,
            status: watch::channel(None).0,
            history: watch::channel(Arc::default()).0,
        }
    }
}

struct Live {
    connection: u64,
    kill: watch::Sender<Option<EndReason>>,
}

#[derive(Default)]
struct Inner {
    /// By share id.
    shares: HashMap<String, Entry>,
    /// Open connections by invite id.
    live: HashMap<String, Live>,
    /// Plain tokens by invite id, only for invites created in this run.
    tokens: HashMap<String, Token>,
    next_connection: u64,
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

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Always called with the lock held, so events come in the order things happened.
    fn emit(&self, event: ShareEvent) {
        let _ = self.events.send(event);
    }

    /// After `RecvError::Lagged`, read [`Registry::states`] and [`Registry::stored`] again.
    pub fn subscribe(&self) -> broadcast::Receiver<ShareEvent> {
        self.events.subscribe()
    }

    /// Adds shares saved by an earlier run. They stay paused until [`Registry::resume`].
    pub fn load(&self, saved: Vec<Share>) {
        let mut inner = self.lock();
        for share in saved {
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

    pub fn states(&self) -> Vec<ShareState> {
        let inner = self.lock();
        inner
            .shares
            .values()
            .map(|e| ShareState {
                share: e.share.clone(),
                paused: e.paused,
                connected: e
                    .share
                    .invites
                    .iter()
                    .filter(|i| inner.live.contains_key(&i.id))
                    .map(|i| i.id.clone())
                    .collect(),
            })
            .collect()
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
        let existing = inner
            .shares
            .values()
            .find(|e| e.share.terminal_id == new.terminal_id)
            .map(|e| e.share.share_id.clone());
        let share_id = existing.unwrap_or(new_share_id);
        let entry = inner.shares.entry(share_id.clone()).or_insert_with(|| {
            Entry::new(
                Share {
                    terminal_id: new.terminal_id.to_string(),
                    share_id: share_id.clone(),
                    tab_name: String::new(),
                    cli_type: String::new(),
                    invites: Vec::new(),
                },
                false,
            )
        });
        if entry.paused {
            return Err(CreateError::Paused);
        }
        if entry.share.invites.iter().filter(|i| i.revoked_at.is_none()).count() >= MAX_INVITES {
            return Err(CreateError::TooManyInvites);
        }
        entry.share.tab_name = new.tab_name.to_string();
        entry.share.cli_type = new.cli_type.to_string();
        let invite_id = invite.id.clone();
        entry.share.invites.push(invite);
        inner.tokens.insert(invite_id.clone(), token.clone());
        self.emit(ShareEvent::Changed);
        Ok(NewInvite { share_id, invite_id, token })
    }

    /// The plain token again, so the host can copy it a second time. Only for invites created in
    /// this run and still usable.
    pub fn token(&self, invite_id: &str) -> Option<Token> {
        self.lock().tokens.get(invite_id).cloned()
    }

    /// Makes a share loaded from storage live. False when there is no such paused share.
    pub fn resume(&self, share_id: &str) -> bool {
        match self.lock().shares.get_mut(share_id) {
            Some(entry) if entry.paused => {
                entry.paused = false;
                true
            }
            _ => false,
        }
    }

    /// Invalidates one invite and cuts its connection. False when there was nothing to revoke.
    pub fn revoke(&self, share_id: &str, invite_id: &str) -> bool {
        let mut inner = self.lock();
        let Some(invite) = inner
            .shares
            .get_mut(share_id)
            .and_then(|e| e.share.invites.iter_mut().find(|i| i.id == invite_id && i.revoked_at.is_none()))
        else {
            return false;
        };
        invite.revoked_at = Some(now_ms());
        inner.tokens.remove(invite_id);
        inner.cut(invite_id, EndReason::Revoked);
        self.emit(ShareEvent::Changed);
        true
    }

    /// Ends the whole share: every token stops working and every guest is cut.
    pub fn end(&self, share_id: &str) -> bool {
        let mut inner = self.lock();
        let Some(entry) = inner.shares.remove(share_id) else {
            return false;
        };
        for invite in &entry.share.invites {
            inner.tokens.remove(&invite.id);
            inner.cut(&invite.id, EndReason::Ended);
        }
        self.emit(ShareEvent::Changed);
        true
    }

    /// Checks a token and, in the same step, registers the connection. An older connection of the
    /// same invite is told `replaced` and cut. Dropping the [`Guest`] ends the registration.
    pub fn authenticate(&self, share_id: &str, token: &str) -> Result<Guest, Refused> {
        let hashed = hash(token);
        let mut inner = self.lock();
        let entry = inner.shares.get(share_id).filter(|e| !e.paused).ok_or(Refused)?;
        // Every hash is compared, so the time does not tell which one was close.
        let mut found = None;
        for invite in &entry.share.invites {
            if ct_eq(&invite.token_hash, &hashed) && invite.revoked_at.is_none() {
                found = Some(invite);
            }
        }
        let invite = found.ok_or(Refused)?;
        let who = GuestRef {
            terminal_id: entry.share.terminal_id.clone(),
            share_id: share_id.to_string(),
            invite_id: invite.id.clone(),
            name: invite.name.clone(),
        };
        let (kill, killed) = watch::channel(None);
        let (tab_name, cli_type) = (entry.share.tab_name.clone(), entry.share.cli_type.clone());
        let (status, history) = (entry.status.subscribe(), entry.history.subscribe());

        inner.next_connection += 1;
        let connection = inner.next_connection;
        let older = inner.live.insert(who.invite_id.clone(), Live { connection, kill });
        self.emit(match older {
            Some(older) => {
                older.kill.send_replace(Some(EndReason::Replaced));
                ShareEvent::Replaced(who.clone())
            }
            None => ShareEvent::Connected(who.clone()),
        });
        Ok(Guest {
            who,
            tab_name,
            cli_type,
            killed,
            status,
            history,
            reason: None,
            connection,
            registry: self.clone(),
        })
    }

    /// Only the newest value is kept; a guest who joins later gets it too. False when the
    /// terminal is not shared.
    pub fn publish_status(&self, terminal_id: &str, status: Option<Status>) -> bool {
        let inner = self.lock();
        let entry = inner.shares.values().find(|e| e.share.terminal_id == terminal_id);
        entry.map(|e| e.status.send_replace(status)).is_some()
    }

    /// The whole list each time, with the same rules as [`Registry::publish_status`].
    pub fn publish_history(&self, terminal_id: &str, items: Vec<HistoryItem>) -> bool {
        let inner = self.lock();
        let entry = inner.shares.values().find(|e| e.share.terminal_id == terminal_id);
        entry.map(|e| e.history.send_replace(Arc::new(items))).is_some()
    }
}

impl Inner {
    /// The slot itself is freed by the connection when it is really gone (see `Guest::drop`).
    fn cut(&self, invite_id: &str, reason: EndReason) {
        if let Some(live) = self.live.get(invite_id) {
            live.kill.send_replace(Some(reason));
        }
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
    /// Set by the server before it lets go, for `ShareEvent::Disconnected`.
    pub reason: Option<EndReason>,
    connection: u64,
    registry: Registry,
}

impl Drop for Guest {
    fn drop(&mut self) {
        let mut inner = self.registry.lock();
        // A replaced connection no longer owns the slot and must not report the new one as gone.
        if inner.live.get(&self.who.invite_id).is_some_and(|l| l.connection == self.connection) {
            inner.live.remove(&self.who.invite_id);
            self.registry.emit(ShareEvent::Disconnected(self.who.clone(), self.reason));
        }
    }
}

/// The app leaves the type out for a plain shell, so an empty one counts as a shell.
fn is_shell(cli_type: &str) -> bool {
    let cli_type = cli_type.trim();
    cli_type.is_empty() || cli_type.eq_ignore_ascii_case("shell")
}

fn hash(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

fn random_id<const BYTES: usize>() -> Result<String, CreateError> {
    let mut bytes = [0u8; BYTES];
    rand::rngs::OsRng.try_fill_bytes(&mut bytes).map_err(|_| CreateError::Random)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_share<'a>(terminal_id: &'a str, guest_name: &'a str) -> NewShare<'a> {
        NewShare { terminal_id, tab_name: "api", cli_type: "claude", guest_name }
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
            invites: Vec::new(),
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
        assert_eq!(registry.states()[0].connected, [invite.invite_id.clone()]);

        registry.end(&invite.share_id);
        assert_eq!(events.try_recv().unwrap(), ShareEvent::Changed);
        second.reason = Some(EndReason::Ended);
        drop(second);
        assert_eq!(events.try_recv().unwrap(), ShareEvent::Disconnected(who, Some(EndReason::Ended)));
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
