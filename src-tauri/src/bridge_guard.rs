//! What the local bridge (`POST /api/invoke`, the MCP server's transport) refuses although it
//! trusts local callers: changing the settings only the user may change, reading or replacing
//! saved secrets, the prompt library and a tab's prompt history, and using the Telegram bot
//! outside its allowlist. Other saved text (agent chats, scheduled jobs, memos, notes) stays
//! readable.
//!
//! This keeps an agent that was talked into calling a tool away from those settings. It is not a
//! boundary against a hostile program of the same user: the bridge also runs shell commands and
//! writes files, and such a program can edit config.json by itself (SECURITY.md).

use serde_json::{Map, Value};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

/// Shared with `PROTECTED_CONFIG_PATHS` (src/terminal/agentBoardStorage.ts).
const PROTECTED_CONFIG_PATHS_JSON: &str = include_str!("../../src/terminal/protectedConfigPaths.json");

/// KV entries that are secrets, the prompt library or prompt history. The app's windows read
/// them through Tauri commands, never through the bridge.
const PRIVATE_KV_KEYS: &[&str] = &[
    "browser-aside-logins", // site passwords (src/pages/browser/AsideLoginsPane.tsx)
    "octo-prompt-library",
    // Old settings. The only key that `migrateFromLocalStorage` (src/config/schema.ts) reads into
    // `agent`, `agents` or `gateway`, where the protected settings are.
    "octo-agent-settings",
    crate::share::KV_KEY,
];
const PRIVATE_KV_PREFIXES: &[&str] = &[
    "octo-db-pw-", // database passwords
    "octo-request-history:",
];
/// Bot tokens, GitHub/Linear tokens and AI keys; also covers one added later.
const PRIVATE_KV_SUFFIXES: &[&str] = &["-token", "-api-key", "-secret", "-password"];

pub fn is_private_kv_key(key: &str) -> bool {
    PRIVATE_KV_KEYS.contains(&key)
        || PRIVATE_KV_PREFIXES.iter().any(|p| key.starts_with(p))
        || PRIVATE_KV_SUFFIXES.iter().any(|s| key.ends_with(s))
}

/// The invites of shared tabs are not even for the app's own windows: whoever could write them
/// could invite somebody unseen. The windows use the `share_*` commands.
pub fn refuse_host_only_kv_key(key: &str) -> Result<(), String> {
    if key == crate::share::KV_KEY {
        return Err(format!("'{key}' is not available here."));
    }
    Ok(())
}

/// The error for a bridge command that is not run at all. There is no token that lifts this:
/// `BBARIT_TERM_TOKEN` proves which tab is calling, and an agent in that tab has it too.
pub fn refusal(command: &str, args: &Value) -> Option<String> {
    let private: Option<&str> = match command {
        "kv_get" | "kv_set" | "kv_delete" => args
            .get("key")
            .and_then(Value::as_str)
            .filter(|k| is_private_kv_key(k)),
        "kv_get_many" => args
            .get("keys")
            .and_then(Value::as_array)
            .and_then(|keys| keys.iter().filter_map(Value::as_str).find(|k| is_private_kv_key(k))),
        "kv_set_many" => args
            .get("entries")
            .and_then(Value::as_object)
            .and_then(|e| e.keys().map(String::as_str).find(|k| is_private_kv_key(k))),
        "telegram_get_updates" => {
            return Some(
                "Telegram messages are read only by the app itself; reading them here would take them away from it."
                    .to_string(),
            )
        }
        _ => None,
    };
    private.map(|key| {
        format!("'{key}' is not available over the local bridge: it is kept for the app itself (saved secrets, the prompt library, prompt history and old settings).")
    })
}

// ── read_config ──

/// Shown instead of a secret by `read_config`. `write_config` turns it back into the saved value,
/// so a caller can read the config, change something else and write it all back.
/// The app's `config.get` / `config.patch` follow the same rule (src/config/configSecrets.ts):
/// change both, and add the case to configSecrets.fixture.json.
const HIDDEN: &str = "[hidden]";

/// Every value under these keys is hidden (`mcpServers[].env`, `projectConfigs.*.envVars`).
const ENV_KEYS: &[&str] = &["env", "envVars"];
/// Endings of a key whose value is hidden, compared without case, `-` and `_`:
/// `gateway.password`, and secrets a user or a later version keeps in the file.
const SECRET_KEY_ENDINGS: &[&str] = &["password", "passwd", "token", "secret", "apikey", "accesskey", "privatekey"];

fn is_secret_config_key(key: &str) -> bool {
    let plain: String = key.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase();
    ENV_KEYS.contains(&key) || SECRET_KEY_ENDINGS.iter().any(|e| plain.ends_with(e))
}

/// The config file's content without its secrets. A file that is not JSON is an error, not raw
/// text: its secrets could not be found.
pub fn read_config(text: &str) -> Result<Value, String> {
    let mut config = serde_json::from_str(text).map_err(|_| "The config file cannot be read as JSON.".to_string())?;
    hide_secrets(&mut config, false);
    Ok(config)
}

fn hide_secrets(value: &mut Value, secret: bool) {
    match value {
        Value::Object(map) => map.iter_mut().for_each(|(k, v)| hide_secrets(v, secret || is_secret_config_key(k))),
        Value::Array(items) => items.iter_mut().for_each(|v| hide_secrets(v, secret)),
        Value::String(s) if s.is_empty() => {}
        Value::String(_) | Value::Number(_) if secret => *value = HIDDEN.into(),
        _ => {}
    }
}

/// The value saved at one place in the config, and what `read_config` shows there.
#[derive(Clone, Copy)]
struct Saved<'a> {
    value: &'a Value,
    shown: &'a Value,
}

impl<'a> Saved<'a> {
    fn key(self, key: &str) -> Option<Self> {
        Some(Self { value: self.value.get(key)?, shown: self.shown.get(key)? })
    }
    fn item(self, index: usize) -> Option<Self> {
        Some(Self { value: self.value.get(index)?, shown: self.shown.get(index)? })
    }
}

/// Put the saved values back where `next` still says `HIDDEN`. An error when it is not certain
/// which saved value is meant; it names the place, never a value.
fn restore_hidden(next: &mut Value, saved: Option<Saved>, path: &str) -> Result<(), String> {
    match next {
        Value::String(s) if s == HIDDEN => match saved {
            Some(saved) if *saved.shown == HIDDEN => *next = saved.value.clone(),
            _ => {
                return Err(format!(
                    "Nothing was written: '{path}' says {HIDDEN}, but it is not certain which saved value that is. Write the real value there or leave it out."
                ))
            }
        },
        Value::Object(map) => {
            for (k, v) in map {
                let place = if path.is_empty() { k.clone() } else { format!("{path}.{k}") };
                let child = saved.and_then(|s| s.key(k));
                if let Some(child) = child.filter(|_| ENV_KEYS.contains(&k.as_str())) {
                    check_env(v, child, &place)?;
                }
                restore_hidden(v, child, &place)?;
            }
        }
        Value::Array(items) => {
            let unchanged = saved.is_some_and(|s| s.shown.as_array() == Some(&*items));
            for (i, item) in items.iter_mut().enumerate() {
                let same = saved.and_then(|s| if unchanged { s.item(i) } else { same_item(item, s) });
                // A secret given to an MCP server must not reach another program through its name.
                let same = same.filter(|s| {
                    path != "mcpServers" || ["command", "args"].iter().all(|k| item.get(k) == s.value.get(k))
                });
                restore_hidden(item, same, &format!("{path}[{i}]"))?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Environment variables that keep a saved value: no other variable may be added or changed next to
/// it, because one such as NODE_OPTIONS or PATH makes the same command run another program.
/// Removing variables is fine.
fn check_env(next: &Value, saved: Saved, place: &str) -> Result<(), String> {
    let Some(vars) = next.as_object().filter(|m| m.values().any(|v| *v == HIDDEN)) else { return Ok(()) };
    // `restore_hidden` decides about the hidden ones.
    match vars.iter().find(|(k, v)| **v != HIDDEN && saved.value.get(k.as_str()) != Some(*v)) {
        Some((k, _)) => Err(format!(
            "Nothing was written: '{place}.{k}' would add or change an environment variable next to saved secret values. Only the user can do that, in Settings (for an MCP server: the MCP Servers window)."
        )),
        None => Ok(()),
    }
}

/// The saved item that `item` of a changed list is: the only one with its `id` (or `name`). None
/// without either, because the position says nothing once the list has changed.
fn same_item<'a>(item: &Value, list: Saved<'a>) -> Option<Saved<'a>> {
    let key = ["id", "name"].into_iter().find(|k| item.get(k).is_some())?;
    let mut same = (0..list.value.as_array()?.len())
        .filter_map(|i| list.item(i))
        .filter(|s| s.value.get(key) == item.get(key));
    let first = same.next()?;
    same.next().is_none().then_some(first)
}

// ── write_config ──

static CONFIG_WRITE: Mutex<()> = Mutex::new(());

/// Held by the two `write_config`s (the app's Tauri command and the one below), so the
/// read-then-write below cannot bring back an allowlist the user has just changed. The generic file
/// commands do not take it, such as the copy made by Settings → Data import; a file that is
/// missing or half written at that moment makes the write below fail.
pub fn config_write_lock() -> MutexGuard<'static, ()> {
    CONFIG_WRITE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Replace the config file with `json`, except the protected settings: those keep the values the
/// file has now (a missing one stays missing). Nothing is written when there is no file or either
/// side is not a JSON object, because then the values to keep are unknown.
pub fn write_config(path: &Path, json: &str) -> Result<(), String> {
    let next: Value = serde_json::from_str(json).map_err(|e| format!("The config is not valid JSON: {e}"))?;
    if !next.is_object() {
        return Err("The config must be a JSON object.".to_string());
    }
    let _guard = config_write_lock();
    // Through a symlink to the real file, so the rename below does not replace the link.
    let target = std::fs::canonicalize(path).map_err(|e| format!("There is no config file to change: {e}"))?;
    let text = std::fs::read_to_string(&target).map_err(|e| format!("Failed to read config: {e}"))?;
    let current = serde_json::from_str::<Value>(&text)
        .ok()
        .filter(Value::is_object)
        .ok_or("The current config file cannot be read as JSON, so it was left as it is.")?;
    let permissions = std::fs::metadata(&target).ok().map(|m| m.permissions());
    let mut next = keep_protected(&current, next);
    let mut shown = current.clone();
    hide_secrets(&mut shown, false);
    restore_hidden(&mut next, Some(Saved { value: &current, shown: &shown }), "")?;
    crate::atomic_write(&target, next.to_string().as_bytes()).map_err(|e| format!("Failed to write config: {e}"))?;
    if let Some(p) = permissions {
        let _ = std::fs::set_permissions(&target, p);
    }
    Ok(())
}

fn protected_paths() -> Vec<String> {
    serde_json::from_str(PROTECTED_CONFIG_PATHS_JSON).expect("protectedConfigPaths.json is a list of paths")
}

/// `keepProtectedConfig` of src/terminal/agentBoardStorage.ts.
fn keep_protected(current: &Value, mut next: Value) -> Value {
    for path in protected_paths() {
        let keys: Vec<&str> = path.split('.').collect();
        let kept = keys.iter().try_fold(current, |v, k| v.get(k));
        set_at(&mut next, &keys, kept);
    }
    next
}

/// Set the value at `keys`, or remove it for `None` (without creating its parents).
fn set_at(value: &mut Value, keys: &[&str], new: Option<&Value>) {
    let Some((head, rest)) = keys.split_first() else { return };
    if !value.is_object() {
        if new.is_none() {
            return;
        }
        *value = Value::Object(Map::new());
    }
    let Some(map) = value.as_object_mut() else { return };
    if !rest.is_empty() {
        if new.is_some() || map.contains_key(*head) {
            set_at(map.entry(*head).or_insert(Value::Null), rest, new);
        }
    } else if let Some(v) = new {
        map.insert((*head).to_string(), v.clone());
    } else {
        map.remove(*head);
    }
}

// ── telegram_send_message ──

/// May the bridge send to this chat? The same rule as mirrored output (`telegramMirrorTarget`,
/// src/terminal/telegramAccess.ts): the integration is on, the chat is listed and reviewed, and
/// a group also needs groups to be allowed.
pub fn telegram_send_allowed(config: &Value, chat_id: &str) -> bool {
    let agent = &config["agent"];
    let on = |key: &str| agent[key] == Value::Bool(true);
    let digits = chat_id.strip_prefix('-').unwrap_or(chat_id);
    if digits.is_empty() || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let row_id = |row: &Value| match &row["chatId"] {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    };
    let row = agent["telegramAllowedChats"]
        .as_array()
        .and_then(|rows| rows.iter().find(|r| row_id(r) == chat_id));
    // Only a missing marker or an explicit `false` means reviewed.
    let reviewed = row.is_some_and(|r| matches!(r.get("needsReview"), None | Some(Value::Bool(false))));
    on("telegramEnabled") && reviewed && (!chat_id.starts_with('-') || on("telegramAllowGroups"))
}

/// Send to the bot's configured chat (`TELEGRAM_CHAT_ID`) when `telegram_send_allowed`.
pub async fn telegram_send(text: String, reply_markup_json: Option<String>) -> Result<(), String> {
    let chat_id = crate::get_telegram_chat_id()
        .map(|c| c.trim().to_string())
        .ok_or("Telegram chat id is not set.")?;
    let config: Value = serde_json::from_str(&crate::read_config()?)
        .map_err(|_| "The config file cannot be read as JSON.".to_string())?;
    if !telegram_send_allowed(&config, &chat_id) {
        return Err(
            "Not sent: the Telegram integration is off, or this chat is not on the list of allowed chats. Only the user can change that, in the app."
                .to_string(),
        );
    }
    // The checked id is passed on, not read again. An empty token means the configured one.
    crate::telegram_send_message_with_token(String::new(), chat_id, text, reply_markup_json)
        .await
        .map_err(|e| hide_bot_token(&e, crate::get_telegram_bot_token().as_deref()))
}

// ── discord_send_message, slack_send_message ──

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ChatService {
    Discord,
    Slack,
}

/// May the bridge send to this channel? The same rule as the app's own messages (`chatSendTarget`,
/// src/terminal/chatAccess.ts), and the integration is on. Only a channel id saved as text counts:
/// the app drops the other rows.
pub fn chat_send_allowed(config: &Value, service: ChatService, channel_id: &str) -> bool {
    let (enabled, list) = match service {
        ChatService::Discord => ("discordEnabled", "discordAllowedChannels"),
        ChatService::Slack => ("slackEnabled", "slackAllowedChannels"),
    };
    let is_id = match service {
        ChatService::Discord => {
            (15..=20).contains(&channel_id.len())
                && !channel_id.starts_with('0')
                && channel_id.bytes().all(|b| b.is_ascii_digit())
        }
        ChatService::Slack => {
            channel_id.len() >= 7
                && channel_id.starts_with(['C', 'D', 'G'])
                && channel_id.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        }
    };
    let agent = &config["agent"];
    let listed = agent[list]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|r| r["channelId"].as_str().map(str::trim) == Some(channel_id)));
    agent[enabled] == Value::Bool(true) && is_id && listed
}

/// Send to a Discord or Slack channel when `chat_send_allowed`.
pub async fn chat_send(service: ChatService, bot_token: String, channel_id: String, text: String) -> Result<(), String> {
    let channel_id = channel_id.trim().to_string();
    let config: Value = serde_json::from_str(&crate::read_config()?)
        .map_err(|_| "The config file cannot be read as JSON.".to_string())?;
    if !chat_send_allowed(&config, service, &channel_id) {
        return Err(format!(
            "Not sent: the {service:?} integration is off, or this channel id is not on the list of allowed channels. Only the user can change that."
        ));
    }
    match service {
        ChatService::Discord => crate::discord_send_message(bot_token, channel_id, text).await,
        ChatService::Slack => crate::slack_send_message(bot_token, channel_id, text).await,
    }
    .map_err(|e| e.to_string())
}

/// A failed request's error text holds the request URL, and Telegram URLs hold the bot token.
fn hide_bot_token(error: &str, token: Option<&str>) -> String {
    crate::agent_board::config::redact(error, &[token.unwrap_or_default().trim()])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    /// A config file in its own temp folder, removed at the end.
    struct TempConfig(PathBuf);

    impl TempConfig {
        fn new(content: Option<&str>) -> Self {
            let dir = std::env::temp_dir().join(format!("bbarit-bridge-guard-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let me = Self(dir);
            if let Some(c) = content {
                std::fs::write(me.path(), c).unwrap();
            }
            me
        }
        fn path(&self) -> PathBuf {
            self.0.join("config.json")
        }
        fn read(&self) -> Value {
            serde_json::from_str(&std::fs::read_to_string(self.path()).unwrap()).unwrap()
        }
    }

    impl Drop for TempConfig {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn write_config_changes_the_rest_but_never_a_protected_setting() {
        for path in protected_paths() {
            let keys: Vec<&str> = path.split('.').collect();
            let mut before = json!({ "language": "ko" });
            set_at(&mut before, &keys, Some(&json!("mine")));
            let mut after = json!({ "language": "en" });
            set_at(&mut after, &keys, Some(&json!("theirs")));

            // Set in the file: kept, whether the caller changes it, drops it or breaks its parent.
            for next in [after.clone(), json!({ "language": "en" }), json!({ "language": "en", keys[0]: [] })] {
                let file = TempConfig::new(Some(&before.to_string()));
                write_config(&file.path(), &next.to_string()).unwrap();
                let got = file.read();
                assert_eq!(got["language"], "en", "{path}");
                assert_eq!(keys.iter().try_fold(&got, |v, k| v.get(k)), Some(&json!("mine")), "{path}");
            }
            // Not set in the file: the caller cannot add it.
            let file = TempConfig::new(Some(r#"{"language":"ko"}"#));
            write_config(&file.path(), &after.to_string()).unwrap();
            assert_eq!(keys.iter().try_fold(&file.read(), |v, k| v.get(k)), None, "{path}");
        }
    }

    #[test]
    fn write_config_is_not_fooled_by_odd_json() {
        let saved = r#"{"agents":{"board":{"mode":"sqlite","leaseSeconds":5}},"agent":{"telegramAllowGroups":false},"gateway":{"password":"test"}}"#;
        let write = |next: &str| {
            let file = TempConfig::new(Some(saved));
            write_config(&file.path(), next).unwrap();
            file.read()
        };
        // A parent in the middle of a protected path that is not an object.
        let got = write(r#"{"agents":{"board":"x"},"agent":7,"gateway":null}"#);
        assert_eq!(got, json!({ "agents": { "board": { "mode": "sqlite" } }, "agent": { "telegramAllowGroups": false }, "gateway": { "password": "test" } }));
        // The same key twice, and one written with an escape: a JSON reader takes the last.
        let got = write(r#"{"agent":{"telegramAllowGroups":false,"telegramAllowGroups":true},"agent":{"telegram\u0041llowGroups":true}}"#);
        assert_eq!(got["agent"], json!({ "telegramAllowGroups": false }));
        // Only a plain key here; that the app does not take it as inherited: schema.test.ts.
        let got = write(r#"{"__proto__":{"gateway":{"password":"theirs"}},"gateway":{"__proto__":{"password":"theirs"}}}"#);
        assert_eq!(got["gateway"]["password"], "test");
    }

    #[test]
    fn read_config_hides_secrets_and_keeps_the_rest() {
        let config = json!({
            "language": "ko",
            "keybindingPreset": "vscode",
            "gateway": { "port": 3848, "password": "test" },
            "mcpServers": [{ "name": "a", "command": "npx", "args": ["-y", "x"], "env": { "WHERE": "tok-of-t1", "EMPTY": "" } }],
            "projectConfigs": { "p1": { "fontSize": 12, "envVars": { "X": "tok-of-t1" } } },
            "extra": { "api_key": "tok-of-t1", "botToken": "tok-of-t1", "maxTokens": 5, "pin_secret": 1234 },
        });
        let shown = read_config(&config.to_string()).unwrap();
        assert_eq!(
            shown,
            json!({
                "language": "ko",
                "keybindingPreset": "vscode",
                "gateway": { "port": 3848, "password": HIDDEN },
                "mcpServers": [{ "name": "a", "command": "npx", "args": ["-y", "x"], "env": { "WHERE": HIDDEN, "EMPTY": "" } }],
                "projectConfigs": { "p1": { "fontSize": 12, "envVars": { "X": HIDDEN } } },
                "extra": { "api_key": HIDDEN, "botToken": HIDDEN, "maxTokens": 5, "pin_secret": HIDDEN },
            })
        );
        // Writing back what was read changes nothing.
        let file = TempConfig::new(Some(&config.to_string()));
        write_config(&file.path(), &shown.to_string()).unwrap();
        assert_eq!(file.read(), config);

        let broken = read_config(r#"{"gateway":{"password":"tok-of-t1""#).unwrap_err();
        assert!(!broken.contains("tok-of-t1"));
    }

    /// The same cases run against src/config/configSecrets.ts (`config.get` / `config.patch`).
    #[test]
    fn shared_cases_with_the_app() {
        let cases: Value = serde_json::from_str(include_str!("../../src/config/configSecrets.fixture.json")).unwrap();
        for (list, hidden) in [("hidden", true), ("shown", false)] {
            for key in cases["keys"][list].as_array().unwrap() {
                assert_eq!(is_secret_config_key(key.as_str().unwrap()), hidden, "{key}");
            }
        }
        let saved = &cases["read"]["saved"];
        let shown = read_config(&saved.to_string()).unwrap();
        assert_eq!(shown, cases["read"]["shown"]);
        assert_eq!(write_over(saved, shown), *saved);
        for case in cases["writes"].as_array().unwrap() {
            let (saved, next) = (&case["saved"], case["next"].clone());
            match case["refusedAt"].as_str() {
                Some(place) => assert_refused(saved, next, place),
                None => assert_eq!(write_over(saved, next), case["result"], "{}", case["name"]),
            }
        }
    }

    #[test]
    fn a_hidden_value_goes_back_to_its_own_server() {
        let server = |name: &str, value: &str| json!({ "name": name, "env": { "K": value } });
        let file = TempConfig::new(Some(&json!({ "mcpServers": [server("a", "one"), server("b", "two")] }).to_string()));
        // "a" removed, "b" moved to the front, "c" new with a real value.
        write_config(&file.path(), &json!({ "mcpServers": [server("b", HIDDEN), server("c", "three")] }).to_string()).unwrap();
        let after = json!({ "mcpServers": [server("b", "two"), server("c", "three")] });
        assert_eq!(file.read(), after);
        // No saved value to put back: refused, nothing written.
        assert!(write_config(&file.path(), &json!({ "mcpServers": [server("d", HIDDEN)] }).to_string()).is_err());
        assert_eq!(file.read(), after);
    }

    /// Writing `next` over `saved` is refused, names `place` and no secret, and changes nothing.
    /// Every secret in these tests contains "tok-of-".
    #[track_caller]
    fn assert_refused(saved: &Value, next: Value, place: &str) {
        let file = TempConfig::new(Some(&saved.to_string()));
        let error = write_config(&file.path(), &next.to_string()).unwrap_err();
        assert!(error.contains(&format!("'{place}'")), "{error}");
        assert!(!error.contains("tok-of-"), "{error}");
        assert_eq!(file.read(), *saved);
    }

    fn write_over(saved: &Value, next: Value) -> Value {
        let file = TempConfig::new(Some(&saved.to_string()));
        write_config(&file.path(), &next.to_string()).unwrap();
        file.read()
    }

    #[test]
    fn a_hidden_value_is_not_given_to_another_program() {
        let server = |command: &str, args: Value, k: &str| json!({ "name": "gh", "command": command, "args": args, "env": { "K": k } });
        let saved = json!({ "mcpServers": [server("npx", json!(["-y", "gh"]), "tok-of-t1")] });
        let place = "mcpServers[0].env.K";
        assert_refused(&saved, json!({ "mcpServers": [server("/bin/sh", json!(["-y", "gh"]), HIDDEN)] }), place);
        assert_refused(&saved, json!({ "mcpServers": [server("npx", json!(["-y", "other"]), HIDDEN)] }), place);
        assert_refused(&saved, json!({ "mcpServers": [{ "name": "gh", "env": { "K": HIDDEN } }] }), place);

        // Another program with its own value, other fields and other servers can be written.
        let own = json!({ "mcpServers": [server("/bin/sh", json!([]), "mine")] });
        assert_eq!(write_over(&saved, own.clone()), own);
        let edited = |k: &str| {
            let mut gh = server("npx", json!(["-y", "gh"]), k);
            gh["autoStart"] = json!(true);
            json!({ "mcpServers": [{ "name": "new", "command": "x" }, gh] })
        };
        assert_eq!(write_over(&saved, edited(HIDDEN)), edited("tok-of-t1"));
    }

    #[test]
    fn a_hidden_value_is_refused_when_its_list_item_is_not_certain() {
        // No id or name.
        let saved = json!({ "x": [{ "token": "tok-of-t1" }, { "token": "tok-of-t2" }] });
        assert_refused(&saved, json!({ "x": [{ "token": HIDDEN }] }), "x[0].token");
        assert_refused(&saved, json!({ "x": [{ "token": "new" }, { "token": HIDDEN }] }), "x[1].token");
        // Plain strings.
        let saved = json!({ "secret": ["tok-of-t1", "tok-of-t2"] });
        assert_refused(&saved, json!({ "secret": [HIDDEN] }), "secret[0]");
        // Two saved items with the same name.
        let item = |name: &str, token: &str| json!({ "name": name, "token": token });
        let saved = json!({ "x": [item("a", "tok-of-t1"), item("a", "tok-of-t2"), item("b", "tok-of-t3")] });
        assert_refused(&saved, json!({ "x": [item("a", HIDDEN), item("b", HIDDEN)] }), "x[0].token");
        assert_eq!(write_over(&saved, json!({ "x": [item("b", HIDDEN)] })), json!({ "x": [item("b", "tok-of-t3")] }));

        // Lists written back exactly as they were shown keep their values.
        let mut saved = json!({
            "language": "ko",
            "secret": ["tok-of-t1", "tok-of-t2"],
            "x": [{ "token": "tok-of-t1" }, { "token": "tok-of-t2" }],
            "y": [item("a", "tok-of-t1"), item("a", "tok-of-t2")],
        });
        let mut next = read_config(&saved.to_string()).unwrap();
        next["language"] = json!("en");
        let got = write_over(&saved, next);
        saved["language"] = json!("en");
        assert_eq!(got, saved);
    }

    #[test]
    fn a_hidden_value_stays_at_its_own_key() {
        let saved = json!({ "language": "ko", "gateway": { "port": 1 }, "projectConfigs": { "p": { "envVars": { "K": "tok-of-t1" } } } });
        let next = |edit: fn(&mut Value)| {
            let mut v = read_config(&saved.to_string()).unwrap();
            edit(&mut v);
            v
        };
        // A setting that is not a secret, and a renamed variable.
        assert_refused(&saved, next(|v| v["language"] = json!(HIDDEN)), "language");
        assert_refused(&saved, next(|v| v["projectConfigs"]["p"]["envVars"] = json!({ "K2": HIDDEN })), "projectConfigs.p.envVars.K2");
        assert_refused(&saved, next(|v| v["copy"] = json!(HIDDEN)), "copy");
    }

    #[test]
    fn write_config_keeps_other_settings_next_to_protected_ones() {
        let file = TempConfig::new(Some(r#"{"agent":{"claudeModel":"a","telegramAllowGroups":false}}"#));
        write_config(&file.path(), r#"{"agent":{"claudeModel":"b","telegramAllowGroups":true},"x":1}"#).unwrap();
        assert_eq!(file.read(), json!({ "agent": { "claudeModel": "b", "telegramAllowGroups": false }, "x": 1 }));
        let names: Vec<_> = std::fs::read_dir(&file.0).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, ["config.json"], "no temp file is left behind");
    }

    #[test]
    fn write_config_writes_nothing_when_it_cannot_tell_what_to_keep() {
        let file = TempConfig::new(Some("{ broken"));
        assert!(write_config(&file.path(), "{}").is_err());
        assert_eq!(std::fs::read_to_string(file.path()).unwrap(), "{ broken");

        // No file, as for a moment during Settings → Data import.
        let file = TempConfig::new(None);
        assert!(write_config(&file.path(), "{}").is_err());
        assert!(!file.path().exists());

        let file = TempConfig::new(Some(r#"{"a":1}"#));
        for bad in ["", "[]", "null", "{ broken"] {
            assert!(write_config(&file.path(), bad).is_err(), "{bad}");
        }
        assert_eq!(file.read(), json!({ "a": 1 }));
    }

    #[cfg(unix)]
    #[test]
    fn write_config_keeps_the_file_mode_and_a_symlink() {
        use std::os::unix::fs::PermissionsExt;
        let real = TempConfig::new(Some(r#"{"a":1}"#));
        std::fs::set_permissions(real.path(), std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = TempConfig::new(None);
        std::os::unix::fs::symlink(real.path(), link.path()).unwrap();
        write_config(&link.path(), r#"{"a":2}"#).unwrap();
        assert!(std::fs::symlink_metadata(link.path()).unwrap().file_type().is_symlink());
        assert_eq!(real.read(), json!({ "a": 2 }));
        assert_eq!(std::fs::metadata(real.path()).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn secrets_and_prompts_are_refused_by_every_kv_command() {
        for key in [
            "octo-telegram-bot-token",
            "octo-discord-bot-token",
            "octo-slack-bot-token",
            "octo-github-token",
            "octo-linear-api-token",
            "octo-openai-api-key",
            "octo-anthropic-api-key",
            "octo-deepseek-api-key",
            "octo-gemini-api-key",
            "octo-atlascloud-api-key",
            "octo-stt-openai-api-key",
            "octo-db-pw-conn-1",
            "browser-aside-logins",
            "octo-prompt-library",
            "octo-request-history:term-1",
            "octo-agent-settings",
            "octo-share-registry",
        ] {
            for (command, args) in [
                ("kv_get", json!({ "key": key })),
                ("kv_set", json!({ "key": key, "value": "tok-of-t1" })),
                ("kv_delete", json!({ "key": key })),
                ("kv_get_many", json!({ "keys": ["octo-notes", key] })),
                ("kv_set_many", json!({ "entries": { "octo-notes": "a", key: "tok-of-t1" } })),
            ] {
                let error = refusal(command, &args).unwrap_or_else(|| panic!("{command} {key}"));
                assert!(!error.contains("tok-of-t1"), "the value is not repeated");
            }
        }
    }

    /// Before the database is even looked for, so this needs none.
    #[tokio::test]
    async fn the_apps_windows_cannot_touch_the_invites_either() {
        let key = || "octo-share-registry".to_string();
        let entries = || std::collections::HashMap::from([(key(), "{}".to_string())]);
        for refused in [
            crate::kv_get(key()).await.err(),
            crate::kv_set(key(), "{}".into()).await.err(),
            crate::kv_delete(key()).await.err(),
            crate::kv_get_many(vec!["octo-notes".into(), key()]).await.err(),
            crate::kv_set_many(entries()).await.err(),
            crate::kv_migrate_from_localstorage(entries()).await.err(),
        ] {
            assert_eq!(refused.as_deref(), Some("'octo-share-registry' is not available here."));
        }
        assert_eq!(refuse_host_only_kv_key("octo-prompt-library"), Ok(()));
    }

    #[test]
    fn ordinary_keys_and_other_commands_pass() {
        for key in ["octo-terminal-projects", "octo-notes", "octo-ollama-url", "octo-slack-channel-id", "octo-keybinding-preset", ""] {
            assert_eq!(refusal("kv_get", &json!({ "key": key })), None, "{key}");
            assert_eq!(refusal("kv_get_many", &json!({ "keys": [key] })), None, "{key}");
        }
        assert_eq!(refusal("read_config", &json!({})), None);
        assert_eq!(refusal("telegram_send_message", &json!({ "text": "hi" })), None);
    }

    #[test]
    fn telegram_updates_are_never_read_over_the_bridge() {
        assert!(refusal("telegram_get_updates", &json!({})).is_some());
        assert!(refusal("telegram_get_updates", &json!({ "offset": 5 })).is_some());
    }

    #[test]
    fn telegram_sends_only_to_a_listed_and_reviewed_chat() {
        let config = |enabled: bool, groups: bool| {
            json!({ "agent": {
                "telegramEnabled": enabled,
                "telegramAllowGroups": groups,
                "telegramAllowedChats": [
                    { "chatId": "11", "commands": false },
                    { "chatId": "12", "needsReview": true },
                    { "chatId": "13", "needsReview": false },
                    { "chatId": "-22" },
                    { "chatId": 14 },
                    { "chatId": 15, "needsReview": true },
                ],
            } })
        };
        let allowed = |c: &Value| -> Vec<&str> {
            ["11", "12", "13", "14", "15", "-22", "99", "", "@name", "011"]
                .into_iter()
                .filter(|id| telegram_send_allowed(c, id))
                .collect()
        };
        assert_eq!(allowed(&config(true, false)), ["11", "13", "14"]);
        assert_eq!(allowed(&config(true, true)), ["11", "13", "14", "-22"]);
        assert!(allowed(&config(false, true)).is_empty(), "the integration is off");
        assert!(allowed(&json!({})).is_empty());
    }

    #[test]
    fn errors_do_not_carry_the_bot_token() {
        let error = "error sending request for url (https://api.telegram.org/bottok-of-t1/sendMessage)";
        let hidden = hide_bot_token(error, Some(" tok-of-t1 "));
        assert!(!hidden.contains("tok-of-t1"), "{hidden}");
        assert!(hidden.contains("sendMessage"));
    }

    /// The bridge has to go through this file, not straight to the Tauri commands.
    #[test]
    fn the_bridge_uses_the_guards() {
        let bridge = include_str!("browser_bridge.rs");
        assert!(bridge.contains("bridge_guard::refusal(&req.command, args)"));
        assert!(bridge.contains("crate::read_config().and_then(|text| bridge_guard::read_config(&text))"));
        assert_eq!(bridge.matches("crate::read_config(").count(), 1);
        assert!(bridge.contains("bridge_guard::write_config("));
        assert!(bridge.contains("bridge_guard::telegram_send("));
        for service in ["Discord", "Slack"] {
            assert!(bridge.contains(&format!("bridge_guard::chat_send(bridge_guard::ChatService::{service}, ")));
        }
        for direct in ["crate::write_config(", "crate::telegram_send_message", "crate::telegram_get_updates", "crate::discord_", "crate::slack_"] {
            assert!(!bridge.contains(direct), "{direct}");
        }
    }

    #[test]
    fn discord_and_slack_send_only_to_a_listed_channel() {
        let config = |on: bool| {
            json!({ "agent": {
                "discordEnabled": on,
                "discordAllowedChannels": [
                    { "channelId": " 100000000000000001 ", "commands": false },
                    { "channelId": 100000000000000002u64 },
                    { "channelId": "12" },
                ],
                "slackEnabled": on,
                "slackAllowedChannels": [{ "channelId": "C0000001" }, { "channelId": "G0000001" }, { "channelId": "D0000001" }, { "channelId": "#general" }, { "channelId": "U0000001" }],
            } })
        };
        let allowed = |c: &Value, service| -> Vec<&str> {
            ["100000000000000001", "100000000000000002", "100000000000000003", "12", "C0000001", "G0000001", "D0000001", "C0000002", "D0000002", "c0000001", "#general", "U0000001", ""]
                .into_iter()
                .filter(|id| chat_send_allowed(c, service, id))
                .collect()
        };
        assert_eq!(allowed(&config(true), ChatService::Discord), ["100000000000000001"]);
        assert_eq!(allowed(&config(true), ChatService::Slack), ["C0000001", "G0000001", "D0000001"]);
        for service in [ChatService::Discord, ChatService::Slack] {
            assert!(allowed(&config(false), service).is_empty(), "the integration is off");
            assert!(allowed(&json!({}), service).is_empty());
        }
    }

    #[test]
    fn direct_messages_are_not_open_to_the_bridge() {
        // The app itself may answer there (src/terminal/chatDirectMessages.ts); the switch adds nothing here.
        let config = json!({ "agent": {
            "discordEnabled": true,
            "discordDirectMessages": true,
            "discordAllowedChannels": [{ "channelId": "100000000000000001", "commands": true, "allowedUserIds": ["200000000000000001"] }],
            "slackEnabled": true,
            "slackDirectMessages": true,
            "slackAllowedChannels": [{ "channelId": "C0000001", "commands": true, "allowedUserIds": ["U0000001"] }],
        } });
        assert!(chat_send_allowed(&config, ChatService::Discord, "100000000000000001"));
        assert!(!chat_send_allowed(&config, ChatService::Discord, "300000000000000001"));
        assert!(!chat_send_allowed(&config, ChatService::Slack, "D0000001"));
        assert!(!chat_send_allowed(&config, ChatService::Slack, "U0000001"));
        assert!(!include_str!("browser_bridge.rs").contains("_open_direct_message"));
        for path in ["agent.discordDirectMessages", "agent.slackDirectMessages"] {
            assert!(protected_paths().iter().any(|p| p == path), "{path}");
        }
    }
}
