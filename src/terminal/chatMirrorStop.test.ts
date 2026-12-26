// How the person at the computer sees and stops a running mirror, and what is checked right before a send.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from 'xterm';
import { de } from '../i18n/de';
import { en } from '../i18n/en';
import { es } from '../i18n/es';
import { fr } from '../i18n/fr';
import { it as italian } from '../i18n/it';
import { ja } from '../i18n/ja';
import { ko } from '../i18n/ko';
import { zh } from '../i18n/zh';
import { chatMayCommand, createChatCursors } from './chatAccess';
import { acknowledgeChatMirror, currentChatMirrorLink, resetChatMirrorForTest, setChatMirrorProjects, stopChatMirror } from './chatMirror';
import { chatMirrorToast, limitToasts, onChatMirrorNotice, type ChatMirrorNotice } from './chatMirrorNotice';
import { enqueueDiscordCommand, enqueueDiscordOutput } from './discordMirror';
import { setTerminalStatesGetter, type MirrorState } from './remoteMirror';
import { enqueueSlackCommand, enqueueSlackOutput } from './slackMirror';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), agent: {} as Record<string, unknown>, token: async () => 'tok-of-t1' }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock('../hooks/useKV', () => ({ kvGet: () => mocks.token() }));
vi.mock('../config/ConfigContext', () => ({ getConfigSnapshot: () => ({ agent: mocks.agent }) }));

const SERVICES = [
  { service: 'discord', output: enqueueDiscordOutput, command: enqueueDiscordCommand, first: '100000000000000001', second: '100000000000000002' },
  { service: 'slack', output: enqueueSlackOutput, command: enqueueSlackCommand, first: 'C0000001', second: 'C0000002' },
] as const;

let notices: ChatMirrorNotice[] = [];
let stopListening = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  resetChatMirrorForTest();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.token = async () => 'tok-of-t1';
  mocks.agent = {};
  for (const { service, first, second } of SERVICES) {
    Object.assign(mocks.agent, {
      [`${service}Enabled`]: true,
      [`${service}MirrorCommands`]: true,
      [`${service}MirrorOutput`]: true,
      [`${service}AllowedChannels`]: [{ channelId: first, label: 'team', commands: false, allowedUserIds: [] }, { channelId: second, commands: false, allowedUserIds: [] }],
      [`${service}MirrorChannels`]: [first, second],
    });
  }
  notices = [];
  stopListening = onChatMirrorNotice((notice) => notices.push(notice));
});
afterEach(() => {
  stopListening();
  setTerminalStatesGetter(() => new Map());
  setChatMirrorProjects(() => []);
  vi.useRealTimers();
});

describe.each(SERVICES)('$service', ({ service, output, command, first, second }) => {
  const key = `${service}ChannelId`;

  /** Two tabs, `t1` linked to the first channel. */
  function tabs() {
    const rows = ['one'];
    const term = { get rows() { return rows.length; }, cols: 80, buffer: { active: { baseY: 0, getLine: (i: number) => ({ isWrapped: false, translateToString: () => rows[i] ?? '' }) } } } as unknown as Terminal;
    const states = new Map<string, MirrorState>([['t1', { term }], ['t2', { term }]]);
    const t1: Record<string, string> & { id: string; name: string } = { id: 't1', name: 'one', [key]: first };
    const t2: Record<string, string> & { id: string; name: string } = { id: 't2', name: 'two' };
    setTerminalStatesGetter(() => states);
    setChatMirrorProjects(() => [{ icon: 'P', displayName: 'web', terminals: [t1, t2] }]);
    return {
      rows, t1, t2,
      show: async (id = 't1') => { output(id, ''); await vi.advanceTimersByTimeAsync(40_000); },
      sent: () => mocks.invoke.mock.calls.filter(([command]) => command !== 'chat_mirror_stop').map(([, args]) => args.channelId ?? args.channel),
    };
  }

  /** The token read ends only when the returned function is called. */
  function holdToken() {
    let go = () => {};
    mocks.token = () => new Promise((resolve) => { go = () => resolve('tok-of-t1'); });
    return () => go();
  }

  it('the first screen that leaves is announced, with the name of the channel and the tab', async () => {
    const t = tabs();
    await t.show();
    expect(notices).toEqual([{ service, channelId: first, channelLabel: 'team', terminalId: 't1', tabLabel: 'P web / one' }]);
    expect(t.sent()).toHaveLength(1);
  });

  it('a command that leaves first is announced too', async () => {
    tabs();
    command('t1', 'ls');
    await vi.advanceTimersByTimeAsync(0);
    expect(notices).toHaveLength(1);
  });

  it('the notice is repeated while screens go out, until somebody closes it', async () => {
    const t = tabs();
    await t.show();
    t.rows[0] = 'two';
    await t.show();
    expect(notices).toHaveLength(2);
    acknowledgeChatMirror(notices[0]);
    t.rows[0] = 'three';
    await t.show();
    expect(notices).toHaveLength(2);
    expect(t.sent()).toHaveLength(3);
  });

  it('closed by hand, the notice comes back with its button after 10 minutes, if something still leaves', async () => {
    const t = tabs();
    await t.show();
    acknowledgeChatMirror(notices[0]);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    t.rows[0] = 'two';
    await t.show();
    expect(notices).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(notices).toHaveLength(1);
    t.rows[0] = 'three';
    await t.show();
    expect(notices).toHaveLength(2);
    stopChatMirror(service, notices[1].channelId);
    t.rows[0] = 'four';
    await t.show();
    expect(t.sent()).toHaveLength(3);
  });

  it('Stop does not touch commands that come from the channel', async () => {
    const user = service === 'discord' ? '200000000000000001' : 'U0000001';
    const access = { discordAllowedChannels: [], slackAllowedChannels: [], [`${service}AllowedChannels`]: [{ channelId: first, commands: true, allowedUserIds: [user] }] };
    stopChatMirror(service, first);
    expect(chatMayCommand(service, access, first, user)).toBe(true);
    expect(createChatCursors(service).channels(access, [first])).toEqual([first]);
    // The pollers in App.tsx never ask about a stop; the button is its only use there.
    const app = readFileSync('src/App.tsx', 'utf8');
    expect(app.match(/stopChatMirror/g)).toHaveLength(2);
    expect(app).not.toContain('currentChatMirrorLink');
  });

  it('nothing is announced when nothing leaves', async () => {
    const t = tabs();
    mocks.agent[`${service}MirrorChannels`] = [];
    await t.show();
    expect(notices).toEqual([]);
  });

  it('Stop ends it at once: screens, commands, and the screen that is waiting', async () => {
    const t = tabs();
    await t.show();
    t.rows[0] = 'secret';
    output('t1', '');
    stopChatMirror(service, first);
    await vi.advanceTimersByTimeAsync(600_000);
    await t.show();
    command('t1', 'ls');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(currentChatMirrorLink(service, 't1')).toBeUndefined();
  });

  it('Stop counts for a message whose token is being read', async () => {
    const t = tabs();
    const go = holdToken();
    await t.show();
    stopChatMirror(service, first);
    go();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toEqual([]);
  });

  it('the channel cannot undo a stop: /project links a new tab, and that one is not mirrored either', async () => {
    const t = tabs();
    stopChatMirror(service, first);
    Object.assign(t.t1, { [key]: '' });
    Object.assign(t.t2, { [key]: first });
    await t.show('t2');
    expect(t.sent()).toEqual([]);
  });

  it('Stop leaves other channels alone', async () => {
    const t = tabs();
    stopChatMirror(service, second);
    await t.show();
    expect(t.sent()).toEqual([first]);
  });

  it.each([
    ['the permission is removed', () => { mocks.agent[`${service}MirrorChannels`] = []; }],
    ['the channel leaves the allowed list', () => { mocks.agent[`${service}AllowedChannels`] = []; }],
    ['the integration is turned off', () => { mocks.agent[`${service}Enabled`] = false; }],
    ['the link is removed', (t: ReturnType<typeof tabs>) => { Object.assign(t.t1, { [key]: '' }); }],
    ['the channel is linked to another tab', (t: ReturnType<typeof tabs>) => { Object.assign(t.t1, { [key]: '' }); Object.assign(t.t2, { [key]: first }); }],
    ['the tab is linked to another channel', (t: ReturnType<typeof tabs>) => { Object.assign(t.t1, { [key]: second }); }],
  ])('nothing goes out when %s while the token is read', async (_, change) => {
    const t = tabs();
    const go = holdToken();
    await t.show();
    change(t);
    go();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('a link removed while the screen waits: nothing; moved: only the new channel', async () => {
    const t = tabs();
    output('t1', '');
    await vi.advanceTimersByTimeAsync(1000);
    Object.assign(t.t1, { [key]: '' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toEqual([]);
    Object.assign(t.t1, { [key]: first });
    output('t1', '');
    await vi.advanceTimersByTimeAsync(1000);
    Object.assign(t.t1, { [key]: second });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toEqual([second]);
  });

  it.each([
    ['the permission is removed', () => { mocks.agent[`${service}MirrorChannels`] = []; }],
    ['it is stopped', () => { stopChatMirror(service, first); }],
  ])('a lost screen is not sent again once %s', async (_, change) => {
    const t = tabs();
    mocks.invoke.mockRejectedValueOnce({ kind: 'failed', message: 'x' });
    output('t1', '');
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.sent()).toHaveLength(1);
    change();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.sent()).toHaveLength(1);
  });
});

describe('the notice on screen', () => {
  const notice: ChatMirrorNotice = { service: 'slack', channelId: 'C0000001', channelLabel: 'team', terminalId: 't1', tabLabel: 'P web / one' };

  it('names service, channel and tab in every language, stays long, and stops only that channel', () => {
    const stop = vi.fn();
    const seen = vi.fn();
    for (const words of [de, en, es, fr, italian, ja, ko, zh]) {
      const toast = chatMirrorToast(notice, (key) => words[key], { stop, seen });
      expect(toast.title).toContain('Slack');
      expect(toast.title).toContain('#team');
      expect(toast.prompt).toContain('P web / one');
      expect(toast.title + toast.prompt + toast.action.label).not.toMatch(/[{}]/);
      expect(toast).toMatchObject({ id: 'chat-mirror:slack:C0000001:t1', kind: 'info', showMs: 600_000 });
    }
    const toast = chatMirrorToast({ ...notice, channelLabel: '#$& ops' }, (key) => en[key], { stop, seen });
    expect(toast.title).toBe("This tab's screen is being sent to Slack #$& ops");
    toast.action.run();
    expect(stop.mock.calls).toEqual([['slack', 'C0000001']]);
    toast.onClose();
    expect(seen).toHaveBeenCalledWith({ ...notice, channelLabel: '#$& ops' });
  });

  it('newer toasts do not push it out; there is one for each channel', () => {
    const ids = (list: string[]) => limitToasts(list.map((id) => ({ id }))).map(({ id }) => id);
    expect(ids(['a', 'b', 'c', 'd', 'e'])).toEqual(['b', 'c', 'd', 'e']);
    expect(ids(['chat-mirror:slack:C1:t1', 'a', 'chat-mirror:discord:1:t2', 'b', 'c', 'd', 'e']))
      .toEqual(['chat-mirror:slack:C1:t1', 'chat-mirror:discord:1:t2', 'b', 'c', 'd', 'e']);
    // Stop is for the whole channel, so the newest of its toasts is enough.
    expect(ids(['chat-mirror:slack:C1:t1', 'a', 'chat-mirror:slack:C1:t2', 'chat-mirror:slack:C2:t1']))
      .toEqual(['a', 'chat-mirror:slack:C1:t2', 'chat-mirror:slack:C2:t1']);
  });

  it('App.tsx shows it with its button, only in the main window (source text)', () => {
    const app = readFileSync('src/App.tsx', 'utf8');
    // Every place that adds a toast goes through limitToasts.
    expect(app).not.toContain('.slice(-4)');
    expect(app.match(/limitToasts\(\[\.\.\.prev/g)).toHaveLength(9);
    expect(app).toContain('chatMirrorToast(notice, tLatestRef.current, { stop: stopChatMirror, seen: acknowledgeChatMirror })');
    expect(app).toContain('onClick={(e) => { e.stopPropagation(); toast.action?.run(); dismissTaskToast(toast.id); }}');
    expect(app).toContain('onClick={(e) => { e.stopPropagation(); toast.onClose?.(); dismissTaskToast(toast.id); }}');
    // The Broker Harness window runs App too; the same tab must not be sent twice.
    expect(app).toMatch(/if \(isHarnessWindowRef\.current\) return;\s+setChatMirrorProjects\(\(\) => projectsRef\.current\);/);
  });
});
