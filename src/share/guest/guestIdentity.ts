// Who this browser is for a share whose token is given to several people: a random key and the name
// the guest chose. Both stay in localStorage, per share, so that a reload or another day is the
// same person again. The token is never kept here (token.ts). Never log the key.

import { MAX_NAME_CHARS, textLength } from '../protocol';

export interface GuestIdentity {
  /** The same one every time. */
  key(): string;
  name(): string | null;
  /** null forgets it. */
  setName(name: string | null): void;
}

const KEY_SHAPE = /^[A-Za-z0-9_-]{22,64}$/;
const KEY_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/** 32 letters of 6 random bits each. */
export function newGuestKey(random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = bytes => crypto.getRandomValues(bytes)): string {
  return Array.from(random(new Uint8Array(32)), byte => KEY_LETTERS[byte & 63]).join('');
}

// Direction marks: invisible, and they can make a name read like another one.
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const BLANKS = /[\s\u0000-\u001f\u007f-\u009f]+/g;

/** The same rules as cleanName in ../host/guestName.ts, which the web page cannot load. */
export const cleanGuestName = (raw: string): string =>
  raw.normalize('NFC').replace(DIRECTION_MARKS, '').replace(BLANKS, ' ').trim();

/** What is wrong with a cleaned name. */
export function guestNameProblem(name: string): 'empty' | 'tooLong' | null {
  if (!name) return 'empty';
  return textLength(name) > MAX_NAME_CHARS ? 'tooLong' : null;
}

/** Tokens for several people start like this; those for one person with `bbs_`. */
export const isCommonToken = (token: string): boolean => token.startsWith('bbg_');

export function storedGuestIdentity(shareId: string, getStorage: () => Storage = () => window.localStorage): GuestIdentity {
  const at = `bbarit-share-guest:${shareId}`;
  let key: string | null = null;
  let name: string | null = null;
  try {
    const stored = JSON.parse(getStorage().getItem(at) ?? '{}');
    if (typeof stored?.key === 'string' && KEY_SHAPE.test(stored.key)) key = stored.key;
    if (typeof stored?.name === 'string' && !guestNameProblem(cleanGuestName(stored.name))) name = cleanGuestName(stored.name);
  } catch {
    // Storage is blocked, or not ours: the key lasts as long as the page.
  }
  const save = () => {
    try {
      getStorage().setItem(at, JSON.stringify(name ? { key, name } : { key }));
    } catch {
      /* see above */
    }
  };
  return {
    key() {
      if (!key) {
        key = newGuestKey();
        save();
      }
      return key;
    },
    name: () => name,
    setName(next) {
      name = next;
      key ??= newGuestKey();
      save();
    },
  };
}
