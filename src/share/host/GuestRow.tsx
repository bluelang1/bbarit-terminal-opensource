// The second row under a shared terminal: what guests may do and what they are doing. A row of its
// own below the bar, with a fixed height like the bar, and there for as long as the tab is shared,
// so the terminal does not change its size when somebody comes or sharing pauses.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquare, Users } from 'lucide-react';
import { ParticipantsPopover } from './ParticipantsPopover';
import type { SharedTab } from './shareApi';
import { ShareConfirm } from './ShareConfirm';
import type { ShareStore } from './shareStore';
import { errorText, fill, useShareStrings } from './strings';
import { useShareAction } from './useShareAction';
import './share-host.css';

/** Pixels, border included. */
export const GUEST_ROW_HEIGHT = 28;

/** Shares whose host has read the warning about guests who type. Until the app quits. */
const warned = new WeakMap<ShareStore, Set<string>>();
function warnedShares(store: ShareStore): Set<string> {
  let shares = warned.get(store);
  if (!shares) warned.set(store, shares = new Set());
  return shares;
}

/** Names of the guests who are writing a request now, in the order they joined. */
function useTypingNames({ shareId, participants, allowRequests }: SharedTab, store: ShareStore): string[] {
  const [ids, setIds] = useState<readonly string[]>([]);
  useEffect(() => {
    const listening = store.api.onTyping((typing) => { if (typing.shareId === shareId) setIds(typing.ids); });
    listening.catch(() => { console.error('[Share] listening for typing marks failed'); });
    return () => { listening.then((unlisten) => unlisten()).catch(() => {}); };
  }, [store, shareId]);
  return allowRequests ? participants.filter((p) => p.connected && ids.includes(p.id)).map((p) => p.name) : [];
}

export interface GuestRowProps {
  share: SharedTab;
  store: ShareStore;
  /** The app's language setting. */
  language: string;
  /** Opens the chat of this tab. Left out: no chat button. */
  onChat?(terminalId: string): void;
  /** Messages the host has not seen. */
  unread?: number;
}

export function GuestRow({ share, store, language, onChat, unread = 0 }: GuestRowProps) {
  const s = useShareStrings(language);
  const { shareId, terminalId, state, allowRequests, participants } = share;
  const live = state === 'live';
  const [asking, setAsking] = useState(false);
  const [showsPeople, setShowsPeople] = useState(false);
  const { busy, problem, run } = useShareAction();
  const rowRef = useRef<HTMLDivElement | null>(null);
  const peopleRef = useRef<HTMLButtonElement | null>(null);
  const names = useTypingNames(share, store);
  const waiting = participants.reduce((sum, p) => sum + p.waiting, 0);
  // Out of the terminal pane, which may clip it, but inside the element with the theme.
  const layer = () => rowRef.current?.closest('.terminal-app') ?? document.body;

  const allow = (on: boolean) => { void run(() => store.api.allowRequests({ shareId, on })); };
  const onToggle = (on: boolean) => { if (on && !warnedShares(store).has(shareId)) setAsking(true); else allow(on); };
  // The question is about a share that is live.
  useEffect(() => { if (!live) setAsking(false); }, [live]);

  const count = fill(s.people, { count: participants.filter((p) => p.connected).length });
  const chatLabel = unread > 0 ? `${s.chat}, ${fill(s.chatUnread, { count: unread })}` : s.chat;
  return (
    <div ref={rowRef} className="share-guest-row" data-allowed={allowRequests} style={{ height: GUEST_ROW_HEIGHT }}>
      <label className="share-guest-allow" title={live ? s.allowRequestsHint : s.allowNeedsLive}>
        <input type="checkbox" checked={allowRequests} disabled={busy || !live} onChange={(e) => onToggle(e.target.checked)} />
        <span>{s.allowRequests}</span>
      </label>
      {waiting > 0 && <span className="share-guest-waiting" title={s.waitingHint}>{fill(s.waiting, { count: waiting })}</span>}
      <span className="share-guest-news" aria-live="polite">
        {problem
          ? <span className="share-host-bad">{errorText(problem.code, s)}</span>
          : names.length > 0 && fill(s.typing, { names: names.join(', ') })}
      </span>
      {participants.length > 0 && (
        <button
          ref={peopleRef}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={showsPeople}
          title={s.peopleTitle}
          onClick={() => setShowsPeople(true)}
        >
          <Users size={12} aria-hidden="true" /> {count} ▾
        </button>
      )}
      {onChat && (
        <button type="button" aria-label={chatLabel} title={chatLabel} onClick={() => onChat(terminalId)}>
          <MessageSquare size={12} aria-hidden="true" /> {s.chat}
          {unread > 0 && <span className="share-guest-unread">{unread}</span>}
        </button>
      )}
      {asking && createPortal(
        <ShareConfirm
          title={s.allowTitle}
          message={s.allowText}
          confirmLabel={s.allowOk}
          cancelLabel={s.cancel}
          onCancel={() => setAsking(false)}
          onConfirm={() => { setAsking(false); warnedShares(store).add(shareId); allow(true); }}
        />,
        layer(),
      )}
      {showsPeople && participants.length > 0 && createPortal(
        <ParticipantsPopover share={share} store={store} language={language} anchor={peopleRef} onClose={() => setShowsPeople(false)} />,
        layer(),
      )}
    </div>
  );
}
