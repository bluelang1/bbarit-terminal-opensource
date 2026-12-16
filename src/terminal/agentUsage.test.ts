import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLink } from './agentRelay';
import {
  agentUsageTargets,
  BUSY_ERROR,
  createAgentUsagePoller,
  formatCompact,
  mergeUsageMap,
  normalizeUsage,
  NOT_FOUND_ERROR,
  NOT_FOUND_GRACE,
  reduceUsage,
  usageEligibility,
  usageTargetsKey,
  type AgentUsage,
  type AgentUsageDeps,
  type AgentUsageTarget,
} from './agentUsage';

const SID = '0b7c2a4e-1111-4222-8333-944455556666';
const SID2 = '0b7c2a4e-1111-4222-8333-000000000002';

const raw = (over: Record<string, unknown> = {}) => ({
  requests: 3,
  contextTokens: 1200,
  inputTokens: 10,
  cacheWriteTokens: 200,
  cacheReadTokens: 3000,
  outputTokens: 40,
  totalTokens: 3250,
  subagentRequests: 0,
  subagentTokens: 0,
  compactions: 1,
  lastRequestAt: '2026-01-02T03:04:05.000Z',
  bytesRead: 10,
  fileBytes: 10,
  caughtUp: true,
  ...over,
});

const link = (childId: string, parentId: string): AgentLink => ({ childId, parentId, createdAt: 0, lastNotifiedTurn: 0 });

describe('usageEligibility', () => {
  it('should_mark_non_claude_tabs_unavailable_not_zero', () => {
    expect(usageEligibility({ terminalId: 't', cliType: 'codex', claudeSessionId: SID, cwd: '/w' })).toEqual({ ok: false, reason: 'not-claude' });
    expect(usageEligibility({ terminalId: 't', cliType: 'claude', cwd: '/w' })).toEqual({ ok: false, reason: 'no-session' });
    expect(usageEligibility({ terminalId: 't', cliType: 'claude', claudeSessionId: '../x', cwd: '/w' })).toEqual({ ok: false, reason: 'no-session' });
    expect(usageEligibility({ terminalId: 't', cliType: 'claude', claudeSessionId: SID, cwd: 'ssh://h/w' })).toEqual({ ok: false, reason: 'remote' });
    expect(usageEligibility({ terminalId: 't', cliType: 'claude', claudeSessionId: SID.toUpperCase(), cwd: '/w' })).toEqual({ ok: true, sessionId: SID, cwd: '/w' });
  });
});

describe('agentUsageTargets', () => {
  it('should_pick_relay_children_and_their_leads_only', () => {
    const links = new Map([['c1', link('c1', 'lead')], ['c2', link('c2', 'c1')]]);
    const tabs: AgentUsageTarget[] = ['lead', 'c1', 'c2', 'plain'].map((terminalId) => ({ terminalId }));
    expect(agentUsageTargets(links, tabs).map((t) => t.terminalId)).toEqual(['lead', 'c1', 'c2']);
  });

  it('should_key_on_what_is_read', () => {
    const a = [{ terminalId: 'a', cliType: 'claude', claudeSessionId: SID, cwd: '/w' }];
    expect(usageTargetsKey(a)).toBe(usageTargetsKey([{ ...a[0] }]));
    expect(usageTargetsKey(a)).not.toBe(usageTargetsKey([{ ...a[0], claudeSessionId: SID2 }]));
  });
});

describe('normalizeUsage / reduceUsage', () => {
  it('should_map_the_rust_answer', () => {
    const u = normalizeUsage(raw())!;
    expect(u.requests).toBe(3);
    expect(u.contextTokens).toBe(1200);
    expect(u.tokens).toEqual({ input: 10, cacheWrite: 200, cacheRead: 3000, output: 40, total: 3250 });
    expect(u.lastRequestAt).toBe(Date.parse('2026-01-02T03:04:05.000Z'));
    // No read time: two reads of the same numbers are equal.
    expect(normalizeUsage(raw())).toEqual(u);
    expect(normalizeUsage(raw({ contextTokens: null, lastRequestAt: null, outputTokens: -1 }))).toMatchObject({ contextTokens: null, lastRequestAt: null, tokens: { output: 0 } });
    expect(normalizeUsage('nope')).toBeNull();
  });

  it('should_keep_earlier_numbers_when_a_read_fails', () => {
    const ok = reduceUsage(undefined, { ok: true, raw: raw() });
    expect(ok.state).toBe('ok');
    const failed = reduceUsage(ok, { ok: false, error: 'session record not readable' });
    expect(failed).toMatchObject({ state: 'ok', requests: 3, error: 'session record not readable' });
    expect(reduceUsage(undefined, { ok: false, error: NOT_FOUND_ERROR })).toEqual({ state: 'error', error: NOT_FOUND_ERROR, notFound: true, misses: 1, lasting: false });
    expect(reduceUsage({ state: 'pending' }, { ok: true, raw: { bad: 1 } })).toEqual({ state: 'error', error: 'unexpected answer', notFound: false, misses: 0, lasting: true });
  });

  it('should_turn_not_found_into_lasting_after_the_grace_reads_and_stop_changing', () => {
    let u: AgentUsage = { state: 'pending' };
    const states: boolean[] = [];
    for (let i = 0; i < NOT_FOUND_GRACE + 2; i++) {
      u = reduceUsage(u, { ok: false, error: NOT_FOUND_ERROR });
      states.push(u.state === 'error' && u.lasting);
    }
    expect(states).toEqual([false, false, false, true, true, true]);
    // Capped: once lasting, another miss gives an equal entry (nothing to publish).
    expect(reduceUsage(u, { ok: false, error: NOT_FOUND_ERROR })).toEqual(u);
    // Any other error is lasting at once; a later success clears it.
    expect(reduceUsage({ state: 'pending' }, { ok: false, error: 'session record is not a file' })).toMatchObject({ lasting: true, notFound: false });
    expect(reduceUsage(u, { ok: true, raw: raw() })).toMatchObject({ state: 'ok' });
    // A read that met another read of the same record changes nothing.
    const pending: AgentUsage = { state: 'pending' };
    expect(reduceUsage(pending, { ok: false, error: BUSY_ERROR })).toBe(pending);
  });
});

describe('mergeUsageMap', () => {
  it('should_keep_the_previous_map_and_entries_when_nothing_changed', () => {
    const a = normalizeUsage(raw())!;
    const prev = new Map<string, AgentUsage>([['a', a], ['b', { state: 'pending' }]]);
    expect(mergeUsageMap(prev, new Map<string, AgentUsage>([['a', normalizeUsage(raw())!], ['b', { state: 'pending' }]]))).toBe(prev);
    const changed = mergeUsageMap(prev, new Map<string, AgentUsage>([['a', normalizeUsage(raw())!], ['b', normalizeUsage(raw({ requests: 4 }))!]]));
    expect(changed).not.toBe(prev);
    expect(changed.get('a')).toBe(a);
    // A new order or a dropped tab is a change.
    expect(mergeUsageMap(prev, new Map<string, AgentUsage>([['b', { state: 'pending' }], ['a', a]]))).not.toBe(prev);
    expect(mergeUsageMap(prev, new Map<string, AgentUsage>([['a', a]]))).not.toBe(prev);
  });
});

describe('formatCompact', () => {
  it('should_format_counts_compactly', () => {
    expect(formatCompact(0)).toBe('0');
    expect(formatCompact(999)).toBe('999');
    expect(formatCompact(1000)).toBe('1k');
    expect(formatCompact(1234)).toBe('1.2k');
    expect(formatCompact(12_345)).toBe('12.3k');
    expect(formatCompact(123_456)).toBe('123k');
    expect(formatCompact(999_999)).toBe('999k');
    expect(formatCompact(1_250_000)).toBe('1.2M');
    expect(formatCompact(632_794_944)).toBe('632M');
    expect(formatCompact(2_100_000_000)).toBe('2.1B');
    expect(formatCompact(null)).toBe('–');
    expect(formatCompact(Number.NaN)).toBe('–');
  });
});

describe('createAgentUsagePoller', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const deps = (read: AgentUsageDeps['read']): AgentUsageDeps => ({
    read,
    getHomeDir: async () => '/Users/me',
    getClaudeConfigDir: async () => null,
    now: () => Date.now(),
  });
  const claudeTab = (terminalId: string, sessionId = SID): AgentUsageTarget => ({ terminalId, cliType: 'claude', claudeSessionId: sessionId, cwd: '/Users/me/work' });
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it('should_stay_idle_without_a_holder', async () => {
    const read = vi.fn(async () => raw());
    const p = createAgentUsagePoller(deps(read), { pollMs: 1000 });
    p.setTargets([claudeTab('a'), { terminalId: 'b', cliType: 'codex' }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).not.toHaveBeenCalled();
    expect(p.isActive()).toBe(false);
    // Ineligible tabs are reported right away; eligible ones wait.
    expect(p.get().get('b')).toEqual({ state: 'unavailable', reason: 'not-claude' });
    expect(p.get().get('a')).toEqual({ state: 'pending' });
  });

  it('should_read_the_session_folder_while_held_and_go_idle_when_released', async () => {
    const read = vi.fn(async () => raw());
    const p = createAgentUsagePoller(deps(read), { pollMs: 1000 });
    const seen: AgentUsage[] = [];
    p.subscribe((m) => { const u = m.get('a'); if (u) seen.push(u); });
    p.setTargets([claudeTab('a')]);
    const release = p.retain();
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('/Users/me/.claude/projects/-Users-me-work', SID, '/Users/me/work');
    expect(p.get().get('a')).toMatchObject({ state: 'ok', requests: 3 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    release();
    expect(p.isActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(seen.at(-1)).toMatchObject({ state: 'ok' });
  });

  it('should_keep_polling_while_any_holder_remains', async () => {
    const read = vi.fn(async () => raw());
    const p = createAgentUsagePoller(deps(read), { pollMs: 1000 });
    p.setTargets([claudeTab('a')]);
    const teamStatus = p.retain();
    const budget = p.retain();
    await flush();
    teamStatus();
    teamStatus(); // a second release of the same holder is ignored
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    budget();
    expect(p.isActive()).toBe(false);
  });

  it('should_never_overlap_and_back_off_after_a_slow_read', async () => {
    let active = 0;
    let maxActive = 0;
    const read = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 2000));
      active -= 1;
      return raw();
    });
    const p = createAgentUsagePoller(deps(read), { pollMs: 1000 });
    p.setTargets([claudeTab('a'), claudeTab('b', SID2)]);
    p.retain();
    // Two tabs read one after the other: 4 s, then 3 x 4 s = 12 s wait.
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1500);
    expect(read).toHaveBeenCalledTimes(3);
    expect(maxActive).toBe(1);
  });

  it('should_poll_faster_while_a_record_is_catching_up', async () => {
    let n = 0;
    const read = vi.fn(async () => raw({ caughtUp: ++n >= 3 }));
    const p = createAgentUsagePoller(deps(read), { pollMs: 15_000, catchUpMs: 500 });
    p.setTargets([claudeTab('a')]);
    p.retain();
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('should_start_over_when_a_tab_gets_a_new_session_and_drop_closed_tabs', async () => {
    const read = vi.fn(async (_dir: string, sid: string) => raw({ requests: sid === SID ? 3 : 1 }));
    const p = createAgentUsagePoller(deps(read), { pollMs: 1000 });
    p.setTargets([claudeTab('a'), claudeTab('b')]);
    p.retain();
    await flush();
    expect(p.get().get('a')).toMatchObject({ requests: 3 });
    p.setTargets([claudeTab('a', SID2)]);
    expect(p.get().has('b')).toBe(false);
    expect(p.get().get('a')).toEqual({ state: 'pending' });
    await flush();
    expect(p.get().get('a')).toMatchObject({ requests: 1 });
  });

  it('should_report_read_errors_and_honour_claude_config_dir', async () => {
    const read = vi.fn(async () => { throw 'session record not found'; });
    const p = createAgentUsagePoller({ ...deps(read), getClaudeConfigDir: async () => '/cfg/' }, { pollMs: 1000 });
    p.setTargets([claudeTab('a')]);
    p.retain();
    await flush();
    expect(read).toHaveBeenCalledWith('/cfg/projects/-Users-me-work', SID, '/Users/me/work');
    expect(p.get().get('a')).toEqual({ state: 'error', error: 'session record not found', notFound: true, misses: 1, lasting: false });
  });

  it('should_publish_once_when_polls_return_the_same_numbers', async () => {
    const read = vi.fn(async () => raw());
    const p = createAgentUsagePoller(deps(read), { pollMs: 1000 });
    p.setTargets([claudeTab('a'), { terminalId: 'b', cliType: 'codex' }]);
    const listener = vi.fn();
    p.subscribe(listener);
    p.retain();
    await flush();
    const first = p.get();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(10);
    // pending → ok once; every later poll with the same numbers publishes nothing.
    expect(listener).toHaveBeenCalledTimes(1);
    expect(p.get()).toBe(first);
    // Setting the same targets again (new array) publishes nothing either.
    p.setTargets([claudeTab('a'), { terminalId: 'b', cliType: 'codex' }]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('should_never_run_two_reads_when_released_and_retained_during_a_read', async () => {
    let active = 0;
    let maxActive = 0;
    const read = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 2000));
      active -= 1;
      return raw();
    });
    const p = createAgentUsagePoller(deps(read), { pollMs: 1000 });
    p.setTargets([claudeTab('a')]);
    const r1 = p.retain();
    await vi.advanceTimersByTimeAsync(500);
    r1();
    const r2 = p.retain();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(maxActive).toBe(1);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    r2();
  });
});
