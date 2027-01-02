// What the pieces of the host UI in the main window share: the tabs there are, and which dialog is
// open. The tab menu, the bar and the status bar sit far apart in App.tsx; ShareHostRoot fills this
// in and shows the dialogs.
import { useSyncExternalStore } from 'react';
import type { AgentPresence } from '../../terminal/agentPresence';

/** Whether the agent of a tab asks before it does something, as far as its start tells. */
export type Approvals = 'asks' | 'off' | 'unknown';

export interface ShareTab {
  id: string;
  name: string;
  cliType: string;
  /** Left out: unknown. */
  approvals?: Approvals;
}

interface ShareUi {
  tabs: ReadonlyMap<string, ShareTab>;
  /** Terminal whose ShareDialog is open. */
  dialogFor: string | null;
  /** Terminal whose share the host is asked about ending. */
  endFor: string | null;
  /** Terminal whose chat was asked for, until the prompt panel shows it. A new object each time. */
  chatFor: { readonly terminalId: string } | null;
}

const NOTHING: ShareUi = { tabs: new Map(), dialogFor: null, endFor: null, chatFor: null };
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
    if (old && old.name === tab.name && old.cliType === tab.cliType && old.approvals === tab.approvals) return [tab.id, old];
    changed = true;
    return [tab.id, tab];
  }));
  if (changed) set({ tabs: next });
}

export const openShareDialog = (terminalId: string) => set({ dialogFor: terminalId, endFor: null });
export const closeShareDialog = () => set({ dialogFor: null });
export const askToEndShare = (terminalId: string | null) => set({ endFor: terminalId });
export const openShareChat = (terminalId: string) => set({ chatFor: { terminalId } });
export const shareChatOpened = () => set({ chatFor: null });
export const resetShareUi = () => set(NOTHING);

export const useShareUi = (): ShareUi => useSyncExternalStore(subscribe, () => ui);
export const useShareTab = (terminalId: string): ShareTab | undefined =>
  useSyncExternalStore(subscribe, () => ui.tabs.get(terminalId));

/** The same rule as is_shell in src-tauri/src/share/registry.rs. */
export const isShareable = (cliType: string): boolean => !['', 'shell'].includes(cliType.trim().toLowerCase());

const APPROVALS_OFF_MODES: readonly (string | undefined)[] = ['bypass-permissions', 'auto-accept', 'yolo', 'full-auto', 'auto-edit'];
const APPROVALS_OFF_FLAG = /skip-permissions|bypass|yolo|full-auto|auto-edit/i;
/** Flags that say something about approvals, but not in words that are known here. */
const APPROVALS_FLAG = /permission|approval|sandbox|allowed-?tools|^-a\b/i;

/**
 * From what a tab was started with: its `startupMode` and `autoAccept`, and the extra flags of its
 * agent in the settings. Never `asks` when there is a doubt.
 */
export function approvalsOf(startupMode: string | undefined, autoAccept = false, flags: readonly string[] = []): Approvals {
  if (autoAccept || APPROVALS_OFF_MODES.includes(startupMode) || flags.some((f) => APPROVALS_OFF_FLAG.test(f))) return 'off';
  return startupMode === 'normal' && !flags.some((f) => APPROVALS_FLAG.test(f)) ? 'asks' : 'unknown';
}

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
