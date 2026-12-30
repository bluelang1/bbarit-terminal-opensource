// The button that opens the emoji panel, and puts what is picked into the field next to it.
//
//   <div className="share-composer share-emoji-place">        the panel goes above this, as wide at most
//     <textarea ref={fieldRef} value={text} … />
//     <EmojiButton strings={strings.emoji} value={text} max={max} onText={…} fieldRef={fieldRef} />
//
// Only for a field whose text goes to people: a request for the terminal loses the characters that
// hold an emoji together.

import { useEffect, useRef, useState, type RefObject } from 'react';
import type { EmojiStrings } from './emojiData';
import { EmojiPicker } from './EmojiPicker';
import { insertAtCaret } from './insertAtCaret';

export interface EmojiButtonProps {
  strings: EmojiStrings;
  /** The text of the field, */
  value: string;
  /** which never gets longer than this through an emoji (characters, as textLength counts). */
  max: number;
  /** The text with the emoji in it. */
  onText(next: string): void;
  /** Tells where the caret is, and gets the focus when the panel closes, except by a press elsewhere. */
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
  const close = () => {
    setOpened(false);
    const field = fieldRef.current;
    (field ?? buttonRef.current)?.focus();
    if (field && caret.current?.text === field.value) field.setSelectionRange(caret.current.at, caret.current.at);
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
          onClose={why => { if (why === 'escape') close(); else setOpened(false); }}
        />
      )}
    </>
  );
}
