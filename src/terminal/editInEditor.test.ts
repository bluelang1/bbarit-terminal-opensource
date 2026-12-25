import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetInputGate, setInputGateHost } from './inputGate';
import { canEditInputInEditor, sendEditInEditor } from './editInEditor';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

const T = 'term-1';

beforeEach(() => {
  vi.useFakeTimers();
  resetInputGate();
  invokeMock.mockReset();
});

afterEach(() => {
  resetInputGate();
  vi.useRealTimers();
});

describe('edit input in editor (Ctrl+G)', () => {
  it('sends exactly one Ctrl+G byte, unwrapped and without Enter', async () => {
    const writes: string[] = [];
    setInputGateHost({
      getWriter: (id) => (id === T ? (data: string) => { writes.push(data); } : null),
      getAgentState: () => undefined,
      isBracketedPaste: () => true, // Claude Code turns it on: a wrapped \x07 would be pasted text
    });
    const done = sendEditInEditor(T);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(done).resolves.toMatchObject({ ok: true });
    expect(writes).toEqual(['\x07']);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('is offered only for CLIs that document the key, never in a shell', () => {
    for (const cli of ['claude', 'codex', 'gemini', 'pi']) expect(canEditInputInEditor(cli)).toBe(true);
    for (const cli of ['shell', undefined, 'ollama', 'bbarit', 'opencode', 'cursor', 'kimi', 'qwen']) {
      expect(canEditInputInEditor(cli)).toBe(false);
    }
  });
});
