// Automatic approval of yes/no permission requests: a switch for all tabs and one per tab. All of
// it is in memory and starts switched off. This is the part without the app around it; the one
// instance of the main window, and what its questions are answered with, is in autoApproveHost.ts.
//
// Whatever is in doubt is left to the user: the request stays in the "Approval requests" list.
import { cleanApprovalText } from './approvalRequests';
import { readPermissionDialog } from './autoApproveDialog';
import type { ForeignReason } from './foreignWork';
import type { AgentTabState } from './programStatus';
import { redactSecrets } from './remoteMirror';

/** Between the report and the press: the dialog is drawn by then, and a user who is there may act. */
export const AUTO_APPROVE_DELAY_MS = 400;
export const MAX_AUTO_APPROVALS = 50;

/** `follow`: like the switch for all tabs. */
export type AutoApproveChoice = 'follow' | 'on' | 'off';

/**
 * Why a tab cannot have it. noReport: no Claude Code in it that reports over OSC 7501. A foreign
 * reason: somebody else can give the agent work, or did. starting: not known yet.
 */
export type AutoApproveRefusal = 'noReport' | ForeignReason | 'starting';

export interface LiveAgentStatus { state: AgentTabState; kind?: string }

export interface AutoApproveDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** What the agent says now. undefined: not mounted in this window, or its output is being replayed. */
  live(terminalId: string): LiveAgentStatus | undefined;
  /** The visible rows; null when there are none. */
  readScreen(terminalId: string): string | null;
  /** The user typed in this tab within the last seconds. */
  isHumanTyping(terminalId: string): boolean;
  refusal(terminalId: string): AutoApproveRefusal | null;
  /** Confirms the selected option. Asks `stillWanted` right before it writes; false: not written. */
  press(terminalId: string, stillWanted: () => boolean): Promise<boolean>;
}

export interface AutoApproveTab {
  choice: AutoApproveChoice;
  /** Permission requests of this tab are answered now. */
  applies: boolean;
  refusal: AutoApproveRefusal | null;
  /** Approved since it was switched on for this tab. */
  count: number;
}

export interface AutoApproval { at: number; terminalId: string; question: string }

export interface AutoApproveReport {
  terminalId: string;
  state: AgentTabState;
  kind?: string;
  replaying?: boolean;
}

/** What a click makes of a choice: first the one that changes something, then the other, then back. */
export function nextChoice(choice: AutoApproveChoice, globalOn: boolean): AutoApproveChoice {
  const order: AutoApproveChoice[] = globalOn ? ['follow', 'off', 'on'] : ['follow', 'on', 'off'];
  return order[(order.indexOf(choice) + 1) % order.length];
}

export type AutoApprove = ReturnType<typeof createAutoApprove>;

export function createAutoApprove(deps: AutoApproveDeps) {
  let globalOn = false;
  const tabs = new Map<string, { choice: AutoApproveChoice; count: number }>();
  /** One entry from the first `blocked` report until the tab leaves `blocked`: one dialog, one press. */
  const episodes = new Map<string, object>();
  let totals = { approved: 0, left: 0 };
  let records: readonly AutoApproval[] = [];
  const listeners = new Set<() => void>();
  /** A tab that was switched on and is refused goes off, so that it does not come back by itself. */
  const switchOffRefused = () => {
    for (const [id, tab] of tabs) if (tab.choice === 'on' && deps.refusal(id) !== null) tabs.set(id, { ...tab, choice: 'off' });
  };
  const changed = () => {
    switchOffRefused();
    listeners.forEach((fn) => fn());
  };

  const tabOf = (id: string) => tabs.get(id) ?? { choice: 'follow' as const, count: 0 };
  const isWanted = (choice: AutoApproveChoice, global = globalOn) => choice === 'on' || (choice === 'follow' && global);
  const applies = (id: string) => isWanted(tabOf(id).choice) && deps.refusal(id) === null;

  const isPermission = (id: string) => {
    const now = deps.live(id);
    return now?.state === 'blocked' && now.kind === 'permission';
  };
  const readDialog = (id: string) => {
    const screen = deps.readScreen(id);
    return screen === null ? null : readPermissionDialog(screen);
  };

  const answer = async (id: string, episode: object) => {
    await deps.sleep(AUTO_APPROVE_DELAY_MS);
    /** The same dialog is still open and still ours to answer. */
    const isOurs = () => episodes.get(id) === episode && isPermission(id) && applies(id);
    if (!isOurs()) return;
    const dialog = deps.isHumanTyping(id) ? null : readDialog(id);
    const isPressed = dialog !== null && await deps.press(id, () => (
      isOurs() && !deps.isHumanTyping(id) && readDialog(id)?.question === dialog.question
    )).catch(() => false);

    if (isPressed) {
      const tab = tabOf(id);
      tabs.set(id, { ...tab, count: tab.count + 1 });
      totals = { ...totals, approved: totals.approved + 1 };
      const question = cleanApprovalText(redactSecrets(dialog.question));
      records = [...records, { at: deps.now(), terminalId: id, question }].slice(-MAX_AUTO_APPROVALS);
      changed();
    } else if (isOurs()) {
      totals = { ...totals, left: totals.left + 1 };
      changed();
    }
  };

  return {
    /** Every status report of every terminal of this window, in order. */
    noteStatus({ terminalId, state, kind, replaying }: AutoApproveReport): void {
      switchOffRefused();
      if (state !== 'blocked') { episodes.delete(terminalId); return; }
      if (episodes.has(terminalId)) return;
      const episode = {};
      episodes.set(terminalId, episode);
      // Not looked at again: a dialog that was there before the switch went on is the user's.
      if (replaying || kind !== 'permission' || !applies(terminalId)) return;
      void answer(terminalId, episode);
    },

    isGlobalOn: () => globalOn,
    setGlobal(on: boolean): void {
      if (on === globalOn) return;
      globalOn = on;
      if (on) for (const [id, tab] of tabs) if (tab.choice === 'follow') tabs.set(id, { ...tab, count: 0 });
      changed();
    },
    setChoice(terminalId: string, choice: AutoApproveChoice): void {
      const tab = tabOf(terminalId);
      if (choice === tab.choice) return;
      tabs.set(terminalId, { choice, count: isWanted(tab.choice) ? tab.count : 0 });
      changed();
    },
    /** The tab was closed for good. */
    dropTab(terminalId: string): void {
      episodes.delete(terminalId);
      if (tabs.delete(terminalId)) changed();
    },

    tab(terminalId: string): AutoApproveTab {
      const { choice, count } = tabOf(terminalId);
      const refusal = deps.refusal(terminalId);
      return { choice, applies: isWanted(choice) && refusal === null, refusal, count };
    },
    /** Since the page was loaded. `left`: it was switched on, but the dialog was left to the user. */
    totals: () => totals,
    /** Oldest first. */
    records: () => records,
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    /** What the answers of `refusal` rest on may have changed. */
    changed,
  };
}
