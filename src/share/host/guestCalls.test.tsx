import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { CollabBar } from './CollabBar';
import { createFakeShareApi, fakeInvite, fakeParticipant, fakeShare } from './fakeShareApi';
import { CALL_RECENT_MS } from './guestCalls';
import { ShareHostRoot } from './ShareHostRoot';
import { createShareStore } from './shareStore';
import { resetShareUi } from './shareUi';
import { SHARE_STRINGS } from './strings';

const windowCalls = vi.hoisted(() => ({ show: vi.fn(), unminimize: vi.fn(), setFocus: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => windowCalls }));
vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));

const s = SHARE_STRINGS.ko;
const S = 'share-t1';
const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const projects = [{ terminals: [{ id: 't1', name: 'Claude', cliType: 'claude' }] }];
setAgentPresenceHost(() => 'running');

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); resetShareUi(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function setup({ focused = true } = {}) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
  const api = createFakeShareApi({ shares: [fakeShare({ invites: [fakeInvite('민수', { connected: true })], participants: [minsu, jiyoung] })] });
  const store = createShareStore(api);
  const [toast, notify] = [vi.fn(), vi.fn()];
  render(
    <div className="terminal-app">
      <ShareHostRoot
        projects={projects} language="ko" hostName="" onHostNameChange={() => {}} toast={toast} notify={notify} store={store}
        installer={{ run: async () => 'failed', openPage: () => {} }}
      />
      <CollabBar terminalId="t1" tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} />
    </div>,
  );
  await act(async () => {});
  return {
    api, toast, notify,
    call: (id: string) => act(async () => { api.nudge(S, id); }),
    agent: (state: string) => act(async () => { window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state } })); }),
    titles: () => toast.mock.calls.map(([toastArgs]) => toastArgs.title),
  };
}

describe('a guest who calls the host', () => {
  it('makes one notice that leads to the tab, and says when the name is self-chosen', async () => {
    const { call, toast, notify } = await setup();
    await call(minsu.id);
    expect(toast).toHaveBeenCalledExactlyOnceWith({ id: `share-nudge:${S}`, terminalId: 't1', title: '민수 님이 답을 기다리고 있어요', text: 'Claude' });
    expect(notify).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(CALL_RECENT_MS); });
    await call(jiyoung.id);
    expect(toast.mock.lastCall![0].title).toBe(`지영 (${s.chosenName}) 님이 답을 기다리고 있어요`);
  });

  it('collapses several calls into the same notice, with a count that starts anew with the next question', async () => {
    const { call, agent, toast, titles } = await setup();
    await call(minsu.id);
    await call(jiyoung.id);
    await call(minsu.id);
    expect(titles().slice(1)).toEqual([2, 3].map((n) => `민수, 지영 (${s.chosenName}) 님이 답을 기다리고 있어요 · ${n}번 불렀어요`));
    expect(new Set(toast.mock.calls.map(([{ id }]) => id)).size).toBe(1);
    await agent('blocked');
    await call(minsu.id);
    expect(titles().at(-1)).toContain('4번');
    await agent('working');
    await call(minsu.id);
    expect(titles().at(-1)).toBe('민수 님이 답을 기다리고 있어요');
  });

  it('also tells the system while the window is not in front, and never brings it there', async () => {
    const { call, toast, notify } = await setup({ focused: false });
    await call(minsu.id);
    expect(toast).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledExactlyOnceWith('민수 님이 답을 기다리고 있어요', 'Claude');
    for (const fn of Object.values(windowCalls)) expect(fn).not.toHaveBeenCalled();
  });

  it('can be switched off for the share', async () => {
    const { api } = await setup();
    const allowNudge = vi.spyOn(api, 'allowNudge');
    const box = () => screen.getByRole<HTMLInputElement>('checkbox', { name: s.allowNudge });
    expect(box().checked).toBe(true);
    await act(async () => { fireEvent.click(box()); });
    expect(allowNudge).toHaveBeenCalledExactlyOnceWith({ shareId: S, on: false });
    expect(box().checked).toBe(false);
  });

  it('is marked in the list of participants for a minute', async () => {
    const { call } = await setup();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /▾/ })); });
    expect(screen.queryByText(s.calledNow)).toBeNull();
    await call(jiyoung.id);
    expect(screen.getByText(s.calledNow).closest('li')!.textContent).toContain('지영');
    await act(async () => { vi.advanceTimersByTime(CALL_RECENT_MS); });
    expect(screen.queryByText(s.calledNow)).toBeNull();
  });
});
