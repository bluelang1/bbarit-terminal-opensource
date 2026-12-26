// Sharing in the main window, mounted once in App.tsx: the dialogs, what guests see besides the
// screen, the notices, and the rules that need to know the app's tabs and windows.
import { useEffect, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { noteAgentPresenceElsewhere } from '../../terminal/agentPresence';
import type { EndReason } from '../protocol';
import type { InstallHost } from './CloudflaredInstall';
import { startCollabQueue, type CollabTyping } from './collabQueueHost';
import { shareError, type ShareNotice } from './shareApi';
import { ShareConfirm } from './ShareConfirm';
import { ShareDialog } from './ShareDialog';
import { useSharePublisher } from './sharePublisher';
import { shareStore, useAnyLiveShare, useShareForTerminal, type ShareStore } from './shareStore';
import {
  askToEndShare, closeShareDialog, openShareDialog, setShareTabs, SHARE_ASK_EVENT, SHARE_PRESENCE_EVENT, useShareUi,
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
  projects: readonly { terminals: readonly { id: string; name: string; cliType?: string }[] }[];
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
  const { tabs, dialogFor, endFor } = useShareUi();
  const latest = useRef({ ...props, s });
  latest.current = { ...props, s };

  useEffect(() => {
    setShareTabs(projects.flatMap((p) => p.terminals.map((t) => ({ id: t.id, name: t.name, cliType: t.cliType || 'shell' }))));
  }, [projects]);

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
