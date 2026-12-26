// "Edit input in editor" button of the terminal strip: the Ctrl+G key press, which makes the
// agent open its current prompt in $VISUAL / $EDITOR.
import { invoke } from '@tauri-apps/api/core';
import { queueButtonInput } from './buttonInput';
import { orNullAfter } from './linkMenu';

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

/** Sent on `window` with the message as `detail`; App.tsx shows it as a toast. */
export const TERMINAL_NOTICE_EVENT = 'octo-terminal-notice';

/** How long a click waits for the answer who is in front. */
export const SHELL_LOOK_MS = 400;

/**
 * The tab's own shell is in the foreground of its terminal (share/foreground.rs), so no agent is
 * there to take the key. False also when nobody can tell: on Windows, outside Tauri, after an error
 * or without an answer in time.
 */
export async function isShellInFront(terminalId: string): Promise<boolean> {
  try {
    return await orNullAfter(invoke<boolean | null>('terminal_shell_in_front', { terminalId }), SHELL_LOOK_MS) === true;
  } catch {
    return false;
  }
}

/** One raw byte, no Enter. The gate sends control keys unwrapped, like a key press. */
export function sendEditInEditor(terminalId: string) {
  return queueButtonInput(terminalId, EDIT_IN_EDITOR_KEY, { submit: false });
}
