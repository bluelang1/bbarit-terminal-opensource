import type { ShareInviteView } from './shareApi';
import { isRevoked } from './shareStore';

/** In characters. Same as MAX_NAME_CHARS in src-tauri/src/share/registry.rs. */
export const NAME_MAX = 60;

// Direction marks: invisible, and they can make a name read like another one.
const DIRECTION_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const BLANK_RE = /[\s\u0000-\u001f\u007f-\u009f]+/g;

/** One line, without anything invisible that would make two names look the same. */
export const cleanName = (raw: string): string =>
  raw.normalize('NFC').replace(DIRECTION_RE, '').replace(BLANK_RE, ' ').trim();

export const nameLength = (name: string): number => Array.from(name).length;

/** What is wrong with a (cleaned) guest name. Revoked invites do not keep their name. */
export function guestNameProblem(
  name: string, invites: readonly Pick<ShareInviteView, 'name' | 'revokedAt'>[],
): 'nameEmpty' | 'nameTooLong' | 'nameTaken' | null {
  if (!name) return 'nameEmpty';
  if (nameLength(name) > NAME_MAX) return 'nameTooLong';
  const same = (other: string) => cleanName(other).toLowerCase() === name.toLowerCase();
  return invites.some((i) => !isRevoked(i) && same(i.name)) ? 'nameTaken' : null;
}
