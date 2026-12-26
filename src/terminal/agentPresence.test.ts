import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentPresence, agentPresenceHere, agentPresenceOf, agentQuitToShell, noteAgentPresenceElsewhere, noteShellCommandEntered, noteShellInFront,
  reportAgentGone, setAgentPresenceHost, subscribeAgentPresence, type AgentPresence,
} from './agentPresence';
import { handleProgramStatusOsc, handleShellIntegrationOsc, type ProgramStatusHost } from './programStatusHandler';

/** `?` and `state=…` are OSC 7501, `A` and `C` are OSC 133. */
function hostAfter(...sequences: string[]): ProgramStatusHost {
  const host: ProgramStatusHost = { writeToPty: () => {} };
  const callbacks = { onChange: () => {} };
  for (const data of sequences) {
    if (data === 'enter') noteShellCommandEntered(host);
    else if (data === 'replay') host.replayingOutput = true;
    else if (/^[A-D]/.test(data)) handleShellIntegrationOsc(host, data, callbacks);
    else handleProgramStatusOsc(host, data, callbacks);
  }
  host.replayingOutput = false;
  return host;
}
const after = (...sequences: string[]): AgentPresence => agentPresenceOf(hostAfter(...sequences));

describe('agentPresenceOf', () => {
  it.each<[AgentPresence, string, string[]]>([
    ['unknown', 'nothing was ever said', []],
    ['unknown', 'an agent asked and has not reported yet', ['?']],
    ['running', 'it reported', ['?', 'state=idle']],
    ['running', 'it is done and waits', ['?', 'state=working', 'state=done']],
    ['shell', 'it took its status back', ['?', 'state=done', 'state=clear']],
    ['running', 'another one started in the same tab', ['state=done', 'state=clear', '?', 'state=idle']],
    ['shell', 'it was killed while working', ['state=working', 'A']],
    ['shell', 'it was killed while waiting: its record stays', ['state=done', 'A']],
    ['left', 'another program runs after that', ['state=done', 'A', 'C']],
    ['left', 'an agent without reports in a shell with prompt marks', ['A', 'C']],
    ['running', 'one that reports was started at the prompt', ['A', 'C', '?', 'state=idle']],
    ['shell', 'a late clear does not bring it back', ['state=done', 'A', 'state=clear']],
  ])('%s: %s', (expected, _why, sequences) => {
    expect(after(...sequences)).toBe(expected);
  });
});

describe('agentQuitToShell', () => {
  it.each<[boolean, string, string[]]>([
    [false, 'nothing was ever said', []],
    [false, 'it runs', ['?', 'state=idle']],
    [true, 'it took its status back', ['?', 'state=done', 'state=clear']],
    [true, 'it was killed and the prompt is back', ['state=working', 'A']],
    [false, 'it was started again', ['state=done', 'state=clear', '?', 'state=idle']],
    // An agent without reports. A shell that never marks a command start says nothing about it.
    [false, 'it may run behind a prompt mark', ['A']],
    [false, 'it was started at the prompt', ['A', 'C']],
    [true, 'its command ended and the prompt is back', ['A', 'C', 'D;0', 'A']],
  ])('%s: %s', (expected, _why, sequences) => {
    expect(agentQuitToShell(hostAfter(...sequences))).toBe(expected);
  });

  // `enter`: a command was entered (lastCommand.ts lineEntered). `replay`: what follows is saved output.
  it.each<[boolean, string, string[]]>([
    [false, 'a command was entered after it quit', ['?', 'state=done', 'state=clear', 'enter']],
    [false, 'the same after it was killed, in a shell without command marks', ['state=working', 'A', 'enter']],
    [true, 'the prompt is back after that command', ['state=done', 'A', 'enter', 'A']],
    [false, 'that command is an agent that reports', ['state=clear', 'enter', '?', 'state=idle']],
    [true, 'and it quit too', ['state=clear', 'enter', '?', 'state=idle', 'state=clear']],
    [true, 'what was entered while it ran does not count', ['?', 'state=idle', 'enter', 'state=clear']],
    [false, 'saved output does not take the entered command back', ['state=done', 'state=clear', 'enter', 'replay', '?', 'state=idle', 'state=clear', 'A']],
    [true, 'saved output does not count as an entered command', ['state=clear', 'replay', '?', 'state=idle', 'state=clear']],
  ])('%s: %s', (expected, _why, sequences) => {
    expect(agentQuitToShell(hostAfter(...sequences))).toBe(expected);
  });

  it('is known again when the shell is seen in front after an entered command', () => {
    const state = hostAfter('state=done', 'state=clear', 'enter');
    expect(noteShellInFront(state)).toBe(true);
    expect(agentQuitToShell(state)).toBe(true);
    expect(noteShellInFront(state)).toBe(false);
    // The next command makes it unknown once more.
    expect(noteShellCommandEntered(state)).toBe(true);
    expect(agentQuitToShell(state)).toBe(false);
  });

  it('a shell in front changes nothing for sharing, nor where no agent is known to have quit', () => {
    const quit = hostAfter('state=done', 'state=clear', 'enter');
    noteShellInFront(quit);
    expect(agentPresenceOf(quit)).toBe('shell');
    const silent = hostAfter(); // for example a tab whose agent is still starting
    expect(noteShellInFront(silent)).toBe(false);
    expect(agentPresenceOf(silent)).toBe('unknown');
    expect(agentQuitToShell(silent)).toBe(false);
  });

  it('an entered command changes only this answer: a shared tab still counts as a shell', () => {
    expect(after('state=done', 'state=clear', 'enter')).toBe('shell');
  });

  it('is not known while saved output is written again', () => {
    expect(agentQuitToShell({ ...hostAfter('state=done', 'state=clear'), replayingOutput: true })).toBe(false);
  });
});

describe('which window knows', () => {
  afterEach(() => setAgentPresenceHost(() => undefined));

  it('its own terminals first, then what a popped-out window told', () => {
    const heard = vi.fn();
    const stop = subscribeAgentPresence(heard);
    expect(agentPresence('p1')).toBe('unknown');
    noteAgentPresenceElsewhere('p1', 'running');
    expect(heard).toHaveBeenCalledTimes(1);
    expect(agentPresence('p1')).toBe('running');
    expect(agentPresenceHere('p1')).toBeUndefined();
    setAgentPresenceHost(() => 'shell');
    expect(agentPresence('p1')).toBe('shell');
    reportAgentGone('p1');
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    reportAgentGone('p1');
    expect(heard).toHaveBeenCalledTimes(2);
  });
});
