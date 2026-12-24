import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/schema';
import type { ChatAllowedChannel } from '../../terminal/chatAccess';
import {
  addChannel,
  addChannelProblem,
  addUser,
  addUserProblem,
  chatErrorText,
  chatStatus,
  commandTarget,
  keepChatSettings,
  linkedProjects,
  projectLink,
  removeChannel,
  removeUser,
  setChannelCommands,
  setChannelLabel,
  setEnabled,
  setRemoteControl,
  tokenCleared,
  unlistedLinks,
  type ChatAgent,
  type ChatProject,
} from './chatSettingsModel';

const CH = 'C0123ABCDEF';
const CH2 = 'C0999ZZZZZZ';
const USER = 'U0123ABCDEF';
const D_CH = '123456789012345678';
const D_USER = '223456789012345678';
const slackRow = (over: Partial<ChatAllowedChannel> = {}): ChatAllowedChannel => ({ channelId: CH, commands: true, allowedUserIds: [USER], ...over });
const agent = (over: Partial<ChatAgent> = {}): ChatAgent => ({ ...DEFAULT_CONFIG.agent, ...over });
const project = (id: string, over: Partial<ChatProject> = {}): ChatProject => ({ id, displayName: id, ...over });

describe('channels', () => {
  it('a new channel is trimmed, named and cannot command; the other service is untouched', () => {
    expect(addChannel('slack', agent(), ` ${CH} `, ' ops ')).toEqual({ slackAllowedChannels: [{ channelId: CH, label: 'ops', commands: false, allowedUserIds: [] }] });
    expect(addChannel('discord', agent(), D_CH)).toEqual({ discordAllowedChannels: [{ channelId: D_CH, commands: false, allowedUserIds: [] }] });
  });

  it('refuses a name, an id of the other service, a user id and a listed channel', () => {
    const a = agent({ slackAllowedChannels: [slackRow()] });
    for (const id of ['#ops', D_CH, USER, '', 'c0123abcdef']) expect(addChannelProblem('slack', a, id), id).toBe('invalid');
    for (const id of ['general', CH, '123']) expect(addChannelProblem('discord', a, id), id).toBe('invalid');
    expect(addChannelProblem('slack', a, ' D0123ABCDEF')).toBe('dm');
    expect(addChannelProblem('slack', a, ` ${CH}`)).toBe('listed');
    expect(addChannel('slack', a, CH)).toEqual({});
  });

  it('changes only the row it names', () => {
    const other = slackRow({ channelId: CH2 });
    const a = agent({ slackAllowedChannels: [slackRow(), other] });
    expect(setChannelCommands('slack', a, CH, false).slackAllowedChannels).toEqual([slackRow({ commands: false }), other]);
    expect(setChannelLabel('slack', a, CH, ' x ').slackAllowedChannels?.[0].label).toBe('x');
    expect(setChannelLabel('slack', a, CH, ' ').slackAllowedChannels?.[0].label).toBeUndefined();
    expect(removeChannel('slack', a, CH)).toEqual({ slackAllowedChannels: [other] });
  });
});

describe('people', () => {
  it('adds and removes an id, refuses what is not one', () => {
    const a = agent({ discordAllowedChannels: [{ channelId: D_CH, commands: true, allowedUserIds: [] }] });
    const added = addUser('discord', a, D_CH, ` ${D_USER} `);
    expect(added.discordAllowedChannels?.[0].allowedUserIds).toEqual([D_USER]);
    expect(removeUser('discord', { ...a, ...added }, D_CH, D_USER).discordAllowedChannels?.[0].allowedUserIds).toEqual([]);
    expect(addUser('discord', a, D_CH, '@me')).toEqual({ discordAllowedChannels: a.discordAllowedChannels });
    expect(addUserProblem('slack', slackRow(), '@me')).toBe('invalid');
    expect(addUserProblem('slack', slackRow(), CH)).toBe('invalid');
    expect(addUserProblem('slack', slackRow(), USER)).toBe('listed');
  });
});

describe('project links', () => {
  it('writes one project\'s link of one service', () => {
    expect(projectLink('slack', CH)).toEqual({ slackChannelId: CH });
    expect(projectLink('discord', '')).toEqual({ discordChannelId: undefined });
  });

  it('several projects may share a channel; the first one gets the commands, terminal or not', () => {
    const a = project('a', { slackChannelId: CH });
    const b = project('b', { slackChannelId: CH, tabs: [{ name: 't' }] });
    expect(linkedProjects('slack', [a, b], CH)).toEqual([a, b]);
    expect(commandTarget('slack', [b, a], CH)).toEqual({ project: b, hasTerminal: true });
    expect(commandTarget('slack', [a, b], CH)).toEqual({ project: a, hasTerminal: false });
    expect(commandTarget('discord', [a, b], CH)).toBeNull();
  });

  it('a linked tab comes before any project', () => {
    const tab = { name: 'x', slackChannelId: CH };
    const b = project('b', { tabs: [{ name: 't' }, tab] });
    expect(commandTarget('slack', [project('a', { slackChannelId: CH, tabs: [{ name: 't' }] }), b], CH)).toEqual({ project: b, tab, hasTerminal: true });
  });

  it('finds projects linked to a channel that is not listed', () => {
    const projects = [project('a', { slackChannelId: CH }), project('b', { slackChannelId: CH2 }), project('c')];
    expect(unlistedLinks('slack', agent({ slackAllowedChannels: [slackRow()] }), projects).map((p) => p.id)).toEqual(['b']);
  });
});

describe('status', () => {
  const on = agent({ slackEnabled: true, slackRemoteControl: true, slackAllowedChannels: [slackRow()] });
  const linked = [project('a', { slackChannelId: CH })];
  const kind = (a: ChatAgent, projects: ChatProject[], token = true) => chatStatus('slack', a, projects, token);

  it('counts the channels that are really read', () => {
    expect(kind(on, linked)).toEqual({ kind: 'reading', count: 1, noTerminal: 1 });
    expect(kind(on, [{ ...linked[0], tabs: [{ name: 't' }] }])).toEqual({ kind: 'reading', count: 1, noTerminal: 0 });
    expect(kind(on, [project('a', { tabs: [{ name: 't', slackChannelId: CH }] })])).toEqual({ kind: 'reading', count: 1, noTerminal: 0 });
    expect(kind(on, [project('a')]).kind).toBe('nothing');
    expect(kind({ ...on, slackAllowedChannels: [slackRow({ commands: false })] }, linked).kind).toBe('nothing');
    expect(kind({ ...on, slackAllowedChannels: [slackRow({ allowedUserIds: [] })] }, linked).kind).toBe('nothing');
  });

  it('names what keeps it from running', () => {
    expect(kind(on, linked, false).kind).toBe('noToken');
    expect(kind({ ...on, slackEnabled: false }, linked).kind).toBe('off');
    expect(kind({ ...on, slackRemoteControl: false }, linked).kind).toBe('remoteOff');
    expect(chatStatus('discord', on, linked, true).kind).toBe('off');
  });
});

describe('switches and saving', () => {
  it('writes only its own service', () => {
    expect(setEnabled('discord', true)).toEqual({ discordEnabled: true });
    expect(setRemoteControl('slack', true)).toEqual({ slackRemoteControl: true });
    expect(tokenCleared('slack')).toEqual({ slackEnabled: false, slackRemoteControl: false });
  });

  it('keepChatSettings takes everything these screens write from the current config', () => {
    const current = agent({ slackEnabled: true, slackRemoteControl: true, slackAllowedChannels: [slackRow()], discordEnabled: true, discordRemoteControl: true });
    const old = { ...DEFAULT_CONFIG.agent, claudeModel: 'new' };
    const { discordEnabled, discordRemoteControl, discordAllowedChannels, slackEnabled, slackRemoteControl, slackAllowedChannels } = current;
    expect(keepChatSettings(current, old)).toEqual({ ...old, discordEnabled, discordRemoteControl, discordAllowedChannels, slackEnabled, slackRemoteControl, slackAllowedChannels });
  });

  it('never shows the token in an error', () => {
    expect(chatErrorText(new Error('bad tok-of-t1!'), 'tok-of-t1')).toBe('bad ***!');
    expect(chatErrorText('plain', '')).toBe('plain');
  });
});
