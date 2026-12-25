//! How cloudflared can be installed on this computer. Only a proposal: the window types the command
//! into a new terminal tab, where the user sees it run. Nothing is installed from here.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum InstallPlan {
    /// To be run in a shell.
    Command { command: String },
    /// Nothing here can install it: the official download page.
    Page,
}

impl InstallPlan {
    fn command(command: impl Into<String>) -> Self {
        Self::Command { command: command.into() }
    }
}

/// `script`: the bundled scripts/install-cloudflared.sh.
#[cfg(not(windows))]
pub fn plan(script: Option<&Path>) -> InstallPlan {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let usual = TAB_BREW_DIRS.iter().map(PathBuf::from).chain(std::env::split_paths(&path));
    let brew = find_brew(usual.chain([PathBuf::from(LINUXBREW_DIR)]));
    // The script knows these two only.
    let known = matches!(std::env::consts::ARCH, "x86_64" | "aarch64");
    choose(brew.as_deref(), script.filter(|_| known))
}

/// In the PATH of every tab (`pty_backend::shell_path`).
#[cfg(not(windows))]
const TAB_BREW_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];
#[cfg(not(windows))]
pub(super) const LINUXBREW_DIR: &str = "/home/linuxbrew/.linuxbrew/bin";

#[cfg(not(windows))]
fn find_brew(dirs: impl Iterator<Item = PathBuf>) -> Option<PathBuf> {
    dirs.filter(|dir| dir.is_absolute()).map(|dir| dir.join("brew")).find(|file| file.is_file())
}

#[cfg(not(windows))]
fn choose(brew: Option<&Path>, script: Option<&Path>) -> InstallPlan {
    match (brew, script) {
        (Some(brew), _) if TAB_BREW_DIRS.iter().any(|dir| brew.parent() == Some(Path::new(dir))) => {
            InstallPlan::command("brew install cloudflared")
        }
        // The shell of the tab may not know this one by its name.
        (Some(brew), _) => InstallPlan::command(format!("{} install cloudflared", quoted(brew))),
        (None, Some(script)) => InstallPlan::command(format!("sh {}", quoted(script))),
        (None, None) => InstallPlan::Page,
    }
}

/// As one word for a POSIX shell, and for fish.
#[cfg(not(windows))]
fn quoted(path: &Path) -> String {
    let path = path.to_string_lossy();
    let plain = |c: char| c.is_ascii_alphanumeric() || "/._-".contains(c);
    if path.chars().all(plain) {
        return path.into_owned();
    }
    format!("'{}'", path.replace('\'', r"'\''"))
}

#[cfg(windows)]
pub fn plan(_script: Option<&Path>) -> InstallPlan {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let apps = std::env::var_os("LOCALAPPDATA").map(|dir| PathBuf::from(dir).join(r"Microsoft\WindowsApps"));
    // An app alias, which cannot be opened like a file: only its presence is asked for.
    let there = |dir: PathBuf| dir.is_absolute() && dir.join("winget.exe").symlink_metadata().is_ok();
    if apps.into_iter().chain(std::env::split_paths(&path)).any(there) {
        InstallPlan::command("winget install --id Cloudflare.cloudflared")
    } else {
        InstallPlan::Page
    }
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    fn command_of(brew: Option<&str>, script: Option<&str>) -> Option<String> {
        match choose(brew.map(Path::new), script.map(Path::new)) {
            InstallPlan::Command { command } => Some(command),
            InstallPlan::Page => None,
        }
    }

    #[test]
    fn homebrew_comes_before_our_own_script() {
        let script = Some("/x/install-cloudflared.sh");
        for brew in ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"] {
            assert_eq!(command_of(Some(brew), script).unwrap(), "brew install cloudflared");
        }
        let elsewhere = command_of(Some("/home/linuxbrew/.linuxbrew/bin/brew"), script).unwrap();
        assert_eq!(elsewhere, "/home/linuxbrew/.linuxbrew/bin/brew install cloudflared");
        assert_eq!(command_of(None, script).unwrap(), "sh /x/install-cloudflared.sh");
        assert_eq!(command_of(None, None), None);
    }

    #[test]
    fn the_path_of_the_script_is_one_word_for_the_shell() {
        let path = "/Applications/It's $(here) `now`.app/install-cloudflared.sh";
        let command = command_of(None, Some(path)).unwrap();
        let words = command.strip_prefix("sh ").unwrap();
        let output = std::process::Command::new("/bin/sh").args(["-c", &format!("printf '[%s]' {words}")]).output();
        assert_eq!(String::from_utf8(output.unwrap().stdout).unwrap(), format!("[{path}]"));
    }

    #[test]
    fn brew_is_looked_for_in_absolute_folders_only() {
        let dir = std::env::temp_dir().join(format!("bbarit-share-install-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("folder/brew")).unwrap();
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::write(dir.join("bin/brew"), "").unwrap();
        let dirs = [PathBuf::from("bin"), dir.join("not-here"), dir.join("folder"), dir.join("bin")];
        let found = find_brew(dirs.into_iter());
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(found, Some(dir.join("bin/brew")));
    }

    #[test]
    fn the_window_gets_a_kind_and_a_command() {
        let command = serde_json::to_value(InstallPlan::command("brew install cloudflared")).unwrap();
        assert_eq!(command, serde_json::json!({ "kind": "command", "command": "brew install cloudflared" }));
        assert_eq!(serde_json::to_value(InstallPlan::Page).unwrap(), serde_json::json!({ "kind": "page" }));
    }
}
