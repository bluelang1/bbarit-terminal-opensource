// A list that grows in the middle: a reaction gives an old message a line more. At the end the list
// stays at the end; further up, what is being read stays where it is. Not every WebView does the
// second by itself (overflow-anchor), so none is asked to.

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** `atEnd`: whether the list follows its end now; its owner keeps that up to date while it scrolls. */
export function useHeldScroll(listRef: RefObject<HTMLElement | null>, atEnd: RefObject<boolean>): void {
  const held = useRef<{ list: HTMLElement; high: string; message: Element | null; top: number } | null>(null);

  const measure = useCallback((list: HTMLElement) => {
    const frame = list.getBoundingClientRect();
    /** In the list, so that scrolling changes nothing. */
    const topOf = (message: Element) => message.getBoundingClientRect().top - frame.top + list.scrollTop;
    return { high: `${list.scrollHeight} ${list.clientHeight}`, topOf };
  }, []);

  const keep = useCallback(() => {
    const list = listRef.current;
    if (!list || list.clientHeight === 0) { held.current = null; return; }
    const { high, topOf } = measure(list);
    const seen = [...list.children].filter(message => topOf(message) + message.getBoundingClientRect().height > list.scrollTop);
    // One that starts in sight: a line under one that starts above would push the others down.
    const message = seen.find(one => topOf(one) >= list.scrollTop && topOf(one) < list.scrollTop + list.clientHeight) ?? seen[0] ?? null;
    held.current = { list, high, message, top: message ? topOf(message) : 0 };
  }, [listRef, measure]);

  const hold = useCallback(() => {
    const list = listRef.current;
    const was = held.current;
    if (list && was?.list === list && list.clientHeight > 0) {
      const { high, topOf } = measure(list);
      if (high !== was.high) {
        if (atEnd.current) list.scrollTop = list.scrollHeight;
        else if (was.message && list.contains(was.message)) {
          const moved = topOf(was.message) - was.top;
          if (moved !== 0) list.scrollTop += moved;
        }
      }
    }
    keep();
  }, [listRef, atEnd, measure, keep]);

  // After every render: whatever changed the list came with one.
  useLayoutEffect(hold);

  const list = listRef.current;
  useEffect(() => {
    const now = listRef.current;
    if (!now) return;
    now.style.setProperty('overflow-anchor', 'none');
    now.addEventListener('scroll', keep, { passive: true });
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(hold);
    sizes?.observe(now);
    return () => {
      now.removeEventListener('scroll', keep);
      sizes?.disconnect();
    };
  }, [list, listRef, keep, hold]);
}
