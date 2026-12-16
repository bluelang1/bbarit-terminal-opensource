// "Approval requests" tab of the right prompt panel: every terminal, in every project, whose
// agent is blocked waiting for the user (OSC 7501 state `blocked`), oldest request first.
// Pure: App.tsx derives the list with useMemo from its project list and agentStatus map.
// Nothing here ever writes to a terminal.
import type { AgentTabState, BlockedKind } from './programStatus';

export interface ApprovalStatusEntry {
  state: AgentTabState;
  kind?: string;
  msg?: string;
  /** Date.now() when the terminal entered `blocked` (see nextBlockedSince). */
  since?: number;
}

export interface ApprovalProjectLike {
  id: string;
  name?: string;
  displayName?: string;
  terminals: ReadonlyArray<{ id: string; name?: string }>;
}

export interface ApprovalRequest {
  terminalId: string;
  projectId: string;
  projectName: string;
  terminalName: string;
  kind: BlockedKind;
  text: string;
  since: number | undefined;
}

/** Longest `text`, in code points, including the trailing ellipsis. */
export const APPROVAL_TEXT_MAX = 160;

// Characters above U+00FF are built from code points: literal ones trip ESLint
// no-irregular-whitespace and are invisible in review.
const ch = (code: number) => String.fromCharCode(code);
const range = (from: number, to: number) => `${ch(from)}-${ch(to)}`;
const ELLIPSIS = ch(0x2026);

// ANSI CSI / OSC sequences (a message should not carry them, but a raw one must not leak).
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
// Line breaks and tabs become spaces (incl. NEL, LINE/PARAGRAPH SEPARATOR); other C0/C1 controls are dropped.
const BREAK_RE = new RegExp(`[\\t\\n\\v\\f\\r\\u0085${ch(0x2028)}${ch(0x2029)}]`, 'g');
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
// Soft hyphen, combining grapheme joiner, Arabic letter mark, Hangul fillers, Khmer/Mongolian
// invisibles, zero-width chars + LRM/RLM, bidi embeddings/overrides, word joiner + invisible
// operators + bidi isolates, variation selectors, BOM.
const INVISIBLE_RE = new RegExp('[' + [
  '\\u00ad',
  ch(0x034f), ch(0x061c), ch(0x115f), ch(0x1160), ch(0x17b4), ch(0x17b5),
  range(0x180b, 0x180f),
  range(0x200b, 0x200f),
  range(0x202a, 0x202e),
  range(0x2060, 0x206f),
  ch(0x3164),
  range(0xfe00, 0xfe0f),
  ch(0xfeff), ch(0xffa0),
].join('') + ']', 'g');

/** Message text for one list line: no control/invisible/bidi characters, one-spaced, cut to APPROVAL_TEXT_MAX. */
export function cleanApprovalText(raw: string | undefined): string {
  if (!raw) return '';
  const text = raw
    .replace(ANSI_RE, '')
    .replace(BREAK_RE, ' ')
    .replace(CONTROL_RE, '')
    .replace(INVISIBLE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(text);
  if (points.length <= APPROVAL_TEXT_MAX) return text;
  return points.slice(0, APPROVAL_TEXT_MAX - 1).join('').trimEnd() + ELLIPSIS;
}

function normalizeKind(kind: string | undefined): BlockedKind {
  return kind === 'question' || kind === 'auth' ? kind : 'permission';
}

/**
 * Blocked terminals across all projects, oldest `since` first. Ties (and entries without a
 * time, which go last) keep project order, then terminal order. Status entries of terminals
 * that are not in any project are skipped.
 */
export function buildApprovalRequests(
  projects: ReadonlyArray<ApprovalProjectLike>,
  status: ReadonlyMap<string, ApprovalStatusEntry>,
): ApprovalRequest[] {
  const items: { item: ApprovalRequest; order: number }[] = [];
  let order = 0;
  for (const p of projects) {
    for (const tm of p.terminals) {
      const e = status.get(tm.id);
      order += 1;
      if (!e || e.state !== 'blocked') continue;
      items.push({
        order,
        item: {
          terminalId: tm.id,
          projectId: p.id,
          projectName: p.displayName || p.name || '',
          terminalName: tm.name || '',
          kind: normalizeKind(e.kind),
          text: cleanApprovalText(e.msg),
          since: e.since,
        },
      });
    }
  }
  const key = (s: number | undefined) => (typeof s === 'number' && Number.isFinite(s) ? s : Number.POSITIVE_INFINITY);
  items.sort((a, b) => {
    const ka = key(a.item.since);
    const kb = key(b.item.since);
    if (ka !== kb) return ka < kb ? -1 : 1;
    return a.order - b.order;
  });
  return items.map(x => x.item);
}

/**
 * `since` for a terminal's next status entry.
 * - Entering `blocked` live: now. Staying `blocked` (even with a new msg): the old time.
 * - Leaving `blocked` live: cleared.
 * - Replayed output (re-attach, pop-out return, webview reload) re-runs old reports: a replayed
 *   report never clears the time and re-entering `blocked` during a replay reuses it, so a
 *   request that was already waiting keeps its place in the list. The time a replay leaves
 *   on a non-blocked entry is ignored by the next live entry into `blocked`.
 */
export function nextBlockedSince(
  prev: { state: AgentTabState; since?: number } | undefined,
  nextState: AgentTabState,
  replaying: boolean,
  now: number,
): number | undefined {
  const prevSince = prev?.since;
  if (nextState === 'blocked') {
    if (prevSince != null && (prev?.state === 'blocked' || replaying)) return prevSince;
    return now;
  }
  return replaying ? prevSince : undefined;
}

/**
 * A status entry is dropped (program exit, stale state). While replaying, that exit is history
 * ("exit → restart → blocked" in the saved output), so the blocked time is carried over to
 * the next replayed report instead of being lost. Live drops carry nothing.
 */
export function sinceCarriedOverDrop(
  prev: { state: AgentTabState; since?: number } | undefined,
  replaying: boolean,
): number | undefined {
  return replaying ? prev?.since : undefined;
}

/** The entry nextBlockedSince starts from: the current one, else a time carried over a replayed drop. */
export function carriedEntry<T extends { state: AgentTabState; since?: number }>(
  current: T | undefined,
  carried: number | undefined,
): T | { state: AgentTabState; since: number } | undefined {
  if (current) return current;
  return carried != null ? { state: 'idle', since: carried } : undefined;
}
