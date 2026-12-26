/**
 * What discordMirror.ts and slackMirror.ts share on top of remoteMirror.ts: where a tab mirrors to
 * right now, the stop at this computer, the last check before a send, and the shape of a message.
 */

import { kvGet } from '../hooks/useKV';
import { getConfigSnapshot } from '../config/ConfigContext';
import { chatChannelLabel, type ChatService } from './chatAccess';
import { chatMirrorLink, type ChatMirrorLink, type ChatMirrorProject } from './chatMirrorLinks';
import { showChatMirrorNotice, type ChatMirrorNotice } from './chatMirrorNotice';
import { reportChatSendFailure } from './chatSendFailure';

let projectsNow: () => readonly ChatMirrorProject[] = () => [];

/**
 * App.tsx says where the project list with the links is. A window that does not mirrors nothing:
 * the main window alone does, so a tab is never sent twice.
 */
export function setChatMirrorProjects(get: () => readonly ChatMirrorProject[]): void {
  projectsNow = get;
}

/**
 * Channels the person at this computer stopped, until the app starts again. By channel and not by
 * tab: `/project` sent from the channel makes a new tab, which would otherwise undo the stop.
 * Nothing that arrives from a channel may remove one.
 */
const stopped = new Set<string>();
/** Mirrors whose notice was closed by hand. */
const seen = new Set<string>();

/** Mirror nothing more to this channel, from any tab, until the app starts again. Takes effect at once. */
export function stopChatMirror(service: ChatService, channelId: string): void {
  stopped.add(`${service}:${channelId}`);
}

const seenKey = (n: Pick<ChatMirrorNotice, 'service' | 'channelId' | 'terminalId'>) => `${n.service}:${n.channelId}:${n.terminalId}`;

/** The notice was closed by hand: it does not come again for this tab and channel. */
export function acknowledgeChatMirror(notice: ChatMirrorNotice): void {
  seen.add(seenKey(notice));
}

export function resetChatMirrorForTest(): void {
  stopped.clear();
  seen.clear();
}

/** Read again each time, so a stop, a removed permission or a moved link counts at once, also for a tab that is not mounted. */
export function currentChatMirrorLink(service: ChatService, terminalId: string): ChatMirrorLink | undefined {
  const link = chatMirrorLink(service, getConfigSnapshot().agent, projectsNow(), terminalId);
  return link && !stopped.has(`${service}:${link.channelId}`) ? link : undefined;
}

/**
 * Sends mirrored text of a tab, only while that tab still mirrors to that channel. False when the
 * message should have gone out and did not.
 */
export async function sendMirrored(
  service: ChatService,
  terminalId: string | undefined,
  text: string,
  channelId: string | undefined,
  send: (botToken: string, channel: string, text: string) => Promise<unknown>,
): Promise<boolean> {
  const t = (text || '').trim();
  if (!t || !terminalId) return true;
  const linkNow = () => {
    const link = currentChatMirrorLink(service, terminalId);
    return link?.channelId === channelId ? link : undefined;
  };
  if (!linkNow()) return true;
  try {
    const botToken = ((await kvGet(`octo-${service}-bot-token`)) || '').trim();
    // Again: reading the token takes time.
    const link = linkNow();
    if (!botToken || !link) return true;
    const channelLabel = chatChannelLabel(service, getConfigSnapshot().agent, link.channelId);
    const notice = { service, channelId: link.channelId, channelLabel, terminalId, tabLabel: link.label };
    if (!seen.has(seenKey(notice))) showChatMirrorNotice(notice);
    await send(botToken, link.channelId, t);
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
