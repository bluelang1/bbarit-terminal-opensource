// Helpers for the global custom tooltip in App.tsx (it replaces the native `title` tooltip).
//
// The custom tooltip takes the `title` off the hovered element so the browser shows nothing of
// its own. But when that element sits inside another element with a `title` (a button inside a
// terminal tab), the browser falls back to the ancestor's title and draws its native tooltip on
// top of ours: the tab name over the button's hint. While a tooltip target is hovered, the titles
// of its ancestors are parked in a data attribute and put back when the pointer leaves.

const PARKED = 'data-tooltip-parked';

/** Take `title` off every ancestor of `target` (not `target` itself). Returns how many. */
export function parkAncestorTitles(target: Element): number {
  let count = 0;
  let node = target.parentElement?.closest('[title]') ?? null;
  while (node) {
    const text = node.getAttribute('title');
    if (text !== null) {
      node.setAttribute(PARKED, text);
      node.removeAttribute('title');
      count += 1;
    }
    node = node.parentElement?.closest('[title]') ?? null;
  }
  return count;
}

/** Put back every title parked by `parkAncestorTitles`. Returns how many. */
export function restoreParkedTitles(root: ParentNode = document): number {
  let count = 0;
  root.querySelectorAll(`[${PARKED}]`).forEach((node) => {
    const text = node.getAttribute(PARKED);
    // A re-render may have set a fresh title meanwhile: that one wins.
    if (text !== null && !node.hasAttribute('title')) node.setAttribute('title', text);
    node.removeAttribute(PARKED);
    count += 1;
  });
  return count;
}
