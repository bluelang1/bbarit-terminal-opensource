// Connects the line of guests' requests (collabQueue.ts) to the app: the share server, the input
// gate, the request history and the state of the terminals. The main window alone runs it: it has
// the request history and gets the `share-request` events.
import { useSyncExternalStore } from 'react';
import { isMainWindow } from '../../mainWindow';
import { AGENT_STATUS_EVENT, type AgentStatusEventDetail } from '../../terminal/agentAlert';
import { agentPresenceHere } from '../../terminal/agentPresence';
import { looksLikePlainShellPrompt, looksLikeShellScreen } from '../../terminal/agentReadiness';
import { noteForeignWork } from '../../terminal/autoApproveHost';
import { holdsAppText, inputBoxMayHoldText, leftoverOf, setGuestsMayType } from '../../terminal/inputBox';
import {
  cancelPendingUnsent, giveBoxToRequest, isBlocked, isBracketedPasteOn, isClaudeTab, isHumanTyping, pendingUnsentText, queueAutoInput,
  submitKeyFor, takeBoxBack,
} from '../../terminal/inputGate';
import { isManualTab } from '../../terminal/manualTab';
import type { AgentTabState } from '../../terminal/programStatus';
import { addRequest, noteGuestLine, noteOwnLine, removeRequest, updateRequest } from '../../terminal/requestHistory';
import { setCollabHold } from './collabHold';
import { createCollabQueue, type CollabQueue, type OwnAnswer, type QueueRow } from './collabQueue';
import { startQueuePublisher } from './queuePublisher';
import type { GuestOrder } from './shareApi';
import type { ShareStore } from './shareStore';

/** What only App.tsx and XTerminal know about a terminal. */
export interface CollabTyping {
  /** The last rows as plain text: 12, or as many as asked for. */
  readTail(terminalId: string, rows?: number): Promise<string>;
  agentState(terminalId: string): AgentTabState | undefined;
  /** Before something is typed, for example to learn which key sends it. */
  prepare(terminalId: string): Promise<void>;
}

/** The one that runs, for the window that shows its line. */
let running: CollabQueue | null = null;
const NO_ROWS: readonly QueueRow[] = [];
/** Of their own, because the window may be there before the line runs. */
const rowListeners = new Set<() => void>();
const rowsChanged = () => { rowListeners.forEach((fn) => fn()); };

export function subscribeRequestRows(fn: () => void): () => void {
  rowListeners.add(fn);
  return () => { rowListeners.delete(fn); };
}
/** The same array for as long as the line is the same. */
export const requestRowsOf = (terminalId: string): readonly QueueRow[] => running?.rows(terminalId) ?? NO_ROWS;
/** The requests that wait in this terminal, in their order. */
export const useRequestRows = (terminalId: string): readonly QueueRow[] => useSyncExternalStore(subscribeRequestRows, () => requestRowsOf(terminalId));
/** What the answers mean: CollabQueue. */
export const cancelRequest = (terminalId: string, requestId: string): ReturnType<CollabQueue['cancel']> => (
  running?.cancel(terminalId, requestId, 'host') ?? 'gone');
export const sendRequestNow = (terminalId: string, requestId: string): ReturnType<CollabQueue['sendNow']> => (
  running?.sendNow(terminalId, requestId, 'host') ?? 'gone');
export const addOwnRequest = (terminalId: string, text: string): OwnAnswer => running?.addOwn(terminalId, text) ?? 'off';

/** Returns the function that stops it; what still waits is refused then. */
export function startCollabQueue(store: ShareStore, typing: () => CollabTyping & { guestWord: string }, inMain = isMainWindow): () => void {
  if (!inMain()) return () => {};

  const { api } = store;
  // After a reload the server still counts what the page before had taken, and nobody else ends that. What
  // comes meanwhile is not taken before it is over, or it would be freed with the others.
  let freeing: Promise<void> | null = api.requestsReset()
    .catch(() => { console.error('[Share] share_requests_reset failed'); })
    .then(() => { freeing = null; });
  const queue = createCollabQueue({
    shareForTerminal: store.shareForTerminal,
    subscribe: store.subscribe,
    api: {
      requestAck: (answer) => (freeing ? freeing.then(() => api.requestAck(answer)) : api.requestAck(answer)),
      requestDone: (end) => api.requestDone(end),
      requestGate: (asked) => api.requestGate(asked),
      ownGate: (asked) => api.ownGate(asked),
    },
    presence: agentPresenceHere,
    isClaudeTab,
    // The gate still knows of a dialog when the report of it got too old to be shown.
    agentState: (id) => (isBlocked(id) ? 'blocked' : typing().agentState(id)),
    isHumanTyping,
    boxMayHoldText: inputBoxMayHoldText,
    confirmBoxEmpty: giveBoxToRequest,
    boxTurnOver: takeBoxBack,
    manualOnly: isManualTab,
    hasLeftover: (id) => leftoverOf(id) !== undefined,
    hasOwnLeftover: holdsAppText,
    atShellPrompt: async (id) => looksLikePlainShellPrompt(await typing().readTail(id)),
    // Enough rows for what tmux leaves empty above its own row, and for a long text in a narrow terminal.
    looksLikeShell: async (id, typed = '') => looksLikeShellScreen(await typing().readTail(id, 100 + Math.ceil(typed.length / 15)), typed),
    hasUnsent: (id) => pendingUnsentText(id) !== null,
    cancelUnsent: (id) => cancelPendingUnsent(id, 'collab'),
    takesPastes: isBracketedPasteOn,
    guestWord: () => typing().guestWord,
    prepare: (id) => typing().prepare(id).catch(() => {}),
    canSubmit: (id) => !submitKeyFor(id).uncertain,
    // Without a wait in the gate: a request that waits for the host is looked at anew each time.
    type: (id, text, author, questions, isHostSent) => {
      // A guest's text is somebody else's work in this tab; the host's own request is not.
      if (author) noteForeignWork(id, 'guests');
      return queueAutoInput(id, text, {
        source: 'collab', submit: true, maxWaitMs: 0, ...questions,
        ...(author ? { origin: 'foreign', guestName: author.name, guestCommon: author.invite !== 'personal' } : { origin: 'own' }),
        ...(isHostSent && { hostSent: true }),
      });
    },
    noteLine: (id, line, ownRow) => { if (ownRow === undefined) noteGuestLine(id, line); else noteOwnLine(id, line, ownRow); },
    record: addRequest,
    update: updateRequest,
    remove: removeRequest,
    setHold: (id, kind) => setCollabHold(id, kind === 'noReaction' ? { kind, goOn: () => queue.goOn(id) } : kind && { kind }),
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
  });

  running = queue;
  const unsubscribeRows = queue.subscribeRows(rowsChanged);

  const onStatus = (e: Event) => {
    const d = (e as CustomEvent<AgentStatusEventDetail | undefined>).detail;
    if (d?.terminalId && !d.replaying) queue.onAgentState(d.terminalId, d.state);
  };
  window.addEventListener(AGENT_STATUS_EVENT, onStatus);
  // Kept for the next start of the app, in case it goes away while a guest's text is in a box.
  const noteWhoTypes = () => setGuestsMayType(store.getSnapshot().shares.filter((share) => share.allowRequests).map((share) => share.terminalId));
  const unsubscribe = store.subscribe(noteWhoTypes);
  noteWhoTypes();
  /** From the author, as the server has checked. Whether it can be done is for the line to say. */
  const onOrder = ({ orderId, terminalId, requestId, what }: GuestOrder) => {
    const done = what === 'cancel' ? queue.cancel(terminalId, requestId, 'author') : queue.sendNow(terminalId, requestId, 'author');
    const isOk = done === 'cancelled' || done === 'sending';
    // The guest reads `notNow` as "it stays in the line", and this one is going in.
    const isGoingIn = done === 'notNow' && requestRowsOf(terminalId).some((row) => row.id === requestId && row.state === 'writing');
    api.orderAnswer({ orderId, ...(isOk ? { ok: true } : { ok: false, reason: isGoingIn ? 'tooLate' : done }) })
      .catch(() => { console.error('[Share] share_order_answer failed'); });
  };
  const listening = [api.onRequest(queue.onRequest), api.onWithdrawn(queue.onWithdrawn), api.onOrder(onOrder)];
  listening.forEach((l) => { l.catch(() => { console.error('[Share] listening for requests failed'); }); });
  const stopPublishing = startQueuePublisher(store, queue);

  return () => {
    stopPublishing();
    window.removeEventListener(AGENT_STATUS_EVENT, onStatus);
    unsubscribe();
    listening.forEach((l) => { l.then((unlisten) => unlisten()).catch(() => {}); });
    queue.stop();
    unsubscribeRows();
    if (running === queue) running = null;
  };
}
