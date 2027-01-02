// A Claude tab in a window of its own, with Enter bound to a line break: the main window does not know what
// runs there, so all it could press is a plain Enter, which sends nothing. It must not say that it did.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from './claudeSubmitKey';
import { queueCtlInput } from './ctlInput';
import { attachInputBox, confirmInputBoxEmpty, notePoppedOut } from './inputBox';
import {
  autoInputRefusalMessage, queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, waitingInputCount, type AutoInputOptions,
} from './inputGate';

const T = 'term-1';
const SENDS = '\x1b[13;2u';
let written = '';
let isHere = false;
let isKnown = false;
let cliType = 'claude';
const write = (data: string) => { written += data; };
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const auto = (text: string, opts: Partial<AutoInputOptions> = {}) => (
  queueAutoInput(T, text, { source: 'agent', origin: 'own', submitDelayMs: 200, fallbackWrite: write, ...opts })
);
const ctl = (text: string, opts: Partial<AutoInputOptions> = {}) => (
  queueCtlInput(T, text, { source: 'ctl', origin: 'own', submitDelayMs: 200, fallbackWrite: write, ...opts })
);
const bindEnterToNewline = () => refreshClaudeSubmitKey(
  async () => ({ chat: { enter: 'chat:newline', 'shift+enter': 'chat:submit' } }), { force: true },
);
/** The main window shows it again, and knows the agent once the output was replayed. */
const bringBack = () => { isHere = true; };
const attach = () => { isKnown = true; attachInputBox(T); };

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  written = ''; isHere = false; isKnown = false; cliType = 'claude';
  setInputGateHost({
    getWriter: () => (isHere ? write : null), getAgentState: () => (isKnown ? 'idle' : undefined), isAgentRunning: () => isKnown,
  });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType, state: isKnown ? 'idle' : undefined, agentRunning: isKnown, text }));
  confirmInputBoxEmpty(T);
  notePoppedOut(T);
  await bindEnterToNewline();
});
afterEach(() => { resetInputGate(); resetClaudeSubmitKey(); localStorage.clear(); vi.useRealTimers(); });

it.each([['term write', {}], ['term write --force', { force: true }]])('%s is refused at once and says why', async (_what, opts) => {
  const reply = ctl('deploy', opts);
  await settle(1);
  expect(await Promise.race([reply, Promise.resolve('no answer')])).toMatchObject({
    ok: false, reason: 'elsewhere', error: expect.stringMatching(/open in another window.*nothing was sent/),
  });
  await settle(60_000);
  expect(written).toBe('');
});

it.each([['a note', { waitForBox: true }], ['a scheduled run', { source: 'scheduler' as const }]])(
  '%s waits until the tab is back and attached, and is sent once with the right key', async (_what, opts) => {
    const sent = auto('note', opts);
    await settle(120_000);
    expect([written, waitingInputCount(T)]).toEqual(['', 1]);
    bringBack();
    await settle();
    // Here, but nobody knows yet which agent runs in it.
    expect(written).toBe('');
    attach();
    await settle();
    expect([(await sent).ok, written, waitingInputCount(T)]).toEqual([true, `note${SENDS}`, 0]);
  },
);

it('what does not wait for that is refused with the reason, and is not typed later', async () => {
  const message = auto('hello', { source: 'telegram', maxWaitMs: 20_000 });
  const click = auto('/clear', { source: 'button', force: true });
  await settle(21_000);
  expect([await message, await click]).toEqual([{ ok: false, reason: 'elsewhere' }, { ok: false, reason: 'elsewhere' }]);
  expect(autoInputRefusalMessage('elsewhere')).toContain('다른 창');
  bringBack(); attach();
  await settle(60_000);
  expect(written).toBe('');
});

it('a tab that moves away between the text and its Enter is not called ok', async () => {
  isHere = true; attach();
  const reply = ctl('deploy', { submitDelayMs: 1_000 });
  await settle(500);
  isHere = false; isKnown = false;
  notePoppedOut(T);
  await settle();
  expect(await reply).toMatchObject({ ok: false, reason: 'elsewhere', error: expect.stringMatching(/was typed, but Enter was not pressed.*do not send it again/) });
  expect(written).toBe('deploy');
});

describe('text of a guest', () => {
  const guest = () => auto('GUEST', { source: 'collab', origin: 'foreign', guestName: 'Bob', maxWaitMs: 1_000 });
  beforeEach(() => refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true }));

  it('is not typed there, also when Enter sends, until the tab is back and attached', async () => {
    const away = guest();
    await settle();
    bringBack();
    const notAttached = guest();
    await settle();
    expect([await away, await notAttached, written]).toEqual([{ ok: false, reason: 'elsewhere' }, { ok: false, reason: 'elsewhere' }, '']);
    attach();
    confirmInputBoxEmpty(T);
    const back = guest();
    await settle();
    expect([(await back).ok, written]).toEqual([true, 'GUEST\r']);
  });

  it('gets no Enter when the tab goes there after it was typed', async () => {
    isHere = true; attach();
    confirmInputBoxEmpty(T);
    const moved = guest();
    await settle(50);
    isHere = false;
    notePoppedOut(T);
    await settle();
    expect([await moved, written]).toEqual([{ ok: false, reason: 'elsewhere', written: true }, 'GUEST']);
  });
});

it('goes there as before when Enter sends, when no Claude runs there, when the caller knows the key, or without an Enter', async () => {
  const own = auto('brief', { submitKey: SENDS });
  await settle();
  const raw = auto('raw', { submit: false });
  await settle();
  cliType = 'codex';
  const codex = auto('codex');
  await settle();
  cliType = 'claude';
  await refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true });
  confirmInputBoxEmpty(T);
  const plain = auto('plain');
  await settle();
  expect([await own, await raw, await codex, await plain].map((r) => r.ok)).toEqual([true, true, true, true]);
  expect(written).toBe(`brief${SENDS}rawcodex\rplain\r`);
});
