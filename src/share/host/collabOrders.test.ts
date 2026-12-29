// What a guest wants with a waiting request, and the line as the guests are told of it. The real gate.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { confirmInputBoxEmpty } from '../../terminal/inputBox';
import { resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from '../../terminal/inputGate';
import { dropLastCommand } from '../../terminal/lastCommand';
import type { AgentTabState } from '../../terminal/programStatus';
import { addRequest, dropRequestHistory, REQUEST_HISTORY_LIMIT, requestHistoryOf } from '../../terminal/requestHistory';
import { requestRowsOf, startCollabQueue } from './collabQueueHost';
import type { QueueRow } from './collabQueue';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { QUEUE_PUBLISH_DELAY_MS, QUEUE_RETRY_MS, startQueuePublisher } from './queuePublisher';
import { createShareStore } from './shareStore';

const guest = fakeParticipant('민수');
const S = 'share-t1';
let written = '';
let agent: AgentTabState = 'idle';
const write = (data: string) => { written += data; };
const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const report = (state: AgentTabState) => {
  agent = state;
  window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state } }));
};
const enters = () => written.split('\r').length - 1;
let stop: () => void = () => {};

async function setup() {
  const invites = [{ id: guest.inviteId!, name: guest.name, createdAt: 1, revokedAt: null, connected: true }];
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, invites, participants: [guest] })] });
  const store = createShareStore(api);
  stop = startCollabQueue(store, () => ({
    readTail: async () => '', agentState: () => agent, prepare: async () => {}, guestWord: '손님',
  }), () => true);
  await settle(0);
  return { api, store, ask: (text: string) => api.request(S, guest.id, text), last: () => api.queues.at(-1) };
}

beforeEach(() => {
  vi.useFakeTimers();
  written = ''; agent = 'idle';
  setAgentPresenceHost(() => 'running');
  setInputGateHost({ getWriter: () => write, getAgentState: () => agent, isBracketedPaste: () => true, isAgentRunning: () => true });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', isClaudeTab: true }));
});
afterEach(() => {
  stop();
  resetInputGate();
  dropRequestHistory('t1');
  dropLastCommand('t1');
  localStorage.clear();
  setAgentPresenceHost(() => undefined);
  vi.useRealTimers();
});

describe('what the author wants', () => {
  it('cancels a request that waits, and it is never typed', async () => {
    agent = 'working';
    const { api, ask } = await setup();
    const [a, b] = [ask('a'), ask('b')];
    await settle(1_000);
    const order = api.order('cancel', b);
    await settle(0);
    expect(api.orderAnswers).toEqual([{ orderId: order, ok: true }]);
    expect(requestRowsOf('t1').map((r) => r.id)).toEqual([a]);
    expect(requestHistoryOf('t1').map((r) => r.id)).toEqual([a]);
    const again = api.order('cancel', b);
    await settle(0);
    expect(api.orderAnswers.at(-1)).toEqual({ orderId: again, ok: false, reason: 'gone' });
    report('done');
    await settle(5_000);
    expect(written).toContain(' a ');
    expect(written).not.toContain(' b ');
  });

  it('pushes nothing out of a full history, however often a guest asks and cancels', async () => {
    agent = 'working';
    const { api, ask } = await setup();
    for (let i = 0; i < REQUEST_HISTORY_LIMIT; i++) {
      const author = i % 2 ? { id: 'host', name: '', kind: 'host' as const } : { id: 'p2', name: '지영', kind: 'guest' as const };
      addRequest({ id: `old${i}`, terminalId: 't1', at: i, kind: 'prompt', author, text: `old ${i}`, status: 'sent' });
    }
    const before = requestHistoryOf('t1').map((r) => r.id);
    for (let i = 0; i < 20; i++) {
      const id = ask(`again ${i}`);
      await settle(500);
      expect(requestHistoryOf('t1')[0]).toMatchObject({ id, status: 'queued' });
      api.order('cancel', id);
      await settle(500);
    }
    expect(api.orderAnswers.filter((x) => x.ok).length).toBe(20);
    expect(requestHistoryOf('t1').map((r) => r.id)).toEqual(before);
  });

  it('leaves the row of a cancelled request whose text is in the box already', async () => {
    const { api, ask } = await setup();
    const a = ask('a');
    for (let i = 0; i < 500 && written === ''; i++) await settle(10);
    report('blocked');
    await settle(5_000);
    expect(requestRowsOf('t1').map((r) => r.state)).toEqual(['owed']);
    api.order('cancel', a);
    await settle(0);
    expect(api.orderAnswers.map((x) => x.ok)).toEqual([true]);
    expect(requestHistoryOf('t1')).toMatchObject([{ id: a, status: 'refused', refusedReason: 'cancelled' }]);
  });

  it('comes too late once the first character went in', async () => {
    const { api, ask } = await setup();
    const a = ask('a');
    for (let i = 0; i < 500 && written === ''; i++) await settle(10);
    expect([written.includes(' a '), enters()]).toEqual([true, 0]);
    const orderId = api.order('cancel', a);
    await settle(0);
    expect(api.orderAnswers).toEqual([{ orderId, ok: false, reason: 'tooLate' }]);
    // Nor does it stay in the line, as `notNow` would say.
    const send = api.order('send', a);
    await settle(0);
    expect(api.orderAnswers.at(-1)).toEqual({ orderId: send, ok: false, reason: 'tooLate' });
    await settle(5_000);
    expect(enters()).toBe(1);
    expect(requestHistoryOf('t1')[0].status).toBe('sent');
    const late = api.order('cancel', a);
    await settle(0);
    expect(api.orderAnswers.at(-1)).toEqual({ orderId: late, ok: false, reason: 'tooLate' });
  });

  it('sends the first one only, only when it could go, and once however often it is pressed', async () => {
    const { api, ask } = await setup();
    writeHumanInput('t1', 'my draft', write);
    const [a, b] = [ask('a'), ask('b')];
    await settle(5_000);
    written = '';
    api.order('send', b);
    api.order('send', a);
    await settle(5_000);
    // The mark of the box is for the host alone.
    expect(api.orderAnswers.map((x) => x.reason)).toEqual(['notHead', 'notNow']);
    expect(written).toBe('');
    confirmInputBoxEmpty('t1');
    api.order('send', a);
    api.order('send', a);
    await settle(5_000);
    expect(api.orderAnswers.slice(2).map(({ ok, reason }) => [ok, reason])).toEqual([[true, undefined], [false, 'notNow']]);
    expect(written.split(' a ').length - 1).toBe(1);
    expect([enters(), written.includes(' b ')]).toEqual([1, false]);
  });
});

describe('the line for the guests', () => {
  it('has the ids in their order, without the one that goes in, and is empty in the end', async () => {
    agent = 'working';
    const { api, ask, last } = await setup();
    const [a, b] = [ask('a'), ask('b')];
    await settle(1_000);
    expect(last()).toEqual({ terminalId: 't1', ids: [a, b], authorCanSend: false });
    const before = api.queues.length;
    await settle(10_000);
    expect(api.queues.length).toBe(before); // nothing has changed
    report('done');
    await settle(QUEUE_PUBLISH_DELAY_MS + 300);
    expect(last()?.ids).toEqual([b]);
    api.order('cancel', b);
    await settle(5_000);
    expect(last()?.ids).toEqual([]);
  });

  it('is told for the first time after each start, also when it is empty', async () => {
    const { api, store } = await setup();
    await settle(1_000);
    expect(api.queues).toEqual([{ terminalId: 't1', ids: [], authorCanSend: false }]);
    const [share] = store.getSnapshot().shares;
    api.setView({ shares: [{ ...share, state: 'paused' }] });
    await settle(1_000);
    expect(api.queues.length).toBe(1);
    api.setView({ shares: [{ ...share, state: 'live' }] });
    await settle(1_000);
    expect(api.queues.length).toBe(2);
  });

  /** A line of our own making, for what the real one is only for a moment. */
  function publisher(publish: () => Promise<boolean> = async () => true) {
    const api = createFakeShareApi({ shares: [fakeShare()] });
    const publishQueue = vi.spyOn(api, 'publishQueue').mockImplementation(publish);
    const now = { rows: [] as QueueRow[], can: true };
    let tell = () => {};
    stop = startQueuePublisher(createShareStore(api), {
      rows: () => now.rows, authorCanSend: () => now.can, subscribeRows: (fn) => { tell = fn; return () => {}; },
    });
    const set = (...rows: [string, QueueRow['state']][]) => {
      now.rows = rows.map(([id, state]) => ({ id, state, author: { id: 'p', name: 'x', kind: 'guest' }, text: id, cameAt: 0, canSend: true }));
      tell();
    };
    return { now, set, tell: () => tell(), sent: () => publishQueue.mock.calls.map(([x]) => [x.ids.join(), x.authorCanSend]) };
  }

  it('goes out once in 250 ms at most, with what counts then', async () => {
    const { now, set, tell, sent } = publisher();
    set(['a', 'waiting']);
    set(['a', 'waiting'], ['b', 'waiting']);
    await settle(QUEUE_PUBLISH_DELAY_MS - 1);
    expect(sent()).toEqual([]);
    await settle(1);
    expect(sent()).toEqual([['a,b', true]]);
    now.can = false;
    tell();
    set(['a', 'owed'], ['b', 'waiting']);
    await settle(QUEUE_PUBLISH_DELAY_MS - 1);
    expect(sent().length).toBe(1);
    await settle(1);
    expect(sent()[1]).toEqual(['a,b', false]);
    // The first of the line for the guests is not the first of the line then.
    now.can = true;
    set(['a', 'writing'], ['b', 'waiting']);
    await settle(1_000);
    expect(sent().slice(2)).toEqual([['b', false]]);
  });

  it('is tried again after it failed', async () => {
    let ok = false;
    const { set, sent } = publisher(async () => ok);
    set(['a', 'waiting']);
    await settle(QUEUE_PUBLISH_DELAY_MS + 1_000);
    expect(sent().length).toBe(1);
    ok = true;
    await settle(QUEUE_RETRY_MS + 5_000);
    expect(sent()).toEqual([['a', true], ['a', true]]);
  });
});
