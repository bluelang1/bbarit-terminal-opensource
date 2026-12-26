// Text that is being written, never longer than the server takes.

import { textLength } from '../protocol';

export interface Draft {
  text: string;
  /** The end of what was put in did not fit and is gone. */
  cut: boolean;
}

export const NO_DRAFT: Draft = { text: '', cut: false };

export function asDraft(text: string, max: number): Draft {
  // No character takes more than two units, so most text needs no counting.
  if (text.length <= max || textLength(text) <= max) return { text, cut: false };
  return { text: Array.from(text.slice(0, max * 2 + 1)).slice(0, max).join(''), cut: true };
}

/** Puts `text` in without losing what the guest wrote: under it, unless that is `filled`, the last
 *  text that was put in like this and not changed since. */
export function putIn(old: Draft, text: string, max: number, filled: string | null): Draft {
  const keep = old.text.trim() !== '' && old.text !== filled;
  return asDraft(keep ? `${old.text.trimEnd()}\n${text}` : text, max);
}
