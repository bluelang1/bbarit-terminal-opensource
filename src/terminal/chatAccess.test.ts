import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../config/schema';
import { isProtectedConfigPath, keepProtectedConfig, protectedConfigRefusal } from './agentBoardStorage';
import {
  DEFAULT_CHAT_ACCESS,
  chatMayCommand,
  chatSendTarget,
  createChatCursors,
  keepChatAccess,
  normalizeAllowedChannels,
  type ChatAccessConfig,
  type DiscordGetMessagesOutput,
  type SlackGetMessagesOutput,
} from './chatAccess';
import { chatDirectMessages, currentChatAccess } from './chatDirectMessages';
import { discordSendBestEffort } from './discordMirror';
import { slackSendBestEffort } from './slackMirror';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(async () => undefined), agent: {} as Record<string, unknown> }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock('../hooks/useKV', () => ({ kvGet: async () => 'tok-of-t1' }));
vi.mock('../config/ConfigContext', () => ({ getConfigSnapshot: () => ({ agent: mocks.agent }) }));

const CH = '100000000000000001';
const CH2 = '100000000000000002';
const ME = '200000000000000001';
const OTHER = '200000000000000002';

const access: ChatAccessConfig = {
  ...DEFAULT_CHAT_ACCESS,
  discordAllowedChannels: [
    { channelId: CH, commands: true, allowedUserIds: [ME] },
    { channelId: CH2, commands: false, allowedUserIds: [ME] },
  ],
  slackAllowedChannels: [
    { channelId: 'C0000001', commands: true, allowedUserIds: ['U0000001'] },
    { channelId: 'G0000002', commands: true, allowedUserIds: [] },
  ],
};

describe('normalizeAllowedChannels', () => {
  it('nobody by default, and anything that is not a list is an empty one', () => {
    for (const agent of [undefined, {}, { discordAllowedChannels: 'x', slackAllowedChannels: { 0: {} } }]) {
      const got = validateConfig({ agent } as any).agent;
      expect([got.discordAllowedChannels, got.slackAllowedChannels]).toEqual([[], []]);
    }
  });

  it('drops malformed rows and ids, repeats, and any `commands` that is not true', () => {
    const got = validateConfig({ agent: {
      discordAllowedChannels: [
        { channelId: ` ${CH} `, label: 'ops', commands: true, allowedUserIds: [` ${ME} `, ME, 'U0000001', '*', null, Number(OTHER)] },
        { channelId: CH, commands: true, allowedUserIds: [OTHER] },
        { channelId: CH2, commands: 'true' },
        { channelId: Number('100000000000000003'), commands: true }, // already rounded
        { channelId: 'C0000001' }, { channelId: '12' }, null, 'x', {},
      ],
      slackAllowedChannels: [
        { channelId: 'C0000001', commands: true, allowedUserIds: ['U0000001', 'W0000002', 'u0000003', 'C0000004', ME] },
        { channelId: '#general' }, { channelId: 'U0000001' }, { channelId: 'D0000001' }, { channelId: 'd0000002' }, { channelId: CH },
      ],
    } } as any).agent;
    expect(got.discordAllowedChannels).toEqual([
      { channelId: CH, label: 'ops', commands: true, allowedUserIds: [ME] },
      { channelId: CH2, commands: false, allowedUserIds: [] },
    ]);
    expect(got.slackAllowedChannels).toEqual([
      { channelId: 'C0000001', commands: true, allowedUserIds: ['U0000001', 'W0000002'] },
      { channelId: 'D0000001', commands: false, allowedUserIds: [] },
    ]);
    expect(chatSendTarget('slack', got, 'D0000001')).toBe('D0000001');
    expect(normalizeAllowedChannels('discord', got.discordAllowedChannels)).toEqual(got.discordAllowedChannels);
  });
});

describe('chatMayCommand / chatSendTarget', () => {
  it('a command needs the channel, `commands` and the person', () => {
    expect(chatMayCommand('discord', access, CH, ME)).toBe(true);
    expect(chatMayCommand('discord', access, CH, OTHER)).toBe(false);
    expect(chatMayCommand('discord', access, CH, '')).toBe(false);
    expect(chatMayCommand('discord', access, CH2, ME)).toBe(false);
    expect(chatMayCommand('discord', access, '100000000000000009', ME)).toBe(false);
    expect(chatMayCommand('slack', access, 'C0000001', 'U0000001')).toBe(true);
    expect(chatMayCommand('slack', access, 'G0000002', 'U0000001')).toBe(false);
    expect(chatMayCommand('slack', access, CH, ME)).toBe(false);
    expect(chatMayCommand('discord', DEFAULT_CHAT_ACCESS, CH, ME)).toBe(false);
  });

  it('sending needs only the channel', () => {
    expect(chatSendTarget('discord', access, ` ${CH2} `)).toBe(CH2);
    expect(chatSendTarget('slack', access, 'G0000002')).toBe('G0000002');
    for (const id of ['C0000009', CH, '', undefined]) expect(chatSendTarget('slack', access, id)).toBe('');
  });
});

describe('createChatCursors', () => {
  const T = Date.UTC(2026, 0, 1);
  let clock = T;
  beforeEach(() => { clock = T; });
  /** A Discord id made at that moment. */
  const idAt = (ms: number) => String(BigInt(ms - 1420070400000) << 22n);
  const discord = (newest: string, ...messages: Array<[author: string, content: string, sentAt?: number]>): DiscordGetMessagesOutput => ({
    last_message_id: newest,
    messages: messages.map(([author_id, content, sentAt = clock]) => (
      { message_id: idAt(sentAt), channel_id: CH, author_id, author_username: '', author_is_bot: false, content }
    )),
  });
  /** One poll: the cursor that was asked for, and the texts that may be handled. */
  const poll = async (cursors: ReturnType<typeof createChatCursors<'discord'>>, output: DiscordGetMessagesOutput, rules = access) => {
    let asked: string | null = 'not asked';
    const got = await cursors.read(CH, () => rules, async (cursor) => { asked = cursor; return output; });
    return [asked, ...got.map((m) => m.content)];
  };
  const started = () => {
    const cursors = createChatCursors('discord', () => clock);
    cursors.sync('tok-of-t1');
    return cursors;
  };

  const MIN = 60_000;

  it('after sleep or an offline time, only what was just sent runs, and the rest is not read again', async () => {
    const cursors = started();
    await poll(cursors, discord('500'));
    clock = T + 8 * 60 * MIN;
    const waiting = discord('503', [ME, 'enter', T + MIN], [ME, 'rm', clock - 5 * MIN], [ME, 'ls', clock - 1000]);
    expect(await poll(cursors, waiting)).toEqual(['500', 'ls']);
    expect(await poll(cursors, discord('503'))).toEqual(['503']);
  });

  it('sleep during the request counts', async () => {
    const cursors = started();
    await poll(cursors, discord('500'));
    const output = discord('501', [ME, 'enter']);
    expect(await cursors.read(CH, () => access, async () => { clock += 60 * MIN; return output; })).toEqual([]);
  });

  it('a history the bot may read only days later does not run', async () => {
    const cursors = started();
    for (let i = 0; i < 3; i++) await poll(cursors, discord(''));
    clock = T + 3 * 24 * 60 * MIN;
    const got = await poll(cursors, discord('503', [ME, 'enter', T + MIN], [ME, 'rm', clock - 60 * MIN], [ME, 'ls', clock]));
    expect(got).toEqual([idAt(T), 'ls']);
  });

  it('what a person sent long before being allowed does not run', async () => {
    const cursors = started();
    await poll(cursors, discord('500'));
    clock = T + 60 * MIN;
    const both = { ...access, discordAllowedChannels: [{ channelId: CH, commands: true, allowedUserIds: [ME, OTHER] }] };
    expect(await poll(cursors, discord('502', [OTHER, 'rm', T + MIN], [OTHER, 'ls', clock]), both)).toEqual(['500', 'ls']);
  });

  it('the limit is two minutes, and a message without a readable time is dropped', async () => {
    const cursors = started();
    await poll(cursors, discord('500'));
    const edge = discord('501', [ME, '121 s', T - 121_000], [ME, '119 s', T - 119_000], [ME, 'ahead', T + 5000], [ME, 'no time']);
    edge.messages[3].message_id = 'x';
    expect(await poll(cursors, edge)).toEqual(['500', '119 s', 'ahead']);

    const slack = createChatCursors('slack', () => T);
    const read = (...ts: string[]) => slack.read('C0000001', () => access, async () => ({
      latest_ts: '1767225600.000000',
      messages: ts.map((t) => ({ ts: t, channel: 'C0000001', user: 'U0000001', text: t })),
    }));
    await read();
    expect((await read('1767225479.000000', '1767225481.000000', '', 'x')).map((m) => m.text)).toEqual(['1767225481.000000']);
  });

  it('never runs what was waiting: the first read only learns where to start', async () => {
    const cursors = started();
    expect(await poll(cursors, discord('500', [ME, 'old']))).toEqual([null]);
    expect(await poll(cursors, discord('501', [ME, 'new']))).toEqual(['500', 'new']);
  });

  it('moves past messages that are not handled', async () => {
    const cursors = started();
    await poll(cursors, discord('500'));
    expect(await poll(cursors, discord('502', [OTHER, '/projects'], [ME, 'ls']))).toEqual(['500', 'ls']);
    expect(await poll(cursors, discord('503', [OTHER, 'rm']))).toEqual(['502']);
    expect(await poll(cursors, discord(''))).toEqual(['503']);
    expect(await poll(cursors, discord('503'))).toEqual(['503']);
  });

  it('starts over after remote control was off or the token changed', async () => {
    for (const change of [[null, 'tok-of-t1'], ['tok-of-t2']]) {
      const cursors = started();
      await poll(cursors, discord('500'));
      cursors.sync('tok-of-t1'); // the effect re-ran, nothing changed
      expect(await poll(cursors, discord('501', [ME, 'a']))).toEqual(['500', 'a']);
      for (const token of change) cursors.sync(token);
      expect(await poll(cursors, discord('600', [ME, 'sent while off']))).toEqual([null]);
    }
  });

  it('drops what was being read when remote control went off, and leaves no cursor behind', async () => {
    const cursors = started();
    await poll(cursors, discord('500'));
    const got = await cursors.read(CH, () => access, async () => { cursors.sync(null); return discord('501', [ME, 'late']); });
    expect(got).toEqual([]);
    cursors.sync('tok-of-t1');
    expect(await poll(cursors, discord('600', [ME, 'old']))).toEqual([null]);
  });

  it('uses the list as it is after the fetch', async () => {
    const cursors = started();
    await poll(cursors, discord('500'));
    expect(await poll(cursors, discord('501', [ME, 'ls']), DEFAULT_CHAT_ACCESS)).toEqual(['500']);
  });

  it('a failed read changes nothing', async () => {
    const cursors = started();
    await expect(cursors.read(CH, () => access, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(await poll(cursors, discord('500', [ME, 'old']))).toEqual([null]);
  });

  it('reads only linked channels where somebody may command, and forgets the others', async () => {
    const cursors = started();
    expect(cursors.channels(access, [CH, CH2, '100000000000000009'])).toEqual([CH]);
    await poll(cursors, discord('500'));
    expect(cursors.channels(access, [CH])).toEqual([CH]);
    expect(await poll(cursors, discord('501'))).toEqual(['500']);
    expect(cursors.channels(access, [])).toEqual([]); // unlinked for a while
    expect(await poll(cursors, discord('600', [ME, 'old']))).toEqual([null]);
    expect(createChatCursors('slack').channels(access, ['C0000001', 'G0000002'])).toEqual(['C0000001']);
  });

  it('a channel that showed nothing starts from now, not from its beginning', async () => {
    const now = () => Date.UTC(2026, 0, 1);
    const first = createChatCursors('discord', now);
    await poll(first, discord(''));
    const [cursor] = await poll(first, discord(''));
    expect((BigInt(cursor!) >> 22n) + 1420070400000n).toBe(BigInt(now()));

    const slack = createChatCursors('slack', now);
    const empty: SlackGetMessagesOutput = { messages: [], latest_ts: '' };
    const asked: Array<string | null> = [];
    for (let i = 0; i < 2; i++) await slack.read('C0000001', () => access, async (c) => { asked.push(c); return empty; });
    expect(asked).toEqual([null, '1767225600.000000']);
    const got = await slack.read('C0000001', () => access, async () => ({
      latest_ts: '1767225602.000000',
      messages: [
        { ts: '1767225601.000000', channel: 'C0000001', user: 'U0000009', text: '/octo projects' },
        { ts: '1767225602.000000', channel: 'C0000001', user: 'U0000001', text: 'ls' },
      ],
    }));
    expect(got.map((m) => m.text)).toEqual(['ls']);
  });
});

describe('who may change the lists', () => {
  it('neither agents nor an older copy in Settings', () => {
    for (const [key, label] of [['discordAllowedChannels', 'Discord'], ['slackAllowedChannels', 'Slack']]) {
      expect(isProtectedConfigPath(`agent.${key}`)).toBe(true);
      expect(isProtectedConfigPath(`agent.${key}.0.allowedUserIds`)).toBe(true);
      expect(protectedConfigRefusal(`agent.${key}`)).toContain(`from ${label},`);
      expect(keepProtectedConfig<unknown>({ agent: { [key]: [] } }, { agent: { [key]: [{ channelId: CH }] } })).toEqual({ agent: { [key]: [] } });
    }
    expect(keepChatAccess(access, { ...DEFAULT_CHAT_ACCESS, claudeModel: 'new' })).toEqual({ ...access, claudeModel: 'new' });
    expect(readFileSync('src/components/SettingsPanel.tsx', 'utf8')).toContain('agent: keepChatAccess(prev.agent, persistedAgent),');
  });
});

describe('mirrored text goes only to a listed channel', () => {
  beforeEach(() => {
    mocks.invoke.mockClear();
    mocks.agent = { ...access };
  });

  it('Discord and Slack', async () => {
    discordSendBestEffort('hi', '100000000000000009');
    slackSendBestEffort('hi', 'C0000009');
    discordSendBestEffort('hi', CH2);
    slackSendBestEffort('hi', 'G0000002');
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(2));
    expect(mocks.invoke.mock.calls).toEqual([
      ['discord_send_message', { botToken: 'tok-of-t1', channelId: CH2, text: 'hi' }],
      ['slack_send_message', { botToken: 'tok-of-t1', channel: 'G0000002', text: 'hi' }],
    ]);
  });
});

describe('an open direct message gets command replies, but no mirrored terminal text', () => {
  it.each([
    ['discord', '300000000000000001', CH, discordSendBestEffort],
    ['slack', 'D0000001', 'C0000001', slackSendBestEffort],
  ] as const)('%s', async (service, dm, listed, mirror) => {
    const dms = chatDirectMessages[service];
    const config = { ...access, [`${service}DirectMessages`]: true };
    mocks.agent = config;
    mocks.invoke.mockClear();
    dms.sync('tok-of-t1');
    try {
      await dms.open(dms.toOpen(config)[0], async () => dm);
      expect(chatSendTarget(service, currentChatAccess(service), dm)).toBe(dm); // replies go there
      await mirror('screen', dm);
      expect(mocks.invoke).not.toHaveBeenCalled();
      await mirror('screen', listed);
      expect(mocks.invoke).toHaveBeenCalledTimes(1);
    } finally {
      dms.sync(null);
    }
  });
});

// App.tsx is too large to mount in a test; these keep the access check wired in.
describe('App.tsx wiring', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const between = (from: string, to: string) => {
    const start = app.indexOf(from);
    const end = app.indexOf(to, start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return app.slice(start, end);
  };

  it.each([
    ['discord', '// Discord remote control (polling)', '// Slack remote control (polling)'],
    ['slack', '// Slack remote control (polling)', 'type UpdateAvailable'],
  ])('the %s poller handles only what the cursors return, and not in the Broker Harness window', (service, from, to) => {
    const poller = between(from, to);
    expect(poller).toMatch(/^[^\n]*\n\s*useEffect\(\(\) => \{\n\s*\/\/[^\n]*\n\s*if \(isHarnessWindowRef\.current\) return;/);
    expect(poller).toContain(`${service}CursorsRef.current.sync(remoteOn ? ${service}BotToken : null);`);
    expect(poller).toContain(`...${service}CursorsRef.current.channels(currentChatAccess('${service}'), Array.from(ids))`);
    expect(poller).toContain(`const messages = await ${service}CursorsRef.current.read(channelId, () => currentChatAccess('${service}'), (cursor) => (`);
    expect(poller.match(/for \(const msg of /g)).toHaveLength(1);
    expect(poller).toContain('for (const msg of messages) {');
    expect(poller.split(`_get_messages'`)).toHaveLength(2);
    // A project change must not restart the polling (it polls at once when it starts).
    const deps = poller.slice(poller.lastIndexOf('}, ['));
    expect(deps).toContain(`${service}BotToken,`);
    expect(deps).not.toMatch(/projects|activeProjectId/);
  });

  it('App sends only to a listed channel', () => {
    for (const service of ['discord', 'slack']) {
      expect(app.split(`invoke('${service}_send_message'`)).toHaveLength(2);
      expect(between(`const ${service}Send = useCallback(`, `invoke('${service}_send_message'`))
        .toContain(`const channel = chatSendTarget('${service}', currentChatAccess('${service}'), channelId);\n    if (!channel) return;`);
    }
  });
});
