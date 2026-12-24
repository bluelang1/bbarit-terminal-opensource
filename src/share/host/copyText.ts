import { writeText } from '@tauri-apps/plugin-clipboard-manager';

/**
 * Tauri's clipboard first, then the browser's, as elsewhere in the app. The text can be a token:
 * a failure says only that it failed.
 */
export async function copyText(text: string): Promise<boolean> {
  try { await writeText(text); return true; } catch { /* not in the app, or refused */ }
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}
