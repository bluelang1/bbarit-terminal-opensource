// Decides which submitted line XTerminal's sendToPty keeps in the prompt library, which is stored
// until the user deletes it. The same line names the task-complete toast and the harness tab.
//
// Shell tabs follow the last-command rule (lastCommand.ts): a line counts only when the terminal
// echoed it on the cursor row, so an answer to a no-echo prompt (sudo, ssh, `read -s`) is dropped,
// and keys typed into a full-screen program are ignored. One difference: a row that merely
// contains "password" (`cat password.txt`, a folder name) is fine here; only a row that asks for
// one is not.
//
// Agent tabs keep every typed prompt, because an agent draws its input box where and how it wants
// and the cursor row proves nothing. The exception is a row that asks for a password.

import { isEchoedOnRow, SECRET_PROMPT, squash } from './lastCommand';

export interface CaptureScreen {
  /** An agent TUI runs in the tab (not a tab whose agent has exited to the shell). */
  agent: boolean;
  alternateBuffer: boolean;
  /** Logical line under the cursor; null when it cannot be read. */
  row: string | null;
  /** lastCommand's view of the line, which also sees pastes and recalls that skip sendToPty. */
  pending: { text: string; unknown: boolean };
}

export interface CapturedLine {
  /** The line to keep, or '' for nothing. */
  cmd: string;
  /**
   * Shell text that arrived in one write with its newline, so its echo cannot be on screen yet:
   * once it had time to arrive, keep `visibleCommand(checkLater, <the row it was written on>)`.
   */
  checkLater?: string;
}

/** Time for the echo of a line pasted with its newline to reach the screen. */
export const ECHO_WAIT_MS = 400;

const PASSWORD_QUESTION = new RegExp(`(?:${SECRET_PROMPT.source}).*[:：?][\\s*•●]*$`, 'i');

/** The row, apart from the text typed on it, asks for a password. */
function asksForPassword(text: string, row: string): boolean {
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

/**
 * Enter with nothing typed through sendToPty. Kept only when the user did fill the line: a paste
 * that skips sendToPty (menu, native paste event) that is visible on the row, or, in a shell, a
 * recalled or completed command read from the row. A plain Enter or a menu choice keeps nothing.
 */
function lineFilledElsewhere({ agent, row, pending }: CaptureScreen): string {
  if (row == null) return '';
  if (!pending.unknown) return pending.text.includes('\n') ? '' : visibleCommand(pending.text.trim(), row);
  if (agent || asksForPassword('', row)) return '';
  return row.trim().match(/(?:[%$>›❯]\s*)(.+)/)?.[1].trim() ?? '';
}

export function createLibraryCapture() {
  let buffer = '';
  return {
    /** The input line was cleared by a button. */
    clear() { buffer = ''; },
    /** One write on its way to the PTY, before it is written. A result means Enter was in it. */
    feed(data: string, readScreen: () => CaptureScreen): CapturedLine | null {
      const submits = /[\r\n]/.test(data);
      const screen = readScreen();
      if (screen.alternateBuffer && !screen.agent) {
        buffer = '';
        return submits ? { cmd: '' } : null;
      }
      if (!submits) {
        if (data === '\x7f' || data === '\b') buffer = buffer.slice(0, -1);
        else if (data === '\x15' || data === '\x03') buffer = '';
        else if (data.length > 0 && data.charCodeAt(0) >= 32) buffer += data;
        return null;
      }
      // Text and newline can share a write (a pasted line, a dropped image path).
      const sameWrite = data.split(/[\r\n]/)[0];
      const typed = (buffer + sameWrite).trim();
      buffer = '';
      if (!typed) return { cmd: lineFilledElsewhere(screen) };
      if (screen.agent) return { cmd: screen.row != null && asksForPassword(typed, screen.row) ? '' : typed };
      if (sameWrite) return { cmd: '', checkLater: typed };
      return { cmd: visibleCommand(typed, screen.row) };
    },
  };
}
