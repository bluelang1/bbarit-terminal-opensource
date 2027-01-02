// Is the dialog at the bottom of the screen a yes/no permission request of Claude Code, with the
// plain "Yes" selected? Automatic approval (autoApprove.ts) presses Enter only then, so whatever is
// not known for sure is null: a plan to accept, a question with answers, another first option.

export interface PermissionDialog {
  question: string;
  /** All rows of the dialog, to tell it from another one with the same question. */
  text: string;
}

interface Option { number: number; marked: boolean; text: string }

const MARKER = '❯';
const OPTION = new RegExp(`^\\s*(${MARKER})?\\s*(\\d)\\. +(\\S.*)$`);
/** The rest of an option that did not fit on its line: further in than the options, and no list item. */
const CONTINUATION = /^ {4,}[^\s❯›>▸▶►●○◉◯◻◼☐☑☒✓✔•*-][^❯›▸▶►●○◉◯◻◼☐☑☒✓✔•]*$/;
const RULE = /^[\s─━═╌╰╯╭╮]*$/;
/** Above the title. The lines within a dialog are dotted. */
const TOP_LINE = /^\s*╭?[─━═]{3,}╮?$/;
/** "tab to amend · ctrl+x r to report unwanted prompt · esc to cancel": a key, or two after one another. */
const KEY_HINT = /^(?:esc|enter|tab|shift\+tab|ctrl\+[a-z](?: [a-z])?|[↑↓/]+) to [a-z ]+$/i;
/**
 * The questions of the tools, each on one row, as a running Claude Code 2.1.358 shows them. Not on the
 * list, so left to the user: a new file ("Do you want to create new.txt?"), a connection out of the
 * sandbox, an API key, and whatever a later version asks.
 */
const QUESTIONS = [
  /^Do you want to proceed\?$/,
  /^Do you want to make this edit to [^?]+\?$/,
  /^Do you want to allow Claude to fetch this content\?$/,
];
const NO = /^No(?:, and tell Claude what to do differently)?$/;
/** An option takes no more rows than this, however narrow the window. */
const MAX_WRAPPED_ROWS = 4;

const isKeyHints = (line: string) => line.split('·').every((part) => !part.trim() || KEY_HINT.test(part.trim()));

/** The options 1 to n that end at row `end`, and the row above them. */
function optionsEndingAt(lines: string[], end: number): { options: Option[]; above: number } | null {
  const options: Option[] = [];
  let rest: string[] = [];
  for (let i = end; i >= 0; i -= 1) {
    const match = OPTION.exec(lines[i]);
    if (!match) {
      if (!CONTINUATION.test(lines[i]) || rest.length >= MAX_WRAPPED_ROWS) return null;
      rest.unshift(lines[i].trim());
      continue;
    }
    const number = Number(match[2]);
    if (options.length > 0 && number !== options[0].number - 1) return null;
    options.unshift({ number, marked: !!match[1], text: [match[3].trim(), ...rest].join(' ') });
    rest = [];
    if (number === 1) return { options, above: i - 1 };
  }
  return null;
}

/** `screen`: the visible rows as text. Read from the bottom, as a command may show such a text above. */
export function readPermissionDialog(screen: string): PermissionDialog | null {
  const lines = screen.split('\n').map((line) => (
    line.replace(/\u00a0/g, ' ').replace(/^\s*│/, '').replace(/│\s*$/, '').trimEnd()
  ));
  let end = lines.length - 1;
  while (end >= 0 && (RULE.test(lines[end]) || isKeyHints(lines[end]))) end -= 1;

  const found = optionsEndingAt(lines, end);
  if (!found) return null;
  const { options, above } = found;
  const last = options.length - 1;
  const isYesNo = last >= 1 && options.every(({ marked, text }, i) => (
    marked === (i === 0) && (i === 0 ? text === 'Yes' : (i === last ? NO : /^Yes, /).test(text))
  ));
  // Right above the options, with nothing in between. And on a row of its own: below other text it can
  // be the end of a longer question that did not fit on its line.
  const question = lines[above]?.trim() ?? '';
  const isWhole = above > 0 && RULE.test(lines[above - 1]);
  if (!isYesNo || !isWhole || !QUESTIONS.some((known) => known.test(question))) return null;
  // From the line at its top; without one, from the first row of the screen.
  let top = above;
  while (top > 0 && !TOP_LINE.test(lines[top])) top -= 1;
  return { question, text: lines.slice(top, end + 1).join('\n') };
}
