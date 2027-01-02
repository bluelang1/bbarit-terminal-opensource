//! Requests, chat and the common token, from the socket of a guest to what the window is told.

use super::super::super::talk::{GateReason, RequestsFrom};
use super::super::super::RefusedReason;
use super::super::host_talk::{program, CommonInvitation, Gate};
use super::*;

const SHUT: fn(GateReason) -> Gate = |reason| Gate { ok: false, reason: Some(reason) };

impl Rig {
    async fn common(&self, terminal_id: &str, max: Option<usize>) -> Result<CommonInvitation, ShareError> {
        self.host.create_common(guest(terminal_id, false), max).await
    }

    /// What the window was told about requests so far.
    fn requests(&self) -> Vec<Value> {
        locked(&self.told).iter().filter(|news| news["requestId"].is_string()).cloned().collect()
    }

    /// The id of the request with this number, counted from 1.
    async fn request(&self, number: usize) -> String {
        self.until("a request", |r| r.requests().len() >= number).await;
        self.requests()[number - 1]["requestId"].as_str().unwrap().to_string()
    }
}

/// With the common token, as somebody with a key of his own.
async fn join_common(at: &CommonInvitation, person: u32, name: &str) -> Client {
    let guest = format!("guest-key-of-g{person}-aaaaaaaaaa");
    let auth = json!({ "t": "auth", "v": 2, "token": at.token, "guest": guest, "name": name });
    join_with(port(&at.link), &at.link, auth).await
}

async fn say(client: &mut Client, message: Value) {
    client.send(Frame::text(message.to_string())).await.unwrap();
}

/// Everything a guest is sent on the way in.
async fn welcome(client: &mut Client) -> Vec<Value> {
    let seen = read_until(client, |m| m["t"] == "chats").await;
    assert_strict(&seen);
    seen
}

async fn answer(client: &mut Client, id: &str) -> Value {
    let seen = read_until(client, |m| m["t"] == "result" && m["id"] == id).await;
    assert_strict(&seen);
    seen.last().unwrap().clone()
}

async fn chat_with(client: &mut Client, text: &str) -> Vec<Value> {
    let seen = read_until(client, |m| m["t"] == "chat" && m["item"]["text"] == text).await;
    assert_strict(&seen);
    seen
}

fn is_participant_id(id: &Value) -> bool {
    let id = id.as_str().unwrap();
    let word = id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    (1..=32).contains(&id.len()) && word && id != "host"
}

/// What the page of the guest insists on.
fn assert_strict(messages: &[Value]) {
    for message in messages {
        match message["t"].as_str().unwrap() {
            // The only field that may be null.
            "status" => continue,
            "hello" => assert!(is_participant_id(&message["you"]), "{message}"),
            "people" => {
                let list = message["list"].as_array().unwrap();
                assert!(list.iter().all(|p| is_participant_id(&p["id"])), "{message}");
            }
            "typing" => assert!(message["ids"].as_array().unwrap().iter().all(is_participant_id), "{message}"),
            "chat" => assert_item(&message["item"]),
            "chats" => message["items"].as_array().unwrap().iter().for_each(assert_item),
            "reaction" => assert_author(&message["by"]),
            _ => {}
        }
        assert!(!message.to_string().contains(":null"), "{message}");
    }
}

fn assert_item(item: &Value) {
    assert_author(&item["from"]);
    for reaction in item["reactions"].as_array().into_iter().flatten() {
        let by = reaction["by"].as_array().unwrap();
        assert!(!by.is_empty() && reaction["emoji"].is_string(), "{item}");
        by.iter().for_each(assert_author);
    }
}

fn assert_author(from: &Value) {
    let host = from["id"] == "host";
    assert_eq!(from.get("host"), host.then_some(&json!(true)), "{from}");
    assert!(host || is_participant_id(&from["id"]), "{from}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reaction_reaches_the_guests_the_window_and_who_comes_later() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.host.set_host_name("Host".into());
    let mina = rig.invite("t1", false).await.unwrap();
    let common = rig.common("t1", None).await.unwrap();
    let share = &mina.share_id;
    let mut one = join(&mina.link, &mina.token).await;
    assert_eq!(welcome(&mut one).await[0]["react"], true);
    let mut two = join_common(&common, 2, "Juno").await;
    let two_id = welcome(&mut two).await[0]["you"].clone();
    let message = rig.host.chat(share, None, "hello").unwrap().id;

    let react = json!({ "t": "react", "id": "c1", "ref": message, "emoji": "👍", "on": true });
    say(&mut two, react.clone()).await;
    let juno = json!({ "id": two_id, "name": "Juno", "common": true });
    let change = json!({ "t": "reaction", "ref": message, "emoji": "👍", "on": true, "by": juno });
    let mut seen = read_until(&mut two, |m| m["t"] == "result").await;
    assert_strict(&seen);
    seen.retain(|m| m["t"] == "reaction" || m["t"] == "result");
    assert_eq!(seen, [change.clone(), json!({ "t": "result", "id": "c1", "ok": true, "ref": message })]);
    assert_eq!(read_until(&mut one, |m| m["t"] == "reaction").await.last(), Some(&change));

    rig.host.react(share, &message, "👍", true).unwrap();
    let host = json!({ "id": "host", "name": "Host", "host": true });
    let seen = read_until(&mut one, |m| m["t"] == "reaction").await;
    assert_eq!(seen.last().unwrap()["by"], host);
    let told = |r: &Rig| locked(&r.told).iter().filter(|news| news["reaction"].is_object()).cloned().collect::<Vec<_>>();
    rig.until("two reactions", |r| told(r).len() == 2).await;
    let expected = json!({ "ref": message, "emoji": "👍", "on": true, "by": juno });
    assert_eq!(told(&rig)[0], json!({ "shareId": share, "reaction": expected }));

    let pills = json!([{ "emoji": "👍", "by": [juno, host] }]);
    let mut late = join_common(&common, 3, "Late").await;
    assert_eq!(welcome(&mut late).await.last().unwrap()["items"][0]["reactions"], pills);
    assert_eq!(serde_json::to_value(rig.host.chats(share).unwrap()).unwrap()[0]["reactions"], pills);

    let refused = |message: &str, emoji: &str| rig.host.react(share, message, emoji, true).unwrap_err().code;
    assert_eq!((refused(&message, "x"), refused("gone", "👍")), (ErrorCode::Invalid, ErrorCode::MessageGone));
    for emoji in ["❤", "😂", "😮", "😢", "🙏"] {
        rig.host.react(share, &message, emoji, true).unwrap();
    }
    assert_eq!(refused(&message, "🎉"), ErrorCode::ReactionsFull);
    assert_eq!(json!([ErrorCode::MessageGone, ErrorCode::ReactionsFull]), json!(["messageGone", "reactionsFull"]));

    // What no page of ours sends ends the connection, and nothing comes of it.
    for (person, field, value) in [
        (4, "ref", json!("a b")),
        (5, "ref", json!("")),
        (6, "id", json!("no id")),
        (7, "name", json!("Host")),
        (8, "on", json!(1)),
    ] {
        let mut client = join_common(&common, person, "Sora").await;
        welcome(&mut client).await;
        let mut wrong = react.clone();
        wrong["emoji"] = json!("🎉");
        wrong[field] = value;
        say(&mut client, wrong.clone()).await;
        let cut = async { while let Some(Ok(Frame::Text(_) | Frame::Ping(_) | Frame::Pong(_))) = client.next().await {} };
        assert!(timeout(PATIENCE, cut).await.is_ok(), "still open after {wrong}");
    }
    assert_eq!(rig.host.chats(share).unwrap()[0].reactions.len(), 6);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_goes_to_the_window_and_its_answer_back() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let mina = rig.invite("t1", false).await.unwrap();
    let mut one = join(&mina.link, &mina.token).await;
    let hello = welcome(&mut one).await.remove(0);
    assert_eq!((&hello["you"], &hello["guest"]), (&json!(mina.invite_id), &json!("Mina")));

    say(&mut one, json!({ "t": "request", "id": "c1", "text": "run it" })).await;
    assert_eq!(answer(&mut one, "c1").await, json!({ "t": "result", "id": "c1", "ok": false, "reason": "not-allowed" }));
    rig.allow(&mina.share_id, true).unwrap();
    read_until(&mut one, |m| m["t"] == "perm" && m["request"] == true).await;
    say(&mut one, json!({ "t": "request", "id": "c2", "text": "a\u{1b}[2J" })).await;
    assert_eq!(answer(&mut one, "c2").await["reason"], "invalid");
    assert!(rig.requests().is_empty());

    say(&mut one, json!({ "t": "request", "id": "c3", "text": "run it" })).await;
    let id = rig.request(1).await;
    let mut told = rig.requests().remove(0);
    assert!(told["at"].take().is_i64());
    let author = json!({ "id": mina.invite_id, "name": "Mina", "invite": "personal" });
    let expected = json!({
        "requestId": id, "shareId": mina.share_id, "terminalId": "t1", "at": null, "text": "run it",
        "author": author, "via": "web",
    });
    assert_eq!(told, expected);
    assert!(rig.host.answer_request(&id, None));
    assert_eq!(answer(&mut one, "c3").await, json!({ "t": "result", "id": "c3", "ok": true, "ref": id }));
    assert!(!rig.host.answer_request(&id, None), "only the first answer counts");
    assert_eq!(rig.share().participants[0].waiting, 1);
    // Refused by the tab: what the page gets, also when the history never has a row of it.
    rig.host.request_done(&id, Some(RefusedReason::NoAgent));
    assert_eq!(answer(&mut one, "c3").await, json!({ "t": "result", "id": "c3", "ok": false, "reason": "no-agent" }));
    assert_eq!(rig.share().participants[0].waiting, 0);

    // Nobody answers: the guest is told, and after that nobody may type it.
    let short = Duration::from_millis(50);
    rig.host.registry.set_patience(super::super::super::talk::Patience { answer: short, slot: PATIENCE, typing: PATIENCE });
    say(&mut one, json!({ "t": "request", "id": "c4", "text": "again" })).await;
    assert_eq!(answer(&mut one, "c4").await["reason"], "no-writer");
    assert!(!rig.host.answer_request(&rig.request(2).await, None));

    rig.host.pause(&mina.share_id).await.unwrap();
    assert!(!rig.share().allow_requests);
    assert_eq!(rig.allow(&mina.share_id, true).unwrap_err().code, ErrorCode::Paused);
    assert_eq!(rig.host.chat(&mina.share_id, None, "hi").unwrap_err().code, ErrorCode::Paused);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_window_reads_chat_again_after_it_missed_some_and_the_gate_stays_shut_without_a_look() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let common = rig.common("t1", None).await.unwrap();
    let share = &common.share_id;
    let mut juno = join_common(&common, 1, "Juno").await;
    let you = welcome(&mut juno).await[0]["you"].clone();
    let guest = json!({
        "terminalId": "t1", "shareId": share, "inviteId": "common", "name": "Juno", "participantId": you, "common": true,
    });
    rig.until("the notice", |r| locked(&r.told).contains(&json!({ "kind": "connected", "guest": guest }))).await;

    // The app is busy while more happens than is kept for it.
    let reload = json!({ "shareId": share, "reload": true });
    tokio::task::block_in_place(|| {
        let _busy = locked(&rig.host.telling);
        for _ in 0..600 {
            rig.host.registry.emit(ShareEvent::Changed);
        }
    });
    rig.until("the call to read again", |r| locked(&r.told).contains(&reload)).await;

    rig.allow(share, true).unwrap();
    let id = rig.taken(&mut juno, 1).await;
    rig.front.lost.store(true, SeqCst);
    assert_eq!(rig.host.request_gate(share, &id).await, SHUT(GateReason::Unknown));
    rig.front.lost.store(false, SeqCst);
    assert_eq!(rig.host.request_gate(share, &id).await.reason, None);
    juno.close(None).await.unwrap();
    let gone = json!({ "kind": "disconnected", "guest": guest, "reason": null });
    rig.until("the notice", |r| locked(&r.told).contains(&gone)).await;

    // Who was thrown out must not get back in because the list of them is lost.
    let mina = rig.invite("t1", false).await.unwrap();
    rig.host.kick(share, you.as_str().unwrap()).await.unwrap();
    rig.until("saved", |r| locked(&r.store.text).as_ref().is_some_and(|t| t.contains(&mina.invite_id))).await;
    let saved = locked(&rig.store.text).clone().unwrap();
    let mut saved: Value = serde_json::from_str(&saved).unwrap();
    assert!(store::decode(&saved.to_string())[0].common.is_some());
    for lost in [json!(null), json!("x"), json!(["x", 1]), json!({})] {
        saved["shares"][0]["kicked"] = lost;
        let share = store::decode(&saved.to_string()).remove(0);
        assert!(share.common.is_none() && share.invites.len() == 1);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_guest_is_told_which_limit_was_reached() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.host.set_host_name("Sora Kim".into());
    let common = rig.common("t1", Some(50)).await.unwrap();
    for name in ["", "sora  KIM", "admin", "\u{2800}", &"x".repeat(61)] {
        assert_eq!(end_reason(&mut join_common(&common, 1, name).await).await, "name", "{name:?}");
    }

    let mut guests = Vec::new();
    for person in 1..=10 {
        let mut guest = join_common(&common, person, "Juno").await;
        welcome(&mut guest).await;
        guests.push(guest);
    }
    let mut turned_away = false;
    // One more place every six seconds, if this computer is slow.
    for person in 11..16 {
        let mut guest = join_common(&common, person, "Juno").await;
        let seen = read_until(&mut guest, |m| m["t"] == "chats" || m["t"] == "end").await;
        turned_away |= seen.last().unwrap() == &json!({ "t": "end", "reason": "busy" });
    }
    assert!(turned_away, "all of them came in");
    let mut again = join_common(&common, 1, "").await;
    welcome(&mut again).await;
    assert_eq!(end_reason(&mut guests[0]).await, "replaced");

    rig.allow(&common.share_id, true).unwrap();
    rig.host.registry.set_patience(super::super::super::talk::Patience { answer: PATIENCE, slot: PATIENCE, typing: PATIENCE });
    let [_, one, two, three, ..] = &mut guests[..] else { unreachable!() };
    let ask = |id: &str, text: &str| json!({ "t": "request", "id": id, "text": text });
    let chat = |id: &str, text: &str| json!({ "t": "chat", "id": id, "room": "host", "text": text });
    say(one, ask("long", &"x".repeat(4_001))).await;
    assert_eq!(answer(one, "long").await["reason"], "too-long");
    say(one, chat("long", &"x".repeat(2_001))).await;
    assert_eq!(answer(one, "long").await["reason"], "too-long");
    for n in 1..=6 {
        say(two, chat(&format!("c{n}"), "hi")).await;
    }
    assert_eq!(answer(two, "c6").await["reason"], "rate");
    for n in 1..=3 {
        say(two, ask(&format!("r{n}"), "run it")).await;
    }
    sleep(Duration::from_millis(1_100)).await;
    say(two, ask("r4", "run it")).await;
    assert_eq!(answer(two, "r4").await["reason"], "queue-full");

    // The token was the first of 1,800 messages a minute.
    for _ in 0..1_798 {
        say(three, json!({ "t": "typing", "on": false })).await;
    }
    say(three, chat("last", "still here")).await;
    assert_eq!(answer(three, "last").await["ok"], true);
    say(three, json!({ "t": "typing", "on": false })).await;
    let cut = async { while let Some(Ok(Frame::Text(_) | Frame::Ping(_) | Frame::Pong(_))) = three.next().await {} };
    assert!(timeout(PATIENCE, cut).await.is_ok(), "one message too many");
}

#[tokio::test(flavor = "multi_thread")]
async fn what_one_guest_writes_to_the_host_no_other_guest_sees() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    rig.host.set_host_name("Host".into());
    let mina = rig.invite("t1", false).await.unwrap();
    let common = rig.common("t1", None).await.unwrap();
    assert_eq!((&common.share_id, &common.link), (&mina.share_id, &mina.link));
    let share = &mina.share_id;
    let mut one = join(&mina.link, &mina.token).await;
    welcome(&mut one).await;
    let mut two = join_common(&common, 2, "mina").await;
    let hello = welcome(&mut two).await.remove(0);
    assert_eq!((&hello["guest"], &hello["common"]), (&json!("mina (2)"), &json!(true)));
    let two_id = hello["you"].as_str().unwrap().to_string();
    let mut three = join_common(&common, 3, "Juno").await;
    let three_id = welcome(&mut three).await[0]["you"].as_str().unwrap().to_string();

    // A call goes to the window, while the agent waits for an answer and the share is live.
    let blocked = crate::share::Status { state: crate::share::StatusKind::Blocked, kind: None };
    assert!(rig.host.registry.publish_status("t1", Some(blocked)));
    for expected in [json!({ "t": "nudge", "ok": true, "wait": 30 }), json!({ "t": "nudge", "ok": false, "wait": 30 })] {
        say(&mut two, json!({ "t": "nudge" })).await;
        let answer = read_until(&mut two, |m| m["t"] == "nudge").await;
        assert_eq!(answer.last(), Some(&expected));
    }
    let author = json!({ "id": two_id, "name": "mina (2)", "invite": "common" });
    let call = json!({ "shareId": share, "terminalId": "t1", "question": 1, "author": author });
    rig.until("the call", |r| locked(&r.told).contains(&call)).await;
    assert_eq!(locked(&rig.told).iter().filter(|n| **n == call).count(), 1);

    // Typing is about a request, so it counts only while those are taken.
    rig.allow(share, true).unwrap();
    say(&mut two, json!({ "t": "typing", "on": true })).await;
    read_until(&mut three, |m| m["t"] == "typing" && m["ids"] == json!([two_id])).await;
    rig.until("typing", |r| locked(&r.told).iter().any(|n| n["ids"] == json!([two_id]))).await;

    say(&mut two, json!({ "t": "chat", "id": "c1", "room": "host", "text": "only for you" })).await;
    chat_with(&mut two, "only for you").await;
    rig.host.chat(share, Some(&two_id), "only for him").unwrap();
    chat_with(&mut two, "only for him").await;
    say(&mut one, json!({ "t": "chat", "id": "c1", "room": "all", "text": "hello" })).await;
    rig.until("three messages", |r| r.host.chats(share).unwrap().len() == 3).await;
    rig.host.chat(share, None, "to all").unwrap();
    let mut four = join_common(&common, 4, "Late").await;
    for seen in [chat_with(&mut one, "to all").await, chat_with(&mut three, "to all").await, welcome(&mut four).await] {
        let seen = json!(seen).to_string();
        assert!(seen.contains("hello") && !seen.contains("only for"), "{seen}");
    }
    let listed = serde_json::to_value(rig.host.chats(share).unwrap()).unwrap();
    assert_eq!((&listed[0]["room"], &listed[0]["peer"]), (&json!("direct"), &json!(two_id)));
    assert_eq!((&listed[3]["room"], &listed[3]["from"]), (&json!("all"), &json!({ "id": "host", "name": "Host", "host": true })));
    rig.until("four told", |r| locked(&r.told).iter().filter(|n| n["item"]["text"].is_string()).count() == 4).await;

    for (to, text, code) in [
        (None, "", ErrorCode::TextInvalid),
        (None, "a\u{7}", ErrorCode::TextInvalid),
        (None, &"x".repeat(2001), ErrorCode::TextTooLong),
        (Some("nobody"), "hi", ErrorCode::ParticipantNotFound),
    ] {
        assert_eq!(rig.host.chat(share, to, text).unwrap_err().code, code);
    }
    let saved_open = || store::decode(&locked(&rig.store.text).clone().unwrap())[0].common.as_ref().unwrap().open;
    assert!(saved_open());
    rig.host.mute(share, &three_id, true).await.unwrap();
    assert!(!saved_open(), "or a restart would let him in as somebody new");
    say(&mut three, json!({ "t": "chat", "id": "c9", "room": "all", "text": "me too" })).await;
    assert_eq!(answer(&mut three, "c9").await["ok"], false);
    rig.host.allow_chat(share, false).unwrap();
    assert_eq!(rig.host.chat(share, None, "hi").unwrap_err().code, ErrorCode::ChatOff);
    assert!(!rig.share().allow_chat);

    // Out for good, with a key of their own or an invite.
    rig.host.kick(share, &two_id).await.unwrap();
    assert_eq!(end_reason(&mut two).await, "revoked");
    assert_eq!(rig.host.kick(share, &two_id).await.unwrap_err().code, ErrorCode::ParticipantNotFound);
    assert_eq!(end_reason(&mut join_common(&common, 2, "Somebody").await).await, "refused");
    rig.host.kick(share, &mina.invite_id).await.unwrap();
    assert_eq!(end_reason(&mut one).await, "revoked");
    assert_eq!(rig.host.revoke(&mina.invite_id).await.unwrap_err().code, ErrorCode::NotFound, "that was done");

    let long = HistoryItem { id: "r1".into(), from: Some("p".repeat(500)), ..HistoryItem::default() };
    assert!(rig.host.publish("t1", None, Some(vec![long])));
    let seen = read_until(&mut three, |m| m["t"] == "history").await;
    assert!(seen.last().unwrap()["items"][0]["from"].as_str().unwrap().len() < 500);
    let state = rig.share();
    assert_eq!(state.participants.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["Juno", "Late"]);

    // Told and saved: no token, no key.
    let stored = locked(&rig.store.text).clone().unwrap();
    let told = format!("{:?}{:?}{stored}", rig.host.state(), locked(&rig.told));
    assert!(!told.contains("bbg_") && !told.contains("bbs_") && !told.contains("guest-key-of"));
}

#[tokio::test(flavor = "multi_thread")]
async fn whoever_sends_something_else_is_cut() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let common = rig.common("t1", None).await.unwrap();
    for (person, message) in [
        (1, json!({ "t": "auth", "v": 2, "token": common.token })),
        (2, json!({ "t": "input", "data": "ls\n" })),
        (3, json!({ "t": "chat", "id": "c1", "room": "all", "text": "hi", "from": "host" })),
        (4, json!({ "t": "request", "id": "no id", "text": "hi" })),
    ] {
        let mut client = join_common(&common, person, "Juno").await;
        welcome(&mut client).await;
        say(&mut client, message.clone()).await;
        let cut = async { while let Some(Ok(Frame::Text(_) | Frame::Ping(_) | Frame::Pong(_))) = client.next().await {} };
        assert!(timeout(PATIENCE, cut).await.is_ok(), "still open after {message}");
    }
    assert!(rig.host.chats(&common.share_id).unwrap().is_empty() && rig.requests().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_common_token_is_renewed_limited_and_turned_off() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let old = rig.common("t1", Some(2)).await.unwrap();
    let share = &old.share_id;
    let secret = rig.host.common_secret(share).unwrap().unwrap();
    assert_eq!((secret.link.as_ref(), &secret.token), (Some(&old.link), &old.token));
    let mut juno = join_common(&old, 1, "Juno").await;
    welcome(&mut juno).await;
    let mut other = join_common(&old, 2, "Other").await;
    welcome(&mut other).await;
    assert_eq!(end_reason(&mut join_common(&old, 3, "Third").await).await, "busy");
    rig.host.set_common_max(share, 3).await.unwrap();
    welcome(&mut join_common(&old, 3, "Third").await).await;

    let new = rig.common("t1", None).await.unwrap();
    assert_eq!((&new.share_id, rig.share().common.unwrap().max), (share, 3));
    assert_eq!(end_reason(&mut juno).await, "revoked");
    assert_eq!(end_reason(&mut join_common(&old, 1, "Juno").await).await, "refused");
    let mut juno = join_common(&new, 1, "Juno").await;
    welcome(&mut juno).await;

    // With a personal invite the share goes on, and without one it ends.
    let mina = rig.invite("t1", false).await.unwrap();
    rig.host.end_common(share).await.unwrap();
    assert_eq!(end_reason(&mut juno).await, "revoked");
    assert_eq!(rig.share().state, ShareState::Live);
    assert_eq!(rig.host.common_secret(share).err().unwrap().code, ErrorCode::CommonOff);
    assert_eq!(rig.host.end_common(share).await.unwrap_err().code, ErrorCode::CommonOff);
    assert_eq!(rig.host.set_common_max(share, 5).await.unwrap_err().code, ErrorCode::CommonOff);
    rig.common("t1", None).await.unwrap();
    rig.host.revoke(&mina.invite_id).await.unwrap();
    assert_eq!(rig.share().state, ShareState::Live);
    rig.host.end_common(share).await.unwrap();
    assert!(rig.host.state().shares.is_empty());
    assert_closed(origin(&new.link)).await;
    assert_eq!(rig.host.common_secret(share).err().unwrap().code, ErrorCode::NotFound);
    assert_eq!(rig.host.end_common(share).await.unwrap_err().code, ErrorCode::NotFound);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_share_with_only_a_common_token_is_there_after_a_restart() {
    let store = Arc::<Memory>::default();
    let first = rig_with(store.clone(), None);
    first.terminal("t1", PRINTS);
    let common = first.common("t1", Some(7)).await.unwrap();
    first.allow(&common.share_id, true).unwrap();
    drop(first);

    let rig = rig_with(store, None);
    rig.terminal("t1", PRINTS);
    rig.until("the saved share", |r| r.host.state().shares.len() == 1).await;
    let share = rig.share();
    assert_eq!((share.state, share.common.unwrap().max, share.allow_requests), (ShareState::Paused, 7, false));
    assert!(rig.host.common_secret(&common.share_id).unwrap().is_none(), "only a hash was saved");
    let link = rig.resume(&common.share_id, false).await.unwrap().link;
    assert!(!rig.share().allow_requests);
    welcome(&mut join_common(&CommonInvitation { link, ..common }, 1, "Juno").await).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_closed_door_is_shown_after_a_restart_and_whoever_knocks_may_try_again() {
    let store = Arc::<Memory>::default();
    let first = rig_with(store.clone(), None);
    first.terminal("t1", PRINTS);
    let common = first.common("t1", None).await.unwrap();
    let share = common.share_id.clone();
    welcome(&mut join_common(&common, 1, "Juno").await).await;
    first.host.set_common_open(&share, false).await.unwrap();
    drop(first);

    let rig = rig_with(store, None);
    rig.terminal("t1", PRINTS);
    // The first state with the share in it, not a later one.
    let shown = |r: &Rig| locked(&r.told).iter().find(|news| news["shares"][0].is_object()).cloned();
    rig.until("the saved share", |r| shown(r).is_some()).await;
    let shown = shown(&rig).unwrap()["shares"][0].take();
    assert_eq!((&shown["state"], &shown["common"]["open"]), (&json!("paused"), &json!(false)));

    let link = rig.resume(&share, false).await.unwrap().link;
    let wrong = CommonInvitation { share_id: share.clone(), link: link.clone(), token: "bbg_tok-of-nobody".into() };
    let common = CommonInvitation { link, ..common };
    // After `refused` the page would forget a token that is good again once the door opens.
    assert_eq!(end_reason(&mut join_common(&common, 1, "Juno").await).await, "busy");
    assert_eq!(end_reason(&mut join_common(&wrong, 1, "Juno").await).await, "refused");
    rig.host.set_common_open(&share, true).await.unwrap();
    welcome(&mut join_common(&common, 1, "Juno").await).await;
    let saved = store::decode(&locked(&rig.store.text).clone().unwrap()).remove(0);
    assert!(saved.common.unwrap().open && rig.share().common.unwrap().open);

    let code = |result: Result<(), ShareError>| result.unwrap_err().code;
    assert_eq!(code(rig.host.set_common_open("nothing", true).await), ErrorCode::NotFound);
    rig.invite("t1", false).await.unwrap();
    rig.host.end_common(&share).await.unwrap();
    assert_eq!(code(rig.host.set_common_open(&share, true).await), ErrorCode::CommonOff);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_gate_opens_only_for_an_agent_in_a_live_share_that_takes_requests() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    // The looks alone, while nothing is live and the automatic pause does not look too.
    let looks = |id: &'static str| async {
        let seen = rig.host.seen(id).await;
        (seen.1, program(seen).map_err(|e| e.code))
    };
    let unknown = (Some(GateReason::Unknown), Err(ErrorCode::NoLook));
    for (says, expected) in [
        (Some(false), (None, Ok(100))),
        (Some(true), (Some(GateReason::Shell), Err(ErrorCode::NoAgent))),
        (None, unknown),
    ] {
        rig.front.say(&[says]);
        assert_eq!(looks("t1").await, expected);
    }
    assert_eq!(looks("gone").await, unknown);
    rig.front.say(&[Some(true)]);
    rig.front.lost.store(true, SeqCst);
    assert_eq!(looks("t1").await, unknown, "out of reach is not the shell");
    rig.front.lost.store(false, SeqCst);
    rig.front.say(&[Some(false)]);

    assert_eq!(rig.host.request_gate("nothing", "r1").await, SHUT(GateReason::Paused));
    let common = rig.common("t1", None).await.unwrap();
    let share = common.share_id.clone();
    assert_eq!(rig.host.request_gate(&share, "r1").await, SHUT(GateReason::NotAllowed));
    rig.allow(&share, true).unwrap();
    assert_eq!(rig.host.request_gate(&share, "r1").await, SHUT(GateReason::Withdrawn), "nobody knows it");
    let mut juno = join_common(&common, 1, "Juno").await;
    let id = rig.taken(&mut juno, 1).await;
    let open = rig.host.request_gate(&share, &id).await;
    assert_eq!(serde_json::to_value(open).unwrap(), json!({ "ok": true }));

    // Turned off while the look is under way.
    rig.front.stuck.store(true, SeqCst);
    let asked = tokio::spawn({
        let (host, share, id) = (rig.host.clone(), share.clone(), id.clone());
        async move { host.request_gate(&share, &id).await }
    });
    sleep(Duration::from_millis(100)).await;
    rig.allow(&share, false).unwrap();
    rig.front.stuck.store(false, SeqCst);
    assert_eq!(asked.await.unwrap(), SHUT(GateReason::NotAllowed));
    let gone = json!({ "shareId": share, "requestIds": [id], "why": "off" });
    rig.until("the window told", |r| locked(&r.told).contains(&gone)).await;

    // On again: the old request stays gone, and a kick takes the new one.
    rig.allow(&share, true).unwrap();
    let shut = serde_json::to_value(rig.host.request_gate(&share, &id).await).unwrap();
    assert_eq!(shut, json!({ "ok": false, "reason": "withdrawn" }));
    let id = rig.taken(&mut juno, 2).await;
    assert_eq!(rig.host.request_gate(&share, &id).await.reason, None);
    rig.host.kick(&share, &rig.share().participants[0].id).await.unwrap();
    assert_eq!(rig.host.request_gate(&share, &id).await, SHUT(GateReason::Withdrawn));
    let gone = json!({ "shareId": share, "requestIds": [id], "why": "removed" });
    rig.until("the window told", |r| locked(&r.told).contains(&gone)).await;

    rig.host.pause(&share).await.unwrap();
    let shut = serde_json::to_value(rig.host.request_gate(&share, &id).await).unwrap();
    assert_eq!(shut, json!({ "ok": false, "reason": "paused" }));
}

/// Whether an agent reports its state is known to the windows alone. From here the tab of one that does
/// not is like any other: only the shell in front is in the way.
#[tokio::test(flavor = "multi_thread")]
async fn a_tab_of_an_agent_that_reports_nothing_is_shared_and_takes_requests() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let invite = || rig.host.invite(NewGuest { cli_type: "codex".into(), ..guest("t1", false) });
    rig.front.say(&[Some(true)]);
    assert_eq!(invite().await.err().unwrap().code, ErrorCode::NoAgent);
    rig.front.say(&[Some(false)]);
    let mina = invite().await.unwrap();
    let share = &mina.share_id;
    let on = || rig.host.allow_requests(share, true, RequestsFrom::Personal);
    on().await.unwrap();
    rig.host.pause(share).await.unwrap();
    let codex = Resume { cli_type: "codex".into(), ..again(share, false) };
    let link = rig.host.resume(codex).await.unwrap().link;
    let shown = rig.share();
    assert_eq!((shown.state, shown.cli_type.as_str(), shown.allow_requests), (ShareState::Live, "codex", false));

    let mut one = join(&link, &mina.token).await;
    welcome(&mut one).await;
    on().await.unwrap();
    read_until(&mut one, |m| m["t"] == "perm" && m["request"] == true).await;
    say(&mut one, json!({ "t": "request", "id": "c1", "text": "run it" })).await;
    let id = rig.request(1).await;
    assert!(rig.host.answer_request(&id, None));
    assert_eq!(answer(&mut one, "c1").await, json!({ "t": "result", "id": "c1", "ok": true, "ref": id }));
    assert_eq!(rig.share().participants[0].waiting, 1);
    assert_eq!(rig.host.request_gate(share, &id).await, Gate { ok: true, reason: None });

    // It quits: nothing may be typed for that request, now or after the share goes on.
    rig.front.say(&[Some(true)]);
    rig.until("the pause", |r| r.share().paused_by == Some(PausedBy::AgentQuit)).await;
    assert_eq!(rig.host.request_gate(share, &id).await, SHUT(GateReason::Paused));
    rig.front.say(&[Some(false)]);
    rig.host.resume(Resume { cli_type: "codex".into(), ..again(share, false) }).await.unwrap();
    on().await.unwrap();
    assert_eq!(rig.host.request_gate(share, &id).await, SHUT(GateReason::Withdrawn));
}

/// The host's own text has no request here. All else is asked for it as for a guest's.
#[tokio::test(flavor = "multi_thread")]
async fn the_gate_for_the_hosts_own_text_looks_at_the_share_and_at_what_runs_there() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let share = &rig.invite("t1", false).await.unwrap().share_id;
    assert_eq!(rig.host.own_gate("nothing").await, SHUT(GateReason::Paused));
    assert_eq!(rig.host.own_gate(share).await, SHUT(GateReason::NotAllowed));
    rig.allow(share, true).unwrap();
    assert_eq!(rig.host.own_gate(share).await, Gate { ok: true, reason: None });
    rig.front.lost.store(true, SeqCst);
    assert_eq!(rig.host.own_gate(share).await, SHUT(GateReason::Unknown));
    rig.front.lost.store(false, SeqCst);
    assert_eq!(rig.host.own_gate(share).await.reason, None);
    rig.front.programs.store(1, SeqCst);
    assert_eq!(rig.host.own_gate(share).await, SHUT(GateReason::Changed));
    assert_eq!(rig.host.own_gate(share).await, SHUT(GateReason::NotAllowed));
    rig.allow(share, true).unwrap();
    assert_eq!(rig.host.own_gate(share).await.reason, None);
    // The shell is in front. It is another process group than the agent that requests were allowed for,
    // so this is `Changed`, which also turns them off, and comes before `Shell`. On a slow machine
    // `watch_agents` can be first, and has paused the share.
    rig.front.say(&[Some(true)]);
    let gate = rig.host.own_gate(share).await;
    assert!([SHUT(GateReason::Changed), SHUT(GateReason::Paused)].contains(&gate), "{gate:?}");
    let _ = rig.host.pause(share).await;
    assert_eq!(rig.host.own_gate(share).await, SHUT(GateReason::Paused));
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_are_for_the_guests_and_the_program_the_host_allowed_them_for() {
    let rig = rig();
    rig.terminal("t1", PRINTS);
    let common = rig.common("t1", None).await.unwrap();
    let share = &common.share_id;
    let mina = rig.invite("t1", false).await.unwrap();
    let (mut one, mut two) = (join(&mina.link, &mina.token).await, join_common(&common, 1, "Juno").await);
    let on = |from| rig.host.allow_requests(share, true, from);

    // Where the system never says what is in front, nobody may ask.
    rig.front.never_tells.store(true, SeqCst);
    let refused = serde_json::to_value(on(RequestsFrom::All).await.unwrap_err()).unwrap();
    assert_eq!((&refused["code"], rig.share().allow_requests), (&json!("noLook"), false));
    rig.front.never_tells.store(false, SeqCst);

    on(RequestsFrom::Personal).await.unwrap();
    let state = serde_json::to_value(rig.share()).unwrap();
    assert_eq!((&state["allowRequests"], &state["requestsFrom"]), (&json!(true), &json!("personal")));
    let first = rig.taken(&mut one, 1).await;
    say(&mut two, json!({ "t": "request", "id": "c1", "text": "me too" })).await;
    assert_eq!(answer(&mut two, "c1").await["reason"], "not-allowed");
    on(RequestsFrom::All).await.unwrap();
    assert_eq!(serde_json::to_value(rig.share()).unwrap()["requestsFrom"], "all");
    let second = rig.taken(&mut two, 2).await;
    assert_eq!(rig.host.request_gate(share, &second).await.reason, None);

    // Fewer guests than now need no look at the tab.
    rig.front.never_tells.store(true, SeqCst);
    on(RequestsFrom::Personal).await.unwrap();
    rig.front.never_tells.store(false, SeqCst);
    assert_eq!(rig.host.request_gate(share, &second).await, SHUT(GateReason::Withdrawn));
    assert_eq!(rig.host.request_gate(share, &first).await.reason, None);

    // Another agent, even of the same kind, is another program.
    rig.front.programs.store(1, SeqCst);
    let shut = serde_json::to_value(rig.host.request_gate(share, &first).await).unwrap();
    assert_eq!(shut, json!({ "ok": false, "reason": "changed" }));
    assert_eq!((rig.share().allow_requests, rig.share().state), (false, ShareState::Live));
    assert_eq!(rig.host.request_gate(share, &first).await, SHUT(GateReason::NotAllowed));
    for (id, why) in [(&second, "off"), (&first, "changed")] {
        let gone = json!({ "shareId": share, "requestIds": [id], "why": why });
        rig.until("the window told", |r| locked(&r.told).contains(&gone)).await;
    }
    on(RequestsFrom::Personal).await.unwrap();
    assert_eq!(rig.host.request_gate(share, &first).await, SHUT(GateReason::Withdrawn));

    // Off wins over a look that is still under way.
    rig.host.allow_requests(share, false, RequestsFrom::All).await.unwrap();
    rig.front.stuck.store(true, SeqCst);
    let (allowing, ()) = tokio::join!(on(RequestsFrom::All), async {
        sleep(Duration::from_millis(100)).await;
        rig.allow(share, false).unwrap();
        rig.front.stuck.store(false, SeqCst);
    });
    assert_eq!((allowing.unwrap_err().code, rig.share().allow_requests), (ErrorCode::Cancelled, false));

    // So does every later choice, also when the look for the one before it takes longer.
    let from = || serde_json::to_value(rig.share()).unwrap()["requestsFrom"].take();
    rig.front.stuck.store(true, SeqCst);
    let (all, personal, ()) = tokio::join!(
        on(RequestsFrom::All),
        async {
            sleep(Duration::from_millis(50)).await;
            on(RequestsFrom::Personal).await
        },
        async {
            sleep(Duration::from_millis(100)).await;
            rig.front.stuck.store(false, SeqCst);
        },
    );
    assert_eq!((all.map_err(|e| e.code), personal.is_ok()), (Err(ErrorCode::Cancelled), true));
    assert_eq!((rig.share().allow_requests, from()), (true, json!("personal")));
    let registry = &rig.host.registry;
    let [older, newer] =
        [RequestsFrom::All, RequestsFrom::Personal].map(|from| registry.before_allowing(share, from).unwrap().unwrap());
    registry.allow_requests_of(share, RequestsFrom::Personal, 101, newer).unwrap();
    assert!(registry.allow_requests_of(share, RequestsFrom::All, 101, older).is_err());
    assert_eq!(from(), "personal");

    // A gate that looked before the host allowed another program does not stop that one.
    let third = rig.taken(&mut one, 3).await;
    rig.front.stuck.store(true, SeqCst);
    let (gate, ()) = tokio::join!(rig.host.request_gate(share, &third), async {
        sleep(Duration::from_millis(100)).await;
        registry.forbid_requests(share).unwrap();
        let stops = registry.before_allowing(share, RequestsFrom::Personal).unwrap().unwrap();
        registry.allow_requests_of(share, RequestsFrom::Personal, 102, stops).unwrap();
        rig.front.stuck.store(false, SeqCst);
    });
    assert_eq!((gate, rig.share().allow_requests), (SHUT(GateReason::Withdrawn), true));
}

impl Rig {
    /// Everybody's requests, or nobody's.
    fn allow(&self, share_id: &str, on: bool) -> Result<(), ShareError> {
        let allowing = self.host.allow_requests(share_id, on, RequestsFrom::All);
        tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(allowing))
    }

    /// The guest's request with this number, counted from 1, which the window has taken.
    async fn taken(&self, client: &mut Client, number: usize) -> String {
        read_until(client, |m| m["t"] == "perm" && m["request"] == true).await;
        say(client, json!({ "t": "request", "id": format!("n{number}"), "text": "run it" })).await;
        let id = self.request(number).await;
        assert!(self.host.answer_request(&id, None));
        id
    }
}
