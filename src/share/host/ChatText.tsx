// The words of one chat message in the host's panel, with links that open in the browser of the
// computer. A guest can write one, so the first link to a site asks before it opens.
import { useMemo, useState, type MouseEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { chatParts } from '../chatLinks';
import { ShareConfirm } from './ShareConfirm';
import { fill, type ShareStrings } from './strings';

/** localStorage: hosts (`URL.host`) that were opened once, the newest last. */
const HOSTS_KEY = 'bbarit-share-link-hosts';
const MAX_HOSTS = 200;

/** Opened since the app started: for when nothing can be stored. */
const openedNow = new Set<string>();

function openedHosts(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(HOSTS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((host): host is string => typeof host === 'string') : [];
  } catch {
    return [];
  }
}

function rememberHost(host: string): void {
  openedNow.add(host);
  try {
    localStorage.setItem(HOSTS_KEY, JSON.stringify([...openedHosts().filter((known) => known !== host), host].slice(-MAX_HOSTS)));
  } catch { /* asked again after a restart */ }
}

/** In the browser of the computer. Never `window.open` in the app: that would be a window of its own. */
async function openInBrowser(href: string): Promise<void> {
  if (isTauri()) await invoke('plugin:shell|open', { path: href });
  else window.open(href, '_blank', 'noopener,noreferrer');
}

/** A label of a host after its "xn--" (RFC 3492). Throws when it is none. */
function decodeLabel(code: string): string {
  const out = Array.from(code.slice(0, Math.max(0, code.lastIndexOf('-'))));
  let [n, i, bias, at] = [128, 0, 72, out.length ? out.length + 1 : 0];
  while (at < code.length) {
    const before = i;
    for (let weight = 1, k = 36; ; k += 36) {
      const digit = parseInt(code[at++] ?? '', 36);
      if (Number.isNaN(digit)) throw new RangeError(code);
      // parseInt has 0-9 first, and Punycode has a-z first.
      const value = digit < 10 ? digit + 26 : digit - 10;
      i += value * weight;
      const limit = Math.min(26, Math.max(1, k - bias));
      if (value < limit) break;
      weight *= 36 - limit;
    }
    let delta = Math.floor((i - before) / (before === 0 ? 700 : 2));
    delta += Math.floor(delta / (out.length + 1));
    let steps = 0;
    for (; delta > 455; steps += 36) delta = Math.floor(delta / 35);
    bias = steps + Math.floor((36 * delta) / (delta + 38));
    n += Math.floor(i / (out.length + 1));
    i %= out.length + 1;
    out.splice(i++, 0, String.fromCodePoint(n));
  }
  return out.join('');
}

/** "xn--3e0b707e.example (한국.example)": the first is what it is, the second what it looks like. */
function hostText(host: string): string {
  try {
    const readable = host.split('.').map((label) => (label.startsWith('xn--') ? decodeLabel(label.slice(4)) : label)).join('.');
    return readable === host ? host : `${host} (${readable})`;
  } catch {
    return host;
  }
}

interface Question { href: string; host: string; place: Element }

export function ChatText({ text, sender, s }: { text: string; sender: string; s: ShareStrings }) {
  const parts = useMemo(() => chatParts(text), [text]);
  /** `place`: out of the panel, which is black in every theme, but inside the element with the theme. */
  const [asking, setAsking] = useState<Question | null>(null);
  const [failed, setFailed] = useState(false);

  const open = (href: string, host: string) => {
    setAsking(null);
    setFailed(false);
    openInBrowser(href).then(() => rememberHost(host), () => setFailed(true));
  };
  const follow = (e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, href: string) => {
    e.preventDefault();
    const { host } = new URL(href);
    if (openedNow.has(host) || openedHosts().includes(host)) { open(href, host); return; }
    // The question gives the focus back to what had it.
    e.currentTarget.focus({ preventScroll: true });
    setAsking({ href, host, place: e.currentTarget.closest('.terminal-app') ?? document.body });
  };

  const hostAt = asking ? asking.href.indexOf('//') + 2 : 0;
  return (
    <div className="share-chat-words">
      {parts.map(({ text: words, href }, i) => (href === undefined ? words : (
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
          onConfirm={() => open(asking.href, asking.host)}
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
