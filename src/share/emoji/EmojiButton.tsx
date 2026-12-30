// The button that opens the emoji panel, and puts what is picked into the field next to it.
//
//   <div className="share-composer share-emoji-place">        the panel goes above this, as wide at most
//     <textarea ref={fieldRef} value={text} … />
//     <EmojiButton strings={strings.emoji} value={text} max={max} onText={…} fieldRef={fieldRef} />
//
// Only for a field whose text goes to people: a request for the terminal loses the characters that
// hold an emoji together.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { EmojiStrings } from './emojiData';
import { EmojiPicker } from './EmojiPicker';
import { insertAtCaret } from './insertAtCaret';

/** A press on one of these is meant for it, also in Safari, which gives a pressed button no focus. */
const CONTROLS = 'button, a[href], input, select, textarea, label, [tabindex], [contenteditable]';

export interface EmojiButtonProps {
  strings: EmojiStrings;
  /** The text of the field, */
  value: string;
  /** which never gets longer than this through an emoji (characters, as textLength counts). */
  max: number;
  /** The text with the emoji in it. */
  onText(next: string): void;
  /** Tells where the caret is, and gets the focus when the panel closes, unless a press gave it elsewhere. */
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  disabled?: boolean;
  /** The look of the button is that of the others around it: `ui-button` in the app. */
  className?: string;
  recentKey?: string;
}

export function EmojiButton({
  strings, value, max, onText, fieldRef, disabled = false, className = '', recentKey = 'share-emoji-recent',
}: EmojiButtonProps) {
  const [opened, setOpened] = useState(false);
  const open = opened && !disabled;
  if (opened && disabled) setOpened(false); // or it would come back by itself, and take the focus
  const buttonRef = useRef<HTMLButtonElement>(null);
  /** After the last emoji. The field forgets its caret when its text is set. */
  const caret = useRef<{ text: string; at: number } | null>(null);
  /** The field in which the input method puts a letter together. */
  const composing = useRef<EventTarget | null>(null);

  useEffect(() => {
    const onStart = (event: Event) => { composing.current = event.target; };
    const onEnd = () => { composing.current = null; };
    document.addEventListener('compositionstart', onStart, true);
    document.addEventListener('compositionend', onEnd, true);
    return () => {
      document.removeEventListener('compositionstart', onStart, true);
      document.removeEventListener('compositionend', onEnd, true);
    };
  }, []);

  // The panel went with the focus in it, because nothing can be written now.
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && disabled && document.activeElement === document.body) fieldRef.current?.focus();
    wasOpen.current = open;
  }, [open, disabled, fieldRef]);

  const pick = (emoji: string) => {
    const field = fieldRef.current;
    const after = caret.current?.text === value ? caret.current.at : null;
    const start = after ?? field?.selectionStart ?? value.length;
    const end = after ?? field?.selectionEnd ?? value.length;
    const next = insertAtCaret(value, start, end, emoji, max, field !== null && composing.current === field);
    if (!next) return;
    caret.current = { text: next.text, at: next.caret };
    onText(next.text);
  };
  const toField = () => {
    const field = fieldRef.current;
    (field ?? buttonRef.current)?.focus();
    if (field && caret.current?.text === field.value) field.setSelectionRange(caret.current.at, caret.current.at);
  };
  const close = () => {
    setOpened(false);
    toField();
  };
  /**
   * What was pressed keeps the focus. Text and empty places take none, and neither do buttons next to
   * the field, which leave it there: then it goes back to the field, once the press is over. To the
   * button instead for a finger, or the keyboard would come up, and when the press selected text,
   * which the field would undo.
   */
  const pressedElsewhere = (press: PointerEvent) => {
    setOpened(false);
    const pressed = press.target instanceof Element ? press.target : null;
    if (pressed?.closest(CONTROLS) && !buttonRef.current?.closest('.share-emoji-place')?.contains(pressed)) return;
    const over = new AbortController();
    const settle = () => {
      over.abort();
      setTimeout(() => {
        if (document.activeElement !== document.body) return;
        if (press.pointerType === 'touch' || document.getSelection()?.isCollapsed === false) buttonRef.current?.focus();
        else toField();
      });
    };
    document.addEventListener('pointerup', settle, { capture: true, signal: over.signal });
    document.addEventListener('pointercancel', settle, { capture: true, signal: over.signal });
  };
  const toggle = () => {
    if (open) { close(); return; }
    caret.current = null; // it may have been moved since
    setOpened(true);
  };

  return (
    <>
      <button
        ref={buttonRef} type="button" className={`share-emoji-toggle ${className}`.trim()} disabled={disabled}
        aria-label={strings.title} title={strings.title} aria-haspopup="dialog" aria-expanded={open}
        // The field keeps the focus until the panel takes it.
        onMouseDown={event => event.preventDefault()}
        onClick={toggle}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !open) return;
          event.stopPropagation();
          event.preventDefault();
          close();
        }}
      ><span aria-hidden="true">😀</span></button>
      {open && (
        <EmojiPicker
          strings={strings} recentKey={recentKey} anchorRef={buttonRef} onPick={pick}
          onClose={(why, press) => {
            if (why === 'escape') close();
            else if (press) pressedElsewhere(press);
            else setOpened(false);
          }}
        />
      )}
    </>
  );
}
