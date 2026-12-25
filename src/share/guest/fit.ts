// How large the guest's terminal is drawn and which part of it is in view. The terminal always has
// the host's columns and rows; only its picture is scaled, and moved when it does not fit.

export interface Size { width: number; height: number }

/** `auto`: all of it while that stays readable, else readable and moved around. `whole`: always
 *  all of it, however small. A number: this font size, chosen by the guest. */
export type Zoom = 'auto' | 'whole' | number;

/** Smallest font of `auto`, and the one for a view that is less than SHORT_VIEW high. */
export const MIN_FONT = 11;
export const MIN_FONT_SHORT = 10;
/** Largest font of `auto` and `whole`. */
export const MAX_FONT = 20;
/** Steps of the − and + buttons; the first and last also limit pinching. */
const FONT_STEPS = [8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 24, 28];
export const SMALLEST_FONT = FONT_STEPS[0];
export const LARGEST_FONT = FONT_STEPS[FONT_STEPS.length - 1];
/** Below this height (px) every row counts: a phone on its side. */
export const SHORT_VIEW = 500;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export const minFontFor = (viewHeight: number): number => (viewHeight < SHORT_VIEW ? MIN_FONT_SHORT : MIN_FONT);

/** Font for a terminal that is `natural` large when drawn with `baseFont`, in `area`. */
export function fontFor(natural: Size, baseFont: number, area: Size, zoom: Zoom, minFont: number): number {
  if (typeof zoom === 'number') return clamp(zoom, SMALLEST_FONT, LARGEST_FONT);
  if (!(natural.width > 0 && natural.height > 0 && area.width > 0 && area.height > 0)) return baseFont;
  const whole = Math.min(MAX_FONT, baseFont * Math.min(area.width / natural.width, area.height / natural.height));
  return zoom === 'whole' ? whole : Math.max(minFont, whole);
}

/** The font after one press of − or +, from whatever it is now. */
export function stepFont(font: number, direction: 1 | -1): number {
  // A shown 11 px can be 10.98 inside.
  const now = Math.round(font * 10) / 10;
  if (direction > 0) return FONT_STEPS.find(step => step > now) ?? LARGEST_FONT;
  return [...FONT_STEPS].reverse().find(step => step < now) ?? SMALLEST_FONT;
}

export interface Placement {
  font: number;
  scale: number;
  /** Where the picture starts inside the box. */
  left: number;
  top: number;
  /** The box to scroll in: as large as the view, or larger when the picture does not fit. */
  box: Size;
  overflowX: boolean;
  overflowY: boolean;
}

/** Centred where all of it fits; from the left and the top, with `pad` around it, where it does not.
 *  `roomAbove`: something floats over the top of the view. That much more can be scrolled to above
 *  the first row, so no row stays under it; the font does not get smaller for it. */
export function placeTerminal(
  natural: Size, baseFont: number, view: Size, options: { zoom: Zoom; minFont: number; pad: number; roomAbove?: number },
): Placement {
  const { zoom, minFont, pad, roomAbove = 0 } = options;
  const area = { width: view.width - 2 * pad, height: view.height - 2 * pad };
  const font = fontFor(natural, baseFont, area, zoom, minFont);
  const scale = font / baseFont;
  const picture = { width: natural.width * scale, height: natural.height * scale };
  const first = pad + roomAbove;
  // Half a pixel of rounding is not worth a scroll bar.
  const overflowX = picture.width > area.width + 0.5;
  const overflowY = picture.height > area.height - roomAbove + 0.5;
  return {
    font,
    scale,
    left: overflowX ? pad : Math.max(0, (view.width - picture.width) / 2),
    top: overflowX || overflowY ? first : Math.max(roomAbove && first, (view.height - picture.height) / 2),
    box: {
      width: overflowX ? Math.ceil(picture.width + 2 * pad) : view.width,
      height: overflowY ? Math.ceil(picture.height + first + pad) : view.height,
    },
    overflowX,
    overflowY,
  };
}

/** Rows kept in view above and below the cursor: under it are the input box and its hints. */
const ROWS_ABOVE = 1;
const ROWS_BELOW = 3;

/** The scroll position nearest to `current` that shows the cursor's row. `rowTop` is its place in
 *  the box, `boxHeight` and `viewHeight` those of the scrolled box and of the part in view. */
export function followTop(current: number, rowTop: number, rowHeight: number, boxHeight: number, viewHeight: number): number {
  const lowest = Math.max(0, boxHeight - viewHeight);
  const highestTop = rowTop - ROWS_ABOVE * rowHeight;
  const lowestTop = rowTop + (1 + ROWS_BELOW) * rowHeight - viewHeight;
  // In a view too low for all of these rows, the cursor and what is under it win.
  return clamp(Math.max(Math.min(current, highestTop), lowestTop), 0, lowest);
}

export interface PanPosition {
  /** Scroll position of the box, and its largest value. */
  top: number;
  maxTop: number;
  /** Rows of scrollback above the view, and between the view and the newest row. */
  above: number;
  below: number;
  /** Height of a row on the screen. */
  row: number;
}

/** Moves the view by `delta` px (down is positive) as if the scrollback and the screen were one
 *  long page. xterm scrolls whole rows only: `rest` is what is left over, to add to the next move. */
export function splitPan(at: PanPosition, delta: number): { top: number; lines: number; rest: number } {
  if (delta < 0) {
    const top = Math.max(0, at.top + delta);
    const left = delta + (at.top - top);
    const wanted = Math.trunc(left / at.row) || 0;
    if (wanted <= -at.above) return { top, lines: 0 - at.above, rest: 0 };
    return { top, lines: wanted, rest: left - wanted * at.row };
  }
  const wanted = Math.floor(delta / at.row) || 0;
  if (at.below > wanted) return { top: at.top, lines: wanted, rest: delta - wanted * at.row };
  return { top: Math.min(at.maxTop, at.top + delta - at.below * at.row), lines: at.below, rest: 0 };
}

/** The same point as if the element that starts at `origin` were not scaled. */
export function unscalePoint(
  point: { clientX: number; clientY: number },
  origin: { left: number; top: number },
  scale: number,
): { clientX: number; clientY: number } {
  return {
    clientX: origin.left + (point.clientX - origin.left) / scale,
    clientY: origin.top + (point.clientY - origin.top) / scale,
  };
}
