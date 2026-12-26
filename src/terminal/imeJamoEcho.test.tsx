import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Within 1.2 s after a Hangul commit the bridge swallows what the input method sends again: the
// committed text, or its last letter. A first letter that is typed in that time and arrives as a
// plain character (heldJamo.ts) is not that. Real XTerminal, fake Tauri, as in imeFirstJamo.test.tsx.
const tauri = vi.hoisted(() => {
  // The IME bridge exists only inside Tauri on macOS/Windows; both are read at import time.
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  return { typed: [] as string[], listeners: new Map<string, (e: { payload: unknown }) => void>() };
});

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false, // tab sharing asks on unmount
  invoke: vi.fn(async (cmd: string, args?: { data?: string }) => {
    if (cmd === 'write_to_pty') tauri.typed.push(args?.data ?? '');
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    tauri.listeners.set(name, cb);
    return () => { tauri.listeners.delete(name); };
  }),
}));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readImage: vi.fn(async () => { throw new Error('none'); }),
  readText: vi.fn(async () => ''),
  writeText: vi.fn(async () => {}),
}));

import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';
import { HELD_JAMO_MS } from './heldJamo';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5 }); });

let host: HTMLDivElement;
let root: Root;
let input: HTMLTextAreaElement;
let n = 0;
let id = '';

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  id = `jamo-echo-${++n}`;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<XTerminal terminalId={id} workDir="/tmp" isActive inputMode="direct" />); });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  input = [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
  input.focus();
  tauri.typed.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const press = (key: string, init: KeyboardEventInit = {}) => act(async () => {
  input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init }));
});
const inputEvent = (value: string, inputType = 'insertText', isComposing = false) => act(async () => {
  input.value = value;
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType, isComposing }));
});
const fire = (type: string, data: string) => act(async () => {
  input.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
});
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const compose = async (text: string) => {
  await fire('compositionstart', '');
  await fire('compositionupdate', text);
  await inputEvent(text, 'insertCompositionText', true);
};
const commit = async (text: string) => {
  await compose(text);
  await fire('compositionend', text);
};
const ctrl = (letter: string) => press('Process', { code: `Key${letter}`, ctrlKey: true, isComposing: true, keyCode: 229 });
const clickClearInput = () => act(async () => {
  [...host.querySelectorAll<HTMLButtonElement>('[data-terminal-gutter] button')]
    .find((b) => /^(Clear input|입력 지우기)/.test(b.title))!.click();
});

/** What ends the first syllable, and what the terminal gets by then (without the syllable: dropped). */
const ENDINGS: [string, (text: string) => Promise<void>, (text: string) => string[]][] = [
  ['Clear input', async (text) => { await compose(text); await clickClearInput(); await fire('compositionend', text); }, () => ['\x05\x15']],
  ['Ctrl+C', async (text) => { await compose(text); await ctrl('C'); await fire('compositionend', text); }, () => ['\x03']],
  ['Ctrl+U', async (text) => { await compose(text); await ctrl('U'); await fire('compositionend', text); }, (text) => [text, '\x15']],
  ['a normal commit', commit, (text) => [text]],
];

describe.each(ENDINGS)('within 1.2 s after %s', (_name, end, sent) => {
  const endWith = async (text: string) => {
    await end(text);
    await until(() => expect(document.activeElement).toBe(input));
    expect(tauri.typed).toEqual(sent(text));
  };

  it('하 with a plain first letter arrives, once', async () => {
    await endWith('하');
    await press('ㅎ', { code: 'KeyG' });
    await inputEvent('ㅎ');
    await press('ㅏ', { code: 'KeyK' });
    await inputEvent('하', 'insertReplacementText');
    await press('Enter');
    expect(tauri.typed).toEqual([...sent('하'), '하', '\r']);
  });

  it('so it does when the browser does not name the keys', async () => {
    await endWith('하');
    await inputEvent('ㅎ');
    await inputEvent('하', 'insertReplacementText');
    await press('Enter');
    expect(tauri.typed).toEqual([...sent('하'), '하', '\r']);
  });

  it('and when a composition without a start takes the letter over', async () => {
    await endWith('하');
    await inputEvent('ㅎ');
    await inputEvent('하', 'insertCompositionText', true);
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual([...sent('하'), '하']);
  });

  it('the same letter again arrives when its key was pressed', async () => {
    await endWith('ㅎ');
    await press('ㅎ', { code: 'KeyG' });
    await inputEvent('ㅎ');
    expect(input.value).toBe('ㅎ'); // held: the input method needs it there to replace it
    await inputEvent('하', 'insertReplacementText');
    await press('Enter');
    expect(tauri.typed).toEqual([...sent('ㅎ'), '하', '\r']);
  });

  it('what the input method sends again is swallowed', async () => {
    await endWith('게');
    await inputEvent('게');
    await inputEvent('ㅔ');
    await press('Enter');
    expect(tauri.typed).toEqual([...sent('게'), '\r']);
    expect(input.value).toBe('');
  });

  it('a syllable that starts as a composition is as before', async () => {
    await endWith('하');
    await press('ㅎ', { code: 'KeyG', keyCode: 229 });
    await commit('하');
    await inputEvent('하');
    await inputEvent('ㅏ');
    expect(tauri.typed).toEqual([...sent('하'), '하']);
  });
});

describe('the last letter of the commit', () => {
  it.each([['ㅋ', 'ㅋ'], ['각', 'ㄱ'], ['닭', 'ㄺ'], ['닭', 'ㄱ'], ['와', 'ㅘ'], ['와', 'ㅏ'], ['게', '\u1166'], ['안녕', 'ㅇ']])(
    'after %s a %s is swallowed, also after the key that ended the syllable', async (text, letter) => {
      vi.useFakeTimers();
      await commit(text);
      await inputEvent(letter);
      await press(' ', { code: 'Space', keyCode: 229 });
      await inputEvent(letter);
      await wait(HELD_JAMO_MS);
      expect(tauri.typed).toEqual([text]);
      expect(input.value).toBe('');
    },
  );

  it.each([['각', 'ㄱ', 'r', 'KeyR'], ['ㅋ', 'ㅋ', 'z', 'KeyZ'], ['각', 'ㄱ', 'Process', 'KeyR']])(
    'after %s a typed %s arrives when the browser calls its key "%s"', async (text, letter, key, code) => {
      vi.useFakeTimers();
      await commit(text);
      await press(key, { code });
      await inputEvent(letter);
      expect(input.value).toBe(letter); // held
      await wait(HELD_JAMO_MS);
      expect(tauri.typed).toEqual([text, letter]);
      expect(input.value).toBe('');
    },
  );

  it('its own key before the commit does not count', async () => {
    vi.useFakeTimers();
    await fire('compositionstart', '');
    await inputEvent('ㅎ', 'insertCompositionText', true);
    await press('ㅏ', { code: 'KeyK', keyCode: 229, isComposing: true });
    await inputEvent('하', 'insertCompositionText', true);
    await fire('compositionend', '하');
    await inputEvent('ㅏ');
    await wait(HELD_JAMO_MS);
    expect(tauri.typed).toEqual(['하']);
  });
});

describe('ㅋㅋ after a committed ㅋ', () => {
  beforeEach(async () => { await commit('ㅋ'); vi.useFakeTimers(); });

  it('typed slowly', async () => {
    for (let i = 0; i < 2; i++) {
      await press('ㅋ', { code: 'KeyZ' });
      await inputEvent('ㅋ');
      await wait(HELD_JAMO_MS);
    }
    expect(tauri.typed).toEqual(['ㅋ', 'ㅋ', 'ㅋ']);
  });

  it('typed quickly', async () => {
    await press('ㅋ', { code: 'KeyZ' });
    await inputEvent('ㅋ');
    await press('ㅋ', { code: 'KeyZ' });
    await inputEvent('ㅋㅋ');
    await wait(HELD_JAMO_MS);
    expect(tauri.typed.join('')).toBe('ㅋㅋㅋ');
    expect(input.value).toBe('');
  });
});
