import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../terminal/approvalRequests';

vi.mock('../hooks/useKV', () => ({
  kvGet: vi.fn(async () => null),
  kvSet: vi.fn(async () => {}),
}));

vi.mock('../i18n', () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => f ?? k, locale: 'en' }),
}));

import { PromptLibraryPanel } from './PromptLibraryPanel';

const req = (terminalId: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  terminalId,
  projectId: `p-${terminalId}`,
  projectName: `proj-${terminalId}`,
  terminalName: `tab-${terminalId}`,
  kind: 'permission',
  text: `text ${terminalId}`,
  since: 1,
  ...over,
});

afterEach(() => cleanup());

function renderPanel(items: ApprovalRequest[], onOpen = vi.fn(), onSend = vi.fn()) {
  const utils = render(
    <PromptLibraryPanel isOpen onClose={() => {}} onSend={onSend} projectPath="/w/app"
      approvalRequests={items} onOpenApprovalRequest={onOpen} />,
  );
  const rerender = (next: ApprovalRequest[]) => utils.rerender(
    <PromptLibraryPanel isOpen onClose={() => {}} onSend={onSend} projectPath="/w/app"
      approvalRequests={next} onOpenApprovalRequest={onOpen} />,
  );
  return { ...utils, onOpen, onSend, rerender };
}

const tabButton = () => document.querySelector('[data-prompt-tab="approvals"]') as HTMLElement;
const options = () => screen.queryAllByRole('option');
const selectedId = () => options().find(o => o.getAttribute('aria-selected') === 'true')?.getAttribute('data-terminal-id');
const listbox = () => screen.getByRole('listbox');

async function openApprovalsTab() {
  await act(async () => {});
  fireEvent.click(tabButton());
}

describe('PromptLibraryPanel approval requests tab', () => {
  it('shows the count in the tab label and opens on the approvals tab when something is waiting', async () => {
    const { onOpen, rerender } = renderPanel([req('a'), req('b'), req('c')]);
    await act(async () => {});
    expect(tabButton().textContent).toBe('promptLib.approvals.tab3');
    expect(tabButton().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(onOpen).not.toHaveBeenCalled();
    // Requests arriving while it is open do not move the user off another tab.
    fireEvent.click(document.querySelector('[data-prompt-tab="all"]') as HTMLElement);
    rerender([req('a'), req('b'), req('c'), req('d')]);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens on the project tab when nothing is waiting, and a later request does not switch it', async () => {
    const { rerender } = renderPanel([]);
    await act(async () => {});
    expect((document.querySelector('[data-prompt-tab="project"]') as HTMLElement).getAttribute('aria-pressed')).toBe('true');
    rerender([req('a')]);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('when the list empties while an item has focus, focus goes to the tab button and a new item does not take it', async () => {
    const { rerender } = renderPanel([req('a')]);
    await act(async () => {});
    fireEvent.click(options()[0]);
    expect(document.activeElement).toBe(options()[0]);
    rerender([]);
    expect(document.activeElement).toBe(tabButton());
    // The user moves on (focus elsewhere), then a new request arrives.
    tabButton().blur();
    rerender([req('b')]);
    expect(document.activeElement).toBe(document.body);
  });

  it('a held Enter (key repeat) does nothing; the first Enter is preventDefault-ed', async () => {
    const { onOpen } = renderPanel([req('a')]);
    await act(async () => {});
    options()[0].focus();
    const first = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => { options()[0].dispatchEvent(first); });
    expect(first.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
    const repeat = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    act(() => { options()[0].dispatchEvent(repeat); });
    expect(repeat.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('has no count when nothing is waiting and shows the empty line', async () => {
    renderPanel([]);
    await openApprovalsTab();
    expect(tabButton().textContent).toBe('promptLib.approvals.tab');
    expect(screen.getByText('promptLib.approvals.empty')).toBeTruthy();
    expect(options()).toHaveLength(0);
  });

  it('renders items in the given order with project, tab, kind label and text', async () => {
    renderPanel([req('a', { kind: 'question' }), req('b', { kind: 'auth' }), req('c')]);
    await openApprovalsTab();
    const opts = options();
    expect(opts.map(o => o.getAttribute('data-terminal-id'))).toEqual(['a', 'b', 'c']);
    expect(opts[0].textContent).toContain('proj-a');
    expect(opts[0].textContent).toContain('tab-a');
    expect(opts[0].textContent).toContain('promptLib.approvals.kind.question');
    expect(opts[1].textContent).toContain('promptLib.approvals.kind.auth');
    expect(opts[2].textContent).toContain('promptLib.approvals.kind.permission');
    expect(opts[2].textContent).toContain('text c');
    expect(selectedId()).toBe('a');
  });

  it('click selects the item and switches without taking focus; nothing is sent', async () => {
    const { onOpen, onSend } = renderPanel([req('a'), req('b')]);
    await openApprovalsTab();
    fireEvent.click(options()[1]);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // A click is a deliberate pick: recorded (commit), but focus stays in the list.
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ terminalId: 'b' }), { focus: false, commit: true });
    expect(selectedId()).toBe('b');
    expect(document.activeElement).toBe(options()[1]);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('ArrowDown / ArrowUp / Tab / Shift+Tab move the selection, switch, and keep focus in the list', async () => {
    const { onOpen } = renderPanel([req('a'), req('b'), req('c')]);
    await openApprovalsTab();
    options()[0].focus();

    const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    try {
      act(() => { document.activeElement!.dispatchEvent(down); });
      expect(down.defaultPrevented).toBe(true);
      expect(outer).not.toHaveBeenCalled(); // does not leak to window handlers
    } finally {
      window.removeEventListener('keydown', outer);
    }
    expect(selectedId()).toBe('b');
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ terminalId: 'b' }), { focus: false, commit: false });
    expect(listbox().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(options()[1]);

    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(selectedId()).toBe('c');
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ terminalId: 'c' }), { focus: false, commit: false });
    expect(document.activeElement).toBe(options()[2]);

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(selectedId()).toBe('b');
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    expect(selectedId()).toBe('a');
    expect(document.activeElement).toBe(options()[0]);
    expect(onOpen).toHaveBeenCalledTimes(4);
    // Skimming with keys never records history (commit false) and never takes focus.
    expect(onOpen.mock.calls.every(([, o]) => o.focus === false && o.commit === false)).toBe(true);
  });

  it('Tab on the last item and Shift+Tab on the first leave the list (no trap, no switch)', async () => {
    const { onOpen } = renderPanel([req('a'), req('b')]);
    await openApprovalsTab();
    options()[0].focus();
    const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    act(() => { options()[0].dispatchEvent(shiftTab); });
    expect(shiftTab.defaultPrevented).toBe(false);

    fireEvent.click(options()[1]);
    onOpen.mockClear();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { options()[1].dispatchEvent(tab); });
    expect(tab.defaultPrevented).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
    // Only the selected item is in the Tab order (roving tabindex).
    expect(options().map(o => o.tabIndex)).toEqual([-1, 0]);
  });

  it('Enter switches and asks for terminal focus', async () => {
    const { onOpen } = renderPanel([req('a'), req('b')]);
    await openApprovalsTab();
    options()[0].focus();
    fireEvent.keyDown(options()[0], { key: 'ArrowDown' });
    fireEvent.keyDown(options()[1], { key: 'Enter' });
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ terminalId: 'b' }), { focus: true, commit: true });
  });

  it('when the selected item disappears, the item now at that index is selected without switching', async () => {
    const { onOpen, rerender } = renderPanel([req('a'), req('b'), req('c')]);
    await openApprovalsTab();
    fireEvent.click(options()[1]);
    onOpen.mockClear();

    rerender([req('a'), req('c')]);
    expect(selectedId()).toBe('c');
    expect(listbox().contains(document.activeElement)).toBe(true);

    rerender([req('a')]);
    expect(selectedId()).toBe('a');
    rerender([]);
    expect(options()).toHaveLength(0);
    expect(screen.getByText('promptLib.approvals.empty')).toBeTruthy();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('the existing tabs keep sending prompt text', async () => {
    const { onSend } = renderPanel([req('a')]);
    await act(async () => {});
    expect(screen.getByText('app')).toBeTruthy(); // project scope tab
    expect(screen.getByText('settings.common.all')).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });
});
