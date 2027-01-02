// Reactions to chat messages, for the guest page and for the app: what a change does to a message, what
// can still be added, and the words for a screen reader. No React here. The guest page is a bundle of
// its own, so nothing of the app may be imported.

import { emojiKey } from '../emojiText';
import type { ChatAuthor, Reaction, ReactionChange } from '../protocol';

export const QUICK_EMOJI: readonly string[] = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
/** Different emoji on a message, and of one person on it. The server has the same limits (chats.rs). */
export const MAX_KINDS = 20;
export const MAX_OWN = 6;
/** Read out with a pill. */
const NAMES_IN_LABEL = 10;

export interface Reactable {
  id: string;
  from: ChatAuthor;
  text: string;
  reactions?: Reaction[];
}

/** Asked of the server and not answered yet. */
export interface PendingReaction {
  /** Of the message. */
  ref: string;
  emoji: string;
  on: boolean;
}

/** Texts of the button, the row and the pills. */
export interface ReactionStrings {
  /** Name of the button at a message. */
  react(name: string): string;
  /** Name of the row and of the panel. */
  choose: string;
  /** Name of the button that opens the panel. */
  more: string;
  /** Why nothing new can be added: too many different ones on the message, or of this person. */
  full: Record<'kinds' | 'own', string>;
  /** Name of all pills of a message. */
  pills: string;
  /** What a press on a pill does, after the names. */
  press: Record<'add' | 'take', string>;
  /** Instead of the own name, among those who reacted. */
  you: string;
  /** After the names that are read out. */
  andMore(count: number): string;
  copy: string;
  copied: string;
  copyFailed: string;
}

const NONE: readonly Reaction[] = [];

/** Sets it as `on` says: the same change twice is one. The same list when nothing changes. */
export function withReaction(reactions: readonly Reaction[] = NONE, { emoji, on, by }: Omit<ReactionChange, 'ref'>): readonly Reaction[] {
  const key = emojiKey(emoji);
  const old = reactions.find(reaction => emojiKey(reaction.emoji) === key);
  if (on === !!old?.by.some(({ id }) => id === by.id)) return reactions;
  if (!old) return [...reactions, { emoji, by: [by] }];
  const people = on ? [...old.by, by] : old.by.filter(({ id }) => id !== by.id);
  return people.length === 0
    ? reactions.filter(reaction => reaction !== old)
    : reactions.map(reaction => (reaction === old ? { ...old, by: people } : reaction));
}

/** A change in the list of messages. The same list when it changes nothing, or the message is not there. */
export function applyReaction<T extends Pick<Reactable, 'id' | 'reactions'>>(items: readonly T[], change: ReactionChange): readonly T[] {
  const at = items.findIndex(({ id }) => id === change.ref);
  if (at < 0) return items;
  const { reactions: before, ...rest } = items[at];
  const reactions = withReaction(before, change);
  if (reactions === (before ?? NONE)) return items;
  const item = (reactions.length > 0 ? { ...rest, reactions } : rest) as T;
  return items.map((old, i) => (i === at ? item : old));
}

/** What the server said, with what this person has asked for since. */
export const withPending = (item: Reactable, pending: readonly PendingReaction[], me: ChatAuthor): readonly Reaction[] =>
  pending.reduce((shown, change) => (change.ref === item.id ? withReaction(shown, { ...change, by: me }) : shown), item.reactions ?? NONE);

export const isMine = ({ by }: Reaction, you: string | null): boolean => by.some(({ id }) => id === you);

export const findReaction = (reactions: readonly Reaction[], emoji: string): Reaction | undefined =>
  reactions.find(reaction => emojiKey(reaction.emoji) === emojiKey(emoji));

/** Why `you` cannot add `emoji`, or without one: anything new. Taking back always works. */
export function whyFull(reactions: readonly Reaction[], you: string | null, emoji?: string): 'kinds' | 'own' | null {
  const there = emoji === undefined ? undefined : findReaction(reactions, emoji);
  if (there && isMine(there, you)) return null;
  if (reactions.filter(reaction => isMine(reaction, you)).length >= MAX_OWN) return 'own';
  return !there && reactions.length >= MAX_KINDS ? 'kinds' : null;
}

/** Who reacted, as `you` are told it: yourself first and by that word, with the marks that others see. */
export function peopleFor({ by }: Reaction, you: string | null, strings: ReactionStrings): ChatAuthor[] {
  const own = by.find(({ id }) => id === you);
  return own ? [{ ...own, name: strings.you }, ...by.filter(person => person !== own)] : [...by];
}

/** `press`: what a press does, left out when it does nothing. */
export function pillLabel(
  reaction: Reaction, you: string | null, nameText: (person: ChatAuthor) => string, strings: ReactionStrings, press?: 'add' | 'take',
): string {
  const { emoji, by } = reaction;
  const more = by.length - NAMES_IN_LABEL;
  const names = peopleFor(reaction, you, strings).slice(0, NAMES_IN_LABEL).map(nameText).join(', ') + (more > 0 ? strings.andMore(more) : '');
  return `${emoji} ${by.length}: ${names}${press ? `. ${strings.press[press]}` : ''}`;
}
