//! View-only sharing of one terminal tab with invited guests (collab stage 2).
//!
//! `registry` holds who may watch what, `server` is the small HTTP + WebSocket server guests
//! reach through a tunnel. Guests can only watch: the server reads exactly one message from
//! them, the token, and closes the connection on anything after it.
//!
//! `host` runs both on the host's side: it starts and stops the server and the tunnel (`tunnel`)
//! with the shares, and keeps the saved invites (`store`) up to date. `source` and `assets` give
//! the server the app's terminals and the guest page; `commands` is what the app's windows call.
//! `install` tells the window how cloudflared, which the tunnel needs, can be installed here.
//!
//! `foreground` tells whether a tab shows its shell. The host starts nothing then, and pauses a
//! live share after two looks, a second apart. That does not work on Windows, and another program
//! in front is not the shell, so the frontend calls `share_pause` as well when the agent's reports
//! say that it quit. The frontend alone calls `share_end_for_terminal` when a tab closes: Rust
//! cannot tell that from a restart, which closes and starts a terminal under the same id.

mod assets;
pub mod commands;
mod connection;
pub(crate) mod foreground;
mod host;
mod install;
mod lobby;
mod network;
pub mod registry;
pub mod server;
mod source;
mod store;
mod tls;
mod tunnel;

pub use store::KV_KEY;

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u8 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StatusKind {
    Working,
    Blocked,
    Done,
    Idle,
}

/// What the agent in the shared tab is doing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Status {
    pub state: StatusKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

/// One earlier request in the shared tab.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HistoryItem {
    pub id: String,
    /// Milliseconds since the epoch.
    pub at: i64,
    pub name: String,
    pub host: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automatic: Option<bool>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

/// Why the server ends a connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EndReason {
    /// The host stopped sharing the tab.
    Ended,
    /// The host revoked this invite.
    Revoked,
    /// The same invite connected again somewhere else.
    Replaced,
    /// The server is stopping (the app quits, the last share ended) or the host paused the share.
    /// The token stays valid.
    Closing,
    /// The guest could not keep up with the output.
    Slow,
    /// This invite connected too often, or there are too many guests. Worth trying again in a
    /// minute; the token stays valid.
    Busy,
    /// No valid token.
    Refused,
}

/// Everything the server sends. The keys are shared with the guest page through
/// `src/share/protocolFixture.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ServerMsg {
    Hello { v: u8, guest: String, host: String, tab: String, cli: String },
    Snapshot { cols: u16, rows: u16, decset: Vec<u16>, data: String },
    Out { data: String },
    Size { cols: u16, rows: u16 },
    Status { status: Option<Status> },
    History { items: Vec<HistoryItem> },
    End { reason: EndReason },
}

/// The only message a guest may send, once. No `Debug`: it holds the token.
#[derive(Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
pub enum ClientMsg {
    Auth { v: u8, token: String },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../../../src/share/protocolFixture.json");

    #[test]
    fn fixture_round_trips_and_has_one_sample_per_message() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();

        let server = fixture["server"].as_object().unwrap();
        for (kind, sample) in server {
            assert_eq!(&sample["t"], kind);
            let msg: ServerMsg = serde_json::from_value(sample.clone()).unwrap();
            assert_eq!(&serde_json::to_value(&msg).unwrap(), sample);
        }
        let mut kinds: Vec<_> = server.keys().map(String::as_str).collect();
        kinds.sort_unstable();
        assert_eq!(kinds, ["end", "hello", "history", "out", "size", "snapshot", "status"]);

        let client = fixture["client"].as_object().unwrap();
        assert_eq!(client.len(), 1);
        let msg: ClientMsg = serde_json::from_value(client["auth"].clone()).unwrap();
        assert_eq!(serde_json::to_value(&msg).unwrap(), client["auth"]);
    }

    #[test]
    fn states_and_reasons_are_the_fixture_words() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        // Word to variant and back, then variant to word, so neither side has an extra one.
        for word in fixture["statusStates"].as_array().unwrap() {
            let state: StatusKind = serde_json::from_value(word.clone()).unwrap();
            assert_eq!(&serde_json::to_value(state).unwrap(), word);
        }
        for word in fixture["endReasons"].as_array().unwrap() {
            let reason: EndReason = serde_json::from_value(word.clone()).unwrap();
            assert_eq!(&serde_json::to_value(reason).unwrap(), word);
        }
        let states = [StatusKind::Working, StatusKind::Blocked, StatusKind::Done, StatusKind::Idle];
        assert_eq!(serde_json::to_value(states).unwrap(), fixture["statusStates"]);
        let reasons = [
            EndReason::Ended,
            EndReason::Revoked,
            EndReason::Replaced,
            EndReason::Closing,
            EndReason::Slow,
            EndReason::Refused,
            EndReason::Busy,
        ];
        assert_eq!(serde_json::to_value(reasons).unwrap(), fixture["endReasons"]);
        assert_eq!(
            serde_json::to_string(&ServerMsg::Status { status: None }).unwrap(),
            r#"{"t":"status","status":null}"#
        );
    }
}
