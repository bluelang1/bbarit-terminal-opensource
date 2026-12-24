import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { getTranslation } from '../i18n';
import { openWithDefaultApp, pathOpenFailureText } from './defaultAppOpen';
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

  it.each([
    ['src/App.tsx', 'if (target.osOpen || detail?.defaultApp)'],
    ['src/pages/AgentTerminalPage.tsx', 'if (target.osOpen || opensWithDefaultApp(target.path))'],
  ])('is wired that way in %s', (file, condition) => {
    const source = read(file);
    const start = source.indexOf('const target = resolveTerminalClickPath(');
    const handler = source.slice(start, source.indexOf("window.addEventListener('octo-open-terminal-path'", start));
    expect(handler).toContain(condition);
    expect(handler).toContain('openWithDefaultApp(target.path');
    expect(handler).toContain('pathOpenFailureText(failure');
    expect(handler).not.toContain('plugin:shell|open');
  });

  it.each([
    ['type', 'type'],
    ['missing', 'missing'],
    ['No application knows how to open it', 'failed'],
  ])('says why when the answer is %j', async (error, reason) => {
    invoke.mockRejectedValueOnce(error);
    expect(await openWithDefaultApp('/w/a.png', '/w')).toEqual({ path: '/w/a.png', reason });
  });

  it.each([['/w/a.png', 'ssh://host/w'], ['//server/share/a.png', '/w']])('does not look for %s from %s', async (path, workDir) => {
    expect(await openWithDefaultApp(path, workDir)).toEqual({ path, reason: 'missing' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['MacIntel', 'Show in Finder'], ['Win32', 'Show in Explorer'], ['Linux x86_64', 'Show in file manager'],
  ])('points to the right-click menu on %s for a file that exists', (platform, item) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    const text = (reason: 'type' | 'missing' | 'failed') => pathOpenFailureText({ path: '/w/a.zip', reason }, (key) => getTranslation('en', key));
    expect(text('type')).toEqual({
      title: 'This file type is not opened from here',
      detail: `To find it, right-click the path and choose “${item}”.\n/w/a.zip`,
    });
    expect(text('failed').detail).toContain(item);
    expect(text('missing')).toEqual({ title: 'File not found on this computer', detail: '/w/a.zip' });
  });
});

describe('file types', () => {
  it('has the same list as the Rust command that enforces it', () => {
    const list = /const DEFAULT_APP_EXTENSIONS[^=]*= &\[([^\]]*)\]/.exec(read('src-tauri/src/terminal_path.rs'))![1];
    expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...DEFAULT_APP_EXTS]);
  });

  const route = (path: string) => [!!resolveTerminalClickPath(path)?.osOpen, opensWithDefaultApp(path)];

  it('keeps text, svg and unknown types in the app, and refuses programs and archives', () => {
    for (const path of ['/w/a.ts', '/w/logo.svg', '/w/index.html', '/w/a.odt', '/w/run.command', '/w/Makefile', '/w/x.unknown', '/w.png/file']) {
      expect(route(path), path).toEqual([false, false]);
    }
    for (const path of ['/w/shot.PNG', '/w/a.pdf', '/w/a.heic', '/w/a.docx']) expect(route(path), path).toEqual([true, true]);
    for (const path of ['/w/a.zip', '/w/a.exe', '/w/a.dmg', '/w/a.xls']) expect(route(path), path).toEqual([true, false]);
  });

  it('leaves the types the main window showed before in its own viewer', () => {
    // isImagePath, isVideoPath and isAudioPath in App.tsx, minus what always went to the system.
    const source = read('src/App.tsx');
    const viewer = ['isImagePath', 'isVideoPath', 'isAudioPath'].flatMap((name) => {
      const start = source.indexOf(`const ${name} = `);
      return [...source.slice(start, source.indexOf('\n};', start)).matchAll(/ext === '(\w+)'/g)].map((m) => m[1]);
    });
    const inApp = viewer.filter((ext) => !resolveTerminalClickPath(`/w/a.${ext}`)?.osOpen);
    expect(inApp.sort()).toEqual(['aac', 'avif', 'ogg', 'ogv', 'opus', 'svg', 'tif', 'tiff', 'wma']);
  });
});
