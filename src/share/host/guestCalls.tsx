// Guests who call the host, because the agent in a shared tab waits for an answer: one notice for each
// share, however many calls there are about the same question, a line in the bar under the terminal for as
// long as the question is open (CollabBar, GuestRow), and a mark in the list of participants.
// Which question it is, and that it was answered, comes from the Rust side: this window does not hear the
// reports of an agent whose tab is in a window of its own. Nothing here types or answers anything.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getAllWindows } from '@tauri-apps/api/window';
import { isUserLooking } from '../../terminal/agentAlert';
import type { ShareStore } from './shareStore';
import type { ShareToast } from './ShareHostRoot';
import { fill, shownName, type ShareStrings } from './strings';

/** How long the list says that somebody called. */
export const CALL_RECENT_MS = 60_000;
/** A notice names this many people at most, the last ones. */
const NAMES_SHOWN = 3;

interface Calls {
  question: number;
  count: number;
  /** By participant; who called last comes last. */
  by: ReadonlyMap<string, { name: string; at: number }>;
}

/** By share: the calls about the question that is open now. */
let calls: ReadonlyMap<string, Calls> = new Map();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
function keep(next: ReadonlyMap<string, Calls>) {
  calls = next;
  listeners.forEach((fn) => fn());
}

/** Who waits, as the notice and the bar say it. */
function waitingText({ count, by }: Calls, s: ShareStrings): string {
  const names = [...by.values()].map(({ name }) => name);
  const name = (names.length > NAMES_SHOWN ? '… ' : '') + names.slice(-NAMES_SHOWN).join(', ');
  return fill(count > 1 ? s.nudgeMany : s.nudgeOne, { name, count });
}

export interface OpenCalls { count: number; text: string }

const openCalls = (open: Calls | undefined, s: ShareStrings): OpenCalls | null =>
  (open ? { count: open.count, text: waitingText(open, s) } : null);

/**
 * The calls about the question that is open in this share, until it is answered. Only in the main window:
 * that of a popped-out terminal is not told of calls.
 */
export function useCallsOf(shareId: string | undefined, s: ShareStrings): OpenCalls | null {
  return openCalls(useSyncExternalStore(subscribe, () => calls.get(shareId ?? '')), s);
}

/** The same for all shares, for lists: renders again with every call, and when one is over. */
export function useAllCalls(s: ShareStrings): (shareId: string) => OpenCalls | null {
  const all = useSyncExternalStore(subscribe, () => calls);
  return (shareId) => openCalls(all.get(shareId), s);
}

/** In the list of participants. Gone once the question is answered. */
export function CalledMark({ shareId, participantId, s }: { shareId: string; participantId: string; s: ShareStrings }) {
  const until = useSyncExternalStore(subscribe, () => (calls.get(shareId)?.by.get(participantId)?.at ?? -CALL_RECENT_MS) + CALL_RECENT_MS);
  const [, redraw] = useState(0);
  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = setTimeout(() => redraw((n) => n + 1), until - Date.now());
    return () => clearTimeout(timer);
  }, [until]);
  return Date.now() < until ? <> · <strong>{s.calledNow}</strong></> : null;
}

/** Any window of the app, that of a popped-out terminal too. */
async function appHasFocus(): Promise<boolean> {
  if (isUserLooking(true)) return true;
  if (!isTauri()) return false;
  const focused = await Promise.all((await getAllWindows()).map((one) => one.isFocused()));
  return focused.includes(true);
}

interface Outlets {
  toast(toast: ShareToast): void;
  dismissToast?(id: string): void;
  notify(title: string, body: string): void;
}

const toastId = (shareId: string) => `share-nudge:${shareId}`;

/**
 * Once, in the main window: the only one that is told of calls. The window never comes forward for a guest.
 * Whether the system says anything is up to the settings.
 */
export function useGuestCalls(store: ShareStore, s: ShareStrings, outlets: Outlets): void {
  const latest = useRef({ s, outlets });
  latest.current = { s, outlets };
  useEffect(() => {
    const shareOf = (shareId: string) => store.getSnapshot().shares.find((one) => one.shareId === shareId);
    const listening = store.api.onNudge(({ shareId, terminalId, question, author }) => {
      const share = shareOf(shareId);
      // The state of a new question comes before the calls about it, so any other number means: answered by now.
      if (!share || share.question !== question) return;
      const { s: texts, outlets: { toast, notify } } = latest.current;
      const before = calls.get(shareId);
      const by = new Map(before?.by);
      by.delete(author.id);
      by.set(author.id, { name: shownName(author.name, author.invite === 'common', texts), at: Date.now() });
      const count = (before?.count ?? 0) + 1;
      const open: Calls = { question, count, by };
      keep(new Map(calls).set(shareId, open));
      toast({ id: toastId(shareId), terminalId, title: waitingText(open, texts), text: share.tabName });
      // Outside the app only fixed words: a guest must not choose what a notification of the system says.
      const news = fill(count > 1 ? texts.nudgeNewsMany : texts.nudgeNews, { count });
      void appHasFocus().catch(() => false).then((focused) => { if (!focused) notify(news, share.tabName); });
    }).catch(() => {
      if (isTauri()) console.error('[Share] cannot listen for guests who call');
      return () => {};
    });
    const stopWatching = store.subscribe(() => {
      const over = [...calls].filter(([shareId, { question }]) => shareOf(shareId)?.question !== question);
      if (over.length === 0) return;
      const left = new Map(calls);
      for (const [shareId] of over) {
        left.delete(shareId);
        latest.current.outlets.dismissToast?.(toastId(shareId));
      }
      keep(left);
    });
    return () => {
      stopWatching();
      void listening.then((stop) => stop());
      keep(new Map());
    };
  }, [store]);
}
