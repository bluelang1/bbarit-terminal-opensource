/**
 * Tells the user that a Discord or Slack message was not sent because of a rate limit. The host
 * already waited and retried (src-tauri/src/chat_rate_limit.rs `send_parts`).
 */

import type { ChatService } from './chatAccess';
import { isRateLimited } from './chatPollPacer';

const EVENT = 'octo-chat-send-limited';
/** Mirrored output can fail many times in a row; one notice per service in this time is enough. */
const NOTICE_EVERY_MS = 60_000;
const noticedAt = new Map<ChatService, number>();

/** For the `catch` of every send. Other errors stay silent. */
export function reportChatSendFailure(service: ChatService, error: unknown): void {
  if (!isRateLimited(error)) return;
  console.warn(`[${service}] ${error.message}`);
  const now = Date.now();
  if (Math.abs(now - (noticedAt.get(service) ?? -Infinity)) < NOTICE_EVERY_MS) return;
  noticedAt.set(service, now);
  window.dispatchEvent(new CustomEvent<ChatService>(EVENT, { detail: service }));
}

/** Returns the function that stops listening. */
export function onChatSendLimited(show: (service: ChatService) => void): () => void {
  const listener = (event: Event) => show((event as CustomEvent<ChatService>).detail);
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
