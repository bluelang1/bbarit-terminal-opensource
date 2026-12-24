// The one place every closed tab goes through is disposeTerminal in XTerminal.tsx.
import { afterEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn(async () => undefined as unknown));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()), invoke, isTauri: () => true,
}));

import { disposeTerminal, releaseTerminalRuntime } from '../../XTerminal';

const ended = () => (invoke.mock.calls as unknown[][]).filter(([name]) => name === 'share_end_for_terminal').map(([, args]) => args);

afterEach(() => { invoke.mockClear(); });

it('closing a tab ends its share', () => {
  disposeTerminal('t1');
  expect(ended()).toEqual([{ terminalId: 't1' }]);
});

it('popping a tab out into its own window does not', () => {
  releaseTerminalRuntime('t1');
  expect(ended()).toEqual([]);
});
