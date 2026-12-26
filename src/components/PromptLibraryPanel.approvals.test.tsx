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

import { kvGet, kvSet } from '../hooks/useKV';
import { PromptLibraryPanel } from './PromptLibraryPanel';
import { setSessionPromptPanelTab } from '../promptPanelTab';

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

afterEach(() => {
  cleanup();
  setSessionPromptPanelTab(null);
  vi.mocked(kvGet).mockReset();
  vi.mocked(kvGet).mockImplementation(async () => null);
  vi.mocked(kvSet).mockClear();
});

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
const projectTab = () => document.querySelector('[data-prompt-tab="project"]') as HTMLElement;
const options = () => screen.queryAllByRole('option');
const selectedId = () => options().find(o => o.getAttribute('aria-selected') === 'true')?.getAttribute('data-terminal-id');
const listbox = () => screen.getByRole('listbox');

async function openApprovalsTab() {
  await act(async () => {});
  fireEvent.click(tabButton());
}

describe('PromptLibraryPanel approval requests tab', () => {
  it('shows the count in the tab label but stays on the project tab when something is waiting', async () => {
    const { onOpen, rerender } = renderPanel([req('a'), req('b'), req('c')]);
    await act(async () => {});
    expect(tabButton().textContent).toBe('promptLib.approvals.tab3');
    expect(tabButton().getAttribute('aria-pressed')).toBe('false');
    expect(projectTab().getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('listbox')).toBeNull();
    // Requests arriving while it is open do not move the user off their tab either.
    rerender([req('a'), req('b'), req('c'), req('d')]);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('opens on the remembered tab and saves the tab the user picks', async () => {
    vi.mocked(kvGet).mockImplementation(async (key: string) => (key === 'octo-prompt-panel-tab' ? 'approvals' : null));
    renderPanel([req('a')]);
    await act(async () => {});
    expect(tabButton().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-prompt-tab="all"]') as HTMLElement);
    expect(vi.mocked(kvSet)).toHaveBeenLastCalledWith('octo-prompt-panel-tab', 'all');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('reports the tab on screen when it changes (getting-started guide tick)', async () => {
    const onShownTabChange = vi.fn();
    render(
      <PromptLibraryPanel isOpen onClose={() => {}} onSend={vi.fn()} projectPath="/w/app"
        approvalRequests={[req('a')]} onOpenApprovalRequest={vi.fn()} onShownTabChange={onShownTabChange} />,
    );
    await act(async () => {});
    expect(onShownTabChange).toHaveBeenLastCalledWith('project');
    fireEvent.click(tabButton());
    expect(onShownTabChange).toHaveBeenLastCalledWith('approvals');
    fireEvent.click(document.querySelector('[data-prompt-tab="all"]') as HTMLElement);
    expect(onShownTabChange).toHaveBeenLastCalledWith('all');
  });

  it('a slow saved-tab read does not undo a tab the user already picked', async () => {
    let resolve: (v: string | null) => void = () => {};
    vi.mocked(kvGet).mockImplementation((key: string) => (
      key === 'octo-prompt-panel-tab' ? new Promise(r => { resolve = r; }) : Promise.resolve(null)
    ));
    renderPanel([req('a')]);
    fireEvent.click(tabButton());
    await act(async () => { resolve('all'); });
    expect(tabButton().getAttribute('aria-pressed')).toBe('true');
  });

  it('garbage in the saved tab opens the project tab', async () => {
    vi.mocked(kvGet).mockImplementation(async (key: string) => (key === 'octo-prompt-panel-tab' ? 'nope' : null));
    renderPanel([req('a')]);
    await act(async () => {});
    expect(projectTab().getAttribute('aria-pressed')).toBe('true');
  });

  it('the shortcut request shows the approvals tab, focuses the first item without switching, and saves the tab', async () => {
    const onHandled = vi.fn();
    const onOpen = vi.fn();
    render(
      <PromptLibraryPanel isOpen onClose={() => {}} onSend={() => {}} projectPath="/w/app"
        approvalRequests={[req('a'), req('b')]} onOpenApprovalRequest={onOpen}
        approvalsFocusRequest={1} onApprovalsFocusHandled={onHandled} approvalsShortcut="⌘+Shift+K" />,
    );
    await act(async () => {});
    expect(tabButton().getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(options()[0]);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onHandled).toHaveBeenCalledTimes(1);
    expect(vi.mocked(kvSet)).toHaveBeenCalledWith('octo-prompt-panel-tab', 'approvals');
    expect(tabButton().getAttribute('title')).toBe('promptLib.approvals.tab (⌘+Shift+K)');
    // The saved-tab read that lands later does not move the user off the shortcut's tab.
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('the shortcut on an open panel switches from another tab and focuses the list', async () => {
    const onOpen = vi.fn();
    const props = { isOpen: true, onClose: () => {}, onSend: () => {}, projectPath: '/w/app', approvalRequests: [req('a')], onOpenApprovalRequest: onOpen };
    const { rerender } = render(<PromptLibraryPanel {...props} approvalsFocusRequest={0} />);
    await act(async () => {});
    expect(screen.queryByRole('listbox')).toBeNull();
    rerender(<PromptLibraryPanel {...props} approvalsFocusRequest={2} />);
    expect(document.activeElement).toBe(options()[0]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('the shortcut with nothing waiting focuses the approvals tab button', async () => {
    render(
      <PromptLibraryPanel isOpen onClose={() => {}} onSend={() => {}} projectPath="/w/app"
        approvalRequests={[]} onOpenApprovalRequest={vi.fn()} approvalsFocusRequest={1} />,
    );
    await act(async () => {});
    expect(screen.getByText('promptLib.approvals.empty')).toBeTruthy();
    expect(document.activeElement).toBe(tabButton());
  });

  it('shows each item\'s order number, hidden from screen readers', async () => {
    renderPanel(Array.from({ length: 10 }, (_, i) => req(`t${i}`)));
    await openApprovalsTab();
    const nums = options().map(o => o.querySelector('.approval-request-number') as HTMLElement);
    expect(nums.map(n => n.textContent)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    expect(nums.every(n => n.getAttribute('aria-hidden') === 'true')).toBe(true);
    // One width for every row (sized for "10"), so the text columns line up.
    expect(new Set(nums.map(n => n.style.width))).toEqual(new Set(['2ch']));
  });

  it('when the list empties while an item has focus, focus goes to the tab button and a new item does not take it', async () => {
    const { rerender } = renderPanel([req('a')]);
    await openApprovalsTab();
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
    await openApprovalsTab();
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
    expect(screen.getByText('promptLib.project.tab')).toBeTruthy(); // project scope tab
    expect(screen.getByText('settings.common.all')).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });
});
