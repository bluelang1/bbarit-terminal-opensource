// Request history per agent tab: prompts that went to the agent, when and by whom, newest first.
// Shown by the History tab of the prompt panel (PromptLibraryPanel). Stage 1 of
// docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md: only the owner's own prompts;
// the entry shape already has the fields that guests need later. What may be recorded is
// decided in terminal/lastCommand.ts ("What may be stored").
//
// Unlike the prompt library (one row per text, with a use count) the same text sent twice is
// two rows, so the two stores stay separate.
//
// Persistence: one KV key per terminal, so a prompt rewrites only its own tab's history and
// closing the tab is one delete. Only the main window owns the store; a popped-out tab's
// window forwards its prompts there (requestHistoryHost.ts).

import { kvDelete, kvGet, kvKeyDegraded, kvSet } from '../hooks/useKV';
import { MAX_PROMPT_TEXT } from './lastCommand';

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
  status: 'queued' | 'sent' | 'refused';
  refusedReason?: 'not-allowed' | 'blocked' | 'typing' | 'no-writer' | 'cancelled' | 'stale' | 'queue-full';
}

export const REQUEST_HISTORY_LIMIT = 200;
/**
 * All texts of one tab together, in characters. One prompt may hold MAX_PROMPT_TEXT (20,000, a
 * long pasted log or brief), so 200 of them would be 4 million characters rewritten on every
 * prompt. This keeps the stored value near 1 MB at worst; ordinary prompts never reach it.
 */
export const REQUEST_HISTORY_TOTAL_TEXT = 400_000;
/** How long after a failed read or delete it is tried again. */
export const STORAGE_RETRY_MS = 30_000;
export const requestHistoryKey = (terminalId: string) => `octo-request-history:${terminalId}`;

const EMPTY: readonly SharedRequest[] = [];
const REFUSED_REASONS = ['not-allowed', 'blocked', 'typing', 'no-writer', 'cancelled', 'stale', 'queue-full'];

const oneOf = (v: unknown, allowed: readonly string[]) => typeof v === 'string' && allowed.includes(v);
const optionalOneOf = (v: unknown, allowed: readonly string[]) => v === undefined || oneOf(v, allowed);

function isSharedRequest(v: unknown, terminalId: string): v is SharedRequest {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  const a = r.author as Record<string, unknown> | null | undefined;
  return typeof r.id === 'string' && r.id !== ''
    && r.terminalId === terminalId
    // Bounded to what Date can show, so a broken time cannot break the panel.
    && typeof r.at === 'number' && Math.abs(r.at) <= 8.64e15
    && typeof r.text === 'string' && r.text !== ''
    && (r.truncated === undefined || typeof r.truncated === 'boolean')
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
  /** `entries` has something the database does not. */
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

function retryLater(terminalId: string, work: () => void): void {
  clearTimeout(retryTimers.get(terminalId));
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

/** Read the saved entries if that has not worked yet, then save what is new. */
function sync(terminalId: string): void {
  const h = historyOf(terminalId);
  const key = requestHistoryKey(terminalId);
  enqueueStorage(terminalId, async () => {
    // Closed meanwhile (here and after each read): do not bring its history back.
    if (histories.get(terminalId) !== h) return;
    if (!h.loaded) {
      const raw = await kvGet(key);
      if (histories.get(terminalId) !== h) return;
      // kvGet never rejects: a failed read answers with the localStorage copy and marks the key.
      if (kvKeyDegraded(key)) { retryLater(terminalId, () => sync(terminalId)); return; }
      h.loaded = true;
      const stored = parseStoredRequests(raw, terminalId);
      if (stored.length > 0) {
        h.entries = mergeRequests(h.entries, stored);
        notify();
      }
    }
    if (!h.dirty) return;
    h.dirty = false;
    await kvSet(key, JSON.stringify(h.entries));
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

/** The owner sent `text` to the agent in this tab. `truncated`: it is already cut. */
export function recordHostPrompt(terminalId: string, text: string, opts: { at?: number; truncated?: boolean } = {}): void {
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
  clearTimeout(retryTimers.get(terminalId));
  retryTimers.delete(terminalId);
  deleteStored(terminalId);
  if (had) notify();
}
