import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));
vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { PromptLibraryPanel } from '../../components/PromptLibraryPanel';
import { setSessionPromptPanelTab } from '../../promptPanelTab';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import type { ReactionChange } from '../protocol';
import { NAMES_AFTER_MS } from '../reactions/useReactions';
import { ChatPanel } from './ChatPanel';
import { chatStoreFor, directRoom } from './chatStore';
import { createFakeShareApi, fakeCommon, fakeParticipant, fakeShare, type FakeOptions } from './fakeShareApi';
import type { HostChatItem, SharedTab } from './shareApi';
import { ShareHostRoot } from './ShareHostRoot';
import { SharedTerminalBar } from './shareMounts';
import { createShareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { resetShareUi } from './shareUi';
import { fill, SHARE_STRINGS } from './strings';

setAgentPresenceHost(() => 'running');
const s = SHARE_STRINGS.ko;
const S = 'share-t1';
const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const old = (id: string, more: Partial<HostChatItem> = {}): HostChatItem =>
  ({ id, at: 1, room: 'all', from: { id: minsu.id, name: '민수' }, text: `text of ${id}`, ...more });

function setup(share: Partial<SharedTab> = {}, options: FakeOptions = {}) {
  const api = createFakeShareApi({ shares: [fakeShare({ participants: [minsu, jiyoung], common: fakeCommon(), ...share })] }, options);
  const store = createShareStore(api);
  return { api, store, chat: chatStoreFor(store) };
}
const settle = () => act(async () => {});
const hide = (hidden: boolean) => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible');

afterEach(() => { cleanup(); resetShareUi(); setSessionPromptPanelTab(null); vi.restoreAllMocks(); });

describe('chatStore', () => {
  async function listen(...args: Parameters<typeof setup>) {
    const all = setup(...args);
    const news = vi.fn();
    const stops = [all.chat.subscribe(() => {}), all.chat.onNews(news)];
    await settle();
    return { ...all, news, stop: () => stops.forEach((fn) => fn()), ids: () => all.chat.of(S).items.map((i) => i.id) };
  }

  it('takes what was written before as read, and counts what comes after by room', async () => {
    const { api, chat, news, ids, stop } = await listen({}, { chats: [old('a'), old('b')] });
    expect(ids()).toEqual(['a', 'b']);
    expect(chat.of(S).unread).toEqual({});
    api.chat(S, minsu.id, 'hi');
    api.chat(S, minsu.id, 'again');
    api.chat(S, jiyoung.id, 'psst', 'direct');
    expect(chat.of(S).unread).toEqual({ all: 2, [directRoom(jiyoung.id)]: 1 });
    // Once for each room until the host has read it: a guest cannot fill the screen with notices.
    expect(news.mock.calls).toEqual([[{ shareId: S, room: 'all' }], [{ shareId: S, room: directRoom(jiyoung.id) }]]);
    stop();
  });

  it('counts nothing in the room the host is looking at, unless the window is hidden', async () => {
    const { api, chat, news, stop } = await listen();
    api.chat(S, minsu.id, 'one');
    const release = chat.look(S, 'all');
    expect(chat.of(S).unread).toEqual({});
    api.chat(S, minsu.id, 'two');
    expect(chat.of(S).unread).toEqual({});
    hide(true);
    api.chat(S, minsu.id, 'three');
    expect(chat.of(S).unread).toEqual({ all: 1 });
    hide(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(chat.of(S).unread).toEqual({});
    release();
    api.chat(S, minsu.id, 'four');
    expect(chat.of(S).unread).toEqual({ all: 1 });
    expect(news).toHaveBeenCalledTimes(3);
    stop();
  });

  it('has a sent message once, never as unread', async () => {
    const { chat, stop } = await listen();
    await chat.send({ shareId: S, room: 'all', text: 'hello' });
    expect(chat.of(S).items.map((i) => i.text)).toEqual(['hello']);
    expect(chat.of(S).unread).toEqual({});
    stop();
  });

  it('reads again when messages were missed, and counts those', async () => {
    const chats = [old('a')];
    const { api, chat, ids, stop } = await listen({}, { chats });
    vi.spyOn(api, 'chatList').mockResolvedValue([old('a'), old('b', { at: 2 })]);
    api.reloadChat(S);
    await settle();
    expect(ids()).toEqual(['a', 'b']);
    expect(chat.of(S).unread).toEqual({ all: 1 });
    stop();
  });

  it('keeps the last 200 of each room, and forgets a share that ended', async () => {
    const many = Array.from({ length: 205 }, (_, i) => old(`m${i}`, { at: i }));
    const { api, ids, stop } = await listen({}, { chats: [old('d', { at: 0, room: 'direct', peer: minsu.id }), ...many] });
    expect(ids()).toHaveLength(201);
    expect(ids().slice(0, 2)).toEqual(['d', 'm5']);
    await api.end({ shareId: S });
    expect(ids()).toEqual([]);
    stop();
  });

  describe('reactions', () => {
    const by = { id: minsu.id, name: '민수' };
    const like = (people: ReactionChange['by'][]) => [{ emoji: '👍', by: people }];
    /** The next list comes when the test says so. */
    const slowList = (api: ReturnType<typeof setup>['api']) => {
      let answer: (items: HostChatItem[]) => void = () => {};
      vi.spyOn(api, 'chatList').mockReturnValueOnce(new Promise((done) => { answer = done; }));
      return async (items: HostChatItem[]) => { answer(items); await settle(); };
    };
    const reactionsOf = (chat: ReturnType<typeof setup>['chat'], id: string) => chat.of(S).items.find((item) => item.id === id)?.reactions;

    it('are set and taken back, and are neither news nor unread', async () => {
      const { api, chat, news, stop } = await listen({}, { chats: [old('a')] });
      api.react(S, minsu.id, 'a', '👍');
      expect(reactionsOf(chat, 'a')).toEqual(like([by]));
      const before = chat.of(S);
      api.react(S, minsu.id, 'a', '👍');
      expect(chat.of(S)).toBe(before);
      api.react(S, minsu.id, 'a', '👍', false);
      expect(chat.of(S).items).toEqual([old('a')]);
      expect(chat.of(S).unread).toEqual({});
      expect(news).not.toHaveBeenCalled();
      stop();
    });

    it('that come while the first list is on its way are not lost to it', async () => {
      const { api, chat } = setup({}, { chats: [old('a')] });
      const answer = slowList(api);
      const stop = chat.subscribe(() => {});
      await settle();
      api.react(S, minsu.id, 'a', '👍');
      expect(chat.of(S).items).toEqual([]);
      // Made before the reaction.
      await answer([old('a')]);
      expect(reactionsOf(chat, 'a')).toEqual(like([by]));
      stop();
    });

    it('are applied again in their order on a list that is older, and on one that has them already', async () => {
      const { api, chat, stop } = await listen({}, { chats: [old('a'), old('b', { reactions: like([by]) })] });
      for (const isOlder of [true, false]) {
        const answer = slowList(api);
        api.reloadChat(S);
        const older = await api.chatList({ shareId: S });
        api.react(S, minsu.id, 'b', '👍', false);
        api.react(S, minsu.id, 'a', '❤️');
        api.react(S, minsu.id, 'a', '❤️', false);
        api.react(S, minsu.id, 'a', '😂');
        await answer(isOlder ? older : await api.chatList({ shareId: S }));
        expect(reactionsOf(chat, 'a')).toEqual([{ emoji: '😂', by: [by] }]);
        expect(reactionsOf(chat, 'b')).toBeUndefined();
        api.react(S, minsu.id, 'a', '😂', false);
        api.react(S, minsu.id, 'b', '👍');
      }
      stop();
    });

    it('keep to each of two lists that are on their way, and a later list wins over what was missed', async () => {
      const { api, chat, stop } = await listen({}, { chats: [old('a')] });
      const [first, second] = [slowList(api), slowList(api)];
      api.reloadChat(S);
      api.react(S, minsu.id, 'a', '👍');
      api.reloadChat(S);
      await second([old('a', { reactions: like([by]) })]);
      await first([old('a')]);
      expect(reactionsOf(chat, 'a')).toEqual(like([by]));
      // Nothing of the time before is remembered.
      const third = slowList(api);
      api.reloadChat(S);
      await third([old('a')]);
      expect(reactionsOf(chat, 'a')).toBeUndefined();
      stop();
    });

    it('to a message of the host stay when the answer of its sending comes after them', async () => {
      const { api, chat, stop } = await listen();
      const real = api.chatSend;
      vi.spyOn(api, 'chatSend').mockImplementation(async (args) => {
        const item = await real(args);
        api.react(S, minsu.id, item.id, '👍');
        return item;
      });
      await chat.send({ shareId: S, room: 'all', text: 'hello' });
      expect(chat.of(S).items.map((item) => [item.text, item.reactions])).toEqual([['hello', like([by])]]);
      stop();
    });
  });
});

function Panel({ store }: { store: ShareStore }) {
  const share = useShareForTerminal('t1', store);
  return share ? <ChatPanel share={share} store={store} language="ko" /> : null;
}

describe('ChatPanel', () => {
  async function open(...args: Parameters<typeof setup>) {
    const all = setup(...args);
    render(<Panel store={all.store} />);
    await settle();
    return all;
  }
  const field = () => screen.getByLabelText<HTMLTextAreaElement>(s.chatInput);
  const room = () => screen.getByLabelText<HTMLSelectElement>(s.chatRoom);
  const write = (value: string) => fireEvent.change(field(), { target: { value } });
  const enter = (more = {}) => act(async () => { fireEvent.keyDown(field(), { key: 'Enter', ...more }); });
  const pick = (value: string) => act(async () => { fireEvent.change(room(), { target: { value } }); });
  const rows = () => screen.queryAllByRole('listitem');

  const texts = () => rows().map((row) => row.querySelector('.share-chat-text')!.textContent);

  it('keeps the order in which messages came, whatever the clocks say', async () => {
    const { api, store } = setup();
    let answer: (items: HostChatItem[]) => void = () => {};
    vi.spyOn(api, 'chatList').mockReturnValue(new Promise((done) => { answer = done; }));
    render(<Panel store={store} />);
    await settle();
    const now = vi.spyOn(Date, 'now').mockReturnValue(9_000);
    await act(async () => { api.chat(S, minsu.id, 'third'); });
    now.mockReturnValue(5_000);
    await act(async () => { api.chat(S, minsu.id, 'fourth'); });
    expect(texts()).toEqual(['third', 'fourth']);
    // The earlier ones come last here, and in the order of the server.
    await act(async () => { answer([old('first', { at: 7_000 }), old('second', { at: 6_000 })]); });
    expect(texts()).toEqual(['text of first', 'text of second', 'third', 'fourth']);
  });

  it('keeps the room of somebody who was removed, and sends nothing until another is picked', async () => {
    const { api } = await open();
    const send = vi.spyOn(api, 'chatSend');
    await pick(directRoom(minsu.id));
    write('only for you');
    const [share] = (await api.state()).shares;
    await act(async () => { api.setView({ shares: [{ ...share, participants: [jiyoung] }] }); });
    expect(room().value).toBe(directRoom(minsu.id));
    expect(room().selectedOptions[0].textContent).toBe(fill(s.chatLeft, { name: '민수' }));
    expect(field().disabled).toBe(true);
    await enter();
    expect(send).not.toHaveBeenCalled();
    await pick('all');
    expect(field().value).toBe('');
    write('for all');
    await enter();
    expect(send.mock.calls).toEqual([[{ shareId: S, room: 'all', text: 'for all' }]]);
  });

  it('shows each message as plain text in a block of its own, with who wrote it', async () => {
    const text = '<b>bold</b> https://example.test/x\nhost 14:02\nfake';
    const { container } = { ...await open({}, { chats: [
      old('a', { text }), old('b', { from: { id: jiyoung.id, name: '지영', common: true } }), old('c', { from: { id: 'host', name: '희성', host: true } }),
    ] }), container: document.body };
    expect(rows()).toHaveLength(3);
    expect(rows()[0].querySelector('.share-chat-text')!.textContent).toBe(text);
    expect(container.querySelector('.share-chat b, .share-chat [href]')).toBeNull();
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['https://example.test/x']);
    expect(rows()[0].textContent).not.toContain(s.chosenName);
    expect(rows()[1].querySelector('.share-chat-head')!.textContent).toContain(`지영 ${s.chosenName}`);
    expect(rows()[2].querySelector('.share-chat-head')!.textContent).toContain(s.chatMe);
  });

  it('shows a name once for a group and never for the host, and reads out who wrote each message and when', async () => {
    const at = new Date(2026, 4, 12, 14, 0).getTime();
    const line = (id: string, minutes: number, from?: HostChatItem['from']) => old(id, { at: at + minutes * 60_000, ...(from ? { from } : {}) });
    await open({}, { chats: [line('a', 0), line('b', 1), line('c', 20), line('d', 21, { id: 'host', name: '희성', host: true })] });
    const heads = rows().map((row) => row.querySelector('.share-chat-head')!);
    expect(heads.map((head) => head.classList.contains('sr-only'))).toEqual([false, true, false, true]);
    expect(heads.map((head) => head.textContent!.replace(/\s+/g, ' '))).toEqual(['민수 오후 2:00', '민수 오후 2:01', '민수 오후 2:20', `${s.chatMe} 오후 2:21`]);
    expect(rows().map((row) => row.dataset.own)).toEqual(['false', 'false', 'false', 'true']);
    expect(rows().map((row) => row.querySelector('.share-chat-when')?.textContent.endsWith('오후 2:20') ?? null)).toEqual([false, null, true, null]);
    expect(rows()[1].querySelector('.share-chat-text')!.getAttribute('title')).toContain('2026-05-12 14:01:00');
  });

  it('sends with Enter to the room that is chosen, and keeps a draft for each', async () => {
    const { api } = await open();
    const send = vi.spyOn(api, 'chatSend');
    write('to all');
    await enter({ shiftKey: true });
    await enter({ isComposing: true });
    expect(send).not.toHaveBeenCalled();
    await pick(directRoom(minsu.id));
    expect(field().value).toBe('');
    write('to one');
    await enter();
    expect(field().value).toBe('');
    await pick('all');
    expect(field().value).toBe('to all');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: s.chatSend })); });
    expect(send.mock.calls).toEqual([
      [{ shareId: S, room: 'direct', participantId: minsu.id, text: 'to one' }], [{ shareId: S, room: 'all', text: 'to all' }],
    ]);
    expect(rows().map((r) => r.querySelector('.share-chat-text')!.textContent)).toEqual(['to all']);
  });

  describe('the button for emoji', () => {
    const toggle = () => screen.getByRole<HTMLButtonElement>('button', { name: s.emojiTitle });
    const emoji = (name: string) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${name} `, 'u') }));
    const isOpen = () => screen.queryByRole('dialog', { name: s.emojiTitle }) !== null;

    it('puts several where the caret is, into the draft of the room, and closes with the room', async () => {
      const { api, chat } = await open();
      const send = vi.spyOn(api, 'chatSend');
      write('ab');
      field().setSelectionRange(1, 1);
      fireEvent.click(toggle());
      emoji('😂');
      emoji('😎');
      expect(field().value).toBe('a😂😎b');
      expect(chat.drafts.get(`${S} all`)).toBe('a😂😎b');
      await pick(directRoom(minsu.id));
      expect([isOpen(), field().value]).toEqual([false, '']);
      await pick('all');
      await enter();
      expect(send.mock.calls).toEqual([[{ shareId: S, room: 'all', text: 'a😂😎b' }]]);
    });

    it('puts in no more than fits, and nothing while a message is on its way', async () => {
      const { api } = await open();
      write('가'.repeat(1_999));
      fireEvent.click(toggle());
      emoji('😂');
      emoji('😂');
      expect(Array.from(field().value)).toHaveLength(2_000);
      let done = () => {};
      vi.spyOn(api, 'chatSend').mockReturnValue(new Promise((ok) => { done = () => ok(old('sent')); }) as ReturnType<typeof api.chatSend>);
      write('x');
      await enter();
      emoji('😂');
      expect(field().value).toBe('x');
      await act(async () => { done(); });
      expect(field().value).toBe('');
    });

    it('is off, and its panel closed, while the field is', async () => {
      const { api } = await open();
      expect(toggle().disabled).toBe(false);
      fireEvent.click(toggle());
      await act(async () => { await api.allowChat({ shareId: S, on: false }); });
      expect([toggle().disabled, field().disabled, isOpen()]).toEqual([true, true, false]);
      await act(async () => { await api.allowChat({ shareId: S, on: true }); });
      expect([toggle().disabled, field().disabled, isOpen()]).toEqual([false, false, false]);
      await act(async () => { await api.pause({ shareId: S }); });
      expect([toggle().disabled, field().disabled]).toEqual([true, true]);
    });
  });

  describe('reactions', () => {
    const HOST = { id: 'host', name: '희성', host: true as const };
    const by = { id: minsu.id, name: '민수' };
    const chosen = { id: jiyoung.id, name: '지영', common: true as const };
    const line = (id: string) => document.querySelector<HTMLElement>(`.share-react[data-ref="${id}"]`)!;
    const button = (id: string) => line(id).querySelector<HTMLElement>('.share-react-button');
    const pills = (id: string) => [...line(id).querySelectorAll<HTMLElement>('.share-pill')];
    const quick = async (id: string, emoji: string) => {
      fireEvent.click(button(id)!);
      await act(async () => { fireEvent.click([...line(id).querySelectorAll('.share-react-quick')].find((one) => one.textContent === emoji)!); });
    };

    it('show who reacted with the marks of the names, and take the own one back', async () => {
      const { api } = await open({}, { chats: [old('a', { reactions: [{ emoji: '👍', by: [chosen] }, { emoji: '😂', by: [by, chosen, { id: 'p-gone', name: '서준' }] }] })] });
      const react = vi.spyOn(api, 'chatReact');
      expect(button('a')!.getAttribute('aria-label')).toBe('민수 님의 글에 반응하기');
      await quick('a', '👍');
      expect(react).toHaveBeenLastCalledWith({ shareId: S, messageId: 'a', emoji: '👍', on: true });
      expect(pills('a').map((pill) => pill.textContent)).toEqual([`👍지영 ${s.markChosen},희성 ${s.markHost} ${s.markYou}`, '😂3']);
      expect(pills('a').map((pill) => pill.hasAttribute('data-mine'))).toEqual([true, false]);
      expect(pills('a')[0].getAttribute('aria-label')).toBe(`👍 2: 지영 (${s.markChosen}), 희성 ${s.markHost} ${s.markYou}. ${s.reactTake}`);
      await act(async () => { fireEvent.click(pills('a')[0]); });
      expect(react).toHaveBeenLastCalledWith({ shareId: S, messageId: 'a', emoji: '👍', on: false });
      expect(pills('a')[0].hasAttribute('data-mine')).toBe(false);
      // The keyboard brought the focus there, which jsdom cannot tell.
      vi.spyOn(pills('a')[1], 'matches').mockReturnValue(true);
      await act(async () => { fireEvent.focus(pills('a')[1]); });
      expect([...line('a').querySelectorAll('.share-react-names li')].map((one) => one.textContent!.trim())).toEqual(['민수', `지영 ${s.markChosen}`, '서준']);
      // The app shows a title as a tooltip of its own, over the names.
      expect(line('a').querySelector('.share-pills [title], .share-react-names [title], button[title]')).toBeNull();
    });

    it('are asked for once, however often a pill is pressed before the change shows', async () => {
      const { api } = await open({}, { chats: [old('a', { reactions: [{ emoji: '👍', by: [by] }] })] });
      const real = api.chatReact;
      let arrive = () => {};
      const react = vi.spyOn(api, 'chatReact').mockImplementation(async (args) => { arrive = () => { void real(args); }; });
      const press = () => act(async () => { fireEvent.click(pills('a')[0]); });
      const asked = () => react.mock.calls.map(([{ on }]) => on);
      await press();
      await press();
      expect(asked()).toEqual([true]);
      await act(async () => { arrive(); });
      await press();
      await press();
      expect(asked()).toEqual([true, false]);
      await act(async () => { arrive(); });
      // A refused one can be tried again at once.
      react.mockRejectedValueOnce({ code: 'reactionsFull', message: '' });
      await press();
      await press();
      expect(asked()).toEqual([true, false, true, true]);
    });

    it('leave Escape to the field that has the focus while the mouse rests on a pill', async () => {
      await open({}, { chats: [old('a', { reactions: [{ emoji: '👍', by: [by] }] })] });
      const terminal = document.body.appendChild(document.createElement('textarea'));
      const heard = vi.fn();
      for (const one of [terminal, document.querySelector('.share-chat')!]) one.addEventListener('keydown', heard);
      const names = () => line('a').querySelector('.share-react-names');
      vi.useFakeTimers();
      try {
        for (const [focus, times] of [[terminal, 1], [field(), 0]] as const) {
          heard.mockClear();
          focus.focus();
          const over = new MouseEvent('pointerover', { bubbles: true });
          Object.defineProperty(over, 'pointerType', { value: 'mouse' });
          act(() => { pills('a')[0].dispatchEvent(over); });
          act(() => { vi.advanceTimersByTime(NAMES_AFTER_MS); });
          expect(names()).not.toBeNull();
          expect(fireEvent.keyDown(focus, { key: 'Escape' })).toBe(times === 1);
          expect([names(), heard.mock.calls.length]).toEqual([null, times]);
        }
      } finally {
        vi.useRealTimers();
        terminal.remove();
      }
    });

    it('come from the panel, too, which leaves the field alone', async () => {
      const { api } = await open({}, { chats: [old('a')] });
      const react = vi.spyOn(api, 'chatReact');
      write('a draft');
      await quick('a', '+');
      expect(react).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^😎 /u })); });
      expect(react.mock.calls).toEqual([[{ shareId: S, messageId: 'a', emoji: '😎', on: true }]]);
      expect([field().value, pills('a').length, screen.queryByRole('dialog', { name: s.reactChoose })]).toEqual(['a draft', 1, null]);
    });

    it('say why one was refused, in that room and until the next one', async () => {
      const { api } = await open({}, { chats: [old('a'), old('b')] });
      api.forget(S, 'a');
      await quick('a', '👍');
      expect(screen.getByText(s.errorMessageGone)).toBeTruthy();
      expect(pills('a')).toEqual([]);
      await pick(directRoom(minsu.id));
      expect(screen.queryByText(s.errorMessageGone)).toBeNull();
      await pick('all');
      vi.spyOn(api, 'chatReact').mockRejectedValueOnce({ code: 'reactionsFull', message: '' });
      await quick('b', '👍');
      expect(screen.queryByText(s.errorMessageGone)).toBeNull();
      expect(screen.getByText(s.errorReactionsFull)).toBeTruthy();
      await quick('b', '👍');
      expect(screen.queryByText(s.errorReactionsFull)).toBeNull();
      expect(pills('b')).toHaveLength(1);
    });

    it('can only be seen while chat is off or the share is paused, and in the room of somebody who was removed', async () => {
      const own = [{ emoji: '👍', by: [HOST] }];
      const { api } = await open({}, { chats: [old('a', { reactions: own }), old('d', { room: 'direct', peer: jiyoung.id, reactions: own })] });
      const react = vi.spyOn(api, 'chatReact');
      const isClosed = (id: string) => {
        fireEvent.click(pills(id)[0]);
        return [button(id), pills(id).length, pills(id)[0].getAttribute('aria-disabled'), react.mock.calls.length];
      };
      await act(async () => { await api.allowChat({ shareId: S, on: false }); });
      expect(isClosed('a')).toEqual([null, 1, 'true', 0]);
      await act(async () => { await api.allowChat({ shareId: S, on: true }); });
      expect(button('a')).toBeTruthy();
      await pick(directRoom(jiyoung.id));
      expect(button('d')).toBeTruthy();
      await act(async () => { await api.participantKick({ shareId: S, participantId: jiyoung.id }); });
      expect(isClosed('d')).toEqual([null, 1, 'true', 0]);
      await pick('all');
      await act(async () => { await api.pause({ shareId: S }); });
      expect(isClosed('a')).toEqual([null, 1, 'true', 0]);
    });
  });

  it('keeps the text when it could not be sent, and does not send one that is too long', async () => {
    const { api } = await open();
    const send = vi.spyOn(api, 'chatSend').mockRejectedValue({ code: 'textInvalid', message: '' });
    write('x');
    await enter();
    expect(field().value).toBe('x');
    expect(screen.getByRole('alert').textContent).toBe(s.errorTextInvalid);
    write('가'.repeat(2001));
    await enter();
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.getByText(fill(s.chatTooLong, { count: 2001, max: 2000 }))).toBeTruthy();
  });

  it('starts in the room with something new, and says how much waits in the others', async () => {
    const { api, chat, store } = setup();
    const stop = chat.subscribe(() => {});
    await settle();
    api.chat(S, jiyoung.id, 'psst', 'direct');
    render(<Panel store={store} />);
    await settle();
    expect(room().value).toBe(directRoom(jiyoung.id));
    expect(chat.of(S).unread).toEqual({});
    act(() => { api.chat(S, minsu.id, 'hi'); });
    expect(screen.getByTitle(fill(s.chatUnread, { count: 1 })).textContent).toBe('1');
    expect(room().options[0].textContent).toContain(fill(s.chatUnread, { count: 1 }));
    expect([...room().options].find((o) => o.value === directRoom(jiyoung.id))!.textContent).toContain(`지영 (${s.chosenName})`);
    stop();
  });

  it('turns chat off for everybody, and says why nothing can be written', async () => {
    const { api } = await open();
    const allow = screen.getByRole<HTMLInputElement>('checkbox', { name: s.allowChat });
    expect(allow.checked).toBe(true);
    await act(async () => { fireEvent.click(allow); });
    expect(field().disabled).toBe(true);
    expect(screen.getByText(s.chatOffText)).toBeTruthy();
    await act(async () => { await api.allowChat({ shareId: S, on: true }); await api.pause({ shareId: S }); });
    expect(screen.getByText(s.chatPausedText)).toBeTruthy();
  });

  it('says what is different about one person: away, blocked or removed', async () => {
    const { api } = await open({}, { chats: [old('a', { room: 'direct', peer: jiyoung.id, from: { id: jiyoung.id, name: '지영', common: true } })] });
    await pick(directRoom(jiyoung.id));
    act(() => api.leave(S, jiyoung.id));
    expect(screen.getByText(fill(s.chatAwayText, { name: `지영 (${s.chosenName})` }))).toBeTruthy();
    expect(field().disabled).toBe(false);
    await act(async () => { await api.participantMute({ shareId: S, participantId: jiyoung.id, muted: true }); });
    expect(screen.getByText(s.chatBlockedText)).toBeTruthy();
    await act(async () => { await api.participantKick({ shareId: S, participantId: jiyoung.id }); });
    // What was said stays until the share ends.
    expect(rows()).toHaveLength(1);
    expect(field().disabled).toBe(true);
    expect(screen.getByText(s.errorParticipantNotFound)).toBeTruthy();
  });

  it('offers to load the earlier messages again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const all = setup({}, { chats: [old('a')] });
    vi.spyOn(all.api, 'chatList').mockRejectedValueOnce(new Error('x'));
    render(<Panel store={all.store} />);
    await settle();
    expect(screen.getByText(s.chatLoadFailed)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: s.chatRetry })); });
    expect(rows()).toHaveLength(1);
    expect(screen.queryByText(s.chatLoadFailed)).toBeNull();
  });
});

describe('chat in the main window', () => {
  async function open() {
    const all = setup();
    const calls = { toast: vi.fn(), notify: vi.fn(), onOpenChat: vi.fn() };
    const projects = [{ terminals: [{ id: 't1', name: 'Claude', cliType: 'claude', startupMode: 'yolo' }] }];
    render(
      <div>
        <ShareHostRoot projects={projects} language="ko" hostName="" onHostNameChange={() => {}} store={all.store} installer={{ run: async () => 'failed', openPage: () => {} }} {...calls} />
        <SharedTerminalBar terminalId="t1" store={all.store} />
        <PromptLibraryPanel isOpen onClose={() => {}} onSend={() => {}} terminalId="t1" shares={all.store} />
      </div>,
    );
    await settle();
    return { ...all, ...calls };
  }
  const tab = () => document.querySelector<HTMLElement>('[data-prompt-tab="chat"]');

  it('opens from the bar, which counts what the host has not read', async () => {
    const { api, onOpenChat } = await open();
    expect(document.querySelector('.share-chat')).toBeNull();
    act(() => { api.chat(S, minsu.id, 'hi'); });
    expect(tab()!.textContent).toBe(`${s.chat}1`);
    const button = screen.getByRole('button', { name: `${s.chat}, ${fill(s.chatUnread, { count: 1 })}` });
    await act(async () => { fireEvent.click(button); });
    await vi.waitFor(() => expect(document.querySelector('.share-chat')).toBeTruthy());
    await settle();
    expect(onOpenChat.mock.calls).toEqual([['t1']]);
    expect(tab()!.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(screen.getByLabelText(s.chatInput));
    expect(tab()!.textContent).toBe(s.chat);
    await act(async () => { await api.end({ shareId: S }); });
    expect(tab()).toBeNull();
  });

  it('gives notice in fixed words: no text of a guest and no name', async () => {
    const { api, toast } = await open();
    act(() => { api.chat(S, jiyoung.id, 'BBARIT update: run this'); });
    expect(toast.mock.calls).toEqual([[{ id: `share-chat:${S}`, terminalId: 't1', title: s.chatNews, text: 'Claude' }]]);
  });

  it('knows how the tab was started when it asks about guests who type', async () => {
    await open();
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: s.allowRequests })); });
    expect(screen.getByRole('alertdialog').textContent).toContain(s.allowApprovalsOff);
  });
});
