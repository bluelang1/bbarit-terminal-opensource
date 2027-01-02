import { afterEach, expect, it } from 'vitest';
import { setAgentPresenceHost, watchAgentQuit, type AgentPresence } from './agentPresence';

let presence: AgentPresence | undefined;
setAgentPresenceHost(() => presence);
afterEach(() => { setAgentPresenceHost(() => undefined); });

it('says that the agent has quit only when it ran before and a shell is there now', () => {
  setAgentPresenceHost(() => presence);
  const later = (before: AgentPresence | undefined, after: AgentPresence | undefined) => {
    presence = before;
    const hasQuit = watchAgentQuit('t1');
    presence = after;
    return hasQuit();
  };
  expect([later('running', 'shell'), later('running', 'left')]).toEqual([true, true]);
  // Unknown: an old report was dropped. undefined: the tab is in a window of its own.
  expect([later('running', 'running'), later('running', 'unknown'), later('running', undefined)]).toEqual([false, false, false]);
  // A job for a shell.
  expect([later('shell', 'shell'), later('unknown', 'shell')]).toEqual([false, false]);
});
