import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// What ends the memory of a dialog whose report got too old (`dialogMayBeOpen`), in the real XTerminal.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  return { listeners: new Map<string, (e: { payload: unknown }) => void>() };
});
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn(async () => undefined) }));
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
import { dropStaleProgramStatus, type ProgramStatusHost } from './programStatusHandler';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5 }); });
const states = () => (window as unknown as { __octoTerminalStates: Map<string, ProgramStatusHost> }).__octoTerminalStates;
const output = (text: string) => act(async () => { tauri.listeners.get(`pty-data-${id}`)?.({ payload: text }); });

let host: HTMLDivElement;
let root: Root;
let n = 0;
let id = '';

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  id = `old-dialog-${n += 1}`;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => { root.render(<XTerminal terminalId={id} workDir="/tmp" isActive />); });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  await output('\x1b]7501;state=blocked:kind=permission\x07');
  await until(() => expect(isBlocked(id)).toBe(true));
  dropStaleProgramStatus(states().get(id)!);
  expect([isBlocked(id), agentPresence(id)]).toEqual([true, 'unknown']);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each<[string, () => unknown]>([
  ['the process of the terminal ends', () => act(async () => { tauri.listeners.get('pty-exit')!({ payload: id }); })],
  ['the shell shows its prompt', () => output('\x1b]133;A\x07')],
  ['another command runs after that prompt', () => output('\x1b]133;A\x07\x1b]133;C\x07')],
  ['the agent takes its status back', () => output('\x1b]7501;state=clear\x07')],
  ['another agent asks', () => output('\x1b]7501;?\x07')],
  ['the tab is closed', () => disposeTerminal(id)],
])('ends when %s', async (_, happens) => {
  await happens();
  await until(() => expect(isBlocked(id)).toBe(false));
});

it('stays when only a child reports', async () => {
  await output('\x1b]7501;state=done:id=child-1\x07');
  await until(() => expect(agentPresence(id)).toBe('running'));
  expect(isBlocked(id)).toBe(true);
});
