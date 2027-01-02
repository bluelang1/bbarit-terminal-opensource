// Messages between the share server and a guest of a shared terminal (stage 3 of
// docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md: watching, requests and chat). One
// sample of every message is in protocolFixture.json; the Rust side is tested against the same samples.
//
// request = text for the agent, typed into the host's terminal when the host allows it.
// chat = text for people only; it never reaches a terminal.

export type AgentState = 'working' | 'blocked' | 'done' | 'idle';
export type Status = { state: AgentState; kind?: string };

export type RequestState = 'queued' | 'sent' | 'refused';

/**
 * Why a request, a chat message or a reaction was refused. `not-allowed`: the host does not allow it, or muted
 * this guest. `blocked`: the agent waits for an approval. `typing`: the host kept typing.
 * `no-writer`: the host's app could not take or type it. `cancelled`: the share paused or ended, or
 * the host switched requests off, while it waited. `queue-full`: this guest has 3 waiting already; of a
 * `react`: the message, its room or this guest has all the reactions there can be.
 */
export type RefusedReason =
  | 'not-allowed' | 'blocked' | 'typing' | 'no-writer' | 'cancelled' | 'queue-full' | 'no-agent'
  | 'invalid' | 'too-long' | 'rate';

export interface HistoryItem {
  id: string;
  /** Milliseconds since the epoch. */
  at: number;
  name: string;
  /** Sent by the person who shares the terminal. */
  host: boolean;
  /** The host's app typed it (scheduler, messenger …), not a person. */
  automatic?: boolean;
  text: string;
  /** `text` is only the beginning of the request. */
  truncated?: boolean;
  /** Participant id of the guest who sent it. */
  from?: string;
  /** The guest chose the name itself; nobody checked it. */
  common?: true;
  /** Only on requests of guests. */
  status?: RequestState;
  /** Only with `refused`, and only when this page knows the reason. */
  reason?: RefusedReason;
}

/** A guest who is connected now. */
export interface Person { id: string; name: string; common?: true }

/** `all`: everybody in the share. `host`: only the host and the guest who gets this message. */
export type ChatRoom = 'all' | 'host';

/** Who wrote a message or reacted to one, with the name of that moment. The host's id is the word "host". */
export interface ChatAuthor { id: string; name: string; host?: true; common?: true }

/** One emoji on a message, and everybody who chose it, in the order they did. */
export interface Reaction { emoji: string; by: ChatAuthor[] }

/** One person reacted to the message `ref`, or took it back. */
export interface ReactionChange { ref: string; emoji: string; on: boolean; by: ChatAuthor }

export interface ChatItem {
  id: string;
  at: number;
  room: ChatRoom;
  from: ChatAuthor;
  text: string;
  /** In the order of their first use. Left out when there are none. */
  reactions?: Reaction[];
}

/**
 * `slow`: this guest could not keep up with the output. `busy`: it connected too often, or there
 * are too many guests, or the token for several people takes nobody new now; worth trying again in a
 * minute. `closing`: the host paused or quit, and the
 * token stays valid. `name`: the token is for several guests and needs a name; it stays valid too.
 */
export type EndReason = 'ended' | 'revoked' | 'replaced' | 'closing' | 'slow' | 'refused' | 'busy' | 'name';

export type ServerMsg =
  /** `guest`: the name everybody sees, as the server made it. `you`: this guest's participant id. */
  // `queue`: this server takes `cancel` and `send`. One without it would end the connection for them.
  // `react`: the same for `react`.
  | {
    t: 'hello'; v: 2; guest: string; host: string; tab: string; cli: string; you: string;
    common?: true; queue?: true; react?: true;
  }
  /**
   * The requests that wait, in the order of the line, by their id in `history`. `head`: the first of
   * them, and whether the host's app would take a `send` of its author now.
   */
  | { t: 'queue'; ids: string[]; head?: { ref: string; authorCanSend: boolean } }
  | { t: 'snapshot'; cols: number; rows: number; decset: number[]; data: string }
  | { t: 'out'; data: string }
  | { t: 'size'; cols: number; rows: number }
  | { t: 'status'; status: Status | null }
  /** The whole list, not an addition to it. */
  | { t: 'history'; items: HistoryItem[] }
  /**
   * What this guest may send now. `nudge`: also to call the host while the agent waits for an answer. A
   * server that says nothing of it would end the connection for that message.
   */
  | { t: 'perm'; request: boolean; chat: boolean; nudge?: true }
  /**
   * The answer to a `nudge`. `wait`: seconds until this guest may call (again). 0 with a no: there is nothing
   * to answer, or the host does not want to be called.
   */
  | { t: 'nudge'; ok: boolean; wait: number }
  /** The guests connected now, this one included, the host not. */
  | { t: 'people'; list: Person[] }
  /** Who else writes a request now. */
  | { t: 'typing'; ids: string[] }
  /**
   * The answer to one `request`, `chat` or `react` of this guest. `ref`: its id in `history` or in the chat, for
   * `react` that of the message. A request
   * that was taken gets a second one when it is over: yes, it was sent, or no. `history` may have no row of
   * it. Or to a
   * `cancel` or `send`: then `id` is the `ref` of that. The reason can be a LineReason only then, and
   * `gone` for a `react`.
   */
  | { t: 'result'; id: string; ok: boolean; reason?: RefusedReason | LineReason; ref?: string }
  /** All messages this guest may see, oldest first. */
  | { t: 'chats'; items: ChatItem[] }
  | { t: 'chat'; item: ChatItem }
  /** To everybody who may see the message, before the `result` of who did it. The message may be gone here. */
  | ({ t: 'reaction' } & ReactionChange)
  | { t: 'end'; reason: EndReason };

export type ClientMsg =
  /** First and once. `guest`: a random key that makes the same browser the same person again. */
  | { t: 'auth'; v: 2; token: string; guest?: string; name?: string }
  | { t: 'request'; id: string; text: string }
  | { t: 'chat'; id: string; room: ChatRoom; text: string }
  /**
   * `on` says how it should be, so the same one twice changes nothing. Only after a `hello` with `react`.
   * `ref`: the id of the message. `emoji`: isSingleEmoji in emojiText.ts.
   */
  | { t: 'react'; id: string; ref: string; emoji: string; on: boolean }
  | { t: 'typing'; on: boolean }
  /** Calls the host, who has to answer the agent. Only after a `perm` with `nudge`. */
  | { t: 'nudge' }
  /**
   * What the author wants with a waiting request: it goes out of the line, or is typed now. Only after a
   * `hello` with `queue`. `ref`: its id in `history` and `queue`; the `result` has it as its `id`.
   */
  | { t: 'cancel' | 'send'; ref: string };

/**
 * Why a `cancel` or a `send` was refused by the host's app. `tooLate`: it went in, or is going in now.
 * `notHead`: another one is before it. `notNow`: something is in the way. `gone`: it does not wait. That is
 * also the answer to a `react` when the message is not kept any more, or not for this guest to see.
 */
export type LineReason = 'tooLate' | 'notHead' | 'notNow' | 'gone';

export const PROTOCOL_VERSION = 2;

/** In characters (textLength), like everything the server counts. */
export const MAX_REQUEST_CHARS = 4_000;
export const MAX_CHAT_CHARS = 2_000;
export const MAX_NAME_CHARS = 60;
/** Requests of one guest that may wait at the same time. */
export const MAX_WAITING = 3;
/** Messages the server keeps for each room. */
export const MAX_ROOM_CHATS = 200;

/** As the server counts: an emoji is one character here, and two in `text.length`. */
export const textLength = (text: string): number => Array.from(text).length;

// The same as `is_hidden` in src-tauri/src/share/words.rs (a test compares them): variation selectors
// and other marks without a shape (first, or the linter takes them for part of the letter before),
// blank letters, Unicode's format characters. Written out and not \p{Cf}: what that holds depends on
// the age of the browser.
const INVISIBLE = new RegExp(`[${[
  '\\u034f\\u17b4\\u17b5\\u180b-\\u180f\\ufe00-\\ufe0f',
  '\\u115f\\u1160\\u2800\\u3164\\uffa0',
  '\\u00ad\\u0600-\\u0605\\u061c\\u06dd\\u070f\\u0890\\u0891\\u08e2\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufeff',
  '\\ufff9-\\ufffb\\u{110bd}\\u{110cd}\\u{13430}-\\u{1343f}\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}',
].join('')}]`, 'gu');

/**
 * What the server takes out of names and requests: it can make a text read like another one. Chat keeps
 * the ones that hold an emoji together (cleanChat in emojiText.ts).
 */
export const removeInvisible = (text: string): string => text.replace(INVISIBLE, '');

const AGENT_STATES: readonly string[] = ['working', 'blocked', 'done', 'idle'];
const END_REASONS: readonly string[] = ['ended', 'revoked', 'replaced', 'closing', 'slow', 'refused', 'busy', 'name'];
const REQUEST_STATES: readonly string[] = ['queued', 'sent', 'refused'];
const REFUSED_REASONS: readonly string[] = [
  'not-allowed', 'blocked', 'typing', 'no-writer', 'cancelled', 'queue-full', 'no-agent', 'invalid', 'too-long', 'rate',
];
const LINE_REASONS: readonly string[] = ['tooLate', 'notHead', 'notNow', 'gone'] satisfies LineReason[];
/**
 * Of a request or a chat message: what only a `cancel`, a `send` or a `react` is answered with is left out.
 * Not for a `react`, whose `gone` it would lose.
 */
export const refusedReason = (reason: RefusedReason | LineReason | undefined): RefusedReason | undefined => (
  reason !== undefined && REFUSED_REASONS.includes(reason) ? reason as RefusedReason : undefined);
/** A larger grid is not a real terminal, and allocating it would hang the page. */
const MAX_GRID = 2000;
/** More than any server asks for: a page must not count down for days. */
const MAX_WAIT_S = 600;
/** Largest time a Date can hold. */
const MAX_DATE_MS = 8.64e15;
const HOST_ID = 'host';
const PARTICIPANT_ID = /^[A-Za-z0-9_-]{1,32}$/;

type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isOptionalString = (v: unknown): v is string | undefined => v === undefined || isString(v);
const isOptionalBoolean = (v: unknown): v is boolean | undefined => v === undefined || typeof v === 'boolean';
const isGridSize = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_GRID;
const isMode = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xffff;
const isTime = (v: unknown): v is number => typeof v === 'number' && Math.abs(v) <= MAX_DATE_MS;
/** Of a guest. A guest that carries the host's id would be shown as the host. */
const isGuestId = (v: unknown): v is string => isString(v) && PARTICIPANT_ID.test(v) && v !== HOST_ID;

/** Every element, or null when one of them is not right: a list with holes would tell a wrong story. */
function parseList<T>(v: unknown, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(v)) return null;
  const items = v.map(parse);
  return items.every(item => item !== null) ? items as T[] : null;
}

function parseHistoryItem(v: unknown): HistoryItem | null {
  if (!isObject(v)) return null;
  const { id, at, name, host, automatic, text, truncated, from, common, status, reason } = v;
  if (!isString(id) || !isString(name) || !isString(text) || !isTime(at)) return null;
  if (typeof host !== 'boolean' || !isOptionalBoolean(automatic) || !isOptionalBoolean(truncated)) return null;
  if ((from !== undefined && !isGuestId(from)) || !isOptionalBoolean(common)) return null;
  if (!isOptionalString(status) || !isOptionalString(reason)) return null;
  // A word of a newer server must not hide the whole list: the request is shown without it.
  const known = status !== undefined && REQUEST_STATES.includes(status);
  const why = status === 'refused' && reason !== undefined && REFUSED_REASONS.includes(reason);
  return {
    id, at, name, host, text,
    ...(automatic === undefined ? {} : { automatic }),
    ...(truncated === undefined ? {} : { truncated }),
    ...(from === undefined ? {} : { from }),
    ...(common ? { common } : {}),
    ...(known ? { status: status as RequestState } : {}),
    ...(why ? { reason: reason as RefusedReason } : {}),
  };
}

function parsePerson(v: unknown): Person | null {
  if (!isObject(v)) return null;
  const { id, name, common } = v;
  if (!isGuestId(id) || !isString(name) || !isOptionalBoolean(common)) return null;
  return { id, name, ...(common ? { common } : {}) };
}

function parseAuthor(v: unknown): ChatAuthor | null {
  if (!isObject(v)) return null;
  const { id, name, host, common } = v;
  if (!isString(name) || !isOptionalBoolean(host) || !isOptionalBoolean(common)) return null;
  // The mark and the id of the host belong together.
  if (host ? id !== HOST_ID : !isGuestId(id)) return null;
  return { id: id as string, name, ...(host ? { host } : {}), ...(common ? { common } : {}) };
}

function parseReaction(v: unknown): Reaction | null {
  if (!isObject(v) || !isString(v.emoji) || v.emoji === '') return null;
  const by = parseList(v.by, parseAuthor);
  return by?.length ? { emoji: v.emoji, by } : null;
}

function parseChatItem(v: unknown): ChatItem | null {
  if (!isObject(v)) return null;
  const { id, at, room, text } = v;
  if (!isString(id) || !isString(text) || !isTime(at) || (room !== 'all' && room !== 'host')) return null;
  const from = parseAuthor(v.from);
  if (!from) return null;
  // Reactions this page cannot read must not hide what was said.
  const reactions = parseList(v.reactions, parseReaction);
  return { id, at, room, text, from, ...(reactions?.length ? { reactions } : {}) };
}

function parseFields(m: Fields): ServerMsg | null {
  switch (m.t) {
    case 'hello': {
      const { guest, host, tab, cli, you, common, queue, react } = m;
      if (m.v !== PROTOCOL_VERSION) return null;
      if (!isString(guest) || !isString(host) || !isString(tab) || !isString(cli)) return null;
      if (!isGuestId(you) || !isOptionalBoolean(common) || !isOptionalBoolean(queue) || !isOptionalBoolean(react)) return null;
      return {
        t: 'hello', v: PROTOCOL_VERSION, guest, host, tab, cli, you,
        ...(common ? { common } : {}), ...(queue ? { queue } : {}), ...(react ? { react } : {}),
      };
    }
    case 'queue': {
      const { ids, head } = m;
      if (!Array.isArray(ids) || !ids.every(isString)) return null;
      if (head === undefined) return { t: 'queue', ids: [...ids] };
      if (!isObject(head) || !isString(head.ref) || typeof head.authorCanSend !== 'boolean') return null;
      return { t: 'queue', ids: [...ids], head: { ref: head.ref, authorCanSend: head.authorCanSend } };
    }
    case 'snapshot': {
      const { cols, rows, decset, data } = m;
      if (!isGridSize(cols) || !isGridSize(rows) || !isString(data)) return null;
      if (!Array.isArray(decset) || !decset.every(isMode)) return null;
      return { t: 'snapshot', cols, rows, decset: [...decset], data };
    }
    case 'out':
      return isString(m.data) ? { t: 'out', data: m.data } : null;
    case 'size':
      return isGridSize(m.cols) && isGridSize(m.rows) ? { t: 'size', cols: m.cols, rows: m.rows } : null;
    case 'status': {
      if (m.status === null) return { t: 'status', status: null };
      if (!isObject(m.status)) return null;
      const { state, kind } = m.status;
      if (!isString(state) || !isOptionalString(kind)) return null;
      // A state this page does not know shows nothing; keeping the previous one would be wrong.
      if (!AGENT_STATES.includes(state)) return { t: 'status', status: null };
      return { t: 'status', status: { state: state as AgentState, ...(kind === undefined ? {} : { kind }) } };
    }
    case 'history': {
      const items = parseList(m.items, parseHistoryItem);
      return items && { t: 'history', items };
    }
    case 'perm':
      if (typeof m.request !== 'boolean' || typeof m.chat !== 'boolean' || !isOptionalBoolean(m.nudge)) return null;
      return { t: 'perm', request: m.request, chat: m.chat, ...(m.nudge ? { nudge: m.nudge } : {}) };
    case 'nudge': {
      const { ok, wait } = m;
      if (typeof ok !== 'boolean' || !Number.isInteger(wait) || (wait as number) < 0) return null;
      return { t: 'nudge', ok, wait: Math.min(wait as number, MAX_WAIT_S) };
    }
    case 'people': {
      const list = parseList(m.list, parsePerson);
      return list && { t: 'people', list };
    }
    case 'typing':
      return Array.isArray(m.ids) && m.ids.every(isGuestId) ? { t: 'typing', ids: [...m.ids] } : null;
    case 'result': {
      const { id, ok, reason, ref } = m;
      if (!isString(id) || typeof ok !== 'boolean' || !isOptionalString(reason) || !isOptionalString(ref)) return null;
      // Without the reason when it is a new word: what was sent must not wait for an answer forever.
      const why = !ok && reason !== undefined && (REFUSED_REASONS.includes(reason) || LINE_REASONS.includes(reason));
      return { t: 'result', id, ok, ...(why ? { reason: reason as RefusedReason | LineReason } : {}), ...(ref === undefined ? {} : { ref }) };
    }
    case 'chats': {
      const items = parseList(m.items, parseChatItem);
      return items && { t: 'chats', items };
    }
    case 'chat': {
      const item = parseChatItem(m.item);
      return item && { t: 'chat', item };
    }
    case 'reaction': {
      const { ref, emoji, on } = m;
      const by = parseAuthor(m.by);
      if (!isString(ref) || !isString(emoji) || emoji === '' || typeof on !== 'boolean' || !by) return null;
      return { t: 'reaction', ref, emoji, on, by };
    }
    case 'end':
      return isString(m.reason) && END_REASONS.includes(m.reason) ? { t: 'end', reason: m.reason as EndReason } : null;
    default:
      return null;
  }
}

/** One frame from the server, or null when it is not exactly one of the known messages. */
export function parseServerMsg(raw: unknown): ServerMsg | null {
  if (!isString(raw)) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return isObject(value) ? parseFields(value) : null;
}
