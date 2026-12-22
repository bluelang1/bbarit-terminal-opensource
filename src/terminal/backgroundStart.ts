// Tabs created without being brought forward that the terminal grid would not mount now (an
// `agent run` child in the caller's project while the owner looks at another one, or any such
// child while the grid itself is not on screen). XTerminal starts its PTY and startup command
// only when it mounts, and the terminal grid mounts the active project's tabs only (mix and
// monitor layouts mount more) and is not mounted at all in the editor / pm2 / hub views, the
// makeke file-tree workspace, or with the terminal panel collapsed. Such a tab would sit without
// a shell until it is shown, so App mounts it in a hidden host instead. Once mounted, the
// terminal keeps running when it unmounts (XTerminal keeps its state), so the host is needed
// only until the grid shows it.
//
// `gridMounted` must be the same condition App uses to render the grid, computed in the same
// render: the host leaves a tab in the very render the grid mounts it, so it never runs twice.

export interface BackgroundStartProject {
  id: string;
  hidden?: boolean;
  terminals: ReadonlyArray<{ id: string }>;
}

/**
 * A tab made in `targetProjectId` without activating it starts in the background when that
 * project is not the active one, or when the grid is not mounted at all.
 */
export function startsInBackground(input: { targetProjectId: string | null | undefined; activeProjectId: string | null | undefined; activate: boolean; gridMounted: boolean }): boolean {
  if (!input.targetProjectId || input.activate) return false;
  return !input.gridMounted || input.targetProjectId !== input.activeProjectId;
}

/** Does the terminal grid already mount this tab (so the hidden host must not)? */
export function gridMountsTerminal(input: {
  owner: BackgroundStartProject;
  terminalId: string;
  activeProjectId: string | null | undefined;
  splitMode: string;
  monitorSelection?: ReadonlySet<string>;
  gridMounted: boolean;
}): boolean {
  if (!input.gridMounted) return false;
  if (input.owner.id === input.activeProjectId) return true;
  // Mix mode shows every project that is not hidden.
  if (input.splitMode === 'mix') return !input.owner.hidden;
  // Monitor mode shows every tab, or only the picked ones.
  if (input.splitMode === 'monitor') {
    const sel = input.monitorSelection;
    return !sel || sel.size === 0 || sel.has(input.terminalId);
  }
  return false;
}

/** Ids the hidden host mounts now: wanted, still open, and not mounted by the grid. */
export function backgroundHostTerminalIds(input: {
  wanted: Iterable<string>;
  projects: ReadonlyArray<BackgroundStartProject>;
  activeProjectId: string | null | undefined;
  splitMode: string;
  monitorSelection?: ReadonlySet<string>;
  gridMounted: boolean;
}): Array<{ projectId: string; terminalId: string }> {
  const out: Array<{ projectId: string; terminalId: string }> = [];
  for (const terminalId of input.wanted) {
    const owner = input.projects.find((p) => p.terminals.some((t) => t.id === terminalId));
    if (!owner) continue;
    if (gridMountsTerminal({ owner, terminalId, activeProjectId: input.activeProjectId, splitMode: input.splitMode, monitorSelection: input.monitorSelection, gridMounted: input.gridMounted })) continue;
    out.push({ projectId: owner.id, terminalId });
  }
  return out;
}

/**
 * Drop ids whose tab closed or whose project is now the active one while the grid is mounted
 * (the grid mounts it, and after that it runs like any other tab of a hidden project). Returns
 * the same set when nothing changes, so a state setter can bail out.
 */
export function pruneBackgroundStart(
  wanted: ReadonlySet<string>,
  projects: ReadonlyArray<BackgroundStartProject>,
  activeProjectId: string | null | undefined,
  gridMounted: boolean,
): ReadonlySet<string> {
  if (wanted.size === 0) return wanted;
  let next: Set<string> | null = null;
  for (const id of wanted) {
    const owner = projects.find((p) => p.terminals.some((t) => t.id === id));
    if (owner && (owner.id !== activeProjectId || !gridMounted)) continue;
    if (!next) next = new Set(wanted);
    next.delete(id);
  }
  return next || wanted;
}
