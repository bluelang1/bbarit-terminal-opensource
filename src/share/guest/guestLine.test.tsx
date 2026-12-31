// The line of waiting requests on the guest page, over the real transport: what is shown, and what is sent.

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HistoryItem } from '../protocol';
import fixture from '../protocolFixture.json';
import { GuestShareView } from './GuestShareView';
import { storedGuestIdentity } from './guestIdentity';
import { GUEST_STRINGS } from './strings';
import { WEB_GUEST_THEME } from './theme';
import { sessionTokenStore } from './token';
import { createWsTransport } from './wsTransport';

const ko = GUEST_STRINGS.ko;
const { hello, snapshot, perm, people } = fixture.server;

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true, writable: true,
    value: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, writable: true, value: () => null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); sessionStorage.clear(); });

const waiting = (id: string, text: string, from: string, more: Partial<HistoryItem> = {}): HistoryItem =>
  ({ id, at: 1_000, name: from === 'p1' ? '민수' : '지영', host: false, text, from, status: 'queued', ...more });
/** Newest first. This guest is p1. */
const LINE = [waiting('rq3', 'third', 'p1'), waiting('rq2', '<b>second</b>', 'p2', { common: true }), waiting('rq1', 'first', 'p1')];

function setup(greeting: object = hello, items: HistoryItem[] = LINE) {
  const sent: unknown[] = [];
  const socket = { send: (data: string) => sent.push(JSON.parse(data)), close() {} } as unknown as WebSocket;
  const transport = createWsTransport({
    url: 'ws://x.example/share/a/ws', tokens: sessionTokenStore('a'), identity: storedGuestIdentity('a'), createSocket: () => socket,
  });
  const view = render(<GuestShareView transport={transport} strings={ko} theme={WEB_GUEST_THEME} />);
  act(() => transport.submitToken('bbs_tok-of-t1'));
  act(() => socket.onopen?.({} as Event));
  sent.length = 0;
  const message = (msg: object) => act(() => socket.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent));
  const greet = () => [greeting, snapshot, { t: 'history', items }, perm, people].forEach(message);
  greet();
  const rows = () => [...view.container.querySelectorAll('.share-line li')];
  return {
    view, sent, message, greet, rows, socket,
    queue: (ids: string[], authorCanSend = false) => message({ t: 'queue', ids, ...(ids.length > 0 ? { head: { ref: ids[0], authorCanSend } } : {}) }),
    result: (id: string, more: object) => message({ t: 'result', id, ...more }),
    texts: () => rows().map(row => row.querySelector('.share-own-text')?.textContent),
    places: () => rows().map(row => row.querySelector('.share-line-place')?.textContent),
    buttons: (at: number) => [...rows()[at].querySelectorAll('button')],
    labels: () => rows().map(row => [...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))),
    own: () => [...view.container.querySelectorAll('.share-own:not(.share-line) li')],
    spoken: () => view.container.querySelector('.share-spoken[aria-live]')!.textContent,
  };
}

it('shows the whole line in order, how many are before the own ones, and the text as text', () => {
  const { queue, rows, texts, places, own, view } = setup();
  expect(rows()).toEqual([]);
  expect(own().length).toBe(2);
  queue(['rq1', 'rq2', 'rq3']);
  expect(texts()).toEqual(['first', '<b>second</b>', 'third']);
  expect(places()).toEqual([ko.lineNext, undefined, ko.lineBefore(2)]);
  expect(rows()[1].querySelector('.share-name')!.textContent).toBe('지영');
  expect(rows()[1].textContent).toContain(ko.commonMark);
  expect(view.container.querySelector('.share-line b')).toBeNull();
  // Not a second time in the list of the own ones.
  expect(own()).toEqual([]);
  queue(['rq2', 'rq3']);
  expect(places()).toEqual([undefined, ko.lineBefore(1)]);
  // The one that goes in now waits no longer, and is still an own one.
  expect(own().map(row => row.querySelector('.share-own-text')?.textContent)).toEqual(['first']);
  queue([]);
  expect(rows()).toEqual([]);
});

it('has a place for a request that the history does not have yet', () => {
  const { queue, texts, places } = setup();
  queue(['rq9', 'rq1']);
  expect([texts(), places()]).toEqual([['…', 'first'], [undefined, ko.lineBefore(1)]]);
});

it('cancels an own request, and the button is used once', () => {
  const { queue, labels, buttons, sent, result, rows } = setup();
  queue(['rq1', 'rq2', 'rq3']);
  expect(labels()).toEqual([[ko.cancelOwn], [], [ko.cancelOwn]]);
  fireEvent.click(buttons(2)[0]);
  fireEvent.click(buttons(2)[0]);
  expect(sent).toEqual([fixture.client.cancel]);
  expect(buttons(2)[0].disabled).toBe(true);
  result('rq3', { ok: true, ref: 'rq3' });
  expect(rows().length).toBe(2);
  queue(['rq1', 'rq2']);
  expect(rows().length).toBe(2);
});

it('shows nothing more of a request that this guest has cancelled, and does not say that the host did', () => {
  const { view, queue, buttons, sent, result, rows, own, message, spoken } = setup(hello, []);
  fireEvent.change(view.container.querySelector('.share-ask textarea')!, { target: { value: 'mine' } });
  fireEvent.click([...view.container.querySelectorAll('.share-ask button')].find(button => button.textContent === ko.send)!);
  const { id } = sent.find(msg => (msg as { t: string }).t === 'request') as { id: string };
  result(id, { ok: true, ref: 'rq7' });
  const row = waiting('rq7', 'mine', 'p1');
  message({ t: 'history', items: [row] });
  queue(['rq7']);
  fireEvent.click(buttons(0)[0]);
  result('rq7', { ok: true, ref: 'rq7' });
  const nothing = () => expect([rows().length, own().length, spoken()]).toEqual([0, 0, '']);
  nothing();
  // The line and the history come later, in any order. Of one that was in the box the history keeps a row.
  queue([]);
  nothing();
  message({ t: 'history', items: [{ ...row, status: 'refused', reason: 'cancelled' }] });
  nothing();
  message({ t: 'history', items: [] });
  nothing();
});

/** Sends this many, and the host's app takes them. The history has no row of them, or has lost it. */
function askFor(count: number) {
  const page = setup(hello, []);
  const field = () => page.view.container.querySelector<HTMLTextAreaElement>('.share-ask textarea')!;
  const send = () => [...page.view.container.querySelectorAll('.share-ask button')].find(button => button.textContent === ko.send) as HTMLButtonElement;
  const ids = Array.from({ length: count }, (_, i) => {
    fireEvent.change(field(), { target: { value: `mine ${i}` } });
    fireEvent.click(send());
    const { id } = page.sent.at(-1) as { id: string };
    page.result(id, { ok: true, ref: `rq${i}` });
    return id;
  });
  const states = () => page.own().map(row => row.querySelector('.share-state')!.textContent);
  return { ...page, ids, states, isFull: () => page.view.container.textContent!.includes(ko.waitingFull(3)) };
}

it('hears of a refusal that the history has no row of: nothing waits any more, and the box is not full', () => {
  const { ids, states, isFull, result, own, spoken } = askFor(3);
  expect([states(), isFull()]).toEqual([Array(3).fill(ko.requestState.queued), true]);
  ids.forEach(id => result(id, { ok: false, reason: 'no-agent' }));
  expect([states(), isFull()]).toEqual([Array(3).fill(ko.requestState.refused), false]);
  expect(own()[0].textContent).toContain(ko.refused['no-agent']);
  expect(spoken()).toContain(ko.refused['no-agent']);
  fireEvent.click(own()[0].querySelector(`button[aria-label="${ko.dismiss}"]`)!);
  expect(own().length).toBe(2);
});

it('shows a refused one once, also while the history still says that it waits', () => {
  const { ids, states, result, message } = askFor(1);
  message({ t: 'history', items: [waiting('rq0', 'mine 0', 'p1')] });
  result(ids[0], { ok: false, reason: 'no-agent' });
  expect(states()).toEqual([ko.requestState.refused]);
});

it.each<[string, HistoryItem[]]>([
  ['has lost its row', []],
  ['still says that it waits', [waiting('rq0', 'mine 0', 'p1')]],
])('hears with a second yes that one was sent, when the history %s', (_, items) => {
  const { ids, states, isFull, result, message, spoken } = askFor(3);
  message({ t: 'history', items });
  result(ids[0], { ok: true, ref: 'rq0' });
  const { queued, sent } = ko.requestState;
  expect([states(), isFull()]).toEqual([[sent, queued, queued], false]);
  expect(spoken()).toContain(sent);
});

it('believes the history when that knows better how one ended', () => {
  const { ids, states, result, message } = askFor(1);
  result(ids[0], { ok: false, reason: 'cancelled' });
  message({ t: 'history', items: [waiting('rq0', 'mine 0', 'p1', { status: 'sent' })] });
  expect(states()).toEqual([ko.requestState.sent]);
});

it('says nothing of the end of one that this guest has cancelled, which comes before the answer to that', () => {
  const { ids, rows, own, spoken, queue, buttons, result } = askFor(1);
  queue(['rq0']);
  fireEvent.click(buttons(0)[0]);
  result(ids[0], { ok: false, reason: 'cancelled' });
  queue([]);
  expect([rows().length, own().length, spoken()]).toEqual([0, 0, '']);
  result('rq0', { ok: true, ref: 'rq0' });
  expect([rows().length, own().length, spoken()]).toEqual([0, 0, '']);
});

it('sends the own first one when the host says that it can go, and never one of somebody else', () => {
  const { queue, labels, buttons, sent, result } = setup();
  queue(['rq2', 'rq1'], true);
  expect(labels()).toEqual([[], [ko.cancelOwn]]);
  queue(['rq1', 'rq2'], true);
  expect(labels()).toEqual([[ko.sendOwn, ko.cancelOwn], []]);
  fireEvent.click(buttons(0)[0]);
  expect(sent).toEqual([{ t: 'send', ref: 'rq1' }]);
  expect(buttons(0).map(button => button.disabled)).toEqual([true, true]);
  // It is tried once, and may still wait after that.
  result('rq1', { ok: true, ref: 'rq1' });
  expect(buttons(0).map(button => button.disabled)).toEqual([false, false]);
  queue(['rq1', 'rq2'], false);
  expect(labels()[0]).toEqual([ko.cancelOwn]);
});

it.each([
  ['notHead', ko.orderRefused.notHead], ['notNow', ko.orderRefused.notNow], ['tooLate', ko.orderRefused.tooLate],
  ['gone', ko.orderRefused.gone], ['rate', ko.orderFailed], ['no-writer', ko.orderFailed],
])('says on the row for a while why it was not done, and aloud: %s', (reason, words) => {
  vi.useFakeTimers();
  const { queue, buttons, result, rows, spoken } = setup();
  queue(['rq1'], true);
  fireEvent.click(buttons(0)[0]);
  result('rq1', { ok: false, reason });
  expect(rows()[0].querySelector('.share-own-reason')!.textContent).toBe(words);
  expect(spoken()).toBe(words);
  expect(buttons(0).every(button => !button.disabled)).toBe(true);
  act(() => { vi.advanceTimersByTime(6_000); });
  expect(rows()[0].querySelector('.share-own-reason')).toBeNull();
});

it('says that it was too late also when the request has left the line meanwhile', () => {
  const { queue, buttons, result, own } = setup();
  queue(['rq1']);
  fireEvent.click(buttons(0)[0]);
  queue([]);
  result('rq1', { ok: false, reason: 'tooLate' });
  expect(own().find(row => row.textContent!.includes('first'))!.textContent).toContain(ko.orderRefused.tooLate);
});

it('only shows the line where the server takes no orders, and while requests are off', () => {
  const { queue: _queue, ...older } = hello;
  const old = setup(older);
  old.queue(['rq1', 'rq2'], true);
  expect([old.texts().length, old.labels()]).toEqual([2, [[], []]]);
  cleanup();
  const { queue, labels, message } = setup();
  queue(['rq1'], true);
  message({ ...perm, request: false });
  expect(labels()).toEqual([[]]);
});

it('starts without a line after a new greeting, which says nothing of an empty one', () => {
  const { queue, buttons, greet, rows, labels } = setup();
  queue(['rq1']);
  fireEvent.click(buttons(0)[0]);
  greet();
  expect(rows()).toEqual([]);
  queue(['rq1']);
  expect([labels(), buttons(0)[0].disabled]).toEqual([[[ko.cancelOwn]], false]);
});

it('keeps the keyboard in the request field on Tab while there is text, and lets it go from an empty one', () => {
  const { view } = setup();
  const field = view.container.querySelector<HTMLTextAreaElement>('.share-ask textarea')!;
  // fireEvent answers false when the key was taken (preventDefault).
  expect(fireEvent.keyDown(field, { key: 'Tab' })).toBe(true);
  fireEvent.change(field, { target: { value: 'mine' } });
  expect(fireEvent.keyDown(field, { key: 'Tab' })).toBe(false);
  expect(fireEvent.keyDown(field, { key: 'Tab', shiftKey: true })).toBe(true);
});
