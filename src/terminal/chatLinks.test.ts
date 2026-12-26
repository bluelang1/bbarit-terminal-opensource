import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHAT_ACCESS, chatSendTarget, createChatCursors, type ChatAccessConfig } from './chatAccess';
import { chatLinksFromSaved, chatLinksToSave, type ChatLinks } from './chatLinks';
import { telegramCommandUpdates, telegramMirrorTarget } from './telegramAccess';

const DISCORD = '100000000000000001';
const DISCORD_USER = '200000000000000001';
const LINKS: ChatLinks = { telegramChatId: '1234567890', discordChannelId: DISCORD, slackChannelId: 'C0TESTCHAN' };
const NONE: ChatLinks = { telegramChatId: undefined, discordChannelId: undefined, slackChannelId: undefined };

/** What a restart does to the links: saved as JSON, read back. */
const restart = (links: ChatLinks): ChatLinks => chatLinksFromSaved(JSON.parse(JSON.stringify(chatLinksToSave(links))));

describe('chat links over a restart', () => {
  it('keeps the link of every service', () => {
    expect(restart(LINKS)).toEqual(LINKS);
    expect(restart({ telegramChatId: '-1001234567890' }).telegramChatId).toBe('-1001234567890');
  });

  it('saves trimmed ids and leaves empty ones out', () => {
    expect(chatLinksToSave({ telegramChatId: ' 1234567890 ', discordChannelId: '  ', slackChannelId: '' }))
      .toEqual({ telegramChatId: '1234567890' });
    expect(JSON.stringify(chatLinksToSave({}))).toBe('{}');
    // Programs on this computer can change the project list: a wrong type must not stop the save.
    expect(chatLinksToSave({ telegramChatId: 1234567890 } as unknown as ChatLinks)).toEqual({});
  });

  it('reads old data, which has no links or an empty Telegram one', () => {
    for (const old of [{}, { telegramChatId: '' }, null, undefined, 'text']) expect(chatLinksFromSaved(old)).toEqual(NONE);
    expect(chatLinksFromSaved({ telegramChatId: '1234567890' })).toEqual({ ...NONE, telegramChatId: '1234567890' });
  });

  it.each([
    ['telegramChatId', ['@name', '0', '12a', '1.5', '--1', 1234567890, null, {}, ['1234567890']]],
    ['discordChannelId', ['general', '1234', `-${DISCORD}`, 'C0TESTCHAN', Number(DISCORD), null, {}]],
    ['slackChannelId', ['#general', 'c0testchan', 'C0', 'U0TESTUSER', DISCORD, 1, null, {}]],
  ] as const)('drops a %s that is not an id of that service', (key, values) => {
    for (const value of values) expect(chatLinksFromSaved({ ...LINKS, [key]: value })).toEqual({ ...LINKS, [key]: undefined });
  });

  it('names every field, so that spreading it over the saved project replaces a bad value', () => {
    const saved = { id: 'p1', telegramChatId: '@name', slackChannelId: 7 };
    expect({ ...saved, ...chatLinksFromSaved(saved) }).toEqual({ id: 'p1', ...NONE });
    expect(Object.keys(chatLinksFromSaved({}))).toEqual(Object.keys(NONE));
  });
});

describe('a restored link grants nothing', () => {
  const links = restart(LINKS);

  it('Telegram: a chat that is not allowed (any more) sends no command and gets no text', () => {
    const update = { chat_id: Number(links.telegramChatId), from_id: 1234567890, chat_type: 'private' };
    const allowed = { telegramAllowedChats: [{ chatId: '1234567890', label: '', commands: true }], telegramAllowGroups: true };
    const removed = { ...allowed, telegramAllowedChats: [] };
    expect(telegramCommandUpdates(allowed, [update])).toEqual([update]);
    expect(telegramCommandUpdates(removed, [update])).toEqual([]);
    expect(telegramMirrorTarget(allowed, links.telegramChatId)).toBe('1234567890');
    expect(telegramMirrorTarget(removed, links.telegramChatId)).toBe('');
  });

  const allowed: ChatAccessConfig = {
    discordAllowedChannels: [{ channelId: DISCORD, commands: true, allowedUserIds: [DISCORD_USER] }],
    slackAllowedChannels: [{ channelId: 'C0TESTCHAN', commands: true, allowedUserIds: ['U0TESTUSER'] }],
  };

  it('Discord: a channel that is not allowed is not read, runs nothing and gets no text', async () => {
    const id = links.discordChannelId!;
    const now = Date.UTC(2026, 0, 1);
    const cursors = createChatCursors('discord', () => now);
    cursors.sync('tok-of-t1');
    expect(cursors.channels(allowed, [id])).toEqual([id]);
    expect(cursors.channels(DEFAULT_CHAT_ACCESS, [id])).toEqual([]);

    const message_id = String(BigInt(now - 1420070400000) << 22n);
    const fetch = vi.fn(async () => ({
      last_message_id: message_id,
      messages: [{ message_id, channel_id: id, author_id: DISCORD_USER, author_username: '', author_is_bot: false, content: 'ls' }],
    }));
    await cursors.read(id, () => allowed, fetch); // the first read only learns the newest message
    expect(await cursors.read(id, () => allowed, fetch)).toHaveLength(1);
    expect(await cursors.read(id, () => DEFAULT_CHAT_ACCESS, fetch)).toEqual([]);

    expect(chatSendTarget('discord', allowed, id)).toBe(id);
    expect(chatSendTarget('discord', DEFAULT_CHAT_ACCESS, id)).toBe('');
  });

  it('Slack: a channel that is not allowed is not read, runs nothing and gets no text', async () => {
    const id = links.slackChannelId!;
    const now = Date.UTC(2026, 0, 1);
    const cursors = createChatCursors('slack', () => now);
    cursors.sync('tok-of-t1');
    expect(cursors.channels(allowed, [id])).toEqual([id]);
    expect(cursors.channels(DEFAULT_CHAT_ACCESS, [id])).toEqual([]);

    const ts = `${now / 1000}.000100`;
    const fetch = async () => ({ latest_ts: ts, messages: [{ ts, channel: id, user: 'U0TESTUSER', text: 'ls' }] });
    await cursors.read(id, () => allowed, fetch);
    expect(await cursors.read(id, () => allowed, fetch)).toHaveLength(1);
    expect(await cursors.read(id, () => DEFAULT_CHAT_ACCESS, fetch)).toEqual([]);

    expect(chatSendTarget('slack', allowed, id)).toBe(id);
    expect(chatSendTarget('slack', DEFAULT_CHAT_ACCESS, id)).toBe('');
  });
});

// App.tsx is too large to mount in a test; these keep the wiring in place.
describe('App.tsx', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const between = (from: string, to: string) => {
    const start = app.indexOf(from);
    const end = app.indexOf(to, start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return app.slice(start, end);
  };
  const FIELD = /(telegramChatId|discordChannelId|slackChannelId)/;

  it('saves the links of projects and of tabs', () => {
    const save = between('function saveProjects(', 'let projectsLoadDegraded');
    const tabs = save.indexOf('terminals: (p.terminals || []).map(t => ({');
    expect(tabs).toBeGreaterThan(0);
    expect(save.slice(0, tabs)).toContain('...chatLinksToSave(p),');
    expect(save.slice(tabs)).toContain('...chatLinksToSave(t),');
    expect(save).not.toMatch(FIELD);
  });

  it('loads them, for a project after the spread of the saved one', () => {
    const load = between('async function loadProjects(', '// FileIcon, FileTreeContextMenu');
    expect(load).toMatch(/startupMode,\n\s*\.\.\.chatLinksFromSaved\(t\),/);
    const spread = load.indexOf('...p,\n');
    expect(spread).toBeGreaterThan(0);
    expect(load.indexOf('...chatLinksFromSaved(p),')).toBeGreaterThan(spread);
    expect(load).not.toMatch(FIELD);
  });

  it('a new tab starts without a link', () => {
    const create = between('function createTerminal(', '\n}\n');
    expect(create).toContain("telegramChatId: '',");
    expect(create).not.toMatch(/(ChatId|ChannelId): [^'\n]/);
  });
});
