/**
 * What the user is told when Discord or Slack gets in the way (a rate limit, a direct message it
 * does not allow): the notices and their toast.
 */

import type { TranslationKey } from '../i18n/en';
import type { ChatService } from './chatAccess';

export type ChatLimitNotice =
  /** A message was not sent. */
  | { kind: 'send'; service: ChatService }
  /** No commands are read for about that long, from every channel or only from some. */
  | { kind: 'read'; service: ChatService; waitMs: number; all: boolean }
  /** This person, or nobody at all (null), gets direct messages with the bot; `code` is the service's reason. */
  | { kind: 'dm'; service: ChatService; person: string | null; code: string }
  /** Only the first `max` people get direct messages, `left` more are on the list. */
  | { kind: 'dmCap'; service: ChatService; max: number; left: number };

const EVENT = 'octo-chat-limit-notice';

export function showChatLimitNotice(notice: ChatLimitNotice): void {
  window.dispatchEvent(new CustomEvent<ChatLimitNotice>(EVENT, { detail: notice }));
}

/** Returns the function that stops listening. */
export function onChatLimitNotice(show: (notice: ChatLimitNotice) => void): () => void {
  const listener = (event: Event) => show((event as CustomEvent<ChatLimitNotice>).detail);
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

/** For the pacer (`OnReadHeld`, chatPollPacer.ts): commands may be too old to run when they are read. */
export function reportChatReadHeld(service: ChatService, waitMs: number, all: boolean): void {
  console.warn(`[${service}] rate limit: commands ${all ? '' : 'from some channels '}are not read for about ${Math.ceil(waitMs / 1000)} s`);
  showChatLimitNotice({ kind: 'read', service, waitMs, all });
}

/** For chatDirectMessages.ts, which calls it once per person or once for the bot. The log names neither the person nor the channel. */
export function reportDirectMessageRefused(service: ChatService, person: string | null, code: string): void {
  console.warn(`[${service}] no direct messages with ${person === null ? 'anyone' : 'a listed person'}: ${code}`);
  showChatLimitNotice({ kind: 'dm', service, person, code });
}

/** For chatDirectMessages.ts: more people are listed than may have a direct message. */
export function reportDirectMessagesOverCap(service: ChatService, max: number, left: number): void {
  console.warn(`[${service}] direct messages with the first ${max} listed people only, ${left} have none`);
  showChatLimitNotice({ kind: 'dmCap', service, max, left });
}

interface Words {
  title: TranslationKey;
  desc: TranslationKey;
  showMs: number;
  /** What replaces `{name}` in the two texts, next to `{service}`. */
  values?: Record<string, string | number>;
  /** Tells two notices of one kind apart. */
  id?: string;
}

function wordsFor(notice: ChatLimitNotice): Words {
  switch (notice.kind) {
    case 'send':
      return { title: 'chat.sendLimited.title', desc: 'chat.sendLimited.desc', showMs: 12_000 };
    case 'read':
      return {
        title: notice.all ? 'chat.readHeld.title' : 'chat.readHeld.titleSome',
        desc: 'chat.readHeld.desc',
        showMs: 60_000,
        values: { minutes: Math.max(1, Math.round(notice.waitMs / 60_000)) },
      };
    case 'dm':
      return notice.person === null
        ? {
          title: 'chat.dmRefused.titleAll',
          desc: notice.code === 'missing_scope' ? 'chat.dmRefused.scope' : 'chat.dmRefused.bot',
          showMs: 60_000,
          values: { code: notice.code },
        }
        : {
          title: 'chat.dmRefused.title',
          desc: 'chat.dmRefused.desc',
          showMs: 60_000,
          values: { person: notice.person, code: notice.code },
          id: notice.person,
        };
    case 'dmCap':
      return { title: 'chat.dmCap.title', desc: 'chat.dmCap.desc', showMs: 60_000, values: { max: notice.max, left: notice.left } };
  }
}

/** The toast in App.tsx; `info` keeps the "Task complete" label off it. */
export function chatLimitToast(notice: ChatLimitNotice, t: (key: TranslationKey) => string) {
  const words = wordsFor(notice);
  const values: Record<string, string | number> = { service: notice.service === 'slack' ? 'Slack' : 'Discord', ...words.values };
  const text = (key: TranslationKey) => t(key).replace(/\{(\w+)\}/g, (whole, name: string) => String(values[name] ?? whole));
  return {
    id: ['chat-limit', notice.kind, notice.service, ...(words.id ? [words.id] : [])].join(':'),
    terminalId: '',
    title: text(words.title),
    prompt: text(words.desc),
    duration: '',
    kind: 'info' as const,
    showMs: words.showMs,
  };
}
