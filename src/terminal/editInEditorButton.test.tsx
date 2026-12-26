import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The "Edit input in editor" strip button in the real XTerminal with a fake Tauri.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  // On macOS the tooltip must still say Ctrl, not Cmd.
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  // The hidden IME textarea exists only inside Tauri on macOS/Windows.
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' });
  return {
    typed: [] as string[],
    listeners: new Map<string, (e: { payload: unknown }) => void>(),
    /** The answer of `terminal_shell_in_front`. */
    shellInFront: (async () => false) as () => Promise<boolean | null>,
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false, // tab sharing asks on unmount
  invoke: vi.fn(async (cmd: string, args?: { data?: string }) => {
    if (cmd === 'write_to_pty') tauri.typed.push(args?.data ?? '');
    if (cmd === 'terminal_shell_in_front') return tauri.shellInFront();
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

import { invoke } from '@tauri-apps/api/core';
import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';
import { TERMINAL_NOTICE_EVENT } from './editInEditor';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5, timeout: 5000 }); });

let host: HTMLDivElement;
let root: Root;
let n = 0;
let id = '';

const open = async (cliType: 'claude' | 'codex' | 'shell') => {
  await act(async () => {
    root.render(<XTerminal terminalId={id} workDir="/tmp" isActive cliType={cliType} />);
  });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  if (cliType === 'shell') return;
  // The launch command is typed first; only what a click adds counts.
  await until(() => expect(tauri.typed.join('')).toContain(cliType));
  tauri.typed.length = 0;
};
const button = () => [...host.querySelectorAll<HTMLButtonElement>('button[title]')].find((b) => b.title.includes('Ctrl+G'));
/** Program output: OSC 7501 agent reports and OSC 133 prompt marks. */
const output = (...oscs: string[]) => act(async () => {
  tauri.listeners.get(`pty-data-${id}`)!({ payload: oscs.map((o) => `\x1b]${o}\x07`).join('') });
});
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 300)); });

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tauri.typed.length = 0;
  tauri.shellInFront = async () => false;
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  vi.mocked(invoke).mockClear();
  id = `edit-in-editor-${++n}`;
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

describe('Edit input in editor button', () => {
  it('sends one Ctrl+G on a Claude tab', async () => {
    await open('claude');
    expect(button()?.title).toMatch(/^\S.* \(Ctrl\+G\)$/);
    await act(async () => { button()!.click(); });
    await until(() => expect(tauri.typed).toContain('\x07'));
    await settle();
    expect(tauri.typed).toEqual(['\x07']);
  });

  it('enters an open Hangul syllable first, once, like the Ctrl+G key', async () => {
    await open('claude');
    const input = [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
    const fire = (type: string, data: string) => act(async () => {
      input.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
    });
    input.focus();
    await fire('compositionstart', '');
    await fire('compositionupdate', '요');
    input.value = '요';
    expect(host.querySelector('.octo-ime-preedit')).not.toBeNull();
    await act(async () => { button()!.click(); });
    await until(() => expect(tauri.typed).toContain('\x07'));
    // The IME commits late.
    await fire('compositionend', '요');
    await settle();
    expect(tauri.typed).toEqual(['요', '\x07']);
    expect(host.querySelector('.octo-ime-preedit')).toBeNull();
    expect(input.value).toBe('');
  });

  it('goes away when Claude quits to the shell, and comes back with the next one', async () => {
    await open('claude');
    expect(button()).toBeDefined(); // no report yet: unknown
    await output('7501;?', '7501;state=idle:app=claude');
    await settle();
    expect(button()).toBeDefined();
    await output('7501;state=clear');
    await until(() => expect(button()).toBeUndefined());
    await output('7501;?', '7501;state=idle:app=claude');
    await until(() => expect(button()).toBeDefined());
  });

  it('follows the prompt marks of the shell for an agent without reports', async () => {
    await open('codex');
    await output('133;A');
    await settle();
    expect(button()).toBeDefined();
    await output('133;C');
    await output('133;D;0', '133;A');
    await until(() => expect(button()).toBeUndefined());
    await output('133;C');
    await until(() => expect(button()).toBeDefined());
  });

  /** Keys as xterm hands them over: typed text in one write, Enter in the next. */
  const type = (...writes: string[]) => act(async () => {
    const helper = [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
    for (const data of writes) {
      if (data === '\r') {
        helper.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' }));
      } else {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(helper, data);
        helper.dispatchEvent(new InputEvent('input', { bubbles: true, data, inputType: 'insertText' }));
      }
    }
  });

  it('comes back when a command is entered by hand after Claude quit, in a shell without prompt marks', async () => {
    await open('claude');
    await output('7501;?', '7501;state=idle:app=claude', '7501;state=clear');
    await until(() => expect(button()).toBeUndefined());
    await type('\r'); // an empty line runs nothing
    await settle();
    expect(button()).toBeUndefined();
    await type('codex', '\r');
    await until(() => expect(button()).toBeDefined());
    // A Claude that starts and quits again is known once more.
    await output('7501;?', '7501;state=idle:app=claude', '7501;state=clear');
    await until(() => expect(button()).toBeUndefined());
  });

  describe('looks who is in front before it presses the key', () => {
    const notices: string[] = [];
    const heard = (e: Event) => { notices.push(String((e as CustomEvent).detail)); };
    beforeEach(() => { notices.length = 0; window.addEventListener(TERMINAL_NOTICE_EVENT, heard); });
    afterEach(() => window.removeEventListener(TERMINAL_NOTICE_EVENT, heard));
    const asked = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'terminal_shell_in_front');

    /** Claude quit, then `ls` was run: the button is back, but the shell prompt is in front. */
    const atShellPromptAfterLs = async () => {
      await open('claude');
      await output('7501;?', '7501;state=idle:app=claude', '7501;state=clear');
      await until(() => expect(button()).toBeUndefined());
      await type('ls', '\r');
      await until(() => expect(button()).toBeDefined());
      await settle();
      tauri.typed.length = 0;
    };

    it('the shell: nothing is typed, a notice says why, and the button goes until the next command', async () => {
      await atShellPromptAfterLs();
      tauri.shellInFront = async () => true;
      await act(async () => { button()!.click(); });
      await until(() => expect(button()).toBeUndefined());
      await settle();
      expect(asked()).toEqual([['terminal_shell_in_front', { terminalId: id }]]);
      expect(tauri.typed).toEqual([]);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatch(/shell prompt|셸 프롬프트/);
      await type('codex', '\r');
      await until(() => expect(button()).toBeDefined());
    });

    it('the shell, with an open Hangul syllable: the syllable is entered, no Ctrl+G', async () => {
      await atShellPromptAfterLs();
      tauri.shellInFront = async () => true;
      const input = [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
      const fire = (kind: string, data: string) => act(async () => {
        input.dispatchEvent(new CompositionEvent(kind, { bubbles: true, data }));
      });
      input.focus();
      await fire('compositionstart', '');
      await fire('compositionupdate', '요');
      input.value = '요';
      await act(async () => { button()!.click(); });
      await until(() => expect(notices).toHaveLength(1));
      await fire('compositionend', '요');
      await settle();
      expect(tauri.typed).toEqual(['요']);
    });

    it.each<[string, string, () => Promise<boolean | null>]>([
      ['a program', 'MacIntel', async () => false],
      ['a system that cannot look (Windows)', 'Win32', async () => null],
    ])('%s: Ctrl+G once, no notice', async (_who, platform, answer) => {
      await atShellPromptAfterLs();
      Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
      tauri.shellInFront = answer;
      await act(async () => { button()!.click(); });
      await until(() => expect(tauri.typed).toContain('\x07'));
      await settle();
      await settle();
      expect(asked()).toHaveLength(1);
      expect(tauri.typed).toEqual(['\x07']);
      expect(notices).toEqual([]);
      expect(button()).toBeDefined();
    });

    it.each<[string, () => Promise<boolean | null>]>([
      ['an error', async () => { throw new Error('no such command'); }],
      ['a failed look on macOS (null)', async () => null],
      ['no answer within 400 ms, then a program', () => new Promise((resolve) => { setTimeout(() => resolve(false), 600); })],
      ['no answer within 400 ms, then the shell', () => new Promise((resolve) => { setTimeout(() => resolve(true), 600); })],
    ])('%s: nothing is typed, a notice says so, and the button stays', async (_who, answer) => {
      await atShellPromptAfterLs();
      tauri.shellInFront = answer;
      await act(async () => { button()!.click(); });
      await until(() => expect(notices).toHaveLength(1));
      await settle();
      await settle();
      expect(asked()).toHaveLength(1);
      expect(tauri.typed).toEqual([]);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatch(/nothing was sent|아무것도 보내지 않았습니다/);
      expect(button()).toBeDefined();
    });

    it.each<[string, boolean, string[], number]>([
      ['a program', false, ['\x07'], 0],
      ['the shell', true, [], 1],
    ])('%s: clicks while the answer is pending are ignored, a later one is not', async (_who, shell, typed, notes) => {
      await atShellPromptAfterLs();
      const answers: ((shell: boolean) => void)[] = [];
      tauri.shellInFront = () => new Promise((resolve) => { answers.push(resolve); });
      await act(async () => { button()!.click(); button()!.click(); });
      await act(async () => { button()!.click(); });
      await act(async () => { answers.forEach((answer) => answer(shell)); });
      await settle();
      expect(asked()).toHaveLength(1);
      expect(tauri.typed).toEqual(typed);
      expect(notices).toHaveLength(notes);
      if (shell) return; // the button is gone
      tauri.shellInFront = async () => false;
      await settle(); // past the double-click window
      await act(async () => { button()!.click(); });
      await settle();
      expect(tauri.typed).toEqual(['\x07', '\x07']);
    });

    it('a double click with an instant answer sends one Ctrl+G', async () => {
      await atShellPromptAfterLs();
      tauri.shellInFront = async () => false;
      await act(async () => { button()!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
      await act(async () => { button()!.click(); });
      await settle();
      expect(asked()).toHaveLength(1);
      expect(tauri.typed).toEqual(['\x07']);
    });

    it('the other strip buttons do not ask', async () => {
      await open('claude');
      const others = [...host.querySelectorAll<HTMLButtonElement>('[data-terminal-gutter] button')].filter((b) => b !== button());
      expect(others.length).toBeGreaterThanOrEqual(5);
      for (const other of others) await act(async () => { other.click(); });
      await settle();
      expect(asked()).toEqual([]);
    });
  });

  it('stays away on a shell tab after a command', async () => {
    await open('shell');
    await type('codex', '\r');
    await settle();
    expect(button()).toBeUndefined();
  });

  it('is not there on a shell tab', async () => {
    await open('shell');
    expect(host.querySelectorAll('button[title]').length).toBeGreaterThan(0); // the strip itself is
    expect(button()).toBeUndefined();
  });
});
