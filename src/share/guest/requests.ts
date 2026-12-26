// What became of the requests of this guest. The server answers each one once (`result`); what
// happens after that is in the history, where the request has the id the answer called `ref`.

import { removeInvisible, type HistoryItem, type RefusedReason, type RequestState, type ServerMsg } from '../protocol';

export interface SentRequest {
  id: string;
  text: string;
  /** Requests of this guest that were in the history before: this one is not among them. */
  seen: readonly string[];
  answer?: { ok: true; ref?: string } | { ok: false; reason?: RefusedReason };
  /** The connection it was sent over is gone. */
  before?: true;
}

export interface OwnRequest {
  key: string;
  text: string;
  /** `sending`: no answer yet. `lost`: the connection went away before the answer came. */
  state: 'sending' | 'lost' | RequestState;
  reason?: RefusedReason;
}

export const isWaiting = ({ state }: OwnRequest): boolean => state === 'sending' || state === 'queued';

export const withAnswer = (sent: SentRequest[], msg: Extract<ServerMsg, { t: 'result' }>): SentRequest[] =>
  sent.map(request => {
    if (request.id !== msg.id) return request;
    const answer = msg.ok
      ? { ok: true as const, ...(msg.ref === undefined ? {} : { ref: msg.ref }) }
      : { ok: false as const, ...(msg.reason === undefined ? {} : { reason: msg.reason }) };
    return { ...request, answer };
  });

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
  const taken = new Set(sent.flatMap(({ answer }) => (answer?.ok && answer.ref !== undefined ? [answer.ref] : [])));
  /** The history can be faster than the answer, and the answer can be lost: then the text tells. */
  const byText = ({ text, seen }: SentRequest) => {
    const found = [...mine].reverse().find(item =>!taken.has(item.id) && !seen.includes(item.id) && sameText(text, item));
    if (found) taken.add(found.id);
    return found;
  };
  const rows = sent.flatMap((request): OwnRequest[] => {
    const { id: key, text, answer, before } = request;
    if (answer?.ok === false) return [{ key, text, state: 'refused', ...(answer.reason ? { reason: answer.reason } : {}) }];
    const item = answer?.ref !== undefined ? mine.find(({ id }) => id === answer.ref) : byText(request);
    if (item) return [{ key, text, state: item.status ?? 'queued', ...(item.reason ? { reason: item.reason } : {}) }];
    if (!answer) return [{ key, text, state: before ? 'lost' : 'sending' }];
    // Taken, but the history of the new connection does not know it: nothing more will come.
    return before ? [] : [{ key, text, state: 'queued' }];
  });
  const older = mine
    .filter(item => item.status === 'queued' && !taken.has(item.id))
    .map((item): OwnRequest => ({ key: item.id, text: item.text, state: 'queued' }))
    .reverse(); // the history is newest first
  return [...older, ...rows];
}
