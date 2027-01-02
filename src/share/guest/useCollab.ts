// What a guest can do besides watching: requests, chat, who is here. The connection reports into it
// (`receive`, `phaseChanged`); the view shows what comes out.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatRoom, HistoryItem, Person, ServerMsg } from '../protocol';
import {
  chatDisconnected, EMPTY_CHAT, markRead, withChat, withChatAnswer, withChats, withOutgoing, withoutOutgoing, withoutRefusedReaction,
  withReacting, withReactionAnswer, withReactionChange, type ChatLog,
} from './chat';
import type { HostCall } from './HostNeeded';
import { orderText } from './LineList';
import { personText } from './Names';
import { reasonOf, stateName } from './RequestBox';
import {
  afterDisconnect, isWaiting, lineRows, ownRequests, withAnswer, withOrderAnswer, withoutOrders, type Orders, type OwnRequest, type SentRequest,
} from './requests';
import type { GuestStrings } from './strings';
import type { ShareState, ShareTransport } from './transport';

type Hello = Extract<ServerMsg, { t: 'hello' }>;
type Queue = Extract<ServerMsg, { t: 'queue' }>;
type Perm = { request: boolean; chat: boolean; nudge?: boolean };
type CollabMsg = Extract<ServerMsg, { t: 'hello' | 'queue' | 'perm' | 'people' | 'typing' | 'result' | 'nudge' | 'chats' | 'chat' | 'reaction' }>;

const NOTHING_ALLOWED: Perm = { request: false, chat: false };
const NO_ORDERS: Orders = {};
/** How long the line of a request stays that went through (ms). The history keeps it. */
const SENT_FOR = 6_000;
/** And why a request was not cancelled or not sent. */
const ORDER_NOTE_FOR = 6_000;
/** Longer texts are not read out whole. */
const SPOKEN_CHARS = 200;

/** `waiting`: the agent waits for an answer of the host. */
export function useCollab(
  transport: ShareTransport, strings: GuestStrings, hello: Hello | null, history: HistoryItem[], live: boolean, waiting: boolean,
) {
  /** null = this server never said anything about it. */
  const [perm, setPerm] = useState<Perm | null>(null);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [typing, setTyping] = useState<string[]>([]);
  const [sent, setSent] = useState<SentRequest[]>([]);
  const [queue, setQueue] = useState<Queue | null>(null);
  const [orders, setOrders] = useState<Orders>(NO_ORDERS);
  const [call, setCall] = useState<HostCall | null>(null);
  const [chat, setChat] = useState<ChatLog>(EMPTY_CHAT);
  /** For the live region: `n` makes the same words new again. */
  const [spoken, setSpoken] = useState({ n: 0, text: '' });
  const youRef = useRef<string | null>(null);
  const stringsRef = useRef(strings);
  stringsRef.current = strings;
  const chatRef = useRef(chat);
  chatRef.current = chat;
  /** The room on the screen now. */
  const shownRoom = useRef<ChatRoom | null>(null);

  const speak = useCallback((text: string) => {
    const short = text.length > SPOKEN_CHARS ? `${text.slice(0, SPOKEN_CHARS)}…` : text;
    setSpoken(({ n }) => ({ n: n + 1, text: short }));
  }, []);

  const receive = useCallback((msg: CollabMsg) => {
    switch (msg.t) {
      case 'hello':
        if (youRef.current !== null && youRef.current !== msg.you) setSent([]);
        youRef.current = msg.you;
        // Said again after every greeting.
        setPerm(old => old && NOTHING_ALLOWED);
        setTyping([]);
        // Not said again while nothing waits.
        setQueue(null);
        setOrders(NO_ORDERS);
        break;
      case 'queue': setQueue(msg); break;
      case 'perm': setPerm({ request: msg.request, chat: msg.chat, nudge: msg.nudge }); break;
      case 'people': setPeople(msg.list); break;
      case 'typing': setTyping(msg.ids); break;
      case 'result':
        setSent(old => withAnswer(old, msg));
        setOrders(old => withOrderAnswer(old, msg));
        setChat(old => withReactionAnswer(withChatAnswer(old, msg), msg));
        break;
      case 'reaction': {
        const { ref, emoji, on, by } = msg;
        const item = chatRef.current.items.find(({ id }) => id === ref);
        setChat(old => withReactionChange(old, msg));
        // Only what is on the screen, and nothing where the chat is closed: a reaction is no news.
        if (on && item && item.room === shownRoom.current && item.from.id === youRef.current && by.id !== youRef.current) {
          speak(stringsRef.current.reacted(personText(by, false, stringsRef.current), emoji));
        }
        break;
      }
      case 'nudge': {
        const until = Date.now() + msg.wait * 1_000;
        // A late answer to a press about the last question says nothing about the next one.
        setCall(old => ({ called: msg.ok && old === 'asked', until }));
        break;
      }
      case 'chats': setChat(old => withChats(old, msg.items, youRef.current)); break;
      case 'chat': {
        const { item } = msg;
        setChat(old => withChat(old, item, youRef.current));
        const { id, name, common } = item.from;
        const { newChat, commonMark } = stringsRef.current;
        if (id !== youRef.current) speak(newChat(common ? `${name} (${commonMark})` : name, item.text));
        break;
      }
    }
  }, [speak]);

  const phaseChanged = useCallback((phase: ShareState['phase']) => {
    if (phase === 'live') return;
    // What waits, and what became of the last click, only a new connection can tell.
    setQueue(null);
    setOrders(NO_ORDERS);
    // The server still counts the time since the last call.
    setCall(old => (old === 'asked' ? null : old));
    if (phase === 'token' || phase === 'name') {
      // Nobody who is asked for a token again keeps what others wrote.
      youRef.current = null;
      setPerm(null);
      setPeople(null);
      setTyping([]);
      setSent([]);
      setCall(null);
      setChat(EMPTY_CHAT);
      setSpoken(({ n }) => ({ n: n + 1, text: '' }));
      return;
    }
    // Sending needs a live picture: whatever was sent went over a connection that is gone now.
    setSent(afterDisconnect);
    setChat(chatDisconnected);
  }, []);

  // The host was not called to the next question, but the time still runs.
  useEffect(() => {
    if (!waiting) setCall(old => (old === 'asked' ? null : old?.called ? { ...old, called: false } : old));
  }, [waiting]);
  // Said once, when the answer comes.
  useEffect(() => {
    if (!waiting || !call || call === 'asked') return;
    const left = Math.ceil((call.until - Date.now()) / 1_000);
    const { called, callWait } = stringsRef.current;
    if (left > 0) speak(call.called ? called(left) : callWait(left));
  }, [call, speak]);

  const you = hello?.you ?? null;
  // What this guest has cancelled is gone at once: the line and the history come later. A row that the
  // history keeps of it would only say that it was refused.
  // The app says first that it is over, and then that the cancel is done.
  const isEnding = (ref: string) => orders[ref].what === 'cancel' && orders[ref].state === 'asked'
    && sent.some(({ answer }) => answer?.ok === false && answer.ref === ref && answer.reason === 'cancelled');
  const cancelled = Object.keys(orders).filter(ref => orders[ref].state === 'done' || isEnding(ref)).join(' ');
  const isCancelled = ({ answer }: SentRequest) => answer?.ref !== undefined && Object.hasOwn(orders, answer.ref) && orders[answer.ref].state === 'done';
  if (sent.some(isCancelled)) setSent(sent.filter(request => !isCancelled(request)));
  const rows = useMemo(
    () => ownRequests(sent, history, you).filter(({ ref }) => ref === undefined || !cancelled.split(' ').includes(ref)),
    [sent, history, you, cancelled],
  );
  const line = useMemo(
    () => lineRows(queue, history, rows, you, orders).filter(({ id }) => !cancelled.split(' ').includes(id)),
    [queue, history, rows, you, orders, cancelled],
  );

  // What became of a request, and of a message that did not go.
  const spokenStates = useRef<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    const before = spokenStates.current;
    spokenStates.current = new Map(rows.map(row => [row.key, row.state]));
    const news = rows.filter(row => !isWaiting(row) && ['sending', 'queued'].includes(before.get(row.key) ?? ''));
    if (news.length === 0) return;
    speak(news.map(row => [stateName(row.state, stringsRef.current), reasonOf(row, stringsRef.current), row.text].filter(Boolean).join('. ')).join('\n'));
  }, [rows, speak]);
  const failed = chat.outgoing.filter(message => message.failed).map(({ id }) => id).join(' ');
  useEffect(() => { if (failed) speak(stringsRef.current.chatFailed); }, [failed, speak]);

  const done = rows.filter(row => row.state === 'sent').map(row => row.key).join(' ');
  useEffect(() => {
    if (!done) return;
    const keys = done.split(' ');
    const timer = setTimeout(() => setSent(old => old.filter(({ id }) => !keys.includes(id))), SENT_FOR);
    return () => clearTimeout(timer);
  }, [done]);

  const ordersRef = useRef(orders);
  ordersRef.current = orders;
  const refusedOrders = Object.keys(orders).filter(ref => orders[ref].state === 'refused').join(' ');
  useEffect(() => {
    if (!refusedOrders) return;
    const refs = refusedOrders.split(' ');
    speak([...new Set(refs.map(ref => orderText(ordersRef.current[ref], stringsRef.current)))].join('\n'));
    const timer = setTimeout(() => setOrders(old => withoutOrders(old, refs)), ORDER_NOTE_FOR);
    return () => clearTimeout(timer);
  }, [refusedOrders, speak]);

  // Why the last reaction was refused, above the field for a while.
  const refusedReaction = chat.reacting.find(({ refused }) => refused !== undefined);
  const refusedId = refusedReaction?.id;
  useEffect(() => {
    if (refusedId === undefined) return;
    const timer = setTimeout(() => setChat(old => withoutRefusedReaction(old, refusedId)), ORDER_NOTE_FOR);
    return () => clearTimeout(timer);
  }, [refusedId]);
  const reactionProblem = (): string | null => {
    switch (refusedReaction?.refused) {
      case undefined: return null;
      case 'rate': case 'not-allowed': return strings.chatRefused[refusedReaction!.refused as 'rate'];
      case 'queue-full': case 'gone': return strings.reactionRefused[refusedReaction!.refused as 'gone'];
      default: return strings.reactionFailed;
    }
  };

  const self = people?.find(({ id }) => id === you);
  const hereNow = live ? people : null;
  const canRequest = live && perm?.request === true;
  // A server without `queue` or `react` in its greeting would end the connection for these messages.
  const takesOrders = canRequest && hello?.queue === true && transport.order !== undefined;
  const takesReactions = live && perm?.chat === true && hello?.react === true && transport.react !== undefined;
  // And one that says nothing of `nudge` for that one.
  const takesCalls = live && waiting && perm?.nudge === true && transport.nudge !== undefined;
  return {
    /** undefined: this guest can only see those of others. */
    react: takesReactions ? (ref: string, emoji: string, on: boolean) => {
      const id = transport.react?.(ref, emoji, on);
      if (id) setChat(old => withReacting(old, { id, ref, emoji, on }));
    } : undefined,
    reactionProblem: reactionProblem(),
    receive, phaseChanged, perm, chat, spoken, rows, you, line, orders, call,
    /** Known only while connected. */
    people: hereNow,
    // The host can take a self-chosen name away while the guest is here: the list is newer.
    me: self ?? (hello && { name: hello.guest, common: hello.common }),
    canRequest,
    canChat: live && perm?.chat === true,
    writers: (live ? typing : []).flatMap(id => (id === you ? [] : people?.find(person => person.id === id) ?? [])),
    /** Calls the host. Does nothing while it is too early. undefined: that cannot be asked for. */
    callHost: takesCalls ? () => {
      if (call === 'asked' || (call && Date.now() < call.until)) return;
      if (transport.nudge?.()) setCall('asked');
    } : undefined,
    /** Takes an own waiting request back, or wants it typed now. undefined: neither can be asked for. */
    order: takesOrders ? (what: 'cancel' | 'send', ref: string) => {
      if (transport.order?.(what, ref)) setOrders(old => ({ ...old, [ref]: { what, state: 'asked' } }));
    } : undefined,
    /** false: it did not go, the text must stay where it is. */
    sendRequest(text: string): boolean {
      const id = transport.sendRequest(text);
      if (id === null) return false;
      const seen = history.filter(item => item.from === you).map(item => item.id);
      const over = new Set(rows.filter(row => !isWaiting(row)).map(row => row.key));
      setSent(old => [...old.filter(request => !over.has(request.id)), { id, text, seen }]);
      return true;
    },
    dismissRequest(row: OwnRequest) { setSent(old => old.filter(({ id }) => id !== row.key)); },
    sendChat(room: ChatRoom, text: string): boolean {
      const id = transport.sendChat(room, text);
      if (id === null) return false;
      setChat(old => withOutgoing(old, id, room, text));
      return true;
    },
    dismissChat(id: string) { setChat(old => withoutOutgoing(old, id)); },
    /** The room on the screen, which is read with that; null = none. */
    readRoom: useCallback((room: ChatRoom | null) => {
      shownRoom.current = room;
      if (room) setChat(old => markRead(old, room));
    }, []),
  };
}
