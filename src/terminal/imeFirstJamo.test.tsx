import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The first Hangul letter after an input source switch reaches the bridge as a plain character
// (terminal/heldJamo.ts). Real XTerminal, fake Tauri, as in imeCtrlKeys.test.tsx.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  return {
    typed: [] as string[],
    clipboard: '',
    listeners: new Map<string, (e: { payload: unknown }) => void>(),
  };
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
  readText: vi.fn(async () => tauri.clipboard),
  writeText: vi.fn(async () => {}),
}));

import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';
import { HELD_JAMO_MS } from './heldJamo';
import { IME_TRACE_KEY, type ImeTraceEvent } from './imeTrace';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5 }); });
const typed = () => tauri.typed.join('');

let host: HTMLDivElement;
let root: Root;
let input: HTMLTextAreaElement;
let n = 0;
let id = '';

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  id = `ime-first-${++n}`;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<XTerminal terminalId={id} workDir="/tmp" isActive inputMode="direct" />); });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  input = [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
  input.focus();
  tauri.typed.length = 0;
  tauri.clipboard = '';
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  localStorage.removeItem(IME_TRACE_KEY);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const press = async (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init });
  await act(async () => { input.dispatchEvent(e); });
  return e;
};
/** The field's new value, and the input event that reports it. */
const inputEvent = (value: string, inputType = 'insertText', isComposing = false) => act(async () => {
  input.value = value;
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType, isComposing }));
});
const fire = (type: string, data: string) => act(async () => {
  input.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
});
// The class goes with the preedit text; the overlay itself needs a cell size, which jsdom lacks.
const preeditShown = () => !!host.querySelector('.octo-ime-preedit');
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** ㅎ as a plain character: nothing sent, still in the field, shown. */
const hold = async (letter = 'ㅎ') => {
  await inputEvent(letter);
  expect(tauri.typed).toEqual([]);
  expect(input.value).toBe(letter);
  expect(preeditShown()).toBe(true);
};

describe('a plain first letter, then the input method goes on', () => {
  it('a composition that replaces it sends the syllable once', async () => {
    await hold();
    await fire('compositionstart', 'ㅎ');
    expect(preeditShown()).toBe(true);
    await fire('compositionupdate', '하');
    await inputEvent('하', 'insertCompositionText', true);
    expect(tauri.typed).toEqual([]);
    await fire('compositionend', '하');
    await inputEvent('하');
    expect(tauri.typed).toEqual(['하']);
    expect(input.value).toBe('');
    expect(preeditShown()).toBe(false);
  });

  it('a composition that replaces it without a compositionstart, too', async () => {
    await hold();
    await inputEvent('하', 'insertCompositionText', true);
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['하']);
  });

  it('a composition next to it sends both, once', async () => {
    await hold('ㅋ');
    await fire('compositionstart', '');
    await fire('compositionupdate', 'ㅋ');
    await inputEvent('ㅋㅋ', 'insertCompositionText', true);
    await fire('compositionend', 'ㅋ');
    expect(tauri.typed).toEqual(['ㅋㅋ']);
  });

  it('a composition over it outlives the timeout', async () => {
    vi.useFakeTimers();
    await hold();
    await fire('compositionstart', 'ㅎ');
    await inputEvent('하', 'insertCompositionText', true);
    await wait(HELD_JAMO_MS * 3);
    expect(tauri.typed).toEqual([]);
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['하']);
  });

  it('plain input events that rewrite it send the last text once', async () => {
    vi.useFakeTimers();
    await hold();
    await wait(HELD_JAMO_MS - 100);
    await inputEvent('하', 'insertReplacementText');
    await wait(HELD_JAMO_MS - 100); // each event starts the wait again
    await inputEvent('한', 'insertReplacementText');
    expect(tauri.typed).toEqual([]);
    await wait(HELD_JAMO_MS);
    expect(tauri.typed).toEqual(['한']);
    expect(input.value).toBe('');
    expect(preeditShown()).toBe(false);
  });

  it('the letter deleted and the syllable inserted is one syllable', async () => {
    await hold();
    await inputEvent('', 'deleteContentBackward');
    await inputEvent('하');
    await press('Enter');
    expect(tauri.typed).toEqual(['하', '\r']);
  });

  it('Ctrl+U on the composition over it enters the syllable first', async () => {
    await hold();
    await fire('compositionstart', 'ㅎ');
    await fire('compositionupdate', '하');
    await inputEvent('하', 'insertCompositionText', true);
    await press('ㅕ', { code: 'KeyU', ctrlKey: true, isComposing: true, keyCode: 229 });
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['하', '\x15']);
  });
});

describe('a plain first letter, then something else', () => {
  it('is sent after the timeout', async () => {
    vi.useFakeTimers();
    await hold('ㅋ');
    await wait(HELD_JAMO_MS - 1);
    expect(tauri.typed).toEqual([]);
    await wait(1);
    expect(tauri.typed).toEqual(['ㅋ']);
    expect(input.value).toBe('');
    expect(preeditShown()).toBe(false);
    // The same letter again is a new one, not an echo of the first.
    await inputEvent('ㅋ');
    await wait(HELD_JAMO_MS);
    expect(tauri.typed).toEqual(['ㅋ', 'ㅋ']);
  });

  it.each<[string, KeyboardEventInit, string]>([
    ['Enter', {}, '\r'],
    ['Enter', { keyCode: 229 }, '\r'],
    ['Enter', { shiftKey: true }, '\x1b[13;2u'],
    ['Tab', {}, '\t'],
    ['ArrowLeft', {}, '\x1b[D'],
    ['Escape', {}, '\x1b'],
    ['Escape', { keyCode: 229 }, '\x1b'],
    ['Delete', {}, '\x1b[3~'],
    ['ㅕ', { code: 'KeyU', ctrlKey: true }, '\x15'],
    ['Process', { code: 'KeyD', ctrlKey: true, keyCode: 229 }, '\x04'],
    ['Backspace', { altKey: true }, '\x1b\x7f'],
  ])('%s %o: the letter first, then the key', async (key, init, bytes) => {
    await hold();
    expect((await press(key, init)).defaultPrevented).toBe(true);
    expect(tauri.typed).toEqual(['ㅎ', bytes]);
    expect(input.value).toBe('');
    expect(preeditShown()).toBe(false);
  });

  it('another character goes out right after it', async () => {
    await hold();
    await press('a');
    await inputEvent('ㅎa');
    expect(tauri.typed).toEqual(['ㅎ', 'a']);
    expect(input.value).toBe('');
  });

  it('Backspace removes it and sends nothing; the next one is for the terminal', async () => {
    vi.useFakeTimers();
    await hold();
    expect((await press('Backspace')).defaultPrevented).toBe(true);
    await wait(HELD_JAMO_MS);
    expect(tauri.typed).toEqual([]);
    expect(input.value).toBe('');
    expect(preeditShown()).toBe(false);
    await press('Backspace');
    expect(tauri.typed).toEqual(['\x7f']);
  });

  it.each([{ keyCode: 67 }, { keyCode: 229 }])('Ctrl+C drops it like a composing syllable %o', async (init) => {
    await hold();
    await press('ㅊ', { code: 'KeyC', ctrlKey: true, ...init });
    expect(tauri.typed).toEqual(['\x03']);
    expect(input.value).toBe('');
    expect(preeditShown()).toBe(false);
  });

  it('modifiers and Ctrl+Space leave it alone', async () => {
    await hold();
    await press('Shift', { shiftKey: true });
    await press('Control', { ctrlKey: true });
    await press('Meta', { metaKey: true });
    await press(' ', { code: 'Space', ctrlKey: true });
    expect(tauri.typed).toEqual([]);
    expect(input.value).toBe('ㅎ');
  });

  it('a click anywhere sends it', async () => {
    await hold();
    await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect(tauri.typed).toEqual(['ㅎ']);
  });

  it('losing the focus sends it', async () => {
    await hold();
    await act(async () => { input.blur(); });
    expect(tauri.typed).toEqual(['ㅎ']);
  });

  it('Cmd+V pastes after it', async () => {
    tauri.clipboard = 'pasted';
    await hold();
    await press('ㅍ', { code: 'KeyV', metaKey: true });
    await until(() => expect(typed()).toContain('pasted'));
    expect(tauri.typed[0]).toBe('ㅎ');
  });

  it('a paste event pastes after it', async () => {
    await hold();
    const e = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', { value: { getData: (t: string) => (t === 'text/plain' ? 'pasted' : ''), items: [], files: [] } });
    await act(async () => { input.dispatchEvent(e); });
    await until(() => expect(typed()).toContain('pasted'));
    expect(tauri.typed[0]).toBe('ㅎ');
  });
});

describe('everything else is as before', () => {
  it.each(['a', '1', ' ', 'に', '你', '하'])('a plain "%s" is sent at once', async (c) => {
    await inputEvent(c);
    expect(tauri.typed).toEqual([c]);
    expect(input.value).toBe('');
    expect(preeditShown()).toBe(false);
  });

  it('a normal composition sends its text once, without its echoes', async () => {
    await fire('compositionstart', '');
    await fire('compositionupdate', 'ㅎ');
    await inputEvent('ㅎ', 'insertCompositionText', true);
    await fire('compositionupdate', '하');
    await inputEvent('하', 'insertCompositionText', true);
    expect(tauri.typed).toEqual([]);
    await fire('compositionend', '하');
    await inputEvent('하');
    await inputEvent('ㅏ');
    expect(tauri.typed).toEqual(['하']);
    expect(input.value).toBe('');
  });
});

describe('the event recorder', () => {
  const trace = () => (window as unknown as { __imeTrace?: ImeTraceEvent[] }).__imeTrace;
  beforeEach(() => { delete (window as unknown as { __imeTrace?: ImeTraceEvent[] }).__imeTrace; });

  it('is off by default', async () => {
    await inputEvent('ㅎ');
    expect(trace()).toBeUndefined();
  });

  it('keeps the last events, and no text longer than one syllable', async () => {
    localStorage.setItem(IME_TRACE_KEY, '1');
    await press('s', { keyCode: 83 });
    await inputEvent('secret');
    await inputEvent('ㅎ');
    expect(trace()).toMatchObject([
      { type: 'keydown', key: '<1>', valueLength: 0 },
      { type: 'input', inputType: 'insertText', data: '<6>', valueLength: 6, valueIsJamo: false },
      { type: 'input', inputType: 'insertText', data: 'ㅎ', isComposing: false, valueLength: 1, valueIsJamo: true },
    ]);
    expect(trace()![0].keyCode).toBeUndefined();
    for (let i = 0; i < 250; i++) input.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'ㅎ' }));
    expect(trace()).toHaveLength(200);
  });
});
