// What a guest sees of a shared terminal, with requests and chat as far as the host allows them. One
// module for the web page (main.tsx) and, later, a tab in the app, so it must not import anything
// that needs Tauri.

import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ComponentProps, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react';
import 'xterm/css/xterm.css';
import './guest.css';
import './collab.css';
import './calm.css'; // after the two it changes
import { MAX_CHAT_CHARS, MAX_REQUEST_CHARS, type ChatRoom, type HistoryItem, type ServerMsg, type Status } from '../protocol';
import { copyText, useColorTheme, useFullscreen, useStayAwake } from './browser';
import { unreadIn } from './chat';
import { ChatPanel } from './ChatPanel';
import { NO_DRAFT, putIn, type Draft } from './draft';
import { LARGEST_FONT, minFontFor, SMALLEST_FONT, stepFont, type Zoom } from './fit';
import {
  createGuestTerminal, type GuestTerminal, type GuestTerminalLook, type GuestTerminalTheme, type GuestTerminalView,
} from './guestTerminal';
import { historyTime } from './historyList';
import { HistoryPanel, type PanelTab } from './HistoryPanel';
import { HostNeeded } from './HostNeeded';
import { guestKey } from './keys';
import {
  DEFAULT_HISTORY, DEFAULT_STYLE, HEADER_SHRINKS_AFTER, historyOpenAtFirst, historyWidth, layoutFor, loadPrefs, maxHistory, MIN_HISTORY,
  roomAboveFor, savePrefs, type GuestPrefs, type StyleChoice,
} from './layout';
import { FontMenu, Menu, SettingsMenu } from './Menus';
import { NameForm } from './NameForm';
import { PeopleList } from './Names';
import { RequestBox } from './RequestBox';
import { Stamp } from './Stamp';
import type { GuestStamp, GuestStrings } from './strings';
import { parseTokenInput } from './token';
import type { ShareState, ShareTransport } from './transport';
import { useCollab } from './useCollab';

export interface GuestShareViewProps {
  /** Opened when the view mounts, closed when it goes away. */
  transport: ShareTransport;
  strings: GuestStrings;
  /** Look of the terminal itself. The guest chooses between its dark and its light colours; those a
   *  program on the host writes out itself stay as they are. */
  theme: GuestTerminalTheme;
  /** The colours of everything around it, as chosen here or by the system. */
  onColorTheme?(theme: 'light' | 'dark', style: StyleChoice): void;
}

type Hello = Extract<ServerMsg, { t: 'hello' }>;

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

/** The word in the burst over it. */
const stampOf = (state: ShareState): GuestStamp => {
  if (state.phase === 'ended') return state.reason;
  if (state.phase === 'token') return state.reason ?? 'token';
  return state.phase === 'live' ? 'connecting' : state.phase;
};
const TONES: Record<GuestStamp, ComponentProps<typeof Stamp>['tone']> = {
  connecting: 'cyan', waiting: 'yellow', reconnecting: 'red', token: 'mint',
  ended: 'pink', closing: 'yellow', replaced: 'pink', slow: 'red', busy: 'yellow', refused: 'red', revoked: 'red', name: 'mint',
};

function TokenForm({ strings, stamp, message, onToken }: {
  strings: GuestStrings; stamp: GuestStamp; message?: string; onToken: (token: string) => void;
}) {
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
        <Stamp key={stamp} word={strings.stamp[stamp]} tone={TONES[stamp]} />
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
/** One press of an arrow key on the edge of the requests, in px. */
const RESIZE_STEP = 24;
/** One for each place: what is written in one never shows up in another. */
type Drafts = Record<'request' | ChatRoom, Draft>;
const NO_DRAFTS: Drafts = { request: NO_DRAFT, all: NO_DRAFT, host: NO_DRAFT };

export function GuestShareView({ transport, strings, theme, onColorTheme }: GuestShareViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const resizeRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const fontButtonRef = useRef<HTMLButtonElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const peopleButtonRef = useRef<HTMLButtonElement>(null);
  const requestRef = useRef<HTMLTextAreaElement>(null);
  const chatRef = useRef<HTMLTextAreaElement>(null);
  const chatTabRef = useRef<HTMLButtonElement>(null);
  const terminalRef = useRef<GuestTerminal | null>(null);
  const [state, setState] = useState<ShareState>({ phase: 'connecting' });
  const [hello, setHello] = useState<Hello | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  /** When the picture last changed, taken when it stops being live. 0 = there is none. */
  const [lastUpdate, setLastUpdate] = useState(0);
  const live = state.phase === 'live';
  /** An approval or a question is open in the terminal. Only the host can answer it. */
  const asksHost = live && status?.state === 'blocked';
  // Not at once: some dialogs the host's app approves by itself, and those are gone within this time.
  const [asksLong, setAsksLong] = useState(false);
  useEffect(() => {
    if (!asksHost) return;
    const timer = setTimeout(() => setAsksLong(true), 1_500);
    return () => { clearTimeout(timer); setAsksLong(false); };
  }, [asksHost]);
  const needsHost = asksHost && asksLong;
  const collab = useCollab(transport, strings, hello, history, live, needsHost);
  const { receive, phaseChanged, readRoom, canRequest } = collab;
  const [drafts, setDrafts] = useState(NO_DRAFTS);
  const setDraft = (place: keyof Drafts, next: Draft) => setDrafts(old => ({ ...old, [place]: next }));
  const [tab, setTab] = useState<PanelTab>('history');
  const [room, setRoom] = useState<ChatRoom>('all');

  const [prefs, setPrefs] = useState(loadPrefs);
  const choose = useCallback((next: Partial<GuestPrefs>) => setPrefs(old => ({ ...old, ...next })), []);
  const { zoom } = prefs;
  const [view, setView] = useState<GuestTerminalView>(LIVE_VIEW);
  const zoomRef = useRef(zoom);
  const [sheet, setSheet] = useState(false);
  const [menu, setMenu] = useState<'font' | 'settings' | 'people' | null>(null);
  const [selection, setSelection] = useState<'none' | 'some' | 'copied' | 'failed'>('none');
  const [size, setSize] = useState({ width: 0, height: 0 });
  const layout = layoutFor(size);
  const historyOpen = layout === 'wide' ? prefs.history ?? historyOpenAtFirst(size.width) : sheet;
  const panelWidth = historyWidth(prefs.historyWidth, size.width);
  // Not measured (yet): treated as a large view.
  const minFont = minFontFor(size.height || Infinity);
  const roomAbove = roomAboveFor(layout, needsHost);
  const frameRef = useRef({ minFont, roomAbove });
  frameRef.current = { minFont, roomAbove };
  const [compact, setCompact] = useState(false);
  const historyId = useId();
  const menuId = useId();
  const fullscreen = useFullscreen(rootRef);
  const colorTheme = useColorTheme(prefs.theme ?? 'system');
  useStayAwake(prefs.awake === true);

  const style = prefs.style ?? DEFAULT_STYLE;
  useLayoutEffect(() => { onColorTheme?.(colorTheme, style); }, [colorTheme, style, onColorTheme]);

  const terminal = prefs.terminal ?? 'match';
  const terminalTheme = terminal === 'match' ? colorTheme : terminal;
  const look = useMemo(
    (): GuestTerminalLook => ({ ...theme, colors: terminalTheme === 'light' ? theme.lightColors : theme.colors }),
    [theme, terminalTheme],
  );
  const lookRef = useRef(look);
  lookRef.current = look;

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
  useEffect(() => { setSheet(false); setMenu(null); }, [layout]);
  const toolsHidden = layout === 'short' && !historyOpen;
  // A menu in a hidden bar would still take Escape, and be there when the bar comes back.
  useEffect(() => { if (toolsHidden) setMenu(null); }, [toolsHidden]);
  // Over the terminal the names and the status are shown in full only when they are news.
  const statusName = status?.state;
  useEffect(() => {
    setCompact(false);
    if (layout !== 'short' || sheet) return;
    const timer = setTimeout(() => setCompact(true), HEADER_SHRINKS_AFTER);
    return () => clearTimeout(timer);
  }, [layout, sheet, statusName]);
  // Not on every step of a pinch or a drag.
  useEffect(() => {
    const timer = setTimeout(() => savePrefs(prefs), 300);
    return () => clearTimeout(timer);
  }, [prefs]);

  useEffect(() => {
    if (!areaRef.current || !mountRef.current) return;
    const area = areaRef.current;
    const mount = mountRef.current;
    let lastScreen = 0;
    /** An empty screen that does not wait for output still queued in the old one. */
    const freshTerminal = () => {
      terminalRef.current?.dispose();
      setView(LIVE_VIEW);
      setSelection('none');
      terminalRef.current = createGuestTerminal(area, mount, lookRef.current, {
        zoom: zoomRef.current,
        frame: frameRef.current,
        onView: setView,
        onPinch: font => { zoomRef.current = font; choose({ zoom: font }); },
        onSelection: some => setSelection(some ? 'some' : 'none'),
      });
    };
    freshTerminal();
    const close = transport.open({
      onState(next) {
        setState(next);
        phaseChanged(next.phase);
        if (next.phase !== 'live') setStatus(null); // unknown until the next connection says it
        if (next.phase === 'token' || next.phase === 'name') {
          // Not allowed to watch (any more): do not leave anything behind the form.
          setHello(null);
          setHistory([]);
          setMenu(null);
          setDrafts(NO_DRAFTS);
          setTab('history');
          setRoom('all');
          lastScreen = 0;
          freshTerminal();
        }
        setLastUpdate(lastScreen);
      },
      onMessage(msg) {
        switch (msg.t) {
          case 'status': setStatus(msg.status); break;
          case 'history': setHistory(msg.items); break;
          case 'snapshot': case 'out': case 'size':
            lastScreen = Date.now();
            try {
              terminalRef.current?.show(msg);
            } catch {
              // Too far behind, output is missing: start over from the screen as it is now.
              freshTerminal();
              transport.reconnect();
            }
            break;
          case 'hello':
            setHello(msg);
            receive(msg);
            break;
          default: receive(msg);
        }
      },
    });
    return () => {
      close();
      terminalRef.current?.dispose();
      terminalRef.current = null;
    };
  }, [transport, choose, receive, phaseChanged]);

  useEffect(() => { terminalRef.current?.setLook(look); }, [look]);

  const changeZoom = (next: Zoom) => {
    zoomRef.current = next;
    choose({ zoom: next });
    terminalRef.current?.setZoom(next);
  };
  const showHistory = (open: boolean) => {
    // What had the focus in there is gone then: the panel, its edge, on a phone on its side the bar
    // and the request box.
    const going = [
      panelRef.current, resizeRef.current, ...(layout === 'short' ? [toolsRef.current, requestRef.current] : []),
    ];
    const refocus = !open && going.some(el => el?.contains(document.activeElement));
    if (layout === 'wide') choose({ history: open });
    else setSheet(open);
    if (refocus) toggleRef.current?.focus();
  };
  const closeHistory = () => {
    showHistory(false);
    toggleRef.current?.focus();
  };
  const closeMenu = (refocus: boolean) => {
    const buttons = { font: fontButtonRef, settings: settingsButtonRef, people: peopleButtonRef };
    if (refocus && menu) buttons[menu].current?.focus();
    setMenu(null);
  };
  const copySelection = async () => {
    const text = terminalRef.current?.term.getSelection();
    if (!text) return;
    const done = await copyText(text);
    setSelection(done ? 'copied' : 'failed');
    // The keys the hint names copy only what is selected where the focus is.
    if (!done) terminalRef.current?.term.focus();
  };
  useEffect(() => {
    if (selection !== 'copied' && selection !== 'failed') return;
    const timer = setTimeout(() => setSelection(selection === 'copied' ? 'none' : 'some'), selection === 'copied' ? 1_800 : 5_000);
    return () => clearTimeout(timer);
  }, [selection]);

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

  const asksToken = state.phase === 'token' || state.phase === 'name';
  const font = view.font || theme.fontSize;
  const pressRef = useRef<(event: KeyboardEvent) => void>(() => {});
  pressRef.current = event => {
    const key = asksToken ? null : guestKey(event, rootRef.current);
    if (!key) return;
    event.preventDefault();
    switch (key) {
      case 'larger': changeZoom(stepFont(font, 1)); break;
      case 'smaller': changeZoom(stepFont(font, -1)); break;
      case 'auto': changeZoom('auto'); break;
      case 'history': if (!event.repeat) showHistory(!historyOpen); break;
      case 'fullscreen': if (!event.repeat) fullscreen.toggle(); break;
      case 'settings':
        if (event.repeat) break;
        // On a phone on its side the bar with the button is in the sheet.
        if (layout === 'short') setSheet(true);
        if (menu === 'settings') closeMenu(true);
        else setMenu('settings');
        break;
    }
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => pressRef.current(event);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const resizeTo = (width: number) => choose({ historyWidth: historyWidth(width, size.width) });
  const dragRef = useRef<{ x: number; width: number } | null>(null);
  const resizable = layout === 'wide' && historyOpen;
  // Closed in the middle of a drag, the edge is gone before it hears that the button was let go.
  useEffect(() => { if (!resizable) dragRef.current = null; }, [resizable]);
  const endDrag = () => { dragRef.current = null; };
  const edge = {
    onPointerDown(event: ReactPointerEvent<HTMLElement>) {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragRef.current = { x: event.clientX, width: panelWidth };
    },
    onPointerMove(event: ReactPointerEvent) {
      if (event.buttons === 0) endDrag(); // let go where nobody told us
      const from = dragRef.current;
      if (from) resizeTo(from.width + from.x - event.clientX);
    },
    onLostPointerCapture: endDrag,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onDoubleClick() { resizeTo(DEFAULT_HISTORY); },
    onKeyDown(event: ReactKeyboardEvent) {
      const widths: Record<string, number> = {
        ArrowLeft: panelWidth + RESIZE_STEP, ArrowRight: panelWidth - RESIZE_STEP, Home: MIN_HISTORY, End: maxHistory(size.width),
      };
      const width = widths[event.key];
      if (!Number.isFinite(width) || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      resizeTo(width);
    },
  };

  // A server that never spoke of permissions has no chat: the page is then as it was without one.
  const hasChat = collab.perm !== null;
  const chatShown = hasChat && tab === 'chat';
  const chatVisible = chatShown && historyOpen && !asksToken;
  const { items: chatItems } = collab.chat;
  useEffect(() => { readRoom(chatVisible ? room : null); }, [chatVisible, room, chatItems, readRoom]);
  const unread = (['all', 'host'] as const).reduce((n, name) => n + (chatVisible && name === room ? 0 : unreadIn(collab.chat, name)), 0);
  // On a phone the chat covers the terminal: two fields under each other would be mixed up. On its
  // side the box is in the panel, like everything else.
  const askHidden = layout === 'short' ? !historyOpen || chatShown : sheetOpen && chatShown;

  /** The last text that was put into the request box and not typed. */
  const filledRef = useRef<string | null>(null);
  const fillRef = useRef<(text: string) => void>(() => {});
  fillRef.current = text => {
    const next = putIn(drafts.request, text, MAX_REQUEST_CHARS, filledRef.current);
    filledRef.current = next.text;
    setDraft('request', next);
    if (layout === 'tall') setSheet(false);
    requestRef.current?.focus();
  };
  const fill = useCallback((text: string) => fillRef.current(text), []);
  const sendRequest = () => {
    if (collab.sendRequest(drafts.request.text.trimEnd())) setDraft('request', NO_DRAFT);
  };
  const sendChat = () => {
    if (collab.sendChat(room, drafts[room].text.trimEnd())) setDraft(room, NO_DRAFT);
  };

  const notice = noticeText(state, strings);
  const canReconnect = state.phase === 'ended' && ['replaced', 'slow', 'busy'].includes(state.reason);
  const tabName = hello?.tab || strings.tabFallback;
  const host = hello?.host || strings.hostFallback;
  const access = canRequest ? strings.canRequest : strings.viewOnly;
  const fontMode = typeof zoom === 'number' ? 'own' : zoom;
  const panelName = hasChat ? strings.panel : strings.history;
  const toggle = { ref: toggleRef, type: 'button', 'aria-expanded': historyOpen, 'aria-controls': historyId, onClick: () => showHistory(!historyOpen) } as const;
  const unreadMark = unread > 0 && <span className="share-count" aria-label={strings.unread(unread)}>{unread}</span>;
  const peopleButton = collab.people && (
    <div className="share-pop">
      <button
        ref={peopleButtonRef} type="button" className="share-people-button" title={strings.people}
        aria-label={`${strings.people}: ${strings.peopleNow(collab.people.length + 1)}`}
        aria-expanded={menu === 'people'} aria-controls={menuId} onClick={() => setMenu(menu === 'people' ? null : 'people')}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.200" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 2.500c4 0 4 6.500 0 6.500S6 2.500 10 2.500ZM3 17.500c0-7 14-7 14 0Z" />
        </svg>
        {collab.people.length + 1}
      </button>
      {menu === 'people' && (
        <Menu id={menuId} label={strings.people} onClose={closeMenu}>
          <PeopleList host={host} people={collab.people} you={collab.you} strings={strings} />
        </Menu>
      )}
    </div>
  );

  return (
    <div
      className="share-guest"
      ref={rootRef}
      data-theme={colorTheme}
      data-style={style}
      data-terminal={terminalTheme}
      data-phase={state.phase}
      data-layout={layout}
      data-open={historyOpen || undefined}
      style={{
        '--share-screen-bg': look.colors.background,
        '--share-screen-fg': look.colors.foreground,
        '--share-side': historyOpen ? `${panelWidth}px` : '0px',
        '--share-height': size.height ? `${size.height}px` : '100vh',
      } as CSSProperties}
    >
      {/* Kept in the layout while the token is asked for, so the font can be measured. */}
      <div className="share-layout" data-hidden={asksToken || undefined}>
        <header className="share-header" data-compact={compact || undefined}>
          {/* Both role="status" elements stay mounted: screen readers announce changed text only. */}
          <span className="share-status" data-status={status?.state} role="status">
            {status && <span className="share-bubble" key={status.state}>{strings.status[status.state]}</span>}
          </span>
          <h1 title={hello ? `${tabName} · ${host}` : undefined}>
            {hello
              ? <><span className="share-tab">{tabName}</span><span className="share-host"> · {host}</span></>
              : strings.loadingTitle}
          </h1>
          <span className="share-view-only" data-can={canRequest || undefined}>{access}</span>
          {layout !== 'short' && peopleButton}
          {layout === 'short' && (
            <button {...toggle} aria-label={unread > 0 ? `${strings.more}, ${strings.unread(unread)}` : strings.more}>⋯{unreadMark}</button>
          )}
        </header>
        <main className="share-main" aria-label={strings.loadingTitle}>
          {/* Focusable for the arrow keys, which only move the view (guestTerminal.ts). */}
          <div className="share-screen" ref={areaRef} tabIndex={0} role="region" aria-label={strings.screen}>
            <div className="share-screen-box">
              <div className="share-screen-scaled" ref={mountRef} />
            </div>
          </div>
          <div className="share-floating">
            {selection !== 'none' && (
              <button type="button" onClick={copySelection}>
                <span aria-live="polite">
                  {selection === 'copied' ? strings.copied : selection === 'failed' ? strings.copySelectionFailed : strings.copySelection}
                </span>
              </button>
            )}
            {!view.live && (
              <button type="button" className="share-primary share-live" onClick={() => terminalRef.current?.goLive()}>
                <span aria-hidden="true">↓ </span>{strings.live}
              </button>
            )}
          </div>
          <div className="share-notice" data-shown={notice ? true : undefined}>
            {notice && <Stamp key={stampOf(state)} word={strings.stamp[stampOf(state)]} tone={TONES[stampOf(state)]} />}
            <span role="status">{notice}</span>
            {notice && lastUpdate > 0 && <span className="share-last-update">{strings.lastUpdate(historyTime(lastUpdate))}</span>}
            {canReconnect && (
              <button type="button" className="share-primary" onClick={() => transport.reconnect()}>{strings.reconnect}</button>
            )}
          </div>
        </main>
        <div className="share-foot">
          <HostNeeded waiting={needsHost} call={collab.call} onCall={collab.callHost} strings={strings} />
          <RequestBox
            key={asksToken ? 'outside' : 'inside'} // who comes in next starts with a box that was never open
            strings={strings} hidden={askHidden} live={live} allowed={canRequest} me={collab.me} rows={collab.rows} writers={collab.writers}
            line={collab.line} orders={collab.orders} onOrder={collab.order}
            draft={drafts.request} onDraft={next => setDraft('request', next)} onSend={sendRequest} fieldRef={requestRef}
            onLeave={() => areaRef.current?.focus()} onWriting={on => transport.setTyping(on)}
            onPutBack={row => { fill(row.text); collab.dismissRequest(row); }} onDismiss={row => collab.dismissRequest(row)}
          />
        </div>
        <div className="share-tools" ref={toolsRef} hidden={toolsHidden}>
          {layout !== 'short' && (
            <button {...toggle} className="share-history-toggle">
              {panelName} {hasChat ? unreadMark : <span className="share-count">{history.length}</span>}
            </button>
          )}
          <div className="share-font" role="group" aria-label={strings.fontSize}>
            <button
              type="button" aria-label={strings.smaller} title={strings.smaller}
              disabled={Math.round(font) <= SMALLEST_FONT} onClick={() => changeZoom(stepFont(font, -1))}
            >−</button>
            <div className="share-pop">
              <button
                ref={fontButtonRef} type="button" className="share-font-now" title={strings.fontSize}
                aria-expanded={menu === 'font'} aria-controls={menuId} onClick={() => setMenu(menu === 'font' ? null : 'font')}
              >
                <span className="share-font-size">{strings.fontNow(Math.round(font))}</span>
                {' '}
                <span className="share-font-mode">{strings.fontMode[fontMode]}</span>
              </button>
              {menu === 'font' && (
                <Menu id={menuId} label={strings.fontSize} onClose={closeMenu}>
                  <FontMenu zoom={zoom} strings={strings} onZoom={next => { changeZoom(next); closeMenu(true); }} />
                </Menu>
              )}
            </div>
            <button
              type="button" aria-label={strings.larger} title={strings.larger}
              disabled={Math.round(font) >= LARGEST_FONT} onClick={() => changeZoom(stepFont(font, 1))}
            >+</button>
          </div>
          {layout === 'wide' && fullscreen.available && (
            <button type="button" onClick={fullscreen.toggle}>
              {fullscreen.on ? strings.fullscreenOff : strings.fullscreen}
            </button>
          )}
          {layout === 'short' && peopleButton}
          <div className="share-pop">
            <button
              ref={settingsButtonRef} type="button" className="share-settings" aria-label={strings.settings} title={strings.settings}
              aria-expanded={menu === 'settings'} aria-controls={menuId} onClick={() => setMenu(menu === 'settings' ? null : 'settings')}
            >
              <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M2 5.5 9 5M15 5l3 .3M2 14.5l3.500-.2M11 14.600l7-.2" />
                <circle cx="12" cy="5" r="2.500" /><circle cx="8" cy="14.500" r="2.500" />
              </svg>
            </button>
            {menu === 'settings' && (
              <Menu id={menuId} label={strings.settings} onClose={closeMenu}>
                <SettingsMenu
                  strings={strings} layout={layout} fullscreen={fullscreen}
                  theme={prefs.theme ?? 'system'} onTheme={next => choose({ theme: next })}
                  style={style} onStyle={next => choose({ style: next })}
                  terminal={terminal} onTerminal={next => choose({ terminal: next })}
                  awake={prefs.awake === true} onAwake={awake => choose({ awake })}
                />
              </Menu>
            )}
          </div>
        </div>
        {layout === 'wide' && (
          <div className="share-rail">
            <button
              type="button" className="share-edge" aria-expanded={historyOpen} aria-controls={historyId}
              aria-label={panelName} // aria-expanded says the rest
              title={`${hasChat ? (historyOpen ? strings.closePanel : strings.openPanel) : historyOpen ? strings.closeHistory : strings.openHistory} (H)`}
              onClick={() => showHistory(!historyOpen)}
            >
              <svg viewBox="0 0 12 16" width="12" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <path d={historyOpen ? 'M3 2.500 9 8 3.300 13.500' : 'M9 2.500 3 8l5.700 5.500'} />
              </svg>
              {!historyOpen && <span className="share-edge-name" aria-hidden="true">{panelName}</span>}
            </button>
            {resizable && (
              <div
                ref={resizeRef} className="share-resize" role="separator" tabIndex={0} aria-orientation="vertical" aria-controls={historyId}
                aria-label={hasChat ? strings.resizePanel : strings.resizeHistory} title={hasChat ? strings.resizePanel : strings.resizeHistory}
                aria-valuenow={panelWidth} aria-valuemin={MIN_HISTORY}
                aria-valuemax={Math.min(maxHistory(size.width), 10_000)} {...edge}
              />
            )}
          </div>
        )}
        <HistoryPanel
          id={historyId} panelRef={panelRef} hidden={!historyOpen} items={history} strings={strings} layout={layout} width={panelWidth}
          you={collab.you} onUse={canRequest ? fill : undefined}
          oldestFirst={prefs.oldestFirst === true} onOldestFirst={oldestFirst => choose({ oldestFirst })} onClose={closeHistory}
          // What the small header over the terminal leaves out.
          about={layout === 'short' && (
            <p className="share-about">{hello ? `${tabName} · ${host}` : strings.loadingTitle} · {access}</p>
          )}
          tab={tab} onTab={setTab} unread={unread} chatTabRef={chatTabRef}
          chat={hasChat ? (
            <ChatPanel
              strings={strings} visible={chatVisible} live={live} allowed={collab.canChat} log={collab.chat} you={collab.you} me={collab.me}
              room={room} onRoom={setRoom} draft={drafts[room]} onDraft={next => setDraft(room, next)} onSend={sendChat} fieldRef={chatRef}
              onLeave={() => chatTabRef.current?.focus()}
              onPutBack={message => {
                setDraft(message.room, putIn(drafts[message.room], message.text, MAX_CHAT_CHARS, null));
                collab.dismissChat(message.id);
                chatRef.current?.focus();
              }}
              onDismiss={message => collab.dismissChat(message.id)}
              onReact={collab.react} reactionProblem={collab.reactionProblem}
            />
          ) : null}
        />
        {/* The words are a new element every time, or the same ones twice would be read once. */}
        <div className="share-spoken" aria-live="polite">{collab.spoken.text && <p key={collab.spoken.n}>{collab.spoken.text}</p>}</div>
      </div>
      {state.phase === 'token' && (
        <TokenForm
          strings={strings}
          stamp={stampOf(state)}
          message={state.reason && strings.end[state.reason]}
          onToken={token => transport.submitToken(token)}
        />
      )}
      {state.phase === 'name' && <NameForm strings={strings} refused={state.refused} onName={name => transport.submitName(name)} />}
    </div>
  );
}
