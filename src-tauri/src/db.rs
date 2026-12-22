//! SurrealDB embedded database shared by KV store, skills, learning, and scrum state.
//!
//! SurrealDB 4.x with the SurrealKV engine, stored at ~/.config/octo/bbarit.v4.db.
//! The 2.x RocksDB store (`bbarit.db`) cannot be opened by 4.x; its 1.1.72 backup is
//! imported once on the first start (db_import.rs) and the old directory is left untouched.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use surrealdb::engine::local::{Db, SurrealKv};
use surrealdb::Surreal;
use tokio::sync::OnceCell;

static DB: OnceCell<Arc<Surreal<Db>>> = OnceCell::const_new();

// Dev (debug) and the installed (release) build must NOT share one orchestra DB directory:
// SurrealDB takes an exclusive LOCK on it, so a `tauri:dev` launch would steal the lock from
// a running installed app (or vice-versa) and crash it. Split the data dir by build profile —
// same split as the mcp-bridge dev/installed port (debug_assertions). Dev gets fresh state.
#[cfg(debug_assertions)]
const APP_DATA_DIR: &str = "octo-dev";
#[cfg(not(debug_assertions))]
const APP_DATA_DIR: &str = "octo";

// Orchestra 기능 제거(2026-07) 후에도 이 저장소는 KV/스킬/학습/스크럼 상태의 원본이다.
// 저장소 내부 namespace/db 이름("octo"/"orchestra")은 데이터 호환을 위해 그대로 둔다.
// SurrealDB 4.x(SurrealKV) 저장소는 새 디렉토리 bbarit.v4.db 를 쓴다. 2.x RocksDB 저장소
// bbarit.db 와 그 백업 bbarit.db.export/ 는 읽기만 하고(db_import.rs) 절대 바꾸지 않는다.
// 예전 orchestra.db → bbarit.db 이름 이관은 RocksDB 디렉토리를 옮기는 일이라 제거했고,
// orchestra.db 를 지우던 하우스키핑도 같이 없앴다(옛 저장소는 어느 것도 지우지 않는다).
// 대신 orchestra.db 도 옛 저장소로 본다(find_old_store): 새 설치로 오인하면 표시 없이
// 데이터를 영영 건너뛴다.
const DB_FILE_NAME: &str = "bbarit.v4.db";
const OLD_DB_FILE_NAME: &str = "bbarit.db";
/// The name before bbarit.db; 1.1.71 and older renamed it on start, 1.1.72+ do not run on it.
const LEGACY_DB_FILE_NAME: &str = "orchestra.db";

/// The 2.x store next to a 4.x store path (`.../bbarit.v4.db` -> `.../bbarit.db`).
fn old_store_path(db_path: &Path) -> PathBuf {
    db_path.with_file_name(OLD_DB_FILE_NAME)
}

/// The 2.x store this start imports from or reports, so a user whose data sits in any old
/// store is never treated as a fresh install. Names per folder: `bbarit.db`, then
/// `orchestra.db`. The new store's own folder is looked at first and alone; only when it
/// holds no old store are the other candidate folders (`other_db_paths`, Windows has three;
/// a 2.x build may have opened a different one than 4.x does now) looked at, together.
/// Within that group of folders:
/// 1. the first store with a `<store>.export/` folder (only a 1.1.72+ `bbarit.db` has one:
///    those releases renamed `orchestra.db` before exporting);
/// 2. else the first store that exists (import_once: no export -> NotMovedYet + notice).
///
/// Nothing anywhere: `bbarit.db` next to the new store (a fresh install).
fn find_old_store(db_path: &Path, other_db_paths: &[PathBuf]) -> PathBuf {
    fn pick(dirs: &[&Path]) -> Option<PathBuf> {
        let stores: Vec<PathBuf> = dirs
            .iter()
            .flat_map(|d| [d.join(OLD_DB_FILE_NAME), d.join(LEGACY_DB_FILE_NAME)])
            .collect();
        stores
            .iter()
            .find(|s| crate::db_import::export_dir_for(s).is_dir())
            .or_else(|| stores.iter().find(|s| s.exists()))
            .cloned()
    }
    let own = db_path.parent();
    if let Some(found) = own.and_then(|d| pick(&[d])) {
        return found;
    }
    let mut others: Vec<&Path> = Vec::new();
    for dir in other_db_paths.iter().filter_map(|p| p.parent()) {
        if Some(dir) != own && !others.contains(&dir) {
            others.push(dir);
        }
    }
    pick(&others).unwrap_or_else(|| old_store_path(db_path))
}

fn candidate_db_paths() -> Vec<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let mut paths = Vec::new();

        if let Ok(base) = std::env::var("LOCALAPPDATA") {
            if !base.trim().is_empty() {
                paths.push(PathBuf::from(base).join(APP_DATA_DIR).join(DB_FILE_NAME));
            }
        }
        if let Ok(base) = std::env::var("APPDATA") {
            if !base.trim().is_empty() {
                paths.push(PathBuf::from(base).join(APP_DATA_DIR).join(DB_FILE_NAME));
            }
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            if !home.trim().is_empty() {
                paths.push(
                    PathBuf::from(home)
                        .join(".config")
                        .join(APP_DATA_DIR)
                        .join(DB_FILE_NAME),
                );
            }
        }

        if paths.is_empty() {
            if let Some(home) = dirs::home_dir() {
                paths.push(home.join(".config").join(APP_DATA_DIR).join(DB_FILE_NAME));
            }
        }
        return paths;
    }

    #[cfg(not(target_os = "windows"))]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
        vec![PathBuf::from(home)
            .join(".config")
            .join(APP_DATA_DIR)
            .join(DB_FILE_NAME)]
    }
}

fn prepare_db_path(db_path: &Path) -> Result<(), String> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create config dir {}: {e}", parent.display()))?;
    }

    // RocksDB expects a directory path. If a regular file exists at the target
    // path (for example from an older/broken install), move it aside so startup
    // can continue instead of crashing during first open.
    if let Ok(meta) = std::fs::metadata(db_path) {
        if meta.is_file() {
            let backup = db_path.with_extension("db.bak");
            let _ = std::fs::remove_file(&backup);
            std::fs::rename(db_path, &backup).map_err(|e| {
                format!(
                    "Failed to move conflicting DB file {} to {}: {e}",
                    db_path.display(),
                    backup.display()
                )
            })?;
        }
    }

    Ok(())
}

// A corrupt RocksDB store (e.g. MANIFEST references a missing SST after a hard crash or
// force-quit) cannot be opened or repaired in place. Moving it aside lets startup recreate a
// fresh store instead of leaving the app permanently stuck on "Database is unavailable".
//
// D8(2026-07-04): the backup name is timestamped. The old fixed ".corrupt.bak" name meant a
// SECOND corrupt reset ran remove_dir_all on the FIRST backup — destroying the only surviving
// copy of the user's data (the fresh post-reset store is the one that corrupts next, so the
// first backup is exactly the one that matters). Old backups are pruned, keeping the newest 3.
fn corrupt_backup_path(db_path: &Path) -> PathBuf {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut backup = db_path.as_os_str().to_owned();
    backup.push(format!(".corrupt-{ts}.bak"));
    PathBuf::from(backup)
}

// Keep only the newest `keep` corrupt backups for this store (epoch-stamped names sort
// lexically). Never touches anything but `<db>.corrupt-*.bak` siblings.
fn prune_corrupt_backups(db_path: &Path, keep: usize) {
    let (Some(parent), Some(name)) = (db_path.parent(), db_path.file_name()) else {
        return;
    };
    let prefix = format!("{}.corrupt-", name.to_string_lossy());
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    let mut backups: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| {
                    let n = n.to_string_lossy();
                    n.starts_with(&prefix) && n.ends_with(".bak")
                })
                .unwrap_or(false)
        })
        .collect();
    backups.sort();
    while backups.len() > keep {
        let oldest = backups.remove(0);
        safe_eprintln!("[db] pruning old corrupt backup: {}", oldest.display());
        let _ = std::fs::remove_dir_all(&oldest);
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total += dir_size_bytes(&p);
        } else if let Ok(m) = entry.metadata() {
            total += m.len();
        }
    }
    total
}

// D11(2026-07-05): DB 아티팩트 자동 청소 — "너무 크면 올드 DB 지우기".
// init 성공 직후 별도 스레드에서 호출된다(부팅 크리티컬 패스 밖). 규칙:
// 1) corrupt 백업 총량 2GB 초과 시 오래된 것부터 삭제. 단 **최신 1개는 절대
//    보존** — 백업이 리셋 전 데이터의 유일한 원본이던 사고 전례(de0cc51) 때문.
// 2) (제거) 예전에는 오래되고 큰 orchestra.db 를 지웠다. 4.x 는 2.x 저장소를 열지
//    못해 옛 저장소가 사용자 데이터의 유일한 원본일 수 있으므로 더 이상 지우지 않는다.
// 3) 진단 로그(LOG.old.*)는 최신 2개만 유지.
fn auto_prune_db_artifacts(db_path: &Path) {
    // 1) corrupt 백업 총량 캡
    const BACKUP_TOTAL_CAP: u64 = 2 * 1024 * 1024 * 1024;
    if let (Some(parent), Some(name)) = (db_path.parent(), db_path.file_name()) {
        let prefix = format!("{}.corrupt-", name.to_string_lossy());
        if let Ok(entries) = std::fs::read_dir(parent) {
            let mut backups: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .map(|n| {
                            let n = n.to_string_lossy();
                            n.starts_with(&prefix) && n.ends_with(".bak")
                        })
                        .unwrap_or(false)
                })
                .collect();
            backups.sort(); // epoch 이름이라 사전순 = 시간순
            let mut total: u64 = backups.iter().map(|p| dir_size_bytes(p)).sum();
            while total > BACKUP_TOTAL_CAP && backups.len() > 1 {
                let oldest = backups.remove(0);
                let sz = dir_size_bytes(&oldest);
                safe_eprintln!(
                    "[db] backups over cap ({:.1}GB), pruning oldest: {}",
                    total as f64 / 1e9,
                    oldest.display()
                );
                let _ = std::fs::remove_dir_all(&oldest);
                total = total.saturating_sub(sz);
            }
        }
    }

    // 3) LOG.old.* 최신 2개만 유지 (현 저장소 디렉토리 안에서만)
    if let Ok(entries) = std::fs::read_dir(db_path) {
        let mut old_logs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().starts_with("LOG.old."))
                    .unwrap_or(false)
            })
            .collect();
        old_logs.sort();
        while old_logs.len() > 2 {
            let oldest = old_logs.remove(0);
            let _ = std::fs::remove_file(&oldest);
        }
    }
}

// D12(2026-07-05): 중요도 기반 DB 자동관리 — "디비 중요도를 따져서".
// 등급(테이블 인벤토리 전수 실측 기준):
//   Tier 0 불가침 — kv_store(설정·프로젝트 전체), skills_my(사용자 스킬),
//     learning_skill/learning_memory(증류된 학습 자산), session/signal/scrum_state
//     (용도 불명확 → 보수적으로 보존). 어떤 경우에도 자동삭제하지 않는다.
//   Tier 1 누적 이력 — learning_trajectory/learning_session(원시 궤적),
//     scrum_history. 90일 이전 것만 삭제 (created_at = epoch ms).
//   Tier 2 캐시/잔재 — skills_gallery/skills_pack(외부 재크롤 가능),
//     convoy/squid/mail/hook/tracked_task(octotown 모듈 삭제로 접근 코드가 없는
//     죽은 데이터, 전수 grep 확인). 통삭제 허용.
// 트리거: DB 디렉토리 크기가 캡(기본 1GB, BBARIT_DB_SIZE_CAP_MB로 조절)을 넘을
// 때만. Tier 2 → Tier 1 순서로 낮은 중요도부터 지운다. RocksDB 특성상 디스크
// 회수는 이후 컴팩션 때 일어난다. 탈출구: BBARIT_DB_SIZE_CAP_MB=0 이면 비활성.
async fn prune_by_importance(db: &Surreal<Db>, db_path: &Path) {
    let cap_mb: u64 = std::env::var("BBARIT_DB_SIZE_CAP_MB")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(1024);
    if cap_mb == 0 {
        return;
    }
    let size = dir_size_bytes(db_path);
    if size <= cap_mb * 1024 * 1024 {
        return;
    }
    safe_eprintln!(
        "[db] store {:.0}MB > cap {}MB — importance-tiered prune (Tier2 cache → Tier1 history)",
        size as f64 / 1e6,
        cap_mb
    );
    // Tier 2: 재생성 가능한 캐시 + 죽은 잔재 테이블 통삭제
    for table in ["skills_gallery", "skills_pack", "convoy", "squid", "mail", "hook", "tracked_task"] {
        match db.query(format!("DELETE `{table}`;")).await {
            Ok(_) => safe_eprintln!("[db] pruned tier-2 table: {table}"),
            Err(e) => safe_eprintln!("[db] tier-2 prune failed for {table}: {e}"),
        }
    }
    // Tier 1: 90일 이전 원시 이력만 (created_at = epoch ms; 필드가 없으면 0건 매칭)
    let cutoff_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
        - 90 * 24 * 3600 * 1000;
    for table in ["learning_trajectory", "learning_session", "scrum_history"] {
        match db
            .query(format!("DELETE `{table}` WHERE created_at < {cutoff_ms};"))
            .await
        {
            Ok(_) => safe_eprintln!("[db] pruned tier-1 history >90d: {table}"),
            Err(e) => safe_eprintln!("[db] tier-1 prune failed for {table}: {e}"),
        }
    }
}

fn is_lock_error(msg: &str) -> bool {
    msg.contains("already locked")
        || msg.contains("LOCK")
        || msg.contains("Resource temporarily unavailable")
}

fn is_corruption_error(msg: &str) -> bool {
    msg.to_ascii_lowercase().contains("corrupt")
}

/// An opened store; `corrupt_backup` is set when a corrupt store was moved there and a fresh
/// one created in its place (its import marker went with it, so the backup is imported again).
struct OpenedStore {
    db: Surreal<Db>,
    corrupt_backup: Option<PathBuf>,
}

async fn open_db_at_path(db_path: &Path) -> Result<OpenedStore, String> {
    prepare_db_path(db_path)?;
    let plain = |db| OpenedStore {
        db,
        corrupt_backup: None,
    };

    match Surreal::new::<SurrealKv>(db_path).await {
        Ok(db) => Ok(plain(db)),
        Err(e) => {
            let err_msg = format!("{e}");
            if is_lock_error(&err_msg) {
                // D10(2026-07-05): 잠금 에러의 대부분은 "이전 인스턴스가 아직 죽는 중"인
                // 재시작 겹침이다(dev 워처 재시작 실측). 기다리며 재시도한다.
                // SurrealKV 의 LOCK 은 flock 이라 프로세스가 죽으면 OS 가 풀어 준다. 그래서
                // 계속 잠겨 있으면 살아 있는 보유자가 있다는 뜻이고, LOCK 파일을 지우면
                // 이중 쓰기가 되므로 지우지 않고 실패를 돌려준다(부팅 루프가 다시 시도).
                for attempt in 1..=10u32 {
                    tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
                    match Surreal::new::<SurrealKv>(db_path).await {
                        Ok(db) => {
                            safe_eprintln!("[db] DB lock released, opened on retry #{attempt}");
                            return Ok(plain(db));
                        }
                        Err(e2) => {
                            if !is_lock_error(&format!("{e2}")) {
                                return Err(format!("SurrealDB init failed during lock retry: {e2}"));
                            }
                        }
                    }
                }
                Err(format!("SurrealDB store is held by another process: {err_msg}"))
            } else if is_corruption_error(&err_msg) {
                // Store is corrupt and unrecoverable in place — move it aside and start
                // fresh. The fresh store has no import marker, so the 1.1.72+ backup of the
                // 2.x store is imported again; the reset is reported to the UI
                // (import_status `corruptBackup`), never silent. The timestamped backup is
                // the only copy of what was written to the 4.x store since that backup.
                let backup = corrupt_backup_path(db_path);
                safe_eprintln!(
                    "[db] DB corrupt, moving aside to {} and recreating: {}",
                    backup.display(),
                    err_msg
                );
                std::fs::rename(db_path, &backup).map_err(|e2| {
                    format!(
                        "Failed to move corrupt DB {} to {}: {e2}",
                        db_path.display(),
                        backup.display()
                    )
                })?;
                prune_corrupt_backups(db_path, 3);
                prepare_db_path(db_path)?;
                Surreal::new::<SurrealKv>(db_path)
                    .await
                    .map(|db| OpenedStore {
                        db,
                        corrupt_backup: Some(backup),
                    })
                    .map_err(|e2| format!("SurrealDB init failed after corrupt reset: {e2}"))
            } else {
                Err(format!("SurrealDB init failed: {e}"))
            }
        }
    }
}

/// Initialize the embedded SurrealDB instance.
/// Called once during Tauri setup.
/// If the LOCK file is stale (held by a dead process), it is removed and retried.
pub async fn init_db() -> Result<Arc<Surreal<Db>>, String> {
    if let Some(existing) = DB.get() {
        return Ok(existing.clone());
    }

    // D10: 동시 초기화 직렬화 — auto-init(부팅)과 lazy init(skills_db 등)이 겹치면
    // 둘 다 RocksDB를 열려고 해 한쪽이 LOCK 에러를 맞는다. 한 번에 하나만 연다.
    static INIT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = INIT_LOCK.lock().await;
    if let Some(existing) = DB.get() {
        return Ok(existing.clone());
    }

    let candidates = candidate_db_paths();
    let mut last_err: Option<String> = None;
    let mut opened_at: Option<PathBuf> = None;
    let mut db_opt: Option<OpenedStore> = None;

    for db_path in &candidates {
        match open_db_at_path(db_path).await {
            Ok(opened) => {
                opened_at = Some(db_path.clone());
                db_opt = Some(opened);
                break;
            }
            Err(e) => {
                safe_eprintln!("[db] DB open failed at {}: {}", db_path.display(), e);
                last_err = Some(format!("{}: {}", db_path.display(), e));
            }
        }
    }

    let (Some(OpenedStore { db, corrupt_backup }), Some(path)) = (db_opt, opened_at.as_ref())
    else {
        return Err(last_err.unwrap_or_else(|| {
            "SurrealDB init failed: no candidate DB path succeeded".to_string()
        }));
    };

    let status = finish_init(&db, path, &candidates, corrupt_backup).await?;
    let _ = IMPORT_STATUS.set(status);

    let arc = Arc::new(db);
    let _ = DB.set(arc.clone());

    if let Some(path) = opened_at {
        safe_eprintln!("[db] SurrealDB initialized at {}", path.display());
        // D11: 파일 수준 하우스키핑(백업 총량 캡·로그 정리) — 별도 스레드.
        let housekeeping_path = path.clone();
        std::thread::spawn(move || auto_prune_db_artifacts(&housekeeping_path));
        // D12: 데이터 수준 중요도 프루닝 — 캡 초과 시 Tier2→Tier1 순서로.
        let prune_db = arc.clone();
        tokio::spawn(async move {
            prune_by_importance(&prune_db, &path).await;
        });
    }
    Ok(arc)
}

/// What this start's import did, for the one-time notice in the UI (`db_import_status`).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbImportStatus {
    /// "none" (already done / fresh install), "imported", "notMoved" (old store, no backup;
    /// retried every start) or "failed" (retried on the next start).
    pub kind: &'static str,
    pub old_store: String,
    pub source: Option<String>,
    pub rows: usize,
    pub inserted: usize,
    /// kv_store / skills_my rows of the new store replaced by the backup's (same key).
    pub replaced: usize,
    /// Where those rows were saved first (`<new store>.replaced-<UTC time>.json`).
    pub replaced_file: Option<String>,
    /// The imported dump is the final one (sidecar `bbarit-dump.final` names its exportedAt).
    pub final_export: bool,
    /// The dump's JSON `final` key, information only (None: 1.1.72 export without it).
    pub final_flag: Option<bool>,
    pub exported_at: Option<String>,
    pub old_store_modified_at: Option<String>,
    pub old_store_newer: Option<bool>,
    /// exportedAt of a newer refused zero-row dump (reported, not imported).
    pub refused_newer: Option<String>,
    /// Set when a corrupt 4.x store was moved here and replaced this start.
    pub corrupt_backup: Option<String>,
    pub error: Option<String>,
    /// The UI shows a notice: a possibly stale import, data not moved, a failure, or a reset.
    pub needs_notice: bool,
}

static IMPORT_STATUS: std::sync::OnceLock<DbImportStatus> = std::sync::OnceLock::new();

/// This start's import status; `None` until init_db finished.
pub fn import_status() -> Option<DbImportStatus> {
    IMPORT_STATUS.get().cloned()
}

fn import_status_from(
    outcome: &Result<crate::db_import::ImportOutcome, String>,
    old_store: &Path,
    corrupt_backup: Option<&Path>,
) -> DbImportStatus {
    use crate::db_import::ImportOutcome;
    let mut s = DbImportStatus {
        kind: "none",
        old_store: old_store.display().to_string(),
        source: None,
        rows: 0,
        inserted: 0,
        replaced: 0,
        replaced_file: None,
        final_export: false,
        final_flag: None,
        exported_at: None,
        old_store_modified_at: None,
        old_store_newer: None,
        refused_newer: None,
        corrupt_backup: corrupt_backup.map(|p| p.display().to_string()),
        error: None,
        needs_notice: false,
    };
    match outcome {
        Ok(ImportOutcome::AlreadyDone) | Ok(ImportOutcome::FreshInstall) => {}
        Ok(ImportOutcome::Imported(r)) => {
            s.kind = "imported";
            s.source = Some(r.source.display().to_string());
            s.rows = r.rows;
            s.inserted = r.inserted;
            s.replaced = r.replaced;
            s.replaced_file = r.replaced_file.as_ref().map(|p| p.display().to_string());
            s.final_export = r.final_export;
            s.final_flag = r.final_flag;
            s.exported_at = Some(r.exported_at.clone());
            s.old_store_modified_at = r.old_store_modified_at.clone();
            s.old_store_newer = r.old_store_newer;
            s.refused_newer = r.refused_newer.clone();
            // Rows the backup replaced are always told (the old values sit in replaced_file).
            s.needs_notice = r.may_be_stale() || r.refused_newer.is_some() || r.replaced > 0;
        }
        Ok(ImportOutcome::NotMovedYet) => {
            s.kind = "notMoved";
            s.needs_notice = true;
        }
        Err(e) => {
            s.kind = "failed";
            s.error = Some(e.clone());
            s.needs_notice = true;
        }
    }
    if s.corrupt_backup.is_some() {
        s.needs_notice = true;
    }
    s
}

/// Everything init_db does on an opened store before publishing it: namespace, schema, and
/// the one-time import of the 2.x backup (db_import.rs). It runs before DB.set, so no DB
/// user (get_db / wait_db / lazy init_db) can read or write the store until the import has
/// finished: nothing can save defaults first. A failed import leaves no marker and is
/// retried on the next start; the app still opens. `other_db_paths`: the other candidate
/// store paths, whose folders may hold the old store (find_old_store).
async fn finish_init(
    db: &Surreal<Db>,
    db_path: &Path,
    other_db_paths: &[PathBuf],
    corrupt_backup: Option<PathBuf>,
) -> Result<DbImportStatus, String> {
    db.use_ns("octo")
        .use_db("orchestra")
        .await
        .map_err(|e| format!("SurrealDB namespace setup failed: {e}"))?;
    setup_schema(db).await?;
    let old_store = {
        let (path, others) = (db_path.to_path_buf(), other_db_paths.to_vec());
        tokio::task::spawn_blocking(move || find_old_store(&path, &others))
            .await
            .map_err(|e| format!("old store lookup failed: {e}"))?
    };
    let started = std::time::Instant::now();
    let outcome = crate::db_import::import_once(db, &old_store, db_path).await;
    log_import(&outcome, &old_store, started.elapsed().as_millis());
    let status = import_status_from(&outcome, &old_store, corrupt_backup.as_deref());
    if let Some(backup) = &status.corrupt_backup {
        safe_eprintln!(
            "[db-import] the 4.x store was reset (corrupt copy kept at {backup}); import status: {}",
            status.kind
        );
    }
    Ok(status)
}

fn log_import(
    outcome: &Result<crate::db_import::ImportOutcome, String>,
    old_store: &Path,
    ms: u128,
) {
    use crate::db_import::{export_dir_for, ImportOutcome};
    match outcome {
        Ok(ImportOutcome::AlreadyDone) => {}
        Ok(ImportOutcome::Imported(r)) => safe_eprintln!(
            "[db-import] moved {} rows ({} already present, skipped) from {} tables out of {} \
             in {ms} ms; replaced {} rows (saved to {:?}); final (sidecar)={} json \
             final={:?} exportedAt={} old store modified={:?} newer={:?} newer refused \
             dump={:?}; {} left untouched",
            r.inserted,
            r.rows.saturating_sub(r.inserted),
            r.tables,
            r.source.display(),
            r.replaced,
            r.replaced_file,
            r.final_export,
            r.final_flag,
            r.exported_at,
            r.old_store_modified_at,
            r.old_store_newer,
            r.refused_newer,
            old_store.display()
        ),
        Ok(ImportOutcome::NotMovedYet) => safe_eprintln!(
            "[db-import] no backup at {}: the old store {} was not moved (left untouched); \
             trying again on the next start",
            export_dir_for(old_store).display(),
            old_store.display()
        ),
        Ok(ImportOutcome::FreshInstall) => {
            safe_eprintln!("[db-import] new store, nothing to import")
        }
        Err(e) => safe_eprintln!("[db-import] import failed, will retry on next start: {e}"),
    }
}

/// Get a reference to the global DB instance.
pub fn get_db() -> Result<Arc<Surreal<Db>>, String> {
    DB.get()
        .cloned()
        .ok_or_else(|| "SurrealDB not initialized".to_string())
}

/// Wait (bounded) for the global DB instance to finish initializing.
///
/// D7(2026-07-04): init_db runs in a background task at app setup, so early
/// invocations (the frontend reads `octo-terminal-projects` right at boot) used
/// to get an instant "not initialized" error. The frontend then fell back to
/// localStorage — which the KV migration had already emptied — so a cold boot
/// rendered blank settings and the next autosave overwrote the real DB data
/// ("설치하면 설정이 다 날아가요"). Callers that can tolerate boot latency
/// should wait here instead of failing fast. Trade-off: if init failed
/// permanently, each caller burns up to `max_ms` before erroring (the frontend
/// timeout still bounds user-visible latency). Rollback: call get_db() directly.
pub async fn wait_db(max_ms: u64) -> Result<Arc<Surreal<Db>>, String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(max_ms);
    loop {
        if let Some(db) = DB.get() {
            return Ok(db.clone());
        }
        if std::time::Instant::now() >= deadline {
            return Err("SurrealDB not initialized".to_string());
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

pub(crate) async fn setup_schema(db: &Surreal<Db>) -> Result<(), String> {
    db.query(
        r#"
        -- Agent (squid/octopus)
        DEFINE TABLE IF NOT EXISTS squid SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS name ON squid TYPE string;
        DEFINE FIELD IF NOT EXISTS rig ON squid TYPE string;
        DEFINE FIELD IF NOT EXISTS state ON squid TYPE string;
        DEFINE FIELD IF NOT EXISTS terminal_id ON squid TYPE option<string>;
        DEFINE FIELD IF NOT EXISTS assigned_task ON squid TYPE option<string>;
        DEFINE FIELD IF NOT EXISTS cli_type ON squid TYPE string;
        DEFINE FIELD IF NOT EXISTS created_at ON squid TYPE string;
        DEFINE INDEX IF NOT EXISTS idx_squid_name ON squid FIELDS name UNIQUE;

        -- Convoy (task bundle)
        DEFINE TABLE IF NOT EXISTS convoy SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS title ON convoy TYPE string;
        DEFINE FIELD IF NOT EXISTS status ON convoy TYPE string;
        DEFINE FIELD IF NOT EXISTS owner ON convoy TYPE string;
        DEFINE FIELD IF NOT EXISTS created_at ON convoy TYPE string;
        DEFINE FIELD IF NOT EXISTS closed_at ON convoy TYPE option<string>;

        -- Tracked task (within a convoy)
        DEFINE TABLE IF NOT EXISTS tracked_task SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS convoy_id ON tracked_task TYPE string;
        DEFINE FIELD IF NOT EXISTS task_id ON tracked_task TYPE string;
        DEFINE FIELD IF NOT EXISTS title ON tracked_task TYPE string;
        DEFINE FIELD IF NOT EXISTS status ON tracked_task TYPE string;
        DEFINE FIELD IF NOT EXISTS assignee ON tracked_task TYPE option<string>;
        DEFINE FIELD IF NOT EXISTS objective ON tracked_task TYPE string;
        DEFINE FIELD IF NOT EXISTS deliverable ON tracked_task TYPE string;

        -- Mail message
        DEFINE TABLE IF NOT EXISTS mail SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS from_agent ON mail TYPE string;
        DEFINE FIELD IF NOT EXISTS to_agent ON mail TYPE string;
        DEFINE FIELD IF NOT EXISTS subject ON mail TYPE string;
        DEFINE FIELD IF NOT EXISTS body ON mail TYPE string;
        DEFINE FIELD IF NOT EXISTS msg_type ON mail TYPE string;
        DEFINE FIELD IF NOT EXISTS priority ON mail TYPE string;
        DEFINE FIELD IF NOT EXISTS timestamp ON mail TYPE string;
        DEFINE FIELD IF NOT EXISTS read ON mail TYPE bool;

        -- Hook (task assignment)
        DEFINE TABLE IF NOT EXISTS hook SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS task_id ON hook TYPE string;
        DEFINE FIELD IF NOT EXISTS assignee ON hook TYPE string;
        DEFINE FIELD IF NOT EXISTS status ON hook TYPE string;
        DEFINE FIELD IF NOT EXISTS hooked_at ON hook TYPE string;

        -- Signal
        DEFINE TABLE IF NOT EXISTS signal SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS target ON signal TYPE string;
        DEFINE FIELD IF NOT EXISTS signal_type ON signal TYPE string;
        DEFINE FIELD IF NOT EXISTS payload ON signal TYPE option<string>;
        DEFINE FIELD IF NOT EXISTS created_at ON signal TYPE string;
        DEFINE FIELD IF NOT EXISTS consumed ON signal TYPE bool;

        -- Session (for restore after restart)
        DEFINE TABLE IF NOT EXISTS session SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS convoy_id ON session TYPE option<string>;
        DEFINE FIELD IF NOT EXISTS phase ON session TYPE string;
        DEFINE FIELD IF NOT EXISTS squid_setups ON session TYPE string;
        DEFINE FIELD IF NOT EXISTS started_at ON session TYPE string;

        -- Scrum history
        DEFINE TABLE IF NOT EXISTS scrum_history SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS project_id ON scrum_history TYPE string;
        DEFINE FIELD IF NOT EXISTS project_name ON scrum_history TYPE string;
        DEFINE FIELD IF NOT EXISTS sprint_goal ON scrum_history TYPE string;
        DEFINE FIELD IF NOT EXISTS mode ON scrum_history TYPE string;
        DEFINE FIELD IF NOT EXISTS created_at ON scrum_history TYPE string;
        DEFINE FIELD IF NOT EXISTS plan_json ON scrum_history TYPE option<string>;
        DEFINE FIELD IF NOT EXISTS run_log ON scrum_history TYPE option<string>;

        -- Scrum per-project state
        DEFINE TABLE IF NOT EXISTS scrum_state SCHEMAFULL;
        DEFINE FIELD IF NOT EXISTS project_id ON scrum_state TYPE string;
        DEFINE FIELD IF NOT EXISTS state_json ON scrum_state TYPE string;
        DEFINE FIELD IF NOT EXISTS updated_at ON scrum_state TYPE string;
        DEFINE INDEX IF NOT EXISTS idx_scrum_state_project ON scrum_state FIELDS project_id UNIQUE;

        -- SurrealDB 4.x refuses SELECT on a table that was never defined (2.x returned no
        -- rows). The tables the other modules define lazily (main.rs kv_ensure_schema,
        -- skills_db.rs / learning_db.rs ensure_schema) are declared here too, the same
        -- SCHEMALESS way, so a read that runs before their first write finds an empty table.
        -- Their fields and indexes stay in those modules.
        DEFINE TABLE IF NOT EXISTS `kv_store` SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS skills_my SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS skills_gallery SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS skills_meta SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS skills_pack SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS learning_session SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS learning_skill SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS learning_memory SCHEMALESS;
        DEFINE TABLE IF NOT EXISTS learning_trajectory SCHEMALESS;
        "#,
    )
    .await
    .map_err(|e| format!("Schema setup failed: {e}"))?;

    Ok(())
}

/// Shared ISO 8601 timestamp helper (no chrono dependency).
pub fn now_iso8601() -> String {
    let dur = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let days = secs / 86400;
    let time_of_day = secs % 86400;
    let hours = time_of_day / 3600;
    let minutes = (time_of_day % 3600) / 60;
    let seconds = time_of_day % 60;

    let mut y = 1970i64;
    let mut remaining_days = days as i64;
    loop {
        let days_in_year = if (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0) {
            366
        } else {
            365
        };
        if remaining_days < days_in_year {
            break;
        }
        remaining_days -= days_in_year;
        y += 1;
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
    let days_in_months: [i64; 12] = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut m = 0usize;
    for (i, &dm) in days_in_months.iter().enumerate() {
        if remaining_days < dm {
            m = i;
            break;
        }
        remaining_days -= dm;
    }
    let d = remaining_days + 1;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y,
        m + 1,
        d,
        hours,
        minutes,
        seconds
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store(tag: &str) -> PathBuf {
        std::env::temp_dir()
            .join(format!(
                "bbarit-db-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ))
            .join(DB_FILE_NAME)
    }

    async fn run(db: &Surreal<Db>, sql: &str, vars: serde_json::Value) {
        db.query(sql)
            .bind(vars)
            .await
            .and_then(|r| r.check())
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    async fn rows(db: &Surreal<Db>, sql: &str, vars: serde_json::Value) -> Vec<serde_json::Value> {
        let mut res = db.query(sql).bind(vars).await.unwrap();
        res.take(0).unwrap_or_else(|e| panic!("{sql}: {e}"))
    }

    #[test]
    fn old_store_sits_next_to_the_new_one() {
        assert_eq!(
            old_store_path(Path::new("/x/octo/bbarit.v4.db")),
            PathBuf::from("/x/octo/bbarit.db")
        );
        assert!(is_lock_error(
            "Database at /x is already locked by another process"
        ));
        assert!(is_corruption_error("Manifest corruption detected: x"));
    }

    /// Any old store, orchestra.db or one in another candidate folder, is an old store:
    /// never a fresh install. The new store's folder wins; within a group of folders a
    /// store with a backup wins over one without.
    #[test]
    fn old_stores_are_found_by_both_names_in_every_candidate_folder() {
        // Both candidate folders live inside this test's own unique folder.
        let root = temp_store("find").parent().unwrap().to_path_buf();
        let new = root.join("local").join(DB_FILE_NAME);
        let other = root.join("roaming").join(DB_FILE_NAME);
        let others = vec![new.clone(), other.clone()];
        let here = new.parent().unwrap();
        let there = other.parent().unwrap();
        std::fs::create_dir_all(here).unwrap();
        std::fs::create_dir_all(there).unwrap();
        // Nothing anywhere: bbarit.db next to the new store (fresh install).
        assert_eq!(find_old_store(&new, &others), here.join(OLD_DB_FILE_NAME));
        // Only an orchestra.db in another candidate folder.
        std::fs::create_dir_all(there.join(LEGACY_DB_FILE_NAME)).unwrap();
        assert_eq!(find_old_store(&new, &others), there.join(LEGACY_DB_FILE_NAME));
        // Among the other folders a bbarit.db with a backup wins.
        std::fs::create_dir_all(there.join(OLD_DB_FILE_NAME)).unwrap();
        std::fs::create_dir_all(there.join("bbarit.db.export")).unwrap();
        assert_eq!(find_old_store(&new, &others), there.join(OLD_DB_FILE_NAME));
        // An old store next to the new store comes first, even without a backup.
        std::fs::create_dir_all(here.join(LEGACY_DB_FILE_NAME)).unwrap();
        assert_eq!(find_old_store(&new, &others), here.join(LEGACY_DB_FILE_NAME));
        // In the new store's folder a store with a backup wins over one without.
        std::fs::create_dir_all(here.join(OLD_DB_FILE_NAME)).unwrap();
        std::fs::create_dir_all(here.join("bbarit.db.export")).unwrap();
        assert_eq!(find_old_store(&new, &others), here.join(OLD_DB_FILE_NAME));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A user who only has orchestra.db (the rename to bbarit.db is gone) gets "notMoved"
    /// with a notice naming that store, and no marker: never "none".
    #[tokio::test]
    async fn an_orchestra_db_alone_is_reported_not_moved() {
        let path = temp_store("orchestra");
        let dir = path.parent().unwrap().to_path_buf();
        std::fs::create_dir_all(dir.join(LEGACY_DB_FILE_NAME)).unwrap();
        let db = open_db_at_path(&path).await.unwrap().db;
        for _ in 0..2 {
            let status = finish_init(&db, &path, &[], None).await.unwrap();
            assert_eq!((status.kind, status.needs_notice), ("notMoved", true));
            assert_eq!(status.old_store, dir.join(LEGACY_DB_FILE_NAME).display().to_string());
        }
        let marker = rows(&db, "SELECT * FROM bbarit_meta:db_import", serde_json::json!({})).await;
        assert!(marker.is_empty(), "no marker: {marker:?}");
        assert!(dir.join(LEGACY_DB_FILE_NAME).is_dir(), "the old store is left alone");
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The app's own statements (main.rs KV, skills_db.rs, learning_db.rs, prune) on a fresh
    /// 4.x store: every one must succeed (`check`), since the app only maps transport errors.
    #[tokio::test]
    async fn app_statements_work_on_a_fresh_4x_store() {
        let path = temp_store("smoke");
        prepare_db_path(&path).unwrap();
        let db = Surreal::new::<SurrealKv>(&path).await.unwrap();
        db.use_ns("octo").use_db("orchestra").await.unwrap();
        setup_schema(&db).await.unwrap();
        let none = serde_json::json!({});

        // Reads before any module defined its fields: empty, not "table does not exist".
        for table in ["kv_store", "skills_my", "skills_gallery", "learning_session"] {
            assert!(rows(&db, &format!("SELECT * FROM `{table}`"), none.clone())
                .await
                .is_empty());
        }

        // main.rs kv_ensure_schema + kv_set + kv_get + migrate check.
        run(
            &db,
            r#"
            DEFINE TABLE IF NOT EXISTS `kv_store` SCHEMALESS;
            DEFINE FIELD IF NOT EXISTS `key` ON `kv_store` TYPE string;
            DEFINE FIELD IF NOT EXISTS `value` ON `kv_store` TYPE string;
            DEFINE FIELD IF NOT EXISTS updated_at ON `kv_store` TYPE string;
            DEFINE INDEX IF NOT EXISTS idx_kv_key ON `kv_store` FIELDS `key` UNIQUE;
            "#,
            none.clone(),
        )
        .await;
        let kv = serde_json::json!({ "key": "theme", "value": "dark" });
        run(&db, "DELETE `kv_store` WHERE `key` = $key", kv.clone()).await;
        // 4.x no longer turns a datetime into a `TYPE string` field (2.x did): main.rs casts.
        let refused = db
            .query("CREATE `kv_store` CONTENT { `key`: 'x', `value`: 'y', updated_at: time::now() }")
            .await
            .and_then(|r| r.check());
        assert!(refused.is_err());
        run(
            &db,
            "CREATE `kv_store` CONTENT { `key`: $key, `value`: $value, updated_at: <string> time::now() }",
            kv.clone(),
        )
        .await;
        let got = rows(
            &db,
            "SELECT `value` FROM `kv_store` WHERE `key` = $key LIMIT 1",
            kv.clone(),
        )
        .await;
        assert_eq!(got[0]["value"], "dark");
        let c = rows(
            &db,
            "SELECT count() AS c FROM `kv_store` WHERE `key` = $key GROUP ALL",
            kv.clone(),
        )
        .await;
        assert_eq!(c[0]["c"], 1);

        // skills_db.rs
        run(
            &db,
            r#"
            DEFINE TABLE IF NOT EXISTS skills_my SCHEMALESS;
            DEFINE FIELD IF NOT EXISTS skill_id ON skills_my TYPE string;
            DEFINE FIELD IF NOT EXISTS payload ON skills_my TYPE object;
            DEFINE INDEX IF NOT EXISTS idx_skills_my_skill_id ON skills_my FIELDS skill_id UNIQUE;
            "#,
            none.clone(),
        )
        .await;
        let skill = serde_json::json!({
            "skill_id": "s1",
            "payload": { "id": "s1", "sourcePack": "starter", "tags": ["a"] }
        });
        run(
            &db,
            "CREATE skills_my CONTENT { skill_id: $skill_id, payload: $payload, updated_at: time::now() }",
            skill.clone(),
        )
        .await;
        let mine = rows(&db, "SELECT payload FROM skills_my", none.clone()).await;
        assert_eq!(mine[0]["payload"]["tags"], serde_json::json!(["a"]));
        let c = rows(
            &db,
            "SELECT count() AS c FROM skills_gallery WHERE payload.sourcePack = $pack_name GROUP ALL",
            serde_json::json!({ "pack_name": "starter" }),
        )
        .await;
        assert!(c.is_empty() || c[0]["c"] == 0);

        // learning_db.rs: ORDER BY a field outside the projection, LIMIT from a variable.
        run(
            &db,
            r#"
            DEFINE TABLE IF NOT EXISTS learning_session SCHEMALESS;
            DEFINE FIELD IF NOT EXISTS session_id ON learning_session TYPE string;
            DEFINE FIELD IF NOT EXISTS created_at ON learning_session TYPE number;
            "#,
            none.clone(),
        )
        .await;
        for (i, wd) in [(1, "/w"), (2, "/w"), (3, "/other")] {
            run(
                &db,
                "CREATE learning_session CONTENT { session_id: $id, payload: { n: $n }, work_dir: $wd, created_at: $n }",
                serde_json::json!({ "id": format!("s{i}"), "n": i, "wd": wd }),
            )
            .await;
        }
        let recent = rows(
            &db,
            "SELECT payload FROM learning_session WHERE work_dir = $work_dir ORDER BY created_at DESC LIMIT $limit",
            serde_json::json!({ "work_dir": "/w", "limit": 5 }),
        )
        .await;
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0]["payload"]["n"], 2);

        // prune_by_importance statements on present and empty tables.
        prune_statements_run(&db).await;

        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    async fn prune_statements_run(db: &Surreal<Db>) {
        for table in ["skills_gallery", "skills_pack", "convoy", "squid", "mail", "hook", "tracked_task"] {
            run(db, &format!("DELETE `{table}`;"), serde_json::json!({})).await;
        }
        for table in ["learning_trajectory", "learning_session", "scrum_history"] {
            run(
                db,
                &format!("DELETE `{table}` WHERE created_at < 0;"),
                serde_json::json!({}),
            )
            .await;
        }
    }

    /// A 1.1.72-shaped export (ids as 2.7 record-id text, NONE as null). Placeholders only.
    fn write_export(old_store: &Path, final_flag: Option<bool>) {
        let mut dump = serde_json::json!({
            "format": 1,
            "surrealdb": "2.7",
            "exportedAt": "2026-12-01T00:00:00Z",
            "tables": {
                "kv_store": [
                    { "id": "kv_store:a1", "key": "octo-terminal-projects",
                      "value": "[{\"id\":\"p1\"}]", "updated_at": "2026-12-01T00:00:00Z" },
                    { "id": "kv_store:a2", "key": "theme", "value": "dark", "updated_at": "x" }
                ],
                "skills_my": [
                    { "id": "skills_my:`s-1`", "skill_id": "s-1", "payload": { "name": "S" } }
                ],
                "skills_pack": [
                    { "id": "skills_pack:p", "packName": "starter", "packVersion": "1",
                      "sourceUrl": null, "checksumSha256": null, "installedSkillCount": 1,
                      "installedAt": "x" }
                ],
                "learning_memory": [
                    { "id": "learning_memory:m1", "memory_id": "m1", "work_dir": "/w",
                      "content": "c", "source": "user", "pinned": true,
                      "created_at": 1, "updated_at": 2 }
                ],
                "learning_skill": [
                    { "id": "learning_skill:k1", "skill_id": "k1", "work_dir": "/w", "name": "n",
                      "description": "d", "command": "c", "cli_type": "claude",
                      "category": "x", "source_thread": null, "created_at": 1, "updated_at": 1 }
                ],
                "scrum_history": [
                    { "id": "scrum_history:h1", "project_id": "p1", "project_name": "P",
                      "sprint_goal": "g", "mode": "m", "created_at": "2026-11-30T00:00:00Z",
                      "plan_json": null, "run_log": "log" }
                ],
                "scrum_state": [
                    { "id": "scrum_state:x1", "project_id": "p1", "state_json": "{}",
                      "updated_at": "2026-11-30T00:00:00Z" }
                ],
                "session": [
                    { "id": "session:s1", "convoy_id": null, "phase": "idle",
                      "squid_setups": "[]", "started_at": "x" }
                ]
            }
        });
        if let Some(f) = final_flag {
            dump["final"] = serde_json::json!(f);
        }
        let dir = crate::db_import::export_dir_for(old_store);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(crate::db_import::JSON_FILE),
            serde_json::to_vec(&dump).unwrap(),
        )
        .unwrap();
        // A completed 1.1.73 final export also leaves the sidecar naming its exportedAt.
        if final_flag == Some(true) {
            std::fs::write(
                dir.join(crate::db_import::FINAL_MARKER_FILE),
                "2026-12-01T00:00:00Z",
            )
            .unwrap();
        }
    }

    async fn checked(db: &Surreal<Db>, sql: &str) {
        db.query(sql)
            .await
            .and_then(|r| r.check())
            .unwrap_or_else(|e| panic!("schema over imported data failed: {e}"));
    }

    /// The real start order: open, setup_schema, import (finish_init), then the modules'
    /// own schemas (main.rs KV, skills_db, learning_db) over the imported rows, then the
    /// app's statements, then a second start that runs setup_schema over imported data.
    #[tokio::test]
    async fn init_path_imports_then_app_schemas_hold_over_imported_rows() {
        let path = temp_store("init");
        let old_store = old_store_path(&path);
        std::fs::create_dir_all(&old_store).unwrap();
        std::fs::write(old_store.join("CURRENT"), b"MANIFEST-000001\n").unwrap();
        write_export(&old_store, None);

        let opened = open_db_at_path(&path).await.unwrap();
        assert!(opened.corrupt_backup.is_none());
        let db = opened.db;
        let status = finish_init(&db, &path, &[], None).await.unwrap();
        assert_eq!(status.kind, "imported");
        assert_eq!((status.rows, status.inserted), (9, 9));
        assert!(!status.final_export);
        assert_eq!(status.final_flag, None);
        assert!(status.needs_notice, "an unflagged 1.1.72 export may be stale");

        checked(&db, crate::KV_SCHEMA_SQL).await;
        checked(&db, crate::skills_db::SCHEMA_SQL).await;
        checked(&db, crate::learning_db::SCHEMA_SQL).await;
        let none = serde_json::json!({});

        // Unique indexes were built over the imported rows.
        let dup = db
            .query("CREATE `kv_store` CONTENT { `key`: 'theme', `value`: 'x', updated_at: 'y' }")
            .await
            .and_then(|r| r.check());
        assert!(dup.is_err(), "idx_kv_key must cover imported rows");
        let dup = db
            .query("CREATE skills_my CONTENT { skill_id: 's-1', payload: {} }")
            .await
            .and_then(|r| r.check());
        assert!(dup.is_err(), "idx_skills_my_skill_id must cover imported rows");

        // App reads and writes on imported data.
        let got = rows(
            &db,
            "SELECT `value` FROM `kv_store` WHERE `key` = $key LIMIT 1",
            serde_json::json!({ "key": "octo-terminal-projects" }),
        )
        .await;
        assert_eq!(got[0]["value"], r#"[{"id":"p1"}]"#);
        let hist = rows(
            &db,
            "SELECT * FROM scrum_history WHERE project_id = $pid ORDER BY created_at DESC LIMIT 20",
            serde_json::json!({ "pid": "p1" }),
        )
        .await;
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0]["run_log"], "log");
        let _: Option<serde_json::Value> = db
            .create("scrum_history")
            .content(crate::scrum_history_content(
                "p1".into(),
                "P".into(),
                "g2".into(),
                "m".into(),
                now_iso8601(),
                None,
                None,
            ))
            .await
            .unwrap();
        let state = rows(
            &db,
            "SELECT state_json FROM scrum_state WHERE project_id = $pid LIMIT 1",
            serde_json::json!({ "pid": "p1" }),
        )
        .await;
        assert_eq!(state[0]["state_json"], "{}");
        let mem = rows(&db, "SELECT * FROM learning_memory WHERE work_dir = '/w'", none.clone()).await;
        assert_eq!(mem[0]["pinned"], true);
        prune_statements_run(&db).await;
        drop(db);

        // Second start on the same store: setup_schema over imported data, no second import.
        let db = open_db_at_path(&path).await.unwrap().db;
        let status = finish_init(&db, &path, &[], None).await.unwrap();
        assert_eq!(status.kind, "none");
        assert!(!status.needs_notice);
        let c = rows(&db, "SELECT count() AS c FROM scrum_history GROUP ALL", none).await;
        assert_eq!(c[0]["c"], 2);
        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// A corrupt 4.x store is moved aside and recreated; its import marker went with it, so
    /// the backup is imported again. That must reach the UI, even for a final export.
    #[tokio::test]
    async fn corrupt_store_reset_reimports_and_is_reported() {
        let path = temp_store("corrupt");
        let old_store = old_store_path(&path);
        std::fs::create_dir_all(&old_store).unwrap();
        write_export(&old_store, Some(true));

        let db = open_db_at_path(&path).await.unwrap().db;
        let status = finish_init(&db, &path, &[], None).await.unwrap();
        assert_eq!(status.kind, "imported");
        assert!(!status.needs_notice, "a final export imports silently");
        run(&db, "UPDATE kv_store:a2 SET `value` = 'light'", serde_json::json!({})).await;
        drop(db);

        // Damage every manifest file (what a crash mid-write can leave behind).
        let mut stack = vec![path.clone()];
        let mut damaged = 0;
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().map(|x| x == "manifest").unwrap_or(false) {
                    std::fs::write(&p, b"garbage garbage garbage garbage").unwrap();
                    damaged += 1;
                }
            }
        }
        assert!(damaged > 0, "SurrealKV layout changed: no manifest file found");

        let opened = open_db_at_path(&path).await.unwrap();
        let backup = opened.corrupt_backup.clone().expect("corrupt reset");
        assert!(backup.exists(), "the damaged store is kept");
        let status = finish_init(&opened.db, &path, &[], opened.corrupt_backup.clone())
            .await
            .unwrap();
        assert_eq!(status.kind, "imported");
        assert_eq!(status.corrupt_backup, Some(backup.display().to_string()));
        assert!(status.needs_notice, "a reset + re-import is never silent");
        // The re-import brings back the backup's value, not the later change.
        let theme = rows(&opened.db, "SELECT `value` FROM kv_store:a2", serde_json::json!({})).await;
        assert_eq!(theme[0]["value"], "dark");
        drop(opened);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// SurrealDB 4.x refuses `null` for `option<string>` (2.x accepted it): the importer drops
    /// null fields and scrum_history_content leaves None out. `session` has no app writer.
    #[tokio::test]
    async fn option_string_fields_refuse_null_on_4x() {
        let path = temp_store("null");
        prepare_db_path(&path).unwrap();
        let db = Surreal::new::<SurrealKv>(&path).await.unwrap();
        db.use_ns("octo").use_db("orchestra").await.unwrap();
        setup_schema(&db).await.unwrap();

        let with_null: Result<Option<serde_json::Value>, _> = db
            .create("scrum_history")
            .content(serde_json::json!({
                "project_id": "p", "project_name": "P", "sprint_goal": "g", "mode": "m",
                "created_at": "x", "plan_json": null, "run_log": null
            }))
            .await;
        assert!(with_null.is_err(), "4.x accepted null; the None-omission can go");
        let refused = db
            .query("CREATE session CONTENT { convoy_id: NULL, phase: 'p', squid_setups: '[]', started_at: 'x' }")
            .await
            .and_then(|r| r.check());
        assert!(refused.is_err());

        for (plan, log) in [(None, None), (Some("{}".to_string()), Some("l".to_string()))] {
            let _: Option<serde_json::Value> = db
                .create("scrum_history")
                .content(crate::scrum_history_content(
                    "p".into(),
                    "P".into(),
                    "g".into(),
                    "m".into(),
                    now_iso8601(),
                    plan,
                    log,
                ))
                .await
                .unwrap();
        }
        run(
            &db,
            "CREATE session CONTENT { phase: 'p', squid_setups: '[]', started_at: 'x' }",
            serde_json::json!({}),
        )
        .await;
        let hist = rows(&db, "SELECT plan_json FROM scrum_history ORDER BY plan_json", serde_json::json!({})).await;
        assert_eq!(hist.len(), 2);
        drop(db);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn import_status_needs_a_notice_only_when_the_user_should_know() {
        use crate::db_import::{ImportOutcome, ImportReport};
        let old = Path::new("/x/bbarit.db");
        let report = |final_export: bool, final_flag: Option<bool>| ImportReport {
            source: PathBuf::from("/x/bbarit.db.export/bbarit-dump.json"),
            rows: 3,
            inserted: 2,
            replaced: 1,
            replaced_file: Some(PathBuf::from("/x/bbarit.v4.db.replaced-1.json")),
            tables: 1,
            final_export,
            final_flag,
            exported_at: "2026-12-01T00:00:00Z".into(),
            old_store_modified_at: None,
            old_store_newer: None,
            refused_newer: None,
        };
        let s = |o: Result<ImportOutcome, String>, reset: Option<&Path>| {
            import_status_from(&o, old, reset)
        };
        assert!(!s(Ok(ImportOutcome::AlreadyDone), None).needs_notice);
        assert!(!s(Ok(ImportOutcome::FreshInstall), None).needs_notice);
        let mut final_clean = report(true, Some(true));
        final_clean.replaced = 0;
        final_clean.replaced_file = None;
        assert!(!s(Ok(ImportOutcome::Imported(final_clean)), None).needs_notice);
        // A final backup that replaced rows already in the new store is told.
        let final_replaced = s(Ok(ImportOutcome::Imported(report(true, Some(true)))), None);
        assert!(final_replaced.needs_notice);
        assert_eq!(final_replaced.replaced, 1);
        // JSON says final but no matching sidecar: stale.
        assert!(s(Ok(ImportOutcome::Imported(report(false, Some(true)))), None).needs_notice);
        let stale = s(Ok(ImportOutcome::Imported(report(false, Some(false)))), None);
        assert!(stale.needs_notice);
        assert_eq!((stale.rows, stale.inserted, stale.replaced), (3, 2, 1));
        assert_eq!(
            stale.replaced_file.as_deref(),
            Some("/x/bbarit.v4.db.replaced-1.json")
        );
        assert!(s(Ok(ImportOutcome::Imported(report(false, None))), None).needs_notice);
        // A newer refused dump is always mentioned.
        let mut with_refused = report(true, Some(true));
        with_refused.refused_newer = Some("2026-12-02T00:00:00Z".into());
        let refused = s(Ok(ImportOutcome::Imported(with_refused)), None);
        assert!(refused.needs_notice);
        assert_eq!(refused.refused_newer.as_deref(), Some("2026-12-02T00:00:00Z"));
        let not_moved = s(Ok(ImportOutcome::NotMovedYet), None);
        assert_eq!((not_moved.kind, not_moved.needs_notice), ("notMoved", true));
        let failed = s(Err("boom".into()), None);
        assert_eq!((failed.kind, failed.error.as_deref()), ("failed", Some("boom")));
        let reset = s(Ok(ImportOutcome::FreshInstall), Some(Path::new("/x/b.corrupt-1.bak")));
        assert!(reset.needs_notice);
        let json = serde_json::to_value(&stale).unwrap();
        assert_eq!(json["finalExport"], false);
        assert_eq!(json["needsNotice"], true);
    }
}
