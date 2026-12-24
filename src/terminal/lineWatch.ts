// Watches each terminal's input line from its first key to Enter and answers one question for
// everything that keeps or forwards it: did the terminal show this text (echoCheck.ts)?
//
// Before the first key is written, the line under the cursor and the screen are noted. A submitted
// line is compared with that note at Enter and, when its echo may still be on its way, a few times
// after. The next line's first key takes a last look and ends the wait, so a later command can
// never vouch for an earlier secret. No note, no proof: the line is dropped.

import type { Terminal } from 'xterm';
import { cursorLine, markLine, screenRows, type LineMark } from './bufferLine';
import { asksForSecret, EDGE, lineGrowth, partlyShown, shownAtCursor, shownOnLine, shownOnScreen, type LineStart } from './echoCheck';

/** When to look again, counted from Enter: a shell echoes at once, a busy agent draws late. */
export const ECHO_CHECKS_MS = [400, 1500, 4000];

interface Note {
  term: Terminal;
  rows: string[] | null;
  line: (LineStart & { mark: LineMark }) | null;
}

interface Watch { note: Note | null; waits: Set<{ finish: () => void; cancel: () => void }>; marks: Set<LineMark> }

const watches = new Map<string, Watch>();

export interface SubmittedLine {
  text: string;
  /** Where the cursor stands in `text` after edits; default its end. */
  cursor?: number;
  /** Text and Enter came in one write: nothing of it can be on screen yet. */
  oneWrite?: boolean;
  /** The paste this text begins has more lines. */
  multiline?: boolean;
  /** An agent TUI may own the screen: its input box counts too. */
  agent: boolean;
}

const watchOf = (id: string): Watch => {
  let w = watches.get(id);
  if (!w) { w = { note: null, waits: new Set(), marks: new Set() }; watches.set(id, w); }
  return w;
};

function noteLine(w: Watch, term: Terminal, typed: string): Note['line'] {
  const cur = cursorLine(term);
  const mark = cur && markLine(term, cur.start);
  if (!cur || !mark) return null;
  w.marks.add(mark);
  return { before: cur.before, after: cur.after, typed, mark };
}

/** Marks are kept while a wait may read them. */
const dropMarks = (w: Watch) => {
  if (w.waits.size > 0) return;
  for (const m of w.marks) if (m !== w.note?.line?.mark) { m.dispose(); w.marks.delete(m); }
};

const flat = (s: string) => s.replace(/\s+/g, '');

/**
 * Call before each input is written. `typed`: what has been typed so far and is not submitted;
 * null when that is unknown or the cursor is inside it. True when a program took what was typed (`q`
 * in a pager, `y` at a question) and a prompt without it stands there now: this input starts a new
 * line. Only in a `shell`; an agent moves the cursor as it likes.
 */
export function beforeInput(id: string, term: Terminal | null | undefined, typed: string | null, shell: boolean): boolean {
  const w = watchOf(id);
  if (!w.note) {
    for (const wait of [...w.waits]) wait.finish();
    if (!term) return false;
    // An agent tab's text can hold earlier lines.
    const last = typed?.slice(typed.lastIndexOf('\n') + 1);
    w.note = { term, rows: screenRows(term), line: last == null ? null : noteLine(w, term, last) };
    return false;
  }
  // The prompt was drawn, or redrawn, after the first key: note the line again as it is now, with
  // what was typed by then. Only what is typed from here on can prove the echo.
  const { line } = w.note;
  const from = line?.mark.row();
  const cur = cursorLine(term, from);
  if (!term || !cur || !typed || typed.includes('\n')) return false;
  if (line && from === cur.start) {
    // A line noted while still empty says nothing by itself: a prompt may have been drawn on it.
    const was = flat(line.before);
    if (was ? flat(cur.before).startsWith(was) : flat(typed).startsWith(flat(cur.before))) return false;
  }
  const taken = shell && flat(cur.before) !== '' && !flat(cur.before).endsWith(flat(typed));
  if (taken) w.note.rows = screenRows(term);
  w.note.line = noteLine(w, term, taken ? '' : typed);
  dropMarks(w);
  return taken;
}

/** The line was submitted or thrown away: the next key starts a new one. */
export function endLine(id: string): void {
  const w = watches.get(id);
  if (!w) return;
  w.note = null;
  dropMarks(w);
}

/** The tab closed, or its input was cleared: forget the line and stop waiting for echoes. */
export function dropLineWatch(id: string): void {
  const w = watches.get(id);
  if (!w) return;
  watches.delete(id);
  for (const wait of [...w.waits]) wait.cancel();
  w.note = null;
  dropMarks(w);
}

/**
 * Calls `keep` with the first of the `lines` that the terminal shows, now or a moment later; never
 * when none shows up. Call it before the Enter is written, while the line is still open.
 */
export function whenShown(id: string, lines: SubmittedLine[], keep: (text: string) => void): void {
  const w = watches.get(id);
  const note = w?.note;
  if (!w || !note) return;
  const { term, rows, line } = note;
  const prompt = line && line.typed && line.before.trimEnd().endsWith(line.typed.trimEnd())
    ? line.before.trimEnd().slice(0, -line.typed.trimEnd().length)
    : line?.before ?? '';
  if (asksForSecret(prompt)) return;

  const atCursor = () => {
    const from = line?.mark.row();
    const cur = from == null ? null : cursorLine(term, from);
    return cur?.start === from ? cur : null;
  };
  const looks = lines.filter((l) => l.text.trim()).map(({ text, cursor, oneWrite, multiline, agent }) => {
    const onLine = () => {
      if (!line) return false;
      const cur = atCursor();
      if (cur && shownAtCursor(line, cur, text, cursor)) return true;
      const whole = line.mark.text();
      return whole != null && shownOnLine(line, whole, text);
    };
    // Keys that were sent before Enter are on the line by now, at least the first of them. When
    // none is, nothing the line shows later can be their echo.
    const cur = atCursor();
    const lineCounts = oneWrite || onLine() || (!!line && !!cur && partlyShown(line, cur, text));
    if (!lineCounts && !agent) return null;
    return () => ((lineCounts && onLine()) || (agent && shownOnScreen(rows, screenRows(term), text, multiline)) ? text : '');
  }).filter((look) => look !== null);
  const look = () => { for (const l of looks) { const text = l(); if (text) return text; } return ''; };

  const now = look();
  if (now) { keep(now); return; }
  if (looks.length === 0) return;

  let timer: ReturnType<typeof setTimeout>;
  const cancel = () => { clearTimeout(timer); w.waits.delete(wait); dropMarks(w); };
  const finish = () => {
    const text = look();
    cancel();
    if (text) keep(text);
  };
  const wait = { finish, cancel };
  const again = (n: number) => {
    timer = setTimeout(() => {
      if (n + 1 >= ECHO_CHECKS_MS.length || look()) finish();
      else again(n + 1);
    }, ECHO_CHECKS_MS[n] - (ECHO_CHECKS_MS[n - 1] ?? 0));
  };
  w.waits.add(wait);
  again(0);
}

/** The command a history recall or Tab completion put on the line, or ''. */
export function recalledLine(id: string, agent: boolean): string {
  const note = watches.get(id)?.note;
  if (!note) return '';
  const { line } = note;
  if (line && asksForSecret(line.before)) return '';
  const from = line?.mark.row();
  const now = cursorLine(note.term, from);
  const grown = line && now && now.start === from ? lineGrowth(line, now) : '';
  if (grown || !agent) return clean(grown);
  // An agent redraws its box: the cursor row after its prompt sign, if that row is new.
  const cur = cursorLine(note.term);
  if (!cur) return '';
  const row = (cur.before + cur.after).replace(EDGE, '');
  if (asksForSecret(row) || !note.rows || note.rows.some((r) => r.replace(EDGE, '') === row)) return '';
  return clean(row.match(/(?:[%$>›❯]\s*)(.+)/)?.[1].trim() ?? '');
}

/** Not a menu choice (`1. Yes`), a question or the raw echo of an arrow key. */
const clean = (cmd: string) => (/^\d+[.)]\s|\^\[/.test(cmd) || asksForSecret(cmd) ? '' : cmd);
