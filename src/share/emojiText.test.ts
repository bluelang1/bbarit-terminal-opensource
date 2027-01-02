import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cleanChat } from './emojiText';
import vectors from './emojiVectors.json';
import { removeInvisible } from './protocol';

// The same table is read by the test in src-tauri/src/share/emoji.rs.
describe('cleanChat', () => {
  it.each(vectors)('$name', ({ in: text, out }) => {
    expect(cleanChat(text)).toBe(out);
    expect(cleanChat(out)).toBe(out);
    // Nothing but joiners and marks is treated in another way than in names and requests.
    expect(removeInvisible(out)).toBe(removeInvisible(text));
  });

  it('knows the same pictures as the server (is_pictograph in emoji.rs)', () => {
    const rust = readFileSync('src-tauri/src/share/emoji.rs', 'utf8');
    const body = /fn is_pictograph\(c: char\) -> bool \{([\s\S]*?)\n\}/.exec(rust)![1];
    const ranges = [...body.matchAll(/'\\u\{([0-9a-f]+)\}'(?:\.\.='\\u\{([0-9a-f]+)\}')?/g)]
      .map(([, from, to = from]) => [parseInt(from, 16), parseInt(to, 16)]);
    expect(ranges.length).toBeGreaterThan(100);
    const different: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const joined = `${String.fromCodePoint(code)}\u200d👍`;
      const isPicture = ranges.some(([from, to]) => code >= from && code <= to);
      if ((cleanChat(joined) === joined) !== isPicture) different.push(code.toString(16));
    }
    expect(different).toEqual([]);
  });

  it('is quick with a long text of nothing but joiners', () => {
    const text = '👍\u200d'.repeat(20_000);
    expect(Array.from(cleanChat(text)).length).toBe(20_004);
    expect(cleanChat('\u200d\ufe0f'.repeat(20_000))).toBe('');
  });
});
