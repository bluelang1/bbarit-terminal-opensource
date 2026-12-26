// Which tabs got work from somebody else than the user at this computer. That a guest or a chat can
// no longer type into a tab says nothing about the agent in it, which may still work on what they
// asked for. So a tab keeps its mark until the agent quit and a new conversation began, or the user
// allows it again. A conversation keeps it too: resumed later, in any tab, it brings the mark along.
//
// Saved, because the agents of a tab go on while the app restarts. It can only take something away.

/** relay: from a tab that has the mark itself. */
export type ForeignReason = 'guests' | 'chat' | 'secretary' | 'relay';
const REASONS: readonly unknown[] = ['guests', 'chat', 'secretary', 'relay'];
const MAX_SESSIONS = 500;

interface Mark {
  reason: ForeignReason;
  /** An agent has run in the tab since it was marked. */
  seen?: boolean;
  /** That agent quit, and no other has begun yet. */
  gone?: boolean;
}

export interface ForeignWorkDeps {
  load(): string | null;
  save(value: string): void;
  /** An agent reports from the tab. */
  isRunning(terminalId: string): boolean;
  /** The conversation of a tab, if it has not been reported since the app started. */
  sessionOf(terminalId: string): string | undefined;
  /** Never called at once: a mark can be set inside a state update of React. */
  changed(): void;
}

function parse(saved: string | null): { tabs: [string, Mark][]; sessions: [string, ForeignReason][] } {
  try {
    const { tabs, sessions } = JSON.parse(saved ?? '') as Record<string, unknown>;
    const pairs = (list: unknown) => (Array.isArray(list) ? list : []).filter((row) => Array.isArray(row) && typeof row[0] === 'string');
    return {
      tabs: pairs(tabs).filter(([, mark]) => REASONS.includes(mark?.reason)),
      sessions: pairs(sessions).filter(([, reason]) => REASONS.includes(reason)),
    };
  } catch {
    return { tabs: [], sessions: [] };
  }
}

export function createForeignWork(deps: ForeignWorkDeps) {
  const saved = parse(deps.load());
  const marks = new Map(saved.tabs);
  /** Conversations that have such work in them. */
  const tainted = new Map(saved.sessions);
  const current = new Map<string, string>();
  const revisions = new Map<string, number>();
  let revision = 0;

  const sessionOf = (id: string) => current.get(id) ?? deps.sessionOf(id)?.toLowerCase();
  const taint = (session: string, reason: ForeignReason) => {
    tainted.set(session, reason);
    for (const oldest of tainted.keys()) {
      if (tainted.size <= MAX_SESSIONS) break;
      tainted.delete(oldest);
    }
  };
  const commit = () => {
    deps.save(JSON.stringify({ tabs: [...marks], sessions: [...tainted] }));
    queueMicrotask(deps.changed);
  };

  return {
    reasonOf: (id: string): ForeignReason | null => marks.get(id)?.reason ?? null,
    /** Another number after each piece of work, also when the tab has the mark already. */
    revisionOf: (id: string): number => revisions.get(id) ?? 0,
    hasAny: (): boolean => marks.size > 0,

    note(id: string, reason: ForeignReason): void {
      revisions.set(id, ++revision);
      const session = sessionOf(id);
      const mark = marks.get(id);
      const seen = deps.isRunning(id);
      if (mark && !mark.gone && !mark.seen === !seen && (!session || tainted.has(session))) return;
      const first = mark?.reason ?? reason;
      marks.set(id, seen ? { reason: first, seen } : { reason: first });
      if (session) taint(session, first);
      commit();
    },

    /** The agent reports, so it runs. */
    agentSeen(id: string): void {
      const mark = marks.get(id);
      if (!mark || mark.seen || mark.gone) return;
      marks.set(id, { ...mark, seen: true });
      commit();
    },

    /**
     * The shell prompt is back, or the process ended. A tab can be marked before its agent starts
     * (`agent run`), and the first prompt of its shell is not the end of that agent.
     */
    agentGone(id: string): void {
      const mark = marks.get(id);
      if (!mark?.seen || mark.gone) return;
      marks.set(id, { ...mark, gone: true });
      commit();
    },

    /** The app starts this conversation in the tab. Nothing has reported it yet. */
    began(id: string, sessionId: string): void { current.set(id, sessionId.toLowerCase()); },

    /**
     * Claude Code began a session. `startup` is a new conversation; `resume`, `clear` and `compact` go
     * on with an old one or in the same process. Only after the agent quit: an agent can start another
     * one inside its tab, which reports the same.
     */
    session(id: string, sessionId: string, source: string | undefined): void {
      const session = sessionId.toLowerCase();
      current.set(id, session);
      const mark = marks.get(id);
      const known = tainted.get(session);
      if (!mark && !known) return;
      if (mark?.gone && !known && source === 'startup') {
        marks.delete(id);
      } else {
        const reason = mark?.reason ?? known!;
        marks.set(id, { reason, seen: true });
        taint(session, known ?? reason);
      }
      commit();
    },

    /** The user allows it again, for the conversation that is there now. */
    clear(id: string): void {
      const session = sessionOf(id);
      if (session) tainted.delete(session);
      marks.delete(id);
      commit();
    },

    /** For tabs that were closed when nobody was here to note it. */
    keepOnly(ids: ReadonlySet<string>): void {
      const closed = [...marks.keys()].filter((id) => !ids.has(id));
      closed.forEach((id) => marks.delete(id));
      if (closed.length > 0) commit();
    },

    /** The tab was closed for good. Its conversation can still be resumed. */
    drop(id: string): void {
      current.delete(id);
      if (marks.delete(id)) commit();
    },
  };
}
