import { describe, expect, it } from 'vitest';
import { disguisedLink, type LinkText } from './disguisedLink';

const EVIL = 'https://evil.example/x';
const shown = (text: string | Partial<LinkText>, target = EVIL) =>
  disguisedLink({ before: '', link: '', after: '', ...(typeof text === 'string' ? { link: text } : text) }, target)?.shown ?? null;

describe('disguisedLink', () => {
  it('names both hosts when the text is the address of another website', () => {
    expect(disguisedLink({ before: '', link: 'https://github.com/login', after: '' }, EVIL)).toEqual({ shown: 'github.com', target: 'evil.example' });
  });

  it.each([
    'https://github.com', 'HTTP://GitHub.com:443/login?a=1#b', 'www.github.com', 'WWW.github.com/login', 'https://www.github.com',
    // Only the part after "@" is the host.
    'https://evil.example@github.com/', 'https://user:pw@github.com/',
    // Glued to other text, in brackets or quotes, with markdown left over.
    'Link:https://github.com/login', 'url=https://github.com/login', '→https://github.com/login', 'xhttps://github.com', '링크:https://github.com',
    '•www.github.com', '링크 www.github.com', '**https://github.com**', '_https://github.com_', '`https://github.com`', '[https://github.com](',
    '(https://github.com/login),', '<www.github.com>', '"https://github.com"', 'https://github.com.', 'https://github.com…', 'https://github.com|login',
    'https://github.com에서', 'www.github.com으로 로그인', '│https://github.com│',
    'Sign in at https://github.com/login now', '  www.github.com  ', 'https://evil.example/x or https://github.com',
    'https:////github.com',
    // Invisible characters and other spellings of the same letters.
    'https://git\u200bhub.com', '\u2066https://github.com\u2069', 'https://github.com\ufe0f/', 'https://github.com\u2800', 'https://github\u3002com',
    'https://\uff47ithub.com', '\uff48ttps\uff1a\uff0f\uff0fgithub.com',
    // Broken into rows.
    'https://evil.example/\nhttps://github.com/login', 'https://evil.example/\nwww.github.com', 'https://github.com。次', 'https://github.com次。',
    'www。github。com', 'https://git\nhub.com/login', 'ht\ntps://github.com', 'Sign in at\nwww.github.com', 'https://\nwww.github.com',
  ])('%j shows github.com', (text) => {
    expect(shown(text)).toBe('github.com');
  });

  it.each([['http://intranet/', 'intranet'], ['https://192.168.0.1/admin', '192.168.0.1'], ['https://evil/', 'evil'], ['https://[2001:db8::1]/', '[2001:db8::1]']])(
    '%j shows %s', (text, host) => { expect(shown(text)).toBe(host); },
  );

  it('compares the hosts as the browser reads them', () => {
    expect(shown('https://\u0430pple.com', 'https://apple.com/')).toBe('xn--pple-43d.com');
    expect(disguisedLink({ before: '', link: 'www.apple.com', after: '' }, 'https://\u0430pple.com/')).toEqual({ shown: 'apple.com', target: 'xn--pple-43d.com' });
    expect(shown('https://m\u00fcnchen.de', 'https://xn--mnchen-3ya.de/')).toBeNull();
    expect(shown('https://github.com', 'https://gist.github.com/')).toBe('github.com');
    expect(shown('https://github.com…', 'https://github.com.evil.example/')).toBe('github.com');
  });

  it.each([
    ['https://example.com/a', 'https://example.com/b'],
    ['http://EXAMPLE.com:8080', 'https://example.com/'],
    ['www.example.com/a', 'http://example.com:8080/'],
    ['https://example.com', 'https://www.example.com/'],
    ['https://example.com.', 'https://example.com/'],
    ['https://example.com에서', 'https://example.com/'],
    ['http://localhost에서', 'http://localhost/'],
    ['http://127.0.0.1에서', 'http://127.0.0.1/'],
    ['http://192.168.0.1로', 'http://192.168.0.1/'],
    ['https://example.com。次', 'https://example.com/'],
    ['https://example.com。', 'https://example.com/'],
    ['https://docs.example。com', 'https://docs.example.com/'],
    ['https://github.com@example.com/', 'https://example.com/'],
    // One target on several rows.
    ['https://example.com\nhttps://example.com', 'https://example.com/a'],
    ['https://example.com\ndocs', 'https://example.com/a'],
    ['docs\nhttps://example.com\ndocs', 'https://example.com/a'],
    ['https://exam\nple.com\ndocs', 'https://example.com/a'],
    ['https://example.com/cb?u=%2F%2F\nwww.github.com%2Fcb', 'https://example.com/cb'],
    ['https://example.com/cb?u=\nhttps://github.com/', 'https://example.com/cb'],
    // Later addresses of the same word are query values and the like.
    ['https://example.com/cb?u=https://github.com/&v=www.github.com', 'https://example.com/cb'],
    ['https://example.com/cb?u=\nwww.github.com', 'https://example.com/cb'],
  ])('%j on %s is the same website', (text, target) => {
    expect(shown(text, target)).toBeNull();
  });

  // The hover hint shows the real host for these.
  it.each([
    '', 'docs', 'GitHub login', 'github.com', 'github.com/login', 'paypal.de/login', 'bun.sh/install', '//github.com/login', 'me@github.com',
    'nodejs/nodejs.org#12', 'owner/repo#12', 'fs.rm', 'fs.rm/fs.cp', 'README.md', 'Program.cs', 'ASP.NET', 'socket.io', 'src/main.ts:42',
    'https://', 'https://...', 'https://…', 'https:// github.com', 'http.server', 'awww.github.com', 'foo.www.github.com', 'www.js',
    // Encoded: the rest of a longer address.
    'https%3A%2F%2Fgithub.com%2Fcb', '%2F%2Fwww.github.com%2Fcb', '%2Fgithub.com',
  ])('%j shows no explicit address', (text) => {
    expect(shown(text)).toBeNull();
  });

  it('takes the names of this computer for one host, but not for another website', () => {
    const local = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'];
    for (const host of local) {
      expect(shown(`http://${host}:3000`), host).toBe(host);
      expect(shown('https://github.com', `http://${host}:3000`), host).toBe('github.com');
      for (const target of local) expect(shown(`http://${host}:3000`, `http://${target}:3000/`), `${host} on ${target}`).toBeNull();
    }
    expect(shown('https://example.com/auth?redirect_uri=http://localhost:1455/cb', 'https://example.com/auth')).toBeNull();
  });

  it('joins the text around the link, but judges only addresses the link is part of', () => {
    expect(shown({ before: 'https://', link: 'github', after: '.com/login' })).toBe('github.com');
    expect(shown({ before: 'www.', link: 'github', after: '.com' })).toBe('github.com');
    expect(shown({ before: 'https://github.com/', link: 'login' })).toBe('github.com');
    expect(shown({ link: 'https://', after: 'github.com' })).toBe('github.com');
    expect(shown({ link: 'docs', after: '(https://github.com)' })).toBeNull();
    expect(shown({ before: 'https://github.com/a│', link: 'docs', after: '│www.gitlab.com' })).toBeNull();
    // Two links with nothing but a comma between them.
    expect(shown({ before: 'https://github.com/a,', link: 'https://evil.example/x' })).toBeNull();
    expect(shown({ link: 'https://evil.example/x', after: ',https://github.com/a' })).toBeNull();
  });

  it.each(['file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@b.com', 'not a url', ''])('leaves %j to the normal refusal', (target) => {
    expect(shown('https://github.com', target)).toBeNull();
  });
});
