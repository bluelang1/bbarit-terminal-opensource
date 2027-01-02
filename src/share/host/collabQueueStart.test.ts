// The start of the line in a window that was loaded again: the server still counts what the page before had taken.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { resetInputGate, setInputGateSubmitKeyResolver } from '../../terminal/inputGate';
import { dropRequestHistory } from '../../terminal/requestHistory';
import { requestRowsOf, startCollabQueue } from './collabQueueHost';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { createShareStore } from './shareStore';

const guest = fakeParticipant('민수');
let stop: () => void = () => {};
const settle = () => vi.advanceTimersByTimeAsync(10);

function setup(reset: () => Promise<void>, inMain = true) {
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, participants: [guest] })] });
  const requestsReset = vi.spyOn(api, 'requestsReset').mockImplementation(reset);
  stop = startCollabQueue(createShareStore(api), () => ({
    readTail: async () => '', agentState: () => 'working', prepare: async () => {}, guestWord: '손님',
  }), () => inMain);
  return { api, requestsReset };
}

beforeEach(() => {
  vi.useFakeTimers();
  setAgentPresenceHost(() => 'running');
  setInputGateSubmitKeyResolver(() => ({ key: '\r', isClaudeTab: true }));
});
afterEach(() => {
  stop();
  resetInputGate();
  dropRequestHistory('t1');
  setAgentPresenceHost(() => undefined);
  vi.useRealTimers();
});

it('frees the places of the page before once, and takes no request until that is over', async () => {
  let isFree: () => void = () => {};
  const { api, requestsReset } = setup(() => new Promise((done) => { isFree = done; }));
  await settle();
  const requestId = api.request('share-t1', guest.id, 'a');
  await settle();
  // Taken before that, its place would be freed with the others.
  expect([api.answers, requestRowsOf('t1')]).toEqual([[], []]);
  isFree();
  await settle();
  expect(api.answers).toEqual([{ requestId, accepted: true }]);
  api.request('share-t1', guest.id, 'b');
  await settle();
  expect(requestRowsOf('t1').map((r) => r.text)).toEqual(['a', 'b']);
  expect(requestsReset).toHaveBeenCalledTimes(1);
});

it('takes requests also when that failed', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { api } = setup(async () => { throw new Error('no'); });
  api.request('share-t1', guest.id, 'a');
  await settle();
  expect(requestRowsOf('t1').map((r) => r.text)).toEqual(['a']);
  expect(error).toHaveBeenCalledWith('[Share] share_requests_reset failed');
  error.mockRestore();
});

it('leaves them alone in another window', async () => {
  const { requestsReset } = setup(async () => {}, false);
  await settle();
  expect(requestsReset).not.toHaveBeenCalled();
});
