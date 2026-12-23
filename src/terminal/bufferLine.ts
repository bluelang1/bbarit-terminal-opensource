// Reads one logical terminal line (soft-wrapped rows joined) from an xterm buffer.
import type { IBuffer, Terminal } from 'xterm';

const MAX_WRAPPED_ROWS = 64;

/** The logical line that contains absolute buffer row `y`. */
export function logicalLineText(buf: IBuffer, y: number): string {
  let start = y;
  while (start > 0 && y - start < MAX_WRAPPED_ROWS && buf.getLine(start)?.isWrapped) start--;
  let end = y;
  while (end - y < MAX_WRAPPED_ROWS && buf.getLine(end + 1)?.isWrapped) end++;
  let text = '';
  for (let i = start; i <= end; i++) text += buf.getLine(i)?.translateToString(i === end) ?? '';
  return text;
}

/** The logical line under the cursor, or null when it cannot be read. */
export function cursorLineText(term: Terminal | null | undefined): string | null {
  try {
    const buf = term?.buffer?.active;
    return buf ? logicalLineText(buf, buf.baseY + buf.cursorY) : null;
  } catch { return null; }
}

/**
 * Remembers the line the cursor is on now and returns a reader for it, for use after more output
 * moved the cursor on. The reader gives null once that line is gone (cleared or scrolled out).
 * Normal buffer only.
 */
export function rememberCursorLine(term: Terminal | null | undefined): () => string | null {
  let marker: ReturnType<Terminal['registerMarker']> | undefined;
  try { marker = term?.registerMarker(0); } catch { /* disposed terminal */ }
  return () => {
    try {
      if (!term || !marker || marker.isDisposed || marker.line < 0) return null;
      return logicalLineText(term.buffer.normal, marker.line);
    } catch { return null; } finally { marker?.dispose(); }
  };
}
