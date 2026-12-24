import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COLLAB_BAR_HEIGHT, CollabBar } from './CollabBar';
import { createFakeShareApi, fakeInvite, fakeShare } from './fakeShareApi';
import type { ShareStateView } from './shareApi';
import { ShareMark, useShareMarkText } from './ShareMark';
import { createShareStore } from './shareStore';
import { SHARE_STRINGS } from './strings';

const s = SHARE_STRINGS.ko;

async function setup(shares: ShareStateView[], opts: { cloudflared?: boolean } = {}) {
  const api = createFakeShareApi(shares, opts);
  const store = createShareStore(api);
  const onManage = vi.fn();
  const view = render(<CollabBar terminalId="t1" language="ko" onManage={onManage} store={store} />);
  await act(async () => {});
  const bar = () => view.container.querySelector<HTMLElement>('.share-bar');
  return { ...view, api, store, onManage, bar };
}
const guests = [fakeInvite('민수', { connected: true }), fakeInvite('지영'), fakeInvite('철수', { revoked: true })];

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('CollabBar', () => {
  it('is nothing without a share of this terminal', async () => {
    const { container, api } = await setup([fakeShare({ terminalId: 't2' })]);
    expect(container.innerHTML).toBe('');
    act(() => api.setShares([fakeShare()]));
    expect(container.innerHTML).not.toBe('');
  });

  it('counts guests, says where the address is, and has a fixed height', async () => {
    const { bar, api } = await setup([fakeShare({ invites: guests })]);
    expect(bar()!.textContent).toContain('공유 중 · 접속 1명 / 초대 2명');
    expect(bar()!.style.height).toBe(`${COLLAB_BAR_HEIGHT}px`);
    expect(screen.getByRole('status').textContent).toBe(s.barUp);
    act(() => api.setShares([fakeShare({ tunnel: 'off' })]));
    expect(screen.getByRole('status').textContent).toBe(s.barLocal);
  });

  it('paused: names the guests and starts again', async () => {
    const { bar, api } = await setup([fakeShare({ state: 'paused', tunnel: 'off', linkBase: null, invites: guests })]);
    const resume = vi.spyOn(api, 'resume');
    expect(bar()!.textContent).toContain('공유 일시 중지 · 민수, 지영');
    await act(async () => { fireEvent.click(screen.getByText(s.resume)); });
    expect(resume).toHaveBeenCalledWith({ shareId: 'share-t1', tunnel: true });
    expect(bar()!.dataset.state).toBe('live');
  });

  it('lost: offers to reconnect, and points to the dialog when cloudflared is missing', async () => {
    const { bar, onManage } = await setup([fakeShare({ state: 'lost', tunnel: 'lost' })], { cloudflared: false });
    expect(bar()!.textContent).toContain(s.stateLost);
    await act(async () => { fireEvent.click(screen.getByText(s.reconnect)); });
    expect(screen.getByRole('status').textContent).toBe(s.barMissing);
    fireEvent.click(screen.getByText(s.manage));
    expect(onManage).toHaveBeenCalledWith('t1');
  });

  it('ends the share only after a question', async () => {
    const { container, api } = await setup([fakeShare()]);
    const end = vi.spyOn(api, 'end');
    fireEvent.click(screen.getByText(s.end));
    expect(end).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText(s.end)); });
    expect(end).toHaveBeenCalledWith({ shareId: 'share-t1' });
    expect(container.innerHTML).toBe('');
  });

  it('shows what guests do for a moment, for its own terminal only', async () => {
    const { api } = await setup([fakeShare()]);
    vi.useFakeTimers();
    const said = () => screen.getByRole('status').textContent;
    act(() => api.notify({ kind: 'connected', terminalId: 't2', name: '철수' }));
    expect(said()).toBe(s.barUp);
    act(() => api.notify({ kind: 'connected', terminalId: 't1', name: '민수' }));
    expect(said()).toBe('민수 접속');
    act(() => api.notify({ kind: 'disconnected', terminalId: 't1', name: '민수' }));
    expect(said()).toBe('민수 연결 끊김');
    act(() => api.notify({ kind: 'replaced', terminalId: 't1', name: '민수' }));
    expect(said()).toContain('다른 곳에서 같은 초대로 접속해 기존 연결을 끊었습니다');
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(said()).toBe(s.barUp);
  });
});

describe('ShareMark', () => {
  function Tab({ store }: { store: ReturnType<typeof createShareStore> }) {
    const text = useShareMarkText('t1', 'en', store);
    return <div data-testid="tab" title={['Claude', text].filter(Boolean).join('\n')}><ShareMark terminalId="t1" language="en" ownTitle={false} store={store} /></div>;
  }

  it('follows the share, with its own title or inside that of the tab', async () => {
    const api = createFakeShareApi([fakeShare({ invites: guests })]);
    const store = createShareStore(api);
    const { container } = render(<><Tab store={store} /><ShareMark terminalId="t1" language="en" store={store} /></>);
    await act(async () => {});
    const text = 'Sharing · 1 connected / 2 invited';
    expect(screen.getByTestId('tab').title).toBe(`Claude\n${text}`);
    expect([...container.querySelectorAll('.share-mark')].map((m) => m.getAttribute('title'))).toEqual([null, text]);
    act(() => api.setShares([fakeShare({ state: 'paused' })]));
    expect(screen.getAllByRole('img', { name: 'Sharing paused' })).toHaveLength(2);
    act(() => api.setShares([]));
    expect(container.querySelector('.share-mark')).toBeNull();
    expect(screen.getByTestId('tab').title).toBe('Claude');
  });
});
