import { KeybindingManager } from './KeybindingManager';

export type KeybindingPresetId = 'default' | 'vscode' | 'intellij';

/** What a preset (Settings > Shortcuts) changes on top of KeybindingManager.defaultBindings. */
export function presetOverrides(preset: KeybindingPresetId, isMac: boolean): Array<{ id: string; keys: string }> {
  const mod = isMac ? 'cmd' : 'ctrl';
  if (preset === 'vscode') {
    return [
      { id: 'terminal.new', keys: `${mod}+shift+\`` },
      { id: 'view.toggle-terminal-mode', keys: `${mod}+\`` },
      { id: 'split.horizontal', keys: `${mod}+\\` },
      { id: 'split.vertical', keys: `${mod}+shift+\\` },
    ];
  }
  if (preset === 'intellij') {
    return [
      { id: 'view.toggle-terminal-mode', keys: 'alt+f12' },
      { id: 'command-palette.toggle', keys: `${mod}+shift+a` },
      { id: 'split.horizontal', keys: `${mod}+\\` },
      { id: 'split.vertical', keys: `${mod}+shift+\\` },
      ...(isMac ? [] : [{ id: 'settings.open', keys: 'ctrl+alt+s' }]),
    ];
  }
  return [];
}

/**
 * The keys a command has right now under `preset`; undefined when it has none, or when they
 * cannot match: with Shift held the browser reports "|" for "\" and "~" for "`", and
 * matchesEvent compares the reported character. A tooltip must not promise such a key.
 */
export function shortcutKeysFor(id: string, preset: KeybindingPresetId, isMac: boolean): string | undefined {
  const keys = (presetOverrides(preset, isMac).find((b) => b.id === id)
    ?? KeybindingManager.defaultBindings().find((b) => b.id === id))?.keys;
  return keys && /shift\+[^a-z0-9]$/.test(keys) ? undefined : keys;
}
