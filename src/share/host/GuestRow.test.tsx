import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import type { SharedRequest } from '../../terminal/requestHistory';
import { RequestHistoryList } from '../../components/RequestHistoryList';
import { CollabBar, type CollabBarProps } from './CollabBar';
import { createFakeShareApi, fakeCommon, fakeInvite, fakeParticipant, fakeShare } from './fakeShareApi';
import { GUEST_ROW_HEIGHT } from './GuestRow';
import type { SharedTab, ShareErrorCode } from './shareApi';
import { createShareStore } from './shareStore';
import { approvalsOf, setShareTabs, type Approvals } from './shareUi';
import { errorText, fill, noticeText, SHARE_STRINGS } from './strings';

vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));

const s = SHARE_STRINGS.ko;
const S = 'share-t1';
setAgentPresenceHost(() => 'running');

const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const invites = [fakeInvite('민수', { connected: true })];

async function setup(share: Partial<SharedTab> = {}, { approvals, ...props }: Partial<CollabBarProps> & { approvals?: Approvals } = {}) {
  setShareTabs([{ id: 't1', name: 'Claude', cliType: 'claude', approvals }]);
  const api = createFakeShareApi({ shares: [fakeShare({ invites, participants: [minsu, jiyoung], common: fakeCommon(), ...share })] });
  const store = createShareStore(api);
  const ui = () => (
    <div className="terminal-app">
      <div data-terminal-scope="t1" />
      <CollabBar terminalId="t1" tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} {...props} />
    </div>
  );
  const rendered = render(ui());
  await act(async () => {});
  return { ...rendered, api, store, row: () => rendered.container.querySelector<HTMLElement>('.share-guest-row') };
}
const box = () => screen.getByRole<HTMLInputElement>('checkbox', { name: s.allowRequests });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (el: HTMLElement) => act(async () => { fireEvent.click(el); });
const question = () => screen.getByRole('alertdialog');

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the list of people when everybody has gone', () => {
  it('closes, and does not open by itself for the next one', async () => {
    const { api } = await setup();
    const [share] = (await api.state()).shares;
    const withPeople = (participants: SharedTab['participants']) => act(async () => { api.setView({ shares: [{ ...share, participants }] }); });
    await click(button(/▾/));
    expect(screen.queryByRole('dialog')).toBeTruthy();
    await withPeople([]);
    expect(screen.queryByRole('dialog')).toBeNull();
    await withPeople([jiyoung]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(document.body);
    await click(button(/▾/));
    expect(screen.queryByRole('dialog')).toBeTruthy();
  });
});

describe('the switch for guests who type', () => {
  it('is off at first, and asks every time before it is turned on', async () => {
    const { api, row } = await setup();
    const allow = vi.spyOn(api, 'allowRequests');
    expect(row()!.style.height).toBe(`${GUEST_ROW_HEIGHT}px`);
    expect(box().checked).toBe(false);
    await click(box());
    expect(question().textContent).toContain(s.allowWarning);
    await click(within(question()).getByText(s.cancel));
    expect(allow).not.toHaveBeenCalled();
    expect(box().checked).toBe(false);
    await click(box());
    await click(within(question()).getByText(s.allowConfirm));
    expect(allow.mock.calls).toEqual([[{ shareId: S, on: true, who: 'personal' }]]);
    expect(box().checked).toBe(true);
    expect(box().closest('label')!.title).toBe(s.allowedPersonal);
    // Off without a question, and on again only after another one.
    await click(box());
    expect(box().checked).toBe(false);
    await click(box());
    expect(question()).toBeTruthy();
    expect(allow).toHaveBeenCalledTimes(2);
  });

  it('lets the host choose everybody, and starts with the personal invites each time', async () => {
    const { api } = await setup();
    const allow = vi.spyOn(api, 'allowRequests');
    await click(box());
    const radio = (name: string) => within(question()).getByRole<HTMLInputElement>('radio', { name });
    expect([radio(s.allowPersonal).checked, radio(s.allowAll).checked]).toEqual([true, false]);
    await click(radio(s.allowAll));
    await click(within(question()).getByText(s.allowConfirm));
    expect(allow.mock.calls).toEqual([[{ shareId: S, on: true, who: 'all' }]]);
    expect(box().closest('label')!.title).toBe(s.allowedAll);
    await click(box());
    await click(box());
    expect(radio(s.allowPersonal).checked).toBe(true);
  });

  it.each([
    ['off', s.allowApprovalsOff], ['unknown', s.allowApprovalsUnknown], [undefined, s.allowApprovalsUnknown],
  ] as const)('says first when approvals are %s', async (approvals, first) => {
    await setup({}, { approvals });
    await click(box());
    expect(question().querySelector('.confirm-message')!.textContent).toBe(`${first}\n\n${s.allowWarning}`);
  });

  it('says nothing about approvals when the agent asks for them', async () => {
    await setup({}, { approvals: 'asks' });
    await click(box());
    expect(question().querySelector('.confirm-message')!.textContent).toBe(s.allowWarning);
  });

  it('knows from the start mode and the flags of a tab whether approvals are off', () => {
    for (const mode of ['bypass-permissions', 'auto-accept', 'yolo', 'full-auto', 'auto-edit']) expect(approvalsOf(mode)).toBe('off');
    expect(approvalsOf('normal')).toBe('asks');
    expect(approvalsOf('normal', true)).toBe('off');
    expect(approvalsOf('normal', false, ['--verbose'])).toBe('asks');
    expect(approvalsOf('normal', false, ['--dangerously-skip-permissions'])).toBe('off');
    expect(approvalsOf('normal', false, ['--permission-mode', 'plan'])).toBe('unknown');
    expect(approvalsOf(undefined)).toBe('unknown');
    expect(approvalsOf('something new')).toBe('unknown');
  });

  it('cannot be used on Windows, and says why', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    const { row } = await setup();
    expect(box().disabled).toBe(true);
    expect(box().closest('label')!.title).toBe(s.allowNotOnWindows);
    expect(row()!.textContent).toContain(s.allowNotOnWindows);
  });

  it('can be used only while the share is live, and a pause takes the question away', async () => {
    const { api } = await setup();
    await click(box());
    await act(async () => { await api.pause({ shareId: S }); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(box().disabled).toBe(true);
    expect(box().closest('label')!.title).toBe(s.allowNeedsLive);
  });

  it.each<[ShareErrorCode, string]>([
    ['internal', s.errorInternal], ['noLook', errorText('noLook', s)], ['noAgent', s.allowNoAgent],
  ])('says why it did not work: %s', async (code, text) => {
    const { api, row } = await setup();
    vi.spyOn(api, 'allowRequests').mockRejectedValue({ code, message: 'x' });
    await click(box());
    await click(within(question()).getByText(s.allowConfirm));
    expect(row()!.textContent).toContain(text);
    expect(box().checked).toBe(false);
  });

  it('shows no error when a later choice came in between: the switch shows what counts', async () => {
    const { api, row } = await setup();
    vi.spyOn(api, 'allowRequests').mockRejectedValue({ code: 'cancelled', message: 'x' });
    await click(box());
    await click(within(question()).getByText(s.allowConfirm));
    expect(row()!.textContent).not.toContain(s.errorCancelled);
    expect(row()!.querySelector('.share-host-bad')).toBeNull();
    expect(box().checked).toBe(false);
  });

  it('is not in the window of a popped-out terminal', async () => {
    const { row } = await setup({}, { guestRow: false });
    expect(row()).toBeNull();
  });
});

describe('what guests are doing', () => {
  const chosen = `지영 (${s.chosenName})`;
  it('names those who write, and only while requests are allowed', async () => {
    const { api, row } = await setup({ allowRequests: true });
    act(() => api.typing(S, [jiyoung.id]));
    expect(row()!.textContent).toContain(`${chosen} 입력 중…`);
    act(() => api.typing(S, [minsu.id, jiyoung.id, 'p-gone']));
    expect(row()!.textContent).toContain(`민수, ${chosen} 입력 중…`);
    act(() => api.typing('share-other', []));
    expect(row()!.textContent).toContain(`민수, ${chosen} 입력 중…`);
    await act(async () => { await api.allowRequests({ shareId: S, on: false }); });
    expect(row()!.textContent).not.toContain('입력 중');
  });
  it('counts the requests that wait', async () => {
    const { api, row } = await setup({ allowRequests: true });
    expect(row()!.textContent).not.toContain('대기');
    act(() => { api.request(S, minsu.id, 'a'); api.request(S, jiyoung.id, 'b'); });
    expect(row()!.textContent).toContain(fill(s.waiting, { count: 2 }));
  });
  it('marks a self-chosen name in the news about guests', () => {
    const guest = { terminalId: 't1', shareId: S, inviteId: 'common', name: '지영', participantId: 'p1' };
    expect(noticeText({ kind: 'connected', guest: { ...guest, common: true } }, s)).toBe(fill(s.noticeConnected, { name: chosen }));
    expect(noticeText({ kind: 'connected', guest }, s)).toBe(fill(s.noticeConnected, { name: '지영' }));
  });
});

describe('the list of people', () => {
  const open = async () => { button(/2명 접속/).focus(); await click(button(/2명 접속/)); };
  const list = () => screen.queryByRole('dialog', { name: s.peopleTitle });

  it('shows who is there, and marks a name that nobody checked', async () => {
    const { api } = await setup();
    await open();
    const [first, second] = within(list()!).getAllByRole('listitem');
    expect(first.textContent).toContain(`민수${s.connected}`);
    expect(within(second).getByTitle(s.commonHint).textContent).toBe(s.chosenName);
    act(() => api.leave(S, jiyoung.id));
    expect(second.textContent).toContain(s.notConnected);
    expect(button(/1명 접속/)).toBeTruthy();
  });

  it('takes the focus, and Escape gives it back to the button', async () => {
    await setup();
    await open();
    expect(list()!.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(list()).toBeNull();
    expect(document.activeElement).toBe(button(/2명 접속/));
  });

  it('blocks the input of one person and lets it go on again', async () => {
    const { api } = await setup();
    const mute = vi.spyOn(api, 'participantMute');
    await open();
    const blockButton = () => button(`지영: ${s.blockInput}`);
    // Whoever is blocked could come back as somebody else with the common token, also somebody with a
    // personal invite, so the server lets nobody new in.
    expect(blockButton().title).toBe(`${s.blockInputHint}\n${s.closesDoor}`);
    expect(button(`민수: ${s.blockInput}`).title).toBe(`${s.blockInputHint}\n${s.closesDoor}`);
    await click(blockButton());
    expect(blockButton().title).toBe(s.blockInputHint);
    expect(blockButton().getAttribute('aria-pressed')).toBe('true');
    await click(blockButton());
    expect(mute.mock.calls.map(([a]) => a)).toEqual([true, false].map((muted) => ({ shareId: S, participantId: jiyoung.id, muted })));
  });

  it('asks before it removes somebody, and says what that means', async () => {
    const { api } = await setup();
    const kick = vi.spyOn(api, 'participantKick');
    await open();
    await click(button(`지영: ${s.remove}`));
    expect(question().textContent).toContain(s.removeCommonPerson);
    // Escape closes the question, not the list.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(list()!.contains(document.activeElement)).toBe(true);
    await click(button(`민수: ${s.remove}`));
    expect(question().textContent).toContain(`${s.removePersonalText} ${s.closesDoor}`);
    await click(within(question()).getByText(s.remove));
    expect(kick.mock.calls).toEqual([[{ shareId: S, participantId: minsu.id }]]);
    expect(within(list()!).getAllByRole('listitem')).toHaveLength(1);
    expect(list()!.contains(document.activeElement)).toBe(true);
  });

  it('warns that the share ends with the last invite, and says nothing of a common one that is not there', async () => {
    await setup({ common: null, participants: [minsu] });
    await click(button(/1명 접속/));
    await click(button(`민수: ${s.remove}`));
    expect(question().textContent).toContain(s.revokeLastText);
    expect(question().textContent).not.toContain(s.closesDoor);
  });
});

describe('requests of guests in the History tab', () => {
  const request = (id: string, more: Partial<SharedRequest>): SharedRequest => ({
    id, terminalId: 't1', at: 1, kind: 'prompt', text: `text of ${id}`, status: 'sent', via: 'web',
    author: { id: 'p1', name: '민수', kind: 'guest', invite: 'personal' }, ...more,
  });
  it('shows who sent it and what became of it, and a click sends it like any other', () => {
    const onSend = vi.fn();
    const items = [
      request('q', { status: 'queued' }),
      request('s', { author: { id: 'p2', name: '지영', kind: 'guest', invite: 'common' } }),
      request('r', { status: 'refused', refusedReason: 'blocked' }),
      request('h', { author: { id: 'host', name: '', kind: 'host' } }),
    ];
    const { container } = render(<RequestHistoryList items={items} onSend={onSend} block={null} meLabel="나" />);
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-request-id="${id}"]`)!;
    expect(row('q').textContent).toContain(`민수${s.statusQueued}`);
    expect(row('s').textContent).toContain(`지영·${s.chosenName}${s.statusSent}`);
    expect(row('s').title).toBe(s.commonHint);
    expect(row('q').title).toBe('');
    expect(row('r').textContent).toContain(fill(s.statusRefused, { reason: s.reasonBlocked }));
    expect(row('h').querySelector('[data-request-status], [data-request-common]')).toBeNull();
    fireEvent.click(row('r'));
    expect(onSend.mock.calls).toEqual([['text of r']]);
  });
});
