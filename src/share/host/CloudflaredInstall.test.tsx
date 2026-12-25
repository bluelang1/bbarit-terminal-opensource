// Installing cloudflared from the dialog: when it is offered, what the button does, where the
// keyboard is, and the looking again until it is there.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async () => ({ kind: 'page' })), isTauri: () => false }));
vi.mock('@tauri-apps/api/core', () => tauri);
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));

import { registerActiveTerminal, shouldTerminalTakeFocus } from '../../a11y/regions';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import type { InstallHost, InstallOutcome } from './CloudflaredInstall';
import { createFakeShareApi, fakeInvite, fakeShare, type FakeOptions } from './fakeShareApi';
import { tauriShareApi, type SharedTab } from './shareApi';
import { ShareDialog, SHARE_WARNING_SEEN_KEY } from './ShareDialog';
import { createShareStore } from './shareStore';
import { SHARE_STRINGS } from './strings';

const s = SHARE_STRINGS.ko;
const COMMAND = 'sh /app/scripts/install-cloudflared.sh';
const FOUND = { installed: true, path: '/x/cloudflared', version: null };

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function setup(options: FakeOptions = { fails: 'tunnelMissing' }, shares: SharedTab[] = [], outcome: InstallOutcome = 'opened') {
  const api = createFakeShareApi({ shares }, options);
  const check = vi.spyOn(api, 'tunnelCheck');
  const installer = { run: vi.fn<InstallHost['run']>(async () => outcome), openPage: vi.fn<InstallHost['openPage']>() };
  const store = createShareStore(api);
  // Like App.tsx: new functions each time it renders.
  const ui = () => (
    <ShareDialog
      terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" store={store}
      onClose={() => {}} onHostNameChange={() => {}} installer={{ ...installer }}
    />
  );
  const view = render(ui());
  await pass(0);
  return { check, installer, unmount: view.unmount, again: () => act(async () => { view.rerender(ui()); }) };
}

const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => act(async () => { fireEvent.click(button(name)); });
const offered = () => screen.queryByRole('button', { name: s.install });
const choose = (name: string) => act(async () => { fireEvent.click(screen.getByRole('radio', { name })); });
const tryToInvite = async () => {
  fireEvent.change(screen.getByLabelText(s.invite), { target: { value: '민수' } });
  await click(s.inviteCreate);
};

beforeEach(() => {
  vi.useFakeTimers();
  setAgentPresenceHost(() => 'running');
  localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('installing cloudflared', () => {
  it('is offered right under the internet link, only when that is chosen', async () => {
    await setup();
    const at = offered()!;
    const after = (a: Node, b: Node) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(screen.getByRole('radio', { name: s.reachTunnel }), at)).toBe(true);
    expect(after(at, screen.getByRole('radio', { name: s.reachPrivate }))).toBe(true);
    await choose(s.reachPrivate);
    expect(offered()).toBeNull();
    await choose(s.reachTunnel);
    expect(offered()).not.toBeNull();
  });

  it('is not offered when cloudflared is there, or for a share that is on the internet already', async () => {
    const there = await setup({});
    expect(offered()).toBeNull();
    await pass(10_000);
    expect(there.check).toHaveBeenCalledTimes(1);
    there.unmount();
    const live = await setup(undefined, [fakeShare({ invites: [fakeInvite('민수')] })]);
    expect(offered()).toBeNull();
    expect(live.check).not.toHaveBeenCalled();
  });

  it('shows the command, and runs exactly that in a new tab', async () => {
    const { installer } = await setup();
    expect(screen.getByText(COMMAND)).toBeTruthy();
    expect(installer.run).not.toHaveBeenCalled();
    await click(s.install);
    expect(installer.run.mock.calls).toEqual([[COMMAND, s.installTab]]);
    expect(screen.getByText(s.installOpened)).toBeTruthy();
  });

  it('opens one tab for a double click or Enter held down, and can be used again after a while', async () => {
    const { installer } = await setup();
    let opened = (_: InstallOutcome) => {};
    installer.run.mockImplementationOnce(() => new Promise((done) => { opened = done; }));
    button(s.install).focus();
    await click(s.install);
    // However long the tab takes to start.
    await pass(10_000);
    expect(button(s.working).getAttribute('aria-disabled')).toBe('true');
    await click(s.working);
    await act(async () => { opened('opened'); });
    await pass(2_900);
    expect(button(s.install).getAttribute('aria-disabled')).toBe('true');
    await click(s.install);
    expect(installer.run).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button(s.install));
    await pass(200);
    expect(button(s.install).getAttribute('aria-disabled')).toBe('false');
    await click(s.install);
    expect(installer.run).toHaveBeenCalledTimes(2);
  });

  it.each([['remote', s.installRemote], ['failed', s.installFailed]] as const)('says why the command does not run: %s', async (outcome, text) => {
    await setup(undefined, [], outcome);
    await click(s.install);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText(s.installOpened)).toBeNull();
  });

  it('opens the download page when nothing can install it', async () => {
    const { installer } = await setup({ fails: 'tunnelMissing', installPlan: { kind: 'page' } });
    expect(offered()).toBeNull();
    await click(s.installPage);
    expect(installer.openPage).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/developers\.cloudflare\.com\//));
    expect(installer.run).not.toHaveBeenCalled();
  });

  it('is the only place that says how, also after a try that failed', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    await setup();
    await tryToInvite();
    expect(screen.getByRole('alert').textContent).toContain(s.missingInstall);
    expect([...document.querySelectorAll('code')].map((code) => code.textContent)).toEqual([COMMAND]);
  });

  it('looks again every 3 seconds, not on every render, until it is found', async () => {
    const { check, again } = await setup();
    for (let i = 0; i < 5; i += 1) await again();
    expect(check).toHaveBeenCalledTimes(1);
    await pass(3_000);
    expect(check).toHaveBeenCalledTimes(2);

    await tryToInvite();
    expect(screen.getByText(s.missingTitle)).toBeTruthy();
    expect(check).toHaveBeenCalledTimes(3);
    button(s.install).focus();
    check.mockResolvedValue(FOUND);
    await pass(3_000);
    expect(offered()).toBeNull();
    // That it failed for want of it is no news any more either.
    expect(screen.queryByText(s.missingTitle)).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText(s.invite));
    const sofar = check.mock.calls.length;
    await pass(30_000);
    expect(check.mock.calls.length - sofar).toBeLessThanOrEqual(1);
  });

  it('has the login shell asked only once, by the first look of the dialog', async () => {
    const { check } = await setup();
    await pass(6_000);
    await choose(s.reachPrivate);
    await choose(s.reachTunnel);
    await tryToInvite();
    await pass(3_000);
    const quick = check.mock.calls.map(([args]) => args?.quick);
    expect(quick.length).toBeGreaterThan(4);
    expect(quick).toEqual([false, ...quick.slice(1).map(() => true)]);
  });

  it('waits for a slow answer, and stops when the dialog closes', async () => {
    const { check, unmount } = await setup();
    let answer = (_: typeof FOUND) => {};
    check.mockImplementation(() => new Promise((done) => { answer = done; }));
    await pass(30_000);
    expect(check).toHaveBeenCalledTimes(2);
    await act(async () => { answer({ ...FOUND, installed: false }); });
    await pass(3_000);
    expect(check).toHaveBeenCalledTimes(3);
    unmount();
    answer({ ...FOUND, installed: false });
    await pass(30_000);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('asks the Rust side for the way', async () => {
    await expect(tauriShareApi.tunnelInstallPlan()).resolves.toEqual({ kind: 'page' });
    expect(tauri.invoke).toHaveBeenCalledWith('share_tunnel_install_plan');
  });
});

describe('the keyboard', () => {
  /** What XTerminal does when its tab is activated. */
  const activateTerminal = (focus: () => void) => { setTimeout(() => { if (shouldTerminalTakeFocus()) focus(); }, 200); };

  it('stays in the dialog when the new tab opens behind it, and goes to that tab afterwards', async () => {
    const before = document.body.appendChild(document.createElement('button'));
    before.focus();
    const scope = document.body.appendChild(document.createElement('div'));
    scope.dataset.kbdRegion = 'terminal';
    scope.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    scope.innerHTML = '<textarea></textarea>';
    const terminal = scope.querySelector('textarea')!;
    const { installer, unmount } = await setup();
    installer.run.mockImplementation(async () => { activateTerminal(() => terminal.focus()); return 'opened'; });
    const off = registerActiveTerminal(scope, () => terminal.focus());
    await click(s.install);
    const guest = screen.getByLabelText(s.invite);
    guest.focus();
    await pass(1_000);
    expect(document.activeElement).toBe(guest);
    unmount();
    await pass(10);
    expect(document.activeElement).toBe(terminal);
    expect(shouldTerminalTakeFocus()).toBe(true);
    off();
  });

  it('goes to the internet link when it is found while the share is paused, which takes no names', async () => {
    const { check } = await setup(undefined, [fakeShare({ state: 'paused', invites: [fakeInvite('민수')] })]);
    expect((screen.getByLabelText(s.invite) as HTMLInputElement).disabled).toBe(true);
    button(s.install).focus();
    check.mockResolvedValue(FOUND);
    await pass(3_000);
    expect(offered()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: s.reachTunnel }));
  });

  it('goes back to where it was when nothing was installed', async () => {
    const before = document.body.appendChild(document.createElement('button'));
    before.focus();
    const { unmount } = await setup();
    expect(shouldTerminalTakeFocus()).toBe(false);
    unmount();
    await pass(1_000);
    expect(document.activeElement).toBe(before);
    expect(shouldTerminalTakeFocus()).toBe(true);
  });
});
