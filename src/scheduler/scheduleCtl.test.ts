import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentPresenceHost } from '../terminal/agentPresence';
import { autoApproveRefusal, dropAutoApproveTab, noteForeignWork, setAutoApproveTerminals, setChatDrivenTabs } from '../terminal/autoApproveHost';
import { resetInputGate, setInputGateHost } from '../terminal/inputGate';
import { scheduleOrigin, typeJob, writeSchedule } from './scheduleCtl';
import type { ScheduledJob } from './scheduler';

const mine: ScheduledJob = {
  id: 'j1', command: 'npm test', label: '', schedule: { kind: 'daily', hour: 9, minute: 0 }, nextRun: 1, enabled: false, createdAt: '',
};
const written: unknown[] = [];

beforeEach(() => {
  written.length = 0;
  setAgentPresenceHost(() => 'running');
  setAutoApproveTerminals({ live: () => undefined, readScreen: () => null, isClaude: () => true });
  setChatDrivenTabs([]);
  setInputGateHost({ getWriter: (id) => () => { written.push(autoApproveRefusal(id)); }, getAgentState: () => 'idle' });
});
afterEach(() => {
  resetInputGate();
  ['t', 'marked'].forEach(dropAutoApproveTab);
  setAutoApproveTerminals(null);
  setAgentPresenceHost(() => undefined);
});

describe('where a job comes from', () => {
  it('is the secretary, whatever caller it names', () => {
    expect(scheduleOrigin(true, 'clean')).toEqual({ bySecretary: true });
  });

  it('is a marked tab, or nobody known while there is a mark', () => {
    expect([scheduleOrigin(false, 'clean'), scheduleOrigin(false, undefined)]).toEqual([{}, {}]);
    noteForeignWork('marked', 'guests');
    expect([scheduleOrigin(false, 'clean'), scheduleOrigin(false, 'marked'), scheduleOrigin(false, undefined)])
      .toEqual([{}, { fromMarked: true }, { fromMarked: true }]);
  });
});

describe('the schedule commands', () => {
  const apply = (cmd: string, request: Record<string, unknown>, origin: ReturnType<typeof scheduleOrigin>, job = mine) => {
    let jobs = [job];
    const run = vi.fn((_job: ScheduledJob) => ({ ok: true }));
    const result = writeSchedule(cmd, request, origin, { jobs, setJobs: (update) => { jobs = update(jobs); }, run });
    return { jobs, run, result };
  };

  it.each([{ bySecretary: true }, { fromMarked: true }] as const)('keep %o on the job', (origin) => {
    expect(apply('schedule.add', { command: '매일 9시에 npm run build', terminalId: 't' }, origin).jobs[1]).toMatchObject({ ...origin, terminalId: 't' });
    expect(apply('schedule.toggle', { jobId: 'j1', enabled: true }, origin).jobs[0]).toMatchObject({ ...origin, enabled: true });
  });

  it.each([{ bySecretary: true }, { fromMarked: true }] as const)('run a job of the user once with %o, and it stays the user\'s', (origin) => {
    const ran = apply('schedule.run', { jobId: 'j1' }, origin);
    expect(ran.run).toHaveBeenCalledWith({ ...mine, ...origin });
    // Not even the time of the run: the job runner notes that once it was typed.
    expect(ran.jobs).toEqual([mine]);
    // One that has an origin of its own keeps that.
    const theirs = apply('schedule.run', { jobId: 'j1' }, {}, { ...mine, fromMarked: true });
    expect(theirs.run).toHaveBeenCalledWith({ ...mine, fromMarked: true });
    expect(theirs.jobs[0]).toMatchObject({ fromMarked: true });
  });

  it('leave a job alone that is on already', () => {
    const on = { ...mine, enabled: true };
    expect(apply('schedule.toggle', { jobId: 'j1', enabled: true }, { fromMarked: true }, on).jobs[0]).not.toHaveProperty('fromMarked');
  });

  it('leave a job of the user alone when they come from the user, or switch it off', () => {
    expect(apply('schedule.toggle', { jobId: 'j1', enabled: true }, {}).jobs[0]).not.toHaveProperty('bySecretary');
    expect(apply('schedule.toggle', { jobId: 'j1', enabled: false }, { bySecretary: true }).jobs[0]).not.toHaveProperty('bySecretary');
    expect(apply('schedule.run', { jobId: 'j1' }, {}).run).toHaveBeenCalledWith(mine);
  });

  it('answer as before', () => {
    expect(apply('schedule.add', { command: '매일 9시에 npm run build' }, {}).result).toMatchObject({ ok: true, command: 'npm run build' });
    expect(apply('schedule.add', { command: 'npm run build' }, {}).result).toMatchObject({ ok: false });
    expect(apply('schedule.run', { jobId: 'x' }, {}).result).toEqual({ ok: false, error: 'job not found: x' });
    expect(apply('schedule.delete', { jobId: 'j1' }, {}).jobs).toEqual([]);
  });
});

describe('typing a job', () => {
  it.each([
    [{ bySecretary: true }, 'secretary'], [{ fromMarked: true }, 'relay'], [{}, null],
  ] as const)('%o: the tab is %s when the text is written', async (origin, refusal) => {
    await typeJob({ ...mine, ...origin }, 't', { source: 'scheduler', origin: 'own', submit: false });
    expect(written).toEqual([refusal]);
  });

  it('marks the tab again when the text is written, however long that waited', async () => {
    const onWriting = vi.fn();
    const typed = typeJob({ ...mine, bySecretary: true }, 't', { source: 'scheduler', origin: 'own', submit: false, onWriting });
    dropAutoApproveTab('t');
    await typed;
    expect(written).toEqual(['secretary']);
    expect(onWriting).toHaveBeenCalledTimes(1);
  });
});
