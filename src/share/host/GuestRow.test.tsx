import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import type { SharedRequest } from '../../terminal/requestHistory';
import { RequestHistoryList } from '../../components/RequestHistoryList';
import { CollabBar } from './CollabBar';
import { createFakeShareApi, fakeCommon, fakeInvite, fakeParticipant, fakeShare } from './fakeShareApi';
import { GUEST_ROW_HEIGHT } from './GuestRow';
import type { SharedTab } from './shareApi';
import { createShareStore } from './shareStore';
import { fill, SHARE_STRINGS } from './strings';

vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));

const s = SHARE_STRINGS.ko;
const S = 'share-t1';
setAgentPresenceHost(() => 'running');

const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const invites = [fakeInvite('민수', { connected: true })];

async function setup(share: Partial<SharedTab> = {}, props: { guestRow?: boolean } = {}) {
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

afterEach(cleanup);

describe('the switch for guests who type', () => {
  it('is off at first, and asks once per share before it is turned on', async () => {
    const { api, row } = await setup();
    const allow = vi.spyOn(api, 'allowRequests');
    expect(row()!.style.height).toBe(`${GUEST_ROW_HEIGHT}px`);
    expect(box().checked).toBe(false);
    await click(box());
    const question = screen.getByRole('alertdialog');
    expect(question.textContent).toContain(s.allowText);
    await click(within(question).getByText(s.cancel));
    expect(allow).not.toHaveBeenCalled();
    expect(box().checked).toBe(false);
    await click(box());
    await click(within(screen.getByRole('alertdialog')).getByText(s.allowOk));
    expect(allow.mock.calls).toEqual([[{ shareId: S, on: true }]]);
    expect(box().checked).toBe(true);
    // Off without a question, and on again without a second one.
    await click(box());
    expect(box().checked).toBe(false);
    await click(box());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(allow).toHaveBeenLastCalledWith({ shareId: S, on: true });
  });

  it('can be used only while the share is live, and a pause takes the question away', async () => {
    const { api } = await setup();
    await click(box());
    await act(async () => { await api.pause({ shareId: S }); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(box().disabled).toBe(true);
    expect(box().closest('label')!.title).toBe(s.allowNeedsLive);
  });

  it('says why it did not work', async () => {
    const { api, row } = await setup({ allowRequests: true });
    vi.spyOn(api, 'allowRequests').mockRejectedValue({ code: 'internal', message: 'x' });
    await click(box());
    expect(row()!.textContent).toContain(s.errorInternal);
  });

  it('is not in the window of a popped-out terminal', async () => {
    const { row } = await setup({}, { guestRow: false });
    expect(row()).toBeNull();
  });
});

describe('what guests are doing', () => {
  it('names those who write, and only while requests are allowed', async () => {
    const { api, row } = await setup({ allowRequests: true });
    act(() => api.typing(S, [jiyoung.id]));
    expect(row()!.textContent).toContain('지영 입력 중…');
    act(() => api.typing(S, [minsu.id, jiyoung.id, 'p-gone']));
    expect(row()!.textContent).toContain('민수, 지영 입력 중…');
    act(() => api.typing('share-other', []));
    expect(row()!.textContent).toContain('민수, 지영 입력 중…');
    await act(async () => { await api.allowRequests({ shareId: S, on: false }); });
    expect(row()!.textContent).not.toContain('입력 중');
  });
  it('counts the requests that wait', async () => {
    const { api, row } = await setup({ allowRequests: true });
    expect(row()!.textContent).not.toContain('대기');
    act(() => { api.request(S, minsu.id, 'a'); api.request(S, jiyoung.id, 'b'); });
    expect(row()!.textContent).toContain(fill(s.waiting, { count: 2 }));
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
    expect(within(second).getByTitle(s.commonHint).textContent).toBe(s.common);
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

  it('mutes the chat of one person and lets it go on again', async () => {
    const { api } = await setup();
    const mute = vi.spyOn(api, 'participantMute');
    await open();
    const muteButton = () => button(`지영: ${s.muteChat}`);
    await click(muteButton());
    expect(muteButton().getAttribute('aria-pressed')).toBe('true');
    await click(muteButton());
    expect(mute.mock.calls.map(([a]) => a)).toEqual([true, false].map((muted) => ({ shareId: S, participantId: jiyoung.id, muted })));
  });

  it('asks before it removes somebody, and says what that means', async () => {
    const { api } = await setup();
    const kick = vi.spyOn(api, 'participantKick');
    await open();
    await click(button(`지영: ${s.remove}`));
    expect(screen.getByRole('alertdialog').textContent).toContain(s.removeCommonText);
    // Escape closes the question, not the list.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(list()!.contains(document.activeElement)).toBe(true);
    await click(button(`민수: ${s.remove}`));
    expect(screen.getByRole('alertdialog').textContent).toContain(s.removePersonalText);
    await click(within(screen.getByRole('alertdialog')).getByText(s.remove));
    expect(kick.mock.calls).toEqual([[{ shareId: S, participantId: minsu.id }]]);
    expect(within(list()!).getAllByRole('listitem')).toHaveLength(1);
    expect(list()!.contains(document.activeElement)).toBe(true);
  });

  it('warns that the share ends with the last invite', async () => {
    await setup({ common: null, participants: [minsu] });
    await click(button(/1명 접속/));
    await click(button(`민수: ${s.remove}`));
    expect(screen.getByRole('alertdialog').textContent).toContain(s.revokeLastText);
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
    expect(row('s').textContent).toContain(`지영·${s.common}${s.statusSent}`);
    expect(row('s').title).toBe(s.commonHint);
    expect(row('q').title).toBe('');
    expect(row('r').textContent).toContain(fill(s.statusRefused, { reason: s.reasonBlocked }));
    expect(row('h').querySelector('[data-request-status], [data-request-common]')).toBeNull();
    fireEvent.click(row('r'));
    expect(onSend.mock.calls).toEqual([['text of r']]);
  });
});
