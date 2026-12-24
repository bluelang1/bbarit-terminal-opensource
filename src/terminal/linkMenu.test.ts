import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal, type ILink } from 'xterm';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import {
  MAX_LINK_URL_LENGTH,
  absoluteTerminalPath,
  bufferCellAt,
  createOscLinkHandler,
  findPathTarget,
  isContextMenuPress,
  isLinkActivation,
  linkMenuHeader,
  linkMenuItems,
  listInstalledBrowsers,
  openTerminalUrl,
  openTerminalUrlInBrowser,
  orNullAfter,
  safeHttpUrl,
} from './linkMenu';
import { createTerminalLinkProvider, linkAtCell, linkModifierChanged } from './terminalLinks';

const mouse = (init: MouseEventInit = {}) => new MouseEvent('mouseup', init);
const range = (x1: number, y1: number, x2: number, y2: number) => ({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 } });

beforeEach(() => { invoke.mockReset().mockResolvedValue(undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe('safeHttpUrl', () => {
  it('accepts http and https', () => {
    expect(safeHttpUrl('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    expect(safeHttpUrl('HTTP://Example.com')).toBe('http://example.com/');
    expect(safeHttpUrl('http://localhost:3000/x')).toBe('http://localhost:3000/x');
  });

  it.each([
    '', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'ssh://host/', '-a', '--args',
    '-https://example.com', ' https://example.com', 'https:example.com', 'https://', '/etc/passwd',
    'https://a.b/\n', 'https://a.b/\tc', 'java\nscript:alert(1)', 'https://a.b/\u001b[0m', 'https://a.b/\u009b', 'https://a.b/\0',
  ])('refuses %j', (bad) => {
    expect(safeHttpUrl(bad)).toBeNull();
  });

  it('refuses over-long URLs, also when only the encoded form is too long', () => {
    const base = 'https://a.b/';
    const longest = base + 'x'.repeat(MAX_LINK_URL_LENGTH - base.length);
    expect(safeHttpUrl(longest)).toBe(longest);
    expect(safeHttpUrl(`${longest}x`)).toBeNull();
    expect(safeHttpUrl(base + '가'.repeat(2000))).toBeNull();
  });
});

describe('click rules', () => {
  it('opens on Cmd/Ctrl + left click only; Ctrl+click on macOS is a right-click', () => {
    expect(isLinkActivation(mouse(), false)).toBe(false);
    expect(isLinkActivation(mouse(), true)).toBe(false);
    expect(isLinkActivation(mouse({ metaKey: true }), true)).toBe(true);
    expect(isLinkActivation(mouse({ ctrlKey: true }), false)).toBe(true);
    expect(isLinkActivation(mouse({ ctrlKey: true }), true)).toBe(false);
    expect(isLinkActivation(mouse({ metaKey: true, button: 2 }), true)).toBe(false);
  });

  it('knows which presses bring up the context menu', () => {
    expect(isContextMenuPress(mouse({ button: 2 }), false)).toBe(true);
    expect(isContextMenuPress(mouse({ ctrlKey: true }), true)).toBe(true);
    expect(isContextMenuPress(mouse({ ctrlKey: true }), false)).toBe(false);
    expect(isContextMenuPress(mouse(), true)).toBe(false);
  });
});

describe('OSC 8 link handler', () => {
  const setup = () => {
    const openUrl = vi.fn();
    return { openUrl, handler: createOscLinkHandler({ isMac: true, openUrl }) };
  };

  it('needs the modifier, never asks, and leaves non-http protocols off', () => {
    const { openUrl, handler } = setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const r = range(1, 1, 5, 1);
    handler.activate(mouse(), 'https://example.com/', r);
    expect(openUrl).not.toHaveBeenCalled();
    handler.activate(mouse({ metaKey: true }), 'https://example.com/', r);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/');
    handler.activate(mouse({ metaKey: true }), 'file:///etc/passwd', r);
    handler.activate(mouse({ metaKey: true }), 'javascript:alert(1)', r);
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(handler.allowNonHttpProtocols).toBe(false);
  });

  it('is what xterm uses for a hyperlink printed by a program', async () => {
    const { openUrl, handler } = setup();
    const term = new Terminal({ cols: 40, rows: 4, allowProposedApi: true, linkHandler: handler });
    await new Promise<void>((done) => term.write('see \x1b]8;;https://example.com/real\x07docs\x1b]8;;\x07 now', done));
    // xterm registers its OSC 8 provider itself, ahead of ours.
    type Provider = { provideLinks: (y: number, cb: (links?: ILink[]) => void) => void };
    const core = (term as unknown as { _core: { linkifier2: { _linkProviders: Provider[] } } })._core;
    const links = await new Promise<ILink[] | undefined>((done) => core.linkifier2._linkProviders[0].provideLinks(1, done));
    expect(links?.map((l) => [l.text, l.range])).toEqual([['https://example.com/real', range(5, 1, 8, 1)]]);

    links![0].activate(mouse({ metaKey: true }), links![0].text);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/real');
    term.dispose();
  });
});

describe('link at a cell', () => {
  const open = async (text: string, cols = 60) => {
    const term = new Terminal({ cols, rows: 6, allowProposedApi: true });
    await new Promise<void>((done) => term.write(text, done));
    return term;
  };
  const osc = (uri: string, text: string) => `\x1b]8;;${uri}\x07${text}\x1b]8;;\x07`;

  it('reads the target of a hyperlink, not its text, as often as asked', async () => {
    // Fails if an xterm update moves the internals oscLinkAt reads.
    const term = await open(`see ${osc('https://example.com/real', 'https://github.com/x')} now 링크 ${osc('http://b.example/', '문서')}`);
    const real = { kind: 'url', url: 'https://example.com/real' };
    expect(linkAtCell(term, { x: 4, y: 1 })).toBeNull();
    expect(linkAtCell(term, { x: 5, y: 1 })).toEqual(real);
    expect(linkAtCell(term, { x: 24, y: 1 })).toEqual(real);
    expect(linkAtCell(term, { x: 24, y: 1 })).toEqual(real);
    expect(linkAtCell(term, { x: 25, y: 1 })).toBeNull();
    // Both halves of a wide character (columns 35-38).
    for (const x of [35, 36, 37, 38]) expect(linkAtCell(term, { x, y: 1 })).toEqual({ kind: 'url', url: 'http://b.example/' });
    expect(linkAtCell(term, null)).toBeNull();
    term.dispose();
  });

  it('falls back to the text when the hyperlink is not http, like Cmd/Ctrl+click', async () => {
    const term = await open(`${osc('file:///w/src/a.ts', 'src/a.ts')} ${osc('javascript:alert(1)', 'click')}`);
    expect(linkAtCell(term, { x: 2, y: 1 })).toEqual({ kind: 'path', path: 'src/a.ts', line: undefined });
    expect(linkAtCell(term, { x: 11, y: 1 })).toBeNull();
    term.dispose();
  });

  it('finds plain-text URLs across wrapped rows, not file:// ones', async () => {
    const term = await open('go https://example.com/a/b/c file:///etc/passwd', 20);
    const url = { kind: 'url', url: 'https://example.com/a/b/c' };
    expect(linkAtCell(term, { x: 3, y: 1 })).toBeNull();
    expect(linkAtCell(term, { x: 4, y: 1 })).toEqual(url);
    expect(linkAtCell(term, { x: 8, y: 2 })).toEqual(url);
    expect(linkAtCell(term, { x: 9, y: 2 })).toBeNull();
    expect(linkAtCell(term, { x: 12, y: 2 })).toBeNull();
    term.dispose();
  });

  it('gives the address that will open: look-alike letters and direction marks are encoded', async () => {
    const term = await open('https://\u0430pple.com/ https://a.example/\u202egpj.exe');
    expect(linkAtCell(term, { x: 3, y: 1 })).toEqual({ kind: 'url', url: 'https://xn--pple-43d.com/' });
    expect(linkAtCell(term, { x: 25, y: 1 })).toEqual({ kind: 'url', url: 'https://a.example/%E2%80%AEgpj.exe' });
    term.dispose();
  });

  it('counts combined characters as the one column they take', async () => {
    // e + U+0301 is two code units in one cell; before the path and inside it.
    const term = await open('cafe\u0301 src/re\u0301sume.ts /tmp/e\u0301.md x');
    expect(linkAtCell(term, { x: 5, y: 1 })).toBeNull();
    const links = await new Promise<ILink[] | undefined>((done) => createTerminalLinkProvider(term, {
      isModifierHeld: () => true, openUrl: () => {}, openPath: () => {},
    }).provideLinks(1, done));
    expect(links?.find((l) => l.text === '/tmp/e\u0301.md')?.range).toEqual(range(20, 1, 28, 1));
    expect(linkAtCell(term, { x: 28, y: 1 })).toMatchObject({ kind: 'path', path: '/tmp/e\u0301.md' });
    expect(linkAtCell(term, { x: 29, y: 1 })).toBeNull();
    term.dispose();
  });

  it.each([
    ['macOS', true, { metaKey: true }, true],
    ['macOS', true, { ctrlKey: true }, false],
    ['macOS', true, { metaKey: true, button: 2 }, false],
    ['macOS', true, {}, false],
    ['Windows', false, { ctrlKey: true }, true],
    ['Windows', false, { ctrlKey: true, button: 2 }, false],
    ['Windows', false, {}, false],
  ] as const)('opens a path or URL on %s only with the modifier and the left button (%#)', async (_os, isMac, init, opens) => {
    const term = await open('src/a.ts:3 https://example.com/');
    const openPath = vi.fn();
    const openUrl = vi.fn();
    const links = await new Promise<ILink[] | undefined>((done) => createTerminalLinkProvider(term, {
      isModifierHeld: () => true, isMac, openUrl, openPath,
    }).provideLinks(1, done));
    for (const l of links!) l.activate(mouse(init), l.text);
    expect(openPath.mock.calls).toEqual(opens ? [['src/a.ts', 3]] : []);
    expect(openUrl.mock.calls).toEqual(opens ? [['https://example.com/']] : []);
    term.dispose();
  });
});

describe('menu header', () => {
  it('keeps the host whole and shortens the middle of the rest', () => {
    expect(linkMenuHeader({ kind: 'url', url: 'https://example.com/a?b#c' }))
      .toEqual({ name: 'example.com', address: 'https://example.com/a?b#c' });
    const host = `${'sub.'.repeat(50)}evil.example`;
    const long = linkMenuHeader({ kind: 'url', url: `https://${host}:8443/start${'x'.repeat(3000)}end` });
    expect(long.name).toBe(`${host}:8443`);
    expect(long.address).toMatch(new RegExp(`^https://${host}:8443/startx+…x+end$`));
    expect(long.address.length).toBeLessThan(host.length + 60);
  });

  it('does not let a login part push the host away', () => {
    const { name, address } = linkMenuHeader({ kind: 'url', url: `https://github.com${'%20'.repeat(500)}:pw@evil.example/x` });
    expect(name).toBe('evil.example');
    expect(address).toMatch(/^https:\/\/github\.com.*….*:pw@evil\.example\/x$/);
    expect(address.length).toBeLessThan(60);
  });

  it('keeps the file name whole', () => {
    expect(linkMenuHeader({ kind: 'file', path: '/w/src/App.tsx' })).toEqual({ name: 'App.tsx', address: '/w/src/App.tsx' });
    expect(linkMenuHeader({ kind: 'file', path: 'C:\\w\\a.ts' })).toEqual({ name: 'a.ts', address: 'C:\\w\\a.ts' });
    expect(linkMenuHeader({ kind: 'dir', path: '/' })).toEqual({ name: '/', address: '/' });
    const file = `${'n'.repeat(200)}.ts`;
    const { name, address } = linkMenuHeader({ kind: 'file', path: `/start/${'d/'.repeat(500)}${file}` });
    expect(name).toBe(file);
    expect(address).toMatch(/^\/start\/.*….*\/n+\.ts$/);
    expect(address).toHaveLength(40 + file.length);
    expect(linkMenuHeader({ kind: 'file', path: '/w/a\u202egpj.exe' }).name).toBe('a\ufffdgpj.exe');
  });
});

describe('mouse position', () => {

  it('turns a mouse position into a buffer cell, scrollback included', () => {
    const screen = { getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 400 }) };
    const term = {
      cols: 80, rows: 20, buffer: { active: { viewportY: 7 } }, element: { querySelector: () => screen },
    } as unknown as Terminal;
    expect(bufferCellAt(term, { clientX: 100, clientY: 50 })).toEqual({ x: 1, y: 8 });
    expect(bufferCellAt(term, { clientX: 899, clientY: 449 })).toEqual({ x: 80, y: 27 });
    expect(bufferCellAt(term, { clientX: 905, clientY: 60 })).toBeNull();
    expect(bufferCellAt(term, { clientX: 110, clientY: 40 })).toBeNull();
  });
});

describe('paths', () => {
  it('resolves against the tab folder and the home folder', () => {
    const abs = (raw: string, workDir = '/w/proj/') => absoluteTerminalPath(raw, workDir, '/Users/me');
    expect(abs('src/App.tsx')).toBe('/w/proj/src/App.tsx');
    expect(abs('./src/../README.md')).toBe('/w/proj/README.md');
    expect(abs('../other/')).toBe('/w/other');
    expect(abs('/etc/hosts')).toBe('/etc/hosts');
    expect(abs('/')).toBe('/');
    expect(abs('~/notes/a.md')).toBe('/Users/me/notes/a.md');
    expect(abs('.\\src\\a.ts', 'C:\\w')).toBe('C:\\w\\src\\a.ts');
    expect(abs('C:\\w\\a.ts', 'C:\\w')).toBe('C:\\w\\a.ts');
  });

  it('refuses what cannot be a local absolute path', () => {
    const abs = (raw: string, workDir = '/w', home = '/Users/me') => absoluteTerminalPath(raw, workDir, home);
    expect(abs('')).toBeNull();
    expect(abs('/etc/ho\nsts')).toBeNull();
    expect(abs('/a\u001b[0m')).toBeNull();
    expect(abs(`/${'x'.repeat(5000)}`)).toBeNull();
    expect(abs('//server/share/a.txt')).toBeNull();
    expect(abs('~other/a')).toBeNull();
    expect(abs('~/a', '/w', '')).toBeNull();
    expect(abs('src/a.ts', 'relative')).toBeNull();
    expect(abs('/etc/hosts', 'ssh://me@host:22::/srv')).toBeNull();
    expect(abs('/etc/hosts', '')).toBeNull();
  });

  it('makes a target only for a path that exists', async () => {
    const kinds: Record<string, string> = { '/w/src/App.tsx': 'file', '/w/src': 'dir', '/Users/me/a.md': 'file' };
    invoke.mockImplementation(async (cmd: string, args?: { path: string }) =>
      cmd === 'get_home_dir' ? '/Users/me' : kinds[args!.path] ?? 'missing');
    expect(await findPathTarget({ path: 'src/App.tsx', line: 42 }, '/w')).toEqual({ kind: 'file', path: '/w/src/App.tsx', line: 42 });
    expect(await findPathTarget({ path: './src' }, '/w')).toMatchObject({ kind: 'dir', path: '/w/src' });
    expect(await findPathTarget({ path: '~/a.md' }, '/w')).toMatchObject({ kind: 'file', path: '/Users/me/a.md' });
    expect(await findPathTarget({ path: 'and/or.x' }, '/w')).toBeNull();
    invoke.mockClear();
    expect(await findPathTarget({ path: '/etc/hosts' }, 'ssh://me@host:22::/srv')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockRejectedValue(new Error('no such command'));
    expect(await findPathTarget({ path: '/etc/hosts' }, '/w')).toBeNull();
  });

  it('does not wait long for the answer', async () => {
    expect(await orNullAfter(Promise.resolve('x'), 1000)).toBe('x');
    expect(await orNullAfter(new Promise<string>(() => {}), 5)).toBeNull();
  });

  it('is found under the pointer without the modifier, at its real columns after wide characters', async () => {
    const term = new Terminal({ cols: 20, rows: 6, allowProposedApi: true });
    // 파일(4 columns) + space: the path starts in column 6 and wraps to the next row.
    await new Promise<void>((done) => term.write('파일 src/terminal/App.tsx:42 https://a.b/c/d.ts', done));
    const hit = { kind: 'path', path: 'src/terminal/App.tsx', line: 42 };
    expect(linkAtCell(term, { x: 5, y: 1 })).toBeNull();
    expect(linkAtCell(term, { x: 6, y: 1 })).toEqual(hit);
    expect(linkAtCell(term, { x: 8, y: 2 })).toEqual(hit);
    expect(linkAtCell(term, { x: 9, y: 2 })).toBeNull();
    expect(linkAtCell(term, { x: 18, y: 2 })?.kind).toBe('url'); // not the path-like tail of the URL
    // Hover uses the same columns. A path is always given, but looks like plain text
    // until the modifier is held.
    let held = false;
    const links = await new Promise<ILink[] | undefined>((done) => createTerminalLinkProvider(term, {
      isModifierHeld: () => held, openUrl: () => {}, openPath: () => {},
    }).provideLinks(1, done));
    const path = links?.find((l) => l.text === 'src/terminal/App.tsx:42');
    const url = links?.find((l) => l.text === 'https://a.b/c/d.ts');
    expect(path?.range).toEqual(range(6, 1, 8, 2));
    expect(path?.decorations).toEqual({ pointerCursor: false, underline: false });
    expect(url?.decorations).toEqual({ pointerCursor: false, underline: true });

    // Pressing the modifier with the pointer already on the link repaints it at once
    // (xterm does not ask for links again until the pointer reaches another cell).
    const over = new MouseEvent('mousemove');
    path?.hover?.(over, path.text);
    held = true;
    linkModifierChanged(term, true);
    expect(path?.decorations).toEqual({ pointerCursor: true, underline: true });
    expect(url?.decorations).toEqual({ pointerCursor: false, underline: true }); // not under the pointer
    linkModifierChanged(term, false);
    expect(path?.decorations).toEqual({ pointerCursor: false, underline: false });
    // Moving on to a link scanned earlier brings its look up to date.
    held = true;
    path?.leave?.(over, path.text);
    url?.hover?.(over, url.text);
    await Promise.resolve();
    expect(url?.decorations).toEqual({ pointerCursor: true, underline: true });
    // A link the pointer left is not touched any more.
    linkModifierChanged(term, false);
    expect(path?.decorations).toEqual({ pointerCursor: false, underline: false });
    term.dispose();
  });
});

describe('menu', () => {
  it('has one item per browser, and none without browsers', () => {
    const target = { kind: 'url', url: 'https://example.com/' } as const;
    expect(linkMenuItems(target, []).map((i) => i.kind)).toEqual(['open', 'copy']);
    const chrome = { id: 'chrome', name: 'Google Chrome' };
    const whale = { id: 'whale', name: 'Naver Whale' };
    expect(linkMenuItems(target, [chrome, whale])).toEqual([
      { kind: 'open' }, { kind: 'browser', browser: chrome }, { kind: 'browser', browser: whale }, { kind: 'copy' },
    ]);
  });

  it('offers the editor or the default app by file type, neither for folders, archives and programs', () => {
    const chrome = [{ id: 'chrome', name: 'Google Chrome' }];
    const kinds = (kind: 'file' | 'dir', path: string) => linkMenuItems({ kind, path }, chrome).map((i) => i.kind);
    expect(kinds('file', '/w/src/App.tsx')).toEqual(['reveal', 'edit', 'copy-path']);
    expect(kinds('file', '/w/shot.png')).toEqual(['reveal', 'open-default', 'copy-path']);
    expect(kinds('file', '/w/scan.tiff')).toEqual(['reveal', 'edit', 'open-default', 'copy-path']); // has a viewer in the app
    expect(kinds('file', '/w/a.zip')).toEqual(['reveal', 'copy-path']);
    expect(kinds('dir', '/w/src')).toEqual(['reveal', 'copy-path']);
    expect(kinds('dir', '/w/photos.png')).toEqual(['reveal', 'copy-path']);
  });

  it('shows no browsers when the lookup fails', async () => {
    invoke.mockRejectedValueOnce(new Error('no such command'));
    expect(await listInstalledBrowsers()).toEqual([]);
  });

  it('opens only http/https, in the default or the chosen browser', async () => {
    openTerminalUrl('https://example.com/a');
    expect(invoke).toHaveBeenLastCalledWith('plugin:shell|open', { path: 'https://example.com/a' });
    await openTerminalUrlInBrowser('https://example.com/a', 'whale');
    expect(invoke).toHaveBeenLastCalledWith('open_url_in_browser', { browserId: 'whale', url: 'https://example.com/a' });
    invoke.mockClear();
    openTerminalUrl('file:///etc/passwd');
    await openTerminalUrlInBrowser('javascript:alert(1)', 'whale');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('falls back to the default browser when the chosen one cannot open it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    invoke.mockRejectedValueOnce('Unable to find application');
    await openTerminalUrlInBrowser('https://example.com/a', 'arc');
    expect(invoke).toHaveBeenLastCalledWith('plugin:shell|open', { path: 'https://example.com/a' });
  });
});
