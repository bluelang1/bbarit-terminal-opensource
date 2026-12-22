// ctl / gateway requests sent from a terminal tab inside the app (bbarit-ctl sends that tab's
// BBARIT_TERMINAL_ID as `caller`) must not move the owner's screen: no project switch and no
// tab in another project brought forward, unless the request says `focus: true`
// (`bbarit-ctl … --focus`). Requests without a tab caller (a person in an outside shell, dev
// tooling, the remote secretary) keep the old behaviour. The caller is not token-checked here:
// it only narrows what a request does, it never grants anything.

export interface CtlProject {
  id: string;
  activeTerminalId?: string;
  terminals: ReadonlyArray<{ id: string }>;
}

export const NOT_FOCUSED_NOTE = 'not switched (pass --focus to bring it forward)';

/** The tab a request came from, if it names an open tab. */
export function ctlCallerProject<P extends CtlProject>(request: { caller?: unknown } | null | undefined, projects: ReadonlyArray<P>): { callerId: string; project: P } | undefined {
  const callerId = typeof request?.caller === 'string' ? request.caller.trim() : '';
  if (!callerId) return undefined;
  const project = projects.find((p) => p.terminals.some((t) => t.id === callerId));
  return project ? { callerId, project } : undefined;
}

/** May this request change the shown project or bring a tab forward? */
export function ctlMayFocus(request: { caller?: unknown; focus?: unknown } | null | undefined, projects: ReadonlyArray<CtlProject>): boolean {
  if (request?.focus === true) return true;
  return !ctlCallerProject(request, projects);
}

/** The project a request without a terminal id works on: the caller's own, else the shown one. */
export function ctlDefaultProject<P extends CtlProject>(request: { caller?: unknown } | null | undefined, projects: ReadonlyArray<P>, activeProjectId: string | null | undefined): P | undefined {
  return ctlCallerProject(request, projects)?.project || projects.find((p) => p.id === activeProjectId);
}

/**
 * `project switch` (and `project create` on a folder that is already open): switch only when
 * focus is allowed; otherwise ok with the id and a note, the shown project unchanged.
 */
export function decideProjectSwitch(
  request: { caller?: unknown; focus?: unknown } | null | undefined,
  projects: ReadonlyArray<CtlProject>,
  projectId: string,
): { ok: false; error: string } | { ok: true; projectId: string; switch: boolean; note?: string } {
  if (!projects.some((p) => p.id === projectId)) return { ok: false, error: 'project not found' };
  if (ctlMayFocus(request, projects)) return { ok: true, projectId, switch: true };
  return { ok: true, projectId, switch: false, note: NOT_FOCUSED_NOTE };
}

/**
 * `term use <id>`: what to change. Without focus a tab caller never changes what the owner
 * sees: a tab in the shown project is left alone (ok, `switched: false`, note); a tab in
 * another project becomes that project's current tab while the shown project stays. With focus
 * (or no tab caller) the tab is brought forward as before.
 */
export function decideTerminalActivate(
  request: { caller?: unknown; focus?: unknown; terminalId?: unknown } | null | undefined,
  projects: ReadonlyArray<CtlProject>,
  activeProjectId: string | null | undefined,
):
  | { ok: false; error: string }
  | { ok: true; projectId: string; terminalId: string; setActiveTab: boolean; showProject: boolean; reply: Record<string, unknown> } {
  const terminalId = typeof request?.terminalId === 'string' ? request.terminalId.trim() : '';
  if (!terminalId) return { ok: false, error: 'terminal not found' };
  const target = resolveCtlTerminal(request, projects, activeProjectId);
  if (!target.ok) return { ok: false, error: 'terminal not found' };
  const projectId = target.project.id;
  const mayFocus = ctlMayFocus(request, projects);
  const notFocused = { ok: true, projectId, switched: false, note: NOT_FOCUSED_NOTE };
  if (projectId === activeProjectId) {
    return mayFocus
      ? { ok: true, projectId, terminalId, setActiveTab: true, showProject: false, reply: { ok: true } }
      : { ok: true, projectId, terminalId, setActiveTab: false, showProject: false, reply: notFocused };
  }
  return mayFocus
    ? { ok: true, projectId, terminalId, setActiveTab: true, showProject: true, reply: { ok: true, projectId } }
    : { ok: true, projectId, terminalId, setActiveTab: true, showProject: false, reply: notFocused };
}

export type CtlTermTarget<P extends CtlProject> =
  | { ok: true; project: P; terminalId: string }
  | { ok: false; error: string };

/**
 * A `term` command's target: an explicit id is looked up in every project; without one, the
 * active tab of the default project (ctlDefaultProject).
 */
export function resolveCtlTerminal<P extends CtlProject>(
  request: { caller?: unknown; terminalId?: unknown } | null | undefined,
  projects: ReadonlyArray<P>,
  activeProjectId: string | null | undefined,
): CtlTermTarget<P> {
  const explicit = typeof request?.terminalId === 'string' ? request.terminalId.trim() : '';
  if (explicit) {
    const project = projects.find((p) => p.terminals.some((t) => t.id === explicit));
    return project ? { ok: true, project, terminalId: explicit } : { ok: false, error: `terminal not found: ${explicit}` };
  }
  const project = ctlDefaultProject(request, projects, activeProjectId);
  if (!project) return { ok: false, error: 'no active project' };
  const terminalId = project.activeTerminalId || '';
  if (!terminalId) return { ok: false, error: 'terminal not found: (none)' };
  return { ok: true, project, terminalId };
}
