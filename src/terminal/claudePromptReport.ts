// The bundled Claude Code UserPromptSubmit hook reports every prompt exactly as Claude received
// it through the local bridge (POST /api/claude-prompt → Tauri event `claude-prompt-reported`).
// It becomes a row of the tab's request history. docs/CLAUDE_SESSION_HOOK.md
// It is also the proof that the text left the input box (inputBox.ts, docs/AGENT_INPUT_GATE.md).
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { promptReported } from './inputBox';
import { takeAutomaticInput } from './inputGate';
import { pastedText, recordHostPrompt } from './requestHistory';

export const CLAUDE_PROMPT_REPORTED_EVENT = 'claude-prompt-reported';

export interface ClaudePromptReport {
  terminalId: string;
  prompt: string;
  /** `prompt` is only the beginning of what was submitted. */
  truncated?: boolean;
}
type MaybeReport = Partial<ClaudePromptReport> | null | undefined;

/** With the prompt as it was typed: a long text comes in a wrapper. */
function readReport(report: MaybeReport) {
  if (typeof report?.terminalId !== 'string' || typeof report.prompt !== 'string') return null;
  const { terminalId, prompt } = report;
  const truncated = report.truncated === true;
  return { terminalId, prompt, truncated, typed: pastedText(prompt, truncated) ?? prompt };
}

/**
 * Add a reported prompt to its tab's history. `isOpenTab`: a late report may name a tab that was
 * just closed, and its history would have no tab to delete it with. Text the agent relay types
 * (it always starts with `<bbarit`) is a message between tabs, not a request.
 */
export function recordReportedPrompt(report: MaybeReport, isOpenTab: (terminalId: string) => boolean): void {
  const read = readReport(report);
  if (!read || !isOpenTab(read.terminalId)) return;
  const { terminalId, prompt, truncated, typed } = read;
  const automatic = takeAutomaticInput(terminalId, typed, truncated);
  promptReported(terminalId, { text: typed, truncated, isApps: automatic });
  if (typed.trimStart().startsWith('<bbarit')) return;
  recordHostPrompt(terminalId, prompt, { truncated, automatic });
}

function followReports(onReport: (report: ClaudePromptReport) => void): () => void {
  if (!isTauri()) return () => {};
  const listening = listen<ClaudePromptReport>(CLAUDE_PROMPT_REPORTED_EVENT, (e) => onReport(e.payload));
  listening.catch(() => { console.error('[RequestHistory] listen failed'); });
  return () => { void listening.then((unlisten) => unlisten()).catch(() => {}); };
}

/** Main window only: it alone writes the history. Returns the stop function. */
export function startClaudePromptHistory(isOpenTab: (terminalId: string) => boolean): () => void {
  return followReports((report) => recordReportedPrompt(report, isOpenTab));
}

/** A tab in a window of its own: only what the report says about its input box. */
export function followPromptsOf(terminalId: string): () => void {
  return followReports((report) => {
    const read = readReport(report);
    if (read?.terminalId === terminalId) promptReported(terminalId, { text: read.typed, truncated: read.truncated });
  });
}
