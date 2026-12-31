// Reactions at chat messages: the shared parts, tried in the guest page.

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GuestShareView } from '../guest/GuestShareView';
import { GUEST_STRINGS } from '../guest/strings';
import { WEB_GUEST_THEME } from '../guest/theme';
import type { ShareListener, ShareTransport } from '../guest/transport';
import type { ChatAuthor, Reaction, ServerMsg } from '../protocol';
import fixture from '../protocolFixture.json';
import { applyReaction, MAX_KINDS, MAX_OWN, pillLabel, QUICK_EMOJI, whyFull, withReaction } from './reactions';
import { LONG_PRESS_MS, NAMES_AFTER_MS } from './useReactions';

const ko = GUEST_STRINGS.ko;
const words = ko.reactions;
const { hello, perm, people, chats, chat } = fixture.server;
const person = (id: string, name = id): ChatAuthor => ({ id, name });
const [ann, bob, cho] = ['ann', 'bob', 'cho'].map(id => person(id));

describe('a change', () => {
  it('sets what it says, and the same one twice is one', () => {
    const one = withReaction([], { emoji: '👍', on: true, by: ann });
    expect(one).toEqual([{ emoji: '👍', by: [ann] }]);
    expect(withReaction(one, { emoji: '👍', on: true, by: ann })).toBe(one);
    expect(withReaction(one, { emoji: '👍', on: false, by: bob })).toBe(one);
    expect(withReaction(one, { emoji: '😂', on: false, by: ann })).toBe(one);
    expect(withReaction(one, { emoji: '👍', on: false, by: ann })).toEqual([]);
  });

  it('keeps the order of the first use and of the people; used again, an emoji goes to the end', () => {
    const steps: [string, boolean, ChatAuthor][] = [['👍', true, ann], ['😂', true, bob], ['👍', true, cho], ['👍', false, ann]];
    let list: readonly Reaction[] = [];
    for (const [emoji, on, by] of steps) list = withReaction(list, { emoji, on, by });
    expect(list).toEqual([{ emoji: '👍', by: [cho] }, { emoji: '😂', by: [bob] }]);
    list = withReaction(withReaction(list, { emoji: '👍', on: false, by: cho }), { emoji: '👍', on: true, by: cho });
    expect(list.map(({ emoji }) => emoji)).toEqual(['😂', '👍']);
  });

  it('takes two forms of a heart for one and keeps the first', () => {
    expect(withReaction([{ emoji: '❤', by: [ann] }], { emoji: '❤️', on: true, by: bob })).toEqual([{ emoji: '❤', by: [ann, bob] }]);
  });

  it('leaves the list alone when the message is not there or nothing changes, and no empty list behind', () => {
    const items = [{ id: 'm1', reactions: [{ emoji: '👍', by: [ann] }] }, { id: 'm2' }];
    expect(applyReaction(items, { ref: 'm9', emoji: '👍', on: true, by: ann })).toBe(items);
    expect(applyReaction(items, { ref: 'm1', emoji: '👍', on: true, by: ann })).toBe(items);
    expect(applyReaction(items, { ref: 'm2', emoji: '👍', on: false, by: ann })).toBe(items);
    expect(applyReaction(items, { ref: 'm1', emoji: '👍', on: false, by: ann })).toEqual([{ id: 'm1' }, { id: 'm2' }]);
  });
});

describe('the limits', () => {
  const kinds = (count: number, by: ChatAuthor) => Array.from({ length: count }, (_, i) => ({ emoji: String.fromCodePoint(0x1f600 + i), by: [by] }));

  it('let nobody add a new kind to a full message, but join one that is there', () => {
    const full = kinds(MAX_KINDS, ann);
    expect([whyFull(full, 'bob'), whyFull(full, 'bob', '👍'), whyFull(full, 'bob', full[0].emoji)]).toEqual(['kinds', 'kinds', null]);
    expect(whyFull(full.slice(1), 'bob', '👍')).toBeNull();
  });

  it('let one person have six, and always take one back', () => {
    const own = kinds(MAX_OWN, bob);
    expect([whyFull(own, 'bob'), whyFull(own, 'bob', '👍'), whyFull(own, 'bob', own[0].emoji)]).toEqual(['own', 'own', null]);
    expect(whyFull(own, 'ann', '👍')).toBeNull();
  });
});

it('the label of a pill has ten names at most, and says what a press does', () => {
  const by = Array.from({ length: 12 }, (_, i) => person(`p${i}`));
  const label = (people: ChatAuthor[], you: string, press?: 'add' | 'take') =>
    pillLabel({ emoji: '👍', by: people }, you, ({ name }) => name, GUEST_STRINGS.en.reactions, press);
  expect(label(by, 'ann', 'add')).toBe('👍 12: p0, p1, p2, p3, p4, p5, p6, p7, p8, p9 and 2 more. Press to add yours');
  expect(label(by, 'p11', 'take')).toBe('👍 12: You, p0, p1, p2, p3, p4, p5, p6, p7, p8 and 2 more. Press to take yours back');
  expect(label([ann], 'bob')).toBe('👍 1: ann');
});

describe('in the guest page', () => {
  beforeEach(() => {
    // jsdom has neither; xterm needs both to open.
    Object.defineProperty(window, 'matchMedia', {
      configurable: true, writable: true,
      value: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    });
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, writable: true, value: () => null });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

  /** The chat is open. m1: 👍 of 지영 and the host, ❤️ of this guest (p1). */
  function setup({ width = 1440, greeting = hello as object, allow = true } = {}) {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(900);
    let listener!: ShareListener;
    let n = 0;
    const transport = {
      open: (next: ShareListener) => { listener = next; return () => {}; },
      submitToken: vi.fn(), submitName: vi.fn(), reconnect: vi.fn(), setTyping: vi.fn(), sendRequest: vi.fn(() => null),
      sendChat: vi.fn((): string | null => `c${++n}`),
      react: vi.fn((_ref: string, _emoji: string, _on: boolean): string | null => `c${++n}`),
    } satisfies ShareTransport;
    const { container } = render(<GuestShareView transport={transport} strings={ko} theme={WEB_GUEST_THEME} />);
    const message = (msg: unknown) => act(() => listener.onMessage(msg as Exclude<ServerMsg, { t: 'end' }>));
    const state = (next: Parameters<ShareListener['onState']>[0]) => act(() => listener.onState(next));
    const find = (selector: string) => container.querySelector<HTMLElement>(selector);
    state({ phase: 'live' });
    message(greeting);
    message({ ...perm, request: true, chat: allow });
    message(people);
    message(chats);
    if (width < 700) fireEvent.click(find('.share-history-toggle')!);
    fireEvent.click(find('[role=tab][id$="-chat-tab"]')!);
    const pills = () => [...container.querySelectorAll<HTMLElement>('.share-pill')];
    return {
      container, transport, message, state, find, pills,
      pill: (emoji: string) => pills().find(one => one.textContent!.startsWith(emoji)),
      button: (id = 'm1') => find(`.share-react[data-ref="${id}"] .share-react-button`)!,
      quick: (emoji: string) => find(`.share-react-quick[aria-label="${emoji}"]`)!,
      row: () => find('.share-react-row'),
      note: () => find('.share-react-note')!.textContent,
      spoken: () => find('.share-spoken[aria-live]')!.textContent,
      reaction: (emoji: string, on: boolean, by: object, ref = 'm1') => message({ t: 'reaction', ref, emoji, on, by }),
      result: (id: string, more: object) => message({ t: 'result', id, ...more }),
      say: (id: string, from: object, room = 'all') => message({ t: 'chat', item: { ...chat.item, id, room, from, text: id } }),
    };
  }
  const me = { id: 'p1', name: '민수' };
  const host = { id: 'host', name: '희성', host: true };
  const focused = () => document.activeElement as HTMLElement;
  /** jsdom may have no PointerEvent with all of this. */
  const pointer = (target: EventTarget, type: string, more: { pointerType?: string; pointerId?: number; x?: number; y?: number } = {}) => {
    const { pointerType = 'touch', pointerId = 1, x = 0, y = 0 } = more;
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
    Object.defineProperties(event, { pointerType: { value: pointerType }, pointerId: { value: pointerId } });
    act(() => { target.dispatchEvent(event); });
  };
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it('has only the emoji and the number in a pill; its label says who, with the marks and oneself first', () => {
    const view = setup();
    expect(view.pills().map(pill => pill.textContent)).toEqual(['👍2', '❤️1']);
    expect(view.pill('👍')!.getAttribute('aria-label')).toBe(`👍 2: 지영 (${ko.commonMark}), 희성 (주인). ${words.press.add}`);
    expect(view.pill('❤️')!.dataset.mine).toBe('true');
    expect(view.pill('❤️')!.getAttribute('aria-label')).toBe(`❤️ 1: 나. ${words.press.take}`);
    view.reaction('👍', true, me);
    expect(view.pill('👍')!.textContent).toBe('👍3');
    expect(view.pill('👍')!.getAttribute('aria-label')).toBe(`👍 3: 나, 지영 (${ko.commonMark}), 희성 (주인). ${words.press.take}`);
    expect(view.pills().every(pill => !pill.title && !pill.querySelector('[title]'))).toBe(true);
  });

  it('opens the row with the button after the last pill, too, which closes it again', () => {
    const view = setup();
    const add = () => view.find('.share-pills')!.lastElementChild as HTMLElement;
    expect(add().getAttribute('aria-label')).toBe(view.button().getAttribute('aria-label'));
    for (const open of [true, false]) {
      pointer(add(), 'pointerdown', { pointerType: 'mouse' });
      fireEvent.click(add());
      expect(view.row() !== null).toBe(open);
    }
    fireEvent.click(add());
    fireEvent.click(view.quick('😂'));
    expect(view.transport.react.mock.calls).toEqual([['m1', '😂', true]]);
    view.say('m9', me);
    expect(view.find('.share-react[data-ref="m9"] .share-pill-add')).toBeNull();
  });

  it('shows the names with the focus of the keyboard, and hides them after it', () => {
    const view = setup();
    vi.spyOn(view.pill('👍')!, 'matches').mockReturnValue(true); // jsdom cannot tell
    act(() => view.pill('👍')!.focus());
    expect(view.find('.share-react-names')!.textContent).toBe(`👍지영 ${ko.commonMark}희성 (주인)`);
    act(() => view.pill('👍')!.blur());
    expect(view.find('.share-react-names')).toBeNull();
  });

  it.each([
    ['the server does not know them', { greeting: { ...hello, react: undefined } }],
    ['the chat is off', { allow: false }],
  ])('can only be seen when %s', (_why, more) => {
    const view = setup(more);
    expect(view.find('.share-react-button')).toBeNull();
    expect(view.pills()).toHaveLength(2);
    expect(view.pill('👍')!.getAttribute('aria-disabled')).toBe('true');
    expect(view.pill('👍')!.getAttribute('aria-label')).not.toContain(words.press.add);
    fireEvent.click(view.pill('👍')!);
    expect(view.transport.react).not.toHaveBeenCalled();
  });

  it('shows an own one at once, faded until the answer', () => {
    const view = setup();
    fireEvent.click(view.button());
    expect(view.row()!.querySelectorAll('.share-react-quick')).toHaveLength(QUICK_EMOJI.length + 1);
    expect(focused().getAttribute('aria-label')).toBe('👍');
    expect(view.quick('❤️').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(view.quick('😂'));
    expect(view.transport.react.mock.calls).toEqual([['m1', '😂', true]]);
    expect(view.row()).toBeNull();
    expect(focused()).toBe(view.button());
    expect(view.pill('😂')!.dataset.pending).toBe('true');
    view.reaction('😂', true, me);
    view.result('c1', { ok: true, ref: 'm1' });
    expect([view.pill('😂')!.dataset.pending, view.note()]).toEqual([undefined, '']);
  });

  it('takes one back with its pill, and leaves the keyboard at the message', () => {
    const view = setup();
    view.pill('❤️')!.focus();
    fireEvent.click(view.pill('❤️')!);
    expect(view.transport.react.mock.calls).toEqual([['m1', '❤️', false]]);
    expect(view.pill('❤️')).toBeUndefined();
    expect(focused()).toBe(view.button());
  });

  it.each([
    ['gone', ko.reactionRefused.gone], ['queue-full', ko.reactionRefused['queue-full']], ['rate', ko.chatRefused.rate], ['invalid', ko.reactionFailed],
  ])('goes back when the server says %s, with the reason above the field for a while', (reason, text) => {
    vi.useFakeTimers();
    const view = setup();
    fireEvent.click(view.pill('👍')!);
    expect(view.pill('👍')!.dataset.mine).toBe('true');
    view.result('c1', { ok: false, reason });
    expect(view.pill('👍')!.dataset.mine).toBeUndefined();
    expect(view.note()).toBe(text);
    wait(6_100);
    expect(view.note()).toBe('');
  });

  it('forgets what was not answered when the connection goes, and believes the next list', () => {
    const view = setup();
    fireEvent.click(view.pill('👍')!);
    fireEvent.click(view.button());
    view.state({ phase: 'reconnecting' });
    expect([view.row(), view.pill('👍')!.dataset.mine]).toEqual([null, undefined]);
    view.state({ phase: 'live' });
    view.message(hello);
    view.message({ ...chats, items: [{ ...chats.items[0], reactions: [{ emoji: '🙏', by: [host] }] }] });
    expect(view.pills().map(pill => pill.textContent)).toEqual(['🙏1']);
  });

  it('opens the panel for more, which adds one and closes', () => {
    const view = setup();
    fireEvent.click(view.button());
    fireEvent.click(view.quick(words.more));
    const panel = view.find('.share-react-place .share-emoji')!;
    expect(panel.getAttribute('aria-label')).toBe(words.choose);
    expect(view.find('.share-react[data-picking]')!.dataset.ref).toBe('m1');
    const item = panel.querySelector<HTMLElement>('.share-emoji-item')!;
    fireEvent.click(item);
    expect(view.transport.react.mock.calls).toEqual([['m1', item.textContent, true]]);
    expect([view.find('.share-emoji'), focused()]).toEqual([null, view.button()]);
  });

  it('Escape closes the row and the panel only, not the sheet of a phone around them', () => {
    const view = setup({ width: 390 });
    const sheet = view.find('.share-history')!;
    fireEvent.click(view.button());
    fireEvent.keyDown(focused(), { key: 'Escape' });
    expect([view.row(), focused(), sheet.hidden]).toEqual([null, view.button(), false]);
    fireEvent.click(view.button());
    fireEvent.click(view.quick(words.more));
    fireEvent.keyDown(focused(), { key: 'Escape' });
    expect([view.find('.share-emoji'), focused(), sheet.hidden]).toEqual([null, view.button(), false]);
    fireEvent.keyDown(focused(), { key: 'Escape' });
    expect(sheet.hidden).toBe(true);
  });

  it('closes the row with a press elsewhere', () => {
    const view = setup();
    fireEvent.click(view.button());
    pointer(view.quick('👍'), 'pointerdown', { pointerType: 'mouse' });
    expect(view.row()).not.toBeNull();
    pointer(document.body, 'pointerdown', { pointerType: 'mouse' });
    expect(view.row()).toBeNull();
  });

  it('says why nothing new can be added to a full message', () => {
    const view = setup();
    for (let i = 0; i < MAX_KINDS - 2; i++) view.reaction(String.fromCodePoint(0x1f600 + i), true, host);
    fireEvent.click(view.button());
    const more = view.quick(words.more);
    expect(more.getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(more.getAttribute('aria-describedby')!)!.textContent).toBe(words.full.kinds);
    fireEvent.click(more);
    fireEvent.click(view.quick('🙏'));
    expect([view.find('.share-emoji'), view.transport.react.mock.calls]).toEqual([null, []]);
    fireEvent.click(view.quick('👍'));
    expect(view.transport.react.mock.calls).toEqual([['m1', '👍', true]]);
  });

  it('lists all names after a moment under the mouse; Escape closes them first', () => {
    vi.useFakeTimers();
    const view = setup({ width: 390 });
    view.reaction('👍', true, me);
    pointer(view.pill('👍')!, 'pointerover', { pointerType: 'mouse' });
    expect(view.find('.share-react-names')).toBeNull();
    wait(NAMES_AFTER_MS);
    const names = view.find('.share-react-names')!;
    expect([...names.querySelectorAll('li')].map(li => li.textContent)).toEqual(['나', `지영 ${ko.commonMark}`, '희성 (주인)']);
    expect(names.getAttribute('aria-hidden')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect([view.find('.share-react-names'), view.find('.share-history')!.hidden]).toEqual([null, false]);
  });

  it('makes the list of names smaller rather than put it on its own message, unless only a line would be left', () => {
    vi.useFakeTimers();
    const view = setup();
    /** In a list 200 px high, with the pill near its end: [height, top in the list] of names that need 120 px. */
    const placed = (bubbleTop: number, thenScrolledBy = 0) => {
      const rects: Record<string, [top: number, bottom: number]> = {
        'share-react': [bubbleTop, 184], 'share-react-line': [bubbleTop, 150], 'share-pill': [154, 180],
      };
      let scrolled = 0;
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(120);
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        if (this.classList.contains('share-chats')) return new DOMRect(0, 0, 300, 200);
        const [top, bottom] = rects[this.classList[0]] ?? [0, 0];
        return new DOMRect(0, top - scrolled, 300, bottom - top);
      });
      pointer(view.pill('👍')!, 'pointerover', { pointerType: 'mouse' });
      wait(NAMES_AFTER_MS);
      scrolled = thenScrolledBy;
      if (scrolled) fireEvent.scroll(view.find('.share-chats')!);
      const { maxHeight, top } = view.find('.share-react-names')!.style;
      fireEvent.keyDown(document.body, { key: 'Escape' });
      return [parseFloat(maxHeight), parseFloat(top) + bubbleTop - scrolled];
    };
    expect(placed(130, 100)).toEqual([112, 84]);
    expect(placed(80)).toEqual([72, 4]);
    expect(placed(130)).toEqual([120, 6]);
    expect(placed(20)).toEqual([120, 30]);
  });

  describe('a finger that stays', () => {
    const bubble = (view: ReturnType<typeof setup>) => view.find('.share-chat-text')!;
    beforeEach(() => { vi.useFakeTimers(); });

    it('on a message opens the row, with a button that copies it', async () => {
      const writeText = vi.fn(async () => {});
      vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
      const view = setup();
      pointer(bubble(view), 'pointerdown');
      wait(LONG_PRESS_MS - 1);
      expect(view.row()).toBeNull();
      wait(1);
      expect(view.row()).not.toBeNull();
      fireEvent.click(view.find('.share-react-copy')!);
      await act(async () => {});
      expect(writeText).toHaveBeenCalledWith(chats.items[0].text);
      expect(view.find('.share-react-copy')!.textContent).toBe(words.copied);
      wait(1_000);
      expect(view.row()).toBeNull();
    });

    it('goes on while something else on the page scrolls, as the terminal does with every line', () => {
      const view = setup();
      pointer(bubble(view), 'pointerdown');
      wait(LONG_PRESS_MS / 2);
      const other = document.body.appendChild(document.createElement('div'));
      fireEvent.scroll(other);
      other.remove();
      wait(LONG_PRESS_MS / 2);
      expect(view.row()).not.toBeNull();
    });

    it.each(['before', 'after'])('and Copy leave the panel open that + opens %s the text is copied', async (when) => {
      let done = () => {};
      vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText: () => new Promise<void>(ok => { done = ok; }) } } }));
      const view = setup();
      pointer(bubble(view), 'pointerdown');
      wait(LONG_PRESS_MS);
      pointer(document.body, 'pointerup');
      const copied = () => act(async () => { done(); });
      fireEvent.click(view.find('.share-react-copy')!);
      if (when === 'after') { await copied(); wait(300); }
      fireEvent.click(view.find('.share-react-more')!);
      if (when === 'before') await copied();
      wait(2_000);
      expect(view.find('.share-emoji')).not.toBeNull();
    });

    it.each<[string, (view: ReturnType<typeof setup>) => void]>([
      ['the page around the list is scrolled', () => { fireEvent.scroll(document); }],
      ['it moves', () => pointer(document.body, 'pointermove', { y: 11 })],
      ['it goes up', () => pointer(document.body, 'pointerup')],
      ['the list is scrolled', view => { fireEvent.scroll(view.find('.share-chats')!); }],
      ['a second one comes', () => pointer(document.body, 'pointerdown', { pointerId: 2 })],
    ])('does nothing when %s', (_what, happens) => {
      const view = setup();
      pointer(bubble(view), 'pointerdown');
      happens(view);
      wait(LONG_PRESS_MS * 2);
      expect(view.row()).toBeNull();
    });

    it('is not a mouse, whose row has no button to copy', () => {
      const view = setup();
      pointer(bubble(view), 'pointerdown', { pointerType: 'mouse' });
      wait(LONG_PRESS_MS * 2);
      expect(view.row()).toBeNull();
      fireEvent.click(view.button());
      expect(view.find('.share-react-copy')).toBeNull();
    });

    // What a browser makes of the finger once it is up; the row can be right under it.
    it('chooses nothing in the row when it goes up there, and leaves the focus', () => {
      const view = setup();
      pointer(bubble(view), 'pointerdown');
      wait(LONG_PRESS_MS);
      expect(focused()).toBe(view.row());
      pointer(view.quick('😂'), 'pointerup');
      expect(fireEvent.mouseDown(view.quick('😂'))).toBe(false);
      fireEvent.click(view.quick('😂'), { detail: 1 });
      expect(view.row()).not.toBeNull();
      expect(view.transport.react).not.toHaveBeenCalled();
      pointer(view.quick('😂'), 'pointerdown');
      expect(fireEvent.mouseDown(view.quick('😂'))).toBe(true);
      fireEvent.click(view.quick('😂'), { detail: 1 });
      expect(view.transport.react.mock.calls).toEqual([['m1', '😂', true]]);
    });

    it('on a pill shows the names, and is no press', () => {
      const view = setup();
      pointer(view.pill('👍')!, 'pointerdown');
      wait(LONG_PRESS_MS);
      pointer(view.pill('👍')!, 'pointerup');
      fireEvent.click(view.pill('👍')!, { detail: 1 });
      expect(view.find('.share-react-names')).not.toBeNull();
      expect(view.transport.react).not.toHaveBeenCalled();
      pointer(view.pill('👍')!, 'pointerdown');
      pointer(view.pill('👍')!, 'pointerup');
      fireEvent.click(view.pill('👍')!, { detail: 1 });
      expect(view.find('.share-react-names')).toBeNull();
      expect(view.transport.react).toHaveBeenCalledTimes(1);
    });
  });

  it('has one Tab stop in the list, and arrows for the rest', () => {
    const view = setup();
    view.say('m8', host);
    view.say('m9', me);
    const stops = () => [...view.container.querySelectorAll<HTMLElement>('[data-stop]')].filter(one => one.tabIndex === 0);
    expect(stops()).toEqual([view.button('m9')]);
    act(() => view.button('m9').focus());
    const key = (name: string) => fireEvent.keyDown(focused(), { key: name });
    key('ArrowUp');
    key('ArrowUp');
    expect(focused()).toBe(view.button('m1'));
    key('ArrowUp');
    key('ArrowRight');
    key('ArrowRight');
    expect([focused(), stops()]).toEqual([view.pill('❤️'), [view.pill('❤️')]]);
    key('ArrowDown');
    expect(focused()).toBe(view.button('m8'));
    key('End');
    expect(focused()).toBe(view.button('m9'));
  });

  it('is not there for a message on its way', () => {
    const view = setup();
    const field = view.find('.share-chat-foot textarea')!;
    fireEvent.input(field, { target: { value: 'x' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(view.container.querySelectorAll('.share-chat')).toHaveLength(2);
    expect(view.container.querySelectorAll('.share-react')).toHaveLength(1);
  });

  it('is never unread, and read out only for an own message on the screen', () => {
    const view = setup();
    view.say('m9', me);
    view.reaction('👍', true, { id: 'p2', name: '지영', common: true });
    expect(view.spoken()).toBe('');
    view.reaction('👍', true, { id: 'p2', name: '지영', common: true }, 'm9');
    expect(view.spoken()).toBe(ko.reacted(`지영 (${ko.commonMark})`, '👍'));
    // m2 is an own message in the other room.
    view.reaction('🙏', true, host, 'm2');
    expect(view.spoken()).not.toContain('🙏');
    expect(view.find('.share-count')).toBeNull();
    expect(view.find('.share-new-below')).toBeNull();
  });
});
