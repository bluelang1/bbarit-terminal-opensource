import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutoApproval } from '../terminal/autoApprove';

vi.mock('../i18n', () => ({ useTranslation: () => ({ t: (k: string) => k, locale: 'en' }) }));

import { AutoApprovalList } from './AutoApprovalList';

const at = new Date(2026, 11, 26, 9, 5, 7).getTime();
const items: AutoApproval[] = [
  { at, terminalId: 'a', question: 'Do you want to proceed?' },
  { at: at + 60_000, terminalId: 'b', question: 'Do you want to make this edit to a.ts?' },
  { at: at + 120_000, terminalId: 'closed', question: 'Do you want to allow this?' },
];
const names: Record<string, string> = { a: 'App · Claude', b: 'Site · Claude 2' };
const show = (list: readonly AutoApproval[], onOpen = vi.fn()) => {
  render(<AutoApprovalList items={list} tabName={(id) => names[id]} onOpen={onOpen} />);
  return onOpen;
};
const rows = () => within(screen.getByRole('list', { name: 'autoApprove.list.title' })).getAllByRole('button');

afterEach(cleanup);

describe('AutoApprovalList', () => {
  it('says so when there is nothing', () => {
    show([]);
    expect(screen.getByText('autoApprove.list.empty')).toBeTruthy();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('has the newest first, with the time, the tab and the question', () => {
    show(items);
    expect(rows().map((row) => row.dataset.terminalId)).toEqual(['closed', 'b', 'a']);
    expect(rows()[2].textContent).toContain('09:05:07');
    expect(rows()[2].textContent).toContain('App · Claude');
    expect(rows()[2].textContent).toContain('Do you want to proceed?');
  });

  it('goes to the tab of a row and keeps the keyboard in the list', () => {
    const onOpen = show(items);
    fireEvent.click(rows()[1]);
    expect(onOpen).toHaveBeenCalledWith('b');
    expect(document.activeElement).toBe(rows()[1]);
  });

  it('does not go to a tab that is closed by now', () => {
    const onOpen = show(items);
    expect(rows()[0].textContent).toContain('autoApprove.list.closedTab');
    expect(rows()[0].getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(rows()[0]);
    expect(onOpen).not.toHaveBeenCalled();
  });
});
