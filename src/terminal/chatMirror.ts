/**
 * What discordMirror.ts and slackMirror.ts share on top of remoteMirror.ts: where a tab mirrors to
 * right now, the stop at this computer, the last check before a send, and the shape of a message.
 */

import { invoke } from '@tauri-apps/api/core';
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
 * Nothing that arrives from a channel may remove one. The host process keeps them too, since the
 * Reload button starts this page anew without starting the app again.
 */
const stopped = new Set<string>();
/** Until the host has said what was stopped before this page, everything counts as stopped. */
let stopsKnown = false;
/** When the notice of a mirror was closed by hand. */
const seen = new Map<string, number>();
/** Closed by hand, the notice (and with it the Stop button) stays away this long. */
const SEEN_MS = 10 * 60_000;

/** Once when the page starts. If it fails, this page mirrors nothing. */
export async function loadChatMirrorStops(): Promise<void> {
  try {
    for (const key of await invoke<string[]>('chat_mirror_stopped')) stopped.add(key);
    stopsKnown = true;
  } catch (e) {
    console.error('[chat mirror] the stopped channels could not be read, nothing is mirrored:', e);
  }
}

/**
 * Mirror nothing more to this channel, no screen and no command typed here, from any tab, until the
 * app starts again. Takes effect at once. Commands that come from the channel, and the short
 * answers to them, are not mirroring and go on.
 */
export function stopChatMirror(service: ChatService, channelId: string): void {
  stopped.add(`${service}:${channelId}`);
  void invoke('chat_mirror_stop', { service, channelId }).catch((e) => {
    console.error('[chat mirror] this stop will not outlive a reload of the page:', e);
  });
}

const seenKey = (n: Pick<ChatMirrorNotice, 'service' | 'channelId' | 'terminalId'>) => `${n.service}:${n.channelId}:${n.terminalId}`;

/** The notice was closed by hand: for this tab and channel it comes again only after a while. */
export function acknowledgeChatMirror(notice: ChatMirrorNotice): void {
  seen.set(seenKey(notice), Date.now());
}

function noticeDue(notice: ChatMirrorNotice): boolean {
  const since = Date.now() - (seen.get(seenKey(notice)) ?? -Infinity);
  return since < 0 || since >= SEEN_MS;
}

/** As after a start of the app: the host was asked, and nothing is stopped. */
export function resetChatMirrorForTest(): void {
  stopsKnown = true;
  stopped.clear();
  seen.clear();
}

/** Read again each time, so a stop, a removed permission or a moved link counts at once, also for a tab that is not mounted. */
export function currentChatMirrorLink(service: ChatService, terminalId: string): ChatMirrorLink | undefined {
  const link = chatMirrorLink(service, getConfigSnapshot().agent, projectsNow(), terminalId);
  return link && stopsKnown && !stopped.has(`${service}:${link.channelId}`) ? link : undefined;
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
    if (noticeDue(notice)) showChatMirrorNotice(notice);
    await send(botToken, link.channelId, t);
    return true;
  } catch (e) {
    reportChatSendFailure(service, e);
    return false;
  }
}

const NOTE_CHARS = 40;

/** How many whole lines fit into `room`, counted from the start. */
function fitting(lines: readonly string[], room: number): number {
  let used = -1; // no line break before the first
  let n = 0;
  while (n < lines.length && used + 1 + lines[n].length <= room) used += 1 + lines[n++].length;
  return n;
}

/**
 * A screen too long for one message: its top, then its bottom, in whole lines, each at most `max`
 * characters. The top ends with a note of how many lines between them are left out.
 */
export function splitLongScreen(text: string, max: number): string[] {
  let rest = text.split('\n');
  const room = max - NOTE_CHARS;
  let top = rest.splice(0, fitting(rest, room));
  if (top.length === 0) {
    // One line is longer than that.
    const cut = room - 2;
    top = [`${rest[0].slice(0, cut)} …`];
    rest = [rest[0].slice(cut), ...rest.slice(1)];
  }
  const kept = fitting([...rest].reverse(), max);
  const bottom = kept > 0 ? rest.slice(-kept) : rest.slice(-1).map((line) => `… ${line.slice(-(max - 2))}`);
  const missing = rest.length - bottom.length;
  if (missing > 0) top.push(`… ${missing} line${missing === 1 ? '' : 's'} left out …`);
  return [top, bottom].map((lines) => lines.join('\n')).filter((part) => part.trim());
}

/**
 * A code block keeps the columns of a screen and shows `*` and `_` as they are. The text cannot
 * close it, and half of a character, left by a cut, is dropped: the host refuses it.
 */
export function inCodeBlock(label: string, text: string): string {
  const body = text.replace(/```/g, "'''").replace(/\p{Surrogate}/gu, '');
  return `${label.trim() ? `${label.trim()}\n` : ''}\`\`\`\n${body}\n\`\`\``;
}
