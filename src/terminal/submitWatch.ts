// Automatic agent input (the `agent run` brief, `agent send`) was submitted into a Claude tab:
// did the agent start working? If the submit key only added a newline (Enter rebound), the text
// sits in the input box and the tab stays idle; `agent status` then shows `submitNotStarted`.
// Judged from OSC 7501 only, so a tab that never reported it is never flagged.
// Design: docs/AGENT_RELAY.md. Times are passed in; nothing here reads a clock.
import type { AgentTabState } from './programStatus';

/** How long a submitted input may take to turn the tab `working` before it is flagged. */
export const SUBMIT_START_GRACE_MS = 8000;

const submittedAt = new Map<string, number>();

/**
 * `working` or `blocked` means a turn is running. `done` does not prove a start: it is also the
 * resting state left by the previous turn, and a new turn always reports `working` first.
 */
function isTurnRunning(state: AgentTabState | undefined): boolean {
  return state === 'working' || state === 'blocked';
}

/**
 * The gate pressed the submit key. `state` is the tab's OSC 7501 state now (undefined: never
 * reported). A tab that is already busy is not watched: either this input started it, or Claude
 * queues it behind the running turn.
 */
export function noteAgentSubmit(terminalId: string, now: number, state: AgentTabState | undefined): void {
  if (isTurnRunning(state)) submittedAt.delete(terminalId);
  else submittedAt.set(terminalId, now);
}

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

/** Input was submitted and the tab (which reports OSC 7501) has not started a turn yet. */
export function submitWatching(terminalId: string, state: AgentTabState | undefined): boolean {
  return state !== undefined && !isTurnRunning(state) && submittedAt.has(terminalId);
}

/** Input was submitted at least SUBMIT_START_GRACE_MS ago and the tab still has not started. */
export function submitNotStarted(terminalId: string, now: number, state: AgentTabState | undefined): boolean {
  return submitWatching(terminalId, state) && now - (submittedAt.get(terminalId) ?? now) >= SUBMIT_START_GRACE_MS;
}

/** Tests only. */
export function resetSubmitWatch(): void {
  submittedAt.clear();
}
