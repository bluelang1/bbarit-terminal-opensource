import type { Terminal, IBufferRange, ILink, ILinkProvider } from 'xterm';
import { isLinkActivation, rangeContains, safeHttpUrl } from './linkMenu';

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
  const rowOffsets: number[] = [];
  for (let r = startRow; r <= endRow; r++) {
    rowOffsets.push(text.length);
    text += buf.getLine(r)?.translateToString() ?? '';
  }
  // Screen columns of the character at `idx`. Not simply its index: Korean and other
  // wide characters take two columns, combined ones several code units. Long logical
  // lines are common, so this walks one row per match end and reuses one cell object.
  const reused = buf.getNullCell();
  const columnsOf = (idx: number) => {
    let r = rowOffsets.length - 1;
    while (r > 0 && rowOffsets[r] > idx) r--;
    const line = buf.getLine(startRow + r);
    let at = rowOffsets[r];
    let x = 0;
    for (;;) {
      const cell = line?.getCell(x, reused);
      const width = cell?.getWidth() || 1;
      at += cell?.getChars().length || 1;
      if (at > idx || !cell) return { first: x + 1, last: x + width, y: startRow + r + 1 };
      x += width;
    }
  };
  return findMatches(text).map((mt) => {
    const from = columnsOf(mt.start);
    const to = columnsOf(mt.end - 1);
    return { ...mt, range: { start: { x: from.first, y: from.y }, end: { x: to.last, y: to.y } } };
  });
}

/** Target of the OSC 8 hyperlink at a cell. xterm has no public API for it; null if its internals change. */
function oscLinkAt(term: Terminal, cell: { x: number; y: number }): string | null {
  // Private fields: a changed shape must end in the plain menu, never in a throwing mouse handler.
  try {
    const data = term.buffer.active.getLine(cell.y - 1)?.getCell(cell.x - 1) as unknown as
      { hasExtendedAttrs?: () => number; extended?: { urlId?: number } } | undefined;
    const id = data?.hasExtendedAttrs?.() ? data.extended?.urlId : 0;
    if (!id) return null;
    const service = (term as unknown as {
      _core?: { _oscLinkService?: { getLinkData?: (id: number) => { uri?: string } | undefined } };
    })._core?._oscLinkService;
    const uri = service?.getLinkData?.(id)?.uri;
    return typeof uri === 'string' ? uri : null;
  } catch {
    return null;
  }
}

const MAX_LINK_TEXT_CELLS = 4096;

/**
 * The visible text of the OSC 8 hyperlink at a cell: the unbroken run of cells with the
 * same target, across rows when it reaches the edge. '' when there is no such link.
 */
export function oscLinkText(term: Terminal, cell: { x: number; y: number }): string {
  const uri = oscLinkAt(term, cell);
  if (!uri) return '';
  const cellAt = (pos: number) => ({ x: (pos % term.cols) + 1, y: Math.floor(pos / term.cols) + 1 });
  const inLink = (pos: number) => pos >= 0 && oscLinkAt(term, cellAt(pos)) === uri;
  let first = (cell.y - 1) * term.cols + cell.x - 1;
  let last = first;
  while (last - first < MAX_LINK_TEXT_CELLS && inLink(first - 1)) first--;
  while (last - first < MAX_LINK_TEXT_CELLS && inLink(last + 1)) last++;
  let text = '';
  for (let pos = first; pos <= last; pos++) {
    const { x, y } = cellAt(pos);
    const data = term.buffer.active.getLine(y - 1)?.getCell(x - 1);
    // Width 0 is the second half of a wide character; concealed text is not visible.
    if (data?.getWidth() && !data.isInvisible()) text += data.getChars() || ' ';
  }
  return text;
}

export type TerminalLinkHit =
  /** Normalized, so what the menu shows and copies is what opens. */
  | { kind: 'url'; url: string }
  /** As printed; it may not exist. */
  | { kind: 'path'; path: string; line?: number };

/**
 * What the text at a 1-based buffer cell points at, read from the buffer at that moment
 * (no hover or modifier needed). Same order as Cmd/Ctrl+click: OSC 8 target, then text.
 */
export function linkAtCell(term: Terminal, cell: { x: number; y: number } | null): TerminalLinkHit | null {
  if (!cell) return null;
  const oscUrl = safeHttpUrl(oscLinkAt(term, cell) ?? '');
  if (oscUrl) return { kind: 'url', url: oscUrl };
  const hit = matchesOnLine(term, cell.y).find((mt) => rangeContains(mt.range, cell, term.cols));
  if (hit?.kind === 'url') {
    const url = safeHttpUrl(hit.text);
    return url ? { kind: 'url', url } : null;
  }
  return hit?.path ? { kind: 'path', path: hit.path, line: hit.line } : null;
}

const providers = new WeakMap<Terminal, { modifierChanged: (held: boolean) => void }>();

/** Cmd/Ctrl went down or up: repaint the link under the pointer of that terminal at once. */
export function linkModifierChanged(term: Terminal | null | undefined, held: boolean): void {
  if (term) providers.get(term)?.modifierChanged(held);
}

/** How a link looks: URLs are always underlined, paths only with the modifier; the finger needs it for both. */
export function linkLook(kind: LinkMatch['kind'], modifierHeld: boolean): { pointerCursor: boolean; underline: boolean } {
  return { pointerCursor: modifierHeld, underline: kind === 'url' || modifierHeld };
}

export function createTerminalLinkProvider(term: Terminal, handlers: TerminalLinkHandlers): ILinkProvider {
  // xterm asks for links only when the pointer reaches another cell and keeps the answer for
  // the line, so the modifier state at that moment would stick: pressing Cmd over a path did
  // nothing until the pointer left and came back. Paths are therefore always given (looking
  // like plain text without the modifier) and the hovered link is repainted on a key change.
  const hovered = new Map<ILink, LinkMatch['kind']>();
  providers.set(term, { modifierChanged: (held) => hovered.forEach((kind, link) => paint(link, kind, held)) });
  const paint = (link: ILink, kind: LinkMatch['kind'], held: boolean) => {
    const look = linkLook(kind, held);
    if (!link.decorations) return;
    link.decorations.pointerCursor = look.pointerCursor;
    link.decorations.underline = look.underline;
  };
  return {
    provideLinks(lineNumber, callback) {
      const modifierHeld = handlers.isModifierHeld();
      const found = matchesOnLine(term, lineNumber);
      if (!found.length) {
        callback(undefined);
        return;
      }
      const links: ILink[] = found.map((mt) => {
        const link: ILink = {
          range: mt.range,
          text: mt.text,
          decorations: linkLook(mt.kind, modifierHeld),
          activate: (event) => {
            if (!isLinkActivation(event, !!handlers.isMac)) return;
            if (mt.kind === 'url') handlers.openUrl(mt.text);
            else if (mt.path) handlers.openPath(mt.path, mt.line);
          },
          hover: () => {
            hovered.set(link, mt.kind);
            // The look was fixed when the line was scanned; xterm starts watching the
            // decorations right after this callback, so bring them up to date then.
            queueMicrotask(() => { if (hovered.has(link)) paint(link, mt.kind, handlers.isModifierHeld()); });
          },
          leave: () => { hovered.delete(link); },
        };
        return link;
      });
      callback(links);
    },
  };
}
