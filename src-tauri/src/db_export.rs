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
//! Layout: `<db>.export/` (sibling of `bbarit.db`) holds the latest pair only:
//! - `bbarit-dump.json` — app-level dump, the phase 2 import source:
//!   `{ "format": 1, "surrealdb": "2.7", "exportedAt": "...", "surql": {...},
//!      "tables": { "<table>": [ { "id": "<table>:<key>", ...fields } ] } }`
//!   `id` is the 2.7 record-id text: `kv_store:abc123`, or with a backtick-escaped key when
//!   the key is not a plain identifier (`skills_my:`my-skill-1``). Datetimes become RFC 3339
//!   strings; other values keep their JSON shape.
//! - `bbarit-v3.surql` — SurrealDB's own v3-compatible export (2.7 `export().v3(true)`),
//!   kept as a second, engine-level copy.
//!
//! Both files are written to `*.tmp` first and renamed into place, so a crash mid-export
//! leaves the previous pair intact. A dump whose must-keep tables are empty never replaces a
//! previous dump that had rows (protects the backup after a corrupt-store reset).

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};

use surrealdb::engine::local::Db;
use surrealdb::Surreal;

pub const JSON_FILE: &str = "bbarit-dump.json";
pub const SURQL_FILE: &str = "bbarit-v3.surql";
pub const JSON_FORMAT: u64 = 1;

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
}

/// Build the app-level JSON dump of every known and defined table.
/// Any table failing makes the whole dump fail: a partial dump must not replace a full one.
pub async fn dump_tables_json(
    db: &Surreal<Db>,
    exported_at: &str,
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
        "tables": tables,
    }))
}

fn must_keep_rows(dump: &serde_json::Value) -> usize {
    MUST_KEEP_TABLES
        .iter()
        .filter_map(|t| dump.get("tables")?.get(*t)?.as_array().map(|a| a.len()))
        .sum()
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut f = std::fs::File::create(path)
        .map_err(|e| format!("create {} failed: {e}", path.display()))?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("write {} failed: {e}", path.display()))
}

/// Write the export pair for the store at `db_path` (already opened as `db`, ns/db selected).
pub async fn write_export(db: &Surreal<Db>, db_path: &Path) -> Result<ExportSummary, String> {
    let dir = export_dir_for(db_path);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("create export dir {} failed: {e}", dir.display()))?;
    let json_path = dir.join(JSON_FILE);
    let surql_path = dir.join(SURQL_FILE);

    let mut dump = dump_tables_json(db, &crate::db::now_iso8601()).await?;

    // Never replace a backup that holds settings/skills with one that holds none (a store
    // that was just reset after corruption must not wipe the last good copy).
    let new_keep = must_keep_rows(&dump);
    if new_keep == 0 {
        let prev_keep = std::fs::read(&json_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .map(|v| must_keep_rows(&v))
            .unwrap_or(0);
        if prev_keep > 0 {
            return Err(format!(
                "store has no {} rows but the previous export has {prev_keep}; keeping it",
                MUST_KEEP_TABLES.join("/")
            ));
        }
    }

    // Engine-level v3-compatible export. Its failure is logged, not fatal: the JSON dump is
    // the phase 2 import source.
    let surql_tmp = dir.join(format!("{SURQL_FILE}.tmp"));
    let _ = std::fs::remove_file(&surql_tmp);
    let surql = match db.export(surql_tmp.clone()).with_config().v3(true).await {
        Ok(()) => serde_json::json!({ "file": SURQL_FILE, "ok": true }),
        Err(e) => {
            let _ = std::fs::remove_file(&surql_tmp);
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

    let json_tmp = dir.join(format!("{JSON_FILE}.tmp"));
    let bytes = serde_json::to_vec(&dump).map_err(|e| format!("serialize dump failed: {e}"))?;
    write_synced(&json_tmp, &bytes)?;

    if surql_ok {
        std::fs::rename(&surql_tmp, &surql_path)
            .map_err(|e| format!("rename {} failed: {e}", surql_path.display()))?;
    }
    std::fs::rename(&json_tmp, &json_path)
        .map_err(|e| format!("rename {} failed: {e}", json_path.display()))?;

    Ok(ExportSummary {
        dir,
        rows,
        tables,
        surql_ok,
    })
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

        let summary = write_export(&db, &path).await.unwrap();
        assert_eq!(summary.rows, 3);
        assert!(summary.tables >= KNOWN_TABLES.len());

        let dump = read_dump(&path);
        assert_eq!(dump["format"], 1);
        assert_eq!(dump["surrealdb"], "2.7");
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
        write_export(&db, &path).await.unwrap();
        assert_eq!(
            read_dump(&path)["tables"]["kv_store"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        db.query("DELETE kv_store").await.unwrap().check().unwrap();
        let err = write_export(&db, &path).await.unwrap_err();
        assert!(err.contains("keeping it"), "{err}");
        assert_eq!(
            read_dump(&path)["tables"]["kv_store"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
