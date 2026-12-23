// Was the typed text shown on screen? Text at a no-echo prompt (sudo, ssh, `read -s`) never is, so
// everything that keeps or forwards a typed line asks here first: the last command
// (lastCommand.ts), the prompt library and the chat mirrors (libraryCapture.ts).

/** 에코가 아직 도착하지 않았을 수 있는 마지막 키 수. */
const ECHO_LAG = 3;
export const SECRET_PROMPT = /password|passphrase|암호|비밀번호/i;

const squash = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ');

/**
 * 친 글이 커서 줄에 찍혔는지. Enter 직전에는 마지막 몇 키의 에코가 아직 오지 않았을 수 있어,
 * 앞쪽 max(3, 길이-3) 글자(3 글자 이하면 전부)가 커서 줄에 그대로 있으면 에코된 것으로 본다.
 * 공백은 한 칸으로 접어 비교한다.
 */
export function isEchoedOnRow(text: string, row: string): boolean {
  const t = Array.from(squash(text).trim());
  if (t.length === 0) return true;
  const need = t.length <= ECHO_LAG ? t.length : Math.max(ECHO_LAG, t.length - ECHO_LAG);
  return squash(row).includes(t.slice(0, need).join('').trimEnd());
}

const PASSWORD_QUESTION = new RegExp(`(?:${SECRET_PROMPT.source}).*[:：?][\\s*•●]*$`, 'i');

/** The row, apart from the text typed on it, asks for a password (`cat password.txt` does not). */
export function asksForPassword(text: string, row: string): boolean {
  const typed = squash(text).trim();
  const line = squash(row);
  const at = typed ? line.lastIndexOf(typed) : -1;
  const before = at < 0 ? line : line.slice(0, at);
  const after = at < 0 ? '' : line.slice(at + typed.length);
  const question = PASSWORD_QUESTION.exec(before + after) ?? PASSWORD_QUESTION.exec(before);
  // An agent wraps a long prompt itself, so the row can be the end of the user's own sentence.
  return !!question && !typed.includes(question[0].trim());
}

/** `text` when the row shows it as an echoed shell line, else ''. */
export function visibleCommand(text: string, row: string | null): string {
  if (!text || row == null || !isEchoedOnRow(text, row) || asksForPassword(text, row)) return '';
  // The text is part of the prompt itself ("Enter token: " answered with "token"), not its echo.
  const line = squash(row);
  const typed = squash(text).trim();
  const at = line.lastIndexOf(typed);
  if (at >= 0 && /[:：?]\s*$/.test(line.slice(at + typed.length))) return '';
  return text;
}

/** Without whitespace and box borders, so the wrapping of an agent's input box does not matter. */
const flat = (s: string) => s.normalize('NFC').replace(/[\s|\u2500-\u259f]/g, '');
/** Characters from either end of a prompt that are enough to recognise it. */
const PIECE = 8;
/** An agent may show a long or multi-line paste, or an image path, only as "[Pasted text #1]". */
const COLLAPSED = /\[(?:pasted|image)\b/i;
const COLLAPSIBLE_LENGTH = 200;
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|bmp)['"\s]*$/i;

/**
 * An agent draws its input box where and how it wants: wrapped, cut to its last rows, or drawn a
 * moment late. So look at the whole screen for the start or the end of the text. `multiline`: the
 * paste this text begins has more lines.
 */
export function visibleOnScreen(text: string, screen: string | null, multiline = false): boolean {
  if (screen == null) return false;
  const typed = Array.from(flat(text));
  if (typed.length === 0) return false;
  const shown = flat(screen);
  if (typed.length <= PIECE + ECHO_LAG) {
    const need = typed.length <= ECHO_LAG ? typed.length : Math.max(ECHO_LAG, typed.length - ECHO_LAG);
    if (shown.includes(typed.slice(0, need).join(''))) return true;
  } else {
    const end = typed.length - ECHO_LAG;
    if (shown.includes(typed.slice(0, PIECE).join('')) || shown.includes(typed.slice(end - PIECE, end).join(''))) return true;
  }
  return (multiline || text.length >= COLLAPSIBLE_LENGTH || IMAGE_PATH.test(text)) && COLLAPSED.test(screen);
}
