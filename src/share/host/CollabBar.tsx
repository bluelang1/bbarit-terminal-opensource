// The thin bar under a shared terminal: who can watch, and the buttons to change that. Its height
// is fixed (COLLAB_BAR_HEIGHT), so the terminal above can be sized without measuring it.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fill, useShareStrings, type ShareStrings } from './strings';
import type { ShareNotice, ShareStateView } from './shareApi';
import { activeInvites, needsReconnect, shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { ShareConfirm } from './ShareConfirm';
import { useBriefly, useShareAction } from './useShareAction';
import './share-host.css';

/** Pixels, border included. */
export const COLLAB_BAR_HEIGHT = 30;
const NOTICE_MS = 5_000;

export interface CollabBarProps {
  terminalId: string;
  /** The app's language setting. */
  language: string;
  /** Open the ShareDialog for this terminal. */
  onManage(terminalId: string): void;
  store?: ShareStore;
}

/** Nothing while the terminal is not shared. */
export function CollabBar({ terminalId, language, onManage, store = shareStore }: CollabBarProps) {
  const share = useShareForTerminal(terminalId, store);
  const s = useShareStrings(language);
  return share ? <Bar key={share.shareId} share={share} s={s} store={store} onManage={onManage} /> : null;
}

export function noticeText(notice: ShareNotice, s: ShareStrings): string {
  const name = notice.name || s.guestFallback;
  switch (notice.kind) {
    case 'connected': return fill(s.noticeConnected, { name });
    case 'disconnected': return fill(s.noticeDisconnected, { name });
    case 'replaced': return fill(s.noticeReplaced, { name });
    case 'tunnel-lost': return s.noticeTunnelLost;
  }
}

function barText(share: ShareStateView, s: ShareStrings): { state: string; label: string; detail: string } {
  const invites = activeInvites(share);
  const names = invites.map((i) => i.name).join(', ');
  if (needsReconnect(share)) return { state: 'lost', label: s.stateLost, detail: names };
  if (share.state === 'paused') return { state: 'paused', label: s.statePaused, detail: names };
  const connected = invites.filter((i) => i.connected).length;
  return {
    state: 'live',
    label: s.stateLive,
    detail: fill(s.barCount, { connected, invited: invites.length }),
  };
}

function Bar({ share, s, store, onManage }: { share: ShareStateView; s: ShareStrings; store: ShareStore; onManage(terminalId: string): void }) {
  const { api } = store;
  const { shareId, terminalId } = share;
  const [notice, showNotice] = useBriefly<ShareNotice>(NOTICE_MS);
  const [confirming, setConfirming] = useState(false);
  const action = useShareAction();
  const barRef = useRef<HTMLDivElement | null>(null);
  const showRef = useRef(showNotice);
  showRef.current = showNotice;
  useEffect(
    () => store.subscribeNotices((n) => { if (n.terminalId === terminalId) showRef.current(n); }),
    [store, terminalId],
  );

  const { state, label, detail } = barText(share, s);
  const address = state !== 'live' ? ''
    : share.tunnel === 'up' ? s.barUp : share.tunnel === 'starting' ? s.addressStarting : s.barLocal;
  const { problem } = action;
  const message = problem ? (problem.cloudflaredMissing ? s.barMissing : s.failed)
    : notice ? noticeText(notice, s) : address;

  return (
    <div ref={barRef} className="share-bar" data-state={state} style={{ height: COLLAB_BAR_HEIGHT }}>
      <span className="share-bar-dot" aria-hidden="true" />
      <span className="share-bar-label"><strong>{label}</strong>{detail && ` · ${detail}`}</span>
      <span className={`share-bar-message ${problem ? 'share-host-bad' : ''}`} role="status">{message}</span>
      {state !== 'live' && (
        <button
          type="button"
          disabled={action.busy}
          onClick={() => { void action.run(() => api.resume({ shareId, tunnel: true })); }}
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
