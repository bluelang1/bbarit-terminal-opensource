// Types scheduled commands into terminals, through the input gate only (docs/AGENT_INPUT_GATE.md). App.tsx
// has the list, the timer and the terminals. Here is which tab gets a job, and when a one-time job is over.
// Only the timer and a click start a job, never a report of an agent, so nothing here can be set off by the
// replay of saved output.
import { agentPresence, watchAgentQuit } from '../terminal/agentPresence';
import { gateSubmitDelayFor } from '../terminal/buttonInput';
import {
  autoInputRefusalMessage, autoInputResultMessage, followUnsent, queueAutoInput, unsentOutcomeMessage,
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
  /** `agentQuitToShell`: surely only a shell is left. A prompt mark alone does not prove it for an agent that never reports. */
  hasAgentQuit: (terminalId: string) => boolean;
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
  /** For the notice, where the gate has none. */
  notice?: string;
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
  const finish = (job: ScheduledJob, ranAt: number | null) => {
    deps.setJobs((prev) => prev.map((j) => (j.id === job.id ? finishOnceJob(j, ranAt) : j)));
  };
  /** It was typed, and its next time is still to come. */
  const markRun = (job: ScheduledJob) => {
    const lastRun = new Date().toISOString();
    deps.setJobs((prev) => prev.map((j) => (j.id === job.id ? { ...j, lastRun } : j)));
  };
  /** A job with a tab of its own never goes to another one. */
  const targetOf = (job: ScheduledJob): string => job.waiting?.terminalId ?? (job.terminalId || deps.activeTerminalId());
  const cliTypeOf = (terminalId: string) => deps.tabs().find((tab) => tab.id === terminalId)?.cliType;
  const waitingFor = (job: ScheduledJob, terminalId: string): JobWaiting => ({
    terminalId,
    forAgent: !!job.waiting?.forAgent || isInteractiveAgentTerminal(cliTypeOf(terminalId)) || agentPresence(terminalId) === 'running',
  });

  /** Why the job cannot be typed into this tab now. null: it can. */
  const refusalOf = (job: ScheduledJob, terminalId: string): JobStart | null => {
    // Nothing is typed into a tab in another window: here nobody knows what runs there, or whether it asks.
    if (deps.isPoppedOut(terminalId)) {
      return { ok: false, reason: 'elsewhere', error: 'the tab is open in another window: bring it back to the main window, then try again' };
    }
    if (!deps.hasWriter(terminalId)) {
      if (!job.waiting && !job.terminalId) return { ok: false, error: 'no live terminal to run the command in' };
      const tabs = deps.tabs();
      if (tabs.length > 0 && !tabs.some((tab) => tab.id === terminalId)) return { ok: false, reason: 'disposed', error: 'the tab of this job was closed' };
      return { ok: false, reason: 'no-writer', error: 'the tab of this job has not started yet: open it, then try again' };
    }
    // Where nothing is known, the person knows better. In a shell the text would be a command.
    if (job.waiting?.forAgent && deps.hasAgentQuit(terminalId)) {
      return {
        ok: false, notice: '에이전트가 끝나 보내지 않았습니다. 그 탭에서 에이전트를 다시 시작한 뒤 실행하세요',
        error: 'the job waits for an agent, and only a shell runs in its tab: start the agent there, then try again',
      };
    }
    return null;
  };

  /** `onSent`: the command was typed, maybe long after this returned (a draft was in the input box). */
  const run = (job: ScheduledJob, isDue: boolean, onSent?: () => void): JobStart => {
    const terminalId = targetOf(job);
    const refusal = refusalOf(job, terminalId);
    if (refusal) return refusal;
    // As with the agent notes: meant for an agent, it must not land in the shell that is left.
    const hasQuit = watchAgentQuit(terminalId);
    // A one-time job is over only when it was typed or refused. Until then it is saved as waiting, and a
    // restart starts it again.
    const isOnce = job.schedule.kind === 'once';
    const current = () => deps.jobs().find((j) => j.id === job.id);
    // A click is its run, too, when its time has come by the end: the timer has left the job to the click.
    const isItsRun = () => isDue || !!job.waiting || (current() ?? job).nextRun <= Date.now();
    // Deleted or switched off meanwhile, no job is typed. One that was off already when the person clicked is
    // wanted all the same.
    const isWanted = () => { const j = current(); return !!j && (j.enabled || !job.enabled); };
    /** Edited meanwhile: the old command is not typed. The timer types the new one when it is due. */
    const isEdited = () => { const j = current(); return !!j && j.command !== job.command; };
    const waiting = waitingFor(job, terminalId);
    let isTyped = false;
    /** The tab went into another window while the gate had the job. */
    let isMoved = false;
    const isAway = () => { isMoved ||= deps.isPoppedOut(terminalId); return isMoved; };
    /** The tab was closed meanwhile. `fallbackWrite` would write into nothing, and that looks like typed. */
    const isTabClosed = () => { const tabs = deps.tabs(); return tabs.length > 0 && !tabs.some((tab) => tab.id === terminalId); };
    if (isOnce) { queued.set(job.id, waiting); noteJobTyped(job.id, false); }
    void queueAutoInput(terminalId, job.command, {
      source: 'scheduler', origin: 'own', submit: true, submitDelayMs: gateSubmitDelayFor(cliTypeOf(terminalId)),
      stillWanted: () => !isTabClosed() && !isAway() && !hasQuit() && isWanted() && !isEdited(),
      onWriting: () => { isTyped = true; if (isOnce) noteJobTyped(job.id, true); }, fallbackWrite: deps.writeTo(terminalId),
    }).then(async (res) => {
      const isCalledOff = !isTyped && !isWanted();
      const isClosed = !isTyped && !isCalledOff && isTabClosed();
      if (isOnce) queued.delete(job.id);
      if (isOnce && !isItsRun()) {
        // Typed before its time: that comes yet, and must not count as typed then.
        noteJobTyped(job.id, false);
        if (isTyped) markRun(job);
      } else if (isOnce) {
        // It is saved as waiting, and the timer starts it again when the tab is back, or with the new command.
        // Whoever clicked is told.
        if (isDue && (isMoved || isEdited()) && !isTyped && !isCalledOff && !isClosed) return;
        // A click that was refused leaves the job waiting, as it was, unless its tab cannot come any more.
        if (isDue || isTyped || isCalledOff || isClosed) finish(job, isTyped ? Date.now() : null);
      } else if (isTyped) markRun(job);
      if (isClosed) { await deps.notify(FAILED, `${job.command} — ${autoInputRefusalMessage('disposed')}`); return; }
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
      const why = isMoved && !isTyped ? autoInputRefusalMessage('elsewhere')
        : isEdited() && !isTyped ? '기다리는 동안 명령이 바뀌어 보내지 않았습니다'
        : res.reason === 'cancelled' && !res.written && hasQuit() ? '에이전트가 끝나 보내지 않았습니다' : autoInputResultMessage(res);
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
        isOpen: tabs.some((tab) => tab.id === terminalId), hasWriter: deps.hasWriter(terminalId) || deps.isPoppedOut(terminalId),
        isAgentRunning: agentPresence(terminalId) === 'running',
      });
      if (may === 'later') return null;
      if (may === 'gone') {
        void deps.notify(FAILED, `${job.command} — ${autoInputRefusalMessage('disposed')}`);
        return { ok: false };
      }
    }
    // Its tab is in another window: only what is saved waits, and nothing in memory.
    const target = targetOf(job);
    if (job.schedule.kind === 'once' && deps.isPoppedOut(target)) return { ok: true, waiting: job.waiting ?? waitingFor(job, target) };
    const res = run(job, true, () => { void deps.notify('⏰ 스케줄 실행', job.command); });
    if (!res.ok) void deps.notify(FAILED, `${job.command} — ${res.reason ? autoInputRefusalMessage(res.reason) : res.error}`);
    return res;
  };

  const runNow = (job: ScheduledJob): JobStart => {
    if (queued.has(job.id)) return { ok: false, error: 'the job is waiting already until it can be typed into its tab' };
    const res = run(job, false);
    // The tab that it waited for was closed: it cannot come any more.
    if (job.waiting && res.reason === 'disposed') finish(job, null);
    return res;
  };

  return { startDue, runNow };
}
