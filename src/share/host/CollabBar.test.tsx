import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { COLLAB_BAR_HEIGHT, CollabBar } from './CollabBar';
import { createFakeShareApi, fakeCommon, fakeInvite, fakeParticipant, fakeShare, type FakeOptions } from './fakeShareApi';
import type { ShareHostView, ShareWay } from './shareApi';
import { ShareMark, useShareRowTitle } from './ShareMark';
import { createShareStore } from './shareStore';
import { SHARE_STRINGS } from './strings';

const s = SHARE_STRINGS.ko;

// Without an agent nothing starts: agentOnly.test.tsx.
setAgentPresenceHost(() => 'running');

async function setup(view: Partial<ShareHostView>, options: FakeOptions = {}) {
  const api = createFakeShareApi(view, options);
  const store = createShareStore(api);
  const onManage = vi.fn();
  const rendered = render(<CollabBar terminalId="t1" tabName="My tab" cliType="claude" language="ko" onManage={onManage} store={store} />);
  await act(async () => {});
  return { ...rendered, api, store, onManage, bar: () => rendered.container.querySelector<HTMLElement>('.share-bar') };
}
const guests = [fakeInvite('민수', { connected: true }), fakeInvite('지영'), fakeInvite('철수', { revokedAt: 1 })];
const said = () => screen.getByRole('status').textContent;

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('CollabBar', () => {
  it('is nothing without a share of this terminal', async () => {
    const { container, api } = await setup({ shares: [fakeShare({ terminalId: 't2' })] });
    expect(container.innerHTML).toBe('');
    act(() => api.setView({ shares: [fakeShare()] }));
    expect(container.innerHTML).not.toBe('');
  });

  it('counts guests, says where the address is, and has a fixed height', async () => {
    const { bar, api } = await setup({ shares: [fakeShare({ invites: guests })] });
    expect(bar()!.textContent).toContain('공유 중 · 접속 1명 / 초대 2명');
    expect(bar()!.style.height).toBe(`${COLLAB_BAR_HEIGHT}px`);
    expect(said()).toBe(s.barOn);
    expect(screen.queryByText(s.localBadge)).toBeNull();
    // Whatever the tunnel does for other tabs.
    for (const tunnel of ['off', 'on', 'lost'] as const) {
      act(() => api.setView({ tunnel, shares: [fakeShare({ invites: guests, reach: 'local' })] }));
      expect(screen.getByText(s.localBadge)).toBeTruthy();
      expect(said()).toBe('');
      expect(bar()!.dataset.state).toBe('live');
    }
  });

  it('names the common invite instead of counting nobody as invited', async () => {
    const common = fakeCommon();
    const { bar, api, store } = await setup({ shares: [fakeShare({ common, participants: [fakeParticipant('하늘', { invite: 'common' })] })] });
    const { container } = render(<ShareMark terminalId="t1" language="ko" store={store} />);
    const mark = () => container.querySelector('.share-mark')!.getAttribute('title');
    expect(bar()!.textContent).toContain('공유 중 · 접속 1명 / 공통 초대');
    expect(mark()).toBe('공유 중 · 접속 1명 / 공통 초대');
    act(() => api.setView({ shares: [fakeShare({ common, invites: guests })] }));
    expect(bar()!.textContent).toContain('공유 중 · 접속 1명 / 초대 2명 + 공통 초대');
    expect(mark()).toBe('공유 중 · 접속 1명 / 초대 2명 + 공통 초대');
    act(() => api.setView({ shares: [fakeShare({ common, invites: guests, state: 'paused' })] }));
    expect(bar()!.textContent).toContain('공유 일시 중지 · 민수, 지영, 공통 초대');
  });

  it.each<ShareWay>([
    { reach: 'tunnel' }, { reach: 'private', privateAddress: '100.64.0.7', privateTls: 'self' }, { reach: 'local' },
  ])('paused: names the guests and starts again as it was: %j', async (way) => {
    const { bar, api } = await setup({ shares: [fakeShare({ state: 'paused', ...way, cliType: 'codex', invites: guests })] });
    const resume = vi.spyOn(api, 'resume');
    expect(bar()!.textContent).toContain('공유 일시 중지 · 민수, 지영');
    await act(async () => { fireEvent.click(screen.getByText(s.resume)); });
    // With what runs in the tab now, not what was shared.
    expect(resume.mock.calls).toEqual([[{ shareId: 'share-t1', tabName: 'My tab', cliType: 'claude', ...way }]]);
    expect(bar()!.dataset.state).toBe('live');
    expect(!!screen.queryByText(s.localBadge)).toBe(way.reach === 'local');
    expect(said() === s.barOn).toBe(way.reach === 'tunnel');
  });

  it.each<ShareWay>([
    { reach: 'tunnel' }, { reach: 'private', privateAddress: '100.64.0.7', privateTls: 'self' }, { reach: 'local' },
  ])('pauses without a question, keeps the invites, and starts again as it was: %j', async (way) => {
    const { bar, api } = await setup({ shares: [fakeShare({ ...way, invites: guests })] });
    const calls = { pause: vi.spyOn(api, 'pause'), resume: vi.spyOn(api, 'resume') };
    // Without the row about guests below the bar.
    const buttons = () => [...bar()!.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons()).toEqual([s.manage, s.pause, s.end]);
    await act(async () => { fireEvent.click(screen.getByText(s.pause)); });
    // Without a reason: it is the host's own doing.
    expect(calls.pause.mock.calls).toEqual([[{ shareId: 'share-t1' }]]);
    expect(bar()!.dataset.state).toBe('paused');
    expect(bar()!.textContent).toContain('공유 일시 중지: 직접 멈춤 · 민수, 지영');
    expect(buttons()).toEqual([s.resume, s.manage, s.end]);
    await act(async () => { fireEvent.click(screen.getByText(s.resume)); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.resume.mock.calls).toEqual([[{ shareId: 'share-t1', tabName: 'My tab', cliType: 'claude', ...way }]]);
    expect(bar()!.textContent).toContain('공유 중 · 접속 0명 / 초대 2명');
  });

  it('pauses once for a double click', async () => {
    const { api } = await setup({ shares: [fakeShare()] });
    let done = () => {};
    const pause = vi.spyOn(api, 'pause').mockImplementation(() => new Promise((resolve) => { done = resolve; }));
    const button = () => screen.getByRole<HTMLButtonElement>('button', { name: s.pause });
    // Both before the bar is drawn again.
    act(() => { button().click(); button().click(); });
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    await act(async () => { done(); });
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('hands the keyboard focus from "Pause" to "Start again" and back, and keeps it after a failure', async () => {
    const { api } = await setup({ shares: [fakeShare({ invites: guests })] });
    const button = (name: string) => screen.getByRole('button', { name });
    const press = (name: string) => act(async () => { fireEvent.click(button(name)); });
    button(s.pause).focus();
    await press(s.pause);
    expect(document.activeElement).toBe(button(s.resume));
    await press(s.resume);
    expect(document.activeElement).toBe(button(s.pause));
    vi.spyOn(api, 'pause').mockRejectedValueOnce({ code: 'internal', message: '' });
    await press(s.pause);
    expect(document.activeElement).toBe(button(s.pause));
  });

  it('waits with the focus until the new state is there, and takes it from nobody', async () => {
    const { api } = await setup({ shares: [fakeShare()] });
    const button = (name: string) => screen.getByRole('button', { name });
    const paused = () => act(() => api.setView({ shares: [fakeShare({ state: 'paused', pausedBy: 'host' })] }));
    // The answer first, the state after it.
    vi.spyOn(api, 'pause').mockResolvedValue(undefined);
    button(s.pause).focus();
    await act(async () => { fireEvent.click(button(s.pause)); });
    paused();
    expect(document.activeElement).toBe(button(s.resume));
    act(() => api.setView({ shares: [fakeShare()] }));
    // The user went on to another button meanwhile.
    button(s.pause).focus();
    await act(async () => { fireEvent.click(button(s.pause)); });
    button(s.manage).focus();
    paused();
    expect(document.activeElement).toBe(button(s.manage));
    act(() => api.setView({ shares: [fakeShare()] }));
    // A click with the mouse does not focus a button in WebKit: the terminal keeps the keyboard.
    button(s.manage).blur();
    await act(async () => { fireEvent.click(button(s.pause)); });
    paused();
    expect(document.activeElement).toBe(document.body);
  });

  it('says why pausing failed, and stays live', async () => {
    const { bar, api } = await setup({ shares: [fakeShare()] });
    vi.spyOn(api, 'pause').mockRejectedValueOnce({ code: 'internal', message: '' });
    await act(async () => { fireEvent.click(screen.getByText(s.pause)); });
    expect(said()).toBe(s.errorInternal);
    expect(bar()!.dataset.state).toBe('live');
  });

  it('says that a share is open to the private network, and where', async () => {
    const { bar, api } = await setup({ shares: [fakeShare({ invites: guests, reach: 'private', privateAddress: '100.64.0.7' })] });
    expect(bar()!.querySelector('.share-host-badge')!.textContent).toBe('사설망');
    expect(said()).toBe('사설망 주소: 100.64.0.7');
    expect(screen.getByRole('status').title).toBe('사설망 주소: 100.64.0.7');
    // Paused too, unless the label names the address already.
    for (const [pausedBy, message] of [['host', '사설망 주소: 100.64.0.7'], ['addressGone', '']] as const) {
      act(() => api.setView({ shares: [fakeShare({ reach: 'private', privateAddress: '100.64.0.7', state: 'paused', pausedBy })] }));
      expect(bar()!.querySelector('.share-host-badge')!.textContent).toBe('사설망');
      expect(said()).toBe(message);
    }
  });

  it('never opens a private share in another way when its address is not known', async () => {
    const { api } = await setup({ shares: [fakeShare({ state: 'paused', reach: 'private' })] });
    const resume = vi.spyOn(api, 'resume');
    await act(async () => { fireEvent.click(screen.getByText(s.resume)); });
    // The Rust side refuses that.
    expect(resume.mock.calls).toEqual([[{ shareId: 'share-t1', tabName: 'My tab', cliType: 'claude', reach: 'private' }]]);
  });

  it('says quietly that a start was stopped', async () => {
    await setup({ shares: [fakeShare({ state: 'paused' })] }, { fails: 'cancelled' });
    await act(async () => { fireEvent.click(screen.getByText(s.resume)); });
    expect(said()).toBe(s.errorCancelled);
    expect(screen.getByRole('status').className).not.toContain('share-host-bad');
  });

  it.each([
    ['tunnelMissing' as const, s.errorTunnelMissing],
    ['terminalGone' as const, s.errorTerminalGone],
  ])('lost: says why reconnecting failed (%s) until it works', async (fails, text) => {
    const { bar, api, onManage } = await setup({ shares: [fakeShare({ state: 'lost' })], tunnel: 'lost' }, { fails });
    expect(bar()!.textContent).toContain(s.stateLost);
    await act(async () => { fireEvent.click(screen.getByText(s.reconnect)); });
    expect(said()).toBe(text);
    expect(screen.getByRole('status').title).toBe(text);
    fireEvent.click(screen.getByText(s.manage));
    expect(onManage).toHaveBeenCalledWith('t1');
    act(() => api.setView({ shares: [fakeShare()], tunnel: 'on' }));
    expect(said()).toBe(s.barOn);
  });

  it('ends the share only after a question', async () => {
    const { container, api } = await setup({ shares: [fakeShare()] });
    const end = vi.spyOn(api, 'end');
    fireEvent.click(screen.getByText(s.end));
    expect(end).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText(s.end)); });
    expect(end).toHaveBeenCalledWith({ shareId: 'share-t1' });
    expect(container.innerHTML).toBe('');
  });

  it('shows what guests do for a moment, for its own terminal only', async () => {
    const { api } = await setup({ shares: [fakeShare()] });
    vi.useFakeTimers();
    const guest = { terminalId: 't1', shareId: 'share-t1', inviteId: 'inv-민수', name: '민수' };
    act(() => api.notify({ kind: 'connected', guest: { ...guest, terminalId: 't2' } }));
    act(() => api.notify({ kind: 'tunnelLost' }));
    expect(said()).toBe(s.barOn);
    act(() => api.notify({ kind: 'connected', guest }));
    expect(said()).toBe('민수 접속');
    act(() => api.notify({ kind: 'disconnected', guest, reason: null }));
    expect(said()).toBe('민수 연결 끊김');
    act(() => api.notify({ kind: 'replaced', guest }));
    expect(said()).toContain('다른 곳에서 다시 접속해 기존 연결을 끊었습니다');
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(said()).toBe(s.barOn);
  });
});

describe('ShareMark', () => {
  let renders = 0;
  function Tab({ store }: { store: ReturnType<typeof createShareStore> }) {
    renders += 1;
    const title = useShareRowTitle('en', store);
    return (
      <>
        <div data-testid="tab" title={title('t1', 'Claude')}><ShareMark terminalId="t1" language="en" ownTitle={false} store={store} /></div>
        <div data-testid="other" title={title('t2', 'Codex')}><ShareMark terminalId="t2" language="en" ownTitle={false} store={store} /></div>
      </>
    );
  }

  it('renders the list of rows again only when a text changes', async () => {
    const api = createFakeShareApi({ shares: [fakeShare({ invites: guests })] });
    const store = createShareStore(api);
    render(<Tab store={store} />);
    await act(async () => {});
    expect(screen.getByTestId('other').title).toBe('Codex');
    const before = renders;
    act(() => api.setView({ shares: [fakeShare({ invites: guests })], unsaved: true }));
    expect(renders).toBe(before);
    act(() => api.setView({ shares: [fakeShare({ state: 'lost' })] }));
    expect(renders).toBe(before + 1);
    expect(screen.getByTestId('tab').title).toBe('Claude\nSharing: connection lost');
  });

  it('follows the share, with its own title or inside that of the tab', async () => {
    const api = createFakeShareApi({ shares: [fakeShare({ invites: guests })] });
    const store = createShareStore(api);
    const { container } = render(<><Tab store={store} /><ShareMark terminalId="t1" language="en" store={store} /></>);
    await act(async () => {});
    const text = 'Sharing · 1 connected / 2 invited';
    expect(screen.getByTestId('tab').title).toBe(`Claude\n${text}`);
    expect([...container.querySelectorAll('.share-mark')].map((m) => m.getAttribute('title'))).toEqual([null, text]);
    act(() => api.setView({ shares: [fakeShare({ invites: guests, reach: 'private', privateAddress: '100.64.0.7' })] }));
    expect(screen.getByTestId('tab').title).toBe(`Claude\n${text} · Private network address: 100.64.0.7`);
    act(() => api.setView({ shares: [fakeShare({ state: 'paused' })] }));
    expect(screen.getAllByRole('img', { name: 'Sharing paused' })).toHaveLength(2);
    act(() => api.setView({ shares: [] }));
    expect(container.querySelector('.share-mark')).toBeNull();
    expect(screen.getByTestId('tab').title).toBe('Claude');
  });
});
