// The emoji picked last, newest first. Storage can be blocked or full; then they last as long as
// the picker is open.

import { categoryOf } from './emojiData';

export const RECENT_MAX = 24;

export function loadRecent(key: string | undefined): readonly string[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(stored)) return [];
    // Whatever else is in there is not shown, and would not be sent either.
    return [...new Set(stored)].filter(emoji => categoryOf(emoji)).slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

export const withRecent = (recent: readonly string[], emoji: string): readonly string[] =>
  [emoji, ...recent.filter(other => other !== emoji)].slice(0, RECENT_MAX);

export function saveRecent(key: string, recent: readonly string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(recent));
  } catch {
    // Not kept, then.
  }
}
