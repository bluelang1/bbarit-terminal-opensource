// Keyboard shortcuts in button tooltips: "Label (shortcut)", written like Settings > Shortcuts
// (macOS "⌘+Shift+K", elsewhere "Ctrl+Shift+K"). Only for shortcuts that really work there.
import { parseKeybinding } from './keybindings/parser';

export function isMacPlatform(): boolean {
  try { return navigator.platform.toUpperCase().includes('MAC'); } catch { return false; }
}

const KEY_NAMES: Record<string, string> = {
  escape: 'Esc', arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓', ' ': 'Space',
};

/**
 * "mod+shift+k" -> "⌘+Shift+K" / "Ctrl+Shift+K". `mod` is Cmd on macOS and Ctrl elsewhere;
 * `ctrl` is the Control key everywhere, so "ctrl+g" stays "Ctrl+G" on macOS.
 */
export function formatShortcut(keys: string, isMac: boolean = isMacPlatform()): string {
  // parseKeybinding splits at "+", so the "+" key itself goes in by name.
  const b = parseKeybinding(keys.replace(/\bmod\b/i, isMac ? 'cmd' : 'ctrl').replace(/\+\+$/, '+plus'));
  const key = KEY_NAMES[b.key] ?? b.key.charAt(0).toUpperCase() + b.key.slice(1);
  return [
    b.ctrl && 'Ctrl', b.meta && (isMac ? '⌘' : 'Meta'), b.alt && (isMac ? '⌥' : 'Alt'), b.shift && 'Shift', key,
  ].filter(Boolean).join('+');
}

const HINT_MODIFIER = /^(?:(⌘|⌥|⇧|⌃)(?:\+(?=.))?|(cmd|command|ctrl|control|alt|option|shift)\+)/i;
const HINT_NAMED_KEY = /^(?:esc|enter|tab|space|delete|backspace|f\d{1,2})$/i;
const MODIFIER_KEYS: Record<string, string> = {
  '⌘': 'mod', cmd: 'mod', command: 'mod', '⇧': 'shift', shift: 'shift',
  '⌥': 'alt', alt: 'alt', option: 'alt', '⌃': 'ctrl', ctrl: 'ctrl', control: 'ctrl',
};

/**
 * "Cmd+S" or "⇧⌘Z" as hand-written in a title -> "mod+s"; null when it is not a shortcut.
 * `glued`: no space before the parenthesis, as in "indent(tab)".
 */
function parseHint(text: string, glued: boolean): string | null {
  const mods: string[] = [];
  let rest = text.trim();
  for (let m = HINT_MODIFIER.exec(rest); m; m = HINT_MODIFIER.exec(rest)) {
    mods.push(MODIFIER_KEYS[(m[1] || m[2]).toLowerCase()]);
    rest = rest.slice(m[0].length);
  }
  // A lone character without a modifier is a count or a note, not a shortcut: "Tabs (3)".
  if (!HINT_NAMED_KEY.test(rest) && !(mods.length > 0 && /^\S$/.test(rest))) return null;
  // A bare key name is a hint only when written like one, "Close (Esc)"; a user's "notes (tab)" is not.
  if (mods.length === 0 && (glued || rest === rest.toLowerCase())) return null;
  return [...mods, rest.toLowerCase()].join('+');
}

/** First line without a trailing "(shortcut)", the shortcut found there, and the other lines. */
function splitHint(title: string): { label: string; keys: string[]; rest: string } {
  const nl = title.indexOf('\n');
  const first = nl < 0 ? title : title.slice(0, nl);
  const rest = nl < 0 ? '' : title.slice(nl);
  const m = /^(.*\S)(\s*)\(([^()]+)\)\s*$/.exec(first);
  const keys = m ? m[3].split(' / ').map((k) => parseHint(k, m[2] === '')) : [];
  return m && keys.every((k): k is string => k !== null)
    ? { label: m[1], keys, rest }
    : { label: first, keys: [], rest };
}

/**
 * "Label (shortcut)", on the first line of a multi-line title. A shortcut already written at the
 * end of that line is replaced, not doubled. Without `keys` the title comes back as it is.
 */
export function withShortcut(title: string, keys: string | undefined, isMac: boolean = isMacPlatform()): string {
  if (!keys) return title;
  const { label, rest } = splitHint(title);
  return `${label} (${formatShortcut(keys, isMac)})${rest}`;
}

/**
 * Titles with a hand-written shortcut ("Save (Cmd+S)", "Undo (⌘Z)") in this platform's form.
 * The app's tooltip runs every title through it, so those buttons say Ctrl+S off macOS.
 */
export function normalizeShortcutHint(title: string, isMac: boolean = isMacPlatform()): string {
  const { label, keys, rest } = splitHint(title);
  if (keys.length === 0) return title;
  return `${label} (${keys.map((k) => formatShortcut(k, isMac)).join(' / ')})${rest}`;
}
