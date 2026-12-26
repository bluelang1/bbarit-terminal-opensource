import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The "Edit input in editor" button in a popped-out terminal window: the real page and XTerminal with
// a fake Tauri, as in terminal/editInEditorButton.test.tsx.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' });
  return {
    typed: [] as string[],
    listeners: new Map<string, (e: { payload: unknown }) => void>(),
    shellInFront: (async () => true) as () => Promise<boolean | null>,
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args?: { data?: string }) => {
    if (cmd === 'write_to_pty') tauri.typed.push(args?.data ?? '');
    if (cmd === 'terminal_shell_in_front') return tauri.shellInFront();
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => {}),
  emitTo: vi.fn(async () => {}),
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    tauri.listeners.set(name, cb);
    return () => { tauri.listeners.delete(name); };
  }),
}));
vi.mock('@monaco-editor/react', () => ({ default: () => null }));

import { disposeTerminal, isTerminalPtyStarted } from '../XTerminal';
import AgentTerminalPage from './AgentTerminalPage';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5, timeout: 5000 }); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 300)); });

let host: HTMLDivElement;
let root: Root;
let n = 0;
let id = '';

const button = () => [...host.querySelectorAll<HTMLButtonElement>('button[title]')].find((b) => b.title.includes('Ctrl+G'));
const notices = () => [...document.querySelectorAll('[role="alert"]')].map((el) => el.textContent);
const type = (...writes: string[]) => act(async () => {
  const input = [...host.querySelectorAll('textarea')].find((t) => !t.classList.contains('xterm-helper-textarea'))!;
  for (const data of writes) {
    if (data === '\r') {
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' }));
    } else {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, data);
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data, inputType: 'insertText' }));
    }
  }
});

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  id = `popped-out-${++n}`;
  window.history.replaceState(null, '', `/agent-terminal?terminalId=${id}&label=Claude&cliType=claude&workDir=/tmp`);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<AgentTerminalPage />); });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  await until(() => expect(tauri.typed.join('')).toContain('claude'));
  // Claude quit, then `ls` was run: the button is back, but the shell prompt is in front.
  await act(async () => {
    const oscs = ['7501;?', '7501;state=idle:app=claude', '7501;state=clear'];
    tauri.listeners.get(`pty-data-${id}`)!({ payload: oscs.map((o) => `\x1b]${o}\x07`).join('') });
  });
  await until(() => expect(button()).toBeUndefined());
  await type('ls', '\r');
  await until(() => expect(button()).toBeDefined());
  await settle();
  tauri.typed.length = 0;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('at a shell prompt the click types nothing, says why in this window, and hides the button', async () => {
  tauri.shellInFront = async () => true;
  await act(async () => { button()!.click(); });
  await until(() => expect(notices()).toEqual([expect.stringMatching(/shell prompt|셸 프롬프트/)]));
  expect(button()).toBeUndefined();
  await settle();
  expect(tauri.typed).toEqual([]);
});

it('a failed look says that nothing was sent', async () => {
  tauri.shellInFront = async () => { throw new Error('no such command'); };
  await act(async () => { button()!.click(); });
  await until(() => expect(notices()).toEqual([expect.stringMatching(/nothing was sent|아무것도 보내지 않았습니다/)]));
  expect(button()).toBeDefined();
  await settle();
  expect(tauri.typed).toEqual([]);
});
