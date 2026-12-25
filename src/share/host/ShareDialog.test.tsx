import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ writeText: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: h.writeText }));

import { createFakeShareApi, fakeInvite, fakeShare, LOCAL_BASE, type FakeOptions } from './fakeShareApi';
import type { SharedTab, ShareErrorCode, ShareHostView } from './shareApi';
import { ShareDialog, SHARE_WARNING_SEEN_KEY } from './ShareDialog';
import { createShareStore } from './shareStore';
import { SHARE_STRINGS } from './strings';
import { setAgentPresenceHost } from '../../terminal/agentPresence';

// Without an agent nothing starts: agentOnly.test.tsx.
setAgentPresenceHost(() => 'running');
const s =SHARE_STRINGS.ko;
const LINK = 'https://quiet-river.example/share/share-t1';
const consoles = ['log', 'info', 'warn', 'error', 'debug'] as const;

type Options = FakeOptions & { hostName?: string; view?: Partial<ShareHostView> };

async function setup(shares: SharedTab[] = [], opts: Options = {}) {
  const api = createFakeShareApi({ shares, ...opts.view }, opts);
  const store = createShareStore(api);
  const props = { onClose: vi.fn(), onHostNameChange: vi.fn() };
  const calls = {
    create: vi.spyOn(api, 'inviteCreate'), secret: vi.spyOn(api, 'inviteSecret'), revoke: vi.spyOn(api, 'inviteRevoke'),
    resume: vi.spyOn(api, 'resume'), end: vi.spyOn(api, 'end'), setHostName: vi.spyOn(api, 'setHostName'),
    check: vi.spyOn(api, 'tunnelCheck'),
  };
  const view = render(
    <ShareDialog terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName={opts.hostName ?? ''} store={store} {...props} />,
  );
  await act(async () => {});
  return { ...view, ...props, api, store, calls };
}

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (name: string | RegExp) => act(async () => { fireEvent.click(button(name)); });
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
const badge = (text: string) => screen.queryByText(text, { selector: '.share-host-badge' });
const guestField = () => screen.getByLabelText(s.invite) as HTMLInputElement;
async function invite(name: string) {
  fireEvent.change(guestField(), { target: { value: name } });
  await click(s.inviteCreate);
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
  h.writeText.mockReset().mockResolvedValue(undefined);
  for (const name of consoles) vi.spyOn(console, name).mockImplementation(() => {});
});
afterEach(() => {
  // No test here may put a token into a log.
  for (const name of consoles) expect(JSON.stringify(vi.mocked(console[name]).mock.calls)).not.toMatch(/tok-of/);
  cleanup();
  vi.restoreAllMocks();
});

describe('ShareDialog: the warning', () => {
  it('comes first, once per installed app', async () => {
    localStorage.clear();
    const { unmount } = await setup();
    expect(screen.getByText(s.warningAll)).toBeTruthy();
    expect(screen.getByText(s.warningPast)).toBeTruthy();
    expect(screen.queryByLabelText(s.invite)).toBeNull();
    expect(document.activeElement).toBe(button(s.cancel));
    await click(s.warningContinue);
    expect(document.activeElement).toBe(guestField());
    unmount();
    await setup();
    expect(screen.queryByText(s.warningAll)).toBeNull();
  });

  it('comes again when it was only cancelled', async () => {
    localStorage.clear();
    const { onClose, unmount } = await setup();
    await click(s.cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    await setup();
    expect(screen.getByText(s.warningAll)).toBeTruthy();
  });
});

describe('ShareDialog: inviting', () => {
  it('refuses an empty, a too long and a taken name', async () => {
    const { calls } = await setup([fakeShare({ invites: [fakeInvite('민수'), fakeInvite('Jane', { revokedAt: 1 })] })]);
    await invite('  \u200e ');
    expect(screen.getByRole('alert').textContent).toBe(s.nameEmpty);
    await invite('가'.repeat(61));
    expect(screen.getByRole('alert').textContent).toBe('이름은 60자까지 쓸 수 있습니다.');
    await invite(' 민수 '.normalize('NFD'));
    expect(screen.getByRole('alert').textContent).toBe(s.nameTaken);
    expect(calls.create).not.toHaveBeenCalled();
    await invite('jane');
    expect(calls.create).toHaveBeenCalledTimes(1);
  });

  it('starts the share and shows the link and the token', async () => {
    const { calls, store, container } = await setup();
    await invite(' 민수 ');
    expect(calls.create).toHaveBeenCalledWith({ terminalId: 't1', tabName: 'Claude', cliType: 'claude', guestName: '민수', reach: 'tunnel' });
    expect(screen.getByText(LINK)).toBeTruthy();
    expect(screen.getByText('tok-of-inv-new-1')).toBeTruthy();
    expect(guestField().value).toBe('');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(JSON.stringify(store.getSnapshot())).not.toContain('tok-of');
    // Not in an attribute either, where the app's tooltip would show it.
    expect([...container.querySelectorAll('[title], [aria-label]')].map((e) => e.outerHTML.split('>')[0]).join()).not.toContain('tok-of');
  });

  it('copies link, token, or both as one line', async () => {
    await setup();
    await invite('민수');
    await click(s.copyLink);
    expect(button(s.copied)).toBeTruthy();
    await click(s.copyToken);
    await click(s.copyBoth);
    expect(h.writeText.mock.calls.flat()).toEqual([LINK, 'tok-of-inv-new-1', `${LINK}#token=tok-of-inv-new-1`]);
  });

  it('asks whether the token of an earlier invite is still there, but does not show it', async () => {
    const { calls } = await setup([fakeShare({ invites: [fakeInvite('민수'), fakeInvite('철수', { revokedAt: 1 })] })]);
    expect(calls.secret.mock.calls).toEqual([[{ inviteId: 'inv-민수' }]]);
    await click(s.copyBoth);
    expect(h.writeText).toHaveBeenCalledWith(`${LINK}#token=tok-of-inv-민수`);
    expect(screen.queryByText(/tok-of/)).toBeNull();
  });

  it('after a restart offers the link alone and says why', async () => {
    await setup([fakeShare({ invites: [fakeInvite('민수')] })], { restarted: true });
    expect(screen.getByText(s.secretGone)).toBeTruthy();
    expect(screen.queryByRole('button', { name: s.copyToken })).toBeNull();
    expect(screen.queryByRole('button', { name: s.copyBoth })).toBeNull();
    await click(s.copyLink);
    expect(h.writeText).toHaveBeenCalledWith(LINK);
  });

  it('says that copying failed without saying what', async () => {
    h.writeText.mockRejectedValue(new Error('tok-of-x'));
    await setup([fakeShare({ invites: [fakeInvite('민수')] })]);
    await click(s.copyToken);
    expect(screen.getByRole('alert').textContent).toBe(s.copyFailed);
  });

  it('forgets the token when the share ends somewhere else', async () => {
    const { api } = await setup();
    await invite('민수');
    act(() => api.setView({ shares: [] }));
    expect(screen.queryByText(/tok-of/)).toBeNull();
    expect(screen.getByText(s.invitesEmpty)).toBeTruthy();
  });

  it('without a tunnel asks for none', async () => {
    const { calls } = await setup();
    fireEvent.click(radio(s.reachLocal));
    await invite('민수');
    expect(calls.create.mock.calls[0][0].reach).toBe('local');
    expect(screen.getByText(s.addressLocal)).toBeTruthy();
    // The next one stays local unless the box is cleared.
    await invite('지영');
    expect(calls.create.mock.calls[1][0].reach).toBe('local');
  });
});

describe('ShareDialog: ending', () => {
  const shared = () => [fakeShare({ invites: [fakeInvite('민수', { connected: true }), fakeInvite('지영')] })];

  it('disconnects one invite after a question', async () => {
    const { calls } = await setup(shared());
    expect(screen.getByText(s.connected)).toBeTruthy();
    button(`민수: ${s.revoke}`).focus();
    await click(`민수: ${s.revoke}`);
    const question = screen.getByRole('alertdialog');
    expect(question.textContent).toContain('민수 님의 초대를 끊을까요?');
    expect(screen.getByRole('dialog', { hidden: true }).hasAttribute('inert')).toBe(true);
    fireEvent.click(within(question).getByText(s.cancel));
    expect(calls.revoke).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button(`민수: ${s.revoke}`));
    await click(`민수: ${s.revoke}`);
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText(s.revoke)); });
    expect(calls.revoke).toHaveBeenCalledWith({ inviteId: 'inv-민수' });
    expect(screen.getByText(s.revoked)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `민수: ${s.revoke}` })).toBeNull();
  });

  it('ends the share after a question, and closes', async () => {
    const { calls, onClose } = await setup(shared());
    await click(s.end);
    const question = screen.getByRole('alertdialog');
    expect(question.textContent).toContain(s.endConfirmText);
    await act(async () => { fireEvent.click(within(question).getByText(s.end)); });
    expect(calls.end).toHaveBeenCalledWith({ shareId: 'share-t1' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape leaves the question first, then the dialog', async () => {
    const { onClose } = await setup(shared());
    await click(s.end);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a failure', async () => {
    const { calls } = await setup(shared());
    calls.end.mockRejectedValue('the disk is full');
    await click(s.end);
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText(s.end)); });
    expect(screen.getByRole('alert').textContent).toContain('the disk is full');
  });
});

describe('ShareDialog: states', () => {
  it.each([
    ['paused' as const, s.statePaused, `${s.pausedText} ${s.pausedNewLink}`, s.resume],
    ['lost' as const, s.stateLost, s.lostText, s.reconnect],
  ])('%s: explains, starts again, and makes no invites until then', async (state, label, text, action) => {
    const { calls } = await setup([fakeShare({ state, invites: [fakeInvite('민수')] })]);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
    expect(guestField().disabled).toBe(true);
    // Focus is in the dialog all the same, not left in the terminal.
    expect(document.activeElement).toBe(button(s.close));
    expect(button(s.copyLink).disabled).toBe(true);
    await click(action);
    expect(calls.resume).toHaveBeenCalledWith({ shareId: 'share-t1', tabName: 'Claude', cliType: 'claude', reach: 'tunnel' });
    expect(screen.getByText('인터넷 주소: https://quiet-river.example')).toBeTruthy();
    expect(guestField().disabled).toBe(false);
  });

  it('tells how to install cloudflared and looks again', async () => {
    const { calls } = await setup([], { fails: 'tunnelMissing' });
    await invite('민수');
    expect(screen.getByText(s.missingTitle)).toBeTruthy();
    expect(guestField().value).toBe('민수');
    await click(s.missingCheck);
    expect(screen.getByText(s.missingStill)).toBeTruthy();
    calls.check.mockResolvedValue({ installed: true, path: null, version: null });
    await click(s.missingCheck);
    expect(screen.getByText(s.missingFound)).toBeTruthy();
    // Choosing this computer only makes it unnecessary.
    fireEvent.click(radio(s.reachLocal));
    expect(screen.queryByText(s.missingTitle)).toBeNull();
  });

  it.each([['MacIntel', 'brew install cloudflared'], ['Win32', /^https:\/\/developers\.cloudflare\.com/]])('install help on %s', async (platform, text) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    await setup([], { fails: 'tunnelMissing' });
    await invite('민수');
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('warns while the last change is not saved', async () => {
    await setup([fakeShare()], { view: { unsaved: true } });
    expect(screen.getByText(s.unsaved)).toBeTruthy();
  });

  it('waits for the saved shares', async () => {
    const { api, calls } = await setup([], { view: { ready: false } });
    expect(screen.getByText(s.loading)).toBeTruthy();
    expect(button(s.inviteCreate).disabled).toBe(true);
    fireEvent.change(guestField(), { target: { value: '민수' } });
    fireEvent.submit(guestField());
    expect(calls.create).not.toHaveBeenCalled();
    act(() => api.setView({ ready: true }));
    expect(screen.queryByText(s.loading)).toBeNull();
    expect(button(s.inviteCreate).disabled).toBe(false);
  });

  const box = () => radio(s.reachLocal) as HTMLInputElement;
  const answer = (label: string) => act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText(label)); });
  const local = (more: Partial<SharedTab> = {}) => fakeShare({ reach: 'local', invites: [fakeInvite('민수')], ...more });
  const PRIVATE = { reach: 'private', privateAddress: '100.64.0.7', privateTls: 'self' } as const;

  it('a private share stays at its address, for another invite and for starting again', async () => {
    const { calls, api } = await setup([fakeShare({ ...PRIVATE, invites: [fakeInvite('민수')] })]);
    await invite('지영');
    expect(calls.create.mock.calls).toEqual([[{ terminalId: 't1', tabName: 'Claude', cliType: 'claude', guestName: '지영', ...PRIVATE }]]);
    await act(async () => api.setView({ shares: [fakeShare({ ...PRIVATE, state: 'paused', invites: [fakeInvite('민수')] })] }));
    await click(s.resume);
    expect(calls.resume.mock.calls).toEqual([[{ shareId: 'share-t1', tabName: 'Claude', cliType: 'claude', ...PRIVATE }]]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Nor does the next share go to the internet because this one is gone.
    act(() => api.setView({ shares: [] }));
    await invite('지영');
    expect(calls.create.mock.calls[1][0]).toMatchObject(PRIVATE);
  });

  it('a public share stays public: no "this computer only", and it says why', async () => {
    const { calls } = await setup([fakeShare({ invites: [fakeInvite('민수')] })]);
    expect(screen.getAllByRole<HTMLInputElement>('radio').map((r) => [r.checked, r.disabled])).toEqual([[true, true], [false, true], [false, true]]);
    expect(badge(s.localBadge)).toBeNull();
    expect(screen.getByText(s.alreadyPublic)).toBeTruthy();
    await invite('지영');
    expect(calls.create.mock.calls[0][0].reach).toBe('tunnel');
  });

  it.each([undefined, 'live', 'lost'] as const)('a local share stays local next to a public one that is %s', async (state) => {
    const other = state ? [fakeShare({ terminalId: 't2', shareId: 'share-t2', state })] : [];
    const { calls } = await setup([local(), ...other]);
    expect(badge(s.localBadge)).toBeTruthy();
    expect(screen.getByText(s.addressLocal)).toBeTruthy();
    await click(s.copyLink);
    expect(h.writeText).toHaveBeenLastCalledWith(`${LOCAL_BASE}/share/share-t1`);
    expect(box().checked).toBe(true);
    await invite('지영');
    expect(calls.create.mock.calls[0][0].reach).toBe('local');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks before an invite opens a local share to the internet', async () => {
    const { calls } = await setup([local()]);
    fireEvent.click(radio(s.reachTunnel));
    await invite('지영');
    expect(screen.getByRole('alertdialog').textContent).toContain('이 탭의 공유가 인터넷에 열립니다');
    await answer(s.cancel);
    expect(calls.create).not.toHaveBeenCalled();
    expect(guestField().value).toBe('지영');
    await click(s.inviteCreate);
    await answer(s.goPublicOk);
    expect(calls.create.mock.calls[0][0]).toMatchObject({ guestName: '지영', reach: 'tunnel' });
    expect(badge(s.localBadge)).toBeNull();
    expect(screen.getByText(s.alreadyPublic)).toBeTruthy();
  });

  it('starts a local share again as it was, or on the internet after a question', async () => {
    const { calls, unmount } = await setup([local({ state: 'paused' })]);
    await click(s.resume);
    expect(calls.resume.mock.calls[0][0].reach).toBe('local');
    expect(badge(s.localBadge)).toBeTruthy();
    unmount();
    const again = await setup([local({ state: 'paused' })]);
    fireEvent.click(radio(s.reachTunnel));
    await click(s.resume);
    expect(again.calls.resume).not.toHaveBeenCalled();
    await answer(s.goPublicOk);
    expect(again.calls.resume.mock.calls[0][0].reach).toBe('tunnel');
  });

  it('can start a paused public share again on this computer only', async () => {
    const { calls } = await setup([fakeShare({ state: 'paused' })]);
    expect(box().checked).toBe(false);
    fireEvent.click(box());
    await click(s.resume);
    expect(calls.resume.mock.calls[0][0].reach).toBe('local');
    expect(badge(s.localBadge)).toBeTruthy();
  });

  it('says that the last invite takes the share with it, and goes on without one', async () => {
    const { calls, onClose } = await setup([local({ invites: [fakeInvite('민수'), fakeInvite('철수', { revokedAt: 1 })] })]);
    await click(`민수: ${s.revoke}`);
    expect(screen.getByRole('alertdialog').textContent).toContain(s.revokeLastText);
    await answer(s.revoke);
    expect(calls.revoke).toHaveBeenCalledWith({ inviteId: 'inv-민수' });
    expect(screen.getByText(s.invitesEmpty)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(guestField());
    // The next share is not public just because this one is gone.
    await invite('지영');
    expect(calls.create.mock.calls[0][0].reach).toBe('local');
  });

  it('drops an open question when its share is gone', async () => {
    const { api, calls } = await setup([fakeShare({ invites: [fakeInvite('민수')] })]);
    await click(`민수: ${s.revoke}`);
    await act(async () => { api.setView({ shares: [], tunnel: 'off' }); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    expect(calls.revoke).not.toHaveBeenCalled();
  });

  it('says quietly that a start was stopped', async () => {
    await setup([], { fails: 'cancelled' });
    await invite('민수');
    expect(screen.getByText(s.errorCancelled).getAttribute('role')).toBe('status');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each<[ShareErrorCode, string, boolean]>([
    ['terminalGone', s.errorTerminalGone, false],
    ['guestPageMissing', s.errorGuestPageMissing, false],
    ['portBusy', s.errorPortBusy, false],
    ['tunnelTimeout', s.errorTunnelTimeout, false],
    ['tunnelFailed', s.errorTunnelFailed, true],
    ['privateAddressMissing', s.errorPrivateAddressMissing, false],
    ['reachMismatch', s.errorReachMismatch, false],
    ['tlsFailed', s.errorTlsFailed, true],
    ['internal', s.errorInternal, true],
  ])('explains %s, for an invite and for starting again', async (fails, text, detail) => {
    const wanted = text + (detail ? `made-up ${fails}` : '');
    const { unmount } = await setup([], { fails });
    await invite('민수');
    expect(screen.getByRole('alert').textContent).toBe(wanted);
    unmount();
    await setup([fakeShare({ state: 'paused' })], { fails });
    await click(s.resume);
    expect(screen.getByRole('alert').textContent).toBe(wanted);
    // The share is kept, to try again.
    expect(button(s.resume).disabled).toBe(false);
  });
});

describe('ShareDialog: the host name', () => {
  it('is saved when the field is left, and an empty one becomes "host" for the guests', async () => {
    const { calls, onHostNameChange } = await setup([], { hostName: '희성' });
    const field = screen.getByLabelText(s.hostName);
    fireEvent.blur(field);
    expect(onHostNameChange).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: ' 심희성 ' } });
    fireEvent.blur(field);
    expect(onHostNameChange).toHaveBeenLastCalledWith('심희성');
    expect(calls.setHostName).toHaveBeenLastCalledWith({ name: '심희성' });
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(onHostNameChange).toHaveBeenLastCalledWith('');
    expect(calls.setHostName).toHaveBeenLastCalledWith({ name: '주인' });
  });

  it('is saved when Escape closes the dialog', async () => {
    const { onClose, onHostNameChange } = await setup();
    const field = screen.getByLabelText(s.hostName);
    act(() => field.focus());
    fireEvent.change(field, { target: { value: '희성' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(onHostNameChange).toHaveBeenCalledWith('희성');
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
