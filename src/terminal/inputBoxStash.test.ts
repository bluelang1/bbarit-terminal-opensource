// Ctrl+S in Claude Code puts the draft away, and Claude puts it back into the box right after a later prompt
// was sent, without a key for it. The app does not follow where it is: after one Ctrl+S in a tab every Enter
// there sets the mark, and only the host's button ends it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachInputBox, confirmInputBoxEmpty, dropInputBox, inputBoxMayHoldText, isStashUsed, knownTextOf, promptReported,
} from './inputBox';
import {
  queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput, type AutoInputOptions,
} from './inputGate';

const T = 'term-1';
const STASH = '\x13';
const FLAG = `octo-input-box-stash-used:${T}`;
let written = '';
let state: 'idle' | 'blocked' = 'idle';
let isAgentTab = true;
const write = (data: string) => { written += data; };
const human = (...typed: string[]) => typed.forEach((data) => writeHumanInput(T, data, write));
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const guest = () => queueAutoInput(T, 'GUEST', {
  source: 'collab', origin: 'foreign', guestName: 'Bob', submitDelayMs: 200, maxWaitMs: 0,
});
const app = async (text: string, opts: Partial<AutoInputOptions> = {}) => {
  const res = queueAutoInput(T, text, { source: 'agent', origin: 'own', ...opts });
  await settle();
  expect((await res).ok).toBe(true);
};
const start = () => {
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isAgentRunning: () => true, isBracketedPaste: () => false });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', presses: 1, isClaudeTab: true, ...(isAgentTab ? { needsReport: true } : {}) }));
};
/** The app is started again. The terminal goes on, and is not attached yet. */
const restart = () => { resetInputGate(); start(); };
const guestIsHeld = async () => {
  await settle();
  const before = written;
  const res = guest();
  await settle();
  expect([await res, written]).toEqual([{ ok: false, reason: 'typing' }, before]);
};
const send = (text: string) => { human(...text, '\r'); promptReported(T, { text }); };

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  written = '';
  state = 'idle';
  isAgentTab = true;
  start();
  confirmInputBoxEmpty(T);
});
afterEach(() => { resetInputGate(); localStorage.clear(); vi.useRealTimers(); });

describe('after a Ctrl+S in an agent tab', () => {
  it('no report ends the mark, however often: each Enter needs the button again', async () => {
    human('d', 'r', STASH);
    for (const text of ['hi', 'ok', 'go']) {
      confirmInputBoxEmpty(T);
      expect(inputBoxMayHoldText(T)).toBe(false);
      send(text);
      expect(inputBoxMayHoldText(T)).toBe(true);
    }
    await guestIsHeld();
  });

  it('pressed between a restart and the attach', async () => {
    human('d', 'r');
    restart();
    human(STASH);
    attachInputBox(T);
    confirmInputBoxEmpty(T);
    send('hi');
    await guestIsHeld();
  });

  it('with a late report of a prompt from before it, after an Enter that sent nothing', async () => {
    human('A', '\r', 'd', 'r', STASH, '\r');
    promptReported(T, { text: 'A' });
    confirmInputBoxEmpty(T);
    send('hi');
    await guestIsHeld();
  });

  it('with an Enter that only picked an entry of a menu', async () => {
    human('d', 'r', STASH);
    confirmInputBoxEmpty(T);
    human('/', 'm', '\r');
    // Claude has started by itself.
    promptReported(T, { text: 'go on' });
    confirmInputBoxEmpty(T);
    send('hi');
    await guestIsHeld();
  });

  it('in an empty box in which nobody has typed: an older draft may have been put away', async () => {
    human(STASH);
    expect([localStorage.getItem(FLAG), inputBoxMayHoldText(T)]).toEqual(['1', true]);
    confirmInputBoxEmpty(T);
    send('hi');
    await guestIsHeld();
  });

  it('an Enter alone sets the mark, also one that answers a dialog', () => {
    human(STASH);
    for (const next of ['idle', 'blocked'] as const) {
      confirmInputBoxEmpty(T);
      state = next;
      human('\r');
      expect(inputBoxMayHoldText(T)).toBe(true);
    }
  });

  it('pressed while a dialog was open counts, too: its report may be an old one', () => {
    state = 'blocked';
    human(STASH);
    expect(isStashUsed(T)).toBe(true);
  });

  it('a prompt of the app, or of a guest, sets the mark', async () => {
    human('d', 'r', STASH);
    confirmInputBoxEmpty(T);
    await settle();
    await app('note');
    promptReported(T, { text: 'note', isApps: true });
    await guestIsHeld();
    confirmInputBoxEmpty(T);
    const res = guest();
    await settle();
    expect((await res).ok).toBe(true);
    promptReported(T, { text: 'GUEST', isApps: true });
    await guestIsHeld();
  });

  it('an Enter of the app sets it as raw bytes and into a dialog, too', async () => {
    human(STASH);
    await settle();
    confirmInputBoxEmpty(T);
    await app('x\r', { submit: false });
    expect(inputBoxMayHoldText(T)).toBe(true);
    confirmInputBoxEmpty(T);
    state = 'blocked';
    await app('', { force: true });
    expect(inputBoxMayHoldText(T)).toBe(true);
    confirmInputBoxEmpty(T);
    await app('\r', { force: true, submit: false });
    expect(inputBoxMayHoldText(T)).toBe(true);
  });

  it('the app presses it', async () => {
    await app(STASH, { submit: false });
    expect(isStashUsed(T)).toBe(true);
    confirmInputBoxEmpty(T);
    send('hi');
    await guestIsHeld();
  });

  it('a draft typed after the Enter still holds the notes of the app, and they go on when it is sent', async () => {
    human('d', 'r', STASH);
    send('hi');
    expect(knownTextOf(T)).toBeNull();
    human('n', 'e', 'w');
    expect(knownTextOf(T)).toBe('mixed');
    human('\r');
    expect([inputBoxMayHoldText(T), knownTextOf(T)]).toEqual([true, null]);
  });

  it.each<[string, () => Promise<void>]>([
    ['here, by the app into a dialog', async () => { state = 'blocked'; await app(STASH, { submit: false, force: true }); state = 'idle'; }],
    ['in another window', async () => { localStorage.setItem(FLAG, '1'); }],
  ])('the report of a prompt that was sent just before does not end the mark: %s', async (_where, stash) => {
    human('h', 'i', '\r');
    await stash();
    promptReported(T, { text: 'hi' });
    expect(inputBoxMayHoldText(T)).toBe(true);
    await guestIsHeld();
  });

  it('is remembered when the app is started again', async () => {
    human('d', STASH);
    confirmInputBoxEmpty(T);
    restart();
    attachInputBox(T);
    expect(inputBoxMayHoldText(T)).toBe(false);
    send('hi');
    await guestIsHeld();
  });

  it('is remembered when nothing can be saved', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    human(STASH);
    set.mockRestore();
    expect(isStashUsed(T)).toBe(true);
  });

  it.each([['a new shell', true], ['closing the tab', false]])('is forgotten with %s', (_what, isNewShell) => {
    human('d', STASH);
    expect(localStorage.getItem(FLAG)).toBe('1');
    dropInputBox(T, isNewShell);
    expect([isStashUsed(T), localStorage.getItem(FLAG)]).toEqual([false, null]);
    send('hi');
    expect(inputBoxMayHoldText(T)).toBe(false);
  });
});

it('at a shell Ctrl+S only stops the output: nothing is remembered', () => {
  isAgentTab = false;
  human('l', 's', STASH, '\r');
  expect([isStashUsed(T), localStorage.getItem(FLAG), inputBoxMayHoldText(T)]).toEqual([false, null, false]);
});

it('without a Ctrl+S the report ends the mark', () => {
  send('hi');
  expect(inputBoxMayHoldText(T)).toBe(false);
});
