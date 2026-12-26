import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { en } from './i18n/en';
import { ko } from './i18n/ko';
import { presetOverrides } from './keybindings/presets';
import { closePaneTitle, shortcutTitle } from './shortcutTitle';

describe('shortcutTitle', () => {
  it('adds the shortcut of the command the button runs', () => {
    expect(shortcutTitle('Settings', 'settings.open', 'intellij', false)).toBe('Settings (Ctrl+Alt+S)');
    expect(shortcutTitle('Split right', 'split.horizontal', 'vscode', true)).toBe('Split right (⌘+\\)');
  });

  it('names a shortcut that takes Shift and a symbol key', () => {
    expect(shortcutTitle('Split down', 'split.vertical', 'vscode', true)).toBe('Split down (⌘+Shift+\\)');
  });

  it('is the bare label for a command without a shortcut', () => {
    expect(shortcutTitle('Files', 'no.such-command', 'default', true)).toBe('Files');
  });
});

describe('closePaneTitle', () => {
  it('names the shortcut on the active pane only, since it closes that one', () => {
    expect(closePaneTitle('Close', true, 'default', false)).toMatch(/^Close \((Ctrl|Meta)\+W\)$/);
    expect(closePaneTitle('Close', false, 'default', false)).toBe('Close');
  });
});

// The table that was inline in App.tsx before it moved to keybindings/presets.ts.
describe('presetOverrides', () => {
  it.each([[true, 'cmd'], [false, 'ctrl']] as const)('changes what the presets always changed (mac: %s)', (isMac, mod) => {
    expect(presetOverrides('default', isMac)).toEqual([]);
    expect(presetOverrides('vscode', isMac)).toEqual([
      { id: 'terminal.new', keys: `${mod}+shift+\`` },
      { id: 'view.toggle-terminal-mode', keys: `${mod}+\`` },
      { id: 'split.horizontal', keys: `${mod}+\\` },
      { id: 'split.vertical', keys: `${mod}+shift+\\` },
    ]);
    expect(presetOverrides('intellij', isMac)).toEqual([
      { id: 'view.toggle-terminal-mode', keys: 'alt+f12' },
      { id: 'command-palette.toggle', keys: `${mod}+shift+a` },
      { id: 'split.horizontal', keys: `${mod}+\\` },
      { id: 'split.vertical', keys: `${mod}+shift+\\` },
      ...(isMac ? [] : [{ id: 'settings.open', keys: 'ctrl+alt+s' }]),
    ]);
  });
});

// App.tsx is too large to mount in a test; these keep the wiring in place.
describe('App.tsx', () => {
  const app = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');

  it('calls the close-all button what it does', () => {
    const button = app.split('\n').find((line) => line.includes('onClick={closeAllTerminals}'));
    expect(button).toContain("title={shortcutTitle(t('cp.closeAll'), 'terminal.close-all')}");
    expect(en['cp.closeAll']).toBe('Close All Terminals');
    expect(ko['cp.closeAll']).toBe('모든 터미널 닫기');
  });

  it('keeps "Cmd+P" where the shortcut is text on the screen, not a tooltip', () => {
    expect(app).toMatch(/const quickOpenShortcutLabel = typeof navigator[^;]*\? 'Cmd\+P'\s*: 'Ctrl\+P';/);
    const uses = app.split('\n').filter((line) => line.includes('quickOpenShortcutLabel') && !line.includes('const '));
    expect(uses).toHaveLength(3);
    expect(uses.filter((line) => line.includes('title='))).toEqual([]);
  });

  it('gives every pane close button the title of its own terminal', () => {
    const buttons = app.match(/closeTerminal\(terminal\.id\); \}\}\s*title=\{[^}]*\}/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    for (const b of buttons) expect(b).toContain('title={closePaneTitle(terminal.id)}');
  });
});
