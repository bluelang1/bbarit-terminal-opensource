import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import fixture from '../protocolFixture.json';
import { parseServerMsg } from '../protocol';
import { AGENT_STATUS_EVENT, type AgentStatusEventDetail } from '../../terminal/agentAlert';
import { noteAgentPresenceElsewhere, PTY_REPLAYED_EVENT, setAgentPresenceHost } from '../../terminal/agentPresence';
import { addRequest, dropRequestHistory, recordHostPrompt, type SharedRequest } from '../../terminal/requestHistory';
import { createFakeShareApi, fakeShare } from './fakeShareApi';
import type { SharedTab, SharePublishArgs } from './shareApi';
import { guestHistory, guestStatus, GUEST_TEXT_MAX, startSharePublisher, useSharePublisher } from './sharePublisher';
import { createShareStore } from './shareStore';
import { fill, SHARE_STRINGS } from './strings';

const report = (state: string, more: Partial<AgentStatusEventDetail> = {}) => ({
  terminalId: 't1', state, turn: 1, alert: null, looking: false, ...more,
}) as AgentStatusEventDetail;

const request = (id: string, text: string, more: Partial<SharedRequest> = {}): SharedRequest => ({
  id, terminalId: 't1', at: 1, kind: 'prompt', author: { id: 'host', name: '', kind: 'host' }, text, status: 'sent', ...more,
});

describe('guestStatus', () => {
  it('passes known states, and a kind only for a question', () => {
    expect(guestStatus(report('working', { kind: 'permission' }))).toEqual({ state: 'working' });
    expect(guestStatus(report('blocked', { kind: 'question' }))).toEqual({ state: 'blocked', kind: 'question' });
    expect(guestStatus(report('done'))).toEqual({ state: 'done' });
    expect(guestStatus(report('odd'))).toBeNull();
    expect(guestStatus(undefined)).toBeNull();
  });
  it('never passes text of the program', () => {
    const status = guestStatus(report('blocked', { kind: 'secret words', msg: 'secret words', app: 'secret words' }));
    expect(status).toEqual({ state: 'blocked' });
  });
  it('clears like the tab does', () => {
    expect(guestStatus(report('idle', { cleared: true }))).toBeNull();
    expect(guestStatus(report('idle', { cleared: true, reset: true }))).toEqual({ state: 'idle' });
  });
});

describe('guestHistory', () => {
  it('has the shape and the order of the protocol', () => {
    const items = guestHistory([
      request('r2', 'npm run build', { at: 1766556300000, automatic: true, truncated: true }),
      request('a1', 'y', { kind: 'approval' }),
      request('r1', '로그인 API 테스트 추가해줘', { at: 1766556120000 }),
      request('rq1', '에러 메시지는 한국어로', {
        at: 1766556000000, author: { id: 'p2', name: '지영', kind: 'guest', invite: 'common' }, via: 'web', status: 'refused', refusedReason: 'blocked',
      }),
    ], '희성');
    expect(items).toEqual(fixture.server.history.items);
    const own = items.filter((i) => i.host);
    expect(parseServerMsg(JSON.stringify({ t: 'history', items: own }))).toEqual({ t: 'history', items: own });
  });
  it('tells who sent a request of a guest and what became of it, with words the server knows', () => {
    const author = { id: 'p1', name: '민수', kind: 'guest', invite: 'personal' } as const;
    const [queued, sent, stale] = guestHistory([
      request('1', 'a', { author, status: 'queued' }), request('2', 'b', { author }),
      request('3', 'c', { author, status: 'refused', refusedReason: 'stale' }),
    ], '희성');
    expect(queued).toEqual({ id: '1', at: 1, name: '민수', host: false, text: 'a', from: 'p1', status: 'queued' });
    expect(sent).toMatchObject({ status: 'sent' });
    expect(sent).not.toHaveProperty('reason');
    expect(stale).toMatchObject({ status: 'refused', reason: 'cancelled' });
  });
  it('cuts at 2,000 characters, not in the middle of one', () => {
    const [fits, cut] = guestHistory([request('1', '😀'.repeat(GUEST_TEXT_MAX)), request('2', '😀'.repeat(GUEST_TEXT_MAX + 1))], '');
    expect(fits.truncated).toBeUndefined();
    expect(cut).toMatchObject({ text: '😀'.repeat(GUEST_TEXT_MAX), truncated: true });
  });
});

describe('publisher', () => {
  let published: SharePublishArgs[];
  const settle = (ms = 300) => vi.advanceTimersByTimeAsync(ms);
  function setup(first: SharedTab[]) {
    const api = createFakeShareApi({ shares: first });
    const publish = vi.spyOn(api, 'publish').mockImplementation(async (args) => { published.push(args); return true; });
    return { setShares: (shares: SharedTab[]) => api.setView({ shares }), publish, store: createShareStore(api) };
  }
  beforeEach(() => { published = []; vi.useFakeTimers(); setAgentPresenceHost(() => 'running'); });
  afterEach(() => { dropRequestHistory('t1'); vi.useRealTimers(); setAgentPresenceHost(() => undefined); });

  it('leaves the status of a popped-out terminal to its window, until it is back', async () => {
    const { store } = setup([fakeShare()]);
    const p = startSharePublisher(store);
    p.onAgentStatus(report('working'));
    await settle();
    setAgentPresenceHost(() => undefined);
    addRequest(request('r1', 'hi'));
    noteAgentPresenceElsewhere('t1', 'running');
    await settle(1_000);
    expect(published).toHaveLength(2);
    expect(published[1]).not.toHaveProperty('status');
    // Back, but the saved output had no report. The other window may have told a newer status.
    setAgentPresenceHost(() => 'unknown');
    window.dispatchEvent(new CustomEvent(PTY_REPLAYED_EVENT, { detail: { terminalId: 't1' } }));
    addRequest(request('r2', 'again'));
    await settle(1_000);
    expect(published).toHaveLength(3);
    expect(published[2]).not.toHaveProperty('status');
    // The same status as before counts, too.
    p.onAgentStatus(report('working'));
    await settle();
    expect(published[3]).toEqual({ terminalId: 't1', status: { state: 'working' } });
    p.stop();
  });

  it('forgets the status that a terminal clears when it moves to another window', async () => {
    const { store } = setup([fakeShare()]);
    const p = startSharePublisher(store);
    p.onAgentStatus(report('working'));
    await settle();
    p.onAgentStatus(report('idle', { cleared: true }));
    setAgentPresenceHost(() => undefined);
    await settle(1_000);
    setAgentPresenceHost(() => 'unknown');
    window.dispatchEvent(new CustomEvent(PTY_REPLAYED_EVENT, { detail: { terminalId: 't1' } }));
    await settle(1_000);
    expect(published).toHaveLength(1);
    p.stop();
  });

  it('tells a status from the saved output once that is all written', async () => {
    const { store } = setup([fakeShare()]);
    const p = startSharePublisher(store);
    p.onAgentStatus(report('working'));
    await settle();
    setAgentPresenceHost(() => undefined);
    p.onAgentStatus(report('working', { replaying: true }));
    p.onAgentStatus(report('done', { replaying: true }));
    await settle(1_000);
    expect(published).toHaveLength(1);
    setAgentPresenceHost(() => 'running');
    window.dispatchEvent(new CustomEvent(PTY_REPLAYED_EVENT, { detail: { terminalId: 't1' } }));
    await settle();
    expect(published[1]).toEqual({ terminalId: 't1', status: { state: 'done' } });
    p.stop();
  });

  it('sends nothing for a terminal without a live share', async () => {
    const { setShares, store } = setup([fakeShare({ state: 'paused' })]);
    const p = startSharePublisher(store);
    p.onAgentStatus(report('working'));
    p.onAgentStatus(report('working', { terminalId: 't2' }));
    recordHostPrompt('t1', 'hello');
    await settle(10_000);
    expect(published).toEqual([]);
    // Once it is live, guests get what happened before.
    setShares([fakeShare()]);
    await settle();
    expect(published).toMatchObject([{ terminalId: 't1', status: { state: 'working' }, history: [{ text: 'hello' }] }]);
    p.stop();
  });

  it('sends several changes as one, and only what changed', async () => {
    const { store } = setup([fakeShare()]);
    const p = startSharePublisher(store, '희성');
    await settle();
    expect(published).toEqual([{ terminalId: 't1', status: null, history: [] }]);
    p.onAgentStatus(report('working'));
    await settle(200);
    p.onAgentStatus(report('blocked', { kind: 'permission', msg: 'private words' }));
    expect(published).toHaveLength(1);
    await settle(100);
    expect(published.slice(1)).toEqual([{ terminalId: 't1', status: { state: 'blocked', kind: 'permission' } }]);
    p.onAgentStatus(report('blocked', { kind: 'permission' }));
    await settle(1_000);
    expect(published).toHaveLength(2);
    addRequest(request('r1', 'hi'));
    await settle(1_000);
    expect(published[2]).toEqual({ terminalId: 't1', history: [{ id: 'r1', at: 1, name: '희성', host: true, text: 'hi' }] });
    p.setHostName('심희성');
    await settle(1_000);
    expect(published[3].history?.[0].name).toBe('심희성');
    p.stop();
    p.onAgentStatus(report('done'));
    await settle(1_000);
    expect(published).toHaveLength(4);
  });

  it('stops with the share, and tells a new one everything again', async () => {
    const { setShares, store } = setup([fakeShare()]);
    const p = startSharePublisher(store);
    p.onAgentStatus(report('working'));
    await settle();
    p.onAgentStatus(report('done'));
    setShares([]);
    await settle(1_000);
    expect(published).toHaveLength(1);
    setShares([fakeShare({ shareId: 'share-new' })]);
    await settle();
    expect(published[1]).toEqual({ terminalId: 't1', status: { state: 'done' }, history: [] });
    p.stop();
  });

  it.each(['rejected', 'false'])('sends one at a time and tries a failed one again (%s)', async (how) => {
    const { store, publish } = setup([fakeShare()]);
    let finish!: () => void;
    publish.mockImplementationOnce(() => new Promise<boolean>((done, fail) => {
      finish = () => { if (how === 'false') done(false); else fail('no'); };
    }));
    const p = startSharePublisher(store);
    await settle();
    p.onAgentStatus(report('working'));
    await settle(1_000);
    expect(publish).toHaveBeenCalledTimes(1);
    finish();
    await settle(5_000);
    expect(published).toEqual([{ terminalId: 't1', status: { state: 'working' }, history: [] }]);
    p.stop();
  });

  it('as a hook, follows the status events of the terminals', async () => {
    const { store } = setup([fakeShare()]);
    const send = (state: string) => window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: report(state) }));
    const { rerender, unmount } = renderHook(({ hostName }) => useSharePublisher({ hostName, store }), { initialProps: { hostName: 'a' } });
    addRequest(request('r1', 'hi'));
    send('working');
    await settle();
    expect(published).toMatchObject([{ status: { state: 'working' }, history: [{ name: 'a' }] }]);
    rerender({ hostName: 'b' });
    await settle(600);
    expect(published[1]).toMatchObject({ history: [{ name: 'b' }] });
    unmount();
    send('done');
    await settle(1_000);
    expect(published).toHaveLength(2);
  });
});

describe('strings', () => {
  it('has the same keys and placeholders in both languages', () => {
    const { ko, en } = SHARE_STRINGS;
    expect(Object.keys(en).sort()).toEqual(Object.keys(ko).sort());
    const holes = (text: string) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
    for (const key of Object.keys(ko) as (keyof typeof ko)[]) {
      expect(ko[key]).not.toBe('');
      expect(holes(en[key]), key).toEqual(holes(ko[key]));
    }
  });
  it('fills in a name as it is', () => {
    expect(fill('{name}!', { name: '$& {name}' })).toBe('$& {name}!');
  });
});
