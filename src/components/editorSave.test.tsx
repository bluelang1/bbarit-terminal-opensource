import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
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

// Vitest resolves mammoth's Node build, which takes the file as `buffer`.
vi.mock('mammoth', async (importActual) => {
  const actual = await importActual<typeof import('mammoth')>();
  const lib = (actual as { default?: typeof actual }).default ?? actual;
  return {
    ...lib,
    convertToHtml: (input: { arrayBuffer: ArrayBuffer }, options: object) =>
      lib.convertToHtml({ buffer: Buffer.from(new Uint8Array(input.arrayBuffer)) }, options),
  };
});

import { KeybindingManager } from '../keybindings/KeybindingManager';
import { DocxEditor } from './DocxEditor';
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
afterEach(() => { km.destroy(); cleanup(); });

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

describe.each(editors)('content handed back to the $kind editor', (which) => {
  // Word asks before it rewrites a file that had content when it was opened.
  beforeEach(() => { vi.spyOn(window, 'confirm').mockReturnValue(true); });

  it('does not bring the old file back when the tab is left with a newer edit pending', async () => {
    await open(which, true);
    await edit(1);
    let release = () => {};
    gate = new Promise((resolve) => { release = resolve; });
    act(() => key());
    await act(async () => { await vi.waitFor(() => expect(running).toBe(1), { timeout: 4000 }); });
    await edit(2);
    release();
    await settle(1);
    act(() => showTab(false));
    act(() => showTab(true));
    await ready();
    await act(async () => { await pause(500); });
    act(() => key());
    await settle(2);
    expect(await editsOnDisk()).toEqual([1, 1]);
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

describe.each(editors)('one $kind file in two views', (which) => {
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
