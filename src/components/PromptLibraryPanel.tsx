import { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Trash2, Star } from 'lucide-react';
import { kvGet, kvSet } from '../hooks/useKV';
import { useTranslation } from '../i18n';
import { unreadOf, useShareChat } from '../share/host/chatStore';
import { shareStore, useShareForTerminal, type ShareStore } from '../share/host/shareStore';
import { shareChatOpened, useShareUi } from '../share/host/shareUi';
import {
  KV_KEY_PROMPT_PANEL_WIDTH,
  PROMPT_PANEL_DEFAULT_WIDTH,
  PROMPT_PANEL_MIN_WIDTH,
  parsePromptPanelWidth,
  promptPanelDragWidth,
} from '../promptPanelWidth';
import {
  KV_KEY_PROMPT_PANEL_TAB,
  PROMPT_PANEL_DEFAULT_TAB,
  parsePromptPanelTab,
  visiblePromptPanelTab,
  sessionPromptPanelTab,
  setSessionPromptPanelTab,
  type PromptPanelTab,
} from '../promptPanelTab';
import type { ApprovalRequest } from '../terminal/approvalRequests';
import { loadRequestHistory, requestHistoryOf, subscribeRequestHistory } from '../terminal/requestHistory';
import { ApprovalRequestList } from './ApprovalRequestList';
import { AutoApproveGlobalSwitch } from './AutoApproveControls';
import { RequestHistoryList, type RequestHistoryListProps } from './RequestHistoryList';

export interface PromptEntry {
  id: string;
  text: string;
  favorite: boolean;
  useCount: number;
  createdAt: string;
  updatedAt: string;
  projectPath?: string;
}

interface PromptLibraryPanelProps {
  isOpen: boolean;
  onClose: () => void;
  onSend: (text: string) => void;
  projectPath?: string;
  /** The project's name: the label of the project tab (falls back to the folder name). */
  projectName?: string;
  /** The terminal in view (where onSend goes). Its request history is the History tab. */
  terminalId?: string;
  /** History rows are prompts for a running agent: why they cannot be sent now, null = they can. */
  historyBlock?: RequestHistoryListProps['block'];
  onSendHistory?: (text: string) => void;
  /** Tabs waiting for the user across all projects, oldest first (App.tsx approvalRequests). */
  approvalRequests?: ApprovalRequest[];
  /** Switch the main view to that tab; focus=true also moves keyboard focus into it. */
  onOpenApprovalRequest?: (item: ApprovalRequest, opts: { focus: boolean; commit: boolean }) => void;
  /**
   * Non-zero: the approval-requests shortcut was pressed (App.tsx prompts.open-approvals).
   * The panel shows that tab, moves focus into its list (the tab button when it is empty)
   * and calls onApprovalsFocusHandled so a later reopen does not repeat it. Never switches
   * the main view.
   */
  approvalsFocusRequest?: number;
  onApprovalsFocusHandled?: () => void;
  /** Shortcut label shown in the approvals tab's tooltip, e.g. "⌘+Shift+K". */
  approvalsShortcut?: string;
  /** The tab on screen, whenever it changes (the getting-started guide ticks on approvals). */
  onShownTabChange?: (tab: PromptPanelTab) => void;
}

/** Only for a shared terminal, so it is not loaded with the panel. */
const ChatPanel = lazy(() => import('../share/host/ChatPanel').then(m => ({ default: m.ChatPanel })));
const EMPTY_APPROVALS: ApprovalRequest[] = [];

const KV_KEY = 'octo-prompt-library';
function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export async function savePromptToLibrary(text: string, projectPath?: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 3) return;
  try {
    const raw = await kvGet(KV_KEY);
    let entries: PromptEntry[] = raw ? JSON.parse(raw) : [];
    const existing = entries.find(e => e.text === trimmed);
    if (existing) {
      existing.useCount += 1;
      existing.updatedAt = new Date().toISOString();
    } else {
      entries.unshift({
        id: generateId(), text: trimmed, favorite: false, useCount: 1,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), projectPath,
      });
    }
    if (entries.length > 100) {
      const favs = entries.filter(e => e.favorite);
      const rest = entries.filter(e => !e.favorite).slice(0, 100);
      entries = [...favs, ...rest];
    }
    await kvSet(KV_KEY, JSON.stringify(entries));
    window.dispatchEvent(new Event('prompt-library-updated'));
  } catch (e) {
    console.error('[PromptLibrary] save failed:', e);
  }
}

function getPathLabel(path?: string): string {
  if (!path) return '(unknown)';
  const normalized = path.trim().replace(/[\\/]+$/g, '');
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || normalized || path;
}

export function PromptLibraryPanel({
  isOpen, onClose, onSend, projectPath, projectName, terminalId, historyBlock = 'not-running', onSendHistory, approvalRequests = EMPTY_APPROVALS, onOpenApprovalRequest,
  approvalsFocusRequest = 0, onApprovalsFocusHandled, approvalsShortcut, onShownTabChange, shares = shareStore, autoApprovals,
}: PromptLibraryPanelProps & { /** Below the approval requests: what was approved automatically. */ autoApprovals?: React.ReactNode; /** For tests: where the chat of shared tabs comes from. */ shares?: ShareStore }) {
  const { t, locale } = useTranslation();
  const [entries, setEntries] = useState<PromptEntry[]>([]);
  const [filterFav, setFilterFav] = useState(false);
  // The user's last tab (promptPanelTab.ts), restored from KV when the panel mounts.
  // Requests arriving never switch the tab; only the user (click or shortcut) does.
  const [savedScope, setSavedScope] = useState<PromptPanelTab>(() => sessionPromptPanelTab() ?? PROMPT_PANEL_DEFAULT_TAB);
  // The store hands out the same array until this terminal's history changes.
  const history = useSyncExternalStore(subscribeRequestHistory, () => requestHistoryOf(terminalId));
  const hasHistory = history.length > 0;
  // The Chat tab is there while the terminal in view is shared.
  const share = useShareForTerminal(terminalId ?? '', shares);
  const chatUnread = unreadOf(useShareChat(shares, share?.shareId ?? ''));
  const filterScope = visiblePromptPanelTab(savedScope, !!onOpenApprovalRequest, hasHistory, !!share);
  // Set once the user picks a tab, so a slow KV read cannot undo their choice.
  const tabTouchedRef = useRef(false);
  // The Chat button under the terminal was pressed: show that tab, with the focus in its field.
  const { chatFor } = useShareUi();
  const wantsChat = !!share && chatFor?.terminalId === terminalId;
  const [chatFocus, setChatFocus] = useState(0);
  useEffect(() => {
    if (!wantsChat) return;
    shareChatOpened();
    tabTouchedRef.current = true;
    setSessionPromptPanelTab('chat');
    setSavedScope('chat');
    setChatFocus(n => n + 1);
  }, [wantsChat]);
  // The shortcut asked for focus in the approvals list: done after the list renders.
  const focusApprovalsPendingRef = useRef(false);
  const approvalsTabRef = useRef<HTMLButtonElement>(null);
  const showApprovals = filterScope === 'approvals';
  const showHistory = filterScope === 'history';
  const showChat = filterScope === 'chat';
  const showLibrary = !showApprovals && !showHistory && !showChat;
  const [width, setWidth] = useState(PROMPT_PANEL_DEFAULT_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  const [handleHover, setHandleHover] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Set once the user resizes, so a slow KV read cannot undo their drag.
  const widthTouchedRef = useRef(false);
  const stopDragRef = useRef<(() => void) | null>(null);

  const border = 'rgba(255,255,255,0.12)';

  useEffect(() => {
    let cancelled = false;
    kvGet(KV_KEY_PROMPT_PANEL_WIDTH)
      .then(raw => { if (!cancelled && !widthTouchedRef.current) setWidth(parsePromptPanelWidth(raw)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    kvGet(KV_KEY_PROMPT_PANEL_TAB)
      .then(raw => {
        if (cancelled || tabTouchedRef.current) return;
        const tab = parsePromptPanelTab(raw);
        setSessionPromptPanelTab(tab);
        setSavedScope(tab);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => { if (isOpen && terminalId) loadRequestHistory(terminalId); }, [isOpen, terminalId]);

  const selectTab = useCallback((tab: PromptPanelTab) => {
    tabTouchedRef.current = true;
    setSessionPromptPanelTab(tab);
    setSavedScope(tab);
    kvSet(KV_KEY_PROMPT_PANEL_TAB, tab).catch(e => {
      console.error('[PromptLibrary] tab save failed:', e);
    });
  }, []);

  // Approval-requests shortcut: show that tab (it counts as the user's pick) and ask for focus.
  useEffect(() => {
    if (!approvalsFocusRequest || !onOpenApprovalRequest) return;
    selectTab('approvals');
    focusApprovalsPendingRef.current = true;
    onApprovalsFocusHandled?.();
  }, [approvalsFocusRequest, onOpenApprovalRequest, onApprovalsFocusHandled, selectTab]);

  // Runs after every render, after the effect above: once the list is on screen, focus its
  // selected option (the roving Tab stop) or, with nothing waiting, the tab button. Focusing
  // an option does not open it, so the main view stays where it is.
  useEffect(() => {
    if (!focusApprovalsPendingRef.current || !showApprovals) return;
    focusApprovalsPendingRef.current = false;
    const option = panelRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]');
    (option ?? approvalsTabRef.current)?.focus({ preventScroll: true });
  });

  useEffect(() => { onShownTabChange?.(filterScope); }, [filterScope, onShownTabChange]);

  // Closing the panel mid-drag must not leave listeners or the body styles behind.
  useEffect(() => () => stopDragRef.current?.(), []);

  const saveWidth = useCallback((next: number) => {
    kvSet(KV_KEY_PROMPT_PANEL_WIDTH, String(next)).catch(e => {
      console.error('[PromptLibrary] width save failed:', e);
    });
  }, []);

  // Same scheme as the project panel's handle (App.tsx handleProjectPanelResizeStart):
  // a full-window overlay takes the mouse while dragging so terminals/iframes
  // underneath never see it, and terminals re-fit through XTerminal's own
  // ResizeObserver. A double-click arrives as the second mousedown (e.detail >= 2)
  // because the overlay swallows the mouseup that dblclick would need.
  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    widthTouchedRef.current = true;
    if (e.detail >= 2) {
      setWidth(PROMPT_PANEL_DEFAULT_WIDTH);
      saveWidth(PROMPT_PANEL_DEFAULT_WIDTH);
      return;
    }
    const startX = e.clientX;
    // When CSS (max-width: 60vw) draws the panel narrower than the stored width,
    // start from the drawn width so the edge follows the pointer at once.
    const measured = panelRef.current?.getBoundingClientRect().width;
    const startWidth = measured && measured > 0 ? measured : width;
    let moved = false;
    let last = width;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!moved) {
        moved = true;
        setIsResizing(true);
      }
      last = promptPanelDragWidth(startWidth, startX, moveEvent.clientX, window.innerWidth);
      setWidth(last);
    };

    const stop = () => {
      stopDragRef.current = null;
      setIsResizing(false);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    function handleMouseUp() {
      stop();
      if (moved) saveWidth(last);
    }

    stopDragRef.current = stop;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  }, [width, saveWidth]);

  const loadEntries = useCallback(async () => {
    try {
      const raw = await kvGet(KV_KEY);
      setEntries(raw ? JSON.parse(raw) : []);
    } catch { setEntries([]); }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void loadEntries();
  }, [isOpen, loadEntries]);

  useEffect(() => {
    if (!isOpen) return;
    const handler = () => loadEntries();
    window.addEventListener('prompt-library-updated', handler);
    return () => window.removeEventListener('prompt-library-updated', handler);
  }, [isOpen, loadEntries]);

  const persist = useCallback(async (next: PromptEntry[]) => {
    setEntries(next);
    await kvSet(KV_KEY, JSON.stringify(next));
  }, []);

  const handleDelete = useCallback(async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    await persist(entries.filter(en => en.id !== id));
  }, [entries, persist]);

  const handleToggleFav = useCallback(async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    await persist(entries.map(en => en.id === id ? { ...en, favorite: !en.favorite } : en));
  }, [entries, persist]);

  const handleSend = useCallback(async (entry: PromptEntry) => {
    const next = entries.map(e => e.id === entry.id ? { ...e, useCount: e.useCount + 1, updatedAt: new Date().toISOString() } : e);
    await persist(next);
    onSend(entry.text);
  }, [entries, persist, onSend]);

  const filtered = useMemo(() => {
    let list = entries;
    if (filterScope === 'project' && projectPath) list = list.filter(e => e.projectPath === projectPath);
    if (filterFav) list = list.filter(e => e.favorite);
    const sorted = [...list];
    sorted.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    sorted.sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0));
    return sorted.slice(0, 100);
  }, [entries, filterFav, filterScope, projectPath]);

  if (!isOpen) return null;

  return (
    <div ref={panelRef} data-kbd-region="prompts" style={{
      position: 'relative',
      width, minWidth: PROMPT_PANEL_MIN_WIDTH, maxWidth: '60vw', height: '100%',
      background: '#000', color: '#fff',
      borderLeft: `1px solid ${border}`,
      display: 'flex', flexDirection: 'column', flexShrink: 0,
    }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={locale === 'ko' ? '프롬프트 패널 너비 조절 (더블클릭: 기본값)' : 'Resize prompt panel (double-click: reset)'}
        title={locale === 'ko' ? '드래그해서 너비 조절, 더블클릭하면 기본값' : 'Drag to resize, double-click to reset'}
        onMouseDown={handleResizeStart}
        onMouseEnter={() => setHandleHover(true)}
        onMouseLeave={() => setHandleHover(false)}
        style={{
          // Inline position wins over App.css's global [title] { position: relative }.
          position: 'absolute', top: 0, bottom: 0, left: -3, width: 6, zIndex: 20,
          cursor: 'col-resize',
          background: handleHover || isResizing ? 'color-mix(in srgb, var(--accent-color) 70%, transparent)' : 'transparent',
          transition: 'background 0.05s',
        }}
      />
      {isResizing && createPortal(
        <div
          className="prompt-panel-resize-overlay"
          aria-hidden="true"
          style={{ position: 'fixed', inset: 0, zIndex: 9998, cursor: 'col-resize', background: 'transparent' }}
        />,
        document.body,
      )}
      <div style={{ padding: '6px 8px', display: 'flex', alignItems: 'center', gap: 4, borderBottom: `1px solid ${border}`, flexShrink: 0 }}>
        <button
          data-hint="nav"
          onClick={onClose}
          title={t('common.close')}
          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px 4px', color: '#fff', display: 'flex', flexShrink: 0, fontSize: 20, fontWeight: 700, lineHeight: 1 }}
        >
          ›
        </button>
        {(projectPath || hasHistory || share || onOpenApprovalRequest) && (
          // Narrow panel: the tabs scroll sideways instead of being cut off; the bar itself is not drawn.
          <div style={{ display: 'flex', gap: 2, marginLeft: 4, minWidth: 0, overflowX: 'auto', scrollbarWidth: 'none' }}>
            {([...(projectPath ? ['project', 'all'] as const : []), ...(hasHistory ? ['history'] as const : []), ...(share ? ['chat'] as const : []), ...(onOpenApprovalRequest ? ['approvals'] as const : [])]).map(scope => {
              const active = filterScope === scope;
              const count = scope === 'approvals' ? approvalRequests.length : scope === 'chat' ? chatUnread : 0;
              return (
                <button
                  key={scope}
                  data-prompt-tab={scope}
                  ref={scope === 'approvals' ? approvalsTabRef : undefined}
                  aria-pressed={active}
                  title={scope === 'approvals' ? (approvalsShortcut ? `${t('promptLib.approvals.tab')} (${approvalsShortcut})` : undefined)
                    // The label is the same for every project, so the name of this one is in the tip.
                    : scope === 'project' ? `${projectName?.trim() || getPathLabel(projectPath)}\n${t('promptLib.tabTip.project')}`
                    : scope === 'chat' ? t('share.host.chatTip')
                    : t(`promptLib.tabTip.${scope}`)}
                  onClick={event => {
                    // A tab that was half out of sight comes in whole (jsdom has no scrollIntoView).
                    event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
                    selectTab(scope);
                  }}
                  style={{
                    flexShrink: 0,
                    background: active ? 'rgba(255,255,255,0.15)' : 'none',
                    border: 'none', cursor: 'pointer', padding: '2px 6px', borderRadius: 'var(--brutal-radius)',
                    color: active ? '#fff' : 'rgba(255,255,255,0.4)',
                    fontSize: 10, fontWeight: active ? 600 : 400, whiteSpace: 'nowrap',
                  }}
                >
                  {scope === 'project' ? t('promptLib.project.tab') : scope === 'all' ? t('settings.common.all') : scope === 'history' ? t('promptLib.history.tab') : scope === 'chat' ? t('share.host.chat') : t('promptLib.approvals.tab')}
                  {count > 0 && (
                    <span style={{ marginLeft: 4, padding: '0 4px', borderRadius: 6, background: '#f59e0b', color: '#000', fontWeight: 700 }}>{count}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        <span style={{ flex: 1 }} />
        {showLibrary && (
          <button
            onClick={() => setFilterFav(v => !v)}
            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: filterFav ? '#eab308' : '#fff', opacity: filterFav ? 1 : 0.35, display: 'flex', flexShrink: 0 }}
            title={t('promptLib.favoritesOnly')}
          >
            <Star size={12} fill={filterFav ? '#eab308' : 'none'} />
          </button>
        )}
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '3px 5px' }}>
        {showApprovals && <AutoApproveGlobalSwitch />}
        {showApprovals && onOpenApprovalRequest && (
          <ApprovalRequestList
            items={approvalRequests}
            onOpen={onOpenApprovalRequest}
            onEmptiedWithFocus={() => approvalsTabRef.current?.focus({ preventScroll: true })}
            label={t('promptLib.approvals.tab')}
            emptyText={t('promptLib.approvals.empty')}
            kindLabel={kind => t(`promptLib.approvals.kind.${kind}` as const)}
          />
        )}
        {showApprovals && autoApprovals}
        {showHistory && (
          <RequestHistoryList items={history} onSend={text => onSendHistory?.(text)} block={historyBlock} meLabel={t('promptLib.history.me')} />
        )}
        {showChat && share && (
          <Suspense fallback={null}>
            <ChatPanel key={share.shareId} share={share} store={shares} language={locale} focus={chatFocus} />
          </Suspense>
        )}
        {showLibrary && filtered.map(entry => (
          <div
            key={entry.id}
            style={{
              padding: '5px 6px', borderRadius: 'var(--brutal-radius)',
              background: entry.favorite ? 'rgba(234,179,8,0.08)' : 'rgba(255,255,255,0.03)',
              cursor: 'pointer', transition: 'background 0.04s',
              borderBottom: '1px solid rgba(255,255,255,0.07)',
            }}
            onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.1)'; }}
            onMouseLeave={e => { e.currentTarget.style.background = entry.favorite ? 'rgba(234,179,8,0.08)' : 'rgba(255,255,255,0.03)'; }}
            onClick={() => handleSend(entry)}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                {filterScope === 'all' && entry.projectPath && entry.projectPath !== projectPath && (
                  <div style={{
                    fontSize: 9, color: 'rgba(255,255,255,0.35)', marginBottom: 2,
                    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  }}>
                    {entry.projectPath === projectPath && projectName?.trim() ? projectName.trim() : getPathLabel(entry.projectPath)}
                  </div>
                )}
                <div style={{
                  fontSize: 11, lineHeight: '1.4', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                  display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                }}>
                  {entry.favorite && <Star size={9} fill="#eab308" color="#eab308" style={{ verticalAlign: 'middle', marginRight: 2 }} />}
                  {entry.text}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 4, flexShrink: 0, alignItems: 'center', marginLeft: 6 }} onClick={e => e.stopPropagation()}>
                <button onClick={(e) => handleToggleFav(entry.id, e)} title={t('promptLib.favorite')} style={{ background: entry.favorite ? '#f0c040' : '#aaa', border: 'none', cursor: 'pointer', padding: '3px 4px', borderRadius: 'var(--brutal-radius)', color: '#fff', display: 'flex', alignItems: 'center' }}>
                  <Star size={11} fill={entry.favorite ? '#fff' : 'none'} />
                </button>
                <button onClick={(e) => handleDelete(entry.id, e)} title={t('common.delete')} style={{ background: '#ff6b6b', border: 'none', cursor: 'pointer', padding: '3px 4px', borderRadius: 'var(--brutal-radius)', color: '#fff', display: 'flex', alignItems: 'center' }}>
                  <Trash2 size={11} />
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
