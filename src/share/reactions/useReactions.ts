// What is open at the messages of a chat list, where its one Tab stop is, and what a press does. The
// parts that draw it are in MessageReactions.tsx.

import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
  type RefObject,
} from 'react';
import type { EmojiStrings } from '../emoji/emojiData';
import { emojiKey } from '../emojiText';
import type { ChatAuthor, Reaction } from '../protocol';
import {
  findReaction, isMine, whyFull, withPending, type PendingReaction, type Reactable, type ReactionStrings,
} from './reactions';

/** A finger that rests this long (ms) on a message or a pill, and moves less than this (px). */
export const LONG_PRESS_MS = 450;
const LONG_PRESS_MOVE = 10;
/** The pointer rests this long on a pill before the names open, and may leave it for this long. */
export const NAMES_AFTER_MS = 300;
const NAMES_GRACE_MS = 150;
/** How long "copied" and the reason why something cannot be added stay (ms). */
const COPIED_FOR = 900;
const NOTE_FOR = 6_000;

const NO_PENDING: readonly PendingReaction[] = [];

export interface ReactionsOptions<T extends Reactable> {
  /** Of the room in view, oldest first, as the server said. */
  items: readonly T[];
  /** What is open closes when this changes. */
  room: string;
  /** Who looks at it, with the id that is in `from` and `by`. */
  me: ChatAuthor | null;
  /** Without it the pills show who reacted, and nothing can be pressed. */
  canReact: boolean;
  /** Shown at once, faded until the answer. */
  pending?: readonly PendingReaction[];
  onReact(ref: string, emoji: string, on: boolean): void;
  /** For the button that a long press shows. false: it could not be copied. */
  onCopy(text: string): Promise<boolean>;
  /** Why the last one was refused, above the field. */
  problem?: string | null;
  /** The list with the messages. It can take the focus (tabIndex). */
  listRef: RefObject<HTMLElement | null>;
  strings: ReactionStrings;
  emojiStrings: EmojiStrings;
  /** A person as plain text, with the marks. */
  nameText(person: ChatAuthor, you: boolean): string;
  /** The same as elements: the marks in a way that nobody can write into a name. */
  renderName(person: ChatAuthor): ReactNode;
}

interface Opened {
  ref: string;
  what: 'row' | 'panel';
  /** With the button that copies the message. */
  copy: boolean;
}
interface Place { ref: string; key: string }
interface Stop { ref: string; /** Of the pill, or ADD_KEY; null = the button. */ key: string | null }
/** The button after the pills, among their keys. No emoji. */
export const ADD_KEY = '+';

export type Reactions = ReturnType<typeof useReactions>;

/** Whether the keyboard brought the focus there. A browser that does not know counts as yes. */
export function byKeyboard(element: Element): boolean {
  try { return element.matches(':focus-visible'); } catch { return true; }
}

const linesIn = (list: HTMLElement | null) => [...(list?.querySelectorAll<HTMLElement>('.share-react') ?? [])];
const stopsIn = (line: HTMLElement) => [...line.querySelectorAll<HTMLElement>('[data-stop]')];

export function useReactions<T extends Reactable>({
  items, room, me, canReact, pending = NO_PENDING, onReact, onCopy, problem = null, listRef, strings, emojiStrings, nameText, renderName,
}: ReactionsOptions<T>) {
  const you = me?.id ?? null;
  const [opened, setOpened] = useState<Opened | null>(null);
  const [names, setNames] = useState<Place | null>(null);
  const [copied, setCopied] = useState(false);
  /** Its words can be selected, because they could not be copied. */
  const [selectable, setSelectable] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string } | null>(null);
  const [picked, setPicked] = useState<Stop | null>(null);

  const shown = new Map(items.map(item => (
    [item.id, me && pending.length > 0 ? withPending(item, pending, me) : item.reactions ?? []] as const)));

  const has = (ref: string, key: string | null) => {
    if (key === null) return canReact && shown.has(ref);
    const there = shown.get(ref) ?? [];
    return key === ADD_KEY ? canReact && there.length > 0 : there.some(({ emoji }) => emojiKey(emoji) === key);
  };

  // What was open for another room, or for something that is gone.
  const [lastRoom, setLastRoom] = useState(room);
  if (room !== lastRoom) {
    setLastRoom(room);
    setPicked(null);
    setNote(null);
    setSelectable(null);
    if (names) setNames(null);
  }
  if (opened && (room !== lastRoom || !has(opened.ref, null))) setOpened(null);
  if (names && !has(names.ref, names.key)) setNames(null);

  // The list has one Tab stop for all of this: the one used last, or else at the newest message.
  let stop: Stop | null = picked && has(picked.ref, picked.key) ? picked : null;
  for (let i = items.length - 1; !stop && i >= 0; i--) {
    const { id } = items[i];
    const first = shown.get(id)?.[0];
    if (canReact) stop = { ref: id, key: null };
    else if (first) stop = { ref: id, key: emojiKey(first.emoji) };
  }

  /** To the button of the message, or to the list when there is none any more. */
  const focusMessage = useCallback((ref: string) => {
    const line = linesIn(listRef.current).find(({ dataset }) => dataset.ref === ref);
    ((line && stopsIn(line)[0]) ?? listRef.current)?.focus({ preventScroll: true });
  }, [listRef]);

  /** Where the focus goes back to when what is open closes; null = it is meant to be elsewhere. */
  const back = useRef<string | null>(null);
  const isOpen = opened !== null;
  const wasOpen = useRef(false);
  /** The button or pill with the focus, which can go away under it. */
  const focused = useRef<{ element: HTMLElement; ref: string } | null>(null);
  useLayoutEffect(() => {
    const isLost = () => document.activeElement === null || document.activeElement === document.body;
    if (wasOpen.current && !isOpen) {
      if (back.current !== null && isLost()) focusMessage(back.current);
      back.current = null;
    }
    wasOpen.current = isOpen;
    if (focused.current && !focused.current.element.isConnected) {
      const { ref } = focused.current;
      focused.current = null;
      if (isLost()) focusMessage(ref);
    }
  });

  const open = (ref: string, copy: boolean) => {
    back.current = ref;
    setNames(null);
    setCopied(false);
    setPicked({ ref, key: null });
    setOpened({ ref, what: 'row', copy });
  };
  const close = useCallback((giveFocusBack: boolean) => {
    if (!giveFocusBack) back.current = null;
    setOpened(null);
  }, []);

  // ---------- the names of one pill
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const showNames = (place: Place | null, afterMs = 0) => {
    clearTimeout(timer.current);
    if (afterMs === 0) setNames(place);
    else timer.current = setTimeout(() => setNames(place), afterMs);
  };
  const namesOpen = names !== null;
  useEffect(() => {
    if (!namesOpen) return;
    const hide = () => { clearTimeout(timer.current); setNames(null); };
    const onPress = ({ target, pointerType }: PointerEvent) => {
      // A mouse that is on a pill keeps its names open anyway.
      const inside = pointerType === 'mouse' ? '.share-react-names, .share-pill' : '.share-react-names';
      if (!(target instanceof Element && target.closest(inside))) hide();
    };
    // Before anything else that Escape would close: this one lies on top.
    const onKey = (event: globalThis.KeyboardEvent) => {
      // The focus stays on the pill, and the arrows lead away from it: these two move a long list of names.
      const box = listRef.current?.querySelector('.share-react-names');
      if (box && focused.current && box.scrollHeight > box.clientHeight && (event.key === 'PageDown' || event.key === 'PageUp')) {
        event.stopPropagation();
        event.preventDefault();
        box.scrollTop += (event.key === 'PageDown' ? 0.8 : -0.8) * box.clientHeight;
        return;
      }
      if (event.key !== 'Escape' || event.isComposing) return;
      hide();
      // The mouse can rest on a pill while somebody types elsewhere: that Escape is for the terminal, say.
      const { target } = event;
      if (target instanceof Element && target !== document.body && !listRef.current?.parentElement?.contains(target)) return;
      event.stopPropagation();
      event.preventDefault();
    };
    document.addEventListener('pointerdown', onPress, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPress, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [namesOpen, listRef]);

  // ---------- a finger that stays
  const press = useRef<{ end(): void } | null>(null);
  useEffect(() => () => press.current?.end(), []);
  /** For the element that is pressed. The click after a long press is none. */
  const longPress = (action: () => void) => ({
    onPointerDown: ({ pointerType, pointerId, clientX, clientY, target }: ReactPointerEvent) => {
      press.current?.end();
      press.current = null;
      if (pointerType === 'mouse' || (target instanceof Element && target.closest('a[href]'))) return;
      const [over, after] = [new AbortController(), new AbortController()];
      const listen = { capture: true, signal: over.signal };
      const wait = setTimeout(() => now.fire(), LONG_PRESS_MS);
      const now = {
        end() { clearTimeout(wait); over.abort(); after.abort(); },
        fire() {
          clearTimeout(wait);
          over.abort();
          // Once the finger is up a browser makes a mouse press and a click of it, wherever it is: on what has
          // just opened under it, too. The first would take the focus away, the second would choose something.
          const swallow = { capture: true, signal: after.signal };
          for (const type of ['mousedown', 'contextmenu']) document.addEventListener(type, event => event.preventDefault(), swallow);
          document.addEventListener('click', event => {
            if (event.detail === 0) return; // from the keyboard or a screen reader
            event.preventDefault();
            event.stopPropagation();
            after.abort();
          }, swallow);
          document.addEventListener('pointerdown', () => after.abort(), swallow);
          action();
        },
      };
      press.current = now;
      const end = () => now.end();
      document.addEventListener('pointermove', move => {
        if (move.pointerId === pointerId && Math.hypot(move.clientX - clientX, move.clientY - clientY) > LONG_PRESS_MOVE) end();
      }, listen);
      document.addEventListener('pointerup', end, listen);
      document.addEventListener('pointercancel', end, listen);
      // Of the list or something around it. The terminal scrolls with every line of its output.
      document.addEventListener('scroll', ({ target: scrolled }) => {
        if (scrolled instanceof Node && scrolled.contains(listRef.current)) end();
      }, listen);
      // A second finger. This listener comes too late for the first one.
      document.addEventListener('pointerdown', second => { if (second.pointerId !== pointerId) end(); }, listen);
      // Android says it by itself, sooner or later than this.
      document.addEventListener('contextmenu', event => { event.preventDefault(); now.fire(); }, listen);
    },
  });

  // ---------- what a press does
  useEffect(() => {
    if (!note) return;
    const wait = setTimeout(() => setNote(null), NOTE_FOR);
    return () => clearTimeout(wait);
  }, [note]);

  const change = (ref: string, emoji: string, what: 'add' | 'toggle') => {
    if (!canReact) return;
    const now = shown.get(ref) ?? [];
    const there = findReaction(now, emoji);
    const mine = !!there && isMine(there, you);
    if (mine && what === 'add') return;
    const full = whyFull(now, you, emoji);
    setNote(full && { text: strings.full[full] });
    if (!full) onReact(ref, there?.emoji ?? emoji, !mine);
  };
  const copy = (ref: string, text: string) => {
    void onCopy(text).then(done => {
      if (done) { setCopied(true); return; }
      setNote({ text: strings.copyFailed });
      setSelectable(ref);
      close(false);
    });
  };
  // Closes the row only: the panel can be open by now, also before the text was copied.
  const rowIsOpen = opened?.what === 'row';
  useEffect(() => {
    if (!copied || !rowIsOpen) return;
    const wait = setTimeout(() => { setCopied(false); close(true); }, COPIED_FOR);
    return () => clearTimeout(wait);
  }, [copied, rowIsOpen, close]);
  useLayoutEffect(() => {
    const line = selectable !== null && linesIn(listRef.current).find(({ dataset }) => dataset.ref === selectable);
    if (line) document.getSelection()?.selectAllChildren(line.querySelector('.share-chat-text') ?? line);
  }, [selectable, listRef]);

  /** Up and Down lead from message to message, Left and Right through what one of them has. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const from = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-stop]') : null;
    if (!from || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const line = event.currentTarget;
    const lines = linesIn(listRef.current).filter(one => stopsIn(one).length > 0);
    const own = stopsIn(line);
    const [row, at] = [lines.indexOf(line), own.indexOf(from)];
    let to: HTMLElement | undefined;
    switch (event.key) {
      case 'ArrowUp': to = lines[row - 1] && stopsIn(lines[row - 1])[0]; break;
      case 'ArrowDown': to = lines[row + 1] && stopsIn(lines[row + 1])[0]; break;
      case 'Home': to = stopsIn(lines[0])[0]; break;
      case 'End': to = stopsIn(lines[lines.length - 1])[0]; break;
      case 'ArrowLeft': to = own[at - 1]; break;
      case 'ArrowRight': to = own[at + 1]; break;
      default: return;
    }
    event.preventDefault();
    to?.focus();
  };

  return {
    you, canReact, strings, emojiStrings, nameText, renderName, listRef,
    opened, names, copied, selectable, onKeyDown, longPress, showNames, open, close, change, copy,
    /** Above the field. */
    note: note?.text ?? problem,
    reactionsOf: (ref: string): readonly Reaction[] => shown.get(ref) ?? [],
    isPending: (ref: string, emoji: string) => pending.some(asked => asked.ref === ref && emojiKey(asked.emoji) === emojiKey(emoji)),
    openPanel: () => { setCopied(false); setOpened(now => now && { ...now, what: 'panel' }); },
    isStop: (ref: string, key: string | null) => stop?.ref === ref && stop.key === key,
    onFocusStop: (element: HTMLElement, ref: string, key: string | null) => {
      focused.current = { element, ref };
      setPicked({ ref, key });
    },
    onBlurStop: () => { focused.current = null; },
    onLeaveNames: () => showNames(null, NAMES_GRACE_MS),
  };
}
