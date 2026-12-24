// Reads logical lines (soft-wrapped rows joined) and the screen from an xterm buffer. Everything
// gives null when it cannot be read.
import type { IBuffer, Terminal } from 'xterm';
import type { LineView } from './echoCheck';

const MAX_WRAPPED_ROWS = 64;

/**
 * Row `y` goes on with the line of the row above. zsh wraps with ` \r` and an erase from the first
 * column, which makes xterm forget that the row is wrapped; a row written up to its last cell
 * (a character or the second half of a wide one) tells it too.
 */
function continues(buf: IBuffer, y: number, cols: number): boolean {
  if (buf.getLine(y)?.isWrapped) return true;
  const last = y > 0 ? buf.getLine(y - 1)?.getCell(cols - 1) : undefined;
  return !!last && (last.getChars() !== '' || last.getWidth() === 0);
}

/** The logical line that starts at absolute buffer row `start`. */
function lineFrom(buf: IBuffer, start: number, cols: number): string {
  let end = start;
  while (end - start < MAX_WRAPPED_ROWS && end + 1 < buf.length && continues(buf, end + 1, cols)) end++;
  let text = '';
  for (let i = start; i <= end; i++) text += buf.getLine(i)?.translateToString(i === end) ?? '';
  return text;
}

/**
 * The logical line under the cursor, split at the cursor; `start` is its first buffer row. `from`:
 * the row where the line is known to start. Only then a full row above counts as part of it, since
 * unrelated output can fill a row too.
 */
export function cursorLine(term: Terminal | null | undefined, from?: number | null): (LineView & { start: number }) | null {
  try {
    const buf = term?.buffer?.active;
    if (!buf) return null;
    const y = buf.baseY + buf.cursorY;
    let start = y;
    const joined = (i: number) => (from == null || i <= from ? !!buf.getLine(i)?.isWrapped : continues(buf, i, term.cols));
    while (start > 0 && start !== from && y - start < MAX_WRAPPED_ROWS && joined(start)) start--;
    let before = '';
    for (let i = start; i < y; i++) before += buf.getLine(i)?.translateToString(false) ?? '';
    before += buf.getLine(y)?.translateToString(false, 0, buf.cursorX) ?? '';
    let after = buf.getLine(y)?.translateToString(false, buf.cursorX) ?? '';
    for (let i = y + 1; i - y < MAX_WRAPPED_ROWS && i < buf.length && joined(i); i++) after += buf.getLine(i)?.translateToString(false) ?? '';
    return { before, after, start };
  } catch { return null; }
}

/** A handle on the line that starts at `start`, good while output scrolls. Normal buffer only. */
export interface LineMark { row: () => number | null; text: () => string | null; dispose: () => void }

export function markLine(term: Terminal, start: number): LineMark | null {
  try {
    const buf = term.buffer.active;
    if (buf.type !== 'normal') return null;
    const marker = term.registerMarker(start - buf.baseY - buf.cursorY);
    if (!marker) return null;
    const row = () => (marker.isDisposed || marker.line < 0 ? null : marker.line);
    return {
      row,
      text: () => {
        try {
          const at = row();
          return at == null ? null : lineFrom(term.buffer.normal, at, term.cols);
        } catch { return null; }
      },
      dispose: () => marker.dispose(),
    };
  } catch { return null; }
}

/** The rows on screen now (the bottom of the buffer, also while scrolled up). */
export function screenRows(term: Terminal | null | undefined): string[] | null {
  try {
    const buf = term?.buffer?.active;
    if (!term || !buf) return null;
    const rows: string[] = [];
    for (let i = buf.baseY; i < buf.baseY + term.rows; i++) rows.push(buf.getLine(i)?.translateToString(true) ?? '');
    return rows;
  } catch { return null; }
}
