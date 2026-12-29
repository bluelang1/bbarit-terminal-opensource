// What became of the requests of this guest. The server answers each one (`result`), and once more when
// one that was taken is refused later. What waits is in the history, too, where the request has the id
// the answer called `ref`; one that is refused at once has no row there. And the
// line of everybody's requests that wait (`queue`), with what this guest wants with the own ones.

import {
  refusedReason, removeInvisible, type HistoryItem, type LineReason, type RefusedReason, type RequestState, type ServerMsg,
} from '../protocol';

type Result = Extract<ServerMsg, { t: 'result' }>;

export interface SentRequest {
  id: string;
  text: string;
  /** Requests of this guest that were in the history before: this one is not among them. */
  seen: readonly string[];
  answer?: { ok: true; ref?: string } | { ok: false; ref?: string; reason?: RefusedReason };
  /** The connection it was sent over is gone. */
  before?: true;
}

export interface OwnRequest {
  key: string;
  /** The server's id of it, once it is known. */
  ref?: string;
  text: string;
  /** `sending`: no answer yet. `lost`: the connection went away before the answer came. */
  state: 'sending' | 'lost' | RequestState;
  reason?: RefusedReason;
}

/** This guest has asked for one of the own requests to be cancelled or sent. `done`: the host's app said yes to a cancel. */
export interface OrderNote { state: 'asked' | 'done' | 'refused'; what: 'cancel' | 'send'; reason?: RefusedReason | LineReason }
/** By the server's id of the request. */
export type Orders = Readonly<Record<string, OrderNote>>;

/** A waiting request, of anybody. */
export interface LineRow {
  id: string;
  name: string;
  host: boolean;
  common?: boolean;
  own: boolean;
  text: string;
  /** Of this guest, first in the line, and the host's app would take it now. */
  canSend: boolean;
  note?: OrderNote;
}

export const isWaiting = ({ state }: OwnRequest): boolean => state === 'sending' || state === 'queued';

export const withAnswer = (sent: SentRequest[], msg: Result): SentRequest[] =>
  sent.map(request => {
    if (request.id !== msg.id) return request;
    const reason = refusedReason(msg.reason);
    // The host's app can refuse one later that it has taken. The history may still have it as waiting.
    const ref = msg.ref ?? request.answer?.ref;
    const known = ref === undefined ? {} : { ref };
    return { ...request, answer: msg.ok ? { ok: true, ...known } : { ok: false, ...known, ...(reason === undefined ? {} : { reason }) } };
  });

export function withOrderAnswer(orders: Orders, { id, ok, reason }: Result): Orders {
  const note = Object.hasOwn(orders, id) ? orders[id] : undefined;
  if (note?.state !== 'asked') return orders;
  // A yes to `send` only says that it is tried.
  if (ok && note.what === 'send') return withoutOrders(orders, [id]);
  return { ...orders, [id]: ok ? { ...note, state: 'done' } : { ...note, state: 'refused', ...(reason ? { reason } : {}) } };
}

export const withoutOrders = (orders: Orders, ids: readonly string[]): Orders =>
  Object.fromEntries(Object.entries(orders).filter(([id]) => !ids.includes(id)));

export const afterDisconnect = (sent: SentRequest[]): SentRequest[] =>
  (sent.every(request => request.before) ? sent : sent.map(request => ({ ...request, before: true as const })));

// The server removes what nobody sees; the end may be cut off.
const sameText = (text: string, item: HistoryItem): boolean => {
  const plain = removeInvisible(text).trim();
  const shown = removeInvisible(item.text).trim();
  return item.truncated ? plain.startsWith(shown) : plain === shown;
};

/** Oldest first. Also those that wait since before this page was opened. */
export function ownRequests(sent: readonly SentRequest[], history: readonly HistoryItem[], you: string | null): OwnRequest[] {
  const mine = you === null ? [] : history.filter(item => item.from === you);
  const taken = new Set(sent.flatMap(({ answer }) => (answer?.ref !== undefined ? [answer.ref] : [])));
  /** The history can be faster than the answer, and the answer can be lost: then the text tells. */
  const byText = ({ text, seen }: SentRequest) => {
    const found = [...mine].reverse().find(item =>!taken.has(item.id) && !seen.includes(item.id) && sameText(text, item));
    if (found) taken.add(found.id);
    return found;
  };
  const rows = sent.flatMap((request): OwnRequest[] => {
    const { id: key, text, answer, before } = request;
    if (answer?.ok === false) {
      return [{ key, ...(answer.ref === undefined ? {} : { ref: answer.ref }), text, state: 'refused', ...(answer.reason ? { reason: answer.reason } : {}) }];
    }
    const item = answer?.ref !== undefined ? mine.find(({ id }) => id === answer.ref) : byText(request);
    if (item) return [{ key, ref: item.id, text, state: item.status ?? 'queued', ...(item.reason ? { reason: item.reason } : {}) }];
    if (!answer) return [{ key, text, state: before ? 'lost' : 'sending' }];
    // Taken, but the history of the new connection does not know it: nothing more will come.
    return before ? [] : [{ key, ref: answer.ref, text, state: 'queued' }];
  });
  const older = mine
    .filter(item => item.status === 'queued' && !taken.has(item.id))
    .map((item): OwnRequest => ({ key: item.id, ref: item.id, text: item.text, state: 'queued' }))
    .reverse(); // the history is newest first
  return [...older, ...rows];
}

/** The line in its order. A request that the history does not have yet has its place, too. */
export function lineRows(
  queue: Extract<ServerMsg, { t: 'queue' }> | null, history: readonly HistoryItem[], ownRows: readonly OwnRequest[], you: string | null, orders: Orders,
): LineRow[] {
  return (queue?.ids ?? []).map((id, i): LineRow => {
    const item = history.find(entry => entry.id === id);
    const mine = ownRows.find(({ ref }) => ref === id);
    const own = !!mine || (you !== null && item?.from === you);
    return {
      id, name: item?.name ?? '', host: item?.host ?? false, common: item?.common, own, text: item?.text ?? mine?.text ?? '…',
      canSend: own && i === 0 && queue?.head?.ref === id && queue.head.authorCanSend,
      ...(Object.hasOwn(orders, id) ? { note: orders[id] } : {}),
    };
  });
}
