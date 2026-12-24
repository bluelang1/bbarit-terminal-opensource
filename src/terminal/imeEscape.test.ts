import { describe, expect, it } from 'vitest';
import { TERMINAL_CTRL_CODES, isHangul, isImeKeyEvent, routeKeyDuringComposition, type KeyChord } from './imeEscape';

const ctrl = (shortcutKey: string, more: Partial<KeyChord> = {}): KeyChord =>
  ({ ctrlKey: true, altKey: false, metaKey: false, shortcutKey, ...more });

describe('routeKeyDuringComposition', () => {
  it('should_deliver_escape_to_terminal_while_composing', () => {
    // 한글 조합이 열린 상태에서도 Esc는 IME로 미루지 않고 터미널로 보낸다
    // (조합 중 Esc가 삼켜져 에이전트 턴 취소가 불가능해지는 회귀 방지).
    expect(routeKeyDuringComposition('Escape', true)).toBe('esc');
  });

  it('should_deliver_escape_to_terminal_when_idle', () => {
    expect(routeKeyDuringComposition('Escape', false)).toBe('esc');
  });

  it('should_defer_other_keys_to_ime_while_composing', () => {
    expect(routeKeyDuringComposition('a', true)).toBe('ime');
    expect(routeKeyDuringComposition('Backspace', true)).toBe('ime');
    expect(routeKeyDuringComposition('Tab', true)).toBe('ime');
  });

  it('should_route_other_keys_normally_when_not_composing', () => {
    expect(routeKeyDuringComposition('a', false)).toBe('normal');
    expect(routeKeyDuringComposition('Enter', false)).toBe('normal');
  });

  it.each(Object.keys(TERMINAL_CTRL_CODES).filter((k) => k !== ' '))('Ctrl+%s goes to the terminal when idle or on a Hangul syllable only', (k) => {
    // During composition event.key is a jamo or 'Process'; only the physical key counts.
    expect(routeKeyDuringComposition('Process', true, ctrl(k), '하')).toBe('ctrl');
    expect(routeKeyDuringComposition(k, false, ctrl(k))).toBe('ctrl');
    // Japanese, Chinese, Hangul mixed with something else, or not known yet: the IME's key.
    for (const preedit of ['にほんご', 'ni hao', '한a', '']) {
      expect(routeKeyDuringComposition('Process', true, ctrl(k), preedit)).toBe(k === 'c' ? 'interrupt' : 'ime');
    }
  });

  it('Ctrl+Space never leaves the IME during a composition', () => {
    expect(routeKeyDuringComposition(' ', true, ctrl(' '), '하')).toBe('ime');
    expect(routeKeyDuringComposition(' ', true, ctrl(' '), 'にほん')).toBe('ime');
    expect(routeKeyDuringComposition(' ', false, ctrl(' '))).toBe('ctrl');
  });

  it('covers every Ctrl+letter except Ctrl+V', () => {
    const letters = 'abcdefghijklmnopqrstuvwxyz'.split('');
    expect(letters.filter((k) => !TERMINAL_CTRL_CODES[k])).toEqual(['v']);
    for (const k of letters.filter((l) => l !== 'v')) {
      expect(TERMINAL_CTRL_CODES[k]).toBe(String.fromCharCode(k.charCodeAt(0) - 96));
    }
  });

  it.each<[string, string, KeyChord]>([
    ['Ctrl+V (native paste)', 'Process', ctrl('v')],
    ['a bare Control', 'Control', ctrl('control')],
    ['Ctrl+Alt = AltGr on Windows and Linux', 'Process', ctrl('e', { altKey: true })],
    ['Ctrl+Cmd', 'ㅊ', ctrl('c', { metaKey: true })],
    ['no Ctrl', 'ㅊ', ctrl('c', { ctrlKey: false })],
    ['Ctrl+Arrow', 'ArrowLeft', ctrl('arrowleft')],
  ])('%s is not a terminal Ctrl key', (_label, key, chord) => {
    expect(routeKeyDuringComposition(key, true, chord, '하')).toBe('ime');
    expect(routeKeyDuringComposition(key, false, chord)).toBe('normal');
  });

  it('Esc wins over Ctrl', () => {
    expect(routeKeyDuringComposition('Escape', true, ctrl('escape'))).toBe('esc');
  });
});

describe('isHangul', () => {
  it('accepts syllables and every kind of Jamo, and nothing else', () => {
    for (const text of ['하', '가힣', 'ㅎ', 'ㅘ', '\u1100\u1161\u11A8', '\uA960', '\uD7B0']) expect(isHangul(text)).toBe(true);
    for (const text of ['', 'a', 'にほん', '日本', '하 ', '하a']) expect(isHangul(text)).toBe(false);
  });
});

describe('isImeKeyEvent', () => {
  it('knows the three ways a browser marks an IME key', () => {
    expect(isImeKeyEvent({ key: 'a', isComposing: true })).toBe(true);
    expect(isImeKeyEvent({ key: 'a', keyCode: 229 })).toBe(true);
    expect(isImeKeyEvent({ key: 'Process' })).toBe(true);
    expect(isImeKeyEvent({ key: 'a', isComposing: false, keyCode: 65 })).toBe(false);
  });
});
