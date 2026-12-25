import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { registerSelfSavingEditor } from './editorKeyScope';

/**
 * Runs one save at a time. A request that arrives while a save is running waits for it and
 * then saves whatever is newest; more requests of the same kind join the waiting one.
 */
export function createSaveQueue() {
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
    void settled.then(() => { if (tail === settled) tail = null; });
    return job;
  };
}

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
  const queueRef = useRef<ReturnType<typeof createSaveQueue> | null>(null);

  const queuedSave = useCallback((...args: A | []) => {
    queueRef.current ??= createSaveQueue();
    return queueRef.current(JSON.stringify(args), () => saveRef.current(...(args as A)));
  }, []);

  useEffect(() => registerSelfSavingEditor({
    path: filePath,
    root: () => rootRef.current,
    save: () => { void queuedSave(); },
  }), [filePath, rootRef, queuedSave]);

  return queuedSave;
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
 * edits, and is not to be loaded again. Any other new content replaces it.
 */
export function useEditorSource(content: string): [source: string, keep: (savedBase64: string) => void] {
  const [state, setState] = useState({ content, source: content, saved: null as string | null });
  if (state.content !== content) {
    setState({ ...state, content, source: isOwnSavedData(content, state.saved) ? state.source : content });
  }
  const keep = useCallback((saved: string) => setState((prev) => ({ ...prev, saved })), []);
  return [state.source, keep];
}
