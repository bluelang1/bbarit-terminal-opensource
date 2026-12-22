import { describe, expect, it } from 'vitest';
import { backgroundHostTerminalIds, gridMountsTerminal, pruneBackgroundStart, startsInBackground } from './backgroundStart';

const projects = [
  { id: 'A', terminals: [{ id: 'a1' }] },
  { id: 'B', terminals: [{ id: 'b1' }, { id: 'child' }] },
  { id: 'H', hidden: true, terminals: [{ id: 'h1' }] },
];

const on = { gridMounted: true } as const;

describe('startsInBackground', () => {
  it('a relay child made in a project that is not shown starts in the background', () => {
    expect(startsInBackground({ targetProjectId: 'B', activeProjectId: 'A', activate: false, ...on })).toBe(true);
  });
  it('a tab in the shown project, or one that activates, mounts in the grid as before', () => {
    expect(startsInBackground({ targetProjectId: 'A', activeProjectId: 'A', activate: false, ...on })).toBe(false);
    expect(startsInBackground({ targetProjectId: 'B', activeProjectId: 'A', activate: true, ...on })).toBe(false);
    expect(startsInBackground({ targetProjectId: undefined, activeProjectId: 'A', activate: false, ...on })).toBe(false);
  });
  it('with the grid not mounted (editor/pm2/hub view, collapsed panel), even the shown project starts it in the background', () => {
    expect(startsInBackground({ targetProjectId: 'A', activeProjectId: 'A', activate: false, gridMounted: false })).toBe(true);
    expect(startsInBackground({ targetProjectId: 'B', activeProjectId: 'A', activate: false, gridMounted: false })).toBe(true);
    // Activating tabs are left alone (the caller shows the grid for them).
    expect(startsInBackground({ targetProjectId: 'A', activeProjectId: 'A', activate: true, gridMounted: false })).toBe(false);
  });
});

describe('backgroundHostTerminalIds', () => {
  it('mounts a child of a project that is not active (tabs layout)', () => {
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'tabs', ...on }))
      .toEqual([{ projectId: 'B', terminalId: 'child' }]);
  });
  it('never mounts it twice: the active project, mix and monitor layouts already mount it', () => {
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'B', splitMode: 'tabs', ...on })).toEqual([]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'mix', ...on })).toEqual([]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'monitor', ...on })).toEqual([]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'monitor', monitorSelection: new Set(['child']), ...on })).toEqual([]);
  });
  it('mounts it where mix/monitor do not show it', () => {
    expect(backgroundHostTerminalIds({ wanted: ['h1'], projects, activeProjectId: 'A', splitMode: 'mix', ...on }))
      .toEqual([{ projectId: 'H', terminalId: 'h1' }]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'monitor', monitorSelection: new Set(['a1']), ...on }))
      .toEqual([{ projectId: 'B', terminalId: 'child' }]);
  });
  it('skips closed tabs', () => {
    expect(backgroundHostTerminalIds({ wanted: ['gone'], projects, activeProjectId: 'A', splitMode: 'tabs', ...on })).toEqual([]);
  });
  it('grid check follows the active project', () => {
    expect(gridMountsTerminal({ owner: projects[1], terminalId: 'child', activeProjectId: 'B', splitMode: 'grid', ...on })).toBe(true);
    expect(gridMountsTerminal({ owner: projects[1], terminalId: 'child', activeProjectId: 'A', splitMode: 'grid', ...on })).toBe(false);
  });
  it('hosts every wanted tab while the grid is not mounted, in any layout, the active project included', () => {
    for (const splitMode of ['tabs', 'mix', 'monitor', 'grid']) {
      expect(backgroundHostTerminalIds({ wanted: ['child', 'a1'], projects, activeProjectId: 'A', splitMode, gridMounted: false }))
        .toEqual([{ projectId: 'B', terminalId: 'child' }, { projectId: 'A', terminalId: 'a1' }]);
    }
    expect(gridMountsTerminal({ owner: projects[0], terminalId: 'a1', activeProjectId: 'A', splitMode: 'tabs', gridMounted: false })).toBe(false);
  });
  it('drops the host copy in the same render the grid comes back', () => {
    const wanted = ['a1'];
    expect(backgroundHostTerminalIds({ wanted, projects, activeProjectId: 'A', splitMode: 'tabs', gridMounted: false })).toHaveLength(1);
    expect(backgroundHostTerminalIds({ wanted, projects, activeProjectId: 'A', splitMode: 'tabs', gridMounted: true })).toEqual([]);
  });
});

describe('pruneBackgroundStart', () => {
  it('keeps the same set while nothing changed', () => {
    const wanted = new Set(['child']);
    expect(pruneBackgroundStart(wanted, projects, 'A', true)).toBe(wanted);
  });
  it('drops a tab once its project is shown or it closed', () => {
    expect([...pruneBackgroundStart(new Set(['child']), projects, 'B', true)]).toEqual([]);
    expect([...pruneBackgroundStart(new Set(['child', 'gone']), projects, 'A', true)]).toEqual(['child']);
  });
  it('keeps a tab of the shown project while the grid is not mounted', () => {
    const wanted = new Set(['a1', 'child']);
    expect(pruneBackgroundStart(wanted, projects, 'A', false)).toBe(wanted);
    expect([...pruneBackgroundStart(wanted, projects, 'A', true)]).toEqual(['child']);
  });
});
