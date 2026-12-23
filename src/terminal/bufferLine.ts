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

/** The rows on screen now (the bottom of the buffer, also while scrolled up), or null. */
export function screenText(term: Terminal | null | undefined): string | null {
  try {
    const buf = term?.buffer?.active;
    if (!term || !buf) return null;
    const rows: string[] = [];
    for (let i = buf.baseY; i < buf.baseY + term.rows; i++) rows.push(buf.getLine(i)?.translateToString(true) ?? '');
    return rows.join('\n');
  } catch { return null; }
}

/** When to look again, counted from Enter: a shell echoes at once, a busy agent draws late. */
export const ECHO_CHECKS_MS = [400, 1500, 4000];

/**
 * Text was just sent whose echo is not on screen yet. Looks again a few times and calls `keep`
 * once `check` accepts what is there; never when it does not show up. `line` is the line the cursor
 * is on now, wherever the cursor went since, or null once it is gone (cleared or scrolled out).
 */
export function whenEchoed(
  term: Terminal | null | undefined,
  check: (later: { line: string | null; screen: string | null }) => string,
  keep: (text: string) => void,
): void {
  let marker: ReturnType<Terminal['registerMarker']> | undefined;
  try { marker = term?.registerMarker(0); } catch { /* disposed terminal */ }
  const line = () => {
    try {
      if (!term || !marker || marker.isDisposed || marker.line < 0) return null;
      return logicalLineText(term.buffer.normal, marker.line);
    } catch { return null; }
  };
  const look = (n: number) => {
    setTimeout(() => {
      const text = check({ line: line(), screen: screenText(term) });
      if (!text && n + 1 < ECHO_CHECKS_MS.length) { look(n + 1); return; }
      marker?.dispose();
      if (text) keep(text);
    }, ECHO_CHECKS_MS[n] - (ECHO_CHECKS_MS[n - 1] ?? 0));
  };
  look(0);
}
