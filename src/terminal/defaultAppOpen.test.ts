import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { openWithDefaultApp } from './defaultAppOpen';
import { DEFAULT_APP_EXTS, opensWithDefaultApp, resolveTerminalClickPath } from './openTerminalPath';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

beforeEach(() => {
  invoke.mockReset().mockImplementation(async (command: string) => (command === 'get_home_dir' ? '/Users/me' : undefined));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('Cmd/Ctrl+click on a picture or document', () => {
  // The shell plugin's open only takes mailto:, tel: and http(s): addresses, so handing
  // it a file path always failed, and the error was dropped.
  it('goes to the dedicated command with an absolute path, never to the shell plugin', async () => {
    expect(await openWithDefaultApp('out/../shot.png', '/w')).toBeNull();
    expect(await openWithDefaultApp('~/a.pdf', '/w')).toBeNull();
    expect(invoke.mock.calls).toEqual([
      ['open_path_with_default_app', { path: '/w/shot.png' }],
      ['get_home_dir'],
      ['open_path_with_default_app', { path: '/Users/me/a.pdf' }],
    ]);
  });

  it.each(['src/App.tsx', 'src/pages/AgentTerminalPage.tsx'])('is wired that way in %s', (file) => {
    const source = read(file);
    const start = source.indexOf('const target = resolveTerminalClickPath(');
    const handler = source.slice(start, source.indexOf("window.addEventListener('octo-open-terminal-path'", start));
    expect(handler).toContain('openWithDefaultApp(target.path');
    expect(handler).not.toContain('plugin:shell|open');
  });

  it.each([
    ['type', 'terminal.pathOpenRefused'],
    ['missing', 'terminal.pathOpenMissing'],
    ['No application knows how to open it', 'terminal.pathOpenFailed'],
  ])('says why when the answer is %j', async (error, message) => {
    invoke.mockRejectedValueOnce(error);
    expect(await openWithDefaultApp('/w/a.png', '/w')).toEqual({ path: '/w/a.png', message });
  });

  it.each([['/w/a.png', 'ssh://host/w'], ['//server/share/a.png', '/w']])('does not look for %s from %s', async (path, workDir) => {
    expect(await openWithDefaultApp(path, workDir)).toEqual({ path, message: 'terminal.pathOpenMissing' });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('file types', () => {
  it('has the same list as the Rust command that enforces it', () => {
    const list = /const DEFAULT_APP_EXTENSIONS[^=]*= &\[([^\]]*)\]/.exec(read('src-tauri/src/terminal_path.rs'))![1];
    expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...DEFAULT_APP_EXTS]);
  });

  it('keeps text, svg and unknown types in the app, and refuses programs and archives', () => {
    const route = (path: string) => [!!resolveTerminalClickPath(path)?.osOpen, opensWithDefaultApp(path)];
    for (const path of ['/w/a.ts', '/w/logo.svg', '/w/index.html', '/w/run.command', '/w/Makefile', '/w/x.unknown', '/w.png/file']) {
      expect(route(path), path).toEqual([false, false]);
    }
    for (const path of ['/w/shot.PNG', '/w/a.pdf', '/w/a.heic', '/w/a.docx']) expect(route(path), path).toEqual([true, true]);
    for (const path of ['/w/a.zip', '/w/a.exe', '/w/a.dmg', '/w/a.xls']) expect(route(path), path).toEqual([true, false]);
  });
});
