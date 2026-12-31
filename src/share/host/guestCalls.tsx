// Guests who call the host, because the agent in a shared tab waits for an answer: one notice for each
// share, however many calls there are, and a mark in the list of participants. Nothing here types or
// answers anything.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { AGENT_STATUS_EVENT, type AgentStatusEventDetail } from '../../terminal/agentAlert';
import type { ShareApi } from './shareApi';
import type { ShareStore } from './shareStore';
import { fill, shownName, type ShareStrings } from './strings';

/** Calls that belong together, and how long the list says that somebody called. */
export const CALL_RECENT_MS = 60_000;

type Call = Parameters<Parameters<ShareApi['onNudge']>[0]>[0] & { at: number };

/** Oldest first. The same array until something changes. */
let recent: readonly Call[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function keep(next: readonly Call[]) {
  if (next.length === recent.length && next.every((call, i) => call === recent[i])) return;
  recent = next;
  clearTimeout(timer);
  if (recent.length > 0) {
    timer = setTimeout(() => keep(recent.filter(isRecent)), Math.max(0, recent[0].at + CALL_RECENT_MS - Date.now()));
  }
  listeners.forEach((fn) => fn());
}
const isRecent = (call: Call) => Date.now() - call.at < CALL_RECENT_MS;
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

/** In the list of participants. Gone once the question is answered. */
export function CalledMark({ shareId, participantId, s }: { shareId: string; participantId: string; s: ShareStrings }) {
  const calls = useSyncExternalStore(subscribe, () => recent);
  const called = calls.some((call) => call.shareId === shareId && call.author.id === participantId);
  return called ? <> · <strong>{s.calledNow}</strong></> : null;
}

export interface CallNews {
  shareId: string;
  terminalId: string;
  /** Who, and how often. A name that the guest chose says so itself. */
  title: string;
  tabName: string;
}

/** Once, in the main window: the only one that is told of calls. */
export function useGuestCalls(store: ShareStore, s: ShareStrings, tell: (news: CallNews) => void): void {
  const latest = useRef({ s, tell });
  latest.current = { s, tell };
  useEffect(() => {
    const listening = store.api.onNudge((call) => {
      const { shareId, terminalId } = call;
      const share = store.getSnapshot().shares.find((one) => one.shareId === shareId);
      if (!share) return;
      keep([...recent.filter(isRecent), { ...call, at: Date.now() }]);
      const { s: texts, tell: show } = latest.current;
      const calls = recent.filter((one) => one.shareId === shareId);
      const names = new Map(calls.map(({ author }) => [author.id, shownName(author.name, author.invite === 'common', texts)]));
      const template = calls.length > 1 ? texts.nudgeMany : texts.nudgeOne;
      show({ shareId, terminalId, tabName: share.tabName, title: fill(template, { name: [...names.values()].join(', '), count: calls.length }) });
    }).catch(() => {
      if (isTauri()) console.error('[Share] cannot listen for guests who call');
      return () => {};
    });
    // The next question starts with a count of its own.
    const onStatus = (e: Event) => {
      const { terminalId, state, cleared } = (e as CustomEvent<AgentStatusEventDetail>).detail;
      if (state !== 'blocked' || cleared) keep(recent.filter((call) => call.terminalId !== terminalId));
    };
    window.addEventListener(AGENT_STATUS_EVENT, onStatus);
    return () => {
      window.removeEventListener(AGENT_STATUS_EVENT, onStatus);
      void listening.then((stop) => stop());
      keep([]);
    };
  }, [store]);
}
