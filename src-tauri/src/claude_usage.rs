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
//! - a compaction is a `"type":"system"` line with `"subtype":"compact_boundary"`; its
//!   `compactMetadata.postTokens` is the conversation size right after it.
//!
//! Definitions (as built):
//! - `requests`: distinct model calls of the tab's own (non-sidechain) conversation;
//! - `context_tokens`: input + cache write + cache read of the latest main-chain call, about
//!   what the next call carries; after a compaction its `postTokens` (None when the line has
//!   none) until the next call;
//! - token sums: input, cache write, cache read and output kept apart, plus their total. No
//!   price is applied.
//!
//! Reading is incremental and bounded: each file keeps a cursor (identity, byte offset,
//! running counters), each call reads at most `max_read` new bytes, a partial last line is
//! left for the next call, invalid and oversized lines are skipped. A file that shrank or
//! was replaced (other inode on unix, other first 256 bytes everywhere) starts over. Only
//! regular files are opened (stat first; unix: O_NOFOLLOW | O_NONBLOCK). The cursor map lock
//! is held only to take a cursor out and put it back; the read itself runs on the blocking
//! pool without it, and a second call for a file being read gets the last answer. Only
//! numbers and timestamps leave this module; no line content is returned or logged.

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
    /// Set by a compaction after the latest call: the context size after it (None: unknown).
    /// Cleared by the next main-chain call.
    compacted_context: Option<Option<u64>>,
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
struct CompactMetadata {
    /// Size of the conversation right after the compaction (a number in current CLIs; read
    /// loosely so an odd value never drops the compaction itself).
    #[serde(rename = "postTokens")]
    post_tokens: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct RecordLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    subtype: Option<String>,
    #[serde(rename = "compactMetadata")]
    compact_metadata: Option<CompactMetadata>,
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
                    // The size before the compaction no longer holds: use the size after it
                    // when the line gives one, else unknown until the next call.
                    let post = rec.compact_metadata.and_then(|m| m.post_tokens).and_then(|v| v.as_u64());
                    self.compacted_context = Some(post);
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
            self.compacted_context = None;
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

/// Bytes at the start of the record that identify it (the first line holds the session's
/// first event, so a replaced record differs here). Checked on every platform; it is the only
/// replacement check where there is no inode (Windows).
const HEAD_BYTES: u64 = 256;

/// Fingerprint of the record's first bytes: how many were hashed and their hash.
#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
struct Head {
    len: u64,
    hash: u64,
}

/// Hash of the first `min(n, len)` bytes of `file`.
fn head_fingerprint<R: Read + Seek>(file: &mut R, len: u64, n: u64) -> std::io::Result<Head> {
    use std::hash::Hasher;
    let want = len.min(n);
    file.seek(SeekFrom::Start(0))?;
    let mut buf = Vec::with_capacity(want as usize);
    file.by_ref().take(want).read_to_end(&mut buf)?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    h.write(&buf);
    Ok(Head { len: buf.len() as u64, hash: h.finish() })
}

/// True when the file still starts with the bytes fingerprinted earlier (`known`), comparing
/// only as many bytes as were known. A file now shorter than that is not the same record.
fn same_head<R: Read + Seek>(file: &mut R, len: u64, known: Head) -> std::io::Result<bool> {
    if known.len == 0 {
        return Ok(true);
    }
    if len < known.len {
        return Ok(false);
    }
    Ok(head_fingerprint(file, len, known.len)? == known)
}

#[derive(Default)]
struct Cursor {
    identity: Option<FileIdentity>,
    head: Head,
    offset: u64,
    /// Inside a line longer than the line limit: drop bytes up to the next newline.
    skipping: bool,
    counters: Counters,
    last_used: u64,
    /// A call is reading this file right now (its state is taken out of the map meanwhile).
    busy: bool,
    /// Answer of the last finished read, given to a second call while one is reading.
    last: Option<ClaudeSessionUsage>,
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
        context_tokens: match k.compacted_context {
            Some(after) => after,
            None => k.latest.as_ref().map(|(_, t)| t.context()),
        },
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

const NOT_READABLE: &str = "session record not readable";
/// Given only when a second call meets a first read of the same file still running.
pub const BUSY: &str = "session record is being read";

/// Open `path` for reading only if it is a regular file: stat first (no open of a FIFO or
/// device, which could block), then open without following a final symlink and without
/// blocking, and check the opened handle is the same regular file.
pub(crate) fn open_regular(path: &Path) -> Result<(File, std::fs::Metadata), String> {
    let pre = std::fs::symlink_metadata(path).map_err(|_| NOT_READABLE.to_string())?;
    if !pre.file_type().is_file() {
        return Err("session record is not a file".into());
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = opts.open(path).map_err(|_| NOT_READABLE.to_string())?;
    let meta = file.metadata().map_err(|_| NOT_READABLE.to_string())?;
    if !meta.is_file() || identity(&meta) != identity(&pre) {
        return Err("session record is not a file".into());
    }
    Ok((file, meta))
}

/// Read the bytes appended to `path` since `cur` last saw it. No lock is held here.
fn read_into(cur: &mut Cursor, path: &Path, limits: Limits) -> Result<ClaudeSessionUsage, String> {
    let (mut file, meta) = open_regular(path)?;
    let len = meta.len();
    let id = identity(&meta);
    let io = |_| NOT_READABLE.to_string();
    // Replaced (new inode, or other first bytes) or truncated: start over.
    if cur.identity != id || len < cur.offset || !same_head(&mut file, len, cur.head).map_err(io)? {
        *cur = Cursor { identity: id, ..Cursor::default() };
    }
    if cur.head.len < HEAD_BYTES && len > cur.head.len {
        cur.head = head_fingerprint(&mut file, len, HEAD_BYTES).map_err(io)?;
    }
    let caught_up = cur.advance(&mut file, len, limits).map_err(io)?;
    Ok(snapshot(cur, len, caught_up))
}

impl Cursors {
    /// Advance the cursor of `path` (an already resolved, canonical session file).
    pub fn read(&mut self, path: &Path, limits: Limits) -> Result<ClaudeSessionUsage, String> {
        let mut cur = match self.begin(path) {
            Ok(cur) => cur,
            Err(last) => return last,
        };
        let out = read_into(&mut cur, path, limits);
        self.finish(path, cur, &out);
        out
    }

    /// Take the cursor of `path` out of the map and mark the file busy. A second caller while
    /// it is busy gets the last finished answer (or `BUSY` before the first one).
    fn begin(&mut self, path: &Path) -> Result<Cursor, Result<ClaudeSessionUsage, String>> {
        self.tick += 1;
        let tick = self.tick;
        let slot = self.map.entry(path.to_path_buf()).or_default();
        if slot.busy {
            return Err(slot.last.clone().ok_or_else(|| BUSY.to_string()));
        }
        let mut cur = std::mem::take(slot);
        cur.last_used = tick;
        slot.busy = true;
        slot.last = cur.last.clone();
        slot.last_used = tick;
        Ok(cur)
    }

    /// Put the cursor back after a read (also after a failed one, keeping what it had).
    fn finish(&mut self, path: &Path, mut cur: Cursor, out: &Result<ClaudeSessionUsage, String>) {
        cur.busy = false;
        if let Ok(u) = out {
            cur.last = Some(u.clone());
        }
        self.map.insert(path.to_path_buf(), cur);
        if self.map.len() > MAX_CURSORS {
            let oldest = self.map.iter().filter(|(_, c)| !c.busy).min_by_key(|(_, c)| c.last_used).map(|(p, _)| p.clone());
            if let Some(oldest) = oldest {
                self.map.remove(&oldest);
            }
        }
    }
}

/// One read under the shared cursor map, with the lock held only to take the cursor out and
/// to put it back: opening, reading and parsing run without it.
pub fn read_shared(cursors: &Mutex<Cursors>, path: &Path, limits: Limits) -> Result<ClaudeSessionUsage, String> {
    let lock = || cursors.lock().unwrap_or_else(|e| e.into_inner());
    let mut cur = match lock().begin(path) {
        Ok(cur) => cur,
        Err(last) => return last,
    };
    let out = read_into(&mut cur, path, limits);
    lock().finish(path, cur, &out);
    out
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
    let canon_dir = resolve_project_folder(projects_root, project_dir)?;
    let file = canon_dir.join(format!("{}.jsonl", session_id.to_ascii_lowercase()));
    let canon_file = file.canonicalize().map_err(|_| NOT_FOUND.to_string())?;
    if canon_file.parent() != Some(canon_dir.as_path()) {
        return Err(NOT_FOUND.into());
    }
    Ok(canon_file)
}

/// The canonical `project_dir`, only when it is a direct child of `projects_root` after
/// resolving symlinks (also used by `claude_transcripts` in main.rs).
pub fn resolve_project_folder(projects_root: &Path, project_dir: &str) -> Result<PathBuf, String> {
    let dir = Path::new(project_dir.trim());
    if !dir.is_absolute() || dir.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err("project folder must be an absolute path".into());
    }
    if !dir.file_name().and_then(|n| n.to_str()).is_some_and(is_project_folder_name) {
        return Err("not a Claude project folder".into());
    }
    // Lexical check first, so a path anywhere else (a UNC share, another disk) is never
    // touched. `Path` equality compares components, so trailing separators do not matter;
    // the canonical root is accepted too (a symlinked home or config folder).
    let canon_root = projects_root.canonicalize().ok();
    let parent = dir.parent();
    if parent != Some(projects_root) && (canon_root.is_none() || parent != canon_root.as_deref()) {
        return Err(NOT_FOUND.into());
    }
    let root = canon_root.ok_or_else(|| NOT_FOUND.to_string())?;
    // One answer for "missing" and "outside" from here on: the command is not an existence probe.
    let canon_dir = dir.canonicalize().map_err(|_| NOT_FOUND.to_string())?;
    if canon_dir.parent() != Some(root.as_path()) {
        return Err(NOT_FOUND.into());
    }
    Ok(canon_dir)
}

/// The one error for a record that is missing or not inside the Claude projects folder
/// (src/terminal/agentUsage.ts NOT_FOUND_ERROR).
pub const NOT_FOUND: &str = "session record not found";

/// Claude Code's folder name for a cwd (same rule as `encodeClaudeProjectDir` in
/// src/terminal/claudeSessionDir.ts: trailing separators dropped, every UTF-16 unit outside
/// [A-Za-z0-9] becomes '-').
pub fn encode_project_dir(cwd: &str) -> String {
    let mut out = String::with_capacity(cwd.len());
    for c in cwd.trim_end_matches(['/', '\\']).chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else {
            out.extend(std::iter::repeat('-').take(c.len_utf16()));
        }
    }
    out
}

/// The project folder of the work dir's real path, when it differs from `project_dir`.
/// Claude encodes its physical cwd, so a tab in `/tmp/w` (macOS: `/private/tmp/w`) or under a
/// symlinked folder has its record there.
fn real_work_dir_folder(projects_root: &Path, project_dir: &str, work_dir: Option<&str>) -> Option<String> {
    let work = Path::new(work_dir?.trim());
    if !work.is_absolute() {
        return None;
    }
    let real = work.canonicalize().ok()?;
    let alt = projects_root.join(encode_project_dir(real.to_str()?));
    (alt != Path::new(project_dir.trim())).then(|| alt.to_string_lossy().into_owned())
}

/// `resolve_session_file`, then the folder of the work dir's real path if that one is missing.
pub fn resolve_with_work_dir(projects_root: &Path, project_dir: &str, session_id: &str, work_dir: Option<&str>) -> Result<PathBuf, String> {
    match resolve_session_file(projects_root, project_dir, session_id) {
        Err(e) if e == NOT_FOUND => match real_work_dir_folder(projects_root, project_dir, work_dir) {
            Some(alt) => resolve_session_file(projects_root, &alt, session_id),
            None => Err(e),
        },
        other => other,
    }
}

fn cursors() -> &'static Mutex<Cursors> {
    static CURSORS: OnceLock<Mutex<Cursors>> = OnceLock::new();
    CURSORS.get_or_init(|| Mutex::new(Cursors::default()))
}

/// Usage of one Claude session for Team status / budgets. `project_dir` is the tab's Claude
/// project folder (`claudeProjectSessionDir`); `work_dir` the tab's work dir, used only to
/// try the folder of its real path. The file work runs on the blocking pool, never on the
/// main thread or an async worker.
#[tauri::command]
pub async fn claude_session_usage(project_dir: String, session_id: String, work_dir: Option<String>) -> Result<ClaudeSessionUsage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::claude_config_dir().ok_or_else(|| "no home directory".to_string())?.join("projects");
        let path = resolve_with_work_dir(&root, &project_dir, &session_id, work_dir.as_deref())?;
        read_shared(cursors(), &path, Limits::DEFAULT)
    })
    .await
    .map_err(|_| NOT_READABLE.to_string())?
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
        // Unix: new inode; every platform: other first bytes.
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
        // Outside, missing and nested all give the same answer (no existence probe); an
        // absolute path elsewhere fails the lexical check before it is touched.
        assert_eq!(resolve_session_file(&root, &outside.to_string_lossy(), SID), Err(NOT_FOUND.into()));
        assert_eq!(resolve_session_file(&root, "/definitely/not/here/-x", SID), Err(NOT_FOUND.into()));
        #[cfg(windows)]
        assert_eq!(resolve_session_file(&root, r"\\server\share\-x", SID), Err(NOT_FOUND.into()));
        // Nested deeper than one level.
        let nested = proj.join("-deeper");
        std::fs::create_dir_all(&nested).unwrap();
        assert_eq!(resolve_session_file(&root, &nested.to_string_lossy(), SID), Err(NOT_FOUND.into()));
        // The canonical form of the root is accepted too (macOS temp dirs sit under /private).
        let canon_proj = root.canonicalize().unwrap().join("-tmp-work");
        assert_eq!(resolve_session_file(&root, &canon_proj.to_string_lossy(), SID).unwrap(), ok);
        #[cfg(unix)]
        {
            // A symlinked project folder pointing outside, and a symlinked record file.
            let link_dir = root.join("-linked");
            std::os::unix::fs::symlink(&outside, &link_dir).unwrap();
            assert_eq!(resolve_session_file(&root, &link_dir.to_string_lossy(), SID), Err(NOT_FOUND.into()));
            let proj2 = root.join("-tmp-two");
            std::fs::create_dir_all(&proj2).unwrap();
            std::os::unix::fs::symlink(outside.join(format!("{SID}.jsonl")), proj2.join(format!("{SID}.jsonl"))).unwrap();
            assert_eq!(resolve_session_file(&root, &proj2.to_string_lossy(), SID), Err(NOT_FOUND.into()));
        }
        // Missing record.
        assert_eq!(resolve_session_file(&root, &proj_s, "0b7c2a4e-1111-4222-8333-000000000000"), Err(NOT_FOUND.into()));
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn project_folder_names_follow_the_ts_rule() {
        assert_eq!(encode_project_dir("/Users/me/my.repo/"), "-Users-me-my-repo");
        assert_eq!(encode_project_dir("C:\\w\\x"), "C--w-x");
        // One '-' per UTF-16 unit, like the JS regex: 'é' is one unit, an emoji two.
        assert_eq!(encode_project_dir("/x/é"), "-x--");
        assert_eq!(encode_project_dir("/x/😀"), "-x---");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_work_dir_finds_the_record_under_its_real_path() {
        let base = temp_dir("real");
        let root = base.join("projects");
        let real_work = base.join("real-work");
        std::fs::create_dir_all(&real_work).unwrap();
        let link_work = base.join("link-work");
        std::os::unix::fs::symlink(&real_work, &link_work).unwrap();
        let real_dir = root.join(encode_project_dir(real_work.canonicalize().unwrap().to_str().unwrap()));
        std::fs::create_dir_all(&real_dir).unwrap();
        write(&real_dir.join(format!("{SID}.jsonl")), &call("msg_a", false, 1, 0, 0, 1), false);
        // What the app computes from the tab's (symlinked) work dir: a folder that does not exist.
        let asked = root.join(encode_project_dir(link_work.to_str().unwrap()));
        let asked = asked.to_string_lossy();
        assert_eq!(resolve_session_file(&root, &asked, SID), Err(NOT_FOUND.into()));
        let found = resolve_with_work_dir(&root, &asked, SID, Some(link_work.to_str().unwrap())).unwrap();
        assert!(found.ends_with(format!("{SID}.jsonl")));
        // Without a work dir, or a relative one, nothing else is tried.
        assert_eq!(resolve_with_work_dir(&root, &asked, SID, None), Err(NOT_FOUND.into()));
        assert_eq!(resolve_with_work_dir(&root, &asked, SID, Some("link-work")), Err(NOT_FOUND.into()));
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn a_compaction_gives_the_size_after_it_or_unknown_until_the_next_call() {
        let boundary = |post: &str| format!(r#"{{"type":"system","subtype":"compact_boundary","isSidechain":false,"compactMetadata":{{"trigger":"auto","preTokens":9000{post}}}}}"#) + "\n";
        let snap = |c: Counters| snapshot(&Cursor { counters: c, ..Cursor::default() }, 0, true).context_tokens;
        // With postTokens: that size.
        assert_eq!(snap(feed(&[call("msg_a", false, 10, 100, 1000, 5), boundary(r#","postTokens":1234"#)].concat())), Some(1234));
        // Without it (or not a number): unknown, never the size before.
        assert_eq!(snap(feed(&[call("msg_a", false, 10, 100, 1000, 5), boundary("")].concat())), None);
        assert_eq!(snap(feed(&[call("msg_a", false, 10, 100, 1000, 5), boundary(r#","postTokens":"x""#)].concat())), None);
        // The next call sets it again; the compaction is still counted.
        let c = feed(&[call("msg_a", false, 10, 100, 1000, 5), boundary(""), call("msg_b", false, 1, 2, 3, 4)].concat());
        assert_eq!(c.compactions, 1);
        assert_eq!(snap(c), Some(6));
    }

    #[test]
    fn one_call_split_across_two_reads_counts_once_with_the_last_usage() {
        let dir = temp_dir("split");
        let path = dir.join("s.jsonl");
        let mut cursors = Cursors::default();
        write(&path, &call("msg_a", false, 10, 0, 100, 1), false);
        let r = cursors.read(&path, Limits::DEFAULT).unwrap();
        assert_eq!((r.requests, r.output_tokens), (1, 1));
        // The rest of the same call arrives after the poll, with the final output count.
        write(&path, &[call("msg_a", false, 10, 0, 100, 50), call("msg_b", false, 1, 0, 0, 1)].concat(), true);
        let r = cursors.read(&path, Limits::DEFAULT).unwrap();
        assert_eq!(r.requests, 2);
        assert_eq!(r.output_tokens, 51);
        assert_eq!(r.input_tokens, 11);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_directory_is_not_read() {
        let dir = temp_dir("dir");
        let sub = dir.join(format!("{SID}.jsonl"));
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(Cursors::default().read(&sub, Limits::DEFAULT), Err("session record is not a file".into()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_is_refused_without_blocking() {
        let dir = temp_dir("fifo");
        let fifo = dir.join(format!("{SID}.jsonl"));
        let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let (tx, rx) = std::sync::mpsc::channel();
        let p = fifo.clone();
        std::thread::spawn(move || {
            let shared = Mutex::new(Cursors::default());
            let _ = tx.send(read_shared(&shared, &p, Limits::DEFAULT));
        });
        let got = rx.recv_timeout(std::time::Duration::from_secs(5)).expect("reading a FIFO must not block");
        assert_eq!(got, Err("session record is not a file".into()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_second_call_during_a_read_gets_the_last_answer() {
        let dir = temp_dir("busy");
        let path = dir.join("s.jsonl");
        write(&path, &call("msg_a", false, 1, 0, 0, 1), false);
        let mut cursors = Cursors::default();
        // First read in progress, no answer yet: BUSY.
        let cur = cursors.begin(&path).ok().unwrap();
        assert_eq!(cursors.begin(&path).err().unwrap(), Err(BUSY.to_string()));
        let mut cur = cur;
        let out = read_into(&mut cur, &path, Limits::DEFAULT);
        cursors.finish(&path, cur, &out);
        let first = out.unwrap();
        // Next read in progress: a second call gets the last answer, and the read resumes after.
        write(&path, &call("msg_b", false, 1, 0, 0, 1), true);
        let cur = cursors.begin(&path).ok().unwrap();
        assert_eq!(cursors.begin(&path).err().unwrap(), Ok(first));
        cursors.finish(&path, cur, &Err(NOT_READABLE.into()));
        assert_eq!(cursors.read(&path, Limits::DEFAULT).unwrap().requests, 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_head_fingerprint_spots_a_replaced_record_of_the_same_or_greater_length() {
        use std::io::Cursor as Mem;
        let a = [call("msg_a", false, 1, 0, 0, 1), call("msg_b", false, 1, 0, 0, 1)].concat().into_bytes();
        let known = head_fingerprint(&mut Mem::new(&a), a.len() as u64, HEAD_BYTES).unwrap();
        assert_eq!(known.len, HEAD_BYTES.min(a.len() as u64));
        // Appended: same head.
        let mut grown = a.clone();
        grown.extend_from_slice(call("msg_c", false, 1, 0, 0, 1).as_bytes());
        assert!(same_head(&mut Mem::new(&grown), grown.len() as u64, known).unwrap());
        // Replaced by another record at least as long: different head.
        let other = [call("msg_x", false, 9, 0, 0, 9), call("msg_y", false, 9, 0, 0, 9), call("msg_z", false, 1, 0, 0, 1)].concat().into_bytes();
        assert!(!same_head(&mut Mem::new(&other), other.len() as u64, known).unwrap());
        // Shorter than the bytes known: not the same record.
        assert!(!same_head(&mut Mem::new(&a[..10]), 10, known).unwrap());
        // Nothing known yet: anything matches.
        assert!(same_head(&mut Mem::new(&other), other.len() as u64, Head::default()).unwrap());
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
