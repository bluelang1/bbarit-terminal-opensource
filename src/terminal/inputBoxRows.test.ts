// Emptying the input box with Ctrl+U. In Claude Code (2.1.358) one press removes one screen row, not
// the box. With the real input gate and a stand-in for that box.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLEAR_PRESS_GAP_MS, confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf, markInputBox, MAX_CLEAR_PRESSES,
} from './inputBox';
import {
  dropQueuedAutoInput, queueAutoInput, resetInputGate, setInputGateHost, writeHumanInput, type AutoInputOptions,
} from './inputGate';
import type { AgentTabState } from './programStatus';

const T = 'term-1';
const COLUMNS = 112;
let columns: number | undefined = COLUMNS;
let state: AgentTabState | undefined = 'idle';
let box = '';
let sent: string[] = [];
let presses = 0;
let onPress = () => {};

/** Claude Code's box: Ctrl+U takes the row before the cursor, or the line break when that is empty. */
const write = (data: string) => {
  if (data === '\x15') {
    presses += 1;
    const inRow = box.length - (box.lastIndexOf('\n') + 1);
    const width = COLUMNS - 2;
    box = box.slice(0, box.length - (inRow === 0 ? Math.min(1, box.length) : inRow % width || width));
    onPress();
  } else if (data === '\r') { sent.push(box); box = ''; } else if (data === '\x03') box = '';
  else box += data === '\x1b\r' ? '\n' : data.replace(/\x1b\[20[01]~/g, '');
};
const human = (...keys: string[]) => keys.forEach((data) => writeHumanInput(T, data, write));
const settle = (ms = 10_000) => vi.advanceTimersByTimeAsync(ms);
const LONG = `[guest Minsu] ${'word fake-secret-123 '.repeat(30).slice(0, 616)} [/guest]`;
const guest = (text: string, more: Partial<AutoInputOptions> = {}) =>
  queueAutoInput(T, text, { source: 'collab', guestName: 'Minsu', submitDelayMs: 200, maxWaitMs: 0, ...more });
const refuse = async (text: string) => { void guest(text, { beforeSubmit: () => false }); await settle(); };
const clear = () => queueAutoInput(T, '\x15', { source: 'button', submit: false, force: true, quietMs: 0 });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetInputGate();
  columns = COLUMNS; state = 'idle'; box = ''; sent = []; presses = 0; onPress = () => {};
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isBracketedPaste: () => false, isAgentRunning: () => true, getColumns: () => columns });
});
afterEach(() => { resetInputGate(); vi.useRealTimers(); });

describe('the click that clears a guest’s text', () => {
  it('takes all rows of it, so that the next request goes out alone', async () => {
    await refuse(LONG);
    expect(box).toBe(LONG);
    void clear();
    await settle();
    expect([box, leftoverOf(T)]).toEqual(['', undefined]);
    void guest('next');
    await settle();
    expect(sent).toEqual(['next']);
  });

  it('presses one by one, with more presses than the text has rows', async () => {
    await refuse('short');
    const at: number[] = [];
    onPress = () => { at.push(Date.now()); };
    void clear();
    await settle();
    expect(at.length).toBeGreaterThanOrEqual(9);
    expect(at.slice(1).every((t, i) => t - at[i] >= CLEAR_PRESS_GAP_MS)).toBe(true);
  });

  it('keeps the mark until the last press', async () => {
    await refuse(LONG);
    onPress = () => { expect(leftoverOf(T)?.name).toBe('Minsu'); };
    void clear();
    await settle();
    expect(presses).toBeGreaterThan(6);
    expect(leftoverOf(T)).toBeUndefined();
  });

  it.each([
    ['how wide the terminal is', () => { columns = undefined; }],
    ['what is in the box', () => { markInputBox(T); }],
    ['where the cursor is', () => { human('\x1b[D'); }],
  ])('presses as often as it ever does when it is not known %s, and keeps the mark', async (_what, act) => {
    await refuse('short');
    act();
    void clear();
    await settle();
    expect([presses, leftoverOf(T)?.name]).toEqual([MAX_CLEAR_PRESSES, 'Minsu']);
  });

  it('keeps the mark when the text may have more rows than that, and the next click takes the rest', async () => {
    columns = 30;
    await refuse('가'.repeat(2_000));
    void clear();
    await settle();
    expect([presses, leftoverOf(T)?.name]).toEqual([MAX_CLEAR_PRESSES, 'Minsu']);
    void clear();
    await settle();
    expect(presses).toBeGreaterThan(MAX_CLEAR_PRESSES);
    expect(leftoverOf(T)).toBeUndefined();
  });

  it('counts what the host wrote behind it', async () => {
    await refuse('short');
    human('line one', '\x1b\r', 'line two', '\x1b\r', 'x'.repeat(1_000));
    void clear();
    await settle();
    expect([box, leftoverOf(T), inputBoxMayHoldText(T)]).toEqual(['', undefined, true]);
  });

  it.each([
    ['a dialog opens', () => { state = 'blocked'; }, 'blocked'],
    ['the agent is stopped', () => { dropQueuedAutoInput(T); }, 'cancelled'],
    ['the host presses Ctrl+C', () => { human('\x03', 'mine', '\r'); }, 'cancelled'],
  ])('stops and keeps the mark when %s, and the Enter pressed meanwhile is not written', async (_what, act, reason) => {
    await refuse(LONG);
    onPress = () => { if (presses === 3) { human('a', '\r'); act(); } };
    const result = clear();
    await settle();
    expect(await result).toEqual({ ok: false, reason });
    expect([presses, leftoverOf(T)?.name, sent]).toEqual([3, 'Minsu', []]);
  });

  it('counts anew after the host said that the box is empty', async () => {
    human('x'.repeat(3_000));
    confirmInputBoxEmpty(T);
    await refuse('short');
    void clear();
    await settle();
    expect(presses).toBeLessThan(20);
  });
});

describe('a Ctrl+U of the host', () => {
  it.each([
    ['a short draft', ['short draft']], ['two lines', ['host line one', '\x1b\r', 'host line two']], ['an old prompt', ['\x1b[A']],
  ])('proves nothing after %s: Enter or the host’s word does', (_what, keys) => {
    human(...keys, '\x15');
    expect(inputBoxMayHoldText(T)).toBe(true);
    human('\r');
    expect(inputBoxMayHoldText(T)).toBe(false);
    human(...keys, '\x15');
    confirmInputBoxEmpty(T);
    expect(inputBoxMayHoldText(T)).toBe(false);
  });

  it('puts nothing into an empty box', () => {
    human('\x15');
    expect(inputBoxMayHoldText(T)).toBe(false);
  });

  it('does not end the mark of a guest’s text', async () => {
    await refuse('short');
    human('\x15');
    expect([box, leftoverOf(T)?.name]).toEqual(['', 'Minsu']);
  });

  it.each([
    ['a guest’s text', { source: 'collab', guestName: 'Minsu' }], ['a note of the app', { source: 'agent' }],
  ] as [string, AutoInputOptions][])('does not let a held Enter send the rest of %s', async (_whose, opts) => {
    void queueAutoInput(T, LONG, { ...opts, submitDelayMs: 200, quietMs: 0, beforeSubmit: () => false });
    await settle(100);
    human('\x15', 'mine', '\r');
    await settle();
    expect(sent).toEqual([]);
    expect(box).toMatch(/^\[guest Minsu\].*mine$/);
  });
});
