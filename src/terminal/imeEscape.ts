// Routing for keydown events that may arrive while an IME composition is open.
//
// Esc must ALWAYS route to the terminal: pressing Esc in a terminal is a cancel
// intent (agent turn cancel, TUI overlay close), never IME navigation. macOS
// Hangul keeps a composition open indefinitely (the last syllable stays in
// preedit until unrelated typing closes it), so deferring Esc to the IME
// swallowed every press — the "Esc cancel does nothing" bug that hit the
// bbarit/bbarit-oss agent terminals for Korean input.
//
// Ctrl+letter has the same problem and gets the same answer: it is a command to
// the program (^U, ^D, ^Z, …), never text for the IME.
export type ImeKeyRoute = 'esc' | 'ctrl' | 'ime' | 'normal';

/**
 * Control codes for Ctrl+key. No `v`: Ctrl+V is left to the native paste event. Ctrl+C copies
 * instead when there is a selection; the key handlers check that before they look here.
 */
export const TERMINAL_CTRL_CODES: Readonly<Record<string, string>> = {
  'a': '\x01', 'b': '\x02', 'c': '\x03', 'd': '\x04',
  'e': '\x05', 'f': '\x06', 'g': '\x07', 'h': '\x08',
  'i': '\x09', 'j': '\x0a', 'k': '\x0b', 'l': '\x0c',
  'm': '\x0d', 'n': '\x0e', 'o': '\x0f', 'p': '\x10',
  'q': '\x11', 'r': '\x12', 's': '\x13', 't': '\x14',
  'u': '\x15', 'w': '\x17', 'x': '\x18',
  'y': '\x19', 'z': '\x1a',
  '[': '\x1b', '\\': '\x1c', ']': '\x1d', '^': '\x1e', '_': '\x1f',
  ' ': '\x00', '?': '\x7f',
};

export interface KeyChord {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  /** The physical key (getShortcutKey): during composition `event.key` is a jamo or 'Process'. */
  shortcutKey: string;
}

/** Ctrl plus a key of the table. Ctrl+Alt is how Windows and Linux report AltGr, which types text. */
function isTerminalCtrlChord(chord: KeyChord): boolean {
  return chord.ctrlKey && !chord.altKey && !chord.metaKey && !!TERMINAL_CTRL_CODES[chord.shortcutKey];
}

export function routeKeyDuringComposition(key: string, composing: boolean, chord?: KeyChord): ImeKeyRoute {
  if (key === 'Escape') return 'esc';
  if (chord && isTerminalCtrlChord(chord)) return 'ctrl';
  return composing ? 'ime' : 'normal';
}

/** The browser says the IME took part in this key. 229 / 'Process' = "IME is processing". */
export function isImeKeyEvent(e: { key?: string; isComposing?: boolean; keyCode?: number; which?: number }): boolean {
  return e.isComposing === true || e.keyCode === 229 || e.which === 229 || e.key === 'Process';
}
