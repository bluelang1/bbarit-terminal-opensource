import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isTabNotStarted, PTY_ASK_MS, type TabStartSigns } from './tabNotStarted';

const signs = (more: Partial<TabStartSigns> = {}): TabStartSigns => (
  { isDeferred: true, isStartedHere: false, isPoppedOut: false, askAlive: vi.fn(async () => false), ...more }
);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('a tab that was restored and never opened has not started', async () => {
  expect(await isTabNotStarted(signs())).toBe(true);
});

it('a tab that is put off again after the page was loaded anew has started when its PTY lives', async () => {
  expect(await isTabNotStarted(signs({ askAlive: async () => true }))).toBe(false);
});

it('the others have started, and the backend is not asked', async () => {
  for (const more of [{ isDeferred: false }, { isStartedHere: true }, { isPoppedOut: true }]) {
    const tab = signs(more);
    expect(await isTabNotStarted(tab)).toBe(false);
    expect(tab.askAlive).not.toHaveBeenCalled();
  }
});

it('without an answer it counts as not started, in time for ctl', async () => {
  expect(await isTabNotStarted(signs({ askAlive: async () => { throw new Error('no backend'); } }))).toBe(true);
  let answer: boolean | undefined;
  void isTabNotStarted(signs({ askAlive: () => new Promise(() => {}) })).then((res) => { answer = res; });
  await vi.advanceTimersByTimeAsync(PTY_ASK_MS - 1);
  expect(answer).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(answer).toBe(true);
});
