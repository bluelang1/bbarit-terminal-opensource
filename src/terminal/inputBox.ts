// What may be in the input box of a terminal without having been sent. Two things, both kept until
// somebody at this computer does something about them, and never changed by what the agent reports:
// - text of the host. A guest's request must not be pasted behind it (src/share/host).
// - text of a guest whose Enter was refused (`leftover`). Whoever writes next would send it along,
//   so the input gate keeps every automatic writer waiting.
// Fed by the input gate with what people type (writeHumanInput), not with automatic input. This is
// not hasPendingInput of lastCommand.ts: that one guesses a command and forgets it on agent status.
import { PTY_REPLAYED_EVENT } from './agentPresence';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START } from './pasteChunks';

/** Text of a guest that was pasted, and not sent. */
export interface Leftover { from: 'collab'; name: string; at: number }

interface Box {
  mayHoldText: boolean;
  inPaste: boolean;
  /** The last character is a `\`, which makes a line break of the next Enter. */
  afterBackslash: boolean;
}

const boxes = new Map<string, Box>();
const leftovers = new Map<string, Leftover>();
const listeners = new Set<() => void>();
const notify = () => { listeners.forEach((fn) => fn()); };

const boxOf = (terminalId: string): Box => {
  let box = boxes.get(terminalId);
  if (!box) boxes.set(terminalId, box = { mayHoldText: false, inPaste: false, afterBackslash: false });
  return box;
};
const setMayHold = (terminalId: string, mayHoldText: boolean) => {
  const box = boxOf(terminalId);
  if (box.mayHoldText === mayHoldText) return;
  box.mayHoldText = mayHoldText;
  notify();
};

const ESCAPE_RE = /\x1b(?:\[[0-9;?<=>]*[ -/]*[@-~]|O[@-~]|[\s\S])?/y;

/**
 * What a person types, in the order it is written. Any key may leave text in the box (an arrow
 * brings back an old prompt); only plain Enter, Ctrl+C and Ctrl+U are known to empty it.
 * `submitKey`: what sends in this terminal, when it is not Enter. `blocked`: a dialog is open and
 * gets the keys, so those three say nothing about the box.
 */
export function feedInputBox(terminalId: string, data: string, { submitKey = '\r', blocked = false } = {}): void {
  const box = boxOf(terminalId);
  let mayHold = box.mayHoldText;
  let emptied = false;
  for (let i = 0; i < data.length;) {
    if (data.startsWith(BRACKETED_PASTE_START, i)) { box.inPaste = true; i += BRACKETED_PASTE_START.length; continue; }
    if (data.startsWith(BRACKETED_PASTE_END, i)) { box.inPaste = false; i += BRACKETED_PASTE_END.length; continue; }
    const sends = data.startsWith(submitKey, i) && !box.afterBackslash;
    if (!box.inPaste && (sends || data[i] === '\x03' || data[i] === '\x15')) {
      if (!blocked) { mayHold = false; emptied = true; }
      box.afterBackslash = false;
      i += sends ? submitKey.length : 1;
      // CRLF is one Enter.
      if (sends && submitKey === '\r' && data[i] === '\n') i += 1;
      continue;
    }
    mayHold = true;
    ESCAPE_RE.lastIndex = i;
    const escape = ESCAPE_RE.exec(data);
    // A key that moves the cursor does not take the backslash away.
    if (!escape) box.afterBackslash = data[i] === '\\';
    i += escape ? escape[0].length : 1;
  }
  setMayHold(terminalId, mayHold);
  if (emptied) endLeftover(terminalId);
}

export const inputBoxMayHoldText = (terminalId: string): boolean => boxes.get(terminalId)?.mayHoldText ?? false;

/** Something else than typing may have put text of the host there. */
export function markInputBox(terminalId: string): void { setMayHold(terminalId, true); }

/** The host says that nothing of theirs is in the box. */
export function confirmInputBoxEmpty(terminalId: string): void {
  setMayHold(terminalId, false);
}

/** The same object until it ends (useSyncExternalStore snapshot). */
export const leftoverOf = (terminalId: string): Leftover | undefined => leftovers.get(terminalId);

export function markLeftover(terminalId: string, name: string, at: number): void {
  leftovers.set(terminalId, { from: 'collab', name, at });
  notify();
}

export function endLeftover(terminalId: string): void {
  if (leftovers.delete(terminalId)) notify();
}

/** The terminal was closed. */
export function dropInputBox(terminalId: string): void {
  boxes.delete(terminalId);
  endLeftover(terminalId);
}

/** For tests. */
export function resetInputBoxes(): void {
  boxes.clear();
  leftovers.clear();
}

export function subscribeInputBox(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

// Attached again, after a restart of the app or from another window: nobody here saw what was typed.
if (typeof window !== 'undefined') {
  const onAttached = (e: Event) => {
    const { terminalId } = (e as CustomEvent<{ terminalId?: string } | undefined>).detail ?? {};
    if (terminalId) markInputBox(terminalId);
  };
  window.addEventListener('octo-pty-recovered', onAttached);
  window.addEventListener(PTY_REPLAYED_EVENT, onAttached);
}
