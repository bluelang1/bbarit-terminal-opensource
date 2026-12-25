// Window-level editor shortcut handlers must not steal keys typed into another
// surface (terminal, chat input, another editor pane). Focus on <body> counts as
// the editor's own — grid/canvas clicks leave nothing focused.
export function focusOutsideEditor(root: HTMLElement | null, e: Event): boolean {
  const active = document.activeElement;
  const el = active && active !== document.body ? active : e.target;
  if (!(el instanceof HTMLElement) || el === document.body) return false;
  return !root || !root.contains(el);
}

/**
 * Global Cmd/Ctrl+S (`file.save`). The app's save skips Word files, and a handled shortcut
 * is stopped before the Word editor's own window listener sees it. Returning `false` leaves
 * the key to that listener, but only when it will take it: focus inside the Word editor, or
 * nowhere (<body>, e.g. after a click on a ribbon tab) while its document is the active file.
 * With two Word editors on screen an unfocused save would write both, so neither gets it.
 */
export function runFileSaveShortcut(activeKind: string | undefined, save: () => void): false | void {
  const active = document.activeElement;
  const wordTakesIt = active && active !== document.body
    ? !!active.closest('.docx-editor')
    : activeKind === 'docx' && document.querySelectorAll('.docx-editor').length === 1;
  if (wordTakesIt) return false;
  save();
}
