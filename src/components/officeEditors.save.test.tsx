import { useEffect, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri: () => false, convertFileSrc: (p: string) => p }));
// PDF.js needs a real browser; the save path (pdf-lib) is the real one.
const pdfLoads = vi.hoisted(() => ({ on: true }));
vi.mock('react-pdf', () => ({
  pdfjs: { version: '0', GlobalWorkerOptions: {} },
  Document: ({ children, onLoadSuccess }: { children: ReactNode; onLoadSuccess: (pdf: unknown) => void }) => {
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => { if (pdfLoads.on) onLoadSuccess({ numPages: 1 }); }, []);
    return <div>{children}</div>;
  },
  Page: () => null,
}));

import { KeybindingManager } from '../keybindings/KeybindingManager';
import BookStudio from './BookStudio';
import { DocxEditor } from './DocxEditor';
import { runFileSaveShortcut } from './editorKeyScope';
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
const writes = () => (invoke.mock.calls as unknown as Array<[string, { path: string }]>)
  .filter(([cmd]) => cmd === 'write_file_base64' || cmd === 'write_file').map(([, args]) => args.path);

let pdfData = '';
const style = { bg: '#000', text: '#fff', accent: '#08f' };
const editors = [
  { kind: 'xlsx', path: '/w/a.xlsx', toolbar: '.xe-ribbon-tab', open: (p: string) => <XlsxEditor key={p} filePath={p} xlsxData="" style={style as never} /> },
  { kind: 'pptx', path: '/w/a.pptx', toolbar: '.px-ribbon-tab', open: (p: string) => <PptxEditor key={p} filePath={p} pptxData="" style={style as never} /> },
  { kind: 'pdf', path: '/w/a.pdf', toolbar: '.pe-toolbar button:not([disabled])', open: (p: string) => <PdfEditor key={p} filePath={p} pdfData={pdfData} style={style} /> },
];
const [xlsx, pptx, pdf] = editors;
const docx = { kind: 'docx', path: '/w/a.docx', toolbar: '.de-toolbar select', open: (p: string) => <DocxEditor key={p} filePath={p} docData="" style={style as never} /> };

let km: KeybindingManager;
const appSave = vi.fn();
let active: { kind: string; loaded?: boolean } | undefined;

beforeEach(async () => {
  if (!pdfData) {
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    pdfData = `data:application/pdf;base64,${await doc.saveAsBase64()}`;
  }
  pdfLoads.on = true;
  invoke.mockReset();
  invoke.mockResolvedValue(null);
  appSave.mockClear();
  // The app's manager is attached first and listens in the capture phase, as in App.tsx.
  km = new KeybindingManager();
  km.init();
  km.register('file.save', () => runFileSaveShortcut(active, appSave));
  km.attach();
});
afterEach(() => { km.destroy(); cleanup(); });

const find = (selector: string) => document.querySelector<HTMLElement>(selector);

async function open(...list: Array<typeof docx>) {
  active = { kind: list[0].kind };
  render(<>{list.map((e) => e.open(e.path))}</>);
  await vi.waitFor(() => list.forEach((e) => expect(find(e.toolbar)).not.toBeNull()), { timeout: 4000 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

/** Cmd/Ctrl+S on the focused element; waits long enough for a second write to show up. */
async function pressSave(expected: number) {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac });
    await vi.waitFor(() => expect(writes().length).toBeGreaterThanOrEqual(expected), { timeout: 4000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
}

const blur = () => (document.activeElement as HTMLElement | null)?.blur();

describe.each(editors)('Cmd/Ctrl+S in the $kind editor', (editor) => {
  it('saves once with the focus on its toolbar', async () => {
    await open(editor);
    find(editor.toolbar)!.focus();
    expect(document.activeElement).not.toBe(document.body);
    await pressSave(1);
    expect(writes()).toEqual([editor.path]);
    expect(appSave).not.toHaveBeenCalled();
  });

  it('saves once when nothing is focused', async () => {
    await open(editor);
    blur();
    await pressSave(1);
    expect(writes()).toEqual([editor.path]);
    expect(appSave).not.toHaveBeenCalled();
  });

  it('leaves the key to the app when another surface has the focus or another file is active', async () => {
    await open(editor);
    blur();
    active = { kind: 'text' };
    await pressSave(0);
    active = { kind: editor.kind };
    const outside = document.body.appendChild(document.createElement('button'));
    outside.focus();
    await pressSave(0);
    outside.remove();
    expect(appSave).toHaveBeenCalledTimes(2);
    expect(writes()).toEqual([]);
  });

  it('does not write a file whose content the app has not read yet', async () => {
    await open(editor);
    active = { kind: editor.kind, loaded: false };
    find(editor.toolbar)!.focus();
    await pressSave(0);
    blur();
    await pressSave(0);
    expect(writes()).toEqual([]);
  });

  it('writes only the focused editor, and neither when nothing is focused, next to a Word editor', async () => {
    await open(editor, docx);
    blur();
    await pressSave(0);
    active = { kind: 'docx' };
    await pressSave(0);
    expect(writes()).toEqual([]);

    find(docx.toolbar)!.focus();
    await pressSave(1);
    expect(writes()).toEqual([docx.path]);
    find(editor.toolbar)!.focus();
    await pressSave(2);
    expect(writes()).toEqual([docx.path, editor.path]);
  });
});

describe('Cmd/Ctrl+S before the document is loaded', () => {
  it('does not replace a PDF with an empty page', async () => {
    pdfLoads.on = false;
    await open(pdf);
    blur();
    await pressSave(0);
    expect(writes()).toEqual([]);
  });

  it('does not replace a PowerPoint file with a blank deck', async () => {
    // Unreadable data: once parsed, the editor saves to a sibling copy.
    active = { kind: 'pptx' };
    render(<PptxEditor filePath={pptx.path} pptxData="data:x;base64,AAAA" style={style as never} />);
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
    expect(writes()).toEqual([]);
    await pressSave(1);
    expect(writes()).toEqual(['/w/a.edited.pptx']);
  });

  it('does not replace an Excel file with an empty workbook', async () => {
    active = { kind: 'xlsx' };
    render(xlsx.open(xlsx.path));
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
    expect(writes()).toEqual([]);
  });
});

describe('Cmd/Ctrl+S in Book Studio', () => {
  it('already saves, through its own capture listener', async () => {
    active = { kind: 'book' };
    invoke.mockImplementation((async (cmd: string) => (cmd === 'read_file'
      ? JSON.stringify({ version: 1, title: 'T', author: '', language: 'en', chapters: [] }) : null)) as never);
    render(<BookStudio filePath="/w/a.bbook" style={style as never} isLightTheme={false} fontFamily="monospace" />);
    await vi.waitFor(() => expect(find('.book-studio-btn')).not.toBeNull());
    find('.book-studio-btn')!.focus();
    await pressSave(1);
    expect(writes()).toEqual(['/w/a.bbook']);
  });
});
