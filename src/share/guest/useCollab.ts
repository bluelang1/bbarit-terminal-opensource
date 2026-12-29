// What a guest can do besides watching: requests, chat, who is here. The connection reports into it
// (`receive`, `phaseChanged`); the view shows what comes out.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatRoom, HistoryItem, Person, ServerMsg } from '../protocol';
import {
  chatDisconnected, EMPTY_CHAT, markRead, withChat, withChatAnswer, withChats, withOutgoing, withoutOutgoing, type ChatLog,
} from './chat';
import { reasonOf, stateName } from './RequestBox';
import { afterDisconnect, isWaiting, ownRequests, withAnswer, type OwnRequest, type SentRequest } from './requests';
import type { GuestStrings } from './strings';
import type { ShareState, ShareTransport } from './transport';

type Hello = Extract<ServerMsg, { t: 'hello' }>;
type Perm = { request: boolean; chat: boolean };
type CollabMsg = Extract<ServerMsg, { t: 'hello' | 'queue' | 'perm' | 'people' | 'typing' | 'result' | 'chats' | 'chat' }>;

const NOTHING_ALLOWED: Perm = { request: false, chat: false };
/** How long the line of a request stays that went through (ms). The history keeps it. */
const SENT_FOR = 6_000;
/** Longer texts are not read out whole. */
const SPOKEN_CHARS = 200;

export function useCollab(transport: ShareTransport, strings: GuestStrings, hello: Hello | null, history: HistoryItem[], live: boolean) {
  /** null = this server never said anything about it. */
  const [perm, setPerm] = useState<Perm | null>(null);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [typing, setTyping] = useState<string[]>([]);
  const [sent, setSent] = useState<SentRequest[]>([]);
  const [chat, setChat] = useState<ChatLog>(EMPTY_CHAT);
  /** For the live region: `n` makes the same words new again. */
  const [spoken, setSpoken] = useState({ n: 0, text: '' });
  const youRef = useRef<string | null>(null);
  const stringsRef = useRef(strings);
  stringsRef.current = strings;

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
        break;
      case 'perm': setPerm({ request: msg.request, chat: msg.chat }); break;
      case 'people': setPeople(msg.list); break;
      case 'typing': setTyping(msg.ids); break;
      case 'result':
        setSent(old => withAnswer(old, msg));
        setChat(old => withChatAnswer(old, msg));
        break;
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
    if (phase === 'token' || phase === 'name') {
      // Nobody who is asked for a token again keeps what others wrote.
      youRef.current = null;
      setPerm(null);
      setPeople(null);
      setTyping([]);
      setSent([]);
      setChat(EMPTY_CHAT);
      setSpoken(({ n }) => ({ n: n + 1, text: '' }));
      return;
    }
    // Sending needs a live picture: whatever was sent went over a connection that is gone now.
    setSent(afterDisconnect);
    setChat(chatDisconnected);
  }, []);

  const you = hello?.you ?? null;
  const rows = useMemo(() => ownRequests(sent, history, you), [sent, history, you]);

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

  const self = people?.find(({ id }) => id === you);
  const hereNow = live ? people : null;
  return {
    receive, phaseChanged, perm, chat, spoken, rows, you,
    /** Known only while connected. */
    people: hereNow,
    // The host can take a self-chosen name away while the guest is here: the list is newer.
    me: self ?? (hello && { name: hello.guest, common: hello.common }),
    canRequest: live && perm?.request === true,
    canChat: live && perm?.chat === true,
    writers: (live ? typing : []).flatMap(id => (id === you ? [] : people?.find(person => person.id === id) ?? [])),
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
    readRoom: useCallback((room: ChatRoom) => setChat(old => markRead(old, room)), []),
  };
}
