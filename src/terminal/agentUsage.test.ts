import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLink } from './agentRelay';
import {
  agentUsageTargets,
  createAgentUsagePoller,
  formatCompact,
  normalizeUsage,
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
    const u = normalizeUsage(raw(), 99)!;
    expect(u.requests).toBe(3);
    expect(u.contextTokens).toBe(1200);
    expect(u.tokens).toEqual({ input: 10, cacheWrite: 200, cacheRead: 3000, output: 40, total: 3250 });
    expect(u.lastRequestAt).toBe(Date.parse('2026-01-02T03:04:05.000Z'));
    expect(u.at).toBe(99);
    expect(normalizeUsage(raw({ contextTokens: null, lastRequestAt: null, outputTokens: -1 }), 0)).toMatchObject({ contextTokens: null, lastRequestAt: null, tokens: { output: 0 } });
    expect(normalizeUsage('nope', 0)).toBeNull();
  });

  it('should_keep_earlier_numbers_when_a_read_fails', () => {
    const ok = reduceUsage(undefined, { ok: true, raw: raw() }, 1);
    expect(ok.state).toBe('ok');
    const failed = reduceUsage(ok, { ok: false, error: 'session record not readable' }, 2);
    expect(failed).toMatchObject({ state: 'ok', requests: 3, error: 'session record not readable' });
    expect(reduceUsage(undefined, { ok: false, error: 'session record not found' }, 2)).toEqual({ state: 'error', error: 'session record not found' });
    expect(reduceUsage({ state: 'pending' }, { ok: true, raw: { bad: 1 } }, 2)).toEqual({ state: 'error', error: 'unexpected answer' });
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
    expect(read).toHaveBeenCalledWith('/Users/me/.claude/projects/-Users-me-work', SID);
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
    expect(read).toHaveBeenCalledWith('/cfg/projects/-Users-me-work', SID);
    expect(p.get().get('a')).toEqual({ state: 'error', error: 'session record not found' });
  });
});
