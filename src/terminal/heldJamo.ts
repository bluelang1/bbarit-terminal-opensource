// The first Hangul letter after switching the input source on macOS.
//
// The input method inserts that letter as a plain character, without a composition, and with the
// next key it replaces the letter in the field: ㅎ, then 하. The IME bridge sends plain characters
// at once and empties its field, which left nothing to replace, so the terminal got ㅎ and ㅏ.
// So a lone letter stays in the field ("held"), shown like a composing one, until the input method
// has rewritten it, a composition has taken it over, or something else happens and it is sent.
//
// Held text is a string: '' means that the input method emptied the field and may insert the
// replacement next. null means that nothing is held.

import { isHangul, type KeyChord } from './imeEscape';

/**
 * How long a held letter waits for the next event. The letter is visible meanwhile and any other
 * key sends it at once, so waiting costs little, while a short wait splits the syllable of
 * somebody who types slowly.
 */
export const HELD_JAMO_MS = 1000;

/** One letter that is not a syllable: compatibility jamo, or conjoining jamo. */
export const isLoneJamo = (text: string): boolean => /^[\u3131-\u3163\u1100-\u11FF]$/.test(text);

const VOWELS = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ';
const FINALS = 'ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ';
const LEADS = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
/** The letter typed last, of those that take two keys. */
const SECOND_KEY: Readonly<Record<string, string>> = {
  'ㅘ': 'ㅏ', 'ㅙ': 'ㅐ', 'ㅚ': 'ㅣ', 'ㅝ': 'ㅓ', 'ㅞ': 'ㅔ', 'ㅟ': 'ㅣ', 'ㅢ': 'ㅣ',
  'ㄳ': 'ㅅ', 'ㄵ': 'ㅈ', 'ㄶ': 'ㅎ', 'ㄺ': 'ㄱ', 'ㄻ': 'ㅁ', 'ㄼ': 'ㅂ', 'ㄽ': 'ㅅ', 'ㄾ': 'ㅌ', 'ㄿ': 'ㅍ', 'ㅀ': 'ㅎ', 'ㅄ': 'ㅅ',
};

/** A conjoining jamo as the compatibility jamo that shows the same letter. */
const plainJamo = (letter: string): string => {
  const code = letter.charCodeAt(0);
  return LEADS[code - 0x1100] ?? VOWELS[code - 0x1161] ?? FINALS[code - 0x11A8] ?? letter;
};

/** The letter that `text` ends with: the final consonant, or the vowel, of its last syllable. */
const lastJamo = (text: string): string => {
  const code = text.charCodeAt(text.length - 1) - 0xAC00;
  if (!(code >= 0 && code < 11172)) return plainJamo(text.slice(-1));
  return code % 28 ? FINALS[(code % 28) - 1] : VOWELS[Math.floor((code % 588) / 28)];
};

/** The 2-set layout by `event.code`: the letter of the key, then the one with Shift where it differs. */
const LETTERS_OF_CODE: Readonly<Record<string, string>> = {
  KeyQ: 'ㅂㅃ', KeyW: 'ㅈㅉ', KeyE: 'ㄷㄸ', KeyR: 'ㄱㄲ', KeyT: 'ㅅㅆ', KeyY: 'ㅛ', KeyU: 'ㅕ', KeyI: 'ㅑ', KeyO: 'ㅐㅒ', KeyP: 'ㅔㅖ',
  KeyA: 'ㅁ', KeyS: 'ㄴ', KeyD: 'ㅇ', KeyF: 'ㄹ', KeyG: 'ㅎ', KeyH: 'ㅗ', KeyJ: 'ㅓ', KeyK: 'ㅏ', KeyL: 'ㅣ',
  KeyZ: 'ㅋ', KeyX: 'ㅌ', KeyC: 'ㅊ', KeyV: 'ㅍ', KeyB: 'ㅠ', KeyN: 'ㅜ', KeyM: 'ㅡ',
};

/**
 * Right after a commit the input method may insert the end of the committed text again: 게, then ㅔ.
 * Is a lone `letter` that, or was it typed? Only the last letter of the commit can be the echo, and
 * not when the last key pressed since the commit was that letter's own: by its name `lastKey`, or by
 * its position `lastCode` when the browser gives no Hangul name ('r', 'Process').
 */
export function isJamoEcho(committed: string, letter: string, lastKey: string, lastCode = ''): boolean {
  const last = lastJamo(committed);
  const plain = plainJamo(letter);
  if (!last || (plain !== last && plain !== SECOND_KEY[last])) return false;
  if (isLoneJamo(lastKey)) return plainJamo(lastKey) !== plain;
  return !LETTERS_OF_CODE[lastCode]?.includes(plain);
}

export type HeldInput =
  /** Still held, as this text. */
  | { held: string }
  /** No longer held. `sendHeld`: the letter goes to the terminal first, then `rest`. */
  | { held: null; sendHeld: boolean; rest: string };

/** A plain (not composing) input event left `value` in the field while `held` was held. */
export function heldJamoInput(held: string, value: string): HeldInput {
  if (value === '' || isHangul(value)) return { held: value };
  if (held && value.startsWith(held)) return { held: null, sendHeld: true, rest: value.slice(held.length) };
  return { held: null, sendHeld: false, rest: value }; // the letter was replaced
}

export type HeldKey =
  /** Not decided by the key: its input event, or the input method, says what happens. */
  | 'keep'
  /** Backspace removes the letter; the terminal never had it. */
  | 'erase'
  /** Ctrl+C drops the letter, as it drops a composing syllable. */
  | 'drop'
  /** The letter first, then the key as usual. */
  | 'send';

const UNDECIDED_KEYS = new Set([
  'Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'Fn', 'CapsLock',
  'HangulMode', 'HanjaMode', 'Process', 'Unidentified', 'Dead',
]);

/** `imeKey`: the browser says that the input method handled this key (isImeKeyEvent). */
export function heldJamoKey(key: string, chord: KeyChord, imeKey: boolean): HeldKey {
  if (chord.ctrlKey && !chord.altKey && !chord.metaKey && key !== 'Control') {
    if (chord.shortcutKey === ' ') return 'keep'; // switches the input source
    return chord.shortcutKey === 'c' ? 'drop' : 'send';
  }
  if (UNDECIDED_KEYS.has(key)) return 'keep';
  if (chord.ctrlKey || chord.altKey || chord.metaKey) return 'send';
  if (key === 'Backspace') return imeKey ? 'keep' : 'erase';
  return key.length === 1 ? 'keep' : 'send';
}
