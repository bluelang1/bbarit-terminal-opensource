import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Fragment, StrictMode, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real editors load slowly on a loaded machine and on CI runners: the 5 s default timed out there.
vi.setConfig({ testTimeout: 20_000 });

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri: () => false, convertFileSrc: (p: string) => p }));
// PDF.js needs a real browser; the save path (pdf-lib) is the real one.
vi.mock('react-pdf', () => ({
  pdfjs: { version: '0', GlobalWorkerOptions: {} },
  Document: ({ file, children, onLoadSuccess }: { file: unknown; children: ReactNode; onLoadSuccess: (pdf: unknown) => void }) => {
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => { onLoadSuccess({ numPages: 1 }); }, [file]);
    return <div>{children}</div>;
  },
  Page: () => null,
}));

const ask = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => null, ask }));

import { useEditorFileClose } from '../hooks/useEditorFileClose';
import { KeybindingManager } from '../keybindings/KeybindingManager';
import { DocxEditor } from './DocxEditor';
import {
  editorDrafts, editorViews, heldDrafts, releaseEditorDrafts, renameOpenFiles, useDroppedDraftNotice, useEditorDrafts,
  type EditorView,
} from './editorDraft';
import { registerSelfSavingEditor, runFileSaveShortcut, saveActiveFile } from './editorKeyScope';
import { activeSaveQueues, createSaveQueue, withSavedData, WRITE_TIMEOUT_MS } from './editorSave';
import { PdfEditor } from './PdfEditor';
import { PptxEditor } from './pptx/PptxEditor';
import { XlsxEditor } from './XlsxEditor';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
Element.prototype.scrollIntoView ??= () => {};
// jsdom's Blob has no arrayBuffer(), which the Word export uses.
Blob.prototype.arrayBuffer ??= function arrayBuffer(this: Blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(this);
  });
};

const isMac = navigator.platform.toUpperCase().includes('MAC');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const style = { bg: '#000', text: '#fff', accent: '#08f' };

interface Props { filePath: string; style: never; onSaved: (path: string, saved?: string) => void; onModifiedChange: (m: boolean) => void }
interface Editor {
  kind: 'pdf' | 'xlsx' | 'pptx' | 'docx';
  toolbar: string;
  view: (content: string, props: Props) => ReactElement;
  /** Makes the n-th edit. */
  edit: (n: number) => void;
  /** How many edits the written file holds. */
  edits: (base64: string) => Promise<number>;
}

const bridge = (kind: string, cmd: string, request: unknown) =>
  window.dispatchEvent(new CustomEvent(`octo-${kind}-command`, { detail: { reqId: 'r', path: `/w/a.${kind}`, cmd: `${kind}.${cmd}`, request } }));
const entries = async (base64: string, pattern: RegExp) =>
  Object.keys((await JSZip.loadAsync(base64, { base64: true })).files).filter((name) => pattern.test(name)).length;

const editors: Editor[] = [
  {
    kind: 'pdf', toolbar: '.pe-toolbar button:not([disabled])',
    view: (content, props) => <PdfEditor pdfData={content} {...props} />,
    edit: () => { fireEvent.keyDown(document.body, { key: 'r' }); }, // rotates the page by 90 degrees
    edits: async (base64) => (await PDFDocument.load(base64)).getPage(0).getRotation().angle / 90,
  },
  {
    kind: 'xlsx', toolbar: '.xe-ribbon-tab',
    view: (content, props) => <XlsxEditor xlsxData={content} {...props} />,
    edit: () => { bridge('xlsx', 'addSheet', {}); },
    edits: async (base64) => await entries(base64, /^xl\/worksheets\/sheet\d+\.xml$/) - 1,
  },
  {
    kind: 'pptx', toolbar: '.px-ribbon-tab',
    view: (content, props) => <PptxEditor pptxData={content} {...props} />,
    edit: () => { bridge('pptx', 'addSlide', { title: 'EDIT' }); },
    edits: async (base64) => await entries(base64, /^ppt\/slides\/slide\d+\.xml$/) - 1,
  },
  {
    kind: 'docx', toolbar: '.de-toolbar select',
    view: (content, props) => <DocxEditor docData={content} {...props} />,
    edit: (n) => { bridge('docx', 'setHtml', { html: `<p>${'EDIT '.repeat(n)}</p>` }); },
    edits: async (base64) => ((await (await JSZip.loadAsync(base64, { base64: true })).file('word/document.xml')!.async('string')).match(/EDIT/g) ?? []).length,
  },
];
const [pdf] = editors;

let km: KeybindingManager;
let editor: Editor;
let written: Array<{ path: string; data: string }>;
let running: number;
let mostAtOnce: number;
let gate: Promise<void> | null;
let modified: boolean;
let showTab: (shown: boolean) => void;

beforeEach(() => {
  written = [];
  running = 0;
  mostAtOnce = 0;
  gate = null;
  modified = false;
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args: { path: string; base64Data: string }) => {
    if (cmd === 'save_file_dialog') return '/w/copy';
    if (cmd !== 'write_file_base64') return null;
    running += 1;
    mostAtOnce = Math.max(mostAtOnce, running);
    await gate;
    running -= 1;
    written.push({ path: args.path, data: args.base64Data });
    return null;
  });
  km = new KeybindingManager();
  km.init();
  km.register('file.save', () => runFileSaveShortcut({ kind: editor.kind, path: `/w/a.${editor.kind}` }, () => {}));
  km.attach();
});
// `cleanup` unmounts editors with unsaved edits; the next test opens the same path as a new file.
afterEach(() => { km.destroy(); cleanup(); releaseEditorDrafts([]); });

/** The app's side: `handOver` gives the editor its saved content back, as a reload would. */
function Host({ handOver, start }: { handOver: boolean; start: string }) {
  const [file, setFile] = useState({ content: start, mime: 'application/x', modified: false });
  const [shown, setShown] = useState(true);
  const [props] = useState<Props>(() => ({
    filePath: `/w/a.${editor.kind}`,
    style: style as never,
    onSaved: (path, saved) => { if (saved && handOver && path !== '/w/copy') setFile((f) => withSavedData(f, saved)); },
    onModifiedChange: (m) => { modified = m; },
  }));
  useEffect(() => { showTab = setShown; }, []);
  return shown ? editor.view(file.content, props) : null;
}

const ready = async () => {
  await vi.waitFor(() => expect(document.querySelector(editor.toolbar)).not.toBeNull(), { timeout: 4000 });
  await act(async () => { await pause(20); });
};

async function open(which: Editor, handOver = false) {
  editor = which;
  let start = '';
  if (which === pdf) {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    start = `data:application/pdf;base64,${await doc.saveAsBase64()}`;
  }
  render(<Host handOver={handOver} start={start} />);
  await ready();
}

const edit = (n: number) => act(async () => { editor.edit(n); await pause(20); });
const key = (repeat = false) => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac, repeat });
};
/** Waits for `count` writes, and long enough for one too many to show up. */
const settle = (count: number) => act(async () => {
  await vi.waitFor(() => expect(written.length).toBeGreaterThanOrEqual(count), { timeout: 4000 });
  await pause(300);
});
const editsOnDisk = () => Promise.all(written.map((w) => editor.edits(w.data)));

describe.each(editors)('saving in the $kind editor', (which) => {
  it('writes once, with the edit, on one press', async () => {
    await open(which);
    await edit(1);
    expect(modified).toBe(true);
    act(() => key());
    await settle(1);
    expect(await editsOnDisk()).toEqual([1]);
    expect(modified).toBe(false);
  });

  it('keeps the edit on two quick presses, one write at a time', async () => {
    await open(which);
    await edit(1);
    act(() => { key(); key(); });
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 1]);
    expect(mostAtOnce).toBe(1);
  });

  it('keeps the edit when saved again before the app has read the file back', async () => {
    await open(which);
    await edit(1);
    act(() => key());
    await settle(1);
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 1]);
  });

  it('writes once while the key is held', async () => {
    await open(which);
    await edit(1);
    act(() => { key(); });
    for (let i = 0; i < 11; i += 1) {
      act(() => key(true));
      await act(async () => { await pause(20); });
    }
    await settle(1);
    expect(await editsOnDisk()).toEqual([1]);
  });

  it('saves an edit made during a save with the press that follows it', async () => {
    await open(which);
    await edit(1);
    let release = () => {};
    gate = new Promise((resolve) => { release = resolve; });
    act(() => key());
    await act(async () => { await vi.waitFor(() => expect(running).toBe(1), { timeout: 4000 }); });
    await edit(2);
    act(() => { key(); key(); });
    release();
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 2]);
    expect(mostAtOnce).toBe(1);
    expect(modified).toBe(false);
  });
});

it('saves a text file unless it was not read and not edited', () => {
  const save = vi.fn();
  const notify = vi.fn();
  runFileSaveShortcut({ kind: 'text', path: 't', loaded: true, modified: false }, save, { notify });
  runFileSaveShortcut({ kind: 'text', path: 't' }, save, { notify });
  runFileSaveShortcut({ kind: 'text', path: 't', loaded: false, modified: true }, save, { notify });
  expect(save).toHaveBeenCalledTimes(3);
  expect(notify).not.toHaveBeenCalled();
  runFileSaveShortcut({ kind: 'text', path: 't', loaded: false, modified: false }, save, { notify });
  expect(save).toHaveBeenCalledTimes(3);
  expect(notify).toHaveBeenCalledWith('notLoaded');
});

describe.each(editors)('content handed back to the $kind editor', { timeout: 20_000 }, (which) => {
  // Word asks before it rewrites a file that had content when it was opened.
  beforeEach(() => { vi.spyOn(window, 'confirm').mockReturnValue(true); });

  it('does not bring the old file back when the tab is left during a save and nothing else is unsaved', async () => {
    await open(which, true);
    await edit(1);
    const release = await saveAndHold();
    act(() => showTab(false));
    release();
    await settle(1);
    expect(heldDrafts()).toBe(0);
    act(() => showTab(true));
    await ready();
    await act(async () => { await pause(500); });
    expect(modified).toBe(false);
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 1]);
  });

  // The second write used to hold one edit: the pending one was lost when the tab was left. Now it
  // is still there and marked, and the user who saves again wants both.
  it('neither brings the old file back nor loses the edit when the tab is left with a newer edit pending', async () => {
    await open(which, true);
    await edit(1);
    const release = await saveAndHold();
    await edit(2);
    release();
    await settle(1);
    act(() => showTab(false));
    act(() => showTab(true));
    await ready();
    await act(async () => { await pause(500); });
    expect(modified).toBe(true);
    expect(await editsOnDisk()).toEqual([1]);
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 2]);
    expect(modified).toBe(false);
  });

  it('stays modified when edited during a save, and the next save has everything', async () => {
    await open(which, true);
    await edit(1);
    let release = () => {};
    gate = new Promise((resolve) => { release = resolve; });
    act(() => key());
    await act(async () => { await vi.waitFor(() => expect(running).toBe(1), { timeout: 4000 }); });
    await edit(2);
    release();
    await settle(1);
    expect(modified).toBe(true);
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 2]);
  });

  it('writes the waiting save with everything after the tab was left', async () => {
    await open(which, true);
    await edit(1);
    const release = await saveAndHold();
    await edit(2);
    act(() => key());
    act(() => showTab(false));
    release();
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 2]);
    expect(mostAtOnce).toBe(1);
    expect(activeSaveQueues()).toBe(0);
    act(() => showTab(true));
    await ready();
    await act(async () => { await pause(500); });
    expect(modified).toBe(false);
    act(() => key());
    await settle(3);
    expect(await editsOnDisk()).toEqual([1, 2, 2]);
  });

  it('shows its own saved content again after other content was loaded', async () => {
    await open(which);
    act(() => key());
    await settle(1);
    await edit(1);
    act(() => key());
    await settle(2);
    cleanup();
    const props: Props = { filePath: `/w/a.${which.kind}`, style: style as never, onSaved: () => {}, onModifiedChange: () => {} };
    const show = (n: number) => which.view(`data:application/x;base64,${written[n].data}`, props);
    const view = render(show(0));
    await ready();
    await act(async () => { await pause(300); });
    await edit(1);
    await edit(2);
    act(() => key());
    await settle(3);
    for (const n of [2, 1, 2]) { // its own save, other content, its own save
      view.rerender(show(n));
      await act(async () => { await pause(500); });
    }
    act(() => key());
    await settle(4);
    expect(await editsOnDisk()).toEqual([0, 1, 2, 2]);
  });

  it('goes on from the saved content, also after another tab was shown', async () => {
    await open(which, true);
    await edit(1);
    act(() => key());
    await settle(1);
    await edit(2);
    act(() => key());
    await settle(2);
    act(() => showTab(false));
    act(() => showTab(true));
    await ready();
    await act(async () => { await pause(500); }); // the file is parsed again; until then a save is refused
    act(() => key());
    await settle(3);
    expect(await editsOnDisk()).toEqual([1, 2, 2]);
  });
});

it('Word writes the waiting save with the images and without the find marks after the tab was left', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  let made = 0;
  const revoked: string[] = [];
  Object.assign(URL, { createObjectURL: () => `blob:${made += 1}`, revokeObjectURL: (url: string) => { revoked.push(url); } });
  await open(editors[3], true);
  await act(async () => { bridge('docx', 'setHtml', { html: `<p>EDIT <img src="${png}" width="10" height="10"></p>` }); await pause(20); });
  act(() => key());
  await settle(1);
  act(() => showTab(false));
  act(() => showTab(true));
  await ready();
  await act(async () => { await pause(500); });
  const text = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
  expect(text.querySelector('img')!.getAttribute('src')).toBe('blob:1');

  const release = await saveAndHold();
  await act(async () => {
    text.insertAdjacentHTML('beforeend', '<p><mark class="dx-find-hit">EDIT</mark></p>');
    fireEvent.input(text);
    await pause(20);
  });
  act(() => key());
  act(() => showTab(false));
  await act(async () => { await pause(50); });
  expect(revoked).toEqual([]);
  release();
  await settle(3);
  expect(await editsOnDisk()).toEqual([1, 1, 2]);
  expect(await Promise.all(written.map((w) => entries(w.data, /^word\/media\/.+/)))).toEqual([1, 1, 1]);
  const xml = await (await JSZip.loadAsync(written[2].data, { base64: true })).file('word/document.xml')!.async('string');
  expect(xml).not.toMatch(/w:highlight|w:shd/);
  expect(revoked).toEqual(['blob:1']);
});

it('a PDF saved elsewhere leaves the open file as it is on disk', async () => {
  await open(pdf);
  await edit(1);
  act(() => { fireEvent.click(document.querySelector('.pe-toolbar button[title^="Save As"]')!); });
  await settle(1);
  act(() => key());
  await settle(2);
  expect(written.map((w) => w.path)).toEqual(['/w/copy', '/w/a.pdf']);
  expect(await editsOnDisk()).toEqual([1, 0]);
});

const [, xlsx] = editors;
/** Presses save, waits until the file is being written and leaves the write hanging. */
async function saveAndHold(): Promise<() => void> {
  let release = () => {};
  gate = new Promise((resolve) => { release = resolve; });
  act(() => key());
  await act(async () => { await vi.waitFor(() => expect(running).toBe(1), { timeout: 4000 }); });
  return release;
}

it.each([[false, 1], [true, 1], [true, 2]])('a PDF edited during a save keeps the saved edit after Save As elsewhere (handed back: %s, saves: %i)', async (handOver, saves) => {
  await open(pdf, handOver);
  await edit(1);
  const release = await saveAndHold();
  await edit(2);
  release();
  await settle(1);
  if (saves === 2) {
    act(() => key());
    await settle(2);
  }
  act(() => { fireEvent.click(document.querySelector('.pe-toolbar button[title^="Save As"]')!); });
  await settle(saves + 1);
  expect(modified).toBe(false);
  act(() => key());
  await settle(saves + 2);
  expect(written.map((w) => w.path)).toEqual([...Array(saves).fill('/w/a.pdf'), '/w/copy', '/w/a.pdf']);
  expect(await editsOnDisk()).toEqual(saves === 2 ? [1, 2, 2, 2] : [1, 2, 1]);
});

it('Excel stays modified when edited during a save that was started while typing in a cell', async () => {
  await open(xlsx, true);
  const cell = [...document.querySelectorAll('td')].find((td) => !td.textContent)!;
  await act(async () => { fireEvent.mouseDown(cell); fireEvent.doubleClick(cell); await pause(30); });
  await act(async () => { fireEvent.change(document.activeElement!, { target: { value: 'hello' } }); await pause(30); });
  const typed = async (n: number) => (await JSZip.loadAsync(written[n].data, { base64: true })).file('xl/worksheets/sheet1.xml')!.async('string');
  const release = await saveAndHold();
  await edit(1);
  release();
  await settle(1);
  expect(await typed(0)).toContain('hello');
  expect(modified).toBe(true);
  act(() => key());
  await settle(2);
  expect(await editsOnDisk()).toEqual([0, 1]);
  expect(await typed(1)).toContain('hello');
  expect(modified).toBe(false);
});

it('Excel is not modified after a save that was started while typing in a cell', async () => {
  await open(xlsx, true);
  const cell = [...document.querySelectorAll('td')].find((td) => !td.textContent)!;
  await act(async () => { fireEvent.mouseDown(cell); fireEvent.doubleClick(cell); await pause(30); });
  await act(async () => { fireEvent.change(document.activeElement!, { target: { value: 'hello' } }); await pause(30); });
  act(() => key());
  await settle(1);
  expect(document.body.textContent).toContain('hello');
  expect(modified).toBe(false);
});

describe.each(editors)('one $kind file in two views', { timeout: 20_000 }, (which) => {
  let show: (views: string[]) => void;

  /** Like the split panes of the editor panel: one content and one mark, new callbacks on every render. */
  function Panes({ start }: { start: string }) {
    const [file, setFile] = useState({ content: start, mime: 'application/x', modified: false });
    const [views, setViews] = useState(['one']);
    useEffect(() => { show = setViews; }, []);
    useEffect(() => { modified = file.modified; }, [file.modified]);
    return <>{views.map((id) => (
      <section key={id} id={id}>{which.view(file.content, {
        filePath: `/w/a.${which.kind}`,
        style: style as never,
        onSaved: (_path, saved) => setFile((f) => withSavedData(f, saved!)),
        onModifiedChange: (m) => setFile((f) => (f.modified === m ? f : { ...f, modified: m })),
      })}</section>
    ))}</>;
  }
  const saveIn = (id: string) => act(() => {
    document.querySelector<HTMLElement>(`#${id} ${which.toolbar}`)!.focus();
    key();
  });

  it('keeps the unsaved edits of the other view, and a view without any takes the saved content', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    editor = which;
    let start = '';
    if (which === pdf) {
      const doc = await PDFDocument.create();
      doc.addPage([200, 200]);
      start = `data:application/pdf;base64,${await doc.saveAsBase64()}`;
    }
    render(<Panes start={start} />);
    await ready();
    await edit(1);
    act(() => show(['one', 'two']));
    await vi.waitFor(() => expect(document.querySelector(`#two ${which.toolbar}`)).not.toBeNull(), { timeout: 4000 });
    await act(async () => { await pause(300); });
    await edit(1); // reaches both: two edits in the first view, one in the second
    if (which.kind === 'docx') {
      const text = document.querySelector<HTMLElement>('#one [contenteditable="true"]')!;
      await act(async () => { text.innerHTML = '<p>EDIT EDIT</p>'; fireEvent.input(text); await pause(20); });
    }
    saveIn('two');
    await settle(1);
    await act(async () => { await pause(300); });
    expect(await editsOnDisk()).toEqual([1]);
    expect(modified).toBe(true);

    saveIn('one');
    await settle(2);
    await act(async () => { await pause(300); });
    expect(await editsOnDisk()).toEqual([1, 2]);
    expect(modified).toBe(false);

    saveIn('two');
    await settle(3);
    expect(await editsOnDisk()).toEqual([1, 2, 2]);
  });

  it('is not modified any more once other content was loaded', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await open(which);
    await edit(1);
    act(() => key());
    await settle(1);
    cleanup();
    const marks: boolean[] = [];
    const props: Props = { filePath: `/w/a.${which.kind}`, style: style as never, onSaved: () => {}, onModifiedChange: (m) => { marks.push(m); } };
    const view = render(which.view(which === pdf ? `data:x;base64,${written[0].data}` : '', props));
    await ready();
    await edit(1);
    expect(marks.at(-1)).toBe(true);
    view.rerender(which.view(`data:application/x;base64,${written[0].data}`, props));
    await act(async () => { await pause(500); });
    expect(marks.at(-1)).toBe(false);
    await edit(2);
    expect(marks.at(-1)).toBe(true);
  });

  it('writes neither twice at once nor old content when opened again during a save', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await open(which, true);
    await edit(1);
    const release = await saveAndHold();
    act(() => showTab(false));
    act(() => showTab(true));
    await ready();
    act(() => key());
    await act(async () => { await pause(300); });
    expect(running).toBe(1);
    release();
    await settle(1);
    await act(async () => { await pause(500); });
    const before = written.length;
    act(() => key());
    await settle(before + 1);
    expect(mostAtOnce).toBe(1);
    expect([...new Set(await editsOnDisk())]).toEqual([1]);
    expect(activeSaveQueues()).toBe(0);
  });
});

/** The app: open files with one mark each, the editors of the shown panes, closing with "Close Without Saving". */
interface AppFile { path: string; name: string; content: string; mime: string; modified: boolean }
let app: {
  show: (...panes: string[]) => void;
  close: () => void;
  change: (next: (file: AppFile) => AppFile) => void;
  rename: (from: string, to: string) => void;
  reopen: (content: string) => void;
  file: () => AppFile | undefined;
};
/** The notice that unsaved edits were dropped. */
const dropped = vi.fn();
beforeEach(() => { dropped.mockClear(); });

function App({ start }: { start: string }) {
  const path = `/w/a.${editor.kind}`;
  const [files, setFiles] = useState<AppFile[]>(() => [
    { path, name: 'a', content: start, mime: 'application/x', modified: false },
    { path: '/w/b.txt', name: 'b', content: '', mime: '', modified: false },
  ]);
  const [active, setActive] = useState<string | null>(path);
  const [panes, setPanes] = useState(['main']);
  const filesRef = useRef(files);
  const activeRef = useRef(active);
  useEffect(() => { filesRef.current = files; }, [files]);
  useEditorDrafts(files);
  useDroppedDraftNotice(dropped);
  useEffect(() => { activeRef.current = active; }, [active]);
  const { requestCloseFile } = useEditorFileClose({
    openFilesRef: filesRef, activeFilePathRef: activeRef, setOpenFiles: setFiles, setActiveFilePath: setActive,
  });
  useEffect(() => {
    app = {
      show: (...next) => setPanes(next),
      close: () => requestCloseFile(path),
      change: (next) => setFiles((prev) => prev.map((f) => (f.name === 'a' ? next(f) : f))),
      rename: (from, to) => setFiles(renameOpenFiles((p) => (p === from ? to : p), () => 'a')),
      reopen: (content) => {
        setFiles((prev) => [...prev, { path, name: 'a', content, mime: 'application/x', modified: false }]);
        setActive(path);
      },
      file: () => filesRef.current.find((f) => f.name === 'a'),
    };
  }, [path, requestCloseFile]);
  const file = files.find((f) => f.name === 'a');
  return <>{panes.map((pane) => (
    <section key={pane} id={pane}>{file && <Fragment key={file.path}>{editor.view(file.content, {
      filePath: file.path,
      style: style as never,
      onSaved: (p, saved) => setFiles((prev) => prev.map((f) => (f.path === p ? withSavedData(f, saved!) : f))),
      onModifiedChange: (m) => setFiles((prev) => (prev.some((f) => f.path === file.path && f.modified !== m)
        ? prev.map((f) => (f.path === file.path ? { ...f, modified: m } : f)) : prev)),
    })}</Fragment>}</section>
  ))}</>;
}

describe.each(editors)('unsaved edits of a $kind file that is not shown', { timeout: 20_000 }, (which) => {
  beforeEach(() => { vi.spyOn(window, 'confirm').mockReturnValue(true); });
  const settled = () => act(async () => { await pause(400); });
  const openApp = async (strict = false) => {
    editor = which;
    let start = '';
    if (which === pdf) {
      const doc = await PDFDocument.create();
      doc.addPage([200, 200]);
      start = `data:application/pdf;base64,${await doc.saveAsBase64()}`;
    }
    render(strict ? <StrictMode><App start={start} /></StrictMode> : <App start={start} />);
    await ready();
    await settled();
  };
  const show = async (...panes: string[]) => {
    act(() => app.show(...panes));
    if (panes.length) await ready();
    await settled();
  };
  const saveIn = (id: string) => act(() => {
    document.querySelector<HTMLElement>(`#${id} ${which.toolbar}`)!.focus();
    key();
  });

  it.each([false, true])('are there again, marked, and are saved then (strict mode: %s)', async (strict) => {
    await openApp(strict);
    await edit(1);
    await show();
    expect(app.file()!.modified).toBe(true);
    expect(written).toEqual([]);
    await show('main');
    expect(app.file()!.modified).toBe(true);
    await show();
    await show('main');
    act(() => key());
    await settle(1);
    expect(await editsOnDisk()).toEqual([1]);
    expect(app.file()!.modified).toBe(false);
    await show();
    expect(heldDrafts()).toBe(0);
    await show('main');
    expect(app.file()!.modified).toBe(false);
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 1]);
  });

  it('are gone once the file was closed without saving', async () => {
    await openApp();
    const start = app.file()!.content;
    await edit(1);
    await show();
    expect(heldDrafts()).toBe(1);
    ask.mockClear();
    ask.mockResolvedValueOnce(false); // "Cancel": nothing is lost
    act(() => app.close());
    await settled();
    expect(app.file()!.modified).toBe(true);
    expect(heldDrafts()).toBe(1);
    act(() => app.close());
    await settled();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(app.file()).toBeUndefined();
    expect(heldDrafts()).toBe(0);
    act(() => app.reopen(start));
    await show('main');
    expect(app.file()!.modified).toBe(false);
    await edit(1);
    act(() => app.close()); // closed while it is shown
    await settled();
    expect(heldDrafts()).toBe(0);
    act(() => app.reopen(start));
    await ready();
    await settled();
    expect(app.file()!.modified).toBe(false);
    act(() => key());
    await settle(1);
    expect(await editsOnDisk()).toEqual([0]);
  });

  it('survive a change of the file on disk', async () => {
    await openApp();
    act(() => key());
    await settle(1);
    await edit(1);
    act(() => key());
    await settle(2);
    await edit(2);
    await show();
    act(() => app.change((f) => ({ ...f, content: `data:application/x;base64,${written[0].data}` })));
    await show('main');
    expect(app.file()!.modified).toBe(true);
    act(() => key());
    await settle(3);
    expect(await editsOnDisk()).toEqual([0, 1, 2]);
    expect(app.file()!.modified).toBe(false);
  });

  it('leave a file without any alone', async () => {
    await openApp();
    await show();
    expect(heldDrafts()).toBe(0);
    expect(app.file()!.modified).toBe(false);
    await show('main');
    expect(app.file()!.modified).toBe(false);
    act(() => key());
    await settle(1);
    expect(await editsOnDisk()).toEqual([0]);
  });

  it('move to another pane, and to the pane that already shows the file', async () => {
    await openApp();
    await edit(1);
    await show('left'); // the old view goes in the same moment as the new one comes
    expect(app.file()!.modified).toBe(true);
    await show('left', 'right');
    await show('right');
    expect(app.file()!.modified).toBe(true);
    expect(heldDrafts()).toBe(0);
    act(() => key());
    await settle(1);
    expect(await editsOnDisk()).toEqual([1]);
    expect(app.file()!.modified).toBe(false);
  });

  it('move with the file when it is renamed, on screen or not', async () => {
    await openApp();
    await edit(1);
    const rename = (from: string, to: string) => act(() => app.rename(from, to));
    await show();
    rename(`/w/a.${which.kind}`, `/w/b.${which.kind}`);
    await show('main');
    expect(app.file()).toMatchObject({ path: `/w/b.${which.kind}`, modified: true });
    rename(`/w/b.${which.kind}`, `/w/new.${which.kind}`);
    await ready();
    await settled();
    expect(app.file()).toMatchObject({ path: `/w/new.${which.kind}`, modified: true });
    expect(heldDrafts()).toBe(0);
    saveIn('main');
    await settle(1);
    expect(written.map((w) => w.path)).toEqual([`/w/new.${which.kind}`]);
    expect(await editsOnDisk()).toEqual([1]);
  });

  it('are released when a save that was running writes them', async () => {
    await openApp();
    await edit(1);
    const release = await saveAndHold();
    await show();
    expect(app.file()!.modified).toBe(true);
    release();
    await settle(1);
    expect(app.file()!.modified).toBe(false);
    expect(heldDrafts()).toBe(0);
    await show('main');
    expect(app.file()!.modified).toBe(false);
  });

  it('are saved, not left over, when the file is shown again before a running save ends', async () => {
    await openApp();
    await edit(1);
    const release = await saveAndHold();
    await show();
    await show('main');
    expect(app.file()!.modified).toBe(true);
    release();
    await settle(1);
    await settled();
    expect(app.file()!.modified).toBe(false);
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 1]);
  });

  it('stay unsaved when another pane writes the file', async () => {
    await openApp();
    await edit(1);
    await show('main', 'other');
    await show('main', 'other');
    saveIn('other');
    await settle(1);
    await settled();
    expect(app.file()!.modified).toBe(true);
    await show();
    await show('main');
    expect(app.file()!.modified).toBe(true);
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([0, 1]);
  });

  /** Makes the n-th edit in one of the panes only. */
  const editIn = (id: string, n: number) => act(async () => {
    const click = (selector: string) => fireEvent.click(document.querySelector(`#${id} ${selector}`)!);
    if (which.kind === 'xlsx') click('.xe-sheet-tab-add');
    else if (which.kind === 'pptx') click('.px-add-slide-compact');
    else if (which.kind === 'docx') {
      const text = document.querySelector<HTMLElement>(`#${id} [contenteditable="true"]`)!;
      text.innerHTML = `<p>${'EDIT '.repeat(n)}</p>`;
      fireEvent.input(text);
    } else click('button[title^="Rotate page"]');
    await pause(20);
  });
  const save = async (id: string, count: number) => {
    saveIn(id);
    await settle(count);
    await settled();
  };

  it('come back in one of two panes, and what is saved there stays saved', async () => {
    await openApp();
    await show('main', 'other');
    await editIn('main', 1);
    await show();
    await show('main', 'other');
    await editIn('main', 2);
    await save('main', 1);
    expect(await editsOnDisk()).toEqual([2]);
    expect(app.file()!.modified).toBe(false);
    await show();
    await show('main', 'other');
    await save('main', 2);
    await save('other', 3);
    expect(await editsOnDisk()).toEqual([2, 2, 2]);
  });

  it('come back in one of two panes, and the other one shows the file', async () => {
    await openApp();
    await show('main', 'other');
    await editIn('other', 1);
    await show();
    await show('main', 'other');
    expect(app.file()!.modified).toBe(true);
    await save('other', 1);
    expect(app.file()!.modified).toBe(true);
    await save('main', 2);
    expect(app.file()!.modified).toBe(false);
    expect(await editsOnDisk()).toEqual([0, 1]);
  });

  it('do not replace what another pane saved after they were left', async () => {
    await openApp();
    await show('main', 'other');
    await editIn('main', 1);
    await editIn('other', 1);
    await editIn('other', 2);
    await show('other');
    expect(dropped).not.toHaveBeenCalled();
    await save('other', 1);
    expect(dropped.mock.calls).toEqual([[`/w/a.${which.kind}`, 'saved']]);
    expect(await editsOnDisk()).toEqual([2]);
    expect(app.file()!.modified).toBe(false);
    await show();
    await show('main');
    expect(app.file()!.modified).toBe(false);
    await save('main', 2);
    expect(await editsOnDisk()).toEqual([2, 2]);
  });

  it('do not replace what another pane saved before they were left', async () => {
    await openApp();
    await show('main', 'other');
    await editIn('main', 1);
    await editIn('other', 1);
    await editIn('other', 2);
    await save('other', 1);
    expect(app.file()!.modified).toBe(true); // `main` still has its own edits
    await show('other');
    expect(dropped.mock.calls).toEqual([[`/w/a.${which.kind}`, 'saved']]);
    expect(app.file()!.modified).toBe(false);
    await save('other', 2);
    await show();
    await show('main');
    await save('main', 3);
    expect(await editsOnDisk()).toEqual([2, 2, 2]);
  });

  it.each(['together', 'one by one'])('of one of two panes stay when both are left (%s), and the user is told about the others', async (left) => {
    await openApp();
    await show('main', 'other');
    await editIn('main', 1);
    await editIn('other', 1);
    await editIn('other', 2);
    if (left === 'one by one') await show('other');
    expect(dropped).not.toHaveBeenCalled();
    await show();
    expect(dropped.mock.calls).toEqual([[`/w/a.${which.kind}`, 'edited']]);
    expect(heldDrafts()).toBe(1);
    expect(app.file()!.modified).toBe(true);
    await show('main');
    await save('main', 1);
    expect(await editsOnDisk()).toEqual([2]);
    expect(app.file()!.modified).toBe(false);
    expect(dropped).toHaveBeenCalledTimes(1);
  });

  it('of two panes are gone without a notice when the file is closed', async () => {
    await openApp();
    await show('main', 'other');
    await editIn('main', 1);
    await editIn('other', 1);
    await editIn('other', 2);
    act(() => app.close());
    await settled();
    expect(app.file()).toBeUndefined();
    expect(heldDrafts()).toBe(0);
    expect(dropped).not.toHaveBeenCalled();
  });

  it('stay unsaved when the file could not be written', async () => {
    await openApp();
    await edit(1);
    const write = invoke.getMockImplementation()!;
    let failed = 0;
    invoke.mockImplementation(async (cmd: string, args: never) => {
      if (cmd !== 'write_file_base64') return write(cmd, args);
      failed += 1;
      throw new Error('disk full');
    });
    act(() => key());
    await act(async () => { await vi.waitFor(() => expect(failed).toBe(1), { timeout: 4000 }); });
    await settled();
    expect(app.file()!.modified).toBe(true);
    await show();
    expect(heldDrafts()).toBe(1);
    await show('main');
    expect(app.file()!.modified).toBe(true);
    invoke.mockImplementation(write);
    act(() => key());
    await settle(1);
    expect(await editsOnDisk()).toEqual([1]);
    expect(app.file()!.modified).toBe(false);
  });

  it.each(['after', 'before'])('stay when another pane without edits saves and is edited meanwhile (left %s the save)', async (left) => {
    await openApp();
    await show('main', 'other');
    await editIn('other', 1);
    document.querySelector<HTMLElement>(`#main ${which.toolbar}`)!.focus();
    const release = await saveAndHold();
    await editIn('main', 1);
    if (left === 'before') await show('main');
    release();
    await settle(1);
    await settled();
    if (left === 'after') await show('main');
    expect(await editsOnDisk()).toEqual([0]);
    expect(dropped).not.toHaveBeenCalled();
    expect(heldDrafts()).toBe(1);
    expect(app.file()!.modified).toBe(true);
    await save('main', 2); // now it does save edits of its own
    expect(await editsOnDisk()).toEqual([0, 1]);
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(heldDrafts()).toBe(0);
    expect(app.file()!.modified).toBe(false);
  });

  it('stay when they are newer than the save that was running when the tab was left before', async () => {
    await openApp();
    await editIn('main', 1);
    const release = await saveAndHold();
    await show();
    await show('main');
    await editIn('main', 2);
    await show();
    release();
    await settle(1);
    expect(app.file()!.modified).toBe(true);
    expect(heldDrafts()).toBe(1);
    await show('main');
    await save('main', 2);
    expect(await editsOnDisk()).toEqual([1, 2]);
    expect(app.file()!.modified).toBe(false);
  });

  it('are written by their own waiting save, also over what another pane saved', async () => {
    await openApp();
    await show('main', 'other');
    await editIn('main', 1);
    await editIn('other', 1);
    await editIn('other', 2);
    await save('other', 1);
    document.querySelector<HTMLElement>(`#main ${which.toolbar}`)!.focus();
    const release = await saveAndHold();
    await show();
    expect(app.file()!.modified).toBe(true);
    release();
    await settle(2);
    expect(await editsOnDisk()).toEqual([2, 1]);
    expect(app.file()!.modified).toBe(false);
    expect(heldDrafts()).toBe(0);
    expect(dropped).not.toHaveBeenCalled();
  });

  it('are held without the views that had them before', async () => {
    await openApp();
    await edit(1);
    const gone: EditorView[] = [];
    for (let visit = 0; visit < 4; visit += 1) {
      gone.push(...editorViews);
      await show();
      if (visit < 3) await show('main');
    }
    expect(gone).toHaveLength(4);
    expect(new Set(gone).size).toBe(4);
    for (const view of gone) {
      expect(view.draft).toBeUndefined();
      expect(Object.values(view).filter((value) => typeof value === 'function')).toEqual([]);
    }
    // Everything that can be reached from the one draft.
    expect(editorDrafts.size).toBe(1);
    const seen = new Set<unknown>();
    const walk = (value: unknown) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      Object.values(value).forEach(walk);
    };
    walk([...editorDrafts.values()][0]);
    expect(gone.filter((view) => seen.has(view))).toEqual([]);
  });
});

describe('a tab left in the middle of something', { timeout: 20_000 }, () => {
  it('marks a PDF as unsaved when a note is typed into after a save', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    await start(pdf, false, `data:application/pdf;base64,${await doc.saveAsBase64()}`);
    act(() => { fireEvent.keyDown(document.body, { key: 't' }); });
    const overlay = document.querySelector('.pe-annotation-layer')!;
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 200, height: 200 } as DOMRect);
    await act(async () => { fireEvent.mouseDown(overlay, { clientX: 50, clientY: 50 }); await pause(30); });
    const release = await saveAndHold();
    await leave();
    await back();
    const note = () => document.querySelector<HTMLTextAreaElement>('.pe-text-annotation textarea')!;
    act(() => note().focus());
    release();
    await settle(1);
    expect(app.file()!.modified).toBe(false);
    await act(async () => { fireEvent.change(note(), { target: { value: 'hello' } }); await pause(30); });
    expect(app.file()!.modified).toBe(true);
    await leave();
    expect(heldDrafts()).toBe(1);
    await back();
    expect(note().value).toBe('hello');
  });

  const start = async (which: Editor, strict = false, content = '') => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    editor = which;
    render(strict ? <StrictMode><App start={content} /></StrictMode> : <App start={content} />);
    await ready();
    await act(async () => { await pause(400); });
  };
  const leave = () => act(async () => { app.show(); await pause(50); });
  const back = async () => {
    act(() => app.show('main'));
    await ready();
    await act(async () => { await pause(400); });
  };

  it.each([false, true])('keeps the text being typed into an Excel cell (while a save runs: %s)', async (saving) => {
    await start(xlsx);
    const cell = () => [...document.querySelectorAll('td')].find((td) => !td.textContent)!;
    await act(async () => { fireEvent.mouseDown(cell()); fireEvent.doubleClick(cell()); await pause(30); });
    await leave();
    expect(heldDrafts()).toBe(0); // opened, but nothing typed
    expect(app.file()!.modified).toBe(false);
    await back();
    let release = () => {};
    if (saving) {
      await edit(1);
      release = await saveAndHold();
    }
    await act(async () => { fireEvent.mouseDown(cell()); fireEvent.doubleClick(cell()); await pause(30); });
    await act(async () => { fireEvent.change(document.activeElement!, { target: { value: 'hello' } }); await pause(30); });
    await leave();
    release();
    if (saving) await settle(1);
    expect(app.file()!.modified).toBe(true);
    await back();
    expect(document.body.textContent).toContain('hello');
    expect(app.file()!.modified).toBe(true);
    const before = written.length;
    act(() => key());
    await settle(before + 1);
    const files = (await JSZip.loadAsync(written.at(-1)!.data, { base64: true })).files;
    const sheets = await Promise.all(Object.keys(files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).map((n) => files[n].async('string')));
    expect(sheets.join()).toContain('hello');
    expect(app.file()!.modified).toBe(false);
  });

  const showPanes = async (...panes: string[]) => {
    act(() => app.show(...panes));
    await ready();
    await act(async () => { await pause(400); });
  };
  const saveInPane = async (id: string, count: number) => {
    act(() => { document.querySelector<HTMLElement>(`#${id} ${editor.toolbar}`)!.focus(); key(); });
    await settle(count);
    await act(async () => { await pause(400); });
  };

  /** Types into a cell of one of the Excel panes. */
  const type = async (id: string, ref: string, value: string) => {
    const cell = document.querySelector(`#${id} [data-cell-ref="${ref}"]`)!;
    await act(async () => { fireEvent.mouseDown(cell); fireEvent.doubleClick(cell); await pause(30); });
    const input = document.querySelector(`#${id} .xe-cell-input`)!;
    await act(async () => { fireEvent.change(input, { target: { value } }); await pause(30); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); await pause(30); });
  };
  /** The cells and texts of the n-th written Excel file. */
  const textsOnDisk = async (n: number) => {
    const files = (await JSZip.loadAsync(written[n].data, { base64: true })).files;
    return (await Promise.all(['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml'].map((name) => files[name]?.async('string')))).join();
  };

  it('does not bring back in Excel what was undone and saved', async () => {
    const text = (ref: string) => document.querySelector(`#left [data-cell-ref="${ref}"]`)!.textContent;
    const click = (title: string) => act(async () => { fireEvent.click(document.querySelector(`#left button[title^="${title}"]`)!); await pause(30); });
    await start(xlsx);
    await showPanes('left', 'right');
    await type('left', 'A1', 'first');
    await type('left', 'A1', 'secret');
    await saveInPane('left', 1);
    await type('right', 'B2', 'mine');
    for (let i = 0; i < 5 && text('A1'); i += 1) await click('Undo');
    expect(text('A1')).toBe('');
    await saveInPane('left', 2);
    expect(await textsOnDisk(0)).toContain('secret');
    expect(await textsOnDisk(1)).not.toContain('secret');
    await showPanes('left');
    expect(text('A1') + text('B2')!).toBe('');
    expect(dropped.mock.calls).toEqual([['/w/a.xlsx', 'saved']]);
    expect(app.file()!.modified).toBe(false);
    await saveInPane('left', 3);
    expect(await textsOnDisk(2)).not.toMatch(/secret|mine/);
    await click('Redo');
    expect(text('A1')).not.toBe('');
    expect(app.file()!.modified).toBe(true);
    await saveInPane('left', 4);
    await click('Undo');
    expect(app.file()!.modified).toBe(true);
  });

  // `edited`: when the right pane gets its edit, before or after a save that changes nothing in the file.
  it.each(['after', 'before'])('keeps the edit of an Excel pane made %s the other pane saved what was in the file already', async (edited) => {
    await start(xlsx);
    await showPanes('left', 'right');
    await type('left', 'A1', 'a');
    await saveInPane('left', 1);
    if (edited === 'before') await type('right', 'B2', 'mine');
    await type('left', 'A1', 'b');
    await type('left', 'A1', 'a');
    await saveInPane('left', 2);
    expect(written[1].data).toBe(written[0].data);
    if (edited === 'after') await type('right', 'B2', 'mine');
    await showPanes('left');
    expect(dropped).not.toHaveBeenCalled();
    expect(app.file()!.modified).toBe(true);
    await saveInPane('left', 3);
    expect(await textsOnDisk(2)).toContain('mine');
    expect(app.file()!.modified).toBe(false);
  });

  it('keeps the slide of a closed PowerPoint pane when the other pane saves without edits of its own', async () => {
    const click = (selector: string) => act(async () => { fireEvent.click(document.querySelector(selector)!); await pause(30); });
    await start(editors[2]);
    await showPanes('left', 'right');
    await click('#left .px-add-slide-compact');
    await click('#right .px-add-slide-compact');
    await showPanes('right');
    await click('#right button[title*="Cmd+Z"]');
    expect(app.file()!.modified).toBe(true); // the slide of the closed pane
    await saveInPane('right', 1);
    expect(dropped).not.toHaveBeenCalled();
    expect(await editsOnDisk()).toEqual([0]);
    expect(app.file()!.modified).toBe(true);
    expect(heldDrafts()).toBe(0); // on screen now
    await saveInPane('right', 2);
    expect(await editsOnDisk()).toEqual([0, 1]);
    expect(app.file()!.modified).toBe(false);
  });

  it.each([false, true])('keeps the images of a Word file (strict mode: %s)', async (strict) => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const live = new Set<string>();
    let made = 0;
    Object.assign(URL, {
      createObjectURL: () => { made += 1; live.add(`blob:${made}`); return `blob:${made}`; },
      revokeObjectURL: (url: string) => { live.delete(url); },
    });
    const src = () => document.querySelector('[contenteditable="true"] img')!.getAttribute('src')!;
    await start(editors[3], strict);
    await act(async () => { bridge('docx', 'setHtml', { html: `<p>EDIT <img src="${png}" width="10" height="10"></p>` }); await pause(20); });
    act(() => key());
    await settle(1);
    await leave();
    await back(); // read from the file: the image is a blob URL now
    expect(live).toContain(src());
    await act(async () => {
      const text = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
      text.insertAdjacentHTML('beforeend', '<p><mark class="dx-find-hit">EDIT</mark></p>');
      fireEvent.input(text);
      await pause(20);
    });
    await leave();
    expect(live.size).toBe(1);
    await back();
    expect(live).toContain(src());
    expect(document.querySelector('mark.dx-find-hit')).toBeNull();
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 2]);
    expect(await Promise.all(written.map((w) => entries(w.data, /^word\/media\/.+/)))).toEqual([1, 1]);
    await edit(3);
    await leave();
    act(() => app.close());
    await act(async () => { await pause(100); });
    expect(heldDrafts()).toBe(0);
    expect(live.size).toBe(0); // nothing leaks once the draft is dropped
  });

  it('gives each of two views of a Word file its own images', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const live = new Set<string>();
    let made = 0;
    Object.assign(URL, {
      createObjectURL: () => { made += 1; live.add(`blob:${made}`); return `blob:${made}`; },
      revokeObjectURL: (url: string) => { live.delete(url); },
    });
    const showBoth = async () => {
      act(() => app.show('main', 'other'));
      await ready();
      await act(async () => { await pause(400); });
    };
    const text = (id: string) => document.querySelector<HTMLElement>(`#${id} [contenteditable="true"]`)!;
    const src = (id: string) => text(id).querySelector('img')!.getAttribute('src')!;
    const addIn = (id: string) => act(async () => {
      text(id).insertAdjacentHTML('beforeend', '<p>EDIT</p>');
      fireEvent.input(text(id));
      await pause(20);
    });
    const saveIn = async (id: string, count: number) => {
      act(() => { document.querySelector<HTMLElement>(`#${id} .de-toolbar select`)!.focus(); key(); });
      await settle(count);
      await act(async () => { await pause(400); });
    };
    const eachHasItsOwn = () => {
      expect(src('main')).not.toBe(src('other'));
      expect([...live].sort()).toEqual([src('main'), src('other')].sort());
    };
    await start(editors[3]);
    await act(async () => { bridge('docx', 'setHtml', { html: `<p>EDIT <img src="${png}" width="10" height="10"></p>` }); await pause(20); });
    await saveIn('main', 1);
    await leave();
    await showBoth();
    await addIn('main');
    await leave();
    await showBoth();
    eachHasItsOwn();
    await saveIn('main', 2); // `other` loads the file again and frees the images it had
    eachHasItsOwn();
    await addIn('other');
    await saveIn('other', 3);
    eachHasItsOwn();
    expect(await editsOnDisk()).toEqual([1, 2, 3]);
    expect(await Promise.all(written.map((w) => entries(w.data, /^word\/media\/.+/)))).toEqual([1, 1, 1]);
    await addIn('main');
    await addIn('other');
    await act(async () => { app.show('other'); await pause(50); });
    await saveIn('other', 4); // drops the draft of `main`, with its images
    expect(dropped).toHaveBeenCalledTimes(1);
    expect([...live]).toEqual([src('other')]);
  });

  it('never makes a draft of the blank page of a Word file that could not be read', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    await start(editors[3], false, `data:application/x;base64,${btoa('this is no Word file')}`);
    await edit(1);
    act(() => key());
    await leave();
    expect(heldDrafts()).toBe(0);
    await back();
    expect(app.file()!.modified).toBe(false);
    act(() => key());
    await act(async () => { await pause(300); });
    expect(written).toEqual([]);
    report.mockRestore();
  });
});

it('the open files and the drafts of a renamed folder get the same new paths', () => {
  const files = [{ path: '/w/old/a.docx', name: 'a.docx' }, { path: '/w/b.docx', name: 'b.docx' }];
  const next = renameOpenFiles<typeof files[number]>((p) => p.replace('/w/old/', '/w/new/'), (p) => p.split('/').pop()!)(files);
  expect(next).toEqual([{ path: '/w/new/a.docx', name: 'a.docx' }, files[1]]);
  expect(next[1]).toBe(files[1]);
});

it('the app releases and moves drafts', () => {
  const source = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');
  expect(source).toContain('useEditorDrafts(openFiles);');
  expect(source).toContain('useDroppedDraftNotice(');
  // Every place that gives open files new paths takes the drafts along.
  expect(source.match(/setOpenFiles\(renameOpenFiles\(/g)).toHaveLength(4);
  expect(source).not.toMatch(/\.\.\.f, path: /);
});

it('a write that never ends is reported as failed, and the waiting save is written', async () => {
  await open(pdf);
  await edit(1);
  gate = new Promise(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    act(() => { key(); key(); });
    await act(async () => {
      for (let i = 0; i < 500 && !running; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await new Promise((resolve) => setImmediate(resolve));
      }
    });
    expect(running).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS - 1000); });
    expect(written).toEqual([]);
    gate = null;
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(report).toHaveBeenCalledWith('[PdfEditor] Save failed:', expect.any(Error));
    report.mockRestore();
    await act(async () => {
      for (let i = 0; i < 500 && !written.length; i += 1) {
        await vi.advanceTimersByTimeAsync(1);
        await new Promise((resolve) => setImmediate(resolve));
      }
    });
  } finally {
    vi.useRealTimers();
  }
  expect(await editsOnDisk()).toEqual([1]);
  expect(modified).toBe(false);
});

describe('Save from the command palette', () => {
  const file = { kind: 'docx', path: 'a' };
  const notify = vi.fn();
  const saved: string[] = [];
  let unregister: Array<() => void> = [];
  const mount = (html: string) => {
    document.body.innerHTML = html;
    document.querySelectorAll<HTMLElement>('.docx-editor').forEach((root) => {
      unregister.push(registerSelfSavingEditor({ path: 'a', root: () => root, save: () => { saved.push(root.id); } }));
    });
  };
  beforeEach(() => { notify.mockClear(); saved.length = 0; });
  afterEach(() => { unregister.forEach((f) => f()); unregister = []; document.body.innerHTML = ''; });

  it('saves the view in the active pane when the file is open in two', () => {
    mount(`<div class="editor-area"><div class="editor-split-pane"><div class="docx-editor" id="left"></div></div>
      <div class="editor-split-pane focused"><div class="docx-editor" id="right"></div></div></div>`);
    saveActiveFile(file, () => {}, { notify });
    expect(saved).toEqual(['right']);
    expect(notify).not.toHaveBeenCalled();
  });

  it('says that the file is not shown when the editor panel is hidden, and that it is not loaded when it is not', () => {
    mount('');
    saveActiveFile(file, () => {}, { notify });
    runFileSaveShortcut(file, () => {}, { notify });
    saveActiveFile({ ...file, loaded: false }, () => {}, { notify });
    mount('<div class="editor-area"></div>');
    saveActiveFile(file, () => {}, { notify });
    expect(notify.mock.calls.flat()).toEqual(['notShown', 'notShown', 'notLoaded', 'notLoaded']);
  });
});

it('a failed save does not stop the waiting one', async () => {
  const enqueue = createSaveQueue();
  const failed = enqueue('', () => Promise.reject(new Error('disk full')));
  const next = enqueue('', async () => 'saved');
  await expect(failed).rejects.toThrow('disk full');
  await expect(next).resolves.toBe('saved');
});

describe('which editor a save goes to', () => {
  const save = vi.fn();
  const notify = vi.fn();
  const saved: string[] = [];
  let unregister: Array<() => void> = [];
  const mount = (html: string) => {
    document.body.innerHTML = html;
    document.querySelectorAll<HTMLElement>('[data-path]').forEach((root) => {
      const path = root.dataset.path!;
      unregister.push(registerSelfSavingEditor({ path, root: () => root, save: () => { saved.push(path); } }));
    });
  };
  const focus = (selector: string) => document.querySelector<HTMLElement>(selector)!.focus();
  const split = `<div class="editor-area"><button id="tab"></button>
    <div class="editor-split-pane"><select id="one"></select><div class="docx-editor" data-path="a"></div></div>
    <div class="editor-split-pane"><select id="two"></select><div class="pdf-editor" data-path="b"></div></div></div>
    <button id="chat"></button>`;
  const active = { kind: 'docx', path: 'a' };

  beforeEach(() => { save.mockClear(); notify.mockClear(); saved.length = 0; });
  afterEach(() => { unregister.forEach((f) => f()); unregister = []; document.body.innerHTML = ''; });

  it('saves the editor of the pane whose file list has the focus', () => {
    mount(split);
    focus('#two');
    runFileSaveShortcut(active, save, { notify });
    focus('#one');
    runFileSaveShortcut(active, save, { notify });
    expect(saved).toEqual(['b', 'a']);
    expect(save).not.toHaveBeenCalled();
  });

  it('saves the active file from the panel toolbar, and nothing from elsewhere', () => {
    mount(split);
    focus('#tab');
    runFileSaveShortcut(active, save, { notify });
    expect(saved).toEqual(['a']);
    focus('#chat');
    runFileSaveShortcut(active, save, { notify });
    expect(saved).toEqual(['a']);
  });

  it('says why nothing was saved', () => {
    mount(split);
    runFileSaveShortcut(active, save, { notify });
    runFileSaveShortcut({ ...active, loaded: false }, save, { notify });
    runFileSaveShortcut({ kind: 'text', path: 't', loaded: false }, save, { notify });
    focus('#two');
    runFileSaveShortcut(active, save, { notify, isLoaded: () => false });
    expect(notify.mock.calls.flat()).toEqual(['several', 'notLoaded', 'notLoaded', 'notLoaded']);
    expect(saved).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('saves the active file once from a menu', () => {
    mount(split);
    saveActiveFile(active, save, { notify });
    expect(saved).toEqual(['a']);
    saveActiveFile({ kind: 'text', path: 't' }, save, { notify });
    expect(save).toHaveBeenCalledTimes(1);
    saveActiveFile({ kind: 'pptx', path: 'c' }, save, { notify });
    expect(notify.mock.calls).toEqual([['notLoaded']]);
  });
});
