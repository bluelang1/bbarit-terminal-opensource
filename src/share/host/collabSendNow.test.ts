// The button Send of the host beside a draft and the app's own input. The real gate and the real marks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { inputBoxMayHoldText, knownTextOf, promptReported } from '../../terminal/inputBox';
import {
  disposeInputGate, giveBoxToRequest, queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, takeBoxBack,
  waitingInputCount, writeHumanInput,
} from '../../terminal/inputGate';
import { dropLastCommand } from '../../terminal/lastCommand';
import type { AgentTabState } from '../../terminal/programStatus';
import { dropRequestHistory, requestHistoryOf } from '../../terminal/requestHistory';
import { collabHoldOf } from './collabHold';
import { cancelRequest, requestRowsOf, sendRequestNow, startCollabQueue } from './collabQueueHost';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { createShareStore } from './shareStore';

const guest = fakeParticipant('민수');
let written = '';
let agent: AgentTabState = 'idle';
let isKeyKnown = true;
const write = (data: string) => { written += data; };
const type = (data: string) => writeHumanInput('t1', data, write);
const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const report = (state: AgentTabState) => {
  agent = state;
  window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state } }));
};
const bare = (text: string) => text.replace(/\x1b\[20[01]~/g, '').replace(/^\[손님 [^\]]*\] /, '').replace(' [/손님]', '');
const prompts = () => written.split('\r').slice(0, -1).map(bare);
const lineOf = () => requestRowsOf('t1').map((r) => [r.text, r.state, ...(r.why ? [r.why] : [])]);
const note = () => queueAutoInput('t1', 'note', { source: 'agent', origin: 'own', waitForBox: true });
let stop: () => void = () => {};

/** `keys` are in the box, and the request waits for it. */
async function behind(keys: string) {
  const invites = [{ id: guest.inviteId!, name: guest.name, createdAt: 1, revokedAt: null, connected: true }];
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, invites, participants: [guest] })] });
  const prepare = vi.fn(async () => {});
  stop = startCollabQueue(createShareStore(api), () => ({ readTail: async () => '', agentState: () => agent, prepare, guestWord: '손님' }), () => true);
  await settle(0);
  type(keys);
  const id = api.request('share-t1', guest.id, 'a');
  await settle(5_000);
  expect(lineOf()).toEqual([['a', 'waiting', 'box']]);
  written = '';
  return { prepare, id };
}

beforeEach(() => {
  vi.useFakeTimers();
  written = ''; agent = 'idle'; isKeyKnown = true;
  setAgentPresenceHost(() => 'running');
  setInputGateHost({ getWriter: () => write, getAgentState: () => agent, isBracketedPaste: () => true, isAgentRunning: () => true });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', isClaudeTab: true, needsReport: true, ...(isKeyKnown ? {} : { uncertain: true }) }));
});
afterEach(() => {
  stop();
  resetInputGate();
  dropRequestHistory('t1');
  dropLastCommand('t1');
  setAgentPresenceHost(() => undefined);
  localStorage.clear();
  vi.useRealTimers();
});

describe("the app's own input", () => {
  it('stays behind a draft that the host has typed after the click', async () => {
    const { prepare, id } = await behind('\x1b[A');
    prepare.mockImplementationOnce(async () => type('draft'));
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(1_000);
    void note();
    await settle(60_000);
    expect(knownTextOf('t1')).toBe('mixed');
    expect([written, waitingInputCount('t1'), lineOf()]).toEqual(['draft', 1, [['a', 'waiting', 'box']]]);
  });

  it('that waits for a draft goes in behind the request, also when the last look takes a while', async () => {
    const { prepare, id } = await behind('draft');
    const own = note();
    await settle(1_000);
    prepare.mockImplementationOnce(() => new Promise((done) => { setTimeout(done, 1_000); }));
    expect(sendRequestNow('t1', id)).toBe('sending');
    // One that comes only now does not get past it either.
    const later = queueAutoInput('t1', 'later', { source: 'agent', origin: 'own' });
    await settle(15_000);
    expect(prompts()).toEqual(['a', 'note', 'later']);
    expect([await own, await later]).toMatchObject([{ ok: true }, { ok: true }]);
  });

  it.each(['the host cancels it', 'a dialog opens'])('that waits for a draft waits on when nothing was typed after all: %s', async (what) => {
    const { prepare, id } = await behind('draft');
    void note();
    await settle(1_000);
    prepare.mockImplementationOnce(async () => { if (what === 'a dialog opens') report('blocked'); else cancelRequest('t1', id); });
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(1_000);
    report('idle');
    await settle(60_000);
    expect([written, inputBoxMayHoldText('t1'), waitingInputCount('t1')]).toEqual(['', true, 1]);
  });
});

describe('what is known of a draft, after a click for which nothing was typed', () => {
  /** The click finds a dialog, after `during`. */
  async function failedClick(keys: string, during: () => unknown = () => {}) {
    const { prepare, id } = await behind(keys);
    prepare.mockImplementationOnce(async () => { await during(); report('blocked'); });
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(1_000);
    cancelRequest('t1', id);
    report('idle');
  }

  it('is all there again: its report ends the mark, and the next draft holds the own input', async () => {
    await failedClick('abc');
    expect(knownTextOf('t1')).toBe('mixed');
    type('d');
    type('\r');
    promptReported('t1', { text: 'abcd' });
    expect(inputBoxMayHoldText('t1')).toBe(false);
    type('next');
    void note();
    await settle(60_000);
    expect([written, knownTextOf('t1'), waitingInputCount('t1')]).toEqual(['d\rnext', 'mixed', 1]);
  });

  it('is not taken for less when the host has pressed Enter meanwhile: only he knows whether it went out', async () => {
    await failedClick('abc', () => type('\r'));
    promptReported('t1', { text: 'abc' });
    expect([inputBoxMayHoldText('t1'), knownTextOf('t1')]).toEqual([true, 'mixed']);
  });

  it('is what the host has typed since, when he has', async () => {
    await failedClick('\x1b[A', () => type('abc'));
    expect(knownTextOf('t1')).toBe('mixed');
    type('\r');
    promptReported('t1', { text: 'abc' });
    expect(inputBoxMayHoldText('t1')).toBe(false);
  });

  it('is still that the host wrote there, also when a button has put text behind it', async () => {
    await failedClick('abc', () => queueAutoInput('t1', 'snippet', { source: 'button', submit: false, force: true, quietMs: 0 }));
    expect([written, knownTextOf('t1')]).toEqual(['snippet', 'mixed']);
  });

  it.each([['closed', () => disposeInputGate('t1')], ['reset', resetInputGate]])('is nothing when the terminal was %s', (_, end) => {
    type('abc');
    giveBoxToRequest('t1');
    end();
    takeBoxBack('t1', true);
    expect(inputBoxMayHoldText('t1')).toBe(false);
  });

  it('nor does a box that was given hold anything in a terminal that was closed since', async () => {
    type('abc');
    giveBoxToRequest('t1');
    disposeInputGate('t1');
    written = '';
    void note();
    await settle(10_000);
    expect(prompts()).toEqual(['note']);
  });
});

describe('the key that sends is not known yet', () => {
  it('is asked for by the click, which works the first time', async () => {
    isKeyKnown = false;
    const { prepare, id } = await behind('\x1b[A');
    expect([requestRowsOf('t1')[0].canSend, prepare.mock.calls.length]).toEqual([true, 0]);
    prepare.mockImplementationOnce(async () => { isKeyKnown = true; });
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(3_000);
    expect(prompts()).toEqual(['a']);
  });
  it('and cannot be learned: the request stays in line and says so, and the box is as it was', async () => {
    isKeyKnown = false;
    const { id } = await behind('\x1b[A');
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(60_000);
    expect([written, lineOf(), inputBoxMayHoldText('t1')]).toEqual(['', [['a', 'waiting', 'noSubmitKey']], true]);
    expect([requestHistoryOf('t1')[0].status, collabHoldOf('t1')?.kind]).toEqual(['queued', 'box']);
  });
});
