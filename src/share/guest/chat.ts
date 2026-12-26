// The chat as this page knows it: what the server sent, what is on its way, what was not read yet.

import { MAX_ROOM_CHATS, type ChatItem, type ChatRoom, type RefusedReason, type ServerMsg } from '../protocol';

export interface OutgoingChat {
  id: string;
  room: ChatRoom;
  text: string;
  /** Messages that were there before it was sent: it is none of them. */
  seen: readonly string[];
  /** Not set while no answer came. `lost`: the connection went away first. */
  failed?: { reason?: RefusedReason } | 'lost';
}

export interface ChatLog {
  /** Oldest first, both rooms. */
  items: readonly ChatItem[];
  /** Ids. */
  unread: ReadonlySet<string>;
  outgoing: readonly OutgoingChat[];
  /** The server has sent the whole list once: what comes from now on is new. */
  loaded: boolean;
}

export const EMPTY_CHAT: ChatLog = { items: [], unread: new Set(), outgoing: [], loaded: false };

/** The whole list, after every connection. What was missed in between is unread. */
export function withChats(log: ChatLog, items: readonly ChatItem[], you: string | null): ChatLog {
  const known = new Set(log.items.map(({ id }) => id));
  const unread = items.filter(({ id, from }) => log.unread.has(id) || (log.loaded && !known.has(id) && from.id !== you));
  const arrived = items.filter(({ from }) => from.id === you);
  return {
    items,
    unread: new Set(unread.map(({ id }) => id)),
    // The answer was lost, the message was not.
    outgoing: log.outgoing.filter(({ failed, room, text, seen }) => (
      failed !== 'lost' || !arrived.some(item => item.room === room && !seen.includes(item.id) && item.text.trim() === text.trim())
    )),
    loaded: true,
  };
}

export function withChat(log: ChatLog, item: ChatItem, you: string | null): ChatLog {
  if (log.items.some(({ id }) => id === item.id)) return log;
  let extra = log.items.filter(({ room }) => room === item.room).length + 1 - MAX_ROOM_CHATS;
  const items = log.items.filter(({ room }) => room !== item.room || extra-- <= 0);
  return { ...log, items: [...items, item], unread: item.from.id === you ? log.unread : new Set([...log.unread, item.id]) };
}

export const unreadIn = (log: ChatLog, room: ChatRoom): number =>
  (log.unread.size === 0 ? 0 : log.items.filter(item => item.room === room && log.unread.has(item.id)).length);

export function markRead(log: ChatLog, room: ChatRoom): ChatLog {
  if (unreadIn(log, room) === 0) return log;
  return { ...log, unread: new Set(log.items.filter(item => item.room !== room && log.unread.has(item.id)).map(({ id }) => id)) };
}

export const withOutgoing = (log: ChatLog, id: string, room: ChatRoom, text: string): ChatLog =>
  ({ ...log, outgoing: [...log.outgoing, { id, room, text, seen: log.items.map(item => item.id) }] });

export const withoutOutgoing = (log: ChatLog, id: string): ChatLog =>
  ({ ...log, outgoing: log.outgoing.filter(message => message.id !== id) });

/** Delivered messages come back as a `chat` of their own. */
export function withChatAnswer(log: ChatLog, { id, ok, reason }: Extract<ServerMsg, { t: 'result' }>): ChatLog {
  if (!log.outgoing.some(message => message.id === id)) return log;
  if (ok) return withoutOutgoing(log, id);
  return { ...log, outgoing: log.outgoing.map(message => (message.id === id ? { ...message, failed: reason ? { reason } : {} } : message)) };
}

export function chatDisconnected(log: ChatLog): ChatLog {
  if (log.outgoing.every(({ failed }) => failed)) return log;
  return { ...log, outgoing: log.outgoing.map(message => (message.failed ? message : { ...message, failed: 'lost' as const })) };
}

export type TextPart = { text: string; url?: URL };

/** `text` in pieces; those with a `url` are web addresses. Nothing but http and https ever is one. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const found of text.matchAll(/https?:\/\/[^\s<>"]+/gi)) {
    // What ends a sentence is not part of the address.
    let address = found[0].replace(/[.,;:!?'…。、」』》〉\]]+$/, '');
    if (address.endsWith(')') && !address.includes('(')) address = address.replace(/[).,]+$/, '');
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (found.index > end) parts.push({ text: text.slice(end, found.index) });
    parts.push({ text: address, url });
    end = found.index + address.length;
  }
  if (end < text.length) parts.push({ text: text.slice(end) });
  return parts;
}
