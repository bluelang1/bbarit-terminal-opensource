// Runs an install command in a new shell tab of the project in view. App.tsx gives it the tabs.
import { queueButtonInput } from '../../terminal/buttonInput';
import { MIN_SUBMIT_DELAY_MS } from '../../terminal/inputGate';
import type { InstallOutcome } from './CloudflaredInstall';

export interface InstallTabs {
  project: { id: string; workDir: string } | null | undefined;
  /** In that project, brought to the front. */
  openShellTab(name: string): string | undefined;
  /** The monitor layout is on: it shows only the picked tabs, or all when none is picked. */
  changeMonitorSelection?(change: (picked: Set<string>) => Set<string>): void;
  /** The view in front has no terminals. */
  showTerminals?(projectId: string): void;
  /** The shell of the tab has started. */
  isReady(terminalId: string): boolean;
}

const LOOK_EVERY_MS = 200;
export const TAB_START_MS = 15_000;

/** The command is typed soon after the click, or never: it must not run later as a surprise. */
export async function runInNewTab(command: string, tabName: string, tabs: InstallTabs): Promise<InstallOutcome> {
  const { project } = tabs;
  if (!project) return 'failed';
  // Every shell tab of an SSH project logs in there, so the command would run there.
  if (project.workDir.trim().startsWith('ssh://')) return 'remote';
  const terminalId = tabs.openShellTab(tabName);
  if (!terminalId) return 'failed';
  // A tab that is not shown does not start.
  tabs.changeMonitorSelection?.((picked) => (picked.size > 0 ? new Set(picked).add(terminalId) : picked));
  tabs.showTerminals?.(project.id);
  for (let waited = 0; !tabs.isReady(terminalId); waited += LOOK_EVERY_MS) {
    if (waited >= TAB_START_MS) return 'failed';
    await new Promise((done) => { setTimeout(done, LOOK_EVERY_MS); });
  }
  const sent = await queueButtonInput(terminalId, command, { submit: true, submitDelayMs: MIN_SUBMIT_DELAY_MS });
  return sent.ok ? 'opened' : 'failed';
}
