// Where the install command runs, and that it runs soon or never.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../terminal/buttonInput', () => ({ queueButtonInput: h.send }));

import { runInNewTab, TAB_START_MS, type InstallTabs } from './installTab';

const COMMAND = 'brew install cloudflared';

function tabs(more: Partial<InstallTabs> = {}) {
  return {
    project: { id: 'p1', workDir: '/work' },
    openShellTab: vi.fn<InstallTabs['openShellTab']>(() => 'new-tab'),
    showTerminals: vi.fn<NonNullable<InstallTabs['showTerminals']>>(),
    isReady: vi.fn<InstallTabs['isReady']>(() => true),
    ...more,
  };
}
const run = (host: InstallTabs) => runInNewTab(COMMAND, 'Install cloudflared', host);

beforeEach(() => {
  vi.useFakeTimers();
  h.send.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => { vi.useRealTimers(); });

describe('runInNewTab', () => {
  it('types the command into the new tab, once its shell has started', async () => {
    let ready = false;
    const host = tabs({ isReady: vi.fn(() => ready) });
    const outcome = run(host);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(host.openShellTab).toHaveBeenCalledWith('Install cloudflared');
    expect(host.showTerminals).toHaveBeenCalledWith('p1');
    expect(h.send).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toBe('opened');
    expect(host.isReady).toHaveBeenCalledWith('new-tab');
    expect(h.send.mock.calls.map((call) => call.slice(0, 2))).toEqual([['new-tab', COMMAND]]);
  });

  it('drops the command for good when the tab does not start', async () => {
    let ready = false;
    const outcome = run(tabs({ isReady: () => ready }));
    await vi.advanceTimersByTimeAsync(TAB_START_MS + 1_000);
    await expect(outcome).resolves.toBe('failed');
    ready = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    ['no project is open', { project: undefined }, 'failed'],
    ['the project is on another computer', { project: { id: 'p1', workDir: ' ssh://me@host/work' } }, 'remote'],
  ] as const)('opens no tab when %s', async (_, more, outcome) => {
    const host = tabs(more);
    await expect(run(host)).resolves.toBe(outcome);
    expect(host.openShellTab).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('says so when no tab was made or it does not take the command', async () => {
    await expect(run(tabs({ openShellTab: () => undefined }))).resolves.toBe('failed');
    expect(h.send).not.toHaveBeenCalled();
    h.send.mockResolvedValue({ ok: false, reason: 'no-writer' });
    await expect(run(tabs())).resolves.toBe('failed');
  });

  it('adds the tab to the picked ones of the monitor layout, and keeps "all" as it is', async () => {
    let picked = new Set(['a']);
    const changeMonitorSelection: InstallTabs['changeMonitorSelection'] = (change) => { picked = change(picked); };
    await run(tabs({ changeMonitorSelection }));
    expect([...picked]).toEqual(['a', 'new-tab']);
    picked = new Set();
    await run(tabs({ changeMonitorSelection }));
    expect(picked.size).toBe(0);
  });
});
