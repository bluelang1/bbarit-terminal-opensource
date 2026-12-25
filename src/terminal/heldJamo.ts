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
