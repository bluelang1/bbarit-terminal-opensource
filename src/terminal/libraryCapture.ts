// Decides which submitted line XTerminal may keep or forward: the prompt library (stored until the
// user deletes it), the task-complete toast, the harness tab title and the chat mirrors. One rule
// for all of them: text the terminal never showed is dropped (echoCheck.ts).
//
// Shell tabs: the text must be on the cursor's line, and keys typed into a full-screen program are
// ignored. Agent tabs: the text must be anywhere on the screen, now or a moment after Enter,
// because an agent draws its input box where it wants and sometimes late. That also covers an
// agent tab whose agent has quit to the shell without telling us. In both, a row that asks for a
// password keeps nothing.

import { asksForPassword, visibleCommand, visibleOnScreen } from './echoCheck';

export interface CaptureScreen {
  /** An agent TUI runs in the tab (not a tab whose agent reported its exit to the shell). */
  agent: boolean;
  alternateBuffer: boolean;
  /** Logical line under the cursor; null when it cannot be read. */
  row: string | null;
  /** All rows on screen; null when they cannot be read. */
  screen: string | null;
  /** lastCommand's view of the line: follows cursor edits and pastes that skip sendToPty. */
  pending: { text: string; unknown: boolean };
}

/** What the terminal shows some time after Enter. `line` is the line the text was written on. */
export interface LaterScreen {
  line: string | null;
  screen: string | null;
}

export interface CapturedLine {
  /** The line to keep, or '' for nothing (yet, when `recheck` is set). */
  cmd: string;
  /** The line was recalled or pasted from a menu, not typed. */
  untyped?: boolean;
  /** The text was not on screen yet: ask again later with what is there by then. */
  recheck?: (later: LaterScreen) => string;
}

/** Keys that fill the line from elsewhere: ↑/↓, Ctrl+P/N/R, Tab. */
// eslint-disable-next-line no-control-regex
const RECALL_KEY = /^(?:\x1b\[(?:1;\d+)?[AB]|\x1bO[AB]|[\x10\x0e\x12\t])$/;
const MENU_ROW = /^\d+[.)]\s/;

/** The command on a row after its prompt sign, for lines whose text only the screen knows. */
function rowCommand(row: string | null): string {
  if (row == null || asksForPassword('', row)) return '';
  // 프롬프트 기호 제거 ($ % > 등)
  const cmd = row.trim().match(/(?:[%$>›❯]\s*)(.+)/)?.[1].trim() ?? '';
  return MENU_ROW.test(cmd) ? '' : cmd;
}

export function createLibraryCapture() {
  let buffer = '';
  let recalled = false;
  const clear = () => { buffer = ''; recalled = false; };

  const judge = (typed: string, sameWrite: boolean, multiline: boolean, fromElsewhere: boolean, now: CaptureScreen): CapturedLine => {
    const { agent, row, pending } = now;
    // Exact after cursor edits. A newline in it means a paste of several lines, or a prompt an
    // agent tab already submitted.
    const edited = pending.unknown || pending.text.includes('\n') ? '' : pending.text.trim();
    if (!typed) {
      if (fromElsewhere) return { cmd: rowCommand(row), untyped: true };
      if (!agent) return { cmd: visibleCommand(edited, row), untyped: true };
      return { cmd: row != null && !asksForPassword(edited, row) && visibleOnScreen(edited, now.screen) ? edited : '', untyped: true };
    }
    if (agent) {
      if (row != null && asksForPassword(typed, row)) return { cmd: '' };
      const recheck = ({ screen }: Pick<LaterScreen, 'screen'>) => (
        visibleOnScreen(typed, screen, multiline) ? typed : visibleOnScreen(edited, screen) ? edited : ''
      );
      const cmd = recheck(now);
      return cmd ? { cmd } : { cmd, recheck };
    }
    // Text and Enter in one write: its echo cannot be here yet.
    if (sameWrite) return { cmd: '', recheck: ({ line }) => visibleCommand(typed, line) };
    // A recalled or completed line holds more than the keys typed; the row has all of it. Those
    // keys must be on it, or the row is only the prompt of a no-echo question.
    const start = Array.from(typed).slice(0, 3).join('');
    const whole = fromElsewhere && visibleCommand(start, row) ? rowCommand(row) : '';
    if (whole) return { cmd: whole };
    // Keys typed in order match the row as they are; after ← or Ctrl+W only the tracked line does.
    const inOrder = !!row?.includes(typed);
    return { cmd: (!inOrder && visibleCommand(edited, row)) || visibleCommand(typed, row) };
  };

  return {
    /** The input line was cleared by a button. */
    clear,
    /** One write on its way to the PTY, before it is written. A result means Enter was in it. */
    feed(data: string, readScreen: () => CaptureScreen): CapturedLine | null {
      const submits = /[\r\n]/.test(data);
      const now = readScreen();
      if (now.alternateBuffer && !now.agent) {
        clear();
        return submits ? { cmd: '' } : null;
      }
      if (!submits) {
        if (data === '\x7f' || data === '\b') buffer = buffer.slice(0, -1);
        else if (data === '\x15' || data === '\x03') clear();
        else if (RECALL_KEY.test(data)) recalled = true;
        else if (data.length > 0 && data.charCodeAt(0) >= 32) buffer += data;
        return null;
      }
      // Text and newline can share a write (a pasted line, a dropped image path).
      const lines = data.split(/[\r\n]/);
      const typed = (buffer + lines[0]).trim();
      const fromElsewhere = recalled;
      clear();
      return judge(typed, !!lines[0], lines.slice(1).some((l) => l.trim()), fromElsewhere, now);
    },
  };
}
