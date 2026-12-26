import { describe, expect, it } from 'vitest';
import { detectConflicts, matchesEvent, parseKeybindings, parseKeybinding } from './parser';

const keyboardEvent = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

describe('keybinding parser', () => {
  it('parses modifiers and bracket keys', () => {
    expect(parseKeybinding('ctrl+shift+[')).toEqual({
      key: '[',
      meta: false,
      ctrl: true,
      alt: false,
      shift: true,
    });
  });

  it('matches physical bracket keys when IME changes event.key', () => {
    const binding = parseKeybinding('ctrl+shift+[');

    expect(matchesEvent(binding, keyboardEvent({
      key: 'ㅁ',
      code: 'BracketLeft',
      ctrlKey: true,
      shiftKey: true,
    }))).toBe(true);
  });

  it('matches the key itself when Shift changes the reported character', () => {
    const press = (key: string, code: string, shiftKey = true) => keyboardEvent({ key, code, metaKey: true, shiftKey });

    expect(matchesEvent(parseKeybinding('cmd+shift+\\'), press('|', 'Backslash'))).toBe(true);
    expect(matchesEvent(parseKeybinding('cmd+shift+]'), press('}', 'BracketRight'))).toBe(true);
    expect(matchesEvent(parseKeybinding('cmd+shift+`'), press('~', 'Backquote'))).toBe(true);
    // The same key without Shift is another shortcut, and Shift with another key is none.
    expect(matchesEvent(parseKeybinding('cmd+shift+\\'), press('\\', 'Backslash', false))).toBe(false);
    expect(matchesEvent(parseKeybinding('cmd+\\'), press('|', 'Backslash'))).toBe(false);
    expect(matchesEvent(parseKeybinding('cmd+shift+\\'), press('}', 'BracketRight'))).toBe(false);
    expect(matchesEvent(parseKeybinding('cmd+shift+p'), press('P', 'KeyP'))).toBe(true);
  });

  it('goes by the character, not by where the key sits on the keyboard', () => {
    const press = (key: string, code: string) => keyboardEvent({ key, code, metaKey: true, shiftKey: true });

    // AZERTY: "z" is where QWERTY has "w". Redo must not close every terminal.
    expect(matchesEvent(parseKeybinding('cmd+shift+z'), press('Z', 'KeyW'))).toBe(true);
    expect(matchesEvent(parseKeybinding('cmd+shift+w'), press('Z', 'KeyW'))).toBe(false);
    // Colemak: "n" is where QWERTY has "j", "e" where it has "k".
    expect(matchesEvent(parseKeybinding('cmd+shift+n'), press('N', 'KeyJ'))).toBe(true);
    expect(matchesEvent(parseKeybinding('cmd+shift+j'), press('N', 'KeyJ'))).toBe(false);
    expect(matchesEvent(parseKeybinding('cmd+shift+k'), press('E', 'KeyK'))).toBe(false);
    // JIS: "[" is where a US keyboard has "]", and "]" where it has "\".
    expect(matchesEvent(parseKeybinding('cmd+shift+['), press('{', 'BracketRight'))).toBe(true);
    expect(matchesEvent(parseKeybinding('cmd+shift+]'), press('{', 'BracketRight'))).toBe(false);
    expect(matchesEvent(parseKeybinding('cmd+shift+]'), press('}', 'Backslash'))).toBe(true);
    expect(matchesEvent(parseKeybinding('cmd+shift+\\'), press('}', 'Backslash'))).toBe(false);
  });

  it('detects exact shortcut conflicts', () => {
    const entries = parseKeybindings([
      { id: 'a', keys: 'cmd+shift+p' },
      { id: 'b', keys: 'cmd+shift+p' },
      { id: 'c', keys: 'cmd+p' },
    ]);

    expect(detectConflicts(entries).map(([a, b]) => [a.id, b.id])).toEqual([['a', 'b']]);
  });
});
