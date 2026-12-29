// How often Clear presses Ctrl+U: in Claude Code (2.1.358) one press removes one screen row, not the box.
// And what is kept in memory of what was typed. With the real input gate and a stand-in for that box.
// What ends the marks: inputBoxMark.test.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLEAR_PRESS_GAP_MS, confirmInputBoxEmpty, inputBoxForTests, inputBoxMayHoldText, leftoverOf, markInputBox, MAX_CLEAR_PRESSES, promptReported,
} from './inputBox';
import {
  dropQueuedAutoInput, queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput, type AutoInputOptions,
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
  setInputGateSubmitKeyResolver(() => ({ key: '\r', needsReport: true, isClaudeTab: true }));
});
afterEach(() => { resetInputGate(); vi.useRealTimers(); });

describe('the click that clears a guest’s text', () => {
  it('takes all rows of it, so that the next request goes out alone once the host has looked', async () => {
    await refuse(LONG);
    expect(box).toBe(LONG);
    void clear();
    await settle();
    expect([box, leftoverOf(T)?.name]).toEqual(['', 'Minsu']);
    confirmInputBoxEmpty(T);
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
    expect(at.length).toBeLessThan(20);
    expect(at.slice(1).every((t, i) => t - at[i] >= CLEAR_PRESS_GAP_MS)).toBe(true);
  });

  it.each([
    ['how wide the terminal is', () => { columns = undefined; }],
    ['what is in the box', () => { markInputBox(T); }],
    ['where the cursor is', () => { human('\x1b[D'); }],
    ['whether the last click took all', () => { void clear(); }],
  ])('presses as often as it ever does when it is not known %s', async (_what, act) => {
    await refuse('short');
    act();
    await settle();
    presses = 0;
    void clear();
    await settle();
    expect([presses, leftoverOf(T)?.name]).toEqual([MAX_CLEAR_PRESSES, 'Minsu']);
  });

  it('counts what the host wrote behind it', async () => {
    await refuse('short');
    human('line one', '\x1b\r', 'line two', '\x1b\r', 'x'.repeat(1_000));
    void clear();
    await settle();
    expect(box).toBe('');
    expect(presses).toBeLessThan(MAX_CLEAR_PRESSES);
  });

  it.each([
    ['a dialog opens', () => { state = 'blocked'; }, 'blocked'],
    ['the agent is stopped', () => { dropQueuedAutoInput(T); }, 'cancelled'],
    ['the host presses Ctrl+C', () => { human('\x03', 'mine', '\r'); }, 'cancelled'],
  ])('stops when %s, and the Enter pressed meanwhile is not written', async (_what, act, reason) => {
    await refuse(LONG);
    onPress = () => { if (presses === 3) { human('a', '\r'); act(); } };
    const result = clear();
    await settle();
    expect(await result).toEqual({ ok: false, reason });
    expect([presses, leftoverOf(T)?.name, sent]).toEqual([3, 'Minsu', []]);
  });
});

describe('a key pressed while automatic text is written', () => {
  it('puts nothing into an empty box when it is Ctrl+U', () => {
    human('\x15');
    expect(inputBoxMayHoldText(T)).toBe(false);
  });

  it.each([
    ['a guest’s text', { source: 'collab', guestName: 'Minsu' }], ['a note of the app', { source: 'agent' }],
  ] as [string, AutoInputOptions][])('does not send the rest of %s when it is Enter behind Ctrl+U', async (_whose, opts) => {
    void queueAutoInput(T, LONG, { ...opts, submitDelayMs: 200, quietMs: 0, beforeSubmit: () => false });
    await settle(100);
    human('\x15', 'mine', '\r');
    await settle();
    expect(sent).toEqual([]);
    expect(box).toMatch(/^\[guest Minsu\].*mine$/);
  });
});

describe('what is kept for the comparison with a report', () => {
  const kept = () => inputBoxForTests(T);
  const hasText = () => /:"/.test(JSON.stringify(kept()));

  it('is no text, neither while it is typed nor after Enter, also not what the app typed', async () => {
    human(...'비밀번호');
    expect([hasText(), kept().typed?.length]).toEqual([false, 4]);
    human('\r');
    expect([hasText(), kept().sent?.digest.length]).toEqual([false, 4]);
    confirmInputBoxEmpty(T);
    expect([kept().sent, kept().typed?.length]).toEqual([null, 0]);
    await settle();
    void queueAutoInput(T, 'note', { source: 'agent', quietMs: 0, submitDelayMs: 200 });
    await settle(100);
    expect([hasText(), kept().typed?.length]).toEqual([false, 4]);
    await settle();
    expect([kept().sent, kept().typed?.length]).toEqual([null, 0]);
  });

  it('is nothing about keys while no agent reports: they may be for a program that asks for a password', () => {
    setInputGateSubmitKeyResolver(() => ({ key: '\r', uncertain: true, needsReport: true, isClaudeTab: true }));
    human('abc');
    expect(kept().typed).toBeNull();
    human('\r');
    expect(kept().sent).toBeNull();
  });

  it('recognizes composed letters, a line break where Enter is one, and what was typed after the answer to a dialog', () => {
    setInputGateSubmitKeyResolver(() => ({ key: '\x1b[13;2u', needsReport: true, isClaudeTab: true }));
    const isEnded = (text: string) => { promptReported(T, { text }); return !inputBoxMayHoldText(T); };
    human('한글', '\r', 'two', '\x1b[13;2u');
    expect(isEnded(`${'한글'.normalize('NFD')}\ntwo`)).toBe(true);
    state = 'blocked';
    human('1');
    state = 'idle';
    human('draft', '\x1b[13;2u');
    expect(isEnded('draft')).toBe(true);
    // An answer that came after the Enter may have been a letter for the box.
    human('draft', '\x1b[13;2u');
    state = 'blocked';
    human('1');
    expect(isEnded('draft')).toBe(false);
  });
});

it('the terminal view tells of the mouse reports that it writes by itself, and of its wheel keys', () => {
  const view = readFileSync('src/XTerminal.tsx', 'utf8');
  const send = view.slice(view.indexOf('const sendMouseSeq ='), view.indexOf('let mouseTracking = false;'));
  expect(send.match(/write_to_pty/g)).toHaveLength(2);
  expect(send.match(/noteMouse\(terminalId, seq\);\s*invoke\('write_to_pty'/g)).toHaveLength(2);
  expect(view).toContain('if (scrollLines > 0) { markInputBox(terminalId); noteHumanInput(terminalId); }');
});
