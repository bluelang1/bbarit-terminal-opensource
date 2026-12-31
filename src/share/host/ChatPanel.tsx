// The Chat tab of the prompt panel: the host and the guests of the shared tab in view, all together
// or one to one. Text for people only; nothing here ever reaches a terminal. What others write is
// shown as plain text, each message in a bubble of its own; only a web address can be clicked (ChatText).
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { requestStamp } from '../../components/RequestHistoryList';
import { layoutChat, timeLineText, type ChatRow } from '../chatLayout';
import { EmojiButton } from '../emoji/EmojiButton';
import { emojiKey } from '../emojiText';
import type { ChatAuthor } from '../protocol';
import { MessageReactions, ReactionPlace } from '../reactions/MessageReactions';
import { useHeldScroll } from '../reactions/useHeldScroll';
import { useReactions, type Reactions } from '../reactions/useReactions';
import { ChatText } from './ChatText';
import { chatStoreFor, directRoom, roomOf, unreadOf, useShareChat, type ChatRoom } from './chatStore';
import { copyText } from './copyText';
import { shareError, type ChatSendArgs, type HostChatItem, type SharedTab, type ShareErrorCode, type ShareParticipant } from './shareApi';
import type { ShareStore } from './shareStore';
import { emojiStrings, errorText, fill, reactionStrings, shownName, useShareStrings, type ShareStrings } from './strings';
import { useBriefly, useShareAction } from './useShareAction';
import './share-host.css';

/** Characters in one message, as the Rust side counts them. */
const TEXT_MAX = 2_000;
/** Pixels from the end that still count as being there. */
const AT_END = 24;
/** How long the reason why a reaction was refused stays (ms). */
const REFUSED_FOR = 6_000;
/** A reaction that was accepted has its event by then (ms). */
const EVENT_WITHIN = 1_000;
/** The host, with the id that the Rust side gives in messages and reactions. */
const ME: ChatAuthor = { id: 'host', name: '', host: true };

export interface ChatPanelProps {
  share: SharedTab;
  store: ShareStore;
  /** The app's language setting. */
  language: string;
  /** Not 0: the field takes the focus, again for each other number. */
  focus?: number;
}

interface Room {
  key: ChatRoom;
  label: string;
  /** Left out for everybody, and for somebody who is not in the share any more. */
  person?: ShareParticipant;
  isGone?: true;
}

/** Everybody, each person, and those who were removed but have written or been written to. */
function roomsOf({ participants }: SharedTab, items: readonly HostChatItem[], s: ShareStrings): Room[] {
  const gone = new Map<ChatRoom, string>();
  for (const { room, peer, from } of items) {
    if (room !== 'direct' || !peer || participants.some((p) => p.id === peer)) continue;
    const name = from.host ? gone.get(directRoom(peer)) : shownName(from.name, from.common, s);
    gone.set(directRoom(peer), name ?? s.guestFallback);
  }
  return [
    { key: 'all', label: s.chatAll },
    ...participants.map((p): Room => ({ key: directRoom(p.id), label: shownName(p.name, p.invite === 'common', s), person: p })),
    ...[...gone].map(([key, name]): Room => ({ key, label: fill(s.chatLeft, { name }), isGone: true })),
  ];
}

export function ChatPanel({ share, store, language, focus = 0 }: ChatPanelProps) {
  const s = useShareStrings(language);
  const { shareId, state, allowChat } = share;
  const chat = chatStoreFor(store);
  const news = useShareChat(store, shareId);
  const { items, unread, failed } = news;
  const id = useId();

  // Where something new is, or else everybody.
  const [picked, setPicked] = useState<ChatRoom>(() => {
    const waiting = Object.keys(chat.of(shareId).unread) as ChatRoom[];
    return waiting.includes('all') ? 'all' : waiting[0] ?? 'all';
  });
  const rooms = roomsOf(share, items, s);
  const known = rooms.find((r) => r.key === picked);
  // Somebody who was removed without a word between them is in no list any more. The room stays, and
  // is closed: what the host types next is not for everybody.
  const [lastName, setLastName] = useState('');
  const name = known?.isGone ? '' : known?.label ?? lastName;
  if (name !== lastName) setLastName(name);
  const current: Room = known ?? { key: picked, label: fill(s.chatLeft, { name: name || s.guestFallback }), isGone: true };
  if (!known) rooms.push(current);
  const { key: room, person, isGone } = current;
  useEffect(() => chat.look(shareId, room), [chat, shareId, room]);
  const elsewhere = unreadOf(news) - (unread[room] ?? 0);

  const sending = useShareAction();
  const allowing = useShareAction();
  // Kept in the store, so it is still there when the panel comes back.
  const [, redraw] = useState(0);
  const draftKey = `${shareId} ${room}`;
  const draft = chat.drafts.get(draftKey) ?? '';
  const setDraft = (key: string, text: string) => {
    if (text) chat.drafts.set(key, text); else chat.drafts.delete(key);
    redraw((n) => n + 1);
  };
  const write = (text: string) => { setDraft(draftKey, text); sending.clearProblem(); };
  const length = Array.from(draft).length;
  const isTooLong = length > TEXT_MAX;
  /** Why nothing can be written here now, and no reaction given. */
  const closed = state !== 'live' ? s.chatPausedText : !allowChat ? s.chatOffText : isGone ? s.errorParticipantNotFound : null;
  const hint = closed ?? (person?.chatMuted ? s.chatBlockedText
    : person && !person.connected ? fill(s.chatAwayText, { name: shownName(person.name, person.invite === 'common', s) }) : null);

  const send = () => {
    if (closed || isTooLong || !draft.trim()) return;
    const args: ChatSendArgs = person ? { shareId, room: 'direct', participantId: person.id, text: draft } : { shareId, room: 'all', text: draft };
    void sending.run(() => chat.send(args)).then((done) => { if (done) setDraft(draftKey, ''); });
  };

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { if (focus) inputRef.current?.focus({ preventScroll: true }); }, [focus]);

  const listRef = useRef<HTMLUListElement | null>(null);
  const isAtEnd = useRef(true);
  const shown = items.filter((item) => roomOf(item) === room);

  const [refused, setRefused] = useBriefly<{ room: ChatRoom; code: ShareErrorCode } | null>(REFUSED_FOR);
  /** What the host asked for last at an emoji of a message, until it shows. */
  const asked = useRef(new Map<string, { on: boolean }>());
  const reactions = useReactions({
    items: shown, room, me: ME, canReact: !closed, listRef,
    // Shows with the event, like everybody else's: there is no network in between.
    onReact: (messageId, emoji, on) => {
      const key = `${messageId} ${emojiKey(emoji)}`;
      // A second press before that event would ask for the same again.
      if (asked.current.get(key)?.on === on) return;
      const mine = { on };
      asked.current.set(key, mine);
      const forget = () => { if (asked.current.get(key) === mine) asked.current.delete(key); };
      setRefused(null);
      store.api.chatReact({ shareId, messageId, emoji, on }).then(
        // The event can come a little after the answer.
        () => { setTimeout(forget, EVENT_WITHIN); },
        (error) => { forget(); setRefused({ room, code: shareError(error).code }); },
      );
    },
    onCopy: copyText,
    problem: refused?.room === room ? errorText(refused.code, s) : null,
    strings: reactionStrings(s), emojiStrings: emojiStrings(s),
    nameText: (someone, isYou) => personText(someone, isYou, s),
    renderName: (someone, isYou) => <PersonName person={someone} isYou={isYou} s={s} />,
  });

  // Follows the last message, unless the host has scrolled up to read: then a reaction further up
  // moves nothing either.
  useHeldScroll(listRef, isAtEnd);
  useLayoutEffect(() => { isAtEnd.current = true; }, [room]);
  useLayoutEffect(() => {
    if (listRef.current && isAtEnd.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [items, room]);

  const problem = sending.problem ?? allowing.problem;
  return (
    <div className="share-chat">
      <label className="share-host-check" title={s.allowChatHint}>
        <input
          type="checkbox"
          checked={allowChat}
          disabled={allowing.busy}
          onChange={(e) => { const on = e.target.checked; void allowing.run(() => store.api.allowChat({ shareId, on })); }}
        />
        <span>{s.allowChat}</span>
      </label>
      <div className="share-host-row">
        <label htmlFor={`${id}-room`}>{s.chatRoom}</label>
        <select
          id={`${id}-room`}
          className="share-host-input"
          value={room}
          onChange={(e) => { setPicked(e.target.value as ChatRoom); sending.clearProblem(); }}
        >
          {rooms.map(({ key, label }) => (
            <option key={key} value={key}>{unread[key] ? `${label} · ${fill(s.chatUnread, { count: unread[key] })}` : label}</option>
          ))}
        </select>
        {elsewhere > 0 && <span className="share-guest-unread" title={fill(s.chatUnread, { count: elsewhere })}>{elsewhere}</span>}
      </div>
      {failed && (
        <div className="share-host-row" role="status">
          <span className="share-host-bad">{s.chatLoadFailed}</span>
          <button type="button" className="ui-button" onClick={() => chat.reload(shareId)}>{s.chatRetry}</button>
        </div>
      )}
      {/* Takes the focus when the message that had it is gone, and scrolls with the keys. */}
      <ul
        ref={listRef}
        className="share-chat-list"
        tabIndex={shown.length > 0 ? 0 : -1}
        aria-label={current.label}
        onScroll={({ currentTarget: at }) => { isAtEnd.current = at.scrollHeight - at.scrollTop - at.clientHeight < AT_END; }}
      >
        {layoutChat(shown, (item) => !!item.from.host).map((row) => (
          <Message key={row.item.id} row={row} reactions={reactions} language={language} s={s} />
        ))}
      </ul>
      {shown.length === 0 && !failed && <p className="share-host-note">{s.chatEmpty}</p>}
      {hint && <p className="share-host-note share-host-warn" role="status">{hint}</p>}
      <form className="share-host-section" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <ReactionPlace reactions={reactions} />
        <div className="share-chat-write share-emoji-place">
          <textarea
            ref={inputRef}
            className="share-host-input"
            aria-label={s.chatInput}
            aria-invalid={isTooLong}
            aria-describedby={`${id}-note`}
            rows={3}
            value={draft}
            disabled={!!closed}
            readOnly={sending.busy}
            onChange={(e) => write(e.target.value)}
            onKeyDown={(e) => {
              // 229: the Enter that ends a Hangul syllable, in a WebView that does not say so otherwise.
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              send();
            }}
          />
          {/* A new one for each room, so that its panel closes. */}
          <EmojiButton
            key={room} strings={emojiStrings(s)} className="ui-button" value={draft} max={TEXT_MAX} fieldRef={inputRef} disabled={!!closed}
            onText={(text) => { if (!sending.busy) write(text); }}
          />
        </div>
        {isTooLong && <p className="share-host-note share-host-bad">{fill(s.chatTooLong, { count: length, max: TEXT_MAX })}</p>}
        {problem && <p className="share-host-note share-host-bad" role="alert">{errorText(problem.code, s)}</p>}
        <div className="share-host-row">
          <span id={`${id}-note`} className="share-host-note share-host-grow">{s.chatNote}</span>
          <button type="submit" className="ui-button" disabled={!!closed || isTooLong || !draft.trim() || sending.busy}>{s.chatSend}</button>
        </div>
      </form>
    </div>
  );
}

function Message({ row: { item, mine, starts, when }, reactions, language, s }: {
  row: ChatRow<HostChatItem>; reactions: Reactions; language: string; s: ShareStrings;
}) {
  const { at, from, text } = item;
  return (
    <li className="share-chat-item" data-own={mine} data-starts={starts}>
      {when && <time className="share-chat-when">{timeLineText(at, when, language)}</time>}
      {/* Seen once for a group and never for the host's own, but read out with every message. */}
      <div className={starts && !mine ? 'share-chat-head' : 'share-chat-head sr-only'}>
        <strong>{mine ? s.chatMe : from.name || s.guestFallback}</strong>{' '}
        {from.common && <span className="share-host-badge" title={s.commonHint}>{s.chosenName}</span>}{' '}
        <time className="sr-only">{timeLineText(at, 'time', language)}</time>
      </div>
      <MessageReactions reactions={reactions} item={item} mine={mine}>
        <div className="share-chat-text" title={requestStamp(at)}>
          <ChatText text={text} sender={mine ? s.chatMe : shownName(from.name, from.common, s)} s={s} />
        </div>
      </MessageReactions>
    </li>
  );
}

/**
 * Somebody who reacted, the host as the guests see it. A guest can write anything as a name, so the
 * marks are elements of their own. No `title`: the list of names opens under the pointer.
 */
function PersonName({ person: { name, host, common }, isYou, s }: { person: ChatAuthor; isYou: boolean; s: ShareStrings }) {
  const shown = name || (host ? '' : s.guestFallback);
  return (
    <span>
      {shown && <span className="share-name">{shown}</span>}
      {host && <> <span className="share-mark-host">{s.markHost}</span></>}
      {isYou && <> <span>{s.markYou}</span></>}
      {common && <> <span className="share-mark-chosen">{s.markChosen}</span></>}
    </span>
  );
}

/** The same as plain text, for a screen reader. */
const personText = ({ name, host, common }: ChatAuthor, isYou: boolean, s: ShareStrings): string =>
  [name || (host ? '' : s.guestFallback), host && s.markHost, isYou && s.markYou, common && `(${s.markChosen})`].filter(Boolean).join(' ');
