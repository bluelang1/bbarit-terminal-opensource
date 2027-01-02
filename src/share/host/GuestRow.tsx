// The second row under a shared terminal: what guests may do and what they are doing. A row of its
// own below the bar, with a fixed height like the bar, and there for as long as the tab is shared,
// so the terminal does not change its size when somebody comes or sharing pauses.
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquare, Users } from 'lucide-react';
import { unreadOf, useShareChat } from './chatStore';
import { useCallsOf } from './guestCalls';
import { ParticipantsPopover } from './ParticipantsPopover';
import type { RequestsFrom, SharedTab } from './shareApi';
import { ShareConfirm } from './ShareConfirm';
import type { ShareStore } from './shareStore';
import { openShareChat, useShareTab, type Approvals } from './shareUi';
import { errorText, fill, shownName, useShareStrings, type ShareStrings } from './strings';
import { useShareAction } from './useShareAction';
import './share-host.css';

/** Pixels, border included. */
export const GUEST_ROW_HEIGHT = 28;

/** There the Rust side cannot look at what runs in a tab, and refuses (`noLook`). */
const onWindows = () => /^win/i.test(navigator.platform);

/** Names of the guests who are writing a request now, in the order they joined. */
function useTypingNames({ shareId, participants, allowRequests }: SharedTab, store: ShareStore, s: ShareStrings): string[] {
  const [ids, setIds] = useState<readonly string[]>([]);
  useEffect(() => {
    const listening = store.api.onTyping((typing) => { if (typing.shareId === shareId) setIds(typing.ids); });
    listening.catch(() => { console.error('[Share] listening for typing marks failed'); });
    return () => { listening.then((unlisten) => unlisten()).catch(() => {}); };
  }, [store, shareId]);
  if (!allowRequests) return [];
  return participants.filter((p) => p.connected && ids.includes(p.id)).map((p) => shownName(p.name, p.invite === 'common', s));
}

export interface GuestRowProps {
  share: SharedTab;
  store: ShareStore;
  /** The app's language setting. */
  language: string;
  /** Opens the chat of this tab: the Chat tab of the prompt panel, unless told otherwise. */
  onChat?(terminalId: string): void;
}

export function GuestRow({ share, store, language, onChat = openShareChat }: GuestRowProps) {
  const s = useShareStrings(language);
  const { shareId, terminalId, state, allowRequests, requestsFrom, participants } = share;
  const live = state === 'live';
  const canAllow = !onWindows();
  const [asking, setAsking] = useState(false);
  const [showsPeople, setShowsPeople] = useState(false);
  const { busy, problem, run } = useShareAction();
  const rowRef = useRef<HTMLDivElement | null>(null);
  const peopleRef = useRef<HTMLButtonElement | null>(null);
  const approvals = useShareTab(terminalId)?.approvals ?? 'unknown';
  const unread = unreadOf(useShareChat(store, shareId));
  const names = useTypingNames(share, store, s);
  const called = useCallsOf(shareId, s);
  const waiting = participants.reduce((sum, p) => sum + p.waiting, 0);
  // Out of the terminal pane, which may clip it, but inside the element with the theme.
  const layer = () => rowRef.current?.closest('.terminal-app') ?? document.body;

  // The question is about a share that is live.
  useEffect(() => { if (!live) setAsking(false); }, [live]);
  // Or it would open by itself, and take the focus, as soon as somebody comes.
  const isEmpty = participants.length === 0;
  useEffect(() => { if (isEmpty) setShowsPeople(false); }, [isEmpty]);

  const allowTitle = !canAllow ? s.allowNotOnWindows
    : !live ? s.allowNeedsLive
      : !allowRequests ? s.allowRequestsHint
        : requestsFrom === 'all' ? s.allowedAll : s.allowedPersonal;
  // `cancelled`: requests were stopped or chosen anew meanwhile, and the switch shows what counts.
  // The general text for `noAgent` is about starting to share.
  const problemText = problem && problem.code !== 'cancelled' && (problem.code === 'noAgent' ? s.allowNoAgent : errorText(problem.code, s));
  const news = problemText || (names.length > 0 ? fill(s.typing, { names: names.join(', ') }) : canAllow ? '' : s.allowNotOnWindows);
  const count = fill(s.people, { count: participants.filter((p) => p.connected).length });
  const chatLabel = unread > 0 ? `${s.chat}, ${fill(s.chatUnread, { count: unread })}` : s.chat;
  return (
    <div ref={rowRef} className="share-guest-row" data-allowed={allowRequests} style={{ height: GUEST_ROW_HEIGHT }}>
      <label className="share-guest-allow" data-guide="share-requests" title={allowTitle}>
        <input
          type="checkbox"
          checked={allowRequests}
          disabled={busy || !live || !canAllow}
          onChange={(e) => {
            if (e.target.checked) setAsking(true);
            else void run(() => store.api.allowRequests({ shareId, on: false }));
          }}
        />
        <span>{s.allowRequests}</span>
      </label>
      <label className="share-guest-allow" title={s.allowNudgeHint}>
        <input
          type="checkbox"
          checked={share.allowNudge}
          disabled={busy}
          onChange={(e) => { const on = e.target.checked; void run(() => store.api.allowNudge({ shareId, on })); }}
        />
        <span>{s.allowNudge}</span>
      </label>
      {waiting > 0 && <span className="share-guest-waiting" title={s.waitingHint}>{fill(s.waiting, { count: waiting })}</span>}
      <span className={`share-guest-news ${problemText ? 'share-host-bad' : ''}`} aria-live="polite" title={news || undefined}>{news}</span>
      {participants.length > 0 && (
        <button
          ref={peopleRef}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={showsPeople}
          title={called ? `${s.peopleTitle}\n${called.text}` : s.peopleTitle}
          onClick={() => setShowsPeople(true)}
        >
          {/* The list says who called. */}
          {called && <span className="share-guest-called" aria-hidden="true" />}
          <Users size={12} aria-hidden="true" /> {count} ▾
        </button>
      )}
      <button type="button" aria-label={chatLabel} title={chatLabel} onClick={() => onChat(terminalId)}>
        <MessageSquare size={12} aria-hidden="true" /> {s.chat}
        {unread > 0 && <span className="share-guest-unread">{unread}</span>}
      </button>
      {asking && createPortal(
        <AllowQuestion
          s={s}
          approvals={approvals}
          onCancel={() => setAsking(false)}
          onConfirm={(who) => { setAsking(false); void run(() => store.api.allowRequests({ shareId, on: true, who })); }}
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

/** Asked every time: who may do what with this computer must not depend on an answer of last week. */
function AllowQuestion({ s, approvals, onCancel, onConfirm }: {
  s: ShareStrings;
  approvals: Approvals;
  onCancel(): void;
  onConfirm(who: RequestsFrom): void;
}) {
  const [who, setWho] = useState<RequestsFrom>('personal');
  const group = useId();
  const first = { asks: '', off: s.allowApprovalsOff, unknown: s.allowApprovalsUnknown }[approvals];
  return (
    <ShareConfirm
      title={s.allowTitle}
      message={[first, s.allowWarning].filter(Boolean).join('\n\n')}
      confirmLabel={s.allowConfirm}
      cancelLabel={s.cancel}
      onCancel={onCancel}
      onConfirm={() => onConfirm(who)}
    >
      <fieldset className="share-allow-who">
        <legend>{s.allowWho}</legend>
        {([['personal', s.allowPersonal], ['all', s.allowAll]] as const).map(([value, label]) => (
          <label key={value} className="share-host-check">
            <input type="radio" name={group} checked={who === value} onChange={() => setWho(value)} />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
    </ShareConfirm>
  );
}
