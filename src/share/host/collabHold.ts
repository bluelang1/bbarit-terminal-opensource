// Why the line of guests' requests of a terminal stands still until the host does something, for the
// bar under it. Text of a guest that is left in the input box is not here: the input gate knows.

/** box: the host's own text may be in the input box. noSubmitKey: the last request was refused for that. */
export type CollabHold = { kind: 'box' | 'noSubmitKey' } | { kind: 'noReaction'; goOn(): void };

const holds = new Map<string, CollabHold>();
const listeners = new Set<() => void>();

/** The same object for as long as the reason is the same (useSyncExternalStore snapshot). */
export const collabHoldOf = (terminalId: string): CollabHold | undefined => holds.get(terminalId);

export function setCollabHold(terminalId: string, hold: CollabHold | null): void {
  if (holds.get(terminalId)?.kind === hold?.kind) return;
  if (hold) holds.set(terminalId, hold); else holds.delete(terminalId);
  listeners.forEach((fn) => fn());
}

export function subscribeCollabHold(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
