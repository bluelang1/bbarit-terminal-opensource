// Feeds terminal/requestHistory.ts from committed prompts (terminal/lastCommand.ts). The main
// window owns the store. A tab popped out into its own window is typed into there, so that
// window sends its prompts to the main one instead of writing the same KV key itself.

import { isTauri } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { subscribeCommittedCommands } from './lastCommand';
import { recordHostPrompt } from './requestHistory';

const COMMITTED_EVENT = 'request-history-committed';

/** Prompts that went to an agent; lines for the shell under it or a password prompt are left out. */
function subscribeAgentPrompts(fn: (terminalId: string, text: string) => void): () => void {
  return subscribeCommittedCommands((terminalId, _cmd, info) => {
    if (!info.notForAgent) fn(terminalId, info.text);
  });
}

/** Main window: record prompts typed here and those sent over by popped-out tabs. */
export function startRequestHistoryRecorder(): () => void {
  const stopLocal = subscribeAgentPrompts((terminalId, text) => recordHostPrompt(terminalId, text));
  if (!isTauri()) return stopLocal;
  const remote = listen<{ terminalId?: unknown; text?: unknown }>(COMMITTED_EVENT, (e) => {
    const { terminalId, text } = e.payload ?? {};
    if (typeof terminalId === 'string' && typeof text === 'string') recordHostPrompt(terminalId, text);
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
  return subscribeAgentPrompts((terminalId, text) => {
    void emitTo('main', COMMITTED_EVENT, { terminalId, text }).catch((e) => {
      console.error('[RequestHistory] forward failed:', e);
    });
  });
}
