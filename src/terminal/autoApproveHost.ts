// Automatic approval (autoApprove.ts) in the app: the one instance, for the terminals of the main
// window. Its switches live in this module alone. They are not in the config, in storage or on
// `window`, and no command of the bridge, bbarit-ctl or a chat reaches them. So a restart of the
// app, and a page load too, leaves everything switched off. What is saved is only which tabs it must
// stay away from (foreignWork.ts).
import { useSyncExternalStore } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { isMainWindow } from '../mainWindow';
import { shareStore, type ShareStore } from '../share/host/shareStore';
import { AGENT_GONE_EVENT, agentPresenceHere, subscribeAgentPresence } from './agentPresence';
import {
  createAutoApprove, type AutoApprove, type AutoApproveDeps, type AutoApproveRefusal, type AutoApproveReport, type AutoApproveTab,
} from './autoApprove';
import type { ClaudeSessionReport } from './claudeSessionReport';
import { createForeignWork, type ForeignReason } from './foreignWork';
import { humanInputCount, lastHumanInputAt, queueAutoInput } from './inputGate';
import { answerCount, dropAnswer, lastAnswerAt } from './recentAnswer';

/**
 * What Enter sends. "Yes" is the selected option (readPermissionDialog has checked), so this confirms
 * it like a user would. Not the digit 1: that picks an option whatever is selected. The key that
 * submits a prompt can be changed in Claude Code (claudeSubmitKey.ts); this is not a prompt.
 */
const CONFIRM_KEY = '\r';

const FOREIGN_WORK_KEY = 'octo-foreign-work';

type Shares = Pick<ShareStore, 'getSnapshot'>;

/** What only XTerminal knows. */
type Terminals = Pick<AutoApproveDeps, 'live' | 'readScreen'> & {
  /** The program that reports is Claude Code: the dialogs are known for that one alone. */
  isClaude(terminalId: string): boolean;
};
let terminals: Terminals | null = null;
export function setAutoApproveTerminals(next: Terminals | null): void { terminals = next; }

let sessionLookup: (terminalId: string) => string | undefined = () => undefined;
export function setClaudeSessionLookup(lookup: typeof sessionLookup): void { sessionLookup = lookup; }

const foreignWork = createForeignWork({
  load: () => { try { return localStorage.getItem(FOREIGN_WORK_KEY); } catch { return null; } },
  // A popped-out window has an older copy.
  save: (value) => { try { if (isMainWindow()) localStorage.setItem(FOREIGN_WORK_KEY, value); } catch { /* kept in memory */ } },
  sessionOf: (id) => sessionLookup(id),
  isRunning: (id) => agentPresenceHere(id) === 'running',
  changed: () => autoApprove.changed(),
});

let relayParentOf: (terminalId: string) => string | undefined = () => undefined;
/** The tab that started this one (agent relay). */
export function setRelayParents(lookup: typeof relayParentOf): void { relayParentOf = lookup; }

/** null until App has said which they are. */
let chatTabs: ReadonlySet<string> | null = null;
let secretaryJobTabs: ReadonlySet<string> = new Set();
let followed: Shares = shareStore;

/** Who else can give this tab work now. A paused share is resumed without a look at this. */
function drivenBy(id: string, { getSnapshot }: Shares): ForeignReason | null {
  if (getSnapshot().shares.some((share) => share.terminalId === id && share.allowRequests)) return 'guests';
  if (chatTabs?.has(id)) return 'chat';
  return secretaryJobTabs.has(id) ? 'secretary' : null;
}

function isBelowForeignWork(id: string, shares: Shares): boolean {
  const seen = new Set([id]);
  for (let up = relayParentOf(id); up && !seen.has(up); up = relayParentOf(up)) {
    if (drivenBy(up, shares) ?? foreignWork.reasonOf(up)) return true;
    seen.add(up);
  }
  return false;
}

const foreignReason = (id: string, shares: Shares): ForeignReason | null => (
  drivenBy(id, shares) ?? foreignWork.reasonOf(id) ?? (isBelowForeignWork(id, shares) ? 'relay' : null)
);

/** Whoever can type into a tab counts as having done so. A job of the secretary is typed later, or never. */
function markDrivenTabs(): void {
  for (const share of followed.getSnapshot().shares) if (share.allowRequests) foreignWork.note(share.terminalId, 'guests');
  chatTabs?.forEach((id) => foreignWork.note(id, 'chat'));
}

/** The tabs a linked chat may command (chatDriven.ts). */
export function setChatDrivenTabs(ids: readonly string[] | null): void {
  chatTabs = ids && new Set(ids);
  markDrivenTabs();
  autoApprove.changed();
}

/** The tabs that have a scheduled job of the remote secretary (scheduler/secretaryJobs.ts). */
export function setSecretaryJobTabs(ids: readonly string[]): void {
  secretaryJobTabs = new Set(ids);
  autoApprove.changed();
}

/** Before text of somebody else is typed into a tab. */
export const noteForeignWork = foreignWork.note;
export const noteSecretaryTyped = (terminalId: string): void => foreignWork.note(terminalId, 'secretary');
/** Forgets the tabs that are not among these. */
export const keepForeignWork = foreignWork.keepOnly;

/** Somebody else can give this tab work now, or did. */
export const hasForeignWork = (terminalId: string): boolean => foreignReason(terminalId, followed) !== null;

let isOpenTab: (terminalId: string) => boolean = () => true;
/** The tabs of all projects. */
export function setOpenTabs(lookup: typeof isOpenTab): void { isOpenTab = lookup; }

/**
 * What this tab writes counts as from somebody else. A process can outlive its tab and still has the
 * token, but the mark went with the tab: a closed one counts too. A command that does not say which
 * tab it comes from may come from any: it counts as long as one tab has the mark.
 */
export const isFromForeignWork = (from: string | undefined): boolean => (
  from ? !isOpenTab(from) || hasForeignWork(from) : foreignWork.hasAny()
);

/** Before a tab gives another one work: `agent run` and `send`, `term write`. */
export function noteRelayWork(from: string | undefined, to: string): void {
  if (isFromForeignWork(from)) foreignWork.note(to, 'relay');
}

/** Before a tab gets the output of another one: its agent may act on it. A reader that is not known cannot be marked. */
export function noteReading(reader: string | undefined, of: string): void {
  if (reader && reader !== of && isOpenTab(reader) && hasForeignWork(of)) foreignWork.note(reader, 'relay');
}

/** The app starts this conversation in a new tab. */
export const noteTabSession = foreignWork.began;

/** From the SessionStart hook of Claude Code (claudeSessionReport.ts). */
export function noteAgentSession(report: Partial<ClaudeSessionReport> | null | undefined): void {
  if (typeof report?.terminalId !== 'string' || typeof report.sessionId !== 'string' || !report.sessionId) return;
  foreignWork.session(report.terminalId, report.sessionId, report.source);
  markDrivenTabs();
}

/** Refused for work from the past alone, so the user can allow it again. */
export function isOnlyMarked(terminalId: string, shares: Shares = followed): boolean {
  return foreignWork.reasonOf(terminalId) !== null && !drivenBy(terminalId, shares) && !isBelowForeignWork(terminalId, shares);
}

/** For `allowAgain`: what the user is asked about. */
export const workRevision = foreignWork.revisionOf;

/**
 * Only after the user has confirmed it, for the work up to `revision`: false when more came meanwhile.
 * Changes nothing while somebody can still type into the tab.
 */
export function allowAgain(terminalId: string, revision = foreignWork.revisionOf(terminalId)): boolean {
  if (foreignWork.revisionOf(terminalId) !== revision) return false;
  foreignWork.clear(terminalId);
  markDrivenTabs();
  return true;
}

export function autoApproveRefusal(terminalId: string, shares: Shares = followed, sharesCount = isTauri()): AutoApproveRefusal | null {
  // In the order of what helps the user most to know.
  if (agentPresenceHere(terminalId) !== 'running' || !terminals?.isClaude(terminalId)) return 'noReport';
  const isStarting = chatTabs === null || (sharesCount && !shares.getSnapshot().ready);
  return foreignReason(terminalId, shares) ?? (isStarting ? 'starting' : null);
}

/**
 * Through the gate, as every automatic input. Forced, because the dialog is what it answers: text that
 * the gate owes an Enter (pasted before the dialog came) stays owed, and is sent once the dialog is
 * gone. Not as a button (queueButtonInput): nobody clicked. It does not wait for anything in the
 * gate, and `stillWanted` is asked in the same step in which the key is written.
 */
export const pressYes: AutoApproveDeps['press'] = async (terminalId, stillWanted) => {
  const result = await queueAutoInput(terminalId, CONFIRM_KEY, {
    source: 'other', origin: 'own', submit: false, force: true, quietMs: 0, maxWaitMs: 0, stillWanted,
  });
  return result.ok;
};

export const autoApprove: AutoApprove = createAutoApprove({
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
  live: (id) => terminals?.live(id),
  readScreen: (id) => terminals?.readScreen(id) ?? null,
  lastHumanAt: (id) => Math.max(lastHumanInputAt(id), lastAnswerAt(id)),
  humanInputs: (id) => humanInputCount(id) + answerCount(id),
  refusal: (id) => autoApproveRefusal(id),
  press: pressYes,
});

/** The tab was closed for good. */
export function dropAutoApproveTab(terminalId: string): void {
  autoApprove.dropTab(terminalId);
  foreignWork.drop(terminalId);
  dropAnswer(terminalId);
}

/** From XTerminal, for every OSC 7501 report. A popped-out terminal has no switch and gets no answers. */
export function noteAutoApproveStatus(report: AutoApproveReport): void {
  if (!isMainWindow()) return;
  if (!report.replaying && agentPresenceHere(report.terminalId) === 'running') foreignWork.agentSeen(report.terminalId);
  autoApprove.noteStatus(report);
}

/** Follows who may drive the tabs. Returns the function that stops it and switches everything off. */
export function startAutoApprove(store: ShareStore = shareStore, followsShares = isTauri()): () => void {
  if (!isMainWindow()) return () => {};
  followed = store;
  const onShares = () => { markDrivenTabs(); autoApprove.changed(); };
  const onGone = (e: Event) => {
    const id = (e as CustomEvent<{ terminalId?: string } | undefined>).detail?.terminalId;
    if (id) foreignWork.agentGone(id);
  };
  window.addEventListener(AGENT_GONE_EVENT, onGone);
  const stops = [subscribeAgentPresence(autoApprove.changed), ...(followsShares ? [store.subscribe(onShares)] : [])];
  onShares();
  return () => {
    window.removeEventListener(AGENT_GONE_EVENT, onGone);
    stops.forEach((stop) => stop());
    followed = shareStore;
    autoApprove.setGlobal(false);
    setChatDrivenTabs(null);
  };
}

/** Rendered again only when something of this tab changes. */
export function useAutoApproveTab(terminalId: string): AutoApproveTab & { globalOn: boolean; isOnlyMarked: boolean } {
  const json = useSyncExternalStore(autoApprove.subscribe, () => JSON.stringify({
    ...autoApprove.tab(terminalId), globalOn: autoApprove.isGlobalOn(), isOnlyMarked: isOnlyMarked(terminalId),
  }));
  return JSON.parse(json) as AutoApproveTab & { globalOn: boolean; isOnlyMarked: boolean };
}
