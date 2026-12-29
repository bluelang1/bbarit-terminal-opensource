// What automatic approval reads off the state that XTerminal keeps of a terminal.
import type { LiveAgentStatus } from './autoApprove';
import { rollupAgentState, rollupRecord } from './programStatus';
import type { ProgramStatusHost } from './programStatusHandler';

type TerminalLike = Pick<ProgramStatusHost, 'programStatus' | 'replayingOutput'> & {
  term?: unknown;
  writeToPty?: unknown;
  autoStartedCliType?: string;
};

/** undefined: no agent has reported, or nobody can answer it now. Replayed output says nothing about now. */
export function liveAgentStatus(st: TerminalLike | undefined): LiveAgentStatus | undefined {
  const store = st?.programStatus;
  if (!st?.term || !st.writeToPty || st.replayingOutput || !store?.reported) return undefined;
  return { state: rollupAgentState(store), kind: rollupRecord(store)?.kind };
}

/** By the name in the report; without one, by the CLI that the tab was started with. */
export function reportsClaude(st: TerminalLike | undefined): boolean {
  const store = st?.programStatus;
  const app = (store && rollupRecord(store)?.app) || store?.root?.app;
  return app ? app === 'claude' || app === 'claude-code' : st?.autoStartedCliType === 'claude';
}
