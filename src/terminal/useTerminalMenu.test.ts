import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkMenuTarget } from './linkMenu';
import { useTerminalMenu } from './useTerminalMenu';

const at = { x: 1, y: 2 };
const link: LinkMenuTarget = { kind: 'url', url: 'https://example.com/' };
const file: LinkMenuTarget = { kind: 'file', path: '/w/a.ts' };

const setup = (isActive = true) =>
  renderHook(({ active }) => useTerminalMenu(active), { initialProps: { active: isActive } });

const pressEscape = () => {
  const e = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
  act(() => { document.body.dispatchEvent(e); });
  return e;
};

/** A lookup that is answered by hand. */
const lookup = () => {
  let answer!: (found: LinkMenuTarget | null) => void;
  const promise = new Promise<LinkMenuTarget | null>((resolve) => { answer = resolve; });
  return { promise, answer: (found: LinkMenuTarget | null) => act(async () => { answer(found); await promise; }) };
};

afterEach(cleanup);

describe('useTerminalMenu', () => {
  it('Escape closes a link menu and goes no further; the plain menu leaves Escape alone', () => {
    const { result } = setup();
    const later = vi.fn();
    document.body.addEventListener('keydown', later);
    act(() => result.current.openMenu(at, link));
    expect(result.current.menu).toEqual({ ...at, link });
    expect(pressEscape().defaultPrevented).toBe(true);
    expect(result.current.menu).toBeNull();
    expect(later).not.toHaveBeenCalled();

    act(() => result.current.openMenu(at, null));
    expect(result.current.ownsEscape).toBe(false);
    expect(pressEscape().defaultPrevented).toBe(false);
    expect(result.current.menu).toEqual({ ...at, link: null });
    expect(later).toHaveBeenCalledTimes(1);
    document.body.removeEventListener('keydown', later);
  });

  it('leaving the tab closes the menu and gives Escape back', () => {
    const { result, rerender } = setup();
    act(() => result.current.openMenu(at, link));
    rerender({ active: false });
    expect(result.current.menu).toBeNull();
    expect(pressEscape().defaultPrevented).toBe(false);
    rerender({ active: true });
    expect(result.current.menu).toBeNull();
  });

  it('never owns Escape in a tab that is not active', () => {
    const { result } = setup(false);
    act(() => result.current.openMenu(at, link));
    expect(result.current.menu).not.toBeNull();
    expect(result.current.ownsEscape).toBe(false);
    expect(pressEscape().defaultPrevented).toBe(false);
  });

  it('waits for a path lookup before showing the menu', async () => {
    const { result } = setup();
    const path = lookup();
    act(() => result.current.openMenu(at, path.promise));
    expect(result.current.menu).toBeNull();
    await path.answer(file);
    expect(result.current.menu).toEqual({ ...at, link: file });
  });

  it('drops an answer that comes after leaving the tab', async () => {
    const { result, rerender } = setup();
    const path = lookup();
    act(() => result.current.openMenu(at, path.promise));
    rerender({ active: false });
    await path.answer(file);
    expect(result.current.menu).toBeNull();
  });

  it('drops an answer that comes after a newer right-click or a press elsewhere', async () => {
    const { result } = setup();
    const first = lookup();
    act(() => result.current.openMenu(at, first.promise));
    act(() => result.current.openMenu({ x: 9, y: 9 }, link));
    await first.answer(file);
    expect(result.current.menu).toEqual({ x: 9, y: 9, link });

    const second = lookup();
    act(() => result.current.openMenu(at, second.promise));
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    await second.answer(file);
    expect(result.current.menu).toBeNull();
  });
});
