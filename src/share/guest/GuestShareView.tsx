// What a guest sees of a shared terminal (stage 2: watching only). One module for the web page
// (main.tsx) and, later, a tab in the app, so it must not import anything that needs Tauri.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import 'xterm/css/xterm.css';
import './guest.css';
import type { HistoryItem, ServerMsg, Status } from '../protocol';
import { minFontFor } from './fit';
import { createGuestTerminal, type GuestTerminal, type GuestTerminalLook, type GuestTerminalView } from './guestTerminal';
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

/** The line above the terminal: why the screen is not live. */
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
    <form className="share-token" onSubmit={submit}>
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
      <button type="submit">{strings.tokenSubmit}</button>
    </form>
  );
}

const LIVE_VIEW: GuestTerminalView = { font: 0, live: true };

export function GuestShareView({ transport, strings, theme }: GuestShareViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<GuestTerminal | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [state, setState] = useState<ShareState>({ phase: 'connecting' });
  const [hello, setHello] = useState<Hello | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [view, setView] = useState<GuestTerminalView>(LIVE_VIEW);
  const [size, setSize] = useState({ width: 0, height: 0 });
  // Not measured (yet): treated as a large view.
  const minFont = minFontFor(size.height || Infinity);
  const minFontRef = useRef(minFont);
  minFontRef.current = minFont;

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

  useEffect(() => { terminalRef.current?.setMinFont(minFont); }, [minFont]);

  useEffect(() => {
    if (!areaRef.current || !mountRef.current) return;
    const area = areaRef.current;
    const mount = mountRef.current;
    /** An empty screen that does not wait for output still queued in the old one. */
    const freshTerminal = () => {
      terminalRef.current?.dispose();
      setView(LIVE_VIEW);
      terminalRef.current = createGuestTerminal(area, mount, themeRef.current, {
        minFont: minFontRef.current, onView: setView,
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
          freshTerminal();
        }
      },
      onMessage(msg) {
        if (msg.t === 'hello') setHello(msg);
        else if (msg.t === 'status') setStatus(msg.status);
        else if (msg.t === 'history') setHistory(msg.items);
        else {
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

  const asksToken = state.phase === 'token';
  const notice = noticeText(state, strings);
  const newestFirst = [...history].sort((a, b) => b.at - a.at);
  const canReconnect = state.phase === 'ended' && ['replaced', 'slow', 'busy'].includes(state.reason);

  return (
    <div
      className="share-guest"
      ref={rootRef}
      data-phase={state.phase}
      style={{ '--share-bg': theme.colors.background, '--share-fg': theme.colors.foreground } as CSSProperties}
    >
      {/* Kept in the layout while the token is asked for, so the font can be measured. */}
      <div className="share-layout" data-hidden={asksToken || undefined}>
        <main className="share-main">
          <header className="share-header">
            <h1>{hello ? `${hello.tab || strings.tabFallback} · ${hello.host || strings.hostFallback}` : strings.loadingTitle}</h1>
            {/* Both role="status" elements stay mounted: screen readers announce changed text only. */}
            <span className="share-status" data-status={status?.state} role="status">
              {status && strings.status[status.state]}
            </span>
          </header>
          <div className="share-notice" data-shown={notice ? true : undefined}>
            <span role="status">{notice}</span>
            {canReconnect && <button type="button" onClick={() => transport.reconnect()}>{strings.reconnect}</button>}
          </div>
          <div className="share-stage">
            <div className="share-screen" ref={areaRef}>
              <div className="share-screen-box">
                <div className="share-screen-scaled" ref={mountRef} />
              </div>
            </div>
            {!view.live && (
              <button type="button" className="share-live" onClick={() => terminalRef.current?.goLive()}>
                <span aria-hidden="true">↓ </span>{strings.live}
              </button>
            )}
          </div>
          <footer className="share-footer">{strings.viewOnly}</footer>
        </main>
        <aside className="share-history" aria-label={strings.history}>
          <h2>{strings.history}</h2>
          {newestFirst.length === 0
            ? <p className="share-history-empty">{strings.historyEmpty}</p>
            : <ol>{newestFirst.map(item => <HistoryRow key={item.id} item={item} strings={strings} />)}</ol>}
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
