// What the guest view asks of the browser. All of it can be missing (an iPhone has no full screen,
// a page that is not on https has no clipboard); none of it uses the network.

import { useCallback, useEffect, useState, type RefObject } from 'react';
import type { ThemeChoice } from './layout';

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false; // not there, or not allowed
  }
}

export function useFullscreen(ref: RefObject<HTMLElement | null>): { available: boolean; on: boolean; toggle: () => void } {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const update = () => setOn(!!ref.current && document.fullscreenElement === ref.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, [ref]);
  const available = !!document.fullscreenEnabled && typeof document.documentElement.requestFullscreen === 'function';
  const toggle = useCallback(() => {
    if (!available) return;
    // Refused when the browser does not count the click: nothing changes then.
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else ref.current?.requestFullscreen().catch(() => {});
  }, [available, ref]);
  return { available, on, toggle };
}

export const canStayAwake = (): boolean => 'wakeLock' in navigator && !!navigator.wakeLock;

/** Keeps the screen on while `wanted`. The browser lets go of it whenever the page is hidden. */
export function useStayAwake(wanted: boolean): void {
  useEffect(() => {
    if (!wanted || !canStayAwake()) return;
    let gone = false;
    let lock: WakeLockSentinel | null = null;
    const ask = () => {
      if (document.visibilityState !== 'visible') return;
      navigator.wakeLock.request('screen').then(got => {
        if (gone) got.release().catch(() => {});
        else lock = got;
      }, () => { /* low battery, or not allowed */ });
    };
    ask();
    document.addEventListener('visibilitychange', ask);
    return () => {
      gone = true;
      document.removeEventListener('visibilitychange', ask);
      lock?.release().catch(() => {});
    };
  }, [wanted]);
}

/** The colours to use now, also while the system changes them. */
export function useColorTheme(choice: ThemeChoice): 'light' | 'dark' {
  const [systemDark, setSystemDark] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true);
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!query) return;
    const update = () => setSystemDark(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  if (choice !== 'system') return choice;
  return systemDark ? 'dark' : 'light';
}
