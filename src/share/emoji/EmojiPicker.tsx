// The panel with the emoji, for the guest page and for the app. Picking one keeps it open. It takes
// the focus when it opens; giving it back is up to who opened it (EmojiButton.tsx does), because
// after a press somewhere else the focus belongs there.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { CATEGORIES, categoryOf, EMOJI, type EmojiCategory, type EmojiStrings } from './emojiData';
import { loadRecent, saveRecent, withRecent } from './recentEmoji';
import './emoji.css';

/** As in emoji.css. */
const COLUMNS = 8;

type Tab = 'recent' | EmojiCategory;

export interface EmojiPickerProps {
  onPick(emoji: string): void;
  /** `escape`: the focus was in here and has to go somewhere. `outside`: it is meant to be elsewhere, by
   *  that press or, without one, by the Tab key. */
  onClose(why: 'escape' | 'outside', press?: PointerEvent): void;
  strings: EmojiStrings;
  /** Where the last picked ones are kept in localStorage. Without it there are none. */
  recentKey?: string;
  /** The button that opened it: a press on that is not one outside. */
  anchorRef?: RefObject<HTMLElement | null>;
}

/** Where an arrow key leads to in a list of `count`, or null when the key is another one. */
function target(key: string, at: number, count: number): number | null {
  switch (key) {
    case 'ArrowLeft': return Math.max(0, at - 1);
    case 'ArrowRight': return Math.min(count - 1, at + 1);
    case 'ArrowUp': return at < COLUMNS ? at : at - COLUMNS;
    // The last row can be shorter than the one above it.
    case 'ArrowDown': return Math.floor(at / COLUMNS) === Math.floor((count - 1) / COLUMNS) ? at : Math.min(count - 1, at + COLUMNS);
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return null;
  }
}

const focusChild = (list: HTMLElement | null, at: number) => (list?.children[at] as HTMLElement | undefined)?.focus();

export function EmojiPicker({ onPick, onClose, strings, recentKey, anchorRef }: EmojiPickerProps) {
  const id = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [recent, setRecent] = useState(() => loadRecent(recentKey));
  // The list is that of the moment the tab was chosen: picking must not move them under the pointer.
  const [{ tab, items }, setView] = useState<{ tab: Tab; items: readonly string[] }>(() => (
    recent.length > 0 ? { tab: 'recent', items: recent } : { tab: 'smileys', items: EMOJI.smileys }));
  /** The one the Tab key leads to. */
  const [at, setAt] = useState(0);
  const tabs: readonly Tab[] = recent.length > 0 ? ['recent', ...CATEGORIES] : CATEGORIES;
  const label = (name: Tab) => (name === 'recent' ? strings.recent : strings.category[name]);

  useEffect(() => { focusChild(gridRef.current, 0); }, []);

  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });
  useEffect(() => {
    const onPress = (event: PointerEvent) => {
      const pressed = event.target as Node;
      if (!panelRef.current?.contains(pressed) && !anchorRef?.current?.contains(pressed)) onCloseRef.current('outside', event);
    };
    document.addEventListener('pointerdown', onPress, true);
    return () => document.removeEventListener('pointerdown', onPress, true);
  }, [anchorRef]);

  const choose = (name: Tab) => {
    setView({ tab: name, items: name === 'recent' ? recent : EMOJI[name] });
    setAt(0);
  };
  const pick = (emoji: string) => {
    if (recentKey) {
      const next = withRecent(recent, emoji);
      setRecent(next);
      saveRecent(recentKey, next);
    }
    onPick(emoji);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation(); // not for the sheet around it
    event.preventDefault();
    onClose('escape');
  };
  const onTabKey = (event: KeyboardEvent) => {
    const now = tabs.indexOf(tab);
    const next = { ArrowLeft: now - 1, ArrowRight: now + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const to = (next + tabs.length) % tabs.length;
    choose(tabs[to]);
    focusChild(tabsRef.current, to);
  };
  const onGridKey = (event: KeyboardEvent) => {
    const next = target(event.key, at, items.length);
    if (next === null) return;
    event.preventDefault();
    focusChild(gridRef.current, next);
  };

  return (
    <div
      ref={panelRef} className="share-emoji" role="dialog" aria-label={strings.title} tabIndex={-1} onKeyDown={onKeyDown}
      onBlur={({ currentTarget, relatedTarget }) => {
        if (relatedTarget && !currentTarget.contains(relatedTarget) && !anchorRef?.current?.contains(relatedTarget)) onClose('outside');
      }}
    >
      <div ref={tabsRef} className="share-emoji-tabs" role="tablist" aria-label={strings.title} onKeyDown={onTabKey}>
        {tabs.map(name => (
          <button
            type="button" key={name} role="tab" id={`${id}-${name}`} className="share-emoji-tab"
            aria-selected={name === tab} aria-controls={`${id}-grid`} aria-label={label(name)} title={label(name)}
            tabIndex={name === tab ? 0 : -1} onClick={() => choose(name)}
          >{name === 'recent' ? '🕘' : EMOJI[name][0]}</button>
        ))}
      </div>
      {/* A new one for each tab, so that it starts at the top. */}
      <div
        key={tab} ref={gridRef} id={`${id}-grid`} className="share-emoji-grid" role="tabpanel"
        aria-labelledby={`${id}-${tab}`} onKeyDown={onGridKey}
      >
        {items.map((emoji, i) => (
          <button
            type="button" key={emoji} className="share-emoji-item" tabIndex={i === at ? 0 : -1}
            aria-label={`${emoji} ${label(categoryOf(emoji)!)}`}
            onFocus={() => setAt(i)}
            // Safari does not focus a button that is pressed, and Escape would go elsewhere.
            onClick={event => { event.currentTarget.focus({ preventScroll: true }); pick(emoji); }}
          >{emoji}</button>
        ))}
      </div>
    </div>
  );
}
