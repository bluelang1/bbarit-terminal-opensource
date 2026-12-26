// Is an agent running in this tab right now, or is it a shell prompt? One answer for whoever must not
// guess (sharing a tab: guests must never see a plain shell). Signals: the agent's own OSC 7501
// reports (docs/AGENT_STATUS_OSC7501.md), the shell's OSC 133 prompt marks, the end of the process.
import { AGENT_STATUS_EVENT } from './agentAlert';
import { agentProgramRunning } from './programStatus';
import type { ProgramStatusHost } from './programStatusHandler';

/**
 * running: an agent has reported and not taken it back. shell: it quit, or a prompt is there.
 * left: a prompt was there, and some command was started since that has not reported.
 * unknown: nobody says anything. That is an agent without OSC 7501, or one whose last report is
 * older than the output that was saved.
 */
export type AgentPresence = 'running' | 'shell' | 'left' | 'unknown';

export function agentPresenceOf(state: Pick<ProgramStatusHost, 'programStatus' | 'agentLeft'>): AgentPresence {
  // Before the records: `done` and `idle` ones outlive an agent that was killed.
  if (state.agentLeft) return state.agentLeft === 'prompt' ? 'shell' : 'left';
  if (agentProgramRunning(state.programStatus)) return 'running';
  return state.programStatus?.reported ? 'shell' : 'unknown';
}

type QuitState = Pick<
  ProgramStatusHost, 'programStatus' | 'agentLeft' | 'lastCommandStartAt' | 'replayingOutput' | 'enteredAfterQuit'
>;

/**
 * The agent of this tab is known to have quit to the shell prompt. Stricter than `shell` above: an
 * agent that never reports may run behind a prompt mark when the shell does not mark command starts,
 * or since the person entered a command there.
 */
export function agentQuitToShell(state: QuitState | undefined): boolean {
  return !!state && !state.replayingOutput && !state.enteredAfterQuit && agentPresenceOf(state) === 'shell'
    && (!!state.programStatus?.reported || state.lastCommandStartAt !== undefined);
}

/**
 * A command was entered in the tab. After the agent quit it may be another agent, and most shells do
 * not mark command starts: what runs is unknown until the next live report or prompt mark. True when
 * that changes the answer of agentQuitToShell. agentPresenceOf stays as it is (sharing must not guess).
 */
export function noteShellCommandEntered(state: QuitState | undefined): boolean {
  if (!state || !agentQuitToShell(state)) return false;
  state.enteredAfterQuit = true;
  return true;
}

/**
 * The tab's shell was seen in front (the system says so): the command entered after the quit is over.
 * True when that changes the answer of agentQuitToShell.
 */
export function noteShellInFront(state: QuitState | undefined): boolean {
  if (!state?.enteredAfterQuit) return false;
  state.enteredAfterQuit = false;
  return true;
}

/** The saved output of a terminal was written into it again (XTerminal). */
export const PTY_REPLAYED_EVENT = 'octo-pty-replayed';

/** The shell prompt is back (OSC 133 A), or the terminal's process ended: no agent runs in it. */
export const AGENT_GONE_EVENT = 'octo-agent-gone';

/**
 * A command was started at the shell prompt (OSC 133 C, or entered after the agent quit): it may be
 * an agent that does not report. Also sent when noteShellInFront takes that back.
 */
export const SHELL_COMMAND_EVENT = 'octo-shell-command';

export function reportAgentGone(terminalId: string): void {
  window.dispatchEvent(new CustomEvent(AGENT_GONE_EVENT, { detail: { terminalId } }));
}

export function reportShellCommand(terminalId: string): void {
  window.dispatchEvent(new CustomEvent(SHELL_COMMAND_EVENT, { detail: { terminalId } }));
}

type Lookup = (terminalId: string) => AgentPresence | undefined;
let host: Lookup = () => undefined;
/** Terminals that are popped out into a window of their own, as that window told. */
const elsewhere = new Map<string, AgentPresence>();
const listeners = new Set<() => void>();

/** XTerminal answers for the terminals of this window; undefined: not here, or its output is being replayed. */
export function setAgentPresenceHost(lookup: Lookup): void {
  host = lookup;
}

export function noteAgentPresenceElsewhere(terminalId: string, presence: AgentPresence): void {
  elsewhere.set(terminalId, presence);
  listeners.forEach((fn) => fn());
}

/** undefined: this window does not have the terminal, so it must not judge it. */
export const agentPresenceHere: Lookup = (terminalId) => host(terminalId);

export const agentPresence = (terminalId: string): AgentPresence => host(terminalId) ?? elsewhere.get(terminalId) ?? 'unknown';

const EVENTS = [AGENT_STATUS_EVENT, AGENT_GONE_EVENT, PTY_REPLAYED_EVENT];

/** Called when an answer may have changed. */
export function subscribeAgentPresence(fn: () => void): () => void {
  listeners.add(fn);
  EVENTS.forEach((name) => window.addEventListener(name, fn));
  return () => {
    listeners.delete(fn);
    EVENTS.forEach((name) => window.removeEventListener(name, fn));
  };
}

/** Called when the answer of agentQuitToShell may have changed. */
export function subscribeAgentQuit(fn: () => void): () => void {
  const stop = subscribeAgentPresence(fn);
  window.addEventListener(SHELL_COMMAND_EVENT, fn);
  return () => {
    stop();
    window.removeEventListener(SHELL_COMMAND_EVENT, fn);
  };
}
