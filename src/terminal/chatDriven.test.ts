import { describe, expect, it } from 'vitest';
import { DEFAULT_CHAT_ACCESS } from './chatAccess';
import { chatDrivenTabs, type ChatDrivenConfig } from './chatDriven';
import { DEFAULT_TELEGRAM_ACCESS } from './telegramAccess';

const TG = '12345';
const GROUP = '-10012345';
const DC = '123456789012345678';
const DC_USER = '223456789012345678';
const SL = 'C0123456';

const config = (over: Partial<ChatDrivenConfig> = {}): ChatDrivenConfig => ({
  ...DEFAULT_TELEGRAM_ACCESS, ...DEFAULT_CHAT_ACCESS,
  telegramEnabled: true, telegramRemoteControl: true,
  discordEnabled: true, discordRemoteControl: true,
  slackEnabled: true, slackRemoteControl: true,
  telegramAllowedChats: [{ chatId: TG, label: '', commands: true }],
  discordAllowedChannels: [{ channelId: DC, commands: true, allowedUserIds: [DC_USER] }],
  slackAllowedChannels: [{ channelId: SL, commands: true, allowedUserIds: ['U0123456'] }],
  ...over,
});

const tabs = (link: object, projectLink: object = {}) => [
  { ...projectLink, terminals: [{ id: 'a', ...link }, { id: 'b' }] },
  { terminals: [{ id: 'c' }] },
];

describe('chatDrivenTabs', () => {
  it('is nobody without a link', () => {
    expect(chatDrivenTabs(tabs({}), config())).toEqual([]);
  });

  it.each([
    ['Telegram', { telegramChatId: TG }],
    ['Discord', { discordChannelId: DC }],
    ['Slack', { slackChannelId: SL }],
  ])('has the tab that is linked to a commanding %s chat', (_name, link) => {
    expect(chatDrivenTabs(tabs(link), config())).toEqual(['a']);
  });

  it('has every tab of a project that is linked as a whole: the chat goes to the active one', () => {
    expect(chatDrivenTabs(tabs({}, { slackChannelId: SL }), config())).toEqual(['a', 'b']);
  });

  it.each<[string, object, Partial<ChatDrivenConfig>]>([
    ['Telegram may only receive', { telegramChatId: TG }, { telegramAllowedChats: [{ chatId: TG, label: '', commands: false }] }],
    ['the Telegram chat waits for a review', { telegramChatId: TG }, { telegramAllowedChats: [{ chatId: TG, label: '', commands: true, needsReview: true }] }],
    ['the Telegram chat is not listed', { telegramChatId: TG }, { telegramAllowedChats: [] }],
    ['Telegram remote control is off', { telegramChatId: TG }, { telegramRemoteControl: false }],
    ['Telegram is off', { telegramChatId: TG }, { telegramEnabled: false }],
    ['Discord may only receive', { discordChannelId: DC }, { discordAllowedChannels: [{ channelId: DC, commands: false, allowedUserIds: [DC_USER] }] }],
    ['nobody may command in the Discord channel', { discordChannelId: DC }, { discordAllowedChannels: [{ channelId: DC, commands: true, allowedUserIds: [] }] }],
    ['Slack remote control is off', { slackChannelId: SL }, { slackRemoteControl: false }],
  ])('has no tab when %s', (_name, link, over) => {
    expect(chatDrivenTabs(tabs(link), config(over))).toEqual([]);
  });

  it('counts a Telegram group only when groups are allowed and somebody in it may command', () => {
    const row = { chatId: GROUP, label: '', commands: true, allowedUserIds: ['77'] };
    const link = tabs({ telegramChatId: GROUP });
    expect(chatDrivenTabs(link, config({ telegramAllowedChats: [row], telegramAllowGroups: true }))).toEqual(['a']);
    expect(chatDrivenTabs(link, config({ telegramAllowedChats: [row] }))).toEqual([]);
    expect(chatDrivenTabs(link, config({ telegramAllowedChats: [{ ...row, allowedUserIds: [] }], telegramAllowGroups: true }))).toEqual([]);
  });
});
