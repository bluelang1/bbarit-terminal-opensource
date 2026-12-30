// The controls around the terminal: requests, text size, full screen, colours, keys.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from 'xterm';
import type { HistoryItem, ServerMsg } from '../protocol';
import fixture from '../protocolFixture.json';
import { GuestShareView } from './GuestShareView';
import { arrangeHistory, markWords } from './historyList';
import { guestKey } from './keys';
import { historyWidth, loadPrefs, maxHistory, savePrefs } from './layout';
import { GUEST_STRINGS } from './strings';
import { applyPageTheme, WEB_GUEST_THEME } from './theme';
import type { ShareListener, ShareTransport } from './transport';

const ko = GUEST_STRINGS.ko;
let systemDark = false;
let systemChanged = () => {};
const property = (target: object, name: string, value: unknown) =>
  Object.defineProperty(target, name, { value, configurable: true, writable: true });

beforeEach(() => {
  systemDark = false;
  // jsdom has neither; xterm needs both to open.
  property(window, 'matchMedia', (media: string) => ({
    get matches() { return media.includes('dark') && systemDark; },
    media, addListener() {}, removeListener() {}, removeEventListener() {},
    addEventListener(_type: string, listener: () => void) { if (media.includes('dark')) systemChanged = listener; },
  }));
  property(HTMLCanvasElement.prototype, 'getContext', () => null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  for (const [target, name] of [[navigator, 'clipboard'], [navigator, 'wakeLock'], [document, 'fullscreenEnabled'], [document, 'fullscreenElement']] as const) {
    delete (target as unknown as Record<string, unknown>)[name];
  }
});

const item = (id: string, at: number, text: string, more: Partial<HistoryItem> = {}): HistoryItem =>
  ({ id, at, name: '민수', host: false, text, ...more });
const ITEMS = [
  item('a', 1_000, 'Run the tests'),
  item('b', 2_000, '로그인 테스트 추가해줘', { name: '희성', host: true }),
  item('c', 3_000, 'one\ntwo\nthree\nfour\nfive'),
];

function setup({ width = 1440, height = 900, items = ITEMS, onColorTheme = undefined as ((theme: 'light' | 'dark') => void) | undefined } = {}) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  let listener!: ShareListener;
  const transport = {
    open: (next: ShareListener) => { listener = next; return () => {}; }, submitToken: vi.fn(), reconnect: vi.fn(),
    submitName: vi.fn(), sendRequest: vi.fn(() => 'c1'), sendChat: vi.fn(() => 'c1'), setTyping: vi.fn(),
  } satisfies ShareTransport;
  const view = render(<GuestShareView transport={transport} strings={ko} theme={WEB_GUEST_THEME} onColorTheme={onColorTheme} />);
  const message = (msg: unknown) => act(() => listener.onMessage(msg as Exclude<ServerMsg, { t: 'end' }>));
  const state = (next: Parameters<ShareListener['onState']>[0]) => act(() => listener.onState(next));
  state({ phase: 'live' });
  message(fixture.server.hello);
  message({ t: 'history', items });
  const root = view.container.querySelector<HTMLElement>('.share-guest')!;
  return {
    ...view, message, state, root,
    panel: view.container.querySelector<HTMLElement>('.share-history')!,
    texts: () => [...view.container.querySelectorAll('.share-request-text')].map(el => el.textContent),
    font: () => view.container.querySelector('.share-font-now')!.textContent,
  };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const press = (key: string, init: KeyboardEventInit = {}, target: Element = document.body) => fireEvent.keyDown(target, { key, ...init });
/** jsdom has no PointerEvent with a position. */
const pointerOn = (target: Element, type: string, clientX = 0, buttons = 1) =>
  fireEvent(target, new MouseEvent(type, { clientX, buttons, bubbles: true }));

describe('stored choices', () => {
  it('keeps what it knows and drops the rest', () => {
    const prefs = { zoom: 15, history: true, historyWidth: 400, oldestFirst: true, theme: 'dark', awake: true } as const;
    savePrefs(prefs);
    expect(loadPrefs()).toEqual(prefs);
    localStorage.setItem('bbarit-share-view', '{"historyWidth":10,"oldestFirst":1,"theme":"pink","awake":"on","token":"x"}');
    expect(loadPrefs()).toEqual({ zoom: 'auto' });
  });

  it('gives the requests from 240 px to half of the view', () => {
    expect([undefined, 100, 400, 5_000].map(wanted => historyWidth(wanted, 1440))).toEqual([320, 240, 400, 720]);
    expect(historyWidth(400, 0)).toBe(400); // not measured
    expect(maxHistory(300)).toBe(240);
  });
});

describe('the list of requests', () => {
  it('finds all the words, in the text or the sender, in both orders', () => {
    const ids = (query: string, oldest = false) => arrangeHistory(ITEMS, query, oldest, ko).map(({ id }) => id);
    expect(ids('')).toEqual(['c', 'b', 'a']);
    expect(ids(' ', true)).toEqual(['a', 'b', 'c']);
    expect(ids('TESTS run')).toEqual(['a']);
    expect(ids('희성 테스트')).toEqual(['b']);
    expect(ids('테스트'.normalize('NFD'))).toEqual(['b']);
    expect(ids('nothing')).toEqual([]);
  });

  it('marks the words, whatever is in them', () => {
    expect(markWords('Run (a+) run', 'run (a+)')).toEqual(['', 'Run', ' ', '(a+)', ' ', 'run', '']);
    expect(markWords('text', '')).toEqual(['text']);
  });

  it('filters, says when nothing matches, and starts over', () => {
    const { texts, container } = setup();
    const field = screen.getByRole('searchbox', { name: ko.search });
    // Announced only as the changed text of an element that was there before.
    const found = container.querySelector('.share-found[aria-live="polite"]')!;
    expect(found.textContent).toBe('');
    fireEvent.change(field, { target: { value: 'tests' } });
    expect(texts()).toEqual(['Run the tests']);
    expect(container.querySelector('mark')?.textContent).toBe('tests');
    expect(found.textContent).toBe('3개 중 1개');
    fireEvent.change(field, { target: { value: 'zzz' } });
    expect(screen.getByText(ko.noMatch)).toBe(found);
    fireEvent.click(button(ko.clearSearch));
    expect(texts()).toHaveLength(3);
    expect([found.textContent, found.isConnected]).toEqual(['', true]);
  });

  it('turns the order round and remembers it', async () => {
    const { texts } = setup();
    expect(texts()[0]).toMatch(/^one/);
    fireEvent.click(button(new RegExp(ko.newestFirst)));
    expect(texts()[0]).toBe('Run the tests');
    await waitFor(() => expect(loadPrefs().oldestFirst).toBe(true));
  });

  it('opens a long request with a click; a short one has nothing to open', () => {
    const { container } = setup();
    const [long, short] = container.querySelectorAll<HTMLElement>('.share-request');
    expect([long.dataset.long, short.dataset.long]).toEqual(['true', undefined]);
    expect(screen.getAllByRole('button', { name: ko.showMore })).toHaveLength(1);
    fireEvent.click(long.querySelector('.share-request-text')!);
    expect(long.dataset.open).toBe('true');
    fireEvent.click(button(ko.showLess));
    expect(long.dataset.open).toBeUndefined();
    fireEvent.click(short);
    expect(short.dataset.open).toBeUndefined();
  });

  it('copies a request, and says so', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    property(navigator, 'clipboard', { writeText });
    setup();
    fireEvent.click(screen.getAllByRole('button', { name: ko.copy })[2]);
    await waitFor(() => expect(button(ko.copied)).toBeTruthy());
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Run the tests');
  });

  it('selects the text where the browser has no clipboard', async () => {
    setup();
    fireEvent.click(screen.getAllByRole('button', { name: ko.copy })[2]);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ko.copyFailed));
    expect(window.getSelection()?.toString()).toBe('Run the tests');
  });

  it('marks only what comes while the page is open', () => {
    const { container, message } = setup();
    const marked = () => [...container.querySelectorAll('[data-new] .share-request-text')].map(el => el.textContent);
    expect(marked()).toEqual([]);
    message({ t: 'history', items: ITEMS }); // the same again, after a reconnect
    expect(marked()).toEqual([]);
    message({ t: 'history', items: [...ITEMS, item('d', 4_000, 'new one')] });
    expect(marked()).toEqual(['new one']);
  });

  it('takes the mark away again, also when the same list comes once more meanwhile', () => {
    vi.useFakeTimers();
    try {
      const { container, message } = setup();
      const marked = () => container.querySelectorAll('[data-new]').length;
      const items = [...ITEMS, item('d', 4_000, 'new one')];
      message({ t: 'history', items });
      act(() => { vi.advanceTimersByTime(1_000); });
      message({ t: 'history', items: [...items] });
      expect(marked()).toBe(1);
      act(() => { vi.advanceTimersByTime(500); });
      expect(marked()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says what will be here while there is nothing', () => {
    setup({ items: [] });
    expect([screen.getByText(ko.historyEmpty), screen.getByText(ko.historyEmptyHint)]).toHaveLength(2);
    expect(screen.queryByRole('searchbox')).toBeNull();
  });
});

describe('the panel', () => {
  it('opens and closes at its edge, in the bar and with h', async () => {
    const { panel } = setup();
    fireEvent.click(button(ko.history));
    expect(panel.hidden).toBe(true);
    await waitFor(() => expect(loadPrefs().history).toBe(false));
    fireEvent.click(button(ko.history));
    expect(panel.hidden).toBe(false);
    fireEvent.click(button(/^요청 이력 3$/));
    expect(panel.hidden).toBe(true);
    press('ㅗ');
    expect(panel.hidden).toBe(false);
    screen.getByRole('searchbox').focus();
    press('h', {}, document.activeElement!); // typed, not meant for the panel
    expect(panel.hidden).toBe(false);
  });

  it('is sized by dragging its edge or with the arrow keys, and remembers it', async () => {
    const { root } = setup();
    const edge = screen.getByRole('separator', { name: ko.resizeHistory });
    const width = () => root.style.getPropertyValue('--share-side');
    const pointer = (type: string, clientX = 0) => pointerOn(edge, type, clientX);
    expect(width()).toBe('320px');
    pointer('pointerdown', 1_100);
    pointer('pointermove', 1_000);
    expect(width()).toBe('420px');
    pointer('pointermove', 10);
    expect(width()).toBe('720px');
    pointer('pointerup');
    pointer('pointermove', 1_300);
    expect(width()).toBe('720px');
    press('Home', {}, edge);
    expect([width(), edge.getAttribute('aria-valuenow')]).toEqual(['240px', '240']);
    press('ArrowLeft', {}, edge);
    expect(width()).toBe('264px');
    await waitFor(() => expect(loadPrefs().historyWidth).toBe(264));
    fireEvent.doubleClick(edge);
    expect(width()).toBe('320px');
  });

  it('stops a drag that ends without a word', () => {
    const { root } = setup();
    const edge = () => screen.getByRole('separator', { name: ko.resizeHistory });
    const width = () => root.style.getPropertyValue('--share-side');
    pointerOn(edge(), 'pointerdown', 1_100);
    press('h'); // closed under the pointer
    expect(width()).toBe('0px');
    press('h');
    pointerOn(edge(), 'pointermove', 1_000);
    expect(width()).toBe('320px');

    pointerOn(edge(), 'pointerdown', 1_100);
    pointerOn(edge(), 'pointercancel');
    pointerOn(edge(), 'pointermove', 1_000);
    expect(width()).toBe('320px');

    pointerOn(edge(), 'pointerdown', 1_100);
    pointerOn(edge(), 'pointermove', 1_000, 0); // no button is down
    pointerOn(edge(), 'pointermove', 1_000);
    expect(width()).toBe('320px');
  });

  it('gives the focus to its button when it is closed with h from its edge', () => {
    const { panel } = setup();
    const edge = screen.getByRole('separator', { name: ko.resizeHistory });
    edge.focus();
    press('h', {}, edge);
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(button(/^요청 이력 3$/));
  });

  it('has an edge that keeps its name, only aria-expanded says whether they are open', () => {
    const { container, panel } = setup();
    const edge = container.querySelector('.share-edge')!;
    const says = () => [edge.getAttribute('aria-label'), edge.getAttribute('aria-expanded'), panel.hidden];
    expect(says()).toEqual([ko.history, 'true', false]);
    fireEvent.click(edge);
    expect(says()).toEqual([ko.history, 'false', true]);
  });

  it('takes the menu along when the bar goes, on a phone on its side', () => {
    const { panel, container } = setup({ width: 844, height: 390 });
    const menu = () => container.querySelector('.share-menu');
    press('?');
    expect([panel.hidden, !!menu()]).toEqual([false, true]);
    press('?', { repeat: true }, document.activeElement!); // held down
    expect(menu()).toBeTruthy();
    press('h', {}, document.activeElement!);
    expect([panel.hidden, menu()]).toEqual([true, null]);
    expect(document.activeElement).toBe(button(ko.more));
    press('h');
    expect([panel.hidden, menu()]).toEqual([false, null]);
  });

  it('leaves Escape to the input method while a word is composed', () => {
    const { panel } = setup({ width: 390, height: 844 });
    fireEvent.click(button(/^요청 이력 3$/));
    const field = screen.getByRole<HTMLInputElement>('searchbox');
    fireEvent.change(field, { target: { value: '테스' } });
    press('Escape', { isComposing: true }, field);
    press('Escape', { keyCode: 229 }, field); // Safari
    expect([field.value, panel.hidden]).toEqual(['테스', false]);
    press('Escape', {}, field);
    expect(field.value).toBe('');
  });

  it('covers half or all of a phone', () => {
    const { panel } = setup({ width: 390, height: 844 });
    fireEvent.click(button(/^요청 이력 3$/));
    fireEvent.click(button(ko.sheetFull));
    expect(panel.dataset.full).toBe('true');
    fireEvent.click(button(ko.sheetHalf));
    expect(panel.dataset.full).toBeUndefined();
    // Escape empties the search first.
    const field = screen.getByRole('searchbox');
    fireEvent.change(field, { target: { value: 'tests' } });
    press('Escape', {}, field);
    expect([(field as HTMLInputElement).value, panel.hidden]).toEqual(['', false]);
    press('Escape', {}, field);
    expect(panel.hidden).toBe(true);
  });
});

describe('text selected in the terminal', () => {
  async function select() {
    const open = vi.spyOn(Terminal.prototype, 'open');
    const view = setup();
    const term = open.mock.contexts[0] as Terminal;
    view.message({ ...fixture.server.snapshot, decset: [], data: 'hello world' });
    await waitFor(() => expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('hello world'));
    act(() => term.select(0, 0, 5));
    return view;
  }

  it('is copied with its button', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    property(navigator, 'clipboard', { writeText });
    await select();
    fireEvent.click(button(ko.copySelection));
    await waitFor(() => expect(button(ko.copied)).toBeTruthy());
    expect(writeText).toHaveBeenCalledExactlyOnceWith('hello');
  });

  it('can be copied with the keys when the browser refuses the button', async () => {
    property(navigator, 'clipboard', { writeText: () => Promise.reject(new Error('not allowed')) });
    const { container } = await select();
    button(ko.copySelection).focus();
    fireEvent.click(button(ko.copySelection));
    await waitFor(() => expect(button(ko.copySelectionFailed)).toBeTruthy());
    expect(document.activeElement).toBe(container.querySelector('.xterm-helper-textarea'));
    // What the browser does for Ctrl + C.
    const setData = vi.fn();
    fireEvent(document.activeElement!, Object.assign(new Event('copy', { bubbles: true, cancelable: true }), { clipboardData: { setData } }));
    expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', 'hello');
  });
});

describe('text size', () => {
  it('offers sizes in px, the automatic one and the whole terminal', async () => {
    const { font } = setup();
    fireEvent.click(button(/^글자 \d+ 자동$/));
    expect(button(new RegExp(`^${ko.fontAuto}`)).getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(button(new RegExp(`^${ko.fontAuto}`)));
    fireEvent.click(button(`${ko.fontLarge} 18 px`));
    expect(font()).toBe('글자 18 직접');
    fireEvent.click(button(/^글자 18/));
    fireEvent.click(button(new RegExp(`^${ko.fontWhole}`)));
    expect(font()).toMatch(/전체$/);
    await waitFor(() => expect(loadPrefs().zoom).toBe('whole'));
  });

  it('changes with + - and 0, also after a click on the terminal, and leaves the zoom of the browser alone', () => {
    const { font, container } = setup();
    press('0');
    const xterm = container.querySelector('.xterm-helper-textarea')!;
    fireEvent.click(button(/^글자 \d/));
    fireEvent.click(button(`${ko.fontNormal} 14 px`));
    press('+', { shiftKey: true });
    press('=', {}, xterm);
    expect(font()).toBe('글자 16 직접');
    press('-');
    expect(font()).toBe('글자 15 직접');
    expect(press('-', { ctrlKey: true })).toBe(true); // not prevented
    expect(press('+', { metaKey: true })).toBe(true);
    expect(font()).toBe('글자 15 직접');
    press('0');
    expect(font()).toMatch(/자동$/);
  });

  it('closes its menu with Escape and with a click elsewhere', () => {
    const { container } = setup();
    const menu = () => container.querySelector('.share-menu');
    fireEvent.click(button(/^글자 \d/));
    press('Escape', {}, document.activeElement!);
    expect([menu(), document.activeElement]).toEqual([null, button(/^글자 \d/)]);
    fireEvent.click(button(/^글자 \d/));
    fireEvent.pointerDown(menu()!);
    expect(menu()).toBeTruthy();
    fireEvent.pointerDown(container.querySelector('.share-screen')!);
    expect(menu()).toBeNull();
  });
});

describe('guestKey', () => {
  it('is only for keys pressed in this view, outside of fields', () => {
    document.body.innerHTML = '<div id="view"><button></button><input><textarea readonly></textarea></div><p tabindex="0"></p><textarea></textarea>';
    const root = document.querySelector<HTMLElement>('#view')!;
    const pressed = (selector: string, key = 'h') => {
      let got: ReturnType<typeof guestKey> = null;
      const target = document.querySelector(selector)!;
      target.addEventListener('keydown', event => { got = guestKey(event as KeyboardEvent, root); }, { once: true });
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      return got;
    };
    expect(['#view button', '#view textarea', 'body'].map(at => pressed(at))).toEqual(['history', 'history', 'history']);
    expect(['#view input', 'p', 'body > textarea'].map(at => pressed(at))).toEqual([null, null, null]);
    expect(['H', '?', 'f', 'x', 'constructor'].map(key => pressed('body', key))).toEqual(['history', 'settings', 'fullscreen', null, null]);
    document.body.innerHTML = '';
  });

  it('leaves the letters alone with Alt, and while a word is composed', () => {
    const { panel, container } = setup();
    for (const init of [{ altKey: true }, { isComposing: true }]) {
      for (const key of ['h', 'ㅗ', '?']) expect(press(key, init)).toBe(true); // not prevented
    }
    expect([panel.hidden, container.querySelector('.share-menu')]).toEqual([false, null]);
  });

  it('does nothing while a token is asked for', () => {
    const { state, panel } = setup();
    state({ phase: 'token' });
    press('h');
    expect(panel.hidden).toBe(false);
  });
});

describe('full screen', () => {
  it('has no button where the browser cannot do it', () => {
    setup();
    expect(screen.queryByRole('button', { name: ko.fullscreen })).toBeNull();
  });

  it('stays as it is when the browser refuses', async () => {
    const refused = Promise.reject(new TypeError('not allowed'));
    const handled = vi.spyOn(refused, 'catch');
    property(HTMLElement.prototype, 'requestFullscreen', () => refused);
    property(document, 'fullscreenEnabled', true);
    try {
      setup();
      await act(async () => { fireEvent.click(button(ko.fullscreen)); });
      expect(handled).toHaveBeenCalledOnce(); // not an error of the page
      expect(button(ko.fullscreen)).toBeTruthy();
      expect(screen.queryByRole('button', { name: ko.fullscreenOff })).toBeNull();
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).requestFullscreen;
    }
  });

  it('puts the view on the whole screen and back', () => {
    const request = vi.fn(() => Promise.resolve());
    const exit = vi.fn(() => Promise.resolve());
    property(HTMLElement.prototype, 'requestFullscreen', request);
    property(document, 'exitFullscreen', exit);
    property(document, 'fullscreenEnabled', true);
    try {
      const { root } = setup();
      fireEvent.click(button(ko.fullscreen));
      expect(request.mock.contexts).toEqual([root]);
      property(document, 'fullscreenElement', root);
      fireEvent(document, new Event('fullscreenchange'));
      fireEvent.click(button(ko.fullscreenOff));
      expect(exit).toHaveBeenCalledOnce();
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).requestFullscreen;
      delete (document as unknown as Record<string, unknown>).exitFullscreen;
    }
  });
});

describe('settings', () => {
  it.each([['a large screen', 1440, 900], ['a phone', 390, 844], ['a phone on its side', 844, 390]])('gives the focus to its button when ? closes it, on %s', (_, width, height) => {
    const { container } = setup({ width, height });
    const menu = () => container.querySelector('.share-menu');
    press('?');
    expect(menu()!.contains(document.activeElement)).toBe(true);
    press('?', {}, document.activeElement!);
    expect([menu(), document.activeElement]).toEqual([null, button(ko.settings)]);
  });

  it('takes the place of the text size menu with ?, and the focus with it', () => {
    const { container } = setup();
    fireEvent.click(button(/^글자 \d/));
    press('?', {}, document.activeElement!);
    const menu = screen.getByRole('group', { name: ko.settings });
    expect(container.querySelectorAll('.share-menu')).toHaveLength(1);
    expect(menu.contains(document.activeElement)).toBe(true);
    press('?', {}, document.activeElement!);
    expect(document.activeElement).toBe(button(ko.settings));
  });

  it('follows the colours of the system until the guest chooses', async () => {
    const onColorTheme = vi.fn();
    const { root } = setup({ onColorTheme });
    expect(root.dataset.theme).toBe('light');
    systemDark = true;
    act(() => systemChanged());
    expect(root.dataset.theme).toBe('dark');
    press('?');
    fireEvent.click(within(screen.getByRole('group', { name: ko.theme })).getByRole('button', { name: ko.themeLight }));
    expect(root.dataset.theme).toBe('light');
    expect(onColorTheme.mock.calls.map(([theme]) => theme)).toEqual(['light', 'dark', 'light']);
    await waitFor(() => expect(loadPrefs().theme).toBe('light'));
    press('?', {}, document.activeElement!);
    expect(screen.queryByText(ko.keys)).toBeNull();
  });

  it('tells the browser about them', () => {
    document.head.innerHTML = '<meta name="theme-color" content="x"><meta name="color-scheme" content="x">';
    applyPageTheme('dark', 'comic');
    expect([...document.querySelectorAll('meta')].map(el => el.getAttribute('content'))).toEqual(['#15131a', 'dark']);
    expect(document.documentElement.style.colorScheme).toBe('dark');
    applyPageTheme('light', 'comic');
    expect(document.querySelector('meta')?.getAttribute('content')).toBe('#fff6dc');
    document.head.innerHTML = '';
  });

  it('keeps the screen on only while it is asked to, where the browser can', async () => {
    const release = vi.fn(() => Promise.resolve());
    const request = vi.fn(() => Promise.resolve({ release }));
    const first = setup();
    fireEvent.click(button(ko.settings));
    expect(screen.queryByText(ko.awake)).toBeNull();
    first.unmount();
    property(navigator, 'wakeLock', { request });
    setup();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(button(ko.settings));
    await act(async () => { fireEvent.click(button(new RegExp(ko.awake))); });
    expect(request).toHaveBeenCalledOnce();
    fireEvent.click(button(new RegExp(ko.awake)));
    expect(release).toHaveBeenCalledOnce();
  });

  it('asks for the screen again when the page is back in view', async () => {
    const request = vi.fn(() => Promise.resolve({ release: () => Promise.resolve() }));
    property(navigator, 'wakeLock', { request });
    savePrefs({ zoom: 'auto', awake: true });
    const { unmount } = setup();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    const turn = async (to: DocumentVisibilityState) => {
      visibility.mockReturnValue(to);
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    };
    expect(request).toHaveBeenCalledTimes(1);
    await turn('hidden');
    expect(request).toHaveBeenCalledTimes(1);
    await turn('visible');
    expect(request).toHaveBeenCalledTimes(2);
    unmount();
    await turn('visible');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('stores choices only, never the token', async () => {
    const { state } = setup();
    state({ phase: 'token' });
    fireEvent.change(screen.getByLabelText(ko.tokenLabel), { target: { value: 'tok-of-t1' } });
    fireEvent.click(button(ko.tokenSubmit));
    await waitFor(() => expect(localStorage.length).toBe(1));
    expect(JSON.stringify({ ...localStorage })).not.toContain('tok-of');
  });
});
