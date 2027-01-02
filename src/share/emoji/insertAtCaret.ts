import { textLength } from '../protocol';

/**
 * The text with the emoji in place of what is selected, and where the caret goes. `max` counts
 * characters like the server (textLength), start and end are those of the field (UTF-16 units).
 * null: nothing may change. The emoji does not fit whole (half a family would be another emoji), or
 * the input method still puts a letter together, which a change of the text would break.
 */
export function insertAtCaret(
  value: string, selectionStart: number, selectionEnd: number, emoji: string, max: number, isComposing = false,
): { text: string; caret: number } | null {
  if (isComposing) return null;
  const text = value.slice(0, selectionStart) + emoji + value.slice(selectionEnd);
  return textLength(text) > max ? null : { text, caret: selectionStart + emoji.length };
}
