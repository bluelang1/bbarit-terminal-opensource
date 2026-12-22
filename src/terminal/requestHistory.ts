// Request history per agent tab: what was sent to the agent, when and by whom, newest first.
// Shown by the History tab of the prompt panel (PromptLibraryPanel). Stage 1 of
// docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md: only the owner's own prompts;
// the entry shape already has the fields that guests need later.
//
// Unlike the prompt library (one row per text, with a use count) the same text sent twice is
// two rows, so the two stores stay separate.
//
// Persistence: one KV key per terminal, so a prompt rewrites only its own tab's history and
// closing the tab is one delete. Only the main window owns the store; a popped-out tab's
// window forwards its prompts there (requestHistoryHost.ts).

import { kvDelete, kvGet, kvSet } from '../hooks/useKV';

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
  status: 'queued' | 'sent' | 'refused';
  refusedReason?: 'not-allowed' | 'blocked' | 'typing' | 'no-writer' | 'cancelled' | 'stale' | 'queue-full';
}

export const REQUEST_HISTORY_LIMIT = 200;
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
    && oneOf(r.kind, ['prompt', 'approval'])
    && oneOf(r.status, ['queued', 'sent', 'refused'])
    && optionalOneOf(r.via, ['app', 'web'])
    && optionalOneOf(r.refusedReason, REFUSED_REASONS)
    && !!a && typeof a === 'object'
    && typeof a.id === 'string' && typeof a.name === 'string'
    && oneOf(a.kind, ['host', 'guest'])
    && optionalOneOf(a.invite, ['personal', 'common']);
}

/** Newest first: `newer` in front of `older`, each id once, at most the limit. */
export function mergeRequests(newer: readonly SharedRequest[], older: readonly SharedRequest[]): SharedRequest[] {
  const seen = new Set<string>();
  const out: SharedRequest[] = [];
  for (const r of [...newer, ...older]) {
    if (out.length >= REQUEST_HISTORY_LIMIT) break;
    if (seen.has(r.id)) continue;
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
  loaded: boolean;
  loading: boolean;
}

const histories = new Map<string, TerminalHistory>();
const listeners = new Set<() => void>();
/** Storage work per terminal runs in order, so a delete can never be overtaken by a write. */
const storageQueue = new Map<string, Promise<void>>();

const notify = () => { listeners.forEach((fn) => fn()); };

function enqueueStorage(terminalId: string, work: () => Promise<void>): void {
  const next = (storageQueue.get(terminalId) ?? Promise.resolve())
    .then(work)
    .catch((e) => { console.error('[RequestHistory] storage failed:', e); })
    .then(() => { if (storageQueue.get(terminalId) === next) storageQueue.delete(terminalId); });
  storageQueue.set(terminalId, next);
}

function historyOf(terminalId: string): TerminalHistory {
  let h = histories.get(terminalId);
  if (!h) {
    h = { entries: EMPTY, loaded: false, loading: false };
    histories.set(terminalId, h);
  }
  return h;
}

/** Read a tab's saved history once. Safe to call repeatedly; a failed read is retried next call. */
export function loadRequestHistory(terminalId: string): void {
  if (!terminalId) return;
  const h = historyOf(terminalId);
  if (h.loaded || h.loading) return;
  h.loading = true;
  enqueueStorage(terminalId, async () => {
    try {
      const stored = parseStoredRequests(await kvGet(requestHistoryKey(terminalId)), terminalId);
      // The tab was closed while reading: do not bring its history back.
      if (histories.get(terminalId) !== h) return;
      h.loaded = true;
      if (stored.length > 0) {
        h.entries = mergeRequests(h.entries, stored);
        notify();
      }
    } finally {
      h.loading = false;
    }
  });
}

/** Put an entry on top of its tab's history and save it. */
export function addRequest(entry: SharedRequest): void {
  const h = historyOf(entry.terminalId);
  h.entries = mergeRequests([entry], h.entries);
  // Saving before the old entries are read would overwrite them: load first, then save both.
  loadRequestHistory(entry.terminalId);
  enqueueStorage(entry.terminalId, async () => {
    if (histories.get(entry.terminalId) !== h || !h.loaded) return;
    await kvSet(requestHistoryKey(entry.terminalId), JSON.stringify(h.entries));
  });
  notify();
}

let idSeq = 0;

/** The owner sent `text` to the agent in this tab. */
export function recordHostPrompt(terminalId: string, text: string, at = Date.now()): void {
  const trimmed = text.trim();
  if (!terminalId || !trimmed) return;
  addRequest({
    id: `${at.toString(36)}-${(idSeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    terminalId,
    at,
    kind: 'prompt',
    author: { id: 'host', name: '', kind: 'host' },
    text: trimmed,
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

/** The tab was deleted: forget its history, on disk too. */
export function dropRequestHistory(terminalId: string): void {
  const had = (histories.get(terminalId)?.entries.length ?? 0) > 0;
  histories.delete(terminalId);
  enqueueStorage(terminalId, () => kvDelete(requestHistoryKey(terminalId)));
  if (had) notify();
}
