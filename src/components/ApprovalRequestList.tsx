// "Approval requests" tab body of the prompt panel: tabs in every project whose agent waits
// for the user, oldest first (list built in terminal/approvalRequests.ts). No approve/deny
// here and nothing is ever typed into a terminal: picking an item only switches the main
// view to that tab. Listbox with a roving tabindex: the selected option is the one Tab stop.
// Each row starts with its order number (1, 2, 3 … in list order; hidden from screen readers).
//   click / ArrowUp / ArrowDown / Tab / Shift+Tab  select + switch, focus stays in the list
//   Enter                                          switch + focus that terminal
// Tab on the last option and Shift+Tab on the first leave the list as usual.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ApprovalRequest } from '../terminal/approvalRequests';
import { AutoApproveMark } from './AutoApproveControls';

export interface ApprovalRequestListProps {
  items: ApprovalRequest[];
  /** commit=false: arrow/Tab skimming (no history); click and Enter commit. */
  onOpen: (item: ApprovalRequest, opts: { focus: boolean; commit: boolean }) => void;
  kindLabel: (kind: ApprovalRequest['kind']) => string;
  emptyText: string;
  label: string;
  /** The list emptied while focus was in it: put focus somewhere sensible (the tab button). */
  onEmptiedWithFocus?: () => void;
}

const KIND_COLOR: Record<ApprovalRequest['kind'], string> = {
  permission: '#f59e0b',
  question: '#38bdf8',
  auth: '#a78bfa',
};

export function ApprovalRequestList({ items, onOpen, kindLabel, emptyText, label, onEmptiedWithFocus }: ApprovalRequestListProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Index of the selected option at the last commit: where the selection goes when it disappears.
  const lastIndexRef = useRef(0);
  // Focus was on an option. Removing the focused option fires no blur in most engines (and a
  // blur on a node already gone in others), so only a blur to a live element elsewhere clears it.
  const focusInListRef = useRef(false);

  const found = selectedId == null ? -1 : items.findIndex(i => i.terminalId === selectedId);
  const selectedIndex = items.length === 0 ? -1 : found >= 0 ? found : Math.min(lastIndexRef.current, items.length - 1);

  const optionEls = useRef(new Map<string, HTMLElement>());
  const optionEl = (terminalId: string) => optionEls.current.get(terminalId) ?? null;

  // The list changed under the selection (the user answered a request): keep a valid selection
  // at the same index and keep keyboard focus in the list. Never switches the main view.
  useLayoutEffect(() => {
    const active = document.activeElement;
    const focusLost = !active || active === document.body;
    if (selectedIndex < 0) {
      // The listbox is gone (last request answered). If focus was in it, hand it to the tab
      // button and forget it, so a later request never pulls focus back on its own.
      if (focusInListRef.current) {
        focusInListRef.current = false;
        if (focusLost) onEmptiedWithFocus?.();
      }
      return;
    }
    lastIndexRef.current = selectedIndex;
    const cur = items[selectedIndex];
    if (cur.terminalId === selectedId || selectedId == null) return;
    setSelectedId(cur.terminalId);
    if (focusInListRef.current && focusLost) optionEl(cur.terminalId)?.focus({ preventScroll: true });
  });

  const select = useCallback((index: number, open: boolean, commit: boolean) => {
    const item = items[index];
    if (!item) return;
    setSelectedId(item.terminalId);
    lastIndexRef.current = index;
    const el = optionEl(item.terminalId);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView?.({ block: 'nearest' });
    if (open) onOpen(item, { focus: false, commit });
  }, [items, onOpen]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing || selectedIndex < 0) return;
    let target = -1;
    switch (e.key) {
      case 'ArrowDown':
        target = Math.min(selectedIndex + 1, items.length - 1);
        break;
      case 'ArrowUp':
        target = Math.max(selectedIndex - 1, 0);
        break;
      case 'Tab':
        if (e.shiftKey ? selectedIndex === 0 : selectedIndex === items.length - 1) return; // leave the list
        target = selectedIndex + (e.shiftKey ? -1 : 1);
        break;
      case 'Enter':
        if (e.shiftKey) return;
        // preventDefault: this keypress must not reach the terminal that takes focus next.
        e.preventDefault();
        e.stopPropagation();
        // A held Enter: the repeats would land in the terminal and could confirm a prompt there.
        if (e.repeat) return;
        onOpen(items[selectedIndex], { focus: true, commit: true });
        return;
      default:
        return;
    }
    // Handled here: no page scroll, and no app/window key handler reacts to it.
    e.preventDefault();
    e.stopPropagation();
    if (target !== selectedIndex) select(target, true, false);
  }, [items, selectedIndex, select, onOpen]);

  // One width for every number column, sized by the largest number, so the text lines up.
  const numberWidth = `${String(items.length).length}ch`;

  if (items.length === 0) {
    return (
      <div style={{ padding: '10px 8px', fontSize: 11, color: 'rgba(255,255,255,0.4)' }}>{emptyText}</div>
    );
  }

  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={label}
      onKeyDown={handleKeyDown}
      onFocus={() => { focusInListRef.current = true; }}
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        if (next && listRef.current?.contains(next)) return;
        const from = e.target as HTMLElement;
        // Deferred: a blur fired by removing the focused option leaves `from` detached.
        window.setTimeout(() => { if (from.isConnected) focusInListRef.current = false; }, 0);
      }}
      style={{ display: 'flex', flexDirection: 'column', outline: 'none' }}
    >
      {items.map((item, index) => {
        const selected = index === selectedIndex;
        const title = [item.projectName, item.terminalName].filter(Boolean).join(' · ');
        return (
          <div
            key={item.terminalId}
            ref={(el) => {
              if (el) optionEls.current.set(item.terminalId, el);
              else optionEls.current.delete(item.terminalId);
            }}
            role="option"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            data-terminal-id={item.terminalId}
            className="approval-request-item"
            onClick={() => select(index, true, true)}
            style={{
              padding: '5px 6px', borderRadius: 'var(--brutal-radius)', cursor: 'pointer',
              background: selected ? 'rgba(255,255,255,0.13)' : 'rgba(255,255,255,0.03)',
              borderBottom: '1px solid rgba(255,255,255,0.07)',
              borderLeft: `2px solid ${selected ? KIND_COLOR[item.kind] : 'transparent'}`,
              outline: 'none',
              display: 'flex', alignItems: 'flex-start', gap: 6,
            }}
          >
            {/* Order number (request order). aria-hidden: the listbox already announces "n of m". */}
            <span
              aria-hidden="true"
              className="approval-request-number"
              style={{
                // A column of its own: full row height, filled, bold.
                flexShrink: 0, alignSelf: 'stretch', boxSizing: 'content-box',
                width: numberWidth, padding: '0 6px',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 12, fontWeight: 700, fontVariantNumeric: 'tabular-nums',
                color: selected ? '#000' : 'rgba(255,255,255,0.92)',
                background: selected ? KIND_COLOR[item.kind] : 'rgba(255,255,255,0.12)',
                borderRadius: 'var(--brutal-radius)',
              }}
            >
              {index + 1}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10, minWidth: 0, lineHeight: '15px' }}>
                <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'rgba(255,255,255,0.75)' }}>
                  {title}
                </span>
                <AutoApproveMark terminalId={item.terminalId} />
                <span style={{
                  flexShrink: 0, fontSize: 9, fontWeight: 700, padding: '0 4px', borderRadius: 3,
                  color: '#000', background: KIND_COLOR[item.kind],
                }}>
                  {kindLabel(item.kind)}
                </span>
              </div>
              {item.text && (
                <div style={{ fontSize: 11, lineHeight: '1.4', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {item.text}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
