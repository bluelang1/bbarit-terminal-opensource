//! Startup backup of the embedded SurrealDB store, written while the app is still on
//! SurrealDB 2.x.
//!
//! Why: the security fixes for RUSTSEC-2026-0453 / RUSTSEC-2026-0454 need SurrealDB 4.x,
//! and 4.x can neither open a 2.x RocksDB directory nor read RocksDB at all (2.x -> 3.x needs
//! an export/import; 4.x only converts 3.x stores). So this release (phase 1) leaves a copy of
//! the user's data next to the store on every start, and the next release (phase 2, SurrealDB
//! 4.x in a new directory) imports it when its own store does not exist yet. The old store
//! directory is never touched here.
//!
//! Layout: `<db>.export/` (sibling of `bbarit.db`):
//! - `bbarit-dump.json` — app-level dump, the phase 2 import source:
//!   `{ "format": 1, "surrealdb": "2.7", "exportedAt": "...", "final": true|false,
//!      "surql": {...}, "tables": { "<table>": [ { "id": "<table>:<key>", ...fields } ] } }`
//!   `id` is the 2.7 record-id text: `kv_store:abc123`, or with a backtick-escaped key when
//!   the key is not a plain identifier (`skills_my:`my-skill-1``).
//! - `bbarit-dump.prev.json` — the dump that `bbarit-dump.json` replaced last time (one
//!   generation back), so one bad export can never leave the user without a good copy.
//! - `bbarit-v3.surql` — SurrealDB's own v3-compatible export (2.7 `export().v3(true)`),
//!   kept as a second, engine-level copy with the original value types.
//!
//! The JSON dump is lossy about types. It is built with 2.7 `Value::into_json`, which turns
//! datetimes, uuids, decimals, durations and record links (fields pointing at another record)
//! into plain strings, bytes into arrays of numbers, and writes both NONE and NULL as JSON
//! `null` (see surrealdb-core 2.7 `sql/value/into_json.rs`). Phase 2 must therefore
//! cast such fields back to their schema types on import (or take those tables from the
//! `.surql` copy, which phase 2 also reads). `kv_store` holds only strings (`key`, `value`,
//! `updated_at`), so the settings and projects round-trip exactly.
//!
//! Both files are written to `*.tmp` first and renamed into place, so a crash mid-export
//! leaves the previous pair intact. A new dump never replaces the current one when it has
//! no must-keep rows (kv_store + skills_my) while the comparison dump had some (an empty or
//! reset store); that dump goes to `bbarit-dump.refused.json` and the refusal is returned
//! as the error the caller logs. Any other drop is a real deletion and is written; when
//! more than half of the must-keep rows are gone the current dump is first copied to
//! `bbarit-dump.larger.json` (one copy, overwritten), so nothing is ever blocked for good.
//!
//! When: once a few seconds after every start (`"final": false`), and again at the end of
//! the app's life (`"final": true`): on every quit through RunEvent::Exit (Cmd+Q, window
//! close, "Quit and end all terminals") and before the update restart (main.rs
//! `app_relaunch_for_update`, its watchdog, and RunEvent::Exit). The phase 2 build is
//! reached only through such a restart, so the dump it imports holds every change the
//! user made. A start export never skips (the old 6 h skip could leave a dump hours
//! behind the store); it costs ~2 s for an 18 MB store, off the boot path.
//! Before an update is installed the frontend awaits one more export (`PreUpdate`, not
//! final) and stops the update when it fails. Exports are serialized by the
//! [`ExportState`] lock (they share the `*.tmp` names). A final export is bounded by
//! [`FINAL_EXPORT_TIMEOUT`]; when it runs out the previous dump stays intact.
//!
//! Which dump is final: the sidecar `bbarit-dump.final` (holding that dump's `exportedAt`)
//! is the truth; the JSON's `"final"` field is information only. The sidecar is written
//! after a completed final export and deleted when any export begins, when one fails, and
//! as soon as the next run opens the store (deleting it is cheap; the dump is never
//! rewritten for it). Once a final export has begun, the app's DB write commands refuse
//! ([`refuse_writes_if_quitting`]). The row guard compares a pre-update or final export
//! with this run's accepted start export (the disk dump only when there was none).
//! All serialization and file I/O runs in `spawn_blocking`, never on a tokio worker.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use surrealdb::engine::local::Db;
use surrealdb::Surreal;

pub const JSON_FILE: &str = "bbarit-dump.json";
pub const PREV_JSON_FILE: &str = "bbarit-dump.prev.json";
pub const SURQL_FILE: &str = "bbarit-v3.surql";
pub const JSON_FORMAT: u64 = 1;

/// Upper bound for one end-of-life export (waiting for a running start export included).
/// An 18 MB store takes ~2 s; the cap only matters for a stuck disk or engine.
pub const FINAL_EXPORT_TIMEOUT: Duration = Duration::from_secs(20);

/// Upper bound for the export taken before an update is installed (the update waits for it
/// and is refused when it fails).
pub const PRE_UPDATE_EXPORT_TIMEOUT: Duration = Duration::from_secs(60);

/// A refused dump (no must-keep rows while the baseline had some) is kept here instead of
/// being thrown away, so it can still be looked at by hand.
pub const REFUSED_JSON_FILE: &str = "bbarit-dump.refused.json";

/// The dump replaced by one with less than half of its must-keep rows (one copy).
pub const LARGER_JSON_FILE: &str = "bbarit-dump.larger.json";

/// Sidecar that makes `bbarit-dump.json` the final (end-of-life) dump; holds its
/// `exportedAt`. Absent = the dump is not known to be final, whatever its JSON says.
pub const FINAL_MARKER_FILE: &str = "bbarit-dump.final";

/// Export bookkeeping for one app run. The app uses [`STATE`]; tests make their own.
pub struct ExportState {
    /// One export at a time: every export writes the same `*.tmp` files.
    lock: tokio::sync::Mutex<()>,
    /// Set once a final (end-of-life) export has begun: start exports and the importance
    /// prune stop, and the app's own DB write commands refuse ([`refuse_writes_if_quitting`]).
    final_started: AtomicBool,
    /// Must-keep rows of this run's accepted start export (`NO_BASELINE` = none): the
    /// baseline for the half-rows guard of later exports in this run, so they are never
    /// compared with a stale dump from an earlier run.
    start_keep: AtomicUsize,
}

const NO_BASELINE: usize = usize::MAX;

impl ExportState {
    pub const fn new() -> Self {
        Self {
            lock: tokio::sync::Mutex::const_new(()),
            final_started: AtomicBool::new(false),
            start_keep: AtomicUsize::new(NO_BASELINE),
        }
    }

    pub fn final_started(&self) -> bool {
        self.final_started.load(Ordering::SeqCst)
    }

    fn start_keep(&self) -> Option<usize> {
        match self.start_keep.load(Ordering::SeqCst) {
            NO_BASELINE => None,
            n => Some(n),
        }
    }
}

impl Default for ExportState {
    fn default() -> Self {
        Self::new()
    }
}

/// The app's export state.
pub static STATE: ExportState = ExportState::new();

/// The store path `db::init_db` opened (the export dir sits next to it).
static STORE_PATH: OnceLock<PathBuf> = OnceLock::new();

/// Called by `db::init_db` with the path it opened.
pub fn remember_store_path(path: &Path) {
    let _ = STORE_PATH.set(path.to_path_buf());
}

/// True once a final (end-of-life) export has begun in this run.
pub fn final_export_started() -> bool {
    STATE.final_started()
}

/// DB write commands (kv_set, kv_delete, skills writes …) call this first: once the final
/// export has begun, a write would be missing from the dump the next release imports, so
/// it is refused instead of silently lost. A write that passed this check before the flag
/// was set and is still running is the remaining gap (milliseconds at quit).
pub fn refuse_writes_if_quitting() -> Result<(), String> {
    check_writes_allowed(&STATE)
}

fn check_writes_allowed(state: &ExportState) -> Result<(), String> {
    if state.final_started() {
        Err("BBARIT is quitting: the final data backup has been taken, so this change was not saved".into())
    } else {
        Ok(())
    }
}

/// Start export, the export before an update is installed, or the end-of-life export.
/// Only the last is `"final": true`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportKind {
    Start,
    PreUpdate,
    Final,
}

impl ExportKind {
    fn is_final(self) -> bool {
        self == ExportKind::Final
    }
}

/// Every table the app defines with `DEFINE TABLE`: db.rs `setup_schema`, skills_db.rs
/// `ensure_schema`, learning_db.rs `ensure_schema`, main.rs `kv_ensure_schema`. Tables found
/// by `INFO FOR DB` are added at export time, so a table missing here is still exported.
pub const KNOWN_TABLES: &[&str] = &[
    // main.rs kv_ensure_schema — settings and all projects
    "kv_store",
    // skills_db.rs
    "skills_my",
    "skills_gallery",
    "skills_meta",
    "skills_pack",
    // learning_db.rs
    "learning_session",
    "learning_skill",
    "learning_memory",
    "learning_trajectory",
    // db.rs setup_schema
    "squid",
    "convoy",
    "tracked_task",
    "mail",
    "hook",
    "signal",
    "session",
    "scrum_history",
    "scrum_state",
];

/// Tables whose loss would be user-visible (settings/projects, the user's own skills).
pub const MUST_KEEP_TABLES: &[&str] = &["kv_store", "skills_my"];

/// `~/.config/octo/bbarit.db` -> `~/.config/octo/bbarit.db.export`
pub fn export_dir_for(db_path: &Path) -> PathBuf {
    let mut s = db_path.as_os_str().to_owned();
    s.push(".export");
    PathBuf::from(s)
}

#[derive(Debug)]
pub struct ExportSummary {
    pub dir: PathBuf,
    pub rows: usize,
    pub tables: usize,
    pub surql_ok: bool,
}

async fn defined_tables(db: &Surreal<Db>) -> Result<Vec<String>, String> {
    let mut res = db
        .query("INFO FOR DB")
        .await
        .map_err(|e| format!("INFO FOR DB failed: {e}"))?;
    let info: surrealdb::Value = res.take(0).map_err(|e| format!("INFO FOR DB parse: {e}"))?;
    let info = info.into_inner().into_json();
    Ok(info
        .get("tables")
        .and_then(|t| t.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default())
}

async fn dump_table(db: &Surreal<Db>, table: &str) -> Result<Vec<serde_json::Value>, String> {
    // The record id is exported in its string form (`table:key`), which `type::record()`
    // parses back in 3.x/4.x. Field values keep their JSON shape.
    // serde_json cannot deserialize record ids directly, so take the engine value and use
    // its own JSON conversion (record id -> "table:key", datetime -> RFC 3339 string).
    let mut res = db
        .query("SELECT * FROM type::table($tb)")
        .bind(("tb", table.to_string()))
        .await
        .map_err(|e| format!("dump {table} failed: {e}"))?;
    let value: surrealdb::Value = res
        .take(0)
        .map_err(|e| format!("dump {table} parse: {e}"))?;
    // The JSON conversion walks every row; keep it off the tokio worker too.
    let table = table.to_string();
    blocking(move || {
        let rows = match value.into_inner().into_json() {
            serde_json::Value::Array(rows) => rows,
            serde_json::Value::Null => Vec::new(),
            other => return Err(format!("dump {table}: unexpected result {other}")),
        };
        for row in &rows {
            if !row.get("id").map(|v| v.is_string()).unwrap_or(false) {
                return Err(format!("dump {table}: row without a record id"));
            }
        }
        Ok(rows)
    })
    .await
}

/// Build the app-level JSON dump of every known and defined table.
/// Any table failing makes the whole dump fail: a partial dump must not replace a full one.
pub async fn dump_tables_json(
    db: &Surreal<Db>,
    exported_at: &str,
    kind: ExportKind,
) -> Result<serde_json::Value, String> {
    let mut names: BTreeSet<String> = KNOWN_TABLES.iter().map(|s| s.to_string()).collect();
    match defined_tables(db).await {
        Ok(found) => names.extend(found),
        Err(e) => safe_eprintln!("[db-export] {e}; exporting known tables only"),
    }
    let mut tables = serde_json::Map::new();
    for name in names {
        let rows = dump_table(db, &name).await?;
        tables.insert(name, serde_json::Value::Array(rows));
    }
    Ok(serde_json::json!({
        "format": JSON_FORMAT,
        "surrealdb": "2.7",
        "exportedAt": exported_at,
        "final": kind.is_final(),
        "tables": tables,
    }))
}

fn must_keep_rows(dump: &serde_json::Value) -> usize {
    MUST_KEEP_TABLES
        .iter()
        .filter_map(|t| dump.get("tables")?.get(*t)?.as_array().map(|a| a.len()))
        .sum()
}

/// Must-keep row count of the dump at `path`; `None` when it is missing or not valid JSON.
fn read_must_keep(path: &Path) -> Option<usize> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .map(|v| must_keep_rows(&v))
}

/// A dump with no must-keep rows never replaces one (`prev_keep` rows) that had some: a
/// store that was reset after corruption, or not read, must not overwrite the last good
/// copy. Any other drop, however large, is a real deletion and is written ([`large_drop`]).
fn check_replace(new_keep: usize, prev_keep: Option<usize>) -> Result<(), String> {
    match prev_keep {
        Some(prev) if new_keep == 0 && prev > 0 => Err(format!(
            "store has no {} rows but the current export has {prev}; keeping it",
            MUST_KEEP_TABLES.join("+")
        )),
        _ => Ok(()),
    }
}

/// More than half of the must-keep rows gone: the new dump is still written, but the
/// current one is copied to [`LARGER_JSON_FILE`] first.
fn large_drop(new_keep: usize, prev_keep: Option<usize>) -> bool {
    matches!(prev_keep, Some(prev) if new_keep.saturating_mul(2) < prev)
}

/// Copy the current dump to [`LARGER_JSON_FILE`] (tmp + rename, overwriting the last copy).
/// Returns false when there is no current dump.
fn keep_larger_copy(dir: &Path) -> Result<bool, String> {
    let json_path = dir.join(JSON_FILE);
    if !json_path.exists() {
        return Ok(false);
    }
    let tmp = dir.join(format!("{LARGER_JSON_FILE}.tmp"));
    std::fs::copy(&json_path, &tmp)
        .and_then(|_| std::fs::File::open(&tmp)?.sync_all())
        .map_err(|e| format!("copy {} failed: {e}", tmp.display()))?;
    let path = dir.join(LARGER_JSON_FILE);
    std::fs::rename(&tmp, &path).map_err(|e| format!("rename {} failed: {e}", path.display()))?;
    Ok(true)
}

/// Run blocking file/serde work on tokio's blocking pool instead of a worker thread.
async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("export task failed: {e}"))?
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut f = std::fs::File::create(path)
        .map_err(|e| format!("create {} failed: {e}", path.display()))?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("write {} failed: {e}", path.display()))
}

/// Serialize `dump` and move the new files into place. When `rotate` is set (the current
/// dump is valid JSON), it is first copied to `bbarit-dump.prev.json`; copying instead of
/// moving keeps `bbarit-dump.json` present at every moment.
fn commit_files(
    dir: &Path,
    dump: &serde_json::Value,
    surql_ok: bool,
    rotate: bool,
) -> Result<(), String> {
    let json_path = dir.join(JSON_FILE);
    let json_tmp = dir.join(format!("{JSON_FILE}.tmp"));
    let bytes = serde_json::to_vec(dump).map_err(|e| format!("serialize dump failed: {e}"))?;
    write_synced(&json_tmp, &bytes)?;

    if rotate {
        let prev_path = dir.join(PREV_JSON_FILE);
        let prev_tmp = dir.join(format!("{PREV_JSON_FILE}.tmp"));
        std::fs::copy(&json_path, &prev_tmp)
            .and_then(|_| std::fs::File::open(&prev_tmp)?.sync_all())
            .map_err(|e| format!("copy {} failed: {e}", prev_tmp.display()))?;
        std::fs::rename(&prev_tmp, &prev_path)
            .map_err(|e| format!("rename {} failed: {e}", prev_path.display()))?;
    }

    if surql_ok {
        let surql_tmp = dir.join(format!("{SURQL_FILE}.tmp"));
        let surql_path = dir.join(SURQL_FILE);
        std::fs::rename(&surql_tmp, &surql_path)
            .map_err(|e| format!("rename {} failed: {e}", surql_path.display()))?;
    }
    std::fs::rename(&json_tmp, &json_path)
        .map_err(|e| format!("rename {} failed: {e}", json_path.display()))
}

/// Write `bytes` to `<dir>/<name>.tmp` and rename it over `<dir>/<name>`.
fn replace_file(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    let path = dir.join(name);
    let tmp = dir.join(format!("{name}.tmp"));
    write_synced(&tmp, bytes)?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("rename {} failed: {e}", path.display()))
}

/// Delete the final sidecar: the dump is no longer known to be the last word. Returns
/// whether there was one. The dump itself is never touched.
pub fn clear_final_marker(dir: &Path) -> Result<bool, String> {
    let path = dir.join(FINAL_MARKER_FILE);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("remove {} failed: {e}", path.display())),
    }
}

/// After a completed final export: mark `bbarit-dump.json` final (sidecar = its exportedAt).
fn write_final_marker(dir: &Path, exported_at: &str) -> Result<(), String> {
    replace_file(dir, FINAL_MARKER_FILE, exported_at.as_bytes())
}

/// Keep a dump the half-rows guard refused in [`REFUSED_JSON_FILE`] (never final), with
/// the reason, instead of discarding it.
fn write_refused(dir: &Path, mut dump: serde_json::Value, reason: &str) -> Result<(), String> {
    if let Some(obj) = dump.as_object_mut() {
        obj.insert("final".into(), serde_json::Value::Bool(false));
        obj.insert("refused".into(), serde_json::Value::String(reason.to_string()));
    }
    let bytes = serde_json::to_vec(&dump).map_err(|e| format!("serialize dump failed: {e}"))?;
    replace_file(dir, REFUSED_JSON_FILE, &bytes)
}

/// Start task, first step: a final dump left by the previous run stops being final as soon
/// as this run can write, even if this run's start export never completes (crash).
pub async fn clear_stale_final_marker(db_path: &Path, state: &ExportState) -> Result<bool, String> {
    let _one_at_a_time = state.lock.lock().await;
    let dir = export_dir_for(db_path);
    blocking(move || clear_final_marker(&dir)).await
}

/// Write the export pair for the store at `db_path` (already opened as `db`, ns/db selected).
/// One export runs at a time (`state.lock`). Returns `Ok(None)` when a start export finds a
/// final export already begun (it must not overwrite the end-of-life dump). On any error
/// the current dump is left in place but is no longer marked final ([`clear_final_marker`]).
pub async fn write_export(
    db: &Surreal<Db>,
    db_path: &Path,
    kind: ExportKind,
    state: &ExportState,
) -> Result<Option<ExportSummary>, String> {
    let _one_at_a_time = state.lock.lock().await;
    // Checked again under the lock: a final export may have started while we waited.
    if kind == ExportKind::Start && state.final_started() {
        return Ok(None);
    }
    let dir = export_dir_for(db_path);
    {
        let dir = dir.clone();
        blocking(move || {
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("create export dir {} failed: {e}", dir.display()))
        })
        .await?;
    }
    let result = export_locked(db, &dir, kind, state).await;
    if result.is_err() {
        let marker_dir = dir.clone();
        if let Ok(Err(e)) = tokio::task::spawn_blocking(move || clear_final_marker(&marker_dir)).await {
            safe_eprintln!("[db-export] {e}");
        }
    }
    result.map(Some)
}

/// Half-rows guard baseline. Later exports of a run compare with this run's accepted start
/// export, not with a dump from an earlier run; with no accepted start export (refused, or
/// not run yet) the dump on disk is the baseline.
fn baseline_for(kind: ExportKind, state: &ExportState, disk_keep: Option<usize>) -> Option<usize> {
    match kind {
        ExportKind::Start => disk_keep,
        ExportKind::PreUpdate | ExportKind::Final => state.start_keep().or(disk_keep),
    }
}

/// The export itself; the caller holds `state.lock`.
async fn export_locked(
    db: &Surreal<Db>,
    dir: &Path,
    kind: ExportKind,
    state: &ExportState,
) -> Result<ExportSummary, String> {
    let dir = dir.to_path_buf();
    let json_path = dir.join(JSON_FILE);

    // Any export replaces the dump, and a final one may be cut off by its timeout and the
    // process exit: drop the final mark first, so only a completed final export sets it.
    {
        let marker_dir = dir.clone();
        blocking(move || clear_final_marker(&marker_dir).map(|_| ())).await?;
    }

    let mut dump = dump_tables_json(db, &crate::db::now_iso8601(), kind).await?;

    let new_keep = must_keep_rows(&dump);
    let disk_keep = {
        let json_path = json_path.clone();
        blocking(move || Ok(read_must_keep(&json_path))).await?
    };
    let baseline = baseline_for(kind, state, disk_keep);
    if let Err(reason) = check_replace(new_keep, baseline) {
        let refused_dir = dir.clone();
        let note = reason.clone();
        let kept = blocking(move || write_refused(&refused_dir, dump, &note)).await;
        return Err(match kept {
            Ok(()) => format!("{reason}; the new dump was kept as {REFUSED_JSON_FILE}"),
            Err(e) => format!("{reason}; keeping the new dump aside failed too: {e}"),
        });
    }
    if large_drop(new_keep, baseline) {
        let larger_dir = dir.clone();
        if blocking(move || keep_larger_copy(&larger_dir)).await? {
            safe_eprintln!(
                "[db-export] {} rows dropped from {} to {new_keep}; the previous dump was copied to {LARGER_JSON_FILE}",
                MUST_KEEP_TABLES.join("+"),
                baseline.unwrap_or(0)
            );
        }
    }
    let exported_at = dump["exportedAt"].as_str().unwrap_or_default().to_string();
    let prev_keep = disk_keep;

    // Engine-level v3-compatible export. Its failure is logged, not fatal: the JSON dump is
    // the phase 2 import source.
    let surql_tmp = dir.join(format!("{SURQL_FILE}.tmp"));
    let _ = tokio::fs::remove_file(&surql_tmp).await;
    let surql = match db.export(surql_tmp.clone()).with_config().v3(true).await {
        Ok(()) => serde_json::json!({ "file": SURQL_FILE, "ok": true }),
        Err(e) => {
            let _ = tokio::fs::remove_file(&surql_tmp).await;
            safe_eprintln!("[db-export] v3 surql export failed: {e}");
            serde_json::json!({ "file": SURQL_FILE, "ok": false, "error": e.to_string() })
        }
    };
    let surql_ok = surql["ok"].as_bool().unwrap_or(false);
    if let Some(obj) = dump.as_object_mut() {
        obj.insert("surql".to_string(), surql);
    }

    let tables = dump["tables"].as_object().map(|m| m.len()).unwrap_or(0);
    let rows = dump["tables"]
        .as_object()
        .map(|m| {
            m.values()
                .filter_map(|v| v.as_array())
                .map(|a| a.len())
                .sum()
        })
        .unwrap_or(0);

    let commit_dir = dir.clone();
    let rotate = prev_keep.is_some();
    blocking(move || commit_files(&commit_dir, &dump, surql_ok, rotate)).await?;
    if kind.is_final() {
        let marker_dir = dir.clone();
        blocking(move || write_final_marker(&marker_dir, &exported_at)).await?;
    }
    if kind == ExportKind::Start {
        state.start_keep.store(new_keep, Ordering::SeqCst);
    }

    Ok(ExportSummary {
        dir,
        rows,
        tables,
        surql_ok,
    })
}

/// Run `f` on its own thread and wait at most `timeout` for its result. On timeout the
/// thread is left running (the process is about to end); `write_export` only ever renames
/// complete files into place, so an export cut off by the exit leaves the previous dump.
fn run_bounded<T, F>(timeout: Duration, f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("db-final-export".into())
        .spawn(move || {
            let _ = tx.send(f());
        })
        .map_err(|e| format!("final export thread failed to start: {e}"))?;
    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            Err(format!("final export did not finish within {timeout:?}"))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err("final export thread ended without a result".into())
        }
    }
}

/// End-of-life export of `db` (opened at `db_path`), blocking the caller for at most
/// `timeout`. Callable from any thread, a tokio worker included: the export runs on its own
/// thread inside the Tauri runtime (where the store's engine tasks live).
pub fn final_export_with(
    db: Arc<Surreal<Db>>,
    db_path: PathBuf,
    timeout: Duration,
    state: &'static ExportState,
) -> Result<ExportSummary, String> {
    state.final_started.store(true, Ordering::SeqCst);
    run_bounded(timeout, move || {
        tauri::async_runtime::block_on(write_export(&db, &db_path, ExportKind::Final, state))?
            .ok_or_else(|| "final export skipped".to_string())
    })
}

/// Run `kind` as a task of the Tauri runtime and wait at most `timeout` without blocking a
/// worker. On timeout the task keeps running and keeps the export lock, so a later export
/// waits for it instead of writing the same temp files at once.
pub async fn export_async_with(
    db: Arc<Surreal<Db>>,
    db_path: PathBuf,
    kind: ExportKind,
    timeout: Duration,
    state: &'static ExportState,
) -> Result<ExportSummary, String> {
    if kind.is_final() {
        state.final_started.store(true, Ordering::SeqCst);
    }
    let task = tauri::async_runtime::spawn(async move {
        write_export(&db, &db_path, kind, state).await
    });
    match tokio::time::timeout(timeout, task).await {
        Ok(Ok(Ok(Some(summary)))) => Ok(summary),
        Ok(Ok(Ok(None))) => Err("export skipped: the final export already began".into()),
        Ok(Ok(Err(e))) => Err(e),
        Ok(Err(e)) => Err(format!("export task failed: {e}")),
        Err(_) => Err(format!("export did not finish within {timeout:?}")),
    }
}

fn open_store() -> Result<(Arc<Surreal<Db>>, PathBuf), String> {
    match (STORE_PATH.get().cloned(), crate::db::get_db()) {
        (Some(path), Ok(db)) => Ok((db, path)),
        _ => Err("the data store is not open".into()),
    }
}

fn log_final(why: &str, started: std::time::Instant, result: &Result<ExportSummary, String>) {
    match result {
        Ok(s) => safe_eprintln!(
            "[db-export] final export ({why}): {} rows from {} tables in {:?} (v3 surql: {})",
            s.rows,
            s.tables,
            started.elapsed(),
            s.surql_ok
        ),
        Err(e) => safe_eprintln!("[db-export] final export ({why}) failed: {e}"),
    }
}

/// The end-of-life export RunEvent::Exit and the update watchdog call (main.rs, threads
/// without a tokio context). Does nothing when the store was never opened in this run.
/// Logs the outcome; never fails the caller.
pub fn final_export_blocking(why: &str) {
    let Ok((db, path)) = open_store() else {
        safe_eprintln!("[db-export] final export ({why}) skipped: store not open");
        return;
    };
    let started = std::time::Instant::now();
    let result = final_export_with(db, path, FINAL_EXPORT_TIMEOUT, &STATE);
    log_final(why, started, &result);
}

/// The final export `app_relaunch_for_update` awaits (async command: no worker blocked).
pub async fn final_export_async(why: &str) {
    let Ok((db, path)) = open_store() else {
        safe_eprintln!("[db-export] final export ({why}) skipped: store not open");
        return;
    };
    let started = std::time::Instant::now();
    let result = export_async_with(db, path, ExportKind::Final, FINAL_EXPORT_TIMEOUT, &STATE).await;
    log_final(why, started, &result);
}

/// The export the frontend awaits before installing an update (`"final": false`; the app
/// keeps running). An error stops the update: the next build can only import this dump.
pub async fn export_before_update() -> Result<ExportSummary, String> {
    let (db, path) = open_store()?;
    let result =
        export_async_with(db, path, ExportKind::PreUpdate, PRE_UPDATE_EXPORT_TIMEOUT, &STATE).await;
    match &result {
        Ok(s) => safe_eprintln!("[db-export] before update: {} rows from {} tables", s.rows, s.tables),
        Err(e) => safe_eprintln!("[db-export] before update failed: {e}"),
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use surrealdb::engine::local::RocksDb;

    fn temp_store(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir()
            .join(format!(
                "bbarit-db-export-{tag}-{}-{nanos}",
                std::process::id()
            ))
            .join("bbarit.db")
    }

    async fn open(path: &Path) -> Surreal<Db> {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = Surreal::new::<RocksDb>(path).await.unwrap();
        db.use_ns("octo").use_db("orchestra").await.unwrap();
        db
    }

    fn read_dump(db_path: &Path) -> serde_json::Value {
        let bytes = std::fs::read(export_dir_for(db_path).join(JSON_FILE)).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn export_dir_is_a_sibling_of_the_store() {
        assert_eq!(
            export_dir_for(Path::new("/home/u/.config/octo/bbarit.db")),
            PathBuf::from("/home/u/.config/octo/bbarit.db.export")
        );
    }

    #[test]
    fn known_tables_cover_must_keep_tables() {
        for t in MUST_KEEP_TABLES {
            assert!(KNOWN_TABLES.contains(t), "{t} missing from KNOWN_TABLES");
        }
    }

    #[tokio::test]
    async fn json_dump_keeps_rows_and_record_ids() {
        let path = temp_store("rows");
        let db = open(&path).await;
        // Same statements as main.rs kv_ensure_schema / kv_set and skills_db.rs.
        db.query(
            r#"
            DEFINE TABLE IF NOT EXISTS `kv_store` SCHEMALESS;
            DEFINE FIELD IF NOT EXISTS `key` ON `kv_store` TYPE string;
            DEFINE FIELD IF NOT EXISTS `value` ON `kv_store` TYPE string;
            DEFINE FIELD IF NOT EXISTS updated_at ON `kv_store` TYPE string;
            DEFINE INDEX IF NOT EXISTS idx_kv_key ON `kv_store` FIELDS `key` UNIQUE;
            DEFINE TABLE IF NOT EXISTS skills_my SCHEMALESS;
            DEFINE FIELD IF NOT EXISTS skill_id ON skills_my TYPE string;
            DEFINE FIELD IF NOT EXISTS payload ON skills_my TYPE object;
            "#,
        )
        .await
        .unwrap()
        .check()
        .unwrap();
        db.query(
            "CREATE `kv_store` CONTENT { `key`: $key, `value`: $value, updated_at: time::now() }",
        )
        .bind(("key", "octo-terminal-projects"))
        .bind(("value", r#"[{"id":"p1","name":"한글 프로젝트"}]"#))
        .await
        .unwrap()
        .check()
        .unwrap();
        db.query("CREATE kv_store:fixed_key CONTENT { `key`: 'theme', `value`: 'dark', updated_at: 'x' }")
            .await
            .unwrap()
            .check()
            .unwrap();
        db.query("CREATE skills_my:⟨my-skill-1⟩ CONTENT { skill_id: 'my-skill-1', payload: { name: 'Mine', tags: ['a', 'b'], n: 3 } }")
            .await
            .unwrap()
            .check()
            .unwrap();

        let summary = start_export(&db, &path).await;
        assert_eq!(summary.rows, 3);
        assert!(summary.tables >= KNOWN_TABLES.len());

        let dump = read_dump(&path);
        assert_eq!(dump["format"], 1);
        assert_eq!(dump["surrealdb"], "2.7");
        // A start export is never the end-of-life copy.
        assert_eq!(dump["final"], false);
        assert!(dump["exportedAt"].as_str().is_some_and(|s| !s.is_empty()));
        let kv = dump["tables"]["kv_store"].as_array().unwrap();
        assert_eq!(kv.len(), 2);
        let projects = kv
            .iter()
            .find(|r| r["key"] == "octo-terminal-projects")
            .unwrap();
        assert_eq!(projects["value"], r#"[{"id":"p1","name":"한글 프로젝트"}]"#);
        assert!(projects["id"].as_str().unwrap().starts_with("kv_store:"));
        let theme = kv.iter().find(|r| r["key"] == "theme").unwrap();
        assert_eq!(theme["id"], "kv_store:fixed_key");
        assert_eq!(theme["value"], "dark");

        let skills = dump["tables"]["skills_my"].as_array().unwrap();
        assert_eq!(skills.len(), 1);
        // 2.7 writes non-identifier keys escaped with backticks.
        assert_eq!(skills[0]["id"], "skills_my:`my-skill-1`");
        assert_eq!(skills[0]["payload"]["tags"], serde_json::json!(["a", "b"]));
        assert_eq!(skills[0]["payload"]["n"], 3);
        assert!(dump["tables"]["learning_memory"]
            .as_array()
            .unwrap()
            .is_empty());

        // Engine-level export sits next to it and contains the records.
        if summary.surql_ok {
            let surql = std::fs::read_to_string(export_dir_for(&path).join(SURQL_FILE)).unwrap();
            assert!(
                surql.contains("octo-terminal-projects"),
                "surql export lacks kv rows"
            );
        } else {
            panic!("v3 surql export failed: {}", dump["surql"]);
        }
        // No temp files left behind.
        assert!(!export_dir_for(&path)
            .join(format!("{JSON_FILE}.tmp"))
            .exists());

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test]
    async fn empty_store_never_replaces_a_backup_with_settings() {
        let path = temp_store("guard");
        let db = open(&path).await;
        db.query("CREATE kv_store:k1 CONTENT { `key`: 'a', `value`: 'b' }")
            .await
            .unwrap()
            .check()
            .unwrap();
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 1);

        db.query("DELETE kv_store").await.unwrap().check().unwrap();
        let err = write_export(&db, &path, ExportKind::Start, &ExportState::new()).await.unwrap_err();
        assert!(err.contains("keeping it"), "{err}");
        assert_eq!(kv_rows(&read_dump(&path)), 1);

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    fn kv_rows(dump: &serde_json::Value) -> usize {
        dump["tables"]["kv_store"].as_array().unwrap().len()
    }

    fn read_prev(db_path: &Path) -> serde_json::Value {
        let bytes = std::fs::read(export_dir_for(db_path).join(PREV_JSON_FILE)).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn add_kv(db: &Surreal<Db>, n: usize) {
        for i in 0..n {
            db.query("CREATE kv_store CONTENT { `key`: $k, `value`: 'v' }")
                .bind(("k", format!("k{i}-{}", uuid::Uuid::new_v4())))
                .await
                .unwrap()
                .check()
                .unwrap();
        }
    }

    #[test]
    fn only_an_empty_store_is_refused_and_large_drops_keep_a_copy() {
        assert!(check_replace(0, None).is_ok());
        assert!(check_replace(0, Some(0)).is_ok());
        assert!(check_replace(2, Some(4)).is_ok());
        assert!(check_replace(9, Some(4)).is_ok());
        // A real deletion, however large, is written.
        assert!(check_replace(1, Some(4)).is_ok());
        assert!(check_replace(49, Some(100)).is_ok());
        let err = check_replace(0, Some(1)).unwrap_err();
        assert!(err.contains("has 1; keeping it"), "{err}");
        // More than half gone: the current dump is copied aside first.
        assert!(large_drop(1, Some(4)));
        assert!(large_drop(49, Some(100)));
        assert!(!large_drop(2, Some(4)));
        assert!(!large_drop(9, Some(4)));
        assert!(!large_drop(0, None));
    }

    #[test]
    fn a_final_export_from_a_plain_thread_is_marked_final_and_current() {
        // Like RunEvent::Exit (main thread) and the update watchdog (std thread): no tokio
        // context on the caller. The store lives in the Tauri runtime, as in the app.
        let path = temp_store("final");
        let db = Arc::new(tauri::async_runtime::block_on(open(&path)));
        tauri::async_runtime::block_on(async {
            add_kv(&db, 2).await;
            start_export(&db, &path).await;
            // Written after the start export: only the final export can carry it.
            add_kv(&db, 1).await;
        });
        assert_eq!(read_dump(&path)["final"], false);

        let state = leaked_state();
        let summary =
            final_export_with(db.clone(), path.clone(), FINAL_EXPORT_TIMEOUT, state).unwrap();
        assert_eq!(summary.rows, 3);
        assert!(state.final_started());
        let dump = read_dump(&path);
        assert_eq!(dump["final"], true);
        assert!(dump["exportedAt"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(kv_rows(&dump), 3);
        // The sidecar is the truth: it names this dump's exportedAt.
        assert_eq!(marker(&path).as_deref(), dump["exportedAt"].as_str());
        // The start export it replaced is kept one generation back.
        let prev = read_prev(&path);
        assert_eq!(prev["final"], false);
        assert_eq!(kv_rows(&prev), 2);

        // A start export of the same run (it waited for the lock) never overwrites it.
        let skipped =
            tauri::async_runtime::block_on(write_export(&db, &path, ExportKind::Start, state));
        assert!(skipped.unwrap().is_none());
        assert!(marker(&path).is_some());

        // Next run: opening the store deletes only the sidecar; the dump is not rewritten.
        let dump_file = export_dir_for(&path).join(JSON_FILE);
        let before = (std::fs::read(&dump_file).unwrap(), std::fs::metadata(&dump_file).unwrap().modified().unwrap());
        let next_run = leaked_state();
        assert!(tauri::async_runtime::block_on(clear_stale_final_marker(&path, next_run)).unwrap());
        assert!(marker(&path).is_none());
        let after = (std::fs::read(&dump_file).unwrap(), std::fs::metadata(&dump_file).unwrap().modified().unwrap());
        assert_eq!(before, after, "the dump must not be rewritten on open");
        assert!(!tauri::async_runtime::block_on(clear_stale_final_marker(&path, next_run)).unwrap());
        tauri::async_runtime::block_on(write_export(&db, &path, ExportKind::Start, next_run))
            .unwrap()
            .unwrap();
        assert_eq!(read_dump(&path)["final"], false);
        assert!(marker(&path).is_none());

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    fn leaked_state() -> &'static ExportState {
        Box::leak(Box::new(ExportState::new()))
    }

    async fn start_export(db: &Surreal<Db>, path: &Path) -> ExportSummary {
        write_export(db, path, ExportKind::Start, &ExportState::new())
            .await
            .unwrap()
            .unwrap()
    }

    #[test]
    fn a_refused_final_export_keeps_its_dump_aside_and_never_claims_final() {
        let path = temp_store("refused");
        let db = Arc::new(tauri::async_runtime::block_on(open(&path)));
        let first_run = leaked_state();
        tauri::async_runtime::block_on(async {
            add_kv(&db, 4).await;
            write_export(&db, &path, ExportKind::Start, first_run).await.unwrap().unwrap();
        });
        final_export_with(db.clone(), path.clone(), FINAL_EXPORT_TIMEOUT, first_run).unwrap();
        assert!(marker(&path).is_some());

        // Next run's store came up empty before its start export ran (no baseline yet).
        tauri::async_runtime::block_on(async {
            db.query("DELETE kv_store").await.unwrap().check().unwrap();
        });
        let err = final_export_with(db.clone(), path.clone(), FINAL_EXPORT_TIMEOUT, leaked_state())
            .unwrap_err();
        assert!(err.contains("has 4; keeping it") && err.contains(REFUSED_JSON_FILE), "{err}");
        // The good dump stays, but is no longer marked final.
        assert_eq!(kv_rows(&read_dump(&path)), 4);
        assert!(marker(&path).is_none());
        // The refused dump is kept, never final, with the reason.
        let refused: serde_json::Value = serde_json::from_slice(
            &std::fs::read(export_dir_for(&path).join(REFUSED_JSON_FILE)).unwrap(),
        )
        .unwrap();
        assert_eq!(kv_rows(&refused), 0);
        assert_eq!(refused["final"], false);
        assert!(refused["refused"].as_str().unwrap().contains("keeping it"));

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn later_exports_compare_with_this_runs_start_export() {
        let state = ExportState::new();
        // No accepted start export yet: the dump on disk is the baseline.
        assert_eq!(baseline_for(ExportKind::Final, &state, Some(10)), Some(10));
        state.start_keep.store(4, Ordering::SeqCst);
        assert_eq!(baseline_for(ExportKind::Final, &state, Some(10)), Some(4));
        assert_eq!(baseline_for(ExportKind::PreUpdate, &state, Some(10)), Some(4));
        // A start export always compares with the disk dump.
        assert_eq!(baseline_for(ExportKind::Start, &state, Some(10)), Some(10));
        assert_eq!(baseline_for(ExportKind::Start, &state, None), None);
    }

    #[tokio::test]
    async fn a_start_export_waiting_for_the_lock_yields_to_a_final_export() {
        let path = temp_store("race");
        let db = Arc::new(open(&path).await);
        add_kv(&db, 1).await;
        let state = leaked_state();
        let held = state.lock.lock().await;
        let (task_db, task_path) = (db.clone(), path.clone());
        let start = tokio::spawn(async move {
            write_export(&task_db, &task_path, ExportKind::Start, state).await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        // The final export begins while the start export waits for the lock.
        state.final_started.store(true, Ordering::SeqCst);
        drop(held);
        assert!(start.await.unwrap().unwrap().is_none());
        assert!(!export_dir_for(&path).join(JSON_FILE).exists());

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn writes_are_refused_once_the_final_export_began() {
        let state = ExportState::new();
        assert!(check_writes_allowed(&state).is_ok());
        state.final_started.store(true, Ordering::SeqCst);
        let err = check_writes_allowed(&state).unwrap_err();
        assert!(err.contains("not saved"), "{err}");
    }

    fn marker(db_path: &Path) -> Option<String> {
        std::fs::read_to_string(export_dir_for(db_path).join(FINAL_MARKER_FILE)).ok()
    }

    #[tokio::test]
    async fn the_final_mark_is_cleared_when_an_export_begins_or_fails() {
        let path = temp_store("marker");
        let db = open(&path).await;
        add_kv(&db, 2).await;
        let dir = export_dir_for(&path);
        // A final export sets it; the marker file never touches the dump.
        let state = ExportState::new();
        write_export(&db, &path, ExportKind::Final, &state).await.unwrap().unwrap();
        assert_eq!(marker(&path).as_deref(), read_dump(&path)["exportedAt"].as_str());
        // Any other export replaces the dump, so it clears the mark.
        write_export(&db, &path, ExportKind::PreUpdate, &ExportState::new()).await.unwrap().unwrap();
        assert!(marker(&path).is_none());
        // A failed (refused) export clears it too.
        write_export(&db, &path, ExportKind::Final, &ExportState::new()).await.unwrap().unwrap();
        assert!(marker(&path).is_some());
        db.query("DELETE kv_store").await.unwrap().check().unwrap();
        assert!(write_export(&db, &path, ExportKind::Final, &ExportState::new()).await.is_err());
        assert!(marker(&path).is_none());
        assert!(!clear_final_marker(&dir).unwrap());

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_stuck_final_export_never_holds_the_exit_past_its_cap() {
        let started = std::time::Instant::now();
        let err = run_bounded(Duration::from_millis(100), || -> Result<(), String> {
            std::thread::sleep(Duration::from_secs(5));
            Ok(())
        })
        .unwrap_err();
        assert!(err.contains("did not finish"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(run_bounded(Duration::from_secs(5), || Ok(7)).unwrap(), 7);
        let err = run_bounded(Duration::from_secs(5), || -> Result<(), String> {
            Err("boom".into())
        })
        .unwrap_err();
        assert_eq!(err, "boom");
    }

    #[test]
    fn a_commit_cut_off_midway_leaves_the_current_dump_whole() {
        let dir = temp_store("atomic").parent().unwrap().to_path_buf();
        std::fs::create_dir_all(&dir).unwrap();
        let old = serde_json::json!({ "final": false, "tables": { "kv_store": [{ "id": "kv_store:a" }] } });
        std::fs::write(dir.join(JSON_FILE), serde_json::to_vec(&old).unwrap()).unwrap();
        // Leftover from a crash mid-export: never read, overwritten by the next commit.
        std::fs::write(dir.join(format!("{JSON_FILE}.tmp")), b"{ half a dump").unwrap();

        // The surql temp file is missing, so the commit fails before the JSON rename (the
        // JSON dump is always renamed last): the current dump is untouched.
        let new = serde_json::json!({ "final": true, "tables": { "kv_store": [] } });
        assert!(commit_files(&dir, &new, true, true).is_err());
        let current: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join(JSON_FILE)).unwrap()).unwrap();
        assert_eq!(current, old);

        // A complete commit swaps the whole file in and leaves no temp file.
        commit_files(&dir, &new, false, true).unwrap();
        let current: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join(JSON_FILE)).unwrap()).unwrap();
        assert_eq!(current, new);
        assert!(!dir.join(format!("{JSON_FILE}.tmp")).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_large_deletion_is_written_and_the_larger_dump_kept() {
        let path = temp_store("fewer");
        let db = open(&path).await;
        add_kv(&db, 4).await;
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 4);
        let larger = export_dir_for(&path).join(LARGER_JSON_FILE);

        // 1 of 4 left: written (never blocked), the 4-row dump copied to larger.json first.
        db.query("DELETE kv_store").await.unwrap().check().unwrap();
        add_kv(&db, 1).await;
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 1);
        let kept: serde_json::Value = serde_json::from_slice(&std::fs::read(&larger).unwrap()).unwrap();
        assert_eq!(kv_rows(&kept), 4);
        assert!(!export_dir_for(&path).join(format!("{LARGER_JSON_FILE}.tmp")).exists());

        // Half or more kept: written with no new copy (the last one stays).
        add_kv(&db, 1).await;
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 2);
        assert_eq!(kv_rows(&read_prev(&path)), 1);
        let kept: serde_json::Value = serde_json::from_slice(&std::fs::read(&larger).unwrap()).unwrap();
        assert_eq!(kv_rows(&kept), 4);

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test]
    async fn each_export_keeps_the_replaced_dump_as_prev() {
        let path = temp_store("rotate");
        let db = open(&path).await;
        add_kv(&db, 1).await;
        start_export(&db, &path).await;
        assert!(!export_dir_for(&path).join(PREV_JSON_FILE).exists());

        add_kv(&db, 1).await;
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 2);
        assert_eq!(kv_rows(&read_prev(&path)), 1);

        add_kv(&db, 1).await;
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 3);
        assert_eq!(kv_rows(&read_prev(&path)), 2);

        // A corrupt current dump is replaced but not rotated over the good prev copy.
        let dir = export_dir_for(&path);
        std::fs::write(dir.join(JSON_FILE), b"not json").unwrap();
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 3);
        assert_eq!(kv_rows(&read_prev(&path)), 2);
        assert!(!dir.join(format!("{PREV_JSON_FILE}.tmp")).exists());

        // No time-based skip: an export right after another still picks up new rows.
        add_kv(&db, 1).await;
        start_export(&db, &path).await;
        assert_eq!(kv_rows(&read_dump(&path)), 4);

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
