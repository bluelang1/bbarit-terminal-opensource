import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_VIEW, type SharedTab } from '../share/host/shareApi';
import type { ShareStore } from '../share/host/shareStore';
import { AGENT_GONE_EVENT, setAgentPresenceHost, type AgentPresence } from './agentPresence';
import { AUTO_APPROVE_DELAY_MS, type LiveAgentStatus } from './autoApprove';
import {
  allowAgain, autoApprove, autoApproveRefusal, dropAutoApproveTab, isOnlyMarked, noteAgentSession, noteAutoApproveStatus, noteForeignWork,
  noteRelayWork, setAutoApproveTerminals, setChatDrivenTabs, setRelayParents, setSecretaryJobTabs, startAutoApprove,
} from './autoApproveHost';
import { queueButtonInput } from './buttonInput';
import { markLeftover } from './inputBox';
import { lastHumanInputAt, pendingUnsentText, queueAutoInput, resetInputGate, setInputGateHost, writeHumanInput } from './inputGate';
import { noteAnswer } from './recentAnswer';

const T = 't1';
const DIALOG = '\n   ls\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n';
let screen = DIALOG;

let isClaude = true;

let presence: AgentPresence | undefined;
let live: LiveAgentStatus | undefined;
let written: string[];

const report = (state: LiveAgentStatus['state'], kind?: string) => {
  live = { state, kind };
  noteAutoApproveStatus({ terminalId: T, state, kind });
};

beforeEach(() => {
  vi.useFakeTimers();
  presence = 'running';
  live = { state: 'idle' };
  written = [];
  resetInputGate();
  setInputGateHost({
    getWriter: () => (data) => { written.push(data); },
    getAgentState: () => live?.state,
    isAgentRunning: () => true,
  });
  setAgentPresenceHost(() => presence);
  isClaude = true;
  screen = DIALOG;
  setAutoApproveTerminals({ live: () => live, readScreen: () => screen, isClaude: () => isClaude });
  setChatDrivenTabs([]);
});

afterEach(() => {
  autoApprove.setGlobal(false);
  setSecretaryJobTabs([]);
  setRelayParents(() => undefined);
  [T, 'other', 'mid', 'top'].forEach(dropAutoApproveTab);
  noteAutoApproveStatus({ terminalId: T, state: 'idle' });
  setAutoApproveTerminals(null);
  setAgentPresenceHost(() => undefined);
  resetInputGate();
  vi.useRealTimers();
});

describe('autoApproveRefusal', () => {
  const store = (share: Partial<SharedTab> | null, ready = true) => ({
    getSnapshot: () => ({ ...EMPTY_VIEW, ready, shares: share ? [{ terminalId: T, state: 'live', allowRequests: true, ...share } as SharedTab] : [] }),
  });

  it('is null for a reporting agent that only the user here can drive', () => {
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
  });

  it.each(['shell', 'left', 'unknown', undefined] as const)('wants an agent that reports (%s)', (p) => {
    presence = p;
    expect(autoApproveRefusal(T, store(null), true)).toBe('noReport');
  });

  it('wants that agent to be Claude Code', () => {
    isClaude = false;
    expect(autoApproveRefusal(T, store(null), true)).toBe('noReport');
  });

  it('refuses a share whose guests may send requests, running or paused, and only that one', () => {
    expect(autoApproveRefusal(T, store({}), true)).toBe('guests');
    expect(autoApproveRefusal(T, store({ state: 'paused' as SharedTab['state'] }), true)).toBe('guests');
    expect(autoApproveRefusal(T, store({ allowRequests: false }), true)).toBeNull();
    expect(autoApproveRefusal(T, store({ terminalId: 'other' }), true)).toBeNull();
  });

  it.each<[string, Partial<SharedTab> | null]>([['requests are off again', { allowRequests: false }], ['the share is gone', null]])(
    'goes on refusing when %s, as the agent still works on what a guest asked',
    (_name, after) => {
      let now = store({}).getSnapshot();
      const listeners = new Set<() => void>();
      const shares = { getSnapshot: () => now, subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } };
      const stop = startAutoApprove(shares as unknown as ShareStore, true);
      setChatDrivenTabs([]);
      now = store(after).getSnapshot();
      listeners.forEach((fn) => fn());
      expect(autoApproveRefusal(T, shares, true)).toBe('guests');
      expect(isOnlyMarked(T, shares)).toBe(true);
      window.dispatchEvent(new CustomEvent(AGENT_GONE_EVENT, { detail: { terminalId: T } }));
      noteAgentSession({ terminalId: T, sessionId: 'new', source: 'startup' });
      expect(autoApproveRefusal(T, shares, true)).toBeNull();
      stop();
    },
  );

  it('goes on refusing after a chat was linked to another tab, until the user allows it again', () => {
    setChatDrivenTabs(['other']);
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
    setChatDrivenTabs(['other', T]);
    expect(autoApproveRefusal(T, store(null), true)).toBe('chat');
    expect(isOnlyMarked(T, store(null))).toBe(false);
    // Nothing to allow while the chat can still type into it.
    allowAgain(T);
    setChatDrivenTabs(['other']);
    expect(autoApproveRefusal(T, store(null), true)).toBe('chat');
    expect(isOnlyMarked(T, store(null))).toBe(true);
    allowAgain(T);
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
  });

  it('refuses a tab while a job of the secretary waits for it, and for good once one was typed', () => {
    setSecretaryJobTabs(['other', T]);
    expect(autoApproveRefusal(T, store(null), true)).toBe('secretary');
    setSecretaryJobTabs(['other']);
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
    noteForeignWork(T, 'secretary');
    expect(autoApproveRefusal(T, store(null), true)).toBe('secretary');
  });

  it('refuses a tab below one that somebody else gives work', () => {
    const parents: Record<string, string> = { [T]: 'mid', mid: 'top', top: T };
    setRelayParents((id) => parents[id]);
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
    noteForeignWork('top', 'guests');
    expect(autoApproveRefusal(T, store(null), true)).toBe('relay');
    expect(isOnlyMarked(T, store(null))).toBe(false);
  });

  it('marks the tab that gets work from a marked one, and keeps the mark without the link', () => {
    noteRelayWork('mid', T);
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
    setSecretaryJobTabs(['top']);
    setRelayParents((id) => (id === 'mid' ? 'top' : undefined));
    noteRelayWork('mid', T);
    setSecretaryJobTabs([]);
    setRelayParents(() => undefined);
    expect(autoApproveRefusal(T, store(null), true)).toBe('relay');
  });

  it('refuses as long as the shares or the chats are not known', () => {
    expect(autoApproveRefusal(T, store(null, false), true)).toBe('starting');
    setChatDrivenTabs(null);
    expect(autoApproveRefusal(T, store(null), true)).toBe('starting');
  });
});

describe('with the input gate', () => {
  it('writes one Enter, and not as something the user typed', async () => {
    autoApprove.setGlobal(true);
    report('blocked', 'permission');
    await vi.advanceTimersByTimeAsync(AUTO_APPROVE_DELAY_MS + 10);
    expect(written).toEqual(['\r']);
    expect(lastHumanInputAt(T)).toBe(0);
  });

  /** The user sends a prompt, and its dialog opens 1.7 s later. */
  const promptThenDialog = async () => {
    autoApprove.setGlobal(true);
    writeHumanInput(T, '\r', () => {});
    await vi.advanceTimersByTimeAsync(1_700);
    report('blocked', 'permission');
  };

  it('answers a dialog soon after the prompt of the user once, 3 s after its Enter', async () => {
    await promptThenDialog();
    await vi.advanceTimersByTimeAsync(1_299);
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(['\r']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written).toEqual(['\r']);
  });

  it.each<[string, () => unknown]>([
    ['typed', () => writeHumanInput(T, 'a', () => {})],
    ['clicked in the program', () => noteAnswer(T)],
    ['pressed a button that writes', async () => { await queueButtonInput(T, 'x', { submit: false }); written.length = 0; }],
  ])('never answers a dialog in which the user %s, at any time before the press', async (_name, act) => {
    for (const after of [0, 100, 1_200]) {
      await promptThenDialog();
      const { left } = autoApprove.totals();
      await vi.advanceTimersByTimeAsync(after);
      await act();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(written).toEqual([]);
      expect(autoApprove.totals().left).toBe(left + 1);
      report('working');
    }
  });

  it('waits too after a click in the program, or a forced write, before the dialog', async () => {
    autoApprove.setGlobal(true);
    noteAnswer(T);
    await vi.advanceTimersByTimeAsync(2_000);
    report('blocked', 'permission');
    await vi.advanceTimersByTimeAsync(999);
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(['\r']);
  });

  it.each<[string, () => void]>([
    ['the dialog is gone', () => { screen = 'nothing'; }],
    ['it is a dialog for another command', () => { screen = DIALOG.replace('ls', 'rm a'); }],
    ['the switch is off', () => { autoApprove.setGlobal(false); }],
    ['the switch went off and on', () => { autoApprove.setGlobal(false); autoApprove.setGlobal(true); }],
    ['the tab got work from somebody else', () => { noteForeignWork(T, 'guests'); }],
    ['its output is replayed', () => { live = undefined; }],
    ['its output was replayed', () => { noteAutoApproveStatus({ terminalId: T, state: 'blocked', kind: 'permission', replaying: true }); }],
    ['the tab was closed', () => { dropAutoApproveTab(T); }],
    ['the agent asked something else meanwhile', () => { report('blocked', 'question'); report('blocked', 'permission'); }],
    ['it goes on working', () => { report('working'); }],
  ])('looks at everything again after the wait: %s', async (_name, change) => {
    await promptThenDialog();
    await vi.advanceTimersByTimeAsync(1_000);
    change();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written).toEqual([]);
  });

  it('leaves no timer behind when there is nothing to wait for any more', async () => {
    for (const end of [() => report('working'), () => autoApprove.setGlobal(false), () => dropAutoApproveTab(T)]) {
      await promptThenDialog();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(vi.getTimerCount()).toBe(1);
      end();
      expect(vi.getTimerCount()).toBe(0);
      report('working');
    }
  });

  it('leaves the Enter that the gate owes, which is pressed after the dialog', async () => {
    autoApprove.setGlobal(true);
    void queueAutoInput(T, 'run the tests', { source: 'ctl', origin: 'own' });
    await vi.advanceTimersByTimeAsync(100);
    expect(written).toEqual(['run the tests']);
    // The dialog opens between the text and its Enter.
    report('blocked', 'permission');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(written).toEqual(['run the tests', '\r']);
    expect(pendingUnsentText(T)).toBe('run the tests');
    report('working');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(written).toEqual(['run the tests', '\r', '\r']);
    expect(pendingUnsentText(T)).toBeNull();
  });

  /** A paste of `bbarit-ctl` still waits for its Enter when the dialog opens, so the press has to queue behind it. */
  const queuedPress = async () => {
    autoApprove.setGlobal(true);
    void queueAutoInput(T, 'run the tests', { source: 'ctl', origin: 'own', submitDelayMs: 2_000 });
    await vi.advanceTimersByTimeAsync(100);
    report('blocked', 'permission');
    await vi.advanceTimersByTimeAsync(AUTO_APPROVE_DELAY_MS + 500);
    expect(written).toEqual(['run the tests']);
  };

  it('answers after another write that was in front of it', async () => {
    await queuedPress();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(written).toEqual(['run the tests', '\r']);
  });

  it.each<[string, () => void]>([
    ['the switch went off and on', () => { autoApprove.setGlobal(false); autoApprove.setGlobal(true); }],
    ['the agent asked something else meanwhile', () => { report('blocked', 'question'); report('blocked', 'permission'); }],
    ['its output was replayed', () => { noteAutoApproveStatus({ terminalId: T, state: 'blocked', kind: 'permission', replaying: true }); }],
  ])('never answers when, while another write is in front of it, %s', async (_name, change) => {
    await queuedPress();
    change();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(written).toEqual(['run the tests']);
  });

  it('writes nothing, now or later, while text of a guest is left in the input box', async () => {
    autoApprove.setGlobal(true);
    markLeftover(T, 'guest', Date.now());
    const { left } = autoApprove.totals();
    report('blocked', 'permission');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(written).toEqual([]);
    expect(autoApprove.totals().left).toBe(left + 1);
  });
});
