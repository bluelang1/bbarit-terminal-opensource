/**
 * Decisions of the Telegram settings screen (TelegramSettings.tsx), without React.
 * Every function that changes settings takes the current `config.agent` and returns only the
 * keys to change, so it can run inside a functional `updateConfig`. Who may do what is decided
 * by src/terminal/telegramAccess.ts, not here.
 */

import type { AgentConfig } from '../../config/schema';
import {
  allowTelegramChat,
  isTelegramChatId,
  keepTelegramAccess,
  type TelegramAccessConfig,
  type TelegramAllowedChat,
  type TelegramIncoming,
} from '../../terminal/telegramAccess';

export type TelegramAgent = TelegramAccessConfig
  & Pick<AgentConfig, 'telegramEnabled' | 'telegramMirrorCommands' | 'telegramMirrorOutput' | 'telegramRemoteControl'>;
export type TelegramPatch = Partial<TelegramAgent>;

/** The switches App.tsx keeps its own copy of (`agentSettings`). */
export type TelegramSwitches = Pick<TelegramAgent, 'telegramEnabled' | 'telegramMirrorCommands' | 'telegramMirrorOutput' | 'telegramRemoteControl'>;

export const isGroupChat = (chatId: string) => chatId.startsWith('-');

/** A group row that nobody can command from yet, because no sender is named. */
export const needsSenders = (row: TelegramAllowedChat) => isGroupChat(row.chatId) && !row.allowedUserIds?.length;

/** Can somebody in this chat send commands with these settings? */
export function chatMayCommand(agent: Pick<TelegramAgent, 'telegramAllowGroups'>, row: TelegramAllowedChat): boolean {
  if (row.needsReview || !row.commands) return false;
  return !isGroupChat(row.chatId) || (agent.telegramAllowGroups && !needsSenders(row));
}

export function hasCommandingChat(agent: Pick<TelegramAgent, 'telegramAllowGroups' | 'telegramAllowedChats'>): boolean {
  return agent.telegramAllowedChats.some((row) => chatMayCommand(agent, row));
}

/**
 * What follows from an access change: with nobody left who may command, remote control goes off
 * (otherwise the next chat added would command at once, without the warning), and the "review the
 * old chats" notice ends with the last row that needs it.
 */
function withConsequences(agent: TelegramAgent, patch: TelegramPatch): TelegramPatch {
  const next = { ...agent, ...patch };
  const out: TelegramPatch = { ...patch };
  if (next.telegramRemoteControl && !hasCommandingChat(next)) out.telegramRemoteControl = false;
  if (next.telegramReviewMigratedChats && !next.telegramAllowedChats.some((c) => c.needsReview)) out.telegramReviewMigratedChats = false;
  return out;
}

function changeRow(agent: TelegramAgent, chatId: string, change: (row: TelegramAllowedChat) => TelegramAllowedChat): TelegramPatch {
  return withConsequences(agent, {
    telegramAllowedChats: agent.telegramAllowedChats.map((row) => (row.chatId === chatId ? change(row) : row)),
  });
}

/** Turning it on needs a chat that may command, and answers the "it was turned off" notice. */
export function setRemoteControl(agent: TelegramAgent, on: boolean): TelegramPatch {
  if (!on) return { telegramRemoteControl: false };
  return hasCommandingChat(agent) ? { telegramRemoteControl: true, telegramRemoteTurnedOff: false } : {};
}

export function setAllowGroups(agent: TelegramAgent, on: boolean): TelegramPatch {
  return withConsequences(agent, { telegramAllowGroups: on });
}

export function setChatCommands(agent: TelegramAgent, chatId: string, on: boolean): TelegramPatch {
  return changeRow(agent, chatId, (row) => ({ ...row, commands: on && !row.needsReview }));
}

export function setChatLabel(agent: TelegramAgent, chatId: string, label: string): TelegramPatch {
  return changeRow(agent, chatId, (row) => ({ ...row, label }));
}

/** "Yes, this is my chat": it may receive text from now on; commands are a separate choice. */
export function confirmChat(agent: TelegramAgent, chatId: string): TelegramPatch {
  return changeRow(agent, chatId, (row) => {
    if (!row.needsReview) return row;
    const confirmed = { ...row, commands: false };
    delete confirmed.needsReview;
    return confirmed;
  });
}

export function removeChat(agent: TelegramAgent, chatId: string): TelegramPatch {
  return withConsequences(agent, { telegramAllowedChats: agent.telegramAllowedChats.filter((row) => row.chatId !== chatId) });
}

export function setSender(agent: TelegramAgent, chatId: string, userId: string, allowed: boolean): TelegramPatch {
  return changeRow(agent, chatId, (row) => {
    const others = (row.allowedUserIds ?? []).filter((id) => id !== userId);
    return { ...row, allowedUserIds: allowed ? [...others, userId] : others };
  });
}

export type AddChatProblem = 'invalid' | 'groups-off' | 'listed';

export function addChatProblem(agent: Pick<TelegramAgent, 'telegramAllowGroups' | 'telegramAllowedChats'>, chatId: string): AddChatProblem | null {
  const id = chatId.trim();
  if (!isTelegramChatId(id)) return 'invalid';
  if (agent.telegramAllowedChats.some((row) => row.chatId === id)) return 'listed';
  return isGroupChat(id) && !agent.telegramAllowGroups ? 'groups-off' : null;
}

/**
 * Add a chat the user picked here. A group arrives with commands off; its sender is filled in only
 * when detection saw exactly one person, so nobody is let in by having written at the same time.
 * While remote control is on, a private chat arrives with commands off too: the detected list shows
 * whoever wrote to the bot, under a name they chose, and one wrong click would let them in at once.
 */
export function addChat(agent: TelegramAgent, chat: { chatId: string; title?: string; senders?: readonly TelegramSender[] }): TelegramPatch {
  const chatId = chat.chatId.trim();
  if (addChatProblem(agent, chatId)) return {};
  const senders = isGroupChat(chatId) && chat.senders?.length === 1 ? [chat.senders[0].id] : null;
  return {
    telegramAllowedChats: allowTelegramChat(agent.telegramAllowedChats, chatId, chat.title ?? '')
      .map((row) => (row.chatId !== chatId ? row : {
        ...row,
        commands: row.commands && !agent.telegramRemoteControl,
        ...(senders ? { allowedUserIds: senders } : {}),
      })),
  };
}

/** Without a token nothing works, and a later token (maybe another bot) must not start with remote control on. */
export const TOKEN_CLEARED: TelegramPatch = { telegramEnabled: false, telegramRemoteControl: false };

/**
 * Settings saves its whole copy of `config.agent` when it closes; everything this screen writes
 * must come from the current config instead, or the change would be undone by that save.
 */
export function keepTelegramSettings<T extends TelegramAgent>(current: T, next: T): T {
  return {
    ...keepTelegramAccess(current, next),
    telegramEnabled: current.telegramEnabled,
    telegramMirrorCommands: current.telegramMirrorCommands,
    telegramMirrorOutput: current.telegramMirrorOutput,
  };
}

export interface TelegramSender {
  id: string;
  name: string;
}

export interface DetectedChat {
  chatId: string;
  title: string;
  /** Groups: who wrote, newest first. */
  senders: TelegramSender[];
}

/** Ids Telegram shares between many people (anonymous group admins, channel posts, service messages): never one person. */
const SHARED_SENDER_IDS = new Set(['1087968824', '136817688', '777000']);

/**
 * The chats seen by "Detect", newest first, added to what earlier rounds found. Only the kinds that
 * can be allowed: private chats and groups (isAllowedSender refuses channels and contradicting ids).
 */
export function mergeDetectedChats(seen: readonly DetectedChat[], updates: readonly TelegramIncoming[] | null | undefined): DetectedChat[] {
  let out = [...seen];
  for (const u of updates ?? []) {
    const chatId = String(u?.chat_id ?? '');
    if (!isTelegramChatId(chatId)) continue;
    const group = isGroupChat(chatId);
    if (!(group ? ['group', 'supergroup'] : ['private']).includes(u.chat_type ?? '')) continue;
    const before = out.find((c) => c.chatId === chatId);
    const from = String(u.from_id ?? '');
    let senders = before?.senders ?? [];
    if (group && isTelegramChatId(from) && !isGroupChat(from) && !SHARED_SENDER_IDS.has(from)) {
      senders = [{ id: from, name: u.from_name ?? '' }, ...senders.filter((s) => s.id !== from)];
    }
    out = [{ chatId, title: u.chat_title || u.chat_username || before?.title || '', senders }, ...out.filter((c) => c.chatId !== chatId)];
  }
  return out;
}

/** Another program is reading the same bot's messages. */
export const isTelegramConflict = (message: string) => /\b409\b/.test(message) && /getupdates|conflict/i.test(message);

/**
 * Error text that may be shown. A failed request names its URL, and Telegram puts the bot token
 * in the URL.
 */
export function telegramErrorText(error: unknown, token: string): string {
  const text = error instanceof Error ? error.message : String(error);
  return (token ? text.split(token).join('***') : text).replace(/bot\d+(:|%3A)[\w-]+/gi, 'bot***');
}
