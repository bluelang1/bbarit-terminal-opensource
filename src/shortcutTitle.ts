// Button tooltips of App.tsx with the current shortcut of the command the button runs.
import { shortcutKeysFor, type KeybindingPresetId } from './keybindings/presets';
import { isMacPlatform, withShortcut } from './shortcutLabel';

export function shortcutTitle(label: string, commandId: string, preset: KeybindingPresetId, isMac: boolean = isMacPlatform()): string {
  return withShortcut(label, shortcutKeysFor(commandId, preset, isMac), isMac);
}

/** Close button of a terminal pane: the shortcut closes the active terminal only. */
export function closePaneTitle(label: string, isActivePane: boolean, preset: KeybindingPresetId, isMac: boolean = isMacPlatform()): string {
  return isActivePane ? shortcutTitle(label, 'terminal.close', preset, isMac) : label;
}
