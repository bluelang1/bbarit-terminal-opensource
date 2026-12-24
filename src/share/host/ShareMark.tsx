// The small mark beside the name of a shared tab.
import type { ShareStateView } from './shareApi';
import { activeInvites, needsReconnect, shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { fill, useShareStrings, type ShareStrings } from './strings';
import './share-host.css';

function shareMarkText(share: ShareStateView | undefined, s: ShareStrings): string {
  if (!share) return '';
  if (needsReconnect(share)) return s.stateLost;
  if (share.state === 'paused') return s.statePaused;
  const invites = activeInvites(share);
  const count = { connected: invites.filter((i) => i.connected).length, invited: invites.length };
  return `${s.stateLive} · ${fill(s.barCount, count)}`;
}

/** What the mark says, for a tab that puts it into its own title. Empty when not shared. */
export function useShareMarkText(terminalId: string, language: string, store: ShareStore = shareStore): string {
  return shareMarkText(useShareForTerminal(terminalId, store), useShareStrings(language));
}

export interface ShareMarkProps {
  terminalId: string;
  /** The app's language setting. */
  language: string;
  /**
   * false inside an element that has a title of its own: two nested titles show two tooltips, so
   * the parent adds useShareMarkText to its title instead.
   */
  ownTitle?: boolean;
  store?: ShareStore;
}

export function ShareMark({ terminalId, language, ownTitle = true, store = shareStore }: ShareMarkProps) {
  const share = useShareForTerminal(terminalId, store);
  const text = shareMarkText(share, useShareStrings(language));
  if (!share) return null;
  return (
    <span
      className="share-mark"
      data-state={needsReconnect(share) ? 'lost' : share.state}
      role="img"
      aria-label={text}
      title={ownTitle ? text : undefined}
    />
  );
}
