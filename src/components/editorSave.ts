import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  beginSave, dropOutdatedDraft, editorViews, enterView, fileWritten, forgetView, hasUnsavedEdits, isOutdated, leaveDraft,
  releaseSavedDraft, showsUntouchedDraftOf, startFromFile, type EditorView,
} from './editorDraft';
import { registerSelfSavingEditor } from './editorKeyScope';

export const WRITE_TIMEOUT_MS = 60_000;

/**
 * Writes the file of an editor. A write that never answers fails after a minute: the editor
 * reports it like any failed save, and the saves waiting behind it go on. Only the write is
 * timed, so a Save As dialog may stay open as long as the user likes.
 */
export async function writeEditorFile(path: string, base64Data: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`writing ${path} did not finish in time`)), WRITE_TIMEOUT_MS);
  });
  try {
    await Promise.race([invoke('write_file_base64', { path, base64Data }), tooLong]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one save at a time. A request that arrives while a save is running waits for it and
 * then saves whatever is newest; more requests of the same kind join the waiting one.
 */
export function createSaveQueue(onIdle?: () => void) {
  let tail: Promise<void> | null = null;
  const waiting = new Map<string, Promise<unknown>>();
  return function enqueue<R>(kind: string, save: () => Promise<R>): Promise<R> {
    const queued = waiting.get(kind);
    if (queued) return queued as Promise<R>;
    const start = () => { waiting.delete(kind); return save(); };
    let job: Promise<R>;
    if (tail) {
      // One task later: the state set by the finished save has to be rendered first.
      job = tail.then(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).then(start);
      waiting.set(kind, job);
    } else {
      job = start();
    }
    const settled = job.then(() => {}, () => {});
    tail = settled;
    void settled.then(() => {
      if (tail !== settled) return;
      tail = null;
      onIdle?.();
    });
    return job;
  };
}

/** One queue per file while it is being saved: the file may be open twice, or be opened again. */
const saveQueues = new Map<string, ReturnType<typeof createSaveQueue>>();

export function saveQueueFor(path: string): ReturnType<typeof createSaveQueue> {
  let queue = saveQueues.get(path);
  if (!queue) {
    queue = createSaveQueue(() => { saveQueues.delete(path); });
    saveQueues.set(path, queue);
  }
  return queue;
}

let cleanups = 0;
/** Runs `cleanup` once the saves of the file that are running or waiting now are done. */
export function afterSaves(path: string, cleanup: () => void): void {
  const queue = saveQueues.get(path);
  if (!queue) cleanup();
  else void queue(`cleanup ${cleanups += 1}`, async () => cleanup());
}

/** How many files have a save running or waiting. */
export const activeSaveQueues = () => saveQueues.size;

/**
 * The save of an editor that writes its own file: queued (see above), always the newest
 * `save`, and reachable by path for the app's Save commands (editorKeyScope.ts).
 */
export function useEditorSave<A extends unknown[], R>(
  filePath: string,
  rootRef: RefObject<HTMLElement | null>,
  save: (...args: A) => Promise<R>,
): (...args: A | []) => Promise<R> {
  const saveRef = useRef(save);
  useLayoutEffect(() => { saveRef.current = save; }, [save]);
  // Requests join only within one view: another view of the file has its own edits to write.
  const viewId = useId();

  const queuedSave = useCallback((...args: A | []) => (
    saveQueueFor(filePath)(viewId + JSON.stringify(args), () => saveRef.current(...(args as A)))
  ), [filePath, viewId]);

  useEffect(() => registerSelfSavingEditor({
    path: filePath,
    root: () => rootRef.current,
    save: () => { void queuedSave(); },
  }), [filePath, rootRef, queuedSave]);

  return queuedSave;
}

interface EditorViewOptions extends Pick<EditorView, 'draft' | 'pending' | 'snapshot' | 'markSaved' | 'disposeDraft'> {
  filePath: string;
  /** What the app hands to the editor. */
  content: string;
  modified: boolean;
  keep: (savedBase64: string) => void;
  onSaved?: (path: string, savedBase64?: string) => void;
  onModifiedChange?: (modified: boolean) => void;
}

/**
 * Keeps the views of one file apart. The app has one content and one modified mark per file, so
 * - the mark is set while any view, or a draft (editorDraft.ts), has unsaved edits, and
 * - when one view saves, a view with unsaved edits keeps what it shows; the others load the
 *   saved content and must not save (`startSave`) before they called `loaded`.
 * `written` is to be called after every successful write, in place of `onSaved`.
 * A view that goes away with unsaved edits leaves its `snapshot` as the draft of the file, unless
 * another view saved other edits meanwhile. `disposeDraft` must be defined outside the component.
 */
export function useEditorView({
  filePath, content, modified, keep, onSaved, onModifiedChange, draft, pending, snapshot, markSaved, disposeDraft,
}: EditorViewOptions) {
  const viewRef = useRef<EditorView>({ path: filePath, content, modified, stale: false, keep });
  useLayoutEffect(() => {
    Object.assign(viewRef.current, { path: filePath, content, modified, keep });
  }, [filePath, content, modified, keep]);
  useLayoutEffect(() => {
    Object.assign(viewRef.current, { draft, pending, snapshot, markSaved, disposeDraft, onModifiedChange });
  });
  useLayoutEffect(() => {
    const view = viewRef.current;
    enterView(view);
    return () => {
      const { path, onModifiedChange: mark } = view;
      const saving = saveQueues.has(path);
      editorViews.delete(view);
      leaveDraft(view, path, saving);
      // Whether the running saves write these edits after all shows when they are done.
      if (saving && isOutdated(view)) {
        afterSaves(path, () => { if (dropOutdatedDraft(path)) mark?.(hasUnsavedEdits(path)); });
      }
      forgetView(view);
    };
  }, []);

  useEffect(() => { onModifiedChange?.(hasUnsavedEdits(filePath)); }, [filePath, modified, onModifiedChange]);

  const written = useCallback((targetPath: string, savedBase64: string, stillModified: boolean) => {
    const self = viewRef.current;
    // In practice only an Excel file is ever "unchanged": Word, PowerPoint and PDF files differ
    // between two saves of the same document. That errs on the safe side: such a save counts as new content, so
    // older edits of other views do not come back over it, and the user is told.
    fileWritten(self, targetPath, isOwnSavedData(self.content, savedBase64), stillModified);
    self.modified = stillModified;
    if (!stillModified && targetPath === self.path) releaseSavedDraft(self);
    for (const view of editorViews) {
      if (view === self || view.path !== targetPath) continue;
      if (view.modified) {
        view.keep?.(savedBase64);
        // Shown again while this save was running: what was written is all this view has.
        if (!stillModified && showsUntouchedDraftOf(view, self)) {
          view.modified = false;
          view.markSaved?.();
        }
      } else if (!isOwnSavedData(view.content, savedBase64)) view.stale = true;
    }
    onSaved?.(targetPath, savedBase64);
    if (stillModified || hasUnsavedEdits(filePath)) onModifiedChange?.(true);
  }, [filePath, onSaved, onModifiedChange]);
  /** The view shows the content of the file, not a draft. */
  const loaded = useCallback(() => { startFromFile(viewRef.current); }, []);
  /** To be called once when a save begins; false: this view must not write the file. */
  const startSave = useCallback(() => beginSave(viewRef.current), []);
  /** Whether the document of this view went into a draft, which now owns what belongs to it. */
  const isLeft = useCallback(() => !!viewRef.current.left, []);
  return { written, loaded, startSave, isLeft };
}

/** Whether a data URL handed to an editor is what that editor itself wrote last. */
export function isOwnSavedData(dataUrl: string, savedBase64: string | null): boolean {
  return !!savedBase64 && dataUrl.endsWith(`,${savedBase64}`);
}

/**
 * An open file after its editor wrote `savedBase64` to it. The editor unmounts when another tab
 * is shown and starts again from `content`, so stale content would bring the old document back.
 */
export function withSavedData<T extends { content: string; mime?: string; sizeBytes?: number; modified: boolean; loaded?: boolean }>(
  file: T,
  savedBase64: string,
): T {
  const padding = savedBase64.endsWith('==') ? 2 : savedBase64.endsWith('=') ? 1 : 0;
  return {
    ...file,
    content: `data:${file.mime || 'application/octet-stream'};base64,${savedBase64}`,
    sizeBytes: (savedBase64.length / 4) * 3 - padding,
    modified: false,
    loaded: true,
  };
}

/**
 * The content an editor builds its document from. After `keep(saved)` the app handing `saved`
 * back does not replace it: the document on screen already is that content, perhaps with newer
 * edits, and is not to be loaded again. Any other new content replaces it. `restart(saved)`
 * makes the saved content the source after all. `initialSource`: what a draft belongs to.
 */
export function useEditorSource(content: string, initialSource = content): [
  source: string,
  keep: (savedBase64: string) => void,
  restart: (savedBase64: string) => void,
] {
  const [state, setState] = useState({ content, source: initialSource, saved: null as string | null });
  if (state.content !== content) {
    // Once other content replaced the document, the saved content is no longer on screen.
    setState(isOwnSavedData(content, state.saved) ? { ...state, content } : { content, source: content, saved: null });
  }
  const keep = useCallback((saved: string) => setState((prev) => ({ ...prev, saved })), []);
  const restart = useCallback((saved: string) => setState((prev) => (
    { ...prev, saved, source: `data:application/octet-stream;base64,${saved}` }
  )), []);
  return [state.source, keep, restart];
}
