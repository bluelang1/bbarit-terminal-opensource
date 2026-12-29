import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The timer of the real XTerminal that drops a report after ten quiet minutes. That it is remembered of a
// dialog, and what ends that: oldDialogEnds.test.tsx.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  return { listeners: new Map<string, (e: { payload: unknown }) => void>(), idleMs: 0 };
});
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (command: string) => (command === 'pty_idle_ms' ? tauri.idleMs : undefined)),
}));
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    tauri.listeners.set(name, cb);
    return () => { tauri.listeners.delete(name); };
  }),
}));

import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';
import { agentPresence } from './agentPresence';
import { isBlocked } from './inputGate';
import { STALE_PROGRAM_STATUS_MS } from './programStatusHandler';

let n = 0;
let id = '';
const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5 }); });
const output = (text: string) => act(async () => { tauri.listeners.get(`pty-data-${id}`)?.({ payload: text }); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tauri.idleMs = 0;
  id = `old-dialog-timer-${n += 1}`;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => { root.render(<XTerminal terminalId={id} workDir="/tmp" isActive />); });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([['blocked:kind=permission', true], ['working', false]])('drops the report, and remembers only a dialog: %s', async (state, mayBeOpen) => {
  await output(`\x1b]7501;state=${state}\x07`);
  await until(() => expect(agentPresence(id)).toBe('running'));
  // The terminal still says something, so nothing is old.
  await pass(STALE_PROGRAM_STATUS_MS + 60_000);
  expect([agentPresence(id), isBlocked(id)]).toEqual(['running', mayBeOpen]);
  tauri.idleMs = STALE_PROGRAM_STATUS_MS;
  await pass(60_000);
  expect([agentPresence(id), isBlocked(id)]).toEqual(['unknown', mayBeOpen]);
});
