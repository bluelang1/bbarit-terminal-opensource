// An agent tab whose agent does not report its state (OSC 7501): Codex, Gemini, … The app cannot see there
// whether the agent works or asks something, so nothing of a guest goes in by itself: the host looks at the
// screen and sends each request by hand (src/share/host/collabQueue.ts).
import { useSyncExternalStore } from 'react';
import { agentPresence, subscribeAgentQuit } from './agentPresence';
import { isOtherAgentTab } from './inputGate';

/**
 * Not when an agent reports there, Claude Code started by hand for example. Such a tab gets no text of a guest
 * at all (`not-claude`). Also true when a shell prompt is known to be there: ask `agentPresence` for that.
 */
export const isManualTab = (terminalId: string): boolean => isOtherAgentTab(terminalId) && agentPresence(terminalId) !== 'running';

export const useManualTab = (terminalId: string): boolean => useSyncExternalStore(subscribeAgentQuit, () => isManualTab(terminalId));
