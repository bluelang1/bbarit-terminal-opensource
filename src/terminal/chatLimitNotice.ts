/** What the user is told when a rate limit of Discord or Slack gets in the way: the notices and their toast. */

import type { TranslationKey } from '../i18n/en';
import type { ChatService } from './chatAccess';

export type ChatLimitNotice =
  /** A message was not sent. */
  | { kind: 'send'; service: ChatService }
  /** No commands are read for that long. */
  | { kind: 'read'; service: ChatService; waitMs: number };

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

/** For a hold long enough that commands may be too old to run after it (MAX_COMMAND_AGE_MS). */
export function reportChatReadHeld(service: ChatService, waitMs: number): void {
  console.warn(`[${service}] rate limit: asked to wait ${Math.ceil(waitMs / 1000)} s before reading again`);
  showChatLimitNotice({ kind: 'read', service, waitMs });
}

/** The toast in App.tsx; `info` keeps the "Task complete" label off it. */
export function chatLimitToast(notice: ChatLimitNotice, t: (key: TranslationKey) => string) {
  const read = notice.kind === 'read';
  const text = (key: TranslationKey) => t(key)
    .replaceAll('{service}', notice.service === 'slack' ? 'Slack' : 'Discord')
    .replaceAll('{minutes}', String(read ? Math.max(1, Math.round(notice.waitMs / 60_000)) : ''));
  return {
    id: `chat-limit:${notice.kind}:${notice.service}`,
    terminalId: '',
    title: text(read ? 'chat.readHeld.title' : 'chat.sendLimited.title'),
    prompt: text(read ? 'chat.readHeld.desc' : 'chat.sendLimited.desc'),
    duration: '',
    kind: 'info' as const,
    showMs: read ? 60_000 : 12_000,
  };
}
