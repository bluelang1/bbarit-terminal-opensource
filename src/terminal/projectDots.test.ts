import { describe, expect, it } from 'vitest';
import { PROJECT_DOTS_MAX, projectDots, projectDotsSummaryTitle } from './projectDots';
import type { AgentTabState } from './programStatus';

const labels: Record<AgentTabState, string> = { working: 'Working', blocked: 'Waiting', done: 'Done', idle: 'Idle' };

describe('project list dots', () => {
  it('should_show_one_dot_per_tab_up_to_five_tabs', () => {
    expect(PROJECT_DOTS_MAX).toBe(5);
    expect(projectDots([])).toEqual({ mode: 'each' });
    expect(projectDots(['idle', 'blocked', 'blocked', 'working', 'idle'])).toEqual({ mode: 'each' });
  });

  it('should_switch_to_a_count_and_one_dot_per_state_from_six_tabs', () => {
    const dots = projectDots(['idle', 'blocked', 'working', 'blocked', 'idle', 'working', 'idle']);
    expect(dots).toEqual({
      mode: 'summary',
      total: 7,
      // Two tabs waiting for approval give ONE entry; urgent states come first.
      states: [
        { state: 'blocked', count: 2 },
        { state: 'working', count: 2 },
        { state: 'idle', count: 3 },
      ],
    });
  });

  it('should_leave_out_states_no_tab_is_in', () => {
    const dots = projectDots(['idle', 'idle', 'idle', 'idle', 'idle', 'done']);
    expect(dots.mode === 'summary' && dots.states.map((s) => s.state)).toEqual(['done', 'idle']);
  });

  it('should_never_need_more_than_four_dots', () => {
    const many = Array.from({ length: 40 }, (_, i) => (['idle', 'blocked', 'working', 'done'] as AgentTabState[])[i % 4]);
    const dots = projectDots(many);
    expect(dots.mode === 'summary' && dots.states.length).toBe(4);
  });

  it('should_explain_the_summary_in_a_multi_line_tooltip', () => {
    const dots = projectDots(['blocked', 'blocked', 'working', 'idle', 'idle', 'idle']);
    if (dots.mode !== 'summary') throw new Error('expected a summary');
    expect(projectDotsSummaryTitle(dots, labels)).toBe('6 terminals\nWaiting: 2\nWorking: 1\nIdle: 3');
  });
});
