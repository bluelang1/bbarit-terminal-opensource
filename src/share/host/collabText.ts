// What a text of a guest may hold. The server checks the same (src-tauri/src/share); requests are
// checked here once more, because here they get typed.

/** In characters, not in UTF-16 units. */
export const REQUEST_TEXT_MAX = 4_000;
export const CHAT_TEXT_MAX = 2_000;

// Invisible, and they can make a text read like another one.
const DIRECTION_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// All but \n and \t. With ESC, so the end mark of a bracketed paste never gets through.
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

const NAME_MAX = 24;
/** The last four are letters to Unicode, and invisible. */
const NOT_IN_NAME_RE = /[^\p{L}\p{N} ._-]|[\u115f\u1160\u3164\uffa0]/gu;
const LINE_BREAKS_RE = /[\r\n\u0085\u2028\u2029]+/g;
/** One that starts a word: `me@example.com` is left alone. No lookbehind: old WebViews lack it. */
const MENTION_RE = /(^|[^\p{L}\p{N}_@])(@+)(?=[^\s@])/gu;
const LABEL_RE = /\[(?=\s*\/?\s*(?:guest|손님))/gi;
const NOT_TYPED_RE = /[\u0000-\u001f\u007f-\u009f]/;

const plainName = (name: string): string => Array.from(name.normalize('NFC').replace(NOT_IN_NAME_RE, '').replace(/ +/g, ' ').trim())
  .slice(0, NAME_MAX).join('').trim();

/**
 * What is typed for a guest, as one line: `[guest Minsu] text [/guest]`. The labels are ours,
 * because the input box of an agent has commands of its own: in Claude Code a line that starts with
 * `!` is run by a shell without an approval, `/` starts a command of the CLI, `#` writes into the
 * memory file, `\` at the end keeps Enter from sending, and `@file` reads a file. One line, because
 * a line break is sent as Enter: if the agent went away, a shell would run what comes after it.
 * null: there is a control character left, so it must not be typed.
 */
export function typedLine(guestWord: string, name: string, text: string): string | null {
  const plain = plainName(name);
  const body = text.normalize('NFC').trim()
    .replace(LINE_BREAKS_RE, ' / ').replace(/\t+/g, ' ')
    .replace(MENTION_RE, '$1$2 ').replace(LABEL_RE, '(').trim();
  const line = `[${plain ? `${guestWord} ${plain}` : guestWord}] ${body} [/${guestWord}]`;
  return NOT_TYPED_RE.test(line) ? null : line;
}

export const textLength = (text: string): number => Array.from(text).length;

export function checkCollabText(raw: string, max: number): { text: string } | { problem: 'invalid' | 'too-long' } {
  const text = raw.replace(/\r\n?/g, '\n').replace(DIRECTION_RE, '');
  if (!text.trim() || CONTROL_RE.test(text)) return { problem: 'invalid' };
  // A character can be two units long, so a text this short needs no closer look.
  return text.length > max && textLength(text) > max ? { problem: 'too-long' } : { text };
}
