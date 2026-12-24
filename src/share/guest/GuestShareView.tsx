// What a guest sees of a shared terminal (stage 2: watching only). One module for the web page
// (main.tsx) and, later, a tab in the app, so it must not import anything that needs Tauri.

import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import 'xterm/css/xterm.css';
import './guest.css';
import type { HistoryItem, ServerMsg, Status } from '../protocol';
import { createGuestTerminal, type GuestTerminal, type GuestTerminalLook } from './guestTerminal';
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

export function GuestShareView({ transport, strings, theme }: GuestShareViewProps) {
  const areaRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<GuestTerminal | null>(null);
  const [state, setState] = useState<ShareState>({ phase: 'connecting' });
  const [hello, setHello] = useState<Hello | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  useEffect(() => {
    if (!areaRef.current || !mountRef.current) return;
    const terminal = createGuestTerminal(areaRef.current, mountRef.current, theme);
    terminalRef.current = terminal;
    const close = transport.open({
      onState(next) {
        setState(next);
        if (next.phase !== 'live') setStatus(null); // unknown until the next connection says it
        if (next.phase === 'token') {
          // No longer allowed to watch: do not leave the last screen behind the form.
          terminal.clear();
          setHello(null);
          setHistory([]);
        }
      },
      onMessage(msg) {
        if (msg.t === 'hello') setHello(msg);
        else if (msg.t === 'status') setStatus(msg.status);
        else if (msg.t === 'history') setHistory(msg.items);
        else terminal.show(msg);
      },
    });
    return () => {
      close();
      terminal.dispose();
      terminalRef.current = null;
    };
  }, [transport]);

  useEffect(() => { terminalRef.current?.setLook(theme); }, [theme]);

  const asksToken = state.phase === 'token';
  const newestFirst = [...history].sort((a, b) => b.at - a.at);
  const canReconnect = state.phase === 'ended' && (state.reason === 'replaced' || state.reason === 'slow');

  return (
    <div
      className="share-guest"
      data-phase={state.phase}
      style={{ '--share-bg': theme.colors.background, '--share-fg': theme.colors.foreground } as CSSProperties}
    >
      {/* Kept in the layout while the token is asked for, so the font can be measured. */}
      <div className="share-layout" data-hidden={asksToken || undefined}>
        <main className="share-main">
          <header className="share-header">
            <h1>{hello ? strings.title(hello.host, hello.tab) : strings.loadingTitle}</h1>
            {status && (
              <span className="share-status" data-status={status.state} role="status">{strings.status[status.state]}</span>
            )}
          </header>
          {state.phase !== 'live' && state.phase !== 'token' && (
            <div className="share-notice" role="status">
              {state.phase === 'connecting' && strings.connecting}
              {state.phase === 'reconnecting' && `${strings.reconnecting} ${strings.reconnectingHint}`}
              {state.phase === 'ended' && strings.end[state.reason]}
              {canReconnect && <button type="button" onClick={() => transport.reconnect()}>{strings.reconnect}</button>}
            </div>
          )}
          <div className="share-screen" ref={areaRef}>
            <div className="share-screen-scaled" ref={mountRef} />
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
