import { invoke } from '@tauri-apps/api/core';

/** Sent on `window` with the message as `detail`; App.tsx shows it as a toast. */
export const OPEN_FOLDER_FAILED_EVENT = 'octo-open-folder-failed';

/** Show a folder in the system file manager. */
export async function openFolderPath(path: string): Promise<void> {
  const p = String(path || '').trim();
  if (!p) return;
  try {
    // Use tauri-plugin-opener to reveal folder in system file manager
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
    await revealItemInDir(p);
  } catch {
    try {
      // Our own command. `plugin:shell|open` accepts only web, mail and phone links, and
      // `plugin:opener|open_path` is not in the app's capabilities.
      await invoke('reveal_in_explorer', { path: p });
    } catch (error) {
      console.error('[Settings] Failed to open folder in system file manager:', error);
      window.dispatchEvent(new CustomEvent(OPEN_FOLDER_FAILED_EVENT, { detail: `Failed to open: ${p} — ${String(error).slice(0, 120)}` }));
    }
  }
}
