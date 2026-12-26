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
  /** This person gets no direct messages with the bot; `code` is the service's reason. */
  | { kind: 'dm'; service: ChatService; person: string; code: string };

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

/** For chatDirectMessages.ts, which calls it once per person. The log names neither the person nor the channel. */
export function reportDirectMessageRefused(service: ChatService, person: string, code: string): void {
  console.warn(`[${service}] no direct messages with a listed person: ${code}`);
  showChatLimitNotice({ kind: 'dm', service, person, code });
}

/** The toast in App.tsx; `info` keeps the "Task complete" label off it. */
export function chatLimitToast(notice: ChatLimitNotice, t: (key: TranslationKey) => string) {
  const values: Record<string, string> = {
    service: notice.service === 'slack' ? 'Slack' : 'Discord',
    minutes: notice.kind === 'read' ? String(Math.max(1, Math.round(notice.waitMs / 60_000))) : '',
    person: notice.kind === 'dm' ? notice.person : '',
    code: notice.kind === 'dm' ? notice.code : '',
  };
  const text = (key: TranslationKey) => t(key).replace(/\{(service|minutes|person|code)\}/g, (_, name: string) => values[name]);
  const words: { title: TranslationKey; desc: TranslationKey; showMs: number } = {
    send: { title: 'chat.sendLimited.title', desc: 'chat.sendLimited.desc', showMs: 12_000 } as const,
    read: {
      title: notice.kind === 'read' && notice.all ? 'chat.readHeld.title' : 'chat.readHeld.titleSome',
      desc: 'chat.readHeld.desc',
      showMs: 60_000,
    } as const,
    dm: {
      title: 'chat.dmRefused.title',
      desc: notice.kind === 'dm' && notice.code === 'missing_scope' ? 'chat.dmRefused.scope' : 'chat.dmRefused.desc',
      showMs: 60_000,
    } as const,
  }[notice.kind];
  return {
    id: `chat-limit:${notice.kind}:${notice.service}${notice.kind === 'dm' ? `:${notice.person}` : ''}`,
    terminalId: '',
    title: text(words.title),
    prompt: text(words.desc),
    duration: '',
    kind: 'info' as const,
    showMs: words.showMs,
  };
}
