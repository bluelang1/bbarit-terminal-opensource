import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal, type ILink } from 'xterm';

const ask = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask }));

import { createOscLinkHandler } from './linkMenu';
import { hideLinkHint, oscLinkGuard } from './oscLinkGuard';
import { oscLinkText } from './terminalLinks';

const osc = (uri: string, text: string) => `\x1b]8;;${uri}\x07${text}\x1b]8;;\x07`;
const click = new MouseEvent('mouseup', { metaKey: true });
const terms: Terminal[] = [];

async function open(text: string, cols = 60) {
  const openUrl = vi.fn();
  const term: Terminal = new Terminal({
    cols, rows: 6, allowProposedApi: true,
    linkHandler: createOscLinkHandler({ isMac: true, openUrl, ...oscLinkGuard(() => term) }),
  });
  terms.push(term);
  await new Promise<void>((done) => term.write(text, done));
  type Provider = { provideLinks: (y: number, cb: (links?: ILink[]) => void) => void };
  const core = (term as unknown as { _core: { linkifier2: { _linkProviders: Provider[] } } })._core;
  // What xterm itself does with a hyperlink on a row.
  const links = (row: number) => new Promise<ILink[]>((done) => core.linkifier2._linkProviders[0].provideLinks(row, (l) => done(l ?? [])));
  return { term, openUrl, links };
}

beforeEach(() => { ask.mockReset(); });
afterEach(() => {
  terms.splice(0).forEach((t) => t.dispose());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('visible text of a hyperlink', () => {
  it('is the whole run of cells with one target, wide characters and wrapped rows included', async () => {
    const { term } = await open(`가 ${osc('https://e.example/', '문서 github.com/login')} x`, 12);
    for (const at of [{ x: 4, y: 1 }, { x: 5, y: 1 }, { x: 1, y: 2 }]) {
      expect(oscLinkText(term, at, 'https://e.example/')).toEqual({ before: '', link: '문서 github.com/login', after: '' });
    }
  });

  it('comes with the rest of the word, across wrapped rows, up to blank or concealed cells', async () => {
    const { term } = await open(`가나 ab${osc('https://e.example/1', 'cd')}${osc('https://e.example/2', 'ef')}가나 x\r\n`
      + `${osc('https://e.example/3', '\x1b[8mhid\x1b[28mden')}\x1b[8mz`, 10);
    expect(oscLinkText(term, { x: 8, y: 1 }, 'https://e.example/1')).toEqual({ before: 'ab', link: 'cd', after: 'ef가나' });
    expect(oscLinkText(term, { x: 1, y: 2 }, 'https://e.example/2')).toEqual({ before: 'abcd', link: 'ef', after: '가나' });
    expect(oscLinkText(term, { x: 4, y: 3 }, 'https://e.example/3')).toEqual({ before: '', link: '   den', after: '' });
  });

  it('goes on in the next row when the program broke the link itself', async () => {
    const uri = 'https://e.example/';
    const whole = { before: 'x', link: 'https://e\n.example\n/abc', after: '.' };
    const { term } = await open(`  x${osc(uri, 'https://e')}\r\n  ${osc(uri, '.example')}\r\n${osc(uri, '  /abc')}. z`, 20);
    for (const at of [{ x: 4, y: 1 }, { x: 3, y: 2 }, { x: 1, y: 3 }, { x: 5, y: 3 }]) expect(oscLinkText(term, at, uri)).toEqual(whole);

    const framed = await open(`│ ${osc(uri, 'https://e')}  │\r\n│ ${osc(uri, '.example/')}  │`, 20);
    for (const y of [1, 2]) expect(oscLinkText(framed.term, { x: 3, y }, uri)?.link).toBe('https://e\n.example/');
  });

  it('does not go on past other text or a blank row, and keeps the blanks of a row xterm wrapped', async () => {
    const uri = 'https://e.example/';
    const { term } = await open(`${osc(uri, 'one')} x\r\n${osc(uri, 'two')}\r\n\r\n- ${osc(uri, 'three')}\r\n${osc(uri, 'four at     www.x.y')}`, 10);
    expect([[1, 1], [1, 2], [3, 4]].map(([x, y]) => oscLinkText(term, { x, y }, uri)?.link)).toEqual(['one', 'two', 'three\nfour at     www.x.y']);
  });

  it('is null when the cell has no link or another one', async () => {
    const { term } = await open(`x ${osc('https://e.example/', 'docs')}`);
    expect(oscLinkText(term, { x: 1, y: 1 }, 'https://e.example/')).toBeNull();
    expect(oscLinkText(term, { x: 3, y: 1 }, 'https://o.example/')).toBeNull();
    expect(oscLinkText(term, { x: 3, y: 99 }, 'https://e.example/')).toBeNull();
  });
});

describe('opening a hyperlink', () => {
  it('opens at once when the text is no other address', async () => {
    const texts = ['docs', 'https://example.com/b', 'github.com/login', 'README.md'];
    const { openUrl, links } = await open(texts.map((text, i) => osc(`https://example.com/${i}`, text)).join(' '), 80);
    for (const link of await links(1)) link.activate(click, link.text);
    expect(openUrl.mock.calls).toEqual(texts.map((_, i) => [`https://example.com/${i}`]));
    expect(ask).not.toHaveBeenCalled();
  });

  const OAUTH = (redirect: string) => `https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-0000-4000-8000-000000000000&response_type=code&redirect_uri=${redirect}`
    + '&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference+user%3Asessions&code_challenge=0000000000000000000000000000000000000000000'
    + '&code_challenge_method=S256&state=0000000000000000000000000000000000000000000';
  const REDIRECTS = [
    'https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback', 'https://platform.claude.com/oauth/code/callback',
    'http://localhost:54545/callback', '%2F%2Fwww.other.example%2Fcb',
  ];
  /** Rows as a program prints them: broken at the width, indented by two, a link on each row. */
  const broken = (url: string, target: string, cols: number, rightMargin: number) => {
    const size = cols - 2 - rightMargin;
    const rows = Array.from({ length: Math.ceil(url.length / size) }, (_, i) => url.slice(i * size, (i + 1) * size));
    return { rows: rows.length, text: `Open this address:\r\n${rows.map((row) => `  ${osc(target, row)}`).join('\r\n')}\r\n\r\nPaste code here` };
  };

  const clickEveryRow = async (url: string, cols: number, rightMargin: number) => {
    const { rows, text } = broken(url, url, cols, rightMargin);
    const { openUrl, links } = await open(text, cols);
    let clicked = 0;
    for (let row = 2; row < 2 + rows; row++) {
      for (const link of await links(row)) {
        link.activate(click, link.text);
        clicked++;
      }
    }
    // xterm makes no link of a single character at the end of a row.
    expect(clicked).toBe(url.length % (cols - 2 - rightMargin) === 1 ? rows - 1 : rows);
    expect(ask, `width ${cols}`).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledTimes(clicked);
  };

  it.each([80, 120, 160])('opens every row of a long sign-in address broken at width %i', async (cols) => {
    for (const redirect of REDIRECTS) {
      for (const rightMargin of [0, 2]) await clickEveryRow(OAUTH(redirect), cols, rightMargin);
    }
  });

  it('opens every row wherever the address breaks, and asks on every row when it goes elsewhere', async () => {
    ask.mockResolvedValue(false);
    const url = OAUTH(REDIRECTS[1]);
    for (let cols = 40; cols <= 200; cols++) {
      await clickEveryRow(url, cols, 0);
      await clickEveryRow(OAUTH(REDIRECTS[3]), cols, 0);
    }

    const { rows, text } = broken(url, 'https://evil.example/x', 100, 2);
    const { openUrl, links } = await open(text, 100);
    for (let row = 2; row < 2 + rows; row++) {
      const [link] = await links(row);
      link.activate(click, link.text);
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(row - 1));
      expect(ask.mock.lastCall![0]).toContain('claude.ai');
      await new Promise((r) => setTimeout(r));
    }
    expect(openUrl).not.toHaveBeenCalled();
  });

  it.each([[true, 1], [false, 0]])('asks about a disguised link and follows the answer %s', async (answer, opened) => {
    ask.mockResolvedValue(answer);
    const { openUrl, links } = await open(osc('https://evil.example/x', 'www.github.com/login'));
    const [link] = await links(1);
    link.activate(click, link.text);
    expect(openUrl).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const [message, options] = ask.mock.calls[0];
    expect(message).toContain('github.com');
    expect(message).toContain('https://evil.example/x');
    expect(options).toMatchObject({ kind: 'warning', okLabel: 'Open link', cancelLabel: 'Cancel' });
    await new Promise((r) => setTimeout(r));
    expect(openUrl).toHaveBeenCalledTimes(opened);
  });

  it.each([
    ['two links that open different pages', `${osc('https://evil.example/1', 'https://github')}${osc('https://evil.example/2', '.com/login')}`, 60],
    ['two such links, wrapped', `${osc('https://evil.example/1', 'https://github')}${osc('https://evil.example/2', '.com/login')}`, 12],
    ['a title the program broke before "www."', `${osc('https://evil.example/1', 'Sign in at')}\r\n${osc('https://evil.example/1', 'www.github.com')}`, 60],
    ['plain text on both sides', `see https://${osc('https://evil.example/1', 'github')}.com/login`, 60],
    ['plain text on both sides, wrapped', `see https://${osc('https://evil.example/1', 'github')}.com/login`, 14],
    ['only the scheme linked', `${osc('https://evil.example/1', 'https://')}github.com`, 60],
    ['a label in front', osc('https://evil.example/1', 'Link:https://github.com/login'), 60],
    ['a concealed real address', osc('https://evil.example/1', '\x1b[8mhttps://evil.example/\x1b[28mhttps://github.com'), 60],
  ])('asks when the address is made of %s', async (_name, text, cols) => {
    ask.mockResolvedValue(false);
    const { openUrl, links } = await open(text, cols);
    const all = [...await links(1), ...await links(2)];
    expect(all.length).toBeGreaterThan(0);
    for (const link of all) {
      link.activate(click, link.text);
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(all.indexOf(link) + 1));
      expect(ask.mock.lastCall![0]).toContain('github.com');
      await new Promise((r) => setTimeout(r));
    }
    expect(openUrl).not.toHaveBeenCalled();
  });

  const SITE = 'https://github.com/a';
  const EVIL = 'https://evil.example/';
  it.each([
    ['the same address on two rows', `${osc(SITE, 'https://github.com')}\r\n${osc(SITE, 'https://github.com')}`, 60],
    ['the same address on two rows of a frame', `│ ${osc(SITE, 'https://github.com')} │\r\n│ ${osc(SITE, 'https://github.com')} │`, 60],
    ['an address and a word below', `${osc(SITE, 'https://github.com')}\r\n${osc(SITE, 'docs')}`, 60],
    ['an address up to the last column, plain text below', `${osc(SITE, 'https://github.com')}\r\ndocs`, 18],
    ['an address up to the last column, a link to another page below', `${osc(SITE, 'https://github.com')}\r\n${osc(`${SITE}/b`, 'docs')}`, 18],
    ['plain text up to the last column above', `https://gitlab.com\r\n${osc(SITE, 'docs')}`, 18],
  ])('opens every link of %s', async (_name, text, cols) => {
    const { openUrl, links } = await open(text, cols);
    const all = [...await links(1), ...await links(2)];
    for (const link of all) link.activate(click, link.text);
    expect(all.length).toBeGreaterThan(0);
    expect(ask).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledTimes(all.length);
  });

  it.each(['https://github.com/login', 'www.github.com'])('asks about %s below a row with the real address', async (text) => {
    ask.mockResolvedValue(false);
    const { openUrl, links } = await open(`${osc(EVIL, EVIL)}\r\n${osc(EVIL, text)}`);
    const [link] = await links(2);
    link.activate(click, link.text);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask.mock.lastCall![0]).toContain('github.com');
    await new Promise((r) => setTimeout(r));
    expect(openUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['link', osc(SITE, 'x'.repeat(5000))],
    ['word before it', `${'x'.repeat(5000)}${osc(SITE, 'docs')}`],
    ['word after it', `${osc(SITE, 'docs')}${'x'.repeat(5000)}`],
  ])('asks when the %s is too long to read whole', async (_name, text) => {
    ask.mockResolvedValue(false);
    const { term, openUrl, links } = await open(text, 100);
    const all: ILink[] = [];
    for (let row = 1; row <= term.buffer.active.length && !all.length; row++) all.push(...await links(row));
    all[0].activate(click, all[0].text);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask.mock.lastCall![0]).toContain('could not be checked');
    await new Promise((r) => setTimeout(r));
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('asks when the row changed since the pointer came or the text cannot be read', async () => {
    ask.mockResolvedValue(false);
    const { term, openUrl, links } = await open(osc('https://example.com/a', 'docs'));
    const [link] = await links(1);
    await new Promise<void>((done) => term.write(`\r${osc('https://example.com/b', 'docs')}`, done));
    link.activate(click, link.text);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask.mock.calls[0][0]).toBe('The link text could not be checked. It opens example.com.\n\nhttps://example.com/a');
    await new Promise((r) => setTimeout(r));

    const [now] = await links(1);
    // As after an xterm update that renames its private fields.
    (term as unknown as { _core: { _oscLinkService: unknown } })._core._oscLinkService = undefined;
    now.activate(click, now.text);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('needs the modifier before it asks, asks once at a time, and does not open when it cannot ask', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail = (_: Error) => {};
    ask.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    const { openUrl, links } = await open(osc('https://evil.example/x', 'https://github.com/login'));
    const [link] = await links(1);
    link.activate(new MouseEvent('mouseup'), link.text);
    link.activate(click, link.text);
    link.activate(click, link.text);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    fail(new Error('no dialog'));
    await new Promise((r) => setTimeout(r));
    expect(openUrl).not.toHaveBeenCalled();
    // The next click can ask again.
    ask.mockResolvedValue(true);
    link.activate(click, link.text);
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1));
  });
});

describe('hover hint', () => {
  const rect = (el: Element, r: { left: number; top: number; width: number; height: number }) => {
    el.getBoundingClientRect = () => ({ ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r });
  };
  // jsdom has no canvas or matchMedia for term.open(), so the terminal gets a stand-in element.
  const setup = async (target = 'https://evil.example/x') => {
    const opened = await open(osc(target, 'github.com/login'));
    const root = document.createElement('div');
    const screen = document.createElement('div');
    screen.className = 'xterm-screen';
    root.append(screen);
    document.body.append(root);
    rect(root, { left: 100, top: 50, width: 600, height: 120 });
    rect(screen, { left: 100, top: 50, width: 600, height: 120 }); // 6 rows of 20 px
    Object.defineProperty(opened.term, 'element', { value: root });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200);
    const [link] = await opened.links(1);
    const hover = (clientX = 150, clientY = 55) => link.hover!(new MouseEvent('mousemove', { clientX, clientY }), link.text);
    const hint = () => root.querySelector<HTMLElement>('.terminal-link-hint');
    return { ...opened, root, link, hover, hint };
  };

  it('shows the real host and address as text, and goes when the pointer leaves', async () => {
    const { link, hover, hint, root } = await setup('https://evil.example/<img%20src=x>?<b>');
    hover();
    expect([...hint()!.children].map((c) => c.textContent)).toEqual(['evil.example', 'https://evil.example/%3Cimg%20src=x%3E?%3Cb%3E']);
    expect(hint()!.querySelector('img, b')).toBeNull();
    expect(hint()!.style.pointerEvents).toBe('none');
    hover();
    expect(root.querySelectorAll('.terminal-link-hint')).toHaveLength(1);
    link.leave!(new MouseEvent('mousemove'), link.text);
    await Promise.resolve();
    expect(hint()).toBeNull();
  });

  it('keeps its element while the row is redrawn, not for another row', async () => {
    const { link, hover, hint } = await setup();
    hover();
    const first = hint();
    // xterm leaves and re-enters the link when it draws the row again.
    link.leave!(new MouseEvent('mousemove'), link.text);
    hover();
    await Promise.resolve();
    expect(hint()).toBe(first);
    hover(150, 75);
    expect(hint()).not.toBe(first);
    expect(hint()!.style.top).toBe('42px');
  });

  it('stays while output arrives below a scrolled-up view', async () => {
    const { term, hover, hint } = await setup();
    await new Promise<void>((done) => term.write('\r\n'.repeat(20), done));
    // term.scrollLines() needs the viewport of an opened terminal.
    const scroll = (n: number) => (term as unknown as { _core: { _bufferService: { scrollLines: (n: number) => void } } })
      ._core._bufferService.scrollLines(n);
    scroll(-5);
    hover();
    await new Promise<void>((done) => term.write('more\r\n'.repeat(3), done));
    expect(hint()).not.toBeNull();
    scroll(1);
    expect(hint()).toBeNull();
  });

  it('sits below the hovered row, above it near the bottom, and inside the terminal', async () => {
    const { hover, hint } = await setup();
    hover(150, 55);
    expect([hint()!.style.left, hint()!.style.top]).toEqual(['50px', '22px']);
    hover(690, 165); // last row, right edge
    expect([hint()!.style.left, hint()!.style.top]).toEqual(['400px', '58px']);
  });

  it.each([
    ['the wheel', ({ root }: { root: HTMLElement }) => { root.dispatchEvent(new WheelEvent('wheel')); }],
    ['a buffer change', ({ term }: { term: Terminal }) => new Promise<void>((done) => term.write('\x1b[?1049h', done))],
    ['scrolling output', ({ term }: { term: Terminal }) => new Promise<void>((done) => term.write('\r\n'.repeat(8), done))],
    ['hiding the tab', ({ term }: { term: Terminal }) => { hideLinkHint(term); }],
  ])('goes with %s', async (_name, act) => {
    const ctx = await setup();
    ctx.hover();
    expect(ctx.hint()).not.toBeNull();
    await act(ctx);
    expect(ctx.hint()).toBeNull();
    hideLinkHint(ctx.term); // harmless when there is none
    ctx.hover();
    expect(ctx.hint()).not.toBeNull();
  });
});
