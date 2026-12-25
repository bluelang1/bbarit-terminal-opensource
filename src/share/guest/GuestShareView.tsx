// What a guest sees of a shared terminal (stage 2: watching only). One module for the web page
// (main.tsx) and, later, a tab in the app, so it must not import anything that needs Tauri.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import 'xterm/css/xterm.css';
import './guest.css';
import type { HistoryItem, ServerMsg, Status } from '../protocol';
import { LARGEST_FONT, minFontFor, SMALLEST_FONT, stepFont, type Zoom } from './fit';
import { createGuestTerminal, type GuestTerminal, type GuestTerminalLook, type GuestTerminalView } from './guestTerminal';
import { HEADER_SHRINKS_AFTER, historyOpenAtFirst, layoutFor, loadPrefs, roomAboveFor, savePrefs } from './layout';
import type { GuestStrings } from './strings';
import { parseTokenInput } from './token';
import type { ShareState, ShareTransport } from './transport';

export interface GuestShareViewProps {
  /** Opened when the view mounts, closed when it goes away. */
  transport: ShareTransport;
  strings: GuestStrings;
  theme: GuestTerminalLook;
}

type Hello = Extract<ServerMsg, { t: 'hello' }>;

const pad = (n: number) => String(n).padStart(2, '0');

/** `HH:mm`, with the date in front when it is not today. */
export function historyTime(at: number, now: Date = new Date()): string {
  const d = new Date(at);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? time : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

/** The card over the terminal: why the screen is not live. */
function noticeText(state: ShareState, strings: GuestStrings): string {
  switch (state.phase) {
    case 'connecting': return strings.connecting;
    case 'waiting': return strings.waiting;
    case 'reconnecting': return `${strings.reconnecting} ${strings.reconnectingHint}`;
    case 'ended': return strings.end[state.reason];
    default: return '';
  }
}

function HistoryRow({ item, strings }: { item: HistoryItem; strings: GuestStrings }) {
  // Like the History tab in the app: what the app typed itself carries no person's name.
  const sender = item.automatic
    ? strings.automatic
    : item.host ? [item.name, strings.hostMark].filter(Boolean).join(' ') : item.name;
  return (
    <li className="share-request">
      <div className="share-request-head">
        <time title={new Date(item.at).toLocaleString()}>{historyTime(item.at)}</time>
        <span className="share-request-sender">{sender}</span>
        {item.truncated && <span className="share-request-cut">{strings.truncated}</span>}
      </div>
      <div className="share-request-text">{item.text}</div>
    </li>
  );
}

function TokenForm({ strings, message, onToken }: { strings: GuestStrings; message?: string; onToken: (token: string) => void }) {
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const token = parseTokenInput(text);
    if (token) onToken(token);
    else setInvalid(true);
  };
  const problem = invalid ? strings.tokenInvalid : message;
  return (
    <div className="share-token">
      <form onSubmit={submit}>
        <p className="share-token-product">BBARIT Terminal</p>
        <p>{strings.tokenIntro}</p>
        <h2>{strings.tokenTitle}</h2>
        {problem && <p className="share-token-problem" role="alert">{problem}</p>}
        <p>{strings.tokenHint}</p>
        <input
          aria-label={strings.tokenLabel}
          value={text}
          onChange={event => { setText(event.target.value); setInvalid(false); }}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          autoFocus
        />
        <button type="submit" className="share-primary">{strings.tokenSubmit}</button>
      </form>
    </div>
  );
}

const LIVE_VIEW: GuestTerminalView = { font: 0, live: true };

export function GuestShareView({ transport, strings, theme }: GuestShareViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const terminalRef = useRef<GuestTerminal | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [state, setState] = useState<ShareState>({ phase: 'connecting' });
  const [hello, setHello] = useState<Hello | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  /** When the picture last changed, taken when it stops being live. 0 = there is none. */
  const [lastUpdate, setLastUpdate] = useState(0);

  const [prefs] = useState(loadPrefs);
  const [view, setView] = useState<GuestTerminalView>(LIVE_VIEW);
  const [zoom, setZoom] = useState<Zoom>(prefs.zoom);
  const zoomRef = useRef(zoom);
  const [beside, setBeside] = useState(prefs.history);
  const [sheet, setSheet] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const layout = layoutFor(size);
  const historyOpen = layout === 'wide' ? beside ?? historyOpenAtFirst(size.width) : sheet;
  // Not measured (yet): treated as a large view.
  const minFont = minFontFor(size.height || Infinity);
  const roomAbove = roomAboveFor(layout);
  const frameRef = useRef({ minFont, roomAbove });
  frameRef.current = { minFont, roomAbove };
  const [compact, setCompact] = useState(false);
  const historyId = useId();

  // The view's own size, not the window's: in the app it is only a part of the window.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => setSize(old => (
      old.width === root.clientWidth && old.height === root.clientHeight ? old : { width: root.clientWidth, height: root.clientHeight }
    ));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  useEffect(() => { terminalRef.current?.setFrame({ minFont, roomAbove }); }, [minFont, roomAbove]);
  // A phone that was turned shows the terminal first again.
  useEffect(() => { setSheet(false); }, [layout]);
  // Over the terminal the names and the status are shown in full only when they are news.
  const statusName = status?.state;
  useEffect(() => {
    setCompact(false);
    if (layout !== 'short' || sheet) return;
    const timer = setTimeout(() => setCompact(true), HEADER_SHRINKS_AFTER);
    return () => clearTimeout(timer);
  }, [layout, sheet, statusName]);
  // Not on every step of a pinch.
  useEffect(() => {
    const timer = setTimeout(() => savePrefs({ zoom, history: beside }), 300);
    return () => clearTimeout(timer);
  }, [zoom, beside]);

  useEffect(() => {
    if (!areaRef.current || !mountRef.current) return;
    const area = areaRef.current;
    const mount = mountRef.current;
    let lastScreen = 0;
    /** An empty screen that does not wait for output still queued in the old one. */
    const freshTerminal = () => {
      terminalRef.current?.dispose();
      setView(LIVE_VIEW);
      terminalRef.current = createGuestTerminal(area, mount, themeRef.current, {
        zoom: zoomRef.current,
        frame: frameRef.current,
        onView: setView,
        onPinch: font => { zoomRef.current = font; setZoom(font); },
      });
    };
    freshTerminal();
    const close = transport.open({
      onState(next) {
        setState(next);
        if (next.phase !== 'live') setStatus(null); // unknown until the next connection says it
        if (next.phase === 'token') {
          // No longer allowed to watch: do not leave anything behind the form.
          setHello(null);
          setHistory([]);
          lastScreen = 0;
          freshTerminal();
        }
        setLastUpdate(lastScreen);
      },
      onMessage(msg) {
        if (msg.t === 'hello') setHello(msg);
        else if (msg.t === 'status') setStatus(msg.status);
        else if (msg.t === 'history') setHistory(msg.items);
        else {
          lastScreen = Date.now();
          try {
            terminalRef.current?.show(msg);
          } catch {
            // Too far behind, output is missing: start over from the screen as it is now.
            freshTerminal();
            transport.reconnect();
          }
        }
      },
    });
    return () => {
      close();
      terminalRef.current?.dispose();
      terminalRef.current = null;
    };
  }, [transport]);

  useEffect(() => { terminalRef.current?.setLook(theme); }, [theme]);

  const changeZoom = (next: Zoom) => {
    zoomRef.current = next;
    setZoom(next);
    terminalRef.current?.setZoom(next);
  };
  const showHistory = (open: boolean) => {
    if (layout === 'wide') setBeside(open);
    else setSheet(open);
    // The button that closes it is gone then.
    if (!open) toggleRef.current?.focus();
  };

  const sheetOpen = layout !== 'wide' && sheet;
  useEffect(() => {
    if (!sheetOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setSheet(false);
      toggleRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [sheetOpen]);

  const requests = useMemo(
    () => [...history].sort((a, b) => b.at - a.at).map(item => <HistoryRow key={item.id} item={item} strings={strings} />),
    [history, strings],
  );

  const asksToken = state.phase === 'token';
  const notice = noticeText(state, strings);
  const canReconnect = state.phase === 'ended' && ['replaced', 'slow', 'busy'].includes(state.reason);
  const tab = hello?.tab || strings.tabFallback;
  const host = hello?.host || strings.hostFallback;
  const toggle = { ref: toggleRef, type: 'button', 'aria-expanded': historyOpen, 'aria-controls': historyId, onClick: () => showHistory(!historyOpen) } as const;

  return (
    <div
      className="share-guest"
      ref={rootRef}
      data-phase={state.phase}
      data-layout={layout}
      data-open={historyOpen || undefined}
      style={{ '--share-bg': theme.colors.background, '--share-fg': theme.colors.foreground } as CSSProperties}
    >
      {/* Kept in the layout while the token is asked for, so the font can be measured. */}
      <div className="share-layout" data-hidden={asksToken || undefined}>
        <header className="share-header" data-compact={compact || undefined}>
          {/* Both role="status" elements stay mounted: screen readers announce changed text only. */}
          <span className="share-status" data-status={status?.state} role="status">
            {status && strings.status[status.state]}
          </span>
          <h1 title={hello ? `${tab} · ${host}` : undefined}>
            {hello
              ? <><span className="share-tab">{tab}</span><span className="share-host"> · {host}</span></>
              : strings.loadingTitle}
          </h1>
          <span className="share-view-only">{strings.viewOnly}</span>
          {layout === 'short' && <button {...toggle} aria-label={strings.more}>⋯</button>}
        </header>
        <main className="share-main" aria-label={strings.loadingTitle}>
          {/* Focusable for the arrow keys, which only move the view (guestTerminal.ts). */}
          <div className="share-screen" ref={areaRef} tabIndex={0} role="region" aria-label={strings.screen}>
            <div className="share-screen-box">
              <div className="share-screen-scaled" ref={mountRef} />
            </div>
          </div>
          {!view.live && (
            <button type="button" className="share-primary share-live" onClick={() => terminalRef.current?.goLive()}>
              <span aria-hidden="true">↓ </span>{strings.live}
            </button>
          )}
          <div className="share-notice" data-shown={notice ? true : undefined}>
            <span role="status">{notice}</span>
            {notice && lastUpdate > 0 && <span className="share-last-update">{strings.lastUpdate(historyTime(lastUpdate))}</span>}
            {canReconnect && (
              <button type="button" className="share-primary" onClick={() => transport.reconnect()}>{strings.reconnect}</button>
            )}
          </div>
        </main>
        <div className="share-tools" hidden={layout === 'short' && !historyOpen}>
          <button
            type="button" aria-label={strings.smaller} title={strings.smaller}
            disabled={view.font > 0 && view.font <= SMALLEST_FONT} onClick={() => changeZoom(stepFont(view.font, -1))}
          >−</button>
          <button
            type="button" className="share-zoom" title={strings.autoHint}
            aria-pressed={zoom === 'auto'} onClick={() => changeZoom('auto')}
          >
            <span className="share-percent">{Math.round(((view.font || theme.fontSize) / theme.fontSize) * 100)}%</span>
            {' '}
            <span className="share-auto">{strings.auto}</span>
          </button>
          <button
            type="button" aria-label={strings.larger} title={strings.larger}
            disabled={view.font >= LARGEST_FONT} onClick={() => changeZoom(stepFont(view.font, 1))}
          >+</button>
          <button type="button" aria-pressed={zoom === 'whole'} onClick={() => changeZoom(zoom === 'whole' ? 'auto' : 'whole')}>
            {strings.fit}
          </button>
          {layout !== 'short' && (
            <button {...toggle} className="share-history-toggle">
              {strings.history} <span className="share-count">{history.length}</span>
            </button>
          )}
        </div>
        <aside className="share-history" id={historyId} aria-label={strings.history} hidden={!historyOpen}>
          <div className="share-history-head">
            <h2>{strings.history}</h2>
            <button type="button" aria-label={strings.close} onClick={() => showHistory(false)}>×</button>
          </div>
          {/* What the small header over the terminal leaves out. */}
          {layout === 'short' && (
            <p className="share-about">{hello ? `${tab} · ${host}` : strings.loadingTitle} · {strings.viewOnly}</p>
          )}
          {requests.length === 0 ? <p className="share-history-empty">{strings.historyEmpty}</p> : <ol>{requests}</ol>}
        </aside>
      </div>
      {state.phase === 'token' && (
        <TokenForm
          strings={strings}
          message={state.reason && strings.end[state.reason]}
          onToken={token => transport.submitToken(token)}
        />
      )}
    </div>
  );
}
