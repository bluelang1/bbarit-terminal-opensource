import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { CollabBar } from './CollabBar';
import { createFakeShareApi, fakeInvite, fakeParticipant, fakeShare } from './fakeShareApi';
import { CALL_RECENT_MS } from './guestCalls';
import { tauriShareApi } from './shareApi';
import { ShareHostRoot } from './ShareHostRoot';
import { ShareMark, useShareRowTitle } from './ShareMark';
import { createShareStore } from './shareStore';
import { resetShareUi } from './shareUi';
import { SHARE_STRINGS } from './strings';

const tauri = vi.hoisted(() => ({
  on: false,
  invoke: vi.fn(async () => null),
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  show: vi.fn(),
  unminimize: vi.fn(),
  setFocus: vi.fn(),
  /** Of each window: whether it has the focus. */
  windows: [] as boolean[],
}));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<object>(), isTauri: () => tauri.on, invoke: tauri.invoke,
}));
vi.mock('@tauri-apps/api/event', async (original) => ({
  ...await original<object>(),
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    tauri.handlers.set(name, fn);
    return () => { tauri.handlers.delete(name); };
  },
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => tauri,
  getAllWindows: async () => tauri.windows.map((focused) => ({ isFocused: async () => focused })),
}));
vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));

const s = SHARE_STRINGS.ko;
const S = 'share-t1';
const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const projects = [{ terminals: [{ id: 't1', name: 'Claude', cliType: 'claude' }] }];
setAgentPresenceHost(() => 'running');

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); resetShareUi(); tauri.on = false; tauri.windows = []; vi.useRealTimers(); vi.restoreAllMocks(); });

async function setup({ focused = true } = {}) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
  const share = fakeShare({ invites: [fakeInvite('민수', { connected: true })], participants: [minsu, jiyoung], question: 1 });
  const api = createFakeShareApi({ shares: [share] });
  const store = createShareStore(api);
  const [toast, dismissToast, notify] = [vi.fn(), vi.fn(), vi.fn()];
  render(
    <div className="terminal-app">
      <ShareHostRoot
        projects={projects} language="ko" hostName="" onHostNameChange={() => {}} store={store}
        toast={toast} dismissToast={dismissToast} notify={notify}
        installer={{ run: async () => 'failed', openPage: () => {} }}
      />
      <CollabBar terminalId="t1" tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} />
    </div>,
  );
  await act(async () => {});
  const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  return {
    api, toast, dismissToast, notify, later,
    call: async (id: string) => { act(() => { api.nudge(S, id); }); await later(0); },
    asks: async (question?: number) => { act(() => { api.asks(S, question); }); await later(0); },
    title: () => toast.mock.lastCall![0].title,
  };
}

describe('a guest who calls the host', () => {
  it('makes one notice that leads to the tab, and says when the name is self-chosen', async () => {
    const { call, asks, toast, notify, title } = await setup();
    await call(minsu.id);
    expect(toast).toHaveBeenCalledExactlyOnceWith({ id: `share-nudge:${S}`, terminalId: 't1', title: '민수 님이 답을 기다리고 있어요', text: 'Claude' });
    expect(notify).not.toHaveBeenCalled();
    await asks(2);
    await call(jiyoung.id);
    expect(title()).toBe(`지영 (${s.chosenName}) 님이 답을 기다리고 있어요`);
  });

  it('collapses the calls about one question, however long it stays open, and starts anew with the next', async () => {
    const { call, asks, later, toast, title } = await setup();
    await call(minsu.id);
    await call(jiyoung.id);
    expect(title()).toBe(`민수, 지영 (${s.chosenName}) 님이 답을 기다리고 있어요 · 2번 불렀어요`);
    await later(CALL_RECENT_MS * 2);
    await call(minsu.id);
    expect(title()).toContain('3번');
    expect(new Set(toast.mock.calls.map(([{ id }]) => id)).size).toBe(1);
    // Answered, and asked again at once: nothing but the number says so.
    await asks(2);
    await call(minsu.id);
    expect(title()).toBe('민수 님이 답을 기다리고 있어요');
  });

  it('takes the notice away once the question is answered, and shows none that comes too late', async () => {
    const { call, asks, toast, dismissToast } = await setup();
    await call(minsu.id);
    expect(dismissToast).not.toHaveBeenCalled();
    await asks();
    expect(dismissToast).toHaveBeenCalledExactlyOnceWith(`share-nudge:${S}`);
    await call(minsu.id);
    expect(toast).toHaveBeenCalledOnce();
  });

  it('tells the system in fixed words, without a name, and never brings the window forward', async () => {
    const { call, toast, notify } = await setup({ focused: false });
    await call(jiyoung.id);
    await call(jiyoung.id);
    expect(toast).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls).toEqual([
      ['손님이 답을 기다리고 있어요', 'Claude'],
      ['손님이 답을 기다리고 있어요 · 2번 불렀어요', 'Claude'],
    ]);
    for (const fn of [tauri.show, tauri.unminimize, tauri.setFocus]) expect(fn).not.toHaveBeenCalled();
  });

  it('does not tell the system while another window of the app has the focus', async () => {
    const { call, toast, notify } = await setup({ focused: false });
    tauri.on = true;
    tauri.windows = [false, true];
    await call(minsu.id);
    expect(toast).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
    tauri.windows = [false, false];
    await call(minsu.id);
    expect(notify).toHaveBeenCalledOnce();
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

  it('is marked in the list of participants for a minute, or until the question is answered', async () => {
    const { call, asks, later } = await setup();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /▾/ })); });
    const mark = () => screen.queryByText(s.calledNow);
    expect(mark()).toBeNull();
    await call(jiyoung.id);
    expect(mark()!.closest('li')!.textContent).toContain('지영');
    await later(CALL_RECENT_MS);
    expect(mark()).toBeNull();
    await call(jiyoung.id);
    expect(mark()).toBeTruthy();
    await asks(2);
    expect(mark()).toBeNull();
  });
});

describe('where the host sees a call for as long as the question is open', () => {
  function Tabs({ store }: { store: ReturnType<typeof createShareStore> }) {
    const title = useShareRowTitle('ko', store);
    return (
      <>
        {['t1', 't2'].map((id) => (
          <div key={id} data-testid={id} title={title(id, id)}>
            <ShareMark terminalId={id} language="ko" ownTitle={false} store={store} />
            <CollabBar terminalId={id} tabName={id} cliType="claude" language="ko" onManage={() => {}} store={store} />
          </div>
        ))}
      </>
    );
  }
  /** Two shared tabs. Guests call in the first one. */
  async function twoTabs(people = [minsu, jiyoung]) {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const api = createFakeShareApi({ shares: [
      fakeShare({ participants: people, question: 1 }),
      fakeShare({ terminalId: 't2', shareId: 'share-t2', participants: [minsu], question: 1 }),
    ] });
    const store = createShareStore(api);
    render(
      <div className="terminal-app">
        <ShareHostRoot
          projects={projects} language="ko" hostName="" onHostNameChange={() => {}} store={store}
          toast={() => {}} notify={() => {}} installer={{ run: async () => 'failed', openPage: () => {} }}
        />
        <Tabs store={store} />
      </div>,
    );
    await act(async () => {});
    const look = (id: string) => {
      const tab = screen.getByTestId(id);
      const mark = tab.querySelector<HTMLElement>('.share-mark')!;
      const line = tab.querySelector('.share-bar-called')!;
      return {
        line: line.textContent,
        role: line.getAttribute('role'),
        tinted: 'called' in tab.querySelector<HTMLElement>('.share-bar')!.dataset,
        flash: !!tab.querySelector('.share-bar-flash'),
        dot: !!tab.querySelector('.share-guest-row button .share-guest-called'),
        mark: 'called' in mark.dataset,
        markText: mark.getAttribute('aria-label')!.split('\n').slice(1),
        rowTitle: tab.title.split('\n').slice(2),
      };
    };
    return {
      look,
      call: async (id: string) => { await act(async () => { api.nudge(S, id); }); },
      asks: async (question?: number) => { await act(async () => { api.asks(S, question); }); },
    };
  }
  const quiet = { line: '', role: null, tinted: false, flash: false, dot: false, mark: false, markText: [], rowTitle: [] };
  const shows = (text: string) => ({ line: text, role: 'status', tinted: true, flash: true, dot: true, mark: true, markText: [text], rowTitle: [text] });

  it('says who waits in the bar, on the button of the list and on the mark of that tab, and in no other', async () => {
    const { look, call, asks } = await twoTabs();
    expect(look('t1')).toEqual(quiet);
    await call(minsu.id);
    expect(look('t1')).toEqual(shows('민수 님이 답을 기다리고 있어요'));
    await call(jiyoung.id);
    expect(look('t1')).toEqual(shows(`민수, 지영 (${s.chosenName}) 님이 답을 기다리고 있어요 · 2번 불렀어요`));
    expect(look('t2')).toEqual(quiet);
    await asks(2);
    expect(look('t1')).toEqual(quiet);
    await call(minsu.id);
    expect(look('t1')).toEqual(shows('민수 님이 답을 기다리고 있어요'));
    await asks();
    expect(look('t1')).toEqual(quiet);
  });

  it('stays longer than the notice and the mark in the list do', async () => {
    const { look, call } = await twoTabs();
    await call(minsu.id);
    await act(async () => { await vi.advanceTimersByTimeAsync(CALL_RECENT_MS * 10); });
    expect(look('t1')).toEqual(shows('민수 님이 답을 기다리고 있어요'));
  });

  it('names the last three, and shows a name as plain text', async () => {
    const people = ['가', '나', '다', '<b>라</b>'].map((name) => fakeParticipant(name));
    const { look, call } = await twoTabs(people);
    for (const { id } of people) await call(id);
    expect(look('t1')).toEqual(shows('… 나, 다, <b>라</b> 님이 답을 기다리고 있어요 · 4번 불렀어요'));
  });
});

describe('what the Rust side is told and tells', () => {
  it('reads a call, and drops what is none', async () => {
    tauri.on = true;
    const heard = vi.fn();
    await tauriShareApi.onNudge(heard);
    const tell = (payload: unknown) => tauri.handlers.get('share-nudge')!({ payload });
    // As src-tauri/src/share/nudge.rs (Nudge) writes it; see host_talk_tests.rs.
    const call = { shareId: 's1', terminalId: 't1', question: 1, author: { id: 'p2', name: '지영', invite: 'common' } };
    for (const odd of [null, {}, { ...call, author: null }, { ...call, author: { name: 'x' } }, { ...call, shareId: 5 }, { ...call, question: null }]) tell(odd);
    expect(heard).not.toHaveBeenCalled();
    tell({ ...call, more: 1 });
    expect(heard).toHaveBeenCalledExactlyOnceWith(call);
  });

  it('switches calls off by the name and the arguments of the command', async () => {
    await tauriShareApi.allowNudge({ shareId: 's1', on: false });
    expect(tauri.invoke).toHaveBeenLastCalledWith('share_allow_nudge', { shareId: 's1', on: false });
  });
});
