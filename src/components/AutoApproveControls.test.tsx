import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The switches with the real XTerminal and a fake Tauri: from the bytes of the agent to the Enter.
const tauri = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  return {
    typed: [] as string[], listeners: new Map<string, (e: { payload: unknown }) => void>(), trusted: true,
    ask: vi.fn(async (_message: string, _options?: unknown) => false),
    terms: [] as Terminal[],
  };
});
// The real one; only to get hold of it.
vi.mock('xterm', async (original) => {
  const real = await original<typeof import('xterm')>();
  return { ...real, Terminal: class extends real.Terminal { constructor(...args: ConstructorParameters<typeof real.Terminal>) { super(...args); tauri.terms.push(this); } } };
});
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: tauri.ask }));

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
import type { Terminal } from 'xterm';
import { getTranslation } from '../i18n';
import { autoApprove, dropAutoApproveTab, noteForeignWork, setChatDrivenTabs, setRelayParents, startAutoApprove } from '../terminal/autoApproveHost';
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
/** The question before the switch for all tabs goes on. */
const question = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const yes = () => question()!.querySelector<HTMLButtonElement>('.confirm-ok');
const no = () => question()!.querySelector<HTMLButtonElement>('.confirm-cancel');
const switchAllOn = async () => { await click(globalSwitch()); await click(yes()); };
/** A key as the browser gives it to the focused element. False: the page keeps the browser from acting on it. */
const key = async (name: string) => {
  let isLeft = true;
  await act(async () => { isLeft = document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
  return isLeft;
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tauri.typed.length = 0;
  tauri.trusted = true;
  tauri.ask.mockClear();
  setRelayParents(() => undefined);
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

describe('the switch for all tabs', () => {
  const show = () => act(async () => { root.render(<AutoApproveGlobalSwitch />); });
  const ask = async () => { await show(); await click(globalSwitch()); };

  it('asks before it goes on, with Cancel focused', async () => {
    await ask();
    expect(autoApprove.isGlobalOn()).toBe(false);
    expect(globalSwitch().getAttribute('aria-checked')).toBe('false');
    const labelled = (name: string) => document.getElementById(question()!.getAttribute(name)!)!.textContent;
    expect(labelled('aria-labelledby')).toMatch(/all tabs/);
    expect(labelled('aria-describedby')).toMatch(/every project[^]*delete files[^]*left to you/i);
    expect(document.activeElement).toBe(no());
  });

  it('goes on after the question, and off without one', async () => {
    await ask();
    await click(yes());
    expect(question()).toBeNull();
    expect(autoApprove.isGlobalOn()).toBe(true);
    expect(document.activeElement).toBe(globalSwitch());
    await click(globalSwitch());
    expect(question()).toBeNull();
    expect(autoApprove.isGlobalOn()).toBe(false);
  });

  it.each([
    ['Cancel', () => click(no())],
    ['Esc', async () => { expect(await key('Escape')).toBe(false); }],
  ])('stays off after %s', async (_name, leave) => {
    await ask();
    await leave();
    expect(question()).toBeNull();
    expect(autoApprove.isGlobalOn()).toBe(false);
    expect(document.activeElement).toBe(globalSwitch());
  });

  it('leaves Enter to the focused button', async () => {
    await ask();
    expect(await key('Enter')).toBe(true);
    await act(async () => { yes()!.focus(); });
    expect(await key('Enter')).toBe(true);
    expect(autoApprove.isGlobalOn()).toBe(false);
  });

  it('is not confirmed by a script or a hint label', async () => {
    await ask();
    tauri.trusted = false;
    await click(yes());
    expect(autoApprove.isGlobalOn()).toBe(false);
    expect(question()).not.toBeNull();
    expect(yes()!.dataset.hint).toBe('off');
  });
});

describe('automatic approval in the app', () => {
  it('answers a permission request with one Enter once the switch for all tabs is on', async () => {
    await open('claude');
    await status('state=working:app=claude');
    expect(globalSwitch().getAttribute('aria-checked')).toBe('false');
    expect(mark()).toBeNull();
    await switchAllOn();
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
    await switchAllOn();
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
    await switchAllOn();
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
    expect(tabButton()!.title).toContain('2.1.295');
    expect(tabButton()!.getAttribute('aria-label')).toContain('2.1.295');
    // It can only be switched off.
    await click(tabButton());
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
    expect(autoApprove.tab(id).choice).toBe('off');
    await click(tabButton());
    expect(autoApprove.tab(id).choice).toBe('follow');
  });

  it('answers Claude Code only, whatever else reports', async () => {
    await open('codex');
    await status('state=working:app=other-agent');
    await switchAllOn();
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
    await output(DIALOG);
    await status('state=blocked:kind=permission:app=other-agent');
    await later(700);
    expect(tauri.typed).toEqual([]);
    await status('state=working:app=claude-code');
    expect(tabButton()!.dataset.autoApprove).toBe('follow');
  });

  it('asks before it is possible again in a tab that somebody else gave work', async () => {
    await open('claude');
    await status('state=idle');
    await click(tabButton());
    expect(autoApprove.tab(id).choice).toBe('on');
    await act(async () => { setChatDrivenTabs([id]); });
    await act(async () => { setChatDrivenTabs([]); });
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
    expect(autoApprove.tab(id).choice).toBe('off');

    tauri.trusted = false;
    await click(tabButton());
    expect(tauri.ask).not.toHaveBeenCalled();
    tauri.trusted = true;
    await click(tabButton());
    expect(tauri.ask).toHaveBeenCalledTimes(1);
    expect(tauri.ask.mock.calls[0][0]).toMatch(/chat/i);
    expect(tabButton()!.dataset.autoApprove).toBe('refused');

    tauri.ask.mockResolvedValueOnce(true);
    await click(tabButton());
    await until(() => expect(tabButton()!.dataset.autoApprove).toBe('off'));
    await click(tabButton());
    expect(tabButton()!.dataset.autoApprove).toBe('follow');
  });

  it('asks again when more work came while the dialog was open', async () => {
    await open('claude');
    await status('state=idle');
    await act(async () => { noteForeignWork(id, 'chat'); });
    tauri.ask.mockImplementationOnce(async () => { noteForeignWork(id, 'guests'); return true; });
    await click(tabButton());
    await until(() => expect(tauri.ask).toHaveBeenCalledTimes(2));
    await later(30);
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
    expect(autoApprove.tab(id).choice).toBe('off');
    // Somebody can type into it now: nothing left to ask.
    tauri.ask.mockImplementationOnce(async () => { setChatDrivenTabs([id]); return true; });
    await click(tabButton());
    await later(30);
    expect(tauri.ask).toHaveBeenCalledTimes(3);
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
  });

  it('leaves a dialog in which the user has just clicked', async () => {
    await open('claude');
    await status('state=working');
    await switchAllOn();
    await output('\x1b[?1000h\x1b[?1006h');
    await later(30);
    await output(DIALOG);
    const screen = host.querySelector('.xterm-screen')!;
    vi.spyOn(screen, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) });
    await act(async () => { screen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 5, clientY: 5, button: 0 })); });
    expect(tauri.typed.some((data) => data.startsWith('\x1b[<0;'))).toBe(true);
    tauri.typed.length = 0;
    await status('state=blocked:kind=permission');
    await later(700);
    expect(tauri.typed).toEqual([]);
  });

  it.each(['terminal.clearInput', 'terminal.clearInputAll'] as const)('leaves a dialog in which the user pressed %s', async (label) => {
    await open('claude');
    await status('state=working');
    await switchAllOn();
    await output(DIALOG);
    await status('state=blocked:kind=permission');
    await click(host.querySelector<HTMLButtonElement>(`button[title="${getTranslation('en', label)}"]`));
    await later(1_500);
    expect(tauri.typed[0]).toBe('\x05\x15');
    expect(tauri.typed).not.toContain('\r');
  });

  it('says that the tab above has work from somebody else, and asks nothing about it here', async () => {
    await open('claude');
    await status('state=idle');
    setRelayParents(() => 'parent');
    await act(async () => { noteForeignWork('parent', 'guests'); });
    expect(tabButton()!.dataset.autoApprove).toBe('refused');
    expect(tabButton()!.title).toMatch(/started this/i);
    await click(tabButton());
    expect(tauri.ask).not.toHaveBeenCalled();
    expect(autoApprove.tab(id).choice).toBe('off');
    setRelayParents(() => undefined);
    dropAutoApproveTab('parent');
  });

  it('forgets the mark when the tab is closed', async () => {
    await open('claude');
    noteForeignWork(id, 'guests');
    expect(localStorage.getItem('octo-foreign-work')).toContain(id);
    await act(async () => { root.render(null); });
    disposeTerminal(id);
    expect(localStorage.getItem('octo-foreign-work')).not.toContain(id);
  });

  it.each([
    ['the user has scrolled back', ''],
    ['the program has the alternate screen', '\x1b[?1049h'],
  ])('reads the bottom of the screen when %s', async (_name, before) => {
    await open('claude');
    await status('state=working');
    await switchAllOn();
    await output(`${'line\r\n'.repeat(80)}${before}${DIALOG}`);
    await later(30);
    const term = tauri.terms.at(-1)!;
    if (!before) {
      term.scrollLines(-40);
      expect(term.buffer.active.viewportY).toBeLessThan(term.buffer.active.baseY);
    }
    expect(term.buffer.active.type).toBe(before ? 'alternate' : 'normal');
    await status('state=blocked:kind=permission');
    await until(() => expect(tauri.typed).toEqual(['\r']));
  });

  it('is refused as soon as a chat may command the tab', async () => {
    await open('claude');
    await status('state=idle');
    await switchAllOn();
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
    expect(question()).toBeNull();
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
