// Per-agent usage numbers in Team status (R5 display of
// docs/superpowers/specs/2026-12-07-agent-team-usage-budget-design.md). The data layer is
// src/terminal/agentUsage.ts; this file only picks the tabs to read and sums a team.
// The numbers reach the view on TeamMember.usage, so the pop-out window gets them through
// the same pushed context (PopoutContext.members) as the agents' 7501 state.
import { agentUsageTargets, formatCompact, type AgentUsage, type AgentUsageTarget } from '../terminal/agentUsage';
import type { AgentLink } from '../terminal/agentRelay';
import type { TsT } from './strings';

/** What usage needs of a tab (a subset of App's TerminalInstance). */
export interface UsageTab {
  id: string;
  cliType?: string;
  claudeSessionId?: string;
  lastWorkDir?: string;
}

export interface UsageProject {
  workDir?: string;
  terminals: readonly UsageTab[];
}

/**
 * Tabs to read: relay children and the tabs that started them, with the tab's work dir
 * (lastWorkDir, else the project's). Same order as the projects and their tabs.
 */
export function usageTargetsOf(links: ReadonlyMap<string, AgentLink>, projects: readonly UsageProject[]): AgentUsageTarget[] {
  if (!links.size) return [];
  const tabs: AgentUsageTarget[] = [];
  for (const p of projects) {
    for (const t of p.terminals) {
      tabs.push({
        terminalId: t.id,
        cliType: t.cliType,
        claudeSessionId: t.claudeSessionId,
        cwd: t.lastWorkDir || p.workDir || undefined,
      });
    }
  }
  return agentUsageTargets(links, tabs);
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const REASONS = ['not-claude', 'no-session', 'remote'];

/**
 * The usage as the view may render it, else undefined. The pop-out gets members over a Tauri
 * event (PopoutContext.members), so the shape is checked before any number is read.
 */
export function asUsage(v: unknown): AgentUsage | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const u = v as Record<string, unknown>;
  if (u.state === 'pending') return { state: 'pending' };
  if (u.state === 'unavailable') return REASONS.includes(u.reason as string) ? (v as AgentUsage) : undefined;
  if (u.state === 'error') {
    const misses = isNum(u.misses) ? u.misses : 0;
    return { state: 'error', error: String(u.error ?? ''), notFound: u.notFound === true, misses, lasting: u.lasting !== false };
  }
  if (u.state !== 'ok') return undefined;
  const tk = u.tokens as Record<string, unknown> | undefined;
  if (!isNum(u.requests) || !tk || typeof tk !== 'object') return undefined;
  if (![tk.input, tk.cacheWrite, tk.cacheRead, tk.output, tk.total].every(isNum)) return undefined;
  if (!isNum(u.compactions) || !(u.contextTokens === null || isNum(u.contextTokens))) return undefined;
  return v as AgentUsage;
}

export interface UsageTotal {
  /** Agents whose numbers are summed. */
  counted: number;
  /** Agents with a usage entry at all (open tabs that are read or cannot be read). */
  of: number;
  /** Agents that will not report (unavailable, or an error that lasts). */
  unavailable: number;
  requests: number;
  tokens: number;
}

/** Team total over the agents that have numbers; null when no agent has a usage entry. */
export function usageTotal(list: ReadonlyArray<AgentUsage | undefined>): UsageTotal | null {
  let counted = 0;
  let of = 0;
  let unavailable = 0;
  let requests = 0;
  let tokens = 0;
  for (const u of list) {
    if (!u) continue;
    of += 1;
    if (u.state === 'unavailable' || (u.state === 'error' && u.lasting)) unavailable += 1;
    if (u.state !== 'ok') continue;
    counted += 1;
    requests += u.requests;
    tokens += u.tokens.total;
  }
  return of ? { counted, of, unavailable, requests, tokens } : null;
}

/**
 * What the total line shows: the sums when any agent has numbers, "not available" when every
 * agent is unavailable, nothing while the rest are still being read (never a 0 for unknown).
 */
export function usageTotalView(total: UsageTotal | null): 'sum' | 'na' | null {
  if (!total) return null;
  if (total.counted > 0) return 'sum';
  return total.unavailable === total.of ? 'na' : null;
}

/** The secondary line of one agent row: text, tooltip and whether it holds numbers. */
export interface UsageLine {
  text: string;
  title: string;
  numbers: boolean;
}

export function usageLine(u: AgentUsage, t: TsT): UsageLine {
  if (u.state === 'unavailable') return { text: t('usage.na'), title: t(`usage.na.${u.reason}`), numbers: false };
  if (u.state === 'pending') return { text: t('usage.pending'), title: t('usage.hint'), numbers: false };
  if (u.state === 'error') {
    // Not found for the first few reads is normal (no record before the first answer);
    // after that, or for any other error, the tab is shown as not available with the reason.
    if (!u.lasting) return { text: t('usage.none'), title: t('usage.noneHint'), numbers: false };
    return { text: t('usage.na'), title: `${t(u.notFound ? 'usage.na.not-found' : 'usage.na.error')}\n${u.error}`, numbers: false };
  }
  const parts = [
    t(u.requests === 1 ? 'usage.request' : 'usage.requests', { n: formatCompact(u.requests) }),
    t('usage.context', { n: formatCompact(u.contextTokens) }),
    t('usage.tokens', { n: formatCompact(u.tokens.total) }) + (u.caughtUp ? '' : '…'),
  ];
  if (u.compactions > 0) parts.push(t('usage.compactions', { n: u.compactions }));
  const title = [
    t('usage.breakdown', {
      input: formatCompact(u.tokens.input),
      cacheWrite: formatCompact(u.tokens.cacheWrite),
      cacheRead: formatCompact(u.tokens.cacheRead),
      output: formatCompact(u.tokens.output),
    }),
    u.caughtUp ? '' : t('usage.catchingUp'),
    u.error ? t('usage.stale') : '',
    t('usage.hint'),
  ].filter(Boolean).join('\n');
  return { text: parts.join(' · '), title, numbers: true };
}

/** "opus · high" from a child's `agent run --model/--effort` (empty when neither is set). */
export function launchLabel(model?: string, effort?: string): string {
  return [model, effort].filter((x) => typeof x === 'string' && x.trim()).join(' · ');
}

/** The soft-budget mark of a child (R3, src/terminal/agentBudget.ts BudgetOutcome). */
export interface BudgetMark {
  reason: 'requests' | 'context' | 'time';
  used: number;
  limit: number;
  delivered: boolean;
}

/** The mark as the view may render it, else undefined (pop-out members arrive over an event). */
export function asBudgetMark(v: unknown): BudgetMark | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const b = v as Record<string, unknown>;
  if (b.reason !== 'requests' && b.reason !== 'context' && b.reason !== 'time') return undefined;
  if (!isNum(b.used) || !isNum(b.limit)) return undefined;
  return { reason: b.reason, used: b.used, limit: b.limit, delivered: b.delivered === true };
}

/** Short mark and tooltip for a child's row. */
export function budgetMarkView(m: BudgetMark, t: TsT): { text: string; title: string } {
  const used = m.reason === 'context' ? formatCompact(m.used) : String(m.used);
  const limit = m.reason === 'context' ? formatCompact(m.limit) : String(m.limit);
  const why = t(`budget.title.${m.reason}`, { used, limit });
  return m.delivered
    ? { text: t('budget.mark'), title: why }
    : { text: t('budget.markNotSent'), title: `${why} ${t('budget.title.notSent')}` };
}
