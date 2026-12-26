/**
 * Tells the user that a Discord or Slack message was not sent because of a rate limit, or because too
 * many were waiting. The host already waited and retried (src-tauri/src/chat_rate_limit.rs).
 */

import type { ChatService } from './chatAccess';
import { showChatLimitNotice } from './chatLimitNotice';
import type { ChatCallError } from './chatPollPacer';

/** Mirrored output can fail many times in a row; one notice per service in this time is enough. */
const NOTICE_EVERY_MS = 60_000;
const noticedAt = new Map<ChatService, number>();

/** For the `catch` of every send. Other errors stay silent. */
export function reportChatSendFailure(service: ChatService, error: unknown): void {
  const failure = error as ChatCallError | null | undefined;
  if (failure?.kind !== 'rate_limited' && failure?.kind !== 'busy') return;
  console.warn(`[${service}] ${failure.message}`);
  const now = Date.now();
  if (Math.abs(now - (noticedAt.get(service) ?? -Infinity)) < NOTICE_EVERY_MS) return;
  noticedAt.set(service, now);
  showChatLimitNotice({ kind: 'send', service });
}
