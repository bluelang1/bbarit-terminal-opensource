import { describe, expect, it } from 'vitest';
import {
  KV_KEY_PROMPT_PANEL_TAB,
  PROMPT_PANEL_DEFAULT_TAB,
  approvalsShortcutLabel,
  parsePromptPanelTab,
  visiblePromptPanelTab,
} from './promptPanelTab';

describe('prompt panel tab', () => {
  it('defaults to the current-project tab and has its own KV key', () => {
    expect(PROMPT_PANEL_DEFAULT_TAB).toBe('project');
    expect(KV_KEY_PROMPT_PANEL_TAB).toBe('octo-prompt-panel-tab');
  });

  it('restores each known tab', () => {
    expect(parsePromptPanelTab('project')).toBe('project');
    expect(parsePromptPanelTab('all')).toBe('all');
    expect(parsePromptPanelTab('approvals')).toBe('approvals');
    expect(parsePromptPanelTab(' approvals\n')).toBe('approvals');
  });

  it('falls back to the current-project tab on nothing saved or garbage', () => {
    expect(parsePromptPanelTab(null)).toBe('project');
    expect(parsePromptPanelTab(undefined)).toBe('project');
    expect(parsePromptPanelTab('')).toBe('project');
    expect(parsePromptPanelTab('Approvals')).toBe('project');
    expect(parsePromptPanelTab('"all"')).toBe('project');
    expect(parsePromptPanelTab('favorites')).toBe('project');
    expect(parsePromptPanelTab(42 as unknown as string)).toBe('project');
  });

  it('labels the approval-requests shortcut per platform', () => {
    expect(approvalsShortcutLabel(true)).toBe('⌘+Shift+K');
    expect(approvalsShortcutLabel(false)).toBe('Ctrl+Shift+K');
  });

  it('shows the current-project tab when a remembered approvals tab has no list', () => {
    expect(visiblePromptPanelTab('approvals', false)).toBe('project');
    expect(visiblePromptPanelTab('approvals', true)).toBe('approvals');
    expect(visiblePromptPanelTab('all', false)).toBe('all');
  });
});
