/**
 * What discordMirror.ts and slackMirror.ts share on top of remoteMirror.ts: where a tab mirrors to
 * right now, the last check before a send, and the shape of a message.
 */

import { kvGet } from '../hooks/useKV';
import { getConfigSnapshot } from '../config/ConfigContext';
import type { ChatService } from './chatAccess';
import { chatMirrorLink, chatMirrorTarget, type ChatMirrorLink, type ChatMirrorProject } from './chatMirrorLinks';
import { reportChatSendFailure } from './chatSendFailure';

let projectsNow: () => readonly ChatMirrorProject[] = () => [];

/** App.tsx says where the project list with the links is. A window that does not mirrors nothing. */
export function setChatMirrorProjects(get: () => readonly ChatMirrorProject[]): void {
  projectsNow = get;
}

/** Read again each time, so a removed permission or a moved link counts at once, also for a tab that is not mounted. */
export function currentChatMirrorLink(service: ChatService, terminalId: string): ChatMirrorLink | undefined {
  return chatMirrorLink(service, getConfigSnapshot().agent, projectsNow(), terminalId);
}

/**
 * Sends mirrored text, only to a channel that may receive it (chatMirrorLinks.ts). False when the
 * message should have gone out and did not.
 */
export async function sendMirrored(
  service: ChatService,
  text: string,
  channelId: string | undefined,
  send: (botToken: string, channel: string, text: string) => Promise<unknown>,
): Promise<boolean> {
  const t = (text || '').trim();
  if (!t) return true;
  const target = () => chatMirrorTarget(service, getConfigSnapshot().agent, channelId);
  if (!target()) return true;
  try {
    const botToken = ((await kvGet(`octo-${service}-bot-token`)) || '').trim();
    const channel = target();
    if (botToken && channel) await send(botToken, channel, t);
    return true;
  } catch (e) {
    reportChatSendFailure(service, e);
    return false;
  }
}

/**
 * A code block keeps the columns of a screen and shows `*` and `_` as they are. The text cannot
 * close it, and half of a character, left by a cut, is dropped: the host refuses it.
 */
export function inCodeBlock(label: string, text: string): string {
  const body = text.replace(/```/g, "'''").replace(/\p{Surrogate}/gu, '');
  return `${label.trim() ? `${label.trim()}\n` : ''}\`\`\`\n${body}\n\`\`\``;
}
