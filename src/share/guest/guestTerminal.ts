// The read-only xterm a guest looks at. It has no way to say anything: stdin is disabled and
// there is deliberately no onData / onBinary handler, so xterm's automatic answers to terminal
// queries (device attributes, cursor position, OSC colours) go nowhere. Do not add one.

import { Terminal, type ITheme } from 'xterm';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { ServerMsg } from '../protocol';
import { fitTerminal, unscalePoint } from './fit';

export interface GuestTerminalLook {
  fontFamily: string;
  fontSize: number;
  colors: ITheme;
}

export type ScreenMsg = Extract<ServerMsg, { t: 'snapshot' | 'out' | 'size' }>;

export interface GuestTerminal {
  term: Terminal;
  /** Throws when xterm is so far behind (50 MB) that it drops output: the screen is then wrong. */
  show(msg: ScreenMsg): void;
  setLook(look: GuestTerminalLook): void;
  /** Scales the picture to the area it is in. */
  fit(): void;
  dispose(): void;
}

/** Room on the right for the scrollbar of the normal buffer, in unscaled pixels. */
const SCROLLBAR_LANE = 14;

// In band, so output that is still queued cannot land on the new screen. CAN ends a sequence
// that was cut off; RIS resets all but changed colours (OSC 104, 110-112) and the cursor
// (shown, steady block) in xterm 5.3.
const RESET = '\x18\x1bc\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07\x1b[?25h\x1b[2 q';

/** `area` is the element to fill, `mount` an absolutely positioned child of it. */
export function createGuestTerminal(area: HTMLElement, mount: HTMLElement, look: GuestTerminalLook): GuestTerminal {
  const term = new Terminal({
    disableStdin: true,
    allowProposedApi: true,
    scrollback: 5_000,
    fontFamily: look.fontFamily,
    fontSize: look.fontSize,
    theme: look.colors,
    // Same readability rule as the host's terminal (XTerminal.tsx).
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

  let scale = 1;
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
      getCoords(unscalePoint(event, element.getBoundingClientRect(), scale), element, ...rest);
  }

  const fit = () => {
    const screen = mount.querySelector<HTMLElement>('.xterm-screen');
    if (!screen) return;
    const natural = { width: screen.offsetWidth + SCROLLBAR_LANE, height: screen.offsetHeight };
    const fitted = fitTerminal(natural, { width: area.clientWidth, height: area.clientHeight });
    scale = fitted.scale;
    mount.style.width = `${natural.width}px`;
    mount.style.height = `${natural.height}px`;
    mount.style.left = `${fitted.left}px`;
    mount.style.transform = `scale(${scale})`;
  };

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
  const screen = mount.querySelector('.xterm-screen');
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
        term.write(RESET);
        resizeInOrder(msg.cols, msg.rows);
        term.write(msg.decset.map(mode => `\x1b[?${mode}h`).join('') + msg.data);
      }
    },
    setLook(next) {
      term.options.fontFamily = next.fontFamily;
      term.options.fontSize = next.fontSize;
      term.options.theme = next.colors;
      fit();
    },
    fit,
    dispose() {
      disposed = true;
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
