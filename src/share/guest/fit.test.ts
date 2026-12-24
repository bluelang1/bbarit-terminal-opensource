import { describe, expect, it } from 'vitest';
import { fitTerminal, unscalePoint } from './fit';

describe('fitTerminal', () => {
  it('shrinks to the tighter side', () => {
    expect(fitTerminal({ width: 1000, height: 500 }, { width: 500, height: 500 })).toEqual({ scale: 0.5, left: 0 });
    expect(fitTerminal({ width: 1000, height: 500 }, { width: 1000, height: 100 })).toEqual({ scale: 0.2, left: 400 });
  });

  it('does not enlarge, and centres a small terminal', () => {
    expect(fitTerminal({ width: 400, height: 200 }, { width: 1000, height: 1000 })).toEqual({ scale: 1, left: 300 });
  });

  it('stays at full size while something is not measured yet', () => {
    expect(fitTerminal({ width: 0, height: 0 }, { width: 500, height: 500 })).toEqual({ scale: 1, left: 0 });
    expect(fitTerminal({ width: 500, height: 500 }, { width: 0, height: 0 })).toEqual({ scale: 1, left: 0 });
  });
});

describe('unscalePoint', () => {
  it('maps a point on the scaled picture to the full-size one', () => {
    expect(unscalePoint({ clientX: 110, clientY: 70 }, { left: 10, top: 20 }, 0.5)).toEqual({ clientX: 210, clientY: 120 });
    expect(unscalePoint({ clientX: 110, clientY: 70 }, { left: 10, top: 20 }, 1)).toEqual({ clientX: 110, clientY: 70 });
  });
});
