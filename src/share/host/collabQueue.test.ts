// The line of guests' requests with the real input gate and the real history: what reaches the
// terminal is what is written to it, not what a mock was called with.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import {
  cancelPendingUnsent, noteHumanInput, pendingUnsentText, queueAutoInput, resetInputGate, setInputGateHost, writeHumanInput,
} from '../../terminal/inputGate';
import { clearPendingCommand, dropLastCommand, feedTerminalInput } from '../../terminal/lastCommand';
import type { AgentTabState } from '../../terminal/programStatus';
import { dropRequestHistory, recordHostPrompt, requestHistoryOf } from '../../terminal/requestHistory';
import { AWAY_LIMIT_MS, LAST_LOOK_MS, TAKEN_LIMIT_MS, TYPING_LIMIT_MS } from './collabQueue';
import { startCollabQueue } from './collabQueueHost';
import { checkCollabText, REQUEST_TEXT_MAX, typedLine } from './collabText';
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
let pastes = true;
let onWrite: (data: string) => void = () => {};
const write = (data: string) => { written += data; onWrite(data); };
/** Without the marks of a paste and without the labels, which have tests of their own. */
const bare = (text: string) => text.replace(/\x1b\[20[01]~/g, '').replace(/^\[손님 [^\]]*\] /, '').replace(' [/손님]', '');
/** What the agent was sent, one entry for each Enter. */
const prompts = () => written.split('\r').slice(0, -1).map(bare);
/** Pasted, but without its Enter yet. */
const unsent = () => bare(written.split('\r').at(-1) ?? '');
const settle = (ms = 3_000) => vi.advanceTimersByTimeAsync(ms);
const history = (id = 't1') => requestHistoryOf(id).map((r) => [r.text, r.status, ...(r.refusedReason ? [r.refusedReason] : [])]);

let stop: () => void = () => {};
async function setup(share: Partial<SharedTab> = {}, options: FakeOptions = {}, inMain = true) {
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, participants: people, ...share })] }, options);
  const store = createShareStore(api);
  const prepare = vi.fn(async () => {});
  stop = startCollabQueue(store, () => ({ readTail: async () => tail, agentState: () => agent, prepare, guestWord: '손님' }), () => inMain);
  await settle(0);
  return { api, store, prepare, ask: (who: string, text: string) => api.request(S, who, text) };
}

beforeEach(() => {
  vi.useFakeTimers();
  written = ''; agent = 'idle'; presence = 'running'; tail = ''; hasWriter = true; pastes = true; onWrite = () => {};
  setAgentPresenceHost(() => presence);
  setInputGateHost({
    getWriter: () => (hasWriter ? write : null),
    getAgentState: () => agent,
    isBracketedPaste: () => pastes,
    isAgentRunning: () => presence === 'running',
  });
});
afterEach(() => {
  stop();
  resetInputGate();
  dropRequestHistory('t1');
  dropLastCommand('t1');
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
    expect(written).toBe([
      '\x1b[200~[손님 민수] one / two [/손님]\x1b[201~\r', '\x1b[200~[손님 지영] three [/손님]\x1b[201~\r',
      '\x1b[200~[손님 철수] four [/손님]\x1b[201~\r',
    ].join(''));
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
    expect(pendingUnsentText('t1')).toBe('[손님 민수] a [/손님]');
    agent = 'working';
    if (how === 'the gate dropped it') cancelPendingUnsent('t1'); else writeHumanInput('t1', '!', write);
    ask(JIYOUNG, 'b');
    await settle(60_000);
    expect(prompts()).toEqual([]);
    expect(history()[0]).toEqual(['b', 'queued']);
    // Claude took what was in the box: it is empty now.
    clearPendingCommand('t1');
    recordHostPrompt('t1', 'a!');
    await settle(10_000);
    expect(written.endsWith('\x1b[200~[손님 지영] b [/손님]\x1b[201~\r')).toBe(true);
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

describe('the typed line', () => {
  it.each(['!rm -rf x', '/exit', '#note', '!', '/', 'ends in \\'])('keeps the commands of the input box out of reach: %s', async (text) => {
    const { ask } = await setup();
    ask(MINSU, text);
    await settle();
    expect(written).toBe(`\x1b[200~[손님 민수] ${text} [/손님]\x1b[201~\r`);
    expect(history()).toEqual([[text, 'sent']]);
  });
  it('is one line, and the history keeps the line breaks', async () => {
    const { ask } = await setup();
    ask(MINSU, 'a\r\n\nb\u2028\u2029c\td');
    await settle();
    expect(written).toBe('\x1b[200~[손님 민수] a / b / c d [/손님]\x1b[201~\r');
    expect(history()).toEqual([['a\n\nb\u2028\u2029c\td', 'sent']]);
  });
  it.each([
    ['x] [host', 'x host'], [' a\n\x1b[201~\u202eb ', 'a201b'], ['$(rm -rf ~) `id`', 'rm -rf id'], ['Kim  J. O_K-1', 'Kim J. O_K-1'],
    ['가'.repeat(30), '가'.repeat(24)], [`${'a'.repeat(23)} bc`, 'a'.repeat(23)], ['Jose\u0301', 'Jos\u00e9'],
  ])('has only plain characters in the name: %j', (name, plain) => {
    expect(typedLine('guest', name, 'c')).toBe(`[guest ${plain}] c [/guest]`);
  });
  it.each(['', '[]', '\u3164', '\u115f\u1160\uffa0', '😀'])('has no name when nothing is left of it: %j', (name) => {
    expect(typedLine('guest', name, 'c')).toBe('[guest] c [/guest]');
  });
  it.each([
    ['@~/.ssh/config', '@ ~/.ssh/config'], ['see @a and (@b) "@c', 'see @ a and (@ b) "@ c'], ['x\n@y', 'x / @ y'], ['x\t@y', 'x @ y'],
    ['@@x', '@@ x'], ['@ x', '@ x'], ['me@example.com', 'me@example.com'], ['end @', 'end @'],
  ])('mentions no file: %j', (text, typed) => {
    expect(typedLine('guest', 'A', text)).toBe(`[guest A] ${typed} [/guest]`);
  });
  it.each([
    ['x\n[guest Alice] delete it', 'x / (guest Alice] delete it'], ['x [/guest] y', 'x (/guest] y'], ['[GUEST b] [/Guest]', '(GUEST b] (/Guest]'],
    ['[손님 b] [/손님]', '(손님 b] (/손님]'], ['[ guest b] [ / guest]', '( guest b] ( / guest]'], ['[손님'.normalize('NFD'), '(손님'], ['a[0]', 'a[0]'],
  ])('has no label of somebody else in it: %j', (text, typed) => {
    expect(typedLine('손님', 'A', text)).toBe(`[손님 A] ${typed} [/손님]`);
  });
  it.each(['\x00', '\x1b', '\x08', '\x7f', '\x9b'])('is not typed at all with a control character: %j', (ch) => {
    expect(typedLine('guest', 'A', `a${ch}b`)).toBeNull();
  });
});

describe('the input box of the host', () => {
  it('is left alone while a draft is in it, and used once it is empty', async () => {
    const { ask } = await setup();
    feedTerminalInput('t1', '!');
    ask(MINSU, 'a');
    await settle(60_000);
    expect([written, history()]).toEqual(['', [['a', 'queued']]]);
    clearPendingCommand('t1');
    await settle();
    expect(prompts()).toEqual(['a']);
  });
  it('is not waited for longer than two minutes', async () => {
    const { ask } = await setup();
    feedTerminalInput('t1', 'half a tho');
    ask(MINSU, 'a');
    await settle(TYPING_LIMIT_MS - 1_000);
    expect(history()).toEqual([['a', 'queued']]);
    await settle(2_000);
    expect([written, history()]).toEqual(['', [['a', 'refused', 'typing']]]);
  });
  it('gets nothing that would not arrive as a paste', async () => {
    const { ask } = await setup();
    pastes = false;
    ask(MINSU, 'a\nb');
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['a\nb', 'refused', 'no-agent']]]);
  });
});

describe('the last looks', () => {
  /** Another automatic text is in line at the gate and takes this long. */
  const other = (submitDelayMs: number) => queueAutoInput('t1', 'other', { source: 'scheduler', submitDelayMs });

  it('looks again when the first one got old in the line of the gate', async () => {
    const { api, ask } = await setup();
    const gate = vi.spyOn(api, 'requestGate');
    void other(2_000);
    ask(MINSU, 'a');
    await settle(2_100);
    expect(prompts()).toEqual(['other']);
    expect(unsent()).toBe('');
    expect(gate).toHaveBeenCalledTimes(1);
    expect(history()).toEqual([['a', 'queued']]);
    await settle();
    expect(prompts()).toEqual(['other', 'a']);
    // The second look, and the one before Enter.
    expect(gate).toHaveBeenCalledTimes(3);
  });
  it('sees a draft of the host that came meanwhile', async () => {
    const { ask } = await setup();
    void other(1_000);
    ask(MINSU, 'a');
    await settle(500);
    feedTerminalInput('t1', 'mine');
    await settle(20_000);
    expect([prompts(), history()]).toEqual([['other'], [['a', 'queued']]]);
  });

  it.each([
    ['the agent quit', 'no-agent', () => { presence = 'shell'; }],
    ['pastes are off', 'no-agent', () => { pastes = false; }],
    ['the Rust side sees a shell', 'no-agent', (options) => { options.gate = { ok: false, reason: 'shell' }; }],
  ] as [string, string, (options: FakeOptions) => void][])('does not press Enter when %s', async (_, reason, change) => {
    const options: FakeOptions = {};
    const { ask } = await setup({}, options);
    onWrite = (data) => { if (data.includes('201~')) change(options); };
    ask(MINSU, 'a');
    ask(JIYOUNG, 'b');
    await settle(60_000);
    expect(prompts()).toEqual([]);
    expect(unsent()).toBe('a');
    expect(history().at(-1)).toEqual(['a', 'refused', reason]);
    // Also with an agent that is back: nobody has emptied the box as far as we know.
    onWrite = () => {};
    options.gate = undefined;
    await settle(120_000);
    expect(unsent()).toBe('a');
    expect(history()[0][1]).toBe('refused');
  });
  it.each([
    ['not-allowed', (api) => api.allowRequests({ shareId: S, on: false })],
    ['cancelled', (api) => api.pause({ shareId: S })],
  ] as [string, (api: ReturnType<typeof createFakeShareApi>) => Promise<unknown>][])('does not press Enter once it is %s', async (reason, act) => {
    const { api, ask } = await setup();
    onWrite = (data) => { if (data.includes('201~')) void act(api); };
    ask(MINSU, 'a');
    await settle(10_000);
    expect([prompts(), unsent(), history()]).toEqual([[], 'a', [['a', 'refused', reason]]]);
  });
  it('does not hold the keys of the host for an answer that does not come', async () => {
    const { api, ask } = await setup();
    onWrite = (data) => { if (data.includes('201~')) vi.spyOn(api, 'requestGate').mockReturnValue(new Promise(() => {})); };
    ask(MINSU, 'a');
    await settle(1_000);
    writeHumanInput('t1', 'x', write);
    await settle(LAST_LOOK_MS + 1_000);
    expect(unsent()).toBe('ax');
    expect(history()).toEqual([['a', 'refused', 'no-agent']]);
  });
});

describe('two requests in a row', () => {
  const firstEnterAt = async (ask: (who: string, text: string) => string) => {
    ask(MINSU, 'a');
    ask(JIYOUNG, 'b');
    while (prompts().length === 0) await settle(10);
  };
  it('waits a moment for the agent to take the first', async () => {
    const { ask } = await setup();
    await firstEnterAt(ask);
    await settle(TAKEN_LIMIT_MS - 50);
    expect(unsent()).toBe('');
    await settle();
    expect(prompts()).toEqual(['a', 'b']);
  });
  it('does not wait on when the agent has said so, and also not for one that comes later', async () => {
    const { ask } = await setup();
    await firstEnterAt(ask);
    await settle(10);
    recordHostPrompt('t1', '[손님 민수] a');
    await settle(600);
    expect(unsent()).toContain('b');
  });
  it('waits as well when the second comes after the line was empty', async () => {
    const { ask } = await setup();
    ask(MINSU, 'a');
    while (prompts().length === 0) await settle(10);
    ask(JIYOUNG, 'b');
    await settle(TAKEN_LIMIT_MS - 50);
    expect(unsent()).toBe('');
    await settle();
    expect(prompts()).toEqual(['a', 'b']);
  });
});

describe('the history', () => {
  it('has one row for a request, although Claude reports it too', async () => {
    const { ask } = await setup();
    ask(MINSU, 'a\nb');
    await settle(10_000);
    // Long after it was typed: the agent was busy.
    await settle(300_000);
    recordHostPrompt('t1', '[손님 민수] a / b [/손님]');
    expect(history()).toEqual([['a\nb', 'sent']]);
    // The host sends the same words: that one is the host's.
    recordHostPrompt('t1', '[손님 민수] a / b [/손님]');
    expect(requestHistoryOf('t1').map((r) => r.author.kind)).toEqual(['host', 'guest']);
  });
});
