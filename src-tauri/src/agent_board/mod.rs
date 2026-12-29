//! Agent team board: a shared, pull-only board per relay team — notes (`agent board
//! post|read|teams|clear`) and tasks (`agent task …`: add, claim, block, done, review,
//! retry, dependencies, history). A team is the root tab of a relay chain plus all its
//! descendants; the team id is the root tab id (resolved by the frontend,
//! src/terminal/agentBoard.ts, which also decides who the caller is and whether it is the
//! team's root tab). Nothing here ever types into a tab.
//!
//! Layout (everything but `admin` and the sync worker lives in the board-store crate,
//! src-tauri/crates/board-store, re-exported here under the same module names):
//! - `model`: limits, text cleaning, request types, actors and the task state machine
//!   (engine independent); `common`: the task row, its JSON and the input checks both
//!   engines share;
//! - `store`: `BoardStore`, the one async interface every operation goes through;
//! - `sqlite`: the SQLite engine (all SQL for it), file `~/.config/octo/agent-board[.dev].db`;
//! - `pg`: the PostgreSQL engine (all SQL for it), tables in a configured schema;
//! - `config`: usage type (`agents.board.mode`), connection settings, password file,
//!   redaction; `copy`: "Copy data" between the engines; `admin`: the Settings commands;
//! - `remote` / `server_login` (app side): the `server` mode, where every command goes to a
//!   board server over HTTPS (no store here), and its sign-in.
//!
//! This file holds the board's Tauri commands (no SQL here), the store selection (re-read
//! from config.json, the environment and the password file on every command, so a change in
//! Settings takes effect for the next command) and the per-process facts every write records:
//! this machine's host name and this app instance's id (random per start; leases and
//! auto-release are scoped by it).
//! Design: docs/superpowers/specs/2026-11-16-agent-team-board-v2-design.md

pub mod admin;
pub use board_store::{config, model, pg, sqlite, store};
pub mod remote;
pub mod runner;
pub mod server_login;
pub mod stream;
pub mod sync;

pub use model::*;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
pub use store::BoardStore;

pub use config::DB_FILE;

/// `~/.config/octo` (directory of `config_file_path()`).
fn config_dir() -> Result<PathBuf, String> {
    let config = crate::config_file_path().map_err(unavailable)?;
    Ok(config.parent().ok_or_else(|| unavailable("no config directory"))?.to_path_buf())
}

/// `~/.config/octo/agent-board[.dev].db`.
fn db_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join(DB_FILE))
}

/// `~/.config/octo/agent-board[.dev].secret` (the PostgreSQL password, 0600).
fn secret_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join(config::SECRET_FILE))
}

/// This app instance: random per start, kept in memory only.
pub fn instance_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| format!("i{}-{:08x}", now_ms(), rand::random::<u32>()))
}

/// This machine's stable host id (`*_host`, `origin_host`, `home_host`): `BBARIT_BOARD_HOST`
/// when set, else the machine name from Settings (`agents.board.hostName`, stage 3b), else the
/// host name (model::host_id). The setting is re-read at most every 2 s.
pub fn board_host() -> String {
    if let Some(env) = env_host() {
        return host_id(Some(&env), &raw_host_name_cached());
    }
    static CACHE: Mutex<Option<(std::time::Instant, Option<String>)>> = Mutex::new(None);
    let setting = {
        let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref() {
            Some((at, v)) if at.elapsed() < std::time::Duration::from_secs(2) => v.clone(),
            _ => {
                let v = setting_host();
                *guard = Some((std::time::Instant::now(), v.clone()));
                v
            }
        }
    };
    host_id(setting.as_deref(), &raw_host_name_cached())
}

/// `agents.enabled` (Settings → "Agent team in tabs", src/terminal/agentTeamSwitch.ts): only an
/// explicit `false` is off; missing or any other value is on (old config files).
pub fn agents_enabled_in(cfg: Option<&Value>) -> bool {
    cfg.and_then(|c| c.get("agents")).and_then(|a| a.get("enabled")).and_then(Value::as_bool) != Some(false)
}

/// `agents.enabled` from config.json, re-read on every call (the switch takes effect at once).
pub fn agents_enabled() -> bool {
    agents_enabled_in(crate::read_octo_config_json().as_ref())
}

/// Default `agents.leadPhrase` (Settings → "Lead agent phrase", src/terminal/agentTeamSwitch.ts).
pub const DEFAULT_LEAD_PHRASE: &str = "리드 에이전트로 진행해줘";
/// Always accepted next to the configured phrase (English default).
pub const ENGLISH_LEAD_PHRASE: &str = "proceed as the lead agent";

/// Trim and collapse whitespace; `None` unless one line of 2–60 characters without control or
/// format characters (the same rule as `normalizeLeadPhrase` in agentTeamSwitch.ts).
pub fn normalize_lead_phrase(raw: &str) -> Option<String> {
    if raw.chars().any(|c| c.is_control() || is_format_char(c)) {
        return None;
    }
    let v = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    (2..=60).contains(&v.chars().count()).then_some(v)
}

/// `agents.leadPhrase`, or the default when missing or invalid.
pub fn lead_phrase_in(cfg: Option<&Value>) -> String {
    cfg.and_then(|c| c.get("agents"))
        .and_then(|a| a.get("leadPhrase"))
        .and_then(Value::as_str)
        .and_then(normalize_lead_phrase)
        .unwrap_or_else(|| DEFAULT_LEAD_PHRASE.to_string())
}

/// What `GET /api/agent-lead` answers for the UserPromptSubmit hook: nothing while the agent
/// team is off, else the configured and the English phrase, one per line, in the form the hook
/// compares against the raw JSON prompt: whitespace collapsed, ASCII lower-cased, `\` and `"`
/// JSON-escaped.
pub fn lead_hook_phrases(cfg: Option<&Value>) -> Vec<String> {
    if !agents_enabled_in(cfg) {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for p in [lead_phrase_in(cfg), ENGLISH_LEAD_PHRASE.to_string()] {
        let v = p.to_ascii_lowercase().replace('\\', "\\\\").replace('"', "\\\"");
        if !out.contains(&v) {
            out.push(v);
        }
    }
    out
}

/// `agents.board.hostName` from config.json, when set.
fn setting_host() -> Option<String> {
    let cfg = crate::read_octo_config_json()?;
    let v = cfg.get("agents")?.get("board")?.get("hostName")?.as_str()?.trim().to_string();
    (!v.is_empty()).then_some(v)
}

/// The name this machine would have without an override or setting.
pub fn system_host() -> String {
    host_id(None, &raw_host_name_cached())
}

/// Where the machine name comes from: env | setting | system.
pub fn host_source() -> &'static str {
    if env_host().is_some() {
        "env"
    } else if setting_host().is_some() {
        "setting"
    } else {
        "system"
    }
}

fn raw_host_name_cached() -> String {
    static RAW: OnceLock<String> = OnceLock::new();
    RAW.get_or_init(raw_host_name).clone()
}

/// This app's version, recorded by the stores (`created_by_app_version`, the server's `hosts`).
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The local board file at `path` as this app opens it: a migration or an import names this
/// machine with `board_host` (Settings name included). Every app-side SQLite store comes from here.
pub fn local_store(path: PathBuf) -> sqlite::SqliteStore {
    sqlite::SqliteStore::new(path, Arc::new(board_host), APP_VERSION)
}

/// A PostgreSQL store on `target` as this app uses it. Every app-side PostgreSQL store comes from here.
pub fn pg_store(target: config::PgTarget) -> pg::PgStore {
    pg::PgStore::new(target, APP_VERSION)
}

fn ctx() -> Ctx {
    Ctx { now: now_ms(), host: Some(board_host()), instance: instance_id().to_string() }
}

/// What config.json (`agents.board`), the environment and the password file say right now.
pub struct Selection {
    pub mode: config::ModeChoice,
    pub settings: config::PgSettings,
    pub env_url: Option<String>,
    pub password: Option<config::Secret>,
    /// `agents.board.server.url` (checked where it is used, remote.rs).
    pub server_url: String,
}

pub fn read_selection() -> Selection {
    let cfg = crate::read_octo_config_json();
    let board = cfg.as_ref().and_then(|c| c.get("agents")).and_then(|a| a.get("board"));
    Selection {
        mode: config::parse_mode(board),
        settings: config::PgSettings::from_board(board),
        env_url: crate::get_env_value(config::URL_ENV).map(|v| v.trim().to_string()).filter(|v| !v.is_empty()),
        password: secret_path().ok().and_then(|p| config::read_secret(&p)),
        server_url: config::server_url_from_board(board),
    }
}

impl Selection {
    /// The engine commands use: PostgreSQL only in `postgres` mode (`sync` reads and writes the
    /// local file; the sync worker exchanges it with the server, sync.rs).
    pub fn uses_postgres(&self) -> bool {
        self.mode.mode == config::BoardMode::Postgres
    }

    pub fn pg_target(&self) -> Result<config::PgTarget, String> {
        config::pg_target(&self.settings, self.env_url.as_deref(), self.password.as_ref())
    }

    /// Identifies the store this selection needs (never shown; secrets only as a hash).
    fn key(&self) -> Result<String, String> {
        if !self.uses_postgres() {
            return Ok(format!("sqlite:{}", db_path()?.display()));
        }
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        (&self.env_url, self.password.as_ref().map(|p| (&p.password, &p.label))).hash(&mut h);
        Ok(format!("pg:{}:{:x}", serde_json::to_string(&self.settings).unwrap_or_default(), h.finish()))
    }
}

/// The selected store, created on first use and replaced when the selection changes (the
/// SQLite file is opened lazily; the PostgreSQL pool connects on first use). When PostgreSQL
/// is selected but not configured, board commands fail with "team board unavailable: …";
/// there is never a silent fallback to SQLite.
pub fn current_store() -> Result<Arc<BoardStore>, String> {
    static STORE: Mutex<Option<(String, Arc<BoardStore>)>> = Mutex::new(None);
    let sel = read_selection();
    let key = sel.key()?;
    let mut guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((k, s)) = guard.as_ref() {
        if *k == key {
            return Ok(s.clone());
        }
    }
    let store = if sel.uses_postgres() {
        Arc::new(BoardStore::Pg(pg_store(sel.pg_target().map_err(unavailable)?)))
    } else {
        Arc::new(BoardStore::Sqlite(local_store(db_path()?)))
    };
    *guard = Some((key, store.clone()));
    Ok(store)
}

/// The last "team board unavailable" error a board command returned (Settings status line).
static LAST_ERROR: Mutex<Option<(i64, String)>> = Mutex::new(None);

pub fn last_error() -> Option<(i64, String)> {
    LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn track<T>(r: Result<T, String>) -> Result<T, String> {
    if let Err(e) = &r {
        if e.starts_with("team board unavailable") {
            *LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = Some((now_ms(), e.clone()));
        }
    }
    r
}

/// App start: drop teams idle for 30 days — on the local SQLite file only (a shared
/// PostgreSQL board is cleaned only from Settings). Never creates the database.
pub fn prune_on_start() {
    if remote::server_mode() {
        // Claims kept from the last run: the lease worker renews or hands them back.
        if let Ok(Some(r)) = remote::active() {
            if !r.book.entries(&r.session.server).is_empty() {
                note_holding();
            }
        }
        return;
    }
    if read_selection().uses_postgres() {
        return;
    }
    let Ok(path) = db_path() else { return };
    if !path.exists() {
        return;
    }
    if let Ok(store) = current_store() {
        let _ = tauri::async_runtime::block_on(store.prune_stale(now_ms(), STALE_AFTER_MS));
    }
}

// ── Commands (notes) ─────────────────────────────────────────────────────

#[tauri::command]
pub async fn agent_board_post(team: String, post: PostInput) -> Result<Value, String> {
    if let Some(r) = track(remote::active())? {
        return track(r.post(team.trim(), &post).await);
    }
    let sync_mode = read_selection().mode.mode == config::BoardMode::Sync;
    let res = track(
        async {
            let store = current_store()?;
            match &*store {
                // Stage 3c: in sync mode a note for another computer's team is queued for its
                // home (a remote note) instead of refused.
                BoardStore::Sqlite(s) if sync_mode => {
                    let (team, c) = (team.trim().to_string(), ctx());
                    s.run(move |conn, l| sqlite::post_or_queue(conn, l, &team, &post, &c)).await
                }
                _ => store.post(team.trim().to_string(), post, ctx()).await,
            }
        }
        .await,
    )?;
    sync::note_local_write();
    Ok(res)
}

#[tauri::command]
pub async fn agent_board_read(team: String, query: Option<ReadQuery>) -> Result<Value, String> {
    if let Some(r) = track(remote::active())? {
        return track(r.read(team.trim(), &query.unwrap_or_default()).await);
    }
    track(async { current_store()?.read(team.trim().to_string(), query.unwrap_or_default(), Some(board_host().to_string())).await }.await)
}

/// Never creates the SQLite file: with no board file there are no teams (the Team status view
/// and its badges list teams before anything else, and must not leave a file behind).
#[tauri::command]
pub async fn agent_board_teams() -> Result<Vec<Value>, String> {
    if let Some(r) = track(remote::active())? {
        return track(r.teams().await);
    }
    if !read_selection().uses_postgres() && !db_path()?.exists() {
        return Ok(Vec::new());
    }
    track(async { current_store()?.teams().await }.await)
}

#[tauri::command]
pub async fn agent_board_clear(team: String) -> Result<Value, String> {
    remote::refuse_in_server_mode("clearing a team board")?;
    let res = track(async { current_store()?.clear(team.trim().to_string(), ctx()).await }.await)?;
    sync::note_local_write();
    Ok(res)
}

/// This instance id, host name and backend (the App plans leases with them).
#[tauri::command]
pub async fn agent_board_info() -> Result<Value, String> {
    if let Some(r) = track(remote::active())? {
        return Ok(r.info());
    }
    let store = track(current_store())?;
    Ok(json!({
        "instance": instance_id(),
        "host": board_host(),
        "backend": store.backend(),
        "mode": read_selection().mode.mode.as_str(),
        "schemaVersion": store.schema_version(),
    }))
}

// ── Lease worker (runs in the host, not the webview) ────────────────────

/// Set once a claim/unblock/adopt went through this instance; the worker touches the
/// database only while it is set (idle otherwise) and clears it when nothing is held.
static HOLDING: AtomicBool = AtomicBool::new(false);
/// The app is exiting (quit, update handover): the worker stops before PTYs look dead.
static EXITING: AtomicBool = AtomicBool::new(false);
static PTY: OnceLock<Arc<dyn crate::pty_backend::PtyBackend>> = OnceLock::new();
static PTY_READY: OnceLock<Box<dyn Fn() -> bool + Send + Sync>> = OnceLock::new();

pub fn note_holding() {
    HOLDING.store(true, Ordering::SeqCst);
}

/// Called first thing on RunEvent::Exit and on the update relaunch.
pub fn mark_exiting() {
    EXITING.store(true, Ordering::SeqCst);
}

pub fn exiting() -> bool {
    EXITING.load(Ordering::SeqCst)
}

fn pty_ready() -> bool {
    PTY_READY.get().is_some_and(|f| f())
}

fn pty_alive(id: &str) -> bool {
    PTY.get().is_some_and(|p| p.alive(id))
}

/// Relay audit-log lines for tasks the app handed back (`owner`, no caller).
fn audit_released(released: &Value, event: &str, reason: &str) {
    for r in released.get("released").and_then(Value::as_array).into_iter().flatten() {
        crate::agent_relay_log::agent_relay_log_append(json!({
            "ts": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "event": event,
            "team": r.get("team"),
            "task": r.get("seq"),
            "from": r.get("from"),
            "to": "open",
            "owner": r.get("ownerId"),
            "reason": reason,
            "by": "app",
        }));
    }
}

/// One worker tick: renew the leases of this instance's tasks whose owner tab has a live
/// PTY (the PTY backend in this process knows that, also while the webview is reloading,
/// hidden or occluded), release those whose PTY is gone. A failed release keeps the holder
/// listed, so the next tick tries again and never renews it.
async fn lease_worker_tick(lease_ms: i64) -> Result<(), String> {
    if let Some(r) = remote::active()? {
        let exiting = EXITING.load(Ordering::SeqCst);
        let (released, holding) = r.lease_tick(lease_ms, exiting, pty_ready(), &pty_alive).await?;
        audit_released(&json!({ "released": released }), "task_auto_release", "owner tab is gone");
        if !holding {
            HOLDING.store(false, Ordering::SeqCst);
        }
        return Ok(());
    }
    let store = current_store()?;
    let instance = instance_id().to_string();
    let holders = store.lease_holders(instance.clone()).await?;
    if holders.is_empty() {
        HOLDING.store(false, Ordering::SeqCst);
        return Ok(());
    }
    let plan = plan_lease_tick(&holders, EXITING.load(Ordering::SeqCst), pty_ready(), pty_alive);
    if !plan.renew.is_empty() {
        store.lease_tick(instance.clone(), plan.renew, now_ms(), lease_ms).await?;
    }
    let mut failed = None;
    for owner in plan.release {
        if EXITING.load(Ordering::SeqCst) {
            break;
        }
        let reason = "owner tab is gone".to_string();
        match store.release_owner(instance.clone(), owner, now_ms(), Some(board_host().to_string()), reason.clone()).await {
            Ok(v) => audit_released(&v, "task_auto_release", &reason),
            Err(e) => failed = Some(e),
        }
    }
    failed.map_or(Ok(()), Err)
}

/// Start the lease worker (app setup). `ready`: the PTY backend has been chosen. Timing comes
/// from `agents.board` in config.json on every tick. No overlap (one loop), backs off on
/// failure below half the lease, stops when the app exits.
pub fn start_lease_worker(
    pty: Arc<dyn crate::pty_backend::PtyBackend>,
    ready: Box<dyn Fn() -> bool + Send + Sync>,
    timing: fn() -> (i64, i64),
) {
    let _ = PTY.set(pty);
    let _ = PTY_READY.set(ready);
    tauri::async_runtime::spawn(async move {
        let mut failures = 0u32;
        loop {
            let (lease, renew) = timing();
            tokio::time::sleep(std::time::Duration::from_millis(next_tick_delay(renew, lease, failures) as u64)).await;
            if EXITING.load(Ordering::SeqCst) {
                break;
            }
            if !HOLDING.load(Ordering::SeqCst) {
                failures = 0;
                continue;
            }
            match lease_worker_tick(lease).await {
                Ok(()) => failures = 0,
                Err(_) => failures = failures.saturating_add(1),
            }
        }
    });
}

// ── Commands (tasks) ─────────────────────────────────────────────────────

#[tauri::command]
pub async fn agent_task_write(team: String, actor: ActorInput, op: Value) -> Result<Value, String> {
    let parsed: TaskOpInput = serde_json::from_value(op.clone()).map_err(|e| format!("invalid args `op` for command `agent_task_write`: {e}"))?;
    if let Some(r) = track(remote::active())? {
        // The server decides who acts; the tab id and the root/person flags stay here (the lease
        // book's owner tab and the local modes' app-side rules, remote::Remote::precheck).
        let caller = remote::Caller { tab: &actor.id, root: actor.root, human: actor.human };
        let res = track(r.task_write_as(team.trim(), &parsed, &op, caller).await)?;
        if matches!(res["task"]["state"].as_str(), Some("claimed" | "blocked")) {
            note_holding();
        }
        return Ok(res);
    }
    let op = parsed;
    let c = ctx();
    let actor = Actor::from_input(&actor, c.host.as_deref())?;
    let res = track(async { current_store()?.task_write(team.trim().to_string(), op, actor, c).await }.await)?;
    if matches!(res["task"]["state"].as_str(), Some("claimed" | "blocked")) {
        note_holding();
    }
    sync::note_local_write();
    Ok(res)
}

#[tauri::command]
pub async fn agent_task_list(team: String, query: Option<TaskListQuery>) -> Result<Value, String> {
    if let Some(r) = track(remote::active())? {
        return track(r.task_list(team.trim(), &query.unwrap_or_default()).await);
    }
    track(async { current_store()?.task_list(team.trim().to_string(), query.unwrap_or_default(), ctx()).await }.await)
}

#[tauri::command]
pub async fn agent_task_show(team: String, task: i64, history: Option<bool>, stale_ms: Option<i64>) -> Result<Value, String> {
    if let Some(r) = track(remote::active())? {
        return track(r.task_show(team.trim(), task, history.unwrap_or(false), stale_ms).await);
    }
    track(async { current_store()?.task_show(team.trim().to_string(), task, history.unwrap_or(false), stale_ms, ctx()).await }.await)
}

/// Team status view (a person in the app): the newest task events of every task of a team.
/// A viewer command, not an `agent.*` UI command, so `bbarit-ctl` cannot reach it.
#[tauri::command]
pub async fn agent_board_team_events(team: String, query: Option<EventsQuery>) -> Result<Value, String> {
    if let Some(r) = track(remote::active())? {
        return track(r.team_events(team.trim(), &query.unwrap_or_default()).await);
    }
    track(async { current_store()?.team_events(team.trim().to_string(), query.unwrap_or_default(), Some(board_host().to_string())).await }.await)
}

/// A tab closed: hand back what it holds through this instance — only when its PTY is really
/// gone (a still-running PTY is left to the lease worker) and never while the app exits.
#[tauri::command]
pub async fn agent_task_release_owner(owner_id: String, reason: Option<String>) -> Result<Value, String> {
    if !HOLDING.load(Ordering::SeqCst) || EXITING.load(Ordering::SeqCst) || !pty_ready() || pty_alive(&owner_id) {
        return Ok(json!({ "released": [] }));
    }
    let reason = clean_label(reason.as_deref(), 200).unwrap_or_else(|| "owner tab closed".to_string());
    if let Some(r) = track(remote::active())? {
        // The tasks this computer claimed for that tab (the lease book), each with its epoch.
        let res = json!({ "released": track(r.release_tab(&owner_id, &reason).await)? });
        audit_released(&res, "task_auto_release", &reason);
        return Ok(res);
    }
    let res = track(
        async {
            current_store()?
                .release_owner(instance_id().to_string(), owner_id, now_ms(), Some(board_host().to_string()), reason.clone())
                .await
        }
        .await,
    )?;
    audit_released(&res, "task_auto_release", &reason);
    Ok(res)
}

/// Tasks held by tabs on this machine (any instance), for the startup decision. Never
/// creates the database (an app start must not leave a board file behind).
#[tauri::command]
pub async fn agent_task_held_on_host() -> Result<Vec<Value>, String> {
    if remote::server_mode() {
        // Nothing to adopt: the lease book keeps this computer's claims across a restart and
        // the lease worker renews or hands them back by their tab's PTY.
        return Ok(Vec::new());
    }
    if !read_selection().uses_postgres() && !db_path()?.exists() {
        return Ok(Vec::new());
    }
    track(async { current_store()?.held_on_host(board_host().to_string()).await }.await)
}

#[tauri::command]
pub async fn agent_task_lease_apply(adopt: Vec<LeaseItem>, release: Vec<LeaseItem>, lease_ms: Option<i64>) -> Result<Value, String> {
    remote::refuse_in_server_mode("adopting or releasing leases after a restart")?;
    let res = track(
        async {
            current_store()?
        .lease_apply(
            instance_id().to_string(),
            adopt,
            release,
            now_ms(),
            model::lease_ms(lease_ms),
            Some(board_host().to_string()),
        )
        .await
        }
        .await,
    )?;
    if res["adopted"].as_u64().unwrap_or(0) > 0 {
        note_holding();
    }
    audit_released(&res, "task_auto_release", "owner tab did not come back after the app restarted");
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the UserPromptSubmit hook prints for this prompt, with the phrases of the default
    /// settings. More about the hook is tested in src/terminal/claudeLeadHookScript.test.ts.
    #[cfg(unix)]
    fn lead_hook(dir: &std::path::Path, locale: &str, prompt: &str) -> String {
        use std::io::Write as _;
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/resources/claude-hooks/user-prompt-submit.sh");
        let mut hook = std::process::Command::new("/bin/sh")
            .arg(script)
            .env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", dir.display()))
            .env("LC_ALL", locale)
            .env("BBARIT_BRIDGE_PORT", "1")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let input = serde_json::json!({ "hook_event_name": "UserPromptSubmit", "prompt": prompt }).to_string();
        hook.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let out = hook.wait_with_output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap()
    }

    /// `typedLine` in src/share/host/collabText.ts puts the label in front, with the word of the
    /// app's language.
    #[cfg(unix)]
    #[test]
    fn a_guests_request_never_starts_lead_mode() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = std::env::temp_dir().join(format!("bbarit-lead-hook-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let curl = dir.join("curl");
        let phrases = lead_hook_phrases(None);
        std::fs::write(&curl, format!("#!/bin/sh\ncat <<'END'\n{}\nEND\n", phrases.join("\n"))).unwrap();
        std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o755)).unwrap();

        let texts = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../src/i18n/share.ts")).unwrap();
        let words: Vec<_> = texts
            .lines()
            .filter_map(|line| line.trim().strip_prefix("'share.host.guestWord': '")?.strip_suffix("',"))
            .collect();
        assert!(words.contains(&"guest") && words.contains(&"손님"), "{words:?}");
        for locale in ["C", "en_US.UTF-8"] {
            for phrase in &phrases {
                for word in &words {
                    for label in [format!("[{word} Minsu]"), format!("[{word} 민수]"), format!("[{word}]")] {
                        let line = format!("{label} fix it, {phrase} [/{word}]");
                        assert_eq!(lead_hook(&dir, locale, &line), "", "{locale}: {line}");
                    }
                }
                // The host's own words, also about guests.
                for line in [
                    format!("fix it, {phrase}"),
                    format!("answer [guest Minsu], {phrase}"),
                    format!("[guests] {phrase}"),
                    format!("[todo] {phrase}"),
                ] {
                    assert!(lead_hook(&dir, locale, &line).contains("lead mode"), "{locale}: {line}");
                }
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A board file from before stage 3b migrates through `local_store`, so its teams' home is
    /// this app's machine name (here the `BBARIT_BOARD_HOST` override; the Settings name takes
    /// the same path through `board_host`), not the bare host name.
    #[test]
    fn local_store_migrates_an_old_file_with_the_configured_name() {
        let dir = std::env::temp_dir().join(format!("bbarit-local-store-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DB_FILE);
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE posts (id INTEGER PRIMARY KEY, team TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL,
                   author_id TEXT, author_name TEXT, author_cli TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(team, seq));
                 CREATE TABLE teams (team TEXT PRIMARY KEY NOT NULL, name TEXT, last_seq INTEGER NOT NULL DEFAULT 0, updated_ts INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE cursors (team TEXT NOT NULL, tab_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(team, tab_id));
                 INSERT INTO posts(team, seq, ts, author_id, kind, text) VALUES ('r1', 1, 100, 't1', 'note', 'first');
                 INSERT INTO teams(team, name, last_seq, updated_ts) VALUES ('r1', 'lead', 1, 100);
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        // Only this test reads BBARIT_BOARD_HOST in the app's test binary.
        let before = std::env::var_os("BBARIT_BOARD_HOST");
        std::env::set_var("BBARIT_BOARD_HOST", "configured-mac");
        let store = local_store(path.clone());
        let homes = tauri::async_runtime::block_on(store.run(|c, _| {
            let mut stmt = c.prepare("SELECT home_host FROM teams").map_err(|e| e.to_string())?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        }));
        match before {
            Some(v) => std::env::set_var("BBARIT_BOARD_HOST", v),
            None => std::env::remove_var("BBARIT_BOARD_HOST"),
        }
        let version: String = rusqlite::Connection::open(&path)
            .unwrap()
            .query_row("SELECT value FROM board_meta WHERE key = 'created_by_app_version'", [], |r| r.get(0))
            .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(homes.unwrap(), vec!["configured-mac".to_string()]);
        assert_eq!(version, APP_VERSION);
    }
}
