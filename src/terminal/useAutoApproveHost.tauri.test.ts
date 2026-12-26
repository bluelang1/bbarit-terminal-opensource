import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

// The report of the SessionStart hook, from the event of the app to the mark of the tab.
const tauri = vi.hoisted(() => ({ listeners: new Map<string, (e: { payload: unknown }) => void>() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn(async () => undefined) }));
vi.mock('../mainWindow', () => ({ isMainWindow: () => true }));
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    tauri.listeners.set(name, cb);
    return () => { tauri.listeners.delete(name); };
  }),
}));

import { AGENT_GONE_EVENT, setAgentPresenceHost } from './agentPresence';
import { isOnlyMarked, noteForeignWork } from './autoApproveHost';
import type { ChatDrivenConfig } from './chatDriven';
import { useAutoApproveHost } from './useAutoApproveHost';

it('hears of a new conversation, until it stops', async () => {
  setAgentPresenceHost(() => 'running');
  const { unmount } = renderHook(useAutoApproveHost, { initialProps: {
    projects: [], chats: {} as ChatDrivenConfig, jobs: [], isLoaded: () => false, parentOf: () => undefined,
  } });
  noteForeignWork('a', 'guests');
  const report = tauri.listeners.get('claude-session-reported')!;
  const say = (source: string) => report({ payload: { terminalId: 'a', sessionId: `s-${source}`, source } });
  report({ payload: null });
  say('startup');
  expect(isOnlyMarked('a')).toBe(true);
  window.dispatchEvent(new CustomEvent(AGENT_GONE_EVENT, { detail: { terminalId: 'a' } }));
  say('startup');
  // The first report had the mark, and this is the same conversation.
  expect(isOnlyMarked('a')).toBe(true);
  window.dispatchEvent(new CustomEvent(AGENT_GONE_EVENT, { detail: { terminalId: 'a' } }));
  report({ payload: { terminalId: 'a', sessionId: 'new', source: 'startup' } });
  expect(isOnlyMarked('a')).toBe(false);
  unmount();
  await vi.waitFor(() => expect(tauri.listeners.has('claude-session-reported')).toBe(false));
});
