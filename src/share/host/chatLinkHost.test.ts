import { describe, expect, it } from 'vitest';
import { hostText } from './chatLinkHost';

describe('hostText', () => {
  it.each([
    ['a.example:8443', 'a.example:8443'],
    ['xn--3e0b707e.example:80', 'xn--3e0b707e.example:80 (한국.example:80)'],
    ['www.xn--bcher-kva.example', 'www.xn--bcher-kva.example (www.bücher.example)'],
  ])('%s', (host, text) => {
    expect(hostText(host)).toBe(text);
  });

  // The first one never came back: its number grew to Infinity, which stays above 455.
  it.each([
    ['too long', `xn--${'9'.repeat(400)}b`],
    ['a number too large', `xn--${'9'.repeat(58)}b`],
    ['longer than a label', `xn--${'a'.repeat(60)}`],
    ['cut off', 'xn--9'],
    ['no Punycode', 'xn--a_b'],
    ['no character', 'xn--99999999a'],
  ])('shows only the host itself: %s', (_, label) => {
    expect(hostText(`${label}.example`)).toBe(`${label}.example`);
  });
});
