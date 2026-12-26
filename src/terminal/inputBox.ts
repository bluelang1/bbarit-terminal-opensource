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
import { addToDigest, digestOf, endsWithDigest, startDigest, type DigestRun, type TextDigest } from './textDigest';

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
  /**
   * `cells` and `breaks` are at least all that is in the box, whoever wrote it, and the cursor is
   * behind it: Ctrl+U takes only what is before the cursor.
   */
  isSizeKnown: boolean;
  cells: number;
  breaks: number;
  /** Ctrl+U presses that were not enough yet (`planClear`). */
  pressed: number;
  /** Presses of the key that sends, in a tab that reports its prompts, which no report has answered. */
  enters: Enter[];
  /**
   * What the host typed last and stands at the end of the box, for the comparison with a report: not the
   * text, only a digest of it (textDigest.ts). null: the cursor may be elsewhere, or no agent reports.
   */
  typed: DigestRun | null;
  /** The same for the text that the app wrote last, when nobody typed after it. */
  appTyped: TextDigest | undefined;
}

/**
 * Claude Code reports each prompt it gets, in the order they were sent. That is the only proof that
 * the text went out: Enter can also take an entry of a menu, answer a dialog that nobody knows of, or
 * send nothing. A report may come much later, because prompts wait while Claude works. And not each
 * one was typed here: Claude Code also starts by itself, for example when a background task is done.
 */
interface Enter {
  at: number;
  /** What the prompt ends with when it is the one of this Enter. Absent: not known. */
  digest: TextDigest | undefined;
  /** The app pressed it. */
  isApps: boolean;
  /** Something was written into the box after it, so its report does not say that the box is empty. */
  textAfter: boolean;
  /** Claude was free and had nothing in line: the report comes at once, or never. */
  isSoon: boolean;
  /** Stands for any number of them, which nobody has counted. No report answers it. */
  isMany?: true;
}
/** How long a report may take after an Enter, while Claude is free. */
export const REPORT_WAIT_MS = 2_000;
const MAX_ENTERS = 30;

// ── Ctrl+U. Measured in Claude Code 2.1.358, and in no other agent: one press removes what is before
// the cursor in its screen row, and in an empty row the line break before it. It does not empty the
// box. 639 characters in 6 rows took 6 presses, 3 lines took 5, and more presses did no harm.
/** Rows more than the text can have, for what the agent draws differently than counted here. */
const SPARE_PRESSES = 8;
/** At most this many for one click: 4,000 wide letters in 80 columns are 231. They take 5 seconds. */
export const MAX_CLEAR_PRESSES = 240;
/** Keys that come in one burst can be read as a paste. This is longer than one frame of a TUI. */
export const CLEAR_PRESS_GAP_MS = 20;
/**
 * What a row holds at least. Less than half of the terminal: beside the prompt and the edges, a row
 * ends before a word that does not fit.
 */
const cellsPerRow = (columns: number): number => Math.max(1, Math.floor((columns - 8) / 2));

const boxes = new Map<string, Box>();
const leftovers = new Map<string, Leftover>();
const listeners = new Set<() => void>();
const notify = () => { listeners.forEach((fn) => fn()); };

const boxOf = (terminalId: string): Box => {
  let box = boxes.get(terminalId);
  if (!box) {
    box = {
      mayHoldText: false, inPaste: false, afterBackslash: false, isSizeKnown: true, cells: 0, breaks: 0, pressed: 0, enters: [],
      typed: startDigest(), appTyped: undefined,
    };
    boxes.set(terminalId, box);
  }
  return box;
};
const setEmptySize = (box: Box) => {
  Object.assign(box, { isSizeKnown: true, cells: 0, breaks: 0, pressed: 0, typed: startDigest() } satisfies Partial<Box>);
};
/** A text as it is compared with what an agent has got. */
export const comparableInput = (text: string) => text.normalize('NFC').replace(/\r\n?/g, '\n').trim();
/** `typed` after one more key. A paste may be reported in another form, and so may be what was corrected. */
const typedAfter = ({ typed, inPaste }: Box, key: string): DigestRun | null => {
  if (typed === null) return null;
  if (inPaste || /^(?:\x1b?[\r\n]|\x7f|\x08)$/.test(key)) return startDigest();
  return /^[^\x00-\x1f\x7f]$/.test(key) ? addToDigest(typed, key) : null;
};
const noteTextAfter = (box: Box) => { box.enters.forEach((enter) => { enter.textAfter = true; }); };
/** Those that sent nothing. `isFree`: Claude is free now, so nothing waits there to be reported. */
const dropUnanswered = (box: Box, isFree: boolean) => {
  box.enters = box.enters.filter(({ at, isSoon }) => Date.now() - at < REPORT_WAIT_MS || !(isSoon || isFree));
};
/** A letter that is not ASCII counts as a wide one, and a control character as a tab. */
const addToSize = (box: Box, text: string) => {
  for (const char of text) {
    if (char === '\r' || char === '\n') box.breaks += 1;
    else box.cells += char < ' ' ? 8 : char > '~' ? 2 : 1;
  }
};
const setMayHold = (terminalId: string, mayHoldText: boolean) => {
  const box = boxOf(terminalId);
  if (box.mayHoldText === mayHoldText) return;
  box.mayHoldText = mayHoldText;
  notify();
};

const ESCAPE_RE = /\x1b(?:\[[0-9;?<=>]*[ -/]*[@-~]|O[@-~]|[\s\S])?/y;

export interface TypedInput {
  /** What sends in this terminal, when it is not Enter. null: not known. */
  submitKey?: string | null;
  /** A dialog is open and gets the keys: none of them says anything about the box. */
  blocked?: boolean;
  /** A Claude tab: not the key that sends proves that the text went out, but the report of the prompt. */
  needsReport?: boolean;
  /** Claude reports that it is not at work and asks nothing. */
  isFree?: boolean;
}

/** All the ways an Enter is written, one of which may send when the key for that is not known. */
const ANY_ENTER_RE = /^(?:\x1b?[\r\n]|\x1b\[13(?:;\d+)?u)$/;
/** Enter with a modifier: Claude Code may have more than one key that sends. */
const OTHER_ENTER_RE = /^\x1b\[13(?:;\d+)?u$/;

/**
 * What a person types, in the order it is written. Any key may leave text in the box (an arrow brings
 * back an old prompt, and so may a Ctrl+C that interrupts the agent). None is known to empty it but
 * the key that sends, and in a Claude tab not even that one (`promptReported`). Ctrl+C can interrupt
 * the agent instead, and Ctrl+U takes one row and leaves shell mode on.
 */
export function feedInputBox(terminalId: string, data: string, { submitKey = '\r', blocked = false, needsReport = false, isFree = false }: TypedInput = {}): void {
  const box = boxOf(terminalId);
  dropUnanswered(box, isFree);
  let mayHold = box.mayHoldText;
  let emptied = false;
  for (let i = 0; i < data.length;) {
    if (data.startsWith(BRACKETED_PASTE_START, i)) { box.inPaste = true; i += BRACKETED_PASTE_START.length; continue; }
    if (data.startsWith(BRACKETED_PASTE_END, i)) { box.inPaste = false; i += BRACKETED_PASTE_END.length; continue; }
    if (!box.inPaste && submitKey !== null && data.startsWith(submitKey, i) && !box.afterBackslash) {
      if (!blocked && needsReport) noteEnter(terminalId, isFree);
      else if (!blocked) { mayHold = false; emptied = true; setEmptySize(box); }
      i += submitKey.length;
      // CRLF is one Enter.
      if (submitKey === '\r' && data[i] === '\n') i += 1;
      continue;
    }
    // It takes text away and adds none.
    if (!box.inPaste && data[i] === '\x15') { box.afterBackslash = false; i += 1; continue; }
    mayHold = true;
    noteTextAfter(box);
    ESCAPE_RE.lastIndex = i;
    const escape = ESCAPE_RE.exec(data);
    const isEnterEscaped = box.afterBackslash;
    // A key that moves the cursor does not take the backslash away.
    if (!escape) box.afterBackslash = data[i] === '\\';
    const key = escape ? escape[0] : data[i];
    if (box.inPaste || /^(?:[^\x00-\x1f\x7f]|\x1b?[\r\n])$/.test(key)) addToSize(box, key.replace(/^\x1b(?=[\r\n])/, ''));
    // It may have brought back an old prompt, or moved the cursor (Esc does in vim mode).
    else if (key !== '\x7f' && key !== '\b') box.isSizeKnown = false;
    const maySend = (submitKey === null ? ANY_ENTER_RE : OTHER_ENTER_RE).test(key);
    if (needsReport && maySend && !blocked && !box.inPaste && !isEnterEscaped) noteEnter(terminalId, isFree);
    // What answers a dialog is not in the box. And while no agent reports, another program may get the
    // keys, for example one that asks for a password: nothing is kept of those.
    else if (needsReport && !blocked) box.typed = submitKey === null ? null : typedAfter(box, key);
    box.appTyped = undefined;
    i += key.length;
  }
  setMayHold(terminalId, mayHold);
  if (emptied) { couldType.delete(terminalId); endLeftover(terminalId); }
}

/** The key that sends was pressed, by a person or by the app, in a tab that reports its prompts. */
export function noteEnter(terminalId: string, isFree: boolean, isApps = false): void {
  const box = boxOf(terminalId);
  dropUnanswered(box, isFree);
  // It may have put the entry of a menu into the text.
  box.isSizeKnown = false;
  const enter: Enter = {
    at: Date.now(), digest: isApps ? box.appTyped : digestOf(box.typed), isApps, textAfter: false, isSoon: isFree && box.enters.length === 0,
  };
  box.typed = startDigest();
  // At once, not with the next key: nothing is kept longer than it is needed.
  if (enter.isSoon) setTimeout(() => { box.enters = box.enters.filter((other) => other !== enter); }, REPORT_WAIT_MS);
  if (box.enters.length < MAX_ENTERS) box.enters.push(enter); else box.enters = [{ ...enter, isSoon: false, isMany: true }];
}

export interface ReportedPrompt {
  text: string;
  /** `text` is only its beginning. */
  truncated?: boolean;
  /** The app typed exactly this a moment ago. */
  isApps?: boolean;
}

/**
 * Claude Code has got a prompt in this terminal. It is the one of the oldest Enter that is not
 * answered and that it can be about: it ends with what was typed before that Enter, as far as that is
 * known. When nothing was written after that Enter, the box is empty.
 */
export function promptReported(terminalId: string, { text, truncated = false, isApps = false }: ReportedPrompt): void {
  const box = boxes.get(terminalId);
  if (!box) return;
  dropUnanswered(box, false);
  const reported = comparableInput(text);
  const index = box.enters.findIndex((e) => e.isMany
    || ((e.isApps || !isApps) && (truncated || e.digest === undefined || endsWithDigest(reported, e.digest))));
  if (index < 0 || box.enters[index].isMany) return;
  // They come in the order they were sent, so no report comes any more for those before it.
  const [enter] = box.enters.splice(0, index + 1).slice(-1);
  if (enter.textAfter) return;
  // Those after it had nothing to send.
  box.enters = [];
  setEmptySize(box);
  couldType.delete(terminalId);
  setMayHold(terminalId, false);
  endLeftover(terminalId);
}

const MOUSE_REPORT_RE = /\x1b\[(?:<(\d+);\d+;\d+M|M([\s\S])[\s\S]{2})/g;

/** What the terminal tells the program about the mouse. A press puts the cursor where the mouse is. */
export function noteMouseReport(terminalId: string, data: string): void {
  const isPress = [...data.matchAll(MOUSE_REPORT_RE)].some(([, sgr, old]) => {
    const button = sgr === undefined ? old.charCodeAt(0) - 32 : Number(sgr);
    // 32: moved, 64: wheel, and 3 is the release in the old way.
    return (button & 96) === 0 && (button & 3) !== 3;
  });
  const box = boxOf(terminalId);
  // In an empty box there is nowhere else to go.
  if (isPress && (box.mayHoldText || box.cells > 0 || box.breaks > 0)) box.isSizeKnown = false;
}

export const inputBoxMayHoldText = (terminalId: string): boolean => boxes.get(terminalId)?.mayHoldText ?? false;

/** Something else than typing may have put text of the host there. */
export function markInputBox(terminalId: string): void {
  const box = boxOf(terminalId);
  box.isSizeKnown = false;
  box.typed = startDigest();
  setMayHold(terminalId, true);
}

/** The host says that nothing of theirs is in the box. */
export function confirmInputBoxEmpty(terminalId: string): void {
  const box = boxOf(terminalId);
  if (leftovers.has(terminalId)) box.isSizeKnown = false; else setEmptySize(box);
  // Their reports may still come, and are counted, but what was typed is of no more use.
  box.enters.forEach((enter) => { enter.digest = undefined; });
  box.typed = startDigest();
  setMayHold(terminalId, false);
}

/** Automatic input comes into the box. That makes it nobody's text, but it takes its rows. */
export function automaticTextComes(terminalId: string, text: string): void {
  if (text === '\x15') return;
  const box = boxOf(terminalId);
  noteTextAfter(box);
  const comparable = comparableInput(text);
  box.appTyped = /[\x00-\x08\x0b-\x1f\x7f]/.test(comparable) ? undefined : digestOf(addToDigest(startDigest(), comparable));
  if (box.typed !== null) box.typed = startDigest();
  if (/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/.test(text)) box.isSizeKnown = false; else addToSize(box, text);
}

/** What automatic input put there was sent, or went away with the box. */
export function automaticTextGone(terminalId: string): void {
  const box = boxOf(terminalId);
  if (!box.mayHoldText) setEmptySize(box);
}

/**
 * How often Ctrl+U has to be pressed now to empty the box, and whether it is surely empty after that.
 * It is not when the text may have more rows than one click takes (the next click takes the rest), nor
 * when the text, the width or the place of the cursor is not known: then it is pressed as often as it
 * ever is, which helps, and the host says whether the box is empty.
 */
export function planClear(terminalId: string, columns: number | undefined): { presses: number; empties: boolean } {
  const box = boxOf(terminalId);
  if (!box.isSizeKnown || !columns) return { presses: MAX_CLEAR_PRESSES, empties: false };
  const needed = Math.ceil(box.cells / cellsPerRow(columns)) + 2 * box.breaks + SPARE_PRESSES - box.pressed;
  return { presses: Math.min(MAX_CLEAR_PRESSES, Math.max(SPARE_PRESSES, needed)), empties: needed <= MAX_CLEAR_PRESSES };
}

/** All presses of `planClear` were written, and it did not promise an empty box. */
export function notePresses(terminalId: string, presses: number): void { boxOf(terminalId).pressed += presses; }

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
  boxOf(terminalId).enters = [{ at: Date.now(), digest: undefined, isApps: false, textAfter: true, isSoon: false, isMany: true }];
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
      boxOf(terminalId).isSizeKnown = false;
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

/** For tests: all that is kept in memory about a box. */
export const inputBoxForTests = (terminalId: string): Readonly<Box> => boxOf(terminalId);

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
