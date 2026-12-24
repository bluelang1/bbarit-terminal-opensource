import { describe, expect, it } from 'vitest';
import { disguisedLink, type LinkText } from './disguisedLink';

const EVIL = 'https://evil.example/x';
const shown = (text: string | LinkText, target = EVIL) => disguisedLink(text, target)?.shown ?? null;

describe('disguisedLink', () => {
  it('names both hosts when the text is another address', () => {
    expect(disguisedLink('github.com/login', EVIL)).toEqual({ shown: 'github.com', target: 'evil.example' });
  });

  it.each([
    'github.com', 'www.github.com', 'GitHub.com:443/login', 'https://github.com/login?a=1#b', 'HTTPS://github.com',
    // Only the part after "@" is the host of an address; before it, an address is a disguise too.
    'https://evil.example@github.com/', 'https://user:pw@github.com/', 'https://github.com@evil.example/', 'x@github.com/login', '@github.com',
    // Glued to other text.
    'Link:https://github.com/login', 'url=https://github.com/login', '→https://github.com/login', 'xhttps://github.com',
    '•github.com', '**github.com**', '_github.com_', '`github.com`', 'github.com|login', 'github.com-', 'github.com-login', 'github.com_login',
    '//github.com/login', 'github.com\u2215login', 'github.com\u2044login', 'github.com\u2800', 'github.com\u3164login', 'github.com\u00a0login',
    'github.com:login', 'github.com,login', 'github.com?login', 'github.com#login', 'github.com\\login', 'hxxps://github.com', 'https:/github.com',
    'github.com에서', '링크:github.com', 'github.com으로 로그인', 'see/github.com/login',
    'github.com.', '(https://github.com/login),', '<github.com/login>', 'https://github.com…', 'github.com...',
    // Inside a sentence, padded, or after the real address.
    'Sign in at https://github.com/login now', '  github.com/login  ', 'evil.example/x or github.com', 'evil.example/github.com/login',
    'https://evil.example/→https://github.com/login',
    // Invisible characters and other spellings of the same letters.
    'git\u200bhub.com', '\u2066github.com\u2069', 'github\u034f.com', 'github.com\ufe0f', 'github\u3002com', 'github\u2024com', 'github\u00b7com',
    '\uff47ithub.com', 'github\uff0ecom\uff0flogin', '\ud835\udc20ithub.com',
  ])('%j shows github.com', (text) => {
    expect(shown(text)).toBe('github.com');
  });

  it.each([
    ['github.com.login', 'github.com.login'], ['claude.ai', 'claude.ai'], ['naver.com/login', 'naver.com'], ['bbc.co.uk', 'bbc.co.uk'],
    ['docs.rs/serde', 'docs.rs'], ['ftp://example.zone', 'example.zone'],['www.example.zone', 'example.zone'], ['example.zone/login', 'example.zone'], ['http://intranet/', 'intranet'],
    ['bank.example.xn--p1ai', 'bank.example.xn--p1ai'], ['localhost:3000', 'localhost'], ['192.168.0.1/admin', '192.168.0.1'],
  ])('%j shows %s', (text, host) => {
    expect(shown(text)).toBe(host);
  });

  it('compares letters that only look the same as different hosts', () => {
    expect(shown('\u0430pple.com', 'https://apple.com/')).toBe('xn--pple-43d.com');
    expect(disguisedLink('apple.com', 'https://\u0430pple.com/')).toEqual({ shown: 'apple.com', target: 'xn--pple-43d.com' });
    for (const text of ['github.c\u043em', 'github.co\u043c', 'github.\u0441\u043e\u043c', 'github.ne\u0442', 'github.c\u00f3m']) {
      expect(shown(text), text).toMatch(/^github\./);
    }
    expect(shown('m\u00fcnchen.com', 'https://xn--mnchen-3ya.com/')).toBeNull();
  });

  it.each([
    ['https://example.com/a', 'https://example.com/b'],
    ['example.com', 'https://www.example.com/'],
    ['www.example.com/a', 'http://example.com:8080/'],
    ['EXAMPLE.com.', 'https://example.com/'],
    ['example.com에서', 'https://example.com/'],
    ['http://localhost:3000/', 'http://127.0.0.1:3000/'],
    ['https://user:pw@example.com/', 'https://user:pw@example.com/'],
    // The target's own path may contain another address, also cut short or decoded.
    ['https://proxy.golang.org/github.com/foo/bar', 'https://proxy.golang.org/github.com/foo/bar'],
    ['web.archive.org/web/2020/https://github.com/f…', 'https://web.archive.org/web/2020/https://github.com/foo'],
    ['https://example.com/한글?u=https://github.com', 'https://example.com/%ED%95%9C%EA%B8%80?u=https://github.com'],
  ])('%j on %s is the same website', (text, target) => {
    expect(shown(text, target)).toBeNull();
  });

  it('treats a subdomain as another host', () => {
    expect(shown('github.com', 'https://gist.github.com/')).toBe('github.com');
    expect(shown('github.com', 'https://github.com.evil.example/')).toBe('github.com');
    expect(shown('https://github.com…', 'https://github.com.evil.example/')).toBe('github.com');
  });

  it.each([
    '', 'docs', 'Release notes', '#125', 'owner/repo#12', 'v1.2.3', '1.2.3.4', '문서', '완료.다음', 'e.g. this', 'me@github.com', '...', 'https://',
    'localhost', 'src/main.ts:42', 'src/foo.bar/baz', '.github/workflows', '/Applications/Foo.app/Contents', 'Fix README.md wording',
    // Code and file names.
    'Program.cs', 'main.cc', 'Main.hs', 'app.ex', 'lib.pl', 'libfoo.so', 'a.tar.gz', 'Node.js', 'config.json', 'README.md', 'install.sh', 'main.rs:42',
    'fs.rm', 'fs.cp', 'user.id', 'this.is', 'ASP.NET', 'ASP.NET Core', 'System.IO', 'socket.io', 'settings.app', 'os.path', 'console.info',
    'java.net.URL', 'com.apple.mail', 'fs.rm(path)', 'What is fs.rm?',
  ])('%j is no address', (text) => {
    expect(shown(text)).toBeNull();
    expect(shown(text, 'https://github.com/o/r')).toBeNull();
  });

  it('knows the name of the file the link opens', () => {
    expect(shown('README.md/CHANGELOG.md')).toBeNull();
    expect(shown('fs.rm/fs.cp', 'https://nodejs.org/api/fs.rm.html')).toBeNull();
    // Not a way around the check for common domains.
    expect(shown('github.com', 'https://evil.example/github.com')).toBe('github.com');
  });

  it('joins the text around the link, but judges only addresses the link is part of', () => {
    expect(shown({ before: 'https://', link: 'github', after: '.com/login' })).toBe('github.com');
    expect(shown({ before: 'https://github.com/', link: 'login', after: '' })).toBe('github.com');
    expect(shown({ before: '', link: 'https://', after: 'github.com' })).toBe('github.com');
    expect(shown({ before: 'https://evil.example/', link: 'github.com/login', after: '' })).toBe('github.com');
    expect(shown({ before: 'github.com│', link: 'docs', after: '│gitlab.com' })).toBeNull();
    expect(shown({ before: 'https://github.com/a|', link: 'docs', after: '' })).toBeNull();
  });

  it.each(['file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@b.com', 'not a url', ''])('leaves %j to the normal refusal', (target) => {
    expect(disguisedLink('github.com', target)).toBeNull();
  });
});
