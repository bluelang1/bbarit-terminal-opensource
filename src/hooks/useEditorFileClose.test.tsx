import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useEffect, useRef, useState } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEditorFileClose } from './useEditorFileClose';

const CLOSE = 'Close Without Saving';
// The dialog plugin is the real one, answered at its command: vitest hands out the real
// module next to a vi.mock when two dynamic imports of it run at the same time.
const dialog = vi.fn();
beforeEach(() => {
  dialog.mockReset();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: (cmd: string, args: unknown) => dialog(cmd, args),
  };
});
afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

interface TestFile { path: string; name: string; modified: boolean }
const file = (name: string, modified = false): TestFile => ({ path: `/w/${name}`, name, modified });

let api: ReturnType<typeof useEditorFileClose<TestFile>>;
let open: string[];
let active: string | null;

function Host({ files, start }: { files: TestFile[]; start: string }) {
  const [openFiles, setOpenFiles] = useState(files);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(start);
  const openFilesRef = useRef(openFiles);
  const activeFilePathRef = useRef(activeFilePath);
  const close = useEditorFileClose({ openFilesRef, activeFilePathRef, setOpenFiles, setActiveFilePath });
  useEffect(() => {
    openFilesRef.current = openFiles;
    activeFilePathRef.current = activeFilePath;
    api = close;
    open = openFiles.map((f) => f.name);
    active = activeFilePath;
  });
  return null;
}

/** What "Close all" does, by button and by shortcut: one request per file. */
const closeAll = (files: TestFile[]) => act(async () => {
  files.forEach((f) => api.requestCloseFile(f.path));
  await vi.waitFor(() => expect(dialog).toHaveBeenCalledTimes(files.filter((f) => f.modified).length));
});

describe('useEditorFileClose', () => {
  it('closes everything at once, without a question, when nothing is unsaved', () => {
    const files = [file('a'), file('b')];
    render(<Host files={files} start="/w/a" />);
    act(() => { files.forEach((f) => api.requestCloseFile(f.path)); });
    expect(open).toEqual([]);
    expect(active).toBeNull();
    expect(dialog).not.toHaveBeenCalled();
  });

  it('asks about each unsaved file and keeps the ones answered Cancel', async () => {
    dialog.mockImplementation(async (_cmd, { message }) => (message.startsWith('"b"') ? CLOSE : 'Cancel'));
    const files = [file('a'), file('b', true), file('c', true)];
    render(<Host files={files} start="/w/a" />);
    await closeAll(files);
    expect(dialog.mock.calls[0]).toEqual(['plugin:dialog|message', expect.objectContaining({
      message: '"b" has unsaved changes.\nClose without saving?',
      title: 'BBARIT Terminal',
      kind: 'warning',
    })]);
    expect(JSON.stringify(dialog.mock.calls[0][1].buttons)).toContain('"Close Without Saving","Cancel"');
    expect(open).toEqual(['c']);
    // The tab left open is the one shown, also when the answers come after the clean tabs closed.
    expect(active).toBe('/w/c');
  });

  it('does not ask twice about a file while its question is on screen', async () => {
    let answer: (label: string) => void = () => {};
    dialog.mockImplementation(() => new Promise<string>((resolve) => { answer = resolve; }));
    const files = [file('a', true)];
    render(<Host files={files} start="/w/a" />);
    await closeAll(files);
    await closeAll(files);
    expect(open).toEqual(['a']);
    await act(async () => { answer(CLOSE); });
    expect(open).toEqual([]);
  });

  it('keeps an unsaved file open when the question cannot be shown, and asks again next time', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    dialog.mockRejectedValueOnce(new Error('no dialog'));
    const files = [file('a', true)];
    render(<Host files={files} start="/w/a" />);
    await closeAll(files);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(open).toEqual(['a']);
    expect(active).toBe('/w/a');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    dialog.mockResolvedValueOnce(CLOSE);
    await act(async () => {
      api.requestCloseFile('/w/a');
      await vi.waitFor(() => expect(dialog).toHaveBeenCalledTimes(2));
    });
    await vi.waitFor(() => expect(open).toEqual([]));
  });
});

describe('App.tsx close wiring', () => {
  const source = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');

  it('sends the close-all shortcut and command through the same request as the tab buttons', () => {
    const start = source.indexOf('const closeAllEditorFiles = useCallback');
    const section = source.slice(start, source.indexOf('}, [', start));
    expect(start).toBeGreaterThan(0);
    expect(section).toContain('requestCloseFile(file.path)');
    expect(section).not.toContain('setOpenFiles(');
    expect(source).toContain("{ id: 'editor.close-all', handler: () => closeAllEditorFiles() }");
    expect(source.match(/onFileClose=\{requestCloseFile\}/g)).toHaveLength(2);
  });

  it('labels the close-all-terminals button with what it does', () => {
    const button = source.split('\n').find((line) => line.includes('btn-tab-action danger') && line.includes('onClick={closeAllTerminals}'));
    expect(button).toContain("title={t('cp.closeAll')}");
  });
});
