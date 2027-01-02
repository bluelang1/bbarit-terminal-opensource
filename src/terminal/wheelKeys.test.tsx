import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The wheel over a full-screen program without mouse reports: it is sent as arrow keys, so it counts
// as what a person types. Through the real XTerminal with a fake Tauri.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  return { typed: [] as string[], listeners: new Map<string, (e: { payload: unknown }) => void>() };
});

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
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

import { Terminal } from 'xterm';
import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';
import { inputBoxMayHoldText } from './inputBox';
import { isHumanTyping } from './inputGate';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5 }); });

let term: Terminal;
let host: HTMLDivElement;
let root: Root;
let n = 0;
let id = '';

const output = (text: string) => act(async () => { tauri.listeners.get(`pty-data-${id}`)?.({ payload: text }); });
const wheel = (deltaY: number) => act(async () => {
  term.element!.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaMode: 1, bubbles: true, cancelable: true }));
});

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  id = `wheel-${++n}`;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const opened = vi.spyOn(Terminal.prototype, 'open'); // calls through
  await act(async () => { root.render(<XTerminal terminalId={id} workDir="/tmp" isActive inputMode="direct" />); });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  term = opened.mock.contexts.at(-1) as Terminal;
  // In WKWebView nothing comes from xterm's own handler of the wheel; here it would count as typing.
  const { coreService } = (term as unknown as { _core: { coreService: { triggerDataEvent(data: string): void } } })._core;
  vi.spyOn(coreService, 'triggerDataEvent').mockImplementation(() => {});
  tauri.typed.length = 0;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the wheel in the alternate buffer', () => {
  it.each([[-3, '\x1b[A'], [3, '\x1b[B']])('counts as typing when it is sent as an arrow key: %d', async (deltaY, key) => {
    await output('\x1b[?1049h');
    await until(() => expect(term.buffer.active.type).toBe('alternate'));
    await wheel(0);
    expect([inputBoxMayHoldText(id), isHumanTyping(id)]).toEqual([false, false]);
    await wheel(deltaY);
    expect(tauri.typed).toEqual([key]);
    expect([inputBoxMayHoldText(id), isHumanTyping(id)]).toEqual([true, true]);
  });

  it('does not when the program gets it as a report of the mouse', async () => {
    await output('\x1b[?1049h\x1b[?1000h\x1b[?1006h');
    await until(() => expect(term.modes.mouseTrackingMode).toBe('vt200'));
    await wheel(-3);
    expect(tauri.typed[0]).toMatch(/^\x1b\[<64;/);
    expect([inputBoxMayHoldText(id), isHumanTyping(id)]).toEqual([false, false]);
  });
});
