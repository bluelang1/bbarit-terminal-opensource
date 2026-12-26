import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHAT_ACCESS, chatSendTarget, createChatCursors, type ChatAccessConfig } from './chatAccess';
import { chatLinksFromSaved, chatLinksToSave, linkChatToTab, oneTabPerChat, tabsByChat, type ChatLinks } from './chatLinks';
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

type Tab = ChatLinks & { id: string };
interface TestProject { id: string; terminals: Tab[] }

/** What a restart does to the project list: the steps of saveProjects and loadProjects that touch links. */
const restartProjects = (projects: TestProject[]): TestProject[] => {
  const saved = JSON.parse(JSON.stringify(
    projects.map((p) => ({ id: p.id, terminals: p.terminals.map((t) => ({ id: t.id, ...chatLinksToSave(t) })) })),
  )) as TestProject[];
  return oneTabPerChat(saved.map((p) => ({ id: p.id, terminals: p.terminals.map((t) => ({ id: t.id, ...chatLinksFromSaved(t) })) })));
};

describe.each([
  ['telegramChatId', '1234567890', '-1001234567890'],
  ['discordChannelId', DISCORD, '100000000000000002'],
  ['slackChannelId', 'C0TESTCHAN', 'C0OTHERCHAN'],
] as const)('one tab per chat: %s', (key, chat, other) => {
  /** What a chat command does: add a tab to a project, then link the chat to it. */
  const openLinked = (projects: TestProject[], projectId: string, tabId: string, id: string = chat): TestProject[] => (
    linkChatToTab(projects.map((p) => (p.id !== projectId ? p : { ...p, terminals: [...p.terminals, { id: tabId }] })), key, id, tabId)
  );
  const linkedTo = (projects: TestProject[], id: string = chat) => tabsByChat(projects, key).get(id)?.terminal.id;
  const linkOf = (projects: TestProject[], tabId: string) => projects.flatMap((p) => p.terminals).find((t) => t.id === tabId)?.[key] || '';
  const start: TestProject[] = [{ id: 'p1', terminals: [{ id: 'x' }] }, { id: 'p2', terminals: [{ id: 'y' }] }];

  it('link tab A, restart, link tab B: commands go to B and A has no link', () => {
    let projects = restartProjects(openLinked(start, 'p1', 'A'));
    expect(linkedTo(projects)).toBe('A');
    projects = openLinked(projects, 'p2', 'B');
    expect(linkedTo(projects)).toBe('B');
    expect(linkOf(projects, 'A')).toBe('');
    projects = restartProjects(projects);
    expect(linkedTo(projects)).toBe('B');
    expect(linkOf(projects, 'A')).toBe('');
  });

  it('does the same within one session, in another project and in the same one', () => {
    for (const projectId of ['p1', 'p2']) {
      const projects = openLinked(openLinked(start, 'p1', 'A'), projectId, 'B');
      expect(linkedTo(projects)).toBe('B');
      expect(linkOf(projects, 'A')).toBe('');
    }
  });

  it('leaves other chats, other services and untouched projects alone', () => {
    const before = openLinked(openLinked(start, 'p1', 'A', other), 'p1', 'C').map((p) => (
      { ...p, terminals: p.terminals.map((t) => (t.id === 'C' ? { ...LINKS, ...t } : t)) }
    ));
    const idle = { id: 'p3', terminals: [{ id: 'z' }] };
    const after = openLinked([...before, idle], 'p2', 'B');
    expect(linkedTo(after, other)).toBe('A');
    expect(after[0].terminals.find((t) => t.id === 'C')).toEqual({ ...LINKS, id: 'C', [key]: '' });
    expect(after[2]).toBe(idle);
  });

  it('an empty id unlinks that tab only, and a tab that is gone changes nothing', () => {
    const projects = openLinked(openLinked(start, 'p1', 'A', other), 'p2', 'B');
    const unlinked = linkChatToTab(projects, key, ' ', 'B');
    expect(linkOf(unlinked, 'B')).toBe('');
    expect(linkedTo(unlinked, other)).toBe('A');
    expect(linkChatToTab(projects, key, chat, 'gone')).toBe(projects);
  });

  it('saved data with two linked tabs: the first in list order keeps the link, as commands went there', () => {
    const two: TestProject[] = [
      { id: 'p1', terminals: [{ id: 'x' }, { id: 'A', [key]: chat }, { id: 'C', [key]: other }] },
      { id: 'p2', terminals: [{ id: 'B', [key]: chat }] },
    ];
    expect(linkedTo(two)).toBe('A');
    const loaded = restartProjects(two);
    expect(linkedTo(loaded)).toBe('A');
    expect(linkOf(loaded, 'B')).toBe('');
    expect(linkedTo(loaded, other)).toBe('C');
  });
});

// The allow lists, not the link, decide. This guards that rule (telegramAccess.ts, chatAccess.ts); it
// says nothing about whether App.tsx saves and restores a link, which the 'App.tsx' tests below do.
describe('the access rule: a link to a chat that is not allowed grants nothing', () => {
  const links = LINKS;

  it('Telegram: a chat that is not allowed (any more) sends no command and gets no text', () => {
    const update = { chat_id: Number(links.telegramChatId), from_id: 1234567890, chat_type: 'private' };
    const allowed = { telegramAllowedChats: [{ chatId: '1234567890', label: '', commands: true }], telegramAllowGroups: true };
    const removed = { ...allowed, telegramAllowedChats: [] };
    expect(telegramCommandUpdates(allowed, [update], 0)).toEqual([update]);
    expect(telegramCommandUpdates(removed, [update], 0)).toEqual([]);
    expect(telegramMirrorTarget(allowed, links.telegramChatId)).toBe('1234567890');
    expect(telegramMirrorTarget(removed, links.telegramChatId)).toBe('');
  });

  const allowed: ChatAccessConfig = {
    ...DEFAULT_CHAT_ACCESS,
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

  it('keeps the map of one poll batch in step with a link made or removed in that batch', () => {
    // A new link: later messages of the batch go to the new tab (4 setters).
    expect(app.match(/boundByCh(at|annel)\.set\((chatId|channelId), \{ project: matchedProject, terminal: newTerm \}\);/g)).toHaveLength(4);
    // A removed link: later messages of the batch reach no tab (3 services).
    expect(app.match(/'!disconnect'\) \{\n\s*\/\/[^\n]*\n\s*boundByCh(at|annel)\.delete\((chatId|channelId)\);/g)).toHaveLength(3);
  });

  it('loads them, for a project after the spread of the saved one', () => {
    const load = between('async function loadProjects(', '// FileIcon, FileTreeContextMenu');
    expect(load).toMatch(/startupMode,\n\s*\.\.\.chatLinksFromSaved\(t\),/);
    const spread = load.indexOf('...p,\n');
    expect(spread).toBeGreaterThan(0);
    expect(load.indexOf('...chatLinksFromSaved(p),')).toBeGreaterThan(spread);
    expect(load).not.toMatch(FIELD);
  });

  it('keeps one tab per chat on load', () => {
    expect(between('async function loadProjects(', '// FileIcon, FileTreeContextMenu')).toContain('projects: oneTabPerChat(projects),');
  });

  it('every place that links a tab to a chat takes the link from the other tabs', () => {
    expect(between('const saveTelegramLink = useCallback(', 'const captureProjectReorderRects'))
      .toContain("linkChatToTab(prev, 'telegramChatId', chatId, telegramLinkTarget.terminalId)");
    // One per service: Telegram and Discord `/project`, and Slack's createSlackLinkedTerminal.
    for (const [key, id] of [['telegramChatId', 'chatId'], ['discordChannelId', 'channelId'], ['slackChannelId', 'channelId']]) {
      expect(app).toContain(`'${key}', ${id}, newTerm.id)`);
    }
    // No tab gets a link in any other way: what is left only clears one (/disconnect).
    expect(app).not.toMatch(/\.(telegramChatId|discordChannelId|slackChannelId) = /);
    expect(app).not.toMatch(/\.\.\.t, (telegramChatId|discordChannelId|slackChannelId): (?!'')/);
  });

  it.each([
    ['Discord', '// Discord remote control (polling)', '// Slack remote control (polling)'],
    ['Slack', '// Slack remote control (polling)', 'type UpdateAvailable = '],
  ])('%s: a key or a command first shows the linked tab, which starts one that has not started yet', (_name, from, to) => {
    const sends = between(from, to).split('void queueAutoInput(binding.terminal.id, ');
    expect(sends).toHaveLength(5); // Ctrl+C, Esc, Enter, a command
    for (const before of sends.slice(0, -1)) expect(before.slice(-300)).toContain('showLinkedTab(binding);');
  });

  it('a new tab starts without a link', () => {
    const create = between('function createTerminal(', '\n}\n');
    expect(create).toContain("telegramChatId: '',");
    expect(create).not.toMatch(/(ChatId|ChannelId): [^'\n]/);
  });
});
