// Which terminals are shared, for the bar, the tab marks and the invite dialog. The Rust side owns
// the truth; this is the last thing it said. It listens while somebody is subscribed, so there is
// nothing to start or stop. No token is ever in here.
import { useSyncExternalStore } from 'react';
import { tauriShareApi, type ShareApi, type ShareNotice, type ShareStateView } from './shareApi';

export interface ShareStore {
  /** The commands, so that a component needs only the store. */
  readonly api: ShareApi;
  subscribe(fn: () => void): () => void;
  /** The same array until something changes. */
  getSnapshot(): readonly ShareStateView[];
  /** Guests coming and going, as it happens; nothing is kept. */
  subscribeNotices(fn: (notice: ShareNotice) => void): () => void;
  shareForTerminal(terminalId: string): ShareStateView | undefined;
  /** At least one terminal can be watched right now. */
  anyLive(): boolean;
}

const EMPTY: readonly ShareStateView[] = [];

export function createShareStore(api: ShareApi): ShareStore {
  let shares = EMPTY;
  const stateListeners = new Set<() => void>();
  const noticeListeners = new Set<(notice: ShareNotice) => void>();
  let stop: (() => void) | null = null;

  const set = (next: readonly ShareStateView[]) => {
    if (next.length === 0 && shares.length === 0) return;
    shares = next;
    stateListeners.forEach((fn) => fn());
  };

  const start = () => {
    let stopped = false;
    // An event is newer than the answer to a question asked before it.
    let heard = false;
    const failed = (what: string) => () => { console.error(`[Share] ${what} failed`); };
    const listening = [
      api.onState((next) => { if (!stopped) { heard = true; set(next); } }),
      api.onNotice((notice) => { if (!stopped) noticeListeners.forEach((fn) => fn(notice)); }),
    ];
    listening.forEach((l) => { l.catch(failed('listen')); });
    // Asked after listening, so no change falls in between.
    void listening[0].catch(() => {}).then(() => (stopped ? null : api.state())).then((next) => {
      if (next && !stopped && !heard) set(next);
    }).catch(failed('share_state'));
    return () => {
      stopped = true;
      listening.forEach((l) => { l.then((unlisten) => unlisten()).catch(() => {}); });
    };
  };

  const update = () => {
    const wanted = stateListeners.size + noticeListeners.size > 0;
    if (wanted && !stop) stop = start();
    else if (!wanted && stop) { stop(); stop = null; }
  };

  const subscribeTo = <T>(listeners: Set<T>) => (fn: T) => {
    listeners.add(fn);
    update();
    return () => { listeners.delete(fn); update(); };
  };

  return {
    api,
    subscribe: subscribeTo(stateListeners),
    getSnapshot: () => shares,
    subscribeNotices: subscribeTo(noticeListeners),
    shareForTerminal: (terminalId) => shares.find((s) => s.terminalId === terminalId),
    anyLive: () => shares.some((s) => s.state === 'live'),
  };
}

export const shareStore = createShareStore(tauriShareApi);

export function useShareForTerminal(terminalId: string, store: ShareStore = shareStore): ShareStateView | undefined {
  return useSyncExternalStore(store.subscribe, () => store.shareForTerminal(terminalId));
}

export function useAnyLiveShare(store: ShareStore = shareStore): boolean {
  return useSyncExternalStore(store.subscribe, store.anyLive);
}

/** Revoked invites stay in the list until the share ends; they are nobody's any more. */
export const activeInvites = (share: ShareStateView) => share.invites.filter((i) => !i.revoked);

/** The tunnel broke; it is never started again by itself. */
export const needsReconnect = ({ state, tunnel }: ShareStateView) =>
  state === 'lost' || (state === 'live' && tunnel === 'lost');
