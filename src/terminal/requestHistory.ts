// Request history per Claude tab: the prompts Claude received, when and by whom, newest first.
// Shown by the History tab of the prompt panel (PromptLibraryPanel). Stage 1 of
// docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md: only the owner's own prompts;
// the entry shape already has the fields that guests need later. The prompts come from Claude
// Code's UserPromptSubmit hook (claudePromptReport.ts), never from keystrokes.
//
// Unlike the prompt library (one row per text, with a use count) the same text sent twice is
// two rows, so the two stores stay separate.
//
// Persistence: one KV key per terminal, so a prompt rewrites only its own tab's history and
// closing the tab is one delete. Only the main window writes.

import { kvDelete, kvGet, kvKeyDegraded, kvSet } from '../hooks/useKV';

export interface SharedRequest {
  id: string;
  terminalId: string;
  at: number;
  /** approval = a key sent to an approval dialog. */
  kind: 'prompt' | 'approval';
  author: {
    id: string;
    /** Empty for the host until a display name exists: shown as "Me". */
    name: string;
    kind: 'host' | 'guest';
    /** common: the guest typed the name themselves. */
    invite?: 'personal' | 'common';
  };
  via?: 'app' | 'web';
  text: string;
  /** `text` is only the beginning of what was sent: shown, but never sent again. */
  truncated?: boolean;
  /** The app typed it (scheduler, bbarit-ctl, messenger …), not a person at this computer. */
  automatic?: boolean;
  status: 'queued' | 'sent' | 'refused';
  refusedReason?: 'not-allowed' | 'blocked' | 'typing' | 'no-writer' | 'cancelled' | 'stale' | 'queue-full';
}

export const REQUEST_HISTORY_LIMIT = 200;
/**
 * Longest text kept whole, in characters (a long pasted log or brief). Same as
 * CLAUDE_PROMPT_MAX_CHARS in src-tauri/src/browser_bridge.rs, which cuts first.
 */
export const MAX_PROMPT_TEXT = 20_000;
/**
 * All texts of one tab together, in characters: 200 prompts of MAX_PROMPT_TEXT would be 4 million
 * characters rewritten on every prompt. This keeps the stored value near 1 MB at worst; ordinary
 * prompts never reach it.
 */
export const REQUEST_HISTORY_TOTAL_TEXT = 400_000;
/** How long after a failed read, write or delete it is tried again. */
export const STORAGE_RETRY_MS = 30_000;
export const requestHistoryKey = (terminalId: string) => `octo-request-history:${terminalId}`;

const EMPTY: readonly SharedRequest[] = [];
const REFUSED_REASONS = ['not-allowed', 'blocked', 'typing', 'no-writer', 'cancelled', 'stale', 'queue-full'];

const oneOf = (v: unknown, allowed: readonly string[]) => typeof v === 'string' && allowed.includes(v);
const optionalOneOf = (v: unknown, allowed: readonly string[]) => v === undefined || oneOf(v, allowed);
const optionalBoolean = (v: unknown) => v === undefined || typeof v === 'boolean';

function isSharedRequest(v: unknown, terminalId: string): v is SharedRequest {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  const a = r.author as Record<string, unknown> | null | undefined;
  return typeof r.id === 'string' && r.id !== ''
    && r.terminalId === terminalId
    // Bounded to what Date can show, so a broken time cannot break the panel.
    && typeof r.at === 'number' && Math.abs(r.at) <= 8.64e15
    && typeof r.text === 'string' && r.text !== ''
    && optionalBoolean(r.truncated)
    && optionalBoolean(r.automatic)
    && oneOf(r.kind, ['prompt', 'approval'])
    && oneOf(r.status, ['queued', 'sent', 'refused'])
    && optionalOneOf(r.via, ['app', 'web'])
    && optionalOneOf(r.refusedReason, REFUSED_REASONS)
    && !!a && typeof a === 'object'
    && typeof a.id === 'string' && typeof a.name === 'string'
    && oneOf(a.kind, ['host', 'guest'])
    && optionalOneOf(a.invite, ['personal', 'common']);
}

/** Newest first: `newer` in front of `older`, each id once, within both limits (the newest always stays). */
export function mergeRequests(newer: readonly SharedRequest[], older: readonly SharedRequest[]): SharedRequest[] {
  const seen = new Set<string>();
  const out: SharedRequest[] = [];
  let total = 0;
  for (const r of [...newer, ...older]) {
    if (seen.has(r.id)) continue;
    total += r.text.length;
    if (out.length >= REQUEST_HISTORY_LIMIT || (out.length > 0 && total > REQUEST_HISTORY_TOTAL_TEXT)) break;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

/** Stored text -> entries. Anything unreadable is dropped entry by entry, never thrown. */
export function parseStoredRequests(raw: string | null | undefined, terminalId: string): SharedRequest[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return mergeRequests([], parsed.filter((v): v is SharedRequest => isSharedRequest(v, terminalId)));
  } catch {
    return [];
  }
}

interface TerminalHistory {
  entries: readonly SharedRequest[];
  /** The database answered: until then nothing is written, or it would replace what is there. */
  loaded: boolean;
  /** `entries` has something the database is not known to have. */
  dirty: boolean;
}

const histories = new Map<string, TerminalHistory>();
const listeners = new Set<() => void>();
/** Storage work per terminal runs in order, so a delete can never be overtaken by a write. */
const storageQueue = new Map<string, Promise<void>>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

const notify = () => { listeners.forEach((fn) => fn()); };

function enqueueStorage(terminalId: string, work: () => Promise<void>): void {
  const next = (storageQueue.get(terminalId) ?? Promise.resolve())
    .then(work)
    .catch((e) => { console.error('[RequestHistory] storage failed:', e); })
    .then(() => { if (storageQueue.get(terminalId) === next) storageQueue.delete(terminalId); });
  storageQueue.set(terminalId, next);
}

function cancelRetry(terminalId: string): void {
  clearTimeout(retryTimers.get(terminalId));
  retryTimers.delete(terminalId);
}

function retryLater(terminalId: string, work: () => void): void {
  cancelRetry(terminalId);
  retryTimers.set(terminalId, setTimeout(() => { retryTimers.delete(terminalId); work(); }, STORAGE_RETRY_MS));
}

function historyOf(terminalId: string): TerminalHistory {
  let h = histories.get(terminalId);
  if (!h) {
    h = { entries: EMPTY, loaded: false, dirty: false };
    histories.set(terminalId, h);
  }
  return h;
}

/**
 * True once the database has `value`. Neither kvGet nor kvSet rejects: when the database fails
 * they use localStorage, kvSet without a trace, so only reading the value back tells. A key
 * marked degraded refuses writes until a read succeeds, hence the read first.
 */
async function storeConfirmed(key: string, value: string): Promise<boolean> {
  if (kvKeyDegraded(key)) await kvGet(key);
  if (kvKeyDegraded(key)) return false;
  await kvSet(key, value);
  return await kvGet(key) === value && !kvKeyDegraded(key);
}

/** Read the saved entries if that has not worked yet, then save what is new. */
function sync(terminalId: string): void {
  const h = historyOf(terminalId);
  const key = requestHistoryKey(terminalId);
  // Closed meanwhile (asked after each wait): do not bring its history back.
  const closed = () => histories.get(terminalId) !== h;
  const again = () => { if (!closed()) retryLater(terminalId, () => sync(terminalId)); };
  enqueueStorage(terminalId, async () => {
    if (closed()) return;
    if (!h.loaded) {
      const raw = await kvGet(key);
      if (closed()) return;
      if (kvKeyDegraded(key)) { again(); return; }
      h.loaded = true;
      const stored = parseStoredRequests(raw, terminalId);
      if (stored.length > 0) {
        h.entries = mergeRequests(h.entries, stored);
        notify();
      }
    }
    if (!h.dirty) return;
    const entries = h.entries;
    if (!await storeConfirmed(key, JSON.stringify(entries))) { again(); return; }
    // A prompt that came in meanwhile has queued its own save.
    if (h.entries === entries) { h.dirty = false; if (!closed()) cancelRetry(terminalId); }
  });
}

/** Read a tab's saved history. Safe to call repeatedly; a failed read is tried again by itself. */
export function loadRequestHistory(terminalId: string): void {
  if (terminalId && !histories.has(terminalId)) sync(terminalId);
}

/** Put an entry on top of its tab's history and save it. */
export function addRequest(entry: SharedRequest): void {
  const h = historyOf(entry.terminalId);
  h.entries = mergeRequests([entry], h.entries);
  h.dirty = true;
  sync(entry.terminalId);
  notify();
}

let idSeq = 0;

/** Claude received `text` in this tab. `truncated`: it is already cut. */
export function recordHostPrompt(
  terminalId: string, text: string, opts: { at?: number; truncated?: boolean; automatic?: boolean } = {},
): void {
  const trimmed = text.trim();
  if (!terminalId || !trimmed) return;
  const at = opts.at ?? Date.now();
  const points = trimmed.length > MAX_PROMPT_TEXT ? Array.from(trimmed) : null;
  const tooLong = !!points && points.length > MAX_PROMPT_TEXT;
  addRequest({
    id: `${at.toString(36)}-${(idSeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    terminalId,
    at,
    kind: 'prompt',
    author: { id: 'host', name: '', kind: 'host' },
    text: tooLong ? points.slice(0, MAX_PROMPT_TEXT).join('') : trimmed,
    ...(tooLong || opts.truncated ? { truncated: true } : {}),
    ...(opts.automatic ? { automatic: true } : {}),
    status: 'sent',
  });
}

/** Newest first. The same array until the history changes (useSyncExternalStore snapshot). */
export function requestHistoryOf(terminalId: string | undefined): readonly SharedRequest[] {
  return (terminalId && histories.get(terminalId)?.entries) || EMPTY;
}

export function subscribeRequestHistory(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function deleteStored(terminalId: string): void {
  const key = requestHistoryKey(terminalId);
  enqueueStorage(terminalId, async () => {
    // kvDelete skips the database while the key is marked degraded and only logs a failure:
    // read back to be sure. That read also clears the mark, so a second try can go through.
    for (let i = 0; i < 2; i++) {
      if (histories.has(terminalId)) return; // the id is in use again
      await kvDelete(key);
      if (await kvGet(key) === null && !kvKeyDegraded(key)) return;
    }
    retryLater(terminalId, () => deleteStored(terminalId));
  });
}

/** The tab was deleted: forget its history, on disk too. */
export function dropRequestHistory(terminalId: string): void {
  const had = (histories.get(terminalId)?.entries.length ?? 0) > 0;
  histories.delete(terminalId);
  cancelRetry(terminalId);
  deleteStored(terminalId);
  if (had) notify();
}
