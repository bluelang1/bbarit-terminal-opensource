// What may be in the input box of a terminal: text of the host, or text of a guest that was not
// sent. With the real input gate, which feeds it and keeps every automatic writer behind it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf, markLeftover, subscribeInputBox,
} from './inputBox';
import {
  BEFORE_SUBMIT_LIMIT_MS, cancelPendingUnsent, disposeInputGate, dropQueuedAutoInput, MAX_WAIT_MS, pendingUnsentText,
  queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput, type AutoInputOptions,
} from './inputGate';
import type { AgentTabState } from './programStatus';

const T = 'term-1';
let written = '';
let state: AgentTabState | undefined = 'idle';
let running = true;
const write = (data: string) => { written += data; };
const human = (data: string) => writeHumanInput(T, data, write);
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetInputGate();
  written = ''; state = 'idle'; running = true;
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isBracketedPaste: () => false, isAgentRunning: () => running, getColumns: () => 100 });
});
afterEach(() => { resetInputGate(); vi.useRealTimers(); });

describe('the host’s text in the box', () => {
  it.each([
    'a', '\x1b[A', '\x1bOB', '\x12', '\x10', '\x0e', '\t', '\x7f', '\x1b', ' ', '\n', '\x1b[13;2u', '\x1b[200~a\rb\x1b[201~',
    'a\rb', '\x15a', '\\\r', 'a\\\x1b[F\r', '\x1b[200~a\\\x1b[201~\r',
  ])('may be there after %j', (keys) => {
    human(keys);
    expect(inputBoxMayHoldText(T)).toBe(true);
  });
  it.each(['\r', 'a\r', 'a\r\n', '\x03', '\x15', 'a\\b\r', 'a\\\rb\r', '\x1b[200~a\rb\x1b[201~\r'])('is not there after %j', (keys) => {
    human('x');
    human(keys);
    expect(inputBoxMayHoldText(T)).toBe(false);
  });
  it('is not there at first, nor after reports of the mouse and the focus', () => {
    human('\x1b[<0;1;1M');
    human('\x1b[I');
    expect(inputBoxMayHoldText(T)).toBe(false);
  });
  it('remembers a paste and a backslash from one write to the next', () => {
    human('\x1b[200~a');
    human('\r');
    human('b\x1b[201~');
    expect(inputBoxMayHoldText(T)).toBe(true);
    human('\\');
    human('\r');
    expect(inputBoxMayHoldText(T)).toBe(true);
    human('\r');
    expect(inputBoxMayHoldText(T)).toBe(false);
  });
  it('goes out with the key that sends, where Enter is a line break', () => {
    setInputGateSubmitKeyResolver(() => '\x1b[13;2u');
    human('a\r');
    expect(inputBoxMayHoldText(T)).toBe(true);
    human('\x1b[13;2u');
    expect(inputBoxMayHoldText(T)).toBe(false);
  });
  it('stays while Enter or Ctrl+C answers a dialog', () => {
    human('half a tho');
    state = 'blocked';
    human('\r');
    human('\x03');
    expect(inputBoxMayHoldText(T)).toBe(true);
    // Nothing gets into an empty box by that either.
    confirmInputBoxEmpty(T);
    human('\r');
    expect(inputBoxMayHoldText(T)).toBe(false);
  });
  it('is asked for by nobody else: automatic input changes nothing, a click that puts text there does', async () => {
    void queueAutoInput(T, 'note', { source: 'agent' });
    void queueAutoInput(T, 'raw', { source: 'ctl', submit: false });
    void queueAutoInput(T, 'run', { source: 'button', force: true, quietMs: 0 });
    void queueAutoInput(T, '\r', { source: 'button', submit: false, force: true, quietMs: 0 });
    await settle(20_000);
    expect(inputBoxMayHoldText(T)).toBe(false);
    void queueAutoInput(T, '/some/file ', { source: 'button', submit: false, force: true, quietMs: 0 });
    await settle();
    expect(inputBoxMayHoldText(T)).toBe(true);
  });
  it('may be there when the terminal is attached again, and the host can say it is not', () => {
    const told = vi.fn();
    const stop = subscribeInputBox(told);
    window.dispatchEvent(new CustomEvent('octo-pty-recovered', { detail: { terminalId: T } }));
    expect(inputBoxMayHoldText(T)).toBe(true);
    confirmInputBoxEmpty(T);
    expect(inputBoxMayHoldText(T)).toBe(false);
    expect(told).toHaveBeenCalledTimes(2);
    stop();
  });
  it('is forgotten with the terminal', () => {
    human('a');
    markLeftover(T, 'Bob', 1);
    disposeInputGate(T);
    expect([inputBoxMayHoldText(T), leftoverOf(T)]).toEqual([false, undefined]);
  });
});

describe('text of a guest without its Enter', () => {
  const guest = (more: Partial<AutoInputOptions> = {}) =>
    queueAutoInput(T, 'hello', { source: 'collab', guestName: 'Bob', submitDelayMs: 200, maxWaitMs: 0, ...more });
  const refuse = async () => { void guest({ beforeSubmit: () => false }); await settle(500); };
  /** The dialog opens after the text and before Enter. */
  const owe = async (beforeSubmit: AutoInputOptions['beforeSubmit'] = () => true) => {
    const result = guest({ beforeSubmit });
    await settle(100);
    state = 'blocked';
    await settle(500);
    expect(pendingUnsentText(T)).toBe('hello');
    return result;
  };

  it('is marked when its Enter is refused, and not when it is sent', async () => {
    void guest({ beforeSubmit: () => true });
    await settle(500);
    expect([written, leftoverOf(T)]).toEqual(['hello\r', undefined]);
    await refuse();
    expect(written).toBe('hello\rhello');
    expect(leftoverOf(T)).toMatchObject({ from: 'collab', name: 'Bob' });
  });

  it.each([
    ['agent', {}], ['scheduler', {}], ['telegram', {}], ['ctl', { submit: false }], ['ctl', { force: true }],
    ['button', { force: true, quietMs: 0 }], ['collab', { guestName: 'Eve' }],
  ] as [AutoInputOptions['source'], Partial<AutoInputOptions>][])('keeps a writer out: %s %j', async (source, more) => {
    await refuse();
    const result = queueAutoInput(T, 'note', { source, ...more });
    await settle(MAX_WAIT_MS + 1_000);
    expect(await result).toEqual({ ok: false, reason: 'typing' });
    expect(written).toBe('hello');
  });

  it.each(['\r', '\x03', '\x15'])('is gone after the host’s %j, and what waited goes on', async (key) => {
    await refuse();
    void queueAutoInput(T, 'note', { source: 'agent' });
    await settle(1_000);
    human('x');
    expect(leftoverOf(T)).toBeDefined();
    human(key);
    expect(leftoverOf(T)).toBeUndefined();
    await settle();
    expect(written).toBe(`hellox${key}note\r`);
  });

  it('is cleared by a click, but not while a dialog would get the key', async () => {
    await refuse();
    const clear = () => queueAutoInput(T, '\x15', { source: 'button', submit: false, force: true, quietMs: 0 });
    state = 'blocked';
    expect(await clear()).toEqual({ ok: false, reason: 'blocked' });
    expect([written, leftoverOf(T)?.name]).toEqual(['hello', 'Bob']);
    state = 'idle';
    const cleared = clear();
    await settle();
    expect((await cleared).ok).toBe(true);
    // How often: inputBoxRows.test.ts.
    expect(written).toMatch(/^hello\x15+$/);
    expect(leftoverOf(T)).toBeUndefined();
  });

  it('is marked when the agent is stopped or the host presses Ctrl+C before all of it is there', async () => {
    void guest();
    await settle(100);
    dropQueuedAutoInput(T);
    await settle(500);
    expect([written, leftoverOf(T)?.name]).toEqual(['hello', 'Bob']);
  });
  it('is not marked when the host’s Ctrl+C has cleared it', async () => {
    void guest();
    await settle(100);
    human('\x03');
    await settle(500);
    expect([written, leftoverOf(T)]).toEqual(['hello\x03', undefined]);
  });

  it.each([
    ['a guest’s text', { source: 'collab', guestName: 'Bob' }], ['a note of the app', { source: 'agent' }],
  ] as [string, AutoInputOptions][])('is not sent by an Enter the host pressed while it was written: %s', async (_whose, opts) => {
    const isGuest = opts.guestName !== undefined;
    const during = async (...keys: string[]) => {
      written = '';
      void queueAutoInput(T, 'hello', { ...opts, submitDelayMs: 200, quietMs: 0, beforeSubmit: () => false });
      await settle(100);
      keys.forEach(human);
      await settle(500);
      const left = leftoverOf(T) !== undefined;
      human('\x03');
      return [written.slice(0, -1), left];
    };
    expect(await during('ab', '\r', 'cd')).toEqual(['helloab', isGuest]);
    expect(await during('ab\rcd')).toEqual(['helloab', isGuest]);
    expect(await during('ab', '\x1b\r')).toEqual(['helloab', isGuest]);
    expect(await during('ab\n')).toEqual(['helloab', isGuest]);
    // A line break in a paste sends nothing.
    expect(await during('\x1b[200~a\rb', 'c\x1b[201~', 'd', '\r')).toEqual(['hello\x1b[200~a\rbc\x1b[201~d', isGuest]);
    // The host has cleared it: what comes after that is only theirs.
    expect(await during('\x15', 'mine', '\r')).toEqual(['hello\x15mine\r', false]);
  });
  it('is not sent by an Enter the host pressed while the owed one was refused', async () => {
    let asked = 0;
    await owe(() => ((asked += 1) === 1 ? true : new Promise(() => {})));
    state = 'idle';
    await settle(800);
    expect(asked).toBe(2);
    human('x');
    human('\r');
    await settle();
    expect([written, leftoverOf(T)?.name]).toEqual(['hellox', 'Bob']);
  });
  /** The dialog is closed, and the last question before the owed Enter stays open. */
  const askAgain = async () => {
    let asked = 0;
    const result = await owe(() => ((asked += 1) === 1 ? true : new Promise(() => {})));
    state = 'idle';
    await settle(800);
    expect(asked).toBe(2);
    return result;
  };
  it('is not marked when the host’s Ctrl+C has cleared it while the owed Enter was asked for', async () => {
    const result = await askAgain();
    human('\x03');
    human('hi');
    human('\r');
    await settle();
    expect(!result.ok && await result.pending).toEqual({ outcome: 'dropped', why: 'cancelled' });
    expect([written, leftoverOf(T)]).toEqual(['hello\x03hi\r', undefined]);
    expect(Object.keys(localStorage)).toEqual([]);
  });
  it('is marked when that Ctrl+C went to another dialog, and the next one is not told of an old Ctrl+C', async () => {
    await askAgain();
    state = 'blocked';
    human('\x03');
    state = 'idle';
    human('hi\r');
    await settle();
    expect([written, leftoverOf(T)?.name]).toEqual(['hello\x03hi', 'Bob']);
    human('\x03');
    await settle();
    // A Ctrl+C that cleared the text of one request says nothing about the text of the next.
    await askAgain();
    human('\x03');
    await settle();
    expect(leftoverOf(T)).toBeUndefined();
    written = '';
    await askAgain();
    human('hi\r');
    await settle();
    expect([written, leftoverOf(T)?.name]).toEqual(['hellohi', 'Bob']);
  });

  it('waits no longer than a moment for the last question', async () => {
    const result = guest({ beforeSubmit: () => new Promise(() => {}) });
    await settle(200 + BEFORE_SUBMIT_LIMIT_MS + 100);
    expect(await result).toEqual({ ok: false, reason: 'cancelled' });
    expect(leftoverOf(T)?.name).toBe('Bob');
  });

  it.each([
    ['it is cancelled', () => { cancelPendingUnsent(T, 'collab'); }],
    ['the last question is answered with no', () => { state = 'idle'; }],
    ['the last question is not answered', () => { state = 'idle'; }],
    ['the state of the tab is lost', () => { state = undefined; }],
    ['the host types on', () => { state = 'idle'; human('x'); }],
  ])('is marked when the Enter that is owed does not come: %s', async (how, act) => {
    let allowed = true;
    await owe(() => (how.endsWith('not answered') ? (allowed ? true : new Promise(() => {})) : allowed));
    allowed = false;
    act();
    await settle();
    expect(pendingUnsentText(T)).toBeNull();
    expect(leftoverOf(T)?.name).toBe('Bob');
    expect(written).not.toContain('\r');
  });
  it('is not marked when the agent took the box with it, nor when the host sent it', async () => {
    await owe();
    running = false; state = 'idle';
    await settle();
    expect(leftoverOf(T)).toBeUndefined();
    running = true;
    await owe();
    state = 'idle';
    human('\r');
    expect(leftoverOf(T)).toBeUndefined();
  });
  it('is not sent along with a click while its Enter is owed', async () => {
    const result = await owe();
    state = 'idle';
    void queueAutoInput(T, 'click', { source: 'button', force: true, quietMs: 0, submitDelayMs: 200 });
    await settle();
    expect(!result.ok && await result.pending).toEqual({ outcome: 'sent' });
    expect(written).toBe('hello\rclick\r');
  });
});
