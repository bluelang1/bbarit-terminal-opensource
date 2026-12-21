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
// 예전 orchestra.db → bbarit.db 이름 이관은 RocksDB 디렉토리를 옮기는 일이라 제거했다.
const DB_FILE_NAME: &str = "bbarit.v4.db";
const OLD_DB_FILE_NAME: &str = "bbarit.db";
const LEGACY_DB_FILE_NAME: &str = "orchestra.db";

/// The 2.x store next to a 4.x store path (`.../bbarit.v4.db` -> `.../bbarit.db`).
fn old_store_path(db_path: &Path) -> PathBuf {
    db_path.with_file_name(OLD_DB_FILE_NAME)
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
// 2) legacy(orchestra.db)는 같은 폴더의 현 DB가 방금 정상 오픈됐고, 30일 이상
//    미변경 + 100MB 초과일 때만 삭제. (구버전 설치본이 아직 live로 쓰는
//    orchestra.db는 mtime이 최신이라 절대 걸리지 않는다.)
// 3) RocksDB 진단 로그(LOG.old.*)는 최신 2개만 유지.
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

    // 2) 오래되고 큰 legacy DB 삭제 (현 DB가 정상 오픈된 폴더에 한정)
    const LEGACY_SIZE_MIN: u64 = 100 * 1024 * 1024;
    const LEGACY_AGE_MIN: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 3600);
    if let Some(parent) = db_path.parent() {
        let legacy = parent.join(LEGACY_DB_FILE_NAME);
        if legacy.exists() && legacy != db_path {
            let old_enough = std::fs::metadata(&legacy)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .map(|age| age > LEGACY_AGE_MIN)
                .unwrap_or(false);
            let size = dir_size_bytes(&legacy);
            if old_enough && size > LEGACY_SIZE_MIN {
                safe_eprintln!(
                    "[db] deleting stale legacy DB ({:.0}MB, 30d+ untouched): {}",
                    size as f64 / 1e6,
                    legacy.display()
                );
                let _ = std::fs::remove_dir_all(&legacy);
                let _ = std::fs::remove_file(&legacy);
            }
        }
    }

    // 3) RocksDB LOG.old.* 최신 2개만 유지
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

async fn open_db_at_path(db_path: &Path) -> Result<Surreal<Db>, String> {
    prepare_db_path(db_path)?;

    match Surreal::new::<SurrealKv>(db_path).await {
        Ok(db) => Ok(db),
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
                            return Ok(db);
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
                // fresh. NOTE: this is a silent full reset from the user's point of view
                // (localStorage was emptied by the KV migration long ago, so nothing
                // re-migrates); the timestamped backup is the only surviving copy.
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
    let mut db_opt: Option<Surreal<Db>> = None;

    for db_path in &candidates {
        match open_db_at_path(db_path).await {
            Ok(db) => {
                opened_at = Some(db_path.clone());
                db_opt = Some(db);
                break;
            }
            Err(e) => {
                safe_eprintln!("[db] DB open failed at {}: {}", db_path.display(), e);
                last_err = Some(format!("{}: {}", db_path.display(), e));
            }
        }
    }

    let db = db_opt.ok_or_else(|| {
        last_err
            .unwrap_or_else(|| "SurrealDB init failed: no candidate DB path succeeded".to_string())
    })?;

    db.use_ns("octo")
        .use_db("orchestra")
        .await
        .map_err(|e| format!("SurrealDB namespace setup failed: {e}"))?;

    // Define schema
    setup_schema(&db).await?;

    // One-time import of the 1.1.72 backup of the 2.x store (db_import.rs). It runs before
    // DB.set below, so no DB user (get_db / wait_db / lazy init_db) can read or write the
    // store until the import has finished: nothing can save defaults first. A failed import
    // leaves no marker and is retried on the next start; the app still opens.
    if let Some(path) = opened_at.as_ref() {
        import_old_store(&db, &old_store_path(path)).await;
    }

    let arc = Arc::new(db);
    let _ = DB.set(arc.clone());

    if let Some(path) = opened_at {
        safe_eprintln!("[db] SurrealDB initialized at {}", path.display());
        // D11: 파일 수준 하우스키핑(백업 총량 캡·legacy 청소·로그 정리) — 별도 스레드.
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

async fn import_old_store(db: &Surreal<Db>, old_store: &Path) {
    use crate::db_import::{export_dir_for, import_once, ImportOutcome};
    let started = std::time::Instant::now();
    match import_once(db, old_store).await {
        Ok(ImportOutcome::AlreadyDone) => {}
        Ok(ImportOutcome::Imported {
            source,
            rows,
            tables,
        }) => safe_eprintln!(
            "[db-import] moved {rows} rows from {tables} tables out of {} in {} ms; {} left untouched",
            source.display(),
            started.elapsed().as_millis(),
            old_store.display()
        ),
        Ok(ImportOutcome::NoBackup {
            old_store_exists: true,
        }) => safe_eprintln!(
            "[db-import] no backup at {}: starting with an empty store. The old store {} was \
             not migrated and is left untouched.",
            export_dir_for(old_store).display(),
            old_store.display()
        ),
        Ok(ImportOutcome::NoBackup {
            old_store_exists: false,
        }) => safe_eprintln!("[db-import] new store, nothing to import"),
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

async fn setup_schema(db: &Surreal<Db>) -> Result<(), String> {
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
}
