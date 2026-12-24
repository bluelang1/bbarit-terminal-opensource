import { invoke } from '@tauri-apps/api/core';
import type { TranslationKey } from '../i18n';
import { absoluteTerminalPath } from './linkMenu';

// Opening a picture, PDF or other document named in a terminal with the system's default
// application. Rust decides what may be opened (src-tauri/src/terminal_path.rs); the
// answer comes back as a message for the user instead of silence.

export interface PathOpenFailure {
  path: string;
  /** i18n key of the sentence to show. */
  message: TranslationKey;
}

function failureMessage(error: unknown): TranslationKey {
  if (error === 'type') return 'terminal.pathOpenRefused';
  if (error === 'missing') return 'terminal.pathOpenMissing';
  return 'terminal.pathOpenFailed';
}

/** Null when the file was handed over, otherwise what to tell the user. */
export async function openWithDefaultApp(rawPath: string, workDir: string): Promise<PathOpenFailure | null> {
  try {
    const home = rawPath.startsWith('~') ? await invoke<string>('get_home_dir') : '';
    const path = absoluteTerminalPath(rawPath, workDir, home);
    // Also a path in an SSH tab: that file is on the other computer.
    if (!path) return { path: rawPath, message: 'terminal.pathOpenMissing' };
    await invoke('open_path_with_default_app', { path });
    return null;
  } catch (error) {
    console.warn('[terminal] could not open the file with the default app', error);
    return { path: rawPath, message: failureMessage(error) };
  }
}
