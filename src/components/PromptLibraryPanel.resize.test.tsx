import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: {} as Record<string, string>,
  kvSet: vi.fn(async (_key: string, _value: string) => {}),
}));

vi.mock('../hooks/useKV', () => ({
  kvGet: vi.fn(async (key: string) => h.store[key] ?? null),
  kvSet: h.kvSet,
}));

vi.mock('../i18n', () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => f ?? k, locale: 'en' }),
}));

import { PromptLibraryPanel } from './PromptLibraryPanel';

const WIDTH_KEY = 'octo-prompt-panel-width';

function panelEl(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-kbd-region="prompts"]') as HTMLElement;
}

function widthCalls() {
  return h.kvSet.mock.calls.filter(([key]) => key === WIDTH_KEY);
}

function overlay() {
  return document.body.querySelector('.prompt-panel-resize-overlay');
}

afterEach(() => {
  cleanup();
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
});

beforeEach(() => {
  h.store = {};
  h.kvSet.mockClear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
});

function renderPanel() {
  return render(<PromptLibraryPanel isOpen onClose={() => {}} onSend={() => {}} />);
}

describe('PromptLibraryPanel resize', () => {
  it('starts at 300 px when nothing is saved', async () => {
    const { container } = renderPanel();
    await act(async () => {});
    expect(panelEl(container).style.width).toBe('300px');
  });

  it('restores the saved width', async () => {
    h.store[WIDTH_KEY] = '420';
    const { container } = renderPanel();
    await waitFor(() => expect(panelEl(container).style.width).toBe('420px'));
  });

  it('dragging the left-edge handle left widens the panel and saves the width once on release', async () => {
    const { container } = renderPanel();
    await act(async () => {});
    const handle = screen.getByRole('separator');

    fireEvent.mouseDown(handle, { button: 0, clientX: 1000, detail: 1 });
    expect(overlay()).toBeNull(); // a plain click mounts no overlay
    fireEvent.mouseMove(document, { clientX: 900 });
    expect(panelEl(container).style.width).toBe('400px');
    expect(overlay()).not.toBeNull(); // terminals underneath do not see the drag
    expect(document.body.style.userSelect).toBe('none');
    fireEvent.mouseMove(document, { clientX: 880 });
    expect(panelEl(container).style.width).toBe('420px');
    expect(widthCalls()).toHaveLength(0);

    fireEvent.mouseUp(document);
    expect(overlay()).toBeNull();
    expect(document.body.style.userSelect).toBe('');
    expect(widthCalls()).toEqual([[WIDTH_KEY, '420']]);
  });

  it('dragging right narrows it, clamped to 240 px', async () => {
    const { container } = renderPanel();
    await act(async () => {});
    const handle = screen.getByRole('separator');
    fireEvent.mouseDown(handle, { button: 0, clientX: 1000, detail: 1 });
    fireEvent.mouseMove(document, { clientX: 1300 });
    fireEvent.mouseUp(document);
    expect(panelEl(container).style.width).toBe('240px');
    expect(widthCalls()).toEqual([[WIDTH_KEY, '240']]);
  });

  it('caps the drag at 60% of the window', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    const { container } = renderPanel();
    await act(async () => {});
    fireEvent.mouseDown(screen.getByRole('separator'), { button: 0, clientX: 900, detail: 1 });
    fireEvent.mouseMove(document, { clientX: 0 });
    fireEvent.mouseUp(document);
    expect(panelEl(container).style.width).toBe('600px');
  });

  it('a click without movement does not save anything', async () => {
    renderPanel();
    await act(async () => {});
    fireEvent.mouseDown(screen.getByRole('separator'), { button: 0, clientX: 1000, detail: 1 });
    fireEvent.mouseUp(document);
    expect(widthCalls()).toHaveLength(0);
  });

  it('double-click resets to 300 px and saves it', async () => {
    h.store[WIDTH_KEY] = '500';
    const { container } = renderPanel();
    await waitFor(() => expect(panelEl(container).style.width).toBe('500px'));
    const handle = screen.getByRole('separator');
    fireEvent.mouseDown(handle, { button: 0, clientX: 1000, detail: 1 });
    fireEvent.mouseUp(document);
    fireEvent.mouseDown(handle, { button: 0, clientX: 1000, detail: 2 });
    expect(panelEl(container).style.width).toBe('300px');
    expect(widthCalls()).toEqual([[WIDTH_KEY, '300']]);
  });

  it('ignores a right-button press', async () => {
    const { container } = renderPanel();
    await act(async () => {});
    fireEvent.mouseDown(screen.getByRole('separator'), { button: 2, clientX: 1000, detail: 1 });
    fireEvent.mouseMove(document, { clientX: 800 });
    fireEvent.mouseUp(document);
    expect(panelEl(container).style.width).toBe('300px');
  });
});
