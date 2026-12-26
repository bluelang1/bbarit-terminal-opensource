// A scheduled job is the only way in which the remote secretary types into a terminal: the commands
// that would do it directly are not on its list (SECRETARY_ALLOWED_CMDS in agent_gateway.rs).
import type { ScheduledJob } from './scheduler';

/**
 * The tabs its jobs are for. A job that has run counts until it is deleted, as the agent may still
 * work on it. One without a tab of its own goes to the tab in view, which is known when it runs.
 */
export function secretaryJobTabs(jobs: readonly ScheduledJob[]): string[] {
  const ids = jobs.flatMap((job) => (job.bySecretary && job.terminalId && (job.enabled || job.lastRun) ? [job.terminalId] : []));
  return [...new Set(ids)];
}
