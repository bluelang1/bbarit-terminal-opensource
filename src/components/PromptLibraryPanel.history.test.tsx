import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { store } = vi.hoisted(() => ({ store: new Map<string, string>() }));
vi.mock('../hooks/useKV', () => ({
  kvGet: vi.fn(async (k: string) => store.get(k) ?? null),
  kvSet: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
  kvDelete: vi.fn(async (k: string) => { store.delete(k); }),
  kvKeyDegraded: () => false,
}));
vi.mock('../i18n', () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => f ?? k, locale: 'en' }),
}));

import { kvGet, kvSet } from '../hooks/useKV';
import { parsePromptPanelTab, setSessionPromptPanelTab, visiblePromptPanelTab } from '../promptPanelTab';
import { dropRequestHistory, recordHostPrompt, requestHistoryKey } from '../terminal/requestHistory';
import { historyResendBlock, unopenedTerminalIds, type HistoryResendBlock } from '../terminal/requestHistoryRules';
import { readFileSync } from 'node:fs';
import { PromptLibraryPanel } from './PromptLibraryPanel';
import { requestSender, requestStamp, zoneCode } from './RequestHistoryList';

let seq = 0;
let T = '';
beforeEach(() => { T = `panel-${++seq}`; store.clear(); });
afterEach(() => { cleanup(); setSessionPromptPanelTab(null); vi.mocked(kvGet).mockClear(); vi.mocked(kvSet).mockClear(); });

const tab = (name: string) => document.querySelector<HTMLElement>(`[data-prompt-tab="${name}"]`);
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-request-id]')];

/** `onSend` is the History tab's own send; the library's must never be called for a row. */
function renderPanel(terminalId: string | undefined, block: HistoryResendBlock = null) {
  const onSend = vi.fn();
  const libraryOnSend = vi.fn();
  const ui = (id: string | undefined, b: HistoryResendBlock) => (
    <PromptLibraryPanel isOpen onClose={() => {}} onSend={libraryOnSend} projectPath="/w/app" terminalId={id} historyBlock={b} onSendHistory={onSend} />
  );
  const utils = render(ui(terminalId, block));
  return { onSend, libraryOnSend, view: (id?: string, b: HistoryResendBlock = null) => utils.rerender(ui(id, b)) };
}

describe('rules', () => {
  it('a row may be sent only to an agent known to be running and not blocked', () => {
    expect(historyResendBlock(undefined, false)).toBe('not-running');
    expect(historyResendBlock({ state: 'idle', resetAt: 5 }, false)).toBe('not-running');
    expect(historyResendBlock({ state: 'done' }, true)).toBe('not-running');
    expect(historyResendBlock({ state: 'blocked' }, false)).toBe('waiting');
    for (const state of ['idle', 'working', 'done'] as const) expect(historyResendBlock({ state }, false)).toBeNull();
  });

  it('finds the tabs of projects left unchecked at startup, and the app drops their history', () => {
    const entries = [
      { project: { id: 'a', terminals: [{ id: 'a1' }, { id: 'shared' }] } },
      { project: { id: 'b', terminals: [{ id: 'b1' }, { id: 'b2' }, { id: 'shared' }] } },
      { project: { id: 'c' } },
    ];
    expect(unopenedTerminalIds(entries, new Set(['a']))).toEqual(['b1', 'b2']);
    expect(unopenedTerminalIds(entries, new Set(['a', 'b', 'c']))).toEqual([]);
    const app = readFileSync('src/App.tsx', 'utf8');
    expect(app).toContain('unopenedTerminalIds(gate.entries, gate.selected).forEach((id) => dropRequestHistory(id));');
  });
});

describe('PromptLibraryPanel History tab', () => {
  it.each([
    ['not-running', 'promptLib.history.notRunning'], ['waiting', 'promptLib.history.waiting'],
  ] as const)('sends nothing while %s and says why', async (block, reason) => {
    recordHostPrompt(T, 'rm the build folder');
    const { onSend, libraryOnSend, view } = renderPanel(T, block);
    await act(async () => {});
    fireEvent.click(tab('history')!);
    expect(document.querySelector('[data-history-block]')?.textContent).toBe(reason);
    expect(rows()[0].getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(rows()[0]);
    expect(onSend).not.toHaveBeenCalled();
    view(T, null);
    expect(document.querySelector('[data-history-block]')).toBeNull();
    fireEvent.click(rows()[0]);
    expect(onSend.mock.calls).toEqual([['rm the build folder']]);
    expect(libraryOnSend).not.toHaveBeenCalled();
  });

  it('has no History button until the terminal in view has an entry, and never switches by itself', async () => {
    renderPanel(T);
    await act(async () => {});
    expect(tab('history')).toBeNull();
    act(() => recordHostPrompt(`${T}-other`, 'elsewhere'));
    expect(tab('history')).toBeNull();
    act(() => recordHostPrompt(T, 'hello'));
    expect(tab('history')?.textContent).toBe('promptLib.history.tab');
    expect(tab('history')?.getAttribute('aria-pressed')).toBe('false');
    expect(tab('project')?.getAttribute('aria-pressed')).toBe('true');
    expect(rows()).toHaveLength(0);
  });

  it('lists the newest first with time and author, and re-sends a clicked row through onSend only', async () => {
    recordHostPrompt(T, 'older', { at: new Date(2026, 0, 2, 9, 5).getTime() });
    recordHostPrompt(T, 'line 1\nline 2', { at: new Date(2026, 0, 2, 14, 7).getTime() });
    const { onSend } = renderPanel(T);
    await act(async () => {});
    fireEvent.click(tab('history')!);
    await act(async () => {});
    const zone = zoneCode(Date.now());
    const tail = zone ? ` (${zone})` : '';
    expect(rows().map(r => r.textContent)).toEqual([
      `promptLib.history.me2026-01-02 14:07:00${tail}line 1\nline 2`,
      `promptLib.history.me2026-01-02 09:05:00${tail}older`,
    ]);
    expect(requestStamp(new Date(2026, 11, 3, 4, 5, 6).getTime())).toBe(`2026-12-03 04:05:06${tail}`);
    vi.mocked(kvSet).mockClear();
    fireEvent.click(rows()[0]);
    await act(async () => {});
    expect(onSend.mock.calls).toEqual([['line 1\nline 2']]);
    // Re-sending does not touch the prompt library or the history by itself.
    expect(kvSet).not.toHaveBeenCalled();
  });

  it('marks a cut row, explains it and does not send it', async () => {
    recordHostPrompt(T, 'the beginning', { truncated: true });
    const { onSend } = renderPanel(T);
    await act(async () => {});
    fireEvent.click(tab('history')!);
    const [row] = rows();
    expect(row.textContent).toContain('promptLib.history.truncated');
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.getAttribute('title')).toBe('promptLib.history.truncatedHint');
    fireEvent.click(row);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('marks what the app typed in, and still sends it again', async () => {
    recordHostPrompt(T, 'nightly check', { automatic: true });
    recordHostPrompt(T, 'by hand');
    const { onSend } = renderPanel(T);
    await act(async () => {});
    fireEvent.click(tab('history')!);
    expect(rows().map((r) => r.textContent?.includes('promptLib.history.automatic'))).toEqual([false, true]);
    // Me, auto and somebody else each get their own badge.
    expect(rows().map((r) => r.querySelector('[data-request-sender]')?.getAttribute('data-request-sender'))).toEqual(['me', 'auto']);
    expect(rows()[1].textContent).not.toContain('promptLib.history.me');
    const guest = { id: 'g1', name: 'Dana', kind: 'guest' as const };
    expect(requestSender({ author: guest })).toBe('other');
    expect(requestSender({ author: guest, automatic: true })).toBe('auto');
    fireEvent.click(rows()[1]);
    expect(onSend.mock.calls).toEqual([['nightly check']]);
  });

  it('follows the terminal in view, loads its saved history once and keeps the picked tab', async () => {
    const saved = `${T}-saved`;
    store.set(requestHistoryKey(saved), JSON.stringify([{
      id: 'r1', terminalId: saved, at: 1, kind: 'prompt', text: 'from last week', status: 'sent',
      author: { id: 'host', name: 'Jane', kind: 'host' },
    }]));
    recordHostPrompt(T, 'mine');
    const { view } = renderPanel(T);
    await act(async () => {});
    fireEvent.click(tab('history')!);
    view(`${T}-empty`);
    await act(async () => {});
    expect(tab('history')).toBeNull();
    expect(tab('project')?.getAttribute('aria-pressed')).toBe('true');
    view(saved);
    await act(async () => {});
    view(saved);
    await act(async () => {});
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toMatch(/^Jane.*from last week$/);
    expect(vi.mocked(kvGet).mock.calls.filter(([k]) => k === requestHistoryKey(saved))).toHaveLength(1);
    act(() => dropRequestHistory(saved));
    expect(tab('history')).toBeNull();
  });

  it('gives the project tab one fixed label, and names the project (or its folder) in the tip', () => {
    const ui = (name?: string) => <PromptLibraryPanel isOpen onClose={() => {}} onSend={() => {}} projectPath="/w/app" projectName={name} />;
    const { rerender } = render(ui('My project with a very long name'));
    expect(tab('project')?.textContent).toBe('promptLib.project.tab');
    expect(tab('project')?.getAttribute('title')).toBe('My project with a very long name\npromptLib.tabTip.project');
    expect(tab('all')?.getAttribute('title')).toBe('promptLib.tabTip.all');
    rerender(ui('  '));
    expect(tab('project')?.textContent).toBe('promptLib.project.tab');
    expect(tab('project')?.getAttribute('title')).toBe('app\npromptLib.tabTip.project');
    rerender(ui());
    expect(tab('project')?.getAttribute('title')).toBe('app\npromptLib.tabTip.project');
  });

  it('remembers the History tab but falls back where there is none', () => {
    expect(parsePromptPanelTab('history')).toBe('history');
    expect(visiblePromptPanelTab('history', true, true)).toBe('history');
    expect(visiblePromptPanelTab('history', true, false)).toBe('project');
    expect(visiblePromptPanelTab('history', true)).toBe('project');
  });
});
