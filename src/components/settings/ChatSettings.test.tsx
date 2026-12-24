// The whole Settings panel with the real config provider, so saving on close is covered too.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, type OctoConfig } from '../../config/schema';
import { en } from '../../i18n/en';
import { fillText } from '../../terminal/agentBoardStorage';
import type { ChatAllowedChannel, ChatService } from '../../terminal/chatAccess';

const TOKEN = 'tok-of-t1';
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  kv: {} as Record<string, string>,
  config: {} as unknown,
  answers: {} as Record<string, (args: Record<string, unknown>) => unknown>,
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: (cmd: string, args?: unknown) => h.invoke(cmd, args) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.0.0' }));

import { ConfigProvider, useConfig } from '../../config/ConfigContext';
import { SettingsPanel, type ProjectInfo } from '../SettingsPanel';

const IDS = {
  discord: { channel: '123456789012345678', user: '223456789012345678', tokenKey: 'octo-discord-bot-token', verify: 'discord_verify_bot_token' },
  slack: { channel: 'C0123ABCDEF', user: 'U0123ABCDEF', tokenKey: 'octo-slack-bot-token', verify: 'slack_verify_token' },
} as const;
const SERVICES: ChatService[] = ['discord', 'slack'];
const calls = (cmd: string) => h.invoke.mock.calls.filter((c) => c[0] === cmd);
const settle = async () => {
  await act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
};

let current: OctoConfig;
const Probe = () => {
  current = useConfig().config;
  return null;
};
const handlers = { onSwitches: vi.fn(), onDiscordToken: vi.fn(), onSlackToken: vi.fn(), onAgent: vi.fn(), onProject: vi.fn(), onClose: vi.fn() };

/** Keeps the projects the way App does. */
function Panel({ initial, tab, errors }: { initial: ProjectInfo[]; tab: 'channels' | 'terminal' | 'integrations'; errors: { discord?: string; slack?: string } }) {
  const [projects, setProjects] = useState(initial);
  return (
    <SettingsPanel
      isOpen
      initialTab={tab}
      onClose={handlers.onClose}
      currentStyle={{ bg: '#000', text: '#fff', accent: '#0f0' }}
      projects={projects}
      onProjectUpdate={(id, updates) => {
        handlers.onProject(id, updates);
        setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, ...updates } : p)));
      }}
      onAgentSettingsChange={handlers.onAgent}
      onDiscordBotTokenChange={handlers.onDiscordToken}
      onSlackBotTokenChange={handlers.onSlackToken}
      onChatSwitchesChange={handlers.onSwitches}
      discordReceiveError={errors.discord}
      slackReceiveError={errors.slack}
    />
  );
}

async function open({ agent = {}, tab = 'channels', token = TOKEN, alpha = {}, beta = {}, errors = {} }: {
  agent?: Partial<OctoConfig['agent']>;
  tab?: 'channels' | 'terminal' | 'integrations';
  token?: string;
  alpha?: Partial<ProjectInfo>;
  beta?: Partial<ProjectInfo>;
  errors?: { discord?: string; slack?: string };
} = {}) {
  h.kv = token ? { 'octo-discord-bot-token': token, 'octo-slack-bot-token': token } : {};
  h.config = { ...DEFAULT_CONFIG, language: 'en', agent: { ...DEFAULT_CONFIG.agent, telegramAccessMigrated: true, ...agent } };
  const base = { workDir: '/tmp/x', icon: '', styleIndex: 0, fontIndex: 0 };
  render(
    <ConfigProvider>
      <Probe />
      <Panel tab={tab} errors={errors} initial={[{ ...base, id: 'p1', displayName: 'alpha', ...alpha }, { ...base, id: 'p2', displayName: 'beta', ...beta }]} />
    </ConfigProvider>,
  );
  await settle();
}
const section = (service: ChatService) => within(screen.getByTestId(`${service}-settings`));
const press = async (service: ChatService, name: string) => {
  fireEvent.click(section(service).getByRole('button', { name }));
  await settle();
};
const type = (service: ChatService, label: string, value: string) => fireEvent.change(section(service).getByLabelText(label), { target: { value } });
const status = (service: ChatService) => screen.getByTestId(`${service}-status`).textContent;
const list = (service: ChatService) => (service === 'discord' ? current.agent.discordAllowedChannels : current.agent.slackAllowedChannels);
const rowFor = (service: ChatService, over: Partial<ChatAllowedChannel> = {}): ChatAllowedChannel => ({ channelId: IDS[service].channel, commands: true, allowedUserIds: [IDS[service].user], ...over });

beforeEach(() => {
  // A failed database write falls back to localStorage, which would leak into the next test.
  localStorage.clear();
  h.answers = {};
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (h.answers[cmd]) return h.answers[cmd](args);
    if (cmd === 'read_config') return JSON.stringify(h.config);
    if (cmd === 'kv_get') return h.kv[args.key as string] ?? null;
    if (cmd === 'kv_set') { h.kv[args.key as string] = args.value as string; return null; }
    if (cmd === 'kv_delete') { delete h.kv[args.key as string]; return null; }
    if (cmd === 'discord_verify_bot_token') return { id: '1', username: 'demo-bot' };
    if (cmd === 'slack_verify_token') return { ok: true, user_id: 'U1', user: 'demo-bot', team: 'acme' };
    if (['list_system_fonts', 'agent_personas_list', 'list_local_whisper_models'].includes(cmd)) return [];
    return null;
  });
  for (const f of Object.values(handlers)) f.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe.each(SERVICES)('%s', (service) => {
  const ids = IDS[service];
  const enabledKey = `${service}Enabled` as const;
  const remoteKey = `${service}RemoteControl` as const;
  const channelsKey = `${service}AllowedChannels` as const;
  const linkKey = `${service}ChannelId` as const;
  const onToken = service === 'discord' ? handlers.onDiscordToken : handlers.onSlackToken;

  it('channel, person, commands and project: every step is stored and the status follows', async () => {
    await open({ agent: { [enabledKey]: true, [remoteKey]: true } });
    expect(section(service).getByText(en['settings.agent.chat.noChannels'])).toBeTruthy();
    type(service, en['settings.agent.chat.channelId'], ids.channel);
    type(service, en['settings.agent.chat.newLabel'], 'ops');
    await press(service, en['settings.agent.chat.addChannel']);
    expect(list(service)).toEqual([{ channelId: ids.channel, label: 'ops', commands: false, allowedUserIds: [] }]);
    expect(section(service).getByText(en['settings.agent.chat.notLinked'])).toBeTruthy();
    expect(status(service)).toBe(en['settings.agent.chat.status.nothing']);

    fireEvent.click(section(service).getByLabelText(en['settings.agent.telegram.allowCommands']));
    type(service, en['settings.agent.chat.userId'], ids.user);
    await press(service, en['settings.agent.chat.addUser']);
    expect(list(service)).toEqual([{ channelId: ids.channel, label: 'ops', commands: true, allowedUserIds: [ids.user] }]);

    fireEvent.change(section(service).getByLabelText(en['settings.agent.chat.project']), { target: { value: 'p2' } });
    await settle();
    expect(handlers.onProject.mock.calls).toEqual([['p2', { [linkKey]: ids.channel }]]);
    expect(section(service).getByText(fillText(en['settings.agent.chat.noTerminal'], { project: 'beta' }))).toBeTruthy();
    expect(status(service)).toBe(`${fillText(en['settings.agent.chat.status.reading'], { count: 1 })} ${fillText(en['settings.agent.chat.status.noTerminal'], { count: 1 })}`);
  });

  it('says where commands go: the first linked project, or a linked tab before it', async () => {
    const agent = { [enabledKey]: true, [remoteKey]: true, [channelsKey]: [rowFor(service)] };
    await open({ agent, alpha: { [linkKey]: ids.channel, tabs: [{ name: 'main' }] } });
    expect(section(service).getByText(fillText(en['settings.agent.chat.commandsTo'], { project: 'alpha' }))).toBeTruthy();
    expect(status(service)).toBe(fillText(en['settings.agent.chat.status.reading'], { count: 1 }));
    cleanup();
    await open({ agent, alpha: { tabs: [{ name: 'main' }, { name: 'bot', [linkKey]: ids.channel }] } });
    expect(section(service).getByText(fillText(en['settings.agent.chat.commandsToTab'], { project: 'alpha', tab: 'bot' }))).toBeTruthy();
  });

  it('shows a tab link while commands are off too', async () => {
    await open({ agent: { [channelsKey]: [rowFor(service, { commands: false })] }, alpha: { tabs: [{ name: 'bot', [linkKey]: ids.channel }] } });
    expect(section(service).getByText(fillText(en['settings.agent.chat.commandsToTab'], { project: 'alpha', tab: 'bot' }))).toBeTruthy();
    expect(section(service).queryByText(en['settings.agent.chat.notLinked'])).toBeNull();
  });

  it('several linked projects: says that the first one in the list receives the commands', async () => {
    await open({ agent: { [channelsKey]: [rowFor(service)] }, beta: { [linkKey]: ids.channel, tabs: [{ name: 'main' }] } });
    const toBeta = fillText(en['settings.agent.chat.commandsTo'], { project: 'beta' });
    expect(section(service).getByText(toBeta)).toBeTruthy(); // one project: no note
    fireEvent.change(section(service).getByLabelText(en['settings.agent.chat.project']), { target: { value: 'p1' } });
    await settle();
    const toAlpha = fillText(en['settings.agent.chat.noTerminal'], { project: 'alpha' });
    expect(section(service).getByText(`${toAlpha} ${en['settings.agent.chat.firstProject']}`)).toBeTruthy();
  });

  it('linking a second project keeps the first one linked, and each unlinks alone', async () => {
    await open({ agent: { [channelsKey]: [rowFor(service)] }, alpha: { [linkKey]: ids.channel } });
    fireEvent.change(section(service).getByLabelText(en['settings.agent.chat.project']), { target: { value: 'p2' } });
    await settle();
    expect(handlers.onProject.mock.calls).toEqual([['p2', { [linkKey]: ids.channel }]]);
    expect(section(service).getByRole('button', { name: 'Unlink alpha' })).toBeTruthy();
    await press(service, 'Unlink beta');
    expect(handlers.onProject.mock.calls.slice(1)).toEqual([['p2', { [linkKey]: undefined }]]);
    expect(section(service).getByRole('button', { name: 'Unlink alpha' })).toBeTruthy();
  });

  it('Unlink on an unlisted channel leaves another project with the same channel alone', async () => {
    await open({ alpha: { [linkKey]: ids.channel }, beta: { [linkKey]: ids.channel } });
    const line = (project: string) => section(service).queryByText(fillText(en['settings.agent.chat.unlisted'], { project, channel: ids.channel }));
    fireEvent.click(within(line('alpha')?.parentElement as HTMLElement).getByRole('button', { name: en['settings.agent.telegram.unlink'] }));
    await settle();
    expect(handlers.onProject.mock.calls).toEqual([['p1', { [linkKey]: undefined }]]);
    expect(line('alpha')).toBeNull();
    expect(line('beta')).toBeTruthy();
  });

  it('a new name is saved on Enter, and when Settings goes away while typing', async () => {
    await open({ agent: { [channelsKey]: [rowFor(service)] } });
    const name = () => section(service).getByLabelText(en['settings.agent.chat.label']);
    fireEvent.change(name(), { target: { value: ' ops ' } });
    expect(list(service)[0].label).toBeUndefined();
    fireEvent.keyDown(name(), { key: 'Enter' });
    await settle();
    expect(list(service)[0].label).toBe('ops');
    fireEvent.change(name(), { target: { value: 'dev' } });
    fireEvent.click(screen.getByRole('tab', { name: en['settings.tab.terminal'] })); // no blur, as with Esc
    await settle();
    expect(list(service)).toEqual([rowFor(service, { label: 'dev' })]);
  });

  it('removing a row while its name is being edited does not bring it back', async () => {
    await open({ agent: { [channelsKey]: [rowFor(service)] } });
    fireEvent.change(section(service).getByLabelText(en['settings.agent.chat.label']), { target: { value: 'ops' } });
    await press(service, en['settings.agent.chat.remove']);
    expect(list(service)).toEqual([]);
  });

  it.each(['clear', 'save'] as const)('%s hides the next token again', async (button) => {
    await open();
    const inputType = () => (section(service).getByLabelText(en['settings.agent.telegram.botToken']) as HTMLInputElement).type;
    await press(service, en['settings.common.show']);
    expect(inputType()).toBe('text');
    if (button === 'save') type(service, en['settings.agent.telegram.botToken'], 'tok-of-t2');
    await press(service, en[`settings.agent.telegram.${button}`]);
    expect(h.kv[ids.tokenKey]).toBe(button === 'save' ? 'tok-of-t2' : undefined);
    expect(inputType()).toBe('password');
  });

  it('refuses a name instead of an id and says why', async () => {
    await open({ agent: { [channelsKey]: [rowFor(service)] } });
    type(service, en['settings.agent.chat.channelId'], '#general');
    await press(service, en['settings.agent.chat.addChannel']);
    expect(section(service).getByRole('alert').textContent).toBe(en[`settings.agent.${service}.channelInvalid`]);
    type(service, en['settings.agent.chat.channelId'], ids.channel);
    await press(service, en['settings.agent.chat.addChannel']);
    expect(section(service).getByRole('alert').textContent).toBe(en['settings.agent.telegram.alreadyAllowed']);
    type(service, en['settings.agent.chat.channelId'], '');
    type(service, en['settings.agent.chat.userId'], '@me');
    await press(service, en['settings.agent.chat.addUser']);
    expect(section(service).getByRole('alert').textContent).toBe(en[`settings.agent.${service}.userInvalid`]);
    expect(list(service)).toEqual([rowFor(service)]);
  });

  it('remote control is off by default; on with nobody listed says so and tells App', async () => {
    await open({ agent: { [enabledKey]: true } });
    const box = section(service).getByLabelText(en['settings.agent.telegram.remoteControl']) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(section(service).queryByText(en['settings.agent.chat.remoteNobody'])).toBeNull();
    fireEvent.click(box);
    await settle();
    expect(section(service).getByText(en['settings.agent.chat.remoteNobody'])).toBeTruthy();
    expect(current.agent[remoteKey]).toBe(true);
    expect(handlers.onSwitches.mock.lastCall?.[0]).toMatchObject({ [enabledKey]: true, [remoteKey]: true });
  });

  it('saving the first token tells App at once, shows the bot and starts with remote control off', async () => {
    await open({ token: '', agent: { [enabledKey]: true, [remoteKey]: true } });
    expect(status(service)).toBe(en['settings.agent.chat.status.noToken']);
    type(service, en['settings.agent.telegram.botToken'], ` ${TOKEN} `);
    await press(service, en['settings.agent.telegram.save']);
    expect(h.kv[ids.tokenKey]).toBe(TOKEN);
    expect(onToken.mock.calls).toEqual([[TOKEN]]);
    expect(section(service).getByText(/demo-bot/).textContent).toContain(en['settings.agent.chat.remoteTurnedOff']);
    expect(current.agent[remoteKey]).toBe(false);
  });

  it('a token that could not be saved is not passed on', async () => {
    await open({ token: '' });
    h.answers.kv_set = () => { throw new Error('locked'); };
    type(service, en['settings.agent.telegram.botToken'], TOKEN);
    await press(service, en['settings.agent.telegram.save']);
    expect(section(service).getByRole('alert').textContent).toBe(en['settings.agent.telegram.tokenNotSaved']);
    expect(onToken).not.toHaveBeenCalled();
  });

  it('Verify shows the reason without the token', async () => {
    await open();
    h.answers[ids.verify] = () => { throw `401 for ${TOKEN}`; };
    await press(service, en['settings.agent.telegram.verify']);
    expect(section(service).getByRole('alert').textContent).toBe('401 for ***');
  });

  it('clearing the token turns the service off', async () => {
    await open({ agent: { [enabledKey]: true, [remoteKey]: true, [channelsKey]: [rowFor(service)] } });
    await press(service, en['settings.agent.telegram.clear']);
    expect(h.kv[ids.tokenKey]).toBeUndefined();
    expect(onToken.mock.calls).toEqual([['']]);
    expect(current.agent).toMatchObject({ [enabledKey]: false, [remoteKey]: false, [channelsKey]: [rowFor(service)] });
  });

  it('closing Settings keeps a row and a switch changed just before', async () => {
    await open();
    type(service, en['settings.agent.chat.channelId'], ids.channel);
    await press(service, en['settings.agent.chat.addChannel']);
    fireEvent.click(section(service).getByLabelText(en['settings.agent.telegram.enabled']));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await settle();
    expect(handlers.onClose).toHaveBeenCalled();
    expect(list(service)).toEqual([{ channelId: ids.channel, commands: false, allowedUserIds: [] }]);
    expect(current.agent[enabledKey]).toBe(true);
    expect(handlers.onAgent.mock.lastCall?.[0]).toMatchObject({ [enabledKey]: true, [channelsKey]: list(service) });
  });

  it('removing a channel leaves the project link, shown as not on the list', async () => {
    await open({ agent: { [channelsKey]: [rowFor(service)] }, alpha: { [linkKey]: ids.channel } });
    await press(service, en['settings.agent.chat.remove']);
    expect(list(service)).toEqual([]);
    expect(handlers.onProject).not.toHaveBeenCalled();
    expect(section(service).getByText(fillText(en['settings.agent.chat.unlisted'], { project: 'alpha', channel: ids.channel }))).toBeTruthy();
  });

  it('offers a channel that a project is linked to but the list does not have', async () => {
    await open({ alpha: { [linkKey]: ids.channel } });
    const line = section(service).getByText(fillText(en['settings.agent.chat.unlisted'], { project: 'alpha', channel: ids.channel })).parentElement as HTMLElement;
    fireEvent.click(within(line).getByRole('button', { name: en['settings.agent.chat.addChannel'] }));
    await settle();
    expect(list(service)).toEqual([{ channelId: ids.channel, commands: false, allowedUserIds: [] }]);
    expect(handlers.onProject).not.toHaveBeenCalled();
  });

  it('shows why reading fails, only while it runs', async () => {
    const errors = { [service]: 'no access' };
    const text = fillText(en['settings.agent.telegram.receivingFailed'], { error: 'no access' });
    await open({ errors, agent: { [enabledKey]: true, [remoteKey]: true } });
    expect(section(service).getByText(text)).toBeTruthy();
    fireEvent.click(section(service).getByLabelText(en['settings.agent.telegram.remoteControl']));
    await settle();
    expect(section(service).queryByText(text)).toBeNull();
  });
});

describe('opening Settings', () => {
  it('asks neither service anything', async () => {
    await open();
    expect([...calls('discord_verify_bot_token'), ...calls('slack_verify_token'), ...calls('http_request')]).toEqual([]);
  });
});

describe('Slack channel list', () => {
  it('picks a fetched channel with its name, over several pages', async () => {
    h.answers.http_request = (args) => {
      const second = (args.input as { url: string }).url.includes('cursor=next%3D');
      return { status: 200, body: JSON.stringify({ ok: true, channels: second ? [{ id: IDS.slack.channel, name: 'ops' }] : [{ id: 'C0999ZZZZZZ', name: 'other' }], response_metadata: { next_cursor: second ? '' : 'next=' } }) };
    };
    await open();
    await press('slack', en['settings.integrations.slack.fetchChannels']);
    fireEvent.change(section('slack').getByLabelText(en['settings.integrations.slack.selectChannel']), { target: { value: IDS.slack.channel } });
    await settle();
    expect(list('slack')).toEqual([{ channelId: IDS.slack.channel, label: '#ops', commands: false, allowedUserIds: [] }]);
  });

  it('refuses a direct message id and says why', async () => {
    await open();
    type('slack', en['settings.agent.chat.channelId'], 'D0123ABCDEF');
    await press('slack', en['settings.agent.chat.addChannel']);
    expect(section('slack').getByRole('alert').textContent).toBe(en['settings.agent.slack.channelDm']);
    expect(list('slack')).toEqual([]);
  });

  it('says which scope is missing', async () => {
    h.answers.http_request = () => ({ status: 200, body: JSON.stringify({ ok: false, error: 'missing_scope', needed: 'groups:read' }) });
    await open();
    await press('slack', en['settings.integrations.slack.fetchChannels']);
    expect(section('slack').getByRole('alert').textContent).toBe('Slack API error: missing_scope (groups:read)');
  });
});

describe('Integrations tab', () => {
  it('keeps the default channel of the Hub feed and points to the new place for the rest', async () => {
    await open({ tab: 'integrations' });
    expect(screen.getByText(en['settings.integrations.slack.moved'])).toBeTruthy();
    expect(screen.getByText(en['settings.integrations.slack.defaultChannel'])).toBeTruthy();
    expect(screen.queryByText(en['settings.integrations.slack.globalToken'])).toBeNull();
  });
});
