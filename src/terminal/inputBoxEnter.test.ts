// The host's Enter in a Claude tab: what has to be known before it counts as having sent the text in
// the input box. With the real input gate and the real choice of the submit key.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal, type ChatBindings } from './claudeSubmitKey';
import { confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf, markLeftover } from './inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost,setInputGateSubmitKeyResolver, writeHumanInput, type AutoInputOptions } from './inputGate';
import type { AgentTabState } from './programStatus';

const T = 'term-1';
let cliType = 'claude';
let state: AgentTabState | undefined = 'idle';
let running = true;
const human = (...keys: string[]) => keys.forEach((data) => writeHumanInput(T, data, () => {}));
const mayHold = () => inputBoxMayHoldText(T);
const bind = (chat: ChatBindings) => refreshClaudeSubmitKey(async () => ({ chat }), { force: true });

beforeEach(async () => {
  resetInputGate();
  resetClaudeSubmitKey();
  cliType = 'claude'; state = 'idle'; running = true;
  setInputGateHost({ getWriter: () => () => {}, getAgentState: () => state, isAgentRunning: () => running, getColumns: () => 100 });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType, state, agentRunning: running, text }));
  await bind({});
});
afterEach(() => { resetInputGate(); resetClaudeSubmitKey(); });

describe('Enter of the host in a Claude tab', () => {
  it('has sent the text when Claude Code is known to run, and Enter is its key for that', () => {
    human('draft', '\r');
    expect(mayHold()).toBe(false);
    state = 'working';
    human('more', '\r');
    expect(mayHold()).toBe(false);
  });

  it('proves nothing while nobody reports, as after a restart of the app', () => {
    state = undefined; running = false;
    human('draft', '\r');
    expect(mayHold()).toBe(true);
    markLeftover(T, 'Bob', 1);
    human('\r');
    expect(leftoverOf(T)?.name).toBe('Bob');
    human('\x03');
    expect([mayHold(), leftoverOf(T)?.name]).toEqual([true, 'Bob']);
    state = 'idle'; running = true;
    human('\x03');
    expect([mayHold(), leftoverOf(T)]).toEqual([false, undefined]);
  });

  it('proves nothing when it answers a dialog whose report was dropped as too old', () => {
    human('draft');
    state = 'blocked';
    human('\r');
    // XTerminal forgets the state after 10 minutes without a report and without output.
    state = undefined; running = false;
    human('\r');
    state = 'idle'; running = true;
    expect(mayHold()).toBe(true);
    human('\r');
    expect(mayHold()).toBe(false);
  });

  it.each([
    ['another key sends', { enter: 'chat:newline', 'shift+enter': 'chat:submit' }],
    ['a key sends that the app does not know', { enter: 'chat:newline', 'ctrl+s': 'chat:submit' }],
    ['nothing does', { enter: null }],
  ] as [string, ChatBindings][])('is a line break when %s', async (_what, chat) => {
    await bind(chat);
    human('draft', '\r');
    expect(mayHold()).toBe(true);
    human('\x15');
    expect(mayHold()).toBe(true);
    human('\x1b[13;2u');
    expect(mayHold()).toBe(!('shift+enter' in chat));
    confirmInputBoxEmpty(T);
    expect(mayHold()).toBe(false);
  });

  it('proves nothing before the key bindings could be read', () => {
    resetClaudeSubmitKey();
    human('draft', '\r');
    expect(mayHold()).toBe(true);
  });

  it('counts as before in other tabs, unless an agent runs there and Enter was changed in Claude Code', async () => {
    cliType = 'shell'; state = undefined; running = false;
    human('ls', '\r');
    expect(mayHold()).toBe(false);
    state = 'idle'; running = true;
    human('hi', '\r');
    expect(mayHold()).toBe(false);
    await bind({ enter: 'chat:newline', 'shift+enter': 'chat:submit' });
    human('hi', '\r');
    expect(mayHold()).toBe(true);
    human('\x03');
    running = false;
    human('ls', '\r');
    expect(mayHold()).toBe(false);
  });
});

describe('Ctrl+C of the host in a Claude tab', () => {
  it('has emptied the box when Claude Code is known to run, whatever key sends', async () => {
    await bind({ enter: 'chat:newline', 'ctrl+s': 'chat:submit' });
    human('draft', '\x03');
    expect(mayHold()).toBe(false);
  });

  it('proves nothing when it answers a dialog whose report was dropped as too old', () => {
    human('draft');
    state = undefined; running = false;
    human('\x03');
    state = 'idle'; running = true;
    expect(mayHold()).toBe(true);
    human('\x03');
    expect(mayHold()).toBe(false);
  });

  it('leaves the text of a guest marked when nobody knows what it did while that was written', async () => {
    vi.useFakeTimers();
    const guest = async () => {
      void queueAutoInput(T, 'hello', { source: 'collab', guestName: 'Bob', submitDelayMs: 200, quietMs: 0 });
      await vi.advanceTimersByTimeAsync(100);
      human('\x03');
      await vi.advanceTimersByTimeAsync(500);
    };
    await guest();
    expect(leftoverOf(T)).toBeUndefined();
    state = undefined; running = false;
    await guest();
    expect(leftoverOf(T)?.name).toBe('Bob');
    vi.useRealTimers();
  });

  it('counts as before at a shell', () => {
    cliType = 'shell'; state = undefined; running = false;
    human('ls', '\x03');
    expect(mayHold()).toBe(false);
  });
});

describe('a dialog that may be open unseen, because the report of it was dropped as too old', () => {
  let written = '';
  const write = (data: string) => { written += data; };
  const lose = () => { state = undefined; running = false; };
  const clear = () => queueAutoInput(T, '\x15', { source: 'button', submit: false, force: true, quietMs: 0 });
  beforeEach(() => {
    vi.useFakeTimers();
    written = '';
    setInputGateHost({ getWriter: () => write, getAgentState: () => state, isAgentRunning: () => running, getColumns: () => 100 });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('gets no Ctrl+U from the click that clears a guest’s text, and the mark stays', async () => {
    markLeftover(T, 'Bob', 1);
    lose();
    const refused = clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await refused).toEqual({ ok: false, reason: 'blocked' });
    expect([written, leftoverOf(T)?.name]).toEqual(['', 'Bob']);
    state = 'idle'; running = true;
    void clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(written).toMatch(/^\x15+$/);
    expect(leftoverOf(T)).toBeUndefined();
  });

  it('ends the presses when the report goes away in the middle of them', async () => {
    markLeftover(T, 'Bob', 1);
    const stopped = clear();
    await vi.advanceTimersByTimeAsync(50);
    lose();
    const before = written;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stopped).toEqual({ ok: false, reason: 'blocked' });
    expect([written, leftoverOf(T)?.name]).toEqual([before, 'Bob']);
  });

  it.each([
    ['a guest’s text', { source: 'collab', guestName: 'Bob' }], ['a note of the app', { source: 'agent' }],
  ] as [string, AutoInputOptions][])('may have got the held Ctrl+U, so the held Enter does not send %s', async (_whose, opts) => {
    const during = async () => {
      written = '';
      void queueAutoInput(T, 'hello', { ...opts, submitDelayMs: 200, quietMs: 0, beforeSubmit: () => false });
      await vi.advanceTimersByTimeAsync(100);
      writeHumanInput(T, '\x15', write);
      writeHumanInput(T, 'mine\r', write);
      await vi.advanceTimersByTimeAsync(500);
      return written;
    };
    expect(await during()).toBe('hello\x15mine\r');
    lose();
    expect(await during()).toBe('hello\x15mine');
  });
});
