import { describe, expect, it } from 'vitest';
import { disguisedLink } from './disguisedLink';

const EVIL = 'https://evil.example/x';
const shown = (text: string, target = EVIL) => disguisedLink(text, target)?.shown ?? null;

describe('disguisedLink', () => {
  it('names both hosts when the text is another address', () => {
    expect(disguisedLink('github.com/login', EVIL)).toEqual({ shown: 'github.com', target: 'evil.example' });
  });

  it.each([
    ['github.com', 'github.com'],
    ['www.github.com', 'github.com'],
    ['GitHub.com:443/login', 'github.com'],
    ['https://github.com/login?a=1#b', 'github.com'],
    ['HTTPS://github.com', 'github.com'],
    // Only the part after "@" is the host.
    ['https://evil.example@github.com/', 'github.com'],
    // Punctuation and brackets around it.
    ['github.com.', 'github.com'],
    ['(https://github.com/login),', 'github.com'],
    ['<github.com/login>', 'github.com'],
    ['https://github.com…', 'github.com'],
    // Inside a sentence, and with padding.
    ['Sign in at https://github.com/login now', 'github.com'],
    ['  github.com/login  ', 'github.com'],
    ['evil.example/x or github.com', 'github.com'],
    // Invisible characters.
    ['git\u200bhub.com', 'github.com'],
    ['\u2066github.com\u2069', 'github.com'],
    ['bank.example.xn--p1ai', 'bank.example.xn--p1ai'],
    ['localhost:3000', 'localhost'],
    ['192.168.0.1/admin', '192.168.0.1'],
    ['docs.rs', 'docs.rs'],
    // Looks like an address but cannot be read as one: ask rather than guess.
    ['https://github.com:99999999/', 'https://github.com:99999999/'],
  ])('%j shows another website', (text, host) => {
    expect(shown(text)).toBe(host);
  });

  it('compares letters that only look the same as different hosts', () => {
    expect(shown('\u0430pple.com', 'https://apple.com/')).toBe('xn--pple-43d.com');
    expect(disguisedLink('apple.com', 'https://\u0430pple.com/')).toEqual({ shown: 'apple.com', target: 'xn--pple-43d.com' });
    expect(shown('github.c\u043em')).toMatch(/^github\.xn--/);
    expect(shown('m\u00fcnchen.de', 'https://xn--mnchen-3ya.de/')).toBeNull();
  });

  it.each([
    ['https://example.com/a', 'https://example.com/b'],
    ['example.com', 'https://www.example.com/'],
    ['www.example.com/a', 'http://example.com:8080/'],
    ['EXAMPLE.com.', 'https://example.com/'],
  ])('%j on %s is the same website', (text, target) => {
    expect(shown(text, target)).toBeNull();
  });

  it('treats a subdomain as another host', () => {
    expect(shown('github.com', 'https://gist.github.com/')).toBe('github.com');
    expect(shown('github.com', 'https://github.com.evil.example/')).toBe('github.com');
  });

  it.each([
    '', 'docs', 'Release notes', '#125', 'owner/repo#12', 'v1.2.3', '문서', '완료.다음', 'e.g. this', 'me@github.com',
    'Node.js', 'src/main.ts:42', 'config.json', 'os.path', 'console.info', '...', 'https://', 'Fix README.md wording', '.github/workflows',
  ])('%j is no address', (text) => {
    expect(shown(text)).toBeNull();
  });

  it('knows the name of the file the link opens', () => {
    expect(shown('README.md', 'https://github.com/o/r/blob/main/README.md')).toBeNull();
    expect(shown('main.rs:42', 'https://github.com/o/r/blob/main/src/main.rs#L42')).toBeNull();
    // Not a way around the check for ordinary domains.
    expect(shown('github.com', 'https://evil.example/github.com')).toBe('github.com');
  });

  it.each(['file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@b.com', 'not a url', ''])('leaves %j to the normal refusal', (target) => {
    expect(disguisedLink('github.com', target)).toBeNull();
  });
});
