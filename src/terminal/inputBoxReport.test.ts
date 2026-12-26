// What empties the input box of a Claude tab for the app: Claude's own report of the prompt it got,
// the host's word, or Clear when all is known. The host's keys alone prove nothing. With the real
// input gate, the real choice of the submit key and the real handler of the report.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { recordReportedPrompt } from './claudePromptReport';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal, type ChatBindings } from './claudeSubmitKey';
import { confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf, MAX_CLEAR_PRESSES } from './inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from './inputGate';
import type { AgentTabState } from './programStatus';
import { dropRequestHistory } from './requestHistory';

const T = 'term-1';
let state: AgentTabState | undefined = 'idle';
let columns: number | undefined = 100;
let written = '';
const write = (data: string) => { written += data; };
/** The words of the host so far, which a report ends with. */
let words = '';
const human = (...keys: string[]) => keys.forEach((data) => {
  if (!/[\x00-\x1f]/.test(data)) words += data;
  writeHumanInput(T, data, write);
});
const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const mayHold = () => inputBoxMayHoldText(T);
const report = (prompt = words) => recordReportedPrompt({ terminalId: T, prompt }, () => true);
const bind = (chat: ChatBindings) => refreshClaudeSubmitKey(async () => ({ chat }), { force: true });
const refuse = async () => {
  void queueAutoInput(T, 'hello', { source: 'collab', guestName: 'Bob', submitDelayMs: 200, quietMs: 0, beforeSubmit: () => false });
  await settle(500);
  expect(leftoverOf(T)?.name).toBe('Bob');
};
const clear = async () => {
  written = '';
  void queueAutoInput(T, '\x15', { source: 'button', submit: false, force: true, quietMs: 0 });
  await settle(10_000);
};
const attachAgain = () => window.dispatchEvent(new CustomEvent('octo-pty-recovered', { detail: { terminalId: T } }));

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  resetInputGate();
  resetClaudeSubmitKey();
  state = 'idle'; columns = 100; written = '';
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isAgentRunning: () => state !== undefined, getColumns: () => columns });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType: 'claude', state, agentRunning: state !== undefined, text }));
  await bind({});
});
afterEach(() => { resetInputGate(); resetClaudeSubmitKey(); dropRequestHistory(T); vi.useRealTimers(); });

describe('the host’s keys in a Claude tab', () => {
  it.each([
    ['Ctrl+U in shell mode', ['!ls', '\x15']], ['Ctrl+U in a note', ['#note', '\x15']], ['Ctrl+U', ['draft', '\x15']],
    ['Ctrl+C', ['draft', '\x03']], ['Enter in shell mode', ['!ls', '\r']], ['Enter that takes an entry of a menu', ['see @fi', '\r']],
  ])('prove nothing: %s', async (_what, keys) => {
    human(...keys);
    await settle(10_000);
    expect(mayHold()).toBe(true);
    confirmInputBoxEmpty(T);
    expect(mayHold()).toBe(false);
  });

  it('do not end the mark of a guest’s text: Ctrl+C while the agent works, Ctrl+U, Enter', async () => {
    await refuse();
    state = 'working';
    human('\x03');
    expect(leftoverOf(T)?.name).toBe('Bob');
    state = 'idle';
    human('\x15');
    human('\r');
    expect(leftoverOf(T)?.name).toBe('Bob');
  });

  it('do not take the mark away while the text is being written, nor send it', async () => {
    void queueAutoInput(T, 'hello', { source: 'collab', guestName: 'Bob', submitDelayMs: 200, quietMs: 0 });
    await settle(100);
    human('\x03');
    human('mine', '\r');
    await settle(500);
    expect([written, leftoverOf(T)?.name]).toEqual(['hello\x03mine', 'Bob']);
  });
});

describe('the report of a prompt', () => {
  it('empties the box after the Enter of the host, for the host’s text and for a guest’s', async () => {
    human('draft', '\r');
    expect(mayHold()).toBe(true);
    report();
    expect(mayHold()).toBe(false);
    await refuse();
    human('\r');
    report();
    expect(leftoverOf(T)).toBeUndefined();
  });

  it('proves nothing without an Enter before it, nor about what was typed after that Enter', () => {
    human('draft');
    report();
    expect(mayHold()).toBe(true);
    human('\r', 'more');
    report();
    expect(mayHold()).toBe(true);
    human('\r');
    report();
    expect(mayHold()).toBe(false);
  });

  it('comes later than an Enter that only took an entry of a menu', async () => {
    human('see @fi', '\r');
    await settle(3_000);
    human(' and explain', '\r');
    await settle(300);
    report();
    expect(mayHold()).toBe(false);
  });

  it('may be the one of a prompt that waited while the agent worked', async () => {
    state = 'working';
    human('first', '\r');
    await settle(60_000);
    human('see @fi', '\r');
    report('first');
    expect(mayHold()).toBe(true);
    // Free again for a while: whatever has not been reported by now was not sent.
    state = 'idle';
    await settle(3_000);
    human(' and explain', '\r');
    report();
    expect(mayHold()).toBe(false);
  });

  it('may be the one of a text that the app typed', async () => {
    void queueAutoInput(T, 'note', { source: 'agent', quietMs: 0, submitDelayMs: 200 });
    await settle(300);
    expect(written).toBe('note\r');
    human('see @fi', '\r');
    report('note');
    expect(mayHold()).toBe(true);
  });

  it('does not end the mark of a text that came after the Enter', async () => {
    human('mine', '\r');
    await refuse();
    report('mine');
    expect(leftoverOf(T)?.name).toBe('Bob');
  });

  it('comes from nobody knows which prompt when the terminal was attached again, until the agent is free', async () => {
    state = 'working';
    attachAgain();
    human('draft', '\r');
    report();
    report();
    expect(mayHold()).toBe(true);
    state = 'idle';
    await settle(3_000);
    human('next', '\r');
    report();
    expect(mayHold()).toBe(false);
  });

  it('counts for each key that may send', async () => {
    await bind({ enter: 'chat:newline', 'shift+enter': 'chat:submit', 'cmd+enter': 'chat:submit' });
    for (const key of ['\x1b[13;2u', '\x1b[13;9u']) {
      human('one', '\r', 'two', key);
      expect(mayHold()).toBe(true);
      report();
      expect(mayHold()).toBe(false);
    }
    // There it is a line break, which nobody reports.
    human('one', '\r');
    report();
    expect(mayHold()).toBe(true);
  });

  it('is nothing for a dialog: the Enter that answers one is not waited for', () => {
    human('draft');
    state = 'blocked';
    human('\r');
    state = 'working';
    report();
    expect(mayHold()).toBe(true);
  });
});

describe('a report of a prompt that the host has not typed', () => {
  const NOTICE = '<task-notification>done</task-notification>';

  it('is not taken for the one of the host’s Enter, whose own report still counts', () => {
    human('see @fi', '\r');
    report(NOTICE);
    expect(mayHold()).toBe(true);
    human(' and explain', '\r');
    report('see @file.ts and explain');
    expect(mayHold()).toBe(false);
  });

  it('is not when the app typed it, also when that was long ago or in another window', async () => {
    void queueAutoInput(T, 'note', { source: 'agent', quietMs: 0, submitDelayMs: 200 });
    await settle(3_000);
    human('see @fi', '\r');
    report('note');
    report('<bbarit from="t2">hello</bbarit>');
    expect(mayHold()).toBe(true);
  });

  it('is not when the host’s text is not known, but the app knows that it typed that one', async () => {
    void queueAutoInput(T, 'note', { source: 'agent', quietMs: 0, submitDelayMs: 200 });
    await settle(3_000);
    human('\x1b[A', '\r');
    report('note');
    expect(mayHold()).toBe(true);
    report('an old prompt');
    expect(mayHold()).toBe(false);
  });

  it.each([
    ['decomposed letters', ['한글'], '한글'.normalize('NFD')], ['a corrected word', ['helo', '\x7f', 'lo'], 'hello'],
    ['more lines', ['one', '\x1b\r', 'two '], 'one\ntwo'], ['text behind a paste', ['\x1b[200~long\x1b[201~', 'mine'], '<pasted_content id="1">\nlong\n</pasted_content id="1">\nmine'],
    ['only a paste', ['\x1b[200~long\x1b[201~'], '<pasted_content id="1">\nlong\n</pasted_content id="1">'],
    ['a command that the menu completed', ['/rev'], '/review'], ['a moved cursor', ['ac', '\x1b[D', 'b'], 'abc'],
    ['a key for a dialog', [() => { state = 'blocked'; }, '1', () => { state = 'idle'; }, 'draft'], 'draft'],
  ] as [string, (string | (() => void))[], string][])('is told from the host’s own with %s', (_what, keys, prompt) => {
    keys.forEach((key) => { if (typeof key === 'string') human(key); else key(); });
    human('\r');
    report(prompt);
    expect(mayHold()).toBe(false);
  });

  it('counts for the host’s when only its beginning is reported', () => {
    human('a very long text', '\r');
    recordReportedPrompt({ terminalId: T, prompt: 'a very', truncated: true }, () => true);
    expect(mayHold()).toBe(false);
  });
});

describe('what is kept for the comparison with a report', () => {
  it('is no text, neither while it is typed nor after Enter, also not what the app typed', async () => {
    const { inputBoxForTests } = await import('./inputBox');
    const hasText = () => /:"/.test(JSON.stringify(inputBoxForTests(T)));
    human(...'비밀번호');
    expect(hasText()).toBe(false);
    human('\r');
    expect(inputBoxForTests(T).enters).toHaveLength(1);
    expect(hasText()).toBe(false);
    void queueAutoInput(T, 'note', { source: 'agent', quietMs: 0, submitDelayMs: 200 });
    await settle(100);
    expect(hasText()).toBe(false);
    await settle(200);
    expect(hasText()).toBe(false);
  });

  it('is gone with the report, 2 seconds after an Enter for nothing, and when the host says that the box is empty', async () => {
    const { inputBoxForTests } = await import('./inputBox');
    const lengths = () => inputBoxForTests(T).enters.map((e) => e.digest?.length);
    human('abc', '\r');
    expect(lengths()).toEqual([3]);
    // By itself, without another key.
    await settle(2_000);
    expect(lengths()).toEqual([]);
    state = 'working';
    human('abc', '\r');
    report('abc');
    expect(lengths()).toEqual([]);
    human('abc', '\r');
    confirmInputBoxEmpty(T);
    expect(lengths()).toEqual([undefined]);
  });

  it('is nothing about keys while no agent reports: they may be for a program that asks for a password', async () => {
    const { inputBoxForTests } = await import('./inputBox');
    state = undefined;
    human('abc');
    expect(inputBoxForTests(T).typed).toBeNull();
    human('\r');
    expect(inputBoxForTests(T).enters.map((e) => e.digest)).toEqual([undefined]);
  });
});

describe('the click on Clear', () => {
  it('ends the mark when the text and the width are known, and nothing moved the cursor', async () => {
    human('\x1b[<0;5;5M');
    await refuse();
    human('\x1b[<64;5;5M', '\x1b[<35;6;5M', '\x1b[<0;5;5m');
    await clear();
    expect(written.length).toBeLessThan(20);
    expect(leftoverOf(T)).toBeUndefined();
  });

  it.each([
    ['a click into the text', () => human('\x1b[<0;5;5M')], ['a click, reported the old way', () => human('\x1b[M !!')],
    ['Esc, which moves it in vim mode', () => human('\x1b')], ['an arrow key', () => human('\x1b[D')], ['Home', () => human('\x1b[H')],
    ['a new attachment of the terminal', attachAgain], ['an unknown width', () => { columns = undefined; }],
    ['Ctrl+C, which may bring back an old prompt', () => human('\x03')],
  ])('presses, but keeps the mark after %s', async (_what, act) => {
    await refuse();
    act();
    await clear();
    expect(written).toBe('\x15'.repeat(MAX_CLEAR_PRESSES));
    expect(leftoverOf(T)?.name).toBe('Bob');
  });

  it('says nothing about the host’s own text: shell mode may be on', async () => {
    await refuse();
    confirmInputBoxEmpty(T);
    human('!');
    await clear();
    expect(mayHold()).toBe(true);
  });

  it('is told of the mouse reports that the terminal view writes by itself, and of its wheel keys', () => {
    const view = readFileSync('src/XTerminal.tsx', 'utf8');
    const send = view.slice(view.indexOf('const sendMouseSeq ='), view.indexOf('let mouseTracking = false;'));
    expect(send.match(/write_to_pty/g)).toHaveLength(2);
    expect(send.match(/noteMouseReport\(terminalId, seq\);\s*invoke\('write_to_pty'/g)).toHaveLength(2);
    // markInputBox: the text is not known any more.
    expect(view).toContain('if (scrollLines > 0) { markInputBox(terminalId); noteHumanInput(terminalId); }');
  });
});
