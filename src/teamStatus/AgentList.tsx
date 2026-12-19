// Agents of the team (root tab + relay children): 7501 state, the task each holds, a mini
// stacked bar of tasks held (same 3-task scale on every row) and an activity sparkline.
// A row jumps to its tab (focus only; nothing is typed into it).
// Usage (R5, ./usage.ts): one muted line per agent with numbers (requests, context size,
// tokens used, compactions) or "not available", and a team total above the list.
import type { AgentUsage } from '../terminal/agentUsage';
import { formatCompact } from '../terminal/agentUsage';
import { formatAge } from './model';
import { rowKeys } from './NeedsYouList';
import { Sparkline } from './parts';
import type { TsT } from './strings';
import { asBudgetMark, asUsage, budgetMarkView, launchLabel, usageLine, usageTotal, usageTotalView, type BudgetMark } from './usage';

export interface AgentRow {
  id: string;
  name: string;
  cli?: string;
  status: 'working' | 'blocked' | 'done' | 'idle' | 'exited';
  open: boolean;
  held: { claimed: number; blocked: number; review: number; seqs: number[] };
  activity: number[];
  lastAt?: number;
  usage?: AgentUsage;
  model?: string;
  effort?: string;
  /** Soft budget (R3): the child was asked to wrap up on its current task. */
  budget?: BudgetMark;
}

/** 7501 status → token state (section 5.2: working = claimed blue, idle = open gray, exited = cancelled). */
export const agentTokenState = (s: AgentRow['status']) =>
  s === 'working' ? 'claimed' : s === 'blocked' ? 'blocked' : s === 'done' ? 'done' : s === 'exited' ? 'cancelled' : 'open';

const LOAD_SCALE = 3;

/**
 * Sum of the team's numbers; "n of m agents counted" when some cannot be read. No line while
 * no agent has numbers yet, "usage not available" when none ever will (never a 0 for unknown).
 */
export function UsageTotalLine({ rows, t }: { rows: readonly AgentRow[]; t: TsT }) {
  const total = usageTotal(rows.map((r) => asUsage(r.usage)));
  const view = usageTotalView(total);
  if (!total || !view) return null;
  if (view === 'na') {
    return (
      <div className="ts-usage-total" title={t('usage.totalHint')} data-testid="ts-usage-total">
        <span className="ts-muted">{t('usage.na')}</span>
      </div>
    );
  }
  return (
    <div className="ts-usage-total" title={t('usage.totalHint')} data-testid="ts-usage-total">
      <span>{t('usage.total', { requests: formatCompact(total.requests), tokens: formatCompact(total.tokens) })}</span>
      {total.counted < total.of && <span className="ts-muted">{t('usage.partial', { n: total.counted, m: total.of })}</span>}
    </div>
  );
}

export function AgentList({ rows, now, locale, t, onJump }: { rows: AgentRow[]; now: number; locale: string; t: TsT; onJump: (id: string) => void }) {
  if (!rows.length) return <div className="ts-hint">{t('agents.none')}</div>;
  return (
    <>
      <UsageTotalLine rows={rows} t={t} />
      <ul className="ts-list" role="list" onKeyDown={rowKeys} style={{ gap: 2 }}>
        {rows.map((r) => {
          const total = r.held.claimed + r.held.blocked + r.held.review;
          const pct = (n: number) => `${(Math.min(n, LOAD_SCALE) / LOAD_SCALE) * 100}%`;
          const u = asUsage(r.usage);
          const usage = u ? usageLine(u, t) : null;
          const launch = launchLabel(r.model, r.effort);
          const bm = asBudgetMark(r.budget);
          const budget = bm ? budgetMarkView(bm, t) : null;
          return (
            <li key={r.id}>
              <button
                type="button"
                className="ts-row"
                data-ts-row=""
                disabled={!r.open}
                onClick={() => onJump(r.id)}
                // One tooltip per row: a second one on the usage line or the mark would overlap
                // this (App.css tooltips), so their explanations ride here.
                title={[r.open ? t('agents.jump', { name: r.name }) : '', usage?.title ?? '', budget?.title ?? ''].filter(Boolean).join('\n') || undefined}
                aria-label={`${r.name}, ${t(`status.${r.status}`)}${r.held.seqs.length ? `, #${r.held.seqs.join(' #')}` : ''}${usage ? `, ${usage.text}` : ''}${budget ? `, ${budget.text}` : ''}`}
              >
                <span className="ts-dot" data-state={agentTokenState(r.status)} aria-hidden="true" />
                <span className="ts-row-name">
                  {r.name}
                  {r.cli ? <span className="ts-muted"> · {r.cli}</span> : null}
                  {launch ? <span className="ts-muted ts-launch"> · {launch}</span> : null}
                </span>
                <span>{t(`status.${r.status}`)}{r.held.seqs.length ? ` #${r.held.seqs[0]}` : ''}</span>
                <span className="ts-row-sub">
                  <span className="ts-load" aria-hidden="true">
                    {r.held.review > 0 && <span data-state="review" style={{ width: pct(r.held.review) }} />}
                    {r.held.blocked > 0 && <span data-state="blocked" style={{ width: pct(r.held.blocked) }} />}
                    {r.held.claimed > 0 && <span data-state="claimed" style={{ width: pct(r.held.claimed) }} />}
                  </span>
                  <span>{t('agents.held', { n: total })}</span>
                  <Sparkline values={r.activity} width={48} height={14} label={t('agents.activity')} />
                  <span>{r.lastAt !== undefined ? formatAge(now - r.lastAt, locale) : ''}</span>
                </span>
                {usage && (
                  <span className="ts-row-sub ts-usage" data-numbers={usage.numbers ? '' : undefined}>
                    {usage.text}
                  </span>
                )}
                {/* Own line: the name line is cut with "…" in a narrow panel and would hide it. */}
                {budget && (
                  <span className="ts-row-sub ts-budget" data-testid="ts-budget" data-delivered={bm?.delivered ? '' : undefined}>
                    ⚑ {budget.text}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
