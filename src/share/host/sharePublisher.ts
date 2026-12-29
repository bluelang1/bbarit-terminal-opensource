// Sends what a guest sees besides the screen: the agent's status and the tab's request history.
// Only for terminals that are shared right now, and only what changed since the last time.
import { useEffect, useRef } from 'react';
import { AGENT_STATUS_EVENT, clearedStatusDisplay, type AgentStatusEventDetail } from '../../terminal/agentAlert';
import { agentPresenceHere, subscribeAgentPresence } from '../../terminal/agentPresence';
import {
  loadRequestHistory, requestHistoryOf, subscribeRequestHistory, type SharedRequest,
} from '../../terminal/requestHistory';
import type { Status } from '../protocol';
import type { GuestHistoryItem, SharePublishArgs } from './shareApi';
import { shareStore, type ShareStore } from './shareStore';

export const PUBLISH_DELAY_MS = 300;
/** After a failed publish. */
export const PUBLISH_RETRY_MS = 5_000;
/** In characters. Same as MAX_HISTORY_TEXT_CHARS in src-tauri/src/share/registry.rs. */
export const GUEST_TEXT_MAX = 2_000;

const STATES: readonly string[] = ['working', 'blocked', 'done', 'idle'] satisfies Status['state'][];
const KINDS: readonly string[] = ['permission', 'question', 'auth'];

/**
 * An OSC 7501 report as a guest sees it. Known words only: the report's own text (`msg`) and
 * anything a program puts into `kind` stay here. null: no status.
 */
export function guestStatus(
  report: { state: string; kind?: string; cleared?: boolean; reset?: boolean } | null | undefined,
): Status | null {
  if (!report) return null;
  const cleared = clearedStatusDisplay(report);
  if (cleared) return cleared === 'idle' ? { state: 'idle' } : null;
  if (!STATES.includes(report.state)) return null;
  const state = report.state as Status['state'];
  return state === 'blocked' && report.kind && KINDS.includes(report.kind) ? { state, kind: report.kind } : { state };
}

/** Who sent a request and what became of it. Of the host's own only that it waits, or was not sent. */
function guestPart({ author, status, refusedReason }: SharedRequest): Partial<GuestHistoryItem> {
  const isHosts = author.kind === 'host';
  if (isHosts && status === 'sent') return {};
  return {
    ...(isHosts ? {} : { from: author.id }),
    ...(author.invite === 'common' ? { common: true } : {}),
    status,
    // `stale` is about approvals; guests do not know the word, and the server refuses it.
    ...(status === 'refused' && refusedReason ? { reason: refusedReason === 'stale' ? 'cancelled' : refusedReason } : {}),
  };
}

/** Newest first, like the history itself. */
export function guestHistory(entries: readonly SharedRequest[], hostName: string): GuestHistoryItem[] {
  return entries.filter((r) => r.kind === 'prompt').map((r) => {
    // A character can be two units long, so a text this short needs no closer look.
    const points = r.text.length > GUEST_TEXT_MAX ? Array.from(r.text) : null;
    const cut = !!points && points.length > GUEST_TEXT_MAX;
    const host = r.author.kind === 'host';
    return {
      id: r.id,
      at: r.at,
      name: r.author.name || (host ? hostName : ''),
      host,
      ...(r.automatic ? { automatic: true } : {}),
      text: cut ? points.slice(0, GUEST_TEXT_MAX).join('') : r.text,
      ...(cut || r.truncated ? { truncated: true } : {}),
      ...guestPart(r),
    };
  });
}

/** What the guests of one share were told last. */
interface Told {
  shareId: string;
  status?: string;
  entries?: readonly SharedRequest[];
  hostName?: string;
  timer?: ReturnType<typeof setTimeout>;
  sending: boolean;
}

export interface SharePublisher {
  onAgentStatus(detail: AgentStatusEventDetail): void;
  setHostName(name: string): void;
  stop(): void;
}

export function startSharePublisher(store: ShareStore, initialHostName = ''): SharePublisher {
  let hostName = initialHostName;
  // Kept for every terminal: a share can start long after the last report.
  // undefined: the terminal was away since, and nothing was reported here yet.
  const statuses = new Map<string, Status | null | undefined>();
  const shared = new Map<string, Told>();
  /** Popped out, so its own window tells the status; or its saved output is being written again. */
  const away = new Set<string>();

  /** What was heard before the terminal went away is old: its window may have told something newer. */
  const isAway = (terminalId: string): boolean => {
    if (agentPresenceHere(terminalId) !== undefined) { away.delete(terminalId); return false; }
    if (!away.has(terminalId)) { away.add(terminalId); statuses.set(terminalId, undefined); }
    return true;
  };

  const schedule = (terminalId: string, delay = PUBLISH_DELAY_MS) => {
    const told = shared.get(terminalId);
    // Not pushed back by the next change: a busy agent must not hold up its own status.
    if (!told || told.timer !== undefined || told.sending) return;
    told.timer = setTimeout(() => { told.timer = undefined; void send(terminalId, told); }, delay);
  };

  const send = async (terminalId: string, told: Told) => {
    const elsewhere = isAway(terminalId);
    const status = statuses.has(terminalId) ? statuses.get(terminalId) : null;
    // Without one the guests keep what they have. The next report is told even if it is the same
    // as the last one from here.
    const statusKey = elsewhere || status === undefined ? undefined : JSON.stringify(status);
    if (statusKey === undefined) told.status = undefined;
    const entries = requestHistoryOf(terminalId);
    const name = hostName;
    const args: SharePublishArgs = { terminalId };
    if (told.status !== statusKey) args.status = status;
    if (told.entries !== entries || told.hostName !== name) args.history = guestHistory(entries, name);
    if (args.status === undefined && args.history === undefined) return;
    // One at a time, or an older state could arrive last.
    told.sending = true;
    // False: the Rust side does not have the share (any more, or yet).
    let ok = false;
    try { ok = await store.api.publish(args); } catch { /* tried again below */ }
    told.sending = false;
    if (shared.get(terminalId) !== told) return;
    if (ok) Object.assign(told, { status: statusKey, entries, hostName: name } satisfies Partial<Told>);
    schedule(terminalId, ok ? PUBLISH_DELAY_MS : PUBLISH_RETRY_MS);
  };

  const drop = (terminalId: string) => {
    clearTimeout(shared.get(terminalId)?.timer);
    shared.delete(terminalId);
  };

  const onShares = () => {
    const live = new Map(store.getSnapshot().shares.filter((s) => s.state === 'live').map((s) => [s.terminalId, s.shareId]));
    for (const [terminalId, told] of [...shared]) if (live.get(terminalId) !== told.shareId) drop(terminalId);
    for (const [terminalId, shareId] of live) {
      if (shared.has(terminalId)) continue;
      shared.set(terminalId, { shareId, sending: false });
      loadRequestHistory(terminalId);
      schedule(terminalId);
    }
  };
  const all = () => { for (const terminalId of shared.keys()) { isAway(terminalId); schedule(terminalId); } };

  const unsubscribe = [store.subscribe(onShares), subscribeRequestHistory(all), subscribeAgentPresence(all)];
  onShares();

  return {
    onAgentStatus(detail) {
      if (!detail?.terminalId) return;
      // First, or a report in the saved output would be forgotten with the old ones.
      isAway(detail.terminalId);
      statuses.set(detail.terminalId, guestStatus(detail));
      schedule(detail.terminalId);
    },
    setHostName(name) { hostName = name; all(); },
    stop() {
      unsubscribe.forEach((fn) => fn());
      for (const terminalId of [...shared.keys()]) drop(terminalId);
    },
  };
}

/** Once, in the main window (the only one that has the request history). */
export function useSharePublisher({ hostName, store = shareStore }: { hostName: string; store?: ShareStore }): void {
  const publisher = useRef<SharePublisher | null>(null);
  const nameRef = useRef(hostName);
  nameRef.current = hostName;
  useEffect(() => {
    const p = startSharePublisher(store, nameRef.current);
    publisher.current = p;
    const onStatus = (e: Event) => p.onAgentStatus((e as CustomEvent<AgentStatusEventDetail>).detail);
    window.addEventListener(AGENT_STATUS_EVENT, onStatus);
    return () => {
      window.removeEventListener(AGENT_STATUS_EVENT, onStatus);
      publisher.current = null;
      p.stop();
    };
  }, [store]);
  useEffect(() => { publisher.current?.setHostName(hostName); }, [hostName]);
}
