//! Rate limits of the Discord and Slack calls: what an answer says about them, and how often a
//! message is sent again. The poll pacing that uses it is src/terminal/chatPollPacer.ts.

use crate::bridge_guard::ChatService;
use reqwest::{header::HeaderMap, StatusCode};
use serde::Serialize;
use serde_json::Value;
use std::future::Future;

/// Used when a 429 does not say how long to wait. Longer than a send waits, so that one gives up.
const DEFAULT_RETRY_AFTER_MS: u64 = 30_000;
const MAX_RETRY_AFTER_MS: u64 = 24 * 60 * 60 * 1000;

/// One message (all its parts together) waits at most this long, and is retried at most this often.
const SEND_MAX_WAIT_MS: u64 = 10_000;
const SEND_MAX_RETRIES: u32 = 3;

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
            ChatError::RateLimited { message, .. } | ChatError::Failed { message } => f.write_str(message),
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
        || (!discord && matches!(json["error"].as_str(), Some("ratelimited" | "rate_limited")));
    if !limited {
        if status.is_success() {
            return Ok(());
        }
        return Err(format!("{prefix}{}", crate::format_http_error(status, body)).into());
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

/// Send the parts of one message in order. A rate-limited part is sent again after the time the
/// service asked for, within SEND_MAX_WAIT_MS and SEND_MAX_RETRIES for the whole message; if it asks
/// for more, the send fails at once. Any other error is not retried.
pub async fn send_parts<S, SF, W, WF>(parts: Vec<String>, send: S, sleep_ms: W) -> Result<(), ChatError>
where
    S: Fn(String) -> SF,
    SF: Future<Output = Result<(), ChatError>>,
    W: Fn(u64) -> WF,
    WF: Future<Output = ()>,
{
    let total = parts.len();
    let mut wait_left = SEND_MAX_WAIT_MS;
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
    use serde_json::json;
    use std::cell::RefCell;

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
}
