// Types the notes about child agents (done, blocked, exit, budget) into the tab of their parent, one after the
// other and through the input gate only. App.tsx has the tabs and the links; docs/AGENT_RELAY.md
import { agentPresenceHere, type AgentPresence } from './agentPresence';
import type { AgentStatusSnapshot } from './agentRelay';
import {
  areNotesUseless, canDeliverToParent, dropParent, enqueueNote, flushNotes, letsNotesGo, type PendingNotes,
} from './agentRelay';
import { teamGatedNoteSend } from './agentTeamSwitch';
import { gateSubmitDelayFor } from './buttonInput';
import { waitingInputChanged, type PtyWriter } from './inputGate';
import type { AgentTabState } from './programStatus';
import { enqueueChildNote, sendChildNote } from './relayWork';

/** After a refusal that may be over soon, and between two looks at a parent of which nothing is known. */
export const NOTE_RETRY_MS = 5_000;

export interface AgentNotesDeps {
  isTeamOn: () => boolean;
  /** undefined: the tab was closed. */
  tabOf: (terminalId: string) => { cliType?: string } | undefined;
  /** This tab is itself a child that was stopped: a note would start it again. */
  isStopped: (terminalId: string) => boolean;
  /** The terminal is in a window of its own. */
  isPoppedOut: (terminalId: string) => boolean;
  agentState: (terminalId: string) => AgentTabState | undefined;
  /** For a terminal without a writer in this window. */
  writeTo: (terminalId: string) => PtyWriter;
}

export function createAgentNotes(deps: AgentNotesDeps) {
  const queue: PendingNotes = new Map();
  const flushing = new Set<string>();
  const retrying = new Set<string>();
  /**
   * Only what this window knows itself. While a tab that was brought back draws its saved output that is
   * nothing, and the last word of the window that was closed says nothing about a dialog that is open now.
   */
  const presenceOf = (parentId: string): AgentPresence => agentPresenceHere(parentId) ?? 'unknown';
  const isNobodyThere = (parentId: string) => areNotesUseless({
    presence: presenceOf(parentId), isPoppedOut: deps.isPoppedOut(parentId),
  });
  const retryLater = (parentId: string) => {
    if (retrying.has(parentId)) return;
    retrying.add(parentId);
    setTimeout(() => { retrying.delete(parentId); if (queue.has(parentId)) void flush(parentId); }, NOTE_RETRY_MS);
  };

  const flush = async (parentId: string): Promise<void> => {
    if (!deps.isTeamOn()) { dropParent(queue, parentId); return; }
    // The new one waits behind those that are being sent: the notice counts it.
    if (flushing.has(parentId)) { waitingInputChanged(); return; }
    if (isNobodyThere(parentId)) { dropParent(queue, parentId); return; }
    // Not known: they wait. No report may come when that ends, so it looks again by itself.
    if (presenceOf(parentId) !== 'running') { retryLater(parentId); return; }
    if (!canDeliverToParent(deps.agentState(parentId))) return;
    flushing.add(parentId);
    let again = false;
    try {
      // Turned off meanwhile: the rest of this batch, already out of the queue, is dropped.
      const { stoppedBy } = await flushNotes(queue, parentId, teamGatedNoteSend(deps.isTeamOn, async (note, left) => {
        const parent = deps.tabOf(parentId);
        if (!parent || deps.isStopped(parentId)) return { ok: false, reason: 'disposed' };
        // It may wait for hours behind a draft. If the agent has quit meanwhile, a shell would run it.
        const isUseless = () => !deps.isTeamOn() || deps.isStopped(parentId) || isNobodyThere(parentId);
        const res = await sendChildNote(parentId, note, {
          source: 'agent',
          origin: 'own',
          submit: true,
          submitDelayMs: gateSubmitDelayFor(parent.cliType),
          fallbackWrite: deps.writeTo(parentId),
          waitForBox: true,
          waitingCount: () => left + (queue.get(parentId)?.length ?? 0),
          // Not known any more: `cancelled`, so it goes back into the queue and waits there.
          stillWanted: () => !isUseless() && presenceOf(parentId) === 'running',
        });
        if (!res.ok && !res.unsent && (res.reason === 'elsewhere' || isUseless())) return { ok: false, reason: 'disposed' };
        return res;
      }));
      // A person was typing, or the terminal is not ready yet. `blocked`: the report that ends it (`onStatus`).
      if (stoppedBy === 'typing' || stoppedBy === 'no-writer' || stoppedBy === 'cancelled') retryLater(parentId);
      // What came while these were sent.
      again = !stoppedBy && queue.has(parentId);
    } finally {
      flushing.delete(parentId);
    }
    if (again) void flush(parentId);
  };

  return {
    /** `from`: the child it is about, for automatic approval (relayWork.ts). */
    add: (parentId: string, note: string, from?: { childId: string; wasForeign?: boolean }): Promise<void> => {
      if (from) enqueueChildNote(queue, { childId: from.childId, parentId }, note, from.wasForeign); else enqueueNote(queue, parentId, note);
      return flush(parentId);
    },
    /** A tab has reported: if it is a parent, its notes may go now. */
    onStatus: (terminalId: string, report: Pick<AgentStatusSnapshot, 'state' | 'cleared' | 'replaying'>): void => {
      if (letsNotesGo(report) && queue.has(terminalId)) void flush(terminalId);
    },
    drop: (parentId: string): void => { dropParent(queue, parentId); },
    /** Drops those of tabs that were closed. */
    keepOnly: (alive: ReadonlySet<string>): void => { [...queue.keys()].filter((id) => !alive.has(id)).forEach((id) => dropParent(queue, id)); },
    clear: (): void => { queue.clear(); },
  };
}

export type AgentNotes = ReturnType<typeof createAgentNotes>;
