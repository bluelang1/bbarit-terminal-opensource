import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real useKV runs on a fake database: a failed kv_get makes kvGet answer from localStorage
// and mark the key, and a failed kv_set goes to localStorage without a mark, exactly as in the app.
const { db, events } = vi.hoisted(() => ({
  db: { rows: new Map<string, string>(), down: false },
  events: { listeners: new Map<string, (e: { payload: unknown }) => void>() },
}));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: vi.fn(async (cmd: string, args: { key: string; value: string }) => {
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
}));

import { _kvDegradedKeysForTest } from '../hooks/useKV';
import { CLAUDE_PROMPT_REPORTED_EVENT, recordReportedPrompt, startClaudePromptHistory } from './claudePromptReport';
import { queueAutoInput, resetInputGate, type AutoInputSource } from './inputGate';
import {
  MAX_PROMPT_TEXT,
  REQUEST_HISTORY_LIMIT,
  REQUEST_HISTORY_TOTAL_TEXT,
  STORAGE_RETRY_MS,
  addRequest,
  dropRequestHistory,
  loadRequestHistory,
  parseStoredRequests,
  recordHostPrompt,
  removeRequest,
  requestHistoryKey,
  requestHistoryOf,
  subscribeRequestHistory,
  updateRequest,
  type SharedRequest,
} from './requestHistory';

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
  localStorage.clear();
  _kvDegradedKeysForTest().clear();
  events.listeners.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { resetInputGate(); vi.useRealTimers(); vi.restoreAllMocks(); });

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

  it('gives a waiting request no place of another until it is sent, and removes one without a trace', async () => {
    for (let i = 1; i <= REQUEST_HISTORY_LIMIT; i++) addRequest(entry(T, i));
    const before = texts(T);
    const waiting = entry(T, 900, { status: 'queued', text: 'x'.repeat(REQUEST_HISTORY_TOTAL_TEXT) });
    addRequest(waiting);
    expect(texts(T).slice(1)).toEqual(before);
    removeRequest(T, waiting.id);
    removeRequest(T, 'nothing');
    removeRequest(`${T}-other`, waiting.id);
    expect(texts(T)).toEqual(before);
    await settle();
    expect(saved(T)).toEqual(before);

    addRequest(entry(T, 901, { status: 'queued' }));
    updateRequest(T, 'r901', { status: 'sent' });
    expect(texts(T)).toEqual(['text 901', ...before.slice(0, -1)]);
  });

  it('keeps a request that waits while more than the limit came after it, and nothing else that is as old', () => {
    addRequest(entry(T, 1));
    addRequest(entry(T, 2, { status: 'queued' }));
    for (let i = 3; i < REQUEST_HISTORY_LIMIT + 3; i++) addRequest(entry(T, i));
    expect(texts(T)).toHaveLength(REQUEST_HISTORY_LIMIT + 1);
    expect(requestHistoryOf(T).at(-1)).toMatchObject({ id: 'r2', status: 'queued' });
    // Nor does a short one get past a longer one that had no place.
    addRequest(entry(T, 900, { text: 'x'.repeat(REQUEST_HISTORY_TOTAL_TEXT) }));
    expect(requestHistoryOf(T).map((r) => r.id)).toEqual(['r900', 'r2']);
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

  it('retries a write the database missed until it is really there', async () => {
    vi.useFakeTimers();
    addRequest(entry(T, 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(saved(T)).toEqual(['text 1']);
    db.down = true;
    addRequest(entry(T, 2));
    await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS * 2);
    expect(saved(T)).toEqual(['text 1']);
    db.down = false;
    await vi.advanceTimersByTimeAsync(STORAGE_RETRY_MS);
    expect(saved(T)).toEqual(['text 2', 'text 1']);
    expect(vi.getTimerCount()).toBe(0);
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
    const good = entry(T, 1, { automatic: true });
    const bad = [
      null, 5, {}, entry('other', 2), { ...good, id: 'a', at: 'x' }, { ...good, id: 'b', author: null },
      { ...good, id: 'c', status: 'weird' }, { ...good, id: 'd', text: 7 }, { ...good, id: 'e', at: 1e300 },
      { ...good, id: 'f', truncated: 'yes' }, { ...good, id: 'g', automatic: 1 }, good,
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

describe('prompts reported by the Claude hook', () => {
  const open = () => true;

  it('records each report as it is, and stops listening', async () => {
    const stop = startClaudePromptHistory((id) => id === T);
    const fire = (payload: unknown) => events.listeners.get(CLAUDE_PROMPT_REPORTED_EVENT)?.({ payload });
    fire({ terminalId: T, prompt: 'line 1\n\tline 2 😀', truncated: false });
    fire({ terminalId: T, prompt: 'the beginning', truncated: true });
    fire({ terminalId: 'closed', prompt: 'x' });
    for (const bad of [null, {}, { terminalId: T }, { terminalId: T, prompt: 5 }, { prompt: 'x' }]) fire(bad);
    expect(texts(T)).toEqual(['the beginning', 'line 1\n\tline 2 😀']);
    expect(requestHistoryOf(T)[0].truncated).toBe(true);
    expect(requestHistoryOf(T)[1].truncated).toBeUndefined();
    expect(requestHistoryOf(T)[1].automatic).toBeUndefined();
    expect(texts('closed')).toEqual([]);
    stop();
    await settle();
    expect(events.listeners.size).toBe(0);
  });

  it('skips messages between tabs, but not a prompt that mentions the tag', () => {
    recordReportedPrompt({ terminalId: T, prompt: ' \n<bbarit from="t2">hello</bbarit>' }, open);
    recordReportedPrompt({ terminalId: T, prompt: 'what is <bbarit>?' }, open);
    expect(texts(T)).toEqual(['what is <bbarit>?']);
  });

  it.each<[AutoInputSource, true | undefined]>([['scheduler', true], ['ctl', true], ['button', undefined], ['kanban', undefined]])(
    'text put in by %s: automatic = %s', async (source, automatic) => {
      const sent = await queueAutoInput(T, 'do\r\nit ', { source, submitDelayMs: 0, force: true, fallbackWrite: () => {} });
      expect(sent.ok).toBe(true);
      recordReportedPrompt({ terminalId: T, prompt: 'do\nit' }, open);
      recordReportedPrompt({ terminalId: T, prompt: 'do\nit' }, open); // now the person sends the same
      expect(requestHistoryOf(T).map((r) => r.automatic)).toEqual([undefined, automatic]);
    });
});

describe('wiring', () => {
  it('deletes the history with the tab', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync('src/XTerminal.tsx', 'utf8')).toContain('if (closePty) dropRequestHistory(terminalId);');
  });

  it('uses the same length limit and event name as the bridge', async () => {
    const { readFileSync } = await import('node:fs');
    const rust = readFileSync('src-tauri/src/browser_bridge.rs', 'utf8');
    expect(rust).toContain('const CLAUDE_PROMPT_MAX_CHARS: usize = 20_000;');
    expect(MAX_PROMPT_TEXT).toBe(20_000);
    expect(rust).toContain(`CLAUDE_PROMPT_EVENT: &str = "${CLAUDE_PROMPT_REPORTED_EVENT}"`);
  });
});
