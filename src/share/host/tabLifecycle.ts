// What the Rust side cannot see for itself: that a tab was closed (and not restarted), and that the
// agent of a shared tab quit, so that a plain shell would be shown to the guests from then on.
import { isTauri } from '@tauri-apps/api/core';
import {
  AGENT_STATUS_EVENT, clearedStatusDisplay, RESET_PLACEHOLDER_MS, type AgentStatusEventDetail,
} from '../../terminal/agentAlert';
import { AGENT_GONE_EVENT, agentPresenceHere, PTY_REPLAYED_EVENT, type AgentPresence } from '../../terminal/agentPresence';
import { isManualTab } from '../../terminal/manualTab';
import { shareStore, type ShareStore } from './shareStore';

const END_RETRY_MS = 5_000;
const END_TRIES = 3;

/** For every tab that is closed for good, shared or not. Never for a restart under the same id. */
export function endShareOfClosedTab(terminalId: string, store: ShareStore = shareStore, tries = END_TRIES): void {
  if (store === shareStore && !isTauri()) return;
  store.api.endForTerminal({ terminalId }).catch(() => {
    console.error('[Share] share_end_for_terminal failed');
    if (tries > 1) setTimeout(() => endShareOfClosedTab(terminalId, store, tries - 1), END_RETRY_MS);
  });
}

/**
 * An agent that takes back its status usually quits, but one that starts anew in the same tab asks
 * for support right after. This is how long that has.
 */
export const QUIT_GRACE_MS = 1_000;
/** A share that just went live, in a tab where no agent says it is there. */
export const NO_REPORT_MS = 3_000;

/**
 * What speaks against showing the tab. null: nothing, or this window does not have it. In a tab for an agent
 * that never reports (manualTab.ts) that is a shell prompt alone: that nobody knows is as it always is there.
 */
function noAgentHere(terminalId: string): Exclude<AgentPresence, 'running'> | null {
  const presence = agentPresenceHere(terminalId);
  if (!presence || presence === 'running') return null;
  return presence !== 'shell' && isManualTab(terminalId) ? null : presence;
}

/**
 * Pauses the share of a tab when no agent is in it any more: the invites stay, the host starts it
 * again. Only for the terminals of this window; a popped-out one is judged by its own window.
 */
export function startAgentQuitPause(store: ShareStore): () => void {
  const waiting = new Map<string, { timer: ReturnType<typeof setTimeout>; due: number }>();
  const cancel = (terminalId: string) => {
    clearTimeout(waiting.get(terminalId)?.timer);
    waiting.delete(terminalId);
  };
  /** Pauses unless an agent has said by then that it runs, or the tab has moved to another window. */
  const giveTime = (terminalId: string, ms: number) => {
    const due = Date.now() + ms;
    if ((waiting.get(terminalId)?.due ?? Infinity) <= due) return;
    cancel(terminalId);
    const timer = setTimeout(() => {
      const seen = noAgentHere(terminalId);
      if (seen) pause(terminalId, seen); else cancel(terminalId);
    }, ms);
    waiting.set(terminalId, { timer, due });
  };

  /** Only `shell` says that the agent quit. With the others nobody knows. */
  const pause = (terminalId: string, seen: Exclude<AgentPresence, 'running'>, tries = END_TRIES) => {
    cancel(terminalId);
    const share = store.shareForTerminal(terminalId);
    // A first invite or a resume that still waits for its tunnel would go live later, with the shell.
    const starting = store.getSnapshot().tunnel === 'starting';
    const failed = () => {
      console.error('[Share] pausing without an agent failed');
      // Something newer is known by now. Not that a command was started at the prompt: the agent did quit.
      if (tries <= 1 || waiting.has(terminalId) || agentPresenceHere(terminalId) === 'running') return;
      const timer = setTimeout(() => pause(terminalId, seen, tries - 1), END_RETRY_MS);
      waiting.set(terminalId, { timer, due: Date.now() + END_RETRY_MS });
    };
    if (share && (share.state === 'live' || starting)) {
      const why = seen === 'shell' ? { agentQuit: true } : { agentUnknown: true };
      store.api.pause({ shareId: share.shareId, ...why }).catch(failed);
    } else if (!share && starting) {
      // There is no share to pause yet: this only stops the start.
      store.api.endForTerminal({ terminalId }).catch(failed);
    }
  };

  const onStatus = (e: Event) => {
    const d = (e as CustomEvent<AgentStatusEventDetail | undefined>).detail;
    // A replayed report is an old one, and a stale one was dropped by us, not by the agent.
    if (!d?.terminalId || d.replaying || d.stale) return;
    const cleared = clearedStatusDisplay(d);
    if (cleared === 'drop') { giveTime(d.terminalId, QUIT_GRACE_MS); return; }
    cancel(d.terminalId);
    // Another agent only asked so far. It may be one that never says more.
    if (cleared === 'idle') giveTime(d.terminalId, RESET_PLACEHOLDER_MS);
  };
  const terminalOf = (e: Event) => (e as CustomEvent<{ terminalId?: string } | undefined>).detail?.terminalId;
  const onGone = (e: Event) => {
    const id = terminalOf(e);
    if (id) pause(id, 'shell');
  };
  // The agent quit while nobody read the terminal, for example while the page was loading again.
  const onReplayed = (e: Event) => {
    const id = terminalOf(e);
    const seen = id && noAgentHere(id);
    // `left` too: an agent that was started after the prompt would have reported since.
    if (id && (seen === 'shell' || seen === 'left')) pause(id, seen);
  };

  /** Shares seen live. null until the first answer: those went live before this window looked. */
  let live: Set<string> | null = null;
  const onShares = () => {
    const { ready, shares } = store.getSnapshot();
    if (!ready) return;
    const before = live;
    const now = shares.filter((share) => share.state === 'live');
    live = new Set(now.map((share) => share.shareId));
    for (const { shareId, terminalId } of now) {
      if (before?.has(shareId)) continue;
      const seen = noAgentHere(terminalId);
      if (seen === 'shell') pause(terminalId, seen);
      // After a page load the report of a running agent may be older than the saved output, so not
      // knowing is no reason to stop a share that was checked when it started.
      // `left` does know: the shell was there, and what was started since has not reported.
      else if (seen === 'left' || (seen === 'unknown' && before)) giveTime(terminalId, NO_REPORT_MS);
    }
  };

  const unsubscribe = store.subscribe(onShares);
  onShares();
  window.addEventListener(AGENT_STATUS_EVENT, onStatus);
  window.addEventListener(AGENT_GONE_EVENT, onGone);
  window.addEventListener(PTY_REPLAYED_EVENT, onReplayed);
  return () => {
    unsubscribe();
    window.removeEventListener(AGENT_STATUS_EVENT, onStatus);
    window.removeEventListener(AGENT_GONE_EVENT, onGone);
    window.removeEventListener(PTY_REPLAYED_EVENT, onReplayed);
    waiting.forEach(({ timer }) => clearTimeout(timer));
  };
}
