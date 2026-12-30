// Getting-started steps. Adding a step = one entry here + guide.step.<id>.* keys
// in src/i18n/en.ts and ko.ts (+ an illustration in illustrations.tsx).

export type GuideStepId = 'project' | 'ai-terminal' | 'status' | 'approvals' | 'auto-approve' | 'keep-running' | 'git-keys' | 'hints' | 'window-pin' | 'team-status' | 'share-tab' | 'share-requests' | 'request-window' | 'pet';

export interface GuideTarget {
  /** `[data-guide="…"]` on the real control — never a shared class. */
  selector: string;
  /** Preferred when present (e.g. the new-project modal's folder field). */
  altSelector?: string;
  captionKey: string;
  /** Where to find the control when it is hidden or absent. */
  missingKey: string;
}

export type GuideAction = 'pet-tour' | 'open-settings-terminal';

export interface GuideStep {
  id: GuideStepId;
  titleKey: string;
  bodyKey: string;
  target?: GuideTarget;
  action?: GuideAction;
  macOnly?: boolean;
}

const keys = (id: GuideStepId) => ({ titleKey: `guide.step.${id}.title`, bodyKey: `guide.step.${id}.body` });
const target = (id: GuideStepId, guide: string, alt?: string): GuideTarget => ({
  selector: `[data-guide="${guide}"]`,
  ...(alt ? { altSelector: `[data-guide="${alt}"]` } : {}),
  captionKey: `guide.step.${id}.caption`,
  missingKey: `guide.step.${id}.missing`,
});

export const GUIDE_STEPS: GuideStep[] = [
  { id: 'project', ...keys('project'), target: target('project', 'project-open', 'new-project-folder') },
  { id: 'ai-terminal', ...keys('ai-terminal'), target: target('ai-terminal', 'ai-terminal') },
  // The status dot lives on whichever tab is active; there is no stable target.
  { id: 'status', ...keys('status') },
  // The right-edge "‹" button opens the prompt panel; its approval-requests tab lists every
  // waiting agent tab. Ticked when the panel is seen on that tab.
  { id: 'approvals', ...keys('approvals'), target: target('approvals', 'approvals') },
  // The switch for all tabs (AutoApproveControls.tsx): there while the panel shows the requests.
  { id: 'auto-approve', ...keys('auto-approve'), target: target('auto-approve', 'auto-approve') },
  { id: 'keep-running', ...keys('keep-running'), action: 'open-settings-terminal' },
  { id: 'git-keys', ...keys('git-keys'), target: target('git-keys', 'git') },
  // Hint mode has no button of its own: the step only explains the shortcut.
  { id: 'hints', ...keys('hints') },
  { id: 'window-pin', ...keys('window-pin'), target: target('window-pin', 'window-pin') },
  // The toolbar gauge button opens Team status (src/teamStatus); ticked when that tab is seen.
  { id: 'team-status', ...keys('team-status'), target: target('team-status', 'team-status') },
  // Starts from a tab's right-click menu: the row of tabs, or the terminal header above the panes
  // in the layouts that have no such row.
  { id: 'share-tab', ...keys('share-tab'), target: target('share-tab', 'terminal-header', 'terminal-tabs') },
  // The switch in the row below a shared terminal (GuestRow.tsx): there only while a tab is shared.
  { id: 'share-requests', ...keys('share-requests'), target: target('share-requests', 'share-requests') },
  // The line of requests below that row (RequestWindow.tsx): there only while that switch is on.
  { id: 'request-window', ...keys('request-window'), target: target('request-window', 'request-window') },
  { id: 'pet', ...keys('pet'), action: 'pet-tour', macOnly: true },
];

/** `agentTeam` false (Settings → "Agent team in tabs" off) leaves out the team-status step. */
export function visibleSteps(isMac: boolean, agentTeam = true): GuideStep[] {
  return GUIDE_STEPS.filter(s => (isMac || !s.macOnly) && (agentTeam || s.id !== 'team-status'));
}

export function isGuideStepId(v: unknown): v is GuideStepId {
  return typeof v === 'string' && GUIDE_STEPS.some(s => s.id === v);
}

/** stepId → first time it was done (ms). */
export type GuideProgress = Partial<Record<GuideStepId, number>>;

export function markDone(p: GuideProgress, id: GuideStepId, now: number): GuideProgress {
  if (p[id] != null) return p;
  return { ...p, [id]: now };
}

export function doneCount(p: GuideProgress, steps: GuideStep[]): number {
  return steps.filter(s => p[s.id] != null).length;
}

/** Sanitise a stored progress value (kv JSON may be anything). */
export function normalizeProgress(v: unknown): GuideProgress {
  const out: GuideProgress = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, ts] of Object.entries(v as Record<string, unknown>)) {
    if (isGuideStepId(k) && typeof ts === 'number' && Number.isFinite(ts)) out[k] = ts;
  }
  return out;
}

export const GUIDE_PROGRESS_KEY = 'bbarit-guide-progress';
export const GUIDE_FIRSTRUN_KEY = 'bbarit-guide-firstrun';
export const LAST_SEEN_VERSION_KEY = 'bbarit-last-seen-version';
export const GUIDE_WINDOW_LABEL = 'tool-guide';
