// Which tab a scheduled job is typed into, and when a one-time job is over. With the real input gate.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentPresenceHost } from '../terminal/agentPresence';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from '../terminal/claudeSubmitKey';
import { attachInputBox, confirmInputBoxEmpty, notePoppedOut } from '../terminal/inputBox';
import { autoInputRefusalMessage, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from '../terminal/inputGate';
import type { AgentTabState } from '../terminal/programStatus';
import { createJobRunner, type JobRunner } from './jobRunner';
import { createJob, normalizeLoadedSchedulerJobs, tickSchedulerJobs, type JobWaiting, type ScheduledJob } from './scheduler';

const OWN = 'own-tab';
const ACTIVE = 'active-tab';
const WAITING: JobWaiting = { terminalId: OWN, forAgent: true };
const REFUSED = '⏰ 스케줄 실행 실패';

let jobs: ScheduledJob[] = [];
let written: Record<string, string> = {};
/** Terminals that the main window shows. */
let shown = new Set<string>();
let poppedOut = new Set<string>();
let tabs: { id: string; cliType?: string }[] = [];
let state: AgentTabState = 'idle';
let isAgentKnown = true;
let notices: string[] = [];
let runner: JobRunner;

const writeTo = (id: string) => (data: string) => { written[id] = (written[id] ?? '') + data; };
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const newRunner = () => createJobRunner({
  jobs: () => jobs, setJobs: (update) => { jobs = update(jobs); }, tabs: () => tabs, activeTerminalId: () => ACTIVE,
  hasWriter: (id) => shown.has(id), isPoppedOut: (id) => poppedOut.has(id), writeTo,
  notify: (title, body) => { notices.push(`${title}: ${body}`); },
});
const tick = () => { jobs = tickSchedulerJobs(jobs, Date.now(), (job) => runner.startDue(job)); };
const once = (more: Partial<ScheduledJob> = {}): ScheduledJob => (
  { ...createJob('deploy', { kind: 'once', at: Date.now() - 1 }, undefined, OWN), id: 'once', ...more }
);
const restart = () => {
  resetInputGate(); connect();
  jobs = normalizeLoadedSchedulerJobs(JSON.parse(JSON.stringify(jobs)), Date.now());
  runner = newRunner();
};
const draft = (text: string) => { for (const key of text) writeHumanInput(OWN, key, writeTo(OWN)); };
const popOut = () => { shown.delete(OWN); poppedOut.add(OWN); notePoppedOut(OWN); };
const bringBack = () => { shown.add(OWN); poppedOut.delete(OWN); attachInputBox(OWN); };
const bindEnterToNewline = () => refreshClaudeSubmitKey(
  async () => ({ chat: { enter: 'chat:newline', 'shift+enter': 'chat:submit' } }), { force: true },
);
function connect() {
  const isRunning = (id: string) => isAgentKnown && shown.has(id);
  setInputGateHost({
    getWriter: (id) => (shown.has(id) ? writeTo(id) : null), getAgentState: (id) => (isRunning(id) ? state : undefined), isAgentRunning: isRunning,
  });
  setInputGateSubmitKeyResolver((id, text) => submitKeyForTerminal({
    cliType: 'claude', state: isRunning(id) ? state : undefined, agentRunning: isRunning(id), text,
  }));
  setAgentPresenceHost((id) => (isRunning(id) ? 'running' : undefined));
}

beforeEach(async () => {
  vi.useFakeTimers();
  // Known, and not changed: Enter sends.
  await refreshClaudeSubmitKey(async () => ({}), { force: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.clear();
  jobs = []; written = {}; notices = []; state = 'idle'; isAgentKnown = true;
  shown = new Set([OWN, ACTIVE]); poppedOut = new Set();
  tabs = [{ id: OWN, cliType: 'claude' }, { id: ACTIVE, cliType: 'claude' }];
  connect();
  confirmInputBoxEmpty(OWN);
  runner = newRunner();
});
afterEach(() => {
  resetInputGate(); resetClaudeSubmitKey(); setAgentPresenceHost(() => undefined);
  localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks();
});

it('a due one-time job is typed once, however often the timer comes, and is over then', async () => {
  draft('abc');
  jobs = [once()];
  tick();
  for (let i = 0; i < 4; i += 1) { await settle(15_000); tick(); }
  expect([written, notices]).toEqual([{ [OWN]: 'abc' }, []]);
  expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
  expect(jobs[0].lastRun).toBeUndefined();
  expect(runner.runNow(jobs[0])).toMatchObject({ ok: false, error: expect.stringContaining('waiting already') });
  confirmInputBoxEmpty(OWN);
  await settle();
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: expect.any(String) });
  tick(); restart(); tick();
  await settle(30_000);
  expect(written).toEqual({ [OWN]: 'abcdeploy\r' });
  expect(notices).toEqual(['⏰ 스케줄 실행: deploy']);
});

it('Run now types a job that waited over a restart into the tab it waited for, once', async () => {
  // An agent that never reports: the timer leaves the job alone.
  isAgentKnown = false;
  jobs = [once({ waiting: WAITING, terminalId: undefined })];
  restart(); tick();
  await settle(30_000);
  expect(written).toEqual({});
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  // Not before it was typed.
  expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
  tick();
  await settle();
  tick();
  await settle(30_000);
  expect(written).toEqual({ [OWN]: 'deploy\r' });
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: expect.any(String) });
});

it('Run now of a waiting job that the gate refuses leaves the job waiting', async () => {
  jobs = [once({ waiting: WAITING })];
  state = 'blocked';
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  await settle();
  expect(written).toEqual({});
  expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
  expect(jobs[0].lastRun).toBeUndefined();
  expect(notices).toEqual([expect.stringContaining(REFUSED)]);
  state = 'idle';
  tick();
  await settle();
  expect(written).toEqual({ [OWN]: 'deploy\r' });
});

it('Run now also types a waiting job that is switched off, and drops one that is switched off meanwhile', async () => {
  jobs = [once({ waiting: WAITING, enabled: false })];
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  await settle();
  expect(written).toEqual({ [OWN]: 'deploy\r' });
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: expect.any(String) });
  draft('abc');
  jobs = [once({ waiting: WAITING })];
  runner.runNow(jobs[0]);
  await settle();
  jobs = [{ ...jobs[0], enabled: false }];
  await settle();
  confirmInputBoxEmpty(OWN);
  await settle(30_000);
  expect(written).toEqual({ [OWN]: 'deploy\rabc' });
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: undefined });
});

it('Run now of a job whose tab was closed says so, and types nothing', async () => {
  jobs = [once({ waiting: WAITING })];
  tabs = tabs.filter((tab) => tab.id !== OWN); shown.delete(OWN);
  expect(runner.runNow(jobs[0])).toMatchObject({ ok: false, reason: 'disposed' });
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: undefined });
  await settle(30_000);
  expect(written).toEqual({});
});

it('a due one-time job that the gate refuses is off, and not marked as run', async () => {
  state = 'blocked';
  jobs = [once()];
  tick();
  await settle();
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: undefined });
  expect(notices).toEqual([expect.stringContaining(REFUSED)]);
});

/** What a tab in another window does not get, whatever its Enter does. */
describe.each([['Enter sends', async () => {}, '\r'], ['Enter is a line break', bindEnterToNewline, '\x1b[13;2u']])('a tab in another window, %s', (_what, bind, key) => {
  beforeEach(bind);

  it('a due one-time job is only saved as waiting, and is typed by the timer once the tab is back and its agent is known', async () => {
    popOut();
    jobs = [once()];
    tick(); tick();
    await settle(60_000);
    expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
    // The app is started again meanwhile: what is saved is all there is.
    restart(); tick();
    // Back, but its saved output is still being replayed: nobody knows yet what runs there.
    isAgentKnown = false;
    bringBack();
    tick();
    await settle(60_000);
    expect([written, notices]).toEqual([{}, []]);
    isAgentKnown = true;
    await settle(60_000);
    // Nothing in memory waits for the agent: only the timer types it.
    expect(written).toEqual({});
    tick();
    await settle();
    expect(written).toEqual({ [OWN]: `deploy${key}` });
    expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: expect.any(String) });
  });

  it('a one-time job that waits behind a draft goes back to waiting when the tab is popped out', async () => {
    draft('abc');
    jobs = [once()];
    tick();
    await settle();
    popOut();
    confirmInputBoxEmpty(OWN);
    await settle(60_000);
    bringBack();
    confirmInputBoxEmpty(OWN);
    await settle(60_000);
    expect([written, notices]).toEqual([{ [OWN]: 'abc' }, []]);
    expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
    expect(jobs[0].lastRun).toBeUndefined();
    tick();
    await settle();
    expect(written).toEqual({ [OWN]: `abcdeploy${key}` });
  });

  it('a due recurring job is refused with a notice, and comes again next time', async () => {
    popOut();
    jobs = [once({ id: 'often', schedule: { kind: 'interval', everyMs: 60_000 } })];
    tick();
    await settle(30_000);
    expect(notices).toEqual([`${REFUSED}: deploy — ${autoInputRefusalMessage('elsewhere')}`]);
    expect(jobs[0].enabled).toBe(true);
    expect(jobs[0].nextRun).toBeGreaterThan(Date.now());
    bringBack();
    confirmInputBoxEmpty(OWN);
    await settle(20_000);
    expect(written).toEqual({});
    await settle(60_000);
    tick();
    await settle();
    expect(written).toEqual({ [OWN]: `deploy${key}` });
  });
});

it('Run now is refused there with the reason, and the job is not marked as run', async () => {
  popOut();
  jobs = [once({ waiting: WAITING }), once({ id: 'daily', schedule: { kind: 'daily', hour: 9, minute: 0 } })];
  for (const job of jobs) {
    expect(runner.runNow(job)).toMatchObject({ ok: false, reason: 'elsewhere', error: expect.stringContaining('another window') });
  }
  await settle(60_000);
  expect(written).toEqual({});
  expect(jobs.map(({ enabled, lastRun }) => [enabled, lastRun])).toEqual([[true, undefined], [true, undefined]]);
  expect(jobs[0].waiting).toEqual(WAITING);
});

it('a job without a tab of its own goes to the active tab, as does one whose tab is not there', async () => {
  jobs = [once({ terminalId: undefined }), once({ id: 'other', command: 'test', terminalId: 'closed-tab' })];
  tick();
  await settle(15_000);
  expect(written).toEqual({ [ACTIVE]: 'deploy\rtest\r' });
  shown.clear();
  expect(runner.runNow(once({ terminalId: undefined }))).toEqual({ ok: false, error: 'no live terminal to run the command in' });
});
