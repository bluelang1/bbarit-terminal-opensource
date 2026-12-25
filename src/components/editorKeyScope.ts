// Window-level editor shortcut handlers must not steal keys typed into another
// surface (terminal, chat input, another editor pane). Focus on <body> counts as
// the editor's own — grid/canvas clicks leave nothing focused.
export function focusOutsideEditor(root: HTMLElement | null, e: Event): boolean {
  const active = document.activeElement;
  const el = active && active !== document.body ? active : e.target;
  if (!(el instanceof HTMLElement) || el === document.body) return false;
  return !root || !root.contains(el);
}

/** Editors that write their own file on Cmd/Ctrl+S (window listener): file kind -> root element. */
const SELF_SAVING_EDITORS = new Map([
  ['docx', '.docx-editor'],
  ['xlsx', '.xlsx-editor'],
  ['pptx', '.px-editor'],
  ['pdf', '.pdf-editor'],
]);
const ANY_SELF_SAVING_EDITOR = [...SELF_SAVING_EDITORS.values()].join(',');

/**
 * Global Cmd/Ctrl+S (`file.save`). The app's save skips the files of the editors above, and a
 * handled shortcut is stopped before their own window listeners see it. Returning `false`
 * leaves the key to that listener, but only when exactly one will take it: focus inside such
 * an editor, or nowhere (<body>, e.g. after a click on a ribbon tab) while its document is the
 * active file. With two of them on screen an unfocused save would write both, so neither gets
 * it. Until the app has read the file (`loaded: false`) the editor shows an empty document,
 * which must not replace the file.
 */
export function runFileSaveShortcut(
  activeFile: { kind?: string; loaded?: boolean } | undefined,
  save: () => void,
): false | void {
  const rootSelector = SELF_SAVING_EDITORS.get(activeFile?.kind ?? '');
  if (!(rootSelector && activeFile?.loaded === false)) {
    const focused = document.activeElement;
    if (focused && focused !== document.body) {
      if (focused.closest(ANY_SELF_SAVING_EDITOR)) return false;
    } else if (rootSelector) {
      const open = document.querySelectorAll(ANY_SELF_SAVING_EDITOR);
      if (open.length === 1 && open[0].matches(rootSelector)) return false;
    }
  }
  save();
}
