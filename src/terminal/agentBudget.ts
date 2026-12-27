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
  // A fresh Claude child already sits at ~50-60k after its first request; a lower floor
  // would ask it to wrap up before it starts (seen in the dev check, 2026-12-19).
  contextTokens: [100_000, 2_000_000],
  minutes: [1, 600],
};

/**
 * config.agents.budget → budgets. 0, `false` or `"off"` turns a dimension off; another finite
 * number is truncated and clamped to its range (requests 5..1000, contextTokens
 * 100000..2000000, minutes 1..600); anything else (missing, negative, NaN, text) is the default.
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

/**
 * Why only the lead was told (delivered: false):
 * - refused: the gate refused MAX_BUDGET_ATTEMPTS times (typing, blocked, not ready).
 * - no-status: the child never reported OSC 7501, so the app cannot tell whether it waits on
 *   a dialog or went back to a shell; it is never typed into.
 * - shell: the tab looks like a plain shell prompt (the CLI may have exited).
 * - unsent: the text was pasted and Enter was not pressed, so it may be sitting unsent in the
 *   child's input box. Never retried (a retry would paste it twice).
 * - elsewhere: the tab is open in another window; the app does not type into it.
 */
export type BudgetLeadOnlyWhy = 'refused' | 'no-status' | 'shell' | 'unsent' | 'elsewhere';

export interface BudgetOutcome {
  reason: BudgetReason;
  used: number;
  limit: number;
  at: number;
  /** False: the child was not told; only the lead was (see `why`). */
  delivered: boolean;
  why?: BudgetLeadOnlyWhy;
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
  /** Assignment number (watcher): a result for an older assignment is dropped. */
  gen?: number;
  /** Usage publish count at arm (watcher): the baseline comes only from a later publish. */
  armSeq?: number;
}

/** Usage with numbers that are final for now (a long record still being read is not). */
function settledUsage(usage: AgentUsage | undefined): usage is Extract<AgentUsage, { state: 'ok' }> {
  return usage?.state === 'ok' && usage.caughtUp;
}

/**
 * Arm a child for a new assignment. A fresh child (the `agent run` brief, a new session)
 * counts from 0; a reused child counts from its request number at the send, or from the
 * first caught-up usage read after it when no number is known yet. A read still catching up
 * (after an app restart the record is re-read from the start) is not a number yet.
 */
export function armBudget(at: number, fresh: boolean, usage: AgentUsage | undefined): BudgetTrack {
  const base = fresh ? 0 : settledUsage(usage) ? usage.requests : null;
  return { assignedAt: at, baseRequests: base, attempts: 0 };
}

/** Fill a missing baseline from the first caught-up usage read. */
export function fillBaseline(track: BudgetTrack, usage: AgentUsage | undefined): BudgetTrack {
  if (track.baseRequests !== null || !settledUsage(usage)) return track;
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
    // Still catching up: requests and context may be partial or old. No decision yet.
    if (!u.caughtUp) return NONE;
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

/**
 * After an attempt: done when typed, else one more refusal (given up at the cap). `giveUp`
 * ends it at once with that reason (no retry), e.g. text left unsent or a shell prompt.
 */
export function afterAttempt(
  track: BudgetTrack,
  d: { reason: BudgetReason; used: number; limit: number },
  ok: boolean,
  now: number,
  giveUp?: BudgetLeadOnlyWhy,
): BudgetTrack {
  if (ok) return { ...track, outcome: { ...d, at: now, delivered: true } };
  const attempts = track.attempts + 1;
  if (giveUp) return { ...track, attempts, outcome: { ...d, at: now, delivered: false, why: giveUp } };
  if (attempts >= MAX_BUDGET_ATTEMPTS) return { ...track, attempts, outcome: { ...d, at: now, delivered: false, why: 'refused' } };
  return { ...track, attempts };
}

/** sendToChild refusal reasons that end the attempts at once (see BudgetLeadOnlyWhy). */
export const BUDGET_GIVE_UP_REASONS: Readonly<Record<string, BudgetLeadOnlyWhy>> = {
  'shell-prompt': 'shell',
  elsewhere: 'elsewhere',
};

const int = (n: number) => String(Math.max(0, Math.trunc(n)));

/**
 * The one line typed into the child. ASCII only; the tag holds only the reason and two
 * numbers (requests, tokens or minutes), never user text. A shell that got it would not run
 * anything: the line does not parse (`<#>` and the parentheses are syntax errors).
 */
export function formatBudgetChildNote(reason: BudgetReason, used: number, limit: number): string {
  return `<bbarit budget reason="${reason}" used="${int(used)}" limit="${int(limit)}">`
    + 'Wrap up now: write what is done, what is left and the check results to your task summary '
    + `(${CTL_REF} agent task submit <#> --summary "..." or agent task done <#> --summary "..."; `
    + 'with no task number post the same summary with agent board post --kind done -- "..."; '
    + 'long results in a file named there), then stop. '
    + 'Do not start new work. This is not an error.</bbarit>';
}

/** The one note typed into the lead (same `<bbarit from=… state=…>` shape as the child-state notes). */
export function formatBudgetLeadNote(opts: {
  childId: string; childName?: string; reason: BudgetReason; used: number; limit: number; delivered: boolean; why?: BudgetLeadOnlyWhy;
}): string {
  const from = agentLabel(opts.childId, opts.childName);
  const check = `${CTL_REF} term read 60 --id ${opts.childId}`;
  let what: string;
  if (opts.delivered) what = 'passed its budget and was asked to wrap up.';
  else if (opts.why === 'no-status') what = `passed its budget. It was not told: it does not report its status, so the app does not type into it. Check it (${check}) and decide.`;
  else if (opts.why === 'shell') what = `passed its budget. It was not told: its tab looks like a shell prompt (the CLI may have exited). Check it (${check}) and decide.`;
  else if (opts.why === 'unsent') what = `passed its budget. The wrap-up request was typed, but Enter was not pressed: the text is sitting unsent in its input box. If a prompt opened meanwhile, it is submitted once that is answered (unless someone types there first). Do not send it again; check it (${check}) if needed.`;
  else if (opts.why === 'elsewhere') what = `passed its budget. It was not told: its tab is open in another window, and the app does not type into it there. Check it (${check}) and decide.`;
  else what = `passed its budget; the wrap-up request could not be typed (check it: ${check}).`;
  return `<bbarit from="${from}" state="budget" reason="${opts.reason}" used="${int(opts.used)}" limit="${int(opts.limit)}">${what} `
    + `When it stops: read ${CTL_REF} agent task show <#> (or agent board read), then give the rest to a new child (agent run). Do not agent send it more work.</bbarit>`;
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
  /**
   * The tab has reported OSC 7501 status. Without it "working" only means recent output, the
   * gate cannot see a dialog and nothing notices the CLI exiting: such a child is never typed
   * into; only its lead is told.
   */
  reportsStatus: boolean;
}

/**
 * sendToChild's answer. `written` (the gate typed the text and did not press Enter, for whatever
 * reason) and the reasons in BUDGET_GIVE_UP_REASONS end the attempts at once: `shell-prompt` (the tab
 * looks like a plain shell) and `elsewhere`. Any other refusal is retried.
 */
export type GateResult = { ok: true } | { ok: false; reason: string; written?: true };

export interface BudgetWatcherDeps {
  /** Live relay children (open tabs with a link, not exited). */
  children(): BudgetChild[];
  usage: Pick<AgentUsagePoller, 'retain' | 'subscribe' | 'get'>;
  budgets(): AgentBudgets;
  /** Agent team switch (Settings → Agent team). */
  enabled(): boolean;
  /**
   * Type into the child through the input gate, never forced. `stillWanted` turns false when
   * the child got a new assignment meanwhile: the gate then drops the queued note unwritten.
   */
  sendToChild(child: BudgetChild, text: string, stillWanted: () => boolean): Promise<GateResult>;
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
  isHolding(): boolean;
  dispose(): void;
}

export const BUDGET_TIMER_MS = 30_000;

/**
 * Closed tabs are dropped on the next sync (children() lists only open ones). Usage changes are
 * subscribed on the first arm/sync, so a watcher nobody uses (React StrictMode runs a useState
 * initializer twice and keeps one) never listens.
 */
export function createAgentBudgetWatcher(deps: BudgetWatcherDeps): AgentBudgetWatcher {
  const now = deps.now ?? Date.now;
  const tracks = new Map<string, BudgetTrack>();
  const inFlight = new Set<string>();
  let release: (() => void) | null = null;
  let timer: StatusPoller | null = null;
  let disposed = false;
  /** Usage publishes seen; a baseline is taken only from a publish after the arm. */
  let seq = 0;
  let gens = 0;
  let unsubscribe: (() => void) | null = null;
  const listen = () => {
    if (unsubscribe || disposed) return;
    unsubscribe = deps.usage.subscribe(() => { seq += 1; void evaluate(); });
  };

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

  const finish = (c: BudgetChild, next: BudgetTrack) => {
    tracks.set(c.id, next);
    if (!next.outcome) return;
    const o = next.outcome;
    deps.noteToLead(c, formatBudgetLeadNote({ childId: c.id, childName: c.name, reason: o.reason, used: o.used, limit: o.limit, delivered: o.delivered, why: o.why }));
    deps.log(c, o);
    deps.onChange?.();
  };

  const attempt = async (c: BudgetChild, track: BudgetTrack, d: { reason: BudgetReason; used: number; limit: number }) => {
    // No OSC 7501: the app cannot see a dialog or a CLI that exited; tell the lead only.
    if (!c.reportsStatus) { finish(c, afterAttempt(track, d, false, now(), 'no-status')); return; }
    const gen = track.gen;
    const current = () => !disposed && tracks.get(c.id)?.gen === gen;
    inFlight.add(c.id);
    let res: GateResult;
    try {
      res = await deps.sendToChild(c, formatBudgetChildNote(d.reason, d.used, d.limit), current);
    } catch (e) {
      res = { ok: false, reason: String(e instanceof Error ? e.message : e) };
    } finally {
      inFlight.delete(c.id);
    }
    // A new assignment arrived meanwhile: this result belongs to the old one.
    const cur = tracks.get(c.id);
    if (!cur || !current() || cur.outcome) return;
    finish(c, afterAttempt(cur, d, res.ok, now(), res.ok ? undefined : res.written ? 'unsent' : BUDGET_GIVE_UP_REASONS[res.reason]));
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
      // Only a read published after the arm counts: the map may be minutes old (an idle poller
      // that sync just woke), so a baseline from it would count the old task's requests.
      if (track.armSeq === undefined || seq > track.armSeq) {
        const filled = fillBaseline(track, u);
        if (filled !== track) { track = filled; tracks.set(c.id, track); }
      }
      const d = decideBudget({
        hasParent: !!c.parentId, cliType: c.cliType, state: c.state, replaying: c.replaying, stopped: c.stopped,
        usage: u, track, now: t, budgets,
      });
      if (d.kind === 'wrapUp') jobs.push(attempt(c, track, d));
    }
    await Promise.all(jobs);
  }

  return {
    arm(childId, fresh) {
      if (disposed) return;
      listen();
      // A reused child's baseline comes from the first caught-up read published after now.
      gens += 1;
      tracks.set(childId, { ...armBudget(now(), fresh, undefined), gen: gens, armSeq: seq });
      deps.onChange?.();
    },
    sync() {
      if (disposed) return;
      listen();
      const kids = deps.children();
      const alive = new Set(kids.map((c) => c.id));
      for (const id of [...tracks.keys()]) if (!alive.has(id)) tracks.delete(id);
      const working = deps.enabled() && kids.some((c) => watched(c) && c.state === 'working');
      hold(working);
      if (working) void evaluate();
    },
    evaluate,
    outcomeOf: (id) => tracks.get(id)?.outcome,
    isHolding: () => release !== null,
    dispose() {
      disposed = true;
      hold(false);
      unsubscribe?.();
      unsubscribe = null;
      tracks.clear();
    },
  };
}
