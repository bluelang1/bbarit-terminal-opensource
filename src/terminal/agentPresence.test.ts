import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentPresence, agentPresenceHere, agentPresenceOf, agentQuitToShell, noteAgentPresenceElsewhere, reportAgentGone, setAgentPresenceHost,
  subscribeAgentPresence, type AgentPresence,
} from './agentPresence';
import { handleProgramStatusOsc, handleShellIntegrationOsc, type ProgramStatusHost } from './programStatusHandler';

/** `?` and `state=…` are OSC 7501, `A` and `C` are OSC 133. */
function hostAfter(...sequences: string[]): ProgramStatusHost {
  const host: ProgramStatusHost = { writeToPty: () => {} };
  const callbacks = { onChange: () => {} };
  for (const data of sequences) {
    if (/^[A-D]/.test(data)) handleShellIntegrationOsc(host, data, callbacks);
    else handleProgramStatusOsc(host, data, callbacks);
  }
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
