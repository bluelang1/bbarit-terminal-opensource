// What becomes of a note for a parent tab, with the real input gate.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentNotes, type AgentNotes } from './agentNotes';
import { setAgentPresenceHost, type AgentPresence } from './agentPresence';
import { confirmInputBoxEmpty, markLeftover } from './inputBox';
import { resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from './inputGate';
import type { AgentTabState } from './programStatus';

const P = 'parent';
let written = '';
let presence: AgentPresence = 'running';
let state: AgentTabState = 'done';
let isPoppedOut = false;
let notes: AgentNotes;
const write = (data: string) => { written += data; };
const settle = (ms = 30_000) => vi.advanceTimersByTimeAsync(ms);
const typed = (note: string) => written.split(note).length - 1;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  written = ''; presence = 'running'; state = 'done'; isPoppedOut = false;
  setInputGateHost({ getWriter: () => (isPoppedOut ? null : write), getAgentState: () => state, isAgentRunning: () => presence === 'running' });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', presses: 1, needsReport: true }));
  setAgentPresenceHost(() => presence);
  confirmInputBoxEmpty(P);
  notes = createAgentNotes({
    isTeamOn: () => true, tabOf: () => ({ cliType: 'claude' }), isStopped: () => false, isPoppedOut: () => isPoppedOut,
    agentState: () => state, writeTo: () => write,
  });
});
afterEach(() => { resetInputGate(); setAgentPresenceHost(() => undefined); localStorage.clear(); vi.useRealTimers(); });

/** The first note is in the box, and its Enter was not pressed yet. */
const pasteFirst = async () => {
  void notes.add(P, 'first');
  void notes.add(P, 'second');
  await settle(100);
  expect(written).toBe('first');
};

describe('a note that was typed without its Enter is never typed again, and the next one follows', () => {
  it('after a Ctrl+C of the host (`cancelled`)', async () => {
    await pasteFirst();
    writeHumanInput(P, '\x03', write);
    await settle();
    expect(written).toBe('first\x03');
    confirmInputBoxEmpty(P);
    await settle();
    expect([typed('first'), typed('second')]).toEqual([1, 1]);
  });

  it('when text of a guest was left in the box meanwhile (`typing`)', async () => {
    await pasteFirst();
    markLeftover(P, 'Bob', 1);
    await settle();
    expect(written).toBe('first');
    confirmInputBoxEmpty(P);
    await settle();
    expect([typed('first'), typed('second')]).toEqual([1, 1]);
  });

  it('when the tab went into another window meanwhile; then the next one is dropped, too', async () => {
    await pasteFirst();
    isPoppedOut = true;
    await settle();
    isPoppedOut = false;
    notes.onStatus(P, { state: 'done' });
    await settle();
    expect([typed('first'), typed('second')]).toEqual([1, 0]);
  });
});

describe('a note that waits for the parent', () => {
  beforeEach(async () => {
    state = 'blocked';
    await notes.add(P, 'note');
    await settle();
    expect(written).toBe('');
    state = 'done';
  });

  it('is typed after a live report', async () => {
    notes.onStatus(P, { state: 'done' });
    await settle();
    expect(written).toBe('note\r');
  });

  it('is not typed after a report from saved output', async () => {
    notes.onStatus(P, { state: 'done', replaying: true });
    await settle();
    expect(written).toBe('');
  });

  it.each(['shell', 'left', 'unknown'] as const)('is dropped when the agent does not run: %s', async (now) => {
    presence = now;
    notes.onStatus(P, { state: 'done' });
    await settle();
    presence = 'running';
    notes.onStatus(P, { state: 'done' });
    await settle();
    expect(written).toBe('');
  });
});

it('a note behind a draft is dropped when the agent is not known to run any more', async () => {
  writeHumanInput(P, 'd', write);
  void notes.add(P, 'note');
  await settle();
  presence = 'unknown';
  await settle();
  presence = 'running';
  confirmInputBoxEmpty(P);
  await settle();
  expect(written).toBe('d');
});

it('a note for a tab in another window is dropped, and not typed when that is back', async () => {
  isPoppedOut = true;
  await notes.add(P, 'note');
  await settle();
  isPoppedOut = false;
  notes.onStatus(P, { state: 'done' });
  await settle();
  expect(written).toBe('');
});
