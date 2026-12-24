import { invoke } from '@tauri-apps/api/core';
import type { TranslationKey } from '../i18n';
import { absoluteTerminalPath } from './linkMenu';

// Opening a picture, PDF or other document named in a terminal with the system's default
// application. Rust decides what may be opened (src-tauri/src/terminal_path.rs); the
// answer comes back as a message for the user instead of silence.

export interface PathOpenFailure {
  path: string;
  reason: 'type' | 'missing' | 'failed';
}

const MESSAGES: Record<PathOpenFailure['reason'], TranslationKey> = {
  type: 'terminal.pathOpenRefused',
  missing: 'terminal.pathOpenMissing',
  failed: 'terminal.pathOpenFailed',
};

function revealLabel(): TranslationKey {
  const platform = navigator.platform.toLowerCase();
  if (platform.includes('mac')) return 'terminal.pathShowInFinder';
  return platform.includes('win') ? 'terminal.pathShowInExplorer' : 'terminal.pathShowInFileManager';
}

/** What to tell the user; a file that exists can still be found through the right-click menu. */
export function pathOpenFailureText(
  failure: PathOpenFailure,
  t: (key: TranslationKey) => string,
): { title: string; detail: string } {
  const title = t(MESSAGES[failure.reason]);
  if (failure.reason === 'missing') return { title, detail: failure.path };
  const pointer = t('terminal.pathOpenRevealHint').replace('{item}', () => t(revealLabel()));
  return { title, detail: `${pointer}\n${failure.path}` };
}

/** Null when the file was handed over, otherwise why it was not. */
export async function openWithDefaultApp(rawPath: string, workDir: string): Promise<PathOpenFailure | null> {
  try {
    const home = rawPath.startsWith('~') ? await invoke<string>('get_home_dir') : '';
    const path = absoluteTerminalPath(rawPath, workDir, home);
    // Also a path in an SSH tab: that file is on the other computer.
    if (!path) return { path: rawPath, reason: 'missing' };
    await invoke('open_path_with_default_app', { path });
    return null;
  } catch (error) {
    console.warn('[terminal] could not open the file with the default app', error);
    return { path: rawPath, reason: error === 'type' || error === 'missing' ? error : 'failed' };
  }
}
