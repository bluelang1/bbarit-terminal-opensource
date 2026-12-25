// Fingers on the guest's terminal. One finger moves the picture exactly as far as it moves, and it
// glides on after a flick. Two fingers change the terminal's font around the point between them.
// The browser does neither here (`touch-action: none` in guest.css): its own scrolling cannot go on
// into xterm's scrollback, and its zoom would push the header and the buttons off the screen.
// Pinching anywhere else on the page still zooms the page.

export interface TouchPanTarget {
  /** Moves the view, in px on the screen. Returns false when nothing was left to move. */
  panBy(dx: number, dy: number): boolean;
  /** Font as drawn now, in px. */
  font(): number;
  zoomTo(font: number, clientX: number, clientY: number): void;
  /** A finger is on the terminal: nothing else should move the view. */
  hold(held: boolean): void;
}

/** A finger trembles: less than this (px) is a tap. */
const SLOP = 4;
/** One direction counts when it is this many times the other: reading down does not drift sideways. */
const RAIL = 2;
/** Moves of the last so many ms give the speed of a flick. */
const FLICK_MS = 80;
/** What is left of the speed after 1 ms, and the speed (px/ms) at which it ends. */
const FRICTION = 0.997;
const SLOWEST = 0.03;

interface Point { x: number; y: number }

export function attachTouchPan(area: HTMLElement, target: TouchPanTarget, signal: AbortSignal): void {
  let last: Point | null = null;
  let axis: 'x' | 'y' | 'both' | null = null;
  let recent: { at: number; dx: number; dy: number }[] = [];
  let pinch: { distance: number; font: number; middle: Point } | null = null;
  let frame = 0;

  const stopGlide = () => { cancelAnimationFrame(frame); frame = 0; };
  signal.addEventListener('abort', stopGlide);

  const middleOf = ([a, b]: TouchList | Touch[]): Point => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
  const distanceOf = ([a, b]: TouchList | Touch[]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

  /** From the fingers that are down now: also when one of two is lifted. */
  const begin = (touches: TouchList) => {
    recent = [];
    axis = null;
    last = touches.length === 1 ? { x: touches[0].clientX, y: touches[0].clientY } : null;
    pinch = touches.length === 2
      ? { distance: Math.max(1, distanceOf(touches)), font: target.font(), middle: middleOf(touches) }
      : null;
  };

  const glide = (vx: number, vy: number, before: number) => {
    frame = requestAnimationFrame(now => {
      const ms = Math.min(50, Math.max(0, now - before));
      const slower = FRICTION ** ms;
      if (Math.hypot(vx, vy) < SLOWEST || !target.panBy(vx * ms, vy * ms)) { frame = 0; return; }
      glide(vx * slower, vy * slower, now);
    });
  };

  // xterm has its own touch scrolling, which loses most of a slow drag: it never sees these.
  const listen = (type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', handler: (event: TouchEvent) => void) => {
    area.addEventListener(type, event => { event.stopPropagation(); handler(event); }, { capture: true, passive: false, signal });
  };

  listen('touchstart', event => {
    stopGlide();
    target.hold(true);
    begin(event.touches);
  });

  listen('touchmove', event => {
    // For browsers that do not know `touch-action`.
    if (event.cancelable) event.preventDefault();
    if (pinch && event.touches.length === 2) {
      const middle = middleOf(event.touches);
      target.panBy(pinch.middle.x - middle.x, pinch.middle.y - middle.y);
      target.zoomTo(pinch.font * (distanceOf(event.touches) / pinch.distance), middle.x, middle.y);
      pinch.middle = middle;
      return;
    }
    if (!last || event.touches.length !== 1) return;
    const { clientX, clientY } = event.touches[0];
    let dx = last.x - clientX;
    let dy = last.y - clientY;
    if (!axis) {
      const [wide, high] = [Math.abs(dx), Math.abs(dy)];
      if (Math.max(wide, high) < SLOP) return;
      axis = high > RAIL * wide ? 'y' : wide > RAIL * high ? 'x' : 'both';
    }
    if (axis === 'y') dx = 0;
    if (axis === 'x') dy = 0;
    last = { x: clientX, y: clientY };
    recent.push({ at: event.timeStamp, dx, dy });
    recent = recent.filter(move => event.timeStamp - move.at <= FLICK_MS);
    target.panBy(dx, dy);
  });

  const lift = (event: TouchEvent) => {
    if (event.touches.length) return begin(event.touches);
    target.hold(false);
    const moves = recent.filter(move => event.timeStamp - move.at <= FLICK_MS);
    begin(event.touches);
    if (event.type === 'touchcancel' || moves.length < 2) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    // The first move belongs to the time before it.
    const ms = Math.max(1, event.timeStamp - moves[0].at);
    const sum = (key: 'dx' | 'dy') => moves.slice(1).reduce((total, move) => total + move[key], 0);
    glide(sum('dx') / ms, sum('dy') / ms, performance.now());
  };
  listen('touchend', lift);
  listen('touchcancel', lift);
}
