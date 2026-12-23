// The bundled Claude Code UserPromptSubmit hook reports every prompt exactly as Claude received
// it through the local bridge (POST /api/claude-prompt → Tauri event `claude-prompt-reported`).
// It becomes a row of the tab's request history. docs/CLAUDE_SESSION_HOOK.md
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { takeAutomaticInput } from './inputGate';
import { recordHostPrompt } from './requestHistory';

export const CLAUDE_PROMPT_REPORTED_EVENT = 'claude-prompt-reported';

export interface ClaudePromptReport {
  terminalId: string;
  prompt: string;
  /** `prompt` is only the beginning of what was submitted. */
  truncated?: boolean;
}

/**
 * Add a reported prompt to its tab's history. `isOpenTab`: a late report may name a tab that was
 * just closed, and its history would have no tab to delete it with. Text the agent relay types
 * (it always starts with `<bbarit`) is a message between tabs, not a request.
 */
export function recordReportedPrompt(
  report: Partial<ClaudePromptReport> | null | undefined,
  isOpenTab: (terminalId: string) => boolean,
): void {
  if (typeof report?.terminalId !== 'string' || typeof report.prompt !== 'string') return;
  const { terminalId, prompt } = report;
  if (!isOpenTab(terminalId) || prompt.trimStart().startsWith('<bbarit')) return;
  const truncated = report.truncated === true;
  recordHostPrompt(terminalId, prompt, { truncated, automatic: takeAutomaticInput(terminalId, prompt, truncated) });
}

/** Main window only: it alone writes the history. Returns the stop function. */
export function startClaudePromptHistory(isOpenTab: (terminalId: string) => boolean): () => void {
  if (!isTauri()) return () => {};
  const listening = listen<ClaudePromptReport>(CLAUDE_PROMPT_REPORTED_EVENT, (e) => recordReportedPrompt(e.payload, isOpenTab));
  listening.catch(() => { console.error('[RequestHistory] listen failed'); });
  return () => { void listening.then((unlisten) => unlisten()).catch(() => {}); };
}
