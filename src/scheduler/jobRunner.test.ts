// Which tab a scheduled job is typed into, and when a one-time job is over. With the real input gate.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentPresenceOf, agentQuitToShell, setAgentPresenceHost } from '../terminal/agentPresence';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from '../terminal/claudeSubmitKey';
import { attachInputBox, confirmInputBoxEmpty, notePoppedOut } from '../terminal/inputBox';
import { autoInputRefusalMessage, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from '../terminal/inputGate';
import type { AgentTabState } from '../terminal/programStatus';
import { handleProgramStatusOsc, handleShellIntegrationOsc, type ProgramStatusHost } from '../terminal/programStatusHandler';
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
/** The state of the program in the tab, for the tests that use `tell`. */
let told: ProgramStatusHost = { writeToPty: () => {} };

const writeTo = (id: string) => (data: string) => { written[id] = (written[id] ?? '') + data; };
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const newRunner = () => createJobRunner({
  jobs: () => jobs, setJobs: (update) => { jobs = update(jobs); }, tabs: () => tabs, activeTerminalId: () => ACTIVE,
  hasWriter: (id) => shown.has(id), isPoppedOut: (id) => poppedOut.has(id), hasAgentQuit: () => agentQuitToShell(told), writeTo,
  notify: (title, body) => { notices.push(`${title}: ${body}`); },
});
const tick = () => { jobs = tickSchedulerJobs(jobs, Date.now(), (job) => runner.startDue(job)); };
const once = (more: Partial<ScheduledJob> = {}): ScheduledJob => (
  { ...createJob('deploy', { kind: 'once', at: Date.now() - 1 }, undefined, OWN), id: 'once', ...more }
);
const often = (more: Partial<ScheduledJob> = {}) => once({ id: 'often', schedule: { kind: 'interval', everyMs: 600_000 }, ...more });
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
  jobs = []; written = {}; notices = []; state = 'idle'; isAgentKnown = true; told = { writeToPty: () => {} };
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
    expect(jobs[0]).toMatchObject({ enabled: true });
    expect(jobs[0].lastRun).toBeUndefined();
    expect(jobs[0].nextRun).toBeGreaterThan(Date.now());
    bringBack();
    confirmInputBoxEmpty(OWN);
    await settle(20_000);
    expect(written).toEqual({});
    await settle(60_000);
    tick();
    await settle();
    expect(written).toEqual({ [OWN]: `deploy${key}` });
    expect(jobs[0].lastRun).toEqual(expect.any(String));
  });
});

/** Behind a draft for a while, then the list changes, then the box is free. */
describe.each<[string, () => ScheduledJob, (job: ScheduledJob) => void]>([
  ['a due one-time job', () => once(), tick],
  ['a due recurring job', () => often(), tick],
  ['Run now of a recurring job', () => often({ nextRun: Date.now() + 9_000_000 }), (job) => runner.runNow(job)],
  ['Run now of a one-time job that is not due', () => once({ schedule: { kind: 'once', at: Date.now() + 9_000_000 }, nextRun: Date.now() + 9_000_000 }), (job) => runner.runNow(job)],
])('%s that waits behind a draft', (_what, make, start) => {
  const waitThen = async (change: () => void) => {
    draft('abc');
    jobs = [make()];
    start(jobs[0]);
    await settle(15_000);
    change();
    await settle();
    confirmInputBoxEmpty(OWN);
    await settle(20_000);
  };

  it('is typed when nothing has changed', async () => {
    await waitThen(() => {});
    expect(written).toEqual({ [OWN]: 'abcdeploy\r' });
  });

  it('is not typed once it is deleted, and says nothing', async () => {
    await waitThen(() => { jobs = []; });
    expect([written, notices, jobs]).toEqual([{ [OWN]: 'abc' }, [], []]);
  });

  it('is not typed once it is paused, and says nothing', async () => {
    await waitThen(() => { jobs = jobs.map((job) => ({ ...job, enabled: false })); });
    expect([written, notices]).toEqual([{ [OWN]: 'abc' }, []]);
    expect(jobs[0].enabled).toBe(false);
    expect(jobs[0].lastRun).toBeUndefined();
  });

  it('is not typed with its old command once that was edited, and stays on', async () => {
    await waitThen(() => { jobs = jobs.map((job) => ({ ...job, command: 'test' })); });
    expect(written).toEqual({ [OWN]: 'abc' });
    expect(jobs[0].enabled).toBe(true);
    expect(jobs[0].lastRun).toBeUndefined();
    // A one-time job that is due says nothing: it still comes.
    expect(notices).toEqual(jobs[0].waiting ? [] : [`${REFUSED}: deploy — 기다리는 동안 명령이 바뀌어 보내지 않았습니다`]);
    // The new one is typed at its time: at once for a one-time job that is due.
    jobs = [{ ...jobs[0], nextRun: Date.now() - 1 }];
    tick();
    await settle();
    expect(written).toEqual({ [OWN]: 'abctest\r' });
  });
});

it('Run now of a recurring job that is paused types it, unless it is deleted meanwhile', async () => {
  jobs = [often({ enabled: false })];
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  await settle();
  expect(written).toEqual({ [OWN]: 'deploy\r' });
  draft('abc');
  runner.runNow(jobs[0]);
  await settle();
  jobs = [];
  confirmInputBoxEmpty(OWN);
  await settle(20_000);
  expect(written).toEqual({ [OWN]: 'deploy\rabc' });
});

it.each<[string, (job: ScheduledJob) => void]>([
  ['due', tick], ['Run now', (job) => runner.runNow(job)],
])('a recurring job, %s, is marked as run when it was typed, not when the gate refuses it or while it waits', async (_what, start) => {
  jobs = [often()];
  state = 'blocked';
  start(jobs[0]);
  await settle(15_000);
  expect([written, notices]).toEqual([{}, [`${REFUSED}: deploy — ${autoInputRefusalMessage('blocked')}`]]);
  expect(jobs[0].lastRun).toBeUndefined();
  state = 'idle';
  draft('abc');
  jobs = [often()];
  start(jobs[0]);
  await settle(15_000);
  expect(jobs[0].lastRun).toBeUndefined();
  confirmInputBoxEmpty(OWN);
  await settle();
  expect(written).toEqual({ [OWN]: 'abcdeploy\r' });
  expect(Date.now() - Date.parse(jobs[0].lastRun ?? '')).toBeLessThan(5_000);
});

it('Run now of a one-time job just before the timer comes for it types it once', async () => {
  jobs = [once()];
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  tick();
  await settle(8_000);
  tick();
  await settle(15_000);
  expect(written).toEqual({ [OWN]: 'deploy\r' });
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: expect.any(String) });
});

describe('Run now of a one-time job that is not due yet', () => {
  const soon = () => once({ schedule: { kind: 'once', at: Date.now() + 20_000 }, nextRun: Date.now() + 20_000 });

  it('is its run when its time comes while it waits behind a draft: typed once, and over', async () => {
    draft('abc');
    jobs = [soon()];
    expect(runner.runNow(jobs[0]).ok).toBe(true);
    for (let i = 0; i < 3; i += 1) { await settle(15_000); tick(); }
    expect([written, notices]).toEqual([{ [OWN]: 'abc' }, []]);
    expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
    expect(jobs[0].lastRun).toBeUndefined();
    expect(runner.runNow(jobs[0])).toMatchObject({ ok: false, error: expect.stringContaining('waiting already') });
    confirmInputBoxEmpty(OWN);
    await settle(20_000);
    tick(); restart(); tick();
    await settle(20_000);
    expect(written).toEqual({ [OWN]: 'abcdeploy\r' });
    expect(jobs[0]).toMatchObject({ enabled: false, lastRun: expect.any(String) });
    expect(jobs[0].waiting).toBeUndefined();
  });

  it('is one more run when it was typed before its time: it stays on, also over a restart', async () => {
    jobs = [soon()];
    runner.runNow(jobs[0]);
    await settle();
    expect(written).toEqual({ [OWN]: 'deploy\r' });
    expect(jobs[0]).toMatchObject({ enabled: true, lastRun: expect.any(String) });
    expect(jobs[0].waiting).toBeUndefined();
    // Its time comes while the tab is in another window, so it is only saved as waiting.
    popOut();
    await settle(20_000);
    tick(); restart();
    expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
    bringBack();
    confirmInputBoxEmpty(OWN);
    tick();
    await settle();
    expect(written).toEqual({ [OWN]: 'deploy\rdeploy\r' });
    expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined });
  });

  it('leaves the job to the timer when it is refused after its time has come', async () => {
    draft('abc');
    jobs = [soon()];
    runner.runNow(jobs[0]);
    await settle(30_000);
    tick();
    state = 'blocked';
    confirmInputBoxEmpty(OWN);
    await settle();
    expect(notices).toEqual([`${REFUSED}: deploy — ${autoInputRefusalMessage('blocked')}`]);
    expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
    expect(jobs[0].lastRun).toBeUndefined();
    state = 'idle';
    tick();
    await settle();
    expect(written).toEqual({ [OWN]: 'abcdeploy\r' });
    expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined });
  });
});

it('Run now of a one-time job that is over types it again, and it stays off', async () => {
  jobs = [once({ enabled: false })];
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  await settle();
  tick();
  await settle(15_000);
  expect(written).toEqual({ [OWN]: 'deploy\r' });
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: expect.any(String) });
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

it('Run now of a waiting job whose tab is popped out before it is typed says so, and the job waits on', async () => {
  draft('abc');
  jobs = [once({ waiting: WAITING })];
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  await settle();
  popOut();
  await settle(20_000);
  expect([written, notices]).toEqual([{ [OWN]: 'abc' }, [`${REFUSED}: deploy — ${autoInputRefusalMessage('elsewhere')}`]]);
  expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
});

/** What the program in the tab has told: `state=…` is OSC 7501, `A` and `C` are OSC 133. */
const tell = (...sequences: string[]) => {
  told = { writeToPty: () => {} };
  for (const data of sequences) (/^[A-D]/.test(data) ? handleShellIntegrationOsc : handleProgramStatusOsc)(told, data, { onChange: () => {} });
  setAgentPresenceHost(() => agentPresenceOf(told));
};

it.each([
  ['that marks prompts only', ['A']], ['that marks command starts, too', ['A', 'C']],
])('Run now of a waiting job types it for an agent that never reports, in a shell %s', async (_what, sequences) => {
  tabs = [{ id: OWN, cliType: 'codex' }];
  tell(...sequences);
  jobs = [once({ waiting: WAITING })];
  tick();
  await settle(15_000);
  expect(written).toEqual({});
  expect(runner.runNow(jobs[0]).ok).toBe(true);
  await settle(15_000);
  expect([written, notices]).toEqual([{ [OWN]: 'deploy\r' }, []]);
  expect(jobs[0]).toMatchObject({ enabled: false, waiting: undefined, lastRun: expect.any(String) });
});

it.each([
  ['reported', ['state=working', 'A']], ['never reported', ['A', 'C', 'D;0', 'A']],
])('Run now of a job that waits for an agent is refused in the shell that is left of one that %s', async (_what, sequences) => {
  jobs = [once({ waiting: WAITING })];
  tell(...sequences);
  expect(runner.runNow(jobs[0])).toMatchObject({ ok: false, notice: expect.stringContaining('에이전트가 끝나'), error: expect.stringContaining('shell') });
  await settle(20_000);
  expect(written).toEqual({});
  expect(jobs[0]).toMatchObject({ enabled: true, waiting: WAITING });
  // One that was for the shell is typed there.
  jobs = [once({ waiting: { ...WAITING, forAgent: false } })];
  expect(runner.runNow(jobs[0]).ok).toBe(true);
});

it('a job without a tab of its own goes to the active tab', async () => {
  jobs = [once({ terminalId: undefined })];
  tick();
  await settle(15_000);
  expect(written).toEqual({ [ACTIVE]: 'deploy\r' });
});

it.each([
  ['closed', () => { tabs = tabs.filter((tab) => tab.id !== OWN); }, 'disposed'],
  ['not started', () => {}, 'no-writer'],
] as const)('a job whose own tab is %s is refused, and not typed into the active tab', async (_what, change, reason) => {
  shown.delete(OWN);
  change();
  jobs = [once(), often()];
  expect(runner.runNow(jobs[1])).toMatchObject({ ok: false, reason });
  tick();
  await settle(15_000);
  expect(written).toEqual({});
  expect(notices).toEqual([0, 1].map(() => `${REFUSED}: deploy — ${autoInputRefusalMessage(reason)}`));
  expect(jobs.map((job) => [job.enabled, job.lastRun])).toEqual([[false, undefined], [true, undefined]]);
});

describe('a tab that is closed while its jobs wait behind a draft', () => {
  const CLOSED = autoInputRefusalMessage('disposed');
  /** As the app does it: the input gate forgets the tab, too. */
  const closeTab = async () => {
    const { disposeInputGate } = await import('../terminal/inputGate');
    disposeInputGate(OWN);
    shown.delete(OWN); tabs = tabs.filter((tab) => tab.id !== OWN);
  };

  it('gets nothing: a due one-time job is off, a recurring one stays on, and neither is marked as run', async () => {
    draft('abc');
    jobs = [once(), often({ command: 'pull' })];
    tick();
    await settle(15_000);
    await closeTab();
    await settle(20_000);
    expect(written).toEqual({ [OWN]: 'abc' });
    expect([...notices].sort()).toEqual([`${REFUSED}: deploy — ${CLOSED}`, `${REFUSED}: pull — ${CLOSED}`]);
    expect(jobs.map((job) => [job.enabled, job.waiting, job.lastRun])).toEqual([[false, undefined, undefined], [true, undefined, undefined]]);
  });

  it.each<[string, boolean, () => ScheduledJob]>([
    ['that waited for it is off', false, () => once({ waiting: WAITING })],
    ['that is not due yet stays on', true, () => once({ nextRun: Date.now() + 9_000_000 })],
  ])('gets nothing from Run now either: a one-time job %s', async (_what, isOn, make) => {
    draft('abc');
    jobs = [make()];
    runner.runNow(jobs[0]);
    await settle(15_000);
    await closeTab();
    await settle(20_000);
    expect([written, notices]).toEqual([{ [OWN]: 'abc' }, [`${REFUSED}: deploy — ${CLOSED}`]]);
    expect([jobs[0].enabled, jobs[0].waiting, jobs[0].lastRun]).toEqual([isOn, undefined, undefined]);
  });

  it('gets nothing when the last project is closed: an empty list of tabs is a closed tab too', async () => {
    draft('abc');
    jobs = [once()];
    tick();
    await settle();
    await closeTab();
    tabs = [];
    await settle(20_000);
    expect([written, notices]).toEqual([{ [OWN]: 'abc' }, [`${REFUSED}: deploy — ${CLOSED}`]]);
    expect([jobs[0].enabled, jobs[0].lastRun]).toEqual([false, undefined]);
  });
});

it('without any terminal a job is refused', () => {
  shown.clear();
  expect(runner.runNow(once({ terminalId: undefined }))).toEqual({ ok: false, error: 'no live terminal to run the command in' });
});
