import { describe, expect, it } from 'vitest';
import { parseServerMsg } from './protocol';
import { GUEST_STRINGS } from './guest/strings';
import fixture from './protocolFixture.json';

const parse = (value: unknown) => parseServerMsg(JSON.stringify(value));
const { hello, snapshot, out, size, status, history, end } = fixture.server;

describe('parseServerMsg', () => {
  it('has a sample of every message', () => {
    expect(Object.keys(fixture.server)).toEqual(['hello', 'snapshot', 'out', 'size', 'status', 'history', 'end']);
  });

  it.each(Object.entries(fixture.server))('reads the %s sample unchanged', (_name, sample) => {
    expect(parse(sample)).toEqual(sample);
  });

  it('reads an empty status, and every status state and end reason of the fixture', () => {
    expect(parse({ t: 'status', status: null })).toEqual({ t: 'status', status: null });
    for (const state of fixture.statusStates) {
      expect(parse({ t: 'status', status: { state } })).toEqual({ t: 'status', status: { state } });
    }
    for (const reason of fixture.endReasons) {
      expect(parse({ t: 'end', reason })).toEqual({ t: 'end', reason });
    }
  });

  it('lists every state and reason the types know in the fixture', () => {
    // The compiler keeps these two tables complete.
    const { status: states, end: reasons } = GUEST_STRINGS.en;
    expect([...fixture.statusStates].sort()).toEqual(Object.keys(states).sort());
    expect([...fixture.endReasons].sort()).toEqual(Object.keys(reasons).sort());
  });

  it('shows no status for a state it does not know, instead of keeping the old one', () => {
    expect(parse({ t: 'status', status: { state: 'dreaming' } })).toEqual({ t: 'status', status: null });
  });

  it('drops fields it does not know', () => {
    expect(parse({ ...out, extra: 1 })).toEqual(out);
    expect(parse({ ...history, items: [{ ...history.items[1], html: '<b>' }] })).toEqual({ t: 'history', items: [history.items[1]] });
  });

  it.each<[string, unknown]>([
    ['unknown t', { t: 'typing', name: 'x' }],
    ['no t', { data: 'x' }],
    ['another version', { ...hello, v: 2 }],
    ['hello without a tab', { ...hello, tab: undefined }],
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
