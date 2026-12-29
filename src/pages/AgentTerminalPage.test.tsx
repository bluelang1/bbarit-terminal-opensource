// A tab in a window of its own: App.tsx does not run there, so the page itself has to tell the input
// gate which key sends, and what Claude Code has reported.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tauri = vi.hoisted(() => ({
  chat: {} as Record<string, string>,
  state: 'idle' as string | undefined,
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: async (command: string) => (command === 'claude_chat_keybindings' ? { chat: tauri.chat } : undefined),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    tauri.listeners.set(name, fn);
    return () => { tauri.listeners.delete(name); };
  },
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'term-popout', close: async () => {} }) }));
vi.mock('@monaco-editor/react', () => ({ default: () => null }));
vi.mock('../XTerminal', () => ({
  XTerminal: () => null, getTerminalAgentState: () => tauri.state, isTerminalAgentRunning: () => tauri.state !== undefined,
}));
vi.mock('../share/host/shareMounts', () => ({ PoppedOutShareBar: () => null }));
vi.mock('../config/ConfigContext', () => ({ useConfig: () => ({ config: { agent: {} } }) }));
vi.mock('./windowUtils', () => ({ getSubWindowContext: async () => { throw new Error('none'); } }));
vi.mock('../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { resetClaudeSubmitKey } from '../terminal/claudeSubmitKey';
import { leftoverOf, markLeftover } from '../terminal/inputBox';
import { resetInputGate, setInputGateHost, submitKeyFor, writeHumanInput } from '../terminal/inputGate';
import { requestHistoryOf } from '../terminal/requestHistory';
import AgentTerminalPage from './AgentTerminalPage';

const T = 'term-1';
const open = async (cliType: string) => {
  window.history.replaceState(null, '', `/?terminalId=${T}&cliType=${cliType}`);
  const page = render(<AgentTerminalPage />);
  await act(async () => {});
  return page;
};

beforeEach(() => {
  localStorage.clear();
  resetInputGate();
  resetClaudeSubmitKey();
  tauri.chat = { enter: 'chat:newline', 'shift+enter': 'chat:submit' };
  tauri.state = 'idle';
});
afterEach(() => { cleanup(); resetInputGate(); resetClaudeSubmitKey(); window.history.replaceState(null, '', '/'); });

describe('a Claude tab in a window of its own', () => {
  it('sends with the key of Claude Code’s own bindings, and with Enter after the window is closed', async () => {
    const page = await open('claude');
    expect(submitKeyFor(T).key).toBe('\x1b[13;2u');
    expect(submitKeyFor(T).uncertain).toBeUndefined();
    tauri.state = 'blocked';
    expect(submitKeyFor(T)).toMatchObject({ key: '\r', uncertain: true });
    tauri.state = undefined;
    expect(submitKeyFor(T)).toMatchObject({ key: '\r', uncertain: true });
    page.unmount();
    tauri.state = 'idle';
    expect(submitKeyFor(T)).toEqual({ key: '\r', presses: 1 });
  });

  it('keeps Enter in a tab of another agent', async () => {
    await open('codex');
    expect(submitKeyFor(T).key).toBe('\r');
  });

  it('ends the mark of a guest’s text with the report of the prompt, and writes no history', async () => {
    const page = await open('claude');
    // As XTerminal does: the terminal is in this window.
    setInputGateHost({ getWriter: () => () => {} });
    markLeftover(T, 'Bob', 1);
    const report = (terminalId: string) => tauri.listeners.get('claude-prompt-reported')?.({ payload: { terminalId, prompt: 'hello' } });
    // Only the report of exactly the text that is known to be in the box counts.
    writeHumanInput(T, 'hello', () => {});
    writeHumanInput(T, '\x1b[13;2u', () => {});
    report('other');
    expect(leftoverOf(T)?.name).toBe('Bob');
    report(T);
    expect(leftoverOf(T)).toBeUndefined();
    expect(requestHistoryOf(T)).toEqual([]);
    page.unmount();
    await act(async () => {});
    expect(tauri.listeners.size).toBe(0);
  });
});
