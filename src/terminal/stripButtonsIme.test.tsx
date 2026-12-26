import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The strip buttons of the real XTerminal (with a fake Tauri) while a Hangul syllable is still being
// composed: one that types enters the syllable first, one that clears the line drops it.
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

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5, timeout: 4000 }); });
const settle = (ms = 300) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

let host: HTMLDivElement;
let root: Root;
let input: HTMLTextAreaElement | HTMLInputElement;
let n = 0;
let id = '';

const open = async (cliType: 'shell' | 'claude' | 'bbarit' = 'shell', inputMode: 'direct' | 'ime' = 'direct') => {
  await act(async () => {
    root.render(<XTerminal terminalId={id} workDir="/tmp" isActive cliType={cliType} inputMode={inputMode} />);
  });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  // The launch command is typed first; only what a click adds counts.
  if (cliType !== 'shell') await until(() => expect(tauri.typed.length).toBeGreaterThan(0));
  await settle();
  input = inputMode === 'ime'
    ? host.querySelector<HTMLInputElement>('input[type="text"]')!
    : [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
  input.focus();
  tauri.typed.length = 0;
};

const BUTTONS = {
  clearInput: /^(Clear input|입력 지우기)/,
  clearInputAll: /^(Clear all input|입력 전체 지우기)/,
  clearView: /^(Clear terminal|Clear|터미널 클리어)( \(.*\))?$/,
  runAgain: /\n!!$/,
  quickCommand: /\nnpm run build$/,
};
const click = async (name: keyof typeof BUTTONS) => {
  const button = [...host.querySelectorAll<HTMLButtonElement>('[data-terminal-gutter] button')].find((b) => BUTTONS[name].test(b.title));
  if (!button) throw new Error(`no ${name} button`);
  await act(async () => { button.click(); });
};

const setValue = (value: string) => {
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
/** The input method commits after the click: compositionend, then the input event WebKit sends. */
const commitLate = async (text: string) => {
  await fire('compositionend', text);
  await inputEvent(text, 'insertText', false);
};
const preeditShown = () => !!host.querySelector('.octo-ime-preedit');

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tauri.typed.length = 0;
  id = `strip-ime-${++n}`;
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

describe('strip buttons that type', () => {
  it.each([['runAgain', '!!'], ['quickCommand', 'npm run build']] as const)('%s enters the open syllable first, then its command, once', async (name, command) => {
    await open();
    await compose('하');
    await click(name);
    await until(() => expect(tauri.typed).toContain('\r'));
    await commitLate('하');
    await settle();
    expect(tauri.typed).toEqual(['하', command, '\r']);
    expect(preeditShown()).toBe(false);
    expect(input.value).toBe('');
  });

  it.each([['runAgain', '!!'], ['quickCommand', 'npm run build']] as const)('%s without a composition sends only its command', async (name, command) => {
    await open();
    await click(name);
    await settle(500);
    expect(tauri.typed).toEqual([command, '\r']);
  });
});

describe('strip buttons that clear', () => {
  it.each(['clearInput', 'clearInputAll'] as const)('%s drops the open syllable, also when it is committed late', async (name) => {
    await open();
    await compose('하');
    await click(name);
    expect(preeditShown()).toBe(false);
    await commitLate('하');
    await settle();
    expect(tauri.typed).toEqual(['\x05\x15']);
    expect(input.value).toBe('');
  });

  it('the syllable typed after a clear is entered as usual, even the same one', async () => {
    await open();
    await compose('하');
    await click('clearInput');
    await fire('compositionend', '하');
    await until(() => expect(document.activeElement).toBe(input));
    await compose('하');
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['\x05\x15', '하']);
  });

  it('clearInputAll on an agent tab: nothing is typed into the lines it clears', async () => {
    await open('claude');
    await compose('하');
    await click('clearInputAll');
    await commitLate('하');
    await until(() => expect(tauri.typed.length).toBe(60));
    expect(tauri.typed[0]).toBe('\x05\x15');
    expect(new Set(tauri.typed.slice(1))).toEqual(new Set(['\x7f\x05\x15']));
  });

  it.each(['clearInput', 'clearInputAll'] as const)('%s without a composition sends only the clear keys and keeps the focus', async (name) => {
    await open();
    const blurred = vi.fn();
    input.addEventListener('blur', blurred);
    await click(name);
    await settle();
    expect(tauri.typed).toEqual(['\x05\x15']);
    expect(blurred).not.toHaveBeenCalled();
  });

  it('clearInput empties the input bar, and a late commit does not refill it', async () => {
    await open('shell', 'ime');
    await compose('요', '안녕하세');
    await click('clearInput');
    await commitLate('요');
    expect(tauri.typed).toEqual(['\x05\x15']);
    expect(input.value).toBe('');
  });
});

describe('Clear terminal', () => {
  it('only clears the screen: the composition goes on', async () => {
    await open();
    await compose('하');
    await click('clearView');
    expect(preeditShown()).toBe(true);
    await fire('compositionend', '하');
    expect(tauri.typed).toEqual(['하']);
  });

  it('empties the input line on a bbarit agent tab, so the syllable goes too', async () => {
    await open('bbarit');
    await compose('하');
    await click('clearView');
    await commitLate('하');
    expect(tauri.typed).toEqual(['\x15/clear\r']);
  });
});
