// The two styles of the guest page: calm (first) and comic. The colours of calm.css are checked too.

import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from 'xterm';
import type { ServerMsg } from '../protocol';
import fixture from '../protocolFixture.json';
import { GuestShareView } from './GuestShareView';
import { loadPrefs, savePrefs } from './layout';
import { GUEST_STRINGS } from './strings';
import { applyPageTheme, WEB_GUEST_THEME } from './theme';
import type { ShareListener, ShareTransport } from './transport';

const ko = GUEST_STRINGS.ko;
const css = (name: string) => readFileSync(`src/share/guest/${name}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const CALM = css('calm.css');
const property = (target: object, name: string, value: unknown) =>
  Object.defineProperty(target, name, { value, configurable: true, writable: true });

beforeEach(() => {
  // jsdom has neither; xterm needs both to open.
  property(window, 'matchMedia', (media: string) => ({
    matches: false, media, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  }));
  property(HTMLCanvasElement.prototype, 'getContext', () => null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  document.head.innerHTML = '';
  document.documentElement.removeAttribute('style');
  delete document.documentElement.dataset.style;
});

function setup(strings = ko) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1440);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(900);
  let listener!: ShareListener;
  const transport = {
    open: (next: ShareListener) => { listener = next; return () => {}; }, submitToken: vi.fn(), reconnect: vi.fn(),
    submitName: vi.fn(), sendRequest: vi.fn(() => 'c1'), sendChat: vi.fn(() => 'c1'), setTyping: vi.fn(),
  } satisfies ShareTransport;
  const onColorTheme = vi.fn();
  const view = render(<GuestShareView transport={transport} strings={strings} theme={WEB_GUEST_THEME} onColorTheme={onColorTheme} />);
  const state = (next: Parameters<ShareListener['onState']>[0]) => act(() => listener.onState(next));
  state({ phase: 'live' });
  act(() => listener.onMessage(fixture.server.hello as Exclude<ServerMsg, { t: 'end' }>));
  return { ...view, state, onColorTheme, root: view.container.querySelector<HTMLElement>('.share-guest')! };
}
const button = (name: string) => screen.getByRole('button', { name });
const pressed = (group: string) =>
  [...screen.getByRole('group', { name: group }).querySelectorAll('[aria-pressed="true"]')].map(el => el.textContent);
/** Theme and terminal have choices of the same name. */
const pick = (group: string, name: string) => fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name }));
/** Only calm.css: these tests see what it says, not whether a rule of guest.css or collab.css beats it. */
const withStyles = () => {
  const sheet = document.createElement('style');
  sheet.textContent = CALM;
  document.head.append(sheet);
};

describe('the choice', () => {
  it('is calm until the guest chooses', () => {
    const { root } = setup();
    expect(root.dataset.style).toBe('calm');
    fireEvent.click(button(ko.settings));
    expect(pressed(ko.style)).toEqual([ko.styleCalm]);
  });

  it('is kept in this browser and there the next time', async () => {
    const first = setup();
    fireEvent.click(button(ko.settings));
    fireEvent.click(button(ko.styleComic));
    expect(first.root.dataset.style).toBe('comic');
    expect(pressed(ko.style)).toEqual([ko.styleComic]);
    await waitFor(() => expect(loadPrefs().style).toBe('comic'));
    first.unmount();
    expect(setup().root.dataset.style).toBe('comic');
  });

  it('is calm for a stored value it does not know', () => {
    for (const stored of ['{"style":"baroque"}', '{"style":1}', 'null', 'not json']) {
      localStorage.setItem('bbarit-share-view', stored);
      expect(loadPrefs().style).toBeUndefined();
      const { root, unmount } = setup();
      expect(root.dataset.style).toBe('calm');
      unmount();
    }
  });

  it('works where nothing can be stored', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    const { root } = setup();
    expect(root.dataset.style).toBe('calm');
    fireEvent.click(button(ko.settings));
    fireEvent.click(button(ko.styleComic));
    expect(root.dataset.style).toBe('comic');
    await waitFor(() => expect(write).toHaveBeenCalled());
  });

  it('goes with every theme', async () => {
    const { root, onColorTheme } = setup();
    const now = () => [root.dataset.style, root.dataset.theme];
    expect(now()).toEqual(['calm', 'light']);
    fireEvent.click(button(ko.settings));
    pick(ko.theme, ko.themeDark);
    expect(now()).toEqual(['calm', 'dark']);
    fireEvent.click(button(ko.styleComic));
    expect(now()).toEqual(['comic', 'dark']);
    pick(ko.theme, ko.themeLight);
    expect(now()).toEqual(['comic', 'light']);
    expect(onColorTheme.mock.calls).toEqual([['light', 'calm'], ['dark', 'calm'], ['dark', 'comic'], ['light', 'comic']]);
    await waitFor(() => expect(loadPrefs()).toMatchObject({ theme: 'light', style: 'comic' }));
  });

  it('is directly under the theme, in both languages', () => {
    for (const strings of [ko, GUEST_STRINGS.en]) {
      const { container, unmount } = setup(strings);
      fireEvent.click(button(strings.settings));
      const titles = [...container.querySelectorAll('.share-menu-title')].map(el => el.textContent);
      expect(titles.slice(0, 2)).toEqual([strings.theme, strings.style]);
      unmount();
    }
    expect([ko.style, ko.styleCalm, ko.styleComic]).toEqual(['화면 스타일', '차분', '만화']);
  });
});

describe('the colours of the terminal', () => {
  /** The view, the colours its xterm has, and the colour below the rows. */
  function setupTerminal() {
    const open = vi.spyOn(Terminal.prototype, 'open');
    const view = setup();
    const term = open.mock.contexts.at(-1) as Terminal;
    return {
      ...view, term,
      now: () => [view.root.dataset.terminal, term.options.theme?.background, view.root.style.getPropertyValue('--share-screen-bg')],
    };
  }
  const [dark, light] = [WEB_GUEST_THEME.colors, WEB_GUEST_THEME.lightColors];
  const DARK = ['dark', dark.background, dark.background];
  const LIGHT = ['light', light.background, light.background];

  it('match the theme until the guest chooses, with every theme and style', () => {
    const { root, now } = setupTerminal();
    fireEvent.click(button(ko.settings));
    expect(pressed(ko.terminalColors)).toEqual([ko.terminalMatch]);
    for (const style of [ko.styleCalm, ko.styleComic]) {
      pick(ko.style, style);
      pick(ko.theme, ko.themeLight);
      expect([root.dataset.theme, ...now()]).toEqual(['light', ...LIGHT]);
      pick(ko.theme, ko.themeDark);
      expect([root.dataset.theme, ...now()]).toEqual(['dark', ...DARK]);
    }
  });

  it('follow the system while it is on', () => {
    let systemDark = false;
    const changed = new Set<() => void>();
    property(window, 'matchMedia', (media: string) => ({
      get matches() { return systemDark; }, media, addListener() {}, removeListener() {},
      addEventListener: (_: string, listener: () => void) => changed.add(listener),
      removeEventListener: (_: string, listener: () => void) => changed.delete(listener),
    }));
    const system = (next: boolean) => act(() => { systemDark = next; changed.forEach(listener => listener()); });
    const { now } = setupTerminal();
    expect(now()).toEqual(LIGHT);
    system(true);
    expect(now()).toEqual(DARK);
    system(false);
    expect(now()).toEqual(LIGHT);
    fireEvent.click(button(ko.settings));
    pick(ko.terminalColors, ko.terminalDark);
    expect(now()).toEqual(DARK);
    system(true);
    system(false);
    expect(now()).toEqual(DARK);
  });

  it('stay as chosen with every theme and style, and change neither', () => {
    const { root, now, onColorTheme } = setupTerminal();
    fireEvent.click(button(ko.settings));
    for (const [name, colors] of [[ko.terminalDark, DARK], [ko.terminalLight, LIGHT]] as const) {
      const before = [root.dataset.theme, root.dataset.style];
      onColorTheme.mockClear();
      pick(ko.terminalColors, name);
      expect(pressed(ko.terminalColors)).toEqual([name]);
      expect([root.dataset.theme, root.dataset.style]).toEqual(before);
      expect(onColorTheme).not.toHaveBeenCalled();
      for (const theme of [ko.themeLight, ko.themeDark]) {
        for (const style of [ko.styleCalm, ko.styleComic]) {
          pick(ko.theme, theme);
          pick(ko.style, style);
          expect(now()).toEqual(colors);
        }
      }
    }
  });

  it('are kept in this browser and there from the start the next time', async () => {
    const first = setupTerminal();
    fireEvent.click(button(ko.settings));
    pick(ko.terminalColors, ko.terminalDark);
    await waitFor(() => expect(loadPrefs().terminal).toBe('dark'));
    first.unmount();
    // Before anything is changed: what the terminal was made with, not a second look.
    const made: unknown[] = [];
    vi.spyOn(Terminal.prototype, 'open').mockImplementationOnce(function open(this: Terminal) {
      made.push(this.options.theme?.background);
      throw new Error('seen enough');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => setup()).toThrow('seen enough');
    expect(made).toEqual([dark.background]);
    cleanup();
    expect(setupTerminal().now()).toEqual(DARK);
  });

  it('match the theme for a stored value nobody knows', () => {
    for (const stored of ['{"terminal":"sepia"}', '{"terminal":1}', '{"terminal":null}', 'null', 'not json']) {
      localStorage.setItem('bbarit-share-view', stored);
      expect(loadPrefs().terminal).toBeUndefined();
      const { now, unmount } = setupTerminal();
      expect(now()).toEqual(LIGHT);
      fireEvent.click(button(ko.settings));
      expect(pressed(ko.terminalColors)).toEqual([ko.terminalMatch]);
      unmount();
    }
  });

  it('are the third choice, in both languages', () => {
    const { en } = GUEST_STRINGS;
    for (const strings of [ko, en]) {
      const { container, unmount } = setup(strings);
      fireEvent.click(button(strings.settings));
      const titles = [...container.querySelectorAll('.share-menu-title')].map(el => el.textContent);
      expect(titles.slice(0, 3)).toEqual([strings.theme, strings.style, strings.terminalColors]);
      const names = [...screen.getByRole('group', { name: strings.terminalColors }).querySelectorAll('button')].map(el => el.textContent);
      expect(names).toEqual([strings.terminalMatch, strings.terminalDark, strings.terminalLight]);
      unmount();
    }
    expect([ko.terminalColors, ko.terminalMatch, ko.terminalDark, ko.terminalLight]).toEqual(['터미널 색', '화면 색에 맞춤', '어둡게', '밝게']);
    expect([en.terminalColors, en.terminalMatch, en.terminalDark, en.terminalLight]).toEqual(['Terminal colours', 'Match the theme', 'Dark', 'Light']);
  });

  it('are the old ones in the dark', () => {
    expect(dark).toEqual({
      background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#cdd6f4', cursorAccent: '#1e1e2e', selectionBackground: '#585b7080',
      black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af', blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
      brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af', brightBlue: '#89b4fa',
      brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#ffffff',
    });
  });

  it('can be read in the light, and do not glare next to the page', () => {
    expect(Object.keys(light).sort()).toEqual(Object.keys(dark).sort());
    const { background, cursorAccent, selectionBackground, ...drawn } = light as Record<string, string>;
    expect([cursorAccent, selectionBackground]).toEqual([background, expect.stringMatching(/^#\w{8}$/)]);
    for (const [name, color] of Object.entries(drawn)) {
      expect(contrast(color, background), name).toBeGreaterThanOrEqual(/white/i.test(name) ? 3 : 4.5);
    }
    // Lighter than the panels of Calm, darker than white.
    expect(luminance(background)).toBeGreaterThan(luminance('#e4e3df'));
    expect(luminance(background)).toBeLessThan(0.85);
  });

  it('leave the text of programs that choose their own colours readable', () => {
    const { term } = setupTerminal();
    fireEvent.click(button(ko.settings));
    for (const name of [ko.terminalLight, ko.terminalDark]) {
      pick(ko.terminalColors, name);
      expect(term.options.minimumContrastRatio).toBe(4.5);
    }
  });
});

describe('the page around the view', () => {
  it('has the colours of the style and the theme', () => {
    document.head.innerHTML = '<meta name="theme-color" content="x"><meta name="color-scheme" content="x">';
    const colors = (['calm', 'comic'] as const).flatMap(style => (['light', 'dark'] as const).map(theme => {
      applyPageTheme(theme, style);
      expect(document.documentElement.dataset.style).toBe(style);
      expect(document.documentElement.style.colorScheme).toBe(theme);
      return document.querySelector('meta')!.getAttribute('content');
    }));
    expect(colors).toEqual(['#dcdbd7', '#1e1e2e', '#fff6dc', '#15131a']);
  });

  it('is calm before the script runs', () => {
    const [light, dark] = [...css('page.css').matchAll(/(?:^|\s)html \{[^}]*background: (#\w+)/g)].map(match => match[1]);
    expect([light, dark]).toEqual(['#dcdbd7', '#1e1e2e']);
    expect(readFileSync('share.html', 'utf8')).toContain('name="theme-color" content="#1e1e2e"');
    // The page and the terminal are one piece in the dark.
    expect(WEB_GUEST_THEME.colors.background).toBe(dark);
  });
});

describe('the drawn parts', () => {
  const parts = (container: HTMLElement) => [...container.querySelectorAll('.share-stamp svg, .share-empty-bubble')];

  it('are not shown in the calm style, the words are', () => {
    withStyles();
    const { container, state } = setup();
    state({ phase: 'waiting' });
    expect(parts(container)).toHaveLength(2);
    for (const part of parts(container)) expect(getComputedStyle(part).display).toBe('none');
    const word = container.querySelector('.share-stamp span')!;
    expect(word.textContent).toBe(ko.stamp.waiting);
    for (let el: Element | null = word; el && el !== container; el = el.parentElement) expect(getComputedStyle(el).display).not.toBe('none');
    expect(screen.getByText(ko.waiting)).toBeTruthy();
    expect(screen.getByText(ko.historyEmpty)).toBeTruthy();
  });

  it('are shown in the comic style', () => {
    withStyles();
    savePrefs({ zoom: 'auto', style: 'comic' });
    const { container, state } = setup();
    state({ phase: 'waiting' });
    expect(parts(container)).toHaveLength(2);
    for (const part of parts(container)) expect(getComputedStyle(part).display).not.toBe('none');
  });
});

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
};
const rulesOf = (sheet: string) =>
  [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));

describe('the outlines', () => {
  const COMIC = [css('guest.css'), css('collab.css')];
  /** The colours of the view itself. Later rules win: its four rules come in the order of their weight. */
  const colorsOf = (style: 'calm' | 'comic', theme: 'light' | 'dark', terminal: 'light' | 'dark' = 'dark') => {
    const view = document.createElement('div');
    view.className = 'share-guest';
    Object.assign(view.dataset, { style, theme, terminal });
    const own = new Map<string, string>();
    for (const { selector, body } of rulesOf([...COMIC, CALM].join('\n'))) {
      if (!/^\.share-guest(\[data-(style|theme|terminal)="\w+"\])*$/.test(selector) || !view.matches(selector)) continue;
      for (const [, name, value] of body.matchAll(/--share-([\w-]+): ([^;]+);/g)) own.set(name, value);
    }
    const resolve = (name: string): string => {
      const value = own.get(name)!;
      const other = /^var\(--share-([\w-]+)\)$/.exec(value);
      return other ? resolve(other[1]) : value.replace(/^#(\w)(\w)(\w)$/, '#$1$1$2$2$3$3');
    };
    return resolve;
  };

  it('are the ink in the comic style in the light, and dimmer than it in the dark', () => {
    const light = colorsOf('comic', 'light');
    expect([light('ink'), light('edge'), light('ring')]).toEqual(['#111111', '#111111', '#fff6dc']);
    expect(['yellow', 'pink', 'cyan', 'mint', 'red'].map(light)).toEqual(['#ffd23f', '#ff6b9d', '#3ec6ff', '#5be39b', '#ff5a4f']);

    const dark = colorsOf('comic', 'dark');
    for (const behind of ['paper', 'card'].map(dark)) {
      expect(contrast(dark('edge'), behind)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark('edge'), behind)).toBeLessThanOrEqual(6);
      expect(contrast(dark('ink'), behind)).toBeGreaterThanOrEqual(10);
      expect(contrast(dark('ink'), behind)).toBeLessThanOrEqual(13);
    }
    expect(dark('ring')).toBe(dark('edge'));
    // Where the keyboard is stays bright.
    expect([light('frame'), dark('frame')]).toEqual([light('cyan'), dark('focus')]);
  });

  it('show on the terminal in its own colours where the keyboard is', () => {
    for (const style of ['calm', 'comic'] as const) {
      for (const theme of ['light', 'dark'] as const) {
        for (const [terminal, { background }] of [['dark', WEB_GUEST_THEME.colors], ['light', WEB_GUEST_THEME.lightColors]] as const) {
          expect(contrast(colorsOf(style, theme, terminal)('frame'), background!), `${style} ${theme}, terminal ${terminal}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
    const scrollBars = rulesOf(COMIC[0]).filter(({ selector }) => selector.endsWith('.share-screen')).flatMap(({ selector, body }) => {
      const scheme = /color-scheme: (\w+)/.exec(body);
      return scheme ? [[selector, scheme[1]]] : [];
    });
    expect(scrollBars).toEqual([['.share-screen', 'dark'], ['[data-terminal="light"] .share-screen', 'light']]);
  });

  it('leave the words on the fills of the comic style readable, which are softer in the dark', () => {
    const [light, dark] = [colorsOf('comic', 'light'), colorsOf('comic', 'dark')];
    for (const fill of ['yellow', 'pink', 'cyan', 'mint', 'red']) {
      expect(contrast('#111111', dark(fill)), fill).toBeGreaterThanOrEqual(4.5);
      expect(luminance(dark(fill)), fill).toBeLessThan(luminance(light(fill)));
    }
    expect(contrast('#111111', dark('white'))).toBeGreaterThanOrEqual(4.5);
  });

  it('have one variable, not the one of the text', () => {
    for (const sheet of COMIC) {
      const declarations = rulesOf(sheet).flatMap(({ body }) => body.split(';').map(one => one.trim()));
      expect(declarations.filter(one => /^(border|outline|stroke|box-shadow)/.test(one) && one.includes('--share-ink'))).toEqual([]);
    }
  });

  it('do not reach the calm style', () => {
    for (const theme of ['light', 'dark'] as const) {
      const calm = colorsOf('calm', theme);
      expect(calm('edge')).toBe(calm('ink'));
      expect(calm('cyan')).toBe(calm('accent'));
    }
    expect(['frame', 'fill'].map(colorsOf('calm', 'dark'))).toEqual(['accent', 'line'].map(colorsOf('calm', 'dark')));
    // The other colours of the comic style: no calm rule may use one.
    expect(CALM).not.toMatch(/var\(--share-(edge|ring|white|frame|yellow|pink|mint|red)\b/);
  });
});

describe('calm.css', () => {
  const rules = rulesOf(CALM);

  it('changes nothing of the comic style', () => {
    expect(rules.length).toBeGreaterThan(20);
    for (const { selector } of rules) {
      // Commas inside :is() do not start a new selector.
      for (const one of selector.split(/,(?![^(]*\))/)) expect(one.trim()).toMatch(/^\.share-guest\[data-style="calm"\]/);
    }
  });

  const colorsIn = (theme: 'light' | 'dark') => {
    const { body } = rules.find(rule => rule.selector === `.share-guest[data-style="calm"]${theme === 'dark' ? '[data-theme="dark"]' : ''}`)!;
    return Object.fromEntries([...body.matchAll(/--share-([\w-]+): (#\w{6});/g)].map(([, name, value]) => [name, value]));
  };

  it.each([['light', '#dcdbd7'], ['dark', '#1e1e2e']] as const)('can be read in the %s theme', (theme, page) => {
    const color = colorsIn(theme);
    expect(color.paper).toBe(page);
    // In the dark a pressed button has the colour of the lines.
    for (const [text, behind] of [
      ['ink', 'paper'], ['ink', 'card'], ['ink', theme === 'dark' ? 'line' : 'fill'], ['muted', 'paper'], ['muted', 'card'], ['on-accent', 'accent'],
    ]) expect(contrast(color[text], color[behind]), `${text} on ${behind}`).toBeGreaterThanOrEqual(4.5);
  });

  it('has lines that can be seen in the light theme, and no glare', () => {
    const color = colorsIn('light');
    for (const behind of ['paper', 'card']) {
      for (const [name, least] of [['ink', 10], ['muted', 6], ['line', 3], ['accent', 4.5], ['ok', 4.5], ['warning', 4.5]] as const) {
        expect(contrast(color[name], color[behind]), `${name} on ${behind}`).toBeGreaterThanOrEqual(least);
      }
    }
    for (const [name, value] of Object.entries(color)) expect(luminance(value), name).toBeLessThan(0.92);
    expect(luminance(color.paper)).toBeLessThan(0.73);
    // The frame of the focus is drawn on the terminal.
    expect(contrast(color.frame, WEB_GUEST_THEME.colors.background!)).toBeGreaterThanOrEqual(3);
  });

  it('is as it was in the dark theme', () => {
    expect(colorsIn('dark')).toEqual({
      paper: '#1e1e2e', card: '#181825', ink: '#cdd6f4', muted: '#a6adc8', line: '#313244', accent: '#89b4fa',
      'on-accent': '#1e1e2e', ok: '#a6e3a1', warning: '#f9e2af',
    });
  });

  it('writes in no other colour than those', () => {
    const used = rules.flatMap(({ body }) => [...body.matchAll(/(?:^|[;\s])color: ([^;]+);/g)].map(match => match[1]));
    expect(new Set(used)).toEqual(new Set(['var(--share-ink)', 'var(--share-muted)', 'var(--share-on-accent)', 'inherit']));
  });
});
