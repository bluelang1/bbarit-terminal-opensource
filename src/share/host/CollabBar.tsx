// The thin bar under a shared terminal: who can watch, and the buttons to change that. Its height
// is fixed (COLLAB_BAR_HEIGHT), so the terminal above can be sized without measuring it.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BellRing, Pause, Play, Users, type LucideIcon } from 'lucide-react';
import { getTranslation, type Locale } from '../../i18n';
import { isOtherAgentKind } from '../../terminal/agentReadiness';
import { useManualTab } from '../../terminal/manualTab';
import { errorText, fill, noticeText, privateAddressText, reachBadge, useShareStrings, type GuestNotice, type ShareStrings } from './strings';
import { wayOf, type SharedTab } from './shareApi';
import { activeInvites, shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { CollabHoldNotice, LeftoverBar } from './CollabHoldNotice';
import { useCallsOf } from './guestCalls';
import { GuestRow } from './GuestRow';
import { RequestWindow } from './RequestWindow';
import { ShareConfirm } from './ShareConfirm';
import { shareCountText } from './ShareMark';
import { useBriefly, useShareAction } from './useShareAction';
import './share-host.css';

/** Pixels, border included. */
export const COLLAB_BAR_HEIGHT = 30;
/** The row below it in the tab of another agent. */
export const MANUAL_NOTICE_HEIGHT = 22;
const NOTICE_MS = 5_000;

export interface CollabBarProps {
  terminalId: string;
  /** The tab as it is now, for starting again: another program may run in it than when it was shared. */
  tabName: string;
  cliType: string;
  /** The app's language setting. */
  language: string;
  /** Open the ShareDialog for this terminal. */
  onManage(terminalId: string): void;
  /** Asks and ends elsewhere, for a window without the app's dialog styles. Left out: asks here. */
  onEnd?(terminalId: string): void;
  /**
   * The row about what guests do (GuestRow). Not for the window of a popped-out terminal: requests
   * are typed by the main window, which cannot see whether that agent waits for an approval.
   */
  guestRow?: boolean;
  /** Opens the chat of this tab. Left out: the Chat tab of the prompt panel. */
  onChat?(terminalId: string): void;
  store?: ShareStore;
}

/** Nothing while the terminal is not shared, unless a guest's text is still in its input box. */
export function CollabBar({ store = shareStore, guestRow = true, onChat, ...props }: CollabBarProps) {
  const share = useShareForTerminal(props.terminalId, store);
  if (!share) return <LeftoverBar terminalId={props.terminalId} language={props.language} height={COLLAB_BAR_HEIGHT} />;
  return (
    <>
      <Bar key={share.shareId} {...props} share={share} store={store} />
      {isOtherAgentKind(props.cliType) && <ManualNotice terminalId={props.terminalId} language={props.language} />}
      {guestRow && <GuestRow key={`guests ${share.shareId}`} share={share} store={store} language={props.language} onChat={onChat} />}
      {guestRow && <RequestWindow terminalId={props.terminalId} store={store} />}
    </>
  );
}

/**
 * What the app cannot do in the tab of an agent that does not report its state. The row is there for every tab of
 * another agent, and empty while one reports: with a row that comes and goes the terminal would be resized,
 * maybe between the text of a request and its Enter.
 */
function ManualNotice({ terminalId, language }: { terminalId: string; language: string }) {
  const text = useManualTab(terminalId) ? getTranslation(language as Locale, 'share.manualTab.notice') : '';
  return <div className="share-manual-notice" style={{ height: MANUAL_NOTICE_HEIGHT }} title={text || undefined}>{text}</div>;
}

function barText(share: SharedTab, s: ShareStrings): { label: string; detail: string } {
  if (share.state === 'live') return { label: s.stateLive, detail: shareCountText(share, s) };
  const paused = share.pausedBy === 'agentQuit' ? s.statePausedQuit
    : share.pausedBy === 'agentUnknown' ? s.statePausedUnknown
      : share.pausedBy === 'addressGone' ? fill(s.statePausedAddress, { address: share.privateAddress ?? '' })
        : share.pausedBy === 'host' ? s.statePausedHost : s.statePaused;
  const invited = activeInvites(share).map((i) => i.name);
  if (share.common) invited.push(s.commonTitle);
  return { label: share.state === 'lost' ? s.stateLost : paused, detail: invited.join(', ') };
}

interface BarButtonProps extends React.ComponentPropsWithRef<'button'> {
  icon: LucideIcon;
  text: string;
}

/** Shows its text, or only its icon in a narrow bar (share-host.css). */
function BarButton({ icon: Icon, text, ...props }: BarButtonProps) {
  return (
    <button type="button" aria-label={text} title={text} {...props}>
      <Icon className="share-bar-icon" size={12} aria-hidden="true" />
      <span className="share-bar-text">{text}</span>
    </button>
  );
}

function Bar({ share, store, terminalId, tabName, cliType, language, onManage, onEnd }: CollabBarProps & { share: SharedTab; store: ShareStore }) {
  const s = useShareStrings(language);
  const { api } = store;
  const { shareId, state, reach } = share;
  const [notice, showNotice] = useBriefly<GuestNotice>(NOTICE_MS);
  const [confirming, setConfirming] = useState(false);
  const action = useShareAction();
  const barRef = useRef<HTMLDivElement | null>(null);
  // The terminal above gives way to this row instead of pushing it out of the pane. A class and not
  // `:has(+ .share-bar)`: the WebView of the oldest macOS we support (10.15) may not know `:has`.
  // Before paint, and gone with the bar, so a terminal without one keeps its layout.
  useLayoutEffect(() => {
    const terminal = barRef.current?.previousElementSibling;
    if (!terminal?.matches('[data-terminal-scope]')) return undefined;
    terminal.classList.add('has-share-bar');
    return () => terminal.classList.remove('has-share-bar');
  }, []);
  const showRef = useRef(showNotice);
  showRef.current = showNotice;
  useEffect(
    () => store.subscribeNotices((n) => {
      if ('guest' in n && n.guest.terminalId === terminalId) showRef.current(n);
    }),
    [store, terminalId],
  );
  // What failed here may have worked in the dialog since.
  const clearRef = useRef(action.clearProblem);
  clearRef.current = action.clearProblem;
  useEffect(() => { clearRef.current(); }, [state]);

  const { label, detail } = barText(share, s);
  const { problem, busy } = action;

  // "Pause" and "Start again" take each other's place. The one that was pressed with the keyboard is
  // disabled first and gone then, so the focus goes to the other one, or back to it after a failure.
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const pressedWhile = useRef<SharedTab['state'] | null>(null);
  const toggle = (work: () => Promise<unknown>) => {
    if (!busy && document.activeElement === toggleRef.current) pressedWhile.current = state;
    void action.run(work);
  };
  useEffect(() => {
    if (busy || !pressedWhile.current) return;
    const at = document.activeElement;
    // Unless the user went on to something else.
    const lost = !at || at === document.body || at === toggleRef.current;
    if (lost) toggleRef.current?.focus();
    if (!lost || problem || pressedWhile.current !== state) pressedWhile.current = null;
  }, [state, busy, problem]);
  // News takes the place of the numbers: a narrow bar has no room for both.
  const news = problem ? errorText(problem.code, s, state === 'live' ? undefined : reach) : notice ? noticeText(notice, s) : '';
  // The label names the address when it is gone.
  const where = share.pausedBy === 'addressGone' ? '' : privateAddressText(share, s);
  const message = news || (state === 'live' && reach === 'tunnel' ? s.barOn : where);
  const badge = reachBadge(reach, s);
  const summary = news || !detail ? label : `${label} · ${detail}`;
  // So do guests who wait for an answer. Their number is in the title, and in the row below.
  const called = useCallsOf(shareId, s);

  return (
    <div ref={barRef} className="share-bar" data-state={state} data-called={called ? true : undefined} style={{ height: COLLAB_BAR_HEIGHT }}>
      {/* Another key for each call, so each one lights the bar up once. */}
      {called && <span key={called.count} className="share-bar-flash" aria-hidden="true" />}
      <span className="share-bar-dot" aria-hidden="true" />
      {/* All can be cut off or left out in a narrow bar, the message first and the label last. */}
      <span className="share-bar-label" title={[summary, badge, !news && message].filter(Boolean).join('\n')}><strong>{label}</strong>{!called && summary.slice(label.length)}</span>
      {badge && <span className="share-host-badge">{badge}</span>}
      {/* Always there: what comes together with its live region is not read out. */}
      <span className="share-bar-called" role={called ? 'status' : undefined} aria-live="polite" title={called?.text}>
        {called && <><BellRing size={14} aria-hidden="true" /><span>{called.text}</span></>}
      </span>
      <span
        className={`share-bar-message ${news ? 'share-bar-news' : ''} ${problem && problem.code !== 'cancelled' ? 'share-host-bad' : ''}`}
        role="status"
        title={message || undefined}
      >
        {message}
      </span>
      <CollabHoldNotice terminalId={terminalId} language={language} />
      {state !== 'live' && (
        <BarButton
          ref={toggleRef}
          className="share-bar-resume"
          icon={Play}
          text={busy ? s.working : state === 'lost' ? s.reconnect : s.resume}
          disabled={busy}
          // As it was: only the dialog opens a share to more people, after a question.
          onClick={() => toggle(() => api.resume({ shareId, tabName, cliType, ...wayOf(share) }))}
        />
      )}
      <BarButton icon={Users} text={s.manage} onClick={() => onManage(terminalId)} />
      {state === 'live' && (
        <BarButton ref={toggleRef} icon={Pause} text={s.pause} disabled={busy} onClick={() => toggle(() => api.pause({ shareId }))} />
      )}
      <button type="button" className="share-bar-stop" disabled={busy} onClick={() => (onEnd ? onEnd(terminalId) : setConfirming(true))}>{s.end}</button>
      {/* Out of the terminal pane, which may clip it, but inside the element with the theme. */}
      {confirming && createPortal(
        <ShareConfirm
          title={s.endConfirm}
          message={s.endConfirmText}
          confirmLabel={s.end}
          cancelLabel={s.cancel}
          onCancel={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); void action.run(() => api.end({ shareId })); }}
        />,
        barRef.current?.closest('.terminal-app') ?? document.body,
      )}
    </div>
  );
}
