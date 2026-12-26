import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../config/schema';
import { isProtectedConfigPath, keepProtectedConfig, protectedConfigRefusal } from './agentBoardStorage';
import { DEFAULT_CHAT_ACCESS, DEFAULT_CHAT_MIRROR, keepChatAccess, normalizeMirrorChannels } from './chatAccess';
import { linkChatToTab } from './chatLinks';
import { chatMirrorLink, chatMirrorTarget, type ChatMirrorRules } from './chatMirrorLinks';

const DISCORD = '100000000000000001';
const SLACK = 'C0000001';

const rules: ChatMirrorRules = {
  discordEnabled: true,
  discordMirrorCommands: true,
  discordMirrorOutput: true,
  discordAllowedChannels: [{ channelId: DISCORD, commands: false, allowedUserIds: [] }],
  discordMirrorChannels: [DISCORD],
  slackEnabled: true,
  slackMirrorCommands: true,
  slackMirrorOutput: true,
  slackAllowedChannels: [{ channelId: SLACK, commands: false, allowedUserIds: [] }],
  slackMirrorChannels: [SLACK],
};

interface Tab { id: string; name: string; telegramChatId?: string; discordChannelId?: string; slackChannelId?: string }
const projects: { icon: string; displayName: string; slackChannelId?: string; terminals: Tab[] }[] = [
  { icon: 'P', displayName: 'web', terminals: [{ id: 't1', name: 'one', discordChannelId: DISCORD, slackChannelId: SLACK }, { id: 't2', name: 'two' }] },
  { icon: 'Q', displayName: 'api', terminals: [{ id: 't3', name: 'three' }] },
];

describe.each([
  ['discord', DISCORD, 'discordChannelId'],
  ['slack', SLACK, 'slackChannelId'],
] as const)('%s: where a tab mirrors to', (service, channel, linkKey) => {
  it('the channel linked to the tab, with the project and tab name', () => {
    expect(chatMirrorLink(service, rules, projects, 't1'))
      .toEqual({ enabled: true, mirrorCommands: true, mirrorOutput: true, label: 'P web / one', channelId: channel });
  });

  it('nowhere without a link, or for a tab that is gone', () => {
    for (const id of ['t2', 't3', 'gone']) expect(chatMirrorLink(service, rules, projects, id)).toBeUndefined();
    expect(chatMirrorLink(service, rules, [], 't1')).toBeUndefined();
  });

  it.each([
    ['the integration is off', { [`${service}Enabled`]: false }],
    ['the channel is not on the allowed list', { [`${service}AllowedChannels`]: [] }],
    ['the channel did not opt in', { [`${service}MirrorChannels`]: [] }],
  ])('nowhere when %s', (_, change) => {
    const changed = { ...rules, ...change } as ChatMirrorRules;
    expect(chatMirrorTarget(service, rules, channel)).toBe(channel);
    expect(chatMirrorTarget(service, changed, channel)).toBe('');
    expect(chatMirrorLink(service, changed, projects, 't1')).toBeUndefined();
  });

  it('follows the link to another tab', () => {
    const moved = linkChatToTab(projects, linkKey, channel, 't3');
    expect(chatMirrorLink(service, rules, moved, 't1')).toBeUndefined();
    expect(chatMirrorLink(service, rules, moved, 't3')).toMatchObject({ label: 'Q api / three', channelId: channel });
  });

  it('one tab only when two hold the same link: the one the commands go to', () => {
    const twice = [projects[0], { ...projects[1], terminals: [{ id: 't3', name: 'three', [linkKey]: channel }] }];
    expect(chatMirrorLink(service, rules, twice, 't1')).toBeDefined();
    expect(chatMirrorLink(service, rules, twice, 't3')).toBeUndefined();
  });

  it('keeps the older switches', () => {
    const off = { ...rules, [`${service}MirrorOutput`]: false } as ChatMirrorRules;
    expect(chatMirrorLink(service, off, projects, 't1')).toMatchObject({ mirrorCommands: true, mirrorOutput: false });
  });

  it('a very long name cannot fill the message', () => {
    const long = [{ ...projects[0], displayName: 'x'.repeat(5000) }];
    expect(chatMirrorLink(service, rules, long, 't1')!.label).toHaveLength(100);
  });

  it('names cannot open a code block or a new line, and their secrets are hidden before the cut', () => {
    const label = (displayName: string, name: string) => chatMirrorLink(service, rules, [
      { ...projects[0], displayName, terminals: [{ ...projects[0].terminals[0], name }] },
    ], 't1')!.label;
    expect(label('a```b', 'one\r\n\ttwo\u2028three')).toBe("P a'''b / one two three");
    expect(label('web', 'GH_TOKEN=placeholder-value')).toBe('P web / GH_TOKEN=***');
    expect(label('x'.repeat(80), `GH_TOKEN=${'v'.repeat(50)}`)).not.toContain('v');
    expect(label(`${'x'.repeat(97)}😀`, 'one')).toBe(`P ${'x'.repeat(97)}`);
  });
});

it('a link on the project alone mirrors no tab', () => {
  const linked = [{ ...projects[1], slackChannelId: SLACK }];
  expect(chatMirrorLink('slack', rules, linked, 't3')).toBeUndefined();
});

describe('the config keys', () => {
  it('are empty by default, so nothing is mirrored', () => {
    for (const raw of [{}, { agent: { discordEnabled: true, slackEnabled: true } }, { agent: { discordMirrorChannels: 'x', slackMirrorChannels: true } }]) {
      const { agent } = validateConfig(raw);
      expect([agent.discordMirrorChannels, agent.slackMirrorChannels]).toEqual([[], []]);
    }
  });

  it('keep only channel ids of their service', () => {
    const { agent } = validateConfig({ agent: {
      discordMirrorChannels: [` ${DISCORD} `, DISCORD, Number(DISCORD), '*', SLACK, null],
      slackMirrorChannels: [SLACK, '#general', DISCORD, 'U0000001', { channelId: SLACK }],
    } });
    expect([agent.discordMirrorChannels, agent.slackMirrorChannels]).toEqual([[DISCORD], [SLACK]]);
    expect(normalizeMirrorChannels('slack', { 0: SLACK })).toEqual([]);
  });

  it('only the user changes them: not an agent, and not an older copy in Settings', () => {
    for (const [key, label] of [['discordMirrorChannels', 'Discord'], ['slackMirrorChannels', 'Slack']]) {
      expect(isProtectedConfigPath(`agent.${key}`)).toBe(true);
      expect(isProtectedConfigPath(`agent.${key}.0`)).toBe(true);
      expect(protectedConfigRefusal(`agent.${key}`)).toContain(`from ${label},`);
      expect(keepProtectedConfig<unknown>({ agent: { [key]: [] } }, { agent: { [key]: ['x'] } })).toEqual({ agent: { [key]: [] } });
    }
    const current = { ...DEFAULT_CHAT_ACCESS, discordMirrorChannels: [], slackMirrorChannels: [SLACK] };
    const panel = { ...DEFAULT_CHAT_ACCESS, ...DEFAULT_CHAT_MIRROR, discordMirrorChannels: [DISCORD] };
    expect(keepChatAccess(current, panel)).toEqual(current);
  });
});

describe('wiring (source text; the app is not started here)', () => {
  const terminal = readFileSync('src/XTerminal.tsx', 'utf8');

  it('XTerminal sends new output and submitted commands to every service', () => {
    const output = terminal.slice(terminal.indexOf('const mirrorOutputToChats'), terminal.indexOf('const mirrorCommandToChats'));
    for (const call of ['enqueueTelegramOutput(', 'enqueueDiscordOutput(', 'enqueueSlackOutput(']) expect(output).toContain(call);
    // The definitions aside, output reaches the mirrors only through that function.
    expect(terminal.match(/mirrorOutputToChats\(terminalId, /g)).toHaveLength(2);
    expect(terminal.match(/enqueue(?:Telegram|Discord|Slack)Output\(terminalId/g)).toHaveLength(3);
    const command = terminal.slice(terminal.indexOf('const mirrorCommandToChats'), terminal.indexOf('const mirrorOctoCommand'));
    for (const call of ['enqueueDiscordCommand(', 'enqueueSlackCommand(']) expect(command).toContain(call);
    expect(terminal).toContain('setTerminalStatesGetter(() => terminalStates);');
  });

  it('App tells the mirrors which links there are', () => {
    expect(readFileSync('src/App.tsx', 'utf8')).toContain('setChatMirrorProjects(() => projectsRef.current)');
  });
});
