// Requests, chat, names and people on the guest page.

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareEn } from '../../i18n/share';
import type { HistoryItem, ServerMsg } from '../protocol';
import fixture from '../protocolFixture.json';
import { GuestShareView } from './GuestShareView';
import { storedGuestIdentity } from './guestIdentity';
import { GUEST_STRINGS } from './strings';
import { WEB_GUEST_THEME } from './theme';
import { sessionTokenStore } from './token';
import type { ShareListener, ShareTransport } from './transport';
import { createWsTransport } from './wsTransport';

const ko = GUEST_STRINGS.ko;
const { hello, snapshot, perm, people, typing, chats, chat } = fixture.server;
let touch = false;

beforeEach(() => {
  touch = false;
  // jsdom has neither; xterm needs both to open.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true, writable: true,
    value: (media: string) => ({
      matches: touch && media.includes('coarse'), media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, writable: true, value: () => null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear(); });

function setup({ width = 1440, height = 900, allow = { request: true, chat: true } as { request: boolean; chat: boolean } | null } = {}) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  let listener!: ShareListener;
  let n = 0;
  const transport = {
    open: (next: ShareListener) => { listener = next; return () => {}; },
    submitToken: vi.fn(), submitName: vi.fn(), reconnect: vi.fn(), setTyping: vi.fn(),
    sendRequest: vi.fn((_text: string): string | null => `c${++n}`),
    sendChat: vi.fn((_room: 'all' | 'host', _text: string): string | null => `c${++n}`),
  } satisfies ShareTransport;
  const view = render(<GuestShareView transport={transport} strings={ko} theme={WEB_GUEST_THEME} />);
  const message = (msg: unknown) => act(() => listener.onMessage(msg as Exclude<ServerMsg, { t: 'end' }>));
  const state = (next: Parameters<ShareListener['onState']>[0]) => act(() => listener.onState(next));
  state({ phase: 'live' });
  message(hello);
  if (allow) message({ ...perm, ...allow });
  const find = (selector: string) => view.container.querySelector<HTMLElement>(selector);
  return {
    ...view, transport, message, state, find,
    panel: find('.share-history')!,
    history: (...items: Partial<HistoryItem>[]) => message({
      t: 'history', items: items.map((item, i) => ({ id: `h${i}`, at: 1_000 - i, name: '지영', host: false, text: 'x', ...item })),
    }),
    result: (id: string, more: object) => message({ t: 'result', id, ...more }),
    box: () => screen.queryByRole('textbox', { name: ko.requestLabel }) as HTMLTextAreaElement | null,
    own: () => [...view.container.querySelectorAll('.share-own li')].map(el => [el.querySelector('.share-state')?.textContent, el.querySelector('.share-own-text')?.textContent]),
    note: () => find('.share-ask-note')!.textContent,
    spoken: () => find('.share-spoken[aria-live]')!.textContent,
  };
}
type View = ReturnType<typeof setup>;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const type = (field: Element, value: string, init: object = {}) => fireEvent.input(field, { target: { value }, ...init });
const enter = (field: Element, init: KeyboardEventInit = {}) => fireEvent.keyDown(field, { key: 'Enter', ...init });
const ask = (view: View, text: string) => { type(view.box()!, text); enter(view.box()!); };

describe('the request box', () => {
  it.each([['no word about permissions', null], ['requests off', { request: false, chat: true }]])('is locked and says why: %s', (_name, allow) => {
    const view = setup({ allow });
    expect(view.box()).toBeNull();
    expect(view.note()).toBe(ko.requestLocked);
    expect(screen.getByText(ko.viewOnly)).toBeTruthy();
    view.history({ text: 'old one' });
    fireEvent.click(view.find('.share-request')!);
    expect(screen.queryByRole('button', { name: ko.useAgain })).toBeNull();
    expect(view.transport.sendRequest).not.toHaveBeenCalled();
  });

  it('sends with Enter and the button; Shift + Enter makes a new line; a word being composed stays', () => {
    const view = setup();
    const box = view.box()!;
    expect(screen.getByText(ko.canRequest)).toBeTruthy();
    const send = within(view.find('.share-ask')!).getByRole('button', { name: ko.send }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    enter(box);
    type(box, ' \n ');
    enter(box);
    expect(view.transport.sendRequest).not.toHaveBeenCalled();
    type(box, '한글');
    // Not prevented = left to the browser and the input method.
    expect([enter(box, { shiftKey: true }), enter(box, { isComposing: true }), enter(box, { keyCode: 229 })]).toEqual([true, true, true]);
    expect(view.transport.sendRequest).not.toHaveBeenCalled();
    expect(enter(box)).toBe(false);
    expect(view.transport.sendRequest).toHaveBeenLastCalledWith('한글');
    expect(box.value).toBe('');
    enter(box, { repeat: true });
    type(box, 'two\nlines\n');
    fireEvent.click(send);
    expect(view.transport.sendRequest.mock.calls).toEqual([['한글'], ['two\nlines']]);
  });

  it('leaves Enter to the new line on a touch keyboard', () => {
    touch = true;
    const view = setup();
    type(view.box()!, 'x');
    expect(enter(view.box()!)).toBe(true);
    expect(view.transport.sendRequest).not.toHaveBeenCalled();
    enter(view.box()!, { ctrlKey: true });
    expect(view.transport.sendRequest).toHaveBeenCalledOnce();
  });

  it('counts down near the end and takes no more than fits', () => {
    const view = setup();
    const left = () => view.find('.share-ask .share-left')!.textContent;
    type(view.box()!, 'x'.repeat(3_799));
    expect(left()).toBe('');
    type(view.box()!, '😀'.repeat(3_990));
    expect(left()).toBe(ko.charsLeft(10));
    type(view.box()!, '😀'.repeat(4_100));
    expect(left()).toBe(ko.textCut(4_000));
    expect(Array.from(view.box()!.value)).toHaveLength(4_000);
  });

  it('keeps the text when there is no connection, and when the host switches requests off', () => {
    const view = setup();
    view.transport.sendRequest.mockReturnValueOnce(null);
    ask(view, 'mine');
    expect([view.box()!.value, view.own()]).toEqual(['mine', []]);
    view.message({ ...perm, request: false });
    expect([view.box()!.value, view.box()!.readOnly, view.note()]).toEqual(['mine', true, ko.requestLocked]);
    enter(view.box()!);
    expect(view.transport.sendRequest).toHaveBeenCalledOnce();
    view.message(perm);
    view.state({ phase: 'reconnecting' });
    expect([view.box()!.value, view.box()!.readOnly, view.note()]).toEqual(['mine', true, ko.notConnected]);
  });

  it('tells that something is written, and that it is not any more', () => {
    const { box, transport } = setup();
    type(box()!, 'a');
    type(box()!, '');
    type(box()!, 'b');
    fireEvent.blur(box()!);
    expect(transport.setTyping.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it('Escape leaves it for the terminal, with the text still there', () => {
    const view = setup();
    view.box()!.focus();
    type(view.box()!, 'mine');
    fireEvent.keyDown(view.box()!, { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByRole('region', { name: ko.screen }));
    expect(view.box()!.value).toBe('mine');
  });

  describe('the button that clears it', () => {
    const clear = () => screen.queryByRole('button', { name: ko.clearText });

    it('is there only while something is written', () => {
      const { box } = setup();
      expect(clear()).toBeNull();
      type(box()!, 'x');
      expect(clear()!.title).toBe(ko.clearText);
      expect(clear()!.getAttribute('type')).toBe('button');
      // With Tab it comes after the field and before the button that sends.
      const after = [...box()!.closest('.share-composer')!.querySelectorAll('textarea, button')];
      expect(after).toEqual([box(), clear(), button(ko.send)]);
      type(box()!, '');
      expect(clear()).toBeNull();
    });

    it('empties the field, says that nothing is written any more and gives the field the keyboard; nothing is sent', () => {
      const { box, transport } = setup();
      type(box()!, 'two\nlines');
      clear()!.focus();
      fireEvent.click(clear()!);
      expect(box()!.value).toBe('');
      expect(clear()).toBeNull();
      expect(document.activeElement).toBe(box());
      expect(transport.setTyping.mock.calls).toEqual([[true], [false]]);
      expect((button(ko.send) as HTMLButtonElement).disabled).toBe(true);
      enter(box()!);
      expect(transport.sendRequest).not.toHaveBeenCalled();
    });

    it('does not take the focus from the field with a press, and leaves the requests that wait', () => {
      const view = setup();
      ask(view, 'waits');
      type(view.box()!, 'next');
      expect(fireEvent.mouseDown(clear()!)).toBe(false);
      fireEvent.click(clear()!);
      expect(view.own().map(([, text]) => text)).toEqual(['waits']);
      expect(view.transport.sendRequest).toHaveBeenCalledTimes(1);
    });

    describe('in the middle of a letter', () => {
      const compose = (field: HTMLTextAreaElement, value: string) => {
        field.focus();
        fireEvent.compositionStart(field);
        type(field, value, { isComposing: true });
      };

      it('ends the letter first, so that it does not come back', () => {
        const { box, transport } = setup();
        const field = box()!;
        compose(field, '안녕 한');
        // As browsers do: the letter is done when the field loses the keyboard.
        const ended = vi.fn(() => { fireEvent.compositionEnd(field); });
        field.addEventListener('blur', ended, { once: true });
        fireEvent.click(clear()!);
        expect(ended).toHaveBeenCalledTimes(1);
        expect([field.value, document.activeElement]).toEqual(['', field]);
        expect(transport.setTyping).toHaveBeenLastCalledWith(false);
      });

      it('drops the letter when its end comes later, and only that one', () => {
        const { box, transport } = setup();
        const field = box()!;
        compose(field, '안녕 한');
        fireEvent.click(clear()!);
        type(field, '한', { isComposing: true });
        expect(field.value).toBe('');
        expect(transport.setTyping).toHaveBeenLastCalledWith(false);
        // The browser can put it into the field without a word.
        field.value = '한';
        fireEvent.compositionEnd(field);
        expect([field.value, clear()]).toEqual(['', null]);
        compose(field, '글');
        fireEvent.compositionEnd(field);
        expect(field.value).toBe('글');
      });

      it('takes what is typed next without a letter being put together', () => {
        const { box } = setup();
        compose(box()!, '한');
        fireEvent.click(clear()!);
        type(box()!, 'a');
        expect(box()!.value).toBe('a');
      });
    });

    it('moves beside the scroll bar of the field, where that takes room', () => {
      const { box, find } = setup(); // the field is 1440 px wide inside
      const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get');
      vi.spyOn(Element.prototype, 'clientLeft', 'get').mockReturnValue(2);
      const right = () => find('.share-field')!.style.getPropertyValue('--share-clear-right');
      width.mockReturnValue(1440 + 2 * 2);
      type(box()!, 'short');
      expect(right()).toBe('');
      width.mockReturnValue(1440 + 2 * 2 + 15);
      type(box()!, 'long');
      // Past the border and the bar, with the part around it that can be pressed, too.
      expect(right()).toBe('22px');
      width.mockReturnValue(1440 + 2 * 2);
      type(box()!, 'short');
      expect(right()).toBe('');
    });

    it('is away while the field is locked, and the text stays', () => {
      const view = setup();
      type(view.box()!, 'mine');
      view.message({ ...perm, request: false, chat: true });
      expect(view.box()!.readOnly).toBe(true);
      expect(clear()).toBeNull();
      expect(view.box()!.value).toBe('mine');
      view.message({ ...perm, request: true, chat: true });
      expect(clear()).toBeTruthy();
      view.state({ phase: 'reconnecting' });
      expect(clear()).toBeNull();
    });
  });
});

describe('own requests', () => {
  it('wait, then are sent or refused with the reason in words', () => {
    vi.useFakeTimers();
    const view = setup();
    ask(view, 'one');
    expect(view.own()).toEqual([[ko.requestSending, 'one']]);
    view.result('c1', { ok: true, ref: 'rq1' });
    view.history({ id: 'rq1', text: 'one', from: 'p1', status: 'queued' });
    expect(view.own()).toEqual([[ko.requestState.queued, 'one']]);
    expect(view.note()).toContain(ko.waitingNow(1, 3));
    view.history({ id: 'rq1', text: 'one', from: 'p1', status: 'sent' });
    expect(view.own()).toEqual([[ko.requestState.sent, 'one']]);
    expect(view.spoken()).toBe('전달됨. one');
    act(() => { vi.advanceTimersByTime(6_000); });
    expect(view.own()).toEqual([]);

    ask(view, 'two');
    view.result('c2', { ok: true, ref: 'rq2' });
    view.history({ id: 'rq2', text: 'two', from: 'p1', status: 'refused', reason: 'blocked' });
    expect(view.find('.share-own')!.textContent).toContain(ko.refused.blocked);
    expect(view.spoken()).toContain(ko.refused.blocked);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(view.own()).toEqual([[ko.requestState.refused, 'two']]);
    fireEvent.click(button(ko.dismiss));
    expect(view.own()).toEqual([]);
  });

  it('that were refused can be written again', () => {
    const view = setup();
    ask(view, 'one');
    view.result('c1', { ok: false, reason: 'rate' });
    expect(view.find('.share-own')!.textContent).toContain(ko.refused.rate);
    fireEvent.click(button(ko.putBack));
    expect([view.box()!.value, view.own(), document.activeElement]).toEqual(['one', [], view.box()]);
    enter(view.box()!);
    view.result('c2', { ok: false, reason: 'a new word' });
    expect(view.own()).toEqual([[ko.requestState.refused, 'one']]);
    ask(view, 'next'); // the refused one is done with
    expect(view.own()).toEqual([[ko.requestSending, 'next']]);
  });

  it('are three at most', () => {
    const view = setup();
    for (const text of ['one', 'two', 'three', 'four']) ask(view, text);
    expect(view.transport.sendRequest).toHaveBeenCalledTimes(3);
    expect([view.note(), view.box()!.value]).toEqual([ko.waitingFull(3), 'four']);
    view.result('c1', { ok: false, reason: 'no-writer' });
    enter(view.box()!);
    expect(view.transport.sendRequest).toHaveBeenLastCalledWith('four');
  });

  it('are not certain when the connection goes before the answer', () => {
    const view = setup();
    ask(view, 'one');
    view.state({ phase: 'reconnecting' });
    expect(view.own()).toEqual([[ko.lost, 'one']]);
    expect(view.find('.share-own')!.textContent).toContain(ko.lostHint);
  });
});

describe('the history', () => {
  it('shows who sent it, that the name is self-chosen, and what became of it', () => {
    const view = setup();
    view.message(fixture.server.history);
    const rows = [...view.container.querySelectorAll('.share-request')];
    expect(rows.map(row => row.querySelector('.share-request-sender')?.textContent)).toEqual(['자동', '희성 (주인)', `지영 ${ko.commonMark}`]);
    expect(rows.map(row => row.querySelector('.share-state')?.textContent)).toEqual([undefined, undefined, ko.requestState.refused]);
    expect(rows[2].textContent).toContain(ko.refused.blocked);
  });

  it('cannot be fooled by a name that looks like the host', () => {
    const view = setup();
    view.history({ name: '희성 (주인)', common: true, status: 'sent' }, { name: '희성', host: true });
    const senders = [...view.container.querySelectorAll('.share-request-sender')];
    expect(senders.map(el => el.querySelector('.share-name')?.textContent)).toEqual(['희성 (주인)', '희성']);
    expect(senders.map(el => !!el.querySelector('.share-common'))).toEqual([true, false]);
  });

  it('puts a request into the box with a click or its button, never over what was written', () => {
    const view = setup();
    view.history({ text: 'first' }, { text: 'second' });
    const [first, second] = view.container.querySelectorAll('.share-request');
    fireEvent.click(first);
    expect([view.box()!.value, document.activeElement]).toEqual(['first', view.box()]);
    fireEvent.click(within(second as HTMLElement).getByRole('button', { name: ko.useAgain }));
    expect(view.box()!.value).toBe('second'); // nobody wrote "first"
    type(view.box()!, 'second, mine');
    fireEvent.click(first);
    expect(view.box()!.value).toBe('second, mine\nfirst');
    expect(view.transport.sendRequest).not.toHaveBeenCalled();
  });

  it('gives way to the box on a phone', () => {
    const view = setup({ width: 390, height: 844 });
    view.history({ text: 'first' });
    fireEvent.click(button(ko.panel));
    fireEvent.click(view.find('.share-request')!);
    expect([view.panel.hidden, view.box()!.value]).toEqual([true, 'first']);
  });
});

describe('people', () => {
  it('counts who is here and lists them with their marks', () => {
    const view = setup();
    expect(screen.queryByTitle(ko.people)).toBeNull();
    view.message(people);
    const count = button(`${ko.people}: 3명`);
    fireEvent.click(count);
    expect([...view.container.querySelectorAll('.share-people li')].map(el => el.textContent)).toEqual([
      '희성 (주인)', '민수 (나)', `지영 ${ko.commonMark}`,
    ]);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect([view.find('.share-people'), document.activeElement]).toEqual([null, count]);
    view.state({ phase: 'reconnecting' });
    expect(screen.queryByTitle(ko.people)).toBeNull();
  });

  it('says who writes a request, but not about unknown people or oneself', () => {
    const view = setup();
    view.message({ ...people, list: [...people.list, { id: 'p3', name: 'C' }, { id: 'p4', name: 'D' }] });
    const writing = () => view.find('.share-typing')?.textContent;
    view.message(typing);
    expect(writing()).toBe(`지영 ${ko.commonMark}${ko.typingAfter(1)}`);
    view.message({ ...typing, ids: ['p3', 'p4', 'p2'] });
    expect(writing()).toBe(`C, D${ko.andMore(1)}${ko.typingAfter(3)}`);
    for (const ids of [['p1', 'p9'], []]) {
      view.message({ ...typing, ids });
      expect(writing()).toBeUndefined();
    }
  });

  it('shows the name the host gave, also when it changes while the guest is here', () => {
    const view = setup();
    view.message({ ...hello, guest: '민수 (2)', common: true });
    view.message(perm);
    expect(view.note()).toContain(`${ko.sendAs('민수 (2)')} ${ko.commonMark}`);
    view.message({ ...people, list: [{ id: 'p1', name: '민수 (3)', common: true }] });
    expect(view.note()).toContain(ko.sendAs('민수 (3)'));
    view.message({ ...perm, request: false });
    expect(view.note()).toContain('민수 (3)');
  });
});

describe('the chat', () => {
  const open = (more: Parameters<typeof setup>[0] = {}) => {
    const view = setup(more);
    view.message(people);
    view.message(chats);
    const tab = view.find('[role=tab][id$="-chat-tab"]')!; // not by role: on a phone the panel is closed
    return {
      ...view, tab,
      field: (room: 'all' | 'host' = 'all') => screen.queryByRole('textbox', { name: ko.chatLabel[room] }) as HTMLTextAreaElement | null,
      texts: () => [...view.container.querySelectorAll('.share-chat-text')].map(el => el.textContent),
      from: (id: string, text: string, room = 'all') => view.message({ t: 'chat', item: { ...chat.item, id, text, room } }),
      room: (room: 'all' | 'host') => fireEvent.click(button(new RegExp(`^${ko.room[room]}`))),
    };
  };

  it('is a tab beside the history, only once the host speaks of it', () => {
    const { tab, panel, field, find } = open();
    expect(tab.getAttribute('aria-selected')).toBe('false');
    expect(field()).toBeNull();
    fireEvent.click(tab);
    expect(field()).toBeTruthy();
    expect(screen.queryByText(ko.historyEmpty)?.closest('[hidden]')).toBeTruthy();
    expect(panel.textContent).toContain(ko.chatNote);
    expect(find('.share-ask')!.hidden).toBe(false); // beside each other on a large screen
    fireEvent.keyDown(tab, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: ko.history }));
    cleanup();
    setup({ allow: null });
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: ko.history })).toBeTruthy();
  });

  it('never mixes the rooms, neither messages nor what is being written', () => {
    const { tab, texts, room, field, transport } = open();
    fireEvent.click(tab);
    expect(texts()).toEqual(['잠시 뒤에 시작합니다']);
    room('host');
    expect(texts()).toEqual(['잠깐 통화 가능하세요?']);
    type(field('host')!, 'secret');
    room('all');
    expect(field('all')!.value).toBe('');
    type(field('all')!, 'hello');
    enter(field('all')!);
    room('host');
    expect(field('host')!.value).toBe('secret');
    enter(field('host')!);
    expect(transport.sendChat.mock.calls).toEqual([['all', 'hello'], ['host', 'secret']]);
    expect([transport.sendRequest, transport.setTyping].map(fn => fn.mock.calls.length)).toEqual([0, 0]);
  });

  it('has the button that clears the field, for the room in view only', () => {
    const view = open();
    fireEvent.click(view.tab);
    type(view.field()!, 'to all');
    view.room('host');
    expect(screen.queryByRole('button', { name: ko.clearText })).toBeNull();
    type(view.field('host')!, 'to the host');
    fireEvent.click(button(ko.clearText));
    expect([view.field('host')!.value, document.activeElement]).toEqual(['', view.field('host')]);
    view.room('all');
    expect(view.field()!.value).toBe('to all');
    expect(view.transport.sendChat).not.toHaveBeenCalled();
  });

  describe('the button for emoji', () => {
    const toggle = () => screen.queryByRole('button', { name: ko.emoji.title }) as HTMLButtonElement | null;
    const pick = (emoji: string) => fireEvent.click(button(new RegExp(`^${emoji} `, 'u')));

    it('is beside the field of the chat, and not at the request box', () => {
      const view = open();
      expect(view.box()).toBeTruthy();
      expect(toggle()).toBeNull();
      fireEvent.click(view.tab);
      expect(view.find('.share-chat-foot .share-field + .share-emoji-toggle + .share-send')).toBeTruthy();
      expect(view.find('.share-ask .share-emoji-toggle')).toBeNull();
    });

    it('puts several where the caret is, into what is written for this room', () => {
      const view = open();
      fireEvent.click(view.tab);
      type(view.field()!, 'ab');
      view.field()!.setSelectionRange(1, 1);
      fireEvent.click(toggle()!);
      pick('😂');
      pick('😎');
      expect(view.field()!.value).toBe('a😂😎b');
      view.room('host');
      expect(screen.queryByRole('dialog', { name: ko.emoji.title })).toBeNull();
      expect(view.field('host')!.value).toBe('');
      fireEvent.click(toggle()!);
      pick('😂');
      expect(view.field('host')!.value).toBe('😂');
      view.room('all');
      expect(view.field()!.value).toBe('a😂😎b');
      enter(view.field()!);
      expect(view.transport.sendChat.mock.calls).toEqual([['all', 'a😂😎b']]);
      expect(view.transport.setTyping).not.toHaveBeenCalled();
    });

    it('puts in no more than fits, counted like the rest', () => {
      const view = open();
      fireEvent.click(view.tab);
      type(view.field()!, 'x'.repeat(1_999));
      fireEvent.click(toggle()!);
      pick('😂');
      pick('😂');
      expect(Array.from(view.field()!.value)).toHaveLength(2_000);
      expect(view.find('.share-chat-foot .share-left')!.textContent).toBe(ko.charsLeft(0));
    });

    it('is off, and its panel closed, while the field is locked or there is no connection', () => {
      const view = open();
      fireEvent.click(view.tab);
      fireEvent.click(toggle()!);
      view.message({ ...perm, chat: false });
      expect([toggle()!.disabled, view.field()!.readOnly]).toEqual([true, true]);
      expect(screen.queryByRole('dialog', { name: ko.emoji.title })).toBeNull();
      view.message(perm);
      expect([toggle()!.disabled, view.field()!.readOnly]).toEqual([false, false]);
      view.state({ phase: 'reconnecting' });
      expect([toggle()!.disabled, view.field()!.readOnly]).toEqual([true, true]);
    });
  });

  it('marks who wrote it: the host, a self-chosen name, oneself', () => {
    const { tab, message, container, room } = open();
    message(chat);
    fireEvent.click(tab);
    const heads = () => [...container.querySelectorAll('.share-chat > div > .share-person')].map(el => el.textContent);
    expect(heads()).toEqual(['희성 (주인)', `지영 ${ko.commonMark}`]);
    room('host');
    expect(heads()).toEqual(['민수 (나)']);
    expect(container.querySelectorAll('.share-chat[data-own]')).toHaveLength(1);
  });

  it('shows a name once for a group and never for oneself, and reads out who wrote each message and when', () => {
    const { tab, message, container } = open();
    fireEvent.click(tab);
    const at = new Date(2026, 4, 12, 14, 0).getTime();
    const [host, jiyoung, me] = [{ id: 'host', name: '희성', host: true }, { id: 'p2', name: '지영', common: true }, { id: 'p1', name: '민수' }];
    message({ t: 'chats', items: ([[0, host], [1, jiyoung], [2, jiyoung], [20, jiyoung], [21, me]] as const).map(([minutes, from], i) => (
      { id: `g${i}`, at: at + minutes * 60_000, room: 'all', from, text: `text ${i}` })) });
    const rows = [...container.querySelectorAll('.share-chat')];
    const seen = (selector: string) => rows.map(row => row.querySelector(selector)?.textContent?.trim() ?? null);
    expect(rows.map(row => row.querySelector('.share-chat-head .share-person')?.textContent ?? null))
      .toEqual(['희성 (주인)', `지영 ${ko.commonMark}`, null, `지영 ${ko.commonMark}`, null]);
    expect(seen('.share-chat-when').map(text => text !== null)).toEqual([true, false, false, true, false]);
    expect(rows.map(row => row.hasAttribute('data-own'))).toEqual([false, false, false, false, true]);
    expect(rows.map(row => row.hasAttribute('data-starts'))).toEqual([true, true, false, true, true]);
    expect(rows[2].textContent).toMatch(new RegExp(`^지영 ${ko.commonMark.replace(/[()]/g, '\\$&')} .*14:02text 2$`));
    expect(rows[4].textContent).toMatch(/^민수 \(나\) .*14:21text 4$/);
    expect(rows[2].querySelector('.share-chat-text')!.getAttribute('title')).toBe(new Date(at + 120_000).toLocaleString());
  });

  it('shows a message on its way, then the delivered one, or why it did not go', () => {
    const { tab, texts, field, result, from, container, spoken } = open();
    fireEvent.click(tab);
    type(field()!, 'one');
    enter(field()!);
    expect([texts().at(-1), field()!.value]).toEqual(['one', '']);
    expect(container.textContent).toContain(ko.chatSending);
    result('c1', { ok: true, ref: 'm9' });
    from('m9', 'one');
    expect(texts()).toEqual(['잠시 뒤에 시작합니다', 'one']);
    type(field()!, 'two');
    enter(field()!);
    result('c2', { ok: false, reason: 'not-allowed' });
    expect(container.querySelector('[data-failed]')?.textContent).toContain(ko.chatRefused['not-allowed']);
    expect(spoken()).toBe(ko.chatFailed);
    fireEvent.click(button(ko.putBack));
    expect([field()!.value, texts().at(-1)]).toEqual(['two', 'one']);
  });

  it('is locked with the reason while the host does not allow it, and can still be read', () => {
    const { tab, field, texts, panel, message } = open({ allow: { request: true, chat: false } });
    fireEvent.click(tab);
    expect([field(), texts().length]).toEqual([null, 1]);
    expect(panel.textContent).toContain(ko.chatLocked);
    message(perm);
    type(field()!, 'mine');
    message({ ...perm, chat: false });
    expect([field()!.readOnly, field()!.value]).toEqual([true, 'mine']);
  });

  it('counts what was not read, for each room', () => {
    const { tab, from, message, room } = open();
    const count = () => tab.querySelector('.share-count')?.textContent;
    expect(count()).toBeUndefined();
    from('m5', 'x');
    from('m6', 'y');
    from('m7', 'z', 'host');
    message({ t: 'chat', item: { ...chat.item, id: 'm8', from: { id: 'p1', name: '민수' } } });
    expect(count()).toBe('3');
    fireEvent.click(tab);
    expect(count()).toBe('1');
    expect(button(new RegExp(`^${ko.room.host}`)).textContent).toContain('1');
    room('host');
    expect(count()).toBeUndefined();
    from('m9', 'seen at once', 'host');
    expect(count()).toBeUndefined();
    fireEvent.click(button(ko.close));
    from('m10', 'later', 'host');
    expect(button(`${ko.panel} ${ko.unread(1)}`)).toBeTruthy();
  });

  it('reads out new messages of others only', () => {
    const { from, message, spoken } = open();
    expect(spoken()).toBe('');
    from('m5', 'hi');
    // Who only hears it must know as well that nobody checked the name.
    const heard = ko.newChat(`지영 (${ko.commonMark})`, 'hi');
    expect(spoken()).toBe(heard);
    message({ t: 'chat', item: { ...chat.item, id: 'm8', text: 'mine', from: { id: 'p1', name: '민수' } } });
    expect(spoken()).toBe(heard);
  });

  it('says under the field that the own name is self-chosen', () => {
    const { tab, message, find } = open();
    message({ ...hello, common: true });
    message(perm);
    message({ ...people, list: [{ id: 'p1', name: '민수', common: true }] });
    fireEvent.click(tab);
    expect(find('.share-chat-note')!.textContent).toBe(`${ko.chatNote} ${ko.sendAs('민수')} ${ko.commonMark}`);
  });

  it('shows markup as plain text, and only a plain web address can be clicked', () => {
    const { tab, from, container, texts, field } = open();
    fireEvent.click(tab);
    const html = '<img src=x onerror="alert(1)"><a href="javascript:alert(1)">y</a>';
    const address = '보세요 https://x.example@evil.example/a. javascript:alert(1)';
    from('m5', html);
    from('m6', address);
    expect(texts().slice(1)).toEqual([html, address]);
    expect(container.querySelector('.share-chat-text :is(img, a, button)')).toBeNull();

    from('m7', '문서: https://X.example/가 (3장)');
    // On its way, or not delivered: the same.
    fireEvent.change(field()!, { target: { value: 'https://y.example/a.' } });
    fireEvent.keyDown(field()!, { key: 'Enter' });
    const links = [...container.querySelectorAll<HTMLAnchorElement>('.share-chats a')];
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['https://X.example/가', 'https://x.example/%EA%B0%80'], ['https://y.example/a', 'https://y.example/a'],
    ]);
    expect(links.map(({ target, rel }) => `${target} ${rel}`)).toEqual(Array(2).fill('_blank noopener noreferrer nofollow'));
    expect(texts()[3]).toBe('문서: https://X.example/가 (3장)');
  });

  it('takes the place of the request box on a phone', () => {
    const { tab, find, field } = open({ width: 390, height: 844 });
    fireEvent.click(button(ko.panel));
    fireEvent.click(tab);
    expect([find('.share-ask')!.hidden, !!field()]).toEqual([true, true]);
    fireEvent.keyDown(field()!, { key: 'Escape' }); // leaves the field, not the sheet
    expect([find('.share-history')!.hidden, document.activeElement]).toEqual([false, tab]);
    fireEvent.keyDown(tab, { key: 'Escape' });
    expect([find('.share-history')!.hidden, find('.share-ask')!.hidden]).toEqual([true, false]);
  });

  it('is behind the menu button with the request box on a phone on its side', () => {
    const { from, find, tab } = open({ width: 844, height: 390 });
    expect(find('.share-ask')!.hidden).toBe(true);
    from('m5', 'x');
    fireEvent.click(button(`${ko.more}, ${ko.unread(1)}`));
    expect(find('.share-ask')!.hidden).toBe(false);
    fireEvent.click(tab);
    expect(find('.share-ask')!.hidden).toBe(true);
  });

  it('leaves nothing behind when the invitation ends', () => {
    const { tab, state, field, container, box } = open();
    fireEvent.click(tab);
    type(field()!, 'mine');
    type(box()!, 'mine too');
    state({ phase: 'token', reason: 'revoked' });
    expect(container.textContent).not.toMatch(/희성|지영|잠시 뒤에/);
    expect(container.querySelectorAll('.share-composer, .share-chat')).toHaveLength(0);
    expect(screen.queryByRole('tab')).toBeNull();
  });
});

describe('the keys of the page', () => {
  it('do nothing while one of the fields has the keyboard, also a locked one', () => {
    const view = setup();
    view.history({ text: 'x' });
    fireEvent.click(screen.getByRole('tab', { name: ko.chat }));
    const font = view.find('.share-font-now')!.textContent;
    const chatField = screen.getByRole('textbox', { name: ko.chatLabel.all });
    const fields = [view.box()!, chatField, view.find('input[type=search]')!];
    const pressAll = () => {
      for (const field of fields) for (const key of ['h', 'ㅗ', '+', '-', '0', 'f', '?']) expect(fireEvent.keyDown(field, { key })).toBe(true);
    };
    pressAll();
    view.message({ ...perm, request: false, chat: false });
    pressAll();
    expect([view.panel.hidden, view.find('.share-font-now')!.textContent, view.find('.share-menu')]).toEqual([false, font, null]);
    fireEvent.keyDown(screen.getByRole('region', { name: ko.screen }), { key: 'h' });
    expect(view.panel.hidden).toBe(true);
  });

  it('do nothing while the name is asked for', () => {
    const view = setup();
    expect(view.panel.hidden).toBe(false);
    view.state({ phase: 'name' });
    fireEvent.keyDown(screen.getByLabelText(ko.nameLabel), { key: 'h' });
    fireEvent.keyDown(document.body, { key: 'h' });
    expect(view.panel.hidden).toBe(false);
  });
});

describe('what the page says about requests', () => {
  it('how they are typed, under the box and only while one can be sent', () => {
    const view = setup();
    const said = view.box()!.getAttribute('aria-describedby')!.split(' ').map(id => document.getElementById(id)?.textContent);
    expect(said).toContain(ko.requestAsTyped);
    expect(view.note()).not.toContain(ko.requestAsTyped); // that line is read out with every change
    view.message({ ...perm, request: false });
    expect(view.find('.share-ask')!.textContent).not.toContain(ko.requestAsTyped);
  });

  it('why the box is locked for a guest of the invite for several people, until the host allows those too', () => {
    const view = setup({ allow: null });
    view.message({ ...hello, common: true });
    view.message({ ...perm, request: false });
    expect(view.box()).toBeNull();
    expect(view.note()).toContain(ko.requestLockedCommon);
    expect(view.note()).not.toContain(ko.requestLocked);
    view.message(perm);
    expect([!!view.box(), view.note()?.includes(ko.requestLockedCommon)]).toEqual([true, false]);
    view.message({ ...perm, request: false });
    expect([view.box()!.readOnly, view.note()?.includes(ko.requestLockedCommon)]).toEqual([true, true]);
  });

  it('the same as the host when there was no agent to take one', () => {
    expect(GUEST_STRINGS.en.refused['no-agent'].toLowerCase()).toBe(`${shareEn['share.host.reasonNoAgent']}.`);
  });
});

describe('over the real transport', () => {
  it('sends what the guest sends and nothing for every key, and stores the token nowhere but in the tab', async () => {
    const sent: string[] = [];
    const socket = { send: (data: string) => sent.push(data), close() {} } as unknown as WebSocket;
    const tokens = sessionTokenStore('a');
    const transport = createWsTransport({ url: 'ws://x.example/share/a/ws', tokens, identity: storedGuestIdentity('a'), createSocket: () => socket });
    render(<GuestShareView transport={transport} strings={ko} theme={WEB_GUEST_THEME} />);
    act(() => transport.submitToken('bbg_tok-of-t1'));
    fireEvent.change(screen.getByLabelText(ko.nameLabel), { target: { value: '민수' } });
    fireEvent.click(button(ko.nameSubmit));
    act(() => socket.onopen?.({} as Event));
    for (const msg of [hello, snapshot, perm, people, chats]) act(() => socket.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent));
    const box = screen.getByRole('textbox', { name: ko.requestLabel });
    for (let i = 1; i <= 300; i++) type(box, 'x'.repeat(i)); // a held key
    type(box, fixture.client.request.text);
    enter(box);
    const frames = sent.map(text => JSON.parse(text));
    expect(frames[0]).toMatchObject({ t: 'auth', v: 2, token: 'bbg_tok-of-t1', name: '민수' });
    expect(frames.slice(1)).toEqual([{ t: 'typing', on: true }, { t: 'typing', on: false }, fixture.client.request]);
    await act(() => new Promise<void>(resolve => { setTimeout(resolve, 350); }));
    expect(JSON.stringify({ ...localStorage })).toContain('민수');
    expect(JSON.stringify({ ...localStorage })).not.toContain('tok-of');
  });
});
