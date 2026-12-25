import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Renders the real XTerminal with a fake Tauri and types into it: ^C passes two window listeners
// before the key handler of the hidden IME textarea, so a test of one handler alone proves little.
const tauri = vi.hoisted(() => {
  // The IME bridge exists only inside Tauri on macOS/Windows; both are read at import time.
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  return {
    typed: [] as string[],
    copied: [] as string[],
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
  readText: vi.fn(async () => ''),
  writeText: vi.fn(async (text: string) => { tauri.copied.push(text); }),
}));

import { invoke } from '@tauri-apps/api/core';
import { Terminal } from 'xterm';
import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5 }); });

let host: HTMLDivElement;
let root: Root;
let term: Terminal;
let input: HTMLTextAreaElement | HTMLInputElement;
let n = 0;
let id = '';

const open = async (mode: 'terminal' | 'bar') => {
  const opened = vi.spyOn(Terminal.prototype, 'open'); // calls through
  await act(async () => {
    root.render(<XTerminal terminalId={id} workDir="/tmp" isActive inputMode={mode === 'bar' ? 'ime' : 'direct'} />);
  });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  term = opened.mock.contexts.at(-1) as Terminal;
  input = mode === 'bar'
    ? host.querySelector<HTMLInputElement>('input[type="text"]')!
    : [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
  input.focus();
  tauri.typed.length = 0;
  tauri.copied.length = 0;
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(invoke).mockClear();
  id = `ime-ctrl-${++n}`;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A key as WebKit reports it during a composition. */
const press = async (init: KeyboardEventInit) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, isComposing: true, keyCode: 229, ...init });
  await act(async () => { input.dispatchEvent(e); });
  return e;
};
const ctrl = (letter: string, key = 'Process') => press({ key, code: `Key${letter}`, ctrlKey: true });
const setValue = (value: string) => {
  // Past React's own setter, so that a controlled input sees a change.
  const proto = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
};
const fire = (type: string, data: string) => act(async () => {
  input.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
});
const inputEvent = (value: string, inputType: string, isComposing: boolean) => act(async () => {
  setValue(value);
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType, isComposing }));
});
const compose = async (text: string, before = '') => {
  await fire('compositionstart', '');
  await fire('compositionupdate', text);
  await inputEvent(before + text, 'insertCompositionText', true);
};
// The class goes with the preedit text; the overlay itself needs a cell size, which jsdom lacks.
const preeditShown = () => !!host.querySelector('.octo-ime-preedit');
/** An IME that commits when the field loses the focus, inside our key handler. */
const commitOnBlur = (text: string) => {
  input.addEventListener('blur', () => {
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text }));
    setValue(text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  }, { once: true });
};

describe('terminal: Ctrl keys while a Hangul syllable is being composed', () => {
  beforeEach(() => open('terminal'));

  it.each([
    ['J', 'ㅓ', '\n'], ['M', 'ㅡ', '\r'], ['U', 'ㅕ', '\x15'], ['D', 'Process', '\x04'], ['Z', 'ㅋ', '\x1a'], ['A', 'a', '\x01'], ['K', 'ㅏ', '\x0b'],
  ])('Ctrl+%s enters the syllable, then the key, once each', async (letter, key, code) => {
    await compose('요');
    expect(preeditShown()).toBe(true);
    const e = await ctrl(letter, key);
    expect(tauri.typed).toEqual(['요', code]);
    expect(e.defaultPrevented).toBe(true);
    expect(preeditShown()).toBe(false);
    // The IME commits late: compositionend, then the input event WebKit sends after it.
    await fire('compositionend', '요');
    await inputEvent('요', 'insertText', false);
    expect(tauri.typed).toEqual(['요', code]);
    expect(input.value).toBe('');
    await until(() => expect(document.activeElement).toBe(input));
  });

  it('Ctrl+C drops the syllable and sends only ^C, also when the IME commits it late', async () => {
    await compose('하');
    await ctrl('C', 'ㅊ');
    expect(tauri.typed).toEqual(['\x03']);
    expect(preeditShown()).toBe(false);
    await fire('compositionend', '하');
    await inputEvent('하', 'insertText', false);
    expect(tauri.typed).toEqual(['\x03']);
  });

  it.each([['J', ['요', '\n']], ['C', ['\x03']]])('Ctrl+%s is right when the IME commits during the key', async (letter, sent) => {
    await compose('요');
    commitOnBlur('요');
    await ctrl(letter);
    expect(tauri.typed).toEqual(sent);
  });

  it('the next syllable is composed and committed as usual, even the same one', async () => {
    await compose('요');
    await ctrl('J');
    await fire('compositionend', '요');
    await until(() => expect(document.activeElement).toBe(input));
    await compose('요');
    await fire('compositionend', '요');
    expect(tauri.typed).toEqual(['요', '\n', '요']);
  });

  it('letters, a bare Control, Ctrl+Alt (AltGr) and Ctrl+Space stay with the IME', async () => {
    await compose('하');
    for (const init of [
      { key: 'a', code: 'KeyA' },
      { key: 'Control', code: 'ControlLeft', ctrlKey: true },
      { key: 'Process', code: 'KeyE', ctrlKey: true, altKey: true },
      { key: ' ', code: 'Space', ctrlKey: true },
      { key: 'Process', code: 'Space', ctrlKey: true },
      { key: 'a', code: 'Space', ctrlKey: true },
      { key: ' ', code: '', ctrlKey: true },
    ]) {
      expect((await press(init)).defaultPrevented).toBe(false);
    }
    await ctrl('V'); // the paste listener's
    expect(tauri.typed).toEqual([]);
    expect(preeditShown()).toBe(true);
  });

  it('Esc drops the syllable and sends one ESC', async () => {
    await compose('하');
    await press({ key: 'Escape', code: 'Escape' });
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['\x1b']);
    expect(preeditShown()).toBe(false);
  });

  it('Ctrl+C on a selection copies it and keeps the syllable', async () => {
    await act(async () => { tauri.listeners.get(`pty-data-${id}`)?.({ payload: 'hello' }); });
    await until(() => expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('hello'));
    await act(async () => { term.selectAll(); });
    await compose('하');
    await ctrl('C', 'ㅊ');
    expect(tauri.copied.map((s) => s.trim())).toEqual(['hello']);
    expect(tauri.typed).toEqual([]);
    expect(preeditShown()).toBe(true);
  });
});

describe.each(['terminal', 'bar'] as const)('%s: a Japanese composition keeps its keys', (mode) => {
  const text = 'にほんごのぶんしょう';
  beforeEach(() => open(mode));

  it.each(['K', 'J', 'U', 'H', 'I', 'O', 'P', 'T', 'D'])('Ctrl+%s is left to the IME', async (letter) => {
    await compose(text);
    expect((await ctrl(letter)).defaultPrevented).toBe(false);
    expect(tauri.typed).toEqual([]);
    expect(input.value).toBe(text);
  });

  // As before this handling existed: the window listener sent ^C and left the composition alone.
  it('Ctrl+C sends one ^C and the composition goes on', async () => {
    await compose(text);
    await ctrl('C');
    expect(tauri.typed).toEqual(['\x03']);
    expect(input.value).toBe(text);
    expect(document.activeElement).toBe(input);
  });

  it('so are Ctrl keys while the text is still unknown', async () => {
    await fire('compositionstart', '');
    expect((await ctrl('K')).defaultPrevented).toBe(false);
    expect(tauri.typed).toEqual([]);
  });
});

describe('input bar: Ctrl keys while a Hangul syllable is being composed', () => {
  beforeEach(() => open('bar'));

  it('Ctrl+D goes out and the bar keeps the syllable, once', async () => {
    await compose('요', '안녕하세');
    await ctrl('D');
    await fire('compositionend', '요');
    await inputEvent('안녕하세요', 'insertText', false);
    expect(tauri.typed).toEqual(['\x04']);
    expect(input.value).toBe('안녕하세요');
  });

  it.each([['C', '\x03'], ['U', '\x15']])('Ctrl+%s empties the bar, and a late commit does not refill it', async (letter, code) => {
    await compose('요', '안녕하세');
    await ctrl(letter);
    expect(tauri.typed).toEqual([code]);
    expect(input.value).toBe('');
    await inputEvent('요', 'insertCompositionText', true);
    await fire('compositionend', '요');
    await inputEvent('요', 'insertText', false);
    expect(input.value).toBe('');
    // What the person types next is not taken for the late commit.
    await press({ key: 'a', code: 'KeyA', keyCode: 65, isComposing: false });
    await inputEvent('a', 'insertText', false);
    expect(input.value).toBe('a');
  });

  it('Ctrl+C empties the bar when the IME commits during the key', async () => {
    await compose('요');
    commitOnBlur('요');
    await ctrl('C');
    expect(tauri.typed).toEqual(['\x03']);
    expect(input.value).toBe('');
  });

  it('Ctrl+Space and letters stay with the IME', async () => {
    await compose('요');
    expect((await press({ key: ' ', code: 'Space', ctrlKey: true })).defaultPrevented).toBe(false);
    expect((await press({ key: 'a', code: 'KeyA' })).defaultPrevented).toBe(false);
    expect(tauri.typed).toEqual([]);
  });
});
