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
//! leaves the previous pair intact. A new dump never replaces the current one when its
//! must-keep row count (kv_store + skills_my) is below half of the current dump's count
//! (protects the backup after a corrupt-store reset or a partly read store); the refusal is
//! returned as the error the caller logs.
//!
//! When: once a few seconds after every start (`"final": false`), and again at the end of
//! the app's life (`"final": true`): on every quit through RunEvent::Exit (Cmd+Q, window
//! close, "Quit and end all terminals") and before the update restart (main.rs
//! `app_relaunch_for_update`, its watchdog, and RunEvent::Exit). The phase 2 build is
//! reached only through such a restart, so the dump it imports holds every change the
//! user made. A start export never skips (the old 6 h skip could leave a dump hours
//! behind the store); it costs ~2 s for an 18 MB store, off the boot path.
//! Exports are serialized by [`EXPORT_LOCK`] (they share the `*.tmp` names). A final export
//! is bounded by [`FINAL_EXPORT_TIMEOUT`]; when it runs out the previous dump stays intact.
//! All serialization and file I/O runs in `spawn_blocking`, never on a tokio worker.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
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

/// One export at a time: the start export and a final export write the same `*.tmp` files.
static EXPORT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The store path `db::init_db` opened (the export dir sits next to it).
static STORE_PATH: OnceLock<PathBuf> = OnceLock::new();

/// Set once a final export has started: the start task's importance prune must not delete
/// rows after the end-of-life dump was taken.
static FINAL_STARTED: AtomicBool = AtomicBool::new(false);

/// Called by `db::init_db` with the path it opened.
pub fn remember_store_path(path: &Path) {
    let _ = STORE_PATH.set(path.to_path_buf());
}

/// True once a final (end-of-life) export has begun.
pub fn final_export_started() -> bool {
    FINAL_STARTED.load(Ordering::SeqCst)
}

/// Start export (`"final": false`) or end-of-life export (`"final": true`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportKind {
    Start,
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

/// A dump with `new_keep` must-keep rows may replace the current one (`prev_keep` rows)
/// only when it keeps at least half of them. A store that was reset after corruption, or
/// read only partly, must not overwrite the last good copy.
fn check_replace(new_keep: usize, prev_keep: Option<usize>) -> Result<(), String> {
    match prev_keep {
        Some(prev) if new_keep.saturating_mul(2) < prev => Err(format!(
            "store has {new_keep} {} rows, less than half of the {prev} in the current export; keeping it",
            MUST_KEEP_TABLES.join("+")
        )),
        _ => Ok(()),
    }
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

/// Write the export pair for the store at `db_path` (already opened as `db`, ns/db selected).
/// One export runs at a time ([`EXPORT_LOCK`]).
pub async fn write_export(
    db: &Surreal<Db>,
    db_path: &Path,
    kind: ExportKind,
) -> Result<ExportSummary, String> {
    let _one_at_a_time = EXPORT_LOCK.lock().await;
    let dir = export_dir_for(db_path);
    let json_path = dir.join(JSON_FILE);

    {
        let dir = dir.clone();
        blocking(move || {
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("create export dir {} failed: {e}", dir.display()))
        })
        .await?;
    }

    let mut dump = dump_tables_json(db, &crate::db::now_iso8601(), kind).await?;

    let new_keep = must_keep_rows(&dump);
    let prev_keep = {
        let json_path = json_path.clone();
        blocking(move || Ok(read_must_keep(&json_path))).await?
    };
    check_replace(new_keep, prev_keep)?;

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
) -> Result<ExportSummary, String> {
    FINAL_STARTED.store(true, Ordering::SeqCst);
    run_bounded(timeout, move || {
        tauri::async_runtime::block_on(write_export(&db, &db_path, ExportKind::Final))
    })
}

/// The end-of-life export the quit / update paths call (main.rs). Does nothing when the
/// store was never opened in this run. Logs the outcome; never fails the caller.
pub fn final_export_blocking(why: &str) {
    let (Some(path), Ok(db)) = (STORE_PATH.get().cloned(), crate::db::get_db()) else {
        safe_eprintln!("[db-export] final export ({why}) skipped: store not open");
        return;
    };
    let started = std::time::Instant::now();
    match final_export_with(db, path, FINAL_EXPORT_TIMEOUT) {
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

        let summary = write_export(&db, &path, ExportKind::Start).await.unwrap();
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
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert_eq!(kv_rows(&read_dump(&path)), 1);

        db.query("DELETE kv_store").await.unwrap().check().unwrap();
        let err = write_export(&db, &path, ExportKind::Start).await.unwrap_err();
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
    fn replace_needs_at_least_half_of_the_current_rows() {
        assert!(check_replace(0, None).is_ok());
        assert!(check_replace(0, Some(0)).is_ok());
        assert!(check_replace(2, Some(4)).is_ok());
        assert!(check_replace(9, Some(4)).is_ok());
        let err = check_replace(1, Some(4)).unwrap_err();
        assert!(
            err.contains("less than half") && err.contains("keeping it"),
            "{err}"
        );
        assert!(check_replace(0, Some(1)).is_err());
        assert!(check_replace(49, Some(100)).is_err());
    }

    #[test]
    fn a_final_export_from_a_plain_thread_is_marked_final_and_current() {
        // Like RunEvent::Exit (main thread) and the update watchdog (std thread): no tokio
        // context on the caller. The store lives in the Tauri runtime, as in the app.
        let path = temp_store("final");
        let db = Arc::new(tauri::async_runtime::block_on(open(&path)));
        tauri::async_runtime::block_on(async {
            add_kv(&db, 2).await;
            write_export(&db, &path, ExportKind::Start).await.unwrap();
            // Written after the start export: only the final export can carry it.
            add_kv(&db, 1).await;
        });
        assert_eq!(read_dump(&path)["final"], false);

        let summary = final_export_with(db.clone(), path.clone(), FINAL_EXPORT_TIMEOUT).unwrap();
        assert_eq!(summary.rows, 3);
        assert!(final_export_started());
        let dump = read_dump(&path);
        assert_eq!(dump["final"], true);
        assert!(dump["exportedAt"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(kv_rows(&dump), 3);
        // The start export it replaced is kept one generation back.
        let prev = read_prev(&path);
        assert_eq!(prev["final"], false);
        assert_eq!(kv_rows(&prev), 2);

        // The next start export replaces it and is not final again.
        tauri::async_runtime::block_on(write_export(&db, &path, ExportKind::Start)).unwrap();
        assert_eq!(read_dump(&path)["final"], false);
        assert_eq!(read_prev(&path)["final"], true);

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
    async fn far_fewer_rows_never_replace_the_current_dump() {
        let path = temp_store("fewer");
        let db = open(&path).await;
        add_kv(&db, 4).await;
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert_eq!(kv_rows(&read_dump(&path)), 4);

        // 1 of 4 left: refused, current dump untouched, no prev copy made.
        db.query("DELETE kv_store").await.unwrap().check().unwrap();
        add_kv(&db, 1).await;
        let err = write_export(&db, &path, ExportKind::Start).await.unwrap_err();
        assert!(err.contains("less than half of the 4"), "{err}");
        assert_eq!(kv_rows(&read_dump(&path)), 4);
        assert!(!export_dir_for(&path).join(PREV_JSON_FILE).exists());

        // Exactly half is accepted.
        add_kv(&db, 1).await;
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert_eq!(kv_rows(&read_dump(&path)), 2);
        assert_eq!(kv_rows(&read_prev(&path)), 4);

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test]
    async fn each_export_keeps_the_replaced_dump_as_prev() {
        let path = temp_store("rotate");
        let db = open(&path).await;
        add_kv(&db, 1).await;
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert!(!export_dir_for(&path).join(PREV_JSON_FILE).exists());

        add_kv(&db, 1).await;
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert_eq!(kv_rows(&read_dump(&path)), 2);
        assert_eq!(kv_rows(&read_prev(&path)), 1);

        add_kv(&db, 1).await;
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert_eq!(kv_rows(&read_dump(&path)), 3);
        assert_eq!(kv_rows(&read_prev(&path)), 2);

        // A corrupt current dump is replaced but not rotated over the good prev copy.
        let dir = export_dir_for(&path);
        std::fs::write(dir.join(JSON_FILE), b"not json").unwrap();
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert_eq!(kv_rows(&read_dump(&path)), 3);
        assert_eq!(kv_rows(&read_prev(&path)), 2);
        assert!(!dir.join(format!("{PREV_JSON_FILE}.tmp")).exists());

        // No time-based skip: an export right after another still picks up new rows.
        add_kv(&db, 1).await;
        write_export(&db, &path, ExportKind::Start).await.unwrap();
        assert_eq!(kv_rows(&read_dump(&path)), 4);

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
