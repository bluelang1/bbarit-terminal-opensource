// Reactions to chat messages, as both sides of a share read them.
import { describe, expect, it, vi } from 'vitest';
import { EMOJI } from './emoji/emojiData';
import { emojiKey, isSingleEmoji } from './emojiText';
import { tauriShareApi, toChatItem } from './host/shareApi';
import { parseServerMsg, refusedReason } from './protocol';
import fixture from './protocolFixture.json';
import vectors from './reactionVectors.json';

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), handlers: [] as ((e: { payload: unknown }) => void)[] }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    expect(name).toBe('share-chat');
    tauri.handlers.push(fn);
    return () => {};
  },
}));

const parse = (value: unknown) => parseServerMsg(JSON.stringify(value));
const { hello, chats, chat, reaction } = fixture.server;

// The same table is read by the test in src-tauri/src/share/emoji.rs.
describe('isSingleEmoji', () => {
  it.each(vectors as { name: string; in: string; ok: boolean; key?: string }[])('$name', ({ in: text, ok, key }) => {
    expect(isSingleEmoji(text)).toBe(ok);
    if (key !== undefined) expect(emojiKey(text)).toBe(key);
  });

  it('takes every emoji of the panel and of the quick row, each with a key of its own', () => {
    const panel = Object.values(EMOJI).flat();
    expect(panel.length).toBeGreaterThan(300);
    expect([...panel, '👍', '❤️', '😂', '😮', '😢', '🙏'].filter(emoji => !isSingleEmoji(emoji))).toEqual([]);
    expect(new Set(panel.map(emojiKey)).size).toBe(new Set(panel).size);
  });

  it('is quick with a long text', () => {
    expect(isSingleEmoji('👍\u200d'.repeat(200_000))).toBe(false);
  });
});

describe('reactions from the server', () => {
  const [message, other] = chats.items;
  const { reactions: _reactions, ...bare } = message;
  const withReactions = (reactions: unknown) => parse({ ...chats, items: [{ ...message, reactions }, other] });

  it('reads a message and a greeting without them as before', () => {
    expect(parse(chat)).toEqual(chat);
    expect(withReactions(undefined)).toEqual({ t: 'chats', items: [bare, other] });
    const { react: _react, ...older } = hello;
    expect(parse(older)).toEqual(older);
    expect(parse({ ...hello, react: false })).toEqual(older);
    expect(parse({ ...hello, react: 'yes' })).toBeNull();
  });

  it.each<[string, unknown]>([
    ['no list', { '👍': ['p1'] }],
    ['an empty list', []],
    ['nobody', [{ emoji: '👍', by: [] }]],
    ['no emoji', [{ emoji: '', by: [{ id: 'p1', name: '민수' }] }]],
    ['a person without a name', [{ emoji: '👍', by: [{ id: 'p1' }] }]],
    ['a guest marked as the host', [{ emoji: '👍', by: [{ id: 'p1', name: '희성', host: true }] }]],
    ['the id of the host without its mark', [{ emoji: '👍', by: [{ id: 'host', name: '희성' }] }]],
    ['one that is right and one that is not', [message.reactions![0], { emoji: '👍' }]],
  ])('shows the message without its reactions: %s', (_name, reactions) => {
    expect(withReactions(reactions)).toEqual({ t: 'chats', items: [bare, other] });
  });

  it('drops fields it does not know', () => {
    const [first] = message.reactions!;
    expect(withReactions([{ ...first, html: '<b>', by: [{ ...first.by[0], key: 'x' }] }]))
      .toEqual({ t: 'chats', items: [{ ...message, reactions: [{ ...first, by: [first.by[0]] }] }, other] });
    expect(parse({ ...reaction, extra: 1 })).toEqual(reaction);
    expect(parse({ ...reaction, on: false })).toEqual({ ...reaction, on: false });
  });

  it.each<[string, object]>([
    ['no message', { ref: undefined }],
    ['no emoji', { emoji: '' }],
    ['no yes or no', { on: undefined }],
    ['nobody', { by: undefined }],
    ['a guest marked as the host', { by: { id: 'p2', name: '희성', host: true } }],
    ['the id of the host without its mark', { by: { id: 'host', name: '희성' } }],
  ])('ignores a change with %s', (_name, wrong) => {
    expect(parse({ ...reaction, ...wrong })).toBeNull();
  });

  it('keeps the reason when the message is gone', () => {
    const gone = { t: 'result', id: 'c7', ok: false, reason: 'gone' } as const;
    expect(parse(gone)).toEqual(gone);
    expect(refusedReason(gone.reason)).toBeUndefined();
  });
});

describe('the app', () => {
  const by = { id: 'p2', name: '지영', common: true };
  const item = { id: 'm1', at: 1, room: 'all', from: { id: 'p1', name: '민수' }, text: 'hi' };

  it('sends a reaction with what the command wants', async () => {
    tauri.invoke.mockResolvedValue(null);
    const args = { shareId: 's1', messageId: 'm1', emoji: '👍', on: true };
    await tauriShareApi.chatReact(args);
    expect(tauri.invoke).toHaveBeenCalledWith('share_chat_react', args);
  });

  it('tells a message, a reaction and a reload of the same event apart', async () => {
    const [onItem, onReaction, onReload] = [vi.fn(), vi.fn(), vi.fn()];
    await tauriShareApi.onChat(onItem);
    await tauriShareApi.onChatReaction(onReaction);
    await tauriShareApi.onChatReload(onReload);
    const tell = (payload: unknown) => tauri.handlers.forEach(fn => fn({ payload }));
    const change = { ref: 'm1', emoji: '👍', on: false, by };
    tell({ shareId: 's1', item });
    tell({ shareId: 's1', reaction: change });
    tell({ shareId: 's1', reload: true });
    for (const wrong of [{ ...change, on: 1 }, { ...change, ref: '' }, { ...change, by: {} }, null]) tell({ shareId: 's1', reaction: wrong });
    tell({ reaction: change });
    expect(onItem.mock.calls).toEqual([[{ shareId: 's1', item }]]);
    expect(onReaction.mock.calls).toEqual([[{ shareId: 's1', reaction: change }]]);
    expect(onReload.mock.calls).toEqual([[{ shareId: 's1' }]]);
  });

  it('reads the reactions of a message, and leaves out what it cannot read', () => {
    const good = { emoji: '👍', by: [by, { id: 'host', name: '희성', host: true }] };
    expect(toChatItem({ ...item, reactions: [good, { emoji: '😮', by: [] }, { by: [by] }, 7] })).toEqual({ ...item, reactions: [good] });
    expect(toChatItem(item)).toEqual(item);
    expect(toChatItem({ ...item, reactions: 'x' })).toEqual(item);
  });
});
