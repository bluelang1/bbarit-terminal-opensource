import { createElement, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  editorDrafts, editorViews, enterView, leaveDraft, moveEditorDrafts, releaseEditorDrafts, useDroppedDraftNotice, useEditorDrafts,
  type EditorView,
} from './editorDraft';

const path = '/w/a.xlsx';
const notify = vi.fn();
const microtasks = () => new Promise<void>((resolve) => { queueMicrotask(resolve); });

/** An editor on screen that has unsaved edits. */
function editedView(document: object, draft?: object): EditorView {
  const view: EditorView = { path, content: '', modified: true, stale: false, draft, snapshot: () => document };
  enterView(view);
  return view;
}
function leave(view: EditorView): void {
  editorViews.delete(view);
  leaveDraft(view);
}

beforeEach(() => {
  notify.mockClear();
  renderHook(() => useDroppedDraftNotice(notify));
});
afterEach(() => { cleanup(); editorViews.clear(); releaseEditorDrafts([]); });

describe('a draft that takes the place of the draft of another view', () => {
  const cells = (value: string) => ({ sheets: [{ name: 'Sheet1', cells: { A1: { value } } }], activeSheetIdx: 0 });

  it('is told to the user once, when both views are left', async () => {
    const [first, second] = [editedView(cells('1')), editedView(cells('2'))];
    leave(first);
    await microtasks();
    expect(notify).not.toHaveBeenCalled();
    leave(second);
    await microtasks();
    expect(notify.mock.calls).toEqual([[path, 'edited']]);
    expect(editorDrafts.get(path)!.document).toEqual(cells('2'));
  });

  it('is told under the new path when the file is renamed', async () => {
    editedView(cells('1'));
    editedView(cells('2'));
    moveEditorDrafts((from) => (from === path ? '/w/b.xlsx' : from));
    await microtasks();
    expect(notify.mock.calls).toEqual([['/w/b.xlsx', 'edited']]);
  });

  it('is not told when both have the same content', async () => {
    const [first, second] = [editedView(cells('1')), editedView(cells('1'))];
    leave(first);
    leave(second);
    await microtasks();
    expect(editorDrafts.size).toBe(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    ['a key only one has', { a: 1, b: undefined }, { a: 1, c: undefined }],
    ['a longer list', { a: [1] }, { a: [1, 2] }],
    ['a list and an object', { a: [] }, { a: {} }],
    ['objects that cannot be compared', { a: new Map([[1, 1]]) }, { a: new Map([[1, 2]]) }],
  ])('is told when they differ in %s', async (_, one, other) => {
    const [first, second] = [editedView(one), editedView(other)];
    leave(first);
    leave(second);
    await microtasks();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('is not told when the file was closed, which gives up all edits', async () => {
    const [first, second] = [editedView(cells('1')), editedView(cells('2'))];
    leave(first);
    leave(second);
    releaseEditorDrafts([]);
    await microtasks();
    expect(notify).not.toHaveBeenCalled();
  });

  it('is not told when React closes the file outside act(), which would run all effects at once', async () => {
    const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const before = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
    const Pane = ({ value }: { value: string }) => {
      useLayoutEffect(() => {
        const view = editedView(cells(value));
        return () => leave(view);
      }, [value]);
      return null;
    };
    let close = () => {};
    const App = () => {
      const [files, setFiles] = useState([{ path }]);
      useEditorDrafts(files);
      useLayoutEffect(() => { close = () => setFiles([]); }, []);
      return files.length ? [createElement(Pane, { key: 1, value: '1' }), createElement(Pane, { key: 2, value: '2' })] : null;
    };
    const root = createRoot(document.createElement('div'));
    try {
      root.render(createElement(App));
      await vi.waitFor(() => expect(editorViews.size).toBe(2));
      close();
      await vi.waitFor(() => expect(editorViews.size).toBe(0));
      await vi.waitFor(() => expect(editorDrafts.size).toBe(0));
      expect(notify).not.toHaveBeenCalled();
    } finally {
      root.unmount();
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = before;
    }
  });

  it('is not told when a view goes on from the draft and is left again', async () => {
    const first = cells('1');
    leave(editedView(first));
    leave(editedView(cells('2'), first));
    await microtasks();
    expect(editorDrafts.get(path)!.document).toEqual(cells('2'));
    expect(notify).not.toHaveBeenCalled();
  });
});
