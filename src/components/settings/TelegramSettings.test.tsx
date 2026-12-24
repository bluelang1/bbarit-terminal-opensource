// The whole Settings panel with the real config provider, so saving on close is covered too.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, type OctoConfig } from '../../config/schema';
import { en } from '../../i18n/en';
import type { TelegramAllowedChat } from '../../terminal/telegramAccess';
import { addChat } from './telegramSettingsModel';

const TOKEN = 'tok-of-t1';
const TOKEN_2 = 'tok-of-t2';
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
import { SettingsPanel } from '../SettingsPanel';

const priv = (over: Partial<TelegramAllowedChat> = {}): TelegramAllowedChat => ({ chatId: '11', label: 'me', commands: true, ...over });
const message = (chatId: number, name: string) => ({ update_id: 1, chat_id: chatId, text: 'hi', chat_type: 'private', chat_title: name, from_id: chatId, from_name: name });
const calls = (cmd: string) => h.invoke.mock.calls.filter((c) => c[0] === cmd);
const settle = async () => {
  await act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
};

let current: OctoConfig;
const Probe = () => {
  current = useConfig().config;
  return null;
};
const handlers = { onSwitches: vi.fn(), onDetecting: vi.fn(), onToken: vi.fn(), onAgent: vi.fn(), onProject: vi.fn(), onClose: vi.fn() };

async function open(agent: Partial<OctoConfig['agent']> = {}, tab: 'channels' | 'terminal' = 'channels', token = TOKEN, receiveError: string | null = null) {
  h.kv = token ? { 'octo-telegram-bot-token': token } : {};
  h.config = { ...DEFAULT_CONFIG, language: 'en', agent: { ...DEFAULT_CONFIG.agent, telegramAccessMigrated: true, ...agent } };
  render(
    <ConfigProvider>
      <Probe />
      <SettingsPanel
        isOpen
        initialTab={tab}
        onClose={handlers.onClose}
        currentStyle={{ bg: '#000', text: '#fff', accent: '#0f0' }}
        projects={[
          { id: 'p1', displayName: 'alpha', workDir: '/tmp/alpha', icon: '', styleIndex: 0, fontIndex: 0, telegramChatId: '11' },
          { id: 'p2', displayName: 'beta', workDir: '/tmp/beta', icon: '', styleIndex: 0, fontIndex: 0 },
        ]}
        onProjectUpdate={handlers.onProject}
        onAgentSettingsChange={handlers.onAgent}
        onTelegramBotTokenChange={handlers.onToken}
        onTelegramSwitchesChange={handlers.onSwitches}
        onTelegramDetecting={handlers.onDetecting}
        telegramReceiveError={receiveError}
      />
    </ConfigProvider>,
  );
  await settle();
}
const tg = () => within(screen.getByTestId('telegram-settings'));
const box = (label: string) => tg().getByLabelText(label) as HTMLInputElement;
const press = async (name: string) => {
  fireEvent.click(tg().getByRole('button', { name }));
  await settle();
};
const enterToken = async (token: string) => {
  fireEvent.change(box(en['settings.agent.telegram.botToken']), { target: { value: token } });
  await press(en['settings.agent.telegram.verifySave']);
};
/** Detect waits (the real one up to 25 s) until the returned function is called. */
const slowDetect = () => {
  let answer!: (v: unknown) => void;
  h.answers.telegram_get_updates_any = () => new Promise((resolve) => { answer = resolve; });
  return async (v: unknown) => {
    answer(v);
    await settle();
  };
};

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
    if (cmd === 'telegram_verify_bot_token_any') return { id: 1, username: 'demo_bot', first_name: 'Demo', is_bot: true };
    if (cmd === 'list_system_fonts' || cmd === 'agent_personas_list') return [];
    return null;
  });
  for (const f of Object.values(handlers)) f.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('opening Settings', () => {
  it('asks Telegram nothing until the Remote tab is shown, then once per opening', async () => {
    await open({}, 'terminal');
    expect(screen.queryByTestId('telegram-settings')).toBeNull();
    expect(calls('telegram_verify_bot_token_any')).toHaveLength(0);
    for (const tab of [en['settings.tab.channels'], en['settings.tab.terminal'], en['settings.tab.channels']]) {
      fireEvent.click(screen.getByRole('tab', { name: tab }));
      await settle();
    }
    expect(tg().getByText('@demo_bot')).toBeTruthy();
    expect(calls('telegram_verify_bot_token_any')).toHaveLength(1);
  });

  it('without a token shows the wizard and calls nothing', async () => {
    await open({}, 'channels', '');
    expect(screen.getByTestId('telegram-wizard')).toBeTruthy();
    expect(h.invoke.mock.calls.filter((c) => String(c[0]).startsWith('telegram_'))).toHaveLength(0);
  });
});

describe('dashboard', () => {
  it('remote control: disabled with a reason while no chat may command', async () => {
    await open({ telegramEnabled: true, telegramAllowedChats: [priv({ commands: false })] });
    expect(box(en['settings.agent.telegram.remoteControl']).disabled).toBe(true);
    expect(tg().getByText(en['settings.agent.telegram.remoteNeedsChat'])).toBeTruthy();
    fireEvent.click(tg().getByLabelText(en['settings.agent.telegram.allowCommands']));
    expect(box(en['settings.agent.telegram.remoteControl']).disabled).toBe(false);
  });

  it('remote control: goes on only after the confirmation with both warnings', async () => {
    await open({ telegramEnabled: true, telegramRemoteTurnedOff: true, telegramAllowedChats: [priv()] });
    expect(tg().getByText(en['settings.agent.telegram.remoteTurnedOff'])).toBeTruthy();
    fireEvent.click(box(en['settings.agent.telegram.remoteControl']));
    expect(current.agent.telegramRemoteControl).toBe(false);
    const dialog = tg().getByRole('alertdialog');
    expect(dialog.textContent).toContain(en['settings.agent.telegram.remoteWarnCommands']);
    expect(dialog.textContent).toContain(en['settings.agent.telegram.remoteWarnStolen']);
    await press(en['common.cancel']);
    expect(current.agent.telegramRemoteControl).toBe(false);

    fireEvent.click(box(en['settings.agent.telegram.remoteControl']));
    await press(en['settings.agent.telegram.turnOnRemote']);
    expect(current.agent.telegramRemoteControl).toBe(true);
    expect(current.agent.telegramRemoteTurnedOff).toBe(false);
    expect(handlers.onSwitches).toHaveBeenLastCalledWith(expect.objectContaining({ telegramRemoteControl: true }));
  });

  it('Enabled off dims the other switches and keeps their values', async () => {
    await open({ telegramEnabled: true, telegramRemoteControl: true, telegramAllowedChats: [priv()] });
    fireEvent.click(box(en['settings.agent.telegram.enabled']));
    expect(screen.getByTestId('telegram-switches').style.opacity).toBe('0.5');
    expect(current.agent).toMatchObject({ telegramEnabled: false, telegramMirrorOutput: true, telegramMirrorCommands: true, telegramRemoteControl: true });
  });

  it('Confirm clears needsReview and the notice; commands stay off', async () => {
    await open({ telegramReviewMigratedChats: true, telegramAllowedChats: [priv({ needsReview: true, commands: false })] });
    expect(tg().getByText(en['settings.agent.telegram.reviewNotice'])).toBeTruthy();
    expect(tg().queryByLabelText(en['settings.agent.telegram.allowCommands'])).toBeNull();
    await press(en['settings.agent.telegram.confirmChat']);
    expect(current.agent.telegramAllowedChats).toEqual([priv({ commands: false })]);
    expect(current.agent.telegramReviewMigratedChats).toBe(false);
    expect(tg().queryByText(en['settings.agent.telegram.reviewNotice'])).toBeNull();
  });

  it('a group without senders offers the sender of a detected message', async () => {
    const update = { update_id: 7, chat_id: -22, text: '/start', chat_type: 'supergroup', chat_title: 'Team', from_id: 33, from_name: 'Ann' };
    h.answers.telegram_get_updates_any = () => ({ updates: [update], next_offset: 8 });
    await open({ telegramAllowGroups: true, telegramAllowedChats: [{ chatId: '-22', label: 'team', commands: false }] });
    expect(tg().getByText(en['settings.agent.telegram.needsSenders'])).toBeTruthy();
    await press(en['settings.agent.telegram.detectNew']);
    expect(handlers.onDetecting.mock.calls).toEqual([[true], [false]]);
    await press('Use the sender of the detected message: Ann (33)');
    expect(current.agent.telegramAllowedChats[0].allowedUserIds).toEqual(['33']);
  });

  it('a chat added while remote control is on may not command until that is switched on', async () => {
    h.answers.telegram_get_updates_any = () => ({ updates: [message(12, 'me')], next_offset: 2 });
    await open({ telegramEnabled: true, telegramRemoteControl: true, telegramAllowedChats: [priv()] });
    await press(en['settings.agent.telegram.detectNew']);
    await press(en['app.telegram.use']);
    expect(current.agent.telegramAllowedChats).toEqual([priv(), priv({ chatId: '12', commands: false })]);
    expect(current.agent.telegramRemoteControl).toBe(true);
    const added = within(screen.getByTestId('telegram-chat-12'));
    expect(added.getByText(en['settings.agent.telegram.commandsOff'])).toBeTruthy();
    fireEvent.click(added.getByLabelText(en['settings.agent.telegram.allowCommands']));
    expect(current.agent.telegramAllowedChats[1].commands).toBe(true);
    // The decision itself: only remote control being on changes the default.
    for (const on of [true, false]) {
      expect(addChat({ ...DEFAULT_CONFIG.agent, telegramRemoteControl: on }, { chatId: '11', title: 'me' }).telegramAllowedChats).toEqual([priv({ commands: !on })]);
    }
  });

  it('HTTP 409 shows the conflict notice; other errors never show the token', async () => {
    await open();
    h.answers.telegram_get_updates_any = () => { throw 'Telegram getUpdates failed: HTTP 409 Conflict'; };
    await press(en['settings.agent.telegram.detectNew']);
    expect(tg().getByRole('alert').textContent).toBe(en['app.telegram.conflict409']);
    h.answers.telegram_get_updates_any = () => { throw `error sending request for url (https://api.telegram.org/bot${TOKEN}/getUpdates)`; };
    await press(en['settings.agent.telegram.detectNew']);
    expect(screen.getByTestId('telegram-settings').textContent).toContain('api.telegram.org/bot***');
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(handlers.onDetecting).toHaveBeenLastCalledWith(false);
  });

  it('says that receiving fails although the bot answers, and explains a 409', async () => {
    const on = { telegramEnabled: true, telegramRemoteControl: true, telegramAllowedChats: [priv()] };
    await open(on, 'channels', TOKEN, 'error sending request');
    expect(tg().getByText(en['settings.common.connected'])).toBeTruthy();
    expect(tg().getByText('Receiving is failing: error sending request')).toBeTruthy();
    expect(tg().queryByRole('alert')).toBeNull();
    // Not while remote control is off: nothing is being received then.
    fireEvent.click(box(en['settings.agent.telegram.remoteControl']));
    expect(screen.queryByTestId('telegram-receive-error')).toBeNull();
    cleanup();

    await open(on, 'channels', TOKEN, 'Telegram getUpdates failed: HTTP 409 Conflict');
    expect(screen.getByTestId('telegram-receive-error').textContent).toContain('HTTP 409');
    expect(tg().getByRole('alert').textContent).toBe(en['app.telegram.conflict409']);
  });

  it('project default: only confirmed chats are offered, and one chat has one project', async () => {
    await open({ telegramAllowedChats: [priv(), priv({ chatId: '12', label: 'old', needsReview: true, commands: false })] });
    const select = tg().getByLabelText('beta') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['', '11']);
    fireEvent.change(select, { target: { value: '11' } });
    expect(handlers.onProject.mock.calls).toEqual([['p1', { telegramChatId: undefined }], ['p2', { telegramChatId: '11' }]]);
  });
});

describe('bot token', () => {
  const on = { telegramEnabled: true, telegramRemoteControl: true, telegramAllowedChats: [priv()] };

  it('clearing it turns off enabled and remote control and returns to the wizard', async () => {
    await open(on);
    await press(en['settings.agent.telegram.clear']);
    expect(current.agent).toMatchObject({ telegramEnabled: false, telegramRemoteControl: false, telegramAllowedChats: [priv()] });
    expect(h.kv['octo-telegram-bot-token']).toBeUndefined();
    expect(handlers.onToken).toHaveBeenLastCalledWith('');
    expect(screen.getByTestId('telegram-wizard')).toBeTruthy();
  });

  it('a delete that fails still turns both off and says the token is still there', async () => {
    await open(on);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.answers.kv_delete = () => { throw new Error('locked'); };
    await press(en['settings.agent.telegram.clear']);
    expect(current.agent).toMatchObject({ telegramEnabled: false, telegramRemoteControl: false });
    expect(tg().getByText(en['settings.agent.telegram.tokenNotDeleted'])).toBeTruthy();
  });

  it.each([
    ['the write fails', false],
    ['the whole database is unreachable', true],
  ])('a replacement that was not stored is reported and not used: %s', async (_name, readsFailToo) => {
    await open(on);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const locked = () => { throw new Error('locked'); };
    h.answers.kv_set = locked;
    if (readsFailToo) h.answers.kv_get = locked;
    await press(en['settings.agent.telegram.replace']);
    await enterToken(TOKEN_2);
    expect(tg().getByText(en['settings.agent.telegram.tokenNotSaved'])).toBeTruthy();
    expect(handlers.onToken).not.toHaveBeenCalled();
    expect(h.kv['octo-telegram-bot-token']).toBe(TOKEN);
  });

  it('a first token that was not stored is reported, and no copy turns up later', async () => {
    await open({}, 'channels', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.answers.kv_set = () => { throw new Error('locked'); };
    await press(en['settings.common.next']);
    await enterToken(TOKEN);
    expect(tg().getByText(en['settings.agent.telegram.tokenNotSaved'])).toBeTruthy();
    expect(handlers.onToken).not.toHaveBeenCalled();
    expect(localStorage.getItem('octo-telegram-bot-token')).toBeNull();
  });

  describe('the database was unreachable when Settings opened', () => {
    const KEY = 'octo-telegram-bot-token';
    const openWithoutDatabase = async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const locked = () => { throw new Error('locked'); };
      Object.assign(h.answers, { kv_get: locked, kv_set: locked, kv_delete: locked });
      localStorage.setItem(KEY, TOKEN); // the only copy the app can see
      await open(on, 'channels', '');
      expect(screen.getByTestId('telegram-dashboard')).toBeTruthy();
    };
    const databaseIsBack = () => { h.answers = {}; };

    it('a failed Replace keeps the old token, and trying again after it recovers works', async () => {
      await openWithoutDatabase();
      await press(en['settings.agent.telegram.replace']);
      await enterToken(TOKEN_2);
      expect(tg().getByText(en['settings.agent.telegram.tokenNotSaved'])).toBeTruthy();
      expect(localStorage.getItem(KEY)).toBe(TOKEN);

      databaseIsBack();
      await enterToken(TOKEN_2);
      expect(tg().queryByText(en['settings.agent.telegram.tokenNotSaved'])).toBeNull();
      expect(handlers.onToken.mock.calls).toEqual([[TOKEN_2]]);
      expect(h.kv[KEY]).toBe(TOKEN_2);
      // The old token was not copied into the database on the way.
      expect(calls('kv_set').map((c) => c[1]).filter((a) => a.key === KEY && a.value === TOKEN)).toEqual([]);
    });

    it('trying to clear it again after it recovers works', async () => {
      await openWithoutDatabase();
      await press(en['settings.agent.telegram.clear']);
      expect(tg().getByText(en['settings.agent.telegram.tokenNotDeleted'])).toBeTruthy();

      databaseIsBack();
      h.kv[KEY] = TOKEN;
      await press(en['settings.agent.telegram.clear']);
      expect(h.kv[KEY]).toBeUndefined();
      expect(localStorage.getItem(KEY)).toBeNull();
      expect(screen.getByTestId('telegram-wizard')).toBeTruthy();
    });
  });

  it('the first token does not start remote control left on in the config; a replacement keeps it', async () => {
    await open(on, 'channels', '');
    await press(en['settings.common.next']);
    await enterToken(TOKEN);
    expect(handlers.onToken).toHaveBeenLastCalledWith(TOKEN);
    expect(current.agent).toMatchObject({ telegramEnabled: true, telegramRemoteControl: false });
    cleanup();

    await open(on);
    await press(en['settings.agent.telegram.replace']);
    await enterToken(TOKEN_2);
    expect(handlers.onToken).toHaveBeenLastCalledWith(TOKEN_2);
    expect(current.agent.telegramRemoteControl).toBe(true);
  });

  it('replaced during Detect: the late answer for the old bot is ignored', async () => {
    const answer = slowDetect();
    await open(on);
    await press(en['settings.agent.telegram.detectNew']);
    await press(en['settings.agent.telegram.replace']);
    await enterToken(TOKEN_2);
    await answer({ updates: [message(77, 'other bot chat')], next_offset: 900 });
    expect(screen.getByTestId('telegram-settings').textContent).not.toContain('other bot chat');
    expect(handlers.onDetecting).toHaveBeenLastCalledWith(false);

    h.answers.telegram_get_updates_any = () => ({ updates: [], next_offset: 0 });
    await press(en['settings.agent.telegram.detectNew']);
    expect(calls('telegram_get_updates_any').at(-1)?.[1]).toEqual({ botToken: TOKEN_2, offset: 0 });
  });
});

it('closing Settings during Detect: remote control stays on in the config and the pause ends', async () => {
  const answer = slowDetect();
  await open({ telegramEnabled: true, telegramRemoteControl: true, telegramAllowedChats: [priv()] });
  await press(en['settings.agent.telegram.detectNew']);
  expect(handlers.onDetecting.mock.calls).toEqual([[true]]);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await settle();
  expect(handlers.onAgent.mock.calls[0][0].telegramRemoteControl).toBe(true);
  expect(current.agent.telegramRemoteControl).toBe(true);
  cleanup();
  await answer({ updates: [], next_offset: 0 });
  expect(handlers.onDetecting.mock.calls).toEqual([[true], [false]]);
});

it('closing Settings does not undo what was changed here', async () => {
  await open({ telegramAllowedChats: [priv({ needsReview: true, commands: false })] });
  await press(en['settings.agent.telegram.confirmChat']);
  fireEvent.click(tg().getByLabelText(en['settings.agent.telegram.allowCommands']));
  for (const key of ['enabled', 'mirrorCommands', 'allowGroups', 'showButton'] as const) fireEvent.click(box(en[`settings.agent.telegram.${key}`]));
  fireEvent.click(box(en['settings.agent.telegram.remoteControl']));
  await press(en['settings.agent.telegram.turnOnRemote']);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await settle();

  expect(handlers.onClose).toHaveBeenCalled();
  const want = { telegramEnabled: true, telegramMirrorCommands: false, telegramMirrorOutput: true, telegramAllowGroups: true, telegramRemoteControl: true, telegramAllowedChats: [priv()] };
  expect(current.agent).toMatchObject(want);
  expect(handlers.onAgent.mock.calls[0][0]).toMatchObject(want);
  expect(current.terminal.showTelegramControls).toBe(true);
});

it('wizard: token, chat, test, dashboard; nothing is switched on by it', async () => {
  h.answers.telegram_get_updates_any = () => ({ updates: [message(11, 'me')], next_offset: 2 });
  await open({}, 'channels', '');
  await press(en['settings.common.next']);
  await enterToken(` ${TOKEN} `);
  expect(h.kv['octo-telegram-bot-token']).toBe(TOKEN);
  expect(handlers.onToken).toHaveBeenLastCalledWith(TOKEN);
  await press(en['settings.agent.telegram.detect']);
  await press(en['app.telegram.use']);
  await press(en['settings.agent.telegram.sendTest']);
  expect(calls('telegram_send_message_with_token')[0][1]).toMatchObject({ chatId: '11' });
  await press(en['settings.agent.telegram.setupComplete']);
  expect(screen.getByTestId('telegram-dashboard')).toBeTruthy();
  expect(current.agent).toMatchObject({ telegramEnabled: false, telegramRemoteControl: false, telegramAllowedChats: [priv()] });
});
