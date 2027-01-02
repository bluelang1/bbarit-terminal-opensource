//! Sharing of one terminal tab with invited guests (collab stages 2 and 3).
//!
//! `registry` holds who may watch what, `server` is the small HTTP + WebSocket server guests
//! reach through a tunnel. Guests watch, chat, and may ask for something to be typed when the
//! host allows it: `talk` checks and remembers that, by the rules for texts and names in `words`.
//! Nothing in here types anything. A request goes to the app's main window, which decides.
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
mod emoji;
mod foreground;
mod host;
mod install;
mod lobby;
mod network;
pub mod registry;
pub mod server;
mod source;
mod store;
mod talk;
mod tls;
mod tunnel;
mod words;

pub use store::KV_KEY;

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u8 = 2;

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

/// What became of a guest's request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequestState {
    Queued,
    Sent,
    Refused,
}

/// Why a request was not typed, or a chat message or a reaction not passed on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RefusedReason {
    /// The host does not allow it, or muted this guest.
    NotAllowed,
    /// The agent is waiting for an approval.
    Blocked,
    /// The host kept typing.
    Typing,
    /// The host's app could not take or type it.
    NoWriter,
    /// The share paused or ended, or requests were switched off, while it waited.
    Cancelled,
    /// This guest has enough requests waiting. Of a `react`: the message, its room or this guest has
    /// all the reactions there can be.
    QueueFull,
    NoAgent,
    Invalid,
    TooLong,
    Rate,
    /// These four answer a `cancel` or a `send`, and the last one a `react` too; nothing else. It went
    /// in, or is going in now.
    #[serde(rename = "tooLate")]
    TooLate,
    /// Another request is before it.
    #[serde(rename = "notHead")]
    NotHead,
    /// Something is in the way that a click does not end.
    #[serde(rename = "notNow")]
    NotNow,
    /// It is not in the line. Of a `react`: the message is not kept any more, or not for this guest to
    /// see, which is not told apart.
    #[serde(rename = "gone")]
    Gone,
}

/// The requests that wait in the shared tab.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Queue {
    /// Our ids, in the order of the line.
    pub ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<QueueHead>,
}

/// The first of the line.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueHead {
    #[serde(rename = "ref")]
    pub reference: String,
    /// The host's app would take a `send` of its author now.
    pub author_can_send: bool,
}

/// One earlier request in the shared tab.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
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
    /// The participant who sent it; the host has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// The guest chose the name itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub common: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<RequestState>,
    /// Only for one that was refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<RefusedReason>,
}

/// Without what somebody wrote.
impl std::fmt::Debug for HistoryItem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HistoryItem").field("id", &self.id).field("status", &self.status).finish_non_exhaustive()
    }
}

/// A guest who is connected now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Person {
    pub id: String,
    pub name: String,
    /// Present when the guest chose the name itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub common: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRoom {
    All,
    /// Between one guest and the host.
    Host,
}

/// Who wrote a message, or reacted to one. The name is the one of that moment.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatAuthor {
    /// A participant's, or "host".
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub common: Option<bool>,
}

/// One emoji on a chat message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reaction {
    pub emoji: String,
    /// Everybody who chose it, in the order they did. Never empty.
    pub by: Vec<ChatAuthor>,
}

/// One person reacted to a message, or took it back.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactionChange {
    /// The message.
    #[serde(rename = "ref")]
    pub reference: String,
    pub emoji: String,
    pub on: bool,
    pub by: ChatAuthor,
}

/// Without what somebody chose.
impl std::fmt::Debug for ReactionChange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReactionChange").field("ref", &self.reference).field("on", &self.on).finish_non_exhaustive()
    }
}

/// A message between people. Never typed anywhere.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatItem {
    pub id: String,
    pub at: i64,
    pub room: ChatRoom,
    pub from: ChatAuthor,
    pub text: String,
    /// In the order of their first use.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<Reaction>,
}

/// Without what somebody wrote.
impl std::fmt::Debug for ChatItem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatItem").field("id", &self.id).field("room", &self.room).finish_non_exhaustive()
    }
}

/// Why the server ends a connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EndReason {
    /// The host stopped sharing the tab.
    Ended,
    /// The host revoked this invite, or threw this guest out.
    Revoked,
    /// The same invite connected again somewhere else.
    Replaced,
    /// The server is stopping (the app quits, the last share ended) or the host paused the share.
    /// The token stays valid.
    Closing,
    /// The guest could not keep up with the output.
    Slow,
    /// This invite connected too often, or there are too many guests, or the common invite takes
    /// nobody new until the host opens it again. Worth trying again later; the token stays valid.
    Busy,
    /// No valid token.
    Refused,
    /// The common token needs a usable name; the token stays valid.
    Name,
}

/// Everything the server sends. The keys are shared with the guest page through
/// `src/share/protocolFixture.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ServerMsg {
    Hello {
        v: u8,
        guest: String,
        host: String,
        tab: String,
        cli: String,
        /// This guest's participant id.
        you: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        common: Option<bool>,
        /// This server takes `cancel` and `send`. A page must not send them to one without this:
        /// an unknown message ends the connection.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        queue: Option<bool>,
        /// The same for `react`. A field added to that later needs a mark of its own.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        react: Option<bool>,
    },
    Snapshot { cols: u16, rows: u16, decset: Vec<u16>, data: String },
    Out { data: String },
    Size { cols: u16, rows: u16 },
    Status { status: Option<Status> },
    History { items: Vec<HistoryItem> },
    Queue(Queue),
    /// `nudge`: this server takes that message, and from this guest. A page must not send it to one
    /// that says nothing of it: an unknown message ends the connection.
    Perm {
        request: bool,
        chat: bool,
        #[serde(default)]
        nudge: bool,
    },
    People { list: Vec<Person> },
    Typing { ids: Vec<String> },
    Result {
        /// The guest's own id of what this answers; for `cancel` and `send` their `ref`.
        id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<RefusedReason>,
        /// Our id of it; for `react` that of the message.
        #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
        reference: Option<String>,
    },
    /// The answer to a `nudge`. `wait`: seconds until this guest may call (again). 0 with a no:
    /// there is nothing to answer, or the host does not want to be called.
    Nudge { ok: bool, wait: u32 },
    Chats { items: Vec<ChatItem> },
    Chat { item: ChatItem },
    /// To everybody who may see the message, and before the `result` of who did it.
    Reaction(ReactionChange),
    End { reason: EndReason },
}

/// What a guest may send: `auth` once and first, the others after it. No `Debug`: it holds the
/// token.
#[derive(Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
pub enum ClientMsg {
    Auth {
        v: u8,
        token: String,
        /// A key the page made for itself. Tells people with the common token apart.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        guest: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    Request { id: String, text: String },
    Chat { id: String, room: ChatRoom, text: String },
    /// `on` says how it should be, so the same one twice changes nothing. `ref`: our id of the message.
    React {
        id: String,
        #[serde(rename = "ref")]
        reference: String,
        emoji: String,
        on: bool,
    },
    Typing { on: bool },
    /// Calls the host, who has to answer the agent. With braces, or serde would let other fields by.
    Nudge {},
    /// Takes the guest's own request out of the line. `ref`: our id of it.
    Cancel {
        #[serde(rename = "ref")]
        reference: String,
    },
    /// Wants the guest's own request typed now. Only the first of the line can be.
    Send {
        #[serde(rename = "ref")]
        reference: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::DeserializeOwned;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../../../src/share/protocolFixture.json");

    #[test]
    fn fixture_round_trips_and_has_one_sample_per_message() {
        fn check<T: Serialize + DeserializeOwned>(samples: &Value, expected: &[&str]) {
            let samples = samples.as_object().unwrap();
            for (kind, sample) in samples {
                assert_eq!(&sample["t"], kind);
                let msg: T = serde_json::from_value(sample.clone()).unwrap_or_else(|e| panic!("{kind}: {e}"));
                assert_eq!(&serde_json::to_value(&msg).unwrap(), sample);
            }
            let mut kinds: Vec<_> = samples.keys().map(String::as_str).collect();
            kinds.sort_unstable();
            assert_eq!(kinds, expected);
        }
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        check::<ServerMsg>(
            &fixture["server"],
            &[
                "chat", "chats", "end", "hello", "history", "nudge", "out", "people", "perm", "queue", "reaction",
                "result", "size", "snapshot", "status", "typing",
            ],
        );
        check::<ClientMsg>(&fixture["client"], &["auth", "cancel", "chat", "nudge", "react", "request", "send", "typing"]);
        assert!(serde_json::from_str::<ClientMsg>(r#"{"t":"nudge","text":"x"}"#).is_err());
        let older = serde_json::from_str(r#"{"t":"perm","request":true,"chat":true}"#).unwrap();
        assert_eq!(ServerMsg::Perm { request: true, chat: true, nudge: false }, older);
    }

    #[test]
    fn states_and_reasons_are_the_fixture_words() {
        /// Word to variant and back, then variant to word, so neither side has an extra one.
        fn check<T: Serialize + DeserializeOwned>(words: &Value, all: &[T]) {
            for word in words.as_array().unwrap() {
                let known: T = serde_json::from_value(word.clone()).unwrap();
                assert_eq!(&serde_json::to_value(known).unwrap(), word);
            }
            assert_eq!(&serde_json::to_value(all).unwrap(), words);
        }
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        use {EndReason as E, RefusedReason as R};
        check(
            &fixture["statusStates"],
            &[StatusKind::Working, StatusKind::Blocked, StatusKind::Done, StatusKind::Idle],
        );
        check(
            &fixture["endReasons"],
            &[E::Ended, E::Revoked, E::Replaced, E::Closing, E::Slow, E::Refused, E::Busy, E::Name],
        );
        check(&fixture["requestStates"], &[RequestState::Queued, RequestState::Sent, RequestState::Refused]);
        check(
            &fixture["refusedReasons"],
            &[
                R::NotAllowed, R::Blocked, R::Typing, R::NoWriter, R::Cancelled, R::QueueFull, R::NoAgent, R::Invalid,
                R::TooLong, R::Rate,
            ],
        );
        check(&fixture["lineReasons"], &[R::TooLate, R::NotHead, R::NotNow, R::Gone]);
        assert_eq!(
            serde_json::to_string(&ServerMsg::Status { status: None }).unwrap(),
            r#"{"t":"status","status":null}"#
        );
    }

    #[test]
    fn a_guest_message_has_no_field_we_do_not_know() {
        for bad in [
            r#"{"t":"request","id":"c1","text":"x","name":"Host"}"#,
            r#"{"t":"chat","id":"c1","text":"x"}"#,
            r#"{"t":"chat","id":"c1","room":"direct","text":"x"}"#,
            r#"{"t":"typing","on":1}"#,
            r#"{"t":"input","text":"ls"}"#,
            r#"{"t":"cancel","ref":"rq1","by":"host"}"#,
            r#"{"t":"send","id":"rq1"}"#,
            r#"{"t":"react","id":"c1","ref":"m1","emoji":"👍","on":true,"name":"Host"}"#,
            r#"{"t":"react","id":"c1","ref":"m1","emoji":"👍","on":true,"by":{"id":"host","name":"Host"}}"#,
            r#"{"t":"react","id":"c1","ref":"m1","emoji":"👍"}"#,
            r#"{"t":"react","id":"c1","ref":"m1","emoji":"👍","on":"yes"}"#,
            r#"{"t":"react","ref":"m1","emoji":"👍","on":true}"#,
        ] {
            assert!(serde_json::from_str::<ClientMsg>(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn debug_output_does_not_quote_anybody() {
        let (text, name) = ("private words".to_string(), "Mina".to_string());
        let from = ChatAuthor { id: "p1".into(), name, host: None, common: None };
        let reactions = vec![Reaction { emoji: "👍".into(), by: vec![from.clone()] }];
        let change = ReactionChange { reference: "m2".into(), emoji: "👍".into(), on: true, by: from.clone() };
        let chat = ChatItem { id: "m1".into(), at: 1, room: ChatRoom::Host, from, text: text.clone(), reactions };
        let history = HistoryItem { id: "r1".into(), text, ..HistoryItem::default() };
        let printed = format!(
            "{:?} {:?} {:?}",
            ServerMsg::Chat { item: chat },
            ServerMsg::History { items: vec![history] },
            ServerMsg::Reaction(change)
        );
        assert!(["m1", "r1", "m2"].iter().all(|id| printed.contains(id)), "{printed}");
        assert!(["private", "👍", "Mina"].iter().all(|word| !printed.contains(word)), "{printed}");
    }
}
