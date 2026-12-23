import { invoke } from '@tauri-apps/api/core';
import type { IBufferRange, ILinkHandler, Terminal } from 'xterm';

// Opening URLs printed in a terminal: validation, the Cmd/Ctrl+click rule, the
// link under the pointer (for the right-click menu) and the menu's items. The URL
// is program output, so everything that opens one goes through `safeHttpUrl`.

export const MAX_LINK_URL_LENGTH = 8192;

/**
 * The normalized form of an http/https URL, or null when it must not be opened.
 * Mirrors `validate_url` in src-tauri/src/open_in_browser.rs.
 */
export function safeHttpUrl(raw: string): string | null {
  if (!raw || raw.length > MAX_LINK_URL_LENGTH) return null;
  // `new URL` silently drops tabs and newlines, so look for control characters first.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href.length <= MAX_LINK_URL_LENGTH ? url.href : null;
  } catch {
    return null;
  }
}

type ClickLike = Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey'>;

/** Cmd/Ctrl + left click. On macOS Ctrl+click is the system's right-click, so only Cmd counts there. */
export function isLinkActivation(e: ClickLike, isMac: boolean): boolean {
  if (e.button !== 0) return false;
  return isMac ? e.metaKey && !e.ctrlKey : e.metaKey || e.ctrlKey;
}

/** A press that brings up the context menu: the right button, or Ctrl+click on macOS. */
export function isContextMenuPress(e: ClickLike, isMac: boolean): boolean {
  return e.button === 2 || (isMac && e.button === 0 && e.ctrlKey);
}

/** Open in the default browser; anything that is not http/https is ignored. */
export function openTerminalUrl(raw: string): void {
  const url = safeHttpUrl(raw);
  if (!url) return;
  // window.open is blocked in the webview, so route through the Tauri shell plugin.
  invoke('plugin:shell|open', { path: url }).catch(() => {
    window.open(url, '_blank');
  });
}

export interface HoveredLinkTracker {
  enter: (url: string, range: IBufferRange) => void;
  leave: (range: IBufferRange) => void;
  /** The hovered URL if `cell` (1-based buffer position) is still inside it. */
  at: (cell: { x: number; y: number } | null, cols: number) => string | null;
}

/**
 * Remembers the URL xterm reports as hovered. The range is kept and checked against
 * the pointer again on use: xterm does not send `leave` in every case where the text
 * moves away under a resting pointer (scrolling, switching to the alternate buffer).
 */
export function createHoveredLinkTracker(): HoveredLinkTracker {
  let current: { url: string; range: IBufferRange } | null = null;
  return {
    enter: (url, range) => { current = safeHttpUrl(url) ? { url, range } : null; },
    leave: (range) => { if (current?.range === range) current = null; },
    at: (cell, cols) => {
      if (!current || !cell) return null;
      const { start, end } = current.range;
      const pos = cell.y * cols + cell.x;
      return start.y * cols + start.x <= pos && pos <= end.y * cols + end.x ? current.url : null;
    },
  };
}

/** 1-based buffer cell under a mouse event, or null outside the text area. */
export function bufferCellAt(term: Terminal, e: Pick<MouseEvent, 'clientX' | 'clientY'>): { x: number; y: number } | null {
  const rect = term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  // The screen element is exactly cols x rows cells large.
  const x = Math.floor(((e.clientX - rect.left) / rect.width) * term.cols) + 1;
  const row = Math.floor(((e.clientY - rect.top) / rect.height) * term.rows) + 1;
  if (x < 1 || x > term.cols || row < 1 || row > term.rows) return null;
  return { x, y: row + term.buffer.active.viewportY };
}

/**
 * Handler for OSC 8 hyperlinks (Claude Code prints URLs this way). Without one xterm
 * shows its own confirm() and then calls window.open, which the webview blocks.
 */
export function createOscLinkHandler(options: {
  isMac: boolean;
  hovered: HoveredLinkTracker;
  openUrl: (url: string) => void;
}): ILinkHandler {
  return {
    allowNonHttpProtocols: false,
    activate: (event, text) => {
      if (isLinkActivation(event, options.isMac) && safeHttpUrl(text)) options.openUrl(text);
    },
    hover: (_event, text, range) => options.hovered.enter(text, range),
    leave: (_event, _text, range) => options.hovered.leave(range),
  };
}

export interface InstalledBrowser {
  id: string;
  name: string;
}

export type LinkMenuItem =
  | { kind: 'open' }
  | { kind: 'browser'; browser: InstalledBrowser }
  | { kind: 'copy' };

export function linkMenuItems(browsers: InstalledBrowser[]): LinkMenuItem[] {
  return [
    { kind: 'open' },
    ...browsers.map((browser): LinkMenuItem => ({ kind: 'browser', browser })),
    { kind: 'copy' },
  ];
}

/** Installed browsers (macOS only; empty elsewhere and when the lookup fails). */
export async function listInstalledBrowsers(): Promise<InstalledBrowser[]> {
  try {
    const list = await invoke<InstalledBrowser[]>('list_installed_browsers');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function openTerminalUrlInBrowser(raw: string, browserId: string): Promise<void> {
  const url = safeHttpUrl(raw);
  if (!url) return;
  try {
    await invoke('open_url_in_browser', { browserId, url });
  } catch (error) {
    // For example the browser was removed after the menu was built.
    console.warn('[terminal] could not open the link in', browserId, error);
    openTerminalUrl(url);
  }
}
