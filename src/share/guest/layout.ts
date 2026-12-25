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
export const roomAboveFor = (layout: GuestLayout): number => (layout === 'short' ? FLOATING_HEADER : 0);

/** After this time (ms) only the coloured dot and the menu button are left of it. */
export const HEADER_SHRINKS_AFTER = 4_000;

/** Whether the requests are open beside the terminal before the guest chose. */
export const historyOpenAtFirst = (width: number): boolean => !(width > 0) || width >= 1200;

export interface GuestPrefs {
  zoom: Zoom;
  /** Requests open in the `wide` layout; not set = by width. */
  history?: boolean;
}

const PREFS_KEY = 'bbarit-share-view';

export function loadPrefs(): GuestPrefs {
  try {
    const { zoom, history } = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
    const known = zoom === 'whole' || (typeof zoom === 'number' && zoom >= SMALLEST_FONT && zoom <= LARGEST_FONT);
    return { zoom: known ? zoom : 'auto', history: typeof history === 'boolean' ? history : undefined };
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
