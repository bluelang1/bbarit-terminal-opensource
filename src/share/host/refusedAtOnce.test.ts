// A request that is refused before it ever waited leaves no row in the history: a guest could send one a second,
// and push out all that the host has there. The real gate and the real history.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import { resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver } from '../../terminal/inputGate';
import type { AgentTabState } from '../../terminal/programStatus';
import { dropRequestHistory, recordHostPrompt, REQUEST_HISTORY_LIMIT, requestHistoryOf, subscribeRequestHistory } from '../../terminal/requestHistory';
import { cancelRequest, startCollabQueue } from './collabQueueHost';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { createShareStore } from './shareStore';

const guest = fakeParticipant('민수');
let presence: AgentPresence = 'running';
let agent: AgentTabState = 'idle';
let isClaudeTab = true;
let stop: () => void = () => {};
const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function setup() {
  const invites = [{ id: guest.inviteId!, name: guest.name, createdAt: 1, revokedAt: null, connected: true }];
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, invites, participants: [guest] })] });
  stop = startCollabQueue(createShareStore(api), () => ({
    readTail: async () => '', agentState: () => agent, prepare: async () => {}, guestWord: '손님',
  }), () => true);
  await settle(0);
  return { api, done: vi.spyOn(api, 'requestDone'), ask: (text: string) => api.request('share-t1', guest.id, text) };
}

beforeEach(() => {
  vi.useFakeTimers();
  presence = 'running'; agent = 'idle'; isClaudeTab = true;
  setAgentPresenceHost(() => presence);
  setInputGateHost({ getWriter: () => () => {}, getAgentState: () => agent, isBracketedPaste: () => true, isAgentRunning: () => presence === 'running' });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', ...(isClaudeTab && { isClaudeTab }) }));
});
afterEach(() => {
  stop();
  resetInputGate();
  dropRequestHistory('t1');
  setAgentPresenceHost(() => undefined);
  localStorage.clear();
  vi.useRealTimers();
});

it.each<[string, string, (api: Awaited<ReturnType<typeof setup>>['api']) => void]>([
  ['a shell is there', 'no-agent', () => { presence = 'shell'; }],
  ['it is no Claude tab', 'no-agent', () => { isClaudeTab = false; }],
  ['the system does not know what is in front', 'no-agent', (api) => { vi.spyOn(api, 'requestGate').mockResolvedValue({ ok: false, reason: 'unknown' }); }],
])('keeps the rows of the host and adds none, and tells the guest, when %s', async (_, reason, act) => {
  const { api, done, ask } = await setup();
  for (let i = 0; i < REQUEST_HISTORY_LIMIT; i += 1) recordHostPrompt('t1', `mine ${i}`);
  const before = requestHistoryOf('t1').map((r) => r.id);
  act(api);
  const changed = vi.fn();
  const unsubscribe = subscribeRequestHistory(changed);
  const ids: string[] = [];
  for (let i = 0; i < 20; i += 1) { ids.push(ask(`x${i}`)); await settle(1_000); }
  unsubscribe();
  expect(requestHistoryOf('t1').map((r) => r.id)).toEqual(before);
  // Each change writes the whole history.
  expect(changed).not.toHaveBeenCalled();
  expect(done.mock.calls.map(([end]) => end)).toEqual(ids.map((requestId) => ({ requestId, status: 'refused', reason })));
});

it('keeps one that the host cancels during its first look, or for which he switches requests off then', async () => {
  const { api, ask } = await setup();
  vi.spyOn(api, 'requestGate').mockImplementationOnce(async ({ requestId }) => { cancelRequest('t1', requestId); return { ok: true }; })
    .mockResolvedValueOnce({ ok: false, reason: 'notAllowed' });
  ask('a');
  await settle(1_000);
  ask('b');
  await settle(1_000);
  expect(requestHistoryOf('t1').map((r) => [r.text, r.status, r.refusedReason])).toEqual([
    ['b', 'refused', 'not-allowed'], ['a', 'refused', 'cancelled'],
  ]);
});

it('keeps one that has waited', async () => {
  const { ask } = await setup();
  agent = 'working';
  ask('a');
  ask('b');
  await settle(1_000);
  presence = 'shell';
  await settle(1_000);
  // Also when it was its first look, because another one was in front of it.
  expect(requestHistoryOf('t1').map((r) => [r.text, r.status, r.refusedReason])).toEqual([
    ['b', 'refused', 'no-agent'], ['a', 'refused', 'no-agent'],
  ]);
});
