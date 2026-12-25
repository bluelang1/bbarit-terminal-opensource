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
const file = (name: string, modified = false, dir = '/w'): TestFile => ({ path: `${dir}/${name}`, name, modified });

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

/** Close-all by shortcut or command, for the project in /w. */
const closeAll = (questions: number) => act(async () => {
  api.requestCloseFiles((path) => path.startsWith('/w/'));
  await vi.waitFor(() => expect(dialog).toHaveBeenCalledTimes(questions));
});

describe('useEditorFileClose', () => {
  it('closes everything at once, without a question, when nothing is unsaved', () => {
    render(<Host files={[file('a'), file('b')]} start="/w/a" />);
    act(() => { api.requestCloseFiles(() => true); });
    expect(open).toEqual([]);
    expect(active).toBeNull();
    expect(dialog).not.toHaveBeenCalled();
  });

  it('asks about each unsaved file and keeps the ones answered Cancel', async () => {
    dialog.mockImplementation(async (_cmd, { message }) => (message.startsWith('"b"') ? CLOSE : 'Cancel'));
    render(<Host files={[file('a'), file('b', true), file('c', true)]} start="/w/a" />);
    await closeAll(2);
    expect(dialog.mock.calls[0]).toEqual(['plugin:dialog|message', expect.objectContaining({
      message: '"b" has unsaved changes.\nClose without saving?',
      title: 'BBARIT Terminal',
      kind: 'warning',
    })]);
    expect(JSON.stringify(dialog.mock.calls[0][1].buttons)).toContain('"Close Without Saving","Cancel"');
    await vi.waitFor(() => expect(open).toEqual(['c']));
    // The tab left open is the one shown, also when the answers come after the clean tabs closed.
    expect(active).toBe('/w/c');
  });

  it('leaves files outside the scope alone, unsaved or not', async () => {
    dialog.mockResolvedValue(CLOSE);
    render(<Host files={[file('a'), file('x', false, '/other'), file('b', true), file('y', true, '/other')]} start="/w/a" />);
    await closeAll(1);
    await vi.waitFor(() => expect(open).toEqual(['x', 'y']));
    expect(active).toBe('/other/x');
  });

  it('does not ask twice about a file while its question is on screen', async () => {
    let answer: (label: string) => void = () => {};
    dialog.mockImplementation(() => new Promise<string>((resolve) => { answer = resolve; }));
    render(<Host files={[file('a', true)]} start="/w/a" />);
    await closeAll(1);
    await closeAll(1);
    expect(open).toEqual(['a']);
    await act(async () => { answer(CLOSE); });
    await vi.waitFor(() => expect(open).toEqual([]));
    expect(dialog).toHaveBeenCalledTimes(1);
  });

  it('keeps an unsaved file open when the question cannot be shown, and asks again next time', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    dialog.mockRejectedValueOnce(new Error('no dialog'));
    render(<Host files={[file('a', true)]} start="/w/a" />);
    await closeAll(1);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(open).toEqual(['a']);
    expect(active).toBe('/w/a');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    dialog.mockResolvedValueOnce(CLOSE);
    await closeAll(2);
    await vi.waitFor(() => expect(open).toEqual([]));
  });
});

// App.tsx is too large to render here, so only its hookup is checked, as text.
describe('App.tsx close wiring', () => {
  const source = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');

  it('sends the close-all shortcut and command through the same request as the tab buttons', () => {
    const start = source.indexOf('const closeAllEditorFiles = useCallback');
    const section = source.slice(start, source.indexOf('}, [', start));
    expect(start).toBeGreaterThan(0);
    expect(section).toContain('requestCloseFiles(');
    expect(section).not.toContain('setOpenFiles(');
    expect(source).toContain("{ id: 'editor.close-all', handler: () => closeAllEditorFiles() }");
    expect(source).toMatch(/id: 'cp\.file\.closeAllEditors',.*run: \(\) => closeAllEditorFiles\(\)/);
    expect(source.match(/onFileClose=\{requestCloseFile\}/g)).toHaveLength(2);
  });
});
