import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from 'xterm';
import { resetChatMirrorForTest, setChatMirrorProjects } from './chatMirror';
import { discordSendBestEffort } from './discordMirror';
import { enqueueRemoteOutput, flushRemoteScreen, mirrorScreenText, setTerminalStatesGetter, type RemotePlatformConfig } from './remoteMirror';
import { slackSendBestEffort } from './slackMirror';
import type { TerminalState } from './terminalStates';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock('../hooks/useKV', () => ({ kvGet: async () => 'tok-of-t1' }));
vi.mock('../config/ConfigContext', () => ({
  getConfigSnapshot: () => ({ agent: {
    discordAllowedChannels: [{ channelId: '100000000000000001', commands: false, allowedUserIds: [] }],
    slackAllowedChannels: [{ channelId: 'C0000001', commands: false, allowedUserIds: [] }],
    discordEnabled: true,
    slackEnabled: true,
    discordMirrorChannels: ['100000000000000001'],
    slackMirrorChannels: ['C0000001'],
  } }),
}));

const screen = (rows: string[]) => ({
  rows: rows.length,
  buffer: { active: { baseY: 0, getLine: (i: number) => ({ translateToString: () => rows[i] ?? '' }) } },
}) as unknown as Terminal;

function flush(stateKey: RemotePlatformConfig['stateKey'], rows: string[], maxChunkSize = 3900, st: Partial<TerminalState> = {}) {
  const sent: Array<{ text: string; to?: string }> = [];
  const state = Object.assign(st, { term: screen(rows), [stateKey]: { enabled: true, mirrorCommands: true, mirrorOutput: true, chatId: '11' } }) as TerminalState;
  setTerminalStatesGetter(() => new Map([['t1', state]]));
  flushRemoteScreen('t1', { stateKey, maxChunkSize, sendFn: (text, to) => { sent.push({ text, to }); } });
  return { sent, state };
}

afterEach(() => setTerminalStatesGetter(() => new Map()));

describe('mirrorScreenText (what XTerminal sends to Telegram)', () => {
  it('hides every known name, Discord tokens included', () => {
    expect(mirrorScreenText('(thinking)\nDISCORD_BOT_TOKEN=tok-of-t1\n\n\n\nDISCORD_TOKEN = "test"\nPORT=1\n\n'))
      .toBe('DISCORD_BOT_TOKEN=***\n\nDISCORD_TOKEN = ***\nPORT=1');
  });

  it('hides a secret before cutting, so the cut cannot leave a bare value behind', () => {
    // The last 20 characters start inside `tok-of-t1`; cutting first would drop the name and send the value.
    const screen = `TELEGRAM_BOT_TOKEN=tok-of-t1\n${'x'.repeat(14)}`;
    expect(screen.slice(-20)).toContain('of-t1');
    const out = mirrorScreenText(screen, 20);
    expect(out).toHaveLength(20);
    expect(out).toBe(`N=***\n${'x'.repeat(14)}`);
  });

  it('XTerminal has no copy of its own', () => {
    const source = readFileSync('src/XTerminal.tsx', 'utf8');
    expect(source).toContain('const trimmed = mirrorScreenText(readTerminalScreen(st.term), TELEGRAM_SCREEN_SNAPSHOT_MAX_CHARS);');
    expect(source).not.toMatch(/OPENAI_API_KEY|redactTelegramSecrets/);
  });
});

describe('flushRemoteScreen hides secrets in the mirrored screen', () => {
  it.each(['telegram', 'discord', 'slack'] as const)('%s', (stateKey) => {
    const { sent } = flush(stateKey, ['$ cat .env', 'TELEGRAM_BOT_TOKEN=tok-of-t1', 'OPENAI_API_KEY="test"', 'PORT=3000']);
    expect(sent).toEqual([{ text: '$ cat .env\nTELEGRAM_BOT_TOKEN=***\nOPENAI_API_KEY=***\nPORT=3000', to: '11' }]);
  });

  it('hides them in both halves of a screen that is too long for one message', () => {
    const { sent } = flush('telegram', ['TELEGRAM_BOT_TOKEN=tok-of-t1', 'x'.repeat(80), 'DISCORD_BOT_TOKEN=tok-of-t2'], 60);
    expect(sent.length).toBe(2);
    expect(sent.map((m) => m.text).join('\n')).not.toContain('tok-of');
  });

  it('hides them in a message that carries only the changed lines', async () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', '$ '];
    const { state } = flush('telegram', before);
    const { sent } = flush('telegram', [...before.slice(0, 6), '$ echo TELEGRAM_TOKEN=tok-of-t1'], 3900, state);
    await new Promise((resolve) => { setTimeout(resolve); }); // the screen before it goes first
    expect(sent.map((m) => m.text)).toEqual(['$ echo TELEGRAM_TOKEN=***']);
  });
});

describe('a screen that was not sent', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** One terminal whose sends end as `results` say (then true), each after 100 ms. */
  function mirror(stateKey: 'discord' | 'slack', results: boolean[], maxChunkSize = 3900) {
    const sent: string[] = [];
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'one'];
    const link = { enabled: true, mirrorCommands: true, mirrorOutput: true, channelId: 'C0000001' };
    const state = { term: screen(rows), [stateKey]: link } as unknown as TerminalState;
    setTerminalStatesGetter(() => new Map([['t1', state]]));
    const config: RemotePlatformConfig = {
      stateKey,
      maxChunkSize,
      sendFn: (text) => {
        sent.push(text);
        const ok = results.shift() ?? true;
        return new Promise((resolve) => { setTimeout(() => resolve(ok), 100); });
      },
    };
    return { sent, rows, link, output: () => enqueueRemoteOutput('t1', '', config) };
  }

  it.each(['discord', 'slack'] as const)('%s: the next output sends the whole screen, not only what changed since', async (key) => {
    const { sent, rows, output } = mirror(key, [true, false]);
    output();
    await vi.advanceTimersByTimeAsync(2000);
    rows[6] = 'two';
    output();
    await vi.advanceTimersByTimeAsync(2000);
    rows[6] = 'three';
    output();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toEqual(['a\nb\nc\nd\ne\nf\none', 'two', 'a\nb\nc\nd\ne\nf\nthree']);
  });

  it('a tab that prints nothing more is sent again by itself, once it worked no more', async () => {
    const { sent, output } = mirror('slack', [false]);
    output();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it('gives up after a few times, until there is new output', async () => {
    const { sent, output } = mirror('slack', Array(50).fill(false));
    output();
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(sent).toHaveLength(6);
    output();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toHaveLength(7);
  });

  it('nothing is sent again once mirroring is off', async () => {
    const { sent, link, output } = mirror('slack', [false]);
    output();
    await vi.advanceTimersByTimeAsync(2000);
    link.enabled = false;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toHaveLength(1);
  });

  it('one lost half of a long screen counts too', async () => {
    const { sent, rows, output } = mirror('slack', [true, false], 60);
    rows[6] = 'x'.repeat(80);
    output();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sent).toHaveLength(4);
    expect(sent.slice(2)).toEqual(sent.slice(0, 2));
  });
});

it.each([
  ['Discord', discordSendBestEffort, '100000000000000001'],
  ['Slack', slackSendBestEffort, 'C0000001'],
] as const)('%s: a send says whether it failed', async (_, sendTo, channel) => {
  const send = (text: string, to: string) => sendTo(text, to, 't1');
  resetChatMirrorForTest();
  setChatMirrorProjects(() => [{ icon: 'P', displayName: 'web', terminals: [{ id: 't1', name: 'one', discordChannelId: '100000000000000001', slackChannelId: 'C0000001' }] }]);
  mocks.invoke.mockResolvedValueOnce(undefined);
  expect(await send('hi', channel)).toBe(true);
  for (const error of [{ kind: 'busy', message: 'x' }, { kind: 'failed', message: 'x' }, { kind: 'rate_limited', retry_after_ms: 1, global: false, message: 'x' }]) {
    mocks.invoke.mockRejectedValueOnce(error);
    expect(await send('hi', channel)).toBe(false);
  }
  // Nothing to send again: the channel is not listed.
  expect(await send('hi', 'C0000009')).toBe(true);
  expect(mocks.invoke).toHaveBeenCalledTimes(4);
  mocks.invoke.mockReset();
});
