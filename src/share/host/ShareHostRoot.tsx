// Sharing in the main window, mounted once in App.tsx: the dialogs, what guests see besides the
// screen, the notices, and the rules that need to know the app's tabs and windows.
import { useEffect, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { noteAgentPresenceElsewhere } from '../../terminal/agentPresence';
import type { EndReason } from '../protocol';
import type { InstallHost } from './CloudflaredInstall';
import { isUserLooking } from '../../terminal/agentAlert';
import { startCollabQueue, type CollabTyping } from './collabQueueHost';
import { useGuestCalls } from './guestCalls';
import { shareError, type ShareNotice } from './shareApi';
import { ShareConfirm } from './ShareConfirm';
import { ShareDialog } from './ShareDialog';
import { useSharePublisher } from './sharePublisher';
import { shareStore, useAnyLiveShare, useShareForTerminal, type ShareStore } from './shareStore';
import { chatStoreFor } from './chatStore';
import {
  approvalsOf, askToEndShare, closeShareDialog, openShareDialog, setShareTabs, SHARE_ASK_EVENT, SHARE_PRESENCE_EVENT, useShareUi,
  type ShareAsk, type SharePresence,
} from './shareUi';
import { errorText, fill, noticeText, pauseNewsText, useShareStrings } from './strings';
import { startAgentQuitPause } from './tabLifecycle';

export interface ShareToast {
  /** The same id takes the place of the older one. */
  id: string;
  terminalId: string;
  title: string;
  text: string;
}

export interface ShareHostRootProps {
  installer: InstallHost;
  projects: readonly {
    terminals: readonly { id: string; name: string; cliType?: string; startupMode?: string; autoAccept?: boolean }[];
  }[];
  /** The extra flags that agents of this kind are started with. */
  agentFlags?(cliType: string): readonly string[] | undefined;
  /** Brings the terminal into view, with the prompt panel beside it. */
  onOpenChat?(terminalId: string): void;
  /** The app's language setting. */
  language: string;
  /** The saved display name; empty until the user has set one. */
  hostName: string;
  onHostNameChange(name: string): void;
  toast(toast: ShareToast): void;
  /** A notification of the system. */
  notify(title: string, body: string): void;
  /** For the requests of guests. Without it nobody takes them, and the server tells the guests so. */
  typing?: CollabTyping;
  store?: ShareStore;
}

/** The host did this, or another notice says it already. */
const NO_NEWS: readonly (EndReason | null)[] = ['ended', 'revoked', 'closing', 'replaced'];

/** Hidden or minimised, and not just covered by another window, which looks the same to the page. */
async function windowIsAway(): Promise<boolean> {
  if (document.visibilityState !== 'hidden' || !isTauri()) return false;
  const main = getCurrentWindow();
  const [visible, minimized] = await Promise.all([main.isVisible(), main.isMinimized()]);
  return !visible || minimized;
}

async function comeForward(): Promise<void> {
  const main = getCurrentWindow();
  await main.show();
  await main.unminimize();
  await main.setFocus();
}

export function ShareHostRoot(props: ShareHostRootProps) {
  const { projects, language, hostName, onHostNameChange, store = shareStore } = props;
  const s = useShareStrings(language);
  const { tabs, dialogFor, endFor, chatFor } = useShareUi();
  const latest = useRef({ ...props, s });
  latest.current = { ...props, s };

  useEffect(() => {
    const flagsOf = (cliType: string) => latest.current.agentFlags?.(cliType) ?? [];
    setShareTabs(projects.flatMap((p) => p.terminals.map(({ id, name, cliType = 'shell', startupMode, autoAccept }) => (
      { id, name, cliType: cliType || 'shell', approvals: approvalsOf(startupMode, autoAccept, flagsOf(cliType)) }
    ))));
  }, [projects]);

  useEffect(() => { if (chatFor) latest.current.onOpenChat?.(chatFor.terminalId); }, [chatFor]);
  // Fixed words and the name of the tab: a guest must not choose what a notice of this app says.
  useEffect(() => chatStoreFor(store).onNews(({ shareId }) => {
    const share = store.getSnapshot().shares.find((one) => one.shareId === shareId);
    if (!share) return;
    const { toast, notify, s: texts } = latest.current;
    toast({ id: `share-chat:${shareId}`, terminalId: share.terminalId, title: texts.chatNews, text: share.tabName });
    windowIsAway().then((away) => { if (away) notify(texts.chatNews, share.tabName); }).catch(() => {});
  }), [store]);

  // The window never comes forward for a guest. Whether the system says anything is up to the settings.
  useGuestCalls(store, s, ({ shareId, terminalId, title, tabName }) => {
    props.toast({ id: `share-nudge:${shareId}`, terminalId, title, text: tabName });
    if (!isUserLooking(true)) props.notify(title, tabName);
  });

  const shownName = hostName.trim() || s.hostFallback;
  useSharePublisher({ hostName: shownName, store });
  useEffect(() => {
    store.api.setHostName({ name: shownName }).catch(() => { if (isTauri()) console.error('[Share] share_set_host_name failed'); });
  }, [store, shownName]);

  useEffect(() => {
    const tabOf = (terminalId: string) => store.shareForTerminal(terminalId)?.tabName ?? '';
    const onNotice = (notice: ShareNotice) => {
      const { toast, s: texts } = latest.current;
      if (notice.kind === 'tunnelLost') {
        const lost = store.getSnapshot().shares.find((share) => share.state === 'lost');
        toast({ id: 'share-tunnel-lost', terminalId: lost?.terminalId ?? '', title: texts.stateLost, text: texts.lostText });
        return;
      }
      if (notice.kind === 'paused') {
        const { terminalId, tabName } = notice.tab;
        toast({
          id: `share-quit:${terminalId}`,
          terminalId,
          title: fill(texts.quitTitle, { tab: tabName }),
          text: pauseNewsText(notice.reason, texts),
        });
        return;
      }
      if (notice.kind === 'disconnected' && NO_NEWS.includes(notice.reason)) return;
      const { inviteId, participantId, terminalId } = notice.guest;
      toast({ id: `share-guest:${participantId ?? inviteId}`, terminalId, title: noticeText(notice, texts), text: tabOf(terminalId) });
    };
    return store.subscribeNotices(onNotice);
  }, [store]);

  // The host did everything else that takes requests back.
  useEffect(() => {
    const listening = store.api.onWithdrawn(({ shareId, why }) => {
      const share = why === 'changed' && store.getSnapshot().shares.find((one) => one.shareId === shareId);
      if (!share) return;
      const { toast, s: texts } = latest.current;
      toast({
        id: `share-requests-off:${shareId}`,
        terminalId: share.terminalId,
        title: fill(texts.requestsOffTitle, { tab: share.tabName }),
        text: texts.requestsOffChanged,
      });
    }).catch(() => {
      if (isTauri()) console.error('[Share] cannot listen for withdrawn requests');
      return () => {};
    });
    return () => { void listening.then((stop) => stop()); };
  }, [store]);

  // The switch stays on, so nothing else shows that the server took "everyone" back. The host cannot
  // do that with the switch: who may ask is only chosen when it goes on.
  useEffect(() => {
    const openToAll = () => new Set(store.getSnapshot().shares
      .filter((share) => share.allowRequests && share.requestsFrom === 'all').map((share) => share.shareId));
    let before = openToAll();
    return store.subscribe(() => {
      const now = openToAll();
      const narrowed = store.getSnapshot().shares.filter(({ shareId, allowRequests }) => allowRequests && before.has(shareId) && !now.has(shareId));
      before = now;
      const { toast, s: texts } = latest.current;
      for (const { shareId, terminalId, tabName } of narrowed) {
        toast({
          id: `share-requests-narrowed:${shareId}`,
          terminalId,
          title: fill(texts.requestsNarrowedTitle, { tab: tabName }),
          text: texts.requestsNarrowed,
        });
      }
    });
  }, [store]);

  useEffect(() => startAgentQuitPause(store), [store]);

  const canType = !!props.typing;
  useEffect(() => (canType
    ? startCollabQueue(store, () => ({ ...latest.current.typing!, guestWord: latest.current.s.guestWord }))
    : undefined), [store, canType]);

  // Once for each time something is shared: closing the window on macOS only hides it.
  const anyLive = useAnyLiveShare(store);
  useEffect(() => {
    if (!anyLive) return;
    let told = false;
    const onHidden = () => {
      void windowIsAway().then((away) => {
        if (!away || told || !store.anyLive()) return;
        told = true;
        const live = store.getSnapshot().shares.filter((share) => share.state === 'live');
        const { notify, s: texts } = latest.current;
        notify(texts.hiddenTitle, fill(texts.hiddenText, { tabs: live.map((share) => share.tabName).join(', ') }));
      }).catch(() => {});
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => document.removeEventListener('visibilitychange', onHidden);
  }, [store, anyLive]);

  useEffect(() => {
    if (!isTauri()) return;
    const listening = listen<ShareAsk>(SHARE_ASK_EVENT, ({ payload }) => {
      if (payload.what === 'end') askToEndShare(payload.terminalId);
      else openShareDialog(payload.terminalId);
      comeForward().catch(() => {});
    });
    const presence = listen<SharePresence>(SHARE_PRESENCE_EVENT, ({ payload }) => {
      noteAgentPresenceElsewhere(payload.terminalId, payload.presence);
    });
    return () => { for (const l of [listening, presence]) l.then((unlisten) => unlisten()).catch(() => {}); };
  }, []);

  const tab = dialogFor ? tabs.get(dialogFor) : undefined;
  const ending = useShareForTerminal(endFor ?? '', store);
  // A question about something that is gone must not come back with the next share of that tab.
  useEffect(() => { if (dialogFor && !tab) closeShareDialog(); }, [dialogFor, tab]);
  useEffect(() => { if (endFor && !ending) askToEndShare(null); }, [endFor, ending]);

  const end = (shareId: string, terminalId: string) => {
    askToEndShare(null);
    store.api.end({ shareId }).catch((error: unknown) => {
      latest.current.toast({ id: `share-end:${shareId}`, terminalId, title: s.end, text: errorText(shareError(error).code, s) });
    });
  };

  return (
    <>
      {tab && (
        <ShareDialog
          key={tab.id}
          terminalId={tab.id}
          tabName={tab.name}
          cliType={tab.cliType}
          language={language}
          hostName={hostName}
          onHostNameChange={onHostNameChange}
          onClose={closeShareDialog}
          installer={props.installer}
          store={store}
        />
      )}
      {ending && (
        <ShareConfirm
          title={s.endConfirm}
          message={s.endConfirmText}
          confirmLabel={s.end}
          cancelLabel={s.cancel}
          onCancel={() => askToEndShare(null)}
          onConfirm={() => end(ending.shareId, ending.terminalId)}
        />
      )}
    </>
  );
}
