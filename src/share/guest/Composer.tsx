// A field with a send button: for requests under the terminal, for messages in the chat.

import { useLayoutEffect, useRef, type KeyboardEvent, type Ref, type RefObject } from 'react';
import { EmojiButton } from '../emoji/EmojiButton';
import { textLength } from '../protocol';
import { asDraft, NO_DRAFT, type Draft } from './draft';
import type { GuestStrings } from './strings';

/** From here on the field says how many characters are left. */
const COUNT_FROM = 200;

/** A keyboard on the screen has no Shift + Enter: there Enter makes the new line and the button sends. */
const touchKeyboard = (): boolean => window.matchMedia?.('(hover: none) and (pointer: coarse)').matches ?? false;

/** The key is for the input method, which still puts letters together. Safari says it with 229. */
const isComposing = (event: KeyboardEvent): boolean => event.nativeEvent.isComposing || event.keyCode === 229;

export interface ComposerProps {
  label: string;
  placeholder: string;
  draft: Draft;
  onDraft(next: Draft): void;
  max: number;
  /** The text stays and can be copied, but not changed or sent. */
  locked: boolean;
  /** Can be written but not sent now. */
  full?: boolean;
  /** Id of the line that says why, or who gets it. */
  describedBy: string;
  onSend(): void;
  /** Escape: the keyboard goes elsewhere, the text stays. */
  onLeave(): void;
  /** With every key: whether something is being written. */
  onWriting?(on: boolean): void;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  strings: GuestStrings;
  /** With a button for emoji, whose panel closes when this changes: who the text is for. Only where
   *  people read it, a request loses the characters that hold an emoji together. */
  emojiFor?: string;
}

export function Composer({
  label, placeholder, draft, onDraft, max, locked, full = false, describedBy, onSend, onLeave, onWriting, fieldRef, strings, emojiFor,
}: ComposerProps) {
  const { text, cut } = draft;
  const left = max - textLength(text);
  const ready = !locked && !full && left >= 0 && text.trim() !== '';
  const clearable = !locked && text !== '';
  /** The letter the input method puts together; `dropped`: the field was cleared in the middle of it. */
  const letter = useRef<'none' | 'open' | 'dropped'>('none');

  // As high as the text, up to max-height in collab.css. The button that clears it makes the lines shorter.
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.style.height = 'auto';
    if (field.scrollHeight > 0) field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
    // A scroll bar that takes room gets its place: a press meant for it must not clear the text.
    // The text needs no more padding, it already ends before the bar. (1 px or 2 are rounded borders.)
    const bar = field.offsetWidth - field.clientWidth - 2 * field.clientLeft;
    const place = field.parentElement!.style;
    if (bar > 2) place.setProperty('--share-clear-right', `${bar + field.clientLeft + 5}px`);
    else place.removeProperty('--share-clear-right');
  }, [text, clearable, fieldRef]);

  const send = () => { if (ready) onSend(); };
  const clear = () => {
    const field = fieldRef.current;
    // The end of an open letter writes the field into the draft: that has to come first. A browser
    // that ends it later than this is not listened to until then.
    if (letter.current === 'open') field?.blur();
    if (letter.current === 'open') letter.current = 'dropped';
    onDraft(NO_DRAFT);
    onWriting?.(false);
    field?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing(event)) {
      if (event.key === 'Escape') event.stopPropagation(); // nor for the sheet around it
      return;
    }
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      onLeave();
      return;
    }
    // Tab in the middle of writing is a habit from the terminal, not a wish to leave: the keyboard
    // stays. Escape and Shift + Tab leave, and so does Tab from an empty field.
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && text !== '') {
      event.preventDefault();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
    if (touchKeyboard() && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    if (!event.repeat) send();
  };

  return (
    <div className={emojiFor === undefined ? 'share-composer' : 'share-composer share-emoji-place'}>
      <div className="share-field" data-clearable={clearable || undefined}>
        <textarea
          ref={fieldRef as Ref<HTMLTextAreaElement>}
          rows={1}
          aria-label={label}
          aria-describedby={describedBy}
          placeholder={locked ? '' : placeholder}
          value={text}
          readOnly={locked}
          enterKeyHint={touchKeyboard() ? 'enter' : 'send'}
          onChange={event => {
            const next = event.target.value;
            // Cutting in the middle of a composed letter would break it: that waits for its end.
            const composing = (event.nativeEvent as InputEvent).isComposing;
            if (composing && letter.current === 'dropped') { onDraft(NO_DRAFT); return; }
            onDraft(composing ? { text: next, cut: false } : asDraft(next, max));
            onWriting?.(next.trim() !== '');
          }}
          onCompositionStart={() => { letter.current = 'open'; }}
          onCompositionEnd={event => {
            onDraft(letter.current === 'dropped' ? NO_DRAFT : asDraft(event.currentTarget.value, max));
            letter.current = 'none';
          }}
          onBlur={() => onWriting?.(false)}
          onKeyDown={onKeyDown}
        />
        {/* A press on either button keeps the focus in the field, and with it the keyboard of a phone. */}
        {clearable && (
          <button
            type="button" className="share-dismiss share-clear" aria-label={strings.clearText} title={strings.clearText}
            onMouseDown={event => event.preventDefault()} onClick={clear}
          >✕</button>
        )}
      </div>
      {emojiFor !== undefined && (
        <EmojiButton
          key={emojiFor} strings={strings.emoji} value={text} max={max} onText={next => onDraft(asDraft(next, max))}
          fieldRef={fieldRef} disabled={locked}
        />
      )}
      <button type="button" className="share-primary share-send" disabled={!ready} onMouseDown={event => event.preventDefault()} onClick={send}>
        {strings.send}
      </button>
      <p className="share-left" aria-live="polite">
        {cut ? strings.textCut(max) : !locked && left <= COUNT_FROM && strings.charsLeft(Math.max(0, left))}
      </p>
    </div>
  );
}
