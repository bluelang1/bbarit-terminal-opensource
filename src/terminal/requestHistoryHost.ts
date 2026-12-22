// Feeds terminal/requestHistory.ts from committed prompts (terminal/lastCommand.ts). The main
// window owns the store. A tab popped out into its own window is typed into there, so that
// window sends its prompts to the main one instead of writing the same KV key itself.

import { invoke, isTauri } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { refreshClaudeSubmitKey, type ClaudeKeybindings } from './claudeSubmitKey';
import { subscribeCommittedCommands } from './lastCommand';
import { recordHostPrompt } from './requestHistory';

const COMMITTED_EVENT = 'request-history-committed';
/** A forwarded time older than this (or in the future) is not believed. */
const MAX_EVENT_AGE_MS = 60 * 60 * 1000;

interface ForwardedPrompt { terminalId: string; text: string; truncated: boolean; at: number }

/** Only text that certainly went to a running agent (CommittedCommandInfo.prompt). */
function subscribeAgentPrompts(fn: (p: ForwardedPrompt) => void): () => void {
  return subscribeCommittedCommands((terminalId, _cmd, info) => {
    if (info.prompt) fn({ terminalId, text: info.prompt, truncated: info.truncated, at: info.at });
  });
}

/**
 * Main window: record prompts typed here and those sent over by popped-out tabs. Any window can
 * send the event, and a late one may name a tab that was just closed: only `isOpenTab` ids are
 * recorded, so no key is left behind without a tab to delete it.
 */
export function startRequestHistoryRecorder(isOpenTab: (terminalId: string) => boolean): () => void {
  const record = (p: ForwardedPrompt) => {
    if (isOpenTab(p.terminalId)) recordHostPrompt(p.terminalId, p.text, { at: p.at, truncated: p.truncated });
  };
  const stopLocal = subscribeAgentPrompts(record);
  if (!isTauri()) return stopLocal;
  const remote = listen<Partial<Record<keyof ForwardedPrompt, unknown>> | null>(COMMITTED_EVENT, (e) => {
    const { terminalId, text, truncated, at } = e.payload ?? {};
    if (typeof terminalId !== 'string' || typeof text !== 'string') return;
    const now = Date.now();
    const believable = typeof at === 'number' && at <= now && now - at < MAX_EVENT_AGE_MS;
    record({ terminalId, text, truncated: truncated === true, at: believable ? at : now });
  });
  remote.catch((e) => { console.error('[RequestHistory] listen failed:', e); });
  return () => {
    stopLocal();
    void remote.then((un) => un()).catch(() => {});
  };
}

/** Popped-out tab window: hand committed prompts to the main window. */
export function startRequestHistoryForwarder(): () => void {
  if (!isTauri()) return () => {};
  // Which Enter submits decides what counts as sent; App.tsx loads it for the main window only.
  const loadSubmitKey = () => {
    void refreshClaudeSubmitKey(() => invoke<ClaudeKeybindings>('claude_chat_keybindings'));
  };
  loadSubmitKey();
  window.addEventListener('focus', loadSubmitKey);
  const stop = subscribeAgentPrompts((p) => {
    void emitTo('main', COMMITTED_EVENT, p).catch((e) => {
      console.error('[RequestHistory] forward failed:', e);
    });
  });
  return () => {
    stop();
    window.removeEventListener('focus', loadSubmitKey);
  };
}
