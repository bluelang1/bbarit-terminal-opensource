import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';

interface ClosableFile {
  path: string;
  name: string;
  modified?: boolean;
}

interface EditorFileCloseDeps<T extends ClosableFile> {
  openFilesRef: MutableRefObject<T[]>;
  activeFilePathRef: MutableRefObject<string | null>;
  setOpenFiles: Dispatch<SetStateAction<T[]>>;
  setActiveFilePath: Dispatch<SetStateAction<string | null>>;
}

/**
 * The one way an editor tab closes on a user's request. The X, "Close others / to the
 * right / all" and the close-all shortcut and command all end in `requestCloseFile`, which
 * asks before dropping unsaved changes. `closeFileNow` never asks.
 */
export function useEditorFileClose<T extends ClosableFile>({
  openFilesRef, activeFilePathRef, setOpenFiles, setActiveFilePath,
}: EditorFileCloseDeps<T>) {
  // Paths with an unsaved-changes confirm dialog currently on screen.
  const confirmPendingRef = useRef<Set<string>>(new Set());

  const closeFileNow = useCallback((path: string) => {
    // The refs move along here too: several files can close before the next render, and an
    // answer can arrive long after the render that asked.
    const remaining = openFilesRef.current.filter((f) => f.path !== path);
    openFilesRef.current = remaining;
    setOpenFiles((prev) => prev.filter((f) => f.path !== path));
    if (activeFilePathRef.current === path) {
      const next = remaining[0]?.path ?? null;
      activeFilePathRef.current = next;
      setActiveFilePath(next);
    }
  }, [openFilesRef, activeFilePathRef, setOpenFiles, setActiveFilePath]);

  const requestCloseFile = useCallback((path: string) => {
    const target = openFilesRef.current.find((f) => f.path === path);
    if (!target?.modified) {
      closeFileNow(path);
      return;
    }
    // One confirm per file: clicking X again while the native dialog is up
    // must not stack another dialog behind it (answering "Yes" then seeing
    // the next queued dialog read as "closing does nothing").
    if (confirmPendingRef.current.has(path)) return;
    confirmPendingRef.current.add(path);
    void (async () => {
      try {
        const { ask } = await import('@tauri-apps/plugin-dialog');
        const ok = await ask(
          `"${target.name}" has unsaved changes.\nClose without saving?`,
          { title: 'BBARIT Terminal', kind: 'warning', okLabel: 'Close Without Saving', cancelLabel: 'Cancel' },
        );
        if (ok) closeFileNow(path);
      } catch (error) {
        // The question was never answered: the unsaved file stays open.
        console.error('[editor] close question failed, file kept open:', path, error);
      } finally {
        confirmPendingRef.current.delete(path);
      }
    })();
  }, [openFilesRef, closeFileNow]);

  /** Close-all by shortcut or command: one request per open file that `inScope` accepts. */
  const requestCloseFiles = useCallback((inScope: (path: string) => boolean) => {
    openFilesRef.current
      .filter((f) => inScope(f.path))
      .forEach((f) => requestCloseFile(f.path));
  }, [openFilesRef, requestCloseFile]);

  return { closeFileNow, requestCloseFile, requestCloseFiles };
}
