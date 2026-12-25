import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri: () => false }));

import { KeybindingManager } from '../keybindings/KeybindingManager';
import { DocxEditor } from './DocxEditor';
import { runFileSaveShortcut } from './editorKeyScope';

// jsdom's Blob has no arrayBuffer(), which the export uses.
Blob.prototype.arrayBuffer ??= function arrayBuffer(this: Blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(this);
  });
};

const isMac =navigator.platform.toUpperCase().includes('MAC');
const writes = () => (invoke.mock.calls as unknown as Array<[string, { path: string }]>)
  .filter(([cmd]) => cmd === 'write_file_base64').map(([, args]) => args.path);

let km: KeybindingManager;
const appSave = vi.fn();
let activeKind = 'docx';

beforeEach(() => {
  invoke.mockClear();
  appSave.mockClear();
  activeKind = 'docx';
  // The app's manager is attached first and listens in the capture phase, as in App.tsx.
  km = new KeybindingManager();
  km.init();
  km.register('file.save', () => runFileSaveShortcut({ kind: activeKind }, appSave));
  km.attach();
});
afterEach(() => { km.destroy(); cleanup(); });

async function openDocs(...paths: string[]) {
  render(<>{paths.map((p) => <DocxEditor key={p} filePath={p} docData="" style={{} as never} />)}</>);
  await screen.findAllByRole('button', { name: 'Home' });
}

/** Cmd/Ctrl+S on the focused element; waits long enough for a second write to show up. */
async function pressSave(expected: number) {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac });
    await vi.waitFor(() => expect(writes().length).toBeGreaterThanOrEqual(expected), { timeout: 4000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
}

describe('Cmd/Ctrl+S in the Word editor', () => {
  it('saves once with the focus on a toolbar button', async () => {
    await openDocs('/w/a.docx');
    screen.getByRole('button', { name: 'Home' }).focus();
    await pressSave(1);
    expect(writes()).toEqual(['/w/a.docx']);
    expect(appSave).not.toHaveBeenCalled();
  });

  it('saves once with the focus on a toolbar list', async () => {
    await openDocs('/w/a.docx');
    const select = document.querySelector<HTMLSelectElement>('.de-toolbar select');
    expect(select).not.toBeNull();
    select!.focus();
    await pressSave(1);
    expect(writes()).toEqual(['/w/a.docx']);
    expect(appSave).not.toHaveBeenCalled();
  });

  it('saves once when a click left nothing focused', async () => {
    await openDocs('/w/a.docx');
    (document.activeElement as HTMLElement | null)?.blur();
    await pressSave(1);
    expect(writes()).toEqual(['/w/a.docx']);
    expect(appSave).not.toHaveBeenCalled();
  });

  it('does not write two open Word editors when neither has the focus', async () => {
    await openDocs('/w/a.docx', '/w/b.docx');
    (document.activeElement as HTMLElement | null)?.blur();
    await pressSave(0);
    expect(writes()).toEqual([]);
  });

  it('leaves the key to the app when the focus is elsewhere or another file is active', async () => {
    await openDocs('/w/a.docx');
    activeKind = 'text';
    await pressSave(0);
    expect(appSave).toHaveBeenCalledTimes(1);

    activeKind = 'docx';
    const outside = document.body.appendChild(document.createElement('button'));
    outside.focus();
    await pressSave(0);
    outside.remove();
    expect(appSave).toHaveBeenCalledTimes(2);
    expect(writes()).toEqual([]);
  });

  it('is wired to the app shortcut', () => {
    const source = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');
    const start = source.indexOf("{ id: 'file.save', handler:");
    expect(source.slice(start, source.indexOf("{ id: 'editor.close-all'", start))).toContain('requestSave(runFileSaveShortcut)');
  });
});
