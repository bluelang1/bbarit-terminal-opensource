import { describe, expect, it } from 'vitest';
import { fontFor, followTop, minFontFor, placeTerminal, splitPan, stepFont, unscalePoint, type Zoom } from './fit';

/** Size at 14 px, as measured in Chrome: 8.43 x 16 per cell and a 14 px lane for the scroll bar. */
const terminal = (cols: number, rows: number) => ({ width: Math.round(cols * 8.43) + 14, height: rows * 16 });

const place = (view: [number, number], cols: number, rows: number, zoom: Zoom = 'auto', viewHeight = view[1]) => {
  const placed = placeTerminal(
    terminal(cols, rows), 14, { width: view[0], height: view[1] }, { zoom, minFont: minFontFor(viewHeight), pad: 8 },
  );
  return { ...placed, font: Math.round(placed.font * 10) / 10 };
};

describe('placeTerminal', () => {
  it.each([
    // view of the terminal, cols, rows -> font, pans sideways, pans up and down
    ['phone', [390, 750], 160, 45, 11, true, false],
    ['phone', [390, 750], 80, 24, 11, true, false],
    ['phone', [390, 750], 40, 24, 14.9, false, false],
    ['phone, many rows', [390, 750], 40, 80, 11, false, true],
    ['phone on its side', [844, 390], 160, 45, 10, true, true],
    ['phone on its side', [844, 390], 80, 24, 13.6, false, false],
    ['tablet', [820, 1080], 160, 45, 11, true, false],
    ['tablet', [820, 1080], 80, 24, 16.4, false, false],
    ['laptop', [999, 672], 160, 45, 11, true, false],
    ['desktop', [1160, 852], 160, 45, 11.8, false, false],
    ['desktop', [1160, 852], 80, 24, 23.3, false, false],
    ['large', [1640, 1032], 80, 24, 28, false, false],
    ['large', [1640, 1032], 160, 45, 16.7, false, false],
    ['large, small terminal', [1640, 1032], 40, 10, 28, false, false],
  ] as const)('%s %j, %i x %i: %f px', (_name, view, cols, rows, font, overflowX, overflowY) => {
    expect(place([...view], cols, rows)).toMatchObject({ font, overflowX, overflowY });
  });

  it('centres what fits', () => {
    const { left, top, scale, box } = place([1640, 1032], 80, 24);
    const { width, height } = terminal(80, 24);
    expect(left).toBeCloseTo((1640 - width * scale) / 2);
    expect(top).toBeCloseTo((1032 - height * scale) / 2);
    expect(box).toEqual({ width: 1640, height: 1032 });
  });

  it('starts at the top when it is too wide, without an empty band above it', () => {
    // A phone held upright: all rows fit, not all columns.
    expect(place([390, 750], 160, 45)).toMatchObject({ left: 8, top: 8, overflowX: true, overflowY: false });
    expect(place([390, 750], 80, 24).box.height).toBe(750);
  });

  describe('with something floating over the top', () => {
    const under = (cols: number, rows: number) => placeTerminal(
      terminal(cols, rows), 14, { width: 844, height: 390 }, { zoom: 'auto', minFont: 10, pad: 8, roomAbove: 44 },
    );

    it('can be scrolled until the first row is below it, with the same font', () => {
      for (const [cols, rows] of [[80, 24], [160, 45]]) {
        const { font, top, scale, box } = under(cols, rows);
        expect(font).toBe(placeTerminal(terminal(cols, rows), 14, { width: 844, height: 390 }, { zoom: 'auto', minFont: 10, pad: 8 }).font);
        expect(top).toBe(52);
        // At the other end the last row is at the bottom, as without it.
        expect(box.height).toBe(Math.ceil(terminal(cols, rows).height * scale + 52 + 8));
      }
    });

    it.each([
      // cols, rows -> font: above 20 px only as far as it stays clear
      [50, 12, 24.1], [40, 11, 26.25], [40, 9, 28],
      // 20 px was under it before, too
      [50, 15, 20],
    ])('does not grow under it: %i x %i, %f px', (cols, rows, font) => {
      const placed = under(cols, rows);
      expect(placed.font).toBeCloseTo(font, 1);
      expect(placed.overflowY).toBe(rows === 15);
      expect(placed.top).toBeGreaterThanOrEqual(52);
    });

    it('stays centred when it is clear of it anyway', () => {
      const { top, scale, box, overflowY } = under(80, 10);
      expect(top).toBeCloseTo((390 - 160 * scale) / 2);
      expect([box.height, overflowY]).toEqual([390, false]);
    });
  });

  it('starts at the edge and scrolls where it does not fit', () => {
    const { left, top, scale, box } = place([844, 390], 160, 45);
    expect([left, top]).toEqual([8, 8]);
    expect(box).toEqual({
      width: Math.ceil(terminal(160, 45).width * scale + 16), height: Math.ceil(terminal(160, 45).height * scale + 16),
    });
  });

  it('shows all of it when asked, however small', () => {
    const placed = place([390, 750], 160, 45, 'whole');
    expect(placed).toMatchObject({ font: 3.8, overflowX: false, overflowY: false });
    expect(place([1640, 1032], 80, 24, 'whole').font).toBe(28);
  });

  it.each(['auto', 'whole'] as const)('fills the view with a small terminal until it touches one side: %s', zoom => {
    for (const [view, touches] of [[[1160, 852], 'width'], [[1500, 600], 'height']] as const) {
      const { scale, font } = place([...view], 80, 24, zoom);
      expect(font).toBeGreaterThan(20);
      expect(terminal(80, 24)[touches] * scale).toBeCloseTo(view[touches === 'width' ? 0 : 1] - 16);
    }
  });

  it('uses the font the guest chose, within limits', () => {
    expect(place([1640, 1032], 160, 45, 28)).toMatchObject({ font: 28, overflowX: true, overflowY: true });
    expect(place([390, 750], 160, 45, 2).font).toBe(8);
    expect(place([390, 750], 160, 45, 90).font).toBe(28);
  });

  it('stays at the normal font while something is not measured yet', () => {
    expect(fontFor({ width: 0, height: 0 }, 14, { width: 500, height: 500 }, 'auto', 11)).toBe(14);
    expect(fontFor({ width: 500, height: 500 }, 14, { width: 0, height: 0 }, 'whole', 11)).toBe(14);
  });
});

describe('minFontFor', () => {
  it('is smaller in a low view', () => {
    expect([390, 499, 500, 844].map(minFontFor)).toEqual([10, 10, 11, 11]);
  });
});

describe('stepFont', () => {
  it('goes one px up or down from the number that is shown, within the limits', () => {
    expect([4, 8, 10.98, 11.7, 20, 28].map(font => stepFont(font, 1))).toEqual([8, 9, 12, 13, 21, 28]);
    expect([4, 8, 11.02, 11.7, 20, 28].map(font => stepFont(font, -1))).toEqual([8, 8, 10, 11, 19, 27]);
  });
});

describe('followTop', () => {
  // 45 rows of 12 px in a box of 556 px (8 px around), 390 px in view.
  const at = (current: number, cursorRow: number) => followTop(current, 8 + cursorRow * 12, 12, 556, 390);

  it('goes to the end when the cursor is in the last rows', () => {
    expect(at(0, 44)).toBe(166);
    expect(at(0, 42)).toBe(166);
  });

  it('stays while the cursor and the rows under it are in view', () => {
    expect(at(0, 10)).toBe(0);
    expect(at(100, 20)).toBe(100);
  });

  it('moves no further than needed', () => {
    expect(at(0, 30)).toBe(8 + 34 * 12 - 390);
    expect(at(166, 5)).toBe(8 + 4 * 12);
    expect(at(166, 0)).toBe(0);
  });

  it('shows the cursor in a view of a few rows, and does nothing when all of it fits', () => {
    expect(followTop(0, 100, 12, 556, 40)).toBe(100 + 48 - 40);
    expect(followTop(0, 300, 12, 390, 390)).toBe(0);
  });
});

describe('splitPan', () => {
  const live = { top: 100, maxTop: 100, above: 200, below: 0, row: 10 };

  it('moves up through the screen first, then through the scrollback', () => {
    expect(splitPan(live, -60)).toEqual({ top: 40, lines: 0, rest: 0 });
    expect(splitPan(live, -125)).toEqual({ top: 0, lines: -2, rest: -5 });
  });

  it('comes back the same way', () => {
    const back = { ...live, top: 0, above: 198, below: 2 };
    expect(splitPan(back, 15)).toEqual({ top: 0, lines: 1, rest: 5 });
    expect(splitPan(back, 60)).toEqual({ top: 40, lines: 2, rest: 0 });
    expect(splitPan(back, 500)).toEqual({ top: 100, lines: 2, rest: 0 });
  });

  it('stops at the oldest row and does not save up what went past it', () => {
    expect(splitPan({ ...live, top: 0, above: 3 }, -500)).toEqual({ top: 0, lines: -3, rest: 0 });
    expect(splitPan({ ...live, top: 0, above: 0 }, -4)).toEqual({ top: 0, lines: 0, rest: 0 });
  });

  it('follows the finger exactly however small the steps are', () => {
    for (const step of [1, 4, 7, 30]) {
      const at = { ...live, top: 0, maxTop: 0 };
      let carry = 0;
      for (let moved = 0; moved < 420; moved += step) {
        const { lines, rest } = splitPan(at, carry - step);
        at.above += lines;
        at.below -= lines;
        carry = rest;
      }
      expect(at.below * 10 - carry).toBe(Math.ceil(420 / step) * step);
    }
  });
});

describe('unscalePoint', () => {
  it('maps a point on the scaled picture to the full-size one', () => {
    expect(unscalePoint({ clientX: 110, clientY: 70 }, { left: 10, top: 20 }, 0.5)).toEqual({ clientX: 210, clientY: 120 });
    expect(unscalePoint({ clientX: 110, clientY: 70 }, { left: 10, top: 20 }, 1)).toEqual({ clientX: 110, clientY: 70 });
  });
});
