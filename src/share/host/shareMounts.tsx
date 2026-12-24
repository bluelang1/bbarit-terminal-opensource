// The small pieces that App.tsx and the popped-out terminal window put into their own layout.
import { useEffect, type CSSProperties } from 'react';
import { emitTo } from '@tauri-apps/api/event';
import { Radio, Users } from 'lucide-react';
import { AGENT_STATUS_EVENT, type AgentStatusEventDetail } from '../../terminal/agentAlert';
import { agentPresenceHere, subscribeAgentPresence, type AgentPresence } from '../../terminal/agentPresence';
import { useTranslation } from '../../i18n';
import { CollabBar } from './CollabBar';
import { guestStatus } from './sharePublisher';
import { shareStore, useShareForTerminal, useShareHostView, type ShareStore } from './shareStore';
import {
  askToEndShare, isShareable, openShareDialog, SHARE_ASK_EVENT, SHARE_PRESENCE_EVENT, useShareTab, type ShareAsk,
  type SharePresence,
} from './shareUi';
import { fill, useShareStrings } from './strings';
import { startAgentQuitPause } from './tabLifecycle';

/**
 * The bar as a row of the terminal's column, below XTerminal. The terminal's wrapper gets that much
 * shorter, which its own ResizeObserver sees once; nothing in the terminal has to know the height.
 */
export function SharedTerminalBar({ terminalId, store }: { terminalId: string; store?: ShareStore }) {
  const { locale } = useTranslation();
  const tab = useShareTab(terminalId);
  if (!tab) return null;
  return (
    <CollabBar terminalId={terminalId} tabName={tab.name} cliType={tab.cliType} language={locale} onManage={openShareDialog} store={store} />
  );
}

/** Items of the tab's context menu; nothing for a plain shell. Looks like its neighbours there. */
export function ShareTabMenuItems({ terminalId, language, onDone, store = shareStore }: {
  terminalId: string;
  language: string;
  /** Close the menu. */
  onDone(): void;
  store?: ShareStore;
}) {
  const s = useShareStrings(language);
  const tab = useShareTab(terminalId);
  const share = useShareForTerminal(terminalId, store);
  if (!tab || (!share && !isShareable(tab.cliType))) return null;
  const item = (action: string, label: string, run: (id: string) => void, color = 'var(--text-primary, #ccc)') => (
    <div
      data-terminal-menu-action={action}
      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', cursor: 'pointer', fontSize: 12, color }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg-hover, #2a2a2a)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
      onClick={() => { onDone(); run(terminalId); }}
    >
      <Users size={12} />
      <span>{label}</span>
    </div>
  );
  if (!share) return item('share', s.menuShare, openShareDialog);
  return (
    <>
      {item('share-manage', s.menuManage, openShareDialog)}
      {item('share-end', s.end, askToEndShare, '#ef4444')}
    </>
  );
}

const statusItemStyle: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0, height: 18, padding: '0 6px',
  border: 'none', background: 'transparent', color: 'var(--ui-success, #3fb950)', font: 'inherit', cursor: 'pointer',
};

/** In the status bar while somebody can watch a tab, also when that tab is not in view. */
export function ShareStatusItem({ language, store = shareStore }: { language: string; store?: ShareStore }) {
  const s = useShareStrings(language);
  const live = useShareHostView(store).shares.filter((share) => share.state === 'live');
  if (live.length === 0) return null;
  const label = fill(s.statusItem, { tabs: live.length, guests: live.reduce((sum, share) => sum + share.guests, 0) });
  return (
    <button
      type="button"
      data-share-status
      style={statusItemStyle}
      title={[label, ...live.map((share) => share.tabName)].join('\n')}
      onClick={() => openShareDialog(live[0].terminalId)}
    >
      <Radio size={11} aria-hidden="true" />
      {label}
    </button>
  );
}

const askMainWindow = (ask: ShareAsk) => {
  emitTo('main', SHARE_ASK_EVENT, ask).catch(() => { console.error('[Share] the main window did not answer'); });
};

/**
 * The bar in the window of a popped-out terminal. Status reports only reach the window that shows
 * the terminal, so this also does what ShareHostRoot does for the tabs of the main window.
 */
export function PoppedOutShareBar({ terminalId, tabName, cliType, store = shareStore }: {
  terminalId: string;
  tabName: string;
  cliType: string;
  store?: ShareStore;
}) {
  const { locale } = useTranslation();
  useEffect(() => startAgentQuitPause(store), [store]);
  useEffect(() => {
    let told: AgentPresence | undefined;
    const tell = () => {
      const presence = agentPresenceHere(terminalId);
      if (!presence || presence === told) return;
      told = presence;
      emitTo('main', SHARE_PRESENCE_EVENT, { terminalId, presence } satisfies SharePresence).catch(() => { told = undefined; });
    };
    tell();
    return subscribeAgentPresence(tell);
  }, [terminalId]);
  useEffect(() => {
    const onStatus = (e: Event) => {
      const d = (e as CustomEvent<AgentStatusEventDetail | undefined>).detail;
      if (d?.terminalId !== terminalId || store.shareForTerminal(terminalId)?.state !== 'live') return;
      store.api.publish({ terminalId, status: guestStatus(d) }).catch(() => { /* the next report says it again */ });
    };
    window.addEventListener(AGENT_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(AGENT_STATUS_EVENT, onStatus);
  }, [store, terminalId]);
  return (
    <CollabBar
      terminalId={terminalId}
      tabName={tabName}
      cliType={cliType}
      language={locale}
      store={store}
      onManage={() => askMainWindow({ terminalId, what: 'manage' })}
      onEnd={() => askMainWindow({ terminalId, what: 'end' })}
    />
  );
}
