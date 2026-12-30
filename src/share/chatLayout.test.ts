import { describe, expect, it } from 'vitest';
import { layoutChat, timeLineText, type ChatLine } from './chatLayout';

const noon = new Date(2026, 4, 12, 12, 0).getTime();
const HOST = { id: 'host', name: '희성', host: true as const };
const MINSU = { id: 'p1', name: '민수' };
const JIYOUNG = { id: 'p2', name: '지영' };
/** Minutes and seconds after noon. */
const said = (from: ChatLine['from'], minutes: number, seconds = 0, more: Partial<ChatLine> = {}): ChatLine =>
  ({ from, at: noon + (minutes * 60 + seconds) * 1_000, room: 'all', ...more });
const isMine = (item: ChatLine) => item.from.id === 'p1';
const lay = (items: ChatLine[], now = noon) => layoutChat(items, isMine, now);
const starts = (...items: ChatLine[]) => lay(items).map(row => row.starts);
const lines = (...items: ChatLine[]) => lay(items).map(row => row.when);

describe('layoutChat', () => {
  it('puts messages of one person within 5 minutes of each other into one group', () => {
    expect(starts(said(HOST, 0), said(HOST, 4), said(HOST, 9), said(HOST, 14, 1))).toEqual([true, false, false, true]);
    expect(starts(said(HOST, 0), said(JIYOUNG, 1), said(HOST, 2))).toEqual([true, true, true]);
  });

  it('keeps rooms apart, and shows a name that has changed', () => {
    expect(starts(said(HOST, 0), said(HOST, 1, 0, { room: 'host' }))).toEqual([true, true]);
    const direct = (minutes: number, peer: string) => said(HOST, minutes, 0, { room: 'direct', peer });
    expect(starts(direct(0, 'p1'), direct(1, 'p1'), direct(2, 'p2'))).toEqual([true, false, true]);
    expect(starts(said(JIYOUNG, 0), said({ ...JIYOUNG, name: '하은' }, 1))).toEqual([true, true]);
  });

  it('has the time in front of the first message and after more than 10 minutes', () => {
    expect(lines(said(HOST, 0), said(JIYOUNG, 10), said(JIYOUNG, 20, 1), said(MINSU, 21))).toEqual(['time', undefined, 'time', undefined]);
    // A clock that was put back, by a little and by a lot.
    expect(lines(said(HOST, 30), said(JIYOUNG, 29), said(HOST, 0))).toEqual(['time', undefined, 'time']);
  });

  it('has the date when the day changed, which also ends a group', () => {
    const late = said(HOST, 12 * 60 - 1);
    const early = said(HOST, 12 * 60 + 1);
    expect(lay([late, early]).map(({ when, starts: first }) => [when, first])).toEqual([['time', true], ['date', true]]);
    // The first message has the date unless it is of today.
    expect(lay([said(HOST, 0)], noon + 24 * 3_600_000)[0].when).toBe('date');
  });

  it('tells mine from those of others, and which are of the host', () => {
    const items = [said(HOST, 0), said(MINSU, 1), said(JIYOUNG, 2)];
    const rows = lay(items);
    expect(rows.map(({ mine, host }) => [mine, host])).toEqual([[false, true], [true, false], [false, false]]);
    expect(rows.map(({ item }) => item)).toEqual(items);
    expect(lay([])).toEqual([]);
  });
});

describe('timeLineText', () => {
  it('is in the format of the language, with the day only when asked for', () => {
    expect(timeLineText(noon, 'time', 'ko')).toBe('오후 12:00');
    expect(timeLineText(noon, 'date', 'ko')).toMatch(/^2026\. 5\. 12\..*오후 12:00$/);
    expect(timeLineText(noon, 'date', 'en')).toMatch(/^May 12, 2026.*12:00\sPM$/);
  });
});
