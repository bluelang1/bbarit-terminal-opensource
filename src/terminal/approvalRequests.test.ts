import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TEXT_MAX,
  buildApprovalRequests,
  cleanApprovalText,
  carriedEntry,
  nextBlockedSince,
  sinceCarriedOverDrop,
  type ApprovalStatusEntry,
} from './approvalRequests';

// Non-Latin-1 characters are built from code points so the source stays plain ASCII.
const c = (...codes: number[]) => String.fromCodePoint(...codes);
const ELLIPSIS = c(0x2026);

const projects = [
  { id: 'p1', name: 'alpha', terminals: [{ id: 't1', name: 'Claude' }, { id: 't2', name: 'Codex' }] },
  { id: 'p2', name: 'beta-dir', displayName: 'Beta', terminals: [{ id: 't3', name: '' }] },
];

function status(entries: Record<string, ApprovalStatusEntry>): Map<string, ApprovalStatusEntry> {
  return new Map(Object.entries(entries));
}

describe('buildApprovalRequests', () => {
  it('lists blocked terminals across all projects, oldest request first', () => {
    const items = buildApprovalRequests(projects, status({
      t1: { state: 'blocked', kind: 'permission', msg: 'Run npm test?', since: 300 },
      t2: { state: 'working', since: 50 },
      t3: { state: 'blocked', kind: 'question', msg: 'Which branch?', since: 100 },
    }));
    expect(items).toEqual([
      { terminalId: 't3', projectId: 'p2', projectName: 'Beta', terminalName: '', kind: 'question', text: 'Which branch?', since: 100 },
      { terminalId: 't1', projectId: 'p1', projectName: 'alpha', terminalName: 'Claude', kind: 'permission', text: 'Run npm test?', since: 300 },
    ]);
  });

  it('keeps all three kinds; an unknown or missing kind counts as permission', () => {
    const items = buildApprovalRequests(projects, status({
      t1: { state: 'blocked', kind: 'auth', since: 1 },
      t2: { state: 'blocked', kind: 'question', since: 2 },
      t3: { state: 'blocked', since: 3 },
    }));
    expect(items.map(i => i.kind)).toEqual(['auth', 'question', 'permission']);
  });

  it('breaks ties by project order then terminal order, and puts a missing since last', () => {
    const items = buildApprovalRequests(projects, status({
      t3: { state: 'blocked', since: 10 },
      t2: { state: 'blocked', since: 10 },
      t1: { state: 'blocked' },
    }));
    expect(items.map(i => i.terminalId)).toEqual(['t2', 't3', 't1']);
  });

  it('skips status entries of terminals that no longer exist', () => {
    const items = buildApprovalRequests(projects, status({
      gone: { state: 'blocked', since: 1 },
      t1: { state: 'blocked', since: 2 },
    }));
    expect(items.map(i => i.terminalId)).toEqual(['t1']);
  });

  it('returns an empty list when nothing is blocked', () => {
    expect(buildApprovalRequests(projects, status({ t1: { state: 'done' } }))).toEqual([]);
    expect(buildApprovalRequests([], new Map())).toEqual([]);
  });

  it('cleans the message text', () => {
    const [item] = buildApprovalRequests(projects, status({
      t1: { state: 'blocked', msg: '  Allow\u001b[31m  rm\n\t-rf? ', since: 1 },
    }));
    expect(item.text).toBe('Allow rm -rf?');
  });
});

describe('cleanApprovalText', () => {
  it('removes control, invisible and bidi characters and collapses whitespace', () => {
    const raw = 'a\u0000b\u0007 c' + c(0x200b, 0x200d) + 'd' + c(0x202e) + 'e' + c(0x2066) + 'f' + c(0xa0, 0xa0) + 'g'
      + c(0xfeff) + '\r\nh\u0085i' + c(0x2028) + 'j' + c(0xad) + 'k';
    expect(cleanApprovalText(raw)).toBe('ab cdef g h i jk');
  });

  it('cuts long text with an ellipsis', () => {
    const long = 'x'.repeat(APPROVAL_TEXT_MAX + 40);
    const out = cleanApprovalText(long);
    expect(out.length).toBe(APPROVAL_TEXT_MAX);
    expect(out.endsWith(ELLIPSIS)).toBe(true);
    expect(cleanApprovalText('x'.repeat(APPROVAL_TEXT_MAX))).toBe('x'.repeat(APPROVAL_TEXT_MAX));
  });

  it('does not split a surrogate pair when cutting', () => {
    const emoji = c(0x1f600);
    const text = 'y'.repeat(APPROVAL_TEXT_MAX - 2) + emoji.repeat(5);
    const out = cleanApprovalText(text);
    expect(out).toBe('y'.repeat(APPROVAL_TEXT_MAX - 2) + emoji + ELLIPSIS);
  });

  it('handles undefined', () => {
    expect(cleanApprovalText(undefined)).toBe('');
  });
});

describe('nextBlockedSince', () => {
  it('stamps the time when a terminal enters blocked', () => {
    expect(nextBlockedSince(undefined, 'blocked', false, 1000)).toBe(1000);
    expect(nextBlockedSince({ state: 'working' }, 'blocked', false, 1000)).toBe(1000);
  });

  it('keeps the time while the terminal stays blocked (message changes do not matter)', () => {
    expect(nextBlockedSince({ state: 'blocked', since: 500 }, 'blocked', false, 1000)).toBe(500);
  });

  it('clears the time when the terminal leaves blocked', () => {
    expect(nextBlockedSince({ state: 'blocked', since: 500 }, 'working', false, 1000)).toBeUndefined();
    expect(nextBlockedSince({ state: 'blocked', since: 500 }, 'done', false, 1000)).toBeUndefined();
  });

  it('a replay passing through other states keeps the original time', () => {
    // live: blocked at 500; replay re-runs history: working, then blocked again
    const s1 = nextBlockedSince({ state: 'blocked', since: 500 }, 'working', true, 2000);
    expect(s1).toBe(500);
    const s2 = nextBlockedSince({ state: 'working', since: s1 }, 'blocked', true, 2001);
    expect(s2).toBe(500);
  });

  it('a live entry into blocked after a replay ignores a time left over from the replay', () => {
    expect(nextBlockedSince({ state: 'working', since: 500 }, 'blocked', false, 3000)).toBe(3000);
  });

  it('a replayed program exit (entry dropped) carries the time over to a replayed restart -> blocked', () => {
    const carried = sinceCarriedOverDrop({ state: 'blocked', since: 500 }, true);
    expect(carried).toBe(500);
    // The entry is gone; the next replayed report starts from the carried time.
    expect(nextBlockedSince(carriedEntry(undefined, carried), 'idle', true, 2000)).toBe(500);
    expect(nextBlockedSince(carriedEntry(undefined, carried), 'blocked', true, 2001)).toBe(500);
    // An existing entry wins over a carried time.
    expect(carriedEntry({ state: 'working', since: 700 }, carried)).toEqual({ state: 'working', since: 700 });
  });

  it('a live drop carries nothing, and a live entry into blocked ignores a carried time', () => {
    expect(sinceCarriedOverDrop({ state: 'blocked', since: 500 }, false)).toBeUndefined();
    expect(sinceCarriedOverDrop(undefined, true)).toBeUndefined();
    expect(nextBlockedSince(carriedEntry(undefined, 500), 'blocked', false, 3000)).toBe(3000);
  });

  it('a replay that ends blocked with no earlier time stamps the replay time', () => {
    expect(nextBlockedSince(undefined, 'blocked', true, 4000)).toBe(4000);
  });
});
