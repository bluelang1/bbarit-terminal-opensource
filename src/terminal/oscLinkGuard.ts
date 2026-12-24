import type { IBufferRange, IDisposable, Terminal } from 'xterm';
import { getConfigSnapshot } from '../config/ConfigContext';
import { getTranslation, type Locale } from '../i18n';
import { disguisedLink, type DisguisedLink } from './disguisedLink';
import { linkMenuHeader, safeHttpUrl } from './linkMenu';
import { oscLinkText } from './terminalLinks';

// What an OSC 8 hyperlink really opens: a hint next to the pointer while it is over the
// link, and a question before opening one whose text names another website.

interface LinkHint {
  element: HTMLElement;
  url: string;
  row: number;
  /** The pointer left the link; the element goes unless the same link is reported again at once. */
  leaving: boolean;
  remove: () => void;
}

const hints = new WeakMap<Terminal, LinkHint>();

export function hideLinkHint(term: Terminal | null | undefined): void {
  if (term) hints.get(term)?.remove();
}

/** xterm leaves and re-enters the link in one go whenever its row is redrawn: keep the element then. */
function leaveLinkHint(term: Terminal): void {
  const hint = hints.get(term);
  if (!hint) return;
  hint.leaving = true;
  queueMicrotask(() => { if (hint.leaving) hint.remove(); });
}

/**
 * Show the target below the hovered row (above it on the last rows). The element lives
 * inside xterm's own element, so it moves and hides with the terminal.
 */
export function showLinkHint(term: Terminal, at: Pick<MouseEvent, 'clientX' | 'clientY'>, rawUrl: string): void {
  const url = safeHttpUrl(rawUrl);
  const root = term.element;
  const screen = root?.querySelector('.xterm-screen');
  if (!url || !root || !screen) {
    hideLinkHint(term);
    return;
  }
  const rootRect = root.getBoundingClientRect();
  const screenRect = screen.getBoundingClientRect();
  const rowHeight = screenRect.height / term.rows;
  const row = Math.min(term.rows - 1, Math.max(0, Math.floor((at.clientY - screenRect.top) / rowHeight) || 0));
  const current = hints.get(term);
  if (current?.url === url && current.row === row) {
    current.leaving = false;
    return;
  }
  current?.remove();

  const { name, address } = linkMenuHeader({ kind: 'url', url });
  const { background = '#1e1e2e', foreground = '#cdd6f4' } = term.options.theme ?? {};
  const element = document.createElement('div');
  element.className = 'terminal-link-hint';
  element.setAttribute('role', 'tooltip');
  Object.assign(element.style, {
    position: 'absolute', zIndex: '20', left: '0', top: '0', boxSizing: 'border-box',
    maxWidth: 'min(420px, 100%)', padding: '4px 8px', pointerEvents: 'none',
    background, color: foreground, border: `1px solid ${foreground}`, borderRadius: 'var(--brutal-radius)',
    boxShadow: '0 2px 8px rgba(0,0,0,0.35)', fontFamily: 'system-ui, sans-serif', fontSize: '11px',
    lineHeight: '1.35', overflowWrap: 'anywhere', direction: 'ltr', unicodeBidi: 'isolate',
  });
  // textContent only: the address is program output.
  const host = document.createElement('div');
  host.style.fontWeight = '700';
  host.textContent = name;
  const full = document.createElement('div');
  full.textContent = address;
  element.append(host, full);
  root.appendChild(element);

  const rowTop = screenRect.top - rootRect.top + row * rowHeight;
  const below = rowTop + rowHeight + 2;
  const fitsBelow = below + element.offsetHeight <= rootRect.height;
  element.style.top = `${fitsBelow ? below : Math.max(0, rowTop - element.offsetHeight - 2)}px`;
  element.style.left = `${Math.max(0, Math.min(at.clientX - rootRect.left, rootRect.width - element.offsetWidth))}px`;

  // xterm reports leaving the link; these cover the text moving away under a still pointer.
  // If a link is there afterwards, xterm reports it again when it has drawn the rows.
  const remove = () => {
    if (hints.get(term) === hint) hints.delete(term);
    element.remove();
    root.removeEventListener('wheel', remove, true);
    subscriptions.forEach((s) => s.dispose());
  };
  const hint: LinkHint = { element, url, row, leaving: false, remove };
  const buffer = term.buffer.active;
  const viewport = buffer.viewportY;
  const subscriptions: IDisposable[] = [
    // While the user has scrolled up, new output below does not move what is on screen.
    term.onScroll(() => { if (buffer.viewportY !== viewport || buffer.viewportY === buffer.baseY) remove(); }),
    term.buffer.onBufferChange(remove),
  ];
  root.addEventListener('wheel', remove, { capture: true, passive: true });
  hints.set(term, hint);
}

let asking = false;

/** Ask before opening a link. False too while a question is open or cannot be shown. */
async function confirmLink(link: DisguisedLink, url: string): Promise<boolean> {
  if (asking) return false;
  asking = true;
  try {
    const locale = (getConfigSnapshot().language as Locale) || 'en';
    const message = getTranslation(locale, link.shown === null ? 'terminal.linkUnread' : 'terminal.linkDisguised')
      .replace('{shown}', () => link.shown ?? '')
      .replace('{target}', () => link.target);
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return await ask(`${message}\n\n${linkMenuHeader({ kind: 'url', url }).address}`, {
      title: 'BBARIT Terminal',
      kind: 'warning',
      okLabel: getTranslation(locale, 'terminal.linkOpen'),
      cancelLabel: getTranslation(locale, 'common.cancel'),
    });
  } catch (error) {
    console.warn('[terminal] could not ask about a link', error);
    return false;
  } finally {
    asking = false;
  }
}

/** Null when the link may open at once. A text that cannot be read counts as disguised. */
function linkToConfirm(term: Terminal, range: IBufferRange, rawUrl: string, url: string): DisguisedLink | null {
  const unread = { shown: null, target: new URL(url).hostname };
  try {
    const text = oscLinkText(term, range.start, rawUrl);
    return text ? disguisedLink(text, url) : unread;
  } catch {
    return unread;
  }
}

/** The parts of `createOscLinkHandler`'s options that need the terminal it belongs to. */
export function oscLinkGuard(getTerm: () => Terminal) {
  return {
    mayOpen: (rawUrl: string, range: IBufferRange): true | Promise<boolean> => {
      const url = safeHttpUrl(rawUrl);
      if (!url) return Promise.resolve(false);
      const link = linkToConfirm(getTerm(), range, rawUrl, url);
      return link ? confirmLink(link, url) : true;
    },
    hover: (event: MouseEvent, url: string) => showLinkHint(getTerm(), event, url),
    leave: () => leaveLinkHint(getTerm()),
  };
}
