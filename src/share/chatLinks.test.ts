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
    ['https://a.example:99999/x', []],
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
});
