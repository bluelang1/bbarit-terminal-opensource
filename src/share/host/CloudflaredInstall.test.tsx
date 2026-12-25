// Installing cloudflared from the dialog: when it is offered, what the button does, and the looking
// again until it is there.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async () => ({ kind: 'page' })), isTauri: () => false }));
vi.mock('@tauri-apps/api/core', () => tauri);
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));

import { setAgentPresenceHost } from '../../terminal/agentPresence';
import type { InstallHost } from './CloudflaredInstall';
import { createFakeShareApi, fakeInvite, fakeShare, type FakeOptions } from './fakeShareApi';
import { tauriShareApi, type SharedTab } from './shareApi';
import { ShareDialog, SHARE_WARNING_SEEN_KEY } from './ShareDialog';
import { createShareStore } from './shareStore';
import { SHARE_STRINGS } from './strings';

const s = SHARE_STRINGS.ko;
const COMMAND = 'sh /app/scripts/install-cloudflared.sh';
const FOUND = { installed: true, path: '/x/cloudflared', version: null };

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function setup(options: FakeOptions = { fails: 'tunnelMissing' }, shares: SharedTab[] = [], outcome: ReturnType<InstallHost['run']> = 'opened') {
  const api = createFakeShareApi({ shares }, options);
  const check = vi.spyOn(api, 'tunnelCheck');
  const installer = { run: vi.fn<InstallHost['run']>(() => outcome), openPage: vi.fn<InstallHost['openPage']>() };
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
const offered = () => screen.queryByRole('button', { name: s.install });
const choose = (name: string) => act(async () => { fireEvent.click(screen.getByRole('radio', { name })); });

beforeEach(() => {
  vi.useFakeTimers();
  setAgentPresenceHost(() => 'running');
  localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
});
afterEach(() => {
  cleanup();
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

  it('shows the command, and runs exactly that in a new tab, once for a double click', async () => {
    const { installer } = await setup();
    expect(screen.getByText(COMMAND)).toBeTruthy();
    expect(installer.run).not.toHaveBeenCalled();
    fireEvent.click(button(s.install), { detail: 1 });
    fireEvent.click(button(s.install), { detail: 2 });
    expect(installer.run.mock.calls).toEqual([[COMMAND, s.installTab]]);
    expect(screen.getByText(s.installOpened)).toBeTruthy();
  });

  it.each([['remote', s.installRemote], ['failed', s.installFailed]] as const)('says why no tab was opened: %s', async (outcome, text) => {
    await setup(undefined, [], outcome);
    fireEvent.click(button(s.install));
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText(s.installOpened)).toBeNull();
  });

  it('opens the download page when nothing can install it', async () => {
    const { installer } = await setup({ fails: 'tunnelMissing', installPlan: { kind: 'page' } });
    expect(offered()).toBeNull();
    fireEvent.click(button(s.installPage));
    expect(installer.openPage).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/developers\.cloudflare\.com\//));
    expect(installer.run).not.toHaveBeenCalled();
  });

  it('looks again every 3 seconds, not on every render, until it is found', async () => {
    const { check, again } = await setup();
    for (let i = 0; i < 5; i += 1) await again();
    expect(check).toHaveBeenCalledTimes(1);
    await pass(3_000);
    expect(check).toHaveBeenCalledTimes(2);

    // A try that failed for want of it is no news any more either.
    fireEvent.change(screen.getByLabelText(s.invite), { target: { value: '민수' } });
    await act(async () => { fireEvent.click(button(s.inviteCreate)); });
    expect(screen.getByText(s.missingTitle)).toBeTruthy();
    button(s.install).focus();
    check.mockResolvedValue(FOUND);
    await pass(3_000);
    expect(offered()).toBeNull();
    expect(screen.queryByText(s.missingTitle)).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText(s.invite));
    await pass(30_000);
    expect(check).toHaveBeenCalledTimes(3);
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
