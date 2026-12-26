import { createElement, useEffect, useLayoutEffect, useState, type ComponentType } from 'react';

/**
 * Unsaved edits of an editor that is not shown. The Word, Excel, PowerPoint and PDF editors hold
 * their document themselves and unmount when another tab, the terminal or another pane takes
 * their place. The document they had is kept here, in memory only, until the file is shown
 * again, saved or closed.
 */

/** One mounted editor. The same file can be shown by several (split panes). */
export interface EditorView {
  path: string;
  content: string;
  modified: boolean;
  /** Another view wrote the file, and this one has not loaded that content yet. */
  stale: boolean;
  /** The app is about to hand `savedBase64` over; this view is not to load it. */
  keep: (savedBase64: string) => void;
  onModifiedChange?: (modified: boolean) => void;
  /** The draft this view started from. */
  draft?: object;
  /** An edit that is not in the document yet, such as the text of a cell being typed. */
  pending?: boolean;
  /** The document as it is now, or null while it is not loaded. `leaving`: with the pending edit. */
  snapshot?: (leaving: boolean) => object | null;
  /** The document as it is now was written to the file: it has no unsaved edits any more. */
  markSaved?: () => void;
  /** Frees what a draft of this view holds, once nobody will show it again. */
  disposeDraft?: (document: object) => void;
  /** Its document was handed over as a draft. */
  left?: boolean;
}

interface Draft {
  document: object;
  from: EditorView;
}

interface DraftHost {
  path: string;
  take: (draft: Draft) => void;
}

export const editorViews = new Set<EditorView>();
const drafts = new Map<string, Draft>();
const hosts = new Set<DraftHost>();
const leftBy = new WeakMap<object, EditorView>();

const isDirty = (view: EditorView) => view.modified || !!view.pending;

/** Whether the file has unsaved edits, on screen or in a draft. */
export const hasUnsavedEdits = (path: string) => (
  drafts.has(path) || [...editorViews].some((view) => view.path === path && view.modified)
);

function dropDraft(path: string): void {
  const draft = drafts.get(path);
  if (!draft) return;
  drafts.delete(path);
  draft.from.disposeDraft?.(draft.document);
}

/** Lets a view that is on screen without edits of its own show the draft of the file. */
function offerDraft(path: string, preferred?: DraftHost): void {
  const draft = drafts.get(path);
  if (!draft || [...editorViews].some((view) => view.path === path && isDirty(view))) return;
  (preferred ?? [...hosts].find((host) => host.path === path))?.take(draft);
}

/** A view goes away: its unsaved edits become the draft of `path`. */
export function leaveDraft(view: EditorView, path = view.path): void {
  // A stale view must not write the file (`isStale`), so its document must not come back either.
  if (view.left || view.stale || !isDirty(view)) return;
  const document = view.snapshot?.(true);
  if (!document) return;
  view.left = true;
  dropDraft(path);
  drafts.set(path, { document, from: view });
  leftBy.set(document, view);
  if (!view.modified) view.onModifiedChange?.(true);
  // Later, because the view may only be hidden for a moment and take its draft back.
  queueMicrotask(() => offerDraft(path));
}

/** The view is (again) on screen: what it left is no draft any more. */
export function reclaimDraft(view: EditorView): void {
  view.left = false;
  if (drafts.get(view.path)?.from === view) drafts.delete(view.path);
}

/** A view that is gone wrote all its edits to the file. */
export function releaseSavedDraft(view: EditorView): void {
  if (drafts.get(view.path)?.from === view) dropDraft(view.path);
}

/** Whether `view` shows the draft that `from` left, without any newer edit. */
export function showsUntouchedDraftOf(view: EditorView, from: EditorView): boolean {
  if (!view.draft || leftBy.get(view.draft) !== from || view.pending) return false;
  const now = view.snapshot?.(false);
  return !!now && Object.entries(view.draft).every(([key, value]) => Object.is(value, now[key as keyof typeof now]));
}

/** For the app: closed files lose their drafts. Call it whenever the open files changed. */
export function releaseEditorDrafts(openPaths: Iterable<string>): void {
  const open = new Set(openPaths);
  for (const path of [...drafts.keys()]) if (!open.has(path)) dropDraft(path);
}

/**
 * For the app: files were renamed or moved. Call it right before the open files get their new
 * paths; `rename` returns the new path, or the same one. An editor on screen is replaced by one
 * for the new path, so its edits move as well.
 */
export function moveEditorDrafts(rename: (path: string) => string): void {
  for (const [path, draft] of [...drafts]) {
    const to = rename(path);
    if (to === path) continue;
    drafts.delete(path);
    dropDraft(to);
    drafts.set(to, draft);
  }
  for (const view of [...editorViews]) {
    const to = rename(view.path);
    if (to !== view.path) leaveDraft(view, to);
  }
}

/**
 * For the app: the update of the open files after a rename or move on disk. Files and drafts go
 * through the same `rename`; a draft under a path that no open file has would be released.
 */
export function renameOpenFiles<T extends { path: string; name: string }>(
  rename: (path: string) => string,
  baseName: (path: string) => string,
): (files: T[]) => T[] {
  moveEditorDrafts(rename);
  return (files) => files.map((file) => {
    const path = rename(file.path);
    return path === file.path ? file : { ...file, path, name: baseName(path) || file.name };
  });
}

/** For the app: a draft lives as long as its file is open, whatever closed it. */
export function useEditorDrafts(openFiles: Array<{ path: string }>): void {
  useEffect(() => { releaseEditorDrafts(openFiles.map((file) => file.path)); }, [openFiles]);
}

/** How many files have a draft. */
export const heldDrafts = () => drafts.size;

/**
 * Gives an editor the draft of its file as `draft` when it mounts. The editor starts from it,
 * marked as modified, instead of loading the content the app holds.
 */
export function withEditorDraft<P extends { filePath: string }, D extends object>(
  Editor: ComponentType<P & { draft?: D }>,
): ComponentType<P> {
  return function EditorWithDraft(props: P) {
    const { filePath } = props;
    const [shown, setShown] = useState(() => ({ draft: drafts.get(filePath), mount: 0 }));
    const { draft } = shown;
    useLayoutEffect(() => {
      const host: DraftHost = {
        path: filePath,
        take: (next) => setShown((prev) => (prev.draft === next ? prev : { draft: next, mount: prev.mount + 1 })),
      };
      hosts.add(host);
      if (drafts.get(filePath) === draft) drafts.delete(filePath);
      // Left in the same commit (a split was closed, the file moved to another pane): start over.
      else offerDraft(filePath, host);
      return () => { hosts.delete(host); };
    }, [filePath, draft]);
    return createElement(Editor, { ...props, key: shown.mount, draft: draft?.document as D | undefined });
  };
}
