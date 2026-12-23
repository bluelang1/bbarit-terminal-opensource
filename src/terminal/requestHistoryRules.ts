// Pure rules around the History tab (requestHistory.ts holds the store).
import type { AgentTabState } from './programStatus';

/** Why a History row must not be sent now; null = it may. */
export type HistoryResendBlock = 'not-running' | 'waiting' | null;

/**
 * Every row is a prompt for Claude: typed into a shell it would run as a command, and into a
 * permission dialog it would answer it. So a row goes out only when the tab's OSC 7501 status
 * says an agent is there and not blocked. No status, a program that only just started (`resetAt`)
 * and a status left over from an ended process (`exited`) all count as not running.
 */
export function historyResendBlock(
  status: { state: AgentTabState; resetAt?: number } | undefined,
  exited: boolean,
): HistoryResendBlock {
  if (!status || exited || status.resetAt !== undefined) return 'not-running';
  return status.state === 'blocked' ? 'waiting' : null;
}

/** Terminals of the projects the user left unchecked at startup: they are gone for good. */
export function unopenedTerminalIds(
  entries: readonly { project: { id: string; terminals?: readonly { id: string }[] } }[],
  selected: ReadonlySet<string>,
): string[] {
  const idsOf = (opened: boolean) => entries
    .filter(({ project }) => selected.has(project.id) === opened)
    .flatMap(({ project }) => (project.terminals ?? []).map((tm) => tm.id));
  const kept = new Set(idsOf(true));
  return idsOf(false).filter((id) => !kept.has(id));
}
