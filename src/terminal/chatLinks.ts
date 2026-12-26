/**
 * The links between a project or tab and a Telegram / Discord / Slack chat, as they are written to
 * and read from the saved project list. A link only says where a chat's messages go: whether the
 * chat may command or receive anything is decided when a message is read or sent
 * (telegramAccess.ts, chatAccess.ts), so restoring one grants nothing.
 */

import { isChatChannelId } from './chatAccess';
import { isTelegramChatId } from './telegramAccess';

export interface ChatLinks {
  telegramChatId?: string;
  discordChannelId?: string;
  slackChannelId?: string;
}

const text = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '');

/** The links to save; one that is not set is left out. */
export function chatLinksToSave(from: ChatLinks): ChatLinks {
  const out: ChatLinks = {};
  for (const key of ['telegramChatId', 'discordChannelId', 'slackChannelId'] as const) {
    const id = text(from[key]);
    if (id) out[key] = id;
  }
  return out;
}

/**
 * The links of a saved project or tab; anything that is not an id of that service is dropped.
 * Every field is always present, so spreading the result over the saved object removes a bad value.
 */
export function chatLinksFromSaved(saved: unknown): Record<keyof ChatLinks, string | undefined> {
  const raw = (saved && typeof saved === 'object' ? saved : {}) as Record<string, unknown>;
  const read = (key: keyof ChatLinks, isId: (id: string) => boolean) => {
    const id = text(raw[key]);
    return isId(id) ? id : undefined;
  };
  return {
    telegramChatId: read('telegramChatId', isTelegramChatId),
    discordChannelId: read('discordChannelId', (id) => isChatChannelId('discord', id)),
    slackChannelId: read('slackChannelId', (id) => isChatChannelId('slack', id)),
  };
}
