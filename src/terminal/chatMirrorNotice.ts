/** Tells the person at the computer that a tab is being mirrored to a Discord or Slack channel, with a button that stops it. */

import type { TranslationKey } from '../i18n/en';
import type { ChatService } from './chatAccess';

export interface ChatMirrorNotice {
  service: ChatService;
  channelId: string;
  /** Its name in the allowed list, or the id. */
  channelLabel: string;
  terminalId: string;
  tabLabel: string;
}

const EVENT = 'octo-chat-mirror-notice';

export function showChatMirrorNotice(notice: ChatMirrorNotice): void {
  window.dispatchEvent(new CustomEvent<ChatMirrorNotice>(EVENT, { detail: notice }));
}

/** Returns the function that stops listening. */
export function onChatMirrorNotice(show: (notice: ChatMirrorNotice) => void): () => void {
  const listener = (event: Event) => show((event as CustomEvent<ChatMirrorNotice>).detail);
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

const TOAST_ID = 'chat-mirror:';
const MAX_TOASTS = 4;

/**
 * The toasts App.tsx keeps: the newest four, and besides them the newest mirror notice of each
 * channel, so that its Stop button stays within reach.
 */
export function limitToasts<T extends { id: string }>(toasts: readonly T[]): T[] {
  const others = toasts.filter(({ id }) => !id.startsWith(TOAST_ID)).slice(-MAX_TOASTS);
  // The id without the tab: Stop is for the whole channel.
  const channelOf = (toast: T) => toast.id.split(':', 3).join(':');
  const mirrors = new Map(toasts.filter(({ id }) => id.startsWith(TOAST_ID)).map((toast) => [channelOf(toast), toast]));
  const keep = new Set([...others, ...mirrors.values()]);
  return toasts.filter((toast) => keep.has(toast));
}

/**
 * The toast in App.tsx. It stays as long as the longest one there (10 minutes), and the notice
 * comes again with the next screen until it is closed by hand, so nobody misses it.
 */
export function chatMirrorToast(
  notice: ChatMirrorNotice,
  t: (key: TranslationKey) => string,
  on: { stop: (service: ChatService, channelId: string) => void; seen: (notice: ChatMirrorNotice) => void },
) {
  const text = (key: TranslationKey) => t(key)
    .replaceAll('{service}', () => (notice.service === 'slack' ? 'Slack' : 'Discord'))
    .replaceAll('{channel}', () => `#${notice.channelLabel.replace(/^#/, '')}`)
    .replaceAll('{tab}', () => notice.tabLabel);
  return {
    id: `${TOAST_ID}${notice.service}:${notice.channelId}:${notice.terminalId}`,
    terminalId: '',
    title: text('chat.mirrorOn.title'),
    prompt: text('chat.mirrorOn.desc'),
    duration: '',
    kind: 'info' as const,
    showMs: 10 * 60_000,
    action: { label: text('chat.mirrorOn.stop'), run: () => on.stop(notice.service, notice.channelId) },
    onClose: () => on.seen(notice),
  };
}
