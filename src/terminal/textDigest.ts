// Does a prompt end with what was typed? Answered without keeping what was typed: keys can be for a
// program that does not show them (a password), so only their number and a hash of them stay.
//
// The hash is made key by key and compared at once, so it cannot be SubtleCrypto (async). It is a pair of
// 32-bit multiply-xor hashes (as in cyrb53) with a start value that is new for each page. That tells
// two texts apart. It is no protection for a short text against somebody who reads this memory.

/** What is known of a text: enough to recognize it, not to read it. */
export interface TextDigest { length: number; a: number; b: number }

/** A digest that grows with each letter. Spaces at the start and the end do not count. */
export interface DigestRun extends TextDigest {
  /** The same up to the last letter that is not a space. */
  end: TextDigest;
  /** It starts with a slash, and no space is inside: a command, which a menu may complete. */
  isCommand: boolean;
}

const [START_A, START_B] = crypto.getRandomValues(new Int32Array(2));

export const startDigest = (): DigestRun => ({
  length: 0, a: START_A, b: START_B, end: { length: 0, a: START_A, b: START_B }, isCommand: false,
});

/** `run` with these letters behind it. */
export function addToDigest(run: DigestRun, letters: string): DigestRun {
  let { length, a, b, end, isCommand } = run;
  for (let i = 0; i < letters.length; i += 1) {
    const isSpace = /\s/.test(letters[i]);
    if (isSpace && length === 0) continue;
    if (length === 0) isCommand = letters[i] === '/';
    // A space before this one that was not at the end after all.
    else if (!isSpace && end.length < length) isCommand = false;
    const code = letters.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
    // Without this the low bits of the hash would come from the low bits of the letters only.
    a ^= a >>> 15;
    b ^= b >>> 13;
    length += 1;
    if (!isSpace) end = { length, a, b };
  }
  return { length, a, b, end, isCommand };
}

/** Absent when there is nothing to recognize a prompt by. */
export const digestOf = (run: DigestRun | null | undefined): TextDigest | undefined => (
  run && run.end.length > 0 && !run.isCommand ? run.end : undefined
);

export function endsWithDigest(text: string, { length, a, b }: TextDigest): boolean {
  if (text.length < length) return false;
  const tail = addToDigest(startDigest(), text.slice(-length)).end;
  return tail.length === length && tail.a === a && tail.b === b;
}
