import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_APPROVE_DELAY_MS, createAutoApprove, MAX_AUTO_APPROVALS, nextChoice,
  type AutoApproveDeps, type AutoApproveRefusal, type LiveAgentStatus,
} from './autoApprove';

const DIALOG = `
 Bash command

   ls

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for: ls:*
   3. No
`;

const T = 't1';

function setup() {
  const live = new Map<string, LiveAgentStatus>();
  const world = {
    screen: DIALOG as string | null,
    lastHumanAt: 0,
    refusal: null as AutoApproveRefusal | null,
    /** Between the call and the write, like a wait in the gate. */
    beforeWrite: () => {},
  };
  const written: string[] = [];
  const press = vi.fn<AutoApproveDeps['press']>(async (id, stillWanted) => {
    world.beforeWrite();
    if (!stillWanted()) return false;
    written.push(id);
    return true;
  });
  const auto = createAutoApprove({
    now: () => Date.now(),
    after: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    live: (id) => live.get(id),
    readScreen: () => world.screen,
    lastHumanAt: () => world.lastHumanAt,
    // Another value after each input is all it has to be.
    humanInputs: () => world.lastHumanAt,
    refusal: () => world.refusal,
    press,
  });
  const report = (state: LiveAgentStatus['state'], kind?: string, { id = T, replaying = false } = {}) => {
    if (!replaying) live.set(id, { state, kind });
    auto.noteStatus({ terminalId: id, state, kind, replaying });
  };
  return { auto, world, live, written, press, report };
}

const wait = (ms = AUTO_APPROVE_DELAY_MS + 50) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('what is answered', () => {
  it('nothing while everything is off, which is how it starts', async () => {
    const { auto, written, report } = setup();
    expect(auto.isGlobalOn()).toBe(false);
    expect(auto.tab(T)).toEqual({ choice: 'follow', applies: false, refusal: null, count: 0 });
    report('blocked', 'permission');
    await wait();
    expect(written).toEqual([]);
  });

  it('a permission request, a moment after the report', async () => {
    const { auto, written, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    await wait(AUTO_APPROVE_DELAY_MS - 1);
    expect(written).toEqual([]);
    await wait(1);
    expect(written).toEqual([T]);
    expect(auto.tab(T).count).toBe(1);
    expect(auto.totals()).toEqual({ approved: 1, left: 0 });
  });

  it.each(['question', 'auth', undefined])('never the kind %s', async (kind) => {
    const { auto, press, report } = setup();
    auto.setGlobal(true);
    auto.setChoice(T, 'on');
    report('blocked', kind);
    await wait();
    expect(press).not.toHaveBeenCalled();
    expect(auto.totals()).toEqual({ approved: 0, left: 0 });
  });

  it.each(['question', 'auth', undefined])('not when the kind has become %s by the time of the press', async (kind) => {
    const { auto, press, live, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    live.set(T, { state: 'blocked', kind });
    await wait();
    expect(press).not.toHaveBeenCalled();
  });

  it('not a dialog of another shape: that one is left to the user and counted', async () => {
    const { auto, world, press, report } = setup();
    auto.setGlobal(true);
    world.screen = ' Which one?\n ❯ 1. A\n   2. B\n';
    report('blocked', 'permission');
    await wait();
    expect(press).not.toHaveBeenCalled();
    expect(auto.totals()).toEqual({ approved: 0, left: 1 });
  });

  it('not without a screen to look at', async () => {
    const { auto, world, press, report } = setup();
    auto.setGlobal(true);
    world.screen = null;
    report('blocked', 'permission');
    await wait();
    expect(press).not.toHaveBeenCalled();
  });
});

describe('the switches', () => {
  it.each([
    [false, 'follow', false], [false, 'on', true], [false, 'off', false],
    [true, 'follow', true], [true, 'on', true], [true, 'off', false],
  ] as const)('global %s and tab %s: %s', async (global, choice, answered) => {
    const { auto, written, report } = setup();
    auto.setGlobal(global);
    auto.setChoice(T, choice);
    expect(auto.tab(T).applies).toBe(answered);
    report('blocked', 'permission');
    await wait();
    expect(written.length).toBe(answered ? 1 : 0);
  });

  it('leaves a dialog that was already open when it was switched on', async () => {
    const { auto, written, report } = setup();
    report('blocked', 'permission');
    auto.setGlobal(true);
    report('blocked', 'permission');
    await wait();
    expect(written).toEqual([]);
  });

  it('switched off during the wait: nothing is pressed', async () => {
    const { auto, written, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    auto.setGlobal(false);
    await wait();
    expect(written).toEqual([]);
    expect(auto.totals().left).toBe(0);
  });

  it('counts per tab since it was switched on', async () => {
    const { auto, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    await wait();
    auto.setChoice(T, 'on');
    expect(auto.tab(T).count).toBe(1);
    auto.setGlobal(false);
    expect(auto.tab(T).count).toBe(1);
    auto.setChoice(T, 'off');
    auto.setChoice(T, 'on');
    expect(auto.tab(T).count).toBe(0);
    auto.setChoice(T, 'follow');
    auto.setGlobal(true);
    expect(auto.tab(T).count).toBe(0);
    expect(auto.totals().approved).toBe(1);
  });

  it('forgets a closed tab, and presses nothing for it', async () => {
    const { auto, written, report } = setup();
    auto.setChoice(T, 'on');
    report('blocked', 'permission');
    auto.dropTab(T);
    await wait();
    expect(written).toEqual([]);
    expect(auto.tab(T)).toEqual({ choice: 'follow', applies: false, refusal: null, count: 0 });
  });

  it('goes round the choices, first to the one that changes something', () => {
    expect(['follow', 'on', 'off'].map((c) => nextChoice(c as 'follow', false))).toEqual(['on', 'off', 'follow']);
    expect(['follow', 'off', 'on'].map((c) => nextChoice(c as 'follow', true))).toEqual(['off', 'on', 'follow']);
  });

  it('tells its listeners', async () => {
    const { auto, report } = setup();
    const heard = vi.fn();
    const stop = auto.subscribe(heard);
    auto.setGlobal(true);
    expect(heard).toHaveBeenCalledTimes(1);
    report('blocked', 'permission');
    await wait();
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    auto.setGlobal(false);
    expect(heard).toHaveBeenCalledTimes(2);
  });
});

describe('once per dialog', () => {
  it('does not press again while the tab stays blocked', async () => {
    const { auto, written, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    await wait();
    report('blocked', 'permission');
    await wait();
    expect(written).toEqual([T]);
    report('working');
    report('blocked', 'permission');
    await wait();
    expect(written).toEqual([T, T]);
  });

  it('nothing when the user answered during the wait', async () => {
    const { auto, press, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    report('working');
    await wait();
    expect(press).not.toHaveBeenCalled();
    expect(auto.totals().left).toBe(0);
  });

  it('a new dialog during the wait gets its own wait', async () => {
    const { auto, written, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    await wait(300);
    report('working');
    report('blocked', 'permission');
    await wait(200);
    expect(written).toEqual([]);
    await wait(200);
    expect(written).toEqual([T]);
  });

  it('nothing when the user typed since it came, not even later', async () => {
    const { auto, world, written, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    world.lastHumanAt = Date.now();
    await wait();
    report('blocked', 'permission');
    await wait(10_000);
    expect(written).toEqual([]);
    expect(auto.totals().left).toBe(1);
  });

  it('nothing when the user typed since it came and the clock was set back meanwhile', async () => {
    const { auto, world, written, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    world.lastHumanAt = Date.now() - 60_000;
    await wait(10_000);
    expect(written).toEqual([]);
  });

  it('later when the user typed before it came, unless it was not a known dialog at first', async () => {
    const { auto, world, written, report } = setup();
    auto.setGlobal(true);
    world.lastHumanAt = Date.now() - 1_000;
    world.screen = 'not drawn yet';
    report('blocked', 'permission');
    await wait();
    world.screen = DIALOG;
    await wait(10_000);
    expect(written).toEqual([]);
    report('working');
    world.lastHumanAt = Date.now() - 1_000;
    report('blocked', 'permission');
    await wait(1_999);
    expect(written).toEqual([]);
    await wait(1);
    expect(written).toEqual([T]);
    expect(auto.totals()).toEqual({ approved: 1, left: 1 });
  });

  it.each<[string, (s: ReturnType<typeof setup>) => void]>([
    ['the user typed', ({ world }) => { world.lastHumanAt = Date.now(); }],
    ['the dialog is about another command', ({ world }) => { world.screen = DIALOG.replace('   ls\n', '   rm a\n'); }],
    ['the screen changed', ({ world }) => { world.screen = 'something else'; }],
    ['the dialog asks something else', ({ world }) => { world.screen = DIALOG.replace('proceed', 'make this edit to a.ts'); }],
    ['the kind changed', ({ live }) => { live.set(T, { state: 'blocked', kind: 'question' }); }],
    ['the terminal went away', ({ live }) => { live.delete(T); }],
    ['guests may type now', ({ world }) => { world.refusal = 'guests'; }],
    ['it was switched off', ({ auto }) => { auto.setGlobal(false); }],
    ['the dialog was answered', ({ report }) => { report('working'); }],
  ])('looks again right before the bytes are written: %s', async (_name, change) => {
    const s = setup();
    s.auto.setGlobal(true);
    s.world.beforeWrite = () => change(s);
    s.report('blocked', 'permission');
    await wait();
    expect(s.press).toHaveBeenCalledTimes(1);
    expect(s.written).toEqual([]);
    expect(s.auto.totals().approved).toBe(0);
  });
});

describe('reports that say nothing about now', () => {
  it('a replayed one is never answered, and neither is the same dialog reported live after it', async () => {
    const { auto, press, live, report } = setup();
    auto.setGlobal(true);
    live.set(T, { state: 'blocked', kind: 'permission' });
    report('blocked', 'permission', { replaying: true });
    await wait();
    report('blocked', 'permission');
    await wait();
    expect(press).not.toHaveBeenCalled();
  });

  it('a terminal that is not mounted, or replays its output at the time of the press', async () => {
    const { auto, press, live, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    live.delete(T);
    await wait();
    expect(press).not.toHaveBeenCalled();
  });
});

describe('tabs it is refused for', () => {
  it.each<AutoApproveRefusal>(['noReport', 'guests', 'chat', 'secretary', 'relay', 'starting'])('%s: shown as off, nothing pressed', async (refusal) => {
    const { auto, world, press, report } = setup();
    auto.setGlobal(true);
    auto.setChoice(T, 'on');
    world.refusal = refusal;
    expect(auto.tab(T)).toMatchObject({ applies: false, refusal });
    report('blocked', 'permission');
    await wait();
    expect(press).not.toHaveBeenCalled();
  });

  it('can be switched off, and one that was on stays off when it is no longer refused', async () => {
    const { auto, world, press, report } = setup();
    auto.setGlobal(true);
    auto.setChoice(T, 'on');
    auto.setChoice('t2', 'follow');
    world.refusal = 'guests';
    auto.changed();
    expect(auto.tab(T).choice).toBe('off');
    expect(auto.tab('t2').choice).toBe('follow');
    auto.setChoice('t2', 'off');
    world.refusal = null;
    auto.changed();
    expect([auto.tab(T).applies, auto.tab('t2').applies]).toEqual([false, false]);
    report('blocked', 'permission');
    await wait();
    expect(press).not.toHaveBeenCalled();
    auto.setChoice(T, 'on');
    expect(auto.tab(T).applies).toBe(true);
  });

  it('is switched off by a report too, when nobody told of the change', () => {
    const { auto, world, report } = setup();
    auto.setChoice(T, 'on');
    world.refusal = 'chat';
    report('working');
    world.refusal = null;
    expect(auto.tab(T).choice).toBe('off');
  });

  it('looks at the press, not only at the report', async () => {
    const { auto, world, press, report } = setup();
    auto.setGlobal(true);
    report('blocked', 'permission');
    world.refusal = 'chat';
    await wait();
    expect(press).not.toHaveBeenCalled();
  });
});

describe('the record', () => {
  it('has the time, the tab and the question, without secrets', async () => {
    const { auto, world, report } = setup();
    auto.setGlobal(true);
    world.screen = DIALOG.replace('proceed?', 'make this edit to OPENAI_API_KEY=abcdefgh12345678?');
    report('blocked', 'permission');
    await wait();
    const [entry] = auto.records();
    expect(entry).toMatchObject({ terminalId: T, at: Date.now() - 50 });
    expect(entry.question).toMatch(/^Do you want to make this edit to /);
    expect(entry.question).not.toContain('abcdefgh12345678');
  });

  it('keeps the last ones only', async () => {
    const { auto, report } = setup();
    auto.setGlobal(true);
    for (let i = 0; i < MAX_AUTO_APPROVALS + 5; i += 1) {
      report('blocked', 'permission');
      await wait();
      report('working');
    }
    expect(auto.records().length).toBe(MAX_AUTO_APPROVALS);
    expect(auto.totals().approved).toBe(MAX_AUTO_APPROVALS + 5);
  });

  it('has nothing of a press that did not happen', async () => {
    const { auto, press, report } = setup();
    auto.setGlobal(true);
    press.mockRejectedValueOnce(new Error('x'));
    report('blocked', 'permission');
    await wait();
    expect(auto.records()).toEqual([]);
    expect(auto.totals()).toEqual({ approved: 0, left: 1 });
  });
});
