// Tells the guests of a shared tab which requests wait, in their order. Only while it is shared, and
// only when something in it has changed.
import type { CollabQueue } from './collabQueue';
import type { ShareStore } from './shareStore';

/** Between two of one share at least. What came and went meanwhile is never told. */
export const QUEUE_PUBLISH_DELAY_MS = 250;
/** After a failed one. */
export const QUEUE_RETRY_MS = 5_000;

interface Told {
  shareId: string;
  /** undefined: nothing yet. Then an empty line is told, too: the server may have an old one. */
  line?: string;
  timer?: ReturnType<typeof setTimeout>;
  isSending: boolean;
}

/** Returns the function that stops it. */
export function startQueuePublisher(store: ShareStore, queue: Pick<CollabQueue, 'rows' | 'authorCanSend' | 'subscribeRows'>): () => void {
  const shared = new Map<string, Told>();

  const lineOf = (terminalId: string) => {
    const rows = queue.rows(terminalId);
    // What goes in now waits no longer, and nobody can take it back.
    const ids = rows.filter((row) => row.state !== 'writing').map((row) => row.id);
    return { terminalId, ids, authorCanSend: ids.length > 0 && ids[0] === rows[0].id && queue.authorCanSend(terminalId) };
  };

  const schedule = (terminalId: string, delay = QUEUE_PUBLISH_DELAY_MS) => {
    const told = shared.get(terminalId);
    if (!told || told.timer !== undefined || told.isSending) return;
    told.timer = setTimeout(() => { told.timer = undefined; void send(terminalId, told); }, delay);
  };

  const send = async (terminalId: string, told: Told) => {
    const args = lineOf(terminalId);
    const line = JSON.stringify(args);
    if (line === told.line) return;
    // One at a time, or an older line could arrive last.
    told.isSending = true;
    let isTold = false;
    try { isTold = await store.api.publishQueue(args); } catch { /* tried again below */ }
    told.isSending = false;
    if (shared.get(terminalId) !== told) return;
    if (isTold) told.line = line;
    schedule(terminalId, isTold ? QUEUE_PUBLISH_DELAY_MS : QUEUE_RETRY_MS);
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
      shared.set(terminalId, { shareId, isSending: false });
      schedule(terminalId);
    }
  };

  const unsubscribe = [store.subscribe(onShares), queue.subscribeRows(() => { for (const id of shared.keys()) schedule(id); })];
  onShares();
  return () => {
    unsubscribe.forEach((fn) => fn());
    for (const terminalId of [...shared.keys()]) drop(terminalId);
  };
}
