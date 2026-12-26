// Connects the line of guests' requests (collabQueue.ts) to the app: the share server, the input
// gate, the request history and the state of the terminals. The main window alone runs it: it has
// the request history and gets the `share-request` events.
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { AGENT_STATUS_EVENT, type AgentStatusEventDetail } from '../../terminal/agentAlert';
import { agentPresenceHere } from '../../terminal/agentPresence';
import { looksLikePlainShellPrompt } from '../../terminal/agentReadiness';
import { isBracketedPasteOn, isHumanTyping, pendingUnsentText, queueAutoInput } from '../../terminal/inputGate';
import { hasPendingInput } from '../../terminal/lastCommand';
import type { AgentTabState } from '../../terminal/programStatus';
import { addRequest, lastPromptReportAt, updateRequest } from '../../terminal/requestHistory';
import { createCollabQueue } from './collabQueue';
import type { ShareStore } from './shareStore';

/** What only App.tsx and XTerminal know about a terminal. */
export interface CollabTyping {
  /** The last rows as plain text. */
  readTail(terminalId: string): Promise<string>;
  agentState(terminalId: string): AgentTabState | undefined;
  /** Before something is typed, for example to learn which key sends it. */
  prepare(terminalId: string): Promise<void>;
}

/** By the label of the window, like ConfigContext does. */
export function isMainWindow(): boolean {
  if (!isTauri()) return true;
  try { return getCurrentWindow().label === 'main'; } catch { return false; }
}

/** Returns the function that stops it; what still waits is refused then. */
export function startCollabQueue(store: ShareStore, typing: () => CollabTyping & { guestWord: string }, inMain = isMainWindow): () => void {
  if (!inMain()) return () => {};

  // Claude reports each prompt it takes. For other agents a new round of work has to do.
  const states = new Map<string, AgentTabState>();
  const workStartedAt = new Map<string, number>();
  const onStatus = (e: Event) => {
    const d = (e as CustomEvent<AgentStatusEventDetail | undefined>).detail;
    if (!d?.terminalId || d.replaying) return;
    const before = states.get(d.terminalId);
    states.set(d.terminalId, d.state);
    const starts = d.state === 'working' && (before === 'idle' || before === 'done');
    if (starts && store.shareForTerminal(d.terminalId)?.cliType !== 'claude') workStartedAt.set(d.terminalId, Date.now());
  };
  window.addEventListener(AGENT_STATUS_EVENT, onStatus);

  const queue = createCollabQueue({
    shareForTerminal: store.shareForTerminal,
    subscribe: store.subscribe,
    api: store.api,
    presence: agentPresenceHere,
    isBlocked: (id) => typing().agentState(id) === 'blocked',
    isHumanTyping,
    atShellPrompt: async (id) => looksLikePlainShellPrompt(await typing().readTail(id)),
    hasUnsent: (id) => pendingUnsentText(id) !== null,
    lastSubmitAt: (id) => Math.max(lastPromptReportAt(id), workStartedAt.get(id) ?? 0),
    hasDraft: hasPendingInput,
    takesPastes: isBracketedPasteOn,
    guestWord: () => typing().guestWord,
    prepare: (id) => typing().prepare(id).catch(() => {}),
    // Without a wait in the gate: a request that waits for the host is looked at anew each time.
    type: (id, text, questions) => queueAutoInput(id, text, { source: 'collab', submit: true, maxWaitMs: 0, ...questions }),
    record: addRequest,
    update: updateRequest,
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
  });
  const listening = store.api.onRequest(queue.onRequest);
  listening.catch(() => { console.error('[Share] listening for requests failed'); });

  return () => {
    window.removeEventListener(AGENT_STATUS_EVENT, onStatus);
    listening.then((unlisten) => unlisten()).catch(() => {});
    queue.stop();
  };
}
