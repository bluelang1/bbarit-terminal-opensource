// Work that one tab gives another over the agent relay: automatic approval has to know when it comes
// from a tab that somebody else gave work (foreignWork.ts). Not the notes about a child's state that
// the app types into the parent: no other person wrote those, and nobody asks for work in them.
import type { AgentLink } from './agentRelay';
import { noteRelayWork } from './autoApproveHost';
import { queueAutoInput, type AutoInputOptions, type AutoInputResult } from './inputGate';
import { noteAnswer } from './recentAnswer';

/** `agent run`. Without a parent it was started from outside of the app's tabs. */
export function addRelayChild(links: Map<string, AgentLink>, link: AgentLink): void {
  links.set(link.childId, link);
  if (link.parentId) noteRelayWork(link.parentId, link.childId);
}

/** `agent send`. The mark is there before the text. */
export function sendRelayText(caller: string | undefined, terminalId: string, text: string, opts: AutoInputOptions): Promise<AutoInputResult> {
  if (caller) noteRelayWork(caller, terminalId);
  if (opts.force) noteAnswer(terminalId);
  return queueAutoInput(terminalId, text, opts);
}
