// Last top tab of the right prompt panel (current project / All / History / chat of a shared tab /
// approval requests), remembered across panel opens and app restarts. Pure helpers so the parse
// rules are unit-tested; PromptLibraryPanel owns the state.

import { formatShortcut } from './shortcutLabel';

export type PromptPanelTab = 'project' | 'all' | 'history' | 'chat' | 'approvals';

export const PROMPT_PANEL_DEFAULT_TAB: PromptPanelTab = 'project';
export const KV_KEY_PROMPT_PANEL_TAB = 'octo-prompt-panel-tab';

const TABS: readonly PromptPanelTab[] = ['project', 'all', 'history', 'chat', 'approvals'];

/** Restore a saved tab; nothing saved or anything unknown -> the current-project tab. */
export function parsePromptPanelTab(raw: string | null | undefined): PromptPanelTab {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return (TABS as readonly string[]).includes(text) ? (text as PromptPanelTab) : PROMPT_PANEL_DEFAULT_TAB;
}

// The panel unmounts when it closes and the KV read is async: without this in-memory copy
// every reopen would show the default tab for a moment before the saved one.
let sessionTab: PromptPanelTab | null = null;
export function sessionPromptPanelTab(): PromptPanelTab | null { return sessionTab; }
export function setSessionPromptPanelTab(tab: PromptPanelTab | null): void { sessionTab = tab; }

/**
 * Label of the approval-requests shortcut (KeybindingManager `prompts.open-approvals`,
 * mod+shift+k in every preset), in the Settings > Shortcuts style.
 */
export function approvalsShortcutLabel(isMac: boolean): string {
  return formatShortcut('mod+shift+k', isMac);
}

/**
 * The tab actually shown: a remembered approvals tab falls back to the current-project
 * tab where the panel has no approval list, and a remembered History or chat tab where the
 * terminal in view has no history or is not shared (the saved value stays untouched, so the tab
 * comes back with it).
 */
export function visiblePromptPanelTab(
  tab: PromptPanelTab, approvalsAvailable: boolean, historyAvailable = false, chatAvailable = false,
): PromptPanelTab {
  if (tab === 'approvals' && !approvalsAvailable) return PROMPT_PANEL_DEFAULT_TAB;
  if (tab === 'history' && !historyAvailable) return PROMPT_PANEL_DEFAULT_TAB;
  if (tab === 'chat' && !chatAvailable) return PROMPT_PANEL_DEFAULT_TAB;
  return tab;
}
