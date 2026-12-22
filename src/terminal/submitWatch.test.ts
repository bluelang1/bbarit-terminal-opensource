import { beforeEach, describe, expect, it } from 'vitest';
import {
  SUBMIT_START_GRACE_MS,
  forgetTerminal,
  noteAgentSubmit,
  noteSubmitWatchStatus,
  pruneSubmitWatch,
  resetSubmitWatch,
  submitNotStarted,
  submitWatching,
} from './submitWatch';

const T0 = 1_000_000;
const LATE = T0 + SUBMIT_START_GRACE_MS;

describe('submitWatch', () => {
  beforeEach(() => resetSubmitWatch());

  it('reports a submit that did not start once the grace time passed', () => {
    noteAgentSubmit('t1', T0, 'idle');
    expect(submitNotStarted('t1', T0, 'idle')).toBe(false);
    expect(submitNotStarted('t1', LATE - 1, 'idle')).toBe(false);
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(true);
    expect(submitNotStarted('t2', LATE, 'idle')).toBe(false);
  });

  it('a finished agent (done) that got new input is watched too', () => {
    noteAgentSubmit('t1', T0, 'done');
    expect(submitNotStarted('t1', LATE, 'done')).toBe(true);
  });

  it('never reports a tab without OSC 7501, but does once its first report is idle', () => {
    // The first brief can be typed from the welcome screen, before any report.
    noteAgentSubmit('t1', T0, undefined);
    expect(submitNotStarted('t1', LATE, undefined)).toBe(false);
    noteSubmitWatchStatus('t1', { state: 'idle' });
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(true);
  });

  it.each(['working', 'blocked'] as const)('%s proves it started', (state) => {
    noteAgentSubmit('t1', T0, 'idle');
    noteSubmitWatchStatus('t1', { state });
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);
  });

  it.each(['idle', 'done'] as const)('a repeated %s report does not', (state) => {
    noteAgentSubmit('t1', T0, 'done');
    noteSubmitWatchStatus('t1', { state });
    expect(submitNotStarted('t1', LATE, state)).toBe(true);
  });

  it('does not watch input typed while the agent is busy (Claude queues it)', () => {
    for (const busy of ['working', 'blocked'] as const) {
      noteAgentSubmit('t1', T0, 'idle');
      noteAgentSubmit('t1', T0 + 1, busy);
      expect(submitNotStarted('t1', LATE + 1, 'done')).toBe(false);
    }
  });

  it('is never true while the tab is working or blocked', () => {
    noteAgentSubmit('t1', T0, 'idle');
    expect(submitNotStarted('t1', LATE, 'working')).toBe(false);
    expect(submitNotStarted('t1', LATE, 'blocked')).toBe(false);
  });

  it('ignores reports parsed from replayed output', () => {
    noteAgentSubmit('t1', T0, 'idle');
    noteSubmitWatchStatus('t1', { state: 'working', replaying: true });
    noteSubmitWatchStatus('t1', { state: 'idle', cleared: true, replaying: true });
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(true);
  });

  it('forgets a tab whose agent ended or restarted, or that was closed', () => {
    noteAgentSubmit('t1', T0, 'idle');
    noteSubmitWatchStatus('t1', { state: 'idle', cleared: true });
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);

    noteAgentSubmit('t1', T0, 'idle');
    forgetTerminal('t1');
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);

    noteAgentSubmit('t1', T0, 'idle');
    noteAgentSubmit('t2', T0, 'idle');
    pruneSubmitWatch(new Set(['t2']));
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);
    expect(submitNotStarted('t2', LATE, 'idle')).toBe(true);
  });

  it('submitWatching is true from the submit until the tab starts or is forgotten', () => {
    expect(submitWatching('t1', 'idle')).toBe(false);
    noteAgentSubmit('t1', T0, 'done');
    expect(submitWatching('t1', 'done')).toBe(true);
    expect(submitWatching('t1', undefined)).toBe(false);
    expect(submitWatching('t1', 'working')).toBe(false);
    noteSubmitWatchStatus('t1', { state: 'working' });
    // The turn may be over by the next look: the watch stays cleared.
    expect(submitWatching('t1', 'done')).toBe(false);
  });

  it('a second submit restarts the grace time', () => {
    noteAgentSubmit('t1', T0, 'idle');
    noteAgentSubmit('t1', T0 + 5000, 'idle');
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);
    expect(submitNotStarted('t1', LATE + 5000, 'idle')).toBe(true);
  });
});
