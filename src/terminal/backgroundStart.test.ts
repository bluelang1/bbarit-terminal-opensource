import { describe, expect, it } from 'vitest';
import { backgroundHostTerminalIds, gridMountsTerminal, pruneBackgroundStart, startsInBackground } from './backgroundStart';

const projects = [
  { id: 'A', terminals: [{ id: 'a1' }] },
  { id: 'B', terminals: [{ id: 'b1' }, { id: 'child' }] },
  { id: 'H', hidden: true, terminals: [{ id: 'h1' }] },
];

describe('startsInBackground', () => {
  it('a relay child made in a project that is not shown starts in the background', () => {
    expect(startsInBackground({ targetProjectId: 'B', activeProjectId: 'A', activate: false })).toBe(true);
  });
  it('a tab in the shown project, or one that activates, mounts in the grid as before', () => {
    expect(startsInBackground({ targetProjectId: 'A', activeProjectId: 'A', activate: false })).toBe(false);
    expect(startsInBackground({ targetProjectId: 'B', activeProjectId: 'A', activate: true })).toBe(false);
    expect(startsInBackground({ targetProjectId: undefined, activeProjectId: 'A', activate: false })).toBe(false);
  });
});

describe('backgroundHostTerminalIds', () => {
  it('mounts a child of a project that is not active (tabs layout)', () => {
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'tabs' }))
      .toEqual([{ projectId: 'B', terminalId: 'child' }]);
  });
  it('never mounts it twice: the active project, mix and monitor layouts already mount it', () => {
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'B', splitMode: 'tabs' })).toEqual([]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'mix' })).toEqual([]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'monitor' })).toEqual([]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'monitor', monitorSelection: new Set(['child']) })).toEqual([]);
  });
  it('mounts it where mix/monitor do not show it', () => {
    expect(backgroundHostTerminalIds({ wanted: ['h1'], projects, activeProjectId: 'A', splitMode: 'mix' }))
      .toEqual([{ projectId: 'H', terminalId: 'h1' }]);
    expect(backgroundHostTerminalIds({ wanted: ['child'], projects, activeProjectId: 'A', splitMode: 'monitor', monitorSelection: new Set(['a1']) }))
      .toEqual([{ projectId: 'B', terminalId: 'child' }]);
  });
  it('skips closed tabs', () => {
    expect(backgroundHostTerminalIds({ wanted: ['gone'], projects, activeProjectId: 'A', splitMode: 'tabs' })).toEqual([]);
  });
  it('grid check follows the active project', () => {
    expect(gridMountsTerminal({ owner: projects[1], terminalId: 'child', activeProjectId: 'B', splitMode: 'grid' })).toBe(true);
    expect(gridMountsTerminal({ owner: projects[1], terminalId: 'child', activeProjectId: 'A', splitMode: 'grid' })).toBe(false);
  });
});

describe('pruneBackgroundStart', () => {
  it('keeps the same set while nothing changed', () => {
    const wanted = new Set(['child']);
    expect(pruneBackgroundStart(wanted, projects, 'A')).toBe(wanted);
  });
  it('drops a tab once its project is shown or it closed', () => {
    expect([...pruneBackgroundStart(new Set(['child']), projects, 'B')]).toEqual([]);
    expect([...pruneBackgroundStart(new Set(['child', 'gone']), projects, 'A')]).toEqual(['child']);
  });
});
