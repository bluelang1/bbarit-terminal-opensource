// The chat as this page knows it: what the server sent, what is on its way, what was not read yet.

import { cleanChat } from '../emojiText';
import { MAX_ROOM_CHATS, type ChatItem, type ChatRoom, type ReactionChange, type RefusedReason, type ServerMsg } from '../protocol';
import { applyReaction, type PendingReaction } from '../reactions/reactions';

export interface OutgoingChat {
  id: string;
  room: ChatRoom;
  text: string;
  /** Messages that were there before it was sent: it is none of them. */
  seen: readonly string[];
  /** Not set while no answer came. `lost`: the connection went away first. */
  failed?: { reason?: RefusedReason } | 'lost';
}

/** A reaction, or taking one back, without a yes of the server. */
export interface OutgoingReaction extends PendingReaction {
  id: string;
  /** The server said no: a word of the protocol, or '' when it gave none. */
  refused?: string;
}

export interface ChatLog {
  /** Oldest first, both rooms. */
  items: readonly ChatItem[];
  /** Ids. */
  unread: ReadonlySet<string>;
  outgoing: readonly OutgoingChat[];
  reacting: readonly OutgoingReaction[];
  /** The server has sent the whole list once: what comes from now on is new. */
  loaded: boolean;
}

export const EMPTY_CHAT: ChatLog = { items: [], unread: new Set(), outgoing: [], reacting: [], loaded: false };

/** The whole list, after every connection. What was missed in between is unread. */
export function withChats(log: ChatLog, items: readonly ChatItem[], you: string | null): ChatLog {
  const known = new Set(log.items.map(({ id }) => id));
  const unread = items.filter(({ id, from }) => log.unread.has(id) || (log.loaded && !known.has(id) && from.id !== you));
  const arrived = items.filter(({ from }) => from.id === you);
  // The server has cleaned its text already. A second time could take out more, and what was delivered
  // would be shown as lost.
  const isSame = (delivered: string, sent: string) => delivered.trim() === cleanChat(sent).trim();
  return {
    ...log,
    items,
    unread: new Set(unread.map(({ id }) => id)),
    // The answer was lost, the message was not.
    outgoing: log.outgoing.filter(({ failed, room, text, seen }) => (
      failed !== 'lost' || !arrived.some(item => item.room === room && !seen.includes(item.id) && isSame(item.text, text))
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
  // The other reasons are not for messages.
  const failed = reason ? { reason: reason as RefusedReason } : {};
  return { ...log, outgoing: log.outgoing.map(message => (message.id === id ? { ...message, failed } : message)) };
}

/** Never unread, and nothing for a message that is not here. */
export function withReactionChange(log: ChatLog, change: ReactionChange): ChatLog {
  const items = applyReaction(log.items, change);
  return items === log.items ? log : { ...log, items };
}

/** The reason of an older one is over with it. */
export const withReacting = (log: ChatLog, reaction: OutgoingReaction): ChatLog =>
  ({ ...log, reacting: [...log.reacting.filter(({ refused }) => refused === undefined), reaction] });

/** What was taken has come as a `reaction` before; what was not goes back, and leaves its reason. */
export function withReactionAnswer(log: ChatLog, { id, ok, reason }: Extract<ServerMsg, { t: 'result' }>): ChatLog {
  const asked = log.reacting.find(reaction => reaction.id === id);
  if (!asked) return log;
  const others = log.reacting.filter(reaction => reaction !== asked && (ok || reaction.refused === undefined));
  return { ...log, reacting: ok ? others : [...others, { ...asked, refused: reason ?? '' }] };
}

export const withoutRefusedReaction = (log: ChatLog, id: string): ChatLog =>
  ({ ...log, reacting: log.reacting.filter(reaction => reaction.id !== id) });

/** Reactions are not marked as lost: the list of the next connection shows what became of them. */
export function chatDisconnected(log: ChatLog): ChatLog {
  if (log.reacting.length === 0 && log.outgoing.every(({ failed }) => failed)) return log;
  return { ...log, reacting: [], outgoing: log.outgoing.map(message => (message.failed ? message : { ...message, failed: 'lost' as const })) };
}
