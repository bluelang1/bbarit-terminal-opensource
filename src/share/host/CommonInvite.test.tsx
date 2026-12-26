import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ writeText: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: h.writeText }));

import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { createFakeShareApi, fakeCommon, fakeInvite, fakeParticipant, fakeShare, type FakeOptions } from './fakeShareApi';
import type { SharedTab } from './shareApi';
import { SHARE_WARNING_SEEN_KEY, ShareDialog } from './ShareDialog';
import { createShareStore } from './shareStore';
import { fill, SHARE_STRINGS } from './strings';

setAgentPresenceHost(() => 'running');
const s = SHARE_STRINGS.ko;
const S = 'share-t1';
const LINK = 'https://quiet-river.example/share/share-t1';

async function setup(share?: Partial<SharedTab>, options: FakeOptions = {}) {
  const api = createFakeShareApi({ shares: share ? [fakeShare(share)] : [] }, options);
  const store = createShareStore(api);
  render(<ShareDialog terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" onHostNameChange={() => {}} onClose={() => {}} store={store} />);
  await act(async () => {});
  return { api, now: () => store.shareForTerminal('t1') };
}
const section = () => within(screen.getByRole('region', { name: s.commonTitle }));
const button = (name: string) => section().getByRole<HTMLButtonElement>('button', { name });
const click = (el: HTMLElement) => act(async () => { fireEvent.click(el); });
const question = () => screen.getByRole('alertdialog');
const answer = (name: string) => click(within(question()).getByRole('button', { name }));
const max = () => section().getByLabelText<HTMLInputElement>(s.commonPeopleMax);

beforeEach(() => {
  localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
  h.writeText.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the common invite', () => {
  it('starts a share, and shows its token until the dialog is closed', async () => {
    const { api, now } = await setup();
    const create = vi.spyOn(api, 'commonCreate');
    fireEvent.change(max(), { target: { value: '5' } });
    await click(button(s.commonCreate));
    expect(create.mock.calls).toEqual([[{ terminalId: 't1', tabName: 'Claude', cliType: 'claude', max: 5, reach: 'tunnel' }]]);
    expect(now()!.common).toMatchObject({ max: 5, open: true });
    expect(section().getByText(LINK)).toBeTruthy();
    expect(section().getByText(/^tok-of-common-/)).toBeTruthy();
    expect(screen.queryByText(s.invitesEmpty)).toBeNull();
    cleanup();
    render(<ShareDialog terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" onHostNameChange={() => {}} onClose={() => {}} store={createShareStore(api)} />);
    await act(async () => {});
    expect(section().queryByText(/^tok-of-common-/)).toBeNull();
    // Still there to be copied.
    await click(button(s.copyBoth));
    expect(h.writeText.mock.calls[0][0]).toMatch(/^https:\/\/quiet-river\.example\/share\/share-t1#token=tok-of-common-/);
  });

  it('says beside itself why it could not be made', async () => {
    await setup(undefined, { fails: 'portBusy' });
    await click(button(s.commonCreate));
    expect(section().getByRole('alert').textContent).toBe(s.errorPortBusy);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('counts people, and changes how many may come', async () => {
    const { api } = await setup({ common: fakeCommon({ max: 3 }), participants: [fakeParticipant('지영', { invite: 'common' })] });
    const setMax = vi.spyOn(api, 'commonSetMax');
    expect(section().getByText(fill(s.commonPeople, { count: 1, max: 3 }))).toBeTruthy();
    for (const value of ['1', '51', '', '2.5']) {
      fireEvent.change(max(), { target: { value } });
      expect(max().getAttribute('aria-invalid')).toBe('true');
      await act(async () => { fireEvent.blur(max()); });
    }
    expect(setMax).not.toHaveBeenCalled();
    fireEvent.change(max(), { target: { value: '20' } });
    await act(async () => { fireEvent.submit(max().closest('form')!); });
    await act(async () => { fireEvent.blur(max()); });
    expect(setMax.mock.calls).toEqual([[{ shareId: S, max: 20 }]]);
    expect(section().getByText(fill(s.commonPeople, { count: 1, max: 20 }))).toBeTruthy();
  });

  it('asks before the token is renewed', async () => {
    const { api } = await setup({ common: fakeCommon({ max: 7 }) });
    const create = vi.spyOn(api, 'commonCreate');
    await click(button(s.commonNewToken));
    expect(question().textContent).toContain(s.commonNewTokenText);
    expect(create).not.toHaveBeenCalled();
    await answer(s.commonNewToken);
    expect(create.mock.calls[0][0]).toMatchObject({ max: 7, reach: 'tunnel' });
    expect(section().getByText(/^tok-of-common-/)).toBeTruthy();
  });

  it('is turned off after a question, which says when the share ends with it', async () => {
    const { api, now } = await setup({ common: fakeCommon(), invites: [fakeInvite('민수')] });
    await click(button(s.commonOff));
    expect(question().textContent).toContain(s.commonOffText);
    await answer(s.commonOff);
    expect(now()!.common).toBeNull();
    expect(button(s.commonCreate)).toBeTruthy();
    act(() => api.setView({ shares: [fakeShare({ common: fakeCommon(), invites: [fakeInvite('철수', { revokedAt: 1 })] })] }));
    await click(button(s.commonOff));
    expect(question().textContent).toContain(s.commonOffLastText);
    await answer(s.commonOff);
    expect(now()).toBeUndefined();
  });

  it('says that new people are not let in, and lets them in again', async () => {
    const { api, now } = await setup({ common: fakeCommon(), participants: [fakeParticipant('지영', { invite: 'common' })] });
    expect(section().queryByText(s.commonClosed)).toBeNull();
    await act(async () => { await api.participantKick({ shareId: S, participantId: 'p-지영' }); });
    expect(section().getByText(s.commonClosed)).toBeTruthy();
    const open = vi.spyOn(api, 'commonOpen');
    await click(button(s.commonReopen));
    expect(open.mock.calls).toEqual([[{ shareId: S, open: true }]]);
    expect(now()!.common!.open).toBe(true);
    expect(section().queryByText(s.commonClosed)).toBeNull();
  });

  it('keeps the token when new people are let in again, as the server does; only a new one changes it', async () => {
    const { api } = await setup();
    await click(button(s.commonCreate));
    const token = section().getByText(/^tok-of-common-/).textContent!;
    await act(async () => { await api.participantKick({ shareId: S, participantId: api.join(S, '지영').id }); });
    await click(button(s.commonReopen));
    expect(section().getByText(token)).toBeTruthy();
    await click(button(s.copyBoth));
    expect(h.writeText.mock.calls[0][0]).toContain(`#token=${token}`);
    await click(button(s.commonNewToken));
    await answer(s.commonNewToken);
    expect(section().queryByText(token)).toBeNull();
  });

  it('closes when a guest of it is blocked, not when one with a personal invite is', async () => {
    const people = [fakeParticipant('지영', { invite: 'common' }), fakeParticipant('민수')];
    const { api, now } = await setup({ common: fakeCommon(), invites: [fakeInvite('민수')], participants: people });
    await act(async () => { await api.participantMute({ shareId: S, participantId: 'p-민수', muted: true }); });
    expect(now()!.common!.open).toBe(true);
    await act(async () => { await api.participantMute({ shareId: S, participantId: 'p-지영', muted: true }); });
    expect(section().getByText(s.commonClosed)).toBeTruthy();
    await act(async () => { await api.participantMute({ shareId: S, participantId: 'p-지영', muted: false }); });
    expect(now()!.common!.open).toBe(false);
  });

  it('does not show a token from before a restart, and gives no new one while the share is paused', async () => {
    await setup({ common: fakeCommon(), state: 'paused' }, { restarted: true });
    expect(section().getByText(s.commonSecretGone)).toBeTruthy();
    expect(section().queryByRole('button', { name: s.copyToken })).toBeNull();
    expect(button(s.commonNewToken).disabled).toBe(true);
    expect(button(s.commonNewToken).title).toBe(s.inviteNeedsLive);
  });
});

describe('a personal invite beside a common one', () => {
  const revoke = async () => { await click(screen.getByRole('button', { name: `민수: ${s.revoke}` })); return question().textContent!; };
  it('does not end the share, and closes the door even when nobody came with it', async () => {
    const { api, now } = await setup({ common: fakeCommon({ open: false }), invites: [fakeInvite('민수')] });
    const closed = await revoke();
    expect(closed).toContain(s.revokeConfirmText);
    expect(closed).not.toContain(s.closesDoor);
    await answer(s.cancel);
    act(() => api.setView({ shares: [fakeShare({ common: fakeCommon(), invites: [fakeInvite('민수')] })] }));
    expect(await revoke()).toContain(s.closesDoor);
    await answer(s.revoke);
    expect(now()!.common!.open).toBe(false);
  });
});
