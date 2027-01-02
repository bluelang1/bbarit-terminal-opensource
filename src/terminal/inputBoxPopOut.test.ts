// The one place where the main window lets go of a terminal that goes into a window of its own, and the one
// where a tab is closed (XTerminal.tsx).
import { afterEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn(async () => undefined as unknown));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()), invoke, isTauri: () => false,
}));

import { disposeTerminal, releaseTerminalRuntime } from '../XTerminal';
import { feedInputBox, inputBoxForTests, inputBoxMayHoldText, promptReported, resetInputBoxes, wasPoppedOut } from './inputBox';

afterEach(() => { resetInputBoxes(); localStorage.clear(); });

it('popping a tab out is remembered at once, and what was sent before it is forgotten', () => {
  feedInputBox('t1', 'hi\r', { needsReport: true });
  expect(inputBoxForTests('t1').sent).not.toBeNull();
  releaseTerminalRuntime('t1');
  expect([wasPoppedOut('t1'), inputBoxForTests('t1').sent]).toEqual([true, null]);
  promptReported('t1', { text: 'hi' });
  expect(inputBoxMayHoldText('t1')).toBe(true);
  // Kept by the storage alone, as after a restart.
  resetInputBoxes();
  expect([wasPoppedOut('t1'), wasPoppedOut('t2')]).toEqual([true, false]);
});

it('closing the tab forgets it', () => {
  releaseTerminalRuntime('t1');
  disposeTerminal('t1');
  expect(wasPoppedOut('t1')).toBe(false);
});
