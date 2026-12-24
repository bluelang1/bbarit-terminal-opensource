//! View-only sharing of one terminal tab with invited guests (collab stage 2).
//!
//! `registry` holds who may watch what, `server` is the small HTTP + WebSocket server guests
//! reach through a tunnel. Guests can only watch: the server reads exactly one message from
//! them, the token, and closes the connection on anything after it.
//!
//! Nothing calls this yet. The tunnel, the saved invites and the Tauri commands are a later
//! change, which removes the `dead_code` allowance below.
#![allow(dead_code)]

pub mod registry;
pub mod server;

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
    /// The server is stopping (the app quits, the last share ended).
    Closing,
    /// The guest could not keep up with the output.
    Slow,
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

        let mut kinds = Vec::new();
        for sample in fixture["server"].as_array().unwrap() {
            let msg: ServerMsg = serde_json::from_value(sample.clone()).unwrap();
            assert_eq!(&serde_json::to_value(&msg).unwrap(), sample);
            kinds.push(sample["t"].as_str().unwrap());
        }
        assert_eq!(kinds, ["hello", "snapshot", "out", "size", "status", "history", "end"]);

        let client = fixture["client"].as_array().unwrap();
        assert_eq!(client.len(), 1);
        let msg: ClientMsg = serde_json::from_value(client[0].clone()).unwrap();
        assert_eq!(serde_json::to_value(&msg).unwrap(), client[0]);
    }

    #[test]
    fn end_reasons_and_null_status_use_the_agreed_words() {
        let words: Vec<Value> = [
            EndReason::Ended,
            EndReason::Revoked,
            EndReason::Replaced,
            EndReason::Closing,
            EndReason::Slow,
            EndReason::Refused,
        ]
        .iter()
        .map(|r| serde_json::to_value(r).unwrap())
        .collect();
        assert_eq!(words, ["ended", "revoked", "replaced", "closing", "slow", "refused"]);
        assert_eq!(
            serde_json::to_string(&ServerMsg::Status { status: None }).unwrap(),
            r#"{"t":"status","status":null}"#
        );
    }
}
