import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareEn, shareKo } from '../../i18n/share';
import { getTranslation } from '../../i18n';
import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { PTY_REPLAYED_EVENT, reportAgentGone, setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import { COLLAB_BAR_HEIGHT } from './CollabBar';
import { createFakeShareApi, fakeInvite, fakeShare } from './fakeShareApi';
import type { ShareHostView } from './shareApi';
import { ShareHostRoot } from './ShareHostRoot';
import { markLeftover } from '../../terminal/inputBox';
import { DetachedInputBar, PoppedOutShareBar, SharedTerminalBar, ShareStatusItem, ShareTabMenuItems } from './shareMounts';
import { createShareStore } from './shareStore';
import { resetShareUi } from './shareUi';
import { SHARE_STRINGS } from './strings';
import { endShareOfClosedTab, QUIT_GRACE_MS } from './tabLifecycle';

const tauri = vi.hoisted(() => ({
  on: false,
  visible: true,
  minimized: false,
  asked: undefined as undefined | ((e: { payload: unknown }) => void),
  told: undefined as undefined | ((e: { payload: unknown }) => void),
  emitTo: vi.fn(async () => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => tauri.on, invoke: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/event', () => ({
  emitTo: tauri.emitTo,
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    if (name === 'share-ask-main') tauri.asked = fn; else tauri.told = fn;
    return () => {};
  }),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isVisible: async () => tauri.visible, isMinimized: async () => tauri.minimized,
    show: async () => {}, unminimize: async () => {}, setFocus: async () => {},
  }),
}));
vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));

const s = SHARE_STRINGS.ko;
const projects = [
  { terminals: [{ id: 't1', name: 'Claude', cliType: 'claude' }, { id: 't2', name: 'zsh' }] },
  { terminals: [{ id: 't3', name: 'Codex', cliType: 'codex' }] },
];
const guests = [fakeInvite('민수', { connected: true }), fakeInvite('지영')];
const guest = { terminalId: 't1', shareId: 'share-t1', inviteId: 'inv-민수', name: '민수' };

async function setup(view: Partial<ShareHostView> = {}, hostName = '') {
  const api = createFakeShareApi(view);
  const calls = {
    pause: vi.spyOn(api, 'pause'), end: vi.spyOn(api, 'end'), endForTerminal: vi.spyOn(api, 'endForTerminal'),
    setHostName: vi.spyOn(api, 'setHostName'), publish: vi.spyOn(api, 'publish'),
  };
  const store = createShareStore(api);
  const [toast, notify, onHostNameChange, onDone] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
  const ui = (tabs: typeof projects, name: string) => (
    <>
      <ShareHostRoot projects={tabs} language="ko" hostName={name} onHostNameChange={onHostNameChange} toast={toast} notify={notify} store={store} installer={{ run: async () => 'failed', openPage: () => {} }} />
      {['t1', 't2', 't3'].map((id) => (
        <div key={id} data-testid={`menu-${id}`}><ShareTabMenuItems terminalId={id} language="ko" onDone={onDone} store={store} /></div>
      ))}
      <div data-testid="slot"><SharedTerminalBar terminalId="t1" store={store} /></div>
      <ShareStatusItem language="ko" store={store} />
    </>
  );
  const rendered = render(ui(projects, hostName));
  await act(async () => {});
  return {
    api, store, calls, toast, notify, onDone,
    update: (tabs: typeof projects, name = hostName) => act(async () => { rendered.rerender(ui(tabs, name)); }),
  };
}

const presence = new Map<string, AgentPresence>();
const status = (terminalId: string, detail: Record<string, unknown>) => {
  presence.set(terminalId, detail.cleared ? 'shell' : 'running');
  window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId, state: 'idle', turn: 1, ...detail } }));
};
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const menu = (id: string) => screen.getByTestId(`menu-${id}`);

beforeEach(() => {
  Object.assign(tauri, { on: false, visible: true, minimized: false, asked: undefined });
  localStorage.setItem('bbarit-share-warning-seen', '1');
  presence.clear();
  setAgentPresenceHost((id) => presence.get(id) ?? 'running');
});
afterEach(() => { cleanup(); resetShareUi(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('tab menu', () => {
  it('offers sharing for agent tabs, never for a shell', async () => {
    const { onDone } = await setup();
    expect(menu('t1').textContent).toBe(s.menuShare);
    expect(menu('t3').textContent).toBe(s.menuShare);
    expect(menu('t2').textContent).toBe('');
    fireEvent.click(screen.getAllByText(s.menuShare)[0]);
    expect(onDone).toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain('Claude');
  });

  it('manages and ends the share of a shared tab, after a question', async () => {
    const { calls } = await setup({ shares: [fakeShare({ invites: guests })] });
    expect(menu('t1').textContent).toBe(s.menuManage + s.end);
    fireEvent.click(menu('t1').querySelector('[data-terminal-menu-action="share-end"]')!);
    expect(calls.end).not.toHaveBeenCalled();
    const question = screen.getByRole('alertdialog');
    await act(async () => { fireEvent.click(question.querySelector('.confirm-ok')!); });
    expect(calls.end).toHaveBeenCalledWith({ shareId: 'share-t1' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(menu('t1').textContent).toBe(s.menuShare);
  });
});

describe('bar and status bar', () => {
  it('takes a fixed row only while the tab is shared', async () => {
    const { api } = await setup();
    const slot = screen.getByTestId('slot');
    expect(slot.innerHTML).toBe('');
    act(() => api.setView({ shares: [fakeShare({ invites: guests })] }));
    expect((slot.firstElementChild as HTMLElement).style.height).toBe(`${COLLAB_BAR_HEIGHT}px`);
    act(() => api.setView({ shares: [] }));
    expect(slot.innerHTML).toBe('');
  });

  it('marks the terminal above it, and only while the bar is there', async () => {
    const { api, store } = await setup();
    render(['t1', 't3'].map((id) => (
      <div key={id}><div data-terminal-scope data-testid={`terminal-${id}`} /><SharedTerminalBar terminalId={id} store={store} /></div>
    )));
    const classes = () => ['t1', 't3'].map((id) => screen.getByTestId(`terminal-${id}`).className);
    expect(classes()).toEqual(['', '']);
    act(() => api.setView({ shares: [fakeShare({ invites: guests })] }));
    expect(classes()).toEqual(['has-share-bar', '']);
    act(() => api.setView({ shares: [] }));
    expect(classes()).toEqual(['', '']);
  });

  it('says below the notice of a popped-out tab that text is left in its box, until the host says that it is gone', () => {
    const { container } = render(<DetachedInputBar terminalId="t1" />);
    expect(container.childElementCount).toBe(0);
    act(() => markLeftover('t1', '민수', 0, false));
    expect(screen.getByRole('alert').textContent).toContain('민수');
    act(() => { fireEvent.click(screen.getByText(s.holdBoxEmpty)); });
    expect(container.childElementCount).toBe(0);
  });

  it('shows the status item while a share is live and opens its dialog', async () => {
    const { api } = await setup({ shares: [fakeShare({ invites: guests, state: 'paused' })] });
    const item = () => document.querySelector<HTMLButtonElement>('[data-share-status]');
    expect(item()).toBeNull();
    act(() => api.setView({ shares: [fakeShare({ invites: guests })] }));
    expect(item()!.textContent).toBe('탭 1개 공유 중 · 1명 보는 중');
    fireEvent.click(item()!);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('closes the dialog with its tab', async () => {
    const { update } = await setup();
    fireEvent.click(screen.getAllByText(s.menuShare)[0]);
    await update([projects[1]]);
    expect(screen.queryByRole('dialog')).toBeNull();
    await update(projects);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('when the agent quits', () => {
  const live = () => ({ shares: [fakeShare({ invites: guests })] });

  it('pauses after the agent took its status back, and says so', async () => {
    vi.useFakeTimers();
    const { calls, toast } = await setup(live());
    status('t1', { cleared: true });
    await pass(QUIT_GRACE_MS - 1);
    expect(calls.pause).not.toHaveBeenCalled();
    await pass(1);
    expect(calls.pause).toHaveBeenCalledExactlyOnceWith({ shareId: 'share-t1', agentQuit: true });
    expect(calls.endForTerminal).not.toHaveBeenCalled();
    expect(toast.mock.calls[0][0]).toMatchObject({ terminalId: 't1', text: s.quitText });
  });

  it('goes on when an agent starts again at once, and after replayed, stale and other reports', async () => {
    vi.useFakeTimers();
    const { calls } = await setup(live());
    status('t1', { cleared: true });
    status('t1', { cleared: true, reset: true });
    status('t1', { cleared: true, replaying: true });
    status('t1', { cleared: true, stale: true });
    status('t1', { state: 'done' });
    status('t3', { cleared: true });
    await pass(QUIT_GRACE_MS * 2);
    expect(calls.pause).not.toHaveBeenCalled();
  });

  it('pauses at once when the shell prompt is back or the process ended', async () => {
    const { calls, api } = await setup(live());
    await act(async () => { reportAgentGone('t3'); });
    expect(calls.pause).not.toHaveBeenCalled();
    await act(async () => { reportAgentGone('t1'); });
    expect(calls.pause).toHaveBeenCalledTimes(1);
    expect((await api.state()).shares[0]).toMatchObject({ state: 'paused', invites: [{ name: '민수' }, { name: '지영' }] });
    // Paused already.
    await act(async () => { reportAgentGone('t1'); });
    expect(calls.pause).toHaveBeenCalledTimes(1);
  });

  it('stops a first invite that still waits for its tunnel', async () => {
    const { calls } = await setup({ tunnel: 'starting' });
    await act(async () => { reportAgentGone('t1'); });
    expect(calls.endForTerminal).toHaveBeenCalledWith({ terminalId: 't1' });
  });

  it('does the same in the window of a popped-out terminal, and passes its status on', async () => {
    const api = createFakeShareApi(live());
    const [pause, publish] = [vi.spyOn(api, 'pause'), vi.spyOn(api, 'publish')];
    render(<PoppedOutShareBar terminalId="t1" tabName="Claude" cliType="claude" store={createShareStore(api)} />);
    await act(async () => {});
    await act(async () => { status('t1', { state: 'working' }); });
    expect(publish).toHaveBeenCalledWith({ terminalId: 't1', status: { state: 'working' } });
    fireEvent.click(screen.getByText(s.end));
    expect(tauri.emitTo).toHaveBeenCalledWith('main', 'share-ask-main', { terminalId: 't1', what: 'end' });
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { reportAgentGone('t1'); });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toBe('공유 일시 중지: Claude' + s.quitText);
  });

  it('a popped-out window pauses its share itself, says why in the bar and starts it again', async () => {
    const api = createFakeShareApi(live());
    const [pause, resume] = [vi.spyOn(api, 'pause'), vi.spyOn(api, 'resume')];
    render(<PoppedOutShareBar terminalId="t1" tabName="Claude" cliType="claude" store={createShareStore(api)} />);
    await act(async () => {});
    tauri.emitTo.mockClear();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: s.pause })); });
    expect(pause.mock.calls).toEqual([[{ shareId: 'share-t1' }]]);
    expect(document.querySelector('.share-bar-label strong')!.textContent).toBe(s.statePausedHost);
    // The host knows that already, and the main window has nothing to do with it.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(tauri.emitTo).not.toHaveBeenCalledWith('main', 'share-ask-main', expect.anything());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: s.resume })); });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: s.pause })).toBeTruthy();
  });

  it.each(['rejected', 'false'])('a popped-out window tries a failed status again, until it is closed (%s)', async (how) => {
    vi.useFakeTimers();
    const api = createFakeShareApi(live());
    const publish = vi.spyOn(api, 'publish');
    const fail = () => { if (how === 'false') publish.mockResolvedValueOnce(false); else publish.mockRejectedValueOnce('no'); };
    const { unmount } = render(<PoppedOutShareBar terminalId="t1" tabName="Claude" cliType="claude" store={createShareStore(api)} />);
    await pass(0);
    fail();
    await act(async () => { status('t1', { state: 'working' }); });
    await pass(4_999);
    expect(publish).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(publish.mock.calls).toEqual([1, 2].map(() => [{ terminalId: 't1', status: { state: 'working' } }]));
    await pass(20_000);
    expect(publish).toHaveBeenCalledTimes(2);
    fail();
    await act(async () => { status('t1', { state: 'done' }); });
    unmount();
    await pass(20_000);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it('a popped-out window tells its status when the share goes live, and not the replayed ones on the way', async () => {
    const api = createFakeShareApi({ shares: [fakeShare({ state: 'paused', invites: guests })] });
    const publish = vi.spyOn(api, 'publish');
    render(<PoppedOutShareBar terminalId="t1" tabName="Claude" cliType="claude" store={createShareStore(api)} />);
    await act(async () => {});
    setAgentPresenceHost(() => undefined);
    act(() => { status('t1', { state: 'done', replaying: true }); });
    act(() => { status('t1', { state: 'working', replaying: true }); });
    act(() => api.setView(live()));
    expect(publish).not.toHaveBeenCalled();
    setAgentPresenceHost(() => 'running');
    await act(async () => { window.dispatchEvent(new CustomEvent(PTY_REPLAYED_EVENT, { detail: { terminalId: 't1' } })); });
    expect(publish.mock.calls).toEqual([[{ terminalId: 't1', status: { state: 'working' } }]]);
    act(() => api.setView({ shares: [] }));
    await act(async () => { api.setView({ shares: [fakeShare({ shareId: 'share-new', invites: guests })] }); });
    expect(publish).toHaveBeenCalledTimes(2);
  });
});

describe('when a tab closes', () => {
  it('ends its share, and tries again after a failure', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { store, calls } = await setup({ shares: [fakeShare()] });
    calls.endForTerminal.mockRejectedValueOnce({ code: 'notReady' });
    endShareOfClosedTab('t1', store);
    await pass(5_000);
    expect(calls.endForTerminal).toHaveBeenCalledTimes(2);
    expect(store.shareForTerminal('t1')).toBeUndefined();
  });
});

describe('notices', () => {
  it('tells about guests and a broken tunnel, not about what the host did', async () => {
    const { api, toast } = await setup({ shares: [fakeShare({ invites: guests })] });
    act(() => {
      api.notify({ kind: 'connected', guest });
      api.notify({ kind: 'disconnected', guest, reason: 'revoked' });
      api.notify({ kind: 'disconnected', guest, reason: null });
      api.notify({ kind: 'tunnelLost' });
    });
    expect(toast.mock.calls.map(([t]) => t.title)).toEqual(['민수 접속', '민수 연결 끊김', s.stateLost]);
    expect(JSON.stringify(toast.mock.calls)).not.toMatch(/bbs_|token=/);
  });

  it('says that requests went off because the agent changed, once for each share, and not what the host did', async () => {
    const { api, toast } = await setup({ shares: [fakeShare({ invites: guests, allowRequests: true })] });
    await act(async () => { await api.allowRequests({ shareId: 'share-t1', on: false }); });
    expect(toast).not.toHaveBeenCalled();
    await act(async () => { await api.allowRequests({ shareId: 'share-t1', on: true }); });
    // The server finds out when a request is about to be typed, so there is always one.
    act(() => { api.request('share-t1', api.join('share-t1', '지영').id, '로그 보여줘'); });
    act(() => { api.agentChanged('share-t1'); api.agentChanged('gone'); });
    expect(toast.mock.calls).toEqual([[{
      id: 'share-requests-off:share-t1', terminalId: 't1', title: '타인 타이핑 허용 꺼짐: Claude', text: s.requestsOffChanged,
    }]]);
  });

  it('says once that "everyone" was switched back to personal invites, and nothing about what the host switched', async () => {
    const common = { createdAt: 1, max: 10, connected: 0, open: false };
    const { api, toast } = await setup({ shares: [fakeShare({ invites: guests, common, allowRequests: true, requestsFrom: 'all' })] });
    const shareId = 'share-t1';
    await act(async () => { await api.commonOpen({ shareId, open: true }); });
    await act(async () => { await api.allowChat({ shareId, on: false }); });
    const news = {
      id: 'share-requests-narrowed:share-t1', terminalId: 't1', title: '개인 초대 손님만 요청 가능: Claude', text: s.requestsNarrowed,
    };
    expect(toast.mock.calls).toEqual([[news]]);
    await act(async () => { await api.allowRequests({ shareId, on: false }); });
    await act(async () => { await api.allowRequests({ shareId, on: true, who: 'all' }); });
    await act(async () => { await api.allowRequests({ shareId, on: false }); });
    await act(async () => { await api.allowRequests({ shareId, on: true }); });
    expect(toast).toHaveBeenCalledTimes(1);
    await act(async () => { await api.allowRequests({ shareId, on: true, who: 'all' }); });
    await act(async () => { await api.commonOff({ shareId }); });
    expect(toast.mock.calls).toEqual([[news], [news]]);
  });

  it.each([['agentQuit', s.quitText],['agentUnknown', s.unknownText], ['addressGone', s.addressGoneText]] as const)(
    'says why sharing was paused, whatever this window knows itself: %s', async (reason, text) => {
      const { api, toast } = await setup({ shares: [fakeShare({ invites: guests })] });
      render(<PoppedOutShareBar terminalId="t1" tabName="Claude" cliType="claude" store={createShareStore(api)} />);
      await act(async () => {});
      presence.set('t1', reason === 'agentQuit' ? 'unknown' : 'shell');
      const { toShareNotice } = await import('./shareApi');
      // As it comes from the Rust side.
      const notice = toShareNotice({ kind: 'paused', reason, tab: { terminalId: 't1', shareId: 'share-t1', tabName: 'Claude' } });
      act(() => api.notify(notice!));
      expect(toast.mock.calls.map(([t]) => t.text)).toEqual([text]);
      expect(screen.getByRole('alert').textContent).toBe('공유 일시 중지: Claude' + text);
    },
  );

  it('notifies once when the window is hidden or minimised, not when it is covered', async () => {
    tauri.on = true;
    const { notify } = await setup({ shares: [fakeShare({ invites: guests })] });
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const change = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await change();
    expect(notify).not.toHaveBeenCalled();
    tauri.visible = false;
    await change();
    await change();
    expect(notify).toHaveBeenCalledTimes(1);
    hidden.mockRestore();
  });

  it('opens the question a popped-out window asks for', async () => {
    tauri.on = true;
    await setup({ shares: [fakeShare({ invites: guests })] });
    act(() => tauri.asked!({ payload: { terminalId: 't1', what: 'end' } }));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('knows from a popped-out window whether an agent runs there', async () => {
    tauri.on = true;
    render(<PoppedOutShareBar terminalId="t1" tabName="Claude" cliType="claude" store={createShareStore(createFakeShareApi())} />);
    expect(tauri.emitTo).toHaveBeenCalledWith('main', 'share-agent-presence', { terminalId: 't1', presence: 'running' });
    cleanup();
    // The main window does not have that terminal itself.
    setAgentPresenceHost(() => undefined);
    await setup();
    fireEvent.click(screen.getAllByText(s.menuShare)[0]);
    expect(screen.getByText(s.errorAgentUnknown)).toBeTruthy();
    act(() => tauri.told!({ payload: { terminalId: 't1', presence: 'shell' } }));
    expect(screen.getByText(s.errorAgentGone)).toBeTruthy();
    act(() => tauri.told!({ payload: { terminalId: 't1', presence: 'running' } }));
    expect(screen.queryByText(s.errorAgentGone)).toBeNull();
  });
});

describe('texts and name', () => {
  it('sends a name that is never empty', async () => {
    const { calls, update } = await setup({}, '  ');
    expect(calls.setHostName).toHaveBeenLastCalledWith({ name: '주인' });
    await update(projects, 'Sora');
    expect(calls.setHostName).toHaveBeenLastCalledWith({ name: 'Sora' });
  });

  it('has every text in Korean and English, and English for the other languages', () => {
    expect(Object.keys(shareKo).sort()).toEqual(Object.keys(shareEn).sort());
    expect(getTranslation('ko', 'share.host.menuShare')).toBe('이 탭 공유…');
    expect(getTranslation('ja', 'share.host.menuShare')).toBe('Share this tab…');
  });
});
