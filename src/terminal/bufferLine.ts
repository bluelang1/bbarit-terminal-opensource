// Reads logical lines (soft-wrapped rows joined) and the screen from an xterm buffer. Everything
// gives null when it cannot be read.
import type { IBuffer, Terminal } from 'xterm';
import type { LineView } from './echoCheck';

const MAX_WRAPPED_ROWS = 64;

/** The logical line that starts at absolute buffer row `start`. */
function lineFrom(buf: IBuffer, start: number): string {
  let end = start;
  while (end - start < MAX_WRAPPED_ROWS && buf.getLine(end + 1)?.isWrapped) end++;
  let text = '';
  for (let i = start; i <= end; i++) text += buf.getLine(i)?.translateToString(i === end) ?? '';
  return text;
}

/** The logical line under the cursor, split at the cursor; `start` is its first buffer row. */
export function cursorLine(term: Terminal | null | undefined): (LineView & { start: number }) | null {
  try {
    const buf = term?.buffer?.active;
    if (!buf) return null;
    const y = buf.baseY + buf.cursorY;
    let start = y;
    while (start > 0 && y - start < MAX_WRAPPED_ROWS && buf.getLine(start)?.isWrapped) start--;
    let before = '';
    for (let i = start; i < y; i++) before += buf.getLine(i)?.translateToString(false) ?? '';
    before += buf.getLine(y)?.translateToString(false, 0, buf.cursorX) ?? '';
    let after = buf.getLine(y)?.translateToString(false, buf.cursorX) ?? '';
    for (let i = y + 1; i - y < MAX_WRAPPED_ROWS && buf.getLine(i)?.isWrapped; i++) after += buf.getLine(i)?.translateToString(false) ?? '';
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
          return at == null ? null : lineFrom(term.buffer.normal, at);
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
