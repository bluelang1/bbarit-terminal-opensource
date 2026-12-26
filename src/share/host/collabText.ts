// What a text of a guest may hold. The server checks the same (src-tauri/src/share); requests are
// checked here once more, because here they get typed.

/** In characters, not in UTF-16 units. */
export const REQUEST_TEXT_MAX = 4_000;
export const CHAT_TEXT_MAX = 2_000;

// Invisible, and they can make a text read like another one.
const DIRECTION_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// All but \n and \t. With ESC, so the end mark of a bracketed paste never gets through.
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/**
 * What is typed for a guest: `[guest Minsu] text`. The bracket comes first and is ours, because the
 * input box of an agent has commands of its own: in Claude Code a line that starts with `!` is run
 * by a shell without an approval, `/` starts a command of the CLI, `#` writes into the memory file.
 */
export function labelled(guestWord: string, name: string, text: string): string {
  const plain = name.replace(DIRECTION_RE, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return `[${guestWord} ${plain.replace(/\[/g, '(').replace(/\]/g, ')')}] ${text}`;
}

export const textLength = (text: string): number => Array.from(text).length;

export function checkCollabText(raw: string, max: number): { text: string } | { problem: 'invalid' | 'too-long' } {
  const text = raw.replace(/\r\n?/g, '\n').replace(DIRECTION_RE, '');
  if (!text.trim() || CONTROL_RE.test(text)) return { problem: 'invalid' };
  // A character can be two units long, so a text this short needs no closer look.
  return text.length > max && textLength(text) > max ? { problem: 'too-long' } : { text };
}
