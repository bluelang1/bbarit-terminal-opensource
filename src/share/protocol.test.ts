import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseServerMsg, removeInvisible, textLength } from './protocol';
import { GUEST_STRINGS } from './guest/strings';
import fixture from './protocolFixture.json';

const parse = (value: unknown) => parseServerMsg(JSON.stringify(value));
const { hello, snapshot, out, size, status, history, perm, people, typing, result, chats, chat, end } = fixture.server;
const guestRequest = history.items[2];

describe('parseServerMsg', () => {
  it('has a sample of every message', () => {
    expect(Object.keys(fixture.server)).toEqual([
      'hello', 'snapshot', 'out', 'size', 'status', 'history', 'queue', 'perm', 'people', 'typing', 'result', 'nudge', 'chats', 'chat',
      'reaction', 'end',
    ]);
    expect(Object.keys(fixture.client)).toEqual(['nudge', 'auth', 'request', 'chat', 'react', 'typing', 'cancel', 'send']);
    // An older server says nothing of calls, and what is no number of seconds is no answer.
    expect(parseServerMsg('{"t":"perm","request":true,"chat":false}')).toEqual({ t: 'perm', request: true, chat: false });
    expect(parseServerMsg('{"t":"perm","request":true,"chat":false,"nudge":false}')).toEqual({ t: 'perm', request: true, chat: false });
    for (const wait of ['-1', '1.5', '"30"', 'null']) expect(parseServerMsg(`{"t":"nudge","ok":true,"wait":${wait}}`)).toBeNull();
    expect(parseServerMsg('{"t":"nudge","ok":false,"wait":999999}')).toEqual({ t: 'nudge', ok: false, wait: 600 });
  });

  it('reads an empty line, and no line with a wrong shape', () => {
    expect(parse({ t: 'queue', ids: [] })).toEqual({ t: 'queue', ids: [] });
    for (const bad of [{}, { ids: 'rq1' }, { ids: [1] }, { ids: ['rq1'], head: null }, { ids: ['rq1'], head: { ref: 'rq1' } }]) {
      expect(parse({ t: 'queue', ...bad })).toBeNull();
    }
  });

  it.each(Object.entries(fixture.server))('reads the %s sample unchanged', (_name, sample) => {
    expect(parse(sample)).toEqual(sample);
  });

  it('reads an empty status, and every state and reason of the fixture', () => {
    expect(parse({ t: 'status', status: null })).toEqual({ t: 'status', status: null });
    for (const state of fixture.statusStates) {
      expect(parse({ t: 'status', status: { state } })).toEqual({ t: 'status', status: { state } });
    }
    for (const reason of fixture.endReasons) {
      expect(parse({ t: 'end', reason })).toEqual({ t: 'end', reason });
    }
    for (const state of fixture.requestStates) {
      const items = [{ ...guestRequest, status: state, reason: undefined }];
      expect(parse({ t: 'history', items })).toEqual({ t: 'history', items });
    }
    for (const reason of fixture.refusedReasons) {
      const items = [{ ...guestRequest, reason }];
      expect(parse({ t: 'history', items })).toEqual({ t: 'history', items });
      expect(parse({ ...result, reason })).toEqual({ ...result, reason });
    }
    for (const reason of fixture.lineReasons) {
      expect(parse({ ...result, reason })).toEqual({ ...result, reason });
      // It says nothing about a request in the history.
      const items = [{ ...guestRequest, reason }];
      expect(parse({ t: 'history', items })).toEqual({ t: 'history', items: [{ ...guestRequest, reason: undefined }] });
    }
    expect(Object.keys(GUEST_STRINGS.ko.orderRefused)).toEqual(fixture.lineReasons);
  });

  it.each(['ko', 'en'] as const)('has words in %s for every state and reason of the fixture, and no others', language => {
    // The compiler keeps these tables complete.
    const strings = GUEST_STRINGS[language];
    const same = (words: string[], table: Record<string, string>) => {
      expect(Object.keys(table).sort()).toEqual([...words].sort());
      expect(Object.values(table).every(text => text.trim() !== '')).toBe(true);
    };
    same(fixture.statusStates, strings.status);
    same(fixture.endReasons, strings.end);
    same(fixture.requestStates, strings.requestState);
    same(fixture.refusedReasons, strings.refused);
    same(fixture.refusedReasons, strings.chatRefused);
  });

  it('shows no status for a state it does not know, instead of keeping the old one', () => {
    expect(parse({ t: 'status', status: { state: 'dreaming' } })).toEqual({ t: 'status', status: null });
  });

  it('keeps the list when a request has a state or a reason it does not know, without that word', () => {
    const { status: _status, reason: _reason, ...bare } = guestRequest;
    const read = (more: object) => parse({ t: 'history', items: [history.items[0], { ...bare, ...more }] });
    expect(read({ status: 'postponed' })).toEqual({ t: 'history', items: [history.items[0], bare] });
    expect(read({ status: 'refused', reason: 'full moon' })).toEqual({ t: 'history', items: [history.items[0], { ...bare, status: 'refused' }] });
    // A reason says something about a refusal only.
    expect(read({ status: 'sent', reason: 'blocked' })).toEqual({ t: 'history', items: [history.items[0], { ...bare, status: 'sent' }] });
  });

  it('still takes the answer when it does not know the reason', () => {
    expect(parse({ ...result, reason: 'full moon' })).toEqual({ t: 'result', id: 'c1', ok: false });
    expect(parse({ t: 'result', id: 'c1', ok: true, ref: 'rq9' })).toEqual({ t: 'result', id: 'c1', ok: true, ref: 'rq9' });
  });

  it('drops fields it does not know, and marks that are off', () => {
    expect(parse({ ...out, extra: 1 })).toEqual(out);
    expect(parse({ ...history, items: [{ ...history.items[1], html: '<b>' }] })).toEqual({ t: 'history', items: [history.items[1]] });
    expect(parse({ ...people, list: [{ ...people.list[0], key: 'x', common: false }] })).toEqual({ t: 'people', list: [people.list[0]] });
    expect(parse({ ...chat, item: { ...chat.item, html: '<b>', from: { ...chat.item.from, host: false } } })).toEqual(chat);
    expect(parse({ ...hello, common: true })).toEqual({ ...hello, common: true });
  });

  it.each<[string, unknown]>([
    ['unknown t', { t: 'ask', name: 'x' }],
    ['no t', { data: 'x' }],
    ['the version before', { ...hello, v: 1 }],
    ['another version', { ...hello, v: 3 }],
    ['hello without a tab', { ...hello, tab: undefined }],
    ['hello without an id', { ...hello, you: undefined }],
    ['a guest with the id of the host', { ...hello, you: 'host' }],
    ['a guest id that is too long', { ...hello, you: 'p'.repeat(33) }],
    ['a size as text', { ...size, cols: '100' }],
    ['a zero size', { ...size, rows: 0 }],
    ['a fractional size', { ...size, rows: 1.5 }],
    ['a huge size', { ...snapshot, cols: 1e9 }],
    ['a mode as text', { ...snapshot, decset: ['1049h\u001b[2J'] }],
    ['modes missing', { ...snapshot, decset: undefined }],
    ['data not text', { ...out, data: [104, 105] }],
    ['status not an object', { ...status, status: 'working' }],
    ['status missing', { t: 'status' }],
    ['items not a list', { ...history, items: {} }],
    ['an item without text', { t: 'history', items: [{ ...history.items[0], text: undefined }] }],
    ['an item with an impossible time', { t: 'history', items: [{ ...history.items[0], at: 1e300 }] }],
    ['a flag as text', { t: 'history', items: [{ ...history.items[0], automatic: 'yes' }] }],
    ['a request state that is no word', { t: 'history', items: [{ ...guestRequest, status: 1 }] }],
    ['a refusal reason that is no word', { t: 'history', items: [{ ...guestRequest, reason: ['blocked'] }] }],
    ['a sender that is no id', { t: 'history', items: [{ ...guestRequest, from: 'p 2' }] }],
    ['a name mark as text', { t: 'history', items: [{ ...guestRequest, common: 'yes' }] }],
    ['perm without chat', { ...perm, chat: undefined }],
    ['perm as text', { ...perm, request: 'true' }],
    ['people not a list', { t: 'people', list: { p1: 'x' } }],
    ['a person without a name', { t: 'people', list: [people.list[0], { id: 'p3' }] }],
    ['a person with the id of the host', { t: 'people', list: [{ id: 'host', name: '희성' }] }],
    ['typing not a list', { ...typing, ids: 'p2' }],
    ['typing with a number', { ...typing, ids: ['p2', 3] }],
    ['a result without an answer', { ...result, ok: undefined }],
    ['a result without an id', { ...result, id: 1 }],
    ['a result with a reason that is no word', { ...result, reason: 7 }],
    ['a result with a ref that is no text', { ...result, ok: true, ref: 7 }],
    ['chats not a list', { ...chats, items: chats.items[0] }],
    ['chats with one wrong message', { ...chats, items: [chats.items[0], { ...chats.items[1], text: 5 }] }],
    ['a chat without an item', { t: 'chat' }],
    ['a chat in an unknown room', { t: 'chat', item: { ...chat.item, room: 'p3' } }],
    ['a chat without a sender', { t: 'chat', item: { ...chat.item, from: undefined } }],
    ['a chat with an impossible time', { t: 'chat', item: { ...chat.item, at: '12:00' } }],
    ['a guest marked as the host', { t: 'chat', item: { ...chat.item, from: { id: 'p2', name: '희성', host: true } } }],
    ['the id of the host without its mark', { t: 'chat', item: { ...chat.item, from: { id: 'host', name: '희성' } } }],
    ['an unknown reason', { ...end, reason: 'because' }],
    ['an array', [out]],
    ['null', null],
  ])('ignores %s', (_name, value) => {
    expect(parse(value)).toBeNull();
  });

  it('ignores text that is not JSON and binary frames', () => {
    expect(parseServerMsg('{"t":"out"')).toBeNull();
    expect(parseServerMsg('')).toBeNull();
    expect(parseServerMsg(new ArrayBuffer(4))).toBeNull();
  });
});

describe('removeInvisible', () => {
  it('takes out exactly what the server takes out (is_hidden in words.rs)', () => {
    const rust = readFileSync('src-tauri/src/share/words.rs', 'utf8');
    const body = /fn is_hidden\(c: char\) -> bool \{([\s\S]*?)\n\}/.exec(rust)![1];
    const ranges = [...body.matchAll(/'\\u\{([0-9a-f]+)\}'(?:\.\.='\\u\{([0-9a-f]+)\}')?/g)]
      .map(([, from, to = from]) => [parseInt(from, 16), parseInt(to, 16)]);
    expect(ranges.length).toBeGreaterThan(20);
    const different: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const hidden = ranges.some(([from, to]) => code >= from && code <= to);
      if ((removeInvisible(String.fromCodePoint(code)) === '') !== hidden) different.push(code.toString(16));
    }
    expect(different).toEqual([]);
  });
});

describe('textLength', () => {
  it('counts characters, not halves of them', () => {
    expect([textLength(''), textLength('가나다'), textLength('😀😀')]).toEqual([0, 3, 2]);
  });
});
