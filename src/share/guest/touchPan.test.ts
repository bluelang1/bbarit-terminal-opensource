import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachTouchPan } from './touchPan';

let area: HTMLElement;
let inner: HTMLElement;
let stop: AbortController;
let now = 0;
const inside = vi.fn();
const target = { panBy: vi.fn((_dx: number, _dy: number) => true), font: () => 11, zoomTo: vi.fn(), hold: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  now = 1_000;
  area = document.body.appendChild(document.createElement('div'));
  inner = area.appendChild(document.createElement('div'));
  for (const type of ['touchstart', 'touchmove', 'touchend']) inner.addEventListener(type, inside);
  stop = new AbortController();
  attachTouchPan(area, target, stop.signal);
});
afterEach(() => { stop.abort(); area.remove(); vi.useRealTimers(); vi.clearAllMocks(); });

/** `points` are the fingers that are down after the event, on the whole page: x, y and, when it is
 *  not the place in the list, the identifier. The last one is the one that came down. */
function touch(type: string, points: [number, number, number?][], after = 16) {
  now += after;
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touches = points.map(([clientX, clientY, identifier], i) => ({ clientX, clientY, identifier: identifier ?? i }));
  Object.defineProperties(event, {
    touches: { value: touches }, changedTouches: { value: type === 'touchstart' ? touches.slice(-1) : [] }, timeStamp: { value: now },
  });
  inner.dispatchEvent(event);
  return event;
}
const moved = () => target.panBy.mock.calls.reduce(([x, y], [dx, dy]) => [x + dx, y + dy], [0, 0]);

describe('one finger', () => {
  it.each([4, 12, 30])('moves the view as far as the finger, in steps of %i px', step => {
    touch('touchstart', [[190, 60]]);
    for (let y = 60 + step; y <= 180; y += step) touch('touchmove', [[190, y]]);
    touch('touchend', [], 200);
    expect(moved()).toEqual([0, -120]);
  });

  it('keeps straight when the finger does not quite, and goes both ways when it means to', () => {
    touch('touchstart', [[100, 300]]);
    touch('touchmove', [[103, 280]]);
    touch('touchmove', [[110, 200]]);
    expect(moved()).toEqual([0, 100]);
    touch('touchend', [], 200);
    target.panBy.mockClear();
    touch('touchstart', [[100, 300]]);
    touch('touchmove', [[80, 280]]);
    expect(moved()).toEqual([20, 20]);
  });

  it('does not take a tap for a movement', () => {
    touch('touchstart', [[100, 300]]);
    touch('touchmove', [[102, 301]]);
    touch('touchend', []);
    vi.advanceTimersByTime(500);
    expect(target.panBy).not.toHaveBeenCalled();
  });

  it('keeps xterm and the page out of it', () => {
    touch('touchstart', [[100, 300]]);
    expect(touch('touchmove', [[100, 250]]).defaultPrevented).toBe(true);
    touch('touchend', []);
    expect(inside).not.toHaveBeenCalled();
    expect(target.hold.mock.calls).toEqual([[true], [false]]);
  });

  it('glides on after a flick, slower and slower, until it is touched', () => {
    const flick = () => {
      touch('touchstart', [[100, 300]]);
      for (const y of [280, 260, 240]) touch('touchmove', [[100, y]]);
      touch('touchend', [], 1);
      target.panBy.mockClear();
    };
    flick();
    vi.advanceTimersByTime(5_000);
    const steps = target.panBy.mock.calls.map(([, dy]) => dy).filter(dy => dy > 0);
    expect(steps.length).toBeGreaterThan(20);
    expect(steps.at(-1)!).toBeLessThan(steps[1] / 5);
    flick();
    vi.advanceTimersByTime(50);
    touch('touchstart', [[100, 300]]);
    target.panBy.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(target.panBy).not.toHaveBeenCalled();
  });

  it('goes on when the text under it is drawn again, and lets go of it at the end', () => {
    touch('touchstart', [[190, 60]]);
    touch('touchmove', [[190, 100]]);
    inner.remove(); // events of this finger still go there, and nowhere else
    for (let y = 104; y <= 300; y += 4) touch('touchmove', [[190, y]]);
    expect(moved()).toEqual([0, -240]);
    touch('touchend', [], 200);
    expect(target.hold.mock.calls).toEqual([[true], [false]]);
    touch('touchmove', [[190, 400]]);
    expect(moved()).toEqual([0, -240]);
  });

  it('counts each movement once, also when it began beside the text', () => {
    inner.remove();
    inner = area;
    touch('touchstart', [[190, 60]]);
    touch('touchmove', [[190, 100]]);
    expect(moved()).toEqual([0, -40]);
  });

  it('glides also when the first frame is older than the lift', () => {
    const frames: FrameRequestCallback[] = [];
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(frame => frames.push(frame));
    const clock = vi.spyOn(performance, 'now').mockReturnValue(500);
    touch('touchstart', [[100, 300]]);
    for (const y of [280, 260, 240]) touch('touchmove', [[100, y]]);
    touch('touchend', [], 1);
    target.panBy.mockClear();
    frames.shift()!(496);
    frames.shift()!(500);
    expect(target.panBy).not.toHaveBeenCalled();
    frames.shift()!(512);
    expect(target.panBy).toHaveBeenCalledOnce();
    expect(target.panBy.mock.calls[0][1]).toBeGreaterThan(5);
    expect(frames).toHaveLength(1);
    request.mockRestore();
    clock.mockRestore();
  });

  it('stops where it is when the finger rested before it was lifted', () => {
    touch('touchstart', [[100, 300]]);
    for (const y of [280, 260, 240]) touch('touchmove', [[100, y]]);
    touch('touchend', [], 200);
    target.panBy.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(target.panBy).not.toHaveBeenCalled();
  });
});

describe('two fingers', () => {
  it('change the font around the point between them, and one of them can go on moving', () => {
    touch('touchstart', [[100, 200]]);
    touch('touchstart', [[100, 200], [200, 200]]);
    touch('touchmove', [[80, 210], [230, 210]]);
    expect(target.zoomTo).toHaveBeenCalledExactlyOnceWith(16.5, 155, 210);
    expect(moved()).toEqual([-5, -10]);
    target.panBy.mockClear();
    touch('touchend', [[80, 210]]);
    touch('touchmove', [[80, 180]]);
    expect(moved()).toEqual([0, 30]);
    touch('touchend', [], 200);
    expect(target.hold.mock.lastCall).toEqual([false]);
  });
});

describe('a finger elsewhere on the page', () => {
  // Its own events do not come here, but it is in the list of every event that does.
  const thumb: [number, number, number] = [60, 800, 7];

  it.each([
    ['before', () => touch('touchstart', [thumb, [100, 300, 1]])],
    ['after', () => touch('touchstart', [[100, 300, 1]])],
  ])('that came down %s: still one finger here, and the last to lift', (_when, start) => {
    start();
    touch('touchmove', [thumb, [100, 280, 1]]);
    touch('touchmove', [thumb, [100, 200, 1]]);
    expect(moved()).toEqual([0, 100]);
    expect(target.zoomTo).not.toHaveBeenCalled();
    touch('touchend', [thumb], 200);
    expect(target.hold.mock.calls).toEqual([[true], [false]]);
  });

  it('does not keep the terminal held when the touch is cancelled, nor let it glide', () => {
    touch('touchstart', [thumb, [100, 300, 1]]);
    for (const y of [280, 260, 240]) touch('touchmove', [thumb, [100, y, 1]]);
    touch('touchcancel', [thumb], 1);
    expect(target.hold.mock.calls).toEqual([[true], [false]]);
    target.panBy.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(target.panBy).not.toHaveBeenCalled();
  });

  it('leaves two fingers here a pinch', () => {
    touch('touchstart', [thumb, [100, 200, 1]]);
    touch('touchstart', [thumb, [100, 200, 1], [200, 200, 2]]);
    touch('touchmove', [thumb, [80, 210, 1], [230, 210, 2]]);
    expect(target.zoomTo).toHaveBeenCalledExactlyOnceWith(16.5, 155, 210);
    touch('touchend', [thumb, [80, 210, 1]]);
    expect(target.hold).not.toHaveBeenCalledWith(false);
    touch('touchend', [thumb]);
    expect(target.hold.mock.lastCall).toEqual([false]);
  });

  it('forgets a finger here whose lift never came', () => {
    touch('touchstart', [[100, 300, 1]]);
    touch('touchstart', [thumb, [100, 300, 2]]);
    touch('touchmove', [thumb, [100, 200, 2]]);
    expect(moved()).toEqual([0, 100]);
    touch('touchend', [thumb], 200);
    expect(target.hold.mock.lastCall).toEqual([false]);
  });
});
