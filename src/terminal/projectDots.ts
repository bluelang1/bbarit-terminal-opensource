// What the left project list shows next to a project name for its terminal tabs.
//
// Up to PROJECT_DOTS_MAX tabs: one dot per tab, in tab order. More than that would be cut off by
// the row, so the row switches to a summary: the tab count, then ONE dot per state that is present
// (several tabs waiting for approval still give one yellow dot), most urgent first.
import type { AgentTabState } from './programStatus';

export const PROJECT_DOTS_MAX = 5;

/** Most urgent first: waiting for the user, working, finished and unseen, idle. */
const SUMMARY_ORDER: AgentTabState[] = ['blocked', 'working', 'done', 'idle'];

export type ProjectDots =
  | { mode: 'each' }
  | { mode: 'summary'; total: number; states: { state: AgentTabState; count: number }[] };

export function projectDots(states: AgentTabState[], max: number = PROJECT_DOTS_MAX): ProjectDots {
  if (states.length <= max) return { mode: 'each' };
  const counts = new Map<AgentTabState, number>();
  for (const s of states) counts.set(s, (counts.get(s) || 0) + 1);
  return {
    mode: 'summary',
    total: states.length,
    states: SUMMARY_ORDER.filter((s) => counts.has(s)).map((s) => ({ state: s, count: counts.get(s)! })),
  };
}

/** Multi-line tooltip for the summary: "8 terminals", then one "<label>: <n>" line per state. */
export function projectDotsSummaryTitle(
  dots: Extract<ProjectDots, { mode: 'summary' }>,
  labels: Record<AgentTabState, string>,
): string {
  return [`${dots.total} terminals`, ...dots.states.map((s) => `${labels[s.state]}: ${s.count}`)].join('\n');
}
