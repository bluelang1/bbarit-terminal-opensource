// While the agent waits for an answer that only the host may give: why everything stands still, and a
// button that calls the host. It answers nothing. How often a guest may call is up to the server.

import { useLayoutEffect, useState } from 'react';
import './needed.css';
import type { GuestStrings } from './strings';

/** `asked`: the server has not answered yet. `until`: from when on this guest may call (again), as in Date.now(). */
export type HostCall = 'asked' | { called: boolean; until: number };

export interface HostNeededProps {
  waiting: boolean;
  /** The last press, as far as it still counts. */
  call: HostCall | null;
  /** Left out: this server knows no calls, or the host does not want any. */
  onCall?(): void;
  strings: GuestStrings;
}

export function HostNeeded({ waiting, call, onCall, strings }: HostNeededProps) {
  const last = call === 'asked' ? null : call;
  const until = last?.until ?? 0;
  const [now, setNow] = useState(() => Date.now());
  useLayoutEffect(() => {
    if (!waiting) return;
    setNow(Date.now());
    if (until <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= until) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [waiting, until]);
  const left = Math.max(0, Math.ceil((until - now) / 1_000));

  return (
    <div className="share-needed" data-shown={waiting || undefined}>
      {/* Stays mounted: screen readers announce changed text only. */}
      <p role="status">{waiting && strings.hostNeeded}</p>
      {waiting && onCall && (
        <>
          {/* Said once when it changes (useCollab.ts), not every second. */}
          {left > 0 && <span className="share-needed-note" aria-hidden="true">{last?.called ? strings.called(left) : strings.callWait(left)}</span>}
          {/* Not `disabled`: that would take the focus away from who just pressed it. */}
          <button type="button" className="share-primary" aria-disabled={left > 0 || call === 'asked' || undefined} onClick={onCall}>{strings.callHost}</button>
        </>
      )}
    </div>
  );
}
