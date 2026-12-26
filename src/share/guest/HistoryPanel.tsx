// The requests: beside the terminal, or in a sheet over it on a phone. With the chat (ChatPanel.tsx)
// in a second tab once the host's app has one.

import {
  memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref,
} from 'react';
import type { HistoryItem } from '../protocol';
import { copyText } from './browser';
import { arrangeHistory, historyTime, markWords } from './historyList';
import type { GuestLayout } from './layout';
import { PersonName } from './Names';
import { reasonOf } from './RequestBox';
import { EmptyBubble } from './Stamp';
import type { GuestStrings } from './strings';

/** Lines of a request that is not opened: `-webkit-line-clamp` in guest.css. */
const SHORT_LINES = 3;
/** How long "copied" and the mark of a new request stay (ms). */
const COPIED_FOR = 1_800;
const NEW_FOR = 1_500;

interface HistoryRowProps {
  item: HistoryItem;
  strings: GuestStrings;
  query: string;
  isNew: boolean;
  mine: boolean;
  /** Puts the text into the request box. Not set while the host does not allow requests. */
  onUse?(text: string): void;
  /** Changes when the text may take more or fewer lines. */
  size: string;
}

const HistoryRow = memo(function HistoryRow({ item, strings, query, isNew, mine, onUse, size }: HistoryRowProps) {
  const textRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null);

  useLayoutEffect(() => {
    const el = textRef.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1 || item.text.split('\n').length > SHORT_LINES);
  }, [item.text, open, size]);
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(null), copy === 'failed' ? COPIED_FOR * 3 : COPIED_FOR);
    return () => clearTimeout(timer);
  }, [copy]);

  const onCopy = async () => {
    const done = await copyText(item.text);
    setCopy(done ? 'copied' : 'failed');
    if (done || !textRef.current) return;
    setOpen(true);
    window.getSelection()?.selectAllChildren(textRef.current);
  };
  /** Anywhere on it, but not at the end of selecting some of the text. */
  const onClick = (event: MouseEvent) => {
    if ((event.target as Element).closest('button') || window.getSelection()?.toString()) return;
    if (onUse) onUse(item.text);
    else if (long) setOpen(!open);
  };

  const { status } = item;
  return (
    <li
      className="share-request" data-long={long || undefined} data-use={onUse ? true : undefined} data-open={open || undefined}
      data-new={isNew || undefined} onClick={onClick}
    >
      <div className="share-request-head">
        <span className="share-request-sender">
          {item.automatic ? strings.automatic : <PersonName name={item.name} host={item.host} common={item.common} you={mine} strings={strings} />}
        </span>
        <time title={new Date(item.at).toLocaleString()}>{historyTime(item.at)}</time>
        {status && <span className="share-state" data-state={status}>{strings.requestState[status]}</span>}
        {item.truncated && <span className="share-request-cut" title={strings.truncatedHint}>{strings.truncated}</span>}
        <button type="button" className="share-copy" data-copy={copy ?? undefined} onClick={onCopy}>
          <span aria-live="polite">{copy === 'copied' ? strings.copied : strings.copy}</span>
        </button>
      </div>
      <div className="share-request-text" ref={textRef}>
        {markWords(item.text, query).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))}
      </div>
      {status === 'refused' && <p className="share-request-note">{reasonOf({ state: status, reason: item.reason }, strings)}</p>}
      {open && item.truncated && <p className="share-request-note">{strings.truncatedHint}</p>}
      {long && (
        <button type="button" className="share-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? strings.showLess : strings.showMore}
        </button>
      )}
      {onUse && <button type="button" className="share-more share-use" onClick={() => onUse(item.text)}>{strings.useAgain}</button>}
      {copy === 'failed' && <p className="share-request-note" role="alert">{strings.copyFailed}</p>}
    </li>
  );
});

/** Requests that came while the page was open, for a moment. */
function useNewItems(items: HistoryItem[]): ReadonlySet<string> {
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    const before = seen.current;
    // The first list is what was there already; an empty one comes before it, and after a refusal.
    if (items.length === 0) return;
    seen.current = new Set(items.map(item => item.id));
    if (!before) return;
    const added = items.filter(item => !before.has(item.id));
    if (added.length === 0) return;
    setFresh(new Set(added.map(item => item.id)));
  }, [items]);
  // Not with `items`: a list without anything new must not keep the marks.
  useEffect(() => {
    if (fresh.size === 0) return;
    const timer = setTimeout(() => setFresh(new Set()), NEW_FOR);
    return () => clearTimeout(timer);
  }, [fresh]);
  return fresh;
}

export type PanelTab = 'history' | 'chat';

export interface HistoryPanelProps {
  id: string;
  panelRef: Ref<HTMLElement>;
  hidden: boolean;
  items: HistoryItem[];
  /** Participant id of this guest. */
  you: string | null;
  /** Must stay the same function while it means the same. */
  onUse?(text: string): void;
  strings: GuestStrings;
  layout: GuestLayout;
  width: number;
  oldestFirst: boolean;
  onOldestFirst(next: boolean): void;
  onClose(): void;
  /** Shown above the list. */
  about?: ReactNode;
  tab: PanelTab;
  onTab(next: PanelTab): void;
  /** null = there is only the history, without tabs. */
  chat: ReactNode | null;
  unread: number;
  /** The tab of the chat, where the focus goes from its field. */
  chatTabRef: Ref<HTMLButtonElement>;
}

export function HistoryPanel({
  id, panelRef, hidden, items, you, onUse, strings, layout, width, oldestFirst, onOldestFirst, onClose, about,
  tab, onTab, chat, unread, chatTabRef,
}: HistoryPanelProps) {
  const [query, setQuery] = useState('');
  /** The sheet of a phone over the whole terminal instead of a part of it. */
  const [full, setFull] = useState(false);
  const shown = useMemo(() => arrangeHistory(items, query, oldestFirst, strings), [items, query, oldestFirst, strings]);
  const fresh = useNewItems(items);
  const size = `${layout} ${width} ${hidden} ${tab}`;
  const searching = query.trim() !== '';
  const ids = useId();
  const tabsRef = useRef<HTMLDivElement>(null);

  const tabProps = (name: PanelTab) => ({
    type: 'button', role: 'tab', id: `${ids}-${name}-tab`, 'aria-controls': `${ids}-${name}`, 'aria-selected': tab === name,
    tabIndex: tab === name ? 0 : -1, onClick: () => onTab(name),
  } as const);
  const paneProps = (name: PanelTab) => (chat === null ? {} : {
    role: 'tabpanel', id: `${ids}-${name}`, 'aria-labelledby': `${ids}-${name}-tab`,
  });
  const onTabKey = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = tab === 'chat' ? 'history' : 'chat';
    onTab(next);
    tabsRef.current?.querySelector<HTMLElement>(`[aria-controls$="-${next}"]`)?.focus();
  };

  return (
    <aside
      className="share-history" id={id} ref={panelRef} aria-label={chat === null ? strings.history : strings.panel} hidden={hidden}
      data-full={(layout === 'tall' && full) || undefined}
    >
      <div className="share-history-head">
        {chat === null ? <h2>{strings.history}</h2> : (
          <div className="share-tabs" role="tablist" aria-label={strings.panel} ref={tabsRef} onKeyDown={onTabKey}>
            <button {...tabProps('history')}>{strings.history}</button>
            <button {...tabProps('chat')} ref={chatTabRef}>
              {strings.chat}
              {unread > 0 && <> <span className="share-count" aria-label={strings.unread(unread)}>{unread}</span></>}
            </button>
          </div>
        )}
        {layout === 'tall' && (
          <button type="button" onClick={() => setFull(!full)}>{full ? strings.sheetHalf : strings.sheetFull}</button>
        )}
        <button type="button" className="share-close" aria-label={strings.close} title={strings.close} onClick={onClose}>×</button>
      </div>
      <div className="share-pane" {...paneProps('history')} hidden={chat !== null && tab !== 'history'}>
        {about}
        {items.length > 0 && (
          <div className="share-history-tools">
            <input
              type="search" value={query} placeholder={strings.search} aria-label={strings.search}
              autoComplete="off" autoCapitalize="off" spellCheck={false} enterKeyHint="search"
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key !== 'Escape') return;
                // Meant for the input method (229 in Safari): not for the field, nor for the sheet.
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  event.stopPropagation();
                  return;
                }
                // The first Escape empties the field, the next one closes the sheet.
                if (!query) return;
                event.stopPropagation();
                event.preventDefault();
                setQuery('');
              }}
            />
            <button type="button" className="share-order" title={strings.orderHint} onClick={() => onOldestFirst(!oldestFirst)}>
              <span aria-hidden="true">{oldestFirst ? '↑ ' : '↓ '}</span>{oldestFirst ? strings.oldestFirst : strings.newestFirst}
            </button>
          </div>
        )}
        {/* Always there, also empty: screen readers announce changed text only. */}
        <p className="share-found" aria-live="polite">
          {searching && items.length > 0 && (shown.length > 0 ? strings.found(shown.length, items.length) : strings.noMatch)}
        </p>
        {shown.length > 0 ? (
          <ol>
            {shown.map(item => (
              <HistoryRow
                key={item.id} item={item} strings={strings} query={query} isNew={fresh.has(item.id)} size={size}
                mine={you !== null && item.from === you} onUse={onUse}
              />
            ))}
          </ol>
        ) : (
          <div className="share-history-empty">
            <EmptyBubble />
            {items.length === 0 && <p>{strings.historyEmpty}</p>}
            <p>{items.length === 0 ? strings.historyEmptyHint : strings.noMatchHint}</p>
            {items.length > 0 && <button type="button" onClick={() => setQuery('')}>{strings.clearSearch}</button>}
          </div>
        )}
      </div>
      {chat !== null && <div className="share-pane" {...paneProps('chat')} hidden={tab !== 'chat'}>{chat}</div>}
    </aside>
  );
}
