// The window with the real line behind it: useRequestRows and cancelRequest are not mocked here.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));
vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { resetInputGate, setInputGateSubmitKeyResolver } from '../../terminal/inputGate';
import { dropRequestHistory } from '../../terminal/requestHistory';
import { startCollabQueue } from './collabQueueHost';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { RequestWindow } from './RequestWindow';
import { createShareStore } from './shareStore';

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  setAgentPresenceHost(() => 'running');
  setInputGateSubmitKeyResolver(() => ({ key: '\r', isClaudeTab: true }));
});
afterEach(() => {
  cleanup();
  resetInputGate();
  dropRequestHistory('t1');
  setAgentPresenceHost(() => undefined);
  vi.useRealTimers();
});

it('shows what is in the line, and takes out what the host cancels', async () => {
  const minsu = fakeParticipant('민수');
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, participants: [minsu] })] });
  const store = createShareStore(api);
  const stop = startCollabQueue(store, () => ({
    readTail: async () => '', agentState: () => 'working', prepare: async () => {}, guestWord: '손님',
  }), () => true);
  const { container } = render(<RequestWindow terminalId="t1" store={store} />);
  const texts = () => [...container.querySelectorAll('li')].map((li) => li.querySelector('.request-window-text')!.textContent);
  await settle();
  expect(texts()).toEqual([]);

  act(() => { api.request('share-t1', minsu.id, 'one'); api.request('share-t1', minsu.id, 'two'); });
  await settle();
  expect(texts()).toEqual(['one', 'two']);
  expect(container.querySelector('.request-window-why')!.textContent).toBe('작업이 끝나면 들어갑니다');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '보내기' }).disabled).toBe(true);

  fireEvent.click(screen.getAllByRole('button', { name: '취소' })[0]);
  await settle();
  expect(texts()).toEqual(['two']);
  expect(api.answers.at(-1)).toMatchObject({ status: 'refused', reason: 'cancelled' });

  act(() => stop());
  expect(texts()).toEqual([]);
});
