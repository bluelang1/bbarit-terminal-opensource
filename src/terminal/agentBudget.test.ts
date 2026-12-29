import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUDGET_TIMER_MS,
  DEFAULT_AGENT_BUDGETS,
  MAX_BUDGET_ATTEMPTS,
  afterAttempt,
  armBudget,
  createAgentBudgetWatcher,
  decideBudget,
  fillBaseline,
  formatBudgetChildNote,
  formatBudgetLeadNote,
  normalizeAgentBudgets,
  type BudgetChild,
  type BudgetFacts,
  type GateResult,
} from './agentBudget';
import type { AgentUsage, UsageMap } from './agentUsage';

const ok = (requests: number, contextTokens: number | null = 1000): AgentUsage => ({
  state: 'ok', requests, contextTokens,
  tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } as never,
  subagentRequests: 0, subagentTokens: 0, compactions: 0, lastRequestAt: null, caughtUp: true,
});
const MIN = 60_000;

const facts = (over: Partial<BudgetFacts> = {}): BudgetFacts => ({
  hasParent: true,
  cliType: 'claude',
  state: 'working',
  usage: ok(10),
  track: armBudget(0, true, undefined),
  now: 1000,
  budgets: { ...DEFAULT_AGENT_BUDGETS },
  ...over,
});

describe('decideBudget', () => {
  it('fires on requests past the limit (more than, not equal)', () => {
    expect(decideBudget(facts({ usage: ok(40) }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ usage: ok(41) }))).toEqual({ kind: 'wrapUp', reason: 'requests', used: 41, limit: 40 });
  });

  it('fires on context size past the limit', () => {
    expect(decideBudget(facts({ usage: ok(5, 200_001) }))).toEqual({ kind: 'wrapUp', reason: 'context', used: 200_001, limit: 200_000 });
    expect(decideBudget(facts({ usage: ok(5, null) }))).toEqual({ kind: 'none' });
  });

  it('counts requests from the baseline of a reused child', () => {
    const track = armBudget(0, false, ok(30));
    expect(track.baseRequests).toBe(30);
    expect(decideBudget(facts({ track, usage: ok(70) }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ track, usage: ok(71) }))).toMatchObject({ reason: 'requests', used: 41 });
  });

  it('waits for a baseline it does not know yet, then takes the first read', () => {
    const track = armBudget(0, false, { state: 'pending' });
    expect(track.baseRequests).toBeNull();
    expect(decideBudget(facts({ track, usage: ok(500) }))).toEqual({ kind: 'none' });
    expect(fillBaseline(track, ok(500)).baseRequests).toBe(500);
    expect(fillBaseline({ ...track, baseRequests: 3 }, ok(500)).baseRequests).toBe(3);
  });

  it('treats a read still catching up as no numbers: no baseline, no decision', () => {
    const partial = (requests: number, ctx: number) => ({ ...ok(requests, ctx), caughtUp: false }) as AgentUsage;
    // After a restart a reused child's record is re-read from the start: 60 of a real 400.
    expect(armBudget(0, false, partial(60, 1000)).baseRequests).toBeNull();
    const track = armBudget(0, false, undefined);
    expect(fillBaseline(track, partial(60, 1000))).toBe(track);
    expect(fillBaseline(track, ok(400)).baseRequests).toBe(400);
    // A partial read may show an old large context or many requests: no wrap-up from it.
    expect(decideBudget(facts({ usage: partial(99, 900_000) }))).toEqual({ kind: 'none' });
    // ...and it is not "unavailable" either, so time does not count.
    expect(decideBudget(facts({ usage: partial(1, 1), now: 99 * MIN }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ usage: ok(99) }))).toMatchObject({ kind: 'wrapUp', reason: 'requests' });
  });

  it('uses wall-clock time only when usage is unavailable', () => {
    const track = armBudget(0, true, undefined);
    const late = 21 * MIN;
    // Usage available: time never counts, however long.
    expect(decideBudget(facts({ track, now: late, usage: ok(3) }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ track, now: late, usage: { state: 'pending' } }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ track, now: late, usage: { state: 'error', error: 'x', notFound: true, misses: 1, lasting: false } }))).toEqual({ kind: 'none' });
    // Unavailable: minutes since the prompt was typed.
    const codex = facts({ track, cliType: 'codex', usage: { state: 'unavailable', reason: 'not-claude' } });
    expect(decideBudget({ ...codex, now: 20 * MIN })).toEqual({ kind: 'none' });
    expect(decideBudget({ ...codex, now: late })).toEqual({ kind: 'wrapUp', reason: 'time', used: 21, limit: 20 });
    expect(decideBudget(facts({ track, now: late, usage: { state: 'error', error: 'x', notFound: true, misses: 4, lasting: true } }))).toMatchObject({ reason: 'time' });
    expect(decideBudget(facts({ track, now: late, cliType: 'gemini', usage: undefined }))).toMatchObject({ reason: 'time' });
    // A claude tab with no entry yet waits for its first read.
    expect(decideBudget(facts({ track, now: late, usage: undefined }))).toEqual({ kind: 'none' });
  });

  it('honours off switches (0)', () => {
    const budgets = { requests: 0, contextTokens: 0, minutes: 0 };
    expect(decideBudget(facts({ budgets, usage: ok(999, 999_999) }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ budgets, now: 999 * MIN, cliType: 'codex', usage: { state: 'unavailable', reason: 'not-claude' } }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ budgets: { ...budgets, contextTokens: 100 }, usage: ok(999, 101) }))).toMatchObject({ reason: 'context' });
  });

  it('only fires for a working, armed, untold child with a parent, in an agent', () => {
    const over = { usage: ok(99) };
    expect(decideBudget(facts({ ...over, state: 'blocked' }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, state: 'done' }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, state: 'idle' }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, state: undefined }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, stopped: true }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, replaying: true }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, hasParent: false }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, cliType: 'shell' }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, cliType: undefined }))).toEqual({ kind: 'none' });
    expect(decideBudget(facts({ ...over, track: undefined }))).toEqual({ kind: 'none' });
    const told = afterAttempt(armBudget(0, true, undefined), { reason: 'requests', used: 41, limit: 40 }, true, 5);
    expect(decideBudget(facts({ ...over, track: told }))).toEqual({ kind: 'none' });
  });

  it('gives up after the attempt cap', () => {
    let t = armBudget(0, true, undefined);
    const d = { reason: 'requests' as const, used: 41, limit: 40 };
    for (let i = 1; i < MAX_BUDGET_ATTEMPTS; i++) {
      t = afterAttempt(t, d, false, i);
      expect(t.outcome).toBeUndefined();
    }
    t = afterAttempt(t, d, false, 9);
    expect(t.outcome).toMatchObject({ delivered: false, reason: 'requests', why: 'refused' });
  });

  it('gives up at once when told to (unsent text, shell prompt)', () => {
    const d = { reason: 'requests' as const, used: 41, limit: 40 };
    expect(afterAttempt(armBudget(0, true, undefined), d, false, 1, 'unsent').outcome).toMatchObject({ delivered: false, why: 'unsent' });
  });
});

describe('normalizeAgentBudgets', () => {
  it('defaults, off values and clamping', () => {
    expect(normalizeAgentBudgets(undefined)).toEqual({ requests: 40, contextTokens: 200_000, minutes: 20 });
    expect(normalizeAgentBudgets({ requests: 0, contextTokens: 'off', minutes: false })).toEqual({ requests: 0, contextTokens: 0, minutes: 0 });
    expect(normalizeAgentBudgets({ requests: 1, contextTokens: 9e9, minutes: 12.7 })).toEqual({ requests: 5, contextTokens: 2_000_000, minutes: 12 });
    expect(normalizeAgentBudgets({ requests: -3, contextTokens: NaN, minutes: '30' })).toEqual(DEFAULT_AGENT_BUDGETS);
    expect(normalizeAgentBudgets([1, 2])).toEqual(DEFAULT_AGENT_BUDGETS);
    // A fresh child is ~50-60k after one request: the floor sits above that.
    expect(normalizeAgentBudgets({ contextTokens: 20_000 }).contextTokens).toBe(100_000);
  });
});

describe('notes', () => {
  it('child note: one ASCII line, numbers only in the tag', () => {
    const n = formatBudgetChildNote('requests', 41, 40);
    expect(n).toMatch(/^<bbarit budget reason="requests" used="41" limit="40">Wrap up now: /);
    expect(n).toContain('agent task submit <#> --summary "..."');
    expect(n).toContain('agent task done <#> --summary "..."');
    expect(n).toContain('agent board post --kind done -- "..."');
    expect(n.endsWith('</bbarit>')).toBe(true);
    expect(n).not.toMatch(/[\r\n]/);
    expect(/^[\x20-\x7e]*$/.test(n)).toBe(true);
  });

  it('lead note: from/state shape, sanitized name, delivered or not', () => {
    const a = formatBudgetLeadNote({ childId: 't1', childName: 'rev"ie<w', reason: 'context', used: 210_000, limit: 200_000, delivered: true });
    expect(a).toMatch(/^<bbarit from="[^"]*" state="budget" reason="context" used="210000" limit="200000">passed its budget and was asked to wrap up\./);
    expect(a).toContain('new child');
    expect(a).toContain('agent task show <#> (or agent board read)');
    expect(a).not.toMatch(/[\r\n]/);
    const b = formatBudgetLeadNote({ childId: 't1', reason: 'time', used: 21, limit: 20, delivered: false, why: 'refused' });
    expect(b).toContain('could not be typed');
    expect(b).toContain('term read 60 --id t1');
    const c = formatBudgetLeadNote({ childId: 't1', reason: 'time', used: 21, limit: 20, delivered: false, why: 'no-status' });
    expect(c).toContain('It was not told: it does not report its status');
    expect(formatBudgetLeadNote({ childId: 't1', reason: 'time', used: 21, limit: 20, delivered: false, why: 'shell' })).toContain('looks like a shell prompt');
    expect(formatBudgetLeadNote({ childId: 't1', reason: 'requests', used: 41, limit: 40, delivered: false, why: 'unsent' })).toContain('sitting unsent in its input box');
    for (const why of ['refused', 'no-status', 'shell', 'unsent'] as const) {
      const n = formatBudgetLeadNote({ childId: 't1', reason: 'time', used: 21, limit: 20, delivered: false, why });
      expect(n).not.toMatch(/[\r\n]/);
      expect(/^[\x20-\x7e]*$/.test(n)).toBe(true);
    }
  });

  // A shell that got the line by mistake must run nothing: it must not parse.
  it.skipIf(process.platform === 'win32')('notes do not parse as shell commands (bash -n, zsh -n)', () => {
    const notes = [
      formatBudgetChildNote('requests', 41, 40),
      formatBudgetLeadNote({ childId: 't1', childName: 'impl', reason: 'requests', used: 41, limit: 40, delivered: true }),
      formatBudgetLeadNote({ childId: 't1', reason: 'time', used: 21, limit: 20, delivered: false, why: 'no-status' }),
    ];
    let checked = 0;
    for (const sh of ['bash', 'zsh']) {
      for (const n of notes) {
        const r = spawnSync(sh, ['-n'], { input: n, encoding: 'utf8' });
        if (r.error) continue; // shell not installed
        checked += 1;
        expect(r.status, `${sh} -n parsed: ${n}`).not.toBe(0);
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});

// ── Runtime ───────────────────────────────────────────────────────────────

function harness(opts: { children: BudgetChild[]; gate?: (c: BudgetChild, text: string, stillWanted: () => boolean) => Promise<GateResult> }) {
  let map: UsageMap = new Map();
  const listeners = new Set<(m: UsageMap) => void>();
  let holders = 0;
  const usage = {
    retain: vi.fn(() => { holders += 1; return () => { holders -= 1; }; }),
    subscribe: (l: (m: UsageMap) => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    get: () => map,
  };
  const publish = (entries: Record<string, AgentUsage>) => {
    map = new Map(Object.entries(entries));
    for (const l of listeners) l(map);
  };
  /** The map changes without a publish (what an idle poller's stale map looks like). */
  const setStale = (entries: Record<string, AgentUsage>) => { map = new Map(Object.entries(entries)); };
  const childSends: Array<{ id: string; text: string }> = [];
  const leadNotes: Array<{ parentId: string; text: string }> = [];
  const logs: unknown[] = [];
  const state = { children: opts.children, enabled: true };
  const gate = opts.gate ?? (async () => ({ ok: true }) as GateResult);
  const watcher = createAgentBudgetWatcher({
    children: () => state.children,
    usage,
    budgets: () => ({ ...DEFAULT_AGENT_BUDGETS }),
    enabled: () => state.enabled,
    sendToChild: async (c, text, stillWanted) => { childSends.push({ id: c.id, text }); return gate(c, text, stillWanted); },
    noteToLead: (c, text) => { leadNotes.push({ parentId: c.parentId, text }); },
    log: (_c, o) => { logs.push(o); },
    now: () => Date.now(),
  });
  return { watcher, publish, setStale, childSends, leadNotes, logs, state, holders: () => holders, usage, listeners };
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('createAgentBudgetWatcher', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { vi.useRealTimers(); });

  const child = (over: Partial<BudgetChild> = {}): BudgetChild => ({ id: 'c1', parentId: 'lead', name: 'impl', cliType: 'claude', state: 'working', reportsStatus: true, ...over });

  it('does not subscribe until first used (StrictMode spare instance stays silent)', () => {
    const h = harness({ children: [child()] });
    expect(h.listeners.size).toBe(0);
    h.watcher.sync();
    expect(h.listeners.size).toBe(1);
    h.watcher.arm('c1', true);
    expect(h.listeners.size).toBe(1);
    h.watcher.dispose();
    expect(h.listeners.size).toBe(0);
  });

  it('holds the usage poller only while a child works', () => {
    const h = harness({ children: [child({ state: 'done' })] });
    h.watcher.sync();
    expect(h.holders()).toBe(0);
    h.state.children = [child()];
    h.watcher.sync();
    h.watcher.sync();
    expect(h.holders()).toBe(1);
    h.state.children = [child({ state: 'blocked' })];
    h.watcher.sync();
    expect(h.holders()).toBe(0);
    h.state.children = [child({ cliType: 'shell' })];
    h.watcher.sync();
    expect(h.holders()).toBe(0);
    h.watcher.dispose();
  });

  it('one note to the child (never forced: plain gate call), one to the lead, one log entry', async () => {
    const h = harness({ children: [child()] });
    h.watcher.arm('c1', true);
    h.watcher.sync();
    h.publish({ c1: ok(41) });
    await flush();
    h.publish({ c1: ok(45) });
    await flush();
    await vi.advanceTimersByTimeAsync(BUDGET_TIMER_MS * 3);
    expect(h.childSends).toHaveLength(1);
    expect(h.childSends[0].text).toMatch(/^<bbarit budget reason="requests" used="41" limit="40">/);
    expect(h.leadNotes).toEqual([{ parentId: 'lead', text: expect.stringContaining('state="budget"') }]);
    expect(h.logs).toHaveLength(1);
    expect(h.watcher.outcomeOf('c1')).toMatchObject({ delivered: true, reason: 'requests' });
    h.watcher.dispose();
  });

  it('re-arms on a new assignment with the baseline from the next read', async () => {
    const h = harness({ children: [child()] });
    h.watcher.arm('c1', true);
    h.publish({ c1: ok(41) });
    await flush();
    expect(h.childSends).toHaveLength(1);
    h.watcher.arm('c1', false);
    expect(h.watcher.outcomeOf('c1')).toBeUndefined();
    h.publish({ c1: ok(80) });
    await flush();
    expect(h.childSends).toHaveLength(1);
    h.publish({ c1: ok(120) });
    await flush();
    expect(h.childSends).toHaveLength(1);
    h.publish({ c1: ok(121) });
    await flush();
    expect(h.childSends).toHaveLength(2);
    expect(h.childSends[1].text).toContain('used="41"');
    h.watcher.dispose();
  });

  it('never takes the baseline from the map as it was at the send (sync wakes an idle poller)', async () => {
    const h = harness({ children: [child()] });
    h.watcher.sync();
    // Idle poller: its map is from an old read (30), the child has really made 50.
    h.setStale({ c1: ok(30) });
    h.watcher.arm('c1', false);
    h.watcher.sync(); // starts a read in the background and evaluates the stale map at once
    await h.watcher.evaluate();
    h.publish({ c1: ok(50) }); // the first read after the send
    await flush();
    h.publish({ c1: ok(75) }); // 45 over a stale baseline of 30, 25 over the real 50
    await flush();
    expect(h.childSends).toHaveLength(0);
    h.publish({ c1: ok(91) });
    await flush();
    expect(h.childSends).toHaveLength(1);
    expect(h.childSends[0].text).toContain('used="41"');
    h.watcher.dispose();
  });

  it('a result for an older assignment is dropped and the queued note is cancelled', async () => {
    let release: (r: GateResult) => void = () => {};
    let wanted: (() => boolean) | null = null;
    const h = harness({
      children: [child()],
      gate: (_c, _t, stillWanted) => { wanted = stillWanted; return new Promise<GateResult>((r) => { release = r; }); },
    });
    h.watcher.arm('c1', true);
    h.publish({ c1: ok(41) });
    await flush();
    expect(h.childSends).toHaveLength(1);
    expect(wanted!()).toBe(true);
    // The parent's `agent send` lands while the note waits in the gate queue.
    h.watcher.arm('c1', false);
    expect(wanted!()).toBe(false); // the gate drops it unwritten
    release({ ok: false, reason: 'cancelled' });
    await flush();
    expect(h.watcher.outcomeOf('c1')).toBeUndefined();
    expect(h.leadNotes).toHaveLength(0);
    expect(h.logs).toHaveLength(0);
    // Even a late "ok" from the old attempt does not mark the new task as told.
    h.publish({ c1: ok(42) });
    await flush();
    expect(h.childSends).toHaveLength(1);
    h.watcher.dispose();
  });

  it('never types into a child that has not reported OSC 7501; the lead is told it was not', async () => {
    const h = harness({ children: [child({ cliType: 'codex', reportsStatus: false })] });
    h.watcher.arm('c1', true);
    h.publish({ c1: { state: 'unavailable', reason: 'not-claude' } });
    h.watcher.sync();
    await vi.advanceTimersByTimeAsync(21 * MIN);
    expect(h.childSends).toHaveLength(0);
    expect(h.leadNotes).toHaveLength(1);
    expect(h.leadNotes[0].text).toContain('It was not told');
    expect(h.watcher.outcomeOf('c1')).toMatchObject({ delivered: false, why: 'no-status', reason: 'time' });
    h.watcher.dispose();
  });

  it('text left unsent or a shell prompt: no retry, lead-only note', async () => {
    const isWritten = { written: true } as const;
    for (const [reason, why, phrase, more] of [
      ['blocked', 'unsent', 'sitting unsent', isWritten], ['typing', 'unsent', 'sitting unsent', isWritten], ['cancelled', 'unsent', 'sitting unsent', isWritten],
      ['shell-prompt', 'shell', 'shell prompt', {}], ['elsewhere', 'elsewhere', 'open in another window', {}],
    ] as const) {
      const h = harness({ children: [child()], gate: async () => ({ ok: false, reason, ...more }) });
      h.watcher.arm('c1', true);
      h.watcher.sync();
      h.publish({ c1: ok(41) });
      await flush();
      for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(BUDGET_TIMER_MS);
      expect(h.childSends).toHaveLength(1);
      expect(h.leadNotes).toHaveLength(1);
      expect(h.leadNotes[0].text).toContain(phrase);
      expect(h.watcher.outcomeOf('c1')).toMatchObject({ delivered: false, why });
      h.watcher.dispose();
    }
  });

  it('retries a refused note, then gives up and only tells the lead', async () => {
    const h = harness({ children: [child()], gate: async () => ({ ok: false, reason: 'typing' }) });
    h.watcher.arm('c1', true);
    h.watcher.sync();
    h.publish({ c1: ok(41) });
    await flush();
    expect(h.leadNotes).toHaveLength(0);
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(BUDGET_TIMER_MS);
    expect(h.childSends).toHaveLength(MAX_BUDGET_ATTEMPTS);
    expect(h.leadNotes).toHaveLength(1);
    expect(h.leadNotes[0].text).toContain('could not be typed');
    expect(h.watcher.outcomeOf('c1')).toMatchObject({ delivered: false });
    h.watcher.dispose();
  });

  it('waits while the child is blocked and sends once it works again', async () => {
    const h = harness({ children: [child({ state: 'blocked' })] });
    h.watcher.arm('c1', true);
    h.publish({ c1: ok(60) });
    await flush();
    expect(h.childSends).toHaveLength(0);
    h.state.children = [child()];
    h.watcher.sync();
    await flush();
    expect(h.childSends).toHaveLength(1);
    h.watcher.dispose();
  });

  it('sends nothing during replay, to shell tabs, to unarmed children or with the team off', async () => {
    const h = harness({ children: [child({ replaying: true }), child({ id: 'sh', cliType: 'shell' }), child({ id: 'c3' })] });
    h.watcher.arm('c1', true);
    h.watcher.arm('sh', true);
    h.publish({ c1: ok(99), sh: ok(99), c3: ok(99) });
    await flush();
    expect(h.childSends).toHaveLength(0);
    h.state.enabled = false;
    h.state.children = [child()];
    h.publish({ c1: ok(99) });
    await flush();
    expect(h.childSends).toHaveLength(0);
    h.watcher.dispose();
  });

  it('wall-clock fallback on the slow timer for a CLI without usage', async () => {
    const h = harness({ children: [child({ cliType: 'codex' })] });
    h.watcher.arm('c1', true);
    h.publish({ c1: { state: 'unavailable', reason: 'not-claude' } });
    h.watcher.sync();
    await vi.advanceTimersByTimeAsync(19 * MIN);
    expect(h.childSends).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(h.childSends).toHaveLength(1);
    expect(h.childSends[0].text).toContain('reason="time"');
    h.watcher.dispose();
  });

  it('forgets closed tabs on sync', async () => {
    const h = harness({ children: [child()] });
    h.watcher.arm('c1', true);
    h.state.children = [];
    h.watcher.sync();
    h.state.children = [child()];
    h.publish({ c1: ok(99) });
    await flush();
    expect(h.childSends).toHaveLength(0);
    h.watcher.dispose();
  });
});
