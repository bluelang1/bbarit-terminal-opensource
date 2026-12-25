import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Ctrl+C / Cmd+C through the real XTerminal with a fake Tauri: several listeners see the same key
// (window capture, the IME textarea, the input bar, xterm), so only the sum of them means anything.
const tauri = vi.hoisted(() => {
  // Read at import time (platform) and at render time (Tauri → IME bridge).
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

/** The xterm instance the component created last. */
let term: Terminal | null = null;

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5 }); });

let host: HTMLDivElement;
let root: Root;
let n = 0;
let id = '';

type Mode = 'bridge' | 'direct' | 'bar';
const render = (mode: Mode, isActive = true) => act(async () => {
  root.render(<XTerminal terminalId={id} workDir="/tmp" isActive={isActive} inputMode={mode === 'bar' ? 'ime' : 'direct'} />);
});
const output = async (text: string) => {
  await act(async () => { tauri.listeners.get(`pty-data-${id}`)?.({ payload: text }); });
};
const screenShows = (text: string) => until(() => {
  const buf = term!.buffer.active;
  const lines = Array.from({ length: buf.length }, (_, i) => buf.getLine(i)?.translateToString(true));
  expect(lines).toContain(text);
});

/** `fresh` = never switched away from, like a terminal popped out into its own window. */
const open = async (mode: Mode, fresh = false) => {
  const opened = vi.spyOn(Terminal.prototype, 'open'); // calls through
  if (mode === 'direct') delete (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  await render(mode);
  if (!fresh) {
    await render(mode, false);
    await render(mode);
  }
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  term = opened.mock.contexts.at(-1) as Terminal;
  await output('hello');
  await screenShows('hello');
  const el = mode === 'bar'
    ? host.querySelector<HTMLInputElement>('input[type="text"]')!
    : [...host.querySelectorAll('textarea')].find((t) => t.classList.contains('xterm-helper-textarea') === (mode === 'direct'))!;
  el.focus();
  expect(document.activeElement).toBe(el);
  tauri.typed.length = 0;
  tauri.copied.length = 0;
  return el;
};

beforeEach(() => {
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  id = `ctrl-c-${++n}`;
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

const press = (el: HTMLElement, letter: string, mod: KeyboardEventInit) => act(async () => {
  el.dispatchEvent(new KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, key: letter, code: `Key${letter.toUpperCase()}`, keyCode: letter.toUpperCase().charCodeAt(0), ...mod,
  }));
});
const ctrl = (el: HTMLElement, letter = 'c') => press(el, letter, { ctrlKey: true });
const cmd = (el: HTMLElement, letter = 'c') => press(el, letter, { metaKey: true });
const programCopies = async (text: string) => {
  await output(`\x1b]52;c;${btoa(text)}\x07`);
  await until(() => expect(tauri.copied).toContain(text));
};
const copies = () => [...new Set(tauri.copied.map((s) => s.trim()))];

describe.each<Mode>(['bridge', 'direct'])('Cmd+C, %s', (mode) => {
  it('copies the visible selection, keeps it and sends nothing', async () => {
    const el = await open(mode);
    await cmd(el, 'a');
    await cmd(el);
    expect(copies()).toEqual(['hello']);
    expect(term!.hasSelection()).toBe(true);
    expect(tauri.typed).toEqual([]);
  });

  it('copies again what the program copied when nothing is selected', async () => {
    const el = await open(mode);
    await programCopies('from the agent');
    tauri.copied.length = 0;
    await cmd(el);
    expect(copies()).toEqual(['from the agent']);
    expect(tauri.typed).toEqual([]);
  });

  it('does nothing when nothing was ever copied', async () => {
    const el = await open(mode);
    await cmd(el);
    expect(tauri.copied).toEqual([]);
    expect(tauri.typed).toEqual([]);
  });
});

describe.each<[string, Mode, boolean]>([
  ['IME textarea', 'bridge', false],
  ['IME textarea, popped-out window', 'bridge', true],
  ['xterm itself', 'direct', false],
  ['xterm itself, popped-out window', 'direct', true],
  ['input bar', 'bar', false],
  ['input bar, popped-out window', 'bar', true],
])('Ctrl+C with the focus on: %s', (_label, mode, fresh) => {
  it('sends one ^C per press', async () => {
    const el = await open(mode, fresh);
    await ctrl(el);
    expect(tauri.typed).toEqual(['\x03']);
    await ctrl(el);
    expect(tauri.typed).toEqual(['\x03', '\x03']);
    expect(tauri.copied).toEqual([]);
  });

  it('interrupts after the program copied something, and leaves the clipboard alone', async () => {
    const el = await open(mode, fresh);
    await programCopies('from the agent');
    expect(copies()).toEqual(['from the agent']);
    tauri.copied.length = 0;
    await ctrl(el);
    expect(tauri.typed).toEqual(['\x03']);
    expect(tauri.copied).toEqual([]);
  });

  it('copies a visible selection once and lets go of it: the next press interrupts', async () => {
    const el = await open(mode, fresh);
    await act(async () => { term!.selectAll(); });
    await ctrl(el);
    expect(tauri.copied.map((s) => s.trim())).toEqual(['hello']);
    expect(tauri.typed).toEqual([]);
    expect(term!.hasSelection()).toBe(false);
    await ctrl(el);
    expect(tauri.typed).toEqual(['\x03']);
    expect(tauri.copied).toHaveLength(1);
  });

  it('interrupts after the selection was cleared by a click', async () => {
    const el = await open(mode, fresh);
    await act(async () => { term!.selectAll(); });
    await clickTerminal();
    tauri.copied.length = 0;
    el.focus();
    await ctrl(el);
    expect(tauri.typed).toEqual(['\x03']);
    expect(tauri.copied).toEqual([]);
  });

  it('sends every other Ctrl+letter once', async () => {
    const el = await open(mode, fresh);
    // C is above, V pastes, F opens the search bar when xterm has the keyboard.
    for (const letter of 'abdeghijklmnopqrstuwxyz') {
      tauri.typed.length = 0;
      await ctrl(el, letter);
      expect([letter, ...tauri.typed]).toEqual([letter, String.fromCharCode(letter.charCodeAt(0) - 96)]);
    }
  });
});

describe('Ctrl+C details', () => {
  it('a selection that scrolled out of view is copied once, then Ctrl+C interrupts', async () => {
    const el = await open('bridge');
    await act(async () => { term!.select(0, 0, 5); });
    await output(`\r\n${Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\r\n')}`);
    await screenShows('line 199');
    expect(term!.hasSelection()).toBe(true);
    await ctrl(el);
    await ctrl(el);
    await ctrl(el);
    expect(tauri.copied).toEqual(['hello']);
    expect(tauri.typed).toEqual(['\x03', '\x03']);
  });

  it('interrupts when only blank cells are selected', async () => {
    const el = await open('bridge');
    await act(async () => { term!.select(10, 0, 5); });
    expect(term!.hasSelection()).toBe(true);
    await ctrl(el);
    expect(tauri.typed).toEqual(['\x03']);
    expect(tauri.copied).toEqual([]);
  });

  it("sends one ^C when the focus slipped to xterm's own textarea", async () => {
    await open('bridge');
    const helper = host.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!;
    helper.focus();
    await ctrl(helper);
    expect(tauri.typed).toEqual(['\x03']);
  });

  it('interrupts the pane that has the focus, not the active one beside it', async () => {
    await act(async () => {
      root.render(<>
        <div id="a"><XTerminal terminalId={id} workDir="/tmp" isActive /></div>
        <div id="b"><XTerminal terminalId={`${id}-b`} workDir="/tmp" isActive={false} /></div>
      </>);
    });
    await until(() => expect(isTerminalPtyStarted(id) && isTerminalPtyStarted(`${id}-b`)).toBe(true));
    const other = host.querySelector<HTMLTextAreaElement>('#b textarea:not(.xterm-helper-textarea)')!;
    other.focus();
    vi.mocked(invoke).mockClear();
    await ctrl(other);
    const writes = vi.mocked(invoke).mock.calls.filter(([cmdName]) => cmdName === 'write_to_pty').map(([, args]) => args);
    expect(writes).toEqual([{ terminalId: `${id}-b`, data: '\x03' }]);
    disposeTerminal(`${id}-b`);
  });

  it('copies text selected in the input bar natively, without an interrupt', async () => {
    const bar = await open('bar') as HTMLInputElement;
    bar.value = 'abc';
    bar.setSelectionRange(0, 2);
    await ctrl(bar);
    expect(tauri.typed).toEqual([]);
    expect(tauri.copied).toEqual([]);
  });

  it('leaves Ctrl+Alt+C (AltGr+C types a letter on some keyboards) alone', async () => {
    const el = await open('bridge');
    await press(el, 'c', { key: 'ć', ctrlKey: true, altKey: true });
    expect(tauri.typed).toEqual([]);
  });
});

const mouse = (el: Element, type: string, init: MouseEventInit) => act(async () => {
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1, ...init }));
});
async function clickTerminal() {
  const el = host.querySelector('.xterm')!;
  await mouse(el, 'mousedown', {});
  await mouse(el, 'mouseup', {});
  await until(() => expect(term!.hasSelection()).toBe(false));
}
