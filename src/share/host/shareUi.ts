// What the pieces of the host UI in the main window share: the tabs there are, and which dialog is
// open. The tab menu, the bar and the status bar sit far apart in App.tsx; ShareHostRoot fills this
// in and shows the dialogs.
import { useSyncExternalStore } from 'react';
import type { AgentPresence } from '../../terminal/agentPresence';

export interface ShareTab {
  id: string;
  name: string;
  cliType: string;
}

interface ShareUi {
  tabs: ReadonlyMap<string, ShareTab>;
  /** Terminal whose ShareDialog is open. */
  dialogFor: string | null;
  /** Terminal whose share the host is asked about ending. */
  endFor: string | null;
}

const NOTHING: ShareUi = { tabs: new Map(), dialogFor: null, endFor: null };
let ui = NOTHING;
const listeners = new Set<() => void>();

function set(change: Partial<ShareUi>): void {
  ui = { ...ui, ...change };
  listeners.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

export function setShareTabs(tabs: readonly ShareTab[]): void {
  let changed = tabs.length !== ui.tabs.size;
  const next = new Map(tabs.map((tab) => {
    const old = ui.tabs.get(tab.id);
    if (old && old.name === tab.name && old.cliType === tab.cliType) return [tab.id, old];
    changed = true;
    return [tab.id, tab];
  }));
  if (changed) set({ tabs: next });
}

export const openShareDialog = (terminalId: string) => set({ dialogFor: terminalId, endFor: null });
export const closeShareDialog = () => set({ dialogFor: null });
export const askToEndShare = (terminalId: string | null) => set({ endFor: terminalId });
export const resetShareUi = () => set(NOTHING);

export const useShareUi = (): ShareUi => useSyncExternalStore(subscribe, () => ui);
export const useShareTab = (terminalId: string): ShareTab | undefined =>
  useSyncExternalStore(subscribe, () => ui.tabs.get(terminalId));

/** The same rule as is_shell in src-tauri/src/share/registry.rs. */
export const isShareable = (cliType: string): boolean => !['', 'shell'].includes(cliType.trim().toLowerCase());

/** From a popped-out terminal window to the main one, which has the dialogs. */
export const SHARE_ASK_EVENT = 'share-ask-main';
export interface ShareAsk {
  terminalId: string;
  what: 'manage' | 'end';
}

/** Also from there: only that window sees whether an agent runs in its terminal. */
export const SHARE_PRESENCE_EVENT = 'share-agent-presence';
export interface SharePresence {
  terminalId: string;
  presence: AgentPresence;
}
