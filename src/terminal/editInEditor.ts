// "Edit input in editor" button of the terminal strip: the Ctrl+G key press, which makes the
// agent open its current prompt in $VISUAL / $EDITOR.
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

/** One raw byte, no Enter. The gate sends control keys unwrapped, like a key press. */
export function sendEditInEditor(terminalId: string) {
  return queueButtonInput(terminalId, EDIT_IN_EDITOR_KEY, { submit: false });
}
