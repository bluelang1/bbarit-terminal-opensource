//! The way in from the internet: one cloudflared process of our own that forwards a temporary
//! public address to the share port and nothing else.
//!
//! It is ours from start to end. The address is read only from its own error output, it is killed
//! through its process handle, and one left behind by a crash is killed only when the recorded
//! process still has our command line. It is never looked up or killed by name.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::future::Future;
use std::io::{BufRead as _, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

const URL_TIMEOUT: Duration = Duration::from_secs(40);
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const WATCH_EVERY: Duration = Duration::from_millis(250);
const MAX_REASON_CHARS: usize = 300;

#[cfg(debug_assertions)]
const FILE_STEM: &str = "share-tunnel.dev";
#[cfg(not(debug_assertions))]
const FILE_STEM: &str = "share-tunnel";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TunnelError {
    /// cloudflared is not installed.
    Missing,
    /// It runs but gave no address in time.
    Timeout,
    /// It did not start, or ended before it gave an address.
    Failed(String),
    /// Nobody wants it any more.
    Cancelled,
    /// The app is quitting.
    Closed,
}

/// Is cloudflared there? For the install help.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelCheck {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

pub struct Tunnel {
    /// Public host name, without scheme.
    pub host: String,
    /// Fires when the process ends by itself; closes without a word when we stopped it.
    pub gone: oneshot::Receiver<()>,
}

/// How far looking for cloudflared goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    /// Everywhere; the login shell may take its time.
    ToStart,
    /// Everywhere, but not for long.
    Thorough,
    /// Only in folders. Starts no shell, so it can be repeated.
    Quick,
}

type Find = Arc<dyn Fn(Look) -> Option<PathBuf> + Send + Sync>;

/// Runs at most one tunnel.
pub struct Launcher {
    find: Find,
    /// For the pid file and an empty cloudflared config.
    dir: PathBuf,
    url_timeout: Duration,
    slot: Arc<Mutex<Slot>>,
}

#[derive(Default)]
struct Slot {
    /// The app is quitting: nothing may start any more.
    closed: bool,
    child: Option<Child>,
    /// Tells a watcher whether the child is still the one it watches.
    started: u64,
    pid_file: PathBuf,
}

/// The process we started, as a later run finds it.
#[derive(Serialize, Deserialize)]
struct Record {
    pid: u32,
    port: u16,
}

impl Slot {
    /// Safe at any time: the handle knows whether the process was already collected, so this
    /// never hits a stranger that got its pid.
    fn kill(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&self.pid_file);
        }
    }
}

fn lock(slot: &Mutex<Slot>) -> MutexGuard<'_, Slot> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Launcher {
    /// `dir`: the app's folder, ~/.config/octo.
    pub fn new(dir: PathBuf) -> Self {
        let own = dir.join("bin");
        Self::with(dir, Arc::new(move |look| find_cloudflared(&own, look)), URL_TIMEOUT)
    }

    pub(super) fn with(dir: PathBuf, find: Find, url_timeout: Duration) -> Self {
        let pid_file = dir.join(format!("{FILE_STEM}.json"));
        Self { find, dir, url_timeout, slot: Arc::new(Mutex::new(Slot { pid_file, ..Slot::default() })) }
    }

    /// Starts cloudflared for a loopback port and waits for its public address, or until
    /// `cancelled` is done; then the process is gone when this returns.
    pub async fn start(&self, port: u16, cancelled: impl Future<Output = ()>) -> Result<Tunnel, TunnelError> {
        let (find, slot, dir) = (self.find.clone(), self.slot.clone(), self.dir.clone());
        let started = tokio::task::spawn_blocking(move || {
            let program = find(Look::ToStart).ok_or(TunnelError::Missing)?;
            launch(&slot, &dir, &program, port)
        });
        // Never given up half way: the process would run on with nobody to stop it.
        let (id, mut news) = started.await.map_err(|e| TunnelError::Failed(e.to_string()))??;
        let answer = tokio::select! {
            biased;
            () = cancelled => {
                self.stop();
                return Err(TunnelError::Cancelled);
            }
            answer = tokio::time::timeout(self.url_timeout, news.recv()) => answer,
        };
        let error = match answer {
            Ok(Some(News::Host(host))) => {
                let (tell, gone) = oneshot::channel();
                tokio::spawn(watch(self.slot.clone(), id, tell));
                return Ok(Tunnel { host, gone });
            }
            Ok(Some(News::Ended(reason))) => TunnelError::Failed(reason),
            Ok(None) => TunnelError::Failed("cloudflared ended".into()),
            Err(_) => TunnelError::Timeout,
        };
        self.stop();
        Err(error)
    }

    pub fn stop(&self) {
        lock(&self.slot).kill();
    }

    /// Stops the tunnel and starts none again. For the app's exit.
    pub fn close(&self) {
        let mut slot = lock(&self.slot);
        slot.closed = true;
        slot.kill();
    }

    /// Kills the tunnel an earlier run left behind when it crashed.
    pub fn kill_leftover(&self) {
        kill_leftover(&lock(&self.slot));
    }

    /// Looks for cloudflared and asks for its version. Opens no tunnel.
    pub async fn check(&self, look: Look) -> TunnelCheck {
        let find = self.find.clone();
        let Some(path) = tokio::task::spawn_blocking(move || find(look)).await.ok().flatten() else {
            return TunnelCheck { installed: false, path: None, version: None };
        };
        let mut command = crate::common::no_window_async_command(&path);
        command.arg("--version").stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        let output = tokio::time::timeout(CHECK_TIMEOUT, command.output()).await;
        let version = output.ok().and_then(Result::ok).and_then(|out| {
            let text = String::from_utf8_lossy(&out.stdout);
            let line: String = text.lines().next()?.trim().chars().take(100).collect();
            (!line.is_empty()).then_some(line)
        });
        TunnelCheck { installed: true, path: Some(path.to_string_lossy().into_owned()), version }
    }
}

impl Drop for Launcher {
    fn drop(&mut self) {
        self.close();
    }
}

fn origin(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn launch(
    slot: &Mutex<Slot>,
    dir: &Path,
    program: &Path,
    port: u16,
) -> Result<(u64, mpsc::UnboundedReceiver<News>), TunnelError> {
    let failed = |e: std::io::Error| TunnelError::Failed(e.to_string());
    let mut slot = lock(slot);
    if slot.closed {
        return Err(TunnelError::Closed);
    }
    slot.kill();
    kill_leftover(&slot);

    std::fs::create_dir_all(dir).map_err(failed)?;
    // Without this, cloudflared reads the user's own config, whose ingress rules would put other
    // services of this computer behind our public address.
    let config = dir.join(format!("{FILE_STEM}.yml"));
    std::fs::write(&config, "").map_err(failed)?;

    let mut child = command(program, &config, port).spawn().map_err(failed)?;
    let record = serde_json::to_string(&Record { pid: child.id(), port }).unwrap_or_default();
    let written = std::fs::write(&slot.pid_file, record);
    let stderr = child.stderr.take();
    slot.child = Some(child);
    slot.started += 1;
    // Not without the record: after a crash nobody would find the process.
    if let Err(e) = written {
        slot.kill();
        return Err(failed(e));
    }
    let (news, receiver) = mpsc::unbounded_channel();
    if let Some(stderr) = stderr {
        std::thread::spawn(move || read_output(stderr, &news));
    }
    Ok((slot.started, receiver))
}

fn command(program: &Path, config: &Path, port: u16) -> Command {
    let mut command = crate::common::no_window_command(program);
    command.arg("tunnel").arg("--config").arg(config);
    command.args(["--url", &origin(port), "--no-autoupdate", "--metrics", "127.0.0.1:0"]);
    // The app may itself run inside one of its tabs; closing that tab must not take this along.
    for name in [crate::SCOPE_ENV, "BBARIT_TERMINAL_ID", "BBARIT_TERM_TOKEN"] {
        command.env_remove(name);
    }
    // cloudflared takes any option from the environment too, such as a named tunnel.
    for (name, _) in std::env::vars_os().filter(|(name, _)| is_cloudflared_option(name)) {
        command.env_remove(name);
    }
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    command
}

fn is_cloudflared_option(name: &OsStr) -> bool {
    name.to_str().is_some_and(|name| name.to_ascii_uppercase().starts_with("TUNNEL_"))
}

enum News {
    Host(String),
    /// Its last words.
    Ended(String),
}

/// Reads to the end even when nobody is interested any more: cloudflared must not get stuck on, or
/// die of, a pipe nobody empties.
fn read_output(output: impl Read, news: &mpsc::UnboundedSender<News>) {
    let mut output = BufReader::new(output);
    let (mut line, mut last) = (Vec::new(), String::new());
    while matches!(output.read_until(b'\n', &mut line), Ok(1..)) {
        let text = String::from_utf8_lossy(&line);
        if let Some(host) = public_host(&text) {
            let _ = news.send(News::Host(host));
        }
        if !text.trim().is_empty() {
            last = text.trim().chars().take(MAX_REASON_CHARS).collect();
        }
        line.clear();
    }
    let _ = news.send(News::Ended(last));
}

/// The tunnel's host name in a line such as `|  https://some-words.trycloudflare.com  |`.
fn public_host(line: &str) -> Option<String> {
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"https://([a-z0-9-]+\.trycloudflare\.com)(?:[^a-z0-9.-]|$)").expect("a valid pattern")
    });
    let hosts = URL.captures_iter(line).map(|found| found[1].to_string());
    // The service that hands out tunnels; error messages name it.
    hosts.into_iter().find(|host| host != "api.trycloudflare.com")
}

async fn watch(slot: Arc<Mutex<Slot>>, id: u64, tell: oneshot::Sender<()>) {
    loop {
        tokio::time::sleep(WATCH_EVERY).await;
        let mut slot = lock(&slot);
        if slot.started != id {
            return;
        }
        let Some(child) = &mut slot.child else {
            return;
        };
        if !matches!(child.try_wait(), Ok(None)) {
            slot.kill();
            let _ = tell.send(());
            return;
        }
    }
}

fn kill_leftover(slot: &Slot) {
    if slot.child.is_some() {
        return; // the file is about the one that runs now
    }
    let Ok(text) = std::fs::read_to_string(&slot.pid_file) else {
        return;
    };
    if let Ok(Record { pid, port }) = serde_json::from_str(&text) {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
        let pid = Pid::from_u32(pid);
        let mut system = System::new();
        let what = ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always);
        system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, what);
        if let Some(process) = system.process(pid).filter(|p| is_our_command(p.cmd(), port)) {
            crate::safe_eprintln!("[share] stopping the tunnel an earlier run left behind (pid {pid})");
            process.kill();
        }
    }
    let _ = std::fs::remove_file(&slot.pid_file);
}

/// Our exact address right after `--url`, on a cloudflared.
fn is_our_command(args: &[std::ffi::OsString], port: u16) -> bool {
    let origin = origin(port);
    let named = |arg: &std::ffi::OsString| {
        Path::new(arg).file_stem().is_some_and(|name| name.eq_ignore_ascii_case("cloudflared"))
    };
    args.iter().any(named) && args.windows(2).any(|pair| pair[0] == "--url" && *pair[1] == *origin)
}

#[cfg(not(windows))]
const PROGRAM: &str = "cloudflared";
#[cfg(windows)]
const PROGRAM: &str = "cloudflared.exe";

/// The usual install places first: an app started from the Dock has a short PATH. `own`: where
/// scripts/install-cloudflared.sh puts it.
fn find_cloudflared(own: &Path, look: Look) -> Option<PathBuf> {
    #[cfg(not(windows))]
    let usual = ["/opt/homebrew/bin", "/usr/local/bin", super::install::LINUXBREW_DIR].map(PathBuf::from);
    #[cfg(windows)]
    let usual = [
        r"C:\Program Files\cloudflared".into(),
        r"C:\Program Files (x86)\cloudflared".into(),
        r"C:\ProgramData\chocolatey\bin".into(),
        // winget adds this one to the PATH, but not to that of an app that runs already.
        PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join(r"Microsoft\WinGet\Links"),
    ];
    let path = std::env::var_os("PATH").unwrap_or_default();
    find_in(usual.into_iter().chain(std::env::split_paths(&path))).or_else(|| own_copy(own)).or_else(|| match look {
        Look::ToStart => ask_login_shell(),
        Look::Thorough => ask_login_shell_within(CHECK_TIMEOUT),
        Look::Quick => None,
    })
}

/// The file, its folder and the app's folder around that must each be real, no link, belong to
/// this user, and be writable by nobody else.
#[cfg(unix)]
fn own_copy(dir: &Path) -> Option<PathBuf> {
    copy_of(dir, unsafe { libc::geteuid() })
}

#[cfg(unix)]
fn copy_of(dir: &Path, user: u32) -> Option<PathBuf> {
    use std::fs::Metadata;
    use std::os::unix::fs::MetadataExt as _;
    let only_ours = |path: &Path, kind: fn(&Metadata) -> bool| {
        // Of the entry itself, so a link is neither a file nor a folder.
        let found = std::fs::symlink_metadata(path);
        found.is_ok_and(|found| kind(&found) && found.uid() == user && found.mode() & 0o022 == 0)
    };
    let file = dir.join(PROGRAM);
    let ours = only_ours(dir.parent()?, Metadata::is_dir) && only_ours(dir, Metadata::is_dir);
    (ours && only_ours(&file, Metadata::is_file)).then_some(file)
}

/// The script does not run there.
#[cfg(not(unix))]
fn own_copy(_dir: &Path) -> Option<PathBuf> {
    None
}

fn find_in(dirs: impl Iterator<Item = PathBuf>) -> Option<PathBuf> {
    // A relative entry would depend on the folder the app was started in.
    dirs.filter(|dir| dir.is_absolute()).map(|dir| dir.join(PROGRAM)).find(|file| file.is_file())
}

#[cfg(not(windows))]
fn ask_login_shell() -> Option<PathBuf> {
    let output = crate::common::no_window_command("/bin/sh")
        .args(["-lc", "command -v cloudflared"])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let path = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
    (path.is_absolute() && path.is_file()).then_some(path)
}

#[cfg(windows)]
fn ask_login_shell() -> Option<PathBuf> {
    None
}

/// The same, but a profile that takes long or waits for something is given up.
#[cfg(not(windows))]
fn ask_login_shell_within(limit: Duration) -> Option<PathBuf> {
    let mut command = crate::common::no_window_command("/bin/sh");
    command.args(["-lc", "command -v cloudflared"]);
    let path = PathBuf::from(first_line_within(command, limit)?.trim());
    (path.is_absolute() && path.is_file()).then_some(path)
}

#[cfg(windows)]
fn ask_login_shell_within(_limit: Duration) -> Option<PathBuf> {
    None
}

/// What the command says first. Neither it nor what it started runs on after this, nor after
/// `limit`: a child that hangs would also keep the thread below waiting.
#[cfg(not(windows))]
fn first_line_within(mut command: Command, limit: Duration) -> Option<String> {
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let group = child.id() as i32;
    let output = child.stdout.take();
    let (tell, heard) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = output.map(|output| BufReader::new(output).read_line(&mut line));
        let _ = tell.send(line);
    });
    let line = heard.recv_timeout(limit).ok();
    // Before `wait`: until then nobody else can have this number.
    unsafe { libc::kill(-group, libc::SIGKILL) };
    let _ = child.kill();
    let _ = child.wait();
    line
}

#[cfg(all(test, unix))]
pub(super) mod tests {
    use super::*;
    use std::future::{pending, ready};
    use std::os::unix::fs::PermissionsExt as _;
    use std::time::Instant;

    /// Prints an address the way cloudflared does, then runs until it is killed.
    pub const GOOD: &str = "echo 'INF Requesting new quick Tunnel on trycloudflare.com...' >&2
echo 'INF |  https://two-calm-words.trycloudflare.com  |' >&2
while :; do sleep 0.1; done";

    /// A folder with a `cloudflared` that is a shell script; gone with everything it started.
    pub struct Fake {
        pub dir: PathBuf,
    }

    impl Fake {
        pub fn new(script: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("bbarit-share-tunnel-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(dir.join("run")).unwrap();
            let me = Self { dir };
            me.script(script);
            me
        }

        pub fn script(&self, script: &str) {
            let file = self.dir.join(PROGRAM);
            // It notes its arguments and environment, so tests can look at them.
            let notes = self.dir.display();
            let text = format!("#!/bin/sh\necho \"$@\" > '{notes}/args'\nenv > '{notes}/env'\n{script}\n");
            std::fs::write(&file, text).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        pub fn launcher(&self, url_timeout: Duration) -> Launcher {
            let dirs = [self.dir.join("not-here"), self.dir.clone()];
            Launcher::with(self.dir.join("run"), Arc::new(move |_| find_in(dirs.clone().into_iter())), url_timeout)
        }

        pub fn pid_file(&self) -> PathBuf {
            self.dir.join(format!("run/{FILE_STEM}.json"))
        }

        pub fn pid(&self) -> Option<u32> {
            let text = std::fs::read_to_string(self.pid_file()).ok()?;
            Some(serde_json::from_str::<Record>(&text).ok()?.pid)
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    pub fn runs(pid: u32) -> bool {
        // Signal 0 only asks.
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    const PATIENCE: Duration = Duration::from_secs(10);

    #[test]
    fn only_a_tunnels_own_address_counts() {
        let host = |line: &str| public_host(line);
        assert_eq!(host("|  https://a-b-1.trycloudflare.com  |").as_deref(), Some("a-b-1.trycloudflare.com"));
        assert_eq!(host("https://a.trycloudflare.com").as_deref(), Some("a.trycloudflare.com"));
        for line in [
            r#"ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp"#,
            "https://a.trycloudflare.com.example.org",
            "http://a.trycloudflare.com",
            "https://example.org",
            "",
        ] {
            assert_eq!(host(line), None, "{line}");
        }
    }

    #[tokio::test]
    async fn a_tunnel_starts_with_our_options_only_and_dies_on_stop() {
        let fake = Fake::new(GOOD);
        let launcher = fake.launcher(PATIENCE);
        let tunnel = launcher.start(43210, pending()).await.unwrap();
        assert_eq!(tunnel.host, "two-calm-words.trycloudflare.com");
        let args = std::fs::read_to_string(fake.dir.join("args")).unwrap();
        let config = fake.dir.join(format!("run/{FILE_STEM}.yml"));
        assert_eq!(
            args.trim(),
            format!("tunnel --config {} --url http://127.0.0.1:43210 --no-autoupdate --metrics 127.0.0.1:0", config.display())
        );
        assert_eq!(std::fs::read(config).unwrap(), b"");

        let pid = fake.pid().unwrap();
        assert!(runs(pid));
        launcher.stop();
        assert!(!runs(pid) && !fake.pid_file().exists());
        assert!(tunnel.gone.await.is_err(), "stopping it is not losing it");

        launcher.close();
        assert_eq!(launcher.start(43210, pending()).await.err(), Some(TunnelError::Closed));
        assert!(!fake.pid_file().exists());
    }

    #[test]
    fn the_environment_carries_no_tab_and_no_cloudflared_options() {
        let command = command(Path::new("cloudflared"), Path::new("c.yml"), 1);
        let removed: Vec<_> = command.get_envs().filter(|(_, value)| value.is_none()).map(|(name, _)| name).collect();
        assert!(removed.contains(&OsStr::new("BBARIT_TERM_SCOPE")), "{removed:?}");
        assert!(command.get_envs().all(|(_, value)| value.is_none()));
        assert!(is_cloudflared_option(OsStr::new("TUNNEL_TOKEN")));
        assert!(!is_cloudflared_option(OsStr::new("PATH")));
    }

    #[tokio::test]
    async fn no_address_is_an_error_and_leaves_no_process() {
        let fake = Fake::new("echo 'INF nothing to say' >&2\nwhile :; do sleep 0.1; done");
        let launcher = Arc::new(fake.launcher(Duration::from_millis(700)));
        let starting = tokio::spawn({
            let launcher = launcher.clone();
            async move { launcher.start(43210, pending()).await.err() }
        });
        let pid = loop {
            if let Some(pid) = fake.pid() {
                break pid;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        assert_eq!(starting.await.unwrap(), Some(TunnelError::Timeout));
        assert!(!runs(pid) && !fake.pid_file().exists());

        fake.script("echo 'ERR no network' >&2\nexit 1");
        assert_eq!(launcher.start(43210, pending()).await.err(), Some(TunnelError::Failed("ERR no network".into())));
    }

    #[tokio::test]
    async fn cancelling_kills_the_process_even_when_it_only_just_started() {
        let fake = Fake::new("while :; do sleep 0.1; done");
        let launcher = fake.launcher(PATIENCE);
        // Cancelled before it starts: the process is still started, and must not be forgotten.
        assert_eq!(launcher.start(43210, ready(())).await.err(), Some(TunnelError::Cancelled));
        assert_eq!(lock(&launcher.slot).started, 1);
        assert!(lock(&launcher.slot).child.is_none() && !fake.pid_file().exists());

        let seen = std::cell::Cell::new(None);
        let cancel = async {
            while seen.get().is_none_or(|pid| !runs(pid)) {
                seen.set(fake.pid());
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        assert_eq!(launcher.start(43210, cancel).await.err(), Some(TunnelError::Cancelled));
        assert!(!runs(seen.get().unwrap()) && !fake.pid_file().exists());
    }

    #[tokio::test]
    async fn a_tunnel_that_dies_is_reported() {
        let fake = Fake::new("echo 'https://a.trycloudflare.com' >&2\nsleep 0.3\nexit 1");
        let launcher = fake.launcher(PATIENCE);
        let tunnel = launcher.start(43210, pending()).await.unwrap();
        tokio::time::timeout(PATIENCE, tunnel.gone).await.unwrap().unwrap();
        assert!(!fake.pid_file().exists());
    }

    #[tokio::test]
    async fn check_starts_no_tunnel() {
        let fake = Fake::new("echo 'cloudflared version 2026.1.0'");
        let launcher = fake.launcher(PATIENCE);
        let path = fake.dir.join(PROGRAM).to_string_lossy().into_owned();
        let version = Some("cloudflared version 2026.1.0".into());
        assert_eq!(launcher.check(Look::Quick).await, TunnelCheck { installed: true, path: Some(path), version });
        assert_eq!(std::fs::read_to_string(fake.dir.join("args")).unwrap().trim(), "--version");
        assert!(!fake.pid_file().exists());

        std::fs::remove_file(fake.dir.join(PROGRAM)).unwrap();
        assert_eq!(launcher.check(Look::Quick).await, TunnelCheck { installed: false, path: None, version: None });
        assert_eq!(launcher.start(43210, pending()).await.err(), Some(TunnelError::Missing));
    }

    #[tokio::test]
    async fn only_a_start_waits_for_the_login_shell_as_long_as_it_takes() {
        let fake = Fake::new("");
        let looks = Arc::new(Mutex::new(Vec::new()));
        let noted = looks.clone();
        let find = move |look| {
            noted.lock().unwrap().push(look);
            None
        };
        let launcher = Launcher::with(fake.dir.join("run"), Arc::new(find), PATIENCE);
        launcher.check(Look::Thorough).await;
        launcher.check(Look::Quick).await;
        assert_eq!(launcher.start(43210, pending()).await.err(), Some(TunnelError::Missing));
        assert_eq!(*looks.lock().unwrap(), [Look::Thorough, Look::Quick, Look::ToStart]);
    }

    #[test]
    fn a_login_shell_that_hangs_is_given_up_and_killed() {
        let fake = Fake::new("");
        let shell = |script: String| {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", &script]);
            command
        };
        // It has its answer, whatever else the shell still does.
        let answered = first_line_within(shell("echo /x/cloudflared; exec sleep 30".into()), PATIENCE);
        assert_eq!(answered.unwrap().trim(), "/x/cloudflared");
        assert_eq!(first_line_within(shell("exit 1".into()), PATIENCE).unwrap(), "");

        let pid_file = fake.dir.join("shell-pid");
        let hangs = shell(format!("echo $$ > '{}'; exec sleep 30", pid_file.display()));
        let begun = Instant::now();
        assert_eq!(first_line_within(hangs, Duration::from_millis(700)), None);
        assert!(begun.elapsed() < PATIENCE);
        let pid = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        assert!(!runs(pid));

        // The shell waits for a child that hangs, like a profile would.
        let hangs = shell(format!("sleep 30 & echo $! > '{}'; wait", pid_file.display()));
        assert_eq!(first_line_within(hangs, Duration::from_millis(700)), None);
        let pid = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let begun = Instant::now();
        // It is not ours to wait for, so it may take a moment to be gone.
        while runs(pid) {
            assert!(begun.elapsed() < PATIENCE, "the child still runs");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn our_own_copy_is_used_only_when_nobody_else_could_change_it() {
        let fake = Fake::new("");
        let mode = |path: &Path, mode| std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        let octo = fake.dir.join("octo");
        let bin = octo.join("bin");
        let file = bin.join(PROGRAM);
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::copy(fake.dir.join(PROGRAM), &file).unwrap();
        for path in [&octo, &bin, &file] {
            mode(path, 0o755);
        }
        assert_eq!(own_copy(&bin), Some(file.clone()));
        assert_eq!(copy_of(&bin, unsafe { libc::geteuid() } + 1), None, "of another user");
        for path in [&octo, &bin, &file] {
            for open in [0o775, 0o757, 0o777] {
                mode(path, open);
                assert_eq!(own_copy(&bin), None, "{open:o} {}", path.display());
            }
            mode(path, 0o755);
        }
        assert_eq!(own_copy(&bin), Some(file.clone()));

        // A link in the place of each of the three.
        let link = |to: &Path, at: PathBuf| {
            std::os::unix::fs::symlink(to, &at).unwrap();
            at
        };
        assert_eq!(own_copy(&link(&octo, fake.dir.join("octo-link")).join("bin")), None);
        assert_eq!(own_copy(&link(&bin, octo.join("bin-link"))), None);
        let other = octo.join("other");
        std::fs::create_dir(&other).unwrap();
        mode(&other, 0o755);
        assert_eq!(own_copy(&other), None, "nothing there");
        link(&file, other.join(PROGRAM));
        assert_eq!(own_copy(&other), None);
        std::fs::remove_file(other.join(PROGRAM)).unwrap();
        std::fs::create_dir(other.join(PROGRAM)).unwrap();
        mode(&other.join(PROGRAM), 0o755);
        assert_eq!(own_copy(&other), None, "a folder");
    }

    #[test]
    fn only_our_own_leftover_is_killed() {
        let fake = Fake::new(GOOD);
        let spawn = |args: &[&str]| {
            let mut command = Command::new(fake.dir.join(PROGRAM));
            command.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            command.spawn().unwrap()
        };
        let record = |pid: u32| {
            std::fs::write(fake.pid_file(), format!(r#"{{"pid":{pid},"port":43210}}"#)).unwrap();
        };
        let mut other_port = spawn(&["tunnel", "--url", "http://127.0.0.1:43211"]);
        let mut other_program = Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let mut ours = spawn(&["tunnel", "--url", "http://127.0.0.1:43210", "--no-autoupdate"]);
        // Before exec, a new process still shows its parent's command line.
        let script = fake.dir.join(PROGRAM);
        for (pid, program) in [
            (other_port.id(), script.as_os_str()),
            (other_program.id(), OsStr::new("/bin/sleep")),
            (ours.id(), script.as_os_str()),
        ] {
            use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
            let pid = Pid::from_u32(pid);
            let what = ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always);
            let deadline = Instant::now() + PATIENCE;
            loop {
                let mut system = System::new();
                system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, what);
                if system.process(pid).is_some_and(|p| p.cmd().iter().any(|arg| arg == program)) {
                    break;
                }
                assert!(Instant::now() < deadline, "{program:?} did not start");
                std::thread::sleep(Duration::from_millis(5));
            }
        }

        for child in [&mut other_port, &mut other_program] {
            record(child.id());
            fake.launcher(PATIENCE).kill_leftover();
            assert!(!fake.pid_file().exists());
            std::thread::sleep(Duration::from_millis(100));
            assert!(child.try_wait().unwrap().is_none(), "killed a stranger");
            child.kill().unwrap();
            child.wait().unwrap();
        }
        record(ours.id());
        fake.launcher(PATIENCE).kill_leftover();
        let deadline = Instant::now() + PATIENCE;
        while ours.try_wait().unwrap().is_none() {
            if Instant::now() > deadline {
                let _ = ours.kill();
                panic!("our leftover still runs");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
