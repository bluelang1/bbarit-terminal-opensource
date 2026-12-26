//! Rate limits of the Discord and Slack calls: what an answer says about them, and how often a
//! message is sent again. The poll pacing that uses it is src/terminal/chatPollPacer.ts.

use crate::bridge_guard::ChatService;
use reqwest::{header::HeaderMap, StatusCode};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Used when a 429 does not say how long to wait. Longer than a send waits, so that one gives up.
const DEFAULT_RETRY_AFTER_MS: u64 = 30_000;
const MAX_RETRY_AFTER_MS: u64 = 24 * 60 * 60 * 1000;

/// Discord: "You are opening direct messages too fast".
const DISCORD_OPENING_TOO_FAST: u64 = 40003;

/// One message (all its parts together) waits at most this long, and is retried at most this often.
const SEND_MAX_WAIT_MS: u64 = 10_000;
const SEND_MAX_RETRIES: u32 = 3;

/// Messages that may wait for the one being sent to the same channel. TOTAL_MAX_WAIT_MS is what
/// normally ends the waiting; this only bounds the memory. A busy tab sends two halves of a screen
/// every 1.5 s, 20 in those 15 s, so this is three such tabs, or one with many commands and replies.
const QUEUE_MAX_WAITING: usize = 60;
/// Waiting in the queue and for retries, together.
const TOTAL_MAX_WAIT_MS: u64 = 15_000;

/// Why a Discord or Slack call failed. The frontend gets it as `{ kind, … }` (`ChatCallError`,
/// src/terminal/chatPollPacer.ts), so nobody has to read the wait out of a text.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChatError {
    RateLimited {
        retry_after_ms: u64,
        /// Discord: the limit is on the whole bot, not on this channel.
        global: bool,
        message: String,
    },
    /// Not sent: the messages before it to the same channel take too long.
    Busy {
        message: String,
    },
    /// The service said no, and would say so again: no permission, no such channel, a wrong token.
    Refused {
        /// Discord: the number in the answer, such as `50007`. Slack: the `error`, such as `missing_scope`.
        code: String,
        message: String,
    },
    Failed {
        message: String,
    },
}

impl From<String> for ChatError {
    fn from(message: String) -> Self {
        ChatError::Failed { message }
    }
}

impl std::fmt::Display for ChatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ChatError::RateLimited { message, .. }
            | ChatError::Busy { message }
            | ChatError::Refused { message, .. }
            | ChatError::Failed { message } => f.write_str(message),
        }
    }
}

fn seconds_to_ms(seconds: f64) -> Option<u64> {
    (seconds.is_finite() && seconds >= 0.0).then(|| ((seconds * 1000.0).ceil() as u64).min(MAX_RETRY_AFTER_MS))
}

fn header_ms(headers: &HeaderMap, name: &str) -> Option<u64> {
    seconds_to_ms(headers.get(name)?.to_str().ok()?.trim().parse().ok()?)
}

/// The answer's error, if it is one. `prefix` starts the text of an error that is not a rate limit.
pub fn check_answer(
    service: ChatService,
    prefix: &str,
    status: StatusCode,
    headers: &HeaderMap,
    body: &str,
) -> Result<(), ChatError> {
    let json: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let discord = matches!(service, ChatService::Discord);
    let limited = status == StatusCode::TOO_MANY_REQUESTS
        || (discord && json["code"] == DISCORD_OPENING_TOO_FAST)
        || (!discord && matches!(json["error"].as_str(), Some("ratelimited" | "rate_limited")));
    if !limited {
        if status.is_success() {
            return Ok(());
        }
        let message = format!("{prefix}{}", crate::format_http_error(status, body));
        return Err(match json["code"].as_u64() {
            // Without a code it is not Discord's own answer (a proxy, the servers in front of it).
            Some(code) if discord && status.is_client_error() => ChatError::Refused {
                code: if code == 0 { status.as_u16().to_string() } else { code.to_string() },
                message,
            },
            _ => ChatError::Failed { message },
        });
    }

    let in_body = if discord { json["retry_after"].as_f64().and_then(seconds_to_ms) } else { None };
    // Discord rounds the header up; the longer of the two is always safe.
    let retry_after_ms = header_ms(headers, "retry-after").max(in_body).unwrap_or(DEFAULT_RETRY_AFTER_MS);
    // A 429 without Discord's JSON comes from the servers in front of it and is about this
    // computer's address, so it covers every channel too.
    let global = discord && (json["global"].as_bool().unwrap_or(json.is_null()) || headers.contains_key("x-ratelimit-global"));
    Err(ChatError::RateLimited {
        retry_after_ms,
        global,
        message: format!("{service:?} rate limit reached: try again in {} s.", retry_after_ms.div_ceil(1000)),
    })
}

/// The error for a Slack answer that says `ok: false`.
pub fn slack_error(prefix: &str, body: &Value) -> ChatError {
    let code = body["error"].as_str().unwrap_or("unknown");
    let message = format!("{prefix}{code}");
    match code {
        // Slack's own trouble, or an answer without a reason: the same call can work later.
        "unknown" | "internal_error" | "fatal_error" | "service_unavailable" | "request_timeout" | "team_added_to_org" => {
            ChatError::Failed { message }
        }
        _ => ChatError::Refused { code: code.to_string(), message },
    }
}

/// The body of a successful answer.
pub async fn answer_body(service: ChatService, prefix: &str, res: reqwest::Response) -> Result<String, ChatError> {
    let status = res.status();
    let headers = res.headers().clone();
    let body = match res.text().await {
        Ok(body) => body,
        Err(e) if status.is_success() => return Err(e.to_string().into()),
        Err(_) => String::new(),
    };
    check_answer(service, prefix, status, &headers, &body)?;
    Ok(body)
}

/// Discord says with every answer how many calls are left on this route. How long to wait when that
/// was the last one, so the next call does not run into a 429.
pub fn discord_used_up_ms(headers: &HeaderMap) -> Option<u64> {
    let remaining = headers.get("x-ratelimit-remaining")?.to_str().ok()?.trim();
    if remaining != "0" {
        return None;
    }
    header_ms(headers, "x-ratelimit-reset-after")
}

/// The time, so that tests can bring their own.
trait Clock {
    fn now_ms(&self) -> u64;
    fn sleep(&self, ms: u64) -> impl Future<Output = ()> + Send;
}

struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_millis() as u64
    }
    fn sleep(&self, ms: u64) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(Duration::from_millis(ms))
    }
}

type QueueKey = (ChatService, String);

/// One queue per channel: the lock its messages take in turn (tokio's is first come, first served)
/// and how many are in it, the one being sent included. A queue nobody is in is removed.
#[derive(Default)]
struct SendQueues(Mutex<HashMap<QueueKey, (Arc<tokio::sync::Mutex<()>>, usize)>>);

/// A place in a queue; dropping it gives the place back.
struct Place<'a> {
    queues: &'a SendQueues,
    key: QueueKey,
    turn: Arc<tokio::sync::Mutex<()>>,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        let mut queues = self.queues.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, count)) = queues.get_mut(&self.key) {
            *count -= 1;
            if *count == 0 {
                queues.remove(&self.key);
            }
        }
    }
}

fn busy(service: ChatService) -> ChatError {
    ChatError::Busy { message: format!("Not sent: too many {service:?} messages are waiting for this channel.") }
}

impl SendQueues {
    fn enter(&self, service: ChatService, channel: &str) -> Result<Place<'_>, ChatError> {
        let key = (service, channel.to_string());
        let mut queues = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let (turn, count) = queues.entry(key.clone()).or_default();
        if *count > QUEUE_MAX_WAITING {
            return Err(busy(service));
        }
        *count += 1;
        Ok(Place { queues: self, key, turn: turn.clone() })
    }

    async fn send<S, SF>(&self, service: ChatService, channel: &str, parts: Vec<String>, send: S, clock: &impl Clock) -> Result<(), ChatError>
    where
        S: Fn(String) -> SF,
        SF: Future<Output = Result<(), ChatError>>,
    {
        let entered = clock.now_ms();
        let place = self.enter(service, channel)?;
        let _turn = tokio::select! {
            biased;
            turn = place.turn.lock() => turn,
            () = clock.sleep(TOTAL_MAX_WAIT_MS) => return Err(busy(service)),
        };
        let left = TOTAL_MAX_WAIT_MS.saturating_sub(clock.now_ms() - entered);
        send_parts(parts, send, |ms| clock.sleep(ms), left.min(SEND_MAX_WAIT_MS)).await
    }
}

/// Send one message, cut into `parts`, after the messages to the same channel that came before it: a
/// screen that is sent again after a rate limit must not land below a newer one. Fails instead of
/// waiting behind more than QUEUE_MAX_WAITING others, or longer than TOTAL_MAX_WAIT_MS.
pub async fn send_in_order<S, SF>(service: ChatService, channel: &str, parts: Vec<String>, send: S) -> Result<(), ChatError>
where
    S: Fn(String) -> SF,
    SF: Future<Output = Result<(), ChatError>>,
{
    static QUEUES: OnceLock<SendQueues> = OnceLock::new();
    QUEUES.get_or_init(SendQueues::default).send(service, channel, parts, send, &SystemClock).await
}

/// Send the parts of one message in order. A rate-limited part is sent again after the time the
/// service asked for, within `max_wait_ms` and SEND_MAX_RETRIES for the whole message; if it asks
/// for more, the send fails at once. Any other error is not retried.
async fn send_parts<S, SF, W, WF>(parts: Vec<String>, send: S, sleep_ms: W, max_wait_ms: u64) -> Result<(), ChatError>
where
    S: Fn(String) -> SF,
    SF: Future<Output = Result<(), ChatError>>,
    W: Fn(u64) -> WF,
    WF: Future<Output = ()>,
{
    let total = parts.len();
    let mut wait_left = max_wait_ms;
    let mut retries_left = SEND_MAX_RETRIES;
    for (sent, part) in parts.into_iter().enumerate() {
        loop {
            match send(part.clone()).await {
                Ok(()) => break,
                Err(ChatError::RateLimited { retry_after_ms, .. }) if retries_left > 0 && retry_after_ms <= wait_left => {
                    retries_left -= 1;
                    wait_left -= retry_after_ms;
                    sleep_ms(retry_after_ms).await;
                }
                Err(ChatError::RateLimited { retry_after_ms, global, message }) => {
                    return Err(ChatError::RateLimited {
                        retry_after_ms,
                        global,
                        message: format!("Not sent ({sent} of {total} parts went out). {message}"),
                    });
                }
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::LocalPool;
    use futures::task::LocalSpawnExt;
    use serde_json::json;
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::task::{Poll, Waker};

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        pairs.iter().map(|(k, v)| (reqwest::header::HeaderName::from_static(k), v.parse().unwrap())).collect()
    }

    fn answer(service: ChatService, status: u16, head: &[(&'static str, &str)], body: &str) -> Result<(), ChatError> {
        check_answer(service, "call failed: ", StatusCode::from_u16(status).unwrap(), &headers(head), body)
    }

    /// (retry_after_ms, global)
    fn limit(service: ChatService, status: u16, head: &[(&'static str, &str)], body: &str) -> (u64, bool) {
        match answer(service, status, head, body) {
            Err(ChatError::RateLimited { retry_after_ms, global, .. }) => (retry_after_ms, global),
            other => panic!("not a rate limit: {other:?}"),
        }
    }

    #[test]
    fn slack_429_waits_as_long_as_the_header_says() {
        let body = r#"{"ok":false,"error":"ratelimited"}"#;
        assert_eq!(limit(ChatService::Slack, 429, &[("retry-after", "30")], body), (30_000, false));
        assert_eq!(limit(ChatService::Slack, 429, &[("retry-after", "60")], ""), (60_000, false));
        assert_eq!(limit(ChatService::Slack, 200, &[("retry-after", "7")], body), (7_000, false), "said in the body only");
    }

    #[test]
    fn discord_429_takes_the_longer_of_header_and_body() {
        let body = |after: f64, global: bool| json!({ "message": "You are being rate limited.", "retry_after": after, "global": global }).to_string();
        assert_eq!(limit(ChatService::Discord, 429, &[("retry-after", "2")], &body(1.337, false)), (2_000, false));
        assert_eq!(limit(ChatService::Discord, 429, &[], &body(1.3371, false)), (1_338, false), "rounded up");
        assert_eq!(limit(ChatService::Discord, 429, &[("retry-after", "1")], &body(64.57, true)), (64_570, true));
        assert_eq!(limit(ChatService::Discord, 429, &[("x-ratelimit-global", "true")], &body(1.0, false)), (1_000, true));
        assert_eq!(limit(ChatService::Discord, 429, &[("retry-after", "600")], "<html>blocked</html>"), (600_000, true));
    }

    #[test]
    fn a_429_without_a_usable_time_waits_the_default() {
        for value in ["", "soon", "-1", "NaN", "inf", "Wed, 21 Oct 2026 07:28:00 GMT"] {
            assert_eq!(limit(ChatService::Slack, 429, &[("retry-after", value)], "").0, DEFAULT_RETRY_AFTER_MS, "{value}");
        }
        assert_eq!(limit(ChatService::Discord, 429, &[], r#"{"retry_after":"x","global":false}"#), (DEFAULT_RETRY_AFTER_MS, false));
        assert_eq!(limit(ChatService::Slack, 429, &[("retry-after", "1e30")], "").0, MAX_RETRY_AFTER_MS);
    }

    #[test]
    fn other_answers_are_not_rate_limits() {
        assert_eq!(answer(ChatService::Discord, 200, &[("x-ratelimit-remaining", "0")], "[]"), Ok(()));
        assert_eq!(answer(ChatService::Slack, 200, &[], r#"{"ok":false,"error":"channel_not_found"}"#), Ok(()), "the caller reads `ok`");
        assert_eq!(
            answer(ChatService::Discord, 403, &[("retry-after", "5")], "no access"),
            Err(ChatError::Failed { message: "call failed: HTTP 403: no access".into() })
        );
    }

    #[test]
    fn a_refusal_has_the_code_the_service_gave() {
        let code = |result: Result<(), ChatError>| match result {
            Err(ChatError::Refused { code, .. }) => Some(code),
            _ => None,
        };
        let discord = |status: u16, body: &str| answer(ChatService::Discord, status, &[], body);
        assert_eq!(code(discord(403, r#"{"message":"Cannot send messages to this user","code":50007}"#)).as_deref(), Some("50007"));
        assert_eq!(code(discord(401, r#"{"message":"401: Unauthorized","code":0}"#)).as_deref(), Some("401"));
        // Not final: Discord is in trouble, or it was not Discord that answered.
        for (status, body) in [(500, r#"{"message":"x","code":0}"#), (403, "<html>blocked</html>"), (502, "")] {
            assert!(matches!(discord(status, body), Err(ChatError::Failed { .. })), "{status}");
        }
        assert_eq!(limit(ChatService::Discord, 400, &[], r#"{"message":"too fast","code":40003}"#), (DEFAULT_RETRY_AFTER_MS, false));

        let slack = |error: &str| slack_error("Slack API error: ", &json!({ "ok": false, "error": error }));
        assert_eq!(
            serde_json::to_value(slack("missing_scope")).unwrap(),
            json!({ "kind": "refused", "code": "missing_scope", "message": "Slack API error: missing_scope" })
        );
        assert!(matches!(slack("internal_error"), ChatError::Failed { .. }));
        assert_eq!(slack_error("x: ", &json!({})), ChatError::Failed { message: "x: unknown".into() });
    }

    #[test]
    fn the_frontend_gets_fields_and_the_bridge_a_text() {
        let e = answer(ChatService::Slack, 429, &[("retry-after", "30")], "").unwrap_err();
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            json!({ "kind": "rate_limited", "retry_after_ms": 30000, "global": false, "message": "Slack rate limit reached: try again in 30 s." })
        );
        assert_eq!(e.to_string(), "Slack rate limit reached: try again in 30 s.");
        assert_eq!(serde_json::to_value(ChatError::from("x".to_string())).unwrap(), json!({ "kind": "failed", "message": "x" }));
    }

    #[test]
    fn discord_says_when_the_last_call_was_used() {
        assert_eq!(discord_used_up_ms(&headers(&[("x-ratelimit-remaining", "0"), ("x-ratelimit-reset-after", "4.25")])), Some(4_250));
        assert_eq!(discord_used_up_ms(&headers(&[("x-ratelimit-remaining", "1"), ("x-ratelimit-reset-after", "4.25")])), None);
        assert_eq!(discord_used_up_ms(&headers(&[("x-ratelimit-remaining", "0")])), None);
        assert_eq!(discord_used_up_ms(&headers(&[])), None);
    }

    fn limited(retry_after_ms: u64) -> Result<(), ChatError> {
        Err(ChatError::RateLimited { retry_after_ms, global: false, message: "limit".into() })
    }

    /// Sends `parts` against these answers (then Ok forever): the result, what was posted, the waits.
    fn send(parts: &[&str], answers: Vec<Result<(), ChatError>>) -> (Result<(), ChatError>, Vec<String>, Vec<u64>) {
        let answers = RefCell::new(answers.into_iter());
        let posted = RefCell::new(Vec::new());
        let waits = RefCell::new(Vec::new());
        let result = futures::executor::block_on(send_parts(
            parts.iter().map(|p| p.to_string()).collect(),
            |part| {
                posted.borrow_mut().push(part);
                std::future::ready(answers.borrow_mut().next().unwrap_or(Ok(())))
            },
            |ms| {
                waits.borrow_mut().push(ms);
                std::future::ready(())
            },
            SEND_MAX_WAIT_MS,
        ));
        (result, posted.into_inner(), waits.into_inner())
    }

    #[test]
    fn a_limited_part_is_sent_again_and_the_others_once() {
        let (result, posted, waits) = send(&["a", "b", "c"], vec![Ok(()), limited(1_500), Ok(()), Ok(())]);
        assert_eq!(result, Ok(()));
        assert_eq!(posted, ["a", "b", "b", "c"]);
        assert_eq!(waits, [1_500]);
    }

    #[test]
    fn a_send_gives_up_and_says_so() {
        // Asked to wait longer than a send may: no point in waiting at all.
        let (result, posted, waits) = send(&["a", "b"], vec![Ok(()), limited(10_001)]);
        assert_eq!((posted.len(), waits.len()), (2, 0));
        assert_eq!(result.unwrap_err().to_string(), "Not sent (1 of 2 parts went out). limit");

        // The time is for the whole message, not for each part.
        let (result, posted, waits) = send(&["a", "b"], vec![limited(6_000), Ok(()), limited(6_000)]);
        assert!(matches!(result, Err(ChatError::RateLimited { retry_after_ms: 6_000, .. })));
        assert_eq!(posted, ["a", "a", "b"]);
        assert_eq!(waits, [6_000]);

        // Never endless, even when told to wait 0 ms.
        let (result, posted, _) = send(&["a"], vec![limited(0); 50]);
        assert!(result.is_err());
        assert_eq!(posted.len(), 1 + SEND_MAX_RETRIES as usize);
    }

    #[test]
    fn another_error_is_not_retried() {
        let failed = ChatError::Failed { message: "HTTP 403".into() };
        let (result, posted, waits) = send(&["a", "b"], vec![Err(failed.clone())]);
        assert_eq!((result, posted.len(), waits.len()), (Err(failed), 1, 0));
    }

    // ── The queue, on a clock that only moves when every send is waiting for it ──

    #[derive(Clone, Default)]
    struct FakeClock(Arc<Mutex<(u64, Vec<(u64, Waker)>)>>);

    impl Clock for FakeClock {
        fn now_ms(&self) -> u64 {
            self.0.lock().unwrap().0
        }
        fn sleep(&self, ms: u64) -> impl Future<Output = ()> + Send {
            let clock = self.clone();
            let until = self.now_ms() + ms;
            std::future::poll_fn(move |cx| {
                let mut state = clock.0.lock().unwrap();
                if state.0 >= until {
                    return Poll::Ready(());
                }
                state.1.push((until, cx.waker().clone()));
                Poll::Pending
            })
        }
    }

    impl FakeClock {
        /// To the next time somebody sleeps until; false when nobody does.
        fn advance(&self) -> bool {
            let mut state = self.0.lock().unwrap();
            let Some(next) = state.1.iter().map(|(at, _)| *at).min() else { return false };
            state.0 = state.0.max(next);
            for (_, waker) in state.1.extract_if(.., |(at, _)| *at <= next) {
                waker.wake();
            }
            true
        }
    }

    struct Message {
        at: u64,
        channel: &'static str,
        text: &'static str,
        /// How long each try takes and how it ends; after these, at once and Ok.
        tries: Vec<(u64, Result<(), ChatError>)>,
    }

    fn message(at: u64, channel: &'static str, text: &'static str, tries: Vec<(u64, Result<(), ChatError>)>) -> Message {
        Message { at, channel, text, tries }
    }

    /// Each post as (time, text), and each result as (time, text, result).
    type Posts = Vec<(u64, &'static str)>;
    type Results = Vec<(u64, &'static str, Result<(), ChatError>)>;

    fn run_queue(messages: Vec<Message>) -> (Posts, Results) {
        let clock = FakeClock::default();
        let queues = Rc::new(SendQueues::default());
        let posts = Rc::new(RefCell::new(Vec::new()));
        let results = Rc::new(RefCell::new(Vec::new()));
        let mut pool = LocalPool::new();
        for Message { at, channel, text, tries } in messages {
            let (clock, queues, posts, results) = (clock.clone(), queues.clone(), posts.clone(), results.clone());
            let tries = Rc::new(RefCell::new(tries.into_iter()));
            pool.spawner()
                .spawn_local(async move {
                    clock.sleep(at).await;
                    let post = |_part: String| {
                        posts.borrow_mut().push((clock.now_ms(), text));
                        let (takes, result) = tries.borrow_mut().next().unwrap_or((0, Ok(())));
                        let sleep = clock.sleep(takes);
                        async move {
                            sleep.await;
                            result
                        }
                    };
                    let result = queues.send(ChatService::Slack, channel, vec![text.to_string()], post, &clock).await;
                    results.borrow_mut().push((clock.now_ms(), text, result));
                })
                .unwrap();
        }
        loop {
            pool.run_until_stalled();
            if !clock.advance() {
                break;
            }
        }
        assert!(queues.0.lock().unwrap().is_empty(), "a queue nobody uses is removed");
        (posts.take(), results.take())
    }

    #[test]
    fn a_retried_message_never_lands_after_a_newer_one() {
        let (posts, results) = run_queue(vec![
            message(0, "C0000001", "older screen", vec![(100, limited(5_000))]),
            message(1_000, "C0000001", "newer screen", vec![]),
            message(2_000, "C0000001", "newest screen", vec![]),
            message(1_000, "C0000002", "another channel", vec![]),
        ]);
        assert_eq!(
            posts,
            [(0, "older screen"), (1_000, "another channel"), (5_100, "older screen"), (5_100, "newer screen"), (5_100, "newest screen")]
        );
        assert!(results.iter().all(|(_, _, r)| r.is_ok()));
    }

    #[test]
    fn a_long_queue_refuses_the_next_message() {
        let mut messages = vec![message(0, "C0000001", "sending", vec![(5_000, Ok(()))])];
        messages.extend((0..QUEUE_MAX_WAITING).map(|_| message(10, "C0000001", "waiting", vec![])));
        messages.extend((0..2).map(|_| message(20, "C0000001", "too many", vec![])));
        let (posts, results) = run_queue(messages);
        let refused: Vec<_> = results.iter().filter(|(_, _, r)| matches!(r, Err(ChatError::Busy { .. }))).map(|(at, t, _)| (*at, *t)).collect();
        assert_eq!(refused, [(20, "too many"), (20, "too many")]);
        assert_eq!(posts.len(), 1 + QUEUE_MAX_WAITING);
        assert!(posts.iter().all(|(_, t)| *t != "too many"));
    }

    #[test]
    fn a_busy_tab_loses_nothing_while_a_message_waits_for_the_limit() {
        // A long screen goes out as two messages, every 1.5 s at most (src/terminal/remoteMirror.ts).
        let mut messages = vec![message(0, "C0000001", "limited", vec![(0, limited(SEND_MAX_WAIT_MS))])];
        for at in (1_500..=9_000).step_by(1_500) {
            messages.extend((0..2).map(|_| message(at, "C0000001", "half a screen", vec![])));
            messages.push(message(at, "C0000001", "command", vec![]));
        }
        let (_, results) = run_queue(messages);
        assert_eq!(results.len(), 19);
        assert!(results.iter().all(|(_, _, r)| r.is_ok()));
    }

    #[test]
    fn a_message_waits_15_s_at_most_queue_and_retries_together() {
        let (posts, results) = run_queue(vec![
            message(0, "C0000001", "slow", vec![(60_000, Ok(()))]),
            message(1_000, "C0000001", "waiting", vec![]),
            message(50_000, "C0000001", "later", vec![]),
        ]);
        assert_eq!(posts, [(0, "slow"), (60_000, "later")]);
        assert_eq!((results[0].0, results[0].1), (16_000, "waiting"));
        assert!(matches!(results[0].2, Err(ChatError::Busy { .. })));

        for (retry_after_ms, sent) in [(6_000, true), (6_001, false)] {
            let (_, results) = run_queue(vec![
                message(0, "C0000001", "slow", vec![(9_000, Ok(()))]),
                message(0, "C0000001", "limited", vec![(0, limited(retry_after_ms))]),
            ]);
            assert_eq!(results[1].2.is_ok(), sent, "9 s in the queue, then told to wait {retry_after_ms} ms");
        }
    }

    #[test]
    fn a_full_queue_is_a_kind_of_its_own() {
        let e = serde_json::to_value(busy(ChatService::Slack)).unwrap();
        assert_eq!(e, json!({ "kind": "busy", "message": "Not sent: too many Slack messages are waiting for this channel." }));
    }

    /// The commands need a network, so this reads their source.
    #[test]
    fn both_send_commands_go_through_the_queue() {
        let main = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/src/main.rs")).unwrap();
        for (command, call) in [
            ("async fn discord_send_message(", "send_in_order(ChatService::Discord, &channel, chunks, post).await\n}"),
            ("async fn slack_send_message(", "send_in_order(ChatService::Slack, &ch, chunks, post).await\n}"),
        ] {
            let body = main.split(command).nth(1).unwrap().split("\n}").next().unwrap().to_string() + "\n}";
            assert!(body.contains(call), "{command}");
            assert_eq!(body.matches(".send()").count(), 1, "{command}");
            // A request that hangs holds up its channel's queue; the shared client would wait 60 s.
            assert!(body.contains(".timeout(Duration::from_secs(15))"), "{command}");
        }
    }
}
