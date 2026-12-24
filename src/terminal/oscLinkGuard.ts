import type { IBufferRange, IDisposable, Terminal } from 'xterm';
import { getConfigSnapshot } from '../config/ConfigContext';
import { getTranslation, type Locale } from '../i18n';
import { disguisedLink, type DisguisedLink } from './disguisedLink';
import { linkMenuHeader, safeHttpUrl } from './linkMenu';
import { oscLinkText } from './terminalLinks';

// What an OSC 8 hyperlink really opens: a hint next to the pointer while it is over the
// link, and a question before opening one whose text names another website.

const hints = new WeakMap<Terminal, () => void>();

export function hideLinkHint(term: Terminal | null | undefined): void {
  if (term) hints.get(term)?.();
}

/**
 * Show the target below the hovered row (above it on the last rows). The element lives
 * inside xterm's own element, so it moves and hides with the terminal.
 */
export function showLinkHint(term: Terminal, at: Pick<MouseEvent, 'clientX' | 'clientY'>, rawUrl: string): void {
  hideLinkHint(term);
  const url = safeHttpUrl(rawUrl);
  const root = term.element;
  const screen = root?.querySelector('.xterm-screen');
  if (!url || !root || !screen) return;

  const { name, address } = linkMenuHeader({ kind: 'url', url });
  const { background = '#1e1e2e', foreground = '#cdd6f4' } = term.options.theme ?? {};
  const hint = document.createElement('div');
  hint.className = 'terminal-link-hint';
  hint.setAttribute('role', 'tooltip');
  Object.assign(hint.style, {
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
  hint.append(host, full);
  root.appendChild(hint);

  const rootRect = root.getBoundingClientRect();
  const screenRect = screen.getBoundingClientRect();
  const rowHeight = screenRect.height / term.rows;
  const row = Math.min(term.rows - 1, Math.max(0, Math.floor((at.clientY - screenRect.top) / rowHeight) || 0));
  const rowTop = screenRect.top - rootRect.top + row * rowHeight;
  const below = rowTop + rowHeight + 2;
  const fitsBelow = below + hint.offsetHeight <= rootRect.height;
  hint.style.top = `${fitsBelow ? below : Math.max(0, rowTop - hint.offsetHeight - 2)}px`;
  hint.style.left = `${Math.max(0, Math.min(at.clientX - rootRect.left, rootRect.width - hint.offsetWidth))}px`;

  // xterm reports leaving the link; these cover the text moving away under a still pointer.
  // If a link is there afterwards, xterm reports it again when it has drawn the rows.
  const hide = () => {
    hints.delete(term);
    hint.remove();
    root.removeEventListener('wheel', hide, true);
    subscriptions.forEach((s) => s.dispose());
  };
  const subscriptions: IDisposable[] = [term.onScroll(hide), term.buffer.onBufferChange(hide)];
  root.addEventListener('wheel', hide, { capture: true, passive: true });
  hints.set(term, hide);
}

let asking = false;

/** Ask before opening a disguised link. False too while a question is open or cannot be shown. */
async function confirmDisguisedLink(link: DisguisedLink, url: string): Promise<boolean> {
  if (asking) return false;
  asking = true;
  try {
    const locale = (getConfigSnapshot().language as Locale) || 'en';
    const message = getTranslation(locale, 'terminal.linkDisguised')
      .replace('{shown}', () => link.shown)
      .replace('{target}', () => link.target);
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return await ask(`${message}\n\n${linkMenuHeader({ kind: 'url', url }).address}`, {
      title: 'BBARIT Terminal',
      kind: 'warning',
      okLabel: getTranslation(locale, 'terminal.linkOpen'),
      cancelLabel: getTranslation(locale, 'common.cancel'),
    });
  } catch (error) {
    console.warn('[terminal] could not ask about a disguised link', error);
    return false;
  } finally {
    asking = false;
  }
}

/** The parts of `createOscLinkHandler`'s options that need the terminal it belongs to. */
export function oscLinkGuard(getTerm: () => Terminal) {
  return {
    mayOpen: (rawUrl: string, range: IBufferRange): true | Promise<boolean> => {
      const url = safeHttpUrl(rawUrl);
      const link = url && disguisedLink(oscLinkText(getTerm(), range.start), url);
      return url && link ? confirmDisguisedLink(link, url) : true;
    },
    hover: (event: MouseEvent, url: string) => showLinkHint(getTerm(), event, url),
    leave: () => hideLinkHint(getTerm()),
  };
}
