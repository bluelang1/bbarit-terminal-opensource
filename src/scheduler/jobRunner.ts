// Types scheduled commands into terminals, through the input gate only (docs/AGENT_INPUT_GATE.md). App.tsx
// has the list, the timer and the terminals. Here is which tab gets a job, and when a one-time job is over.
import { agentPresence, watchAgentQuit } from '../terminal/agentPresence';
import { gateSubmitDelayFor } from '../terminal/buttonInput';
import {
  autoInputRefusalMessage, autoInputResultMessage, followUnsent, isSubmitKeyElsewhere, queueAutoInput, unsentOutcomeMessage,
  type AutoInputResult, type PtyWriter,
} from '../terminal/inputGate';
import { isInteractiveAgentTerminal } from '../terminal/terminalSubmit';
import { finishOnceJob, mayRunAgain, noteJobTyped, type JobWaiting, type ScheduledJob } from './scheduler';

export interface JobRunnerDeps {
  jobs: () => ScheduledJob[];
  setJobs: (update: (prev: ScheduledJob[]) => ScheduledJob[]) => void;
  /** Of all projects. None: the projects are still being loaded. */
  tabs: () => { id: string; cliType?: string }[];
  /** The active tab of the shown project, for a job without a tab of its own. */
  activeTerminalId: () => string;
  /** This window shows the terminal. */
  hasWriter: (terminalId: string) => boolean;
  /** The terminal is in a window of its own. */
  isPoppedOut: (terminalId: string) => boolean;
  /** For a terminal that this window does not show. */
  writeTo: (terminalId: string) => PtyWriter;
  notify: (title: string, body: string) => void | Promise<void>;
}

export interface JobStart {
  ok: boolean;
  /** In English, for bbarit-ctl. */
  error?: string;
  /** For the notice, where the gate has words for it. */
  reason?: Extract<AutoInputResult, { ok: false }>['reason'];
  waiting?: JobWaiting;
}

export interface JobRunner {
  /** For `tickSchedulerJobs`. null: a job that waited when the app went away, and its tab is not ready yet. */
  startDue: (job: ScheduledJob) => JobStart | null;
  /** The person asked for it now. */
  runNow: (job: ScheduledJob) => JobStart;
}

const FAILED = '⏰ 스케줄 실행 실패';

export function createJobRunner(deps: JobRunnerDeps): JobRunner {
  /** One-time jobs that the input gate has now. The timer does not queue them again. */
  const queued = new Map<string, JobWaiting>();
  const isReachable = (terminalId: string) => deps.hasWriter(terminalId) || deps.isPoppedOut(terminalId);
  const finish = (job: ScheduledJob, ranAt: number | null) => {
    deps.setJobs((prev) => prev.map((j) => (j.id === job.id ? finishOnceJob(j, ranAt) : j)));
  };

  /** `onSent`: the command was typed, maybe long after this returned (a draft was in the input box). */
  const run = (job: ScheduledJob, isDue: boolean, onSent?: () => void): JobStart => {
    const terminalId = job.waiting ? job.waiting.terminalId
      : job.terminalId && isReachable(job.terminalId) ? job.terminalId : deps.activeTerminalId();
    if (!isReachable(terminalId)) return { ok: false, error: 'no live terminal to run the command in' };
    // What is due waits in the gate until the tab is back. Whoever clicked is told at once.
    if (!isDue && isSubmitKeyElsewhere(terminalId)) {
      return { ok: false, reason: 'elsewhere', error: 'the tab is open in another window: bring it back to the main window, then try again' };
    }
    const cliType = deps.tabs().find((tab) => tab.id === terminalId)?.cliType;
    // As with the agent notes: meant for an agent, it must not land in the shell that is left.
    const hasQuit = watchAgentQuit(terminalId);
    // A one-time job is over only when it was typed or refused. Until then it is saved as waiting, and a
    // restart starts it again. Deleted or switched off meanwhile, it is not typed.
    const isOnce = job.schedule.kind === 'once' && (isDue || !!job.waiting);
    // One that was off already when the person clicked is wanted all the same.
    const isWanted = () => !isOnce || deps.jobs().some((j) => j.id === job.id && (j.enabled || !job.enabled));
    const waiting: JobWaiting = {
      terminalId, forAgent: !!job.waiting?.forAgent || isInteractiveAgentTerminal(cliType) || agentPresence(terminalId) === 'running',
    };
    let isTyped = false;
    if (isOnce) { queued.set(job.id, waiting); noteJobTyped(job.id, false); }
    void queueAutoInput(terminalId, job.command, {
      source: 'scheduler', origin: 'own', submit: true, submitDelayMs: gateSubmitDelayFor(cliType), stillWanted: () => !hasQuit() && isWanted(),
      onWriting: () => { isTyped = true; if (isOnce) noteJobTyped(job.id, true); }, fallbackWrite: deps.writeTo(terminalId),
    }).then(async (res) => {
      const isCalledOff = !isTyped && !isWanted();
      if (isOnce) {
        queued.delete(job.id);
        // A click that was refused leaves the job waiting, as it was.
        if (isDue || isTyped || isCalledOff) finish(job, isTyped ? Date.now() : null);
      }
      if (isCalledOff) return;
      if (res.ok) { onSent?.(); return; }
      console.warn('[scheduler] not sent:', job.command, res.reason, res.unsent ? '(pending)' : '');
      // Text left behind an approval dialog is queued, not failed: the gate submits it once the
      // dialog is answered. Report the final outcome then.
      if (followUnsent(res, (o) => {
        if (o.outcome === 'dropped') void deps.notify(FAILED, `${job.command} — ${unsentOutcomeMessage(o)}`); else onSent?.();
      })) {
        await deps.notify('⏰ 스케줄 대기', `${job.command} — ${autoInputResultMessage(res)}`);
        return;
      }
      const why = res.reason === 'cancelled' && hasQuit() ? '에이전트가 끝나 보내지 않았습니다' : autoInputRefusalMessage(res.reason);
      await deps.notify(FAILED, `${job.command} — ${why}`);
    });
    return { ok: true, waiting };
  };

  const startDue = (job: ScheduledJob): JobStart | null => {
    const already = queued.get(job.id);
    if (already) return { ok: true, waiting: already };
    if (job.waiting) {
      const { terminalId } = job.waiting;
      const tabs = deps.tabs();
      if (tabs.length === 0) return null;
      const may = mayRunAgain(job.waiting, {
        isOpen: tabs.some((tab) => tab.id === terminalId), hasWriter: isReachable(terminalId),
        isAgentRunning: agentPresence(terminalId) === 'running',
      });
      if (may === 'later') return null;
      if (may === 'gone') {
        void deps.notify(FAILED, `${job.command} — ${autoInputRefusalMessage('disposed')}`);
        return { ok: false };
      }
    }
    const res = run(job, true, () => { void deps.notify('⏰ 스케줄 실행', job.command); });
    if (!res.ok) void deps.notify(FAILED, `${job.command} — ${res.error}`);
    return res;
  };

  const runNow = (job: ScheduledJob): JobStart => {
    if (queued.has(job.id)) return { ok: false, error: 'the job is waiting already until it can be typed into its tab' };
    const { waiting } = job;
    const tabs = deps.tabs();
    if (waiting && tabs.length > 0 && !tabs.some((tab) => tab.id === waiting.terminalId)) {
      finish(job, null);
      return { ok: false, reason: 'disposed', error: 'the tab that the job waited for was closed' };
    }
    if (waiting && !isReachable(waiting.terminalId)) {
      return { ok: false, reason: 'no-writer', error: 'the tab that the job waits for has not started yet: open it, then try again' };
    }
    const res = run(job, false);
    // One that waited is over when it was typed.
    if (res.ok && !waiting) {
      deps.setJobs((prev) => prev.map((j) => (j.id === job.id ? { ...j, lastRun: new Date().toISOString() } : j)));
    }
    return res;
  };

  return { startDue, runNow };
}
