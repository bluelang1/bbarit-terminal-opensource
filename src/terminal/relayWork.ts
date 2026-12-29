// Work that one tab gives another: automatic approval has to know when it comes from a tab that
// somebody else gave work (foreignWork.ts). That includes the notes about a child's state that the
// app types into the parent: they have the last lines of the child's output in them, and the parent
// goes to work on them.
import { enqueueNote, type AgentLink, type PendingNotes } from './agentRelay';
import { queueAutoInput } from './appInput';
import { hasForeignWork, noteForeignWork, noteRelayWork } from './autoApproveHost';
import { queueCtlInput, type CtlInputReply } from './ctlInput';
import type { AutoInputOptions, AutoInputResult } from './inputGate';

/** `agent run`. Without a parent nobody knows where it was started from. */
export function addRelayChild(links: Map<string, AgentLink>, link: AgentLink): void {
  links.set(link.childId, link);
  noteRelayWork(link.parentId || undefined, link.childId);
}

/** The first message of `agent run`. The mark is there before the text. */
export function sendRelayText(caller: string | undefined, terminalId: string, text: string, opts: AutoInputOptions): Promise<AutoInputResult> {
  noteRelayWork(caller, terminalId);
  return queueAutoInput(terminalId, text, opts);
}

/** `agent send`: the same, with an answer before the bridge cuts the request (ctlInput.ts). */
export function sendRelayCtl(caller: string | undefined, terminalId: string, text: string, opts: AutoInputOptions, spentMs?: number): Promise<CtlInputReply> {
  noteRelayWork(caller, terminalId);
  return queueCtlInput(terminalId, text, opts, spentMs);
}

/** Notes of marked children that wait. The child can be closed before its parent takes one. */
const foreignNotes = new Set<string>();
const keyOf = (parentId: string, note: string) => `${parentId}\n${note}`;

/** `wasForeign`: hasForeignWork(childId) from before the note was put together, if that took time. */
export function enqueueChildNote(queue: PendingNotes, { childId, parentId }: Pick<AgentLink, 'childId' | 'parentId'>, note: string, wasForeign = false): void {
  if (wasForeign || hasForeignWork(childId)) foreignNotes.add(keyOf(parentId, note));
  enqueueNote(queue, parentId, note);
}

/** Marked again right before it is written: a note may wait for hours behind a draft. */
export async function sendChildNote(parentId: string, note: string, opts: AutoInputOptions): Promise<AutoInputResult> {
  const key = keyOf(parentId, note);
  const mark = () => { if (foreignNotes.has(key)) noteForeignWork(parentId, 'relay'); };
  mark();
  const result = await queueAutoInput(parentId, note, { ...opts, onWriting: () => { mark(); opts.onWriting?.(); } });
  if (result.ok) foreignNotes.delete(key);
  return result;
}
