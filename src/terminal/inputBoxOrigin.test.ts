// Whose text waits behind the mark "the input box may hold text": what a guest wrote always, the app's own
// input, and what comes from the host's chats, only while the app knows of text in the box. With the real
// input gate, the real submit key and the real handler of the report.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { recordReportedPrompt } from './claudePromptReport';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from './claudeSubmitKey';
import { confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf } from './inputBox';
import {
  autoInputRefusalMessage, MAX_WAIT_MS, queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, subscribeWaitingInput, waitingInputCount,
  writeHumanInput, type AutoInputOptions,
} from './inputGate';
import type { AgentTabState } from './programStatus';
import { dropRequestHistory } from './requestHistory';

const T = 'term-1';
const ESC = '\x1b';
const TYPING = { ok: false, reason: 'typing' };
let state: AgentTabState | undefined = 'idle';
let written = '';
const write = (data: string) => { written += data; };
const human = (...keys: string[]) => keys.forEach((data) => writeHumanInput(T, data, write));
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const mayHold = () => inputBoxMayHoldText(T);
const report = (prompt: string) => recordReportedPrompt({ terminalId: T, prompt, truncated: false }, () => true);
const auto = (text: string, opts: Partial<AutoInputOptions> = {}) => queueAutoInput(T, text, { source: 'agent', origin: 'own', ...opts });
const note = (text = 'note', more: Partial<AutoInputOptions> = {}) => auto(text, { waitForBox: true, ...more });
const job = (text = 'job') => auto(text, { source: 'scheduler' });
/** Text of another person that waits in the gate itself, which a guest's request does not. */
const other = (text = 'other') => auto(text, { source: 'other', origin: 'foreign' });
/** Who may send commands from a chat is the host, or somebody the host gave that right. */
const CHATS = ['telegram', 'discord', 'slack'] as const;
const guest = (more: Partial<AutoInputOptions> = {}) =>
  auto('hello', { source: 'collab', origin: 'foreign', guestName: 'Bob', submitDelayMs: 200, maxWaitMs: 0, ...more });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  resetInputGate();
  resetClaudeSubmitKey();
  state = 'idle'; written = '';
  setInputGateHost({
    getWriter: () => write, getAgentState: () => state, isAgentRunning: () => state !== undefined, getColumns: () => 100, isBracketedPaste: () => false,
  });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType: 'claude', state, agentRunning: state !== undefined, text }));
  await refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true });
});
afterEach(() => { resetInputGate(); resetClaudeSubmitKey(); dropRequestHistory(T); vi.useRealTimers(); });

/** What makes the box unknown to the app: from then on only the host's word ends the mark. */
const UNKNOWN: [string, () => void][] = [
  ['Esc', () => human(ESC)], ['an arrow', () => human('\x1b[A')], ['Tab', () => human('\t')], ['a draft and Esc', () => human('abc', ESC)],
  ['two prompts that wait in the agent', () => { state = 'working'; human('one', '\r', 'two', '\r'); }],
  ['a command that is not reported', () => human('/model', '\r')],
  ['keys before the first report', () => { state = undefined; human('abc'); state = 'idle'; }],
];

describe('with a mark, and no text that the app knows of', () => {
  it.each(UNKNOWN)('its own input goes out without the button, a guest and any text that is not labelled as own wait: %s', async (_what, act) => {
    act();
    expect(mayHold()).toBe(true);
    await settle();
    written = '';
    const fromChat = other();
    const fromGuest = guest();
    await settle();
    expect(await fromGuest).toEqual(TYPING);
    // Those that wait do not hold it up.
    const sent = note();
    void job();
    await settle();
    expect(written).toBe('note\rjob\r');
    expect((await sent).ok).toBe(true);
    await settle(MAX_WAIT_MS);
    expect(await fromChat).toEqual(TYPING);
    // It proves nothing about what was there before.
    expect(mayHold()).toBe(true);
    void other();
    await settle();
    confirmInputBoxEmpty(T);
    await settle();
    expect(written).toBe('note\rjob\rother\r');
  });

  it('it still waits until the person is quiet', async () => {
    human(ESC);
    void note();
    await settle(2_500);
    human(ESC);
    await settle(2_500);
    expect(written).toBe(ESC + ESC);
    await settle(2_000);
    expect(written).toBe(`${ESC}${ESC}note\r`);
  });
});

describe.each(CHATS)('a message from a chat: %s', (source) => {
  it('goes out after the Esc or Ctrl+C that came from the same chat, with nobody at the computer; a guest waits', async () => {
    for (const key of [ESC, '\x03']) {
      written = '';
      void auto(key, { source, submit: false, force: true });
      await settle();
      expect(mayHold()).toBe(true);
      const refused = guest();
      const sent = auto('go on', { source });
      await settle();
      expect([(await sent).ok, await refused, written]).toEqual([true, TYPING, `${key}go on\r`]);
      confirmInputBoxEmpty(T);
    }
  });

  it('is refused behind a draft that the app knows of, and the answer says why; a guest waits, too', async () => {
    human('abc');
    const result = auto('go on', { source });
    await settle(MAX_WAIT_MS + 1_000);
    const refused = await result;
    expect([refused, written]).toEqual([TYPING, 'abc']);
    expect(autoInputRefusalMessage('typing')).toMatch(/입력창에 보내지 않은 글.*보내지 않았습니다/);
    const fromGuest = guest();
    await settle();
    expect(await fromGuest).toEqual(TYPING);
  });
});

describe('what the app writes itself', () => {
  const raw = (text: string, more: Partial<AutoInputOptions> = {}) => auto(text, { source: 'ctl', submit: false, ...more });

  it.each([ESC, '\x03', '\x1b[A', '\t'])('the key %j may bring text back: a guest waits, its own input does not', async (key) => {
    void raw(key, { source: 'agent', force: true, quietMs: 0 });
    await settle(100);
    expect(mayHold()).toBe(true);
    const refused = guest();
    void note();
    await settle();
    expect([await refused, written]).toEqual([TYPING, `${key}note\r`]);
  });

  it('a key that answers a dialog, and Ctrl+U in an empty box, leave nothing', async () => {
    void raw('\x15', { force: true });
    await settle();
    state = 'blocked';
    void raw(ESC, { source: 'slack', force: true });
    await settle();
    void raw('1', { source: 'button', force: true });
    await settle();
    expect([written, mayHold()]).toEqual([`\x15${ESC}1`, false]);
    void raw('\x03', { source: 'slack', force: true });
    await settle();
    expect(mayHold()).toBe(true);
  });

  it('text without an Enter holds the next one, until it was sent or the host says that it is gone', async () => {
    void raw('half');
    await settle();
    void note();
    await settle(60_000);
    expect([written, mayHold()]).toEqual(['half', true]);
    human('\r');
    report('half');
    await settle();
    expect(written).toBe('half\rnote\r');
  });

  it('and the app may still press the keys for it, unless the host has typed there, too', async () => {
    void raw('half');
    await settle();
    void raw('\r');
    await settle();
    expect(written).toBe('half\r');
    report('half');
    expect(mayHold()).toBe(false);
    void raw('half');
    await settle();
    human('x');
    const enter = raw('\r');
    await settle(MAX_WAIT_MS + 5_000);
    expect([await enter, written]).toEqual([TYPING, 'half\rhalfx']);
  });

  it.each([...UNKNOWN, ['the stop key of the app', () => { void raw(ESC, { force: true }); }]] as [string, () => void][])(
    'text and its Enter in two steps go out when nothing was known of the box, and a guest still waits: %s', async (_what, act) => {
      act();
      await settle();
      written = '';
      void raw('ls');
      await settle();
      const next = note();
      const refused = guest();
      await settle();
      expect([await refused, written]).toEqual([TYPING, 'ls']);
      void raw('\r');
      await settle(10_000);
      expect([(await next).ok, written, mayHold()]).toEqual([true, 'ls\rnote\r', true]);
    },
  );

  it.each([['text and its Enter', {}, 'word'], ['raw bytes', { submit: false }, 'word\r']] as [string, Partial<AutoInputOptions>, string][])(
    'an Enter that may not send keeps the mark until the report: %s', async (_what, opts, text) => {
      // Claude Code may run without a report, and take it as a line break.
      state = undefined;
      void auto(text, { source: 'ctl', ...opts });
      await settle();
      expect([written, mayHold()]).toEqual(['word\r', true]);
      const refused = guest();
      void note();
      await settle();
      expect([await refused, written]).toEqual([TYPING, 'word\rnote\r']);
      confirmInputBoxEmpty(T);
      void auto(text, { source: 'ctl', ...opts });
      await settle();
      report(opts.submit === false ? 'other' : 'word');
      expect(mayHold()).toBe(opts.submit === false);
    },
  );
});

describe('with a draft that the app knows of', () => {
  const ENDS: [string, () => void][] = [
    ['the button', () => confirmInputBoxEmpty(T)],
    ['the report of the draft', () => { human('\r'); report('abc'); written = 'abc'; }],
  ];

  it.each(ENDS)('a note and a scheduled run wait as long as it takes, until %s', async (_what, end) => {
    human('abc');
    void note();
    void job();
    await settle(10 * MAX_WAIT_MS);
    expect([written, waitingInputCount(T)]).toEqual(['abc', 2]);
    end();
    await settle(10_000);
    expect(written).toBe('abcnote\rjob\r');
  });

  it.each(ENDS)('a chat message and a guest wait, too, until %s', async (_what, end) => {
    human('abc');
    await settle();
    const refused = guest();
    void other();
    await settle();
    expect([await refused, written]).toEqual([TYPING, 'abc']);
    end();
    await settle(10_000);
    void guest();
    await settle();
    expect(written).toBe('abcother\rhello\r');
  });

  it('whoever waits for an answer is refused after its time', async () => {
    human('abc');
    const result = auto('write', { source: 'ctl' });
    await settle(MAX_WAIT_MS + 1_000);
    expect([await result, written]).toEqual([TYPING, 'abc']);
  });

  it('what waits goes out in order, whoever wrote it', async () => {
    human('abc');
    void other('1');
    void note('2');
    void other('3');
    void note('4');
    await settle();
    confirmInputBoxEmpty(T);
    await settle(10_000);
    expect(written).toBe('abc1\r2\r3\r4\r');
  });
});

describe('text without its Enter that the app knows of', () => {
  it('of a guest holds everything, also when the host has pressed Esc', async () => {
    void guest({ beforeSubmit: () => false });
    await settle(500);
    expect(leftoverOf(T)?.name).toBe('Bob');
    human(ESC);
    void note();
    await settle(60_000);
    expect(written).toBe(`hello${ESC}`);
  });

  it('of the app holds its own input, also when nothing else is known, until the host edits it or sends it', async () => {
    for (const key of [ESC, '\r']) {
      human(ESC);
      await settle();
      written = '';
      void auto('left', { beforeSubmit: () => false });
      await settle();
      const next = note();
      await settle(60_000);
      expect(written).toBe('left');
      human(key);
      await settle();
      expect((await next).ok).toBe(true);
      expect(written).toBe(`left${key}note\r`);
    }
  });
});

describe('the number of those that wait', () => {
  it('counts only what the mark holds, and is told when that changes', async () => {
    const told = vi.fn();
    const stop = subscribeWaitingInput(told);
    human('abc');
    void note();
    void other();
    await settle();
    expect(waitingInputCount(T)).toBe(2);
    told.mockClear();
    human(ESC);
    expect(waitingInputCount(T)).toBe(1);
    await settle(200);
    expect(told).toHaveBeenCalled();
    stop();
  });

  it('loses what is not wanted any more, at once and unwritten', async () => {
    let isWanted = true;
    human('abc');
    const told = vi.fn();
    const stop = subscribeWaitingInput(told);
    const result = auto('job', { source: 'scheduler', stillWanted: () => isWanted });
    await settle();
    expect(waitingInputCount(T)).toBe(1);
    told.mockClear();
    isWanted = false;
    await settle(200);
    expect([await result, waitingInputCount(T), told.mock.calls.length]).toEqual([{ ok: false, reason: 'cancelled' }, 0, 1]);
    confirmInputBoxEmpty(T);
    await settle();
    expect(written).toBe('abc');
    stop();
  });
});

it('a call that does not say whose text it is waits like the text of another person', async () => {
  human(ESC);
  const result = queueAutoInput(T, 'x', { source: 'other' });
  await settle(MAX_WAIT_MS + 1_000);
  expect([await result, written]).toEqual([TYPING, ESC]);
});
