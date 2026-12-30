// The commands that change scheduled jobs (bbarit-ctl and the remote secretary), and the typing of a
// job. A job keeps who it comes from, because it is typed later: the tab has to be marked then
// (terminal/foreignWork.ts).
import { queueAutoInput } from '../terminal/appInput';
import { isFromForeignWork, noteForeignWork, noteSecretaryTyped } from '../terminal/autoApproveHost';
import type { AutoInputOptions, AutoInputResult } from '../terminal/inputGate';
import { computeNextRun, createJob, describeSchedule, parseNaturalSchedule, type ScheduledJob } from './scheduler';

export type ScheduleOrigin = Pick<ScheduledJob, 'bySecretary' | 'fromMarked'>;
type Result = { ok: boolean; error?: string } & Record<string, unknown>;

/** Nothing for the user's own. `caller`: the tab the command was run in, if it said so. */
export function scheduleOrigin(fromSecretary: boolean, caller: string | undefined): ScheduleOrigin {
  if (fromSecretary) return { bySecretary: true };
  return isFromForeignWork(caller) ? { fromMarked: true } : {};
}

export function writeSchedule(cmd: string, request: Record<string, unknown> | undefined, origin: ScheduleOrigin, { jobs, setJobs, run }: {
  jobs: readonly ScheduledJob[];
  setJobs(update: (jobs: ScheduledJob[]) => ScheduledJob[]): void;
  run(job: ScheduledJob): { ok: boolean; error?: string };
}): Result {
  if (cmd === 'schedule.add') {
    // 자연어 한 줄(when+command 혼합) 또는 when/command 분리 입력 둘 다 받는다.
    const when = String(request?.when || '').trim();
    const commandArg = String(request?.command || '').trim();
    const text = when ? `${when} ${commandArg}`.trim() : commandArg;
    if (!text) return { ok: false, error: 'command required (e.g. "매일 9시에 npm run build")' };
    const parsed = parseNaturalSchedule(text);
    if (!parsed) return { ok: false, error: `no time expression found in: ${text} — try "매일 9시에 …", "10분마다 …", "30분 뒤에 …", "내일 14:30에 …"` };
    const command = parsed.command || commandArg;
    if (!command) return { ok: false, error: 'could not extract the command part' };
    const terminalId = request?.terminalId ? String(request.terminalId) : undefined;
    const job = { ...createJob(command, parsed.schedule, text, terminalId), ...origin };
    setJobs((prev) => [...prev, job]);
    return { ok: true, jobId: job.id, command, schedule: describeSchedule(job.schedule), nextRun: new Date(job.nextRun).toISOString() };
  }

  const jobId = String(request?.jobId || '').trim();
  const target = jobs.find((job) => job.id === jobId);
  if (!target) return { ok: false, error: `job not found: ${jobId}` };
  const change = (next: Partial<ScheduledJob>) => setJobs((prev) => prev.map((job) => (job.id === jobId ? { ...job, ...next } : job)));
  switch (cmd) {
    case 'schedule.delete':
      setJobs((prev) => prev.filter((job) => job.id !== jobId));
      return { ok: true, jobId };
    case 'schedule.toggle': {
      const enabled = request?.enabled != null ? request.enabled !== false : !target.enabled;
      // Whoever switches it on has it typed from now on. One that is on already would be typed anyway.
      change(enabled ? { enabled, nextRun: computeNextRun(target.schedule), ...(target.enabled ? {} : origin) } : { enabled });
      return { ok: true, jobId, enabled };
    }
    case 'schedule.run': {
      // For this run alone: the job itself stays whose it is.
      const res = run({ ...target, ...origin });
      // When it ran is noted once it was typed (jobRunner.ts).
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, jobId, command: target.command };
    }
    default:
      return { ok: false, error: `unknown command: ${cmd}` };
  }
}

/**
 * The mark is there before the text. Set again right before that is written: it may wait for hours behind
 * a draft, and the mark can be gone by then.
 */
export function typeJob(job: ScheduledJob, terminalId: string, opts: AutoInputOptions): Promise<AutoInputResult> {
  const mark = () => {
    if (job.bySecretary) noteSecretaryTyped(terminalId);
    else if (job.fromMarked) noteForeignWork(terminalId, 'relay');
  };
  mark();
  return queueAutoInput(terminalId, job.command, { ...opts, onWriting: () => { mark(); opts.onWriting?.(); } });
}
