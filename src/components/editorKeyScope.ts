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

interface SelfSavingEditor {
  path: string;
  root: () => HTMLElement | null;
  save: () => void;
}
const mountedEditors = new Set<SelfSavingEditor>();

/** Called by the editors above while mounted (useEditorSave). Returns the unregister function. */
export function registerSelfSavingEditor(editor: SelfSavingEditor): () => void {
  mountedEditors.add(editor);
  return () => { mountedEditors.delete(editor); };
}

/**
 * Why a Save wrote nothing: the file has not been read yet, it is unclear which one is meant, or
 * the editor panel is hidden (these editors hold their document only while they are shown).
 */
export type SaveSkipped = 'notLoaded' | 'several' | 'notShown';

interface ActiveFile {
  path?: string;
  kind?: string;
  loaded?: boolean;
  modified?: boolean;
}

interface SaveOptions {
  notify?: (reason: SaveSkipped) => void;
  /** Whether the app has read the file at `path`. */
  isLoaded?: (path: string) => boolean;
}

const savesItself = (file: ActiveFile | undefined) => SELF_SAVING_EDITORS.has(file?.kind ?? '');

/** Until the app has read a file its editor shows an empty document, which must not replace it. */
const isUnread = (file: ActiveFile | undefined) => file?.loaded === false && (savesItself(file) || !file.modified);

/** Why the active file has no editor: the panel is hidden, or it is still loading the editor. */
const whyNoEditor = (): SaveSkipped => (document.querySelector('.editor-area') ? 'notLoaded' : 'notShown');

function saveTheOne(editors: SelfSavingEditor[], { notify, isLoaded }: SaveOptions): void {
  if (editors.length > 1) notify?.('several');
  else if (!editors.length) notify?.(whyNoEditor());
  else if (isLoaded?.(editors[0].path) === false) notify?.('notLoaded');
  else editors[0].save();
}

/**
 * Save from a menu (command palette): the active file, wherever the focus is. When it is open in
 * two split panes, the view in the active pane is meant.
 */
export function saveActiveFile(activeFile: ActiveFile | undefined, save: () => void, options: SaveOptions = {}): void {
  if (isUnread(activeFile)) options.notify?.('notLoaded');
  else if (savesItself(activeFile)) {
    const views = [...mountedEditors].filter((e) => e.path === activeFile?.path);
    const inActivePane = views.filter((e) => e.root()?.closest('.editor-split-pane.focused'));
    saveTheOne(inActivePane.length ? inActivePane : views, options);
  } else save();
}

/**
 * Global Cmd/Ctrl+S (`file.save`). The app's save skips the files of the editors above, and a
 * handled shortcut is stopped before their own window listeners see it. Returning `false`
 * leaves the key to that listener, but only when exactly one will take it: focus inside such
 * an editor, or nowhere (<body>, e.g. after a click on a ribbon tab) while its document is the
 * active file. With two of them on screen an unfocused save would write both, so neither gets
 * it. With the focus on the editor panel's own controls (tabs, toolbar, the file list of a
 * split pane) the editor they belong to is saved directly.
 */
export function runFileSaveShortcut(
  activeFile: ActiveFile | undefined,
  save: () => void,
  options: SaveOptions = {},
): false | void {
  const focused = document.activeElement === document.body ? null : document.activeElement;
  const unread = isUnread(activeFile);
  if (focused?.closest(ANY_SELF_SAVING_EDITOR) && !(unread && savesItself(activeFile))) return false;
  if (unread) {
    options.notify?.('notLoaded');
    return;
  }

  if (focused) {
    const pane = focused.closest('.editor-split-pane');
    const panel = pane ?? focused.closest('.editor-area');
    const editors = [...mountedEditors].filter((e) => {
      const root = e.root();
      return !!root && !!panel?.contains(root) && (!!pane || e.path === activeFile?.path);
    });
    if (editors.length) {
      saveTheOne(editors, options);
      return;
    }
    if (panel && savesItself(activeFile) && (!pane || pane.querySelector(ANY_SELF_SAVING_EDITOR))) {
      options.notify?.('notLoaded');
      return;
    }
  } else if (savesItself(activeFile)) {
    const open = document.querySelectorAll(ANY_SELF_SAVING_EDITOR);
    if (open.length === 1 && open[0].matches(SELF_SAVING_EDITORS.get(activeFile?.kind ?? '')!)) return false;
    options.notify?.(open.length > 1 ? 'several' : whyNoEditor());
    return;
  }
  save();
}
