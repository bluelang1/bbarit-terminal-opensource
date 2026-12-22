import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  allowTelegramChat,
  isAllowedSender,
  keepTelegramAccess,
  migrateTelegramAccess,
  normalizeTelegramAllowedChats,
  telegramCommandUpdates,
  telegramMirrorTarget,
  type TelegramAllowedChat,
} from './telegramAccess';

const priv = (over: Partial<TelegramAllowedChat> = {}): TelegramAllowedChat => ({ chatId: '11', label: '', commands: true, ...over });
const group = (over: Partial<TelegramAllowedChat> = {}): TelegramAllowedChat => ({ chatId: '-22', label: '', commands: true, allowedUserIds: ['11'], ...over });
const NONE = { mirror: false, commands: false };

describe('isAllowedSender', () => {
  it('an unlisted chat gets nothing, whatever the type', () => {
    for (const type of ['private', 'group', 'supergroup', 'channel', null, undefined]) {
      expect(isAllowedSender([], true, 11, 11, type)).toEqual(NONE);
      expect(isAllowedSender([priv()], true, 99, 99, type)).toEqual(NONE);
    }
  });

  it('private: listed is enough to mirror; commands need the switch', () => {
    expect(isAllowedSender([priv()], false, 11, 11, 'private')).toEqual({ mirror: true, commands: true });
    expect(isAllowedSender([priv({ commands: false })], false, 11, 11, 'private')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([priv()], false, '11', null, null)).toEqual({ mirror: true, commands: true });
  });

  it('group: nothing at all while groups are off', () => {
    expect(isAllowedSender([group()], false, -22, 11, 'group')).toEqual(NONE);
    expect(isAllowedSender([group()], false, -22, 11, 'supergroup')).toEqual(NONE);
    expect(isAllowedSender([group()], false, '-22', null, null)).toEqual(NONE);
  });

  it('group: commands need the group switch, the chat switch and a listed sender', () => {
    expect(isAllowedSender([group()], true, -22, 11, 'group')).toEqual({ mirror: true, commands: true });
    expect(isAllowedSender([group()], true, -22, 33, 'supergroup')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group()], true, -22, null, 'group')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group({ commands: false })], true, -22, 11, 'group')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group({ allowedUserIds: undefined })], true, -22, 11, 'group')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group({ allowedUserIds: [] })], true, -22, 11, 'group')).toEqual({ mirror: true, commands: false });
  });

  it('channels, unknown types and a type that contradicts the id get nothing', () => {
    expect(isAllowedSender([group()], true, -22, 11, 'channel')).toEqual(NONE);
    expect(isAllowedSender([priv()], true, 11, 11, 'something-new')).toEqual(NONE);
    // A group must not pass as private and so skip the sender check.
    expect(isAllowedSender([group()], true, -22, 33, 'private')).toEqual(NONE);
    expect(isAllowedSender([priv()], true, 11, 11, 'group')).toEqual(NONE);
  });
});

describe('telegramCommandUpdates / telegramMirrorTarget', () => {
  const agent = { telegramAllowedChats: [priv(), group(), priv({ chatId: '12', commands: false })], telegramAllowGroups: true };

  it('keeps only the updates that may command, in order', () => {
    const updates = [
      { update_id: 1, chat_id: 99, from_id: 99, chat_type: 'private', text: '/projects' },
      { update_id: 2, chat_id: 11, from_id: 11, chat_type: 'private', text: '/project a' },
      { update_id: 3, chat_id: 12, from_id: 12, chat_type: 'private', text: '/disconnect' },
      { update_id: 4, chat_id: -22, from_id: 33, chat_type: 'group', text: '!help' },
      { update_id: 5, chat_id: -22, from_id: 11, chat_type: 'group', text: '!keys' },
      { update_id: 6, chat_id: -22, chat_type: 'group', text: 'ls' },
    ];
    expect(telegramCommandUpdates(agent, updates).map((u) => u.update_id)).toEqual([2, 5]);
    expect(telegramCommandUpdates({ telegramAllowedChats: [], telegramAllowGroups: false }, updates)).toEqual([]);
    expect(telegramCommandUpdates(agent, undefined)).toEqual([]);
  });

  it('the mirror target is the chat id, or empty (nothing is sent) when it is not allowed', () => {
    expect(telegramMirrorTarget(agent, ' 11 ')).toBe('11');
    expect(telegramMirrorTarget(agent, '12')).toBe('12');
    expect(telegramMirrorTarget(agent, '-22')).toBe('-22');
    expect(telegramMirrorTarget({ ...agent, telegramAllowGroups: false }, '-22')).toBe('');
    expect(telegramMirrorTarget(agent, '99')).toBe('');
    expect(telegramMirrorTarget(agent, '')).toBe('');
    expect(telegramMirrorTarget(agent, undefined)).toBe('');
  });
});

describe('normalizeTelegramAllowedChats', () => {
  it('keeps valid rows, drops the rest, and never turns commands on by accident', () => {
    expect(normalizeTelegramAllowedChats([
      { chatId: 11, label: 'me', commands: true },
      { chatId: '-22', commands: 'yes', allowedUserIds: [11, ' 12 ', 'x', null] },
      { chatId: '11', commands: false },
      { chatId: '@name', commands: true },
      { chatId: '0' },
      null,
      'x',
    ])).toEqual([
      { chatId: '11', label: 'me', commands: true },
      { chatId: '-22', label: '', commands: false, allowedUserIds: ['11', '12'] },
    ]);
    expect(normalizeTelegramAllowedChats({ chatId: '11' })).toEqual([]);
    expect(normalizeTelegramAllowedChats(undefined)).toEqual([]);
  });
});

describe('allowTelegramChat (the connect-chat window)', () => {
  it('adds a private chat with commands on and a group with commands off', () => {
    expect(allowTelegramChat([], '11', 'me')).toEqual([{ chatId: '11', label: 'me', commands: true }]);
    expect(allowTelegramChat([], '-22', 'team')).toEqual([{ chatId: '-22', label: 'team', commands: false }]);
  });

  it('leaves an existing row and unusable ids alone', () => {
    const list = [priv({ commands: false, label: 'kept' })];
    expect(allowTelegramChat(list, '11', 'other')).toBe(list);
    expect(allowTelegramChat(list, '', 'x')).toBe(list);
    expect(allowTelegramChat(list, '@name', 'x')).toBe(list);
  });
});

describe('migrateTelegramAccess', () => {
  const base = { telegramAllowedChats: [], telegramAllowGroups: false, telegramRemoteControl: false, telegramAccessMigrated: false, telegramRemoteTurnedOff: false };
  const projects = [
    { telegramChatId: '-22', terminals: [{ telegramChatId: '11' }, { telegramChatId: '' }, { telegramChatId: ' 11 ' }] },
    { terminals: [{ telegramChatId: '12' }, { telegramChatId: '@name' }] },
    {},
  ];

  it('moves tab and project chats once; groups arrive without commands or senders', () => {
    expect(migrateTelegramAccess(base, projects)).toEqual({
      telegramAccessMigrated: true,
      telegramAllowedChats: [
        { chatId: '-22', label: '', commands: false },
        { chatId: '11', label: '', commands: true },
        { chatId: '12', label: '', commands: true },
      ],
    });
  });

  it('does not touch remote control when it was off, turns it off and records it when it was on', () => {
    expect(migrateTelegramAccess(base, [])).toEqual({ telegramAccessMigrated: true, telegramAllowedChats: [] });
    expect(migrateTelegramAccess({ ...base, telegramRemoteControl: true }, projects))
      .toMatchObject({ telegramRemoteControl: false, telegramRemoteTurnedOff: true, telegramAccessMigrated: true });
  });

  it('runs only once and keeps rows that are already there', () => {
    expect(migrateTelegramAccess({ ...base, telegramAccessMigrated: true, telegramRemoteControl: true }, projects)).toBeNull();
    const kept = priv({ commands: false, label: 'kept' });
    expect(migrateTelegramAccess({ ...base, telegramAllowedChats: [kept] }, projects)?.telegramAllowedChats[0]).toEqual(kept);
  });
});

describe('keepTelegramAccess (Settings saves its own copy of agent settings on close)', () => {
  it('takes the access values from the current config, everything else from the panel', () => {
    const current = { claudeModel: 'old', telegramAllowedChats: [priv()], telegramAllowGroups: false, telegramRemoteControl: false, telegramAccessMigrated: true, telegramRemoteTurnedOff: true };
    const panel = { claudeModel: 'new', telegramAllowedChats: [], telegramAllowGroups: true, telegramRemoteControl: true, telegramAccessMigrated: false, telegramRemoteTurnedOff: false };
    expect(keepTelegramAccess(current, panel)).toEqual({ ...current, claudeModel: 'new' });
  });
});

// App.tsx is too large to mount in a test; these keep the access check wired in.
describe('App.tsx wiring', () => {
  const app = readFileSync('src/App.tsx', 'utf8');

  it('the poller reads updates only through the access check', () => {
    const start = app.indexOf('// Telegram remote control (polling)');
    const end = app.indexOf('// Discord remote control (polling)');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const poller = app.slice(start, end);
    expect(poller.match(/for \(const u of /g)).toHaveLength(1);
    expect(poller).toContain('for (const u of telegramCommandUpdates(getConfigSnapshot().agent, res?.updates)) {');
    expect(poller).not.toContain('telegramAllowedChats');
  });

  it('no terminal mirrors to a chat without the access check', () => {
    expect(app).not.toMatch(/chatId: terminal\.telegramChatId/);
    const mirrors = app.match(/telegram=\{\{/g) ?? [];
    expect(mirrors.length).toBeGreaterThan(0);
    expect(app.match(/chatId: telegramMirrorTarget\(appConfig\.agent, terminal\.telegramChatId\),/g)).toHaveLength(mirrors.length);
  });
});
