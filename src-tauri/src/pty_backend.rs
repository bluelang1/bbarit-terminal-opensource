//! Who owns the tab PTYs (docs/PTY_HOLDER_DAEMON.md 3.4).
//!
//! Phase 1 is a pure refactor: the Tauri PTY commands in main.rs forward to a
//! `PtyBackend`, and `InProcessBackend` is the code that used to live inline in
//! main.rs (same channel capacity, buffer cap, truncation marker and UTF-8
//! reassembly). A later `HolderBackend` can take its place without touching the
//! command names, arguments or error strings the frontend relies on.
//!
//! `build_shell_command` is the shell/env half of the old `create_shell`, with
//! everything AppHandle-bound or non-deterministic injected via `ShellEnvDeps`,
//! so the resulting argv/cwd/env can be snapshot-tested.

use crate::pty_modes::{ModeTracker, Modes};
#[cfg(unix)]
use portable_pty::MasterPty;
use portable_pty::{native_pty_system, CommandBuilder, PtyPair, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use tokio::sync::broadcast;

// Prevent unbounded memory growth when the frontend can't keep up with PTY output.
// 1024 queued chunks is enough for bursty CLIs while keeping multi-harness memory bounded.
const PTY_OUTPUT_QUEUE_CAPACITY: usize = 1024;
// Limit how much we return per read to avoid huge allocations and renderer stalls
// on bursty long-running output.
const PTY_READ_MAX_BYTES: usize = 64 * 1024;
// Events a watcher may fall behind before it is reported as lagging (same depth as the
// frontend's queue). Only a lagging watcher makes the channel hold on to output.
const WATCH_CAPACITY: usize = PTY_OUTPUT_QUEUE_CAPACITY;

pub(crate) const PTY_NOT_FOUND: &str = "PTY not found";
pub(crate) const PTY_DISCONNECTED: &str = "PTY disconnected";
/// `create_shell` for an id whose program is still running in the PTY holder (the
/// frontend missed the recovery list): it must attach to it, not replace it.
pub(crate) const PTY_ALIVE_IN_HOLDER: &str = "PTY alive in holder";

/// A fully built command plus the PTY it should run in.
pub struct SpawnRequest {
    pub terminal_id: String,
    pub cmd: CommandBuilder,
    pub rows: u16,
    pub cols: u16,
    /// `BBARIT_TERM_SCOPE` value already planted in `cmd`; swept on close.
    pub scope_token: String,
    /// The caller means to end a still-running terminal under this id. Without it the
    /// holder backend refuses a live id (`PTY_ALIVE_IN_HOLDER`); in-process ignores it.
    pub replace: bool,
}

/// One live terminal as seen by app-wide sweeps (exit, window close).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalInfo {
    // Read by the phase-2b reattach path; unused by today's callers.
    #[allow(dead_code)]
    pub id: String,
    pub pid: Option<u32>,
    pub scope_token: String,
}

/// What a watcher receives after its snapshot, in the order it happened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchEvent {
    /// Decoded output, cut exactly like the chunks the frontend's queue gets (never inside
    /// a UTF-8 character).
    Output(Arc<str>),
    /// The terminal is being resized to (cols, rows). What the program draws for the new
    /// size always comes after this; output it had already written for the old size may too.
    Size(u16, u16),
    /// The program ended, or the terminal was closed or restarted under the same id.
    /// Always the last event.
    Exited,
    /// The app lost the PTY holder that runs this terminal, or let go of it (quitting). The
    /// program may still be running there; this app no longer hears from it. Always the last
    /// event.
    Lost,
}

/// A second reader of one terminal, next to the frontend (`PtyBackend::watch`).
///
/// `snapshot` plus every `Output` on `rx` is one unbroken piece of the output: no gap, no
/// repeat. To show it on a fresh terminal, in this order: set the
/// size, switch on `modes_at_start`, write `snapshot`, write the events (nothing else in
/// between: the snapshot can end inside an escape sequence).
///
/// The producer never waits for a watcher. `RecvError::Lagged` (fell `WATCH_CAPACITY`
/// events behind) and `RecvError::Closed` without a preceding `Exited` or `Lost` (output
/// was lost on the way to the app) both mean the same: throw the screen away and call
/// `watch` again.
#[derive(Debug)]
pub struct OutputWatch {
    /// The replay buffer (`PtyBackend::tail`), or the part of it after the last place where
    /// output is missing. Trimmed at a character, not at a sequence: like `tail` it can start
    /// inside an escape sequence, whose second half then shows up as text. If that sequence
    /// switched a mode, `modes_at_start` does not have it (until a later trim drops the rest).
    pub snapshot: String,
    /// Modes on BEFORE the first byte of `snapshot`, set by output that was trimmed off its
    /// front (none while nothing was trimmed). Not the current modes: `snapshot` still
    /// contains every later change.
    pub modes_at_start: Modes,
    pub cols: u16,
    pub rows: u16,
    pub rx: broadcast::Receiver<WatchEvent>,
}

/// Every operation the PTY Tauri commands need. Error strings are part of the
/// frontend contract ("PTY not found", "PTY disconnected").
pub trait PtyBackend: Send + Sync {
    fn spawn(&self, req: SpawnRequest) -> Result<(), String>;
    /// Non-blocking pull: Ok(None) when nothing is queued, Err("PTY disconnected")
    /// once the reader is gone and the queue is drained.
    fn read(&self, id: &str) -> Result<Option<String>, String>;
    fn write(&self, id: &str, data: &str) -> Result<(), String>;
    fn resize(&self, id: &str, rows: u16, cols: u16) -> Result<(), String>;
    /// Forget the terminal and reap its process tree + scope in the background.
    /// Unknown ids are a no-op.
    fn close(&self, id: &str) -> Result<(), String>;
    /// True while the reader thread is still running.
    fn alive(&self, id: &str) -> bool;
    /// Accumulated output (front-trimmed), for inspection. Leaves the read queue alone.
    fn tail(&self, id: &str) -> Result<String, String>;
    /// The reattach/replay copy: the accumulated output, with the read queue drained under
    /// the same lock, so `read()` afterwards returns only output produced after this copy
    /// (nothing renders twice). Only the frontend's replay path calls it.
    fn attach_snapshot(&self, id: &str) -> Result<String, String>;
    /// Follow the output without touching the frontend's queue. A terminal whose program
    /// already ended gives its last screen and `Exited` (`Lost` if the holder went away).
    fn watch(&self, id: &str) -> Result<OutputWatch, String>;
    fn idle_ms(&self, id: &str) -> Result<u64, String>;
    /// Shell pid; Err("PTY not found") for an unknown id, Ok(None) if the OS gave none.
    fn pid(&self, id: &str) -> Result<Option<u32>, String>;
    fn list(&self) -> Vec<TerminalInfo>;
}

// ─── Backend selection (config `terminal.ptyHolder`) ───

/// The backend chosen once per app run. Resolution is lazy (first PTY spawn, the
/// `pty_backend_info` command, or the background resolve started in `setup`), so a
/// second app instance that the single-instance plugin is about to end never attaches
/// to the holder and pushes the real app off it (newest HELLO wins).
pub struct PtySelection {
    want_holder: bool,
    /// Tests point the holder lookup somewhere else; None = `pty_holder::run_dir()`.
    #[cfg(unix)]
    run_dir: Option<std::path::PathBuf>,
    chosen: std::sync::OnceLock<Chosen>,
    started: StartedHook,
}

/// Told the id of every terminal that started, or that is there again after the app
/// reconnected to its holder. Quick and without calls back into a backend: it runs on the
/// thread that spawns or reconnects. Empty until somebody asks (`on_terminal_started`).
pub(crate) type StartedHook = Arc<std::sync::OnceLock<Box<dyn Fn(&str) + Send + Sync>>>;

struct Chosen {
    backend: Arc<dyn PtyBackend>,
    #[cfg(unix)]
    holder: Option<Arc<crate::pty_holder::multi::HolderSet>>,
    /// Why the holder was wanted but not used.
    fallback_reason: Option<String>,
}

impl PtySelection {
    /// `setting` is `terminal.ptyHolder` ("on" | "off"); unset follows the build's default
    /// (`pty_holder_wanted`).
    pub fn new(setting: Option<&str>) -> Self {
        PtySelection {
            want_holder: pty_holder_wanted(setting, cfg!(debug_assertions), cfg!(unix)),
            #[cfg(unix)]
            run_dir: None,
            chosen: std::sync::OnceLock::new(),
            started: StartedHook::default(),
        }
    }

    /// See [`StartedHook`]. Only the first caller is heard.
    pub fn on_terminal_started(&self, tell: impl Fn(&str) + Send + Sync + 'static) {
        let _ = self.started.set(Box::new(tell));
    }

    /// Choose now if not yet chosen. Holder failures fall back to in-process.
    pub fn resolve(&self) -> &Arc<dyn PtyBackend> {
        &self.chosen.get_or_init(|| self.choose()).backend
    }

    /// The backend has been chosen (PTY liveness is meaningful from here on).
    pub fn is_resolved(&self) -> bool {
        self.chosen.get().is_some()
    }

    fn resolved(&self) -> Option<&Arc<dyn PtyBackend>> {
        self.chosen.get().map(|c| &c.backend)
    }

    fn choose(&self) -> Chosen {
        let in_process = |fallback_reason: Option<String>| Chosen {
            backend: Arc::new(InProcessBackend::default()),
            #[cfg(unix)]
            holder: None,
            fallback_reason,
        };
        if !self.want_holder {
            return in_process(None);
        }
        #[cfg(unix)]
        {
            use crate::pty_holder::multi::HolderSet;
            let dir = match &self.run_dir {
                Some(dir) => Ok(dir.clone()),
                None => crate::pty_holder::run_dir(),
            };
            match dir.and_then(|dir| HolderSet::attach_or_spawn(&dir)) {
                Ok(holder) => {
                    holder.tell_started(&self.started);
                    let holder = Arc::new(holder);
                    safe_eprintln!("[pty] terminals live in the pty holder at {}", holder.socket().display());
                    Chosen { backend: holder.clone(), holder: Some(holder), fallback_reason: None }
                }
                Err(e) => {
                    safe_eprintln!("[pty] pty holder unavailable, using in-process PTYs: {e}");
                    in_process(Some(e))
                }
            }
        }
        // Unreachable: `pty_holder_wanted` is false off unix, so no fallback is reported.
        #[cfg(not(unix))]
        in_process(None)
    }

    /// `pty_backend_info` payload: `{kind, socket?, recovered, fallbackReason?, lost?}`, plus
    /// for the holder how it was started: `spawnMethod` ("launchd" | "systemd" | "setsid"),
    /// `label` (launchd) / `unit` (systemd), `spawnFallbackReason` (why not launchd/systemd),
    /// and `holders` (every holder in use: the primary first, then older-protocol ones being
    /// drained). `socket`/`spawnMethod`/… describe the primary. Always: `defaultOn` (the
    /// holder is used when `terminal.ptyHolder` is unset, for this build and OS) and
    /// `debugBuild`, so settings show the host's defaults instead of guessing from Vite.
    pub fn info(&self) -> serde_json::Value {
        let mut info = self.backend_info();
        if let Some(obj) = info.as_object_mut() {
            obj.insert(
                "defaultOn".into(),
                pty_holder_wanted(None, cfg!(debug_assertions), cfg!(unix)).into(),
            );
            obj.insert("debugBuild".into(), cfg!(debug_assertions).into());
        }
        info
    }

    fn backend_info(&self) -> serde_json::Value {
        let chosen = self.chosen.get_or_init(|| self.choose());
        #[cfg(unix)]
        if let Some(holder) = &chosen.holder {
            let socket = holder.socket();
            let mut info = serde_json::json!({
                "kind": "holder",
                "socket": socket.to_string_lossy(),
                "recovered": holder.recovered(),
                "lost": holder.lost_reason(),
                "holders": holder.holders_info(),
            });
            if let (Some(obj), serde_json::Value::Object(spawn)) =
                (info.as_object_mut(), crate::pty_holder::spawn::describe(&socket))
            {
                obj.extend(spawn);
            }
            return info;
        }
        serde_json::json!({
            "kind": "in-process",
            "recovered": [],
            "fallbackReason": chosen.fallback_reason,
        })
    }

    /// `pty_list_recovered` payload: terminals to attach to instead of creating (holder
    /// only; the in-process backend never outlives the app, so it has none).
    pub fn recovered_list(&self) -> serde_json::Value {
        let chosen = self.chosen.get_or_init(|| self.choose());
        #[cfg(unix)]
        if let Some(holder) = &chosen.holder {
            return serde_json::to_value(holder.recovered_now()).unwrap_or_else(|_| serde_json::json!([]));
        }
        let _ = chosen;
        serde_json::json!([])
    }

    /// True once the PTYs live in the holder (resolved and attached).
    pub fn uses_holder(&self) -> bool {
        #[cfg(unix)]
        {
            self.chosen.get().is_some_and(|c| c.holder.is_some())
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    /// App exit with the GOODBYE `reason` from `exit_goodbye_reason`. True when the
    /// backend took care of every terminal itself (holder: `kill_all` kills + sweeps
    /// there, `quit`/`handover` keep them running); false means the caller sweeps.
    pub fn on_app_exit(&self, reason: ExitReason) -> bool {
        #[cfg(unix)]
        if let Some(holder) = self.chosen.get().and_then(|c| c.holder.as_ref()) {
            holder.goodbye(reason.as_str());
            return true;
        }
        let _ = reason;
        false
    }
}

/// GOODBYE reason on app exit (docs/PTY_HOLDER_DAEMON.md 3.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitReason {
    /// App only; the holder keeps every terminal.
    Quit,
    /// Update relaunch; the next app attaches to the same holder.
    Handover,
    /// End every terminal (holder releases, sweeps and exits).
    KillAll,
}

impl ExitReason {
    pub fn as_str(self) -> &'static str {
        match self {
            ExitReason::Quit => "quit",
            ExitReason::Handover => "handover",
            ExitReason::KillAll => "kill_all",
        }
    }
}

/// The menu's "quit and end all terminals" wins; an update relaunch hands over;
/// otherwise `terminal.keepRunningOnQuit` decides.
pub fn exit_goodbye_reason(keep_running_on_quit: bool, kill_all_requested: bool, handover: bool) -> ExitReason {
    if kill_all_requested {
        ExitReason::KillAll
    } else if handover {
        ExitReason::Handover
    } else if keep_running_on_quit {
        ExitReason::Quit
    } else {
        ExitReason::KillAll
    }
}

/// `terminal.ptyHolder` (phase 3: on by default). Release builds use the holder unless the
/// setting is "off"; debug builds only when it is "on" (like `keepRunningOnQuit`, decision 9:
/// dev rebuilds replace the holder binary). Never off unix (`unix` = `cfg!(unix)`): there is
/// no holder on Windows, so that is not a fallback and nothing is reported.
pub fn pty_holder_wanted(setting: Option<&str>, debug_build: bool, unix: bool) -> bool {
    if !unix {
        false
    } else if debug_build {
        setting == Some("on")
    } else {
        setting != Some("off")
    }
}

/// `terminal.keepRunningOnQuit`: default true, but a debug build keeps it only when
/// the setting is explicitly true (dev rebuilds replace the holder binary; decision 9).
pub fn keep_running_on_quit(setting: Option<bool>, debug_build: bool) -> bool {
    if debug_build {
        setting == Some(true)
    } else {
        setting.unwrap_or(true)
    }
}

/// Spawning resolves the selection; every other call on an unresolved selection
/// behaves like an empty in-process backend (no holder is started just to say "not found").
impl PtyBackend for PtySelection {
    fn spawn(&self, req: SpawnRequest) -> Result<(), String> {
        let id = req.terminal_id.clone();
        self.resolve().spawn(req)?;
        if let Some(tell) = self.started.get() {
            tell(&id);
        }
        Ok(())
    }
    fn read(&self, id: &str) -> Result<Option<String>, String> {
        self.resolved().ok_or_else(not_found)?.read(id)
    }
    fn write(&self, id: &str, data: &str) -> Result<(), String> {
        self.resolved().ok_or_else(not_found)?.write(id, data)
    }
    fn resize(&self, id: &str, rows: u16, cols: u16) -> Result<(), String> {
        self.resolved().ok_or_else(not_found)?.resize(id, rows, cols)
    }
    fn close(&self, id: &str) -> Result<(), String> {
        self.resolved().map_or(Ok(()), |b| b.close(id))
    }
    fn alive(&self, id: &str) -> bool {
        self.resolved().is_some_and(|b| b.alive(id))
    }
    fn tail(&self, id: &str) -> Result<String, String> {
        self.resolved().ok_or_else(not_found)?.tail(id)
    }
    fn attach_snapshot(&self, id: &str) -> Result<String, String> {
        self.resolved().ok_or_else(not_found)?.attach_snapshot(id)
    }
    fn watch(&self, id: &str) -> Result<OutputWatch, String> {
        self.resolved().ok_or_else(not_found)?.watch(id)
    }
    fn idle_ms(&self, id: &str) -> Result<u64, String> {
        self.resolved().ok_or_else(not_found)?.idle_ms(id)
    }
    fn pid(&self, id: &str) -> Result<Option<u32>, String> {
        self.resolved().ok_or_else(not_found)?.pid(id)
    }
    fn list(&self) -> Vec<TerminalInfo> {
        self.resolved().map_or_else(Vec::new, |b| b.list())
    }
}

fn not_found() -> String {
    PTY_NOT_FOUND.to_string()
}

// per-terminal state
struct PtyInstance {
    writer: Box<dyn Write + Send>,
    output_rx: Receiver<String>,
    master: Box<dyn portable_pty::MasterPty + Send>,
    child: Box<dyn portable_pty::Child + Send>,
    alive: Arc<AtomicBool>,
    /// Accumulated output — keeps a copy of all PTY output for later retrieval.
    /// Used by orchestra plan to read output even though XTerminal consumes the channel,
    /// and by watchers.
    log: Arc<Mutex<OutputLog>>,
    /// Wall-clock time of the most recent PTY output. The broker uses idle-debounce
    /// ("no output for N ms") as a model-agnostic readiness / turn-complete signal,
    /// instead of fragile banner/prompt regex. Exposed via `pty_idle_ms`.
    last_output_at: Arc<Mutex<std::time::Instant>>,
    /// `BBARIT_TERM_SCOPE` value planted in this PTY's env. Processes that inherited it
    /// (even ones that escaped the process tree via setsid/nohup) are swept on close.
    /// docs/TERMINAL_SCOPE_SWEEP.md
    scope_token: String,
}

/// Opens the PTY of a new terminal. Everything that starts a program in a PTY (this
/// backend, the PTY holder, the web terminal) goes through here, not `openpty` directly.
///
/// On Unix the tty gets IUTF8, like in Terminal.app and iTerm: without it a program that
/// reads whole lines (`read`, `cat`, a simple prompt) loses one byte per Backspace, and an
/// erased Hangul syllable leaves invalid UTF-8 in the line. A failure is only logged.
pub(crate) fn open_pty(rows: u16, cols: u16) -> Result<PtyPair, String> {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if let Err(e) = enable_utf8_erase(&*pair.master) {
        safe_eprintln!("[pty] could not set IUTF8 on a new terminal: {e}");
    }
    Ok(pair)
}

/// Sets IUTF8 on the tty behind a PTY's master. Both ends share one termios, so the program
/// started on the slave sees it.
#[cfg(unix)]
fn enable_utf8_erase(master: &dyn MasterPty) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    let fd = master
        .as_raw_fd()
        .ok_or_else(|| Error::new(ErrorKind::Unsupported, "the PTY has no file descriptor"))?;
    // SAFETY: termios is plain data, and `master` keeps the descriptor open for both calls.
    unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut t) != 0 {
            return Err(Error::last_os_error());
        }
        t.c_iflag |= libc::IUTF8;
        if libc::tcsetattr(fd, libc::TCSANOW, &t) != 0 {
            return Err(Error::last_os_error());
        }
    }
    Ok(())
}

/// PTYs owned by the app process itself (today's behavior; the only backend in phase 1).
#[derive(Default)]
pub struct InProcessBackend {
    ptys: Mutex<HashMap<String, PtyInstance>>,
}

impl PtyBackend for InProcessBackend {
    fn spawn(&self, req: SpawnRequest) -> Result<(), String> {
        let SpawnRequest { terminal_id, cmd, rows, cols, scope_token, .. } = req;
        let pty_pair = open_pty(rows, cols)?;

        let reader = pty_pair
            .master
            .try_clone_reader()
            .map_err(|e| e.to_string())?;
        let writer = pty_pair.master.take_writer().map_err(|e| e.to_string())?;

        let child = pty_pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| e.to_string())?;

        // Thread to read output
        let (queue, rx) = new_output_channel();
        let alive = Arc::new(AtomicBool::new(true));
        let log = Arc::new(Mutex::new(OutputLog::new(rows, cols)));
        let last_output_at = Arc::new(Mutex::new(std::time::Instant::now()));

        spawn_utf8_reader_thread(
            reader,
            queue,
            Arc::clone(&alive),
            Arc::clone(&log),
            Arc::clone(&last_output_at),
        );

        let instance = PtyInstance {
            writer,
            output_rx: rx,
            master: pty_pair.master,
            child,
            alive,
            log,
            last_output_at,
            scope_token,
        };

        let replaced = self.ptys.lock().unwrap().insert(terminal_id, instance);
        if let Some(old) = replaced {
            lock_log(&old.log).end();
        }

        Ok(())
    }

    fn read(&self, id: &str) -> Result<Option<String>, String> {
        let ptys = self.ptys.lock().unwrap();
        if let Some(instance) = ptys.get(id) {
            drain_output(&instance.output_rx)
        } else {
            Err(PTY_NOT_FOUND.to_string())
        }
    }

    fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let mut ptys = self.ptys.lock().unwrap();
        if let Some(instance) = ptys.get_mut(id) {
            instance
                .writer
                .write_all(data.as_bytes())
                .map_err(|e| e.to_string())?;
            instance.writer.flush().map_err(|e| e.to_string())?;
            Ok(())
        } else {
            Err(PTY_NOT_FOUND.to_string())
        }
    }

    fn resize(&self, id: &str, rows: u16, cols: u16) -> Result<(), String> {
        let ptys = self.ptys.lock().unwrap();
        if let Some(instance) = ptys.get(id) {
            // Logged first: what the program draws for the new size then always comes after
            // it, without holding the output lock across the OS call. `ptys` keeps resizes
            // in order.
            let (old_rows, old_cols) = lock_log(&instance.log).set_size(rows, cols);
            let resized = instance.master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
            if let Err(e) = resized {
                lock_log(&instance.log).set_size(old_rows, old_cols);
                return Err(e.to_string());
            }
            Ok(())
        } else {
            Err(PTY_NOT_FOUND.to_string())
        }
    }

    fn close(&self, id: &str) -> Result<(), String> {
        if let Some(mut instance) = self.ptys.lock().unwrap().remove(id) {
            // Watchers must not see the dying program's last output as the next one's.
            lock_log(&instance.log).end();
            // Best-effort terminate the child process to prevent orphaned shells and memory leaks.
            // Do this on a background thread so the invoke call doesn't block the UI thread.
            let pid = instance.child.process_id();
            thread::spawn(move || {
                // Reap the whole subtree FIRST (grandchildren), then the immediate child.
                if let Some(pid) = pid {
                    crate::kill_process_tree(pid);
                }
                let _ = instance.child.kill();
                let _ = instance.child.wait();
                // Safety net for processes that left the tree (setsid/nohup/disown, reparented
                // to launchd/init) but still carry this terminal's scope token.
                crate::sweep_scope(&instance.scope_token, &[]);
            });
        }
        Ok(())
    }

    fn alive(&self, id: &str) -> bool {
        let ptys = self.ptys.lock().unwrap();
        match ptys.get(id) {
            Some(instance) => instance.alive.load(Ordering::Relaxed),
            None => false,
        }
    }

    fn tail(&self, id: &str) -> Result<String, String> {
        let ptys = self.ptys.lock().unwrap();
        match ptys.get(id) {
            Some(instance) => Ok(lock_log(&instance.log).text().to_string()),
            None => Err(PTY_NOT_FOUND.to_string()),
        }
    }

    fn attach_snapshot(&self, id: &str) -> Result<String, String> {
        let ptys = self.ptys.lock().unwrap();
        let Some(instance) = ptys.get(id) else {
            return Err(PTY_NOT_FOUND.to_string());
        };
        // The reader appends and queues under this lock, so every chunk is either in the
        // copy (and drained here) or arrives through read() afterwards.
        let log = lock_log(&instance.log);
        while instance.output_rx.try_recv().is_ok() {}
        Ok(log.text().to_string())
    }

    fn watch(&self, id: &str) -> Result<OutputWatch, String> {
        let ptys = self.ptys.lock().unwrap();
        match ptys.get(id) {
            Some(instance) => Ok(lock_log(&instance.log).watch()),
            None => Err(PTY_NOT_FOUND.to_string()),
        }
    }

    fn idle_ms(&self, id: &str) -> Result<u64, String> {
        let ptys = self.ptys.lock().unwrap();
        let Some(instance) = ptys.get(id) else {
            return Err(PTY_NOT_FOUND.to_string());
        };
        let last = *instance.last_output_at.lock().unwrap();
        Ok(last.elapsed().as_millis() as u64)
    }

    fn pid(&self, id: &str) -> Result<Option<u32>, String> {
        let ptys = self.ptys.lock().unwrap();
        let Some(instance) = ptys.get(id) else {
            return Err(PTY_NOT_FOUND.to_string());
        };
        Ok(instance.child.process_id())
    }

    /// Empty on a poisoned lock (the exit sweep already treated poison as "nothing to do").
    fn list(&self) -> Vec<TerminalInfo> {
        match self.ptys.lock() {
            Ok(ptys) => ptys
                .iter()
                .map(|(id, p)| TerminalInfo {
                    id: id.clone(),
                    pid: p.child.process_id(),
                    scope_token: p.scope_token.clone(),
                })
                .collect(),
            Err(_) => Vec::new(),
        }
    }
}

/// What a terminal has shown so far, and whoever follows it (`watch`). One per terminal in
/// both backends. The owner's lock covers appending here and queueing for the frontend, so
/// a snapshot and the events after it never miss or repeat a chunk.
pub(crate) struct OutputLog {
    /// Also what the frontend re-attaches from (`tail`, `attach_snapshot`): watchers adapt to
    /// it, never the other way round.
    buffer: String,
    /// Where in `buffer` the snapshots of watchers start: 0, unless output is missing in the
    /// middle of it (`mark_gap`).
    watch_from: usize,
    /// Has seen everything before `watch_from`, so it knows the modes on there. Fed only
    /// when the buffer is trimmed: an unwatched terminal pays for that scan (2-16 us per
    /// 4 KB, in one go for each half buffer dropped) and nothing per chunk.
    start: ModeTracker,
    rows: u16,
    cols: u16,
    /// None unless somebody watches: checked once per chunk.
    watchers: Option<broadcast::Sender<WatchEvent>>,
    /// The last event (`Exited` or `Lost`), once there is one.
    ended: Option<WatchEvent>,
}

impl OutputLog {
    pub(crate) fn new(rows: u16, cols: u16) -> Self {
        OutputLog {
            buffer: String::new(),
            watch_from: 0,
            start: ModeTracker::default(),
            rows,
            cols,
            watchers: None,
            ended: None,
        }
    }

    pub(crate) fn text(&self) -> &str {
        &self.buffer
    }

    /// Decoded output, on its way to the frontend's queue as well.
    pub(crate) fn push(&mut self, data: &str) {
        // Also when empty (a reconnect that brought nothing new): one large TAIL can leave
        // the buffer over its cap, and the next delivery trims it again.
        self.record(data);
        if !data.is_empty() {
            self.publish(|| WatchEvent::Output(Arc::from(data)));
        }
    }

    /// Output from before this app attached: part of the snapshot, never an event.
    ///
    /// Past `OUTPUT_BUFFER_MAX` the front half is dropped, so the most recent output (usually
    /// the final JSON plan) is kept.
    pub(crate) fn record(&mut self, data: &str) {
        self.buffer.push_str(data);
        if self.buffer.len() <= OUTPUT_BUFFER_MAX {
            return;
        }
        // Find a safe UTF-8 boundary. An escape sequence may be cut in two: the tracker then
        // waits for its other half, which the next trim drops.
        let cut = self.buffer.ceil_char_boundary(self.buffer.len() / 2);
        if self.watch_from < cut {
            self.start.feed(&self.buffer.as_bytes()[self.watch_from..cut]);
        }
        self.watch_from = self.watch_from.saturating_sub(cut);
        self.buffer = self.buffer.split_off(cut);
    }

    /// Output is missing between what was logged so far and what comes next, which starts
    /// with `modes` on. The buffer keeps both; snapshots for watchers start after the gap.
    /// The screens of current watchers are no longer right, so their channel closes (without
    /// `Exited`) and they `watch` again.
    #[cfg(unix)]
    pub(crate) fn mark_gap(&mut self, modes: &Modes) {
        self.watch_from = self.buffer.len();
        self.start = ModeTracker::starting_with(modes);
        self.watchers = None;
    }

    /// Returns the size before, as (rows, cols).
    pub(crate) fn set_size(&mut self, rows: u16, cols: u16) -> (u16, u16) {
        let old = (self.rows, self.cols);
        if old != (rows, cols) {
            (self.rows, self.cols) = (rows, cols);
            self.publish(|| WatchEvent::Size(cols, rows));
        }
        old
    }

    /// The program is over (or this terminal is being replaced): `Exited` is the last event.
    pub(crate) fn end(&mut self) {
        self.end_with(WatchEvent::Exited);
    }

    /// The holder is gone; the program may not be: `Lost` is the last event.
    #[cfg(unix)]
    pub(crate) fn lose(&mut self) {
        self.end_with(WatchEvent::Lost);
    }

    /// Connected to the holder again after all: `watch` works again.
    #[cfg(unix)]
    pub(crate) fn found_again(&mut self) {
        if self.ended == Some(WatchEvent::Lost) {
            self.ended = None;
        }
    }

    /// Only the first ending counts.
    fn end_with(&mut self, last: WatchEvent) {
        if self.ended.is_none() {
            self.publish(|| last.clone());
            self.watchers = None;
            self.ended = Some(last);
        }
    }

    pub(crate) fn watch(&mut self) -> OutputWatch {
        let rx = if let Some(last) = &self.ended {
            let (tx, rx) = broadcast::channel(1);
            let _ = tx.send(last.clone());
            rx
        } else {
            self.watchers
                .get_or_insert_with(|| broadcast::channel(WATCH_CAPACITY).0)
                .subscribe()
        };
        OutputWatch {
            snapshot: self.buffer[self.watch_from..].to_string(),
            modes_at_start: self.start.snapshot(),
            cols: self.cols,
            rows: self.rows,
            rx,
        }
    }

    /// Never blocks: a watcher that falls behind loses the oldest events and is told so.
    /// `event` is not even built when nobody watches.
    fn publish(&mut self, event: impl FnOnce() -> WatchEvent) {
        let Some(tx) = &self.watchers else { return };
        if tx.receiver_count() == 0 || tx.send(event()).is_err() {
            self.watchers = None; // the last watcher left
        }
    }
}

/// A dropped terminal (closed, or replaced under the same id) is over for its watchers.
impl Drop for OutputLog {
    fn drop(&mut self) {
        self.end();
    }
}

/// Usable even if a thread panicked while holding it: at worst one chunk is missing.
fn lock_log(log: &Mutex<OutputLog>) -> MutexGuard<'_, OutputLog> {
    log.lock().unwrap_or_else(|p| p.into_inner())
}

/// Replay buffer cap (below 1 MB): long-running terminals don't retain too much
/// history just for orchestra-side inspection.
pub(crate) const OUTPUT_BUFFER_MAX: usize = 768 * 1024;

/// Turns a byte stream into UTF-8 strings: an incomplete trailing sequence waits for
/// the next push, invalid bytes are dropped. One per terminal.
#[derive(Default)]
pub(crate) struct Utf8Reassembler {
    pending: Vec<u8>,
}

impl Utf8Reassembler {
    /// Feed bytes and emit every decodable piece. Returns false as soon as `emit` does.
    pub(crate) fn push(&mut self, bytes: &[u8], emit: &mut impl FnMut(String) -> bool) -> bool {
        let pending = &mut self.pending;
        pending.extend_from_slice(bytes);

        loop {
            match std::str::from_utf8(pending) {
                Ok(s) => {
                    if !emit(s.to_string()) {
                        return false;
                    }
                    pending.clear();
                    break;
                }
                Err(e) => {
                    let valid_up_to = e.valid_up_to();
                    if valid_up_to > 0 {
                        let valid = &pending[..valid_up_to];
                        if !emit(String::from_utf8_lossy(valid).to_string()) {
                            return false;
                        }
                    }

                    if let Some(len) = e.error_len() {
                        // Drop invalid byte(s) and keep trying to decode the rest.
                        pending.drain(0..(valid_up_to + len));
                        if pending.is_empty() {
                            break;
                        }
                    } else {
                        // Incomplete UTF-8 sequence at the end; keep it for the next read.
                        pending.drain(0..valid_up_to);
                        break;
                    }
                }
            }
        }
        true
    }

    /// Whatever is left at end of stream, decoded lossily.
    pub(crate) fn finish(&mut self) -> Option<String> {
        if self.pending.is_empty() {
            return None;
        }
        let rest = String::from_utf8_lossy(&self.pending).to_string();
        self.pending.clear();
        Some(rest)
    }
}

/// The per-terminal queue `read()` drains. Never blocks the producer: when the
/// frontend falls behind, chunks are dropped and a truncation marker is emitted
/// once there is room again.
pub(crate) struct OutputQueue {
    tx: SyncSender<String>,
    dropped_output: bool,
}

impl OutputQueue {
    pub(crate) fn new(tx: SyncSender<String>) -> Self {
        OutputQueue { tx, dropped_output: false }
    }

    /// False once the receiving side is gone.
    pub(crate) fn send(&mut self, data: String) -> bool {
        if data.is_empty() {
            return true;
        }
        // If we previously dropped output due to a full queue, try to emit a marker once we have space.
        if self.dropped_output {
            match self.tx.try_send("\r\n[output truncated]\r\n".to_string()) {
                Ok(()) => self.dropped_output = false,
                Err(TrySendError::Disconnected(_)) => return false,
                Err(TrySendError::Full(_)) => {
                    // Still full, keep the dropped flag set.
                }
            }
        }

        // Never block the reader thread for a full output queue. If the frontend
        // falls behind, keep the PTY draining and mark the visible output as truncated.
        match self.tx.try_send(data) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                self.dropped_output = true;
                true
            }
            Err(TrySendError::Disconnected(_)) => false,
        }
    }

    /// Output was lost upstream (bytes that fell out of the holder's tail while
    /// detached): show the same marker before the next chunk.
    #[cfg(unix)]
    pub(crate) fn mark_truncated(&mut self) {
        self.dropped_output = true;
    }

    /// The receiver was emptied on purpose (its bytes were delivered another way).
    #[cfg(unix)]
    pub(crate) fn clear_truncated(&mut self) {
        self.dropped_output = false;
    }
}

pub(crate) fn new_output_channel() -> (OutputQueue, Receiver<String>) {
    let (tx, rx) = mpsc::sync_channel::<String>(PTY_OUTPUT_QUEUE_CAPACITY);
    (OutputQueue::new(tx), rx)
}

/// Non-blocking drain of up to `PTY_READ_MAX_BYTES` (the `read_from_pty` contract).
pub(crate) fn drain_output(rx: &Receiver<String>) -> Result<Option<String>, String> {
    // Non-blocking read from channel; drain as much as possible to reduce invocations/queue backlog.
    match rx.try_recv() {
        Ok(first) => {
            let mut out = String::new();
            out.push_str(&first);

            while out.len() < PTY_READ_MAX_BYTES {
                match rx.try_recv() {
                    Ok(next) => out.push_str(&next),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => break,
                }
            }

            Ok(Some(out))
        }
        Err(mpsc::TryRecvError::Empty) => Ok(None),
        Err(mpsc::TryRecvError::Disconnected) => Err(PTY_DISCONNECTED.to_string()),
    }
}

fn spawn_utf8_reader_thread(
    mut reader: Box<dyn Read + Send>,
    mut queue: OutputQueue,
    alive: Arc<AtomicBool>,
    log: Arc<Mutex<OutputLog>>,
    last_output_at: Arc<Mutex<std::time::Instant>>,
) {
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut decoder = Utf8Reassembler::default();

        let mut try_send = |data: String| {
            if data.is_empty() {
                return true;
            }

            // Idle-debounce readiness: stamp the time of the most recent output so the
            // broker can tell "settled / turn complete" from "still streaming".
            if let Ok(mut t) = last_output_at.lock() {
                *t = std::time::Instant::now();
            }

            // Also log it (replay buffer, watchers). Queue under the same lock so
            // attach_snapshot never sees a chunk in the buffer that is still on its way.
            let mut log = lock_log(&log);
            log.push(&data);
            queue.send(data)
        };

        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if !decoder.push(&buf[..n], &mut try_send) {
                        return;
                    }
                }
                Err(_) => break,
            }
        }

        if let Some(rest) = decoder.finish() {
            let _ = try_send(rest);
        }

        // Signal that the PTY process has exited
        alive.store(false, Ordering::Relaxed);
        lock_log(&log).end();
    });
}

// ─── Shell command construction (was inline in create_shell) ───

/// What the frontend asked for.
pub struct ShellSpawnSpec {
    pub terminal_id: String,
    /// As sent by the frontend (may be `ssh://…`); the PTY cwd is `ShellEnvDeps::shell_work_dir`.
    /// Only the Windows branches read it (ssh:// spawns `ssh` directly there).
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    pub work_dir: String,
    /// Windows shell choice (`cmd`/`gitbash`/`wsl`/default PowerShell); ignored on macOS/Linux.
    pub shell_type: Option<String>,
    pub scope_token: String,
}

/// Everything the builder would otherwise read from the AppHandle, filesystem,
/// subprocesses or the network. create_shell collects these; tests pass literals.
pub struct ShellEnvDeps {
    /// `resolve_shell_work_dir(work_dir)` (home for ssh:// or a vanished folder).
    pub shell_work_dir: String,
    /// Bundled `session-start.sh` path, if the resource exists.
    pub claude_hook: Option<String>,
    /// Bundled `bbarit-ctl.mjs` path, if resolved.
    pub ctl_path: Option<String>,
    /// `BBARIT_TERM_TOKEN` (agent_caller::term_token), if the key could be read or created.
    pub term_token: Option<String>,
    /// `id -un` (falling back to $USER, then "unknown").
    #[cfg(not(target_os = "windows"))]
    pub username: String,
    /// `/Users/<username>` (what create_shell has always used).
    #[cfg(not(target_os = "windows"))]
    pub home: String,
    /// Latest `~/.nvm/versions/node/*/bin`, or the v20.19.6 default.
    #[cfg(not(target_os = "windows"))]
    pub nvm_node_bin: String,
    /// Contents of `<home>/.config/octo/.env`, if readable.
    #[cfg(not(target_os = "windows"))]
    pub env_file: Option<String>,
    /// `github_account_env(...)` result (GH_TOKEN, BBARIT_GITHUB_ACCOUNT) or empty.
    #[cfg(not(target_os = "windows"))]
    pub github_env: Vec<(String, String)>,
}

/// PATH every macOS/Linux tab starts with. Also the PATH the GitHub token lookup uses.
#[cfg(not(target_os = "windows"))]
pub fn shell_path(nvm_node_bin: &str, home: &str) -> String {
    format!(
        "{}:{}/.local/bin:{}/.opencode/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        nvm_node_bin, home, home
    )
}

/// The tab shell: program, args, cwd and env. The env is the app's own env
/// (CommandBuilder inherits it) with the removals and overrides below, applied
/// in this order — later steps (the ~/.config/octo/.env file, the GitHub
/// account) can override earlier ones. Errs only for a malformed Windows ssh:// dir.
/// Keys of `~/.config/octo/.env` (and the app's own environment) that only the app may use:
/// an agent's `env` must never show them.
pub const HIDDEN_FROM_TERMINALS: [&str; 1] = ["BBARIT_BOARD_DATABASE_URL"];

pub fn build_shell_command(
    spec: &ShellSpawnSpec,
    deps: &ShellEnvDeps,
) -> Result<CommandBuilder, String> {
    // Shell command setup
    #[cfg(target_os = "windows")]
    let is_ssh_pty = crate::is_remote_ssh_path(&spec.work_dir);

    // On Windows, an ssh:// work dir spawns `ssh` directly as the PTY (see
    // build_ssh_pty_command) instead of a local shell that would have to parse a
    // POSIX-quoted ssh command. macOS/Linux keep typing the command into zsh.
    #[cfg(target_os = "windows")]
    let effective_shell_type = if !is_ssh_pty
        && spec.shell_type.as_deref() == Some("wsl")
        && !crate::wsl_distribution_installed()
    {
        None
    } else {
        spec.shell_type.as_deref()
    };

    #[cfg(target_os = "windows")]
    let mut cmd = if is_ssh_pty {
        crate::build_ssh_pty_command(&spec.work_dir)?
    } else {
        let shell_executable = match effective_shell_type {
            Some("cmd") => "cmd.exe",
            Some("gitbash") => "C:\\Program Files\\Git\\bin\\bash.exe",
            Some("wsl") => "wsl.exe",
            _ => "powershell.exe", // default
        };
        CommandBuilder::new(shell_executable)
    };

    // shell_type is only consulted in the #[cfg(windows)] branches.
    #[cfg(not(target_os = "windows"))]
    let _ = &spec.shell_type;

    #[cfg(not(target_os = "windows"))]
    let mut cmd = CommandBuilder::new("/bin/zsh");

    #[cfg(not(target_os = "windows"))]
    cmd.arg("-l");

    let shell_work_dir = &deps.shell_work_dir;
    #[cfg(target_os = "windows")]
    crate::configure_windows_pty_encoding(&mut cmd, effective_shell_type, is_ssh_pty);
    #[cfg(target_os = "windows")]
    if !is_ssh_pty && effective_shell_type == Some("wsl") {
        if let Some(wsl_dir) =
            crate::windows_path_to_wsl_path(std::path::Path::new(shell_work_dir))
        {
            cmd.arg("--cd");
            cmd.arg(wsl_dir);
        }
    }
    cmd.cwd(shell_work_dir);

    // ssh forwards TERM to the remote shell, so prefer a widely-supported value there.
    #[cfg(target_os = "windows")]
    let term = if is_ssh_pty || effective_shell_type == Some("wsl") {
        "xterm-256color"
    } else {
        "cygwin"
    };
    #[cfg(not(target_os = "windows"))]
    let term = "xterm-256color";

    apply_shell_env(&mut cmd, spec, deps, term);
    Ok(cmd)
}

/// Env removals and overrides on top of whatever `cmd` inherited, in the order
/// create_shell has always applied them.
fn apply_shell_env(cmd: &mut CommandBuilder, spec: &ShellSpawnSpec, deps: &ShellEnvDeps, term: &str) {
    // Remove inherited Claude Code markers (CLAUDECODE etc.) so Claude runs and saves its
    // transcript inside the tab, and add the session-hook env (docs/CLAUDE_SESSION_HOOK.md).
    // Also the agent relay caller token (BBARIT_TERM_TOKEN, agent_caller.rs).
    crate::apply_bbarit_terminal_env(
        cmd,
        &spec.terminal_id,
        deps.claude_hook.as_deref(),
        deps.term_token.as_deref(),
    );
    // 색상 비활성 환경에서 앱이 실행돼도 CLI 색이 죽지 않도록 제거
    cmd.env_remove("NO_COLOR");
    cmd.env_remove("COLOR");
    cmd.env_remove("FORCE_COLOR");

    // Disable interactive pagers/editors so commands the agent runs (git log/diff,
    // gh, etc.) never block waiting for input the broker can't dismiss. (Cline does
    // the same in StandaloneTerminalProcess.) Agents themselves use -m / their own
    // flow, so this only neutralises blocking child prompts.
    cmd.env("PAGER", "cat");
    cmd.env("GIT_PAGER", "cat");
    cmd.env("GH_PAGER", "cat");

    // Per-terminal scope token; close_pty sweeps every process that still carries it.
    cmd.env(crate::SCOPE_ENV, &spec.scope_token);
    if let Some(ctl) = &deps.ctl_path {
        cmd.env("BBARIT_CTL", ctl);
    }

    cmd.env("TERM", term);

    #[cfg(not(target_os = "windows"))]
    {
        cmd.env("COLORTERM", "truecolor");
        cmd.env("LANG", "ko_KR.UTF-8");
        cmd.env("LC_ALL", "ko_KR.UTF-8");

        let home = &deps.home;
        cmd.env("HOME", home);
        cmd.env("USER", &deps.username);

        // Remove npm_config_prefix for nvm compatibility and set PATH directly
        cmd.env_remove("npm_config_prefix");

        let path = shell_path(&deps.nvm_node_bin, home);
        cmd.env("PATH", &path);
        cmd.env("SHELL", "/bin/zsh");
        cmd.env("NVM_DIR", format!("{}/.nvm", home));

        // Load API keys from ~/.config/octo/.env
        if let Some(content) = &deps.env_file {
            for line in content.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                if let Some(eq_pos) = line.find('=') {
                    let key = line[..eq_pos].trim();
                    if HIDDEN_FROM_TERMINALS.contains(&key) {
                        continue;
                    }
                    let mut value = line[eq_pos + 1..].trim();
                    // strip quotes
                    if (value.starts_with('"') && value.ends_with('"'))
                        || (value.starts_with('\'') && value.ends_with('\''))
                    {
                        value = &value[1..value.len() - 1];
                    }
                    cmd.env(key, value);
                }
            }
        }

        // App-only secrets (the team board's database URL) never reach a terminal, even
        // when the app itself inherited them.
        for key in HIDDEN_FROM_TERMINALS {
            cmd.env_remove(key);
        }

        if !deps.github_env.is_empty() {
            // gh prefers GH_TOKEN, but drop a stale GITHUB_TOKEN so nothing else picks it up.
            cmd.env_remove("GITHUB_TOKEN");
        }
        for (key, value) in &deps.github_env {
            cmd.env(key, value);
        }
    }
}

/// IUTF8 checks shared by everything that starts a program in a PTY (here, in pty_holder/
/// and in web_terminal.rs).
#[cfg(all(test, unix))]
pub(crate) mod utf8_erase_test {
    use super::*;
    use std::time::{Duration, Instant};

    pub(crate) fn termios(master: &dyn MasterPty) -> libc::termios {
        // SAFETY: termios is plain data, and `master` keeps the descriptor open.
        unsafe {
            let mut t: libc::termios = std::mem::zeroed();
            assert_eq!(libc::tcgetattr(master.as_raw_fd().unwrap(), &mut t), 0);
            t
        }
    }

    pub(crate) fn is_on(master: &dyn MasterPty) -> bool {
        termios(master).c_iflag & libc::IUTF8 != 0
    }

    /// Closes the terminal and removes the folder even when the test fails.
    struct Cleanup<'a>(&'a dyn PtyBackend, &'a str, std::path::PathBuf);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            let _ = self.0.close(self.1);
            let _ = std::fs::remove_dir_all(&self.2);
        }
    }

    /// `cat` reads whole lines, so the kernel does the erasing. What it was handed goes to a
    /// file: the terminal output also holds the echo.
    pub(crate) fn backspace_erases_a_whole_character(b: &dyn PtyBackend) {
        let dir = std::env::temp_dir().join(format!("bbarit-erase-{:016x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let id = "erase";
        let _cleanup = Cleanup(b, id, dir.clone());
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "cat > got && echo SAVED; sleep 30"]);
        cmd.cwd(&dir);
        b.spawn(SpawnRequest {
            terminal_id: id.into(),
            cmd,
            rows: 24,
            cols: 80,
            scope_token: "test-scope".into(),
            replace: false,
        })
        .unwrap();

        let deadline = Instant::now() + Duration::from_secs(30);
        // Hangul, Backspace, y, Enter, Ctrl+D.
        while let Err(e) = b.write(id, "가\x7fy\n\x04") {
            assert!(Instant::now() < deadline, "write never succeeded: {e}");
            thread::sleep(Duration::from_millis(10));
        }
        while !b.tail(id).unwrap().contains("SAVED") {
            assert!(Instant::now() < deadline, "cat never ended; got {:?}", b.tail(id));
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(std::fs::read(dir.join("got")).unwrap(), b"y\n");
    }
}

/// `watch` scenarios with real programs, run against both backends (here and in
/// pty_holder/integration_tests.rs).
#[cfg(all(test, not(target_os = "windows")))]
pub(crate) mod watch_test {
    use super::*;
    use std::time::{Duration, Instant};
    use tokio::sync::broadcast::error::TryRecvError;

    type Rx = broadcast::Receiver<WatchEvent>;

    const WAIT: Duration = Duration::from_secs(30);

    /// Everything received so far. Panics when the watcher lagged.
    pub(crate) fn drain(rx: &mut Rx) -> Vec<WatchEvent> {
        let mut out = Vec::new();
        loop {
            match rx.try_recv() {
                Ok(e) => out.push(e),
                Err(TryRecvError::Lagged(n)) => panic!("lagged by {n}"),
                Err(TryRecvError::Empty | TryRecvError::Closed) => return out,
            }
        }
    }

    fn text_of(events: &[WatchEvent]) -> String {
        events
            .iter()
            .filter_map(|e| match e {
                WatchEvent::Output(s) => Some(&**s),
                _ => None,
            })
            .collect()
    }

    pub(crate) fn text(rx: &mut Rx) -> String {
        text_of(&drain(rx))
    }

    /// Events until `done` says so (the whole list is passed).
    fn until(rx: &mut Rx, what: &str, done: impl Fn(&[WatchEvent]) -> bool) -> Vec<WatchEvent> {
        let deadline = Instant::now() + WAIT;
        let mut events = Vec::new();
        while !done(&events) {
            assert!(Instant::now() < deadline, "no {what}; got {events:?}");
            events.extend(drain(rx));
            thread::sleep(Duration::from_millis(5));
        }
        events
    }

    pub(crate) fn until_text(rx: &mut Rx, needle: &str) -> Vec<WatchEvent> {
        until(rx, needle, |e| text_of(e).contains(needle))
    }

    fn until_exited(rx: &mut Rx) -> Vec<WatchEvent> {
        until(rx, "Exited", |e| e.last() == Some(&WatchEvent::Exited))
    }

    fn start(b: &dyn PtyBackend, id: &str, script: &str, replace: bool) {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-c");
        cmd.arg(script);
        b.spawn(SpawnRequest {
            terminal_id: id.into(),
            cmd,
            rows: 24,
            cols: 80,
            scope_token: "test-scope".into(),
            replace,
        })
        .unwrap();
    }

    fn wait_tail(b: &dyn PtyBackend, id: &str, needle: &str) {
        let deadline = Instant::now() + WAIT;
        while !b.tail(id).unwrap().contains(needle) {
            assert!(Instant::now() < deadline, "no {needle:?}");
            thread::sleep(Duration::from_millis(5));
        }
    }

    /// The frontend's reads until the program is gone, calling `each` between them.
    fn read_all(b: &dyn PtyBackend, id: &str, mut each: impl FnMut()) -> String {
        let deadline = Instant::now() + WAIT;
        let mut out = String::new();
        loop {
            assert!(Instant::now() < deadline, "{id} never ended");
            each();
            match b.read(id) {
                Ok(Some(c)) => out.push_str(&c),
                Ok(None) => thread::sleep(Duration::from_millis(2)),
                Err(e) => {
                    assert_eq!(e, PTY_DISCONNECTED);
                    return out;
                }
            }
        }
    }

    /// `append_output_buffer` as it was before watchers existed, copied: the reference for
    /// the buffer the frontend re-attaches from. Do not "fix" it along with the real one.
    pub(crate) fn append_as_before_watchers(buf: &mut String, data: &str) {
        buf.push_str(data);
        if buf.len() > OUTPUT_BUFFER_MAX {
            let trim_at = buf.len() / 2;
            let safe_trim = buf.ceil_char_boundary(trim_at);
            let trimmed = buf.split_off(safe_trim);
            *buf = trimmed;
        }
    }

    /// Endless terminal output of every kind, the same for the same seed, cut anywhere
    /// (inside characters and escape sequences too).
    pub(crate) struct MixedStream {
        state: u64,
        pending: Vec<u8>,
    }

    impl MixedStream {
        pub(crate) fn new(seed: u64) -> Self {
            MixedStream { state: seed, pending: Vec::new() }
        }

        /// 0..n (xorshift64).
        pub(crate) fn below(&mut self, n: usize) -> usize {
            self.state ^= self.state << 13;
            self.state ^= self.state >> 7;
            self.state ^= self.state << 17;
            (self.state % n as u64) as usize
        }

        /// 1 to `max` bytes.
        pub(crate) fn chunk(&mut self, max: usize) -> Vec<u8> {
            let len = 1 + self.below(max);
            while self.pending.len() < len {
                let piece = match self.below(14) {
                    0 => "\x1b[?1049h".into(),
                    1 => "\x1b[?1049l".into(),
                    2 => "\x1b[?1000;1006h".into(),
                    3 => "\x1b[?1000l\x1b[?2004h".into(),
                    4 => "\x1b[>1u\x1b[=4;2u".into(),
                    5 => "\x1b[<u".into(),
                    6 => "\x1b]0;a title 제목\x07".into(),
                    7 => "\x1b".into(),
                    // A sequence that does not end for a long while.
                    8 => format!("\x1b[{}", "한".repeat(self.below(200))),
                    9 if self.below(50) == 0 => "\x1bc".into(),
                    10 => "\x1b[31m빨강\x1b[0m\r\n".into(),
                    11 => "é 😀 ".repeat(1 + self.below(20)),
                    _ => "plain text ".repeat(1 + self.below(30)),
                };
                self.pending.extend_from_slice(piece.as_bytes());
            }
            let rest = self.pending.split_off(len);
            std::mem::replace(&mut self.pending, rest)
        }
    }

    const RACE_CHUNKS: usize = 200_000;
    const RACE_CHUNK_LEN: usize = 8;

    /// `produce` pushes the numbered chunks it is given through a backend's output path on
    /// one thread while others call `watch` in a tight loop. Whatever the interleaving,
    /// snapshot + stream must be a piece of the numbered sequence: a chunk logged and
    /// published in two steps shows up twice, or not at all.
    pub(crate) fn race_watchers(
        produce: impl FnOnce(&mut dyn Iterator<Item = Vec<u8>>) + Send,
        watch: impl Fn() -> OutputWatch + Sync,
    ) {
        let all: String = (0..RACE_CHUNKS).map(|i| format!("{i:07}\n")).collect();
        let check = |w: &OutputWatch, streamed: &str| {
            let got = format!("{}{streamed}", w.snapshot);
            // A trimmed buffer starts anywhere in a chunk: the next full one tells where.
            let start = match got.find('\n') {
                Some(nl) if got.len() >= nl + RACE_CHUNK_LEN => {
                    let next: usize = got[nl + 1..nl + RACE_CHUNK_LEN].parse().unwrap();
                    next * RACE_CHUNK_LEN - (nl + 1)
                }
                _ => 0,
            };
            if all[start..].starts_with(&got) {
                return start + got.len();
            }
            let at = w.snapshot.len();
            let around = &got[at.saturating_sub(24)..(at + 24).min(got.len())];
            panic!("gap or repeat where the stream joins the snapshot: {around:?}");
        };
        /// Says so even when the producer panics, or the watchers would wait forever.
        struct SetWhenDone<'a>(&'a AtomicBool);
        impl Drop for SetWhenDone<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let over = AtomicBool::new(false);
        let is_over = || over.load(Ordering::SeqCst);
        let join_until_over = || {
            let mut joined = 0;
            while !is_over() {
                let mut w = watch();
                // One chunk is enough: the seam between snapshot and stream is what counts.
                let streamed = loop {
                    match w.rx.try_recv() {
                        Ok(WatchEvent::Output(s)) => break Some(s),
                        Err(TryRecvError::Empty) if !is_over() => std::hint::spin_loop(),
                        // Over, or this thread was off the CPU for a whole queue's worth.
                        _ => break None,
                    }
                };
                if let Some(streamed) = streamed {
                    check(&w, &streamed);
                    joined += 1;
                }
            }
            joined
        };
        thread::scope(|s| {
            // Several at once, so that somebody is always waiting for the lock.
            let watchers: Vec<_> = (0..4).map(|_| s.spawn(&join_until_over)).collect();
            s.spawn(|| {
                let _done = SetWhenDone(&over);
                produce(&mut (0..RACE_CHUNKS).map(|i| format!("{i:07}\n").into_bytes()));
            });
            let joined: usize = watchers.into_iter().map(|w| w.join().unwrap()).sum();
            assert!(joined >= 50, "only {joined} watchers joined the running output");
            assert_eq!(check(&watch(), ""), all.len(), "the end is missing");
        });
    }

    /// macOS terminals now and then turn a newline into `\r\r\n` under load: two runs of the
    /// same program are only equal without that.
    pub(crate) fn plain_newlines(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        for c in s.chars() {
            if c == '\n' {
                out.truncate(out.trim_end_matches('\r').len());
            }
            out.push(c);
        }
        out
    }

    /// Watchers joining at any moment of a running output each see all of it exactly once,
    /// and the frontend reads the same bytes as when nobody watches.
    pub(crate) fn snapshot_and_stream_are_the_full_output(b: &dyn PtyBackend) {
        // Fewer chunks than either queue holds, with pauses so watchers join in between.
        let script = "i=0; while [ $i -lt 400 ]; do \
            printf '%s 한글 é 😀 ................................................\\n' $i; \
            i=$((i+1)); [ $((i%40)) = 0 ] && sleep 0.05; done; exit 0";
        start(b, "alone", script, false);
        let alone = read_all(b, "alone", || {});
        assert!(alone.contains("0 한글 é 😀") && alone.contains("\n399 한글 é 😀"), "{alone:?}");

        start(b, "watched", script, false);
        let mut watches = Vec::new();
        let read = read_all(b, "watched", || {
            if watches.len() < 100 {
                watches.push(b.watch("watched").unwrap());
            }
        });
        assert_eq!(
            plain_newlines(&read),
            plain_newlines(&alone),
            "a watcher must not change what the frontend reads"
        );
        // Within one run, everybody has the very same bytes.
        assert_eq!(b.tail("watched").unwrap(), read);
        let mut midway = 0;
        for w in &mut watches {
            let events = until_exited(&mut w.rx);
            let streamed = text_of(&events);
            assert_eq!(format!("{}{streamed}", w.snapshot), read);
            assert_eq!(events.iter().filter(|e| **e == WatchEvent::Exited).count(), 1);
            midway += usize::from(!w.snapshot.is_empty() && !streamed.is_empty());
        }
        assert!(midway > 0, "no watcher joined while output was running");
        // Too late for the stream: the last screen, and that it is over.
        let mut late = b.watch("watched").unwrap();
        assert_eq!(late.snapshot, read);
        assert_eq!(drain(&mut late.rx), vec![WatchEvent::Exited]);
        b.close("alone").unwrap();
        b.close("watched").unwrap();
    }

    /// A watcher that never reads costs the program nothing; it is told that it lagged and
    /// a new watch has the current screen.
    pub(crate) fn a_stuck_watcher_only_hurts_itself(b: &dyn PtyBackend) {
        start(b, "stuck", "read l; yes 0123456789 | head -c 8000000; echo DONE; read l", false);
        let mut stuck = b.watch("stuck").unwrap();
        b.write("stuck", "\n").unwrap();
        // The program gets to its end, and the frontend's queue still works after that.
        wait_tail(b, "stuck", "DONE");
        assert!(matches!(stuck.rx.try_recv(), Err(TryRecvError::Lagged(_))));
        let again = b.watch("stuck").unwrap();
        assert!(again.snapshot.contains("DONE"));
        assert!(again.snapshot.len() <= OUTPUT_BUFFER_MAX);
        while let Ok(Some(_)) = b.read("stuck") {}
        b.write("stuck", "bye\n").unwrap();
        assert!(read_all(b, "stuck", || {}).contains("bye"));
        b.close("stuck").unwrap();
    }

    /// A character split across two reads reaches a watcher whole, like the frontend.
    pub(crate) fn a_split_character_arrives_whole(b: &dyn PtyBackend) {
        start(b, "split", "printf 'x\\303'; read l; printf '\\251y'; read l", false);
        wait_tail(b, "split", "x");
        let mut w = b.watch("split").unwrap();
        assert_eq!(w.snapshot, "x");
        b.write("split", "\n").unwrap();
        // The terminal's echo of our newline cuts the character: both sides drop the same.
        let streamed = text_of(&until_text(&mut w.rx, "y"));
        assert_eq!(format!("x{streamed}"), b.tail("split").unwrap());
        let mut read = String::new();
        while let Ok(Some(c)) = b.read("split") {
            read.push_str(&c);
        }
        assert_eq!(read, format!("x{streamed}"));
        b.close("split").unwrap();

        // Without the echo it stays whole. The second half waits for the watcher.
        let script = "stty -echo; printf 'x\\303'; read l; printf '\\251y'; read l";
        start(b, "split2", script, false);
        wait_tail(b, "split2", "x");
        let mut w = b.watch("split2").unwrap();
        b.write("split2", "\n").unwrap();
        let streamed = text_of(&until_text(&mut w.rx, "y"));
        assert_eq!((w.snapshot.as_str(), streamed.as_str()), ("x", "éy"));
        b.close("split2").unwrap();
    }

    /// The new size comes before what the program draws for it. (It is logged when the resize
    /// is sent, so output still on its way for the old size could follow it; here the program
    /// is quiet by then.) Resizing to the same size is no event.
    pub(crate) fn resizes_keep_their_place_in_the_output(b: &dyn PtyBackend) {
        let script = "trap 'printf \"SIZE \"; stty size' WINCH; printf READY; \
            while :; do sleep 0.05; done";
        start(b, "size", script, false);
        let mut w = b.watch("size").unwrap();
        assert_eq!((w.cols, w.rows), (80, 24));
        let ready = until(&mut w.rx, "READY", |e| {
            format!("{}{}", w.snapshot, text_of(e)).contains("READY")
        });
        assert!(!ready.iter().any(|e| matches!(e, WatchEvent::Size(..))), "{ready:?}");
        b.resize("size", 40, 120).unwrap();
        b.resize("size", 40, 120).unwrap();
        let events = until_text(&mut w.rx, "SIZE 40 120");
        assert_eq!(events[0], WatchEvent::Size(120, 40), "{events:?}");
        assert_eq!(events.iter().filter(|e| matches!(e, WatchEvent::Size(..))).count(), 1);
        let now = b.watch("size").unwrap();
        assert_eq!((now.cols, now.rows), (120, 40));
        b.close("size").unwrap();
    }

    /// Closing or replacing a terminal ends its watchers; the same id can be watched again
    /// and shows the new program only.
    pub(crate) fn a_restart_ends_watchers_and_starts_clean(b: &dyn PtyBackend) {
        assert_eq!(b.watch("again").err().as_deref(), Some(PTY_NOT_FOUND));
        start(b, "again", "echo FIRST; read l", false);
        wait_tail(b, "again", "FIRST");
        let mut first = b.watch("again").unwrap();
        b.close("again").unwrap();
        assert_eq!(drain(&mut first.rx).last(), Some(&WatchEvent::Exited));
        assert_eq!(first.rx.try_recv(), Err(TryRecvError::Closed));
        assert_eq!(b.watch("again").err().as_deref(), Some(PTY_NOT_FOUND));

        start(b, "again", "echo SECOND; read l", false);
        wait_tail(b, "again", "SECOND");
        let mut second = b.watch("again").unwrap();
        assert!(!second.snapshot.contains("FIRST"), "{:?}", second.snapshot);

        // Replaced without a close in between.
        start(b, "again", "echo THIRD; read l", true);
        assert_eq!(until_exited(&mut second.rx).last(), Some(&WatchEvent::Exited));
        wait_tail(b, "again", "THIRD");
        let mut third = b.watch("again").unwrap();
        assert!(!third.snapshot.contains("SECOND"), "{:?}", third.snapshot);
        // This one ends by itself: its last output comes before Exited.
        b.write("again", "bye\n").unwrap();
        let events = until_exited(&mut third.rx);
        assert!(text_of(&events).contains("bye"), "{events:?}");
        b.close("again").unwrap();
    }

    /// Leaves `full` running a full-screen program whose "enter alternate screen" is no
    /// longer in the replay buffer; a watcher still learns about it.
    pub(crate) fn modes_survive_a_trimmed_buffer(b: &dyn PtyBackend) {
        let script = "printf '\\033[?1049h\\033[?2004h\\033[>1u'; \
            yes 0123456789 | head -c 1500000; echo DONE; read l";
        start(b, "full", script, false);
        wait_tail(b, "full", "DONE");
        let w = b.watch("full").unwrap();
        assert!(!w.snapshot.contains("\x1b["), "the buffer still has the start");
        assert_eq!(w.modes_at_start, Modes { decset: vec![1049, 2004], kitty_keyboard: 1 });
    }
}

#[cfg(all(test, not(target_os = "windows")))]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::time::{Duration, Instant};

    const HOOK: &str = "/res/claude-hooks/session-start.sh";
    const CTL: &str = "/res/bbarit-ctl.mjs";
    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    fn spec() -> ShellSpawnSpec {
        ShellSpawnSpec {
            terminal_id: "term-1".into(),
            work_dir: "/work/proj".into(),
            shell_type: Some("wsl".into()), // ignored off Windows
            scope_token: "1700000000000-0badc0de".into(),
        }
    }

    fn deps(github: bool) -> ShellEnvDeps {
        ShellEnvDeps {
            shell_work_dir: "/work/proj".into(),
            claude_hook: Some(HOOK.into()),
            ctl_path: Some(CTL.into()),
            term_token: Some(TOKEN.into()),
            username: "alice".into(),
            home: "/Users/alice".into(),
            nvm_node_bin: "/Users/alice/.nvm/versions/node/v22.1.0/bin".into(),
            env_file: Some(
                "# comment\n\nOPENAI_API_KEY=\"sk-quoted\"\n  EXTRA_SINGLE = 'x y' \nNOT_A_PAIR\nBBARIT_BOARD_DATABASE_URL=postgres://u:test@db/x\n"
                    .into(),
            ),
            github_env: if github {
                vec![
                    ("GH_TOKEN".into(), "gho_test".into()),
                    ("BBARIT_GITHUB_ACCOUNT".into(), "alice".into()),
                ]
            } else {
                Vec::new()
            },
        }
    }

    /// Keys the old inline create_shell removed from the inherited app env (macOS/Linux).
    /// GITHUB_TOKEN only when a GitHub account was resolved.
    const REMOVED_KEYS: [&str; 9] = [
        "BBARIT_BOARD_DATABASE_URL",
        "CLAUDECODE",
        "CLAUDE_CODE_CHILD_SESSION",
        "CLAUDE_CODE_ENTRYPOINT",
        "NO_COLOR",
        "COLOR",
        "FORCE_COLOR",
        "npm_config_prefix",
        "GITHUB_TOKEN",
    ];

    /// Keys the old inline create_shell set (macOS/Linux), with the values the deps above yield.
    fn expected_set(github: bool) -> BTreeMap<String, String> {
        let path = "/Users/alice/.nvm/versions/node/v22.1.0/bin:/Users/alice/.local/bin:\
/Users/alice/.opencode/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
        let mut m: BTreeMap<String, String> = [
            ("BBARIT_TERMINAL_ID", "term-1".to_string()),
            ("BBARIT_BRIDGE_PORT", crate::browser_bridge::BRIDGE_PORT.to_string()),
            ("BBARIT_TERM_TOKEN", TOKEN.to_string()),
            ("BBARIT_CLAUDE_HOOK", HOOK.to_string()),
            ("PAGER", "cat".into()),
            ("GIT_PAGER", "cat".into()),
            ("GH_PAGER", "cat".into()),
            ("BBARIT_TERM_SCOPE", "1700000000000-0badc0de".into()),
            ("BBARIT_CTL", CTL.into()),
            ("TERM", "xterm-256color".into()),
            ("COLORTERM", "truecolor".into()),
            ("LANG", "ko_KR.UTF-8".into()),
            ("LC_ALL", "ko_KR.UTF-8".into()),
            ("HOME", "/Users/alice".into()),
            ("USER", "alice".into()),
            ("PATH", path.into()),
            ("SHELL", "/bin/zsh".into()),
            ("NVM_DIR", "/Users/alice/.nvm".into()),
            ("OPENAI_API_KEY", "sk-quoted".into()),
            ("EXTRA_SINGLE", "x y".into()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        if github {
            m.insert("GH_TOKEN".into(), "gho_test".into());
            m.insert("BBARIT_GITHUB_ACCOUNT".into(), "alice".into());
        }
        m
    }

    fn env_map(cmd: &CommandBuilder) -> BTreeMap<String, String> {
        cmd.iter_full_env_as_str()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    /// Run the env step on a known "inherited" env so removals are observable.
    fn env_from_seed(github: bool) -> BTreeMap<String, String> {
        let mut cmd = CommandBuilder::new("/bin/zsh");
        cmd.env_clear();
        for key in REMOVED_KEYS {
            cmd.env(key, "inherited");
        }
        cmd.env("KEEP_ME", "inherited");
        cmd.env("PATH", "/inherited/bin");
        cmd.env("HOME", "/inherited/home");
        apply_shell_env(&mut cmd, &spec(), &deps(github), "xterm-256color");
        env_map(&cmd)
    }

    #[test]
    fn argv_and_cwd_match_old_create_shell() {
        let cmd = build_shell_command(&spec(), &deps(true)).unwrap();
        let argv: Vec<String> = cmd
            .get_argv()
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(argv, vec!["/bin/zsh", "-l"]);
        assert_eq!(cmd.get_cwd().map(|c| c.to_string_lossy().into_owned()), Some("/work/proj".into()));
    }

    #[test]
    fn env_is_exactly_inherited_minus_removed_plus_set() {
        let mut expected = expected_set(true);
        expected.insert("KEEP_ME".into(), "inherited".into());
        assert_eq!(env_from_seed(true), expected);
    }

    #[test]
    fn github_token_is_kept_when_no_account_resolved() {
        let mut expected = expected_set(false);
        expected.insert("KEEP_ME".into(), "inherited".into());
        expected.insert("GITHUB_TOKEN".into(), "inherited".into());
        assert_eq!(env_from_seed(false), expected);
    }

    #[test]
    fn full_builder_on_real_inherited_env_sets_and_removes_the_same_keys() {
        let env = env_map(&build_shell_command(&spec(), &deps(true)).unwrap());
        for (key, value) in expected_set(true) {
            assert_eq!(env.get(&key), Some(&value), "{key}");
        }
        for key in REMOVED_KEYS {
            assert!(!env.contains_key(key), "{key} should be removed");
        }
    }

    #[test]
    fn missing_hook_and_ctl_leave_their_keys_out() {
        let mut d = deps(false);
        d.claude_hook = None;
        d.ctl_path = None;
        d.term_token = None;
        d.env_file = None;
        let mut cmd = CommandBuilder::new("/bin/zsh");
        cmd.env_clear();
        cmd.env("BBARIT_TERM_TOKEN", "inherited");
        apply_shell_env(&mut cmd, &spec(), &d, "xterm-256color");
        let env = env_map(&cmd);
        for key in ["BBARIT_CLAUDE_HOOK", "BBARIT_CTL", "BBARIT_TERM_TOKEN", "OPENAI_API_KEY", "GH_TOKEN"] {
            assert!(!env.contains_key(key), "{key}");
        }
        assert_eq!(env.get("BBARIT_TERMINAL_ID").map(String::as_str), Some("term-1"));
    }

    #[test]
    fn env_file_and_github_account_override_earlier_values() {
        let mut d = deps(true);
        d.env_file = Some("PATH=/from/env/file\nGH_TOKEN=from_file\n".into());
        let mut cmd = CommandBuilder::new("/bin/zsh");
        apply_shell_env(&mut cmd, &spec(), &d, "xterm-256color");
        assert_eq!(cmd.get_env("PATH").and_then(|v| v.to_str()), Some("/from/env/file"));
        // The GitHub account is applied last, as before.
        assert_eq!(cmd.get_env("GH_TOKEN").and_then(|v| v.to_str()), Some("gho_test"));
    }

    // ─── PtySelection ───

    #[test]
    fn selection_defaults_to_in_process_and_resolves_lazily() {
        for setting in [None, Some("off"), Some("bogus")] {
            let sel = PtySelection::new(setting);
            // Nothing resolved yet: calls behave like an empty backend.
            assert_eq!(sel.read("x"), Err("PTY not found".to_string()));
            assert_eq!(sel.close("x"), Ok(()));
            assert!(sel.list().is_empty() && !sel.alive("x"));
            assert!(!sel.on_app_exit(ExitReason::Quit), "in-process exit sweep stays with the caller");
            assert_eq!(sel.recovered_list(), serde_json::json!([]));
            let info = sel.info();
            assert_eq!(info["kind"], "in-process");
            assert_eq!(info["recovered"], serde_json::json!([]));
            assert!(info["fallbackReason"].is_null(), "{setting:?}: {info}");
            // Test builds are debug builds: the holder is opt-in there.
            assert_eq!(info["defaultOn"], false, "{info}");
            assert_eq!(info["debugBuild"], true, "{info}");
        }
        let sel = PtySelection::new(None);
        let (tell, started) = mpsc::channel();
        sel.on_terminal_started(move |id| tell.send(id.to_string()).unwrap());
        sel.spawn(SpawnRequest {
            terminal_id: "s1".into(),
            cmd: sh("printf sel"),
            rows: 24,
            cols: 80,
            scope_token: TEST_SCOPE.into(),
            replace: false,
        })
        .unwrap();
        assert_eq!(sel.list().len(), 1);
        assert_eq!(started.try_iter().collect::<Vec<_>>(), ["s1"]);
        sel.close("s1").unwrap();
    }

    #[test]
    fn goodbye_reason_selection() {
        use ExitReason::*;
        // (keep_running, kill_all requested, handover) → reason
        assert_eq!(exit_goodbye_reason(true, false, false), Quit);
        assert_eq!(exit_goodbye_reason(false, false, false), KillAll);
        assert_eq!(exit_goodbye_reason(true, false, true), Handover);
        assert_eq!(exit_goodbye_reason(false, false, true), Handover, "updates keep terminals");
        assert_eq!(exit_goodbye_reason(true, true, false), KillAll, "the menu item wins");
        assert_eq!(exit_goodbye_reason(true, true, true), KillAll);
        assert_eq!((Quit.as_str(), Handover.as_str(), KillAll.as_str()), ("quit", "handover", "kill_all"));
    }

    #[test]
    fn pty_holder_is_on_by_default_in_release_but_debug_needs_explicit_on() {
        assert!(pty_holder_wanted(None, false, true));
        assert!(pty_holder_wanted(Some("on"), false, true));
        assert!(pty_holder_wanted(Some("bogus"), false, true), "only \"off\" opts out");
        assert!(!pty_holder_wanted(Some("off"), false, true));
        assert!(!pty_holder_wanted(None, true, true), "dev default stays in-process");
        assert!(!pty_holder_wanted(Some("off"), true, true));
        assert!(pty_holder_wanted(Some("on"), true, true));
    }

    #[test]
    fn pty_holder_is_never_wanted_off_unix() {
        // (setting, debug build): Windows has no holder whatever the setting says.
        for setting in [None, Some("on"), Some("off"), Some("bogus")] {
            for debug in [false, true] {
                assert!(!pty_holder_wanted(setting, debug, false), "{setting:?} debug={debug}");
            }
        }
    }

    #[test]
    fn keep_running_on_quit_defaults_true_but_debug_needs_explicit_true() {
        assert!(keep_running_on_quit(None, false));
        assert!(!keep_running_on_quit(Some(false), false));
        assert!(keep_running_on_quit(Some(true), false));
        assert!(!keep_running_on_quit(None, true), "dev default is kill_all");
        assert!(!keep_running_on_quit(Some(false), true));
        assert!(keep_running_on_quit(Some(true), true));
    }

    #[test]
    fn holder_failure_falls_back_to_in_process_with_the_reason() {
        let mut sel = PtySelection::new(Some("on"));
        // A run dir whose socket path can't fit sun_path: the holder is never started.
        sel.run_dir = Some(std::env::temp_dir().join("x".repeat(120)));
        let info = sel.info();
        assert_eq!(info["kind"], "in-process");
        let reason = info["fallbackReason"].as_str().unwrap();
        assert!(reason.contains("max 100"), "{reason}");
        assert!(sel.read("x").is_err());
        let _ = std::fs::remove_dir(std::env::temp_dir().join("x".repeat(120)));
    }

    // ─── InProcessBackend ───

    fn sh(script: &str) -> CommandBuilder {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-c");
        cmd.arg(script);
        cmd
    }

    // Deliberately not a well-formed scope token: close() must never sweep real processes.
    const TEST_SCOPE: &str = "test-scope";

    fn spawn(backend: &InProcessBackend, id: &str, script: &str) {
        backend
            .spawn(SpawnRequest {
                terminal_id: id.into(),
                cmd: sh(script),
                rows: 24,
                cols: 80,
                scope_token: TEST_SCOPE.into(),
                replace: false,
            })
            .unwrap();
    }

    #[test]
    fn utf8_erase_is_on_and_no_other_tty_setting_changes() {
        let plain = native_pty_system().openpty(PtySize::default()).unwrap();
        let ours = open_pty(24, 80).unwrap();
        let (plain, ours) = (
            utf8_erase_test::termios(&*plain.master),
            utf8_erase_test::termios(&*ours.master),
        );
        assert_eq!(ours.c_iflag, plain.c_iflag | libc::IUTF8);
        assert_eq!(ours.c_oflag, plain.c_oflag);
        assert_eq!(ours.c_cflag, plain.c_cflag);
        assert_eq!(ours.c_lflag, plain.c_lflag);
        assert_eq!(ours.c_cc, plain.c_cc);
    }

    #[test]
    fn utf8_erase_is_on_in_a_started_terminal() {
        let b = InProcessBackend::default();
        spawn(&b, "t-iutf8", "sleep 30");
        let on = utf8_erase_test::is_on(&*b.ptys.lock().unwrap()["t-iutf8"].master);
        b.close("t-iutf8").unwrap();
        assert!(on);
    }

    #[test]
    fn backspace_erases_a_whole_character_in_a_line_reading_program() {
        utf8_erase_test::backspace_erases_a_whole_character(&InProcessBackend::default());
    }

    #[test]
    fn unknown_terminal_keeps_the_frontend_error_strings() {
        let b = InProcessBackend::default();
        assert_eq!(b.read("nope"), Err("PTY not found".to_string()));
        assert_eq!(b.write("nope", "x"), Err("PTY not found".to_string()));
        assert_eq!(b.resize("nope", 10, 10), Err("PTY not found".to_string()));
        assert_eq!(b.tail("nope"), Err("PTY not found".to_string()));
        assert_eq!(b.idle_ms("nope"), Err("PTY not found".to_string()));
        assert_eq!(b.pid("nope"), Err("PTY not found".to_string()));
        assert!(!b.alive("nope"));
        assert_eq!(b.close("nope"), Ok(()));
        assert!(b.list().is_empty());
    }

    #[test]
    fn output_is_pulled_then_disconnected_and_kept_in_tail() {
        let b = InProcessBackend::default();
        // "é" is split across two printf writes to exercise UTF-8 reassembly.
        spawn(&b, "t1", "printf 'hi \\303'; printf '\\251 done'");
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut out = String::new();
        let end = loop {
            assert!(Instant::now() < deadline, "no disconnect; got {out:?}");
            match b.read("t1") {
                Ok(Some(chunk)) => out.push_str(&chunk),
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                Err(e) => break e,
            }
        };
        assert_eq!(end, "PTY disconnected");
        assert!(out.contains("hi é done"), "{out:?}");
        assert!(!b.alive("t1"));
        assert!(b.tail("t1").unwrap().contains("hi é done"));
        assert!(b.pid("t1").unwrap().is_some());
        assert!(b.idle_ms("t1").is_ok());
        let list = b.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "t1");
        assert_eq!(list[0].scope_token, TEST_SCOPE);
        b.close("t1").unwrap();
        assert!(b.list().is_empty());
    }

    #[test]
    fn attach_snapshot_takes_the_buffer_and_drains_the_queue() {
        let b = InProcessBackend::default();
        spawn(&b, "t3", "printf 'one\\n'; read l; printf 'two:%s\\n' \"$l\"; sleep 30");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !b.tail("t3").unwrap().contains("one") {
            assert!(Instant::now() < deadline, "no output");
            std::thread::sleep(Duration::from_millis(20));
        }
        // tail() is a read-only copy: the queue still holds "one".
        assert!(b.tail("t3").unwrap().contains("one"));
        // A webview reload replays the snapshot; read() must not hand "one" over again.
        let snap = b.attach_snapshot("t3").unwrap();
        assert!(snap.contains("one"), "{snap:?}");
        assert_eq!(b.read("t3"), Ok(None));
        b.write("t3", "x\n").unwrap();
        let mut out = String::new();
        while !out.contains("two:x") {
            assert!(Instant::now() < deadline, "no echo; got {out:?}");
            if let Ok(Some(chunk)) = b.read("t3") {
                out.push_str(&chunk);
            } else {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        assert!(!out.contains("one"), "{out:?}");
        assert_eq!(b.attach_snapshot("nope"), Err("PTY not found".to_string()));
        b.close("t3").unwrap();
    }

    // ─── watch ───

    #[test]
    fn watch_snapshot_and_stream_are_the_full_output() {
        watch_test::snapshot_and_stream_are_the_full_output(&InProcessBackend::default());
    }

    #[test]
    fn watch_a_stuck_watcher_only_hurts_itself() {
        watch_test::a_stuck_watcher_only_hurts_itself(&InProcessBackend::default());
    }

    #[test]
    fn watch_a_split_character_arrives_whole() {
        watch_test::a_split_character_arrives_whole(&InProcessBackend::default());
    }

    #[test]
    fn watch_resizes_keep_their_place_in_the_output() {
        watch_test::resizes_keep_their_place_in_the_output(&InProcessBackend::default());
    }

    #[test]
    fn watch_a_restart_ends_watchers_and_starts_clean() {
        watch_test::a_restart_ends_watchers_and_starts_clean(&InProcessBackend::default());
    }

    #[test]
    fn watch_modes_survive_a_trimmed_buffer() {
        let b = InProcessBackend::default();
        watch_test::modes_survive_a_trimmed_buffer(&b);
        b.close("full").unwrap();
    }

    #[test]
    fn watch_through_the_selection() {
        let sel = PtySelection::new(None);
        assert_eq!(sel.watch("x").err().as_deref(), Some("PTY not found"));
        watch_test::a_split_character_arrives_whole(&{
            sel.resolve();
            sel
        });
    }

    /// Hands out the given chunks one read at a time, like a PTY.
    struct ChunkReader(mpsc::Receiver<Vec<u8>>);

    impl Read for ChunkReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let Ok(chunk) = self.0.recv() else { return Ok(0) };
            buf[..chunk.len()].copy_from_slice(&chunk);
            Ok(chunk.len())
        }
    }

    #[test]
    fn watchers_racing_the_reader_miss_and_repeat_nothing() {
        let log = Arc::new(Mutex::new(OutputLog::new(24, 80)));
        let alive = Arc::new(AtomicBool::new(true));
        let (queue, _rx) = new_output_channel();
        let (chunks, reader) = mpsc::sync_channel(4096);
        spawn_utf8_reader_thread(
            Box::new(ChunkReader(reader)),
            queue,
            Arc::clone(&alive),
            Arc::clone(&log),
            Arc::new(Mutex::new(Instant::now())),
        );
        watch_test::race_watchers(
            |all| {
                for chunk in all {
                    chunks.send(chunk).unwrap();
                }
                drop(chunks);
                while alive.load(Ordering::Relaxed) {
                    thread::sleep(Duration::from_millis(1));
                }
            },
            || lock_log(&log).watch(),
        );
    }

    #[test]
    fn modes_at_start_are_those_before_the_first_byte_of_the_snapshot() {
        let modes = |decset: &[u16]| Modes { decset: decset.to_vec(), kitty_keyboard: 0 };
        let filler = "x".repeat(OUTPUT_BUFFER_MAX * 3 / 4);
        let mut log = OutputLog::new(24, 80);
        // Untrimmed: the switch is in the snapshot, and the shell history before it must be
        // drawn on the main screen.
        log.push("$ vim\r\n\x1b[?1049h\x1b[?1000h");
        assert_eq!(log.watch().modes_at_start, modes(&[]));
        log.push(&filler);
        assert_eq!(log.watch().modes_at_start, modes(&[]));
        // Trimmed past it.
        log.push(&filler);
        let w = log.watch();
        assert!(w.snapshot.starts_with('x'));
        assert_eq!(w.modes_at_start, modes(&[1000, 1049]));
        // A change still in the buffer is left to the snapshot...
        log.push("\x1b[?1049l$ \x1b[?2004h");
        assert_eq!(log.watch().modes_at_start, modes(&[1000, 1049]));
        // ...until a second trim drops it as well.
        log.push(&filler);
        log.push(&filler);
        let w = log.watch();
        assert!(!w.snapshot.contains('\x1b'));
        assert_eq!(w.modes_at_start, modes(&[1000, 2004]));
    }

    #[test]
    fn a_mode_switch_cut_in_two_counts_once_its_rest_is_dropped() {
        let sequence = "\x1b[?1049h";
        for inside in 1..sequence.len() {
            let mut log = OutputLog::new(24, 80);
            // One push of exactly two halves, the cut `inside` bytes into the sequence.
            let half = OUTPUT_BUFFER_MAX / 2 + 1;
            let before = "a".repeat(half - inside);
            let after = "b".repeat(half + inside - sequence.len());
            log.push(&format!("{before}{sequence}{after}"));
            let w = log.watch();
            assert_eq!(w.snapshot, format!("{}{after}", &sequence[inside..]));
            assert_eq!(w.modes_at_start, Modes::default(), "cut at {inside}");
            log.push(&"c".repeat(half));
            assert_eq!(log.watch().modes_at_start.decset, vec![1049], "cut at {inside}");
        }
    }

    /// The buffer is what the frontend re-attaches from: it must be exactly what it was
    /// before there were watchers, whatever the output looks like.
    #[test]
    fn the_replay_buffer_is_trimmed_as_before() {
        let mut stream = watch_test::MixedStream::new(7);
        let mut decoder = Utf8Reassembler::default();
        let mut log = OutputLog::new(24, 80);
        let mut expected = String::new();
        // Everything so far, and the modes after the part that is no longer in the buffer.
        let (mut all, mut fed, mut before) = (String::new(), 0, ModeTracker::default());
        let mut trims = 0;
        for step in 0..700 {
            let bytes = stream.chunk(16 * 1024);
            decoder.push(&bytes, &mut |s| {
                let len = expected.len();
                watch_test::append_as_before_watchers(&mut expected, &s);
                trims += usize::from(expected.len() < len);
                log.push(&s);
                all.push_str(&s);
                true
            });
            assert!(log.text() == expected, "step {step}: the buffer differs");
            let w = log.watch();
            assert!(w.snapshot == expected, "step {step}: the snapshot differs");
            let start = all.len() - expected.len();
            before.feed(&all.as_bytes()[fed..start]);
            fed = start;
            assert_eq!(w.modes_at_start, before.snapshot(), "step {step}");
        }
        assert!(trims >= 5, "only {trims} trims");

        // The cut lands right after `ESC [`, and nothing after it ends that sequence.
        let half = OUTPUT_BUFFER_MAX / 2 + 3;
        let data = format!("{}\x1b[{}", "a".repeat(half - 2), "한".repeat(half / 3));
        let (mut log, mut expected) = (OutputLog::new(24, 80), String::new());
        log.push(&data);
        watch_test::append_as_before_watchers(&mut expected, &data);
        assert!(log.text() == expected && expected.len() >= OUTPUT_BUFFER_MAX / 2);
    }

    /// A terminal the OS refuses to resize.
    struct StuckMaster;

    impl portable_pty::MasterPty for StuckMaster {
        fn resize(&self, _: PtySize) -> Result<(), anyhow::Error> {
            Err(anyhow::anyhow!("no resize"))
        }
        fn get_size(&self) -> Result<PtySize, anyhow::Error> {
            Ok(PtySize::default())
        }
        fn try_clone_reader(&self) -> Result<Box<dyn Read + Send>, anyhow::Error> {
            Err(anyhow::anyhow!("no reader"))
        }
        fn take_writer(&self) -> Result<Box<dyn Write + Send>, anyhow::Error> {
            Err(anyhow::anyhow!("no writer"))
        }
        fn process_group_leader(&self) -> Option<libc::pid_t> {
            None
        }
        fn as_raw_fd(&self) -> Option<std::os::unix::io::RawFd> {
            None
        }
    }

    #[test]
    fn a_failed_resize_is_taken_back() {
        let b = InProcessBackend::default();
        spawn(&b, "rs", "read l");
        // Kept open, so the program does not see a hangup.
        let _real = std::mem::replace(
            &mut b.ptys.lock().unwrap().get_mut("rs").unwrap().master,
            Box::new(StuckMaster),
        );
        let mut w = b.watch("rs").unwrap();
        assert_eq!(b.resize("rs", 40, 120), Err("no resize".to_string()));
        assert_eq!(
            watch_test::drain(&mut w.rx),
            vec![WatchEvent::Size(120, 40), WatchEvent::Size(80, 24)]
        );
        let now = b.watch("rs").unwrap();
        assert_eq!((now.cols, now.rows), (80, 24));
        b.close("rs").unwrap();
    }

    #[test]
    fn an_unwatched_terminal_builds_no_events() {
        let mut log = OutputLog::new(24, 80);
        let unbuilt = || -> WatchEvent { panic!("event built for nobody") };
        log.push("a");
        assert!(log.watchers.is_none());
        log.publish(unbuilt);
        let w = log.watch();
        log.push("b");
        assert!(log.watchers.is_some());
        // The last watcher left: the next event is not built and the channel goes away.
        drop(w);
        log.publish(unbuilt);
        assert!(log.watchers.is_none());
        assert_eq!(log.text(), "ab");
        log.end();
        assert_eq!(watch_test::drain(&mut log.watch().rx), vec![WatchEvent::Exited]);
        assert!(log.watchers.is_none());
    }

    #[test]
    fn a_watcher_lags_only_past_the_channel_capacity() {
        use tokio::sync::broadcast::error::TryRecvError;
        let mut log = OutputLog::new(24, 80);
        let mut slow = log.watch();
        let mut fast = log.watch();
        for i in 0..WATCH_CAPACITY {
            log.push(&format!("{i};"));
            assert_eq!(watch_test::text(&mut fast.rx), format!("{i};"));
        }
        let mut other = log.watch();
        log.push("x");
        assert_eq!(slow.rx.try_recv(), Err(TryRecvError::Lagged(1)));
        assert_eq!(watch_test::text(&mut fast.rx), "x", "others are unaffected");
        assert_eq!(watch_test::text(&mut other.rx), "x");
    }

    #[test]
    fn write_resize_and_close_a_running_shell() {
        let b = InProcessBackend::default();
        spawn(&b, "t2", "read line; echo \"got:$line\"; sleep 30");
        assert!(b.alive("t2"));
        b.resize("t2", 40, 120).unwrap();
        b.write("t2", "ping\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut out = String::new();
        while !out.contains("got:ping") {
            assert!(Instant::now() < deadline, "no echo; got {out:?}");
            if let Ok(Some(chunk)) = b.read("t2") {
                out.push_str(&chunk);
            } else {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let pid = b.pid("t2").unwrap().expect("shell pid");
        b.close("t2").unwrap();
        assert_eq!(b.read("t2"), Err("PTY not found".to_string()));
        assert!(!b.alive("t2"));
        // close() reaps in the background; the shell must be gone shortly after.
        let deadline = Instant::now() + Duration::from_secs(10);
        while std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
        {
            assert!(Instant::now() < deadline, "shell {pid} survived close");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
