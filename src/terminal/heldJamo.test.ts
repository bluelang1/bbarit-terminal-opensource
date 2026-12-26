import { describe, expect, it } from 'vitest';
import { heldJamoInput, heldJamoKey, isJamoEcho, isLoneJamo, type HeldKey } from './heldJamo';
import type { KeyChord } from './imeEscape';

describe('isLoneJamo', () => {
  it.each(['ㄱ', 'ㅎ', 'ㅏ', 'ㅣ', 'ㅋ', '\u1112', '\u1161'])('holds %s', (c) => expect(isLoneJamo(c)).toBe(true));
  it.each(['', 'a', ' ', '1', '하', 'ㅋㅋ', 'ㅎa', 'に', 'ニ', '你', '\u3164'])('does not hold "%s"', (c) => expect(isLoneJamo(c)).toBe(false));
});

describe('isJamoEcho', () => {
  it.each<[boolean, string, string, string]>([
    [true, '게', 'ㅔ', ''],
    [true, '게', '\u1166', ''], // the same letter as a conjoining one
    [true, '한', 'ㄴ', ''],
    [true, '한', '\u11AB', ''],
    [true, '닭', 'ㄺ', ''], // the whole final, or its last letter
    [true, '닭', 'ㄱ', ''],
    [true, '와', 'ㅘ', ''],
    [true, '와', 'ㅏ', ''],
    [true, '안녕', 'ㅇ', ''],
    [true, 'ㅋ', 'ㅋ', ''],
    [true, '각', 'ㄱ', ' '], // the key that ended the syllable
    [false, '각', 'ㄱ', 'ㄱ'], // its own key
    [false, 'ㅋ', 'ㅋ', 'ㅋ'],
    [false, '하', 'ㅎ', ''],
    [false, '한', 'ㅏ', ''],
    [false, '닭', 'ㄹ', ''],
    [false, 'abc', 'ㅎ', ''],
    [false, '', 'ㅎ', ''],
  ])('%s: committed "%s", then %s, last key "%s"', (echo, committed, letter, key) => {
    expect(isJamoEcho(committed, letter, key)).toBe(echo);
  });
});

describe('isJamoEcho by the position of the last key, when its name is not Hangul', () => {
  it.each<[boolean, string, string, string, string]>([
    [false, '각', 'ㄱ', 'r', 'KeyR'],
    [false, '각', '\u11A8', 'r', 'KeyR'],
    [false, '각', 'ㄱ', 'Process', 'KeyR'],
    [false, 'ㅋ', 'ㅋ', 'z', 'KeyZ'],
    [false, '깎', 'ㄲ', 'R', 'KeyR'], // with Shift
    [false, '게', 'ㅔ', 'p', 'KeyP'],
    [false, '닭', 'ㄱ', 'r', 'KeyR'],
    [true, '닭', 'ㄺ', 'r', 'KeyR'], // no key types both letters
    [true, '각', 'ㄱ', 's', 'KeyS'], // another letter's key
    [true, '각', 'ㄱ', ' ', 'Space'],
    [true, '각', 'ㄱ', 'ㅏ', 'KeyR'], // another Hangul layout: the name decides
  ])('%s: committed "%s", then %s, last key "%s" (%s)', (echo, committed, letter, key, code) => {
    expect(isJamoEcho(committed, letter, key, code)).toBe(echo);
  });
});

describe('heldJamoInput', () => {
  it.each([
    ['rewritten into a syllable', 'ㅎ', '하', { held: '하' }],
    ['the syllable grows', '하', '한', { held: '한' }],
    ['Backspace in the input method', '하', 'ㅎ', { held: 'ㅎ' }],
    ['more Hangul after it', 'ㅋ', 'ㅋㅋ', { held: 'ㅋㅋ' }],
    ['emptied', 'ㅎ', '', { held: '' }],
    ['the replacement after emptying', '', '하', { held: '하' }],
    ['another character', 'ㅎ', 'ㅎa', { held: null, sendHeld: true, rest: 'a' }],
    ['a space', '하', '하 ', { held: null, sendHeld: true, rest: ' ' }],
    ['replaced with something else', 'ㅎ', '$', { held: null, sendHeld: false, rest: '$' }],
    ['something else after emptying', '', 'a', { held: null, sendHeld: false, rest: 'a' }],
  ])('%s', (_, held, value, next) => expect(heldJamoInput(held, value)).toEqual(next));
});

describe('heldJamoKey', () => {
  const chord = (shortcutKey: string, mod: Partial<KeyChord> = {}): KeyChord => ({ ctrlKey: false, altKey: false, metaKey: false, shortcutKey, ...mod });
  const ctrl = { ctrlKey: true };
  it.each<[string, string, KeyChord, boolean, HeldKey]>([
    ['the next Hangul key', 'ㅏ', chord('k'), false, 'keep'],
    ['a key the input method handled', 'Process', chord('k'), true, 'keep'],
    ['a Latin letter', 'a', chord('a'), false, 'keep'],
    ['Space', ' ', chord(' '), false, 'keep'],
    ['Shift alone', 'Shift', chord('shift'), false, 'keep'],
    ['Control alone', 'Control', chord('control', ctrl), false, 'keep'],
    ['Cmd alone', 'Meta', chord('meta', { metaKey: true }), false, 'keep'],
    ['Caps Lock (input source)', 'CapsLock', chord('capslock'), false, 'keep'],
    ['Ctrl+Space (input source)', ' ', chord(' ', ctrl), false, 'keep'],
    ['Backspace', 'Backspace', chord('backspace'), false, 'erase'],
    ['Backspace the input method handled', 'Backspace', chord('backspace'), true, 'keep'],
    ['Ctrl+C', 'ㅊ', chord('c', ctrl), false, 'drop'],
    ['Ctrl+U', 'ㅕ', chord('u', ctrl), true, 'send'],
    ['Cmd+K', 'k', chord('k', { metaKey: true }), false, 'send'],
    ['Option+Backspace', 'Backspace', chord('backspace', { altKey: true }), false, 'send'],
    ['Enter', 'Enter', chord('enter'), false, 'send'],
    ['Enter the input method saw', 'Enter', chord('enter'), true, 'send'],
    ['Escape', 'Escape', chord('escape'), false, 'send'],
    ['Tab', 'Tab', chord('tab'), false, 'send'],
    ['an arrow', 'ArrowLeft', chord('arrowleft'), false, 'send'],
    ['F5', 'F5', chord('f5'), false, 'send'],
  ])('%s', (_, key, keys, ime, action) => expect(heldJamoKey(key, keys, ime)).toBe(action));
});
