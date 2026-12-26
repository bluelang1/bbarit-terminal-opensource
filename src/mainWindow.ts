import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

/** By the label of the window, like ConfigContext does. */
export function isMainWindow(): boolean {
  if (!isTauri()) return true;
  try { return getCurrentWindow().label === 'main'; } catch { return false; }
}
