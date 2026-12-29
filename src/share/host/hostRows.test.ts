// A request of the host that waits in the line of a shared tab: one row in the history from the moment it
// waits until Claude has reported it, and what the guests are told of that row.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import {
  addRequest, dropRequestHistory, GUEST_LINE_MS, noteOwnLine, recordHostPrompt, requestHistoryOf, updateRequest, type SharedRequest,
} from '../../terminal/requestHistory';
import { guestHistory } from './sharePublisher';

const mine = (id: string, text: string, more: Partial<SharedRequest> = {}): SharedRequest => ({
  id, terminalId: 't1', at: 1, kind: 'prompt', author: { id: 'host', name: '', kind: 'host' }, text, status: 'queued', ...more,
});
const history = () => requestHistoryOf('t1').map((r) => [r.id, r.status, ...(r.refusedReason ? [r.refusedReason] : [])]);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { dropRequestHistory('t1'); vi.useRealTimers(); });

describe('the row of a request that the host has put into the line', () => {
  it('is the one that Claude reports, however long that takes', () => {
    addRequest(mine('m1', 'one\ntwo'));
    noteOwnLine('t1', 'one\ntwo', 'm1');
    vi.advanceTimersByTime(GUEST_LINE_MS - 60_000);
    recordHostPrompt('t1', 'one\r\ntwo\n');
    expect(history()).toEqual([['m1', 'sent']]);
  });

  it('is known in the wrapper of a long paste, and is not marked as typed by the app', () => {
    addRequest(mine('m1', 'long'));
    noteOwnLine('t1', 'long', 'm1');
    recordHostPrompt('t1', '<pasted_content id="008a">\nlong\n</pasted_content id="008a">\n', { automatic: true });
    expect(history()).toEqual([['m1', 'sent']]);
    expect(requestHistoryOf('t1')[0].automatic).toBeUndefined();
  });

  it.each(['typing', 'cancelled'] as const)('stays as it is when that was refused, and the same text by hand is a row of its own: %s', (refusedReason) => {
    addRequest(mine('m1', 'a'));
    noteOwnLine('t1', 'a', 'm1');
    updateRequest('t1', 'm1', { status: 'refused', refusedReason });
    recordHostPrompt('t1', 'a');
    expect(history()).toEqual([[expect.not.stringMatching(/^m1$/), 'sent'], ['m1', 'refused', refusedReason]]);
  });

  it('is that of the one that was typed, when the same text was refused before', () => {
    for (const id of ['m1', 'm2']) { addRequest(mine(id, 'a')); noteOwnLine('t1', 'a', id); }
    updateRequest('t1', 'm1', { status: 'refused', refusedReason: 'typing' });
    // The app has pressed its Enter, and Claude reports it a moment later.
    updateRequest('t1', 'm2', { status: 'sent' });
    recordHostPrompt('t1', 'a');
    expect(history()).toEqual([['m2', 'sent'], ['m1', 'refused', 'typing']]);
  });

  it('stands for one report: the same text by hand later is another row, and so is any other text', () => {
    addRequest(mine('m1', 'a'));
    addRequest(mine('m2', 'a'));
    noteOwnLine('t1', 'a', 'm1');
    noteOwnLine('t1', 'a', 'm2');
    recordHostPrompt('t1', 'a and more');
    recordHostPrompt('t1', 'a');
    expect(history().slice(1)).toEqual([['m2', 'queued'], ['m1', 'sent']]);
    recordHostPrompt('t1', 'a');
    expect(history().slice(1)).toEqual([['m2', 'sent'], ['m1', 'sent']]);
    recordHostPrompt('t1', 'a');
    expect(history()).toHaveLength(4);
  });
});

it('tells the guests that a request of the host waits, or was not sent, and nothing more about one that was', () => {
  const told = guestHistory([
    mine('m1', 'a'), mine('m2', 'b', { status: 'refused', refusedReason: 'cancelled' }), mine('m3', 'c', { status: 'sent' }),
  ], 'Host');
  const row = (id: string, text: string) => ({ id, at: 1, name: 'Host', host: true, text });
  expect(told).toEqual([{ ...row('m1', 'a'), status: 'queued' }, { ...row('m2', 'b'), status: 'refused', reason: 'cancelled' }, row('m3', 'c')]);
});
