// The thin bar under a shared terminal: who can watch, and the buttons to change that. Its height
// is fixed (COLLAB_BAR_HEIGHT), so the terminal above can be sized without measuring it.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { errorText, fill, useShareStrings, type ShareStrings } from './strings';
import type { SharedTab, ShareNotice } from './shareApi';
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
  store?: ShareStore;
}

/** Nothing while the terminal is not shared. */
export function CollabBar({ store = shareStore, ...props }: CollabBarProps) {
  const share = useShareForTerminal(props.terminalId, store);
  return share ? <Bar key={share.shareId} {...props} share={share} store={store} /> : null;
}

/** A broken tunnel is no news about a guest: the bar shows it as its state. */
type GuestNotice = Exclude<ShareNotice, { kind: 'tunnelLost' }>;

function noticeText({ kind, guest }: GuestNotice, s: ShareStrings): string {
  const name = guest.name || s.guestFallback;
  switch (kind) {
    case 'connected': return fill(s.noticeConnected, { name });
    case 'disconnected': return fill(s.noticeDisconnected, { name });
    case 'replaced': return fill(s.noticeReplaced, { name });
  }
}

function barText(share: SharedTab, s: ShareStrings): { label: string; detail: string } {
  const invites = activeInvites(share);
  if (share.state === 'live') {
    return { label: s.stateLive, detail: fill(s.barCount, { connected: share.guests, invited: invites.length }) };
  }
  return { label: share.state === 'lost' ? s.stateLost : s.statePaused, detail: invites.map((i) => i.name).join(', ') };
}

function Bar({ share, store, terminalId, tabName, cliType, language, onManage }: Required<CollabBarProps> & { share: SharedTab }) {
  const s = useShareStrings(language);
  const { api } = store;
  const { shareId, state, localOnly } = share;
  const [notice, showNotice] = useBriefly<GuestNotice>(NOTICE_MS);
  const [confirming, setConfirming] = useState(false);
  const action = useShareAction();
  const barRef = useRef<HTMLDivElement | null>(null);
  const showRef = useRef(showNotice);
  showRef.current = showNotice;
  useEffect(
    () => store.subscribeNotices((n) => {
      if (n.kind !== 'tunnelLost' && n.guest.terminalId === terminalId) showRef.current(n);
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
  const news = problem ? errorText(problem.code, s) : notice ? noticeText(notice, s) : '';
  const message = news || (state === 'live' && !localOnly ? s.barOn : '');
  const summary = news || !detail ? label : `${label} · ${detail}`;

  return (
    <div ref={barRef} className="share-bar" data-state={state} style={{ height: COLLAB_BAR_HEIGHT }}>
      <span className="share-bar-dot" aria-hidden="true" />
      {/* Both can be cut off in a narrow bar, the message first. */}
      <span className="share-bar-label" title={summary}><strong>{label}</strong>{summary.slice(label.length)}</span>
      {localOnly && <span className="share-host-badge">{s.localBadge}</span>}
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
          // As it was: only the dialog opens a local share to the internet, after a question.
          onClick={() => { void action.run(() => api.resume({ shareId, tabName, cliType, tunnel: !localOnly })); }}
        >
          {action.busy ? s.working : state === 'lost' ? s.reconnect : s.resume}
        </button>
      )}
      <button type="button" onClick={() => onManage(terminalId)}>{s.manage}</button>
      <button type="button" className="share-bar-stop" disabled={action.busy} onClick={() => setConfirming(true)}>{s.end}</button>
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
