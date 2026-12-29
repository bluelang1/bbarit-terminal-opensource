// What the host sees of the line of requests. What the line itself does: collabQueue.test.ts.
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranslation } from '../../i18n';
import { CollabBar } from './CollabBar';
import type { QueueRow, WaitReason } from './collabQueue';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { RequestWindow, TOO_LATE_MS } from './RequestWindow';
import type { SharedTab } from './shareApi';
import { createShareStore } from './shareStore';

vi.mock('../../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: 'ko' } }) }));
const queue = vi.hoisted(() => ({ rows: [] as unknown[], cancel: vi.fn(() => 'cancelled'), send: vi.fn(() => 'notNow') }));
vi.mock('./collabQueueHost', () => ({ useRequestRows: () => queue.rows, cancelRequest: queue.cancel, sendRequestNow: queue.send }));

const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const row = (id: string, { name, id: who }: { name: string; id: string }, rest: Partial<QueueRow> = {}): QueueRow => ({
  id, author: { id: who, name, kind: 'guest' }, text: `text of ${id}`, cameAt: 1, state: 'waiting', canSend: false, ...rest,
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
afterEach(() => { cleanup(); queue.cancel.mockClear(); queue.send.mockClear(); });

describe('RequestWindow', () => {
  it('is as high for any number of requests, so that the terminal keeps its size', async () => {
    const shapes: string[] = [];
    for (const count of [0, 1, 3, 20]) {
      const rows = Array.from({ length: count }, (_, i) => row(`r${i}`, minsu, i === 0 ? { why: 'typing' } : {}));
      const { root, items, unmount } = await setup(rows);
      expect(items()).toHaveLength(count);
      expect(root()!.textContent!.includes('대기 중인 요청이 없습니다')).toBe(count === 0);
      shapes.push(`${root()!.className}|${root()!.getAttribute('style')}|${root()!.childElementCount}`);
      unmount();
    }
    expect(new Set(shapes).size).toBe(1);
    const css = readFileSync('src/share/host/share-host.css', 'utf8');
    for (const selector of ['.request-window', '.request-window.is-folded', '.request-window-body']) {
      const rule = css.split(`\n${selector} {`)[1]?.split('}')[0];
      expect(rule, selector).toMatch(/\sheight: \d+px;/);
    }
  });

  it('says for a moment that a request went in already, also when its row is gone', async () => {
    vi.useFakeTimers();
    try {
      queue.cancel.mockReturnValueOnce('tooLate');
      const rows = [row('r1', minsu), row('r2', jiyoung)];
      const { items, store, rerender } = await setup(rows);
      fireEvent.click(screen.getAllByRole('button', { name: '취소' })[0]);
      expect(items().map((li) => li.textContent!.includes('이미 들어갔습니다'))).toEqual([true, false]);
      queue.rows = rows.slice(1);
      rerender(<RequestWindow terminalId={tab} store={store} />);
      expect(items().map((li) => li.textContent!.includes('이미 들어갔습니다'))).toEqual([true, false]);
      expect(items().map((li) => li.querySelector('.request-window-place')!.textContent)).toEqual(['', '▶']);
      expect(items()[0].querySelector('button')).toBeNull();
      act(() => { vi.advanceTimersByTime(TOO_LATE_MS); });
      expect(items().map((li) => li.querySelector('.request-window-text')!.textContent)).toEqual(['text of r2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('has only the start of a long text in the title', async () => {
    const { items } = await setup([row('r1', minsu, { text: `${'😀'.repeat(300)}\ntwo` })]);
    expect(items()[0].querySelector('.request-window-text')!.getAttribute('title')).toBe('😀'.repeat(200));
  });

  it('lists the requests in their order, with who wrote them and the first line in the title', async () => {
    const { items } = await setup([row('r1', minsu, { text: 'one\ntwo' }), row('r2', jiyoung)]);
    expect(items().map((li) => li.querySelector('.request-window-place')!.textContent)).toEqual(['▶', '2']);
    expect(items().map((li) => li.querySelector('.request-window-author')!.textContent)).toEqual(['민수', expect.stringMatching(/^지영 \(.+\)$/)]);
    expect(items()[0].querySelector('.request-window-text')!.getAttribute('title')).toBe('one');
  });

  it('can be scrolled with the keyboard', async () => {
    await setup([row('r1', minsu), row('r2', jiyoung)]);
    const list = screen.getByRole('region', { name: '요청' });
    expect([list.className, list.tabIndex]).toEqual(['request-window-body', 0]);
  });

  it.each<[WaitReason, string]>([
    ['working', '작업이 끝나면 들어갑니다'], ['dialog', '승인 창에 먼저 답해 주세요'], ['box', '터미널에 치던 글이 있습니다'],
    ['leftover', '입력창에 남은 글이 있습니다'], ['typing', '입력이 멈추면 들어갑니다'], ['noReaction', '에이전트가 반응하지 않습니다'],
    ['noSubmitKey', '전송 키를 확인해 주세요'], ['notRunning', '에이전트가 돌고 있지 않습니다'],
    ['unknown', '에이전트 상태를 알 수 없습니다. 알려 오면 이어집니다'], ['manual', '화면을 확인하고 [보내기]를 눌러 주세요'],
    ['shellPrompt', '셸 프롬프트로 보입니다. 에이전트가 돌고 있는지 확인해 주세요'],
    ['ownLeftover', '앱이 대신 넣은 글이 입력창에 남아 있습니다. 보내거나 지운 뒤 [입력창이 비어 있음]을 눌러 주세요'],
  ])('says why the first one waits: %s', async (why, text) => {
    const { items } = await setup([row('r1', minsu, { why }), row('r2', jiyoung)]);
    expect(items().map((li) => li.querySelector('.request-window-why')?.textContent)).toEqual([text, undefined]);
    expect(getTranslation('en', `share.queue.why.${why}`)).not.toBe(text);
  });

  it('cancels the one that was clicked, and offers that for none that is being typed', async () => {
    const { items } = await setup([row('r1', minsu, { state: 'writing' }), row('r2', jiyoung), row('r3', minsu, { state: 'owed' })]);
    expect(items().map((li) => li.querySelectorAll('[aria-label="취소"]').length)).toEqual([0, 1, 1]);
    fireEvent.click(screen.getAllByRole('button', { name: '취소' })[0]);
    expect(queue.cancel.mock.calls).toEqual([[tab, 'r2']]);
  });

  it('has the button that sends now in the first row alone, and sends that one', async () => {
    const { items } = await setup([row('r1', minsu, { canSend: true, why: 'box' }), row('r2', jiyoung)]);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: '보내기' });
    expect(items()[0].contains(button)).toBe(true);
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(queue.send.mock.calls).toEqual([[tab, 'r1']]);
    // Whatever the answer is, the row itself says what goes on.
    expect(items().map((li) => li.querySelector('.request-window-why')?.textContent)).toEqual(['터미널에 치던 글이 있습니다', undefined]);
    expect(getTranslation('en', 'share.queue.send')).toBe('Send');
  });

  it.each<[string, Partial<QueueRow>]>([
    ['the agent works', { why: 'working' }], ['it is being typed', { state: 'writing' }], ['its Enter is owed', { state: 'owed', why: 'dialog' }],
  ])('keeps that button, switched off, while %s', async (_, rest) => {
    await setup([row('r1', minsu, rest), row('r2', jiyoung)]);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: '보내기' });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(queue.send).not.toHaveBeenCalled();
  });

  it('does not offer to send a request that is only shown because it went in already', async () => {
    queue.cancel.mockReturnValueOnce('tooLate');
    const rows = [row('r1', minsu), row('r2', jiyoung, { canSend: true })];
    const { items, store, rerender } = await setup(rows);
    fireEvent.click(screen.getAllByRole('button', { name: '취소' })[0]);
    queue.rows = rows.slice(1);
    rerender(<RequestWindow terminalId={tab} store={store} />);
    expect(items()).toHaveLength(2);
    expect(items()[1].contains(screen.getByRole('button', { name: '보내기' }))).toBe(true);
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
