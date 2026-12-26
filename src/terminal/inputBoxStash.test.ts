// Ctrl+S in Claude Code puts the draft away, and Claude puts it back into the box right after the next prompt
// was sent. So the box can be empty, as the host says, and hold text again without a key for it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachInputBox, confirmInputBoxEmpty, dropInputBox, inputBoxMayHoldText, knownTextOf, promptReported } from './inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from './inputGate';

const T = 'term-1';
const STASH = '\x13';
let written = '';
const write = (data: string) => { written += data; };
const human = (...typed: string[]) => typed.forEach((data) => writeHumanInput(T, data, write));
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const guest = () => queueAutoInput(T, 'GUEST', {
  source: 'collab', origin: 'foreign', guestName: 'Bob', submitDelayMs: 200, maxWaitMs: 0,
});
const start = () => {
  setInputGateHost({ getWriter: () => write, getAgentState: () => 'idle', isAgentRunning: () => true, isBracketedPaste: () => false });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', presses: 1, needsReport: true }));
};
const guestIsHeld = async () => {
  await settle();
  const before = written;
  const res = guest();
  await settle();
  expect([await res, written]).toEqual([{ ok: false, reason: 'typing' }, before]);
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  written = '';
  start();
  confirmInputBoxEmpty(T);
});
afterEach(() => { resetInputGate(); localStorage.clear(); vi.useRealTimers(); });

describe('a draft that was put away with Ctrl+S', () => {
  it('is back after the next prompt of the host, also when the button was pressed before it', async () => {
    human('d', 'r', 'a', 'f', 't', STASH);
    confirmInputBoxEmpty(T);
    expect(inputBoxMayHoldText(T)).toBe(false);
    human('h', 'i', '\r');
    promptReported(T, { text: 'hi' });
    expect([inputBoxMayHoldText(T), knownTextOf(T)]).toEqual([true, null]);
    await guestIsHeld();
    // Once: it is not away any more.
    confirmInputBoxEmpty(T);
    human('o', 'k', '\r');
    promptReported(T, { text: 'ok' });
    expect(inputBoxMayHoldText(T)).toBe(false);
  });

  it('is back after a prompt that the app sent', async () => {
    human('d', 'r', 'a', 'f', 't', STASH);
    confirmInputBoxEmpty(T);
    await settle();
    const first = guest();
    await settle();
    expect((await first).ok).toBe(true);
    promptReported(T, { text: 'GUEST', isApps: true });
    expect(inputBoxMayHoldText(T)).toBe(true);
    await guestIsHeld();
  });

  it('keeps the mark without the button, too', async () => {
    human('d', 'r', 'a', 'f', 't', STASH);
    await guestIsHeld();
    human('h', 'i', '\r');
    promptReported(T, { text: 'hi' });
    expect(inputBoxMayHoldText(T)).toBe(true);
  });

  it('is still away after an Enter in the empty box, which sends nothing', () => {
    human('d', STASH);
    confirmInputBoxEmpty(T);
    human('\r');
    confirmInputBoxEmpty(T);
    human('h', 'i', '\r');
    promptReported(T, { text: 'hi' });
    expect(inputBoxMayHoldText(T)).toBe(true);
  });

  it('is still away after an Enter that only picked an entry of a menu: only a report proves that a prompt was sent', async () => {
    human('d', 'r', 'a', 'f', 't', STASH);
    confirmInputBoxEmpty(T);
    human('/', 'm', '\r');
    expect(inputBoxMayHoldText(T)).toBe(true);
    confirmInputBoxEmpty(T);
    human('h', 'i', '\r');
    promptReported(T, { text: 'hi' });
    expect([inputBoxMayHoldText(T), knownTextOf(T)]).toEqual([true, null]);
    await guestIsHeld();
  });

  it('is still away after the late report of a prompt from before it', () => {
    human('a', '\r', 'd', STASH);
    confirmInputBoxEmpty(T);
    promptReported(T, { text: 'a' });
    confirmInputBoxEmpty(T);
    human('/', '\r');
    confirmInputBoxEmpty(T);
    human('h', 'i', '\r');
    promptReported(T, { text: 'hi' });
    expect(inputBoxMayHoldText(T)).toBe(true);
  });

  it('is back when the button was pressed between the Enter and the report', () => {
    human('d', STASH);
    confirmInputBoxEmpty(T);
    human('h', 'i', '\r');
    confirmInputBoxEmpty(T);
    promptReported(T, { text: 'hi' });
    expect(inputBoxMayHoldText(T)).toBe(true);
  });

  it('comes back with another Ctrl+S in the empty box', () => {
    human('d', STASH);
    confirmInputBoxEmpty(T);
    human(STASH);
    expect(inputBoxMayHoldText(T)).toBe(true);
  });

  it('is remembered when the app is started again', () => {
    human('d', STASH);
    confirmInputBoxEmpty(T);
    resetInputGate();
    start();
    attachInputBox(T);
    expect(inputBoxMayHoldText(T)).toBe(false);
    human('h', 'i', '\r');
    promptReported(T, { text: 'hi' });
    expect(inputBoxMayHoldText(T)).toBe(true);
  });

  it.each([['a new shell', true], ['closing the tab', false]])('is forgotten with %s', (_what, isNewShell) => {
    human('d', STASH);
    dropInputBox(T, isNewShell);
    human('h', 'i', '\r');
    promptReported(T, { text: 'hi' });
    expect(inputBoxMayHoldText(T)).toBe(false);
  });
});

it('Ctrl+S in an empty box without a mark changes nothing', () => {
  human(STASH);
  expect(inputBoxMayHoldText(T)).toBe(false);
  human('h', 'i', '\r');
  promptReported(T, { text: 'hi' });
  expect(inputBoxMayHoldText(T)).toBe(false);
});
