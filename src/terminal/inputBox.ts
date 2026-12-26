// What may be in the input box of a terminal without having been sent. Two things, both kept until
// somebody at this computer does something about them, and never changed by what the agent reports:
// - text of the host. A guest's request must not be pasted behind it (src/share/host).
// - text of a guest whose Enter was refused (`leftover`). Whoever writes next would send it along,
//   so the input gate keeps every automatic writer waiting.
// Fed by the input gate with what people type (writeHumanInput), not with automatic input. This is
// not hasPendingInput of lastCommand.ts: that one guesses a command and forgets it on agent status.
import { isMainWindow } from '../mainWindow';
import { PTY_REPLAYED_EVENT } from './agentPresence';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START } from './pasteChunks';

/** Text of a guest that was pasted, and not sent. */
export interface Leftover {
  from: 'collab';
  name: string;
  /** The guest chose the name, and nobody checked it. Also when nobody said so. */
  common: boolean;
  at: number;
}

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
  if (emptied) { couldType.delete(terminalId); endLeftover(terminalId); }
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

export function markLeftover(terminalId: string, name: string, at: number, common = true): void {
  const leftover: Leftover = { from: 'collab', name, common, at };
  leftovers.set(terminalId, leftover);
  save(leftoverKey(terminalId), JSON.stringify(leftover));
  notify();
}

export function endLeftover(terminalId: string): void {
  save(leftoverKey(terminalId), null);
  if (leftovers.delete(terminalId)) notify();
}

// ── What outlives this page: the PTY holder keeps the terminal, and the text in its input box, when
// the app is started again. localStorage, because it is written before the next line runs: the
// database would not have it yet when the app dies right after the text was typed.
const LEFTOVER_KEY = 'octo-guest-text-left:';
const GUESTS_TYPE_KEY = 'octo-guests-may-type';
const leftoverKey = (terminalId: string) => LEFTOVER_KEY + terminalId;

function save(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
  } catch { /* full or not there: what is in memory still counts */ }
}
const saved = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };

/** Whatever is saved means that there is text; what cannot be read is only who wrote it. */
function savedLeftover(terminalId: string): Leftover | undefined {
  const raw = saved(leftoverKey(terminalId));
  if (raw === null) return undefined;
  let name: unknown;
  let common: unknown;
  let at: unknown;
  try { ({ name, common, at } = JSON.parse(raw) as Record<string, unknown>); } catch { /* damaged */ }
  return {
    from: 'collab', name: typeof name === 'string' ? name : '', common: common !== false, at: typeof at === 'number' ? at : Date.now(),
  };
}

/** Before the text of a guest is written: from now on it is in the box if this page goes away. */
export function guestTextComes(terminalId: string, name: string, at: number, common = true): void {
  save(leftoverKey(terminalId), JSON.stringify({ from: 'collab', name, common, at } satisfies Leftover));
}

/** It was sent, or the box went away with it. */
export function guestTextGone(terminalId: string): void {
  if (!leftovers.has(terminalId)) save(leftoverKey(terminalId), null);
}

/**
 * Terminals whose guests could type when the last page went away. When one of them is attached
 * again and nothing is saved about its box, that is no proof that nothing is in there.
 */
const couldType = new Set<string>();
try {
  const ids: unknown = JSON.parse(saved(GUESTS_TYPE_KEY) ?? '[]');
  if (Array.isArray(ids)) ids.forEach((id) => { if (typeof id === 'string') couldType.add(id); });
} catch { /* damaged */ }

/** All terminals whose guests may send requests now. Only the main window knows, and types them. */
export function setGuestsMayType(terminalIds: readonly string[]): void {
  save(GUESTS_TYPE_KEY, terminalIds.length > 0 ? JSON.stringify(terminalIds) : null);
}

/** Attached again, after a restart of the app or from another window: nobody here saw what was typed. */
export function attachInputBox(terminalId: string): void {
  markInputBox(terminalId);
  const isUnknown = couldType.delete(terminalId) && isMainWindow();
  if (leftovers.has(terminalId)) return;
  const leftover = savedLeftover(terminalId);
  if (leftover) { leftovers.set(terminalId, leftover); notify(); } else if (isUnknown) markLeftover(terminalId, '', Date.now());
}

/**
 * A tab can be shown in a window of its own, and the host clears the box there: the mark ends in
 * every window, and one set there counts here. Returns what stops it.
 */
export function followOtherWindows(): () => void {
  const onStorage = ({ key, newValue }: StorageEvent) => {
    if (!key?.startsWith(LEFTOVER_KEY)) return;
    const terminalId = key.slice(LEFTOVER_KEY.length);
    // The news may be older than what this window has written since: what is saved now decides.
    const leftover = savedLeftover(terminalId);
    if (newValue === null) {
      if (!leftover && leftovers.delete(terminalId)) notify();
    } else if (leftover) {
      leftovers.set(terminalId, leftover);
      notify();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => { window.removeEventListener('storage', onStorage); };
}

/** The terminal was closed, or a new shell has its id. */
export function dropInputBox(terminalId: string): void {
  setMayHold(terminalId, false);
  boxes.delete(terminalId);
  couldType.delete(terminalId);
  endLeftover(terminalId);
}

/** For tests. What is saved stays. */
export function resetInputBoxes(): void {
  boxes.clear();
  leftovers.clear();
}

export function subscribeInputBox(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

if (typeof window !== 'undefined') {
  const onAttached = (e: Event) => {
    const { terminalId } = (e as CustomEvent<{ terminalId?: string } | undefined>).detail ?? {};
    if (terminalId) attachInputBox(terminalId);
  };
  window.addEventListener('octo-pty-recovered', onAttached);
  window.addEventListener(PTY_REPLAYED_EVENT, onAttached);
  const stopFollowing = followOtherWindows();
  import.meta.hot?.dispose(stopFollowing);
}
