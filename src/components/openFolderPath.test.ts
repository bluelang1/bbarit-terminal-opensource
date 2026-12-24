// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ invoke: vi.fn(), reveal: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }));
vi.mock('@tauri-apps/plugin-opener', () => ({ revealItemInDir: h.reveal }));

import { OPEN_FOLDER_FAILED_EVENT, openFolderPath } from './openFolderPath';

const failures: string[] = [];
const onFailed = (e: Event) => { failures.push((e as CustomEvent<string>).detail); };

beforeEach(() => {
  failures.length = 0;
  h.invoke.mockReset().mockResolvedValue(undefined);
  h.reveal.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.addEventListener(OPEN_FOLDER_FAILED_EVENT, onFailed);
});
afterEach(() => {
  window.removeEventListener(OPEN_FOLDER_FAILED_EVENT, onFailed);
  vi.restoreAllMocks();
});

it('uses the opener plugin and nothing else when that works', async () => {
  await openFolderPath(' /tmp/x ');
  expect(h.reveal).toHaveBeenCalledWith('/tmp/x');
  expect(h.invoke).not.toHaveBeenCalled();
  expect(failures).toEqual([]);
});

it('falls back to our reveal command, never to the shell plugin', async () => {
  h.reveal.mockRejectedValue('no');
  await openFolderPath('/tmp/x');
  expect(h.invoke.mock.calls).toEqual([['reveal_in_explorer', { path: '/tmp/x' }]]);
  expect(failures).toEqual([]);
});

it('reports a failure of both', async () => {
  h.reveal.mockRejectedValue('no');
  h.invoke.mockRejectedValue('Path does not exist');
  await openFolderPath('/tmp/x');
  expect(failures).toEqual(['Failed to open: /tmp/x — Path does not exist']);
});
