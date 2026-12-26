// The host's Enter, and what is known about the key that sends. With the real input gate and the real
// choice of the submit key. What a report of Claude Code does: inputBoxReport.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal, type ChatBindings } from './claudeSubmitKey';
import { confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf, markLeftover } from './inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from './inputGate';
import type { AgentTabState } from './programStatus';

const T = 'term-1';
let cliType = 'claude';
let state: AgentTabState | undefined = 'idle';
let running = true;
let written = '';
const write = (data: string) => { written += data; };
const human = (...keys: string[]) => keys.forEach((data) => writeHumanInput(T, data, write));
const mayHold = () => inputBoxMayHoldText(T);
const bind = (chat: ChatBindings) => refreshClaudeSubmitKey(async () => ({ chat }), { force: true });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  resetInputGate();
  resetClaudeSubmitKey();
  cliType = 'claude'; state = 'idle'; running = true; written = '';
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isAgentRunning: () => running, getColumns: () => 100 });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType, state, agentRunning: running, text }));
  await bind({});
});
afterEach(() => { resetInputGate(); resetClaudeSubmitKey(); vi.useRealTimers(); });

describe('Enter of the host', () => {
  it.each([
    ['another key sends', { enter: 'chat:newline', 'shift+enter': 'chat:submit' }],
    ['a key sends that the app does not know', { enter: 'chat:newline', 'ctrl+s': 'chat:submit' }],
    ['nothing does', { enter: null }],
    ['it is the key that sends', {}],
  ] as [string, ChatBindings][])('leaves it to the host to say that the box is empty, without a report: %s', async (_what, chat) => {
    await bind(chat);
    human('draft', '\r', '\x1b[13;2u');
    expect(mayHold()).toBe(true);
    confirmInputBoxEmpty(T);
    expect(mayHold()).toBe(false);
  });

  it('puts nothing into an empty box when it is the key that sends, and may when it is a line break', async () => {
    human('\r');
    expect(mayHold()).toBe(false);
    await bind({ enter: 'chat:newline', 'shift+enter': 'chat:submit' });
    human('\r');
    expect(mayHold()).toBe(true);
  });

  it('has sent the text in a tab of another agent and at a shell', () => {
    cliType = 'codex'; state = undefined; running = false;
    human('hi', '\r');
    expect(mayHold()).toBe(false);
    // An agent that reports its state may be Claude Code, started by hand.
    state = 'idle'; running = true;
    human('hi', '\r');
    expect(mayHold()).toBe(true);
  });
});

describe('a dialog that may be open unseen, because the report of it was dropped as too old', () => {
  const lose = () => { state = undefined; running = false; };
  const clear = () => queueAutoInput(T, '\x15', { source: 'button', submit: false, force: true, quietMs: 0 });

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
    expect(leftoverOf(T)?.name).toBe('Bob');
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
});
