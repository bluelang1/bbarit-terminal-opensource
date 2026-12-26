// Discord and Slack mirroring from terminal output to the host's send command, through the shared engine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from 'xterm';
import { inCodeBlock, resetChatMirrorForTest, setChatMirrorProjects, splitLongScreen } from './chatMirror';
import { enqueueDiscordCommand, enqueueDiscordOutput } from './discordMirror';
import { clearRemoteTimers, setTerminalStatesGetter, type MirrorState } from './remoteMirror';
import { enqueueSlackCommand, enqueueSlackOutput } from './slackMirror';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), agent: {} as Record<string, unknown>, token: 'tok-of-t1' }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock('../hooks/useKV', () => ({ kvGet: async () => mocks.token }));
vi.mock('../config/ConfigContext', () => ({ getConfigSnapshot: () => ({ agent: mocks.agent }) }));

const IDS = { discord: ['100000000000000001', '100000000000000002'], slack: ['C0000001', 'C0000002'] } as const;
const allow = (ids: readonly string[]) => ids.map((channelId) => ({ channelId, commands: false, allowedUserIds: [] }));

const SERVICES = [
  { service: 'discord', output: enqueueDiscordOutput, command: enqueueDiscordCommand, limit: 2000 },
  { service: 'slack', output: enqueueSlackOutput, command: enqueueSlackCommand, limit: 3900 },
] as const;

beforeEach(() => {
  vi.useFakeTimers();
  resetChatMirrorForTest();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.token = 'tok-of-t1';
  mocks.agent = {};
  for (const { service } of SERVICES) {
    Object.assign(mocks.agent, {
      [`${service}Enabled`]: true,
      [`${service}MirrorCommands`]: true,
      [`${service}MirrorOutput`]: true,
      [`${service}AllowedChannels`]: allow(IDS[service]),
      [`${service}MirrorChannels`]: [...IDS[service]],
    });
  }
});
afterEach(() => {
  setTerminalStatesGetter(() => new Map());
  setChatMirrorProjects(() => []);
  vi.useRealTimers();
});

describe.each(SERVICES)('$service', ({ service, output, command, limit }) => {
  const [first, second] = IDS[service];

  /** One tab linked to `first`; `show` prints `rows`, `sent` is what the host was asked to send. */
  function tab(rows: string[]) {
    const state: MirrorState = {
      term: { get rows() { return rows.length; }, buffer: { active: { baseY: 0, getLine: (i: number) => ({ translateToString: () => rows[i] ?? '' }) } } } as unknown as Terminal,
    };
    const states = new Map([['t1', state]]);
    const link = { id: 't1', name: 'one', [`${service}ChannelId`]: first as string };
    setTerminalStatesGetter(() => states);
    setChatMirrorProjects(() => [{ icon: 'P', displayName: 'web', terminals: [link] }]);
    return {
      state, states, link,
      // Longer than the 30 s between two screens (chatMirrorPace.test.ts).
      show: async () => { output('t1', ''); await vi.advanceTimersByTimeAsync(40_000); },
      sent: () => mocks.invoke.mock.calls.map(([, args]) => ({ to: args.channelId ?? args.channel, text: args.text as string })),
    };
  }

  it('the linked channel gets the screen in a code block, columns kept', async () => {
    const t = tab(['  NAME   AGE', '  web    3d']);
    await t.show();
    expect(mocks.invoke.mock.calls[0][0]).toBe(`${service}_send_message`);
    expect(t.sent()).toEqual([{ to: first, text: '[P web / one]\n```\n  NAME   AGE\n  web    3d\n```' }]);
  });

  it('a change below keeps its indent too', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', ''];
    const t = tab(rows);
    await t.show();
    rows[6] = '    x  1';
    await t.show();
    expect(t.sent()[1].text).toBe('[P web / one]\n```\n    x  1\n```');
  });

  it.each([
    ['the channel did not opt in (the default)', () => { mocks.agent[`${service}MirrorChannels`] = []; }],
    ['the channel is not allowed', () => { mocks.agent[`${service}AllowedChannels`] = []; }],
    ['the integration is off', () => { mocks.agent[`${service}Enabled`] = false; }],
    ['there is no link', () => { setChatMirrorProjects(() => []); }],
    ['there is no bot token', () => { mocks.token = ''; }],
  ])('nothing is sent when %s', async (_, change) => {
    const t = tab(['secret']);
    change();
    await t.show();
    command('t1', 'ls');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('a permission taken away while the screen waits counts', async () => {
    const t = tab(['one']);
    output('t1', '');
    await vi.advanceTimersByTimeAsync(1000);
    mocks.agent[`${service}MirrorChannels`] = [];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toEqual([]);
  });

  it('replayed output sends nothing, the first new output after it does', async () => {
    const t = tab(['old']);
    t.state.replayingOutput = true;
    await t.show();
    t.state.replayingOutput = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toEqual([]);
    await t.show();
    expect(t.sent()).toHaveLength(1);
  });

  it('a screen waiting to go out is not sent during a replay', async () => {
    const t = tab(['old']);
    output('t1', '');
    t.state.replayingOutput = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toEqual([]);
  });

  it('a link moved to another channel: that one gets the whole screen', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'one'];
    const t = tab(rows);
    await t.show();
    Object.assign(t.link, { [`${service}ChannelId`]: second });
    rows[6] = 'two';
    await t.show();
    expect(t.sent()[1]).toEqual({ to: second, text: '[P web / one]\n```\na\nb\nc\nd\ne\nf\ntwo\n```' });
  });

  it('a lost screen is sent again', async () => {
    const t = tab(['one']);
    mocks.invoke.mockRejectedValueOnce({ kind: 'failed', message: 'x' });
    await t.show();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toHaveLength(2);
    expect(t.sent()[1]).toEqual(t.sent()[0]);
  });

  it('a long screen: two messages, each a whole code block that the host does not split', async () => {
    const t = tab(Array.from({ length: 90 }, (_, i) => `${i} ${'x'.repeat(100)}`));
    await t.show();
    expect(t.sent()).toHaveLength(2);
    for (const { text } of t.sent()) {
      expect(text.length).toBeLessThanOrEqual(limit);
      expect(text).toMatch(/^\[P web \/ one\]\n```\n[^`]*\n```$/);
    }
    // The top first, then the bottom, only whole rows, and how many are missing in between.
    const [top, bottom] = t.sent().map(({ text }) => text.split('\n').slice(2, -1));
    const missing = Number(top.pop()!.match(/^… (\d+) lines left out …$/)![1]);
    const numbers = [...top, ...bottom].map((row) => Number(row.match(/^(\d+) x{100}$/)![1]));
    expect(missing).toBeGreaterThan(0);
    expect(numbers).toEqual([...Array(90).keys()].filter((i) => i < top.length || i >= top.length + missing));
  });

  it('the bottom of a long screen is not sent before the top has arrived', async () => {
    const t = tab(Array.from({ length: 90 }, (_, i) => `${i} ${'x'.repeat(100)}`));
    let arrived = () => {};
    mocks.invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { arrived = resolve; }));
    await t.show();
    expect(t.sent()).toHaveLength(1);
    arrived();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(2);
  });

  it('a newer screen waits until both parts of the long one before it are out', async () => {
    const rows = Array.from({ length: 90 }, (_, i) => `${i} ${'x'.repeat(100)}`);
    const t = tab(rows);
    let arrived = () => {};
    mocks.invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { arrived = resolve; }));
    await t.show();
    rows.splice(0, rows.length, 'newer');
    await t.show();
    expect(t.sent()).toHaveLength(1);
    arrived();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(3);
    expect(t.sent()[1].text).toContain('\n89 x');
    expect(t.sent()[2].text).toContain('\nnewer\n');
  });

  it('a screen that was lost does not hold up the next one', async () => {
    const rows = Array.from({ length: 90 }, (_, i) => `${i} ${'x'.repeat(100)}`);
    const t = tab(rows);
    let lost = () => {};
    mocks.invoke.mockImplementationOnce(() => new Promise<void>((_, reject) => { lost = () => reject(new Error('x')); }));
    await t.show();
    rows.splice(0, rows.length, 'newer');
    await t.show();
    lost();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(2);
    expect(t.sent()[1].text).toContain('\nnewer\n');
  });

  it('a submitted command goes out ina code block, cut to one message, its secrets hidden first', async () => {
    const t = tab(['$']);
    command('t1', 'ls *.ts *.js');
    command('t1', `export OPENAI_API_KEY=${'k'.repeat(9000)}`);
    command('t1', 'x'.repeat(9000));
    await vi.advanceTimersByTimeAsync(0);
    const texts = t.sent().map((m) => m.text);
    expect(texts.slice(0, 2)).toEqual(['[P web / one]\n```\n$ ls *.ts *.js\n```', '[P web / one]\n```\n$ export OPENAI_API_KEY=***\n```']);
    expect(texts[2].length).toBeLessThanOrEqual(limit);
    expect(texts[2]).toMatch(/x\n```$/);
  });

  it('a closed tab sends nothing more', async () => {
    const t = tab(['one']);
    output('t1', '');
    clearRemoteTimers(t.state);
    t.states.delete('t1');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('splitLongScreen', () => {
  it('says nothing is missing when both parts together hold everything', () => {
    const rows = Array.from({ length: 12 }, () => 'x'.repeat(9));
    const parts = splitLongScreen(rows.join('\n'), 100);
    expect(parts.join('\n').split('\n')).toEqual(rows);
  });

  it('one missing line is one line', () => {
    const rows = ['a', 'b', 'c'].map((c) => c.repeat(55));
    expect(splitLongScreen(rows.join('\n'), 100)).toEqual([`${rows[0]}\n… 1 line left out …`, rows[2]]);
  });

  it('a line longer than a message is cut, with a mark', () => {
    const parts = splitLongScreen('0123456789'.repeat(50), 100);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatch(/^0123.* …$/);
    expect(parts[1]).toMatch(/^… .*6789$/);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(100);
  });
});

it('text cannot leave its code block, and half a character is dropped', () => {
  expect(inCodeBlock('', 'a ```` b')).toBe("```\na '''` b\n```");
  expect(inCodeBlock('[x] ', '\uDE00ok😀\uD83D')).toBe('[x]\n```\nok😀\n```');
});
