// Routing for keydown events that may arrive while an IME composition is open.
//
// Esc must ALWAYS route to the terminal: pressing Esc in a terminal is a cancel
// intent (agent turn cancel, TUI overlay close), never IME navigation. macOS
// Hangul keeps a composition open indefinitely (the last syllable stays in
// preedit until unrelated typing closes it), so deferring Esc to the IME
// swallowed every press — the "Esc cancel does nothing" bug that hit the
// bbarit/bbarit-oss agent terminals for Korean input.
//
// Ctrl+letter has the same problem with Hangul, and only there: a Hangul IME has no use for it,
// while a Japanese one converts with Ctrl+J/K/U/I/O/P/T/H. So Ctrl+key leaves the IME only when
// the preedit is known to be Hangul.
export type ImeKeyRoute =
  | 'esc'
  /** For the terminal. During a composition the caller closes the Hangul syllable first. */
  | 'ctrl'
  /** Ctrl+C during any other composition: copy or ^C, and the composition stays open. */
  | 'interrupt'
  | 'ime'
  | 'normal';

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

/** Syllables, Jamo, compatibility Jamo, Jamo Extended-A and -B; false for an empty text. */
export function isHangul(text: string): boolean {
  return /^[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]+$/.test(text);
}

/** `preedit`: the text being composed; '' when the IME has not told us yet (then it keeps the key). */
export function routeKeyDuringComposition(key: string, composing: boolean, chord?: KeyChord, preedit = ''): ImeKeyRoute {
  if (key === 'Escape') return 'esc';
  if (chord && isTerminalCtrlChord(chord)) {
    if (!composing) return 'ctrl';
    // Ctrl+Space switches the input source on macOS and Windows.
    if (chord.shortcutKey === ' ') return 'ime';
    if (isHangul(preedit)) return 'ctrl';
    if (chord.shortcutKey === 'c') return 'interrupt';
  }
  return composing ? 'ime' : 'normal';
}

/** The browser says the IME took part in this key. 229 / 'Process' = "IME is processing". */
export function isImeKeyEvent(e: { key?: string; isComposing?: boolean; keyCode?: number; which?: number }): boolean {
  return e.isComposing === true || e.keyCode === 229 || e.which === 229 || e.key === 'Process';
}
