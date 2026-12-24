//! Terminal modes (alternate screen, mouse, bracketed paste, kitty keyboard) tracked from
//! an output stream. A replay copy of the output is cut at the front, so it may no longer
//! contain the sequence that switched a mode on; whoever shows such a copy re-applies the
//! modes first. Used by the PTY holder (modes in WELCOME) and by both PTY backends in the
//! app (`OutputWatch::modes`). Platform-independent.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// DECSET state tracked from the output stream, replayed before a copy that may have been
/// cut after the program enabled them. Part of the holder's wire format (WELCOME).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Modes {
    /// Currently set private modes among 47/1047/1049, 1000/1002/1003/1006, 2004 (sorted).
    pub decset: Vec<u16>,
    /// Current kitty keyboard (CSI-u) flags; 0 when none pushed.
    pub kitty_keyboard: u32,
}

/// Private modes that must be re-applied when a replay starts after they were set.
const TRACKED_DECSET: [u16; 8] = [47, 1000, 1002, 1003, 1006, 1047, 1049, 2004];
const MAX_CSI_PARAMS: usize = 64;
const MAX_KITTY_STACK: usize = 16;

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum ParseState {
    #[default]
    Ground,
    Esc,
    Csi,
}

/// Streaming scan of output bytes for DECSET/DECRST (`CSI ? Pn h/l`) and kitty keyboard
/// (`CSI > f u` push, `CSI < n u` pop, `CSI = f ; m u` set). Escape sequences may be
/// split across reads. RIS (`ESC c`) clears everything.
#[derive(Default)]
pub struct ModeTracker {
    state: ParseState,
    params: Vec<u8>,
    decset: BTreeSet<u16>,
    kitty: Vec<u32>,
}

impl ModeTracker {
    pub fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            match self.state {
                ParseState::Ground => {
                    if b == 0x1b {
                        self.state = ParseState::Esc;
                    }
                }
                ParseState::Esc => {
                    self.state = match b {
                        b'[' => {
                            self.params.clear();
                            ParseState::Csi
                        }
                        b'c' => {
                            self.decset.clear();
                            self.kitty.clear();
                            ParseState::Ground
                        }
                        0x1b => ParseState::Esc,
                        _ => ParseState::Ground,
                    }
                }
                ParseState::Csi => match b {
                    0x20..=0x3f => {
                        if self.params.len() < MAX_CSI_PARAMS {
                            self.params.push(b);
                        } else {
                            self.state = ParseState::Ground;
                        }
                    }
                    0x40..=0x7e => {
                        self.dispatch(b);
                        self.state = ParseState::Ground;
                    }
                    0x1b => self.state = ParseState::Esc,
                    0x18 | 0x1a => self.state = ParseState::Ground,
                    _ => {} // C0 controls inside a CSI are executed, not part of it
                },
            }
        }
    }

    fn dispatch(&mut self, final_byte: u8) {
        let (prefix, rest) = match self.params.first() {
            Some(&p @ (b'?' | b'>' | b'<' | b'=')) => (Some(p), &self.params[1..]),
            _ => (None, &self.params[..]),
        };
        // Colours and cursor moves are nearly every CSI: leave before parsing numbers.
        if !matches!(
            (prefix, final_byte),
            (Some(b'?'), b'h' | b'l') | (Some(b'>' | b'<' | b'='), b'u')
        ) {
            return;
        }
        let nums: Vec<Option<u32>> = std::str::from_utf8(rest)
            .unwrap_or("")
            .split(';')
            .map(|s| {
                if s.is_empty() {
                    None
                } else {
                    s.parse::<u32>().ok()
                }
            })
            .collect();
        match (prefix, final_byte) {
            (Some(b'?'), b'h' | b'l') => {
                for n in nums.into_iter().flatten() {
                    let Ok(n) = u16::try_from(n) else { continue };
                    if TRACKED_DECSET.contains(&n) {
                        if final_byte == b'h' {
                            self.decset.insert(n);
                        } else {
                            self.decset.remove(&n);
                        }
                    }
                }
            }
            (Some(b'>'), b'u') => {
                let flags = nums.first().copied().flatten().unwrap_or(0);
                if self.kitty.len() >= MAX_KITTY_STACK {
                    self.kitty.remove(0);
                }
                self.kitty.push(flags);
            }
            (Some(b'<'), b'u') => {
                let n = nums.first().copied().flatten().unwrap_or(1).max(1) as usize;
                let keep = self.kitty.len().saturating_sub(n);
                self.kitty.truncate(keep);
            }
            (Some(b'='), b'u') => {
                let flags = nums.first().copied().flatten().unwrap_or(0);
                let mode = nums.get(1).copied().flatten().unwrap_or(1);
                if self.kitty.is_empty() {
                    self.kitty.push(0);
                }
                let cur = self.kitty.last_mut().expect("just ensured");
                match mode {
                    1 => *cur = flags,
                    2 => *cur |= flags,
                    3 => *cur &= !flags,
                    _ => {}
                }
            }
            _ => {}
        }
    }

    pub fn snapshot(&self) -> Modes {
        Modes {
            decset: self.decset.iter().copied().collect(),
            kitty_keyboard: self.kitty.last().copied().unwrap_or(0),
        }
    }

    /// Take over the modes another tracker reported at this point of the stream (the holder
    /// saw output this tracker did not). A sequence split at this point still completes.
    #[cfg(unix)]
    pub fn restore(&mut self, modes: &Modes) {
        self.decset = modes.decset.iter().copied().collect();
        // Only the top of the kitty stack is reported; keep what we know if it agrees.
        if self.kitty.last().copied().unwrap_or(0) != modes.kitty_keyboard {
            self.kitty = vec![modes.kitty_keyboard];
        }
    }
}
