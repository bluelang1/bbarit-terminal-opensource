// The small mark beside the name of a shared tab.
import type { SharedTab } from './shareApi';
import { activeInvites, shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { fill, useShareStrings, type ShareStrings } from './strings';
import './share-host.css';

function shareMarkText(share: SharedTab | undefined, s: ShareStrings): string {
  if (!share) return '';
  if (share.state !== 'live') return share.state === 'lost' ? s.stateLost : s.statePaused;
  return `${s.stateLive} · ${fill(s.barCount, { connected: share.guests, invited: activeInvites(share).length })}`;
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
    <span className="share-mark" data-state={share.state} role="img" aria-label={text} title={ownTitle ? text : undefined} />
  );
}
