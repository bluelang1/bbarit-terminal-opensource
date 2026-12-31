// @vitest-environment node
// The `URL` of jsdom is written in JavaScript: slower than the one of any browser.
import { describe, expect, it } from 'vitest';
import { chatParts } from './chatLinks';

/** The links as they are shown. */
const shown = (text: string) => chatParts(text).filter(({ href }) => href).map((part) => part.text);
const hrefs = (text: string) => chatParts(text).flatMap(({ href }) => href ?? []);

describe('chatParts', () => {
  it.each<[text: string, links: string[]]>([
    // Where it starts and ends.
    ['https://a.example', ['https://a.example']],
    ['http://a.example/x y https://b.example/z', ['http://a.example/x', 'https://b.example/z']],
    ['보세요 https://a.example/guide?page=2 (3장부터)', ['https://a.example/guide?page=2']],
    ['주소:https://a.example\n다음 줄', ['https://a.example']],
    ['https://a.example을 보세요', ['https://a.example']],
    ['http://127.0.0.1:3000에서', ['http://127.0.0.1:3000']],
    ['https://ko.example/wiki/한국어', ['https://ko.example/wiki/한국어']],
    ['👍https://a.example/x👍🏽 https://b.example❤\ufe0f', ['https://a.example/x', 'https://b.example']],
    ['HTTPS://A.example/X', ['HTTPS://A.example/X']],
    ['https://a.example/?to=https://b.example/', ['https://a.example/?to=https://b.example/']],
    ['http://[::1]:80/x', ['http://[::1]:80/x']],
    // Punctuation and brackets.
    ['https://a.example/x. https://a.example/y?! https://a.example/z:', ['https://a.example/x', 'https://a.example/y', 'https://a.example/z']],
    ['https://a.example, https://b.example;', ['https://a.example', 'https://b.example']],
    ['https://a.example,https://b.example', ['https://a.example', 'https://b.example']],
    ['(https://a.example/x) [https://a.example/y] {https://a.example/z}', ['https://a.example/x', 'https://a.example/y', 'https://a.example/z']],
    ['(https://a.example/x)은', ['https://a.example/x']],
    ['https://en.example/wiki/Rust_(language)', ['https://en.example/wiki/Rust_(language)']],
    ['(https://en.example/wiki/Rust_(language)).', ['https://en.example/wiki/Rust_(language)']],
    ['"https://a.example/x" \'https://a.example/y\' “https://a.example/z”', ['https://a.example/x', 'https://a.example/y', 'https://a.example/z']],
    ['「https://a.example/x」、https://a.example/y。', ['https://a.example/x', 'https://a.example/y']],
    ['<https://a.example/x>', ['https://a.example/x']],
    ['https://a.example(참고)', ['https://a.example']],
    // Not one.
    ['www.a.example a.example mailto:a@a.example file:///etc/hosts', []],
    ['javascript:alert(1) data:text/html,x bbarit://a.example xhttps://a.example', []],
    ['https:// http://. https://... https:/a.example https://%zz', []],
    ['https://bank.example@evil.example/a https://u:p@evil.example', []],
    // A port that is none: no link to the host without it.
    ['https://a.example:99999/x https://a.example:65536', []],
    ['https://a.example:123456/x https://a.example:123456 http://[::1]:123456/', []],
    ['https://a.example:65535/x https://a.example: https://a.example:x', ['https://a.example:65535/x', 'https://a.example', 'https://a.example']],
  ])('%s', (text, links) => {
    expect(shown(text)).toEqual(links);
    expect(chatParts(text).map((part) => part.text).join('')).toBe(text);
  });

  it('opens what is shown, with the host in its ASCII form', () => {
    expect(hrefs('https://한국.example/길 https://xn--3e0b707e.example HTTPS://A.Example')).toEqual([
      'https://xn--3e0b707e.example/%EA%B8%B8', 'https://xn--3e0b707e.example/', 'https://a.example/',
    ]);
    // A backslash is a slash to a browser: nothing after it is part of the link.
    expect(hrefs('https://a.example\\@evil.example')).toEqual(['https://a.example/']);
    // The name of a longer host is not cut.
    expect(hrefs('https://bank.com을.evil.example/')[0]).toMatch(/^https:\/\/bank\.xn--[a-z0-9-]+\.evil\.example\/$/);
  });

  it('makes 20 links at most, and none longer than 2,000 characters', () => {
    expect(shown('https://a.example/x '.repeat(25))).toHaveLength(20);
    const start = 'https://a.example/';
    expect(shown(start + 'x'.repeat(2_000 - start.length))).toHaveLength(1);
    expect(shown(start + 'x'.repeat(2_001 - start.length))).toHaveLength(0);
    expect(chatParts('')).toEqual([]);
    expect(chatParts('no link')).toEqual([{ text: 'no link' }]);
  });

  it('cuts a long run of punctuation and brackets after an address', () => {
    for (const end of ['.', '?!', '\'"', '.)', ')]}', ')!?.,']) {
      for (const address of ['https://a.example', 'https://a.example/x_(y)']) {
        const text = address + end.repeat(Math.floor(1_900 / end.length));
        expect(shown(text)).toEqual([address]);
        expect(chatParts(text).map((part) => part.text).join('')).toBe(text);
      }
    }
    expect(shown(`https://a.example${'을'.repeat(1_900)}`)).toEqual(['https://a.example']);
    // Not at the end: part of it.
    expect(shown(`https://a.example/${'.'.repeat(1_000)}x...`)).toEqual([`https://a.example/${'.'.repeat(1_000)}x`]);
  });

  it('gives up after 40 addresses that are none', () => {
    const none = 'http://a:99999/ ';
    expect(shown(none.repeat(39) + 'https://a.example')).toEqual(['https://a.example']);
    expect(chatParts(none.repeat(40) + 'https://a.example')).toEqual([{ text: none.repeat(40) + 'https://a.example' }]);
  });

  // With /[.,;:!?'"]+$/ the first took more than 50 ms a message, 200 of them more than 10 s.
  it.each([
    [200, 'ports that are none, then dots', 'http://a:99999/'.repeat(45) + '.'.repeat(1_324) + 'x'],
    [50, 'hosts that are none, then dots', 'http://1.2.3.999/'.repeat(45) + '.'.repeat(1_234) + 'x'],
    [50, 'hosts that are none, then brackets', 'http://1.2.3.999/'.repeat(45) + '('.repeat(1_235)],
    [200, 'one long host', 'http://' + Array.from({ length: 1_993 }, (_, i) => String.fromCharCode(0xac00 + i)).join('')],
  ])('splits %i messages made to be slow at once: %s', (messages, _, text) => {
    expect(text).toHaveLength(2_000);
    // The best of three: other tests run at the same time.
    const times = [1, 2, 3].map(() => {
      const start = performance.now();
      for (let i = 0; i < messages; i++) chatParts(text);
      return performance.now() - start;
    });
    expect(Math.min(...times)).toBeLessThan(500);
  });
});
