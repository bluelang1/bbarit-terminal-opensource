// Where the parts of the guest view go, and what the guest chose about them.

import { LARGEST_FONT, SHORT_VIEW, SMALLEST_FONT, type Size, type Zoom } from './fit';

/** `wide`: bar on top, requests beside the terminal. `tall`: a phone or tablet held upright, bar at
 *  the bottom, requests in a sheet over the terminal. `short`: a phone on its side, only the
 *  terminal; everything else behind a button. */
export type GuestLayout = 'wide' | 'tall' | 'short';

/** By the size of the view itself, both ways: a phone on its side is as wide as a small tablet. */
export function layoutFor({ width, height }: Size): GuestLayout {
  if (!(width > 0 && height > 0)) return 'wide'; // not measured
  if (height < SHORT_VIEW) return 'short';
  return width < 900 ? 'tall' : 'wide';
}

/** `short` has no bar: status and menu button float over the top of the terminal, this high from
 *  the top edge (less the terminal's own padding). See `.share-header` in guest.css. */
const FLOATING_HEADER = 44;
/** With the banner of HostNeeded.tsx below it, see needed.css. */
const FLOATING_BANNER = 108;
export const roomAboveFor = (layout: GuestLayout, banner: boolean): number =>
  (layout !== 'short' ? 0 : banner ? FLOATING_BANNER : FLOATING_HEADER);

/** After this time (ms) only the coloured dot and the menu button are left of it. */
export const HEADER_SHRINKS_AFTER = 4_000;

/** Whether the requests are open beside the terminal before the guest chose. */
export const historyOpenAtFirst = (width: number): boolean => !(width > 0) || width >= 1200;

/** Width of the requests beside the terminal, in px. At most half of the view. */
export const MIN_HISTORY = 240;
export const DEFAULT_HISTORY = 320;
export const maxHistory = (viewWidth: number): number =>
  (viewWidth > 0 ? Math.max(MIN_HISTORY, Math.floor(viewWidth / 2)) : Infinity);
export const historyWidth = (wanted: number | undefined, viewWidth: number): number =>
  Math.min(maxHistory(viewWidth), Math.max(MIN_HISTORY, Math.round(wanted ?? DEFAULT_HISTORY)));

export type ThemeChoice = 'system' | 'light' | 'dark';
export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

/** How the page is drawn, with every theme: calm.css, or guest.css and collab.css as they are. */
export type StyleChoice = 'calm' | 'comic';
export const STYLE_CHOICES: readonly StyleChoice[] = ['calm', 'comic'];
export const DEFAULT_STYLE: StyleChoice = 'calm';

/** Colours of the terminal itself. `match`: light or dark like the page around it. */
export type TerminalChoice = 'match' | 'dark' | 'light';
export const TERMINAL_CHOICES: readonly TerminalChoice[] = ['match', 'dark', 'light'];

export interface GuestPrefs {
  zoom: Zoom;
  /** Requests open in the `wide` layout; not set = by width. */
  history?: boolean;
  /** As dragged; historyWidth() makes it fit the view. */
  historyWidth?: number;
  oldestFirst?: boolean;
  /** Not set = like the system. */
  theme?: ThemeChoice;
  /** Not set = DEFAULT_STYLE. */
  style?: StyleChoice;
  /** Not set = `match`. */
  terminal?: TerminalChoice;
  /** Keep the screen of the device on. */
  awake?: boolean;
}

const PREFS_KEY = 'bbarit-share-view';

export function loadPrefs(): GuestPrefs {
  try {
    const stored = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
    const { zoom, theme, style, terminal } = stored;
    const known = zoom === 'whole' || (typeof zoom === 'number' && zoom >= SMALLEST_FONT && zoom <= LARGEST_FONT);
    const flag = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
    return {
      zoom: known ? zoom : 'auto',
      history: flag(stored.history),
      historyWidth: typeof stored.historyWidth === 'number' && stored.historyWidth >= MIN_HISTORY ? stored.historyWidth : undefined,
      oldestFirst: flag(stored.oldestFirst),
      theme: THEME_CHOICES.includes(theme) ? theme : undefined,
      style: STYLE_CHOICES.includes(style) ? style : undefined,
      terminal: TERMINAL_CHOICES.includes(terminal) ? terminal : undefined,
      awake: flag(stored.awake),
    };
  } catch {
    return { zoom: 'auto' }; // storage is off, or not ours
  }
}

export function savePrefs(prefs: GuestPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage is off: chosen again next time */
  }
}
