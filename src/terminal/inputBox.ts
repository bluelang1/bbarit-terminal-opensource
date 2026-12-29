// What may be in the input box of a terminal without having been sent. Two marks:
// - text of the host, or of the app when its Enter did not come (`mayHoldText`). In an agent tab the
//   input gate writes nothing behind it that another person wrote, and no guest's request in any tab. The
//   app's own input waits only behind text that the app knows of (`knownTextOf`).
// - text of a guest whose Enter was refused (`leftover`). Whoever writes next would send it along,
//   so the input gate keeps every automatic writer waiting, clicks too.
// In a Claude tab the app never concludes from keys that the box is empty. Two things end the marks:
// Claude's report of a prompt that is exactly the text known to be in the box (`promptReported`), and the
// host, who sees the box (`confirmInputBoxEmpty`). In a tab that was ever in a window of its own, or in which
// Ctrl+S was ever pressed, only the host does (`onlyButtonEnds`).
// docs/AGENT_INPUT_GATE.md
// Fed by the input gate with what people type (writeHumanInput) and with what it writes itself. This is
// not hasPendingInput of lastCommand.ts: that one guesses a command and forgets it on agent status.
import { isMainWindow } from '../mainWindow';
import { PTY_REPLAYED_EVENT } from './agentPresence';
import { hasEchoCheck, subscribeCommittedCommands } from './lastCommand';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START } from './pasteChunks';
import { addToDigest, digestOf, isDigestOf, startDigest, type DigestRun, type TextDigest } from './textDigest';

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
   * All that was written into the box since it was empty, whoever wrote it: not the text, only a digest
   * of it (textDigest.ts). null: not known, and it stays so until one of the two things above.
   */
  typed: DigestRun | null;
  /**
   * `typed` before each of the last letters, for Backspace. null: not known what it takes away there.
   * Emptied by a paste, which Claude Code may have folded into one piece.
   */
  back: (DigestRun | null)[];
  /** Line breaks in it, or more. */
  breaks: number;
  /**
   * The key that sends was pressed behind this text, and Claude has not reported it yet. Only one: when
   * a second text is sent before that, nothing is known any more. `touched`: something came after the
   * key. `isApps`: the app pressed it. `outside`: `writtenOutside` at that moment.
   */
  sent: { digest: TextDigest; touched: boolean; isApps: boolean; outside: string | null } | null;
  /** It was saved as empty (`isSavedEmpty`) until the text of the app that is being written came. */
  wasEmpty: boolean;
  /** `writtenOutside` when that text came. */
  outside: string | null;
  /**
   * Text was left in the box, which is known even when `typed` is not. `app`: only the app wrote there.
   * Ends with the key that sends, and when nothing is known any more.
   */
  left: 'app' | 'mixed' | null;
  /** What `appTexts` says of this box ends with the key that sends. Not for a text from the line of a shared tab. */
  endsWithEnter: boolean;
}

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

/**
 * Does this window have the terminal, so that the keys of the host come here? A tab can be in a window of
 * its own while the main window writes into it. The one without it does not see the keys, so there no
 * Enter of its own ends a mark: it sets marks, and takes over what the other one says.
 */
let isHere: (terminalId: string) => boolean = () => false;
/** The input gate knows it. */
export function setTerminalIsHere(lookup: ((terminalId: string) => boolean) | null): void { isHere = lookup ?? (() => false); }
export const isTerminalHere = (terminalId: string): boolean => isHere(terminalId);

const emptyText = () => (
  { typed: startDigest(), back: [], breaks: 0, sent: null, wasEmpty: false, outside: null, left: null, endsWithEnter: false }
) satisfies Partial<Box>;
const boxOf = (terminalId: string): Box => {
  let box = boxes.get(terminalId);
  if (!box) {
    box = { mayHoldText: false, inPaste: false, afterBackslash: false, ...emptyText() };
    boxes.set(terminalId, box);
  }
  return box;
};
/** A text as it is compared with what an agent has got. */
export const comparableInput = (text: string) => text.normalize('NFC').replace(/\r\n?/g, '\n').trim();

// `typed` is a picture of the box, and may be a hopeful one: a mark ends by itself only when Claude's report
// is exactly that picture, so a wrong one only means that the mark stays.
/** How many letters Backspace is followed back. */
const MAX_BACK = 2_000;
/** Backspace takes these away together with what is before them: marks, joiners, halves of a letter. */
const PART_OF_LETTER_RE = /[\p{M}\p{Cf}\p{Cs}\u0e33\u0eb3\u1100-\u11ff\ud7b0-\ud7fb\uff9e\uff9f]/u;

/** Something came into the box, or may have. null: what is in there now is not known. `isKey`: one letter, typed. */
const addText = (box: Box, text: string | null, isKey = false) => {
  if (box.sent) box.sent.touched = true;
  isEntered.delete(box);
  const before = box.typed;
  if (text === null || /[\x00-\x09\x0b-\x1f\x7f]/.test(text)) { Object.assign(box, { typed: null, back: [], left: null }); } else if (before && text) {
    box.typed = addToDigest(before, text);
    box.breaks += text.split('\n').length - 1;
    if (!isKey) box.back = [];
    else if (box.back.push(PART_OF_LETTER_RE.test(text) ? null : before) > MAX_BACK) box.back.shift();
  }
};
const takeLetter = (box: Box) => {
  // In an empty box it does nothing.
  const before = box.back.length === 0 && box.typed?.length === 0 ? box.typed : box.back.pop();
  if (!before) { addText(box, null); return; }
  addText(box, '');
  box.typed = before;
};
const setMayHold = (terminalId: string, mayHoldText: boolean) => {
  // Also when it is marked already: another window may have saved since that it is empty.
  if (mayHoldText) saveEmpty(terminalId, false);
  const box = boxOf(terminalId);
  const isNew = box.mayHoldText !== mayHoldText;
  box.mayHoldText = mayHoldText;
  saveKnownText(terminalId);
  if (isNew) notify();
};
const setEmpty = (terminalId: string) => {
  appTexts.clear(terminalId);
  Object.assign(boxOf(terminalId), emptyText());
  save(TEXT_KEY + terminalId, null);
  saveEmpty(terminalId, true);
  couldType.delete(terminalId);
  setMayHold(terminalId, false);
  endLeftover(terminalId);
};

const ESCAPE_RE = /\x1b(?:\[[0-9;?<=>]*[ -/]*[@-~]|O[@-~]|[\s\S])?/y;

/** One key that answers a dialog: a digit, y or n, Enter, Tab, Shift+Tab, Esc, an arrow. Not a longer text. */
const DIALOG_KEY_RE = /^(?:[0-9ynYN\r\t\x1b]|\x1b\[Z|\x1b[[O][A-D])$/;

export interface TypedInput {
  /** What sends in this terminal, when it is not Enter. null: not known. */
  submitKey?: string | null;
  /** A dialog is open and gets the keys: Enter says nothing about the box. */
  blocked?: boolean;
  /** An agent tab: not the key that sends proves that the text went out, but the report of the prompt. */
  needsReport?: boolean;
  /**
   * A tab for an agent that does not report (manualTab.ts): the key that sends counts when the text was on
   * the screen (`subscribeCommittedCommands`). `needsReport` goes first.
   */
  needsEcho?: boolean;
}

/**
 * Boxes in which the key that sends was the last thing, in a tab that `needsEcho`. The echo check of the line
 * (lineWatch.ts) may take a moment after it.
 */
const isEntered = new WeakSet<Box>();
subscribeCommittedCommands((terminalId) => {
  const box = boxes.get(terminalId);
  if (box && isEntered.delete(box)) hostEmptied(terminalId);
});

/**
 * What a person types, in the order it is written. Any key may leave text in the box: an arrow brings
 * back an old prompt, and so may a Ctrl+C that interrupts the agent. None empties it for the app, but
 * the key that sends in a tab without reports.
 */
export function feedInputBox(
  terminalId: string, data: string, { submitKey = '\r', blocked = false, needsReport = false, needsEcho = false }: TypedInput = {},
): void {
  const box = boxOf(terminalId);
  let mayHold = box.mayHoldText;
  let emptied = false;
  if (needsReport) noteStashKey(terminalId, data);
  for (let i = 0; i < data.length;) {
    if (data.startsWith(BRACKETED_PASTE_START, i)) { box.inPaste = true; i += BRACKETED_PASTE_START.length; continue; }
    if (data.startsWith(BRACKETED_PASTE_END, i)) { box.inPaste = false; i += BRACKETED_PASTE_END.length; continue; }
    if (!box.inPaste && submitKey !== null && data.startsWith(submitKey, i) && !box.afterBackslash) {
      if (noteEnterAfterStash(terminalId, blocked)) mayHold = true;
      else if (!blocked && (needsReport || wasPoppedOut(terminalId))) { noteEnter(terminalId); mayHold ||= box.mayHoldText; }
      else if (!blocked && needsEcho && hasEchoCheck()) isEntered.add(box);
      else if (!blocked) { mayHold = false; emptied = true; Object.assign(box, emptyText()); }
      i += submitKey.length;
      // CRLF is one Enter.
      if (submitKey === '\r' && data[i] === '\n') i += 1;
      continue;
    }
    // It adds no text, but it may take some away, and not all.
    if (!box.inPaste && data[i] === '\x15') {
      box.afterBackslash = false;
      if (mayHold || leftovers.has(terminalId)) addText(box, null);
      i += 1;
      continue;
    }
    if (!blocked || !DIALOG_KEY_RE.test(data)) mayHold = true;
    ESCAPE_RE.lastIndex = i;
    const escape = ESCAPE_RE.exec(data);
    const isEnterEscaped = box.afterBackslash;
    // A key that moves the cursor does not take the backslash away.
    if (!escape) box.afterBackslash = data[i] === '\\';
    let key = escape ? escape[0] : data[i];
    i += key.length;
    // CRLF is one line break.
    if (box.inPaste && key === '\r' && data[i] === '\n') i += 1;
    if (/^\x1b?[\r\n]$/.test(key)) key = '\n';
    // What answers a dialog is not in the box, but it did come after the last Enter.
    if (blocked) addText(box, '');
    // Nothing is kept of keys while no agent reports: they may be for a program that asks for a password.
    else if (!needsReport || submitKey === null || (isEnterEscaped && key === '\n')) addText(box, null);
    else if (!box.inPaste && (key === '\x7f' || key === '\b')) takeLetter(box);
    else addText(box, key, !box.inPaste);
    if (!blocked && box.left) box.left = 'mixed';
  }
  if (emptied && !mayHold) setEmpty(terminalId);
  else { if (emptied) { couldType.delete(terminalId); appTexts.clear(terminalId); endLeftover(terminalId); } setMayHold(terminalId, mayHold); }
}

const endAppText = (terminalId: string, box: Box) => {
  if (box.endsWithEnter) appTexts.clear(terminalId);
  box.endsWithEnter = false;
};

/** The key that sends was pressed, by a person or by the app, in a tab that reports its prompts. */
export function noteEnter(terminalId: string, isApps = false): void {
  const box = boxOf(terminalId);
  box.left = null;
  endAppText(terminalId, box);
  // It is pressed again, or behind nothing.
  if (box.typed?.length === 0) { saveKnownText(terminalId); return; }
  const digest = box.sent ? undefined : digestOf(box.typed);
  box.sent = digest ? { digest, touched: false, isApps, outside: writtenOutside(terminalId) } : null;
  box.typed = digest ? startDigest() : null;
  box.back = [];
  box.breaks = 0;
  saveKnownText(terminalId);
}

/**
 * An Enter, of a person or of the app, in a tab in which Ctrl+S was ever pressed (`isStashUsed`; false: it was
 * not). A draft may be back in the box now, so each one sets the mark. `isDialogs`: a dialog got it, as far as
 * the app knows, so what is known to be in the box is still there.
 */
export function noteEnterAfterStash(terminalId: string, isDialogs = false): boolean {
  if (!isStashUsed(terminalId)) return false;
  if (isDialogs) { setMayHold(terminalId, true); return true; }
  endAppText(terminalId, boxOf(terminalId));
  markInputBox(terminalId);
  // What is typed from now on is known to be there, and holds the app's own input as in any other tab. The
  // size of what came back is not known: Clear has to press as often as it can.
  if (isHere(terminalId)) Object.assign(boxOf(terminalId), { ...emptyText(), breaks: MAX_CLEAR_PRESSES });
  return true;
}

export interface ReportedPrompt {
  text: string;
  /** `text` is only its beginning. */
  truncated?: boolean;
  /** The app typed exactly this a moment ago. */
  isApps?: boolean;
}

/**
 * Claude Code has got a prompt in this terminal. When it is exactly the text that was in the box at the
 * last Enter, that text is gone, and the box is empty if nothing came after it. Any other prompt says
 * nothing: Claude Code also starts by itself, and an Enter can take an entry of a menu. In some tabs no
 * prompt does (`onlyButtonEnds`).
 */
export function promptReported(terminalId: string, { text, truncated = false, isApps = false }: ReportedPrompt): void {
  const box = boxes.get(terminalId);
  if (onlyButtonEnds(terminalId)) { if (box) box.sent = null; return; }
  if (!box?.sent) return;
  if (truncated || (isApps && !box.sent.isApps) || !isDigestOf(comparableInput(text), box.sent.digest)) return;
  if (box.sent.touched || box.sent.outside !== writtenOutside(terminalId)) box.sent = null; else setEmpty(terminalId);
}

const MOUSE_REPORT_RE = /\x1b\[(?:<(\d+);\d+;\d+M|M([\s\S])[\s\S]{2})/g;

/**
 * What the terminal tells the program about the mouse. A press puts the cursor where the mouse is, so the
 * text is not known any more. It adds none, so it sets no mark.
 */
export function noteMouseReport(terminalId: string, data: string): void {
  const isPress = [...data.matchAll(MOUSE_REPORT_RE)].some(([, sgr, old]) => {
    const button = sgr === undefined ? old.charCodeAt(0) - 32 : Number(sgr);
    // 32: moved, 64: wheel, and 3 is the release in the old way.
    return (button & 96) === 0 && (button & 3) !== 3;
  });
  if (!isPress) return;
  const box = boxOf(terminalId);
  // In an empty box there is nowhere else to go.
  addText(box, box.typed?.length === 0 ? '' : null);
  saveKnownText(terminalId);
}

export const inputBoxMayHoldText = (terminalId: string): boolean => boxes.get(terminalId)?.mayHoldText ?? false;

/**
 * Text that is there as far as the app knows, not only may be: null when there is none, or when the mark
 * is set and nothing is known. `app`: nobody else wrote there.
 */
export function knownTextOf(terminalId: string): 'app' | 'mixed' | null {
  const box = boxes.get(terminalId);
  if (!box?.mayHoldText) return null;
  return box.left ?? (box.typed && box.typed.length > 0 ? 'mixed' : null);
}

/**
 * Something else than typing may have put text there, or changed it, an Enter for example. So it forgets what
 * is known of the text, also in a box that is marked already.
 */
export function markInputBox(terminalId: string): void {
  addText(boxOf(terminalId), null);
  setMayHold(terminalId, true);
}

/** All that is known of the text in a box. */
export type BoxContent = Pick<Box, 'typed' | 'back' | 'breaks' | 'sent' | 'left'>;
export function boxContentOf(terminalId: string): BoxContent {
  const { typed, back, breaks, sent, left } = boxOf(terminalId);
  return { typed, back, breaks, sent, left };
}
/**
 * The host said that the box is empty, for something that did not come: `before` is in there after all. When the
 * box is marked again, more has come behind it. That keeps its mark, but text of the app is not alone there then.
 */
export function putBackBoxContent(terminalId: string, before: BoxContent): void {
  const box = boxOf(terminalId);
  if (box.mayHoldText) {
    const wasMixed = before.left === 'mixed' || (!before.left && !!before.typed?.length);
    if (box.left === 'app' && wasMixed) box.left = 'mixed';
    return;
  }
  isEntered.delete(box);
  Object.assign(box, before);
  setMayHold(terminalId, true);
}

/**
 * Text that the app is writing now, or whose Enter it owes. `guest`: what is saved about the guest who wrote it
 * (`guestTextComes`).
 */
const inFlight = new Map<string, { text: string; guest: string | null }>();
/** The app writes this text now, until `automaticWriteOver`. */
export function automaticWriteComes(terminalId: string, text: string): void {
  inFlight.set(terminalId, { text, guest: leftovers.has(terminalId) ? null : saved(leftoverKey(terminalId)) });
  automaticTextComes(terminalId, text);
}
/** It was sent, or it stays: what is known of the box says so by now. */
export function automaticWriteOver(terminalId: string): void { inFlight.delete(terminalId); }

/**
 * The host, here or in another window, says that the box is empty. That is about what he sees, not about the
 * text that the app is writing just then: it comes into the empty box, and is there after a restart.
 */
function hostEmptied(terminalId: string): void {
  setEmpty(terminalId);
  const write = inFlight.get(terminalId);
  if (!write) return;
  if (write.guest !== null) save(leftoverKey(terminalId), write.guest);
  automaticTextComes(terminalId, write.text);
}
/** The host, who sees the box, says that it is empty. */
export const confirmInputBoxEmpty = hostEmptied;

/** Automatic input comes into the box. */
export function automaticTextComes(terminalId: string, text: string): void {
  const box = boxOf(terminalId);
  // Whose text it is when it stays (`automaticTextStays`) depends on what was known before.
  const isMixed = knownTextOf(terminalId) === 'mixed';
  addText(box, text.replace(/\r\n?/g, '\n'));
  // After it, because a control character in the text makes the picture unknown, but not whose the draft is.
  // A mere key adds nothing, and may have changed the draft.
  if (isMixed && /[^\x00-\x09\x0b-\x1f\x7f]/.test(text.replace(new RegExp(ESCAPE_RE.source, 'g'), ''))) box.left = 'mixed';
  // If the app goes away before the Enter, the text is still there after the restart.
  if (isSavedEmpty(terminalId)) { Object.assign(box, { wasEmpty: true, outside: writtenOutside(terminalId) }); saveEmpty(terminalId, false); }
  if (!isHere(terminalId)) save(OUTSIDE_KEY + terminalId, Math.random().toString(36).slice(2));
  saveKnownText(terminalId);
}

/**
 * It was sent, or went away with the box. If there was a mark before, that stays. `isSent` false: it was
 * written without an Enter, as asked for, and that is not held against anybody until a restart.
 */
export function automaticTextGone(terminalId: string, isSent = true): void {
  const box = boxOf(terminalId);
  if (box.mayHoldText || leftovers.has(terminalId)) return;
  const { wasEmpty, outside } = box;
  Object.assign(box, emptyText());
  if (!wasEmpty || !isSent || !isHere(terminalId)) return;
  // Another window has written there meanwhile.
  if (outside !== writtenOutside(terminalId) || isTextSaved(terminalId)) markInputBox(terminalId);
  else saveEmpty(terminalId, true);
}

/**
 * It is still there, and nobody will press its Enter. `isKnown` false: it only may be. In a box of which
 * nothing was known it counts as the app's: its own Enter may follow. The mark still holds a guest.
 */
export function automaticTextStays(terminalId: string, isKnown = true): void {
  const box = boxOf(terminalId);
  if (isKnown) box.left ??= 'app';
  if (isKnown && box.left === 'app' && !appTexts.has(terminalId)) { appTexts.set(terminalId); box.endsWithEnter = true; }
  setMayHold(terminalId, true);
}

/** The same for a text of the host from the line of a shared tab. */
export function lineTextStays(terminalId: string): void {
  automaticTextStays(terminalId);
  appTexts.set(terminalId);
  boxOf(terminalId).endsWithEnter = false;
}
/** Text that the app has written is in the box for sure, so nobody can say that it is empty by sending something else. */
export const holdsAppText = (terminalId: string): boolean => inputBoxMayHoldText(terminalId) && appTexts.has(terminalId);

/**
 * Bytes of the app that send nothing, in an agent tab. Its keys count like those of the host: an Esc or a
 * Ctrl+C that interrupts the agent may bring the prompt back.
 */
export function automaticBytesStay(terminalId: string, bytes: string, { blocked, isKeys }: { blocked: boolean; isKeys: boolean }): void {
  if (blocked) { if (!DIALOG_KEY_RE.test(bytes)) automaticTextStays(terminalId, false); return; }
  // Ctrl+U adds nothing.
  if (/^\x15+$/.test(bytes)) automaticTextGone(terminalId, false);
  else automaticTextStays(terminalId, !isKeys && !/[\x03\x15\x1b]$/.test(bytes));
}

/**
 * How often one click on Clear presses Ctrl+U: more often than the text has rows, and as often as it ever
 * does when the text or the width is not known. That helps the host, and proves nothing.
 */
export function clearPresses(terminalId: string, columns: number | undefined): number {
  const { typed, breaks } = boxOf(terminalId);
  if (!typed || !columns) return MAX_CLEAR_PRESSES;
  // As if each letter was a wide one.
  return Math.min(MAX_CLEAR_PRESSES, Math.ceil((2 * typed.length) / cellsPerRow(columns)) + 2 * breaks + SPARE_PRESSES);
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

/**
 * Terminals whose box had no mark. Removed before anything is written there, so after a restart it says
 * that the box is empty; when it is not there, nobody knows.
 */
const EMPTY_KEY = 'octo-input-box-empty:';
function saveEmpty(terminalId: string, isEmpty: boolean): void { save(EMPTY_KEY + terminalId, isEmpty ? '1' : null); }
const isSavedEmpty = (terminalId: string) => saved(EMPTY_KEY + terminalId) !== null;

/** Terminals with text in the box that is known to be there (`knownTextOf`). Only that, not the text. */
const TEXT_KEY = 'octo-input-box-text:';
const isTextSaved = (terminalId: string) => saved(TEXT_KEY + terminalId) !== null;
/**
 * After each change here. It writes only when it differs: every write is news for the other windows. A
 * window without a mark has nothing to say: the text may be one that is typed in another one just now.
 */
function saveKnownText(terminalId: string): void {
  if (!inputBoxMayHoldText(terminalId)) return;
  const isKnown = knownTextOf(terminalId) !== null;
  if (isKnown !== isTextSaved(terminalId)) save(TEXT_KEY + terminalId, isKnown ? '1' : null);
}

/**
 * Changes with each text that is written by a window without the terminal. Read again when a report comes,
 * because the news of it may come later: that text may be in the box behind the one that was reported.
 */
const OUTSIDE_KEY = 'octo-input-box-outside:';
const writtenOutside = (terminalId: string) => saved(OUTSIDE_KEY + terminalId);

/**
 * Something that once happened in a tab, for all windows and after a restart, until the tab is closed or gets
 * a new shell. In memory, too, for when nothing can be saved.
 */
function tabFlag(start: string) {
  const inMemory = new Set<string>();
  return {
    start,
    has: (terminalId: string): boolean => inMemory.has(terminalId) || saved(start + terminalId) !== null,
    set: (terminalId: string) => { inMemory.add(terminalId); if (saved(start + terminalId) === null) save(start + terminalId, '1'); },
    clear: (terminalId: string) => { inMemory.delete(terminalId); save(start + terminalId, null); },
    /** From now on only what is saved counts. */
    forget: (terminalId: string) => { inMemory.delete(terminalId); },
    reset: () => { inMemory.clear(); },
  };
}

/**
 * Boxes with a text that the app has typed for the host, and that got no Enter: from the line of a shared tab, or
 * alone in the box. Until the box is empty (or `endsWithEnter`), whatever was typed behind it: `left` says less then.
 */
const appTexts = tabFlag('octo-input-box-app-text:');

/**
 * Tabs that were in a window of their own, now or once. While a tab moves, neither window sees all that is
 * typed, so nothing that a window can see proves that the box is empty.
 */
const poppedOut = tabFlag('octo-input-box-popped-out:');
export const wasPoppedOut = poppedOut.has;

/**
 * Agent tabs in which Ctrl+S was ever pressed. Claude Code (2.1.358) puts the draft away with it, and back
 * into the box after a later prompt or with another Ctrl+S. The app does not follow where the draft is: every
 * Enter sets the mark there (`noteEnterAfterStash`). It sees the default key only, not another one that
 * somebody has set for this in Claude Code.
 */
const stashUsed = tabFlag('octo-input-box-stash-used:');
export const isStashUsed = stashUsed.has;

/** Input that goes into an agent tab, of a person or of the app, whatever is in the box or known of it. */
export function noteStashKey(terminalId: string, data: string): void {
  if (!data.includes('\x13') || isStashUsed(terminalId)) return;
  stashUsed.set(terminalId);
  notify();
}

/** Tabs in which only the host's button ends the marks, and no report. */
export const onlyButtonEnds = (terminalId: string): boolean => wasPoppedOut(terminalId) || isStashUsed(terminalId);

/** Terminals that this window has given away, until it has attached them again. */
const away = new Set<string>();
/** Another window has the terminal, or this one has it back and does not know yet what runs there. */
export const isTerminalElsewhere = (terminalId: string): boolean => !isHere(terminalId) || away.has(terminalId);

/** Before this window gives the terminal to one of its own, and when that one has attached it. */
export function notePoppedOut(terminalId: string): void {
  poppedOut.set(terminalId);
  away.add(terminalId);
  const box = boxes.get(terminalId);
  if (box) box.sent = null;
  notify();
}

/**
 * Takes over what is saved about a box in which something was typed that this window did not see. That
 * decides, not the news about it, which may be older than what was written since. `isNews`: another window
 * wrote there, and all that the host types comes here. So the picture goes on with the keys. It lacks the
 * text of the other window, and as long as that is in the box no report is equal to it.
 */
function takeOverSaved(terminalId: string, isNews = false): void {
  const isText = isTextSaved(terminalId);
  if (isSavedEmpty(terminalId) && !isText && saved(leftoverKey(terminalId)) === null) { hostEmptied(terminalId); return; }
  const box = boxOf(terminalId);
  if (isNews && isHere(terminalId) && box.typed) {
    if (box.sent) box.sent.touched = true;
    // What was typed here before went out with the Enter of the other window, or nobody knows. Its size
    // is not known: Clear has to press as often as it can.
    if (!isText) Object.assign(box, { typed: startDigest(), back: [], left: null });
    box.breaks = MAX_CLEAR_PRESSES;
  } else addText(box, null);
  if (isText) box.left = 'mixed';
  setMayHold(terminalId, true);
}

/** Attached again, after a restart of the app or from another window: nobody here saw what was typed. */
export function attachInputBox(terminalId: string): void {
  if (!isMainWindow()) notePoppedOut(terminalId);
  away.delete(terminalId);
  boxOf(terminalId).sent = null;
  takeOverSaved(terminalId);
  if (!inputBoxMayHoldText(terminalId)) return;
  const isUnknown = couldType.delete(terminalId) && isMainWindow();
  if (leftovers.has(terminalId)) return;
  const leftover = savedLeftover(terminalId);
  if (leftover) { leftovers.set(terminalId, leftover); notify(); } else if (isUnknown) markLeftover(terminalId, '', Date.now());
}

/**
 * A tab can be shown in a window of its own, and the host types and clears the box there: the marks end in
 * every window, and one set there counts here. Returns what stops it.
 */
export function followOtherWindows(): () => void {
  const onStorage = ({ key, newValue }: StorageEvent) => {
    const ofBox = [EMPTY_KEY, TEXT_KEY].find((start) => key?.startsWith(start));
    if (key && ofBox) {
      const terminalId = key.slice(ofBox.length);
      // Known here and there: this window may know more of it.
      if (!isTextSaved(terminalId) || !knownTextOf(terminalId)) takeOverSaved(terminalId, true);
      return;
    }
    // Ctrl+S was pressed in the other window, or the tab has a new shell there: what is saved counts.
    if (key?.startsWith(stashUsed.start)) { stashUsed.forget(key.slice(stashUsed.start.length)); notify(); }
    if (!key?.startsWith(LEFTOVER_KEY)) return;
    const terminalId = key.slice(LEFTOVER_KEY.length);
    // The news may be older than what this window has written since: what is saved now decides.
    const leftover = savedLeftover(terminalId);
    if (newValue === null) {
      if (!leftover && leftovers.delete(terminalId)) notify();
    } else if (leftover) {
      addText(boxOf(terminalId), null);
      leftovers.set(terminalId, leftover);
      notify();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => { window.removeEventListener('storage', onStorage); };
}

/** The terminal was closed, or a new shell has its id (`isNewShell`): then the box is known to be empty. */
export function dropInputBox(terminalId: string, isNewShell = false): void {
  setEmpty(terminalId);
  inFlight.delete(terminalId);
  boxes.delete(terminalId);
  save(OUTSIDE_KEY + terminalId, null);
  stashUsed.clear(terminalId);
  away.delete(terminalId);
  // A new shell in the window of its own: the tab has still to come back from there.
  if (!isNewShell || isMainWindow()) poppedOut.clear(terminalId);
  if (!isNewShell) saveEmpty(terminalId, false);
}

/** For tests: all that is kept in memory about a box. */
export const inputBoxForTests = (terminalId: string): Readonly<Box> => boxOf(terminalId);

/** For tests. What is saved stays. */
export function resetInputBoxes(): void {
  boxes.clear();
  leftovers.clear();
  appTexts.reset();
  inFlight.clear();
  poppedOut.reset();
  stashUsed.reset();
  away.clear();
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
