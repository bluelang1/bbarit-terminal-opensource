// Soft budget for relay children (R3 of
// docs/superpowers/specs/2026-12-07-agent-team-usage-budget-design.md, docs/AGENT_RELAY.md).
// A child that passes its request, context or wall-clock budget is asked ONCE, through the
// input gate, to write its progress to the task summary and stop; its lead gets one note
// that the rest needs a new child. Nothing is killed, closed or interrupted.
//
// - decideBudget: the pure decision for one child.
// - createAgentBudgetWatcher: the runtime (App.tsx gives it the links, the gate and the notes).
//
// An assignment is the brief typed by `agent run`, or a successful `agent send` from the
// child's own parent while the child was not blocked (an answer to a blocked question
// continues the same task). Reports from the child's own children, sends from anyone else and
// the wrap-up note itself never re-arm it. Budget state lives in memory only: after the app
// restarts a child is not watched until its next assignment.
import type { AgentTabState } from './programStatus';
import type { AgentUsage, AgentUsagePoller, UsageMap } from './agentUsage';
import { agentLabel, CTL_REF } from './agentRelay';
import { createStatusPoller, type StatusPoller } from '../git/statusPoll';

export interface AgentBudgets {
  /** Model requests since the assignment; 0 = off. */
  requests: number;
  /** Context size of the latest request (tokens); 0 = off. */
  contextTokens: number;
  /** Minutes since the prompt was typed, only for tabs without usage numbers; 0 = off. */
  minutes: number;
}

export const DEFAULT_AGENT_BUDGETS: AgentBudgets = { requests: 40, contextTokens: 200_000, minutes: 20 };

export const AGENT_BUDGET_BOUNDS: Record<keyof AgentBudgets, [number, number]> = {
  requests: [5, 1000],
  contextTokens: [20_000, 2_000_000],
  minutes: [1, 600],
};

/**
 * config.agents.budget → budgets. 0, `false` or `"off"` turns a dimension off; another finite
 * number is truncated and clamped to its range (requests 5..1000, contextTokens
 * 20000..2000000, minutes 1..600); anything else (missing, negative, NaN, text) is the default.
 */
export function normalizeAgentBudgets(raw: unknown): AgentBudgets {
  const v = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_AGENT_BUDGETS };
  for (const key of Object.keys(AGENT_BUDGET_BOUNDS) as Array<keyof AgentBudgets>) {
    const n = v[key];
    if (n === 0 || n === false || (typeof n === 'string' && n.trim().toLowerCase() === 'off')) { out[key] = 0; continue; }
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) continue;
    const [lo, hi] = AGENT_BUDGET_BOUNDS[key];
    out[key] = Math.min(hi, Math.max(lo, Math.trunc(n)));
  }
  return out;
}

export type BudgetReason = 'requests' | 'context' | 'time';

/** Wrap-up attempts the gate may refuse (typing, blocked, not ready) before only the lead is told. */
export const MAX_BUDGET_ATTEMPTS = 3;

export interface BudgetOutcome {
  reason: BudgetReason;
  used: number;
  limit: number;
  at: number;
  /** False: the gate refused MAX_BUDGET_ATTEMPTS times; only the lead was told. */
  delivered: boolean;
}

/** One child's budget for its current assignment. */
export interface BudgetTrack {
  /** When the prompt (brief or `agent send`) was typed. */
  assignedAt: number;
  /** The session's request count when the assignment started; null until a usage read. */
  baseRequests: number | null;
  /** Refused wrap-up attempts so far. */
  attempts: number;
  /** Set once per assignment: the note went out, or the attempts ran out. */
  outcome?: BudgetOutcome;
}

/**
 * Arm a child for a new assignment. A fresh child (the `agent run` brief, a new session)
 * counts from 0; a reused child counts from its request number at the send, or from the
 * first usage read after it when no number is known yet.
 */
export function armBudget(at: number, fresh: boolean, usage: AgentUsage | undefined): BudgetTrack {
  const base = fresh ? 0 : usage?.state === 'ok' ? usage.requests : null;
  return { assignedAt: at, baseRequests: base, attempts: 0 };
}

/** Fill a missing baseline from the first usage read. */
export function fillBaseline(track: BudgetTrack, usage: AgentUsage | undefined): BudgetTrack {
  if (track.baseRequests !== null || usage?.state !== 'ok') return track;
  return { ...track, baseRequests: usage.requests };
}

export interface BudgetFacts {
  /** The tab has a relay parent (the lead/top tab has none and is never budgeted). */
  hasParent: boolean;
  cliType?: string;
  /** Effective relay state (7501, or output activity for tabs that do not report). */
  state?: AgentTabState;
  /** The tab's latest status came from replayed output. */
  replaying?: boolean;
  /** `agent stop` interrupted it. */
  stopped?: boolean;
  usage?: AgentUsage;
  track?: BudgetTrack;
  now: number;
  budgets: AgentBudgets;
}

export type BudgetDecision =
  | { kind: 'none' }
  | { kind: 'wrapUp'; reason: BudgetReason; used: number; limit: number };

const NONE: BudgetDecision = { kind: 'none' };

/** Usage numbers will not come for this tab: fall back to wall-clock time. */
function usageUnavailable(cliType: string | undefined, usage: AgentUsage | undefined): boolean {
  if (!usage) return cliType !== 'claude';
  return usage.state === 'unavailable' || (usage.state === 'error' && usage.lasting);
}

/**
 * Should the child be asked to wrap up now? Only an armed child with a parent, in an agent
 * (not a plain shell), working (not blocked, done, stopped or replaying), not yet told for this
 * assignment. With usage numbers: requests since the baseline, then context size. Without:
 * minutes since the prompt was typed. A budget of 0 is off. "Passes" means more than the limit.
 */
export function decideBudget(f: BudgetFacts): BudgetDecision {
  const t = f.track;
  if (!t || t.outcome) return NONE;
  if (!f.hasParent || !f.cliType || f.cliType === 'shell') return NONE;
  if (f.replaying || f.stopped || f.state !== 'working') return NONE;
  const b = f.budgets;
  const u = f.usage;
  if (u?.state === 'ok') {
    if (b.requests > 0 && t.baseRequests !== null) {
      const used = Math.max(0, u.requests - t.baseRequests);
      if (used > b.requests) return { kind: 'wrapUp', reason: 'requests', used, limit: b.requests };
    }
    if (b.contextTokens > 0 && u.contextTokens !== null && u.contextTokens > b.contextTokens) {
      return { kind: 'wrapUp', reason: 'context', used: u.contextTokens, limit: b.contextTokens };
    }
    return NONE;
  }
  if (!usageUnavailable(f.cliType, u) || b.minutes <= 0) return NONE;
  const minutes = Math.floor((f.now - t.assignedAt) / 60_000);
  if (f.now - t.assignedAt > b.minutes * 60_000) return { kind: 'wrapUp', reason: 'time', used: minutes, limit: b.minutes };
  return NONE;
}

/** After an attempt: done when typed, else one more refusal (given up at the cap). */
export function afterAttempt(track: BudgetTrack, d: { reason: BudgetReason; used: number; limit: number }, ok: boolean, now: number): BudgetTrack {
  if (ok) return { ...track, outcome: { ...d, at: now, delivered: true } };
  const attempts = track.attempts + 1;
  if (attempts >= MAX_BUDGET_ATTEMPTS) return { ...track, attempts, outcome: { ...d, at: now, delivered: false } };
  return { ...track, attempts };
}

const int = (n: number) => String(Math.max(0, Math.trunc(n)));

/**
 * The one line typed into the child. ASCII only; the tag holds only the reason and two
 * numbers (requests, tokens or minutes), never user text.
 */
export function formatBudgetChildNote(reason: BudgetReason, used: number, limit: number): string {
  return `<bbarit budget reason="${reason}" used="${int(used)}" limit="${int(limit)}">`
    + 'Wrap up now: write what is done, what is left and the check results to your task summary '
    + `(${CTL_REF} agent task submit or done --summary "...", long results in a file named there), then stop. `
    + 'Do not start new work. This is not an error.</bbarit>';
}

/** The one note typed into the lead (same `<bbarit from=… state=…>` shape as the child-state notes). */
export function formatBudgetLeadNote(opts: { childId: string; childName?: string; reason: BudgetReason; used: number; limit: number; delivered: boolean }): string {
  const from = agentLabel(opts.childId, opts.childName);
  const what = opts.delivered
    ? 'passed its budget and was asked to wrap up.'
    : `passed its budget; the wrap-up request could not be typed (check it: ${CTL_REF} term read 60 --id ${opts.childId}).`;
  return `<bbarit from="${from}" state="budget" reason="${opts.reason}" used="${int(opts.used)}" limit="${int(opts.limit)}">${what} `
    + `When it stops: read ${CTL_REF} agent task show, then give the rest to a new child (agent run). Do not agent send it more work.</bbarit>`;
}

// ── Runtime ───────────────────────────────────────────────────────────────

/** What the watcher needs of one relay child (App builds it from the link and the tab). */
export interface BudgetChild {
  id: string;
  parentId: string;
  name?: string;
  cliType?: string;
  state?: AgentTabState;
  replaying?: boolean;
  stopped?: boolean;
}

export type GateResult = { ok: true } | { ok: false; reason: string };

export interface BudgetWatcherDeps {
  /** Live relay children (open tabs with a link, not exited). */
  children(): BudgetChild[];
  usage: Pick<AgentUsagePoller, 'retain' | 'subscribe' | 'get'> & Partial<Pick<AgentUsagePoller, 'isActive'>>;
  budgets(): AgentBudgets;
  /** Agent team switch (Settings → Agent team). */
  enabled(): boolean;
  /** Type into the child through the input gate, never forced. */
  sendToChild(child: BudgetChild, text: string): Promise<GateResult>;
  /** Queue a note for the lead the way child-state notes go. */
  noteToLead(child: BudgetChild, text: string): void;
  /** Relay audit log. */
  log(child: BudgetChild, outcome: BudgetOutcome): void;
  /** A child's outcome changed (Team status mark). */
  onChange?(): void;
  now?: () => number;
  /** Wall-clock check period (default 30 s). */
  timerMs?: number;
}

export interface AgentBudgetWatcher {
  /** A new assignment (brief typed, or a parent's `agent send` while not blocked). */
  arm(childId: string, fresh: boolean): void;
  /** Children or states changed: hold or release the usage poller and evaluate. */
  sync(): void;
  /** Evaluate every child now. */
  evaluate(): Promise<void>;
  /** Outcome for a child's current assignment, if it was asked (or given up). */
  outcomeOf(childId: string): BudgetOutcome | undefined;
  /** Drop a child (tab closed). */
  forget(childId: string): void;
  isHolding(): boolean;
  dispose(): void;
}

export const BUDGET_TIMER_MS = 30_000;

export function createAgentBudgetWatcher(deps: BudgetWatcherDeps): AgentBudgetWatcher {
  const now = deps.now ?? Date.now;
  const tracks = new Map<string, BudgetTrack>();
  const inFlight = new Set<string>();
  let release: (() => void) | null = null;
  let timer: StatusPoller | null = null;
  let disposed = false;

  const unsubscribe = deps.usage.subscribe(() => { void evaluate(); });

  const watched = (c: BudgetChild) => !!c.parentId && !!c.cliType && c.cliType !== 'shell';

  const hold = (on: boolean) => {
    if (on && !release && !disposed) {
      release = deps.usage.retain();
      const p = createStatusPoller(evaluate, { baseMs: () => deps.timerMs ?? BUDGET_TIMER_MS, now });
      timer = p;
      p.start();
    } else if (!on && release) {
      release();
      release = null;
      timer?.stop();
      timer = null;
    }
  };

  const attempt = async (c: BudgetChild, d: { reason: BudgetReason; used: number; limit: number }) => {
    inFlight.add(c.id);
    let res: GateResult;
    try {
      res = await deps.sendToChild(c, formatBudgetChildNote(d.reason, d.used, d.limit));
    } catch (e) {
      res = { ok: false, reason: String(e instanceof Error ? e.message : e) };
    } finally {
      inFlight.delete(c.id);
    }
    const cur = tracks.get(c.id);
    if (!cur || cur.outcome || disposed) return;
    const next = afterAttempt(cur, d, res.ok, now());
    tracks.set(c.id, next);
    if (next.outcome) {
      deps.noteToLead(c, formatBudgetLeadNote({ childId: c.id, childName: c.name, ...d, delivered: next.outcome.delivered }));
      deps.log(c, next.outcome);
      deps.onChange?.();
    }
  };

  async function evaluate(): Promise<void> {
    if (disposed || !deps.enabled()) return;
    const usage: UsageMap = deps.usage.get();
    const budgets = deps.budgets();
    const t = now();
    const jobs: Promise<void>[] = [];
    for (const c of deps.children()) {
      let track = tracks.get(c.id);
      if (!track || inFlight.has(c.id)) continue;
      const u = usage.get(c.id);
      const filled = fillBaseline(track, u);
      if (filled !== track) { track = filled; tracks.set(c.id, track); }
      const d = decideBudget({
        hasParent: !!c.parentId, cliType: c.cliType, state: c.state, replaying: c.replaying, stopped: c.stopped,
        usage: u, track, now: t, budgets,
      });
      if (d.kind === 'wrapUp') jobs.push(attempt(c, d));
    }
    await Promise.all(jobs);
  }

  return {
    arm(childId, fresh) {
      if (disposed) return;
      // An idle poller's numbers may be old: take the baseline from the next read instead.
      const live = deps.usage.isActive ? deps.usage.isActive() : true;
      tracks.set(childId, armBudget(now(), fresh, live ? deps.usage.get().get(childId) : undefined));
      deps.onChange?.();
    },
    sync() {
      if (disposed) return;
      const kids = deps.children();
      const alive = new Set(kids.map((c) => c.id));
      for (const id of [...tracks.keys()]) if (!alive.has(id)) tracks.delete(id);
      const working = deps.enabled() && kids.some((c) => watched(c) && c.state === 'working');
      hold(working);
      if (working) void evaluate();
    },
    evaluate,
    outcomeOf: (id) => tracks.get(id)?.outcome,
    forget(id) { tracks.delete(id); },
    isHolding: () => release !== null,
    dispose() {
      disposed = true;
      hold(false);
      unsubscribe();
      tracks.clear();
    },
  };
}
