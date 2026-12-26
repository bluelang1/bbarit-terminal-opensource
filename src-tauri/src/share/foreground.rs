//! Does a tab show its shell's prompt, or does a program run in it? Guests must never see a plain
//! shell, and this is the one answer that needs no report from the agent or the shell.
//!
//! A terminal has one foreground process group. A shell with job control gives it to the program
//! it runs and takes it back when that program ends, is killed, or is suspended with Ctrl-Z. What
//! an agent starts itself never brings the shell's own group to the front.
//!
//! It cannot tell which program is in front: vim, ssh, or a second shell started by hand look like
//! an agent from here. The windows know more, from the agent's own reports.

use crate::pty_backend::{PtyBackend, WatchEvent};
use std::sync::Arc;

pub trait Foreground: Send + Sync {
    /// False on a system that never has an answer (Windows). There the reports that the windows
    /// get from the agent are all there is, and no answer is no reason to pause.
    fn can_tell(&self) -> bool;
    /// True also when the terminal's process ended. `None`: no answer, always so where
    /// `can_tell` is false. May block.
    fn shell_in_foreground(&self, terminal_id: &str) -> Option<bool>;
    /// The process group in the foreground, the shell's own one included. The same one as before
    /// means the same program is still there. `None`: no answer. May block.
    fn front_group(&self, terminal_id: &str) -> Option<i32>;
    /// The app gave up the connection to the process that has the terminal. That counts as the
    /// shell above, but nobody knows what runs there. May block.
    fn out_of_reach(&self, terminal_id: &str) -> bool;
}

pub struct TabShells(pub Arc<dyn PtyBackend>);

impl Foreground for TabShells {
    fn can_tell(&self) -> bool {
        cfg!(any(target_os = "macos", target_os = "linux"))
    }

    fn front_group(&self, terminal_id: &str) -> Option<i32> {
        match look(self.0.pid(terminal_id).ok()??) {
            Shell::Groups { front, .. } => Some(front),
            Shell::Gone | Shell::Unknown => None,
        }
    }

    fn shell_in_foreground(&self, terminal_id: &str) -> Option<bool> {
        if !self.can_tell() {
            return None;
        }
        match self.0.pid(terminal_id) {
            Ok(Some(pid)) => match look(pid) {
                Shell::Gone => Some(true),
                Shell::Unknown => None,
                Shell::Groups { own, front } => Some(own == front),
            },
            // The holder forgets the pid of a shell that ended, the app that of one out of reach.
            Ok(None) => (!self.0.alive(terminal_id)).then_some(true),
            Err(_) => Some(true),
        }
    }

    fn out_of_reach(&self, terminal_id: &str) -> bool {
        // A watch copies the terminal's output, so only for one that has no pid.
        matches!(self.0.pid(terminal_id), Ok(None))
            && self.0.watch(terminal_id).is_ok_and(|mut watch| matches!(watch.rx.try_recv(), Ok(WatchEvent::Lost)))
    }
}

/// A tab's shell as the system knows it.
#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shell {
    /// Its process group, and the one in the foreground of its terminal.
    Groups { own: i32, front: i32 },
    Gone,
    Unknown,
}

#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
fn groups(own: i32, front: i32) -> Shell {
    // 0 or -1: it has no terminal (any more).
    if own > 0 && front > 0 {
        Shell::Groups { own, front }
    } else {
        Shell::Unknown
    }
}

#[cfg(target_os = "macos")]
fn look(pid: u32) -> Shell {
    // SAFETY: a plain C struct of numbers, for which all zeros is a value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: the kernel writes at most `size` bytes into `info`.
    let read = unsafe {
        libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size)
    };
    if read == size {
        return groups(info.pbi_pgid as i32, info.e_tpgid as i32);
    }
    // Also for one that ended and was not waited for yet.
    match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => Shell::Gone,
        _ => Shell::Unknown,
    }
}

#[cfg(target_os = "linux")]
fn look(pid: u32) -> Shell {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => parse_stat(&stat),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::ESRCH) => Shell::Gone,
        Err(_) => Shell::Unknown,
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn look(_: u32) -> Shell {
    Shell::Unknown
}

/// `pid (name) state ppid pgrp session tty tpgid …`; the name may contain spaces and brackets.
#[cfg(any(target_os = "linux", test))]
fn parse_stat(stat: &str) -> Shell {
    let Some((_, rest)) = stat.rsplit_once(')') else {
        return Shell::Unknown;
    };
    let fields: Vec<&str> = rest.split_whitespace().collect();
    if matches!(fields.first(), Some(&("Z" | "X"))) {
        return Shell::Gone;
    }
    let number = |at: usize| fields.get(at).and_then(|field| field.parse().ok()).unwrap_or(0);
    groups(number(2), number(5))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs on Windows, too.
    #[test]
    fn a_system_that_cannot_tell_says_so() {
        let shells = TabShells(Arc::new(crate::pty_backend::InProcessBackend::default()));
        assert_eq!(shells.shell_in_foreground("no such terminal"), shells.can_tell().then_some(true));
    }

    #[test]
    fn linux_stat_lines() {
        let stat = |line| parse_stat(line);
        assert_eq!(stat("70 (zsh) S 1 70 70 34816 91 4194304 1"), Shell::Groups { own: 70, front: 91 });
        assert_eq!(stat("70 (a) b (c) S 1 70 70 34816 70 0"), Shell::Groups { own: 70, front: 70 });
        assert_eq!(stat("70 (zsh) Z 1 70 70 0 -1 0"), Shell::Gone);
        assert_eq!(stat("70 (daemon) S 1 70 70 0 -1 0"), Shell::Unknown);
        assert_eq!(stat("nonsense"), Shell::Unknown);
        assert_eq!(stat("70 (zsh) S 1"), Shell::Unknown);
    }

    /// A real interactive shell in a real terminal of the in-app backend.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    mod in_a_real_terminal {
        use super::*;
        use crate::pty_backend::{InProcessBackend, SpawnRequest};
        use std::time::{Duration, Instant};

        struct Tab {
            backend: Arc<InProcessBackend>,
            shells: TabShells,
        }

        impl Drop for Tab {
            fn drop(&mut self) {
                // What is suspended would not hear a hangup.
                if let Some(front) = self.program() {
                    signal_group(front, libc::SIGKILL);
                }
                let _ = self.backend.close("t1");
            }
        }

        fn signal_group(group: i32, signal: i32) {
            // SAFETY: only ever a group this test's own shell started.
            unsafe { libc::kill(-group, signal) };
        }

        impl Tab {
            fn open(shell: &str) -> Self {
                let mut cmd = portable_pty::CommandBuilder::new(shell);
                cmd.arg("-i");
                cmd.env_remove("ENV");
                cmd.env("HISTFILE", "/dev/null");
                // No startup files of whoever runs the tests.
                cmd.env("HOME", "/nonexistent");
                cmd.env("ZDOTDIR", "/nonexistent");
                cmd.cwd("/");
                let backend = Arc::new(InProcessBackend::default());
                let scope_token = "share-foreground-test".into();
                let request =
                    SpawnRequest { terminal_id: "t1".into(), cmd, rows: 24, cols: 80, scope_token, replace: false };
                backend.spawn(request).unwrap();
                Self { shells: TabShells(backend.clone()), backend }
            }

            fn shell(&self) -> u32 {
                self.backend.pid("t1").unwrap().unwrap()
            }

            /// The group in front, when that is not the shell.
            fn program(&self) -> Option<i32> {
                match look(self.shell()) {
                    Shell::Groups { own, front } if own != front => Some(front),
                    _ => None,
                }
            }

            fn types(&self, line: &str) {
                self.backend.write("t1", &format!("{line}\r")).unwrap();
            }

            fn until(&self, shell_in_front: bool, when: &str) {
                let started = Instant::now();
                while self.shells.shell_in_foreground("t1") != Some(shell_in_front) {
                    let screen = self.backend.tail("t1");
                    assert!(started.elapsed() < Duration::from_secs(20), "{when}: {:?} {screen:?}", look(self.shell()));
                    std::thread::sleep(Duration::from_millis(5));
                }
                eprintln!("{when}: shell in front = {shell_in_front}, after {:?}", started.elapsed());
            }

            fn runs_a_program(&self) -> i32 {
                self.types("sleep 300");
                self.until(false, "running");
                self.program().unwrap()
            }
        }

        fn a_program_comes_and_goes_in(shell: &str) {
            let tab = Tab::open(shell);
            tab.until(true, "idle");

            let killed = tab.runs_a_program();
            signal_group(killed, libc::SIGKILL);
            tab.until(true, "killed");

            // Something in the background is not in front.
            tab.types("sleep 300 &");
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(tab.shells.shell_in_foreground("t1"), Some(true));
            tab.types("kill %%");

            let suspended = tab.runs_a_program();
            // What Ctrl-Z sends.
            signal_group(suspended, libc::SIGTSTP);
            tab.until(true, "suspended");
            tab.types("fg");
            tab.until(false, "resumed");
            signal_group(suspended, libc::SIGKILL);
            tab.until(true, "killed after that");

            // SAFETY: this test's own shell, not waited for yet.
            unsafe { libc::kill(tab.shell() as i32, libc::SIGKILL) };
            tab.until(true, "without its shell");
            let gone = Instant::now();
            while look(tab.shell()) != Shell::Gone {
                assert!(gone.elapsed() < Duration::from_secs(20));
                std::thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(tab.shells.shell_in_foreground("t9"), Some(true), "no such terminal");
        }

        #[test]
        fn a_program_comes_and_goes_in_sh() {
            a_program_comes_and_goes_in("/bin/sh");
        }

        /// The shell the app's tabs have.
        #[test]
        fn a_program_comes_and_goes_in_zsh() {
            if std::path::Path::new("/bin/zsh").exists() {
                a_program_comes_and_goes_in("/bin/zsh");
            }
        }

        #[test]
        fn a_look_is_cheap() {
            let tab = Tab::open("/bin/sh");
            let started = Instant::now();
            for _ in 0..1_000 {
                assert!(tab.shells.shell_in_foreground("t1").is_some());
            }
            eprintln!("one look: {:?}", started.elapsed() / 1_000);
        }
    }
}
