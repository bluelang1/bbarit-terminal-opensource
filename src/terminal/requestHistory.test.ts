import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real useKV runs on a fake database: a failed kv_get makes kvGet answer from localStorage
// and mark the key, exactly as in the app.
const { db, events } = vi.hoisted(() => ({
  db: { rows: new Map<string, string>(), down: false, bindings: {} as Record<string, unknown> },
  events: { listeners: new Map<string, (e: { payload: unknown }) => void>(), emitted: [] as unknown[][] },
}));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: vi.fn(async (cmd: string, args: { key: string; value: string }) => {
    if (cmd === 'claude_chat_keybindings') return db.bindings;
    if (db.down) throw new Error('db down');
    if (cmd === 'kv_get') return db.rows.get(args.key) ?? null;
    if (cmd === 'kv_set') { db.rows.set(args.key, args.value); return null; }
    if (cmd === 'kv_delete') { db.rows.delete(args.key); return null; }
    throw new Error(`unexpected ${cmd}`);
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    events.listeners.set(name, fn);
    return () => { events.listeners.delete(name); };
  }),
  emitTo: vi.fn(async (...args: unknown[]) => { events.emitted.push(args); }),
}));

import { _kvDegradedKeysForTest } from '../hooks/useKV';
import { claudeSubmitKey, refreshClaudeSubmitKey, resetClaudeSubmitKey } from './claudeSubmitKey';
import {
  MAX_PROMPT_TEXT,
  dropLastCommand,
  feedTerminalInput,
  lastCommandOf,
  noteAgentStatus,
  noteAgentUnknown,
  noteShellPrompt,
  setLastCommandHost,
  setLastCommandMode,
} from './lastCommand';
import {
  REQUEST_HISTORY_LIMIT,
  REQUEST_HISTORY_TOTAL_TEXT,
  STORAGE_RETRY_MS,
  addRequest,
  dropRequestHistory,
  loadRequestHistory,
  parseStoredRequests,
  recordHostPrompt,
  requestHistoryKey,
  requestHistoryOf,
  subscribeRequestHistory,
  type SharedRequest,
} from './requestHistory';
import { startRequestHistoryForwarder, startRequestHistoryRecorder } from './requestHistoryHost';

const settle = () => new Promise<void>((r) => { setTimeout(r, 0); });
const texts = (id: string) => requestHistoryOf(id).map((r) => r.text);
const saved = (id: string) => (JSON.parse(db.rows.get(requestHistoryKey(id)) || '[]') as SharedRequest[]).map((r) => r.text);
const entry = (terminalId: string, n: number, over: Partial<SharedRequest> = {}): SharedRequest => ({
  id: `r${n}`, terminalId, at: n, kind: 'prompt',
  author: { id: 'host', name: '', kind: 'host' }, text: `text ${n}`, status: 'sent', ...over,
});

// The store is module state: every test uses its own terminal.
let seq = 0;
let T = '';
beforeEach(() => {
  T = `t${++seq}`;
  db.rows.clear();
  db.down = false;
  db.bindings = {};
  localStorage.clear();
  _kvDegradedKeysForTest().clear();
  events.listeners.clear();
  events.emitted.length = 0;
  setLastCommandHost(null);
  resetClaudeSubmitKey();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('request history store', () => {
  it('keeps the same text sent twice as two rows, newest first, and saves them', async () => {
    recordHostPrompt(T, 'run tests', { at: 1000 });
    recordHostPrompt(T, 'fix it', { at: 2000 });
    recordHostPrompt(T, 'run tests', { at: 3000 });
    recordHostPrompt(T, ' \n ');
    expect(texts(T)).toEqual(['run tests', 'fix it', 'run tests']);
    expect(new Set(requestHistoryOf(T).map((r) => r.id)).size).toBe(3);
    expect(requestHistoryOf(T)[0]).toMatchObject({
      terminalId: T, at: 3000, kind: 'prompt', status: 'sent', author: { id: 'host', kind: 'host' },
    });
    await settle();
    expect(saved(T)).toEqual(['run tests', 'fix it', 'run tests']);
  });

  it('keeps the newest 200 per terminal, and fewer when the texts are huge', async () => {
    for (let i = 1; i <= REQUEST_HISTORY_LIMIT + 5; i++) addRequest(entry(T, i));
    expect(REQUEST_HISTORY_LIMIT).toBe(200);
    expect(requestHistoryOf(T)).toHaveLength(200);
    expect(texts(T)[0]).toBe('text 205');
    expect(texts(T)[199]).toBe('text 6');
    await settle();
    expect(saved(T)).toHaveLength(200);

    const big = `${T}-big`;
    for (let i = 1; i <= 50; i++) recordHostPrompt(big, `${i} ${'x'.repeat(MAX_PROMPT_TEXT - 10)}`);
    const total = texts(big).reduce((n, s) => n + s.length, 0);
    expect(total).toBeLessThanOrEqual(REQUEST_HISTORY_TOTAL_TEXT);
    expect(texts(big).length).toBeGreaterThanOrEqual(20);
    expect(texts(big)[0].startsWith('50 ')).toBe(true);
  });

  it('keeps a text up to the limit whole and marks a longer one as cut', () => {
    recordHostPrompt(T, 'a'.repeat(MAX_PROMPT_TEXT));
    expect(requestHistoryOf(T)[0].truncated).toBeUndefined();
    recordHostPrompt(T, '가'.repeat(MAX_PROMPT_TEXT + 1));
    expect(requestHistoryOf(T)[0]).toMatchObject({ truncated: true, text: '가'.repeat(MAX_PROMPT_TEXT) });
  });

  it('puts prompts sent before the saved history was read on top of it', async () => {
    db.rows.set(requestHistoryKey(T), JSON.stringify([entry(T, 2), entry(T, 1)]));
    addRequest(entry(T, 3));
    await settle();
    expect(texts(T)).toEqual(['text 3', 'text 2', 'text 1']);
    expect(saved(T)).toEqual(['text 3', 'text 2', 'text 1']);
  });

  it('after a failed read writes nothing, then retries by itself and saves both', async () => {
    vi.useFakeTimers();
    db.rows.set(requestHistoryKey(T), JSON.stringify([entry(T, 1)]));
    db.down = true;
    addRequest(entry(T, 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(texts(T)).toEqual(['text 2']);
    expect(localStorage.getItem(requestHistoryKey(T))).toBeNull();
    db.down = false;
    await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
    expect(texts(T)).toEqual(['text 2', 'text 1']);
    expect(saved(T)).toEqual(['text 2', 'text 1']);
  });

  it('retries a delete the database missed', async () => {
    vi.useFakeTimers();
    db.rows.set(requestHistoryKey(T), JSON.stringify([entry(T, 1)]));
    db.down = true;
    loadRequestHistory(T);
    await vi.advanceTimersByTimeAsync(0);
    dropRequestHistory(T);
    await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
    expect(db.rows.has(requestHistoryKey(T))).toBe(true);
    db.down = false;
    await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
    expect(db.rows.has(requestHistoryKey(T))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tolerates corrupt stored data', () => {
    expect(parseStoredRequests(null, T)).toEqual([]);
    expect(parseStoredRequests('{not json', T)).toEqual([]);
    expect(parseStoredRequests('{"a":1}', T)).toEqual([]);
    const good = entry(T, 1);
    const bad = [
      null, 5, {}, entry('other', 2), { ...good, id: 'a', at: 'x' }, { ...good, id: 'b', author: null },
      { ...good, id: 'c', status: 'weird' }, { ...good, id: 'd', text: 7 }, { ...good, id: 'e', at: 1e300 },
      { ...good, id: 'f', truncated: 'yes' }, good,
    ];
    expect(parseStoredRequests(JSON.stringify([good, ...bad]), T)).toEqual([good]);
    // Guest entries of later stages survive as they are.
    const guest = entry(T, 9, {
      author: { id: 'g1', name: 'Minsu', kind: 'guest', invite: 'common' }, via: 'web', status: 'refused', refusedReason: 'blocked',
    });
    expect(parseStoredRequests(JSON.stringify([guest]), T)).toEqual([guest]);
  });

  it('forgets a deleted terminal, on disk too, even while its history is being read', async () => {
    addRequest(entry(T, 1));
    await settle();
    expect(db.rows.has(requestHistoryKey(T))).toBe(true);
    addRequest(entry(T, 2)); // a write still queued
    dropRequestHistory(T);
    expect(requestHistoryOf(T)).toHaveLength(0);
    await settle();
    expect(db.rows.has(requestHistoryKey(T))).toBe(false);

    const other = `${T}-loading`;
    db.rows.set(requestHistoryKey(other), JSON.stringify([entry(other, 1)]));
    loadRequestHistory(other);
    dropRequestHistory(other);
    await settle();
    expect(requestHistoryOf(other)).toHaveLength(0);
    expect(db.rows.has(requestHistoryKey(other))).toBe(false);
  });

  it('gives the same array until the history changes, and tells subscribers', () => {
    const fn = vi.fn();
    const off = subscribeRequestHistory(fn);
    recordHostPrompt(T, 'one');
    const first = requestHistoryOf(T);
    recordHostPrompt(`${T}-b`, 'elsewhere');
    expect(requestHistoryOf(T)).toBe(first);
    expect(requestHistoryOf(undefined)).toBe(requestHistoryOf('nobody'));
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    recordHostPrompt(T, 'two');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('what is recorded', () => {
  const SHIFT_ENTER = '\x1b[13;2u';
  const CMD_ENTER = '\x1b[13;9u';
  let stop = () => {};
  beforeEach(() => { stop = startRequestHistoryRecorder(() => true); setLastCommandMode(T, 'agent'); });
  afterEach(() => { stop(); });
  const type = (s: string) => feedTerminalInput(T, s);
  const report = (state: 'idle' | 'working' | 'blocked' | 'done') => noteAgentStatus(T, state, { live: true });
  /** One prompt sent while idle, and its turn. */
  const send = (s: string) => { type(`${s}\r`); report('working'); report('done'); };

  it('each prompt once, when the agent starts working, with its line breaks', () => {
    report('idle');
    type(`first line${SHIFT_ENTER}second line\r`);
    expect(texts(T)).toEqual([]);
    report('working');
    report('working');
    report('done');
    expect(texts(T)).toEqual(['first line\nsecond line']);
    send(`first line${SHIFT_ENTER}second line`);
    expect(texts(T)).toHaveLength(2);
  });

  it('nothing for shell tabs', () => {
    const shell = `${T}-shell`;
    setLastCommandMode(shell, 'shell');
    feedTerminalInput(shell, 'npm test\r');
    noteShellPrompt(shell);
    feedTerminalInput(shell, 'ls\r');
    expect(lastCommandOf(shell)).toBe('ls');
    expect(texts(shell)).toEqual([]);
  });

  it('nothing in an agent tab that never reports 7501: shell lines, PINs, passwords, echoed or not', () => {
    let row = '';
    setLastCommandHost({ cursorLineText: () => row });
    const inputs: [string, string][] = [
      ['$ export TOKEN=placeholder', 'export TOKEN=placeholder'],
      ['[sudo] Passwort fuer jane:', 'test'],
      ['Enter PIN:', '1234'],
      ["jane@host's password:", 'jane123'],
      ['> explain this', 'explain this'],
    ];
    for (const [r, text] of inputs) { row = r; type(`${text}\r`); }
    expect(lastCommandOf(T)).toBe('explain this'); // the display is as before
    expect(texts(T)).toEqual([]);
  });

  it('nothing for the same inputs after an agent that did report has exited', () => {
    report('idle');
    noteAgentStatus(T, 'idle', { cleared: true, live: true });
    for (const s of ['export TOKEN=placeholder', 'test', '1234', 'jane123', '/bin', '!x']) type(`${s}\r`);
    expect(texts(T)).toEqual([]);
    // A new session reports: recording is back.
    report('idle');
    send('hello');
    expect(texts(T)).toEqual(['hello']);
  });

  it.each([['Ctrl+Z', () => type('\x1a')], ['a new shell prompt', () => noteShellPrompt(T)]])(
    'nothing typed at the shell after %s, until the agent reports again', (_name, leave) => {
      report('idle');
      send('before');
      type('half a draft');
      leave();
      type('sudo ls\r');
      type('jane123\r');
      type('fg\r');
      type('lost prompt\r');
      report('working'); // the first sign that the agent is back
      report('done');
      expect(texts(T)).toEqual(['before']);
      expect(lastCommandOf(T)).toBe('before'); // the password is not shown either
      send('after');
      expect(texts(T)).toEqual(['after', 'before']);
    });

  it('text sent while the agent works is its own entry, never joined with the next prompt', () => {
    report('idle');
    type('start\r');
    report('working');
    type('also do X\r');
    type('and Z\r');
    expect(texts(T)).toEqual(['start']); // waits for a sign of life
    report('done');
    expect(texts(T)).toEqual(['and Z', 'also do X', 'start']);
    send('now Y');
    expect(texts(T)).toEqual(['now Y', 'and Z', 'also do X', 'start']);
  });

  it('a draft begun while the agent works and sent later is one entry', () => {
    report('idle');
    type('start\r');
    report('working');
    type('typed ');
    report('done');
    send('ahead');
    expect(texts(T)).toEqual(['typed ahead', 'start']);
  });

  it('what is typed at the shell of an agent killed while working is never confirmed', () => {
    report('idle');
    type('start\r');
    report('working');
    type('sudo ls\r');
    type('jane123\r');
    noteAgentStatus(T, 'idle', { cleared: true }); // stale cleanup, or the next session's query
    report('idle');
    send('hello');
    expect(texts(T)).toEqual(['hello', 'start']);
  });

  it('with Enter bound to a line break only the bound submit key ends a prompt', async () => {
    await refreshClaudeSubmitKey(async () => ({ chat: { enter: 'chat:newline', 'cmd+enter': 'chat:submit' } }));
    report('idle');
    type(`start${CMD_ENTER}`);
    report('working');
    type('line 1\r');
    report('done');
    type(`line 2${CMD_ENTER}`);
    report('working');
    expect(texts(T)).toEqual(['line 1\nline 2', 'start']);
  });

  it('nothing when the submit key is one the app does not know, or no submit was seen', async () => {
    report('idle');
    type('half a draft');
    report('working'); // work started by something else
    type(' and the rest\r');
    report('done');
    expect(texts(T)).toEqual([]);
    send('whole');
    expect(texts(T)).toEqual(['whole']);
    await refreshClaudeSubmitKey(async () => ({ chat: { enter: 'chat:newline', 'ctrl+s': 'chat:submit' } }), { force: true });
    send('unknown key');
    expect(texts(T)).toEqual(['whole']);
  });

  it('nothing when an Enter may only have picked a file from the @ menu', () => {
    report('idle');
    type('look at @src/fo\r');
    type(' and fix it\r');
    report('working');
    expect(texts(T)).toEqual([]);
    type('see @src/fo\r');
    report('done');
    send('next');
    expect(texts(T)).toEqual([]);
    send('later');
    expect(texts(T)).toEqual(['later']);
  });

  it('nothing for a draft cleared with Esc, and no half prompt after a single Esc', () => {
    report('idle');
    type('never mind');
    type('\x1b');
    type('\x1b');
    send('real');
    expect(texts(T)).toEqual(['real']);
    type('look at');
    type('\x1b'); // the draft stays in Claude's box
    send(' this');
    expect(texts(T)).toEqual(['real']);
  });

  it('nothing answered to a dialog, nor the half of a draft that a dialog interrupted', () => {
    report('idle');
    type('deploy\r');
    report('working');
    type('draft ');
    report('blocked');
    type('1\r');
    type('/yes\r');
    report('working');
    type('rest\r');
    report('done');
    expect(texts(T)).toEqual(['deploy']);
  });

  it('a released, stale or replayed tab is unknown until the next live report', () => {
    report('idle');
    send('one');
    for (const lose of [
      () => noteAgentStatus(T, 'idle', { cleared: true }), // popped out, or stale for 10 minutes
      () => noteAgentStatus(T, 'idle'),
      () => noteAgentUnknown(T), // replay starts, or the process ended
    ]) {
      const before = texts(T).length;
      lose();
      type('unknown\r');
      report('working');
      report('done');
      expect(texts(T)).toHaveLength(before);
      send('known');
      expect(texts(T)).toHaveLength(before + 1);
    }
  });

  it('a long prompt whole, and a longer one marked as cut', () => {
    report('idle');
    send('b'.repeat(MAX_PROMPT_TEXT));
    expect(requestHistoryOf(T)[0]).toMatchObject({ text: 'b'.repeat(MAX_PROMPT_TEXT) });
    expect(requestHistoryOf(T)[0].truncated).toBeUndefined();
    send('c'.repeat(MAX_PROMPT_TEXT + 5));
    expect(requestHistoryOf(T)[0]).toMatchObject({ truncated: true, text: 'c'.repeat(MAX_PROMPT_TEXT) });
    expect(lastCommandOf(T)).toHaveLength(4000); // the status bar stays short
    send('d');
    expect(requestHistoryOf(T)[0].truncated).toBeUndefined();
  });

  it('nothing more from a closed tab', () => {
    report('idle');
    type('unsent\r');
    dropLastCommand(T);
    dropRequestHistory(T);
    report('working');
    expect(texts(T)).toEqual([]);
  });
});

describe('popped-out tabs', () => {
  it('forwards prompts to the main window, with the submit key of the user', async () => {
    db.bindings = { chat: { enter: 'chat:newline', 'cmd+enter': 'chat:submit' } };
    const stopForward = startRequestHistoryForwarder();
    await settle();
    expect(claudeSubmitKey().via).toBe('cmd+enter');
    noteAgentStatus(T, 'idle', { live: true });
    feedTerminalInput(T, 'from the popout\x1b[13;9u');
    noteAgentStatus(T, 'working', { live: true });
    stopForward();
    expect(events.emitted).toEqual([['main', 'request-history-committed', {
      terminalId: T, text: 'from the popout', truncated: false, at: expect.any(Number),
    }]]);
    expect(texts(T)).toEqual([]);

    const stop = startRequestHistoryRecorder((id) => id === T);
    events.listeners.get('request-history-committed')?.({ payload: events.emitted[0][2] });
    expect(texts(T)).toEqual(['from the popout']);
    stop();
    await settle();
    expect(events.listeners.size).toBe(0);
  });

  it('accepts events only for open tabs, and caps text and time', async () => {
    const open = new Set([T]);
    const stop = startRequestHistoryRecorder((id) => open.has(id));
    const fire = (payload: unknown) => events.listeners.get('request-history-committed')?.({ payload });
    fire(null);
    fire({ terminalId: T, text: 5 });
    fire({ terminalId: 'stranger', text: 'x' });
    expect(texts(T)).toEqual([]);
    expect(texts('stranger')).toEqual([]);
    fire({ terminalId: T, text: 'z'.repeat(MAX_PROMPT_TEXT * 2), at: 8e18 });
    expect(requestHistoryOf(T)[0]).toMatchObject({ truncated: true, text: 'z'.repeat(MAX_PROMPT_TEXT) });
    expect(requestHistoryOf(T)[0].at).toBeLessThanOrEqual(Date.now());
    open.delete(T);
    dropRequestHistory(T);
    fire({ terminalId: T, text: 'too late' });
    await settle();
    expect([...db.rows.keys()]).toEqual([]);
    stop();
  });
});

describe('XTerminal wiring', () => {
  it('passes only live reports as live and deletes with the tab', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/XTerminal.tsx', 'utf8');
    expect(src).toContain('if (!detail.replaying) noteAgentStatus(terminalId, detail.state, { cleared: detail.cleared, live: report });');
    expect(src).toContain("if (!st.replayingOutput && parseOsc133(data)?.mark === 'A') noteShellPrompt(terminalId);");
    expect(src).toContain('if (closePty) dropRequestHistory(terminalId);');
    // The two callers that pass `true` are the ones fed by handleProgramStatusOsc.
    expect(src.match(/dispatchAgentStatus\([^;]*, true\);/g)).toHaveLength(2);
  });
});
