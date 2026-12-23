// Was the typed text shown on screen? Text at a no-echo prompt (sudo, ssh, `read -s`) never is, so
// everything that keeps or forwards a typed line asks here first (lineWatch.ts decides when).
//
// The proof is always a change since the moment before the first key of the line, never text that
// merely is on screen:
//   - on the typing line: what stood before the cursor then, plus exactly the typed text;
//   - in an agent's own input box: one more block of whole rows that is exactly the typed text.
// Knowing prompt words (asksForSecret) is only a second layer.

/** Whitespace differs by wrapping and by wide characters at the edge, so it is never compared. */
const flat = (s: string) => s.normalize('NFC').replace(/\s+/g, '');

const SECRET_WORDS = new RegExp([
  'pass\\s?(?:word|phrase|code)', 'passwor[dt]', 'mot de passe', 'contrase[nñ]a', 'senha', 'wachtwoord',
  'парол', 'パスワード', 'パスフレーズ', '暗証', '密码', '密碼', '口令', '암호', '비밀번호',
  '\\b(?:pin|otp|token|secret|credentials?|2fa)\\b', '(?:api|access|private|secret)[ _-]?key', 'verification code',
].join('|'), 'i');

/** The prompt is a question for a secret. A folder or host named like one does not end in a colon. */
export const asksForSecret = (prompt: string): boolean => (
  SECRET_WORDS.test(prompt.normalize('NFC')) && /[:：?？]\s*[*•●]*\s*$/.test(prompt)
);

/** The line under the cursor, split at the cursor. */
export interface LineView { before: string; after: string }

/** The line as it was before a key of the input was sent; `typed` is what had been typed by then. */
export interface LineStart extends LineView { typed: string }

/** The part of `text` that must have appeared since `start`, or '' when that cannot be told. */
function expectedGrowth(start: LineStart, text: string): string {
  const typed = flat(start.typed);
  const all = flat(text);
  return all.startsWith(typed) && flat(start.before).endsWith(typed) ? all.slice(typed.length) : '';
}

/** The text stands right before the cursor, after what was there; `cursor` splits an edited line. */
export function shownAtCursor(start: LineStart, now: LineView, text: string, cursor = text.length): boolean {
  if (!expectedGrowth(start, text)) return false;
  const head = flat(text.slice(0, cursor));
  const tail = flat(text.slice(cursor));
  const typed = flat(start.typed);
  if (!head.startsWith(typed)) return false;
  const grown = head.slice(typed.length);
  if (flat(now.before) !== flat(start.before) + grown) return false;
  if (!tail) return true; // anything after the cursor is a right prompt or a suggestion
  return flat(now.after).startsWith(tail) && (!!grown || !flat(start.after).startsWith(tail));
}

/** The whole line, read without a cursor (it moved on): the text and nothing new after it. */
export function shownOnLine(start: LineStart, line: string, text: string): boolean {
  const growth = expectedGrowth(start, text);
  const shown = flat(start.before) + growth;
  const after = flat(start.after); // a right prompt that was there before
  if (!growth || after.startsWith(growth) || !flat(line).startsWith(shown)) return false;
  const rest = flat(line).slice(shown.length);
  return rest === '' || rest === after;
}

/** The first keys are on the line and the last ones may still be on their way. */
export function partlyShown(start: LineStart, now: LineView, text: string): boolean {
  const growth = expectedGrowth(start, text);
  const before = flat(start.before);
  const shown = flat(now.before);
  return !!growth && shown.length > before.length && (before + growth).startsWith(shown);
}

/** What a recalled or completed line shows, or '' when it cannot be told from the prompt. */
export function lineGrowth(start: LineStart, now: LineView): string {
  if (!start.before.trim() || start.typed || !now.before.startsWith(start.before)) return '';
  // Text right after the cursor may be a suggestion or the rest of the line: unclear.
  if (/^\S/.test(now.after)) return '';
  return now.before.slice(start.before.length).trim();
}

/** Whitespace and box borders at either end of a row. */
export const EDGE = /^[\s\u2500-\u259f]+|[\s\u2500-\u259f]+$/g;
const PROMPT_SIGN = /^[>›❯»→↳•●▶]/;
/** An agent may show a long or multi-line paste, or an image path, only as "[Pasted text #1]". */
const PASTE_LABEL = /\[(?:pasted|image)\b/gi;
const COLLAPSIBLE_LENGTH = 200;
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|bmp)['"\s]*$/i;
/** Longer text may be cut to the first or last rows of the box: this much of either end is enough. */
const PIECE = 40;

/** Blocks of whole rows, without box borders and prompt sign, that are exactly `typed`. */
function countBlocks(rows: string[], typed: string): number {
  const cleaned = rows.map((r) => flat(r.replace(EDGE, '')));
  let n = 0;
  for (let i = 0; i < cleaned.length; i++) {
    if (!cleaned[i]) continue;
    for (const first of new Set([cleaned[i], cleaned[i].replace(PROMPT_SIGN, '')])) {
      let got = first;
      for (let j = i + 1; got.length < typed.length && typed.startsWith(got) && j < cleaned.length; j++) got += cleaned[j];
      if (got === typed) { n++; break; }
    }
  }
  return n;
}

const countOf = (text: string, piece: string) => text.split(piece).length - 1;

/**
 * An agent draws its input box where and when it wants, so look at every row, but only for more
 * than was there before the first key. `multiline`: the paste this text begins has more lines.
 */
export function shownOnScreen(startRows: string[] | null, rows: string[] | null, text: string, multiline = false): boolean {
  const typed = flat(text);
  if (!startRows || !rows || !typed) return false;
  if (countBlocks(rows, typed) > countBlocks(startRows, typed)) return true;
  if (typed.length > PIECE) {
    const [was, is] = [startRows, rows].map((all) => all.map((r) => flat(r.replace(EDGE, ''))).join(''));
    if ([typed.slice(0, PIECE), typed.slice(-PIECE)].some((piece) => countOf(is, piece) > countOf(was, piece))) return true;
  }
  if (!multiline && text.length < COLLAPSIBLE_LENGTH && !IMAGE_PATH.test(text)) return false;
  const labels = (all: string[]) => all.join('\n').match(PASTE_LABEL)?.length ?? 0;
  return labels(rows) > labels(startRows);
}
