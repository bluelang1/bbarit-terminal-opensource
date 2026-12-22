import { beforeEach, describe, expect, it, vi } from 'vitest';

const { store, events, tauri } = vi.hoisted(() => ({
  store: new Map<string, string>(),
  events: { listeners: new Map<string, (e: { payload: unknown }) => void>(), emitted: [] as unknown[][] },
  tauri: { on: false },
}));
vi.mock('../hooks/useKV', () => ({
  kvGet: vi.fn(async (k: string) => store.get(k) ?? null),
  kvSet: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
  kvDelete: vi.fn(async (k: string) => { store.delete(k); }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => tauri.on }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    events.listeners.set(name, fn);
    return () => { events.listeners.delete(name); };
  }),
  emitTo: vi.fn(async (...args: unknown[]) => { events.emitted.push(args); }),
}));

import { kvGet, kvSet } from '../hooks/useKV';
import { dropLastCommand, feedTerminalInput, noteAgentStatus, setLastCommandHost, setLastCommandMode } from './lastCommand';
import {
  REQUEST_HISTORY_LIMIT,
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
const saved = (id: string) => (JSON.parse(store.get(requestHistoryKey(id)) || '[]') as SharedRequest[]).map((r) => r.text);
const entry = (terminalId: string, n: number, over: Partial<SharedRequest> = {}): SharedRequest => ({
  id: `r${n}`, terminalId, at: n, kind: 'prompt',
  author: { id: 'host', name: '', kind: 'host' }, text: `text ${n}`, status: 'sent', ...over,
});

// The store is module state: every test uses its own terminal.
let seq = 0;
let T = '';
beforeEach(() => {
  T = `t${++seq}`;
  store.clear();
  events.listeners.clear();
  events.emitted.length = 0;
  tauri.on = false;
  setLastCommandHost(null);
  vi.mocked(kvSet).mockClear();
});

describe('request history store', () => {
  it('keeps the same text sent twice as two rows, newest first, and saves them', async () => {
    recordHostPrompt(T, 'run tests', 1000);
    recordHostPrompt(T, 'fix it', 2000);
    recordHostPrompt(T, 'run tests', 3000);
    expect(texts(T)).toEqual(['run tests', 'fix it', 'run tests']);
    expect(new Set(requestHistoryOf(T).map((r) => r.id)).size).toBe(3);
    expect(requestHistoryOf(T)[0]).toMatchObject({
      terminalId: T, at: 3000, kind: 'prompt', status: 'sent', author: { id: 'host', kind: 'host' },
    });
    await settle();
    expect(saved(T)).toEqual(['run tests', 'fix it', 'run tests']);
  });

  it('ignores blank text', () => {
    recordHostPrompt(T, ' \n ');
    expect(requestHistoryOf(T)).toHaveLength(0);
  });

  it('keeps the newest 200 per terminal', async () => {
    for (let i = 1; i <= REQUEST_HISTORY_LIMIT + 5; i++) addRequest(entry(T, i));
    expect(REQUEST_HISTORY_LIMIT).toBe(200);
    expect(requestHistoryOf(T)).toHaveLength(200);
    expect(texts(T)[0]).toBe('text 205');
    expect(texts(T)[199]).toBe('text 6');
    await settle();
    expect(saved(T)).toHaveLength(200);
  });

  it('puts prompts sent before the saved history was read on top of it', async () => {
    store.set(requestHistoryKey(T), JSON.stringify([entry(T, 2), entry(T, 1)]));
    addRequest(entry(T, 3));
    await settle();
    expect(texts(T)).toEqual(['text 3', 'text 2', 'text 1']);
    expect(saved(T)).toEqual(['text 3', 'text 2', 'text 1']);
  });

  it('does not overwrite the saved history when it could not be read', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.set(requestHistoryKey(T), JSON.stringify([entry(T, 1)]));
    vi.mocked(kvGet).mockRejectedValueOnce(new Error('db down'));
    addRequest(entry(T, 2));
    await settle();
    expect(saved(T)).toEqual(['text 1']);
    addRequest(entry(T, 3)); // the next prompt reads again
    await settle();
    expect(saved(T)).toEqual(['text 3', 'text 2', 'text 1']);
    quiet.mockRestore();
  });

  it('tolerates corrupt stored data', () => {
    expect(parseStoredRequests(null, T)).toEqual([]);
    expect(parseStoredRequests('{not json', T)).toEqual([]);
    expect(parseStoredRequests('{"a":1}', T)).toEqual([]);
    const good = entry(T, 1);
    const bad = [
      null, 5, {}, entry('other', 2), { ...good, id: 'a', at: 'x' }, { ...good, id: 'b', author: null },
      { ...good, id: 'c', status: 'weird' }, { ...good, id: 'd', text: 7 }, { ...good, id: 'e', at: 1e300 }, good,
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
    expect(store.has(requestHistoryKey(T))).toBe(true);
    addRequest(entry(T, 2)); // a write still queued
    dropRequestHistory(T);
    expect(requestHistoryOf(T)).toHaveLength(0);
    await settle();
    expect(store.has(requestHistoryKey(T))).toBe(false);

    const other = `${T}-loading`;
    store.set(requestHistoryKey(other), JSON.stringify([entry(other, 1)]));
    loadRequestHistory(other);
    dropRequestHistory(other);
    await settle();
    expect(requestHistoryOf(other)).toHaveLength(0);
    expect(store.has(requestHistoryKey(other))).toBe(false);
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

describe('request history recorder', () => {
  it('records each prompt once, when the agent starts working, with its line breaks', () => {
    const stop = startRequestHistoryRecorder();
    setLastCommandMode(T, 'agent');
    noteAgentStatus(T, 'idle');
    feedTerminalInput(T, 'first line\x1b[13;2usecond line\r');
    expect(texts(T)).toEqual([]);
    noteAgentStatus(T, 'working');
    noteAgentStatus(T, 'working');
    expect(texts(T)).toEqual(['first line\nsecond line']);
    noteAgentStatus(T, 'done');
    feedTerminalInput(T, 'first line\x1b[13;2usecond line\r');
    noteAgentStatus(T, 'working');
    expect(texts(T)).toHaveLength(2);
    stop();
    noteAgentStatus(T, 'done');
    feedTerminalInput(T, 'after stop\r');
    noteAgentStatus(T, 'working');
    expect(texts(T)).toHaveLength(2);
  });

  it('records nothing for text cleared with Esc or for shell tabs', () => {
    const stop = startRequestHistoryRecorder();
    setLastCommandMode(T, 'agent');
    noteAgentStatus(T, 'idle');
    feedTerminalInput(T, 'never mind');
    feedTerminalInput(T, '\x1b');
    noteAgentStatus(T, 'working');
    expect(texts(T)).toEqual([]);

    const shell = `${T}-shell`;
    setLastCommandMode(shell, 'shell');
    feedTerminalInput(shell, 'npm test\r');
    expect(texts(shell)).toEqual([]);
    stop();
  });

  it('records nothing typed at the shell after the agent exited, until an agent reports again', () => {
    const stop = startRequestHistoryRecorder();
    setLastCommandMode(T, 'agent');
    noteAgentStatus(T, 'idle');
    noteAgentStatus(T, 'idle', { cleared: true });
    feedTerminalInput(T, 'ls -la\r');
    expect(texts(T)).toEqual([]);
    noteAgentStatus(T, 'idle');
    feedTerminalInput(T, 'hello\r');
    noteAgentStatus(T, 'working');
    expect(texts(T)).toEqual(['hello']);
    stop();
  });

  it('never records a password typed in an agent tab, but does record a prompt about one', () => {
    const stop = startRequestHistoryRecorder();
    setLastCommandMode(T, 'agent'); // an agent without OSC 7501: Enter commits
    let row = 'Password:';
    setLastCommandHost({ cursorLineText: () => row });
    feedTerminalInput(T, 'test\r');
    expect(texts(T)).toEqual([]);
    row = '> fix the password reset page';
    feedTerminalInput(T, 'fix the password reset page\r');
    expect(texts(T)).toEqual(['fix the password reset page']);
    stop();
  });

  it('forgets nothing but the closed tab, and a closed tab commits nothing more', () => {
    const stop = startRequestHistoryRecorder();
    setLastCommandMode(T, 'agent');
    noteAgentStatus(T, 'idle');
    feedTerminalInput(T, 'unsent');
    dropLastCommand(T);
    dropRequestHistory(T);
    noteAgentStatus(T, 'working');
    expect(texts(T)).toEqual([]);
    stop();
  });

  it('takes prompts from a popped-out tab window through the main window', async () => {
    tauri.on = true;
    const stopForward = startRequestHistoryForwarder();
    setLastCommandMode(T, 'agent');
    feedTerminalInput(T, 'from the popout\r');
    stopForward();
    expect(events.emitted).toEqual([['main', 'request-history-committed', { terminalId: T, text: 'from the popout' }]]);
    expect(texts(T)).toEqual([]);

    const stop = startRequestHistoryRecorder();
    const [, name, payload] = events.emitted[0];
    events.listeners.get(name as string)?.({ payload });
    events.listeners.get(name as string)?.({ payload: null });
    expect(texts(T)).toEqual(['from the popout']);
    stop();
    await settle();
    expect(events.listeners.size).toBe(0);
  });
});

describe('request history wiring', () => {
  it('leaves replayed output out and deletes with the tab (XTerminal)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/XTerminal.tsx', 'utf8');
    expect(src).toContain('if (!detail.replaying) noteAgentStatus(');
    expect(src).toContain('if (closePty) dropRequestHistory(terminalId);');
  });
});
