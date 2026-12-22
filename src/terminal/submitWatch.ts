// Automatic agent input (the `agent run` brief, `agent send`) was submitted into a Claude tab:
// did the agent start working? If the submit key only added a newline (Enter rebound), the text
// sits in the input box and the tab stays idle; `agent status` then shows `submitNotStarted`.
// Judged from OSC 7501 only, so a tab without a reported state is never watched.
// Design: docs/AGENT_RELAY.md. Times are passed in; nothing here reads a clock.
import type { AgentTabState } from './programStatus';

/** How long a submitted input may take to turn the tab `working` before it is flagged. */
export const SUBMIT_START_GRACE_MS = 8000;
/**
 * A flag older than this is dropped. A person who deletes the stuck text by hand leaves no
 * OSC 7501 report, so without a limit the tab would stay flagged until its next turn.
 */
export const SUBMIT_WATCH_EXPIRE_MS = 10 * 60 * 1000;

const submittedAt = new Map<string, number>();

/** One automatic input the gate handled. */
export interface AgentSubmit {
  /** The gate pressed the submit key. */
  ok: boolean;
  cliType?: string;
  /** The tab's OSC 7501 state now; undefined: never reported, or popped out into another window. */
  state: AgentTabState | undefined;
  /** The text as typed (after wrapping). */
  text: string;
}

/**
 * `working` or `blocked` means a turn is running. `done` does not prove a start: it is also the
 * resting state left by the previous turn, and a new turn always reports `working` first.
 */
function isTurnRunning(state: AgentTabState | undefined): boolean {
  return state === 'working' || state === 'blocked';
}

/**
 * Whether a missing `working` report after this submit means anything. Not for a busy tab
 * (either this input started it, or Claude queues it behind the running turn), and not for a
 * slash command: a local one such as `/model` reports nothing (docs/MODEL_LIMIT_FALLBACK.md).
 */
export function shouldWatchSubmit(submit: AgentSubmit): boolean {
  return submit.ok
    && submit.cliType === 'claude'
    && submit.state !== undefined
    && !isTurnRunning(submit.state)
    && !submit.text.trimStart().startsWith('/');
}

/** The newest submit decides: one that is not watched ends an earlier watch, a refused one changes nothing. */
export function noteAgentSubmit(terminalId: string, now: number, submit: AgentSubmit): void {
  if (!submit.ok) return;
  if (shouldWatchSubmit(submit)) submittedAt.set(terminalId, now);
  else submittedAt.delete(terminalId);
}

/**
 * The watch no longer says anything about this tab: it was stopped, or its saved output was
 * replayed (its turns may have run in a pop-out window, where this window sees no reports).
 */
export function forgetTerminal(terminalId: string): void {
  submittedAt.delete(terminalId);
}

/** Forget every terminal that is not in `alive` (closed tabs). */
export function pruneSubmitWatch(alive: ReadonlySet<string>): void {
  for (const id of [...submittedAt.keys()]) {
    if (!alive.has(id)) submittedAt.delete(id);
  }
}

/**
 * An OSC 7501 status event. A running turn proves the start; `cleared` means the agent ended or
 * restarted, so the submit no longer matters. Replayed reports are history and are ignored.
 */
export function noteSubmitWatchStatus(
  terminalId: string,
  event: { state: AgentTabState; cleared?: boolean; replaying?: boolean },
): void {
  if (event.replaying) return;
  if (event.cleared || isTurnRunning(event.state)) submittedAt.delete(terminalId);
}

/** Input was submitted (less than SUBMIT_WATCH_EXPIRE_MS ago) and the tab has not started a turn yet. */
export function submitWatching(terminalId: string, now: number, state: AgentTabState | undefined): boolean {
  if (state === undefined || isTurnRunning(state)) return false;
  const at = submittedAt.get(terminalId);
  return at !== undefined && now - at < SUBMIT_WATCH_EXPIRE_MS;
}

/** Input was submitted at least SUBMIT_START_GRACE_MS ago and the tab still has not started. */
export function submitNotStarted(terminalId: string, now: number, state: AgentTabState | undefined): boolean {
  return submitWatching(terminalId, now, state) && now - (submittedAt.get(terminalId) ?? now) >= SUBMIT_START_GRACE_MS;
}

/** Tests only. */
export function resetSubmitWatch(): void {
  submittedAt.clear();
}
