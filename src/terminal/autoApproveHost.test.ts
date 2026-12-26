import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_VIEW, type SharedTab } from '../share/host/shareApi';
import { setAgentPresenceHost, type AgentPresence } from './agentPresence';
import { AUTO_APPROVE_DELAY_MS, type LiveAgentStatus } from './autoApprove';
import {
  autoApprove, autoApproveRefusal, noteAutoApproveStatus, noteSecretaryTyped, setAutoApproveTerminals, setChatDrivenTabs, setSecretaryJobTabs,
} from './autoApproveHost';
import { markLeftover } from './inputBox';
import { lastHumanInputAt, pendingUnsentText, queueAutoInput, resetInputGate, setInputGateHost, writeHumanInput } from './inputGate';

const T = 't1';
const DIALOG = ' Do you want to proceed?\n ❯ 1. Yes\n   2. No\n';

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
  setAutoApproveTerminals({ live: () => live, readScreen: () => DIALOG });
  setChatDrivenTabs([]);
});

afterEach(() => {
  autoApprove.setGlobal(false);
  autoApprove.dropTab(T);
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

  it('refuses a live share whose guests may send requests, and only that one', () => {
    expect(autoApproveRefusal(T, store({}), true)).toBe('guests');
    expect(autoApproveRefusal(T, store({ allowRequests: false }), true)).toBeNull();
    expect(autoApproveRefusal(T, store({ state: 'paused' as SharedTab['state'] }), true)).toBeNull();
    expect(autoApproveRefusal(T, store({ terminalId: 'other' }), true)).toBeNull();
  });

  it('refuses a tab that a linked chat may command', () => {
    setChatDrivenTabs(['other']);
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
    setChatDrivenTabs(['other', T]);
    expect(autoApproveRefusal(T, store(null), true)).toBe('chat');
  });

  it('refuses a tab that has a job of the secretary', () => {
    setSecretaryJobTabs(['other', T]);
    expect(autoApproveRefusal(T, store(null), true)).toBe('secretary');
    setSecretaryJobTabs(['other']);
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
  });

  it('refuses a tab from the moment the secretary types into it, and tells the switches', async () => {
    const heard = vi.fn();
    const stop = autoApprove.subscribe(heard);
    noteSecretaryTyped('typed');
    expect(autoApproveRefusal('typed', store(null), true)).toBe('secretary');
    expect(autoApproveRefusal(T, store(null), true)).toBeNull();
    // Not at once: a job can start inside a state update of React.
    expect(heard).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(heard).toHaveBeenCalledTimes(1);
    setSecretaryJobTabs([]);
    expect(autoApproveRefusal('typed', store(null), true)).toBe('secretary');
    stop();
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

  it('writes nothing within 3 s of a key of the user', async () => {
    autoApprove.setGlobal(true);
    writeHumanInput(T, 'a', () => {});
    await vi.advanceTimersByTimeAsync(2_000);
    report('blocked', 'permission');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(written).toEqual([]);
  });

  it('leaves the Enter that the gate owes, which is pressed after the dialog', async () => {
    autoApprove.setGlobal(true);
    void queueAutoInput(T, 'run the tests', { source: 'ctl' });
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
