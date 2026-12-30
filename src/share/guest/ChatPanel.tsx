// Chat between the people of a share: with everyone, or with the host alone. It never goes to the
// agent; the box for that is under the terminal (RequestBox.tsx). What others write is plain text in
// a bubble of its own; only a web address in it can be clicked (ChatText.tsx).

import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { layoutChat, timeLineText } from '../chatLayout';
import { MAX_CHAT_CHARS, type ChatRoom } from '../protocol';
import { unreadIn, type ChatLog, type OutgoingChat } from './chat';
import { ChatText } from './ChatText';
import { Composer } from './Composer';
import type { Draft } from './draft';
import { historyTime } from './historyList';
import { PersonName } from './Names';
import { EmptyBubble } from './Stamp';
import type { GuestStrings } from './strings';

const ROOMS: readonly ChatRoom[] = ['all', 'host'];
/** This close to the end (px) the list follows new messages. */
const NEAR_END = 40;

export interface ChatPanelProps {
  strings: GuestStrings;
  /** On the screen now. */
  visible: boolean;
  live: boolean;
  allowed: boolean;
  log: ChatLog;
  you: string | null;
  me: { name: string; common?: boolean } | null;
  room: ChatRoom;
  onRoom(next: ChatRoom): void;
  /** Of this room: what is written for the host alone must not end up with everyone. */
  draft: Draft;
  onDraft(next: Draft): void;
  onSend(): void;
  onLeave(): void;
  onPutBack(message: OutgoingChat): void;
  onDismiss(message: OutgoingChat): void;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
}

export function ChatPanel({
  strings, visible, live, allowed, log, you, me, room, onRoom, draft, onDraft, onSend, onLeave, onPutBack, onDismiss, fieldRef,
}: ChatPanelProps) {
  const noteId = useId();
  const listRef = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);
  const shownRef = useRef('');
  /** New messages came under what the reader looks at. */
  const [below, setBelow] = useState(false);
  const open = live && allowed;
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);

  const items = log.items.filter(item => item.room === room);
  const outgoing = log.outgoing.filter(message => message.room === room);
  const last = items.at(-1);
  const count = `${last?.id} ${outgoing.length}`;
  const mineLast = outgoing.some(message => !message.failed) || last?.from.id === you;

  const toEnd = () => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
    atEnd.current = true;
    setBelow(false);
  };
  useLayoutEffect(() => {
    if (!visible) return;
    const shown = `${room} ${visible}`;
    if (shownRef.current !== shown || atEnd.current || mineLast) toEnd();
    else setBelow(true);
    shownRef.current = shown;
  }, [count, room, visible]);
  useLayoutEffect(() => { if (!visible) shownRef.current = ''; }, [visible]);

  return (
    <>
      <div className="share-choices share-rooms" role="group" aria-label={strings.rooms}>
        {ROOMS.map(name => {
          const unread = name === room ? 0 : unreadIn(log, name);
          return (
            <button type="button" key={name} aria-pressed={name === room} onClick={() => onRoom(name)}>
              {strings.room[name]}
              {unread > 0 && <> <span className="share-count" aria-label={strings.unread(unread)}>{unread}</span></>}
            </button>
          );
        })}
      </div>
      {items.length + outgoing.length > 0 ? (
        <ol
          className="share-chats" ref={listRef} tabIndex={0} aria-label={strings.room[room]}
          onScroll={({ currentTarget: el }) => {
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END;
            if (atEnd.current) setBelow(false);
          }}
        >
          {layoutChat(items, item => item.from.id === you).map(({ item, mine, starts, when }) => (
            <li key={item.id} className="share-chat" data-own={mine || undefined} data-starts={starts || undefined}>
              {when && <time className="share-chat-when">{timeLineText(item.at, when)}</time>}
              {/* Seen once for a group and never for one's own, but read out with every message. */}
              <div className={starts && !mine ? 'share-chat-head' : 'share-spoken'}>
                <PersonName {...item.from} you={mine} strings={strings} /> <time className="share-spoken">{historyTime(item.at)}</time>
              </div>
              <div className="share-chat-text" title={new Date(item.at).toLocaleString()}><ChatText text={item.text} /></div>
            </li>
          ))}
          {outgoing.map((message, i) => {
            const { failed } = message;
            const reason = failed && failed !== 'lost' ? (failed.reason ? strings.chatRefused[failed.reason] : strings.refusedUnknown) : strings.lostHint;
            return (
              <li key={message.id} className="share-chat" data-own data-starts={i === 0 || undefined} data-failed={failed ? true : undefined}>
                <div className="share-spoken"><PersonName name={me?.name ?? ''} common={me?.common} you strings={strings} /></div>
                <div className="share-chat-text"><ChatText text={message.text} /></div>
                <div className="share-chat-state">
                  <strong>{failed ? (failed === 'lost' ? strings.lost : strings.chatFailed) : strings.chatSending}</strong>
                  {failed && (
                    <>
                      <p>{reason}</p>
                      <button type="button" onClick={() => onPutBack(message)}>{strings.putBack}</button>
                      <button type="button" className="share-dismiss" aria-label={strings.dismiss} title={strings.dismiss} onClick={() => onDismiss(message)}>×</button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <div className="share-history-empty">
          <EmptyBubble />
          <p>{strings.chatEmpty}</p>
          <p>{strings.roomHint[room]}</p>
        </div>
      )}
      <div className="share-chat-foot">
        {below && <button type="button" className="share-new-below" onClick={toEnd}><span aria-hidden="true">↓ </span>{strings.newMessages}</button>}
        {opened && (
          <Composer
            label={strings.chatLabel[room]} placeholder={strings.chatLabel[room]} max={MAX_CHAT_CHARS} describedBy={noteId}
            draft={draft} onDraft={onDraft} locked={!open} onSend={onSend} onLeave={onLeave} fieldRef={fieldRef} strings={strings}
            emojiFor={room}
          />
        )}
        {!open && <p className="share-chat-locked" aria-live="polite">{live ? strings.chatLocked : strings.notConnected}</p>}
        <p className="share-chat-note" id={noteId}>
          {strings.chatNote}
          {open && me && ` ${strings.sendAs(me.name)}`}
          {open && me?.common && <> <span className="share-common" title={strings.commonHint}>{strings.commonMark}</span></>}
        </p>
      </div>
    </>
  );
}
