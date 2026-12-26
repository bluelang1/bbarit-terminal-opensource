// Automatic approval (autoApprove.ts) in the app: the one instance, for the terminals of the main
// window. Its switches live in this module alone. They are not in the config, in storage or on
// `window`, and no command of the bridge, bbarit-ctl or a chat reaches them. So a restart of the
// app, and a page load too, leaves everything switched off.
import { useSyncExternalStore } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { isMainWindow } from '../mainWindow';
import { shareStore, type ShareStore } from '../share/host/shareStore';
import { agentPresenceHere, subscribeAgentPresence } from './agentPresence';
import {
  createAutoApprove, type AutoApprove, type AutoApproveDeps, type AutoApproveRefusal, type AutoApproveReport, type AutoApproveTab,
} from './autoApprove';
import { isHumanTyping, queueAutoInput } from './inputGate';

/**
 * What Enter sends. "Yes" is the selected option (readPermissionDialog has checked), so this confirms
 * it like a user would. Not the digit 1: that picks an option whatever is selected. The key that
 * submits a prompt can be changed in Claude Code (claudeSubmitKey.ts); this is not a prompt.
 */
const CONFIRM_KEY = '\r';

/** What only XTerminal knows. */
type Terminals = Pick<AutoApproveDeps, 'live' | 'readScreen'>;
let terminals: Terminals | null = null;
export function setAutoApproveTerminals(next: Terminals | null): void { terminals = next; }

/** null until App has said which they are. */
let chatTabs: ReadonlySet<string> | null = null;
/** The tabs a linked chat may command (chatDriven.ts). */
export function setChatDrivenTabs(ids: readonly string[] | null): void {
  chatTabs = ids && new Set(ids);
  autoApprove.changed();
}

let secretaryJobTabs: ReadonlySet<string> = new Set();
/** The tabs that have a scheduled job of the remote secretary (scheduler/secretaryJobs.ts). */
export function setSecretaryJobTabs(ids: readonly string[]): void {
  secretaryJobTabs = new Set(ids);
  autoApprove.changed();
}

/** Until the app restarts: nobody can tell when the agent is done with what it was given. */
const typedBySecretary = new Set<string>();
/** Before a job of the secretary is typed into a tab. Listeners hear of it a moment later. */
export function noteSecretaryTyped(terminalId: string): void {
  typedBySecretary.add(terminalId);
  queueMicrotask(autoApprove.changed);
}

export function autoApproveRefusal(
  terminalId: string,
  { getSnapshot }: Pick<ShareStore, 'getSnapshot'> = shareStore,
  sharesCount = isTauri(),
): AutoApproveRefusal | null {
  // In the order of what helps the user most to know.
  if (agentPresenceHere(terminalId) !== 'running') return 'noReport';
  const { ready, shares } = getSnapshot();
  if (shares.some((share) => share.terminalId === terminalId && share.state === 'live' && share.allowRequests)) return 'guests';
  if (chatTabs?.has(terminalId)) return 'chat';
  if (typedBySecretary.has(terminalId) || secretaryJobTabs.has(terminalId)) return 'secretary';
  return chatTabs === null || (sharesCount && !ready) ? 'starting' : null;
}

/**
 * Through the gate, as every automatic input. Forced, because the dialog is what it answers: text that
 * the gate owes an Enter (pasted before the dialog came) stays owed, and is sent once the dialog is
 * gone. Not as a button (queueButtonInput): nobody clicked. It does not wait for anything in the
 * gate, and `stillWanted` is asked in the same step in which the key is written.
 */
export const pressYes: AutoApproveDeps['press'] = async (terminalId, stillWanted) => {
  const result = await queueAutoInput(terminalId, CONFIRM_KEY, {
    source: 'other', submit: false, force: true, quietMs: 0, maxWaitMs: 0, stillWanted,
  });
  return result.ok;
};

export const autoApprove: AutoApprove = createAutoApprove({
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
  live: (id) => terminals?.live(id),
  readScreen: (id) => terminals?.readScreen(id) ?? null,
  isHumanTyping: (id) => isHumanTyping(id),
  refusal: (id) => autoApproveRefusal(id),
  press: pressYes,
});

/** From XTerminal, for every OSC 7501 report. A popped-out terminal has no switch and gets no answers. */
export function noteAutoApproveStatus(report: AutoApproveReport): void {
  if (isMainWindow()) autoApprove.noteStatus(report);
}

/** Follows who may drive the tabs. Returns the function that stops it and switches everything off. */
export function startAutoApprove(store: ShareStore = shareStore): () => void {
  if (!isMainWindow()) return () => {};
  const stops = [subscribeAgentPresence(autoApprove.changed), ...(isTauri() ? [store.subscribe(autoApprove.changed)] : [])];
  return () => {
    stops.forEach((stop) => stop());
    autoApprove.setGlobal(false);
    setChatDrivenTabs(null);
  };
}

/** Rendered again only when something of this tab changes. */
export function useAutoApproveTab(terminalId: string): AutoApproveTab & { globalOn: boolean } {
  const json = useSyncExternalStore(autoApprove.subscribe, () => (
    JSON.stringify({ ...autoApprove.tab(terminalId), globalOn: autoApprove.isGlobalOn() })
  ));
  return JSON.parse(json) as AutoApproveTab & { globalOn: boolean };
}
