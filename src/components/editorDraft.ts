import { createElement, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';

/**
 * Unsaved edits of an editor that is not shown. The Word, Excel, PowerPoint and PDF editors hold
 * their document themselves and unmount when another tab, the terminal or another pane takes
 * their place. The document they had is kept here, in memory only, until the file is shown
 * again, saved or closed.
 *
 * A draft only brings back edits that would be lost otherwise. It never replaces what another
 * view saved: such a draft is dropped, and the user is told (`useDroppedDraftNotice`). A file has
 * one draft: of two views left with edits of their own, the later one's stay, and the user is told.
 */

/** Edits that build on each other: those of a view, and of the view that starts from its draft. */
interface EditLine {
  /** Another view wrote its own edits to the file since, and these are not based on them. */
  outdated?: boolean;
}

/** Stands for a view after it is gone, so that nothing has to hold the view itself. */
export interface ViewId {
  line: EditLine;
}

/** One mounted editor. The same file can be shown by several (split panes). */
export interface EditorView {
  /** Use `idOf`. */
  id?: ViewId;
  path: string;
  content: string;
  modified: boolean;
  /** Another view wrote the file, and this one has not loaded that content yet. */
  stale: boolean;
  /** It had no edits when its running (or last) save began. */
  savesNoEdits?: boolean;
  /** The app is about to hand `savedBase64` over; this view is not to load it. */
  keep?: (savedBase64: string) => void;
  onModifiedChange?: (modified: boolean) => void;
  /** The draft this view started from. */
  draft?: object;
  /** An edit that is not in the document yet, such as the text of a cell being typed. */
  pending?: boolean;
  /** The document as it is now, or null while it is not loaded. `leaving`: with the pending edit. */
  snapshot?: (leaving: boolean) => object | null;
  /** The document as it is now was written to the file: it has no unsaved edits any more. */
  markSaved?: () => void;
  /**
   * Frees what a draft of this view holds, once nobody will show it again. Outlives the view:
   * must not be created in the component, whose variables it would keep.
   */
  disposeDraft?: (path: string, document: object) => void;
  /** Its document was handed over as a draft. */
  left?: boolean;
}

interface Draft {
  document: object;
  from: ViewId;
  /** The path of the view that left it. */
  path: string;
  dispose: EditorView['disposeDraft'];
  /** Who is about to show it. */
  taker?: DraftHost;
}

interface DraftHost {
  path: string;
  /** Show this draft, or the file if there is none. */
  take: (draft?: Draft) => void;
}

/** Edits were dropped because another view `saved` the file, or left newer edits of its own (`edited`). */
type DroppedListener = (path: string, why: 'saved' | 'edited') => void;

export const editorViews = new Set<EditorView>();
export const editorDrafts = new Map<string, Draft>();
const hosts = new Set<DraftHost>();
const leftBy = new WeakMap<object, ViewId>();
const droppedListeners = new Set<DroppedListener>();

const idOf = (view: EditorView): ViewId => (
  view.id ??= { line: (view.draft && leftBy.get(view.draft)?.line) ?? {} }
);
const isDirty = (view: EditorView) => view.modified || !!view.pending;
export const isOutdated = (view: EditorView) => !!idOf(view).line.outdated;

/** Whether the file has unsaved edits, on screen or in a draft. */
export const hasUnsavedEdits = (path: string) => (
  editorDrafts.has(path) || [...editorViews].some((view) => view.path === path && view.modified)
);

function dropDraft(path: string): void {
  const draft = editorDrafts.get(path);
  if (!draft) return;
  editorDrafts.delete(path);
  draft.taker?.take();
  draft.dispose?.(draft.path, draft.document);
}

const tellDropped: DroppedListener = (path, why) => { for (const listener of droppedListeners) listener(path, why); };

/**
 * Whether two documents are equal, by value. When in doubt they are not: one notice too many is
 * better than edits lost without one. (So Word documents with images always differ: each view has
 * its own URLs for them.)
 */
function sameContent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const type = Object.getPrototypeOf(a);
  if (type !== Object.getPrototypeOf(b) || (type !== Object.prototype && type !== Array.prototype)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.hasOwn(b, key) && sameContent(a[key as never], b[key as never]));
}

/** For the app: `notify` tells the user that unsaved edits of a view that is gone were dropped. */
export function useDroppedDraftNotice(notify: DroppedListener): void {
  useEffect(() => {
    droppedListeners.add(notify);
    return () => { droppedListeners.delete(notify); };
  }, [notify]);
}

/** Gives the draft of the file to one host, and to no other. */
function giveDraft(host: DraftHost): void {
  const draft = editorDrafts.get(host.path);
  if (!draft || draft.taker) return;
  draft.taker = host;
  host.take(draft);
}

/** Lets a view that is on screen without edits of its own show the draft of the file. */
function offerDraft(path: string): void {
  if (editorDrafts.get(path)?.from.line.outdated) return;
  if ([...editorViews].some((view) => view.path === path && isDirty(view))) return;
  const host = [...hosts].find((one) => one.path === path);
  if (host) giveDraft(host);
}

/**
 * A view goes away: its unsaved edits become the draft of `path`, unless another view has saved
 * its own in the meantime. `saving`: a save that may be writing these edits is still running.
 */
export function leaveDraft(view: EditorView, path = view.path, saving = false): void {
  // A stale view must not write the file (`beginSave`), so its document must not come back either.
  if (view.left || view.stale || !isDirty(view)) return;
  if (isOutdated(view) && !saving) {
    view.modified = false;
    view.pending = false;
    tellDropped(path, 'saved');
    view.onModifiedChange?.(hasUnsavedEdits(path) || hasUnsavedEdits(view.path));
    return;
  }
  const document = view.snapshot?.(true);
  if (!document) return;
  view.left = true;
  const other = editorDrafts.get(path);
  if (other && other.from.line !== idOf(view).line && !sameContent(other.document, document)) {
    // Later, because the file may be closing, and then the user gave up all its edits.
    queueMicrotask(() => { if (hasUnsavedEdits(path)) tellDropped(path, 'edited'); });
  }
  dropDraft(path);
  editorDrafts.set(path, { document, from: idOf(view), path: view.path, dispose: view.disposeDraft });
  leftBy.set(document, idOf(view));
  if (!view.modified) view.onModifiedChange?.(true);
  // Later, because the view may only be hidden for a moment and take its draft back.
  queueMicrotask(() => offerDraft(path));
}

/** The view is (again) on screen: what it left, or starts from, is no draft any more. */
export function enterView(view: EditorView): void {
  const id = idOf(view);
  view.left = false;
  editorViews.add(view);
  const draft = editorDrafts.get(view.path);
  if (draft && (draft.from === id || draft.document === view.draft)) editorDrafts.delete(view.path);
}

/** The view is gone. A save of it may still run, which holds the view: free the rest. */
export function forgetView(view: EditorView): void {
  view.draft = undefined;
  view.snapshot = undefined;
  view.markSaved = undefined;
  view.disposeDraft = undefined;
  view.onModifiedChange = undefined;
  view.keep = undefined;
}

/** A save of the view begins. False: it must not write, because it shows an older file (`stale`). */
export function beginSave(view: EditorView): boolean {
  view.savesNoEdits = !isDirty(view);
  return !view.stale;
}

/** The view shows what is in the file now; its next edits are based on that. */
export function startFromFile(view: EditorView): void {
  view.stale = false;
  idOf(view).line = {};
}

/**
 * `self` wrote the file at `path`; call it while `self` is still marked as it was before. Edits
 * of other views are not in what was written, so they must not come back over it: a draft is
 * dropped now, and a view on screen keeps its edits only as long as it stays there. A view without
 * edits is not `outdated`: it loads what was written if that is new to it (`stale`).
 * `unchanged`: the file had this very content already. `stillModified`: `self` has edits that were
 * not written.
 */
export function fileWritten(self: EditorView, path: string, unchanged: boolean, stillModified: boolean): void {
  const own = path === self.path;
  const { line } = idOf(self);
  if (own) line.outdated = false;
  // It wrote what the file had: there is nothing to protect from the edits of others. Edits it got
  // during the save are not in the file; the next save writes them.
  if (own && (unchanged || !isDirty(self) || (stillModified && self.savesNoEdits))) {
    // Later, because `self` is still to be marked: it may have been edited during the save.
    queueMicrotask(() => offerDraft(path));
    return;
  }
  const draft = editorDrafts.get(path);
  if (draft && draft.from.line !== line) {
    dropDraft(path);
    tellDropped(path, 'saved');
  }
  for (const view of editorViews) {
    if (view !== self && view.path === path && isDirty(view) && idOf(view).line !== line) idOf(view).line.outdated = true;
  }
}

/** The saves of an outdated view are over, and none of them wrote its draft. */
export function dropOutdatedDraft(path: string): boolean {
  if (!editorDrafts.get(path)?.from.line.outdated) return false;
  dropDraft(path);
  tellDropped(path, 'saved');
  return true;
}

/** A view that is gone wrote all its edits to the file. */
export function releaseSavedDraft(view: EditorView): void {
  if (editorDrafts.get(view.path)?.from === idOf(view)) dropDraft(view.path);
}

/** Whether `view` shows the draft that `from` left, without any newer edit. */
export function showsUntouchedDraftOf(view: EditorView, from: EditorView): boolean {
  if (!view.draft || leftBy.get(view.draft) !== idOf(from) || view.pending) return false;
  const now = view.snapshot?.(false);
  return !!now && Object.entries(view.draft).every(([key, value]) => Object.is(value, now[key as keyof typeof now]));
}

/** For the app: closed files lose their drafts. Call it whenever the open files changed. */
export function releaseEditorDrafts(openPaths: Iterable<string>): void {
  const open = new Set(openPaths);
  for (const path of [...editorDrafts.keys()]) if (!open.has(path)) dropDraft(path);
}

/**
 * For the app: files were renamed or moved. Call it right before the open files get their new
 * paths; `rename` returns the new path, or the same one. An editor on screen is replaced by one
 * for the new path, so its edits move as well.
 */
export function moveEditorDrafts(rename: (path: string) => string): void {
  for (const [path, draft] of [...editorDrafts]) {
    const to = rename(path);
    if (to === path) continue;
    editorDrafts.delete(path);
    dropDraft(to);
    editorDrafts.set(to, { ...draft, taker: undefined });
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
  // A layout effect: it must run before the notice that `leaveDraft` puts off for closed files.
  useLayoutEffect(() => { releaseEditorDrafts(openFiles.map((file) => file.path)); }, [openFiles]);
}

/** How many files have a draft. */
export const heldDrafts = () => editorDrafts.size;

/**
 * Gives an editor the draft of its file as `draft` when it mounts. The editor starts from it,
 * marked as modified, instead of loading the content the app holds. When several views of the
 * file mount, one gets the draft and the others show the file.
 */
export function withEditorDraft<P extends { filePath: string }, D extends object>(
  Editor: ComponentType<P & { draft?: D }>,
): ComponentType<P> {
  return function EditorWithDraft(props: P) {
    const { filePath } = props;
    // With a draft around, nothing is shown until it is clear who gets it (before the first paint).
    const [shown, setShown] = useState<{ draft?: Draft; mount: number } | null>(
      () => (editorDrafts.has(filePath) ? null : { mount: 0 }),
    );
    const isNew = useRef(true);
    useLayoutEffect(() => {
      const host: DraftHost = {
        path: filePath,
        take: (draft) => setShown((prev) => (
          prev && prev.draft === draft ? prev : { draft, mount: (prev?.mount ?? 0) + 1 }
        )),
      };
      hosts.add(host);
      // Also a draft left in the same commit (a split was closed, the file moved to another pane).
      if (isNew.current) giveDraft(host);
      else offerDraft(filePath);
      setShown((prev) => prev ?? { mount: 0 });
      return () => {
        hosts.delete(host);
        const draft = editorDrafts.get(filePath);
        if (draft?.taker !== host) return;
        draft.taker = undefined; // gone before it could show the draft
        queueMicrotask(() => offerDraft(filePath));
      };
    }, [filePath]);
    useLayoutEffect(() => { if (shown) isNew.current = false; }, [shown]);
    if (!shown) return null;
    return createElement(Editor, { ...props, key: shown.mount, draft: shown.draft?.document as D | undefined });
  };
}
