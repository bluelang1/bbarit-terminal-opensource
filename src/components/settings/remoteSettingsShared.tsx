/** What the remote-control screens share (TelegramSettings.tsx, ChatSettings.tsx). */

import type { CSSProperties, ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { kvDelete, kvGet, kvSet } from '../../hooks/useKV';

export const WARN = 'color-mix(in srgb, #f59e0b 75%, var(--settings-text) 25%)';
export const DANGER = 'color-mix(in srgb, #ef4444 75%, var(--settings-text) 25%)';
export const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' };

/** Save a bot token under `key` ('' = delete it). Did the database really take it? */
export async function storeToken(key: string, token: string): Promise<boolean> {
  const copy = localStorage.getItem(key);
  localStorage.removeItem(key); // or the kvGet below may copy the old token into the database later
  // After a failed read, writes of this key are blocked until a read succeeds.
  await kvGet(key);
  await (token ? kvSet(key, token) : kvDelete(key));
  try {
    // Neither reports a failed write. Ask the database itself: kvGet would answer with the copy a
    // failed kvSet leaves in localStorage.
    if (((await invoke<string | null>('kv_get', { key })) || '').trim() === token) return true;
  } catch { /* not stored */ }
  if (token) {
    // That copy would turn up as the saved token at a later start; the one before it may be the
    // only copy of the token in use.
    if (copy === null) localStorage.removeItem(key);
    else localStorage.setItem(key, copy);
  }
  return false;
}

export function Switch({ id, label, checked, disabled, onChange, children }: {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="setting-item toggle">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} aria-describedby={`${id}-desc`} onChange={(e) => onChange(e.target.checked)} />
      <span className="setting-description" id={`${id}-desc`}>{children}</span>
    </div>
  );
}
