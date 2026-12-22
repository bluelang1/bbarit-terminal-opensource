//! One-time import of the SurrealDB 2.x backup into the 4.x store.
//!
//! Why: the security fixes for RUSTSEC-2026-0453 / RUSTSEC-2026-0454 need SurrealDB 4.x, and
//! 4.x can neither open the 2.x RocksDB store (`bbarit.db`) nor use RocksDB at all. Releases
//! 1.1.72 and 1.1.73 (phase 1) therefore wrote a copy of the user's data next to the old store
//! on every start (1.1.73 also on quit and before the update restart):
//! `<dir>/bbarit.db.export/bbarit-dump.json` (+ `bbarit-dump.prev.json`, one generation back).
//! This release (phase 2) never exports; it opens a new SurrealKV store (`bbarit.v4.db`) and,
//! the first time, loads that JSON into it.
//!
//! Rules:
//! - Runs inside `db::init_db` before the handle is published, so every DB user (`get_db`,
//!   `wait_db`, the lazy `init_db` callers) sees the store only after the import finished.
//!   Nothing can write defaults first and make the import look unnecessary.
//! - "Done" is the marker record `bbarit_meta:db_import`, written in the same transaction as
//!   the rows: either all tables and the marker land, or nothing does and the next start
//!   tries again. The decision is "marker absent", never "store empty".
//! - The old store directory and the export directory are only read, never changed.
//! - No export but an old store: no marker. The app starts without the old data, the UI
//!   says so (db::import_status), and every start tries again; an export written later is
//!   merged in with `INSERT IGNORE`. No old store at all: the marker says `source: "none"`.
//! - Staleness: 1.1.73+ writes the sidecar `bbarit-dump.final` (holding the dump's
//!   `exportedAt`) only after a completed final export (quit / before the update restart) and
//!   deletes it when any export begins or fails and when 2.x opens the store again. The dump
//!   is final only when that sidecar names `bbarit-dump.json`'s `exportedAt`; the JSON `final`
//!   key is information only. Any other export is still imported, as the best data there is,
//!   but the UI is told once that it may miss later changes, with the old store's newest
//!   data-file time next to `exportedAt`. A `bbarit-dump.refused.json` (zero-row store,
//!   main dump kept) newer than the imported dump is reported, never imported;
//!   `bbarit-dump.larger.json` is not read.
//!
//! The JSON source (not the `bbarit-v3.surql` copy) is used: it is the app-level dump the
//! phase 1 release checked, and every field the schemas type (`string`, `bool`, `number`,
//! `int`, `array`, `object`) survives its JSON form unchanged. Datetimes/uuids/record links
//! became strings in it, but no app table types a field as one of those. Top-level `null`
//! fields are dropped (2.7 wrote NONE as `null`, and `option<string>` fields refuse NULL).
//! File reading and parsing run on the blocking pool.

use std::path::{Path, PathBuf};

use surrealdb::engine::local::Db;
use surrealdb::Surreal;

pub const JSON_FILE: &str = "bbarit-dump.json";
pub const PREV_JSON_FILE: &str = "bbarit-dump.prev.json";
pub const JSON_FORMAT: u64 = 1;
/// Marker record: `bbarit_meta:db_import`.
pub const MARKER_TABLE: &str = "bbarit_meta";
pub const MARKER_ID: &str = "db_import";

/// `~/.config/octo/bbarit.db` -> `~/.config/octo/bbarit.db.export` (phase 1 layout).
pub fn export_dir_for(old_db_path: &Path) -> PathBuf {
    let mut s = old_db_path.as_os_str().to_owned();
    s.push(".export");
    PathBuf::from(s)
}

#[derive(Debug, PartialEq)]
pub enum ImportOutcome {
    /// The marker was already there; nothing was read.
    AlreadyDone,
    /// Rows were loaded from an export (the marker is now written).
    Imported(ImportReport),
    /// No 2.x store and no export: a fresh install. The marker is written.
    FreshInstall,
    /// A 2.x store exists but no export does: nothing was moved and no marker was written,
    /// so every start tries again (an export written later is merged in then).
    NotMovedYet,
}

#[derive(Debug, PartialEq, Clone)]
pub struct ImportReport {
    pub source: PathBuf,
    /// Rows in the export.
    pub rows: usize,
    /// Rows actually inserted; the rest already existed (same id or same unique key).
    pub inserted: usize,
    pub tables: usize,
    /// The dump is the final (end-of-life) one: `bbarit-dump.json` was read and the sidecar
    /// `bbarit-dump.final` holds exactly its `exportedAt` (1.1.73+, written on quit / before
    /// the update restart). The JSON `final` key alone never counts.
    pub final_export: bool,
    /// The JSON `final` key, information only (`None` = 1.1.72 export without it).
    pub final_flag: Option<bool>,
    pub exported_at: String,
    /// Newest modification time of the 2.x store's data files (see `is_data_file`).
    pub old_store_modified_at: Option<String>,
    /// The 2.x store changed after the export was written (`None` = unknown).
    pub old_store_newer: Option<bool>,
    /// `exportedAt` of a `bbarit-dump.refused.json` newer than the imported dump: 1.1.73
    /// refused to overwrite the main dump with a zero-row store. Reported, never imported.
    pub refused_newer: Option<String>,
}

impl ImportReport {
    /// Final exports are current; anything else may miss the last changes.
    pub fn may_be_stale(&self) -> bool {
        !self.final_export
    }
}

/// 1.1.73: present only after a completed final export; holds the dump's `exportedAt`.
pub const FINAL_MARKER_FILE: &str = "bbarit-dump.final";
/// 1.1.73: a zero-row dump that was refused (the main dump was kept).
pub const REFUSED_JSON_FILE: &str = "bbarit-dump.refused.json";

/// The sidecar makes the main dump final only when it names that dump's `exportedAt`.
fn sidecar_marks_final(export_dir: &Path, source: &Path, exported_at: &str) -> bool {
    if source.file_name().and_then(|n| n.to_str()) != Some(JSON_FILE) || exported_at.is_empty() {
        return false;
    }
    std::fs::read_to_string(export_dir.join(FINAL_MARKER_FILE))
        .map(|s| s.trim() == exported_at)
        .unwrap_or(false)
}

/// `exportedAt` of the refused dump when it is newer than the imported one (by `exportedAt`,
/// else by file time). Only the header is needed, but the file is small enough to parse.
fn refused_newer_than(export_dir: &Path, source: &Path, exported_at: &str) -> Option<String> {
    let path = export_dir.join(REFUSED_JSON_FILE);
    let bytes = std::fs::read(&path).ok()?;
    let refused_at = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|d| d.get("exportedAt").and_then(|v| v.as_str()).map(str::to_string))
        .unwrap_or_default();
    let parse = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok();
    let newer = match (parse(&refused_at), parse(exported_at)) {
        (Some(r), Some(e)) => r > e,
        _ => {
            let mtime = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
            matches!((mtime(&path), mtime(source)), (Some(r), Some(s)) if r > s)
        }
    };
    newer.then(|| {
        if refused_at.is_empty() {
            path.display().to_string()
        } else {
            refused_at
        }
    })
}

/// Only files that hold rows count; everything else in a RocksDB directory changes when 2.x
/// merely opens or closes the store:
/// - data: `*.sst` (flushed/compacted rows), `*.blob` (blob files, if enabled) and non-empty
///   `*.log` write-ahead logs. A write after the export may exist only in the WAL until the
///   next flush, so the WAL must count; an empty WAL is the fresh one RocksDB creates on every
///   open and holds nothing.
/// - not data: `CURRENT` and `MANIFEST-*` (rewritten on open and after every flush, which
///   also writes an `.sst`), `OPTIONS-*` (written on every open), `IDENTITY`, `LOCK`,
///   `LOG` / `LOG.old.*` (diagnostics).
fn is_data_file(name: &str, len: u64) -> bool {
    name.ends_with(".sst") || name.ends_with(".blob") || (name.ends_with(".log") && len > 0)
}

/// Newest modification time of the data files under the 2.x store directory.
pub fn newest_data_mtime(old_store: &Path) -> Option<std::time::SystemTime> {
    let mut newest: Option<std::time::SystemTime> = None;
    let mut stack = vec![old_store.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let path = e.path();
            let Ok(meta) = e.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !is_data_file(&e.file_name().to_string_lossy(), meta.len()) {
                continue;
            }
            if let Ok(m) = meta.modified() {
                newest = Some(newest.map_or(m, |n| n.max(m)));
            }
        }
    }
    newest
}

/// Seconds of slack: `exportedAt` has whole seconds and the store flushes after a dump.
const NEWER_SLACK_SECS: i64 = 5;

fn staleness(
    old_store: &Path,
    exported_at: &str,
) -> (Option<String>, Option<bool>) {
    let Some(mtime) = newest_data_mtime(old_store) else {
        return (None, None);
    };
    let modified: chrono::DateTime<chrono::Utc> = mtime.into();
    let newer = chrono::DateTime::parse_from_rfc3339(exported_at)
        .ok()
        .map(|t| modified.timestamp() > t.timestamp() + NEWER_SLACK_SECS);
    (
        Some(modified.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
        newer,
    )
}

/// Table names come from a local file; only plain identifiers are accepted.
fn is_plain_ident(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c == '_' || c.is_ascii_alphabetic())
        && chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

/// The key part of a 2.7 record id text (`table:key`, `table:`k-1``, `table:⟨k-1⟩`,
/// `table:42`) as the JSON value `INSERT` uses as the record key.
/// `None` for keys the app never creates (arrays, objects, uuids): those rows get a new id.
fn record_key(table: &str, id: &str) -> Option<serde_json::Value> {
    let rest = id.strip_prefix(table)?.strip_prefix(':')?;
    if rest.is_empty() {
        return None;
    }
    // surrealdb-core 2.7 sql/escape.rs EscapeWriter writes \0 \r \t \n \u{8} \f \\ and
    // backslash + the closing quote; anything else is kept as written.
    let unescape = |inner: &str, close: char| -> String {
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars().peekable();
        while let Some(c) = chars.next() {
            if c != '\\' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some(n) if n == close || n == '\\' => out.push(n),
                Some('0') => out.push('\0'),
                Some('r') => out.push('\r'),
                Some('t') => out.push('\t'),
                Some('n') => out.push('\n'),
                Some('f') => out.push('\x0C'),
                Some('u') if chars.peek() == Some(&'{') => {
                    let mut hex = String::new();
                    let mut rest = chars.clone();
                    rest.next();
                    let mut closed = false;
                    for h in rest.by_ref() {
                        if h == '}' {
                            closed = true;
                            break;
                        }
                        hex.push(h);
                    }
                    match u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                        Some(decoded) if closed && !hex.is_empty() && hex.len() <= 6 => {
                            out.push(decoded);
                            chars = rest;
                        }
                        _ => out.push_str("\\u"),
                    }
                }
                Some(n) => {
                    out.push('\\');
                    out.push(n);
                }
                None => out.push('\\'),
            }
        }
        out
    };
    if rest.len() >= 2 && rest.starts_with('`') && rest.ends_with('`') {
        return Some(serde_json::Value::String(unescape(&rest[1..rest.len() - 1], '`')));
    }
    if let Some(inner) = rest.strip_prefix('⟨').and_then(|r| r.strip_suffix('⟩')) {
        return Some(serde_json::Value::String(unescape(inner, '⟩')));
    }
    if rest.chars().all(|c| c.is_ascii_digit() || c == '-') {
        if let Ok(n) = rest.parse::<i64>() {
            return Some(serde_json::Value::from(n));
        }
    }
    if rest.chars().all(|c| c == '_' || c.is_ascii_alphanumeric()) {
        return Some(serde_json::Value::String(rest.to_string()));
    }
    None
}

struct ImportPlan {
    source: PathBuf,
    exported_at: String,
    final_flag: Option<bool>,
    tables: Vec<(String, Vec<serde_json::Value>)>,
    rows: usize,
    new_ids: usize,
}

fn read_dump(path: &Path) -> Result<serde_json::Value, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let dump: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("parse {}: {e}", path.display()))?;
    if dump.get("format").and_then(|v| v.as_u64()) != Some(JSON_FORMAT) {
        return Err(format!("{}: unknown format {}", path.display(), dump["format"]));
    }
    if !dump.get("tables").map(|t| t.is_object()).unwrap_or(false) {
        return Err(format!("{}: no tables object", path.display()));
    }
    Ok(dump)
}

fn plan_from_dump(source: PathBuf, mut dump: serde_json::Value) -> Result<ImportPlan, String> {
    let exported_at = dump
        .get("exportedAt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let final_flag = dump.get("final").and_then(|v| v.as_bool());
    // Moved out, not cloned: the dump can be tens of MB.
    let serde_json::Value::Object(tables_in) = dump["tables"].take() else {
        return Err("no tables object".to_string());
    };
    let mut tables = Vec::new();
    let mut rows = 0usize;
    let mut new_ids = 0usize;
    for (name, list) in tables_in {
        if name == MARKER_TABLE {
            continue;
        }
        if !is_plain_ident(&name) {
            return Err(format!("table name {name:?} is not a plain identifier"));
        }
        let serde_json::Value::Array(list) = list else {
            return Err(format!("table {name}: rows are not an array"));
        };
        let mut out = Vec::with_capacity(list.len());
        for row in list {
            let serde_json::Value::Object(mut fields) = row else {
                return Err(format!("table {name}: row is not an object"));
            };
            fields.retain(|_, v| !v.is_null());
            let id = fields.remove("id");
            match id.as_ref().and_then(|v| v.as_str()).and_then(|s| record_key(&name, s)) {
                Some(key) => {
                    fields.insert("id".to_string(), key);
                }
                None => new_ids += 1,
            }
            out.push(serde_json::Value::Object(fields));
        }
        rows += out.len();
        if !out.is_empty() {
            tables.push((name, out));
        }
    }
    Ok(ImportPlan {
        source,
        exported_at,
        final_flag,
        tables,
        rows,
        new_ids,
    })
}

/// The newest readable dump: `bbarit-dump.json`, else `bbarit-dump.prev.json`.
/// `Ok(None)` when neither file exists.
fn load_plan(export_dir: &Path) -> Result<Option<ImportPlan>, String> {
    let mut last_err = None;
    for name in [JSON_FILE, PREV_JSON_FILE] {
        let path = export_dir.join(name);
        if !path.is_file() {
            continue;
        }
        match read_dump(&path).and_then(|d| plan_from_dump(path.clone(), d)) {
            Ok(plan) => return Ok(Some(plan)),
            Err(e) => {
                safe_eprintln!("[db-import] {e}");
                last_err = Some(e);
            }
        }
    }
    match last_err {
        Some(e) => Err(e),
        None => Ok(None),
    }
}

async fn marker_exists(db: &Surreal<Db>) -> Result<bool, String> {
    // 4.x refuses SELECT on a table that was never defined.
    let mut res = db
        .query(format!(
            "DEFINE TABLE IF NOT EXISTS {MARKER_TABLE} SCHEMALESS;\n\
             SELECT * FROM ONLY {MARKER_TABLE}:{MARKER_ID};"
        ))
        .await
        .map_err(|e| format!("marker read failed: {e}"))?;
    let marker: Option<serde_json::Value> =
        res.take(1).map_err(|e| format!("marker parse: {e}"))?;
    Ok(marker.map(|m| !m.is_null()).unwrap_or(false))
}

async fn write_marker(db: &Surreal<Db>, marker: serde_json::Value) -> Result<(), String> {
    db.query(format!("UPSERT {MARKER_TABLE}:{MARKER_ID} CONTENT $marker"))
        .bind(("marker", marker))
        .await
        .and_then(|r| r.check())
        .map_err(|e| format!("marker write failed: {e}"))?;
    Ok(())
}

/// Import the phase 1 export once. `old_db_path` is the 2.x store (`.../bbarit.db`); only
/// `<old_db_path>.export/` is read. Errors leave no marker, so the next start retries.
///
/// The marker is written only when the rows landed or when there is nothing to move at all
/// (no 2.x store). An old store without an export leaves no marker, so an export that shows
/// up later is still merged in: `INSERT IGNORE` keeps rows the new store already holds
/// (same record id or same unique-index value) and adds the rest.
pub async fn import_once(db: &Surreal<Db>, old_db_path: &Path) -> Result<ImportOutcome, String> {
    if marker_exists(db).await? {
        return Ok(ImportOutcome::AlreadyDone);
    }
    let export_dir = export_dir_for(old_db_path);
    let plan = tokio::task::spawn_blocking(move || load_plan(&export_dir))
        .await
        .map_err(|e| format!("import task failed: {e}"))??;

    let Some(plan) = plan else {
        if old_db_path.exists() {
            return Ok(ImportOutcome::NotMovedYet);
        }
        write_marker(
            db,
            serde_json::json!({
                "source": "none",
                "importedAt": crate::db::now_iso8601(),
                "rows": 0,
            }),
        )
        .await?;
        return Ok(ImportOutcome::FreshInstall);
    };

    let old_store = old_db_path.to_path_buf();
    let exported_at = plan.exported_at.clone();
    let source = plan.source.clone();
    let (old_store_modified_at, old_store_newer, final_export, refused_newer) =
        tokio::task::spawn_blocking(move || {
            let export_dir = export_dir_for(&old_store);
            let (modified, newer) = staleness(&old_store, &exported_at);
            (
                modified,
                newer,
                sidecar_marks_final(&export_dir, &source, &exported_at),
                refused_newer_than(&export_dir, &source, &exported_at),
            )
        })
        .await
        .map_err(|e| format!("import task failed: {e}"))?;

    // One transaction: every table plus the marker, or nothing. `RETURN id` lists only the
    // rows INSERT IGNORE actually wrote, so the count below excludes skipped ones.
    let mut sql = String::from("BEGIN TRANSACTION;\n");
    for (i, (name, _)) in plan.tables.iter().enumerate() {
        sql.push_str(&format!("INSERT IGNORE INTO `{name}` $t{i} RETURN id;\n"));
    }
    sql.push_str(&format!(
        "UPSERT {MARKER_TABLE}:{MARKER_ID} CONTENT $marker;\nCOMMIT TRANSACTION;\n"
    ));
    let marker = serde_json::json!({
        "source": plan.source.display().to_string(),
        "exportedAt": plan.exported_at,
        "final": final_export,
        "finalFlag": plan.final_flag,
        "importedAt": crate::db::now_iso8601(),
        "rows": plan.rows,
        "newIds": plan.new_ids,
    });
    let table_count = plan.tables.len();
    let mut query = db.query(sql).bind(("marker", marker));
    for (i, (_, rows)) in plan.tables.into_iter().enumerate() {
        query = query.bind((format!("t{i}"), serde_json::Value::Array(rows)));
    }
    let mut response = query
        .await
        .and_then(|r| r.check())
        .map_err(|e| format!("import into the new store failed: {e}"))?;
    let mut inserted = 0usize;
    // Statement 0 is BEGIN; the INSERTs are 1..=table_count.
    for i in 1..=table_count {
        let ids: Vec<serde_json::Value> = response
            .take(i)
            .map_err(|e| format!("import result {i}: {e}"))?;
        inserted += ids.iter().filter(|v| !v.is_null()).count();
    }

    Ok(ImportOutcome::Imported(ImportReport {
        source: plan.source,
        rows: plan.rows,
        inserted,
        tables: table_count,
        final_export,
        final_flag: plan.final_flag,
        exported_at: plan.exported_at,
        old_store_modified_at,
        old_store_newer,
        refused_newer,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use surrealdb::engine::local::SurrealKv;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bbarit-db-import-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn open(path: &Path) -> Surreal<Db> {
        let db = Surreal::new::<SurrealKv>(path).await.unwrap();
        db.use_ns("octo").use_db("orchestra").await.unwrap();
        db
    }

    /// Same schema statements as main.rs kv_ensure_schema and skills_db.rs ensure_schema.
    async fn app_schema(db: &Surreal<Db>) {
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
            DEFINE INDEX IF NOT EXISTS idx_skills_my_skill_id ON skills_my FIELDS skill_id UNIQUE;
            DEFINE TABLE IF NOT EXISTS skills_pack SCHEMALESS;
            DEFINE FIELD IF NOT EXISTS installedSkillCount ON skills_pack TYPE int;
            DEFINE TABLE IF NOT EXISTS signal SCHEMAFULL;
            DEFINE FIELD IF NOT EXISTS target ON signal TYPE string;
            DEFINE FIELD IF NOT EXISTS payload ON signal TYPE option<string>;
            DEFINE FIELD IF NOT EXISTS consumed ON signal TYPE bool;
            "#,
        )
        .await
        .unwrap()
        .check()
        .unwrap();
    }

    fn fixture_dump() -> serde_json::Value {
        // Shape of a 1.1.72/1.1.73 export: ids as 2.7 record-id text, NONE as null.
        // Placeholder values only.
        let gallery: Vec<serde_json::Value> = (0..40)
            .map(|i| {
                serde_json::json!({
                    "id": format!("skills_gallery:g{i}"),
                    "skill_id": format!("gallery-{i}"),
                    "payload": { "name": format!("Gallery {i}"), "tags": ["x"], "rating": 4.5 }
                })
            })
            .collect();
        serde_json::json!({
            "format": 1,
            "surrealdb": "2.7",
            "exportedAt": "2026-12-01T00:00:00Z",
            "surql": { "ok": true },
            "tables": {
                "kv_store": [
                    { "id": "kv_store:rowone", "key": "octo-terminal-projects",
                      "value": "[{\"id\":\"p1\",\"name\":\"한글 프로젝트\"}]",
                      "updated_at": "2026-12-01T00:00:00Z" },
                    { "id": "kv_store:fixed_key", "key": "theme", "value": "dark",
                      "updated_at": "x" }
                ],
                "skills_my": [
                    { "id": "skills_my:`my-skill-1`", "skill_id": "my-skill-1",
                      "payload": { "name": "Mine", "tags": ["a", "b"], "n": 3, "note": null } },
                    { "id": "skills_my:⟨my-skill-2⟩", "skill_id": "my-skill-2",
                      "payload": { "name": "Mine 2" } }
                ],
                "skills_meta": [
                    { "id": "skills_meta:gallery_synced", "mkey": "gallery_synced",
                      "mvalue": "2026-11-30" }
                ],
                "skills_pack": [
                    { "id": "skills_pack:42", "packName": "starter", "installedSkillCount": 7 }
                ],
                "skills_gallery": gallery,
                "signal": [
                    { "id": "signal:sig1", "target": "t1", "payload": null, "consumed": false }
                ],
                "learning_memory": []
            }
        })
    }

    fn write_export(old_store: &Path, file: &str, dump: &serde_json::Value) {
        let dir = export_dir_for(old_store);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(file), serde_json::to_vec(dump).unwrap()).unwrap();
    }

    async fn count(db: &Surreal<Db>, table: &str) -> i64 {
        let mut res = db
            .query(format!("SELECT count() AS n FROM `{table}` GROUP ALL"))
            .await
            .unwrap();
        // A table the rolled-back import never created reads as "does not exist": 0 rows.
        let rows: Vec<serde_json::Value> = res.take(0).unwrap_or_default();
        rows.first().and_then(|r| r["n"].as_i64()).unwrap_or(0)
    }

    /// The owner's real backup holds ~16k rows (15.8k gallery). KV reads wait at most 15 s
    /// for init_db (main.rs kv_ensure_schema), so the import must stay well below that.
    #[tokio::test]
    async fn sixteen_thousand_rows_import_quickly() {
        let dir = temp_dir("speed");
        let old_store = dir.join("bbarit.db");
        let mut dump = fixture_dump();
        let gallery: Vec<serde_json::Value> = (0..16_000)
            .map(|i| {
                serde_json::json!({
                    "id": format!("skills_gallery:g{i}"),
                    "skill_id": format!("gallery-{i}"),
                    "payload": {
                        "name": format!("Gallery skill {i}"),
                        "description": "placeholder description text ".repeat(8),
                        "tags": ["one", "two", "three"],
                        "author": "someone",
                        "stars": i
                    }
                })
            })
            .collect();
        dump["tables"]["skills_gallery"] = serde_json::Value::Array(gallery);
        write_export(&old_store, JSON_FILE, &dump);

        let db = open(&dir.join("bbarit.v4.db")).await;
        app_schema(&db).await;
        let started = std::time::Instant::now();
        import_once(&db, &old_store).await.unwrap();
        let took = started.elapsed();
        eprintln!("[db-import test] 16k rows imported in {} ms", took.as_millis());
        assert_eq!(count(&db, "skills_gallery").await, 16_000);
        assert!(took < std::time::Duration::from_secs(10), "import took {took:?}");
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    async fn select(db: &Surreal<Db>, sql: &str) -> Vec<serde_json::Value> {
        let mut res = db.query(sql).await.unwrap();
        res.take(0).unwrap()
    }

    /// Files and their bytes under `dir`, to prove the import never writes there.
    fn snapshot(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        let mut out = Vec::new();
        let mut stack = vec![dir.to_path_buf()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else {
                    out.push((p.clone(), std::fs::read(&p).unwrap()));
                }
            }
        }
        out.sort();
        out
    }

    #[test]
    fn export_dir_is_a_sibling_of_the_old_store() {
        assert_eq!(
            export_dir_for(Path::new("/x/octo/bbarit.db")),
            PathBuf::from("/x/octo/bbarit.db.export")
        );
    }

    #[test]
    fn record_keys_follow_the_2_7_id_text() {
        let s = |v: &str| Some(serde_json::Value::String(v.to_string()));
        assert_eq!(record_key("kv_store", "kv_store:abc123"), s("abc123"));
        assert_eq!(record_key("skills_my", "skills_my:`my-skill-1`"), s("my-skill-1"));
        assert_eq!(record_key("skills_my", "skills_my:⟨a b⟩"), s("a b"));
        assert_eq!(record_key("t", r"t:`a\`b`"), s("a`b"));
        // Every escape 2.7's EscapeWriter writes is decoded; unknown ones stay as written.
        assert_eq!(
            record_key("t", r"t:⟨a\n\t\r\0\f\u{8}\\\⟩z⟩"),
            s("a\n\t\r\0\x0C\x08\\⟩z")
        );
        assert_eq!(record_key("t", r"t:`x\u{1F600}y`"), s("x\u{1F600}y"));
        assert_eq!(record_key("t", r"t:`a\qb\u{zz}\u`"), s(r"a\qb\u{zz}\u"));
        assert_eq!(record_key("t", "t:42"), Some(serde_json::Value::from(42)));
        assert_eq!(record_key("t", "other:42"), None);
        assert_eq!(record_key("t", "t:[1, 2]"), None);
        assert_eq!(record_key("t", "t:"), None);
    }

    #[tokio::test]
    async fn imports_the_export_once_with_types_and_ids() {
        let dir = temp_dir("rows");
        let old_store = dir.join("bbarit.db");
        // A stand-in for the 2.x RocksDB directory; it must stay byte-for-byte the same.
        std::fs::create_dir_all(&old_store).unwrap();
        std::fs::write(old_store.join("CURRENT"), b"MANIFEST-000001\n").unwrap();
        write_export(&old_store, JSON_FILE, &fixture_dump());
        let before = snapshot(&dir);

        let db = open(&dir.join("bbarit.v4.db")).await;
        app_schema(&db).await;
        let r = imported(import_once(&db, &old_store).await.unwrap());
        assert_eq!(r.source, export_dir_for(&old_store).join(JSON_FILE));
        assert_eq!(r.rows, 2 + 2 + 1 + 1 + 40 + 1);
        assert_eq!(r.inserted, r.rows);
        assert_eq!(r.tables, 6);
        assert_eq!(count(&db, "kv_store").await, 2);
        assert_eq!(count(&db, "skills_my").await, 2);
        assert_eq!(count(&db, "skills_meta").await, 1);
        assert_eq!(count(&db, "skills_pack").await, 1);
        assert_eq!(count(&db, "skills_gallery").await, 40);
        assert_eq!(count(&db, "signal").await, 1);

        // kv_store: the same reads main.rs kv_get does, and the original record keys.
        let projects = select(
            &db,
            "SELECT `value` FROM `kv_store` WHERE `key` = 'octo-terminal-projects' LIMIT 1",
        )
        .await;
        assert_eq!(projects[0]["value"], r#"[{"id":"p1","name":"한글 프로젝트"}]"#);
        let theme = select(&db, "SELECT * FROM ONLY kv_store:fixed_key").await;
        assert_eq!(theme[0]["value"], "dark");
        // skills_*: record keys unescaped, nested objects/arrays/numbers kept.
        let mine = select(&db, "SELECT * FROM skills_my:⟨my-skill-1⟩").await;
        assert_eq!(mine[0]["payload"]["tags"], serde_json::json!(["a", "b"]));
        assert_eq!(mine[0]["payload"]["n"], 3);
        let mine2 = select(&db, "SELECT skill_id FROM skills_my:⟨my-skill-2⟩").await;
        assert_eq!(mine2[0]["skill_id"], "my-skill-2");
        let meta = select(&db, "SELECT mvalue FROM skills_meta WHERE mkey = 'gallery_synced'").await;
        assert_eq!(meta[0]["mvalue"], "2026-11-30");
        let pack = select(&db, "SELECT installedSkillCount FROM skills_pack:42").await;
        assert_eq!(pack[0]["installedSkillCount"], 7);
        let g = select(&db, "SELECT payload FROM skills_gallery:g7").await;
        assert_eq!(g[0]["payload"]["rating"], 4.5);
        // A NONE field (null in the dump) is accepted by an option<string> field.
        let sig = select(&db, "SELECT * FROM signal:sig1").await;
        assert_eq!(sig[0]["consumed"], false);
        // Unique indexes still hold after the import.
        let dup = db
            .query("CREATE kv_store CONTENT { `key`: 'theme', `value`: 'light', updated_at: 'y' }")
            .await
            .unwrap()
            .check();
        assert!(dup.is_err(), "unique key index must survive the import");

        // Second start: the marker stops a second import, even after the user changed data.
        db.query("UPDATE kv_store:fixed_key SET `value` = 'light'")
            .await
            .unwrap()
            .check()
            .unwrap();
        assert_eq!(
            import_once(&db, &old_store).await.unwrap(),
            ImportOutcome::AlreadyDone
        );
        let theme = select(&db, "SELECT `value` FROM kv_store:fixed_key").await;
        assert_eq!(theme[0]["value"], "light");
        assert_eq!(count(&db, "skills_gallery").await, 40);

        // The old store and the export directory were never written.
        assert_eq!(snapshot(&dir).into_iter().filter(|(p, _)| !p.starts_with(dir.join("bbarit.v4.db"))).collect::<Vec<_>>(), before);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fresh_install_marks_done_with_source_none() {
        let dir = temp_dir("fresh");
        let db = open(&dir.join("bbarit.v4.db")).await;
        assert_eq!(
            import_once(&db, &dir.join("bbarit.db")).await.unwrap(),
            ImportOutcome::FreshInstall
        );
        let marker = select(&db, "SELECT source FROM bbarit_meta:db_import").await;
        assert_eq!(marker[0]["source"], "none");
        assert_eq!(
            import_once(&db, &dir.join("bbarit.db")).await.unwrap(),
            ImportOutcome::AlreadyDone
        );
        assert!(!dir.join("bbarit.db").exists());
        assert!(!export_dir_for(&dir.join("bbarit.db")).exists());
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn broken_current_dump_falls_back_to_prev() {
        let dir = temp_dir("prev");
        let old_store = dir.join("bbarit.db");
        write_export(&old_store, PREV_JSON_FILE, &fixture_dump());
        std::fs::write(export_dir_for(&old_store).join(JSON_FILE), b"{ truncated").unwrap();

        let db = open(&dir.join("bbarit.v4.db")).await;
        app_schema(&db).await;
        let r = imported(import_once(&db, &old_store).await.unwrap());
        assert_eq!(r.source, export_dir_for(&old_store).join(PREV_JSON_FILE));
        assert_eq!(count(&db, "kv_store").await, 2);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unreadable_export_leaves_no_marker_and_no_rows() {
        let dir = temp_dir("bad");
        let old_store = dir.join("bbarit.db");
        let export = export_dir_for(&old_store);
        std::fs::create_dir_all(&export).unwrap();
        std::fs::write(export.join(JSON_FILE), b"not json").unwrap();

        let db = open(&dir.join("bbarit.v4.db")).await;
        app_schema(&db).await;
        assert!(import_once(&db, &old_store).await.is_err());
        assert!(!marker_exists(&db).await.unwrap());
        assert_eq!(count(&db, "kv_store").await, 0);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn imported(outcome: ImportOutcome) -> ImportReport {
        match outcome {
            ImportOutcome::Imported(r) => r,
            other => panic!("expected an import, got {other:?}"),
        }
    }

    fn set_mtime(path: &Path, t: std::time::SystemTime) {
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(t)
            .unwrap();
    }

    /// Final only when the 1.1.73 sidecar `bbarit-dump.final` names the dump's `exportedAt`
    /// (written as raw bytes, no newline). The JSON `final: true` alone never counts.
    #[tokio::test]
    async fn final_needs_a_sidecar_naming_the_dumps_exported_at() {
        // Fixed times (no wall clock): the data file is set one minute before exportedAt, so
        // `old_store_newer` cannot flip under a slow test run.
        let now = "2026-12-01T00:00:00Z".to_string();
        let exported = std::time::SystemTime::UNIX_EPOCH
            + std::time::Duration::from_secs(1_796_083_200); // 2026-12-01T00:00:00Z
        let cases: [(&str, Option<String>, bool); 5] = [
            ("match", Some(now.clone()), true),
            ("match-newline", Some(format!("{now}\n")), true),
            ("mismatch", Some("2026-11-01T00:00:00Z".into()), false),
            ("empty", Some(String::new()), false),
            ("missing", None, false),
        ];
        for (tag, sidecar, expect_final) in cases {
            let dir = temp_dir("final");
            let old_store = dir.join("bbarit.db");
            std::fs::create_dir_all(&old_store).unwrap();
            let sst = old_store.join("000001.sst");
            std::fs::write(&sst, b"x").unwrap();
            set_mtime(&sst, exported - std::time::Duration::from_secs(60));
            let mut dump = fixture_dump();
            dump["final"] = serde_json::json!(true);
            dump["exportedAt"] = serde_json::json!(now);
            write_export(&old_store, JSON_FILE, &dump);
            if let Some(s) = sidecar {
                std::fs::write(export_dir_for(&old_store).join(FINAL_MARKER_FILE), s).unwrap();
            }

            let db = open(&dir.join("bbarit.v4.db")).await;
            app_schema(&db).await;
            let r = imported(import_once(&db, &old_store).await.unwrap());
            assert_eq!(r.final_export, expect_final, "{tag}");
            assert_eq!(r.final_flag, Some(true), "{tag}");
            assert_eq!(r.may_be_stale(), !expect_final, "{tag}");
            assert_eq!(r.old_store_newer, Some(false), "{tag}");
            let marker = select(&db, "SELECT * FROM ONLY bbarit_meta:db_import").await;
            assert_eq!(marker[0]["final"], expect_final, "{tag}");
            drop(db);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// A matching sidecar does not make the fallback `prev.json` final: it belongs to the
    /// main dump.
    #[tokio::test]
    async fn the_sidecar_never_marks_the_prev_dump_final() {
        let dir = temp_dir("final-prev");
        let old_store = dir.join("bbarit.db");
        let dump = fixture_dump();
        write_export(&old_store, PREV_JSON_FILE, &dump);
        let export = export_dir_for(&old_store);
        std::fs::write(export.join(JSON_FILE), b"{ truncated").unwrap();
        std::fs::write(export.join(FINAL_MARKER_FILE), "2026-12-01T00:00:00Z").unwrap();

        let db = open(&dir.join("bbarit.v4.db")).await;
        app_schema(&db).await;
        let r = imported(import_once(&db, &old_store).await.unwrap());
        assert_eq!(r.source, export.join(PREV_JSON_FILE));
        assert!(!r.final_export);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A refused zero-row dump newer than the main dump is reported, never imported; an
    /// older one is ignored.
    #[tokio::test]
    async fn a_newer_refused_dump_is_reported_not_imported() {
        for (refused_at, expect) in [
            ("2026-12-02T00:00:00Z", Some("2026-12-02T00:00:00Z")),
            ("2026-11-02T00:00:00Z", None),
        ] {
            let dir = temp_dir("refused");
            let old_store = dir.join("bbarit.db");
            write_export(&old_store, JSON_FILE, &fixture_dump());
            let refused = serde_json::json!({
                "format": 1, "exportedAt": refused_at, "final": false, "refused": "no rows",
                "tables": { "kv_store": [], "skills_extra": [ { "id": "skills_extra:z", "n": 1 } ] }
            });
            write_export(&old_store, REFUSED_JSON_FILE, &refused);

            let db = open(&dir.join("bbarit.v4.db")).await;
            app_schema(&db).await;
            let r = imported(import_once(&db, &old_store).await.unwrap());
            assert_eq!(r.refused_newer.as_deref(), expect, "{refused_at}");
            assert_eq!(r.source, export_dir_for(&old_store).join(JSON_FILE));
            assert_eq!(count(&db, "kv_store").await, 2);
            assert_eq!(count(&db, "skills_extra").await, 0, "refused dump must not be imported");
            drop(db);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Start-time (`final: false`) and 1.1.72 (no key) exports are imported anyway, but marked
    /// as possibly stale; a data file newer than `exportedAt` is reported, LOG/LOCK are not.
    #[tokio::test]
    async fn a_start_time_or_unflagged_export_is_imported_and_flagged_stale() {
        let exported = std::time::SystemTime::UNIX_EPOCH
            + std::time::Duration::from_secs(1_796_083_200); // 2026-12-01T00:00:00Z
        for (flag, data_later) in [(Some(false), true), (None, false)] {
            let dir = temp_dir("stale");
            let old_store = dir.join("bbarit.db");
            std::fs::create_dir_all(&old_store).unwrap();
            let sst = old_store.join("000009.sst");
            std::fs::write(&sst, b"x").unwrap();
            set_mtime(&sst, exported - std::time::Duration::from_secs(60));
            // Files 2.x rewrites on a mere open/close, written after the export, must not
            // count as a data change; neither does the empty WAL a fresh open creates.
            for f in [
                "LOG",
                "LOCK",
                "LOG.old.1",
                "CURRENT",
                "MANIFEST-000012",
                "OPTIONS-000014",
                "IDENTITY",
            ] {
                std::fs::write(old_store.join(f), b"x").unwrap();
            }
            std::fs::write(old_store.join("000013.log"), b"").unwrap();
            if data_later {
                let wal = old_store.join("000010.log");
                std::fs::write(&wal, b"x").unwrap();
                set_mtime(&wal, exported + std::time::Duration::from_secs(3600));
            }
            let mut dump = fixture_dump();
            if let Some(f) = flag {
                dump["final"] = serde_json::json!(f);
            }
            write_export(&old_store, JSON_FILE, &dump);

            let db = open(&dir.join("bbarit.v4.db")).await;
            app_schema(&db).await;
            let r = imported(import_once(&db, &old_store).await.unwrap());
            assert_eq!(r.final_flag, flag);
            assert!(!r.final_export);
            assert!(r.may_be_stale());
            assert_eq!(r.refused_newer, None);
            assert_eq!(r.exported_at, "2026-12-01T00:00:00Z");
            assert_eq!(r.old_store_newer, Some(data_later), "flag {flag:?}");
            let expected_mtime = if data_later {
                "2026-12-01T01:00:00Z"
            } else {
                "2026-11-30T23:59:00Z"
            };
            assert_eq!(r.old_store_modified_at.as_deref(), Some(expected_mtime));
            assert_eq!(count(&db, "kv_store").await, 2);
            drop(db);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Old store, no export: nothing moved, no marker, every start retries. When an export
    /// appears later it is merged: rows the new store already has (same id or same unique
    /// key) stay as they are and are not counted as inserted.
    #[tokio::test]
    async fn no_export_retries_and_merges_a_later_export() {
        let dir = temp_dir("retry");
        let old_store = dir.join("bbarit.db");
        std::fs::create_dir_all(&old_store).unwrap();
        std::fs::write(old_store.join("CURRENT"), b"MANIFEST-000001\n").unwrap();

        let db = open(&dir.join("bbarit.v4.db")).await;
        app_schema(&db).await;
        for _ in 0..2 {
            assert_eq!(
                import_once(&db, &old_store).await.unwrap(),
                ImportOutcome::NotMovedYet
            );
            assert!(!marker_exists(&db).await.unwrap());
        }
        // The user works meanwhile: one row shares an id, one shares only the unique key.
        db.query(
            "CREATE kv_store:fixed_key CONTENT { `key`: 'theme', `value`: 'light', updated_at: 'y' };
             CREATE kv_store:newrow CONTENT { `key`: 'octo-terminal-projects', `value`: '[]', updated_at: 'y' };",
        )
        .await
        .unwrap()
        .check()
        .unwrap();

        write_export(&old_store, JSON_FILE, &fixture_dump());
        let r = imported(import_once(&db, &old_store).await.unwrap());
        assert_eq!(r.rows, 47);
        assert_eq!(r.inserted, 45, "both kv_store rows were skipped");
        assert_eq!(count(&db, "kv_store").await, 2);
        let theme = select(&db, "SELECT `value` FROM kv_store:fixed_key").await;
        assert_eq!(theme[0]["value"], "light");
        assert_eq!(count(&db, "skills_gallery").await, 40);
        assert!(marker_exists(&db).await.unwrap());
        assert_eq!(
            import_once(&db, &old_store).await.unwrap(),
            ImportOutcome::AlreadyDone
        );
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_failing_table_rolls_back_every_table_and_the_marker() {
        let dir = temp_dir("rollback");
        let old_store = dir.join("bbarit.db");
        let mut dump = fixture_dump();
        // installedSkillCount is TYPE int: a string there fails the whole transaction.
        dump["tables"]["skills_pack"][0]["installedSkillCount"] = serde_json::json!("seven");
        write_export(&old_store, JSON_FILE, &dump);

        let db = open(&dir.join("bbarit.v4.db")).await;
        app_schema(&db).await;
        assert!(import_once(&db, &old_store).await.is_err());
        assert!(!marker_exists(&db).await.unwrap());
        assert_eq!(count(&db, "kv_store").await, 0);
        assert_eq!(count(&db, "skills_gallery").await, 0);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
