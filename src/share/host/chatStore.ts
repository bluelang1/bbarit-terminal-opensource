// The chat of every share, for the Chat tab, the button in the bar and the notices: what was
// written, and how much of it the host has not seen. In memory only, like on the Rust side. It
// listens while somebody is subscribed; in the main window ShareHostRoot always is.
import { useSyncExternalStore } from 'react';
import type { ReactionChange } from '../protocol';
import { applyReaction } from '../reactions/reactions';
import { toChatItem, type ChatSendArgs, type HostChatItem } from './shareApi';
import type { ShareStore } from './shareStore';

/** The Rust side keeps as many of each room. */
const ROOM_MAX = 200;

/** Everybody, or the host and one guest. */
export type ChatRoom = 'all' | `direct:${string}`;
export const directRoom = (participantId: string): ChatRoom => `direct:${participantId}`;
export const roomOf = ({ room, peer }: HostChatItem): ChatRoom => (room === 'direct' ? directRoom(peer ?? '') : 'all');

export interface ShareChat {
  /** All rooms, oldest first. */
  items: readonly HostChatItem[];
  /** Only rooms with something new are in here. */
  unread: Readonly<Partial<Record<ChatRoom, number>>>;
  /** The earlier messages could not be read. */
  failed: boolean;
}
const NOTHING: ShareChat = { items: [], unread: {}, failed: false };

interface RoomInShare {
  shareId: string;
  room: ChatRoom;
}

export interface ChatStore {
  subscribe(fn: () => void): () => void;
  /** The same object until something changes. */
  of(shareId: string): ShareChat;
  /** The first message of a room that the host has not seen; nothing more until it was read. */
  onNews(fn: (news: RoomInShare) => void): () => void;
  /** The host has this room in view, so it is read, until the returned function is called. */
  look(shareId: string, room: ChatRoom): () => void;
  /** Rejects like the command. */
  send(args: ChatSendArgs): Promise<void>;
  /** Reads the earlier messages again. */
  reload(shareId: string): void;
  /** What is typed and not sent yet, by share and room. Outlives the panel. */
  readonly drafts: Map<string, string>;
}

function lastOfEachRoom(items: HostChatItem[]): HostChatItem[] {
  const count = new Map<ChatRoom, number>();
  return items.reverse().filter((item) => {
    const n = (count.get(roomOf(item)) ?? 0) + 1;
    count.set(roomOf(item), n);
    return n <= ROOM_MAX;
  }).reverse();
}

function createChatStore(store: ShareStore): ChatStore {
  const { api } = store;
  const listeners = new Set<() => void>();
  const newsListeners = new Set<(news: RoomInShare) => void>();
  const drafts = new Map<string, string>();
  const chats = new Map<string, ShareChat>();
  /** Lists that are on their way, each with the reactions that came since it was asked for. */
  const awaited = new Set<{ shareId: string; since: ReactionChange[] }>();
  let asked = new Set<string>();
  let looking: RoomInShare | null = null;
  let stop: (() => void) | null = null;

  const of = (shareId: string) => chats.get(shareId) ?? NOTHING;
  const tell = () => listeners.forEach((fn) => fn());
  const set = (shareId: string, change: Partial<ShareChat>) => { chats.set(shareId, { ...of(shareId), ...change }); tell(); };
  const isSeen = (shareId: string, room: ChatRoom) =>
    document.visibilityState === 'visible' && looking?.shareId === shareId && looking.room === room;

  /** `isNew`: what is not known yet was written just now, and not before the app looked. */
  const add = (shareId: string, items: readonly HostChatItem[], isNew: boolean) => {
    const { items: old, unread: before } = of(shareId);
    const known = new Set(old.map((item) => item.id));
    const fresh = items.filter((item) => !known.has(item.id));
    const unread = { ...before };
    const news: ChatRoom[] = [];
    for (const item of isNew ? fresh : []) {
      const room = roomOf(item);
      if (item.from.host || isSeen(shareId, room)) continue;
      if (!unread[room]) news.push(room);
      unread[room] = (unread[room] ?? 0) + 1;
    }
    // In the order they came, not by the clock, which can be set back. A list has the order of the
    // server; what it does not have is older than it, or came after it was made.
    const listed = new Set(items.map((item) => item.id));
    const shared = old.map((item) => listed.has(item.id)).lastIndexOf(true);
    const end = shared >= 0 ? shared + 1 : isNew ? old.length : 0;
    const older = old.slice(0, end).filter((item) => !listed.has(item.id));
    set(shareId, { items: lastOfEachRoom([...older, ...items, ...old.slice(end)]), unread, failed: false });
    news.forEach((room) => newsListeners.forEach((fn) => fn({ shareId, room })));
  };
  /** One that was just written. It comes twice when it is the host's own, and the second time without
   *  the reactions that it got in between. */
  const addOne = (shareId: string, item: HostChatItem) => {
    if (!of(shareId).items.some(({ id }) => id === item.id)) add(shareId, [item], true);
  };

  /** Never news and never unread. */
  const react = (shareId: string, change: ReactionChange) => {
    for (const list of awaited) if (list.shareId === shareId) list.since.push(change);
    const { items } = of(shareId);
    const changed = applyReaction(items, change);
    if (changed !== items) set(shareId, { items: changed });
  };

  const read = () => {
    if (!looking || !isSeen(looking.shareId, looking.room)) return;
    const { shareId, room } = looking;
    if (!of(shareId).unread[room]) return;
    const { [room]: _read, ...unread } = of(shareId).unread;
    set(shareId, { unread });
  };

  const load = (shareId: string, isNew: boolean) => {
    const wanted = asked;
    const isWanted = () => wanted === asked && asked.has(shareId);
    const list = { shareId, since: [] as ReactionChange[] };
    awaited.add(list);
    api.chatList({ shareId }).then((items) => {
      awaited.delete(list);
      // The list can be older than what came while it was on its way. Again on top of it, in order: one
      // that it has already changes nothing.
      if (isWanted()) add(shareId, list.since.reduce<readonly HostChatItem[]>(applyReaction, items), isNew);
    }, () => {
      awaited.delete(list);
      console.error('[Share] share_chat_list failed');
      if (isWanted()) set(shareId, { failed: true });
    });
  };

  /** A share that is new here brings its earlier messages; one that ended takes its own along. */
  const follow = () => {
    const ids = new Set(store.getSnapshot().shares.map((share) => share.shareId));
    const gone = [...asked].filter((id) => !ids.has(id));
    for (const id of gone) {
      asked.delete(id);
      chats.delete(id);
      for (const key of drafts.keys()) if (key.startsWith(`${id} `)) drafts.delete(key);
    }
    if (gone.length) tell();
    for (const id of ids) {
      if (asked.has(id)) continue;
      asked.add(id);
      load(id, false);
    }
  };

  const start = () => {
    const listening = [
      api.onChat(({ shareId, item }) => addOne(shareId, item)),
      api.onChatReaction(({ shareId, reaction }) => react(shareId, reaction)),
      api.onChatReload(({ shareId }) => load(shareId, true)),
    ];
    listening.forEach((l) => { l.catch(() => { console.error('[Share] listening for chat failed'); }); });
    const unfollow = store.subscribe(follow);
    document.addEventListener('visibilitychange', read);
    follow();
    return () => {
      unfollow();
      document.removeEventListener('visibilitychange', read);
      listening.forEach((l) => { l.then((unlisten) => unlisten()).catch(() => {}); });
      // What is written from now on is not heard, so all is read again next time.
      asked = new Set();
      chats.clear();
    };
  };
  const subscribeTo = <T>(all: Set<T>) => (fn: T) => {
    all.add(fn);
    stop ??= start();
    return () => {
      all.delete(fn);
      if (listeners.size + newsListeners.size > 0) return;
      stop?.();
      stop = null;
    };
  };

  return {
    subscribe: subscribeTo(listeners),
    of,
    onNews: subscribeTo(newsListeners),
    look(shareId, room) {
      const mine = looking = { shareId, room };
      read();
      return () => { if (looking === mine) looking = null; };
    },
    async send(args) {
      const item = toChatItem(await api.chatSend(args));
      if (item) addOne(args.shareId, item);
    },
    reload: (shareId) => load(shareId, false),
    drafts,
  };
}

const stores = new WeakMap<ShareStore, ChatStore>();

/** The chat that belongs to a store of shares: always the same one. */
export function chatStoreFor(store: ShareStore): ChatStore {
  let chat = stores.get(store);
  if (!chat) stores.set(store, chat = createChatStore(store));
  return chat;
}

export function useShareChat(store: ShareStore, shareId: string): ShareChat {
  const chat = chatStoreFor(store);
  return useSyncExternalStore(chat.subscribe, () => chat.of(shareId));
}

/** Messages the host has not seen, in all rooms of a share. */
export const unreadOf = ({ unread }: ShareChat): number => Object.values(unread).reduce<number>((sum, n) => sum + (n ?? 0), 0);
