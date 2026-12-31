// The words of one chat message in the host's panel, with links that open in the browser of the
// computer. A guest can write one, so the first link to a site asks before it opens.
import { useMemo, useState, type MouseEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { chatParts } from '../chatLinks';
import { appCanOpen, hostText } from './chatLinkHost';
import { ShareConfirm } from './ShareConfirm';
import { fill, type ShareStrings } from './strings';

/**
 * localStorage: sites (`URL.origin`, so http asks again after https) that were opened once, the newest
 * last. An entry without a scheme, from before that, matches no site: it is asked for once more.
 */
const SITES_KEY = 'bbarit-share-link-hosts';
const MAX_SITES = 200;

/** Opened since the app started: for when nothing can be stored. */
const openedNow = new Set<string>();

function openedSites(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SITES_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((site): site is string => typeof site === 'string') : [];
  } catch {
    return [];
  }
}

function rememberSite(site: string): void {
  openedNow.add(site);
  try {
    localStorage.setItem(SITES_KEY, JSON.stringify([...openedSites().filter((known) => known !== site), site].slice(-MAX_SITES)));
  } catch { /* asked again after a restart */ }
}

/** In the browser of the computer. Never `window.open` in the app: that would be a window of its own. */
async function openInBrowser(href: string): Promise<void> {
  if (!appCanOpen(href)) throw new Error('not an address that the app can open');
  if (isTauri()) await invoke('plugin:shell|open', { path: href });
  else window.open(href, '_blank', 'noopener,noreferrer');
}

interface Question { href: string; host: string; place: Element }

export function ChatText({ text, sender, s }: { text: string; sender: string; s: ShareStrings }) {
  const parts = useMemo(() => chatParts(text), [text]);
  /** `place`: out of the panel, which is black in every theme, but inside the element with the theme. */
  const [asking, setAsking] = useState<Question | null>(null);
  const [failed, setFailed] = useState(false);

  const open = (href: string) => {
    setAsking(null);
    setFailed(false);
    openInBrowser(href).then(() => rememberSite(new URL(href).origin), () => setFailed(true));
  };
  const follow = (e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, href: string) => {
    e.preventDefault();
    const { host, origin } = new URL(href);
    if (openedNow.has(origin) || openedSites().includes(origin)) { open(href); return; }
    // The question gives the focus back to what had it.
    e.currentTarget.focus({ preventScroll: true });
    setAsking({ href, host, place: e.currentTarget.closest('.terminal-app') ?? document.body });
  };

  const hostAt = asking ? asking.href.indexOf('//') + 2 : 0;
  return (
    <div className="share-chat-words">
      {parts.map(({ text: words, href }, i) => (href === undefined || !appCanOpen(href) ? words : (
        // Without an address of its own: a middle click, a drag or the menu of the WebView has nothing
        // that it could open in the app.
        <a
          key={i}
          role="link"
          tabIndex={0}
          className="share-chat-link"
          onClick={(e) => {
            // The end of a selection, to copy some of it.
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed && selection.containsNode(e.currentTarget, true)) return;
            follow(e, href);
          }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.repeat) follow(e, href); }}
        >{words}</a>
      )))}
      {failed && <div role="alert">{s.chatLinkFailed}</div>}
      {asking && createPortal(
        <ShareConfirm
          title={s.chatLinkTitle}
          message={fill(s.chatLinkText, { name: sender, host: hostText(asking.host) })}
          confirmLabel={s.chatLinkOpen}
          cancelLabel={s.cancel}
          onCancel={() => setAsking(null)}
          onConfirm={() => open(asking.href)}
        >
          <p className="share-link-address">
            {asking.href.slice(0, hostAt)}<strong>{asking.host}</strong>{asking.href.slice(hostAt + asking.host.length)}
          </p>
        </ShareConfirm>,
        asking.place,
      )}
    </div>
  );
}
