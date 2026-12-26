import { describe, expect, it } from 'vitest';
import { formatShortcut, normalizeShortcutHint, withShortcut } from './shortcutLabel';
import { matchesEvent, parseKeybinding } from './keybindings/parser';
import { presetOverrides, shortcutKeysFor } from './keybindings/presets';

describe('formatShortcut', () => {
  it('writes mod as Cmd on macOS and Ctrl elsewhere', () => {
    expect(formatShortcut('mod+shift+k', true)).toBe('⌘+Shift+K');
    expect(formatShortcut('mod+shift+k', false)).toBe('Ctrl+Shift+K');
    expect(formatShortcut('mod+alt+w', true)).toBe('⌘+⌥+W');
    expect(formatShortcut('mod+alt+w', false)).toBe('Ctrl+Alt+W');
  });

  it('keeps Control as Ctrl on macOS', () => {
    expect(formatShortcut('ctrl+g', true)).toBe('Ctrl+G');
    expect(formatShortcut('ctrl+g', false)).toBe('Ctrl+G');
  });

  it('names symbol and special keys', () => {
    expect(formatShortcut('cmd+,', true)).toBe('⌘+,');
    expect(formatShortcut('mod+-', false)).toBe('Ctrl+-');
    expect(formatShortcut('esc', true)).toBe('Esc');
    expect(formatShortcut('shift+f6', false)).toBe('Shift+F6');
  });
});

describe('withShortcut', () => {
  it('appends the shortcut, and leaves the title alone without one', () => {
    expect(withShortcut('Settings', 'mod+,', true)).toBe('Settings (⌘+,)');
    expect(withShortcut('Settings', undefined, true)).toBe('Settings');
  });

  it('puts it on the first line of a multi-line title', () => {
    expect(withShortcut('Save\nnotes.md', 'mod+s', false)).toBe('Save (Ctrl+S)\nnotes.md');
  });

  it('replaces a shortcut that is already there', () => {
    expect(withShortcut('Save file (Cmd+S)', 'mod+s', false)).toBe('Save file (Ctrl+S)');
    expect(withShortcut('Redo (Cmd+Shift+Z / Cmd+Y)', 'mod+shift+z', true)).toBe('Redo (⌘+Shift+Z)');
    const once = withShortcut('Save\nnotes.md', 'mod+s', true);
    expect(withShortcut(once, 'mod+s', true)).toBe(once);
  });

  it('keeps parentheses that are not a shortcut', () => {
    expect(withShortcut('Clear all input (every line)', 'ctrl+u', true)).toBe('Clear all input (every line) (Ctrl+U)');
    expect(withShortcut('Tabs (3)', 'mod+t', false)).toBe('Tabs (3) (Ctrl+T)');
  });
});

describe('normalizeShortcutHint', () => {
  it('rewrites hand-written shortcuts for the platform', () => {
    expect(normalizeShortcutHint('Undo (⌘Z)', false)).toBe('Undo (Ctrl+Z)');
    expect(normalizeShortcutHint('Redo (⇧⌘Z)', true)).toBe('Redo (⌘+Shift+Z)');
    expect(normalizeShortcutHint('Zoom Out (Cmd+-)', false)).toBe('Zoom Out (Ctrl+-)');
    expect(normalizeShortcutHint('Collapse (Ctrl+.)', true)).toBe('Collapse (Ctrl+.)');
    expect(normalizeShortcutHint('Previous (Shift+Enter)', true)).toBe('Previous (Shift+Enter)');
  });

  it('takes "+" as a key', () => {
    expect(normalizeShortcutHint('Zoom in (Cmd++)', true)).toBe('Zoom in (⌘++)');
    expect(normalizeShortcutHint('Zoom in (Ctrl++)', false)).toBe('Zoom in (Ctrl++)');
    expect(normalizeShortcutHint('Zoom in (⌘+)', false)).toBe('Zoom in (Ctrl++)');
  });

  it('takes a bare key name only when it is written like a hint', () => {
    expect(normalizeShortcutHint('Close (Esc)', true)).toBe('Close (Esc)');
    expect(normalizeShortcutHint('Close (ESC)', true)).toBe('Close (Esc)');
    expect(withShortcut('Close (Esc)', 'mod+w', false)).toBe('Close (Ctrl+W)');
    for (const title of ['indent(tab)', 'notes (tab)', 'indent(Tab)', 'keys (f5)', 'handle(enter / esc)']) {
      expect(normalizeShortcutHint(title, true)).toBe(title);
    }
  });

  it('does not touch other titles', () => {
    for (const title of ['Tabs (3)', 'main (2 behind)', 'Files', 'run\nmake (Cmd+S)', 'Close (Esc, when focus is outside)']) {
      expect(normalizeShortcutHint(title, false)).toBe(title);
    }
  });
});

describe('shortcutKeysFor', () => {
  it('follows the chosen preset', () => {
    expect(shortcutKeysFor('split.horizontal', 'vscode', true)).toBe('cmd+\\');
    expect(shortcutKeysFor('settings.open', 'intellij', false)).toBe('ctrl+alt+s');
    // Shift+\ arrives as "|": the binding matches the key itself, so the tooltip may promise it.
    const press = { key: '|', code: 'Backslash', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    expect(matchesEvent(parseKeybinding('cmd+shift+\\'), press as KeyboardEvent)).toBe(true);
    expect(shortcutKeysFor('split.vertical', 'vscode', true)).toBe('cmd+shift+\\');
    expect(shortcutKeysFor('terminal.new', 'vscode', false)).toBe('ctrl+shift+`');
    expect(shortcutKeysFor('no.such-command', 'default', true)).toBeUndefined();
    expect(presetOverrides('default', true)).toEqual([]);
  });

  it('takes the default binding when the preset does not change it', () => {
    expect(shortcutKeysFor('project.new', 'intellij', false)).toMatch(/^(cmd|ctrl)\+n$/);
  });
});
