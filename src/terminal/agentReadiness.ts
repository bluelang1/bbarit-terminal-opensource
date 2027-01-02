export type AgentCliKind =
  | 'shell'
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'opencode'
  | 'kimi'
  | 'gemini'
  | 'ollama'
  | 'qwen'
  | 'pi'
  | 'reasonix'
  | 'bbarit'
  | 'bbarit-oss'
  | 'gajae';

/** A tab for an agent that is not Claude Code. Not a shell, and not a tab of which the kind is not known. */
export const isOtherAgentKind = (cliType: string | undefined): boolean => !!cliType && cliType !== 'shell' && cliType !== 'claude';

const ANSI_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;

export function stripTerminalControls(text: string): string {
  return String(text || '')
    .replace(ANSI_RE, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// Cline VscodeTerminalProcess.ts:331 removeLastLineArtifacts — strip a single
// trailing prompt char (`% $ # >`) + trailing whitespace from ONLY the last line,
// so a leftover prompt artifact (e.g. zsh `% `) doesn't skew banner/agent-UI matching.
// NOTE: deliberately NOT applied inside looksLikePlainShellPrompt — that check keys
// on the very `>`/`PS …>` this would eat. Use it where eating a prompt char is safe.
export function removeLastLineArtifacts(output: string): string {
  const lines = String(output || '').trimEnd().split('\n');
  if (lines.length > 0) {
    lines[lines.length - 1] = lines[lines.length - 1].replace(/[%$#>]\s*$/, '');
  }
  return lines.join('\n').trimEnd();
}

// Cline integrations/terminal/constants.ts:85 — compile/build output should extend
// the "settle" window so a mid-build pause (vite/tsc/webpack) isn't misread as ready.
// A terminating word ("compiled"/"done"/"error") nullifies the hold immediately.
const COMPILING_MARKERS = ['compiling', 'building', 'bundling', 'transpiling', 'generating', 'starting'];
const COMPILING_NULLIFIERS = ['compiled', 'success', 'finish', 'complete', 'succeed', 'done',
  'end', 'stop', 'exit', 'terminate', 'error', 'fail'];
export function looksLikeCompiling(text: string): boolean {
  const t = stripTerminalControls(text || '').toLowerCase();
  const hasMarker = COMPILING_MARKERS.some((m) => t.includes(m));
  const hasNullifier = COMPILING_NULLIFIERS.some((n) => t.includes(n));
  return hasMarker && !hasNullifier;
}

// Cline VscodeTerminalProcess.ts:159 — when the broker injects a command, the PTY echoes
// it back. Drop the leading lines that merely echo the injected command (substring match,
// stopping at the first real-output line) so readiness reflects the agent's response, not
// our own keystrokes. Returns `output` unchanged when no injected command is given.
export function stripInjectedEcho(output: string, injected?: string): string {
  const cmd = String(injected || '').trim();
  if (!cmd) return String(output || '');
  const lines = String(output || '').split('\n');
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed && cmd.includes(trimmed)) { i += 1; continue; }
    break;
  }
  return lines.slice(i).join('\n');
}

export function looksLikeAgentUiReady(cliType: AgentCliKind | undefined, text: string): boolean {
  if (!cliType || cliType === 'shell') return true;
  const visible = removeLastLineArtifacts(stripTerminalControls(text));
  if (!visible.trim()) return false;
  if (cliType === 'codex') {
    return /OpenAI\s+Codex|Codex\s*\(v|model:\s*.+|directory:\s*.+|permissions:\s*.+|Tip:\s+.*Codex/i.test(visible);
  }
  if (cliType === 'claude') {
    return /Claude\s+Code|Welcome\s+(?:to\s+Claude|back)|Claude\s+(?:Max|Opus|Sonnet|Haiku)|Opus\s+\d|bypass\s+permissions\s+on|cwd:\s*.+|accept\s+edits/i.test(visible);
  }
  if (cliType === 'cursor') return /Cursor\s+Agent|cursor-agent|model:\s*.+|permissions:\s*.+/i.test(visible);
  if (cliType === 'qwen') return /Qwen\s+Code|qwen/i.test(visible);
  if (cliType === 'gemini') return /Gemini/i.test(visible);
  if (cliType === 'kimi') return /Kimi/i.test(visible);
  if (cliType === 'reasonix') return /Reasonix/i.test(visible);
  if (cliType === 'bbarit') return /Tab to complete|bbarit/i.test(visible);
  if (cliType === 'bbarit-oss') return /Tab to complete|bbarit-oss|bbarit/i.test(visible);
  if (cliType === 'gajae') return /Gajae|gajae|\bgjc\b|deep-interview|ralplan|ultragoal/i.test(visible);
  if (cliType === 'opencode') return /OpenCode|opencode/i.test(visible);
  if (cliType === 'pi') return /\bPi\b|coding agent/i.test(visible);
  return true;
}

/** The edge of the box, or one of the two lines, that an agent draws around its input. */
const FRAME_ROW_RE = /^\s*(?:[─━═▀▄]{3}|[╭┌╰└][─━═]{3}|[│┃╭╮╰╯┌┐└┘─━═▀▄\s]+$)/;
/** tmux: `[session] 0:zsh* …`. */
const TMUX_STATUS_RE = /^\[[^\]]*\]\s*\d+:\S/;

/** This row is a shell prompt with nothing behind it. `isFramed`: an agent has drawn a frame next to it. */
function isShellPromptRow(raw: string, isFramed: boolean): boolean {
  const row = raw.trim();
  // The input line of an agent, with or without a text that ends like a prompt. Claude's own mark is `❯`.
  if (/^[>›▌│┃]/.test(row) || (isFramed && row.startsWith('❯'))) return false;
  // A share or a price: `42%`, `ctx=42%`, `0.12$`. No prompt has its `%` right behind a digit.
  if (/\d%$|(?:^|[\s:(~])[\d.,]+\$$/.test(row)) return false;
  if (/^(?:[╭╰┌└]─+\s*)?(?:\([^)]*\)\s*)*\[?[\w.-]+@[\w.-]+.*[$%#>❯]$/.test(row)) return true;
  if (/(?:^|\s)[\d.,]+\s+[%$]$/.test(row)) return false;
  return /[$#%❯]$/.test(row)
    || /^[╰└]─+\s*[>➜➤λ]$/.test(row)
    || /^(?:PS\s+\S|[A-Z]:\\).*>$/i.test(row)
    || /^➜\s+\S+$/.test(row)
    || /(?:^|\s)git:\([^)]+\)(?:\s*✗)?$/.test(row);
}

/** Prompts that are known by their beginning, so that a text may stand behind them. */
const PROMPT_HEADS = [
  /^(?:\([^)]*\)\s*)*\[?[\w.-]+@[\w.-]+\S*(?:\s+\S+){0,2}\s*[$%#>❯]$/,
  /^(?:\([^)]*\)\s*)*[~/]\S*(?:\s+\S+){0,2}\s+[$%#❯]$/,
  /^(?:[╭╰┌└]─+\s*)?[$%#❯]$/,
  /^(?:[\w.-]+[$%]|\w*sh(?:-[\d.]+)?#)$/,
  /(?:^|\s)git:\([^)]+\)(?:\s*✗)?$/,
];
/** What agents show at the end of their last row, and nobody runs: a price or a count, the name of a model with its number. */
const FOOTER_VALUE_RE = /^\s+(?:[\d.,]+|(?:gpt|claude|gemini|sonnet|opus|haiku|qwen|kimi|grok)-[\w.-]*\d[\w.-]*)(?:\s|$)/i;
/** This row is a shell prompt, with or without a text behind it. `isInput`: a text was typed in it, so it is no footer. */
function isShellRow(raw: string, isFramed: boolean, isInput = false): boolean {
  if (isShellPromptRow(raw, isFramed)) return true;
  const row = raw.trim();
  if (/^[>›▌│┃]/.test(row) || (isFramed && row.startsWith('❯'))) return false;
  if (/^(?:➜\s+\S|[A-Z]:\\[^>]*>|PS\s+\S[^>]*>\s)/i.test(row)) return true;
  // In front of the text that was typed the sign is the last thing: `~/dir 2 %`.
  return [...row.matchAll(isInput ? /[$%#>❯✗)](?=\s|$)/g : /[$%#>❯✗)](?=\s)/g)].some(({ index }) => {
    const head = row.slice(0, index + 1);
    return !/\d%$/.test(head) && (isInput || !FOOTER_VALUE_RE.test(row.slice(index + 1))) && PROMPT_HEADS.some((prompt) => prompt.test(head));
  });
}

/**
 * The end of the screen looks like a shell, of any common kind: it waits for a command, or has one behind its
 * prompt that nobody has sent. `typed`: this was written to the terminal, so it may go on over several rows
 * behind the prompt. Wider than `looksLikePlainShellPrompt`,
 * and so more often wrong: only for a question that a person can overrule.
 */
export function looksLikeShellScreen(text: string, typed?: string): boolean {
  const rows = stripTerminalControls(text || '').normalize('NFC').split('\n').map((row) => row.trimEnd());
  const dropBlank = () => { while (rows.length > 0 && !rows[rows.length - 1]) rows.pop(); };
  dropBlank();
  if (rows.length > 0 && TMUX_STATUS_RE.test(rows[rows.length - 1])) { rows.pop(); dropBlank(); }
  if (rows.length === 0) return false;
  const isFramed = (at: number) => rows.some((row, i) => (i === at - 1 || i > at) && FRAME_ROW_RE.test(row));
  const last = rows.length - 1;
  // Without the blanks: where a row ends the terminal has none of those that were typed.
  const wanted = (typed ?? '').normalize('NFC').replace(/\s+/g, '');
  let seen = '';
  const starts = rows.map((row) => { const at = seen.length; seen += row.replace(/\s+/g, ''); return at; });
  const from = wanted ? seen.lastIndexOf(wanted) : -1;
  // When the screen ends with the text, its last row is no prompt, whatever it looks like: `$ npm test`.
  const isTextLast = from >= 0 && from + wanted.length === seen.length;
  if (!isTextLast && (looksLikePlainShellPrompt(rows.join('\n')) || isShellRow(rows[last], isFramed(last)))) return true;
  if (from < 0) return false;
  let at = last;
  while (starts[at] > from) at -= 1;
  let col = 0;
  for (let left = from - starts[at]; left > 0; col += 1) if (/\S/.test(rows[at][col])) left -= 1;
  return isShellRow(rows[at].slice(0, col), isFramed(at), true);
}

export function looksLikePlainShellPrompt(text: string): boolean {
  const visible = stripTerminalControls(text || '').trimEnd();
  if (!visible) return false;
  const tail = visible.split(/\r?\n/).slice(-4).join('\n');
  return /(?:^|\n)\s*PS\s+[^>\n]+>\s*$/i.test(tail)
    || /(?:^|\n)\s*PS\s+[\s\S]{1,500}>\s*$/i.test(tail)
    || /(?:^|\n)\s*[A-Za-z]:\\[^>\n]+>\s*$/.test(tail)
    // A lone `>` is the Claude/Codex agent INPUT prompt, not a shell prompt;
    // matching it makes the broker keep re-injecting the CLI start command into
    // an already-running agent. Only `>>`+ (PowerShell continuation) counts here.
    || /(?:^|\n)\s*(?:[$#]|>{2,})\s*$/.test(tail);
}
