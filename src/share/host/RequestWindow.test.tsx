// What the host sees of the line of requests. What the line itself does: collabQueue.test.ts.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranslation } from '../../i18n';
import { CollabBar } from './CollabBar';
import type { QueueRow, WaitReason } from './collabQueue';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { RequestWindow } from './RequestWindow';
import type { SharedTab } from './shareApi';
import { createShareStore } from './shareStore';

vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));
const queue = vi.hoisted(() => ({ rows: [] as unknown[], cancel: vi.fn(() => 'cancelled') }));
vi.mock('./collabQueueHost', () => ({ useRequestRows: () => queue.rows, cancelRequest: queue.cancel }));

const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const row = (id: string, { name, id: who }: { name: string; id: string }, rest: Partial<QueueRow> = {}): QueueRow => ({
  id, author: { id: who, name, kind: 'guest' }, text: `text of ${id}`, cameAt: 1, state: 'waiting', ...rest,
});

let nextTab = 0;
let tab = '';
const storeOf = (share: Partial<SharedTab>) => createShareStore(createFakeShareApi({
  shares: [fakeShare({ terminalId: tab, allowRequests: true, participants: [minsu, jiyoung], ...share })],
}));
async function setup(rows: QueueRow[], share: Partial<SharedTab> = {}) {
  queue.rows = rows;
  const store = storeOf(share);
  const rendered = render(<RequestWindow terminalId={tab} store={store} />);
  await act(async () => {});
  const root = () => rendered.container.querySelector<HTMLElement>('[data-guide="request-window"]');
  return { ...rendered, store, root, items: () => [...rendered.container.querySelectorAll('li')] };
}

// What is folded is kept for each terminal.
beforeEach(() => { nextTab += 1; tab = `tab-${nextTab}`; });
afterEach(() => { cleanup(); queue.cancel.mockClear(); });

describe('RequestWindow', () => {
  it('lists the requests in their order, with who wrote them and the whole text in the title', async () => {
    const { items } = await setup([row('r1', minsu, { text: 'one\ntwo' }), row('r2', jiyoung)]);
    expect(items().map((li) => li.querySelector('.request-window-place')!.textContent)).toEqual(['▶', '2']);
    expect(items().map((li) => li.querySelector('.request-window-author')!.textContent)).toEqual(['민수', expect.stringMatching(/^지영 \(.+\)$/)]);
    expect(items()[0].querySelector('.request-window-text')!.getAttribute('title')).toBe('one\ntwo');
  });

  it.each<[WaitReason, string]>([
    ['working', '작업이 끝나면 들어갑니다'], ['dialog', '승인 창에 먼저 답해 주세요'], ['box', '터미널에 치던 글이 있습니다'],
    ['leftover', '입력창에 남은 글이 있습니다'], ['typing', '입력이 멈추면 들어갑니다'], ['noReaction', '에이전트가 반응하지 않습니다'],
    ['noSubmitKey', '전송 키를 확인해 주세요'], ['notRunning', '에이전트가 돌고 있지 않습니다'],
  ])('says why the first one waits: %s', async (why, text) => {
    const { items } = await setup([row('r1', minsu, { why }), row('r2', jiyoung)]);
    expect(items().map((li) => li.querySelector('.request-window-why')?.textContent)).toEqual([text, undefined]);
    expect(getTranslation('en', `share.queue.why.${why}`)).not.toBe(text);
  });

  it('cancels the one that was clicked, and offers that for none that is being typed', async () => {
    const { items } = await setup([row('r1', minsu, { state: 'writing' }), row('r2', jiyoung), row('r3', minsu, { state: 'owed' })]);
    expect(items().map((li) => li.querySelectorAll('button').length)).toEqual([0, 1, 1]);
    fireEvent.click(screen.getAllByRole('button', { name: '취소' })[0]);
    expect(queue.cancel.mock.calls).toEqual([[tab, 'r2']]);
  });

  it('shows only how many wait when it is folded, and stays so for this terminal', async () => {
    const rows = [row('r1', minsu), row('r2', jiyoung)];
    const { items, unmount } = await setup(rows);
    fireEvent.click(screen.getByRole('button', { name: '요청', expanded: true }));
    expect(items()).toEqual([]);
    expect(screen.getByRole('button', { name: '대기 2', expanded: false })).toBeTruthy();
    unmount();
    const again = await setup(rows);
    expect(again.items()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '대기 2' }));
    expect(again.items()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '요청' }));
    again.unmount();
    tab = 'another';
    expect((await setup(rows)).items()).toHaveLength(2);
  });

  it.each<[string, Partial<SharedTab>]>([
    ['requests are off', { allowRequests: false }], ['the share is paused', { state: 'paused' }], ['another tab is shared', { terminalId: 'other' }],
  ])('is nothing when %s', async (_, share) => {
    const { container } = await setup([row('r1', minsu)], share);
    expect(container.innerHTML).toBe('');
  });

  it('is below the bar, but not in the window of a popped-out terminal', async () => {
    const { store, unmount } = await setup([row('r1', minsu)]);
    unmount();
    const bar = (guestRow: boolean) => (
      <CollabBar terminalId={tab} tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} guestRow={guestRow} />
    );
    const { container, rerender } = render(bar(true));
    await act(async () => {});
    expect(container.lastElementChild!.getAttribute('data-guide')).toBe('request-window');
    rerender(bar(false));
    expect(container.querySelector('[data-guide="request-window"]')).toBeNull();
  });
});
