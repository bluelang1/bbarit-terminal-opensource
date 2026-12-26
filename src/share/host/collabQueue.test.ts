// The line of guests' requests with the real input gate and the real history: what reaches the
// terminal is what is written to it, not what a mock was called with.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import {
  cancelPendingUnsent, noteHumanInput, pendingUnsentText, resetInputGate, setInputGateHost, writeHumanInput,
} from '../../terminal/inputGate';
import type { AgentTabState } from '../../terminal/programStatus';
import { dropRequestHistory, recordHostPrompt, requestHistoryOf } from '../../terminal/requestHistory';
import { AWAY_LIMIT_MS, TYPING_LIMIT_MS } from './collabQueue';
import { startCollabQueue } from './collabQueueHost';
import { checkCollabText, REQUEST_TEXT_MAX } from './collabText';
import { createFakeShareApi, fakeParticipant, fakeShare, type FakeOptions } from './fakeShareApi';
import type { SharedTab } from './shareApi';
import { createShareStore } from './shareStore';

const S = 'share-t1';
const people = ['민수', '지영', '철수'].map((name) => fakeParticipant(name, name === '지영' ? { invite: 'common' } : {}));
const [MINSU, JIYOUNG, CHULSU] = people.map((p) => p.id);

let written = '';
let agent: AgentTabState = 'idle';
let presence: AgentPresence | undefined = 'running';
let tail = '';
let hasWriter = true;
let onWrite: (data: string) => void = () => {};
const write = (data: string) => { written += data; onWrite(data); };
/** What the agent was sent, one entry for each Enter. */
const prompts = () => written.split('\r').slice(0, -1).map((p) => p.replace(/\x1b\[20[01]~/g, ''));
/** Pasted, but without its Enter yet. */
const unsent = () => (written.split('\r').at(-1) ?? '').replace(/\x1b\[20[01]~/g, '');
const settle = (ms = 3_000) => vi.advanceTimersByTimeAsync(ms);
const history = (id = 't1') => requestHistoryOf(id).map((r) => [r.text, r.status, ...(r.refusedReason ? [r.refusedReason] : [])]);

let stop: () => void = () => {};
async function setup(share: Partial<SharedTab> = {}, options: FakeOptions = {}, inMain = true) {
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, participants: people, ...share })] }, options);
  const store = createShareStore(api);
  const prepare = vi.fn(async () => {});
  stop = startCollabQueue(store, () => ({ readTail: async () => tail, agentState: () => agent, prepare }), () => inMain);
  await settle(0);
  return { api, store, prepare, ask: (who: string, text: string) => api.request(S, who, text) };
}

beforeEach(() => {
  vi.useFakeTimers();
  written = ''; agent = 'idle'; presence = 'running'; tail = ''; hasWriter = true; onWrite = () => {};
  setAgentPresenceHost(() => presence);
  setInputGateHost({
    getWriter: () => (hasWriter ? write : null),
    getAgentState: () => agent,
    isBracketedPaste: () => true,
    isAgentRunning: () => presence === 'running',
  });
});
afterEach(() => {
  stop();
  resetInputGate();
  dropRequestHistory('t1');
  setAgentPresenceHost(() => undefined);
  vi.useRealTimers();
});

describe('the text of a request', () => {
  it('may be ordinary text only', () => {
    expect(checkCollabText('a\r\nb\rc\td\u202e', 10)).toEqual({ text: 'a\nb\nc\td' });
    for (const bad of ['', ' \n ', '\u200e', 'a\x1b[201~\rrm -rf', 'a\x07', 'a\x7f', 'a\u009b']) {
      expect(checkCollabText(bad, 100)).toEqual({ problem: 'invalid' });
    }
    expect(checkCollabText('😀'.repeat(10), 10)).toEqual({ text: '😀'.repeat(10) });
    expect(checkCollabText('😀'.repeat(11), 10)).toEqual({ problem: 'too-long' });
  });
  it.each(['a\x1b[201~\r!rm', 'x'.repeat(REQUEST_TEXT_MAX + 1)])('is refused before anything is kept', async (text) => {
    const { api, ask } = await setup();
    const requestId = ask(MINSU, text);
    await settle();
    expect(api.answers).toEqual([{ requestId, accepted: false, reason: text.includes('\x1b') ? 'invalid' : 'too-long' }]);
    expect([written, history()]).toEqual(['', []]);
  });
});

describe('the line', () => {
  it('types requests of three guests one after another, in the order they came', async () => {
    const { api, ask, prepare } = await setup();
    const ids = [ask(MINSU, 'one\ntwo'), ask(JIYOUNG, 'three'), ask(CHULSU, 'four')];
    await settle(0);
    expect(history()).toEqual([['four', 'queued'], ['three', 'queued'], ['one\ntwo', 'queued']]);
    await settle(10_000);
    // A line break inside a paste is a CR; the text is still one prompt between its marks.
    expect(written).toBe('\x1b[200~one\rtwo\x1b[201~\r\x1b[200~three\x1b[201~\r\x1b[200~four\x1b[201~\r');
    expect(history()).toEqual([['four', 'sent'], ['three', 'sent'], ['one\ntwo', 'sent']]);
    expect(requestHistoryOf('t1')[1]).toMatchObject({
      id: ids[1], kind: 'prompt', author: { id: JIYOUNG, name: '지영', kind: 'guest', invite: 'common' }, via: 'web',
    });
    expect(api.answers).toEqual([
      ...ids.map((requestId) => ({ requestId, accepted: true })), ...ids.map((requestId) => ({ requestId, status: 'sent' })),
    ]);
    expect(prepare).toHaveBeenCalledTimes(3);
  });

  it('keeps the order when the server answers the second one first', async () => {
    const { api, ask } = await setup();
    let answer: (ok: boolean) => void = () => {};
    vi.spyOn(api, 'requestAck').mockImplementationOnce(() => new Promise((done) => { answer = done; }));
    ask(MINSU, 'first');
    ask(JIYOUNG, 'second');
    await settle();
    expect(written).toBe('');
    answer(true);
    await settle(10_000);
    expect(prompts()).toEqual(['first', 'second']);
  });

  it.each(['too late', 'failed'])('types and keeps nothing when the answer to the server was %s', async (how) => {
    const { api, ask } = await setup();
    const ack = vi.spyOn(api, 'requestAck');
    if (how === 'failed') ack.mockRejectedValueOnce('no'); else ack.mockResolvedValueOnce(false);
    ask(MINSU, 'late');
    ask(MINSU, 'next');
    await settle(10_000);
    expect(prompts()).toEqual(['next']);
    expect(history()).toEqual([['next', 'sent']]);
  });

  it('takes three waiting requests of one guest, and one of another', async () => {
    noteHumanInput('t1');
    const { api, ask } = await setup();
    const ids = ['1', '2', '3', '4'].map((text) => ask(MINSU, text));
    ask(JIYOUNG, 'mine');
    await settle(0);
    expect(api.answers).toContainEqual({ requestId: ids[3], accepted: false, reason: 'queue-full' });
    expect(history().map(([text]) => text)).toEqual(['mine', '3', '2', '1']);
  });

  it('types a request once, also when its event comes twice', async () => {
    const { api } = await setup();
    api.request(S, MINSU, 'once', { requestId: 'same' });
    api.request(S, MINSU, 'once', { requestId: 'same' });
    await settle(10_000);
    expect(prompts()).toEqual(['once']);
  });
});

describe('while the host types', () => {
  it('waits first in line and goes on afterwards', async () => {
    const { ask } = await setup();
    noteHumanInput('t1');
    ask(MINSU, 'a');
    ask(JIYOUNG, 'b');
    for (let i = 0; i < 30; i++) { await settle(1_000); noteHumanInput('t1'); }
    expect(written).toBe('');
    expect(history()).toEqual([['b', 'queued'], ['a', 'queued']]);
    await settle(10_000);
    expect(prompts()).toEqual(['a', 'b']);
  });
  it('gives up two minutes after the first try', async () => {
    const { api, ask } = await setup();
    noteHumanInput('t1');
    const requestId = ask(MINSU, 'a');
    for (let ms = 0; ms < TYPING_LIMIT_MS - 1_000; ms += 1_000) { await settle(1_000); noteHumanInput('t1'); }
    expect(history()).toEqual([['a', 'queued']]);
    for (let i = 0; i < 2; i++) { await settle(1_000); noteHumanInput('t1'); }
    expect(history()).toEqual([['a', 'refused', 'typing']]);
    expect(api.answers.at(-1)).toEqual({ requestId, status: 'refused', reason: 'typing' });
    await settle(10_000);
    expect(written).toBe('');
  });
});

describe('what keeps a request out of the tab', () => {
  it('an open approval: refused at once, and not tried again', async () => {
    agent = 'blocked';
    const { ask } = await setup();
    ask(MINSU, 'a');
    await settle(0);
    expect(history()).toEqual([['a', 'refused', 'blocked']]);
    agent = 'idle';
    await settle(10_000);
    expect(written).toBe('');
  });
  it.each([
    ['paused', 'cancelled'], ['notAllowed', 'not-allowed'], ['shell', 'no-agent'], ['unknown', 'no-agent'],
  ] as const)('the look of the Rust side: %s', async (reason, refusedReason) => {
    const { ask } = await setup({}, { gate: { ok: false, reason } });
    ask(MINSU, 'a');
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['a', 'refused', refusedReason]]]);
  });
  it('a look that failed', async () => {
    const { api, ask } = await setup();
    vi.spyOn(api, 'requestGate').mockRejectedValue('no');
    ask(MINSU, 'a');
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['a', 'refused', 'no-writer']]]);
  });
  it.each(['shell', 'left', 'unknown'] as const)('no agent that says it is there: %s', async (now) => {
    presence = now;
    const { ask } = await setup();
    ask(MINSU, 'a');
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['a', 'refused', 'no-agent']]]);
  });
  it('a shell prompt, whatever the agent said last', async () => {
    tail = 'Resume this session with:\n$ ';
    const { ask } = await setup();
    ask(MINSU, 'a');
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['a', 'refused', 'no-agent']]]);
  });
  it('a terminal in another window, or without a writer', async () => {
    presence = undefined;
    const { ask } = await setup();
    ask(MINSU, 'a');
    await settle(AWAY_LIMIT_MS + 1_000);
    presence = 'running';
    hasWriter = false;
    ask(MINSU, 'b');
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['b', 'refused', 'no-writer'], ['a', 'refused', 'no-writer']]]);
  });
  it('requests that are off, another share, or a tab that is not shared, whatever the event says', async () => {
    const { api } = await setup({ allowRequests: false });
    api.request(S, MINSU, 'off');
    api.request(S, MINSU, 'old share', { shareId: 'share-old' });
    api.request(S, MINSU, 'other tab', { terminalId: 't9' });
    await settle(10_000);
    expect(api.answers.map((a) => a.reason)).toEqual(['not-allowed', 'cancelled', 'cancelled']);
    expect([written, history(), history('t9')]).toEqual(['', [], []]);
  });
  it('a window that is not the main one: it does not even listen', async () => {
    const { api, store, ask } = await setup({}, {}, false);
    // Tauri delivers what is sent to the main window to listeners in other windows, too.
    const listen = vi.spyOn(api, 'onRequest');
    startCollabQueue(store, () => { throw new Error('asked'); }, () => false)();
    expect(listen).not.toHaveBeenCalled();
    ask(MINSU, 'a');
    await settle(10_000);
    expect([written, history(), api.answers]).toEqual(['', [], []]);
  });
});

describe('when things change while requests wait', () => {
  it.each([
    ['requests are switched off', 'not-allowed', (api) => api.allowRequests({ shareId: S, on: false })],
    ['the share is paused', 'cancelled', (api) => api.pause({ shareId: S })],
    ['the share ends', 'cancelled', (api) => api.end({ shareId: S })],
    ['the tab is closed', 'cancelled', (api) => api.endForTerminal({ terminalId: 't1' })],
  ] as [string, string, (api: ReturnType<typeof createFakeShareApi>) => Promise<unknown>][])('refuses all of them at once: %s', async (_, reason, act) => {
    const { api, ask } = await setup();
    noteHumanInput('t1');
    ask(MINSU, 'a');
    ask(JIYOUNG, 'b');
    await settle(0);
    await act(api);
    expect(history()).toEqual([['b', 'refused', reason], ['a', 'refused', reason]]);
    expect(api.answers.slice(2).map((a) => a.reason)).toEqual([reason, reason]);
    await settle(20_000);
    expect(written).toBe('');
  });
  it('types nothing when that happens between the last look and the first character', async () => {
    const { api, ask, prepare } = await setup();
    prepare.mockImplementationOnce(() => api.allowRequests({ shareId: S, on: false }) as Promise<undefined>);
    ask(MINSU, 'a');
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['a', 'refused', 'not-allowed']]]);
  });
});

describe('text that is in the box while a dialog is open', () => {
  /** The dialog opens after the paste and before Enter. */
  const dialogAfterPaste = () => { onWrite = () => { agent = 'blocked'; onWrite = () => {}; }; };

  it('counts as sent, is not pasted again, and holds the next one until its Enter', async () => {
    const { ask } = await setup();
    dialogAfterPaste();
    ask(MINSU, 'a');
    ask(JIYOUNG, 'b');
    await settle(60_000);
    expect([prompts(), unsent()]).toEqual([[], 'a']);
    expect(history()).toEqual([['b', 'queued'], ['a', 'sent']]);
    agent = 'working';
    await settle(10_000);
    expect(prompts()).toEqual(['a', 'b']);
    expect(history()).toEqual([['b', 'sent'], ['a', 'sent']]);
  });

  it.each(['the host took the box over', 'the gate dropped it'])('is never joined by the next one: %s', async (how) => {
    const { ask } = await setup();
    dialogAfterPaste();
    ask(MINSU, 'a');
    await settle(5_000);
    expect(pendingUnsentText('t1')).toBe('a');
    agent = 'working';
    if (how === 'the gate dropped it') cancelPendingUnsent('t1'); else writeHumanInput('t1', '!', write);
    ask(JIYOUNG, 'b');
    await settle(60_000);
    expect(prompts()).toEqual([]);
    expect(history()[0]).toEqual(['b', 'queued']);
    // Claude took what was in the box: it is empty now.
    recordHostPrompt('t1', 'a!');
    await settle(10_000);
    expect(written.endsWith('b\r')).toBe(true);
    expect(history()[1]).toEqual(['b', 'sent']);
  });

  it('knows from the next round of work that another agent took it', async () => {
    const { ask } = await setup({ cliType: 'codex' });
    const report = (state: AgentTabState) => {
      agent = state;
      window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state } }));
    };
    dialogAfterPaste();
    ask(MINSU, 'a');
    await settle(5_000);
    report('working');
    cancelPendingUnsent('t1');
    ask(JIYOUNG, 'b');
    // The end of the round that was going on says nothing about the box.
    report('done');
    await settle(5_000);
    expect(unsent()).toBe('a');
    report('working');
    await settle(5_000);
    expect(history()[0]).toEqual(['b', 'sent']);
  });
});

describe('the history', () => {
  it('has one row for a request, although Claude reports it too', async () => {
    const { ask } = await setup();
    ask(MINSU, 'a\nb');
    await settle(10_000);
    // Long after it was typed: the agent was busy.
    await settle(300_000);
    recordHostPrompt('t1', 'a\nb');
    expect(history()).toEqual([['a\nb', 'sent']]);
    // The host sends the same words: that one is the host's.
    recordHostPrompt('t1', 'a\nb');
    expect(requestHistoryOf('t1').map((r) => r.author.kind)).toEqual(['host', 'guest']);
  });
});
