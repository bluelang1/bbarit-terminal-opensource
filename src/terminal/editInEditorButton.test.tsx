import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The "Edit input in editor" strip button in the real XTerminal with a fake Tauri.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  // On macOS the tooltip must still say Ctrl, not Cmd.
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  return { typed: [] as string[] };
});

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false, // tab sharing asks on unmount
  invoke: vi.fn(async (cmd: string, args?: { data?: string }) => {
    if (cmd === 'write_to_pty') tauri.typed.push(args?.data ?? '');
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(async () => {}), listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readImage: vi.fn(async () => { throw new Error('none'); }),
  readText: vi.fn(async () => ''),
  writeText: vi.fn(async () => {}),
}));

import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5, timeout: 5000 }); });

let host: HTMLDivElement;
let root: Root;
let n = 0;
let id = '';

const open = async (cliType: 'claude' | 'shell') => {
  await act(async () => {
    root.render(<XTerminal terminalId={id} workDir="/tmp" isActive cliType={cliType} />);
  });
  await until(() => expect(isTerminalPtyStarted(id)).toBe(true));
};
const button = () => [...host.querySelectorAll<HTMLButtonElement>('button[title]')].find((b) => b.title.includes('Ctrl+G'));

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tauri.typed.length = 0;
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
    // The launch command is typed first; only what the click adds counts.
    await until(() => expect(tauri.typed.join('')).toContain('claude'));
    tauri.typed.length = 0;
    await act(async () => { button()!.click(); });
    await until(() => expect(tauri.typed).toContain('\x07'));
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(tauri.typed).toEqual(['\x07']);
  });

  it('is not there on a shell tab', async () => {
    await open('shell');
    expect(host.querySelectorAll('button[title]').length).toBeGreaterThan(0); // the strip itself is
    expect(button()).toBeUndefined();
  });
});
