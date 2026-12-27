// `term write` and `agent send`: the answer comes before the bridge cuts the request, and what was called
// "not sent" is never typed, so that a second try does not send it twice. With the real input gate.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CTL_REPLY_MS, queueCtlInput } from './ctlInput';
import { markLeftover, promptReported } from './inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput, type AutoInputOptions } from './inputGate';
import type { AgentTabState } from './programStatus';

const T = 'term-1';
const ESC = '\x1b';
let written = '';
let state: AgentTabState = 'idle';
const write = (data: string) => { written += data; };
const human = (...keys: string[]) => keys.forEach((key) => writeHumanInput(T, key, write));
const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** The answer, or undefined while there is none. */
const ctl = (text: string, opts: Partial<AutoInputOptions> = {}, spentMs = 0) => {
  const call: { reply?: Awaited<ReturnType<typeof queueCtlInput>> } = {};
  void queueCtlInput(T, text, { source: 'ctl', origin: 'own', ...opts }, spentMs).then((reply) => { call.reply = reply; });
  return call;
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  written = ''; state = 'idle';
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isAgentRunning: () => true });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', needsReport: true }));
});
afterEach(() => { resetInputGate(); vi.useRealTimers(); });

it('behind a draft it is refused at once, says why, and a second try types it once', async () => {
  human('abc');
  const first = ctl('deploy');
  await settle(1);
  expect(first.reply).toMatchObject({ ok: false, reason: 'typing' });
  expect(first.reply).toHaveProperty('error', expect.stringMatching(/in the input box.*nothing was sent.*--force/));
  human('\r');
  promptReported(T, { text: 'abc' });
  await settle(30_000);
  expect(written).toBe('abc\r');
  const second = ctl('deploy');
  await settle(3_000);
  expect([second.reply, written]).toEqual([{ ok: true }, 'abc\rdeploy\r']);
});

it('while somebody types it is refused before the bridge cuts it, and not typed later', async () => {
  human(ESC);
  const call = ctl('deploy');
  for (let i = 0; i < 4; i += 1) { await settle(990); human('x'); }
  expect(call.reply).toBeUndefined();
  await settle(CTL_REPLY_MS - 4 * 990);
  expect(call.reply).toMatchObject({ ok: false, reason: 'typing', error: expect.stringContaining('user is typing') });
  await settle(60_000);
  expect(written).toBe(`${ESC}xxxx`);
});

it('in a tab that has not started it says so, and types nothing when the tab starts later', async () => {
  let isStarted = false;
  setInputGateHost({ getWriter: () => (isStarted ? write : null), getAgentState: () => state, isAgentRunning: () => true });
  // Where Enter is a line break, too: the tab is not in another window.
  for (const isNotSending of [undefined, true] as const) {
    setInputGateSubmitKeyResolver(() => ({ key: '\r', needsReport: true, isNotSending }));
    const call = ctl('deploy');
    await settle(CTL_REPLY_MS - 1);
    expect(call.reply).toBeUndefined();
    await settle(1);
    expect(call.reply).toMatchObject({ ok: false, reason: 'no-writer', error: expect.stringMatching(/not started yet: nothing was sent/) });
    isStarted = true;
    await settle(60_000);
    expect(written).toBe('');
    isStarted = false;
  }
});

it('goes out when nobody has typed for 3 seconds', async () => {
  human(ESC);
  const call = ctl('ls', { submitDelayMs: 200 });
  await settle(CTL_REPLY_MS - 1);
  expect([call.reply, written]).toEqual([{ ok: true }, `${ESC}ls\r`]);
});

it('behind other automatic input that takes long it is refused, too, and not typed later', async () => {
  // Its Enter comes after 5 seconds.
  void queueAutoInput(T, 'L'.repeat(12_000), { source: 'agent', origin: 'own' });
  await settle(10);
  const call = ctl('deploy', {}, 1_000);
  await settle(CTL_REPLY_MS - 1_000);
  expect(call.reply).toMatchObject({ ok: false, reason: 'typing', error: expect.stringContaining('other automatic input') });
  await settle(60_000);
  expect(written.replace(/L+/, 'L')).toBe('L\r');
});

it('a long text is answered while it is typed, and is not called refused', async () => {
  const call = ctl('L'.repeat(12_000));
  await settle(CTL_REPLY_MS);
  expect(call.reply).toMatchObject({ ok: true, note: expect.stringContaining('do not send it again') });
  await settle(5_000);
  expect(written.replace(/L+/, 'L')).toBe('L\r');
});

it('in a window whose timers are late nothing is typed after the time is up', async () => {
  human(ESC);
  const call = ctl('deploy');
  await settle(1_000);
  // The clock went on, and the timer that ends the wait is still to come.
  vi.setSystemTime(Date.now() + 10_000);
  await settle(60_000);
  expect(written).toBe(ESC);
  expect(call.reply).toMatchObject({ ok: false, reason: 'typing', error: expect.stringContaining('nothing was sent') });
});

it('does not promise the Enter of a text that is still being typed', async () => {
  const call = ctl('L'.repeat(12_000));
  await settle(CTL_REPLY_MS);
  expect(call.reply).toHaveProperty('note', expect.stringMatching(/its Enter should follow.*check the tab/));
});

it('forced, it goes along with a draft, but not with the text of a guest', async () => {
  human('abc');
  await settle(3_000);
  const along = ctl('d', { force: true });
  await settle(3_000);
  expect([along.reply, written]).toEqual([{ ok: true }, 'abcd\r']);
  markLeftover(T, 'Bob', 1);
  const refused = ctl('e', { force: true });
  await settle(1);
  expect(refused.reply).toMatchObject({ ok: false, error: expect.not.stringContaining('--force') });
  await settle(60_000);
  expect(written).toBe('abcd\r');
});

it('says what an approval dialog did to it', async () => {
  const owed = ctl('one');
  await settle(10);
  state = 'blocked';
  await settle(2_000);
  expect(owed.reply).toMatchObject({ ok: false, reason: 'blocked', error: expect.stringContaining('do not send it again') });
  const refused = ctl('two');
  await settle(1);
  expect(refused.reply).toEqual({ ok: false, reason: 'blocked', error: 'agent is waiting for input' });
});
