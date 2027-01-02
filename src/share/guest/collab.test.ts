// The parts of requests and chat that need no page.

import { describe, expect, it } from 'vitest';
import { removeInvisible, type ChatItem, type HistoryItem } from '../protocol';
import vectors from '../emojiVectors.json';
import { chatDisconnected, EMPTY_CHAT, markRead, unreadIn, withChat, withChatAnswer, withChats, withOutgoing } from './chat';
import { asDraft, putIn } from './draft';
import { afterDisconnect, ownRequests, withAnswer, type SentRequest } from './requests';

describe('asDraft', () => {
  it('keeps what the server takes, counted in characters', () => {
    expect(asDraft('😀'.repeat(4), 4)).toEqual({ text: '😀'.repeat(4), cut: false });
    expect(asDraft('😀'.repeat(5), 4)).toEqual({ text: '😀'.repeat(4), cut: true });
    expect(asDraft('x'.repeat(100_000), 4)).toEqual({ text: 'xxxx', cut: true });
  });

  it('puts text in without losing what was written', () => {
    const put = (old: string, filled: string | null = null) => putIn({ text: old, cut: false }, 'new', 100, filled).text;
    expect([put(''), put(' \n'), put('mine \n'), put('old', 'old'), put('old!', 'old')]).toEqual(['new', 'new', 'mine\nnew', 'new', 'old!\nnew']);
  });
});

describe('ownRequests', () => {
  const request = (id: string, text = 'x', more: Partial<SentRequest> = {}): SentRequest => ({ id, text, seen: [], ...more });
  const item = (id: string, text = 'x', more: Partial<HistoryItem> = {}): HistoryItem =>
    ({ id, at: 1, name: '민수', host: false, text, from: 'p1', status: 'queued', ...more });
  const states = (...args: Parameters<typeof ownRequests>) => ownRequests(...args).map(({ key, state, reason }) => [key, state, reason].filter(Boolean).join(' '));
  const taken = (sent: SentRequest[], id: string, ref: string) => withAnswer(sent, { t: 'result', id, ok: true, ref });

  it('goes from sending over waiting to sent or refused', () => {
    let sent = [request('c1')];
    expect(states(sent, [], 'p1')).toEqual(['c1 sending']);
    sent = taken(sent, 'c1', 'rq1');
    expect(states(sent, [], 'p1')).toEqual(['c1 queued']);
    expect(states(sent, [item('rq1')], 'p1')).toEqual(['c1 queued']);
    expect(states(sent, [item('rq1', 'x', { status: 'sent' })], 'p1')).toEqual(['c1 sent']);
    expect(states(sent, [item('rq1', 'x', { status: 'refused', reason: 'blocked' })], 'p1')).toEqual(['c1 refused blocked']);
    expect(states(withAnswer([request('c1')], { t: 'result', id: 'c1', ok: false, reason: 'rate' }), [], 'p1')).toEqual(['c1 refused rate']);
    expect(states(withAnswer([request('c1')], { t: 'result', id: 'c9', ok: false }), [], 'p1')).toEqual(['c1 sending']);
  });

  it('counts a request once when the history is faster than the answer', () => {
    const sent = [request('c1')];
    expect(states(sent, [item('rq1')], 'p1')).toEqual(['c1 queued']);
    expect(states(taken(sent, 'c1', 'rq1'), [item('rq1')], 'p1')).toEqual(['c1 queued']);
    // Two with the same words are two; one that was there before is another one.
    expect(states([request('c1'), request('c2')], [item('rq2'), item('rq1')], 'p1')).toEqual(['c1 queued', 'c2 queued']);
    expect(states([request('c1', 'x', { seen: ['rq0'] })], [item('rq0', 'x', { status: 'sent' })], 'p1')).toEqual(['c1 sending']);
  });

  it('shows what waits since before the page was opened, and nothing of other people', () => {
    const history = [item('rq3', 'c', { from: 'p2' }), item('rq2', 'b'), item('rq1', 'a'), item('rq0', 'z', { status: 'sent' })];
    expect(states([], history, 'p1')).toEqual(['rq1 queued', 'rq2 queued']);
    expect(states([], history, null)).toEqual([]);
  });

  it('says that it does not know when the connection went before the answer', () => {
    const lost = afterDisconnect([request('c1')]);
    expect(states(lost, [], 'p1')).toEqual(['c1 lost']);
    expect(states(lost, [item('rq1', 'x', { status: 'sent' })], 'p1')).toEqual(['c1 sent']); // it did arrive
    // Taken, but unknown to the host's app after a new connection: it does not wait forever.
    expect(states(afterDisconnect(taken([request('c1')], 'c1', 'rq1')), [], 'p1')).toEqual([]);
  });
});

describe('the chat log', () => {
  const chat = (id: string, room: 'all' | 'host' = 'all', from = 'p2', text = id): ChatItem => ({ id, at: 1, room, from: { id: from, name: from }, text });
  const unread = (log: typeof EMPTY_CHAT) => [unreadIn(log, 'all'), unreadIn(log, 'host')];

  it('counts what came after the first list, for each room, but not what the guest wrote', () => {
    let log = withChats(EMPTY_CHAT, [chat('a'), chat('b', 'host')], 'p1');
    expect(unread(log)).toEqual([0, 0]);
    for (const item of [chat('c'), chat('c'), chat('d', 'host'), chat('e', 'host'), chat('f', 'all', 'p1')]) log = withChat(log, item, 'p1');
    expect(log.items.map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(unread(log)).toEqual([1, 2]);
    expect(unread(markRead(log, 'host'))).toEqual([1, 0]);
    // After a new connection: what was missed is unread, what was read stays read.
    log = withChats(markRead(log, 'host'), [...log.items, chat('g', 'host')], 'p1');
    expect(unread(log)).toEqual([1, 1]);
  });

  it('keeps the last 200 of each room', () => {
    let log = withChats(EMPTY_CHAT, [chat('private', 'host')], 'p1');
    for (let i = 0; i < 205; i++) log = withChat(log, chat(`m${i}`), 'p1');
    expect(log.items).toHaveLength(201);
    expect([log.items[0].id, log.items[1].id, log.items.at(-1)!.id]).toEqual(['private', 'm5', 'm204']);
  });

  it('follows what was sent until it is there, was refused or got lost', () => {
    const base = withOutgoing(withOutgoing(EMPTY_CHAT, 'c1', 'all', 'one'), 'c2', 'host', 'two');
    expect(withChatAnswer(base, { t: 'result', id: 'c1', ok: true, ref: 'm1' }).outgoing.map(({ id }) => id)).toEqual(['c2']);
    expect(withChatAnswer(base, { t: 'result', id: 'c2', ok: false, reason: 'rate' }).outgoing[1].failed).toEqual({ reason: 'rate' });
    expect(withChatAnswer(base, { t: 'result', id: 'c9', ok: false })).toBe(base);
    const lost = chatDisconnected(base);
    expect(lost.outgoing.map(({ failed }) => failed)).toEqual(['lost', 'lost']);
    // It did arrive: in the same room only.
    expect(withChats(lost, [chat('m1', 'all', 'p1', 'one'), chat('m2', 'all', 'p1', 'two')], 'p1').outgoing.map(({ id }) => id)).toEqual(['c2']);
  });
});

describe('characters that nobody sees', () => {
  it('are known: format characters, blank letters, variation selectors, tags', () => {
    expect(removeInvisible('\u200ba\u00ad\u2800b\u3164\ufe0f\u061c\u202e\u{e0041}\u{1d173}\u{e0100}\n\tc 손님')).toBe('ab\n\tc 손님');
  });

  it('do not keep a text from being found again after the server took them out', () => {
    const arrived: HistoryItem = { id: 'rq1', at: 1, name: '민수', host: false, text: 'ab', from: 'p1', status: 'sent' };
    const sent = afterDisconnect([{ id: 'c1', text: 'a\u200db', seen: [] }]);
    expect(ownRequests(sent, [arrived], 'p1').map(({ state }) => state)).toEqual(['sent']);
    const lost = chatDisconnected(withOutgoing(EMPTY_CHAT, 'c2', 'all', 'a\ufe0fb'));
    expect(withChats(lost, [{ id: 'm1', at: 1, room: 'all', from: { id: 'p1', name: '민수' }, text: 'ab' }], 'p1').outgoing).toEqual([]);
    // What holds an emoji together is not taken out of a message, so it is part of the text.
    const heart = chatDisconnected(withOutgoing(EMPTY_CHAT, 'c3', 'all', '\u200b❤\ufe0f'));
    const found = (text: string) => withChats(heart, [{ id: 'm1', at: 1, room: 'all', from: { id: 'p1', name: '민수' }, text }], 'p1').outgoing.length === 0;
    expect([found('❤\ufe0f'), found('❤')]).toEqual([true, false]);
  });

  it('are taken out of the own text only: what the server delivered is compared as it is', () => {
    const isFound = (sent: string, text: string) => withChats(
      chatDisconnected(withOutgoing(EMPTY_CHAT, 'c1', 'all', sent)), [{ id: 'm1', at: 1, room: 'all', from: { id: 'p1', name: '민수' }, text }], 'p1',
    ).outgoing.length === 0;
    expect(vectors.filter(({ in: sent, out }) => !isFound(sent, out)).map(({ name }) => name)).toEqual([]);
    expect(isFound(' ❤\ufe0f\ufe0f \n', ' ❤\ufe0f \n')).toBe(true);
    // Of another message: this page would take the mark out of it, the server has not.
    expect(isFound('10', '1\ufe0f0')).toBe(false);
  });
});
