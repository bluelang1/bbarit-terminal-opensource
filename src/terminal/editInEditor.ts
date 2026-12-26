// "Edit input in editor" button of the terminal strip: the Ctrl+G key press, which makes the
// agent open its current prompt in $VISUAL / $EDITOR.
import { invoke } from '@tauri-apps/api/core';
import { queueButtonInput } from './buttonInput';

export const EDIT_IN_EDITOR_KEY = '\x07';
/** Control on macOS too, not Cmd. */
export const EDIT_IN_EDITOR_SHORTCUT = 'ctrl+g';

/**
 * CLIs whose own docs or source give Ctrl+G as the default key for this (checked 2026-12):
 * Claude Code (chat:externalEditor), Codex (tui keymap open_external_editor), Gemini CLI
 * (input.openExternalEditor), pi (app.editor.external). Add others only after checking.
 */
const CTRL_G_CLIS = new Set(['claude', 'codex', 'gemini', 'pi']);

export function canEditInputInEditor(cliType: string | undefined): boolean {
  return cliType !== undefined && CTRL_G_CLIS.has(cliType);
}

/**
 * Sent on `window` with the message as `detail`; App.tsx shows it as a toast, a popped-out window
 * with TerminalNoticeToast.
 */
export const TERMINAL_NOTICE_EVENT = 'octo-terminal-notice';

/** How long a click waits for the answer who is in front. */
export const SHELL_LOOK_MS = 400;
/** A second click within this time is the second half of a double click. */
export const EDIT_IN_EDITOR_REPEAT_MS = 500;

/**
 * Who has the foreground of the tab's terminal (share/foreground.rs).
 * - shell: the tab's own shell, so no agent is there to take the key.
 * - other: a program, or Windows, which cannot look (always answers null).
 * - unchecked: an error, no answer in time, or null on a system that can look (the lookup
 *   failed). It may be the shell, so the key must not be sent.
 */
export type InFront = 'shell' | 'other' | 'unchecked';

function isWindows(): boolean {
  try { return navigator.platform.toUpperCase().includes('WIN'); } catch { return false; }
}

export function lookInFront(terminalId: string): Promise<InFront> {
  return Promise.race([
    invoke<boolean | null>('terminal_shell_in_front', { terminalId }).then(
      (shell): InFront => (shell === true ? 'shell' : shell === false || isWindows() ? 'other' : 'unchecked'),
      (): InFront => 'unchecked',
    ),
    new Promise<InFront>((resolve) => { setTimeout(() => resolve('unchecked'), SHELL_LOOK_MS); }),
  ]);
}

/** One raw byte, no Enter. The gate sends control keys unwrapped, like a key press. */
export function sendEditInEditor(terminalId: string) {
  return queueButtonInput(terminalId, EDIT_IN_EDITOR_KEY, { submit: false });
}
