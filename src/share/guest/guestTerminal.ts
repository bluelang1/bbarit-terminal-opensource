// The read-only xterm a guest looks at. It has no way to say anything: stdin is disabled and
// there is deliberately no onData / onBinary handler, so xterm's automatic answers to terminal
// queries (device attributes, cursor position, OSC colours) go nowhere. Do not add one.

import { Terminal, type ITheme } from 'xterm';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { ServerMsg } from '../protocol';
import {
  followTop, LARGEST_FONT, MIN_FONT, placeTerminal, SMALLEST_FONT, splitPan, unscalePoint, type Placement, type Size, type Zoom,
} from './fit';
import { attachTouchPan } from './touchPan';

export interface GuestTerminalLook {
  fontFamily: string;
  fontSize: number;
  colors: ITheme;
}

/** `colors` are the dark ones. */
export interface GuestTerminalTheme extends GuestTerminalLook {
  lightColors: ITheme;
}

export type ScreenMsg = Extract<ServerMsg, { t: 'snapshot' | 'out' | 'size' }>;

export interface GuestTerminalView {
  /** Font size as drawn, in px. */
  font: number;
  /** The newest output is in view and stays there. False once the guest moved away from it. */
  live: boolean;
}

/** What the layout around the terminal asks of it. */
export interface GuestTerminalFrame {
  /** Smallest font of the `auto` zoom, see minFontFor. */
  minFont: number;
  /** Height of what floats over the top of the area, see placeTerminal. */
  roomAbove: number;
}

export interface GuestTerminalOptions {
  zoom?: Zoom;
  frame?: GuestTerminalFrame;
  onView?(view: GuestTerminalView): void;
  /** Two fingers changed the zoom to this font. */
  onPinch?(font: number): void;
  /** Text was selected with the mouse, or no longer is. */
  onSelection?(some: boolean): void;
}

export interface GuestTerminal {
  term: Terminal;
  /** Throws when xterm is so far behind (50 MB) that it drops output: the screen is then wrong. */
  show(msg: ScreenMsg): void;
  setLook(look: GuestTerminalLook): void;
  setZoom(zoom: Zoom): void;
  setFrame(frame: GuestTerminalFrame): void;
  /** Back to the newest output, and follow it. */
  goLive(): void;
  /** Scales the picture to the area it is in. */
  fit(): void;
  dispose(): void;
}

/** Room on the right for the scrollbar of the normal buffer, in unscaled pixels. */
const SCROLLBAR_LANE = 14;
/** Room around the picture. */
const PAD = 8;
/** How far the left and right arrow keys move the view, in px. */
const KEY_STEP = 40;

// In band, so output that is still queued cannot land on the new screen. CAN ends a sequence
// that was cut off; RIS resets all but changed colours (OSC 104, 110-112) and the cursor
// (shown, steady block) in xterm 5.3.
const RESET = '\x18\x1bc\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07\x1b[?25h\x1b[2 q';

/** `area` is the element to fill; it scrolls when the picture is larger. `mount` is an absolutely
 *  positioned child of a box in it, and the box gets the size of the picture. */
export function createGuestTerminal(
  area: HTMLElement, mount: HTMLElement, look: GuestTerminalLook, options: GuestTerminalOptions = {},
): GuestTerminal {
  const box = mount.parentElement ?? area;
  const term = new Terminal({
    disableStdin: true,
    allowProposedApi: true,
    scrollback: 5_000,
    fontFamily: look.fontFamily,
    fontSize: look.fontSize,
    theme: look.colors,
    // Same readability rule as the host's terminal (XTerminal.tsx). With light colours it also darkens
    // the text of programs that chose a light one for a dark terminal.
    minimumContrastRatio: 4.5,
    cursorInactiveStyle: 'block',
    // Programs that take the mouse switch selection off: Shift (Option on a Mac) still selects.
    macOptionClickForcesSelection: true,
    linkHandler: { activate: () => {} },
  });
  // Host output must not give the guest links to click (OSC 8) or write their clipboard (OSC 52).
  term.parser.registerOscHandler(8, () => true);
  term.parser.registerOscHandler(52, () => true);
  // Same character widths as the host, or Korean and emoji lines drift apart.
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  // Keys belong to the page: xterm would swallow Tab and others.
  term.attachCustomKeyEventHandler(() => false);

  let baseFont = look.fontSize;
  let zoom = options.zoom ?? 'auto';
  let frame = options.frame ?? { minFont: MIN_FONT, roomAbove: 0 };
  let placed: Placement = {
    font: baseFont, scale: 1, left: 0, top: 0, box: { width: 0, height: 0 }, fullWidth: 0, overflowX: false, overflowY: false,
  };
  let view: Size = { width: 0, height: 0 };
  let following = true;
  /** A finger is on the terminal. */
  let held = false;
  /** Movement not shown yet: parts of a row, and what the browser rounded off. */
  const carry = { x: 0, y: 0 };
  let disposed = false;
  term.open(mount);
  if (term.textarea) {
    term.textarea.readOnly = true;
    term.textarea.tabIndex = -1;
  }

  const core = (term as any)._core;
  // xterm draws no cursor before the first focus, which may never come here.
  core?._showCursor?.();
  // xterm compares mouse positions with unscaled cells: without this a drag selects other text.
  const mouse = core?._mouseService;
  if (mouse?.getCoords) {
    const getCoords = mouse.getCoords.bind(mouse);
    mouse.getCoords = (event: MouseEvent, element: HTMLElement, ...rest: unknown[]) =>
      getCoords(unscalePoint(event, element.getBoundingClientRect(), placed.scale), element, ...rest);
  }

  let reported: GuestTerminalView | null = null;
  const report = () => {
    if (disposed || (reported?.font === placed.font && reported.live === following)) return;
    reported = { font: placed.font, live: following };
    options.onView?.(reported);
  };

  const screen = mount.querySelector<HTMLElement>('.xterm-screen');
  const rowHeight = () => ((screen?.offsetHeight ?? 0) * placed.scale) / term.rows;
  const maxTop = () => Math.max(0, placed.box.height - view.height);
  /** Where the view would go to show the cursor's row. */
  const liveTop = () => {
    const row = rowHeight();
    return followTop(area.scrollTop, placed.top + term.buffer.active.cursorY * row, row, placed.box.height, view.height);
  };
  const isLive = () => {
    const { viewportY, baseY } = term.buffer.active;
    return viewportY >= baseY && Math.abs(liveTop() - area.scrollTop) <= 1;
  };
  const follow = () => {
    if (following && !held) area.scrollTop = liveTop();
  };

  const place = () => {
    if (!screen) return;
    const natural = { width: screen.offsetWidth + SCROLLBAR_LANE, height: screen.offsetHeight };
    view = { width: area.clientWidth, height: area.clientHeight };
    placed = placeTerminal(natural, baseFont, view, { zoom, ...frame, pad: PAD });
    // Set from script, which the page's CSP allows whatever its style-src says.
    box.style.width = `${placed.box.width}px`;
    box.style.height = `${placed.box.height}px`;
    // Up to the right edge, where xterm's scroll bar belongs. The height is always that of the rows:
    // xterm does not notice another one, the browser then moves its scroll position, and that looks
    // like the guest scrolling away from the newest output. Below the rows is the area's own colour.
    mount.style.width = `${placed.fullWidth}px`;
    mount.style.height = `${natural.height}px`;
    mount.style.left = `${placed.left}px`;
    mount.style.top = `${placed.top}px`;
    mount.style.transform = `scale(${placed.scale})`;
  };
  /** After a new size: there may be nothing left to go back to. */
  const settle = () => {
    if (!following) following = isLive();
    follow();
    report();
  };
  const fit = () => {
    place();
    settle();
  };

  /** Moves the view by this many px on the screen, on into the scrollback. */
  const panBy = (dx: number, dy: number): boolean => {
    const before = [area.scrollLeft, area.scrollTop, carry.x, carry.y];
    const wantedLeft = Math.min(Math.max(0, placed.box.width - view.width), Math.max(0, area.scrollLeft + carry.x + dx));
    area.scrollLeft = wantedLeft;
    carry.x = wantedLeft - area.scrollLeft;
    const { viewportY, baseY } = term.buffer.active;
    const row = rowHeight();
    if (!(row > 0)) return false;
    const next = splitPan({ top: area.scrollTop, maxTop: maxTop(), above: viewportY, below: baseY - viewportY, row }, carry.y + dy);
    if (next.lines) term.scrollLines(next.lines);
    area.scrollTop = next.top;
    carry.y = next.rest + (next.top - area.scrollTop);
    // Not for a move sideways: the output may have gone on under a finger that rests.
    if (dy) following = isLive();
    report();
    return next.lines !== 0 || [area.scrollLeft, area.scrollTop, carry.x, carry.y].some((value, i) => value !== before[i]);
  };

  /** Changes the zoom and keeps the text at this point of the view where it is. */
  const zoomAt = (next: Zoom, x: number, y: number) => {
    const textX = (area.scrollLeft + x - placed.left) / placed.scale;
    const textY = (area.scrollTop + y - placed.top) / placed.scale;
    zoom = next;
    place();
    area.scrollLeft = textX * placed.scale + placed.left - x;
    if (!following) area.scrollTop = textY * placed.scale + placed.top - y;
    carry.x = 0;
    carry.y = 0;
    settle();
  };

  const goLive = () => {
    term.scrollToBottom();
    area.scrollLeft = 0;
    carry.x = 0;
    carry.y = 0;
    following = true;
    follow();
    report();
  };

  // Before xterm sees them: it would scroll by its own unscaled measure, or turn a wheel into
  // arrow keys for a full-screen program (which go nowhere here, but use up the event).
  const listening = new AbortController();
  const { signal } = listening;
  area.addEventListener('wheel', event => {
    event.stopPropagation();
    if (event.ctrlKey) return; // the browser's own zoom
    event.preventDefault();
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? rowHeight() : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? view.height : 1;
    const sideways = event.shiftKey && !event.deltaX;
    panBy((sideways ? event.deltaY : event.deltaX) * unit, sideways ? 0 : event.deltaY * unit);
  }, { capture: true, passive: false, signal });

  // Keys only move the view. They are not given to xterm, and there is nobody else to give them to.
  const onKey = (key: string): boolean => {
    const page = Math.max(rowHeight(), view.height - 2 * rowHeight());
    switch (key) {
      case 'ArrowUp': panBy(0, -rowHeight()); return true;
      case 'ArrowDown': panBy(0, rowHeight()); return true;
      case 'ArrowLeft': panBy(-KEY_STEP, 0); return true;
      case 'ArrowRight': panBy(KEY_STEP, 0); return true;
      case 'PageUp': panBy(0, -page); return true;
      case 'PageDown': panBy(0, page); return true;
      case 'Home': panBy(-Infinity, -Infinity); return true;
      case 'End': case 'Escape': goLive(); return true;
      default: return false;
    }
  };
  area.addEventListener('keydown', event => {
    // Copying and the browser's own shortcuts stay as they are.
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    // It goes on to the page, where Escape also closes the requests.
    if (onKey(event.key)) event.preventDefault();
  }, { capture: true, signal });

  attachTouchPan(area, {
    panBy,
    font: () => placed.font,
    zoomTo(font, clientX, clientY) {
      const { left, top } = area.getBoundingClientRect();
      zoomAt(Math.min(LARGEST_FONT, Math.max(SMALLEST_FONT, font)), clientX - left, clientY - top);
      options.onPinch?.(placed.font);
    },
    hold(next) {
      held = next;
      if (!held) follow();
    },
  }, signal);

  // The scroll bars, dragged with a mouse. A new size also moves the view, but fit() follows then.
  const onScrolled = () => {
    if (held) return; // panBy() has seen to it
    if (area.clientHeight !== view.height || area.clientWidth !== view.width) return;
    following = isLive();
    report();
  };
  area.addEventListener('scroll', onScrolled, { signal });
  mount.querySelector('.xterm-viewport')?.addEventListener('scroll', onScrolled, { signal });
  term.onWriteParsed(() => { if (!disposed) follow(); });
  term.onSelectionChange(() => { if (!disposed) options.onSelection?.(term.hasSelection()); });

  /** Resizes between two pieces of output, not before the output that is still queued. */
  const resizeInOrder = (cols: number, rows: number) => {
    term.write('', () => {
      if (disposed) return;
      term.resize(cols, rows);
      fit();
    });
  };

  // Also catches the first measurement of the font, and a terminal that was hidden.
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
  observer?.observe(area);
  if (screen) observer?.observe(screen);
  fit();

  return {
    term,
    show(msg) {
      if (msg.t === 'out') {
        term.write(msg.data);
      } else if (msg.t === 'size') {
        resizeInOrder(msg.cols, msg.rows);
      } else {
        // Another screen, not more of the old one: what the guest was looking at is gone.
        term.write(RESET, () => { following = true; });
        resizeInOrder(msg.cols, msg.rows);
        term.write(msg.decset.map(mode => `\x1b[?${mode}h`).join('') + msg.data);
      }
    },
    setLook(next) {
      baseFont = next.fontSize;
      term.options.fontFamily = next.fontFamily;
      term.options.fontSize = next.fontSize;
      term.options.theme = next.colors;
      fit();
    },
    setZoom(next) {
      zoomAt(next, 0, view.height / 2);
    },
    setFrame(next) {
      frame = next;
      fit();
    },
    goLive,
    fit,
    dispose() {
      disposed = true;
      listening.abort();
      observer?.disconnect();
      term.element?.remove();
      // xterm 5.3 draws from frames it has already asked for and throws there once disposed.
      // By then the page itself can be gone (a closed tab, the end of a test): nothing is left to
      // clean up, and an error from there would only be noise.
      setTimeout(() => {
        try {
          term.dispose();
        } catch {
          /* the page is gone */
        }
      }, 100);
    },
  };
}
