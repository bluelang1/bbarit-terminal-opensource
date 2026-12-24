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

import { XTerminal, disposeTerminal } from '../XTerminal';

const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

let host: HTMLDivElement;
let root: Root;
let bridge: HTMLTextAreaElement;
let n = 0;
let id = '';

const render = (props: { isActive?: boolean; inputMode?: 'direct' | 'ime' } = {}) => act(async () => {
  root.render(<XTerminal terminalId={id} workDir="/tmp" isActive {...props} />);
});

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  id = `ime-ctrl-${++n}`;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await render();
  // The window ^C listener needs the terminal, which exists only after the first activation:
  // switching away and back is the state every tab is in after a moment of use.
  await render({ isActive: false });
  await render();
  await wait(250);
  bridge = [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
  bridge.focus();
  tauri.typed.length = 0;
  tauri.copied.length = 0;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const press = async (init: KeyboardEventInit, el: HTMLElement = bridge) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  await act(async () => { el.dispatchEvent(e); });
  return e;
};
const fire = (type: string, data: string) => act(async () => {
  bridge.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
});
const compose = async (text: string) => {
  await fire('compositionstart', '');
  bridge.value = text;
  await fire('compositionupdate', text);
};
// The class goes with the preedit text; the overlay itself needs a cell size, which jsdom lacks.
const preeditShown = () => !!host.querySelector('.octo-ime-preedit');

describe('Ctrl keys while a Hangul syllable is being composed', () => {
  it('Ctrl+C sends exactly one ^C and drops the syllable, also when the IME commits it late', async () => {
    await compose('하');
    expect(preeditShown()).toBe(true);
    const e = await press({ key: 'ㅊ', code: 'KeyC', ctrlKey: true, isComposing: true, keyCode: 229 });
    expect(tauri.typed).toEqual(['\x03']);
    expect(e.defaultPrevented).toBe(true);
    expect(preeditShown()).toBe(false);
    expect(bridge.value).toBe('');
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['\x03']);
    await wait(50);
    expect(document.activeElement).toBe(bridge);
  });

  it.each([
    ['U', 'ㅕ', '\x15'], ['D', 'Process', '\x04'], ['Z', 'ㅋ', '\x1a'], ['A', 'a', '\x01'], ['R', 'ㄱ', '\x12'],
  ])('Ctrl+%s reaches the terminal', async (letter, key, code) => {
    await compose('하');
    await press({ key, code: `Key${letter}`, ctrlKey: true, isComposing: true });
    expect(tauri.typed).toEqual([code]);
    expect(preeditShown()).toBe(false);
  });

  it('the next syllable is composed and committed as usual', async () => {
    await compose('하');
    await press({ key: 'ㅕ', code: 'KeyU', ctrlKey: true, isComposing: true });
    await fire('compositionend', '하');
    await wait(50);
    await compose('나');
    await fire('compositionend', '나');
    expect(tauri.typed).toEqual(['\x15', '나']);
  });

  it('letters, a bare Control and Ctrl+Alt (AltGr) stay with the IME', async () => {
    await compose('하');
    for (const init of [
      { key: 'a', code: 'KeyA' },
      { key: 'Control', code: 'ControlLeft', ctrlKey: true },
      { key: 'Process', code: 'KeyE', ctrlKey: true, altKey: true },
    ]) {
      const e = await press({ ...init, isComposing: true, keyCode: 229 });
      expect(e.defaultPrevented).toBe(false);
    }
    await press({ key: 'v', code: 'KeyV', ctrlKey: true, isComposing: true }); // the paste listener's
    expect(tauri.typed).toEqual([]);
    expect(preeditShown()).toBe(true);
  });

  it('Esc still drops the syllable and sends one ESC', async () => {
    await compose('하');
    await press({ key: 'Escape', code: 'Escape', isComposing: true });
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['\x1b']);
    expect(preeditShown()).toBe(false);
  });

  it('Ctrl+C on a selection copies it and keeps the syllable', async () => {
    await act(async () => { tauri.listeners.get(`pty-data-${id}`)?.({ payload: 'hello' }); });
    await wait(100);
    await press({ key: 'a', code: 'KeyA', metaKey: true });
    await compose('하');
    await press({ key: 'ㅊ', code: 'KeyC', ctrlKey: true, isComposing: true });
    expect(tauri.copied.join('')).toContain('hello');
    expect(tauri.typed).toEqual([]);
    expect(preeditShown()).toBe(true);
  });
});

describe('input bar', () => {
  it('Ctrl+C and Ctrl+D reach the terminal while composing', async () => {
    await render({ inputMode: 'ime' });
    await wait(50);
    const bar = host.querySelector<HTMLInputElement>('input[type="text"]')!;
    bar.focus();
    for (const [letter, code] of [['C', '\x03'], ['D', '\x04']]) {
      tauri.typed.length = 0;
      await act(async () => { bar.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
      await press({ key: 'a', code: 'KeyA', isComposing: true }, bar);
      expect(tauri.typed).toEqual([]);
      await press({ key: 'Process', code: `Key${letter}`, ctrlKey: true, isComposing: true }, bar);
      expect(tauri.typed).toEqual([code]);
      await wait(50);
    }
  });
});
