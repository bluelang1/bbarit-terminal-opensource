import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/schema';
import { isAllowedSender, type TelegramAllowedChat, type TelegramIncoming } from '../../terminal/telegramAccess';
import {
  TOKEN_CLEARED,
  addChat,
  addChatProblem,
  chatMayCommand,
  confirmChat,
  hasCommandingChat,
  isTelegramConflict,
  keepTelegramSettings,
  mergeDetectedChats,
  removeChat,
  setAllowGroups,
  setChatCommands,
  setChatLabel,
  setRemoteControl,
  setSender,
  telegramErrorText,
  type TelegramAgent,
} from './telegramSettingsModel';

const priv = (over: Partial<TelegramAllowedChat> = {}): TelegramAllowedChat => ({ chatId: '11', label: 'me', commands: true, ...over });
const group = (over: Partial<TelegramAllowedChat> = {}): TelegramAllowedChat => ({ chatId: '-22', label: 'team', commands: true, allowedUserIds: ['11'], ...over });
const agent = (over: Partial<TelegramAgent> = {}): TelegramAgent => ({ ...DEFAULT_CONFIG.agent, ...over });
const update = (over: Partial<TelegramIncoming> = {}): TelegramIncoming => ({ update_id: 1, chat_id: 11, text: 'hi', chat_type: 'private', chat_title: 'Me', from_id: 11, from_name: 'Me', ...over });

describe('remote control', () => {
  it('cannot be turned on while no chat may command', () => {
    for (const list of [[], [priv({ commands: false })], [priv({ needsReview: true })], [group()], [group({ allowedUserIds: [] })]]) {
      const a = agent({ telegramAllowedChats: list });
      expect(hasCommandingChat(a)).toBe(false);
      expect(setRemoteControl(a, true)).toEqual({});
    }
  });

  it('turning it on ends the "was turned off" notice; turning it off is always possible', () => {
    expect(setRemoteControl(agent({ telegramAllowedChats: [priv()], telegramRemoteTurnedOff: true }), true)).toEqual({ telegramRemoteControl: true, telegramRemoteTurnedOff: false });
    expect(setRemoteControl(agent({ telegramRemoteControl: true }), false)).toEqual({ telegramRemoteControl: false });
  });

  it('agrees with the access check the poller uses', () => {
    for (const allowGroups of [false, true]) {
      for (const chat of [priv(), priv({ commands: false }), priv({ needsReview: true }), group(), group({ commands: false }), group({ allowedUserIds: [] }), group({ needsReview: true })]) {
        const isGroup = chat.chatId === '-22';
        const poller = isAllowedSender([chat], allowGroups, chat.chatId, 11, isGroup ? 'group' : 'private').commands;
        expect(chatMayCommand({ telegramAllowGroups: allowGroups }, chat)).toBe(poller);
      }
    }
  });

  it('goes off when the last chat that may command is gone, and only then', () => {
    const on = { telegramRemoteControl: true };
    expect(removeChat(agent({ ...on, telegramAllowedChats: [priv()] }), '11')).toEqual({ telegramAllowedChats: [], telegramRemoteControl: false });
    expect(setChatCommands(agent({ ...on, telegramAllowedChats: [priv()] }), '11', false).telegramRemoteControl).toBe(false);
    expect(setAllowGroups(agent({ ...on, telegramAllowGroups: true, telegramAllowedChats: [group()] }), false)).toEqual({ telegramAllowGroups: false, telegramRemoteControl: false });
    expect(setSender(agent({ ...on, telegramAllowGroups: true, telegramAllowedChats: [group()] }), '-22', '11', false).telegramRemoteControl).toBe(false);
    expect(removeChat(agent({ ...on, telegramAllowedChats: [priv(), priv({ chatId: '12' })] }), '11')).toEqual({ telegramAllowedChats: [priv({ chatId: '12' })] });
  });

  it('clearing the token turns off the integration and remote control, nothing else', () => {
    expect(TOKEN_CLEARED).toEqual({ telegramEnabled: false, telegramRemoteControl: false });
  });
});

describe('chats linked before', () => {
  it('Confirm removes the marker and leaves commands off, even if the file says on', () => {
    const a = agent({ telegramReviewMigratedChats: true, telegramAllowedChats: [priv({ needsReview: true }), group({ needsReview: true })] });
    const first = confirmChat(a, '11');
    expect(first).toEqual({ telegramAllowedChats: [priv({ commands: false }), group({ needsReview: true })] });
    // The notice ends with the last row that needs review, by Confirm or by Remove.
    expect(confirmChat({ ...a, ...first }, '-22').telegramReviewMigratedChats).toBe(false);
    expect(removeChat({ ...a, ...first }, '-22').telegramReviewMigratedChats).toBe(false);
  });

  it('commands cannot be switched on before Confirm; Confirm does not touch a reviewed row', () => {
    expect(setChatCommands(agent({ telegramAllowedChats: [priv({ needsReview: true, commands: false })] }), '11', true).telegramAllowedChats).toEqual([priv({ needsReview: true, commands: false })]);
    expect(confirmChat(agent({ telegramAllowedChats: [priv()] }), '11').telegramAllowedChats).toEqual([priv()]);
  });
});

describe('adding chats and senders', () => {
  it('private: commands on; group: only with the group switch, commands off', () => {
    expect(addChat(agent(), { chatId: ' 11 ', title: 'me' })).toEqual({ telegramAllowedChats: [priv()] });
    expect(addChatProblem(agent(), '-22')).toBe('groups-off');
    expect(addChat(agent(), { chatId: '-22' })).toEqual({});
    expect(addChat(agent({ telegramAllowGroups: true }), { chatId: '-22', title: 'team', senders: [{ id: '11', name: 'Me' }] })).toEqual({ telegramAllowedChats: [group({ commands: false })] });
  });

  it('does not pick a sender when several people wrote', () => {
    const added = addChat(agent({ telegramAllowGroups: true }), { chatId: '-22', senders: [{ id: '11', name: 'Me' }, { id: '33', name: 'Me' }] });
    expect(added.telegramAllowedChats?.[0].allowedUserIds).toBeUndefined();
  });

  it('refuses names and chats already listed (a row that needs review stays so)', () => {
    const a = agent({ telegramAllowedChats: [priv({ needsReview: true })] });
    expect(addChatProblem(a, '@name')).toBe('invalid');
    expect(addChatProblem(a, '11')).toBe('listed');
    expect(addChat(a, { chatId: '11' })).toEqual({});
  });

  it('adds a sender once, and renames without touching access', () => {
    const a = agent({ telegramAllowedChats: [group()] });
    expect(setSender(a, '-22', '33', true).telegramAllowedChats?.[0].allowedUserIds).toEqual(['11', '33']);
    expect(setSender(a, '-22', '11', true).telegramAllowedChats?.[0].allowedUserIds).toEqual(['11']);
    expect(setChatLabel(a, '-22', 'ops')).toEqual({ telegramAllowedChats: [group({ label: 'ops' })] });
  });
});

describe('mergeDetectedChats', () => {
  it('collects chats newest first, with the senders of groups', () => {
    const first = mergeDetectedChats([], [update(), update({ chat_id: -22, chat_type: 'supergroup', chat_title: 'Team', from_id: 33, from_name: 'Ann' })]);
    expect(first).toEqual([{ chatId: '-22', title: 'Team', senders: [{ id: '33', name: 'Ann' }] }, { chatId: '11', title: 'Me', senders: [] }]);
    expect(mergeDetectedChats(first, [update({ chat_id: -22, chat_type: 'group', chat_title: 'Team', from_id: 44, from_name: null })])[0].senders).toEqual([{ id: '44', name: '' }, { id: '33', name: 'Ann' }]);
  });

  it('leaves out channels, contradicting types and ids shared by many people', () => {
    expect(mergeDetectedChats([], [update({ chat_id: -5, chat_type: 'channel' }), update({ chat_id: -5, chat_type: 'private' }), update({ chat_type: null })])).toEqual([]);
    expect(mergeDetectedChats([], [update({ chat_id: -22, chat_type: 'supergroup', from_id: 1087968824 })])[0].senders).toEqual([]);
    expect(mergeDetectedChats([], null)).toEqual([]);
  });
});

describe('messages', () => {
  it('never shows the token, which a failed request carries in its URL', () => {
    const token = 'tok-of-t1';
    expect(telegramErrorText(new Error(`error sending request for url (https://api.telegram.org/bot${token}/getMe)`), token)).toBe('error sending request for url (https://api.telegram.org/bot***/getMe)');
    expect(telegramErrorText('url /bot12:abc_D-e/getMe', '')).toBe('url /bot***/getMe');
  });

  it('knows the "another program reads this bot" error', () => {
    expect(isTelegramConflict('Telegram getUpdates failed: HTTP 409 Conflict: terminated by other getUpdates request')).toBe(true);
    expect(isTelegramConflict('Telegram getUpdates failed: HTTP 401 Unauthorized')).toBe(false);
  });
});

it('keepTelegramSettings: every Telegram value comes from the current config', () => {
  const current = { ...DEFAULT_CONFIG.agent, claudeModel: 'old', telegramEnabled: true, telegramMirrorCommands: false, telegramMirrorOutput: false, telegramRemoteControl: true, telegramAllowGroups: true, telegramAllowedChats: [priv()] };
  expect(keepTelegramSettings(current, { ...DEFAULT_CONFIG.agent, claudeModel: 'new' })).toEqual({ ...current, claudeModel: 'new' });
});
