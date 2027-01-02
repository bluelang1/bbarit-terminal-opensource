// The mark "the input box may hold text" of a Claude tab: what sets it, the two things that end it (the
// report of exactly the text that is there, and the host's word), and that no automatic input is written
// while it is set. With the real input gate, the real submit key and the real handler of the report.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { recordReportedPrompt } from './claudePromptReport';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from './claudeSubmitKey';
import { confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf } from './inputBox';
import {
  MAX_WAIT_MS, noteMouse, queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, subscribeWaitingInput,
  waitingInputChanged, waitingInputCount, writeHumanInput, type AutoInputOptions, type AutoInputResult,
} from './inputGate';
import type { AgentTabState } from './programStatus';
import { dropRequestHistory } from './requestHistory';

const T = 'term-1';
const CLICK = '\x1b[<0;5;5M';
let cliType: string | undefined = 'claude';
let state: AgentTabState | undefined = 'idle';
let written = '';
const write = (data: string) => { written += data; };
const human = (...keys: string[]) => keys.forEach((data) => writeHumanInput(T, data, write));
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const mayHold = () => inputBoxMayHoldText(T);
const report = (prompt: string, truncated = false) => recordReportedPrompt({ terminalId: T, prompt, truncated }, () => true);
const auto = (text: string, opts: Partial<AutoInputOptions> = {}) => (
  // In another tab than Claude's a text without a label is refused (inputGateForeign.test.ts).
  queueAutoInput(T, text, { source: 'agent', ...(cliType === 'claude' ? {} : { origin: 'own' as const }), ...opts })
);
const guest = (more: Partial<AutoInputOptions> = {}) =>
  auto('hello', { source: 'collab', guestName: 'Bob', submitDelayMs: 200, maxWaitMs: 0, ...more });
const refuse = async () => { await settle(); void guest({ beforeSubmit: () => false }); await settle(500); expect(leftoverOf(T)?.name).toBe('Bob'); };
const clear = () => queueAutoInput(T, '\x15', { source: 'button', submit: false, force: true, quietMs: 0 });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  resetInputGate();
  resetClaudeSubmitKey();
  cliType = 'claude'; state = 'idle'; written = '';
  setInputGateHost({
    getWriter: () => write, getAgentState: () => state, isAgentRunning: () => state !== undefined, getColumns: () => 100, isBracketedPaste: () => false,
  });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType, state, agentRunning: state !== undefined, text }));
  await refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true });
});
afterEach(() => { resetInputGate(); resetClaudeSubmitKey(); dropRequestHistory(T); vi.useRealTimers(); });

describe('a request of a guest is not pasted', () => {
  it.each([
    ['!ls and Ctrl+U', () => human('!ls', '\x15')],
    ['a draft and Ctrl+C while the agent works', () => { state = 'working'; human('draft', '\x03'); state = 'idle'; }],
    ['a draft, a click into it and Ctrl+U', () => { human('draft', CLICK, '\x15'); }],
    ['a draft and a click that the terminal view writes by itself', () => { human('draft'); noteMouse(T, CLICK); human('\x15'); }],
    ['a draft and Esc, Backspace', () => human('d', '\x1b', '\x7f')],
    ['the Enter of a draft without its report', () => human('draft', '\r')],
  ])('after %s', async (_what, act) => {
    act();
    await settle(60_000);
    expect(mayHold()).toBe(true);
    written = '';
    const result = guest();
    await settle();
    expect(await result).toEqual({ ok: false, reason: 'typing' });
    expect(written).toBe('');
    confirmInputBoxEmpty(T);
    void guest();
    await settle();
    expect(written).toBe('hello\r');
  });
});

describe('the click on Clear', () => {
  it('leaves the mark, also when all of the text is known; the host’s word ends it, and what waited goes out once', async () => {
    await refuse();
    const note = auto('note', { waitForBox: true });
    await settle();
    expect(await (async () => { const cleared = clear(); await settle(1_000); return cleared; })()).toMatchObject({ ok: true });
    expect(written).toMatch(/^hello\x15{8,}$/);
    expect(leftoverOf(T)?.name).toBe('Bob');
    written = '';
    confirmInputBoxEmpty(T);
    await settle();
    expect([written, leftoverOf(T), mayHold()]).toEqual(['note\r', undefined, false]);
    expect((await note).ok).toBe(true);
    await settle(60_000);
    expect(written).toBe('note\r');
  });

  it('is not held up by input that waits', async () => {
    await refuse();
    for (const text of ['a', 'b', 'c']) void auto(text, { waitForBox: true });
    await settle(1_000);
    const cleared = clear();
    await settle(1_000);
    expect(await Promise.race([cleared, 'still waiting'])).toMatchObject({ ok: true });
  });

  it('keeps the mark when the mouse is pressed in the middle of it', async () => {
    await refuse();
    const cleared = clear();
    await settle(50);
    noteMouse(T, CLICK);
    await settle();
    expect((await cleared).ok).toBe(true);
    expect(leftoverOf(T)?.name).toBe('Bob');
    // Where the cursor was is not known: what the host sends now is not known to be all.
    human('\r');
    report('hello');
    expect(leftoverOf(T)?.name).toBe('Bob');
  });

  it('stops when the host says in the middle of it that the box is empty', async () => {
    await refuse();
    written = '';
    void clear();
    await settle(50);
    confirmInputBoxEmpty(T);
    const { length } = written;
    void auto('note');
    await settle();
    expect(written.replace(/\x15/g, '')).toBe('note\r');
    expect(written.length - 'note\r'.length).toBeLessThanOrEqual(length + 1);
  });
});

describe('the report of a prompt', () => {
  it('ends the mark when it is exactly the text of the box, and what waited goes on', async () => {
    human('draft of the host');
    const note = auto('note', { waitForBox: true });
    await settle(60_000);
    human('\r');
    await settle();
    expect(written).toBe('draft of the host\r');
    report('draft of the host');
    expect(mayHold()).toBe(false);
    await settle();
    expect((await note).ok).toBe(true);
    expect(written).toBe('draft of the host\rnote\r');
  });

  it.each([
    ['more than the text', ['draft'], 'my draft'], ['less', ['my draft'], 'draft'], ['another one', ['draft'], '<task-notification>'],
    ['only the beginning', ['draft'], 'draft', true], ['a completed command', ['/rev'], '/review'],
    ['the same letters, after an arrow', ['draft', '\x1b[D'], 'draft'], ['the same after a click', ['draft', CLICK], 'draft'],
    ['the same after Ctrl+U', ['draft', '\x15'], 'draft'],    ['the same after a key that may send', ['draft', '\x1b[13;2u'], 'draft'],
  ] as [string, string[], string, boolean?][])('leaves it when it is %s', (_what, keys, prompt, truncated) => {
    human(...keys, '\r');
    report(prompt, truncated);
    expect(mayHold()).toBe(true);
  });

  it.each([
    ['a letter', 'x'], ['a space', ' '], ['a paste', '\x1b[200~newer draft\x1b[201~'], ['a click', CLICK], ['Ctrl+U', '\x15'], ['the wheel as arrows', '\x1b[A'],
  ])('leaves it when %s came after the Enter', (_what, after) => {
    human('draft', '\r', after);
    report('draft');
    expect(mayHold()).toBe(true);
  });

  it('is not looked for with a later Enter, when two of them wait', () => {
    state = 'working';
    human('first', '\r', 'second', '\r');
    report('first');
    report('second');
    expect(mayHold()).toBe(true);
    // Nothing the host sends is known to be all of the box from here on.
    human('third', '\r');
    report('third');
    expect(mayHold()).toBe(true);
  });

  it('counts for a paste, for lines, and for a text that began right after the last Enter', async () => {
    human('\x1b[200~one\r\ntwo\x1b[201~', ' three', '\r');
    report('one\ntwo three');
    expect(mayHold()).toBe(false);
    human('first', '\r', 'sec');
    report('first');
    expect(mayHold()).toBe(true);
    human('ond', '\r');
    report('second');
    expect(mayHold()).toBe(false);
  });

  it('ends the mark of a guest’s text that the host sent, unless something was changed', async () => {
    await refuse();
    human('\r');
    report('hello');
    expect([leftoverOf(T), mayHold()]).toEqual([undefined, false]);
    await refuse();
    human('\x7f', '\r');
    report('hell');
    expect(leftoverOf(T)?.name).toBe('Bob');
  });

  it('is not the host’s when the app typed the same', async () => {
    void auto('go on');
    await settle();
    human('go on', '\r');
    report('go on');
    expect(mayHold()).toBe(true);
    report('go on');
    expect(mayHold()).toBe(false);
  });
});

describe('Backspace', () => {
  const B = '\x7f';

  it('at the end of a known text keeps it known: the report of the corrected draft lets go what waited', async () => {
    human(...'draxt', B, B, ...'ft');
    void auto('note', { waitForBox: true });
    await settle();
    human('\r');
    report('draxt');
    expect(mayHold()).toBe(true);
    report('draft');
    expect(mayHold()).toBe(false);
    written = '';
    await settle();
    expect(written).toBe('note\r');
  });

  it.each([
    ['Hangul syllables', [...'안녕ㅎ', B, ...'하세요'], '안녕하세요'], ['the other key for it', ['ab', '\b', 'c'], 'ac'],
    ['more of them than letters', ['ab', B, B, B, 'c'], 'c'], ['spaces', [' a b ', B, B, 'c'], 'a c'],
    ['a line break', ['a', '\x1b\r', B, 'b'], 'ab'], ['a text behind a paste', ['\x1b[200~one\x1b[201~', 'x', B, 'y'], 'oney'],
    ['its 2,000 last letters', ['a'.repeat(2_001), ...Array<string>(2_000).fill(B)], 'a'],
  ])('is followed through %s', (_what, keys, prompt) => {
    human(...keys, '\r');
    report(prompt);
    expect(mayHold()).toBe(false);
  });

  it.each([
    ['a left arrow', ['draftx', '\x1b[D', B], 'draft'], ['a click', ['draftx', CLICK, B], 'draft'], ['Ctrl+U', ['draftx', '\x15', B], 'draft'],
    ['a paste', ['\x1b[200~onex\x1b[201~', B], 'one'], ['a paste behind letters', ['a', '\x1b[200~bx\x1b[201~', B], 'ab'],
    ['an accent of its own', ['cafe\u0301', B], 'cafe'], ['an emoji', ['a😀', B], 'a'], ['a joiner', ['a\u200d', B], 'a'], ['a variation selector', ['a\ufe0f', B], 'a'],
    ['more letters than are followed', ['a'.repeat(2_002), ...Array<string>(2_001).fill(B)], 'a'], ['Option+Backspace', ['draft x', '\x1b\x7f'], 'draft'],
  ])('is not followed after %s', (_what, keys, prompt) => {
    human(...keys, '\r');
    report(prompt);
    expect(mayHold()).toBe(true);
  });

  it('counts as something that came after the Enter', () => {
    human('draft', '\r', B);
    report('draft');
    expect(mayHold()).toBe(true);
  });
});

describe('what puts no text into an empty box sets no mark', () => {
  const goesOut = async () => {
    written = '';
    void auto('note');
    await settle();
    expect([written, mayHold()]).toEqual(['note\r', false]);
  };

  it.each([['of the host', () => human(CLICK)], ['written by the terminal view', () => { noteMouse(T, CLICK); }]])('a click %s', async (_whose, click) => {
    click();
    await goesOut();
    // The next prompt is still known, and a click into it is not forgotten.
    human('draft', '\r');
    report('draft');
    expect(mayHold()).toBe(false);
    human('draft');
    click();
    human('\r');
    report('draft');
    expect(mayHold()).toBe(true);
  });

  it.each(['1', '9', 'y', 'n', 'Y', 'N', '\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1bOA', '\t', '\x1b[Z', '\x1b', '\r'])(
    'the key %j that answers a dialog', async (key) => {
      state = 'blocked';
      human(key, key);
      state = 'idle';
      expect(mayHold()).toBe(false);
      await settle();
      await goesOut();
      // It leaves a mark that is there.
      human('draft');
      state = 'blocked';
      human(key);
      state = 'idle';
      expect(mayHold()).toBe(true);
    },
  );

  it.each(['a', '12', '1a', ' ', '\x7f', '\x03', '\x1b[200~1\x1b[201~', '\x1b[H', 'yes'])('but any other key does while a dialog is open: %j', (key) => {
    state = 'blocked';
    human(key);
    expect(mayHold()).toBe(true);
  });

  it('nor do those keys when no dialog is open: there they do', () => {
    human('\x1b[A');
    expect(mayHold()).toBe(true);
  });
});

describe('automatic input in a Claude tab', () => {
  it('is counted for all that its sender holds back behind it', async () => {
    human('draft');
    let held = 3;
    const told = vi.fn();
    const stop = subscribeWaitingInput(told);
    void auto('one', { waitForBox: true, waitingCount: () => held });
    void auto('two', { waitForBox: true });
    await settle();
    expect(waitingInputCount(T)).toBe(4);
    told.mockClear();
    held = 5;
    waitingInputChanged();
    expect([waitingInputCount(T), told.mock.calls.length]).toEqual([6, 1]);
    stop();
  });

  it.each([
    ['a relay note', { source: 'agent' }], ['a scheduled run', { source: 'scheduler' }], ['term write', { source: 'ctl' }],
    ['a remote message', { source: 'telegram' }], ['raw bytes', { source: 'ctl', submit: false }],
  ] as [string, AutoInputOptions][])('waits behind a draft of the host, and goes out after the button: %s', async (_what, opts) => {
    human('draft');
    void auto('note', { ...opts, waitForBox: true });
    await settle(10 * MAX_WAIT_MS);
    expect(written).toBe('draft');
    confirmInputBoxEmpty(T);
    await settle();
    expect(written).toBe(opts.submit === false ? 'draftnote' : 'draftnote\r');
  });

  it('is refused after its time when its sender waits for an answer, also behind input that does not', async () => {
    human('draft');
    void auto('note', { waitForBox: true });
    const result = auto('write', { source: 'ctl' });
    await settle(MAX_WAIT_MS + 1_000);
    expect(await result).toEqual({ ok: false, reason: 'typing' });
    expect(written).toBe('draft');
  });

  it('keeps its order, and does not hold up a click', async () => {
    human('draft');
    void auto('one', { waitForBox: true });
    void auto('two', { waitForBox: true });
    await settle();
    void auto('click', { source: 'button', force: true, quietMs: 0 });
    await settle(2_000);
    expect(written).toBe('draftclick\r');
    // It went out with the draft.
    report('draftclick');
    await settle(10_000);
    expect(written).toBe('draftclick\rone\rtwo\r');
  });

  it('is counted while it waits, and no longer', async () => {
    const told = vi.fn();
    const stop = subscribeWaitingInput(told);
    expect(waitingInputCount(T)).toBe(0);
    human('draft');
    void auto('one', { waitForBox: true });
    void auto('two', { waitForBox: true });
    await settle(500);
    expect(waitingInputCount(T)).toBe(2);
    expect(told).toHaveBeenCalled();
    confirmInputBoxEmpty(T);
    expect(waitingInputCount(T)).toBe(0);
    await settle(10_000);
    expect([waitingInputCount(T), written]).toEqual([0, 'draftone\rtwo\r']);
    stop();
  });

  it('sets the mark when it was written and its Enter did not come, and its report ends it', async () => {
    const result: Promise<AutoInputResult> = auto('note', { beforeSubmit: () => false });
    await settle();
    expect((await result).ok).toBe(false);
    expect([written, mayHold()]).toEqual(['note', true]);
    human('\r');
    report('note');
    expect(mayHold()).toBe(false);
  });

  it('sets the mark when the host typed on behind the text whose Enter is owed', async () => {
    void auto('note', { submitDelayMs: 200 });
    await settle(100);
    state = 'blocked';
    await settle(500);
    state = 'idle';
    human('x');
    void auto('next', { waitForBox: true });
    await settle(60_000);
    expect([written, mayHold()]).toEqual(['notex', true]);
  });

  it('may still close the dialog of a limit', async () => {
    human('draft');
    state = 'blocked';
    void auto('\x1b', { source: 'model-fallback', submit: false, closeLimitDialog: true });
    await settle();
    expect(written).toBe('draft\x1b');
  });

  it('does not wait for the host’s text at a shell or in a tab whose agent reports nothing', async () => {
    cliType = undefined; state = undefined;
    human('half a comm');
    void auto('note');
    await settle();
    expect(written).toBe('half a commnote\r');
  });
});
