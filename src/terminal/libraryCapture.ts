// Turns what a person types in a tab into submitted lines and hands each one to everything that
// keeps or forwards it: the prompt library (stored until the user deletes it), the task-complete
// toast, the harness tab title and the chat mirrors. Nothing gets a line the terminal did not show
// (lineWatch.ts, echoCheck.ts); the last command (lastCommand.ts) asks the same question.
//
// Shell tabs: keys typed into a full-screen program are ignored. A recalled or completed command
// is read from the line itself.

import { recalledLine, whenShown, type SubmittedLine } from './lineWatch';

/** The state of the line before an input is written (from feedTerminalInput). */
export interface LineInput {
  /** An agent TUI runs in the tab (not a tab whose agent reported its exit to the shell). */
  agent: boolean;
  alternateBuffer: boolean;
  /** The line as the last-command tracker has it: follows cursor edits and menu pastes. */
  text: string;
  cursor: number;
  /** A recall or completion changed the line; `text` is not what it holds. */
  unknown: boolean;
  /** A program took what was typed before; this input starts a new line. */
  startsOver?: boolean;
}

export interface LineSinks {
  /** Enter was pressed. The toast text and tab title follow only for the newest line. */
  submitted?: () => void;
  toast?: (cmd: string) => void;
  title?: (cmd: string) => void;
  library?: (cmd: string) => void;
  /** Linked chats. Gets typed lines only, not recalled ones or menu pastes. */
  mirror?: (cmd: string) => void;
}

/** Keys that fill the line from elsewhere: ↑/↓, Ctrl+P/N/R, Tab. */
// eslint-disable-next-line no-control-regex
const RECALL_KEY = /^(?:\x1b\[(?:1;\d+)?[AB]|\x1bO[AB]|[\x10\x0e\x12\t])$/;

/** At the end of a shell line these accept the suggestion after it: →, End, Ctrl+E, Ctrl+F, Alt+F. */
// eslint-disable-next-line no-control-regex
const ACCEPT_KEY = /^(?:\x1b\[(?:1;\d+)?[CF]|\x1bO[CF]|\x1bf|[\x05\x06])$/;

export function createLineCapture() {
  let buffer = '';
  let recalled = false;
  let newest = 0;
  const clear = () => { buffer = ''; recalled = false; };

  return {
    /** The input line was cleared by a button. */
    clear,
    /** One write on its way to the PTY, called before it is written. */
    feed(terminalId: string, data: string, input: LineInput, sinks: LineSinks): void {
      const submits = /[\r\n]/.test(data);
      const { agent } = input;
      if (input.startsOver) clear();
      if (!submits && !(input.alternateBuffer && !agent)) {
        if (data === '\x7f' || data === '\b') buffer = buffer.slice(0, -1);
        else if (data === '\x15' || data === '\x03') clear();
        else if (RECALL_KEY.test(data)) recalled = true;
        else if (ACCEPT_KEY.test(data)) recalled ||= !agent && input.cursor === input.text.length;
        else if (data.length > 0 && data.charCodeAt(0) >= 32) buffer += data;
        return;
      }
      // Text and newline can share a write (a pasted line, the input bar, a dropped image path).
      const lines = data.split(/[\r\n]/);
      const typed = buffer + lines[0];
      const fromElsewhere = recalled || input.unknown;
      clear();
      if (!submits) return;
      const line = ++newest;
      sinks.submitted?.();
      if (input.alternateBuffer && !agent) return;

      const untyped = !typed.trim();
      const keep = (text: string) => {
        const cmd = text.trim();
        if (!cmd) return;
        if (line === newest) {
          sinks.toast?.(cmd);
          if (cmd.length >= 2) sinks.title?.(cmd);
        }
        if (cmd.length >= 3) sinks.library?.(cmd);
        if (!untyped) sinks.mirror?.(cmd);
      };
      if (fromElsewhere && (untyped || !agent)) {
        const whole = lines[0] ? '' : recalledLine(terminalId, agent);
        keep(whole);
        // Nothing was accepted by → or End: the line is still what was typed.
        if (whole || input.unknown || untyped) return;
      }

      const common = { agent, oneWrite: !!lines[0], multiline: lines.slice(1).some((l) => l.trim()) };
      const checks: SubmittedLine[] = [];
      // Exact after cursor edits. With a newline in it, it is a paste of several lines or holds
      // prompts an agent tab already submitted.
      if (!input.unknown && !input.text.includes('\n') && (!lines[0] || input.cursor === input.text.length)) {
        checks.push({ ...common, text: input.text + lines[0], cursor: input.cursor + lines[0].length });
      }
      if (agent) checks.push({ ...common, text: typed });
      whenShown(terminalId, checks, keep);
    },
  };
}
