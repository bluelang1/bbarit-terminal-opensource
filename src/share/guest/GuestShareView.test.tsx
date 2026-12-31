import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from 'xterm';
import type { ServerMsg } from '../protocol';
import fixture from '../protocolFixture.json';
import { GuestShareView } from './GuestShareView';
import { createGuestTerminal, type GuestTerminalOptions } from './guestTerminal';
import { historyTime } from './historyList';
import { layoutFor, loadPrefs } from './layout';
import { GUEST_STRINGS, guestLanguage } from './strings';
import { WEB_GUEST_THEME } from './theme';
import type { TokenStore } from './token';
import type { ShareListener, ShareTransport } from './transport';
import { createWsTransport } from './wsTransport';

// jsdom has neither; xterm needs both to open.
(window as unknown as { matchMedia: unknown }).matchMedia = (media: string) => ({
  matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
});
(HTMLCanvasElement.prototype as unknown as { getContext: unknown }).getContext = () => null;

const ko = GUEST_STRINGS.ko;
const { hello, snapshot, history } = fixture.server;
type Msg = Exclude<ServerMsg, { t: 'end' }>;
/** `points` are the fingers that are down after it, on the whole page; the last one is the one that came down. */
function touchEvent(type: string, points: [number, number][]): Event {
  const touches = points.map(([clientX, clientY], identifier) => ({ clientX, clientY, identifier }));
  return Object.defineProperties(new Event(type, { bubbles: true, cancelable: true }), {
    touches: { value: touches }, changedTouches: { value: type === 'touchstart' ? touches.slice(-1) : [] },
  });
}
/** The keys that move the guest's view. */
const VIEW_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Escape'];

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe('layoutFor', () => {
  it.each([
    [390, 844, 'tall'], [820, 1180, 'tall'], [899, 500, 'tall'],
    [844, 390, 'short'], [390, 480, 'short'], [1440, 499, 'short'],
    [900, 500, 'wide'], [1920, 1080, 'wide'], [0, 0, 'wide'],
  ] as const)('%i x %i: %s', (width, height, layout) => {
    expect(layoutFor({ width, height })).toBe(layout);
  });

  it('ignores stored choices it does not know', () => {
    for (const stored of ['{', 'null', '{"zoom":900,"history":"yes"}', '{"zoom":"huge"}']) {
      localStorage.setItem('bbarit-share-view', stored);
      expect(loadPrefs()).toEqual({ zoom: 'auto', history: undefined });
    }
  });
});

function setup(strings = ko) {
  let listener!: ShareListener;
  const close = vi.fn();
  const transport = {
    open: vi.fn((next: ShareListener) => { listener = next; return close; }),
    submitToken: vi.fn(),
    reconnect: vi.fn(),
    submitName: vi.fn(),
    sendRequest: vi.fn(() => 'c1'),
    sendChat: vi.fn(() => 'c1'),
    setTyping: vi.fn(),
  } satisfies ShareTransport;
  const view = render(<GuestShareView transport={transport} strings={strings} theme={WEB_GUEST_THEME} />);
  return {
    ...view, transport, close,
    state: (next: Parameters<ShareListener['onState']>[0]) => act(() => listener.onState(next)),
    message: (msg: unknown) => act(() => listener.onMessage(msg as Msg)),
    rows: () => view.container.querySelector('.xterm-rows')?.textContent ?? '',
    rowCount: () => view.container.querySelectorAll('.xterm-rows > div').length,
  };
}

describe('GuestShareView', () => {
  it('shows the host, the tab, the screen and what follows', async () => {
    const { state, message, rows, rowCount, container } = setup();
    state({ phase: 'live' });
    message(hello);
    message({ ...snapshot, data: 'first screen\r\n' });
    message({ t: 'out', data: 'and more' });
    await waitFor(() => expect(rows()).toMatch(/first screen.*and more/));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Claude · 희성');
    expect(rowCount()).toBe(40);
    expect(screen.getByText('보기 전용')).toBeTruthy();
    expect(screen.queryByRole('button', { name: ko.live })).toBeNull();
    expect(container.querySelector('.share-notice')?.textContent).toBe('');
    expect(container.querySelector('input')).toBeNull();
  });

  it('replaces the screen with a fresh snapshot and follows the size of the host', async () => {
    const { message, rows, rowCount } = setup();
    message({ ...snapshot, data: 'old screen' });
    message({ t: 'out', data: '\u001b[31' }); // cut off in the middle of a sequence
    message({ ...snapshot, cols: 100, rows: 20, decset: [], data: 'new screen' });
    await waitFor(() => expect(rows()).toContain('new screen'));
    expect(rows()).not.toContain('old screen');
    expect(rowCount()).toBe(20);
    message({ t: 'size', cols: 90, rows: 25 });
    await waitFor(() => expect(rowCount()).toBe(25));
    await waitFor(() => expect(rows()).toContain('new screen'));
  });

  it('shows the agent status, and nothing when it is unknown or the connection is gone', () => {
    const { message, state, container } = setup();
    state({ phase: 'live' });
    const shown = () => container.querySelector('.share-status')?.textContent || null;
    for (const [name, label] of [['working', '작업 중'], ['blocked', '승인 대기 중'], ['done', '완료'], ['idle', '대기 중']]) {
      message({ t: 'status', status: { state: name } });
      expect(shown()).toBe(label);
    }
    message({ t: 'status', status: null });
    expect(shown()).toBeNull();
    message({ t: 'status', status: { state: 'working' } });
    state({ phase: 'reconnecting' });
    expect(shown()).toBeNull();
  });

  it('lists the requests newest first, with who sent them', () => {
    const { message, container } = setup();
    message({
      ...history,
      items: [
        { id: 'a', at: 1_000, name: '희성', host: true, text: 'one' },
        { id: 'b', at: 3_000, name: '희성', host: true, automatic: true, text: 'three', truncated: true },
        { id: 'c', at: 2_000, name: '민수', host: false, text: 'two' },
      ],
    });
    const items = [...container.querySelectorAll('.share-request')];
    expect(items.map(el => el.querySelector('.share-request-text')?.textContent)).toEqual(['three', 'two', 'one']);
    expect(items.map(el => el.querySelector('.share-request-sender')?.textContent)).toEqual(['자동', '민수', '희성 (주인)']);
    expect(items.map(el => !!el.querySelector('.share-request-cut'))).toEqual([true, false, false]);
  });

  it('shows markup in names and requests as plain text', () => {
    const { message, container } = setup();
    const html = '<img src=x onerror="alert(1)">';
    message({ ...hello, host: html, tab: '<b>t</b>' });
    message({ t: 'history', items: [{ id: 'a', at: 1, name: html, host: false, text: html }] });
    expect(container.querySelector('img, b')).toBeNull();
    expect(container.querySelector('.share-request-text')?.textContent).toBe(html);
    expect(container.querySelector('h1')?.textContent).toContain(html);
  });

  it.each(['ended', 'replaced', 'closing', 'slow', 'busy'] as const)('says why it stopped: %s', reason => {
    const { state, transport } = setup();
    state({ phase: 'ended', reason });
    expect(screen.getByText(ko.end[reason])).toBeTruthy();
    const button = screen.queryByRole('button', { name: ko.reconnect });
    expect(!!button).toBe(reason !== 'ended' && reason !== 'closing');
    if (button) {
      fireEvent.click(button);
      expect(transport.reconnect).toHaveBeenCalledOnce();
    }
  });

  it.each(['refused', 'revoked'] as const)('%s: clears the screen and asks for a token', async reason => {
    const { message, state, rows, container } = setup();
    message(hello);
    message({ ...snapshot, data: 'secret screen' });
    message(history);
    await waitFor(() => expect(rows()).toContain('secret screen'));
    state({ phase: 'token', reason });
    expect(screen.getByRole('alert').textContent).toBe(ko.end[reason]);
    await waitFor(() => expect(rows()).not.toContain('secret screen'));
    expect(container.querySelector('.share-request')).toBeNull();
    expect(container.textContent).not.toContain('희성');
  });

  /** What xterm does once 50 MB of output is waiting. */
  const fallBehind = () => vi.spyOn(Terminal.prototype, 'write').mockImplementation(() => {
    throw new Error('write data discarded, use flow control to avoid losing data');
  });

  it.each([
    ['out', { t: 'out', data: 'lost' }],
    ['size', { t: 'size', cols: 90, rows: 25 }],
    ['snapshot', { ...snapshot, data: 'lost' }],
  ])('starts over with a fresh screen when %s no longer fits the queue', async (_name, msg) => {
    const { message, state, transport, rows, container } = setup();
    state({ phase: 'live' });
    message({ ...snapshot, data: 'garbled screen' });
    await waitFor(() => expect(rows()).toContain('garbled screen'));
    const write = fallBehind();
    message(msg);
    expect(transport.reconnect).toHaveBeenCalledOnce();
    expect(rows()).not.toContain('garbled screen');
    expect(container.querySelectorAll('.xterm')).toHaveLength(1);
    write.mockRestore();
    message({ ...snapshot, data: 'new screen' });
    await waitFor(() => expect(rows()).toContain('new screen'));
    expect(transport.reconnect).toHaveBeenCalledOnce();
  });

  it.each(['refused', 'revoked'] as const)('%s: removes everything at once even when xterm takes no more output', async reason => {
    const { message, state, rows, container } = setup();
    message(hello);
    message(history);
    message({ ...snapshot, data: 'secret screen' });
    await waitFor(() => expect(rows()).toContain('secret screen'));
    fallBehind();
    state({ phase: 'token', reason });
    expect(container.textContent).not.toContain('secret screen');
    expect(container.textContent).not.toContain('희성');
    expect(container.querySelector('.share-request')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(ko.end[reason]);
  });

  it('says that the terminal of the host is not running', () => {
    const { state } = setup();
    state({ phase: 'waiting' });
    expect(screen.getByText(ko.waiting)).toBeTruthy();
  });

  it('keeps the announced elements and changes only their text', () => {
    const { state, message, container } = setup();
    const regions = [...container.querySelectorAll('[role="status"]')];
    expect(regions).toHaveLength(3); // the third: that the host is needed
    state({ phase: 'live' });
    message({ t: 'status', status: { state: 'blocked' } });
    expect(regions[2].textContent).toBe(ko.hostNeeded);
    state({ phase: 'reconnecting' });
    state({ phase: 'ended', reason: 'slow' });
    expect([...container.querySelectorAll('[role="status"]')]).toEqual(regions);
    expect(regions.map(el => el.textContent)).toEqual(['', ko.end.slow, '']);
    expect(regions.every(el => el.isConnected)).toBe(true);
  });

  it('takes a pasted link in the token field, and refuses what is not a token', () => {
    const { state, transport } = setup();
    state({ phase: 'token' });
    const field = screen.getByLabelText(ko.tokenLabel);
    const submit = screen.getByRole('button', { name: ko.tokenSubmit });
    fireEvent.change(field, { target: { value: 'hello there' } });
    fireEvent.click(submit);
    expect(transport.submitToken).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(ko.tokenInvalid);
    fireEvent.change(field, { target: { value: 'https://x.example/share/7f3a#token=tok-of-t1' } });
    fireEvent.click(submit);
    expect(transport.submitToken).toHaveBeenCalledExactlyOnceWith('tok-of-t1');
  });

  describe('the name for an invitation of several people', () => {
    const type = (value: string) => fireEvent.change(screen.getByLabelText(ko.nameLabel), { target: { value } });
    const submit = () => fireEvent.click(screen.getByRole('button', { name: ko.nameSubmit }));

    it('is cleaned like the names of invites, and refused when it is empty or too long', () => {
      const { state, transport } = setup();
      state({ phase: 'name' });
      expect(screen.queryByRole('alert')).toBeNull();
      type(' \u200e ');
      submit();
      expect(screen.getByRole('alert').textContent).toBe(ko.nameEmpty);
      type('가'.repeat(61));
      submit();
      expect(screen.getByRole('alert').textContent).toBe(ko.nameTooLong(60));
      expect(transport.submitName).not.toHaveBeenCalled();
      type(`  ${'민수'.normalize('NFD')}\u202e  2 `);
      submit();
      expect(transport.submitName).toHaveBeenCalledExactlyOnceWith('민수 2');
    });

    it('offers the refused name again and says that it was refused', () => {
      const { state, message, container } = setup();
      message(hello);
      state({ phase: 'name', refused: '희성' });
      expect(screen.getByRole('alert').textContent).toBe(ko.nameRefused);
      expect((screen.getByLabelText(ko.nameLabel) as HTMLInputElement).value).toBe('희성');
      expect(container.querySelector('h1')?.textContent).toBe(ko.loadingTitle);
    });

    it('does not go while a word is composed', () => {
      const { state } = setup();
      state({ phase: 'name' });
      const field = screen.getByLabelText(ko.nameLabel);
      // Not prevented = the browser sends the form.
      expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true);
      expect(fireEvent.keyDown(field, { key: 'Enter', isComposing: true })).toBe(false);
      expect(fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })).toBe(false);
    });
  });

  describe('by the size of the view', () => {
    const sized = (width: number, height: number) => {
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
      const view = setup();
      view.state({ phase: 'live' });
      view.message(hello);
      view.message(history);
      const root = view.container.querySelector<HTMLElement>('.share-guest')!;
      return { ...view, root, panel: view.container.querySelector<HTMLElement>('.share-history')! };
    };
    const toggle = () => screen.getByRole('button', { name: new RegExp(`^${ko.history} \\d+$`) });

    it('keeps the requests beside the terminal on a large screen, and remembers when they are closed', async () => {
      const { root, panel, unmount } = sized(1440, 900);
      expect([root.dataset.layout, panel.hidden]).toEqual(['wide', false]);
      fireEvent.click(screen.getByRole('button', { name: ko.close }));
      expect(panel.hidden).toBe(true);
      expect(document.activeElement).toBe(toggle());
      await waitFor(() => expect(loadPrefs().history).toBe(false));
      unmount();
      expect(sized(1440, 900).panel.hidden).toBe(true);
    });

    it('opens them in a sheet on a phone, which Escape closes', () => {
      const { root, panel } = sized(390, 844);
      expect([root.dataset.layout, panel.hidden]).toEqual(['tall', true]);
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(toggle());
      expect(panel.hidden).toBe(false);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(panel.hidden).toBe(true);
    });

    it('leaves the whole height to the terminal on a phone on its side', () => {
      const { root, panel, container } = sized(844, 390);
      const tools = container.querySelector<HTMLElement>('.share-tools')!;
      expect([root.dataset.layout, panel.hidden, tools.hidden]).toEqual(['short', true, true]);
      fireEvent.click(screen.getByRole('button', { name: ko.more }));
      expect([panel.hidden, tools.hidden]).toEqual([false, false]);
      // The small header leaves these out.
      expect(panel.querySelector('.share-about')?.textContent).toBe('Claude · 희성 · 보기 전용');
    });

    it('shrinks what floats over the terminal, also while the agent waits for approval', () => {
      vi.useFakeTimers();
      try {
        const { message, container } = sized(844, 390);
        const compact = () => container.querySelector<HTMLElement>('.share-header')!.dataset.compact === 'true';
        const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
        expect(compact()).toBe(false);
        wait(4_000);
        expect(compact()).toBe(true);
        message({ t: 'status', status: { state: 'blocked' } });
        expect(compact()).toBe(false);
        wait(4_000);
        expect(compact()).toBe(true);
        expect(container.querySelector('.share-status')?.textContent).toBe('승인 대기 중');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('goes back to the automatic font, and remembers that too', async () => {
    setup();
    const now = screen.getByRole('button', { name: '글자 14 자동' });
    fireEvent.click(screen.getByRole('button', { name: ko.larger }));
    expect(now.textContent).toBe('글자 15 직접');
    await waitFor(() => expect(loadPrefs().zoom).toBe(15));
    fireEvent.click(now);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${ko.fontAuto}`) }));
    expect(now.textContent).toBe('글자 14 자동');
    // The menu is done; the focus is back where it was opened.
    expect([screen.queryByText(ko.fontWhole), document.activeElement]).toEqual([null, now]);
    await waitFor(() => expect(loadPrefs().zoom).toBe('auto'));
  });

  it('remembers the font of a pinch, but takes no thumb on the bar for one', async () => {
    const { container } = setup();
    const area = container.querySelector('.share-screen')!;
    const touch = (type: string, ...points: [number, number][]) => act(() => { area.dispatchEvent(touchEvent(type, points)); });
    // Longer than it takes to save.
    const saved = async () => {
      await act(() => new Promise<void>(resolve => { setTimeout(resolve, 350); }));
      return loadPrefs().zoom;
    };
    touch('touchstart', [60, 800], [100, 300]); // the thumb was there first: only the last one came down here
    touch('touchmove', [60, 800], [100, 100]);
    touch('touchend', [60, 800]);
    expect(await saved()).toBe('auto');
    touch('touchstart', [100, 200]);
    touch('touchstart', [100, 200], [200, 200]);
    touch('touchmove', [100, 200], [250, 200]);
    touch('touchend');
    expect(await saved()).toBe(21);
  });

  it('changes the font with the buttons, and remembers it', async () => {
    const { container, unmount } = setup();
    const shown = () => container.querySelector('.share-font-now')?.textContent;
    expect(shown()).toBe('글자 14 자동');
    fireEvent.click(screen.getByRole('button', { name: ko.larger }));
    expect(shown()).toBe('글자 15 직접');
    fireEvent.click(screen.getByRole('button', { name: ko.smaller }));
    fireEvent.click(screen.getByRole('button', { name: ko.smaller }));
    expect(shown()).toBe('글자 13 직접');
    await waitFor(() => expect(loadPrefs().zoom).toBe(13));
    unmount();
    setup();
    expect(document.querySelector('.share-font-now')?.textContent).toBe('글자 13 직접');
  });

  it('says how old the picture is once it is not live, but not when there is none', () => {
    const { state, message, container } = setup();
    state({ phase: 'reconnecting' });
    expect(container.querySelector('.share-last-update')).toBeNull();
    state({ phase: 'live' });
    message(snapshot);
    expect(container.querySelector('.share-last-update')).toBeNull();
    state({ phase: 'reconnecting' });
    expect(container.querySelector('.share-last-update')?.textContent).toMatch(/\d\d:\d\d$/);
  });

  it('closes the connection when it goes away', () => {
    const { unmount, close } = setup();
    unmount();
    expect(close).toHaveBeenCalledOnce();
  });

  it('sends only the token over the real transport, even when the output asks questions', async () => {
    const sent: string[] = [];
    const socket = { send: (data: string) => sent.push(data), close() {} } as unknown as WebSocket;
    const tokens: TokenStore = { load: () => 'tok-of-t1', save() {}, clear() {} };
    const identity = { key: () => fixture.client.auth.guest, name: () => fixture.client.auth.name, setName() {} };
    const transport = createWsTransport({ url: 'ws://x.example/share/a/ws', tokens, identity, createSocket: () => socket });
    const { container } = render(<GuestShareView transport={transport} strings={ko} theme={WEB_GUEST_THEME} />);
    const receive = (msg: unknown) => act(() => socket.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent));
    act(() => socket.onopen?.({} as Event));
    receive({ ...snapshot, data: QUERIES });
    receive({ t: 'out', data: `${QUERIES}after` });
    await waitFor(() => expect(container.querySelector('.xterm-rows')?.textContent).toContain('after'));
    const textarea = container.querySelector('textarea')!;
    fireEvent.focus(textarea);
    fireEvent.keyDown(textarea, { key: 'a', keyCode: 65 });
    fireEvent.paste(textarea, { clipboardData: { getData: () => 'pasted' } });
    fireEvent.mouseDown(container.querySelector('.xterm-screen')!, { button: 0, clientX: 5, clientY: 5 });
    const region = screen.getByRole('region', { name: ko.screen });
    region.focus();
    expect(document.activeElement).toBe(region);
    for (const on of [region, textarea]) {
      // Not prevented = left to the browser. fireEvent returns false when it was.
      for (const key of VIEW_KEYS) expect(fireEvent.keyDown(on, { key })).toBe(false);
      for (const key of ['a', 'Enter', 'Tab', ' ']) expect(fireEvent.keyDown(on, { key })).toBe(true);
      expect(fireEvent.keyDown(on, { key: 'ArrowUp', metaKey: true })).toBe(true);
      expect(fireEvent.keyDown(on, { key: 'c', ctrlKey: true })).toBe(true);
    }
    await act(() => new Promise<void>(resolve => { setTimeout(resolve, 50); }));
    expect(sent).toEqual([JSON.stringify(fixture.client.auth)]);
  });
});

/** Device attributes, cursor position, colours, window size, mode report, focus + mouse reports. */
const QUERIES = '\u001b[c\u001b[>c\u001b[6n\u001b]10;?\u0007\u001b]11;?\u0007\u001b]4;1;?\u0007\u001b[18t\u001b[?1$p\u001bP$qm\u001b\\\u001b[?1004h\u001b[?1003h\u001b[?1006h';

describe('createGuestTerminal', () => {
  const open = (view = { width: 0, height: 0 }, options: GuestTerminalOptions = {}) => {
    const area = document.createElement('div');
    const box = document.createElement('div');
    const mount = document.createElement('div');
    area.append(box);
    box.append(mount);
    document.body.appendChild(area);
    let top = 0;
    Object.defineProperties(area, {
      clientWidth: { value: view.width },
      clientHeight: { value: view.height },
      // Kept within the box, as a browser does.
      scrollTop: {
        get: () => (top = Math.max(0, Math.min(top, parseFloat(box.style.height || '0') - view.height))),
        set: (value: number) => { top = value; },
      },
    });
    return Object.assign(createGuestTerminal(area, mount, WEB_GUEST_THEME, options), { area, mount });
  };
  const written = (terminal: ReturnType<typeof open>) => new Promise<void>(resolve => terminal.term.write('', resolve));

  /** A phone on its side, showing a terminal whose cells are 8 x 16 px at 14 px (jsdom has no layout). */
  const openMeasured = async (rows: number, data: string, options: GuestTerminalOptions = {}) => {
    const screenOf = (el: HTMLElement) => el.closest('.xterm-screen') && el.classList.contains('xterm-screen');
    let shown: Terminal | null = null;
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return screenOf(this) ? (shown?.cols ?? 80) * 8 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return screenOf(this) ? (shown?.rows ?? 24) * 16 : 0;
    });
    const onView = vi.fn();
    const terminal = open({ width: 844, height: 390 }, { frame: { minFont: 10, roomAbove: 0 }, onView, ...options });
    shown = terminal.term;
    terminal.show({ t: 'snapshot', cols: 160, rows, decset: [], data });
    await written(terminal);
    // Follows once more after everything is parsed, like onWriteParsed in a browser.
    terminal.fit();
    return Object.assign(terminal, { onView, row: (16 * 10) / 14 });
  };
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`).join('\r\n');

  it('follows the newest output, lets the guest scroll away, and comes back', async () => {
    const terminal = await openMeasured(45, lines(100));
    const { area, term, onView, row } = terminal;
    const end = Math.ceil(45 * row + 16) - 390;
    expect(area.scrollTop).toBe(end);
    expect(onView).toHaveBeenLastCalledWith({ font: 10, live: true });

    const wheel = (deltaY: number, deltaX = 0) => {
      const event = new WheelEvent('wheel', { deltaY, deltaX, bubbles: true, cancelable: true });
      terminal.mount.querySelector('.xterm-screen')!.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(wheel(-end - 3.5 * row)).toBe(true); // whole rows only: the half waits for the next move
    expect([area.scrollTop, term.buffer.active.viewportY]).toEqual([0, 100 - 45 - 3]);
    expect(onView).toHaveBeenLastCalledWith({ font: 10, live: false });

    // New output does not take the guest away from what is being read.
    terminal.show({ t: 'out', data: '\r\nmore' });
    await written(terminal);
    terminal.fit();
    expect([area.scrollTop, term.buffer.active.viewportY]).toEqual([0, 100 - 45 - 3]);

    wheel(0, 50);
    expect(area.scrollLeft).toBe(50);
    terminal.goLive();
    expect([area.scrollTop, area.scrollLeft]).toEqual([end, 0]);
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    expect(onView).toHaveBeenLastCalledWith({ font: 10, live: true });
    terminal.dispose();
  });

  it('goes to the right edge of the view when the terminal of the host is small, and is as high as its rows', async () => {
    const terminal = await openMeasured(45, 'x', { frame: { minFont: 10, roomAbove: 44 } });
    terminal.show({ t: 'size', cols: 40, rows: 9 });
    await written(terminal);
    const now = () => {
      const { left, top, width, height, transform } = terminal.mount.style;
      const scale = Number(/scale\((.+)\)/.exec(transform)![1]);
      return { left, top, font: scale * 14, right: parseFloat(left) + parseFloat(width) * scale, height };
    };
    expect(now()).toMatchObject({ left: '8px', top: '52px', font: 20, height: '144px' });
    expect(now().right).toBeCloseTo(844 - 8);
    // Another height than that of the rows, and xterm takes the change for the guest scrolling away.
    for (const zoom of [8, 28, 'whole', 'auto'] as const) {
      terminal.setZoom(zoom);
      expect(now().height).toBe('144px');
    }
    terminal.setFrame({ minFont: 10, roomAbove: 0 });
    expect(now()).toMatchObject({ top: '8px', height: '144px' });
    terminal.dispose();
  });

  it('keeps the chosen zoom when the terminal changes its size', async () => {
    const terminal = await openMeasured(45, 'x', { zoom: 'whole' });
    expect(terminal.onView.mock.lastCall![0].font).toBeCloseTo(((390 - 16) / (45 * 16)) * 14);
    terminal.setZoom(16);
    expect(terminal.onView).toHaveBeenLastCalledWith({ font: 16, live: true });
    terminal.show({ t: 'size', cols: 80, rows: 24 });
    await written(terminal);
    expect(terminal.onView).toHaveBeenLastCalledWith({ font: 16, live: true });
    terminal.setZoom('auto');
    expect(terminal.onView.mock.lastCall![0].font).toBeCloseTo(((390 - 16) / (24 * 16)) * 14);
    terminal.dispose();
  });

  const live = (terminal: { onView: ReturnType<typeof vi.fn> }) => terminal.onView.mock.lastCall![0].live as boolean;
  const press = (on: Element, key: string) => on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  it('is live again when a new size leaves nothing to go back to', async () => {
    const terminal = await openMeasured(45, 'x\r\n'.repeat(44));
    terminal.area.scrollTop -= 60;
    terminal.area.dispatchEvent(new Event('scroll'));
    expect(live(terminal)).toBe(false);
    terminal.setZoom('whole');
    expect([terminal.area.scrollTop, live(terminal)]).toEqual([0, true]);
    terminal.setZoom(12);
    expect(terminal.area.scrollTop).toBeGreaterThan(0); // follows again
    terminal.dispose();
  });

  it('follows a fresh snapshot, whatever was looked at before', async () => {
    const terminal = await openMeasured(45, lines(100));
    const { area, term } = terminal;
    const end = area.scrollTop;
    press(area, 'Home');
    expect([area.scrollTop, term.buffer.active.viewportY, live(terminal)]).toEqual([0, 0, false]);
    terminal.show({ t: 'snapshot', cols: 160, rows: 45, decset: [], data: lines(120) });
    await written(terminal);
    expect([area.scrollTop, live(terminal)]).toEqual([end, true]);
    expect(term.buffer.active.viewportY).toBe(120 - 45);
    terminal.dispose();
  });

  it('moves the view with the keys', async () => {
    const terminal = await openMeasured(45, lines(200));
    const { area, term, row } = terminal;
    const end = area.scrollTop;
    const at = () => [area.scrollTop, term.buffer.active.viewportY];
    press(area, 'ArrowUp');
    expect(at()).toEqual([end - row, 155]);
    press(area, 'ArrowDown');
    expect([at(), live(terminal)]).toEqual([[end, 155], true]);
    press(area, 'PageUp');
    press(area, 'PageUp');
    expect(term.buffer.active.viewportY).toBeLessThan(155);
    press(area, 'PageDown');
    press(area, 'PageDown');
    expect(live(terminal)).toBe(true);
    press(area, 'ArrowRight');
    expect(area.scrollLeft).toBe(40);
    for (const back of ['End', 'Escape']) {
      press(area, 'Home');
      expect([at(), area.scrollLeft, live(terminal)]).toEqual([[0, 0], 0, false]);
      press(area, back);
      expect([at(), live(terminal)]).toEqual([[end, 155], true]);
    }
    terminal.dispose();
  });

  it('follows again after a finger whose text was drawn again under it', async () => {
    const terminal = await openMeasured(45, lines(100));
    const { area, mount, term } = terminal;
    const text = mount.querySelector('.xterm-rows > div')!.appendChild(document.createElement('span'));
    const touch = (type: string, ...points: [number, number][]) => text.dispatchEvent(touchEvent(type, points));
    const end = area.scrollTop;
    touch('touchstart', [300, 100]);
    text.remove();
    touch('touchmove', [260, 100]);
    expect(area.scrollLeft).toBe(40);
    await new Promise<void>(resolve => term.write('\u001b[H', resolve)); // the cursor goes to the first row
    expect(area.scrollTop).toBe(end);
    touch('touchend');
    expect(area.scrollTop).toBe(0);
    terminal.dispose();
  });

  it('leaves the area alone once it is gone', async () => {
    const { area, mount, dispose } = await openMeasured(45, lines(100));
    dispose();
    const event = new WheelEvent('wheel', { deltaY: -50, bubbles: true, cancelable: true });
    mount.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(area.isConnected).toBe(true);
  });

  it('produces no data at all, not even when somebody listens', async () => {
    const terminal = open();
    const heard = vi.fn();
    terminal.term.onData(heard);
    terminal.term.onBinary(heard);
    terminal.show({ t: 'snapshot', cols: 80, rows: 24, decset: [1003, 1006], data: QUERIES });
    terminal.term.paste('pasted');
    terminal.term.focus();
    await written(terminal);
    // With the cursor key mode and mouse reports on, a terminal that takes input would answer all of these.
    terminal.show({ t: 'out', data: '\u001b[?1h\u001b[?1049h' });
    await written(terminal);
    for (const on of [terminal.area, terminal.mount.querySelector('textarea')!]) {
      for (const key of VIEW_KEYS) press(on, key);
    }
    await written(terminal);
    expect(heard).not.toHaveBeenCalled();
    terminal.dispose();
  });

  it('applies the modes before the snapshot, in the size of the host', async () => {
    const terminal = open();
    terminal.show({ t: 'snapshot', cols: 132, rows: 50, decset: [1049, 2004], data: 'tui' });
    await written(terminal);
    expect([terminal.term.cols, terminal.term.rows]).toEqual([132, 50]);
    expect(terminal.term.buffer.active.type).toBe('alternate');
    expect(terminal.term.modes.bracketedPasteMode).toBe(true);
    expect(terminal.term.buffer.active.getLine(0)?.translateToString(true)).toBe('tui');
    // The next connection may find the host out of the full-screen program.
    terminal.show({ t: 'snapshot', cols: 80, rows: 24, decset: [], data: '$ ' });
    await written(terminal);
    expect(terminal.term.buffer.active.type).toBe('normal');
    expect(terminal.term.modes.bracketedPasteMode).toBe(false);
    terminal.dispose();
  });

  it('starts a snapshot with a visible steady block cursor, whatever the last screen did to it', async () => {
    const terminal = open();
    const core = (terminal.term as any)._core;
    const cursor = () => [core.coreService.isCursorHidden, terminal.term.options.cursorStyle, terminal.term.options.cursorBlink];
    terminal.show({ t: 'out', data: '\u001b[?25l\u001b[5 q' });
    await written(terminal);
    expect(cursor()).toEqual([true, 'bar', true]);
    terminal.show({ t: 'snapshot', cols: 80, rows: 24, decset: [], data: '$ ' });
    await written(terminal);
    expect(cursor()).toEqual([false, 'block', false]);
    terminal.dispose();
  });

  it('still finds the xterm internals it relies on', () => {
    // Private: when an xterm upgrade fails here, check the cursor before the first click and
    // that dragging over a scaled terminal selects the text under the pointer.
    const plain = new Terminal();
    plain.open(document.body.appendChild(document.createElement('div')));
    const original = (plain as any)._core;
    expect(typeof original._showCursor).toBe('function');
    expect(typeof original._mouseService.getCoords).toBe('function');
    expect(original.coreService.isCursorInitialized).toBe(false);
    expect(Object.hasOwn(original._mouseService, 'getCoords')).toBe(false);

    const terminal = open();
    const core = (terminal.term as any)._core;
    expect(core.coreService.isCursorInitialized).toBe(true);
    expect(Object.hasOwn(core._mouseService, 'getCoords')).toBe(true);
    terminal.dispose();
  });

  it('resizes between the output before and after it', async () => {
    const terminal = open();
    terminal.show({ t: 'snapshot', cols: 10, rows: 5, decset: [], data: 'a'.repeat(10) });
    terminal.show({ t: 'size', cols: 20, rows: 5 });
    terminal.show({ t: 'out', data: `\r\n${'b'.repeat(20)}` });
    await written(terminal);
    expect(terminal.term.buffer.active.getLine(1)?.translateToString(true)).toBe('b'.repeat(20));
    terminal.dispose();
  });

  it('gives no links and leaves the clipboard alone', async () => {
    const writeText = vi.fn();
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const terminal = open();
    terminal.show({ t: 'out', data: '\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007\u001b]52;c;aGk=\u0007 me' });
    await written(terminal);
    expect(terminal.term.buffer.active.getLine(0)?.translateToString(true)).toBe('click me');
    const links = (terminal.term as unknown as { _core: { _oscLinkService: { _dataByLinkId: Map<number, unknown> } } })._core._oscLinkService;
    expect(links._dataByLinkId.size).toBe(0);
    expect(writeText).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    terminal.dispose();
  });
});

describe('texts', () => {
  it('uses Korean for a Korean browser and English for the rest', () => {
    expect(guestLanguage('ko-KR')).toBe('ko');
    expect(guestLanguage('ko')).toBe('ko');
    expect(guestLanguage('kok-IN')).toBe('en');
    expect(guestLanguage('de')).toBe('en');
    expect(guestLanguage(undefined)).toBe('en');
  });

  it('does not tell whether the share exists when refused', () => {
    expect(GUEST_STRINGS.en.end.refused).toBe('Could not connect. Check the link and the token. If both are right, ask the host.');
  });

  it('says with `busy` that the host may let nobody new in: that is how the server ends it', () => {
    expect(GUEST_STRINGS.en.end.busy).toContain('may not be letting new people in');
    expect(GUEST_STRINGS.ko.end.busy).toContain('새 손님을 받지 않는');
    expect(GUEST_STRINGS.ko.end.refused).not.toContain('새 손님');
  });

  it('adds the date to requests of another day', () => {
    const now = new Date(2026, 11, 24, 18, 0);
    expect(historyTime(new Date(2026, 11, 24, 9, 5).getTime(), now)).toBe('09:05');
    expect(historyTime(new Date(2026, 11, 23, 9, 5).getTime(), now)).toBe('2026-12-23 09:05');
  });
});
