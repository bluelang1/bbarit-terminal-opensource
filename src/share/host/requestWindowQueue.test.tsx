// The window with the real line behind it: useRequestRows and cancelRequest are not mocked here.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('what the host writes below the list', () => {
  let stop = () => {};
  afterEach(() => { stop(); });
  async function setup() {
    const minsu = fakeParticipant('민수');
    const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, participants: [minsu] })] });
    const store = createShareStore(api);
    stop = startCollabQueue(store, () => ({
      readTail: async () => '', agentState: () => 'working', prepare: async () => {}, guestWord: '손님',
    }), () => true);
    const view = () => <RequestWindow terminalId="t1" store={store} />;
    const { container, unmount } = render(view());
    await settle();
    const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
    return {
      api, minsu, container, unmount, view, field,
      write: (value: string) => fireEvent.change(field(), { target: { value } }),
      rows: () => [...container.querySelectorAll('li')].map((li) => (
        [li.querySelector('.request-window-author')!.textContent, li.querySelector('.request-window-text')!.textContent])),
    };
  }

  it('gets into the line behind those that wait, with Enter or the button, and is shown as "me"', async () => {
    const { api, minsu, write, field, rows } = await setup();
    act(() => { api.request('share-t1', minsu.id, 'one'); });
    await settle();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '추가' }).disabled).toBe(true);
    write('two\nlines');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(field().value).toBe('');
    write('three');
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    expect(rows()).toEqual([['민수', 'one'], ['나', 'two\nlines'], ['나', 'three']]);
    fireEvent.click(screen.getAllByRole('button', { name: '취소' })[1]);
    expect(rows()).toEqual([['민수', 'one'], ['나', 'three']]);
  });

  it.each<[string, KeyboardEventInit]>([
    ['ends a syllable', { isComposing: true }], ['ends a syllable in a WebView that does not say so', { keyCode: 229 }], ['comes with Shift', { shiftKey: true }],
  ])('is not added by an Enter that %s', async (_, init) => {
    const { write, field, rows } = await setup();
    write('한글');
    // true: the field gets the key.
    expect(fireEvent.keyDown(field(), { key: 'Enter', ...init })).toBe(true);
    expect([rows(), field().value]).toEqual([[], '한글']);
  });

  it('stays in the field with the reason when it is not taken, and nothing changes its height', async () => {
    const { container, write, field, rows } = await setup();
    const shape = () => { const el = container.querySelector('.request-window')!; return [el.className, el.getAttribute('style')]; };
    const before = shape();
    write('x'.repeat(4_001));
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect([screen.getByRole('alert').textContent, field().value.length, rows()]).toEqual(['너무 깁니다. 4,000자까지 쓸 수 있습니다', 4_001, []]);
    expect(shape()).toEqual(before);
    write('a');
    expect(screen.queryByRole('alert')).toBeNull();
    const css = readFileSync('src/share/host/share-host.css', 'utf8');
    expect(css).toMatch(/\n\.request-window-composer \{[^}]*\sheight: 28px;/);
    expect(css).toMatch(/\n\.request-window-composer textarea \{[^}]*position: absolute;[^}]*max-height: 56px;/);
  });

  it('is still there after the window was folded or the tab was left', async () => {
    const { write, field, unmount, view } = await setup();
    write('half');
    fireEvent.click(screen.getByRole('button', { name: '요청' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /대기/ }));
    expect(field().value).toBe('half');
    unmount();
    render(view());
    expect(field().value).toBe('half');
    write('');
  });
});
