// How often a screen goes to a Discord or Slack channel. The clock is vitest's.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Terminal } from 'xterm';
import { resetChatMirrorForTest, setChatMirrorProjects } from './chatMirror';
import { enqueueDiscordOutput } from './discordMirror';
import { setTerminalStatesGetter, type MirrorState } from './remoteMirror';
import { enqueueSlackOutput } from './slackMirror';

const DISCORD = '100000000000000001';
const SLACK = 'C0000001';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock('../hooks/useKV', () => ({ kvGet: async () => 'tok-of-t1' }));
vi.mock('../config/ConfigContext', () => ({ getConfigSnapshot: () => ({ agent: {
  discordEnabled: true, discordMirrorCommands: true, discordMirrorOutput: true,
  discordAllowedChannels: [{ channelId: '100000000000000001', commands: false, allowedUserIds: [] }],
  discordMirrorChannels: ['100000000000000001'],
  slackEnabled: true, slackMirrorCommands: true, slackMirrorOutput: true,
  slackAllowedChannels: [{ channelId: 'C0000001', commands: false, allowedUserIds: [] }],
  slackMirrorChannels: ['C0000001'],
} }) }));

beforeEach(() => {
  vi.useFakeTimers();
  resetChatMirrorForTest();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  setTerminalStatesGetter(() => new Map());
  setChatMirrorProjects(() => []);
  vi.useRealTimers();
});

const start = (tab: object) => {
  const rows = ['0'];
  const term = { rows: 1, cols: 80, buffer: { active: { baseY: 0, getLine: () => ({ isWrapped: false, translateToString: () => rows[0] }) } } } as unknown as Terminal;
  const states = new Map<string, MirrorState>([['t1', { term }]]);
  setTerminalStatesGetter(() => states);
  setChatMirrorProjects(() => [{ icon: 'P', displayName: 'web', terminals: [{ id: 't1', name: 'one', ...tab }] }]);
  const from = Date.now();
  const sent: Array<{ at: number; line: string }> = [];
  mocks.invoke.mockImplementation(async (_: string, args: { text: string }) => { sent.push({ at: Date.now() - from, line: args.text.split('\n')[2] }); });
  return { rows, sent };
};

it.each([
  ['discord', enqueueDiscordOutput, { discordChannelId: DISCORD }],
  ['slack', enqueueSlackOutput, { slackChannelId: SLACK }],
] as const)('%s: a screen that changes all the time goes out every 30 s, the newest one', async (_, output, tab) => {
  const { rows, sent } = start(tab);
  for (let i = 1; i <= 900; i++) {
    rows[0] = String(i);
    output('t1', '');
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(sent.map((s) => Math.round(s.at / 1000))).toEqual([5, 35, 65]);
  // What was on the screen then, not what was there when the wait began.
  for (const { at, line } of sent) expect(Math.abs(Number(line) - at / 100)).toBeLessThanOrEqual(1);
  // The last change is not lost.
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sent).toHaveLength(4);
  expect(sent[3].line).toBe('900');
});

it('after a quiet time the next screen goes out as soon as before', async () => {
  const { rows, sent } = start({ slackChannelId: SLACK });
  enqueueSlackOutput('t1', '');
  await vi.advanceTimersByTimeAsync(60_000);
  rows[0] = 'new';
  enqueueSlackOutput('t1', '');
  await vi.advanceTimersByTimeAsync(1500);
  expect(sent.map((s) => s.at)).toEqual([1500, 61_500]);
});
