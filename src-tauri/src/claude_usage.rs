//! Usage counters of one Claude Code session, read from the session record the CLI writes
//! (`<claude config>/projects/<encoded cwd>/<session id>.jsonl`). Data layer of R5 in
//! docs/superpowers/specs/2026-12-07-agent-team-usage-budget-design.md.
//!
//! Record shape relied on (Claude Code 2.1.30x-2.1.33x, one JSON object per line):
//! - a model call is a `"type":"assistant"` line with `message.usage.{input_tokens,
//!   cache_creation_input_tokens, cache_read_input_tokens, output_tokens}`;
//! - one call is streamed as several such lines (one per content block) sharing
//!   `message.id` (top-level `requestId` is missing on some lines), so lines are deduped on
//!   `message.id`, then `requestId`, then `uuid`;
//! - `message.model == "<synthetic>"` lines are local notices / API errors, not calls;
//! - `isSidechain: true` marks sub-agent lines. Current CLIs write sub-agents to separate
//!   files (`<session id>/subagents/agent-*.jsonl`, not read here); lines found in the main
//!   file are counted apart as `subagent*`;
//! - a compaction is a `"type":"system"` line with `"subtype":"compact_boundary"`.
//!
//! Definitions (as built):
//! - `requests`: distinct model calls of the tab's own (non-sidechain) conversation;
//! - `context_tokens`: input + cache write + cache read of the latest main-chain call, about
//!   what the next call carries;
//! - token sums: input, cache write, cache read and output kept apart, plus their total. No
//!   price is applied.
//!
//! Reading is incremental and bounded: each file keeps a cursor (identity, byte offset,
//! running counters), each call reads at most `max_read` new bytes, a partial last line is
//! left for the next call, invalid and oversized lines are skipped. A file that shrank or
//! was replaced starts over. Only numbers and timestamps leave this module; no line content
//! is returned or logged.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::browser_bridge::is_uuid;

/// Bytes read per call; a long session catches up over several polls (`caught_up` false).
pub const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
/// Longer lines (huge tool results) are skipped without being parsed.
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
/// Session files remembered at once (least recently read one is dropped).
const MAX_CURSORS: usize = 64;
/// Recent call ids kept for dedupe; repeats of one call are adjacent in practice.
const RECENT_IDS: usize = 256;

#[derive(Clone, Copy)]
pub struct Limits {
    pub max_read: u64,
    pub max_line: usize,
}

impl Limits {
    pub const DEFAULT: Limits = Limits { max_read: MAX_READ_BYTES, max_line: MAX_LINE_BYTES };
}

#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
struct Tokens {
    input: u64,
    cache_write: u64,
    cache_read: u64,
    output: u64,
}

impl Tokens {
    fn context(&self) -> u64 {
        self.input.saturating_add(self.cache_write).saturating_add(self.cache_read)
    }
    fn total(&self) -> u64 {
        self.context().saturating_add(self.output)
    }
    fn add(&mut self, o: &Tokens) {
        self.input = self.input.saturating_add(o.input);
        self.cache_write = self.cache_write.saturating_add(o.cache_write);
        self.cache_read = self.cache_read.saturating_add(o.cache_read);
        self.output = self.output.saturating_add(o.output);
    }
    fn sub(&mut self, o: &Tokens) {
        self.input = self.input.saturating_sub(o.input);
        self.cache_write = self.cache_write.saturating_sub(o.cache_write);
        self.cache_read = self.cache_read.saturating_sub(o.cache_read);
        self.output = self.output.saturating_sub(o.output);
    }
}

#[derive(Default, Clone)]
struct Counters {
    requests: u64,
    tokens: Tokens,
    /// Id and usage of the latest main-chain call (context size comes from it).
    latest: Option<(String, Tokens)>,
    last_request_at: Option<String>,
    subagent_requests: u64,
    subagent_tokens: Tokens,
    compactions: u64,
    /// Calls seen lately: id -> (sidechain, usage counted), in arrival order.
    recent: HashMap<String, (bool, Tokens)>,
    recent_order: VecDeque<String>,
}

#[derive(Deserialize)]
struct RecordUsage {
    input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct RecordMessage {
    id: Option<String>,
    model: Option<String>,
    usage: Option<RecordUsage>,
}

#[derive(Deserialize)]
struct RecordLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    subtype: Option<String>,
    #[serde(rename = "isSidechain")]
    is_sidechain: Option<bool>,
    #[serde(rename = "requestId")]
    request_id: Option<String>,
    uuid: Option<String>,
    timestamp: Option<String>,
    message: Option<RecordMessage>,
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// Keep a timestamp only when it looks like an ISO time (never arbitrary text).
fn clean_timestamp(ts: Option<String>) -> Option<String> {
    ts.filter(|t| !t.is_empty() && t.len() <= 40 && t.bytes().all(|b| b.is_ascii_digit() || b"-:.TZ+".contains(&b)))
}

impl Counters {
    fn apply_line(&mut self, line: &[u8]) {
        // Cheap filter first: most bytes are tool results and request blobs. A quoted
        // `"type":"assistant"` inside a string is escaped (`\"`), so it never matches here.
        let assistant = contains(line, b"\"type\":\"assistant\"");
        if !assistant && !contains(line, b"\"compact_boundary\"") {
            return;
        }
        let Ok(rec) = serde_json::from_slice::<RecordLine>(line) else {
            return;
        };
        match rec.kind.as_deref() {
            Some("system") if rec.subtype.as_deref() == Some("compact_boundary") => {
                if rec.is_sidechain != Some(true) {
                    self.compactions += 1;
                }
            }
            Some("assistant") => self.apply_call(rec),
            _ => {}
        }
    }

    fn apply_call(&mut self, rec: RecordLine) {
        let Some(msg) = rec.message else { return };
        if msg.model.as_deref() == Some("<synthetic>") {
            return;
        }
        let Some(u) = msg.usage else { return };
        let usage = Tokens {
            input: u.input_tokens.unwrap_or(0),
            cache_write: u.cache_creation_input_tokens.unwrap_or(0),
            cache_read: u.cache_read_input_tokens.unwrap_or(0),
            output: u.output_tokens.unwrap_or(0),
        };
        let sidechain = rec.is_sidechain == Some(true);
        let id = msg.id.or(rec.request_id).or(rec.uuid).filter(|s| !s.is_empty() && s.len() <= 200);
        let ts = clean_timestamp(rec.timestamp);

        if let Some(id) = id.as_ref() {
            if let Some((was_side, counted)) = self.recent.get(id).copied() {
                // Another line of a call already counted: replace its usage if it changed.
                if counted != usage {
                    let sums = if was_side { &mut self.subagent_tokens } else { &mut self.tokens };
                    sums.sub(&counted);
                    sums.add(&usage);
                    self.recent.insert(id.clone(), (was_side, usage));
                    if let Some((latest_id, latest)) = self.latest.as_mut() {
                        if latest_id == id {
                            *latest = usage;
                        }
                    }
                }
                return;
            }
            self.recent.insert(id.clone(), (sidechain, usage));
            self.recent_order.push_back(id.clone());
            while self.recent_order.len() > RECENT_IDS {
                if let Some(old) = self.recent_order.pop_front() {
                    self.recent.remove(&old);
                }
            }
        }

        if sidechain {
            self.subagent_requests += 1;
            self.subagent_tokens.add(&usage);
        } else {
            self.requests += 1;
            self.tokens.add(&usage);
            self.latest = Some((id.unwrap_or_default(), usage));
            if ts.is_some() {
                self.last_request_at = ts;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct FileIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn identity(meta: &std::fs::Metadata) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    Some(FileIdentity { dev: meta.dev(), ino: meta.ino() })
}

#[cfg(not(unix))]
fn identity(_meta: &std::fs::Metadata) -> Option<FileIdentity> {
    None
}

#[derive(Default)]
struct Cursor {
    identity: Option<FileIdentity>,
    offset: u64,
    /// Inside a line longer than the line limit: drop bytes up to the next newline.
    skipping: bool,
    counters: Counters,
    last_used: u64,
}

impl Cursor {
    /// Read the bytes appended since the last call (at most `limits.max_read`). Returns true
    /// when the cursor reached `len`.
    fn advance<R: Read + Seek>(&mut self, file: &mut R, len: u64, limits: Limits) -> std::io::Result<bool> {
        if self.offset >= len {
            return Ok(true);
        }
        let want = (len - self.offset).min(limits.max_read);
        file.seek(SeekFrom::Start(self.offset))?;
        let mut buf = Vec::with_capacity(want as usize);
        file.by_ref().take(want).read_to_end(&mut buf)?;
        let mut pos = 0usize;
        while pos < buf.len() {
            match buf[pos..].iter().position(|b| *b == b'\n') {
                Some(i) => {
                    let line = &buf[pos..pos + i];
                    if self.skipping {
                        self.skipping = false;
                    } else if line.len() <= limits.max_line {
                        self.counters.apply_line(line);
                    }
                    pos += i + 1;
                }
                None => {
                    // A partial last line waits for the rest, unless it is already too long
                    // (or the tail of one): then it is dropped without keeping it in memory.
                    if self.skipping || buf.len() - pos > limits.max_line {
                        self.skipping = true;
                        pos = buf.len();
                    }
                    break;
                }
            }
        }
        self.offset += pos as u64;
        Ok(self.offset >= len)
    }
}

/// What the app gets back: numbers and timestamps only.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSessionUsage {
    pub requests: u64,
    /// Latest main-chain call's input + cache write + cache read; None before the first call.
    pub context_tokens: Option<u64>,
    pub input_tokens: u64,
    pub cache_write_tokens: u64,
    pub cache_read_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub subagent_requests: u64,
    pub subagent_tokens: u64,
    pub compactions: u64,
    /// Timestamp (as written by the CLI, ISO 8601) of the latest main-chain call.
    pub last_request_at: Option<String>,
    /// Bytes of the record read so far and its size: `caught_up` false while catching up.
    pub bytes_read: u64,
    pub file_bytes: u64,
    pub caught_up: bool,
}

fn snapshot(c: &Cursor, file_bytes: u64, caught_up: bool) -> ClaudeSessionUsage {
    let k = &c.counters;
    ClaudeSessionUsage {
        requests: k.requests,
        context_tokens: k.latest.as_ref().map(|(_, t)| t.context()),
        input_tokens: k.tokens.input,
        cache_write_tokens: k.tokens.cache_write,
        cache_read_tokens: k.tokens.cache_read,
        output_tokens: k.tokens.output,
        total_tokens: k.tokens.total(),
        subagent_requests: k.subagent_requests,
        subagent_tokens: k.subagent_tokens.total(),
        compactions: k.compactions,
        last_request_at: k.last_request_at.clone(),
        bytes_read: c.offset,
        file_bytes,
        caught_up,
    }
}

#[derive(Default)]
pub struct Cursors {
    map: HashMap<PathBuf, Cursor>,
    tick: u64,
}

impl Cursors {
    /// Advance the cursor of `path` (an already resolved, canonical session file).
    pub fn read(&mut self, path: &Path, limits: Limits) -> Result<ClaudeSessionUsage, String> {
        let mut file = File::open(path).map_err(|_| "session record not readable".to_string())?;
        let meta = file.metadata().map_err(|_| "session record not readable".to_string())?;
        if !meta.is_file() {
            return Err("session record is not a file".into());
        }
        let len = meta.len();
        let id = identity(&meta);
        self.tick += 1;
        let tick = self.tick;
        let cur = self.map.entry(path.to_path_buf()).or_default();
        // Replaced (new inode) or truncated: start over.
        if cur.identity != id || len < cur.offset {
            *cur = Cursor { identity: id, ..Cursor::default() };
        }
        cur.last_used = tick;
        let caught_up = cur.advance(&mut file, len, limits).map_err(|_| "session record not readable".to_string())?;
        let out = snapshot(cur, len, caught_up);
        if self.map.len() > MAX_CURSORS {
            if let Some(oldest) = self.map.iter().min_by_key(|(_, c)| c.last_used).map(|(p, _)| p.clone()) {
                self.map.remove(&oldest);
            }
        }
        Ok(out)
    }
}

fn is_project_folder_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 512 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// `<project_dir>/<session_id>.jsonl`, only when `project_dir` is a direct child of
/// `projects_root` after resolving symlinks and the file stays in it. `project_dir` comes from
/// `claudeProjectSessionDir` (src/terminal/claudeSessionDir.ts), so the cwd encoding rule is
/// not repeated here.
pub fn resolve_session_file(projects_root: &Path, project_dir: &str, session_id: &str) -> Result<PathBuf, String> {
    let session_id = session_id.trim();
    if !is_uuid(session_id) {
        return Err("sessionId must be a uuid".into());
    }
    let dir = Path::new(project_dir.trim());
    if !dir.is_absolute() || dir.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err("project folder must be an absolute path".into());
    }
    if !dir.file_name().and_then(|n| n.to_str()).is_some_and(is_project_folder_name) {
        return Err("not a Claude project folder".into());
    }
    let root = projects_root.canonicalize().map_err(|_| "Claude projects folder not found".to_string())?;
    let canon_dir = dir.canonicalize().map_err(|_| "session record not found".to_string())?;
    if canon_dir.parent() != Some(root.as_path()) {
        return Err("outside the Claude projects folder".into());
    }
    let file = canon_dir.join(format!("{}.jsonl", session_id.to_ascii_lowercase()));
    let canon_file = file.canonicalize().map_err(|_| "session record not found".to_string())?;
    if canon_file.parent() != Some(canon_dir.as_path()) {
        return Err("outside the Claude projects folder".into());
    }
    Ok(canon_file)
}

fn cursors() -> &'static Mutex<Cursors> {
    static CURSORS: OnceLock<Mutex<Cursors>> = OnceLock::new();
    CURSORS.get_or_init(|| Mutex::new(Cursors::default()))
}

/// Usage of one Claude session for Team status / budgets. `project_dir` is the tab's Claude
/// project folder (`claudeProjectSessionDir`). Async: file reads never run on the main thread.
#[tauri::command(async)]
pub fn claude_session_usage(project_dir: String, session_id: String) -> Result<ClaudeSessionUsage, String> {
    let root = crate::claude_config_dir().ok_or_else(|| "no home directory".to_string())?.join("projects");
    let path = resolve_session_file(&root, &project_dir, &session_id)?;
    let mut guard = cursors().lock().unwrap_or_else(|e| e.into_inner());
    guard.read(&path, Limits::DEFAULT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const SID: &str = "0b7c2a4e-1111-4222-8333-944455556666";

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bbarit-claude-usage-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A synthetic assistant line (shape of the real record, invented values).
    fn call(id: &str, side: bool, i: u64, cw: u64, cr: u64, o: u64) -> String {
        format!(
            r#"{{"type":"assistant","isSidechain":{side},"uuid":"u-{id}-{o}","timestamp":"2026-01-02T03:04:05.000Z","message":{{"id":"{id}","type":"message","role":"assistant","model":"m","content":[{{"type":"text","text":"x"}}],"usage":{{"input_tokens":{i},"cache_creation_input_tokens":{cw},"cache_read_input_tokens":{cr},"output_tokens":{o}}}}}}}"#
        ) + "\n"
    }

    fn feed(text: &str) -> Counters {
        let mut c = Counters::default();
        for line in text.split('\n') {
            c.apply_line(line.as_bytes());
        }
        c
    }

    #[test]
    fn streamed_lines_of_one_call_count_once() {
        let text = [call("msg_a", false, 10, 100, 1000, 5), call("msg_a", false, 10, 100, 1000, 5), call("msg_b", false, 1, 2, 3, 4)].concat();
        let c = feed(&text);
        assert_eq!(c.requests, 2);
        assert_eq!(c.tokens, Tokens { input: 11, cache_write: 102, cache_read: 1003, output: 9 });
        assert_eq!(c.latest.as_ref().map(|(_, t)| t.context()), Some(6));
    }

    #[test]
    fn a_repeat_with_new_usage_replaces_the_earlier_numbers() {
        let text = [call("msg_a", false, 10, 0, 0, 1), call("msg_a", false, 10, 0, 0, 50)].concat();
        let c = feed(&text);
        assert_eq!(c.requests, 1);
        assert_eq!(c.tokens.output, 50);
        assert_eq!(c.latest.as_ref().map(|(_, t)| t.output), Some(50));
    }

    #[test]
    fn sidechain_calls_are_counted_apart() {
        let text = [call("msg_a", false, 10, 0, 100, 1), call("msg_s", true, 5, 5, 5, 5), call("msg_s", true, 5, 5, 5, 5)].concat();
        let c = feed(&text);
        assert_eq!(c.requests, 1);
        assert_eq!(c.tokens.total(), 111);
        assert_eq!(c.subagent_requests, 1);
        assert_eq!(c.subagent_tokens.total(), 20);
        // The context size stays the main chain's.
        assert_eq!(c.latest.as_ref().map(|(_, t)| t.context()), Some(110));
    }

    #[test]
    fn synthetic_invalid_and_other_lines_are_ignored_and_compactions_counted() {
        let text = [
            r#"{"type":"assistant","message":{"model":"<synthetic>","usage":{"input_tokens":0,"output_tokens":0}}}"#.to_string() + "\n",
            "{\"type\":\"assistant\", not json\n".to_string(),
            r#"{"type":"user","message":{"role":"user","content":"say \"type\":\"assistant\""}}"#.to_string() + "\n",
            r#"{"type":"system","subtype":"compact_boundary","isSidechain":false,"compactMetadata":{"preTokens":1,"postTokens":1}}"#.to_string() + "\n",
            call("msg_a", false, 1, 0, 0, 1),
        ]
        .concat();
        let c = feed(&text);
        assert_eq!(c.requests, 1);
        assert_eq!(c.compactions, 1);
        assert_eq!(c.last_request_at.as_deref(), Some("2026-01-02T03:04:05.000Z"));
    }

    #[test]
    fn calls_without_message_id_fall_back_to_request_id() {
        let line = |o: u64| format!(r#"{{"type":"assistant","requestId":"req_1","message":{{"model":"m","usage":{{"input_tokens":1,"output_tokens":{o}}}}}}}"#) + "\n";
        let c = feed(&[line(2), line(2)].concat());
        assert_eq!(c.requests, 1);
    }

    fn write(path: &Path, text: &str, append: bool) {
        let mut f = std::fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(path).unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }

    #[test]
    fn appends_are_read_incrementally_and_a_partial_last_line_waits() {
        let dir = temp_dir("inc");
        let path = dir.join("s.jsonl");
        let mut cursors = Cursors::default();
        write(&path, &call("msg_a", false, 1, 0, 0, 1), false);
        let first = cursors.read(&path, Limits::DEFAULT).unwrap();
        assert_eq!(first.requests, 1);
        assert!(first.caught_up);

        // Half a line: not consumed yet.
        let second_line = call("msg_b", false, 2, 0, 0, 2);
        let (head, tail) = second_line.split_at(40);
        write(&path, head, true);
        let r = cursors.read(&path, Limits::DEFAULT).unwrap();
        assert_eq!(r.requests, 1);
        assert_eq!(r.bytes_read, first.file_bytes);

        write(&path, tail, true);
        let r = cursors.read(&path, Limits::DEFAULT).unwrap();
        assert_eq!(r.requests, 2);
        assert_eq!(r.total_tokens, 6);
        assert_eq!(r.bytes_read, r.file_bytes);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reads_are_capped_and_catch_up_over_calls() {
        let dir = temp_dir("cap");
        let path = dir.join("s.jsonl");
        let text: String = (0..10).map(|n| call(&format!("msg_{n}"), false, 1, 0, 0, 1)).collect();
        write(&path, &text, false);
        let line_len = call("msg_0", false, 1, 0, 0, 1).len() as u64;
        let limits = Limits { max_read: line_len * 3, max_line: 4096 };
        let mut cursors = Cursors::default();
        let r = cursors.read(&path, limits).unwrap();
        assert_eq!(r.requests, 3);
        assert!(!r.caught_up);
        let mut last = r;
        for _ in 0..5 {
            last = cursors.read(&path, limits).unwrap();
        }
        assert_eq!(last.requests, 10);
        assert!(last.caught_up);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_truncated_or_replaced_file_starts_over() {
        let dir = temp_dir("trunc");
        let path = dir.join("s.jsonl");
        let mut cursors = Cursors::default();
        write(&path, &[call("msg_a", false, 1, 0, 0, 1), call("msg_b", false, 1, 0, 0, 1)].concat(), false);
        assert_eq!(cursors.read(&path, Limits::DEFAULT).unwrap().requests, 2);
        // Shrunk in place.
        write(&path, &call("msg_c", false, 7, 0, 0, 1), false);
        let r = cursors.read(&path, Limits::DEFAULT).unwrap();
        assert_eq!(r.requests, 1);
        assert_eq!(r.input_tokens, 7);
        // Replaced by a new file (new inode) that is longer than the old offset.
        let other = dir.join("new.jsonl");
        write(&other, &[call("msg_x", false, 1, 0, 0, 1), call("msg_y", false, 1, 0, 0, 1), call("msg_z", false, 1, 0, 0, 1)].concat(), false);
        std::fs::rename(&other, &path).unwrap();
        #[cfg(unix)]
        assert_eq!(cursors.read(&path, Limits::DEFAULT).unwrap().requests, 3);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_oversized_line_is_skipped_without_losing_the_next_one() {
        let dir = temp_dir("big");
        let path = dir.join("s.jsonl");
        let big = format!("{{\"type\":\"assistant\",\"pad\":\"{}\"}}\n", "x".repeat(5000));
        write(&path, &[call("msg_a", false, 1, 0, 0, 1), big, call("msg_b", false, 1, 0, 0, 1)].concat(), false);
        let limits = Limits { max_read: 2048, max_line: 1024 };
        let mut cursors = Cursors::default();
        let mut last = cursors.read(&path, limits).unwrap();
        for _ in 0..10 {
            if last.caught_up {
                break;
            }
            last = cursors.read(&path, limits).unwrap();
        }
        assert!(last.caught_up);
        assert_eq!(last.requests, 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn session_paths_are_checked() {
        let base = temp_dir("path");
        let root = base.join("projects");
        let proj = root.join("-tmp-work");
        std::fs::create_dir_all(&proj).unwrap();
        write(&proj.join(format!("{SID}.jsonl")), &call("msg_a", false, 1, 0, 0, 1), false);
        let proj_s = proj.to_string_lossy().to_string();

        let ok = resolve_session_file(&root, &proj_s, SID).unwrap();
        assert!(ok.ends_with(format!("{SID}.jsonl")));
        assert_eq!(resolve_session_file(&root, &proj_s, &SID.to_uppercase()).unwrap(), ok);

        for bad in ["", "../x", "0b7c2a4e-1111-4222-8333-94445555666", "0b7c2a4e/1111-4222-8333-944455556666", "a/../../etc/passwd"] {
            assert_eq!(resolve_session_file(&root, &proj_s, bad), Err("sessionId must be a uuid".into()), "{bad}");
        }
        // `..`, relative paths and odd folder names.
        let dotdot = format!("{}/../-tmp-work", root.join("-tmp-work").to_string_lossy());
        assert!(resolve_session_file(&root, &dotdot, SID).is_err());
        assert!(resolve_session_file(&root, "projects/-tmp-work", SID).is_err());
        assert!(resolve_session_file(&root, &root.join("a b").to_string_lossy(), SID).is_err());
        // A folder outside the projects folder.
        let outside = base.join("-elsewhere");
        std::fs::create_dir_all(&outside).unwrap();
        write(&outside.join(format!("{SID}.jsonl")), "", false);
        assert_eq!(resolve_session_file(&root, &outside.to_string_lossy(), SID), Err("outside the Claude projects folder".into()));
        // Nested deeper than one level.
        let nested = proj.join("-deeper");
        std::fs::create_dir_all(&nested).unwrap();
        assert!(resolve_session_file(&root, &nested.to_string_lossy(), SID).is_err());
        #[cfg(unix)]
        {
            // A symlinked project folder pointing outside, and a symlinked record file.
            let link_dir = root.join("-linked");
            std::os::unix::fs::symlink(&outside, &link_dir).unwrap();
            assert_eq!(resolve_session_file(&root, &link_dir.to_string_lossy(), SID), Err("outside the Claude projects folder".into()));
            let proj2 = root.join("-tmp-two");
            std::fs::create_dir_all(&proj2).unwrap();
            std::os::unix::fs::symlink(outside.join(format!("{SID}.jsonl")), proj2.join(format!("{SID}.jsonl"))).unwrap();
            assert_eq!(resolve_session_file(&root, &proj2.to_string_lossy(), SID), Err("outside the Claude projects folder".into()));
        }
        // Missing record.
        assert_eq!(resolve_session_file(&root, &proj_s, "0b7c2a4e-1111-4222-8333-000000000000"), Err("session record not found".into()));
        std::fs::remove_dir_all(&base).ok();
    }

    /// Manual check against a real record (prints numbers only):
    /// `BBARIT_USAGE_SAMPLE=<file.jsonl> cargo test ... claude_usage -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_record_sample() {
        let Ok(path) = std::env::var("BBARIT_USAGE_SAMPLE") else { return };
        let mut cursors = Cursors::default();
        let mut r = cursors.read(Path::new(&path), Limits::DEFAULT).unwrap();
        while !r.caught_up {
            r = cursors.read(Path::new(&path), Limits::DEFAULT).unwrap();
        }
        println!("requests={} context={:?} total={} sub={} compactions={}", r.requests, r.context_tokens, r.total_tokens, r.subagent_requests, r.compactions);
    }

    #[test]
    fn the_snapshot_holds_numbers_only() {
        let dir = temp_dir("snap");
        let path = dir.join("s.jsonl");
        write(&path, &[call("msg_a", false, 1, 2, 3, 4), call("msg_s", true, 1, 1, 1, 1)].concat(), false);
        let r = Cursors::default().read(&path, Limits::DEFAULT).unwrap();
        let v = serde_json::to_value(&r).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["bytesRead", "cacheReadTokens", "cacheWriteTokens", "caughtUp", "compactions", "contextTokens", "fileBytes", "inputTokens", "lastRequestAt", "outputTokens", "requests", "subagentRequests", "subagentTokens", "totalTokens"]
        );
        assert_eq!((r.requests, r.context_tokens, r.total_tokens, r.subagent_requests, r.subagent_tokens), (1, Some(6), 10, 1, 4));
        std::fs::remove_dir_all(&dir).ok();
    }
}
