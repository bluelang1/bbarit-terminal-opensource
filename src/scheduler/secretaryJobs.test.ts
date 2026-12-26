import { describe, expect, it } from 'vitest';
import type { ScheduledJob } from './scheduler';
import { secretaryJobTabs } from './secretaryJobs';

const job = (over: Partial<ScheduledJob>): ScheduledJob => ({
  id: 'j', command: 'run the tests', label: '', schedule: { kind: 'daily', hour: 9, minute: 0 }, nextRun: 1, enabled: true, createdAt: '', ...over,
});

describe('secretaryJobTabs', () => {
  it('has the tabs of the jobs that the secretary made or started', () => {
    expect(secretaryJobTabs([
      job({ terminalId: 'a', bySecretary: true }),
      job({ terminalId: 'b' }),
      job({ terminalId: 'c', bySecretary: true }),
      job({ terminalId: 'a', bySecretary: true }),
    ])).toEqual(['a', 'c']);
  });

  it('keeps the tab of a job that has run, as the agent may still work on it', () => {
    expect(secretaryJobTabs([job({ terminalId: 'a', bySecretary: true, enabled: false, lastRun: '2026-12-26T00:00:00Z' })])).toEqual(['a']);
  });

  it('leaves out a job that is off and never ran, and one without a tab', () => {
    expect(secretaryJobTabs([job({ terminalId: 'a', bySecretary: true, enabled: false }), job({ bySecretary: true })])).toEqual([]);
  });
});
