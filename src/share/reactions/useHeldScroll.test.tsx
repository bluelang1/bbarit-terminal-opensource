// jsdom has no layout, so the list here has one: messages of a height, one under the other.

import { cleanup, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useHeldScroll } from './useHeldScroll';

const HIGH = 100;

function List({ heights, atEnd }: { heights: Record<string, number>; atEnd: boolean }) {
  const listRef = useRef<HTMLUListElement>(null);
  const end = useRef(atEnd);
  end.current = atEnd;
  useHeldScroll(listRef, end);
  return <ul ref={listRef}>{Object.entries(heights).map(([id, height]) => <li key={id} data-height={height}>{id}</li>)}</ul>;
}

const heightOf = (element: Element) => Number((element as HTMLElement).dataset.height ?? 0);
const total = (list: Element) => [...list.children].reduce((sum, message) => sum + heightOf(message), 0);

function setup(heights: Record<string, number>, scrollTop: number, atEnd = false) {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(HIGH);
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return total(this); });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const list = this.parentElement!;
    if (this.tagName !== 'LI') return new DOMRect(0, 0, 100, HIGH);
    const before = [...list.children].slice(0, [...list.children].indexOf(this));
    return new DOMRect(0, before.reduce((sum, message) => sum + heightOf(message), 0) - list.scrollTop, 100, heightOf(this));
  });
  const view = render(<List heights={heights} atEnd={atEnd} />);
  const list = view.container.querySelector('ul')!;
  list.scrollTop = scrollTop;
  fireEvent.scroll(list);
  return { list, change: (next: Record<string, number>, end = atEnd) => view.rerender(<List heights={next} atEnd={end} />) };
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const FOUR = { a: 80, b: 80, c: 80, d: 80 };

it('keeps what is being read in its place when a message above it grows or goes', () => {
  const { list, change } = setup(FOUR, 160);
  change({ ...FOUR, a: 110 });
  expect(list.scrollTop).toBe(190);
  change({ ...FOUR, a: 80 });
  expect(list.scrollTop).toBe(160);
  const { a: _a, ...rest } = FOUR;
  change(rest);
  expect(list.scrollTop).toBe(80);
});

it('holds the first message that starts in sight, not one that began further up', () => {
  // b is cut by the upper edge: its new line would push c down.
  const { list, change } = setup(FOUR, 100);
  change({ ...FOUR, b: 110 });
  expect(list.scrollTop).toBe(130);
});

it('does nothing for what grows below, or when nothing does', () => {
  const { list, change } = setup(FOUR, 80);
  change({ ...FOUR, d: 200 });
  expect(list.scrollTop).toBe(80);
  // Scrolled by the reader, and drawn again before the browser says so.
  list.scrollTop = 40;
  change({ ...FOUR, d: 200 });
  expect(list.scrollTop).toBe(40);
});

it('stays at the end when a message there grows', () => {
  const { list, change } = setup(FOUR, 220, true);
  change({ ...FOUR, d: 110 });
  expect(list.scrollTop).toBe(350); // a browser stops at the last line
});

it('takes the matter from the browser, or both would move the list', () => {
  expect(setup(FOUR, 0).list.style.getPropertyValue('overflow-anchor')).toBe('none');
});
