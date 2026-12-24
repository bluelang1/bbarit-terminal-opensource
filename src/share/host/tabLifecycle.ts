// What the Rust side cannot see for itself: that a tab was closed (and not restarted), and that the
// agent of a shared tab quit, so that a plain shell would be shown to the guests from then on.
import { isTauri } from '@tauri-apps/api/core';
import { AGENT_STATUS_EVENT, clearedStatusDisplay, type AgentStatusEventDetail } from '../../terminal/agentAlert';
import type { SharedTab } from './shareApi';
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

/** The shell prompt is back (OSC 133 A), or the terminal's process ended: no agent runs in it. */
export const AGENT_GONE_EVENT = 'octo-agent-gone';

export function reportAgentGone(terminalId: string): void {
  window.dispatchEvent(new CustomEvent(AGENT_GONE_EVENT, { detail: { terminalId } }));
}

/**
 * An agent that takes back its status usually quits, but one that starts anew in the same tab asks
 * for support right after. This is how long that has.
 */
export const QUIT_GRACE_MS = 1_000;

/** Pauses the share of a tab when its agent quits: the invites stay, the host starts it again. */
export function startAgentQuitPause(store: ShareStore, onPaused?: (share: SharedTab) => void): () => void {
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  const cancel = (terminalId: string) => {
    clearTimeout(waiting.get(terminalId));
    waiting.delete(terminalId);
  };

  const quit = (terminalId: string) => {
    cancel(terminalId);
    const share = store.shareForTerminal(terminalId);
    // A first invite or a resume that still waits for its tunnel would go live later, with the shell.
    const starting = store.getSnapshot().tunnel === 'starting';
    const failed = () => { console.error('[Share] pausing after the agent quit failed'); };
    if (share && (share.state === 'live' || starting)) {
      store.api.pause({ shareId: share.shareId }).then(() => { if (share.state === 'live') onPaused?.(share); }, failed);
    } else if (!share && starting) {
      // There is no share to pause yet: this only stops the start.
      store.api.endForTerminal({ terminalId }).catch(failed);
    }
  };

  const onStatus = (e: Event) => {
    const d = (e as CustomEvent<AgentStatusEventDetail | undefined>).detail;
    // A replayed report is an old one, and a stale one was dropped by us, not by the agent.
    if (!d?.terminalId || d.replaying || d.stale) return;
    if (clearedStatusDisplay(d) !== 'drop') cancel(d.terminalId);
    else if (!waiting.has(d.terminalId)) waiting.set(d.terminalId, setTimeout(() => quit(d.terminalId), QUIT_GRACE_MS));
  };
  const onGone = (e: Event) => {
    const id = (e as CustomEvent<{ terminalId?: string } | undefined>).detail?.terminalId;
    if (id) quit(id);
  };

  // The store only knows the shares while somebody listens.
  const unsubscribe = store.subscribe(() => {});
  window.addEventListener(AGENT_STATUS_EVENT, onStatus);
  window.addEventListener(AGENT_GONE_EVENT, onGone);
  return () => {
    unsubscribe();
    window.removeEventListener(AGENT_STATUS_EVENT, onStatus);
    window.removeEventListener(AGENT_GONE_EVENT, onGone);
    waiting.forEach((timer) => clearTimeout(timer));
  };
}
