import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLink } from '../terminal/agentRelay';
import { createAgentUsagePoller, useAgentUsage, type AgentUsage, type AgentUsagePoller } from '../terminal/agentUsage';
import { AgentList, type AgentRow } from './AgentList';
import { isPopoutContext } from './popout';
import { makeT } from './strings';
import { asBudgetMark, asUsage, budgetMarkView, launchLabel, usageLine, usageTargetsOf, usageTotal, usageTotalView } from './usage';

afterEach(cleanup);

const SID = '0f6b7c1e-1d2a-4b3c-8d4e-5f6a7b8c9d0e';
const link = (childId: string, parentId: string): AgentLink => ({ childId, parentId, createdAt: 1, lastNotifiedTurn: 0 });

const ok = (requests: number, total: number, extra: Partial<Extract<AgentUsage, { state: 'ok' }>> = {}): AgentUsage => ({
  state: 'ok',
  requests,
  contextTokens: 45_200,
  tokens: { input: 1_000, cacheWrite: 20_000, cacheRead: total - 21_500, output: 500, total },
  subagentRequests: 0,
  subagentTokens: 0,
  compactions: 0,
  lastRequestAt: null,
  caughtUp: true,
  ...extra,
});

const notFound = (misses: number): AgentUsage => ({ state: 'error', error: 'session record not found', notFound: true, misses, lasting: misses >= 4 });

const row = (id: string, usage?: AgentUsage, extra: Partial<AgentRow> = {}): AgentRow => ({
  id, name: id, cli: 'claude', status: 'idle', open: true,
  held: { claimed: 0, blocked: 0, review: 0, seqs: [] }, activity: [], usage, ...extra,
});

describe('usageTargetsOf', () => {
  it('should_take_relay_tabs_with_their_work_dir_or_the_projects', () => {
    const links = new Map([['c1', link('c1', 'lead')]]);
    const projects = [{
      workDir: '/repo',
      terminals: [
        { id: 'lead', cliType: 'claude', claudeSessionId: SID, lastWorkDir: '/repo/sub' },
        { id: 'c1', cliType: 'codex' },
        { id: 'plain', cliType: 'claude', claudeSessionId: SID },
      ],
    }];
    expect(usageTargetsOf(links, projects)).toEqual([
      { terminalId: 'lead', cliType: 'claude', claudeSessionId: SID, cwd: '/repo/sub' },
      { terminalId: 'c1', cliType: 'codex', claudeSessionId: undefined, cwd: '/repo' },
    ]);
  });

  it('should_have_no_targets_without_relay_links', () => {
    expect(usageTargetsOf(new Map(), [{ workDir: '/r', terminals: [{ id: 'a', cliType: 'claude' }] }])).toEqual([]);
  });
});

describe('usageTotal', () => {
  it('should_sum_only_agents_with_numbers_and_count_the_rest', () => {
    const total = usageTotal([ok(10, 100_000), { state: 'unavailable', reason: 'not-claude' }, ok(2, 50_000), undefined, { state: 'pending' }]);
    expect(total).toEqual({ counted: 2, of: 4, unavailable: 1, requests: 12, tokens: 150_000 });
  });

  it('should_be_null_when_no_agent_has_an_entry', () => {
    expect(usageTotal([undefined, undefined])).toBeNull();
  });

  it('should_never_show_a_zero_total_for_unknown_usage', () => {
    // Still reading: no total line.
    expect(usageTotalView(usageTotal([{ state: 'pending' }, notFound(1), { state: 'unavailable', reason: 'not-claude' }]))).toBeNull();
    // Nobody will ever report: "not available".
    expect(usageTotalView(usageTotal([{ state: 'unavailable', reason: 'not-claude' }, notFound(4)]))).toBe('na');
    expect(usageTotalView(usageTotal([ok(1, 10)]))).toBe('sum');
    expect(usageTotalView(null)).toBeNull();
  });
});

describe('asUsage', () => {
  it('should_refuse_malformed_entries_from_the_popout_context', () => {
    expect(asUsage('x')).toBeUndefined();
    expect(asUsage({ state: 'ok', requests: 1 })).toBeUndefined();
    expect(asUsage({ state: 'unavailable', reason: 'nope' })).toBeUndefined();
    expect(asUsage({ state: 'ok', requests: 1, contextTokens: null, compactions: 0, tokens: { input: 1, cacheWrite: 0, cacheRead: 0, output: 0, total: 'x' } })).toBeUndefined();
    expect(asUsage(ok(1, 30_000))).toEqual(ok(1, 30_000));
  });
});

describe('launchLabel', () => {
  it('should_join_model_and_effort', () => {
    expect(launchLabel('opus', 'high')).toBe('opus · high');
    expect(launchLabel(undefined, 'low')).toBe('low');
    expect(launchLabel()).toBe('');
  });
});

describe('AgentList usage', () => {
  const en = makeT('en');
  const ko = makeT('ko');

  it('should_show_numbers_not_available_and_a_partial_total', () => {
    const rows = [
      row('lead', ok(12, 1_234_567, { compactions: 2 }), { model: 'opus', effort: 'high' }),
      row('codex', { state: 'unavailable', reason: 'not-claude' }, { cli: 'codex' }),
      row('fresh', notFound(1)),
    ];
    render(<AgentList rows={rows} now={Date.now()} locale="en" t={en} onJump={() => {}} />);
    expect(screen.getByText('12 requests · context 45.2k · 1.2M tokens used · compacted 2×')).toBeTruthy();
    expect(screen.getByText('usage not available').closest('button')?.getAttribute('title')).toContain('Only Claude tabs report usage.');
    expect(screen.getByText('no usage yet')).toBeTruthy();
    expect(screen.getByText(/opus · high/)).toBeTruthy();
    const total = screen.getByTestId('ts-usage-total');
    expect(total.textContent).toBe('Team: 12 requests · 1.2M tokens used1 of 3 agents counted');
    // Never 0 for an agent that cannot be read.
    expect(screen.queryByText(/^0 requests/)).toBeNull();
  });

  it('should_put_the_token_breakdown_in_the_tooltip', () => {
    render(<AgentList rows={[row('a', ok(3, 121_500))]} now={Date.now()} locale="en" t={en} onJump={() => {}} />);
    const line = screen.getByText('3 requests · context 45.2k · 121k tokens used');
    // One tooltip per row: the breakdown rides on the row, not on the line.
    expect(line.getAttribute('title')).toBeNull();
    expect(line.closest('button')?.getAttribute('title')).toContain('Tokens used: input 1k · cache write 20k · cache read 100k · output 500');
    expect(screen.getByTestId('ts-usage-total').textContent).toBe('Team: 3 requests · 121k tokens used');
  });

  it('should_use_plain_korean', () => {
    render(<AgentList rows={[row('a', ok(3, 121_500)), row('b', { state: 'unavailable', reason: 'no-session' })]} now={Date.now()} locale="ko" t={ko} onJump={() => {}} />);
    expect(screen.getByText('요청 3번 · 지금 대화 크기 45.2k · 쓴 토큰 121k')).toBeTruthy();
    expect(screen.getByText('사용량 볼 수 없음')).toBeTruthy();
    expect(screen.getByTestId('ts-usage-total').textContent).toBe('팀 합계: 요청 3번 · 쓴 토큰 121k에이전트 2개 중 1개만 셈');
  });

  it('should_show_no_usage_line_or_total_before_anything_was_read', () => {
    render(<AgentList rows={[row('a'), row('b')]} now={Date.now()} locale="en" t={en} onJump={() => {}} />);
    expect(screen.queryByTestId('ts-usage-total')).toBeNull();
    expect(document.querySelector('.ts-usage')).toBeNull();
  });

  it('should_show_no_zero_total_while_reading_and_not_available_when_none_report', () => {
    render(<AgentList rows={[row('a', { state: 'pending' }), row('b', notFound(2))]} now={Date.now()} locale="en" t={en} onJump={() => {}} />);
    expect(screen.queryByTestId('ts-usage-total')).toBeNull();
    expect(screen.queryByText(/^Team: 0/)).toBeNull();
    cleanup();
    render(<AgentList rows={[row('a', { state: 'unavailable', reason: 'not-claude' }), row('b', notFound(4))]} now={Date.now()} locale="ko" t={ko} onJump={() => {}} />);
    expect(screen.getByTestId('ts-usage-total').textContent).toBe('사용량 볼 수 없음');
  });

  it('should_say_no_usage_yet_for_a_few_reads_then_not_available_with_the_reason', () => {
    expect(usageLine(notFound(1), en)).toMatchObject({ text: 'no usage yet', numbers: false });
    expect(usageLine(notFound(3), en).text).toBe('no usage yet');
    const lasting = usageLine(notFound(4), en);
    expect(lasting.text).toBe('usage not available');
    expect(lasting.title).toBe('The conversation record of this tab was not found after several tries.\nsession record not found');
    const other = usageLine({ state: 'error', error: 'session record is not a file', notFound: false, misses: 0, lasting: true }, ko);
    expect(other).toMatchObject({ text: '사용량 볼 수 없음', title: '이 탭의 대화 기록을 읽지 못했어요.\nsession record is not a file' });
    // Context unknown after a compaction: a dash, never 0.
    expect(usageLine(ok(2, 30_000, { contextTokens: null, compactions: 1 }), en).text).toBe('2 requests · context – · 30k tokens used · compacted 1×');
  });

  it('should_mark_numbers_still_growing_while_a_long_record_is_read', () => {
    render(<AgentList rows={[row('a', ok(3, 121_500, { caughtUp: false }))]} now={Date.now()} locale="en" t={en} onJump={() => {}} />);
    expect(screen.getByText('3 requests · context 45.2k · 121k tokens used…')).toBeTruthy();
  });
});

describe('useAgentUsage retain wiring', () => {
  const fakePoller = () => {
    const release = vi.fn();
    const p: AgentUsagePoller = {
      setTargets: vi.fn(),
      retain: vi.fn(() => release),
      subscribe: vi.fn(() => () => {}),
      get: () => new Map(),
      refresh: async () => {},
      isActive: () => false,
      dispose: vi.fn(),
    };
    return { p, release };
  };

  it('should_hold_the_poller_only_while_team_status_is_shown', () => {
    const { p, release } = fakePoller();
    const { rerender, unmount } = renderHook(({ active }) => useAgentUsage(p, [], active), { initialProps: { active: false } });
    expect(p.retain).not.toHaveBeenCalled();
    rerender({ active: true });
    expect(p.retain).toHaveBeenCalledTimes(1);
    rerender({ active: true });
    expect(p.retain).toHaveBeenCalledTimes(1);
    rerender({ active: false });
    expect(release).toHaveBeenCalledTimes(1);
    rerender({ active: true });
    unmount();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('should_not_rerender_the_host_when_a_poll_brings_the_same_numbers', async () => {
    vi.useFakeTimers();
    try {
      const raw = { requests: 3, contextTokens: 10, inputTokens: 1, cacheWriteTokens: 2, cacheReadTokens: 3, outputTokens: 4, totalTokens: 10, subagentRequests: 0, subagentTokens: 0, compactions: 0, lastRequestAt: null, caughtUp: true };
      const read = vi.fn(async () => raw);
      const poller = createAgentUsagePoller({ read, getHomeDir: async () => '/h', getClaudeConfigDir: async () => null, now: () => Date.now() }, { pollMs: 1000 });
      const targets = [{ terminalId: 'a', cliType: 'claude', claudeSessionId: SID, cwd: '/w' }];
      let renders = 0;
      renderHook(() => { renders += 1; return useAgentUsage(poller, targets, true); });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      const afterFirstRead = renders;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(read.mock.calls.length).toBeGreaterThanOrEqual(10);
      expect(renders).toBe(afterFirstRead);
      poller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('should_apply_targets_by_key_not_by_array_identity', () => {
    const { p } = fakePoller();
    const a = [{ terminalId: 'a', cliType: 'claude', claudeSessionId: SID, cwd: '/w' }];
    const { rerender } = renderHook(({ targets }) => useAgentUsage(p, targets, false), { initialProps: { targets: a } });
    rerender({ targets: [{ ...a[0] }] });
    expect(p.setTargets).toHaveBeenCalledTimes(1);
    rerender({ targets: [{ ...a[0], cwd: '/other' }] });
    expect(p.setTargets).toHaveBeenCalledTimes(2);
  });
});

describe('pop-out context', () => {
  it('should_carry_member_usage_to_the_popout_window', () => {
    const ctx = {
      team: 't1', nonce: 1, projectId: 'p', projectTeamIds: ['t1'], locale: 'en', surface: 'neutral',
      theme: { bg: '#000', text: '#fff', accent: '#09f', font: 'mono', light: false }, staleMs: 1, mainPinned: false,
      members: [{ id: 'c1', name: 'c1', status: 'idle', open: true, usage: ok(1, 30_000), model: 'opus' }],
      limits: { depth: { used: 0, max: 2 }, total: { used: 0, max: 12 }, children: { used: 0, max: 6, perParent: [] } },
    };
    const sent = JSON.parse(JSON.stringify(ctx));
    expect(isPopoutContext(sent)).toBe(true);
    expect(asUsage(sent.members[0].usage)).toEqual(ok(1, 30_000));
  });
});

describe('budget mark (R3)', () => {
  const row = (budget?: unknown): AgentRow => ({
    id: 'c1', name: 'impl', status: 'working', open: true,
    held: { claimed: 0, blocked: 0, review: 0, seqs: [] }, activity: [], budget: budget as AgentRow['budget'],
  });

  it('should_show_the_wrap_up_mark_with_the_reason_in_the_tooltip', () => {
    render(<AgentList rows={[row({ reason: 'requests', used: 41, limit: 40, delivered: true })]} now={0} locale="en" t={makeT('en')} onJump={() => {}} />);
    const mark = screen.getByTestId('ts-budget');
    expect(mark.textContent).toContain('asked to wrap up');
    // The reason rides on the row's own tooltip, so two tooltips never overlap.
    expect(mark.getAttribute('title')).toBeNull();
    expect(mark.closest('button')?.getAttribute('title')).toMatch(/request budget \(41 of 40\)/);
  });

  it('should_say_when_the_note_could_not_be_typed_and_show_context_compactly', () => {
    const v = budgetMarkView({ reason: 'context', used: 210_000, limit: 200_000, delivered: false }, makeT('ko'));
    expect(v.text).toBe('마무리 요청 못 함');
    expect(v.title).toContain('리드에게만');
    expect(v.title).not.toContain('210000');
  });

  it('should_show_nothing_without_a_valid_mark', () => {
    render(<AgentList rows={[row(), row({ reason: 'bogus', used: 1, limit: 1 })].map((r, i) => ({ ...r, id: `c${i}` }))} now={0} locale="en" t={makeT('en')} onJump={() => {}} />);
    expect(screen.queryByTestId('ts-budget')).toBeNull();
    expect(asBudgetMark({ reason: 'time', used: '3', limit: 20 })).toBeUndefined();
  });
});
