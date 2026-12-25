// The thin bar under a shared terminal: who can watch, and the buttons to change that. Its height
// is fixed (COLLAB_BAR_HEIGHT), so the terminal above can be sized without measuring it.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { errorText, fill, noticeText, privateAddressText, reachBadge, useShareStrings, type GuestNotice, type ShareStrings } from './strings';
import { wayOf, type SharedTab } from './shareApi';
import { activeInvites, shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { ShareConfirm } from './ShareConfirm';
import { useBriefly, useShareAction } from './useShareAction';
import './share-host.css';

/** Pixels, border included. */
export const COLLAB_BAR_HEIGHT = 30;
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
  store?: ShareStore;
}

/** Nothing while the terminal is not shared. */
export function CollabBar({ store = shareStore, ...props }: CollabBarProps) {
  const share = useShareForTerminal(props.terminalId, store);
  return share ? <Bar key={share.shareId} {...props} share={share} store={store} /> : null;
}

function barText(share: SharedTab, s: ShareStrings): { label: string; detail: string } {
  const invites = activeInvites(share);
  if (share.state === 'live') {
    return { label: s.stateLive, detail: fill(s.barCount, { connected: share.guests, invited: invites.length }) };
  }
  const paused = share.pausedBy === 'agentQuit' ? s.statePausedQuit
    : share.pausedBy === 'agentUnknown' ? s.statePausedUnknown
      : share.pausedBy === 'addressGone' ? fill(s.statePausedAddress, { address: share.privateAddress ?? '' })
        : share.pausedBy === 'host' ? s.statePausedHost : s.statePaused;
  return { label: share.state === 'lost' ? s.stateLost : paused, detail: invites.map((i) => i.name).join(', ') };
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
  const { problem } = action;
  // News takes the place of the numbers: a narrow bar has no room for both.
  const news = problem ? errorText(problem.code, s, state === 'live' ? undefined : reach) : notice ? noticeText(notice, s) : '';
  // The label names the address when it is gone.
  const where = share.pausedBy === 'addressGone' ? '' : privateAddressText(share, s);
  const message = news || (state === 'live' && reach === 'tunnel' ? s.barOn : where);
  const badge = reachBadge(reach, s);
  const summary = news || !detail ? label : `${label} · ${detail}`;

  return (
    <div ref={barRef} className="share-bar" data-state={state} style={{ height: COLLAB_BAR_HEIGHT }}>
      <span className="share-bar-dot" aria-hidden="true" />
      {/* Both can be cut off in a narrow bar, the message first. */}
      <span className="share-bar-label" title={summary}><strong>{label}</strong>{summary.slice(label.length)}</span>
      {badge && <span className="share-host-badge">{badge}</span>}
      <span
        className={`share-bar-message ${problem && problem.code !== 'cancelled' ? 'share-host-bad' : ''}`}
        role="status"
        title={message || undefined}
      >
        {message}
      </span>
      {state !== 'live' && (
        <button
          type="button"
          disabled={action.busy}
          // As it was: only the dialog opens a share to more people, after a question.
          onClick={() => { void action.run(() => api.resume({ shareId, tabName, cliType, ...wayOf(share) })); }}
        >
          {action.busy ? s.working : state === 'lost' ? s.reconnect : s.resume}
        </button>
      )}
      <button type="button" onClick={() => onManage(terminalId)}>{s.manage}</button>
      {state === 'live' && (
        <button type="button" disabled={action.busy} onClick={() => { void action.run(() => api.pause({ shareId })); }}>{s.pause}</button>
      )}
      <button type="button" className="share-bar-stop" disabled={action.busy} onClick={() => (onEnd ? onEnd(terminalId) : setConfirming(true))}>{s.end}</button>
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
