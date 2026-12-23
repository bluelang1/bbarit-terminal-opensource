import type { Terminal, IBufferRange, ILink, ILinkProvider } from 'xterm';
import { isLinkActivation, rangeContains, type HoveredLinkTracker } from './linkMenu';

// iTerm2-style Cmd/Ctrl+click link provider: detects URLs and local file paths
// in terminal output. URLs are always underlined on hover so they're visibly
// links; file paths only surface while the modifier is held (they over-match).
// Opening still requires Cmd/Ctrl+click, so plain clicks keep selecting text.
// OSC 8 hyperlinks are xterm's own provider; see createOscLinkHandler (linkMenu.ts).

export interface TerminalLinkHandlers {
  isModifierHeld: () => boolean;
  openUrl: (url: string) => void;
  openPath: (path: string, line?: number) => void;
  isMac?: boolean;
  /** Told which URL the pointer is on, for the right-click menu. */
  hovered?: HoveredLinkTracker;
}

interface LinkMatch {
  kind: 'url' | 'path';
  start: number; // 0-based, inclusive
  end: number;   // 0-based, exclusive
  text: string;
  path?: string; // file path without :line:col suffix (path kind only)
  line?: number;
}

const URL_RE = /\b(?:https?|file):\/\/[^\s"'`<>]+/g;
// Path-like tokens: Windows (C:\…), home (~/…), explicit relative (./ ../),
// absolute (/…), and bare relative paths that contain a slash and a file
// extension (e.g. src/App.tsx:42 from compiler/linter output).
const PATH_RE = /(?:[A-Za-z]:\\[^\s"'`<>|]+|~\/[^\s"'`<>|]+|\.\.?\/[^\s"'`<>|]+|\/[^\s"'`<>|]+|[\w@.+-]+\/[\w@./+-]*\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?)/g;
const TRAILING_RE = /[)\].,;:'"]+$/;
const LINE_SUFFIX_RE = /^(.*?):(\d+)(?::\d+)?$/;

function stripTrailing(s: string): string {
  return s.replace(TRAILING_RE, '');
}

function findMatches(text: string): LinkMatch[] {
  const matches: LinkMatch[] = [];
  const urlRanges: Array<[number, number]> = [];

  let m: RegExpExecArray | null;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(text)) !== null) {
    const stripped = stripTrailing(m[0]);
    if (!stripped) continue;
    const start = m.index;
    const end = start + stripped.length;
    urlRanges.push([start, end]);
    matches.push({ kind: 'url', start, end, text: stripped });
  }

  PATH_RE.lastIndex = 0;
  while ((m = PATH_RE.exec(text)) !== null) {
    const start = m.index;
    // Skip the path-looking tail of an already-matched URL.
    if (urlRanges.some(([s, e]) => start >= s && start < e)) continue;
    // Require a boundary before the path to avoid matching mid-word slashes (e.g. "and/or").
    const prev = start > 0 ? text[start - 1] : '';
    if (prev && !/[\s"'`(<>=:[\]{}]/.test(prev)) continue;

    const stripped = stripTrailing(m[0]);
    if (stripped.length < 2) continue;
    const end = start + stripped.length;
    let path = stripped;
    let line: number | undefined;
    const lm = stripped.match(LINE_SUFFIX_RE);
    if (lm) {
      path = lm[1];
      line = parseInt(lm[2], 10);
    }
    matches.push({ kind: 'path', start, end, text: stripped, path, line });
  }

  return matches;
}

/** URLs and paths of the logical line that contains buffer row `lineNumber` (1-based), with their ranges. */
function matchesOnLine(term: Terminal, lineNumber: number): Array<LinkMatch & { range: IBufferRange }> {
  const buf = term.buffer.active;
  const row = lineNumber - 1;
  if (!buf.getLine(row)) return [];
  // Terminal-width wraps split long paths/URLs across buffer rows; join the
  // wrapped rows back into the logical line so a match can span the wrap.
  let startRow = row;
  while (startRow > 0 && buf.getLine(startRow)?.isWrapped) startRow--;
  let endRow = row;
  while (buf.getLine(endRow + 1)?.isWrapped) endRow++;
  let text = '';
  // Where each character of `text` is on screen. Not simply its index: Korean and
  // other wide characters take two columns, combined ones several code units.
  const cells: Array<{ x: number; y: number; width: number }> = [];
  for (let r = startRow; r <= endRow; r++) {
    const l = buf.getLine(r);
    if (!l) break;
    for (let x = 0; x < l.length; x++) {
      const cell = l.getCell(x);
      const width = cell?.getWidth() ?? 1;
      if (width === 0) continue; // second half of a wide character
      const chars = cell?.getChars() || ' ';
      text += chars;
      for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: r + 1, width });
    }
  }
  return findMatches(text).map((mt) => {
    const first = cells[mt.start];
    const last = cells[mt.end - 1];
    return { ...mt, range: { start: { x: first.x, y: first.y }, end: { x: last.x + last.width - 1, y: last.y } } };
  });
}

/** The path-like text at a 1-based buffer cell (no modifier needed). It may not exist. */
export function pathAtCell(term: Terminal, cell: { x: number; y: number } | null): { path: string; line?: number } | null {
  if (!cell) return null;
  const hit = matchesOnLine(term, cell.y).find((mt) => mt.kind === 'path' && rangeContains(mt.range, cell, term.cols));
  return hit?.path ? { path: hit.path, line: hit.line } : null;
}

export function createTerminalLinkProvider(term: Terminal, handlers: TerminalLinkHandlers): ILinkProvider {
  return {
    provideLinks(lineNumber, callback) {
      const modifierHeld = handlers.isModifierHeld();
      // URLs always surface; file paths only while the modifier is held.
      const found = matchesOnLine(term, lineNumber).filter((mt) => mt.kind === 'url' || modifierHeld);
      if (!found.length) {
        callback(undefined);
        return;
      }
      const links: ILink[] = found.map((mt) => {
        const { range } = mt;
        return {
          range,
          text: mt.text,
          // Underline so it reads as a link; the finger cursor only appears with the
          // modifier down, keeping plain hover/selection unobtrusive.
          decorations: { pointerCursor: modifierHeld, underline: true },
          activate: (event) => {
            if (mt.kind === 'url') {
              if (isLinkActivation(event, !!handlers.isMac)) handlers.openUrl(mt.text);
            } else if (mt.path && (event.metaKey || event.ctrlKey)) {
              handlers.openPath(mt.path, mt.line);
            }
          },
          hover: () => { if (mt.kind === 'url') handlers.hovered?.enter(mt.text, range); },
          leave: () => handlers.hovered?.leave(range),
        };
      });
      callback(links);
    },
  };
}
