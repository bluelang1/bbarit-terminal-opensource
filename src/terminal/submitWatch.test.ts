import { beforeEach, describe, expect, it } from 'vitest';
import { formatAgentBrief, wrapAgentMessage } from './agentRelay';
import type { AgentTabState } from './programStatus';
import {
  SUBMIT_START_GRACE_MS,
  SUBMIT_WATCH_EXPIRE_MS,
  forgetTerminal,
  noteAgentSubmit,
  noteSubmitWatchStatus,
  pruneSubmitWatch,
  resetSubmitWatch,
  shouldWatchSubmit,
  submitNotStarted,
  submitWatching,
  type AgentSubmit,
} from './submitWatch';

const T0 = 1_000_000;
const LATE = T0 + SUBMIT_START_GRACE_MS;

const submitOf = (state: AgentTabState | undefined, over: Partial<AgentSubmit> = {}): AgentSubmit => ({
  ok: true, cliType: 'claude', state, text: 'fix the test', ...over,
});

describe('shouldWatchSubmit', () => {
  it('watches a successful submit into a resting Claude tab that reports its status', () => {
    expect(shouldWatchSubmit(submitOf('idle'))).toBe(true);
    expect(shouldWatchSubmit(submitOf('done'))).toBe(true);
  });

  it('does not watch a refused submit, another CLI, a busy tab or a tab without a state', () => {
    expect(shouldWatchSubmit(submitOf('idle', { ok: false }))).toBe(false);
    expect(shouldWatchSubmit(submitOf('idle', { cliType: 'codex' }))).toBe(false);
    expect(shouldWatchSubmit(submitOf('idle', { cliType: undefined }))).toBe(false);
    expect(shouldWatchSubmit(submitOf('working'))).toBe(false);
    expect(shouldWatchSubmit(submitOf('blocked'))).toBe(false);
    // Never reported, or popped out into another window.
    expect(shouldWatchSubmit(submitOf(undefined))).toBe(false);
  });

  it('does not watch a slash command (a local one reports nothing), judged on the text as typed', () => {
    expect(shouldWatchSubmit(submitOf('idle', { text: wrapAgentMessage('/model opus') }))).toBe(false);
    expect(shouldWatchSubmit(submitOf('idle', { text: '  \n/clear' }))).toBe(false);
    expect(shouldWatchSubmit(submitOf('idle', { text: formatAgentBrief({ prompt: '/model opus', cliType: 'claude' }) }))).toBe(false);
    // Wrapped, it is a message to the agent, not a command.
    expect(shouldWatchSubmit(submitOf('idle', { text: wrapAgentMessage('/model opus', 't1', 'lead') }))).toBe(true);
    expect(shouldWatchSubmit(submitOf('idle', { text: formatAgentBrief({ prompt: '/model opus', cliType: 'claude', parentId: 't1' }) }))).toBe(true);
    expect(shouldWatchSubmit(submitOf('idle', { text: 'read src/a.ts' }))).toBe(true);
  });
});

describe('submitWatch', () => {
  beforeEach(() => resetSubmitWatch());

  it('reports a submit that did not start once the grace time passed', () => {
    noteAgentSubmit('t1', T0, submitOf('idle'));
    expect(submitNotStarted('t1', T0, 'idle')).toBe(false);
    expect(submitNotStarted('t1', LATE - 1, 'idle')).toBe(false);
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(true);
    expect(submitNotStarted('t2', LATE, 'idle')).toBe(false);
  });

  it('a finished agent (done) that got new input is watched too', () => {
    noteAgentSubmit('t1', T0, submitOf('done'));
    expect(submitNotStarted('t1', LATE, 'done')).toBe(true);
  });

  it.each(['working', 'blocked'] as const)('%s proves it started', (state) => {
    noteAgentSubmit('t1', T0, submitOf('idle'));
    noteSubmitWatchStatus('t1', { state });
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);
  });

  it.each(['idle', 'done'] as const)('a repeated %s report does not', (state) => {
    noteAgentSubmit('t1', T0, submitOf('done'));
    noteSubmitWatchStatus('t1', { state });
    expect(submitNotStarted('t1', LATE, state)).toBe(true);
  });

  it('a newer submit that is not watched ends the earlier watch; a refused one leaves it', () => {
    const unwatched = [submitOf('working'), submitOf('blocked'), submitOf(undefined), submitOf('idle', { text: '/model opus' })];
    for (const submit of unwatched) {
      noteAgentSubmit('t1', T0, submitOf('idle'));
      noteAgentSubmit('t1', T0 + 1, submit);
      expect(submitWatching('t1', T0 + 1, 'idle')).toBe(false);
    }
    noteAgentSubmit('t1', T0, submitOf('idle'));
    noteAgentSubmit('t1', T0 + 1, submitOf('idle', { ok: false }));
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(true);
  });

  it('is never true while the tab is working or blocked, or has no state', () => {
    noteAgentSubmit('t1', T0, submitOf('idle'));
    for (const state of ['working', 'blocked', undefined] as const) {
      expect(submitNotStarted('t1', LATE, state)).toBe(false);
      expect(submitWatching('t1', T0, state)).toBe(false);
    }
  });

  it('a popped-out tab that worked there is not flagged after Bring Back', () => {
    // Sent while popped out: this window has no state for the tab, so nothing is watched.
    noteAgentSubmit('t1', T0, submitOf(undefined));
    noteSubmitWatchStatus('t1', { state: 'working', replaying: true });
    noteSubmitWatchStatus('t1', { state: 'done', replaying: true });
    expect(submitNotStarted('t1', LATE, 'done')).toBe(false);

    // Sent before the pop-out: replayed reports are ignored, the finished replay ends the watch.
    noteAgentSubmit('t1', T0, submitOf('idle'));
    noteSubmitWatchStatus('t1', { state: 'working', replaying: true });
    noteSubmitWatchStatus('t1', { state: 'done', replaying: true });
    expect(submitNotStarted('t1', LATE, 'done')).toBe(true);
    forgetTerminal('t1');
    expect(submitNotStarted('t1', LATE, 'done')).toBe(false);
  });

  it('forgets a tab whose agent ended or restarted, or that was closed', () => {
    noteAgentSubmit('t1', T0, submitOf('idle'));
    noteSubmitWatchStatus('t1', { state: 'idle', cleared: true });
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);

    noteAgentSubmit('t1', T0, submitOf('idle'));
    noteAgentSubmit('t2', T0, submitOf('idle'));
    pruneSubmitWatch(new Set(['t2']));
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);
    expect(submitNotStarted('t2', LATE, 'idle')).toBe(true);
  });

  it('expires: a person may have deleted the stuck text by hand', () => {
    noteAgentSubmit('t1', T0, submitOf('idle'));
    expect(submitNotStarted('t1', T0 + SUBMIT_WATCH_EXPIRE_MS - 1, 'idle')).toBe(true);
    expect(submitNotStarted('t1', T0 + SUBMIT_WATCH_EXPIRE_MS, 'idle')).toBe(false);
    expect(submitWatching('t1', T0 + SUBMIT_WATCH_EXPIRE_MS, 'idle')).toBe(false);
  });

  it('submitWatching is true from the submit until the tab starts', () => {
    expect(submitWatching('t1', T0, 'idle')).toBe(false);
    noteAgentSubmit('t1', T0, submitOf('done'));
    expect(submitWatching('t1', T0, 'done')).toBe(true);
    noteSubmitWatchStatus('t1', { state: 'working' });
    // The turn may be over by the next look: the watch stays cleared.
    expect(submitWatching('t1', T0 + 500, 'done')).toBe(false);
  });

  it('a second submit restarts the grace time', () => {
    noteAgentSubmit('t1', T0, submitOf('idle'));
    noteAgentSubmit('t1', T0 + 5000, submitOf('idle'));
    expect(submitNotStarted('t1', LATE, 'idle')).toBe(false);
    expect(submitNotStarted('t1', LATE + 5000, 'idle')).toBe(true);
  });
});
