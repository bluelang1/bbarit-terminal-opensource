// Which terminals are shared, for the bar, the tab marks and the invite dialog. The Rust side owns
// the truth; this is the last thing it said. It listens while somebody is subscribed, so there is
// nothing to start or stop. No token is ever in here.
import { useSyncExternalStore } from 'react';
import { agentPresence, subscribeAgentQuit } from '../../terminal/agentPresence';
import { isManualTab } from '../../terminal/manualTab';
import {
  EMPTY_VIEW, tauriShareApi, type ShareApi, type SharedTab, type ShareHostView, type ShareInviteView, type ShareNotice,
} from './shareApi';

/** After a first question that failed. */
export const STATE_RETRY_MS = 5_000;

export interface ShareStore {
  /** The commands, so that a component needs only the store. */
  readonly api: ShareApi;
  subscribe(fn: () => void): () => void;
  /** The same object until something changes. */
  getSnapshot(): ShareHostView;
  /** Guests coming and going, as it happens; nothing is kept. */
  subscribeNotices(fn: (notice: ShareNotice) => void): () => void;
  shareForTerminal(terminalId: string): SharedTab | undefined;
  /** At least one terminal can be watched right now. */
  anyLive(): boolean;
}

/**
 * Why a tab cannot be shown to guests now. null: an agent runs in it, or may in a tab for one that never says
 * so (manualTab.ts).
 */
function agentProblem(terminalId: string): 'agentGone' | 'agentUnknown' | null {
  const presence = agentPresence(terminalId);
  if (presence === 'shell') return 'agentGone';
  return presence === 'running' || isManualTab(terminalId) ? null : 'agentUnknown';
}

export const useAgentProblem = (terminalId: string) =>
  useSyncExternalStore(subscribeAgentQuit, () => agentProblem(terminalId));

/**
 * Guests must never see a plain shell, so nothing starts without an agent that says it is there. In a tab
 * for an agent that never does, only a known shell prompt is in the way, here and on the Rust side.
 * Every start in the app goes through here: the first invite, and starting again. Another invite to
 * a live share starts nothing. An agent that waits for an answer can be silent for so long that its
 * report counts as too old, so that one is left to the Rust side, which looks at the terminal. It
 * gets the id of the share, because that may end before the invite is there.
 */
function forAgentsOnly(api: ShareApi, shares: () => readonly SharedTab[]): ShareApi {
  const refuse = (terminalId: string) => {
    const code = agentProblem(terminalId);
    if (code) throw { code, message: '' };
  };
  const intoLiveOrRefuse = <T extends { terminalId: string; shareId?: string }>(args: T): T => {
    const live = shares().find((s) => s.terminalId === args.terminalId && s.state === 'live');
    if (live && agentProblem(args.terminalId)) return { ...args, shareId: live.shareId };
    refuse(args.terminalId);
    return args;
  };
  return Object.assign(Object.create(api) as ShareApi, {
    inviteCreate: async (args) => api.inviteCreate(intoLiveOrRefuse(args)),
    commonCreate: async (args) => api.commonCreate(intoLiveOrRefuse(args)),
    resume: async (args) => {
      const share = shares().find((s) => s.shareId === args.shareId);
      // Gone by now: the Rust side says so.
      if (share) refuse(share.terminalId);
      return api.resume(args);
    },
  } satisfies Partial<ShareApi>);
}

export function createShareStore(api: ShareApi): ShareStore {
  let view = EMPTY_VIEW;
  const stateListeners = new Set<() => void>();
  const noticeListeners = new Set<(notice: ShareNotice) => void>();
  let stop: (() => void) | null = null;

  const set = (next: ShareHostView) => {
    view = next;
    stateListeners.forEach((fn) => fn());
  };

  const start = () => {
    let stopped = false;
    // An event is newer than the answer to a question asked before it.
    let heard = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const failed = (what: string) => { console.error(`[Share] ${what} failed`); };
    const ask = () => {
      if (stopped || heard) return;
      api.state().then((next) => { if (!stopped && !heard) set(next); }).catch(() => {
        failed('share_state');
        if (!stopped) retry = setTimeout(ask, STATE_RETRY_MS);
      });
    };
    const listening = [
      api.onState((next) => { if (!stopped) { heard = true; set(next); } }),
      api.onNotice((notice) => { if (!stopped) noticeListeners.forEach((fn) => fn(notice)); }),
    ];
    listening.forEach((l) => { l.catch(() => failed('listen')); });
    // Asked after listening, so no change falls in between.
    void listening[0].catch(() => {}).then(ask);
    return () => {
      stopped = true;
      clearTimeout(retry);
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
    api: forAgentsOnly(api, () => view.shares),
    subscribe: subscribeTo(stateListeners),
    getSnapshot: () => view,
    subscribeNotices: subscribeTo(noticeListeners),
    shareForTerminal: (terminalId) => view.shares.find((s) => s.terminalId === terminalId),
    anyLive: () => view.shares.some((s) => s.state === 'live'),
  };
}

export const shareStore = createShareStore(tauriShareApi);

export function useShareHostView(store: ShareStore = shareStore): ShareHostView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useShareForTerminal(terminalId: string, store: ShareStore = shareStore): SharedTab | undefined {
  return useSyncExternalStore(store.subscribe, () => store.shareForTerminal(terminalId));
}

export function useAnyLiveShare(store: ShareStore = shareStore): boolean {
  return useSyncExternalStore(store.subscribe, store.anyLive);
}

export const isRevoked = (invite: Pick<ShareInviteView, 'revokedAt'>) => invite.revokedAt !== null;

/** Revoked invites stay in the list until the share ends; they are nobody's any more. */
export const activeInvites = (share: SharedTab) => share.invites.filter((i) => !isRevoked(i));
