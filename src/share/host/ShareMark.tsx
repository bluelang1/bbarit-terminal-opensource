// The small mark beside the name of a shared tab.
import { useSyncExternalStore } from 'react';
import { Bell } from 'lucide-react';
import { useAllCalls, useCallsOf, type OpenCalls } from './guestCalls';
import type { SharedTab } from './shareApi';
import { activeInvites, shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { fill, privateAddressText, useShareStrings, type ShareStrings } from './strings';
import './share-host.css';

/** How many are connected, and who can come. The common invite is for any number of people. */
export function shareCountText(share: SharedTab, s: ShareStrings): string {
  const invited = activeInvites(share).length;
  const text = !share.common ? s.barCount : invited > 0 ? s.barCountBoth : s.barCountCommon;
  return fill(text, { connected: share.guests, invited });
}

function shareMarkText(share: SharedTab | undefined, s: ShareStrings): string {
  if (!share) return '';
  if (share.state !== 'live') return share.state === 'lost' ? s.stateLost : s.statePaused;
  return [s.stateLive, shareCountText(share, s), privateAddressText(share, s)].filter(Boolean).join(' · ');
}

/** Guests who wait for an answer have a line of their own. */
const withCalls = (text: string, called: OpenCalls | null) => (called ? `${text}\n${called.text}` : text);

/**
 * Titles for rows that show a mark: the tab's name, and below it what the mark says. One hook for
 * all rows of a list; the caller renders again only when one of these texts changes.
 */
export function useShareRowTitle(language: string, store: ShareStore = shareStore): (terminalId: string, name: string) => string {
  const s = useShareStrings(language);
  useSyncExternalStore(
    store.subscribe,
    () => JSON.stringify(store.getSnapshot().shares.map((share) => [share.terminalId, shareMarkText(share, s)])),
  );
  const callsOf = useAllCalls(s);
  return (terminalId, name) => {
    const share = store.shareForTerminal(terminalId);
    return share ? withCalls(`${name}\n${shareMarkText(share, s)}`, callsOf(share.shareId)) : name;
  };
}

export interface ShareMarkProps {
  terminalId: string;
  /** The app's language setting. */
  language: string;
  /**
   * false inside an element that has a title of its own: two nested titles show two tooltips, so
   * the parent takes its title from useShareRowTitle instead.
   */
  ownTitle?: boolean;
  store?: ShareStore;
}

export function ShareMark({ terminalId, language, ownTitle = true, store = shareStore }: ShareMarkProps) {
  const s = useShareStrings(language);
  const share = useShareForTerminal(terminalId, store);
  const called = useCallsOf(share?.shareId, s);
  if (!share) return null;
  const text = withCalls(shareMarkText(share, s), called);
  return (
    <span
      // Another key for each call, so each one makes it pulse once.
      key={called?.count ?? 0}
      className="share-mark"
      data-state={share.state}
      data-called={called ? true : undefined}
      role="img"
      aria-label={text}
      title={ownTitle ? text : undefined}
    >
      {/* A bell in the colour of the mark: amber is taken by the tab's own "waiting" marks. */}
      {called && <Bell size={12} fill="currentColor" aria-hidden="true" />}
    </span>
  );
}
