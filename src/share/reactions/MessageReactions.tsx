// Reactions at the messages of a chat, for the guest page and for the app.
//
//   const reactions = useReactions({ items, room, you, canReact, onReact, … });
//   <ol ref={listRef} tabIndex={0}>
//     <li>… <MessageReactions reactions={reactions} item={item} mine={mine}><div className="share-chat-text">…</div></MessageReactions></li>
//   </ol>
//   <ReactionPlace reactions={reactions} />        right before the field
//
// Not for messages that are being sent or have failed.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { EmojiPicker } from '../emoji/EmojiPicker';
import { emojiKey } from '../emojiText';
import type { Reaction } from '../protocol';
import { findReaction, isMine, peopleFor, pillLabel, QUICK_EMOJI, whyFull, type Reactable } from './reactions';
import { ADD_KEY, byKeyboard, NAMES_AFTER_MS, type Reactions } from './useReactions';
import './reactions.css';

/** Between the bubble, the row, a pill and its names (px). */
const GAP = 4;
/** The list of names is not made smaller than this (px), or as high as the list of messages. */
const NAMES_MIN = 96;
/** Smaller, down to one name that scrolls, when only that keeps it off its own message. */
const NAMES_LEAST = 36;

const touchOnly = (): boolean => window.matchMedia?.('(hover: none)').matches ?? false;

export function MessageReactions<T extends Reactable>({ reactions, item, mine, children }: {
  reactions: Reactions; item: T; mine: boolean; /** The bubble. */ children: ReactNode;
}) {
  const { canReact, strings, opened, names, selectable } = reactions;
  const ref = item.id;
  /** Pills that come later grow in, those of the first picture do not. */
  const [drawn, setDrawn] = useState(false);
  useEffect(() => { setDrawn(true); }, []);
  const list = reactions.reactionsOf(ref);
  const here = opened?.ref === ref ? opened.what : null;
  const named = names?.ref === ref ? list.find(({ emoji }) => emojiKey(emoji) === names.key) : undefined;
  /** Opens the row: beside the bubble, and after the pills. */
  const addButton = (className: string, key: typeof ADD_KEY | null) => canReact && (
    <button
      type="button" className={className} data-stop data-opens aria-haspopup="true" aria-expanded={here !== null}
      aria-label={strings.react(reactions.nameText(item.from, mine))} tabIndex={reactions.isStop(ref, key) ? 0 : -1}
      onFocus={event => reactions.onFocusStop(event.currentTarget, ref, key)} onBlur={reactions.onBlurStop}
      onClick={() => (here ? reactions.close(true) : reactions.open(ref, touchOnly()))}
    >
      <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
        <path d="M16.5 10a7 7 0 1 1-6-6.93M7.2 8.4v.1M12 8.4v.1M6.6 11.8c1.5 2.3 4.5 2.3 6 0M15.8 1.8v5M13.3 4.3h5" />
      </svg>
    </button>
  );
  return (
    <div
      className="share-react" data-ref={ref} data-own={mine || undefined} data-can={(canReact && selectable !== ref) || undefined}
      data-picking={here === 'panel' || undefined} onKeyDown={reactions.onKeyDown}
    >
      <div className="share-react-line">
        {/* The bubble, which a finger can hold. */}
        <div className="share-react-hold" {...(canReact && selectable !== ref ? reactions.longPress(() => reactions.open(ref, true)) : {})}>{children}</div>
        {addButton('share-react-button', null)}
      </div>
      {here === 'row' && <QuickRow reactions={reactions} item={item} />}
      {list.length > 0 && (
        <div className="share-pills" role="group" aria-label={strings.pills}>
          {list.map(reaction => (
            <Pill key={emojiKey(reaction.emoji)} reactions={reactions} messageId={ref} reaction={reaction} grows={drawn && mine} />
          ))}
          {addButton('share-pill-add', ADD_KEY)}
        </div>
      )}
      {named && <NameList reactions={reactions} reaction={named} />}
    </div>
  );
}

function QuickRow<T extends Reactable>({ reactions, item }: { reactions: Reactions; item: T }) {
  const { strings, you, listRef, close, copied, opened } = reactions;
  const rowRef = useRef<HTMLDivElement>(null);
  /** Under the bubble, this far down; null = above it. */
  const [below, setBelow] = useState<number | null>(null);
  const list = reactions.reactionsOf(item.id);
  const full = whyFull(list, you);
  const byTouch = useRef(opened?.copy === true);

  useLayoutEffect(() => {
    const row = rowRef.current!;
    const line = row.parentElement!.firstElementChild!.getBoundingClientRect();
    const top = listRef.current?.getBoundingClientRect().top ?? 0;
    if (line.top - top < row.offsetHeight + GAP) setBelow(line.height + GAP);
    // After a finger the ring on the first emoji would look like a choice.
    (byTouch.current ? row : row.querySelector('button'))?.focus({ preventScroll: true });
  }, [listRef]);
  // All of it in sight: under the last message there is no room before the list has moved.
  useLayoutEffect(() => {
    const frame = listRef.current;
    if (below === null || !frame) return;
    const hidden = rowRef.current!.getBoundingClientRect().bottom + GAP - frame.getBoundingClientRect().bottom;
    if (hidden > 0) frame.scrollTop += hidden;
  }, [below, listRef]);

  /** In the row, or on a button of this message that closes it by itself. */
  const isOwn = (target: Element) => {
    const row = rowRef.current;
    return !!row && (row.contains(target) || (!!target.closest('[data-opens]') && row.parentElement!.contains(target)));
  };
  useEffect(() => {
    const onPress = ({ target }: PointerEvent) => {
      if (target instanceof Element && !isOwn(target)) close(false);
    };
    document.addEventListener('pointerdown', onPress, true);
    return () => document.removeEventListener('pointerdown', onPress, true);
  }, [close]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation(); // not for the sheet around it
      event.preventDefault();
      close(true);
      return;
    }
    const buttons = [...event.currentTarget.querySelectorAll('button')];
    const at = buttons.indexOf(event.target as HTMLButtonElement);
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    buttons[(to + buttons.length) % buttons.length].focus();
  };
  const whyId = `share-react-why-${item.id}`;
  return (
    <div
      ref={rowRef} className="share-react-row" role="group" tabIndex={-1} aria-label={strings.choose} style={below === null ? undefined : { top: below, bottom: 'auto' }}
      onKeyDown={onKeyDown}
      onBlur={({ relatedTarget }) => { if (relatedTarget && !isOwn(relatedTarget)) close(false); }}
    >
      {QUICK_EMOJI.map(emoji => {
        const there = findReaction(list, emoji);
        const off = whyFull(list, you, emoji) !== null;
        return (
          <button
            type="button" key={emoji} className="share-react-quick" aria-label={emoji} aria-pressed={!!there && isMine(there, you)}
            aria-disabled={off || undefined} aria-describedby={off ? whyId : undefined}
            onClick={() => { if (!off) { reactions.change(item.id, emoji, 'toggle'); close(true); } }}
          >{emoji}</button>
        );
      })}
      <button
        type="button" className="share-react-quick share-react-more" aria-label={strings.more} aria-haspopup="dialog"
        aria-disabled={full !== null || undefined} aria-describedby={full ? whyId : undefined}
        onClick={() => { if (!full) reactions.openPanel(); }}
      >+</button>
      {opened?.copy && (
        <button type="button" className="share-react-copy" onClick={() => reactions.copy(item.id, item.text)}>
          <span aria-live="polite">{copied ? strings.copied : strings.copy}</span>
        </button>
      )}
      {full && <p className="share-react-why" id={whyId}>{strings.full[full]}</p>}
    </div>
  );
}

/** The emoji and how many people. Who they are opens under the pointer, with the focus or a long press. */
function Pill({ reactions, messageId, reaction, grows }: {
  reactions: Reactions; messageId: string; reaction: Reaction; grows: boolean;
}) {
  const { you, canReact, strings, nameText, showNames } = reactions;
  const [isNew, setNew] = useState(grows);
  const { emoji, by } = reaction;
  const key = emojiKey(emoji);
  const mine = isMine(reaction, you);
  const place = { ref: messageId, key };
  const longPress = reactions.longPress(() => showNames(place));
  const label = pillLabel(reaction, you, person => nameText(person, false), strings, canReact ? (mine ? 'take' : 'add') : undefined);
  return (
    <button
      type="button" className="share-pill" data-stop data-mine={mine || undefined} data-new={isNew || undefined}
      data-pending={reactions.isPending(messageId, emoji) || undefined}
      aria-label={label} aria-disabled={!canReact || undefined} tabIndex={reactions.isStop(messageId, key) ? 0 : -1}
      {...longPress}
      onClick={() => reactions.change(messageId, emoji, 'toggle')}
      onPointerEnter={({ pointerType }) => { if (pointerType === 'mouse') showNames(place, NAMES_AFTER_MS); }}
      onPointerLeave={({ pointerType }) => { if (pointerType === 'mouse') reactions.onLeaveNames(); }}
      onFocus={event => {
        reactions.onFocusStop(event.currentTarget, messageId, key);
        if (byKeyboard(event.currentTarget)) showNames(place);
      }}
      onBlur={() => { reactions.onBlurStop(); showNames(null); }}
      onAnimationEnd={() => setNew(false)}
    >
      <span className="share-pill-emoji">{emoji}</span>
      <span className="share-pill-count">{by.length}</span>
    </button>
  );
}

/** Everybody with the full name, one after the other. Not for screen readers: the pill says it. */
function NameList({ reactions, reaction }: { reactions: Reactions; reaction: Reaction }) {
  const { you, strings, renderName, listRef, showNames, names } = reactions;
  const boxRef = useRef<HTMLDivElement>(null);
  const { emoji, by } = reaction;
  const place = names && { ...names };
  // Where there is more room, and never out of the list, which would cut it off.
  useLayoutEffect(() => {
    const box = boxRef.current!;
    const line = box.parentElement!;
    const list = listRef.current;
    const put = () => {
      const pill = [...line.querySelectorAll<HTMLElement>('.share-pill')].find(one => one.querySelector('.share-pill-emoji')?.textContent === emoji);
      if (!pill) return;
      const [frame, around, at] = [(list ?? line).getBoundingClientRect(), line.getBoundingClientRect(), pill.getBoundingClientRect()];
      box.style.maxHeight = '';
      const all = box.offsetHeight;
      const below = frame.bottom - at.bottom - 2 * GAP;
      const above = at.top - frame.top - 2 * GAP;
      // Under the pill, or over the bubble: neither hides the message. In a small list there is no such place.
      let height = all;
      let top = at.bottom + GAP;
      if (below < all) {
        const bubble = line.firstElementChild!.getBoundingClientRect().top;
        const over = bubble - frame.top - 2 * GAP;
        if (over >= all) top = bubble - GAP - all;
        else if (Math.max(over, below) >= NAMES_LEAST) {
          height = Math.max(over, below);
          if (over > below) top = bubble - GAP - height;
        } else {
          height = Math.min(all, Math.max(above, below, NAMES_MIN), frame.height - 2 * GAP);
          if (above > below) top = at.top - GAP - height;
          top = Math.max(frame.top + GAP, Math.min(top, frame.bottom - GAP - height));
        }
      }
      box.style.maxHeight = `${height}px`;
      box.style.top = `${top - around.top}px`;
      box.style.left = `${Math.max(0, Math.min(at.left - around.left, around.width - box.offsetWidth))}px`;
    };
    put();
    // A pill that the keyboard goes to is brought into sight after its names have opened.
    list?.addEventListener('scroll', put, { passive: true });
    return () => list?.removeEventListener('scroll', put);
  }, [listRef, emoji, by]);
  return (
    <div
      ref={boxRef} className="share-react-names" aria-hidden="true" tabIndex={-1}
      onPointerEnter={() => showNames(place)}
      onPointerLeave={({ pointerType }) => { if (pointerType === 'mouse') reactions.onLeaveNames(); }}
      onMouseDown={event => event.preventDefault()}
    >
      <span className="share-react-names-emoji">{emoji}</span>
      <ul>
        {peopleFor(reaction, you, strings).map(person => <li key={person.id}>{renderName(person)}</li>)}
      </ul>
    </div>
  );
}

/** Goes right before the field: the panel opens where the field's own does, and the reason of a refusal shows. */
export function ReactionPlace({ reactions, recentKey = 'share-emoji-recent' }: { reactions: Reactions; recentKey?: string }) {
  const { opened, close, note, strings, emojiStrings } = reactions;
  return (
    <div className="share-react-place share-emoji-place">
      <p className="share-react-note" role="status">{note}</p>
      {opened?.what === 'panel' && (
        <EmojiPicker
          strings={{ ...emojiStrings, title: strings.choose }} recentKey={recentKey}
          onPick={emoji => { reactions.change(opened.ref, emoji, 'add'); close(true); }}
          onClose={why => close(why === 'escape')}
        />
      )}
    </div>
  );
}
