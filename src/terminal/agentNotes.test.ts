// What becomes of a note for a parent tab, with the real input gate.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentNotes, type AgentNotes } from './agentNotes';
import { noteAgentPresenceElsewhere, setAgentPresenceHost, type AgentPresence } from './agentPresence';
import { attachInputBox, confirmInputBoxEmpty, markLeftover, notePoppedOut } from './inputBox';
import { resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput, type SubmitSpec } from './inputGate';
import type { AgentTabState } from './programStatus';

const P = 'parent';
let written = '';
/** undefined: the saved output is being written into the terminal again. */
let presence: AgentPresence | undefined = 'running';
let state: AgentTabState | undefined = 'done';
let isPoppedOut = false;
let submit: SubmitSpec;
let notes: AgentNotes;
const write = (data: string) => { written += data; };
const settle = (ms = 30_000) => vi.advanceTimersByTimeAsync(ms);
const typed = (note: string) => written.split(note).length - 1;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  written = ''; presence = 'running'; state = 'done'; isPoppedOut = false;
  submit = { key: '\r', presses: 1, needsReport: true };
  setInputGateHost({ getWriter: () => (isPoppedOut ? null : write), getAgentState: () => state, isAgentRunning: () => presence === 'running' });
  setInputGateSubmitKeyResolver(() => submit);
  setAgentPresenceHost(() => presence);
  confirmInputBoxEmpty(P);
  notes = createAgentNotes({
    isTeamOn: () => true, tabOf: () => ({ cliType: 'claude' }), isStopped: () => false, isPoppedOut: () => isPoppedOut,
    agentState: () => state, writeTo: () => write,
  });
});
afterEach(() => {
  resetInputGate(); setAgentPresenceHost(() => undefined); noteAgentPresenceElsewhere(P, 'unknown'); localStorage.clear(); vi.useRealTimers();
});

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

  it('when only the gate knows of the other window (`elsewhere`); then those that were to go with it are dropped, too', async () => {
    state = 'blocked';
    void notes.add(P, 'first');
    void notes.add(P, 'second');
    state = 'done';
    notes.onStatus(P, { state: 'done' });
    await settle(100);
    expect(written).toBe('first');
    submit = { ...submit, isNotSending: true };
    notePoppedOut(P);
    await settle();
    expect(written).toBe('first');
    submit = { ...submit, isNotSending: undefined };
    attachInputBox(P);
    confirmInputBoxEmpty(P);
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

  it.each(['shell', 'left'] as const)('is dropped when the agent has quit: %s', async (now) => {
    presence = now;
    notes.onStatus(P, { state: 'done' });
    await settle();
    presence = 'running';
    notes.onStatus(P, { state: 'done' });
    await settle();
    expect(written).toBe('');
  });

  it('waits on while nobody knows whether the agent runs, and is typed once when it does', async () => {
    presence = 'unknown';
    notes.onStatus(P, { state: 'done' });
    await settle(120_000);
    expect(written).toBe('');
    presence = 'running';
    await settle();
    expect(written).toBe('note\r');
  });
});

describe('a note behind a draft', () => {
  beforeEach(async () => {
    writeHumanInput(P, 'd', write);
    void notes.add(P, 'note');
    await settle();
  });

  it('waits on when it is not known any more whether the agent runs', async () => {
    presence = 'unknown';
    confirmInputBoxEmpty(P);
    await settle();
    expect(written).toBe('d');
    presence = 'running';
    await settle();
    expect(written).toBe('dnote\r');
  });

  it('is dropped when the agent quits, also when another one is started right after', async () => {
    presence = 'shell';
    await settle(200);
    presence = 'running';
    confirmInputBoxEmpty(P);
    await settle();
    expect(written).toBe('d');
  });
});

it('a new note is not typed while a tab that was brought back draws its saved output, but after it', async () => {
  // What the window that was closed has said last. A dialog may be open by now.
  noteAgentPresenceElsewhere(P, 'running');
  presence = undefined;
  void notes.add(P, 'note');
  await settle();
  expect(written).toBe('');
  state = 'blocked'; presence = 'running';
  await settle();
  expect(written).toBe('');
  state = 'done';
  notes.onStatus(P, { state: 'done' });
  await settle();
  expect(written).toBe('note\r');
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
