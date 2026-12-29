// Guests must never see a plain shell: what starts, and what is paused by itself.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_STATUS_EVENT, RESET_PLACEHOLDER_MS } from '../../terminal/agentAlert';
import { PTY_REPLAYED_EVENT, reportAgentGone, setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import { CollabBar } from './CollabBar';
import { createFakeShareApi, fakeInvite, fakeShare } from './fakeShareApi';
import type { SharedTab } from './shareApi';
import { SHARE_WARNING_SEEN_KEY, ShareDialog } from './ShareDialog';
import { createShareStore } from './shareStore';
import { SHARE_STRINGS } from './strings';
import { NO_REPORT_MS, QUIT_GRACE_MS, startAgentQuitPause } from './tabLifecycle';

const s = SHARE_STRINGS.ko;
let presence: AgentPresence | undefined;
let cleanups: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
  presence = 'running';
  setAgentPresenceHost(() => presence);
});
afterEach(() => {
  cleanup();
  cleanups.forEach((fn) => fn());
  cleanups = [];
  setAgentPresenceHost(() => undefined);
  vi.useRealTimers();
});

function host(shares: SharedTab[] = [], ready = true) {
  const api = createFakeShareApi({ shares, ready });
  const calls = { create: vi.spyOn(api, 'inviteCreate'), resume: vi.spyOn(api, 'resume'), pause: vi.spyOn(api, 'pause') };
  return { api, calls, store: createShareStore(api) };
}
const invite = { terminalId: 't1', tabName: 'Claude', cliType: 'claude', guestName: '민수', reach: 'local' as const };
const paused = () => fakeShare({ state: 'paused', reach: 'local', invites: [fakeInvite('민수')] });
const live = () => fakeShare({ reach: 'local', invites: [fakeInvite('민수')] });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const says = (name: string, detail: Record<string, unknown> = {}) =>
  act(async () => { window.dispatchEvent(new CustomEvent(name, { detail: { terminalId: 't1', ...detail } })); });

describe('starting', () => {
  it.each([['shell', 'agentGone'], ['unknown', 'agentUnknown'], [undefined, 'agentUnknown']] as const)(
    'is refused with an answer of %s, for an invite and for starting again', async (now, code) => {
      const { store, calls } = host([paused()]);
      cleanups.push(store.subscribe(() => {}));
      await pass(0);
      presence = now;
      await expect(store.api.inviteCreate(invite)).rejects.toMatchObject({ code });
      await expect(store.api.resume({ shareId: 'share-t1', tabName: 'Claude', cliType: 'claude', reach: 'local' as const })).rejects.toMatchObject({ code });
      expect(calls.create).not.toHaveBeenCalled();
      expect(calls.resume).not.toHaveBeenCalled();
    },
  );

  it('the dialog says why and lets go when the agent is there', async () => {
    presence = 'shell';
    const { store, calls } = host([paused()]);
    render(<ShareDialog terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" onHostNameChange={() => {}} onClose={() => {}} store={store} />);
    await pass(0);
    const resume = () => screen.getByRole<HTMLButtonElement>('button', { name: s.resume });
    expect(screen.getByText(s.errorAgentGone)).toBeTruthy();
    expect(resume().disabled).toBe(true);
    presence = 'unknown';
    await says(AGENT_STATUS_EVENT, { state: 'idle', cleared: true, reset: true });
    expect(screen.getByText(s.errorAgentUnknown).textContent).toContain('2.1.295');
    // One that does not report will not after a message either.
    expect(SHARE_STRINGS.en.errorAgentUnknown).toMatch(/start it again/);
    expect(SHARE_STRINGS.en.errorAgentUnknown).not.toMatch(/message/);
    expect(SHARE_STRINGS.ko.errorAgentUnknown).toMatch(/다시 시작/);
    expect(SHARE_STRINGS.ko.errorAgentUnknown).not.toMatch(/메시지/);
    expect(resume().disabled).toBe(true);
    presence = 'running';
    await says(AGENT_STATUS_EVENT, { state: 'idle' });
    expect(screen.queryByText(s.errorAgentUnknown)).toBeNull();
    await act(async () => { fireEvent.click(resume()); });
    expect(calls.resume).toHaveBeenCalledTimes(1);
  });

  it('a live share takes another invite without a report, and the Rust side can still refuse', async () => {
    presence = 'unknown';
    const { store, calls } = host([live()]);
    render(<ShareDialog terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" onHostNameChange={() => {}} onClose={() => {}} store={store} />);
    await pass(0);
    expect(screen.queryByText(s.errorAgentUnknown)).toBeNull();
    const add = async (name: string) => {
      fireEvent.change(screen.getByPlaceholderText(s.guestName), { target: { value: name } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: s.inviteCreate })); });
    };
    await add('지영');
    expect(calls.create).toHaveBeenCalledTimes(1);
    expect(screen.getByText('지영')).toBeTruthy();
    calls.create.mockRejectedValueOnce({ code: 'noAgent', message: 'no agent runs in this tab' });
    await add('수아');
    expect(screen.getByRole('alert').textContent).toContain(s.errorAgentGone);
  });

  it('without a report, another invite is only for the share that is live now', async () => {
    const { store, calls } = host([live()]);
    cleanups.push(store.subscribe(() => {}));
    await pass(0);
    await store.api.inviteCreate(invite);
    expect(calls.create).toHaveBeenLastCalledWith(invite);
    presence = 'unknown';
    await store.api.inviteCreate(invite);
    expect(calls.create).toHaveBeenLastCalledWith({ ...invite, shareId: 'share-t1' });
  });

  it('the bar says why, too', async () => {
    presence = 'shell';
    const { store, calls } = host([paused()]);
    render(<CollabBar terminalId="t1" tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} />);
    await pass(0);
    await act(async () => { fireEvent.click(screen.getByText(s.resume)); });
    expect(screen.getByRole('status').textContent).toBe(s.errorAgentGone);
    expect(calls.resume).not.toHaveBeenCalled();
  });
});

it.each([
  // Paused on this computer only, so the link stays.
  ['agentQuit', s.statePausedQuit, `${s.pausedQuitText} ${s.pausedSameLink}`],
  ['agentUnknown', s.statePausedUnknown, `${s.pausedUnknownText} ${s.pausedSameLink}`],
  ['restart', s.statePaused, `${s.pausedRestartText} ${s.pausedSameLink}`],
  ['host', '공유 일시 중지: 직접 멈춤', `${s.pausedHostText} ${s.pausedSameLink}`],
  ['addressGone', '공유 일시 중지: 이 컴퓨터에 100.64.0.7 주소가 더는 없음', `${s.pausedAddressText.replace('{address}', '100.64.0.7')} ${s.pausedSameLink}`],
  [null, s.statePaused, `${s.pausedText} ${s.pausedSameLink}`],
])('says why sharing is paused: %s', async (pausedBy, bar, dialog) => {
  const { toHostView } = await import('./shareApi');
  // As it comes from the Rust side.
  const way = pausedBy === 'addressGone' ? { reach: 'private', privateAddress: '100.64.0.7' } : {};
  const { store } = host(toHostView({ shares: [{ ...paused(), ...way, pausedBy }] }).shares);
  render(<CollabBar terminalId="t1" tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} />);
  render(<ShareDialog terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" onHostNameChange={() => {}} onClose={() => {}} store={store} />);
  await pass(0);
  expect(document.querySelector('.share-bar-label strong')!.textContent).toBe(bar);
  expect(screen.getByText(dialog)).toBeTruthy();
});

describe('pausing', () => {
  async function watching(shares: SharedTab[] = []) {
    const h = host(shares);
    cleanups.push(startAgentQuitPause(h.store));
    await pass(0);
    return h;
  }

  it('by the host is undone by nothing but the host', async () => {
    const { api, store, calls } = await watching([live()]);
    render(<CollabBar terminalId="t1" tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} />);
    await pass(0);
    await act(async () => { fireEvent.click(screen.getByText(s.pause)); });
    // The agent goes on working, and one quits and comes back.
    await says(AGENT_STATUS_EVENT, { state: 'working' });
    presence = 'shell';
    await act(async () => { reportAgentGone('t1'); });
    presence = 'running';
    await says(AGENT_STATUS_EVENT, { state: 'idle' });
    // The terminal goes to a window of its own and comes back with its saved output.
    presence = undefined;
    await says(AGENT_STATUS_EVENT, { state: 'working', replaying: true });
    presence = 'running';
    await says(PTY_REPLAYED_EVENT);
    // The Rust side tells its state again, for another tab for example.
    act(() => api.setView({}));
    await pass(NO_REPORT_MS + RESET_PLACEHOLDER_MS + QUIT_GRACE_MS);
    expect(calls.resume).not.toHaveBeenCalled();
    expect(calls.pause.mock.calls).toEqual([[{ shareId: 'share-t1' }]]);
    expect(store.shareForTerminal('t1')).toMatchObject({ state: 'paused', pausedBy: 'host', invites: [{ name: '민수' }] });
    await act(async () => { fireEvent.click(screen.getByText(s.resume)); });
    expect(store.shareForTerminal('t1')!.state).toBe('live');
  });

  it('a share that went live without a report, after a moment', async () => {
    const { api, calls } = await watching();
    presence = 'unknown';
    act(() => api.setView({ shares: [live()] }));
    // Guests coming and going do not start it over.
    await pass(NO_REPORT_MS - 1);
    act(() => api.setView({ shares: [live()] }));
    expect(calls.pause).not.toHaveBeenCalled();
    await pass(1);
    // Nobody saw an agent quit.
    expect(calls.pause).toHaveBeenCalledExactlyOnceWith({ shareId: 'share-t1', agentUnknown: true });
  });

  it.each([['that just went live', false], ['that was live before this window looked', true]])(
    'after a moment, a share %s in a tab where some command follows the prompt', async (_, before) => {
      presence = 'left';
      const { api, calls } = await watching(before ? [live()] : []);
      if (!before) act(() => api.setView({ shares: [live()] }));
      await pass(NO_REPORT_MS - 1);
      expect(calls.pause).not.toHaveBeenCalled();
      await pass(1);
      expect(calls.pause).toHaveBeenCalledTimes(1);
    },
  );

  it('one whose saved output ends with a command after the prompt', async () => {
    presence = undefined;
    const { calls } = await watching([live()]);
    presence = 'left';
    await says(PTY_REPLAYED_EVENT);
    expect(calls.pause).toHaveBeenCalledTimes(1);
  });

  it('again when that failed, but not when an agent is there by then', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => log.mockRestore());
    const { calls } = await watching([live()]);
    presence = 'shell';
    calls.pause.mockRejectedValueOnce({ code: 'notReady', message: '' }).mockRejectedValueOnce({ code: 'notReady', message: '' });
    await act(async () => { reportAgentGone('t1'); });
    expect(calls.pause).toHaveBeenCalledTimes(1);
    await pass(5_000);
    expect(calls.pause).toHaveBeenCalledTimes(2);
    presence = 'running';
    await says(AGENT_STATUS_EVENT, { state: 'working' });
    await pass(20_000);
    expect(calls.pause).toHaveBeenCalledTimes(2);
    presence = 'shell';
    await act(async () => { reportAgentGone('t1'); });
    expect(calls.pause).toHaveBeenCalledTimes(3);
    await pass(20_000);
    expect(calls.pause).toHaveBeenCalledTimes(3);
  });

  it('not when the report comes in time', async () => {
    const { api, calls } = await watching();
    presence = 'unknown';
    act(() => api.setView({ shares: [live()] }));
    presence = 'running';
    await says(AGENT_STATUS_EVENT, { state: 'working' });
    await pass(NO_REPORT_MS * 2);
    expect(calls.pause).not.toHaveBeenCalled();
  });

  it('at once when the agent quit while the share was starting', async () => {
    const { api, calls } = await watching();
    presence = 'shell';
    act(() => api.setView({ shares: [live()] }));
    expect(calls.pause).toHaveBeenCalledExactlyOnceWith({ shareId: 'share-t1', agentQuit: true });
  });

  it('not a share that was live before this window looked, when its report is not in the saved output', async () => {
    presence = undefined;
    const { calls } = await watching([live()]);
    // The terminal is attached again: old reports arrive, then the replay ends.
    await says(AGENT_STATUS_EVENT, { state: 'idle', cleared: true, replaying: true });
    presence = 'unknown';
    await says(PTY_REPLAYED_EVENT);
    await pass(RESET_PLACEHOLDER_MS * 2);
    expect(calls.pause).not.toHaveBeenCalled();
  });

  it('but that one too when the saved output ends at a prompt', async () => {
    presence = undefined;
    const { calls } = await watching([live()]);
    presence = 'shell';
    await says(PTY_REPLAYED_EVENT);
    expect(calls.pause).toHaveBeenCalledTimes(1);
  });

  it('not when the tab only moved to a window of its own', async () => {
    const { calls } = await watching([live()]);
    presence = undefined;
    await says(AGENT_STATUS_EVENT, { state: 'idle', cleared: true });
    await pass(QUIT_GRACE_MS * 2);
    expect(calls.pause).not.toHaveBeenCalled();
  });

  it('when a program asked for support and then never reports', async () => {
    const { calls } = await watching([live()]);
    presence = 'unknown';
    await says(AGENT_STATUS_EVENT, { state: 'idle', cleared: true, reset: true });
    await pass(RESET_PLACEHOLDER_MS - 1);
    expect(calls.pause).not.toHaveBeenCalled();
    await pass(1);
    expect(calls.pause).toHaveBeenCalledTimes(1);
  });

  it('not for a status that the app itself dropped as too old', async () => {
    const { api, calls } = await watching([live()]);
    presence = 'unknown';
    await says(AGENT_STATUS_EVENT, { state: 'idle', cleared: true, stale: true });
    act(() => api.setView({ shares: [live()] }));
    await pass(RESET_PLACEHOLDER_MS * 2);
    expect(calls.pause).not.toHaveBeenCalled();
    await act(async () => { reportAgentGone('t1'); });
    expect(calls.pause).toHaveBeenCalledTimes(1);
  });
});
