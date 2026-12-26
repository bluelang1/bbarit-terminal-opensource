import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The switches with the real XTerminal and a fake Tauri: from the bytes of the agent to the Enter.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  return { typed: [] as string[], listeners: new Map<string, (e: { payload: unknown }) => void>(), trusted: true };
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
// Every event a test can make is untrusted.
vi.mock('./userClick', async (original) => {
  const real = await original<typeof import('./userClick')>();
  return { isUserClick: (e: Parameters<typeof real.isUserClick>[0]) => tauri.trusted || real.isUserClick(e) };
});

import { XTerminal, disposeTerminal, isTerminalPtyStarted } from '../XTerminal';
import { autoApprove, setChatDrivenTabs, startAutoApprove } from '../terminal/autoApproveHost';
import { ApprovalRequestList } from './ApprovalRequestList';
import { AutoApproveGlobalSwitch } from './AutoApproveControls';

const until = (check: () => void) => act(async () => { await vi.waitFor(check, { interval: 5, timeout: 5000 }); });
const later = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

const DIALOG = [
  '', ' Bash command', '', '   ls', '', ' Do you want to proceed?', ' ❯ 1. Yes', "   2. Yes, and don't ask again for: ls:*", '   3. No', '',
  ' Esc to cancel · Tab to amend',
].join('\r\n');

let host: HTMLDivElement;
let root: Root;
let n = 0;
let id = '';
let stop: () => void;

const open = async (cliType: 'claude' | 'codex' | 'shell') => {
  await act(async () => {
    root.render(
      <>
        <XTerminal terminalId={id} workDir="/tmp" isActive cliType={cliType} />
        <AutoApproveGlobalSwitch />
        <ApprovalRequestList
          items={[{ terminalId: id, projectId: 'p', projectName: 'P', terminalName: 'T', kind: 'permission', text: '', since: 1 }]}
          onOpen={() => {}} kindLabel={(k) => k} emptyText="" label="list"
        />
      </>,
    );
  });
  await until(() => expect(isTerminalPtyStarted(id) && tauri.listeners.has(`pty-data-${id}`)).toBe(true));
  if (cliType !== 'shell') await until(() => expect(tauri.typed.join('')).toContain(cliType));
  await later(50);
  tauri.typed.length = 0;
};
const output = (data: string) => act(async () => { tauri.listeners.get(`pty-data-${id}`)!({ payload: data }); });
/** xterm reads what it gets a little later. */
const status = async (s: string) => { await output(`\x1b]7501;${s}\x07`); await later(30); };
const tabButton = () => host.querySelector<HTMLButtonElement>('[data-auto-approve]');
const globalSwitch = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
const mark = () => host.querySelector('[data-auto-approve-mark]');
const click = (el: HTMLElement | null) => act(async () => { el!.click(); });

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tauri.typed.length = 0;
  tauri.trusted = true;
  stop = startAutoApprove();
  setChatDrivenTabs([]);
  id =`auto-approve-${++n}`;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  disposeTerminal(id);
  stop();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('automatic approval in the app', () => {
  it('answers a permission request with one Enter once the switch for all tabs is on', async () => {
    await open('claude');
    await status('state=working:app=claude');
    expect(globalSwitch().getAttribute('aria-checked')).toBe('false');
    expect(mark()).toBeNull();
    await click(globalSwitch());
    expect(globalSwitch().getAttribute('aria-checked')).toBe('true');
    expect(mark()).not.toBeNull();

    await output(DIALOG);
    await status('state=blocked:kind=permission');
    await until(() => expect(tauri.typed).toEqual(['\r']));
    await status('state=blocked:kind=permission');
    await later(600);
    expect(tauri.typed).toEqual(['\r']);
    expect(tabButton()!.textContent).toBe('1');
    expect(tabButton()!.title.split('\n').length).toBe(3);
    expect(host.querySelector('[data-auto-approve-totals]')!.textContent).toMatch(/1/);
  });

  it.each(['kind=question', 'kind=auth', 'app=claude'])('never answers %s, even with that dialog on the screen', async (kind) => {
    await open('claude');
    await status('state=working');
    await click(globalSwitch());
    await output(DIALOG);
    await status(`state=blocked:${kind}`);
    await later(700);
    expect(tauri.typed).toEqual([]);
  });

  it('has three choices per tab, which win over the switch for all', async () => {
    await open('claude');
    await status('state=idle');
    const choices = [tabButton()!.dataset.autoApprove];
    for (let i = 0; i < 3; i += 1) {
      await click(tabButton());
      choices.push(tabButton()!.dataset.autoApprove);
    }
    expect(choices).toEqual(['follow', 'on', 'off', 'follow']);
    await click(globalSwitch());
    await click(tabButton());
    expect(tabButton()!.dataset.autoApprove).toBe('off');
    expect(mark()).toBeNull();
    await output(DIALOG);
    await status('state=blocked:kind=permission');
    await later(700);
    expect(tauri.typed).toEqual([]);
  });

  it('cannot be switched on without reports, and says why', async () => {
    await open('codex');
    expect(tabButton()!.getAttribute('aria-disabled')).toBe('true');
    expect(tabButton()!.title).toContain('2.1.295');
    expect(tabButton()!.getAttribute('aria-label')).toContain('2.1.295');
    await click(tabButton());
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
    expect(autoApprove.tab(id).choice).toBe('follow');
  });

  it('is refused as soon as a chat may command the tab', async () => {
    await open('claude');
    await status('state=idle');
    await click(globalSwitch());
    expect(mark()).not.toBeNull();
    await act(async () => { setChatDrivenTabs([id]); });
    expect(mark()).toBeNull();
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
  });

  it('is not in a plain shell', async () => {
    await open('shell');
    expect(tabButton()).toBeNull();
  });

  it('does not react to a click made by a script', async () => {
    await open('claude');
    await status('state=idle');
    tauri.trusted = false;
    await click(globalSwitch());
    await click(tabButton());
    expect(autoApprove.isGlobalOn()).toBe(false);
    expect(autoApprove.tab(id).choice).toBe('follow');
  });

  it('forgets the choice when the tab is closed', async () => {
    await open('claude');
    await status('state=idle');
    await click(tabButton());
    expect(autoApprove.tab(id).choice).toBe('on');
    await act(async () => { root.render(null); });
    disposeTerminal(id);
    expect(autoApprove.tab(id).choice).toBe('follow');
  });
});
