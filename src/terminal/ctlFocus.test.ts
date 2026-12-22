import { describe, expect, it } from 'vitest';
import { ctlDefaultProject, ctlMayFocus, decideProjectSwitch, decideTerminalActivate, NOT_FOCUSED_NOTE, resolveCtlTerminal } from './ctlFocus';

const projects = [
  { id: 'A', activeTerminalId: 'a1', terminals: [{ id: 'a1' }, { id: 'a2' }] },
  { id: 'B', activeTerminalId: 'b1', terminals: [{ id: 'b1' }, { id: 'child' }] },
];

describe('project switch from ctl', () => {
  it('a tab caller does not switch: ok, the id and a note', () => {
    expect(decideProjectSwitch({ caller: 'b1' }, projects, 'B')).toEqual({ ok: true, projectId: 'B', switch: false, note: NOT_FOCUSED_NOTE });
  });
  it('a tab caller with focus:true switches', () => {
    expect(decideProjectSwitch({ caller: 'b1', focus: true }, projects, 'B')).toEqual({ ok: true, projectId: 'B', switch: true });
  });
  it('no tab caller (outside shell, dev tooling, secretary) switches as before', () => {
    expect(decideProjectSwitch({}, projects, 'B')).toEqual({ ok: true, projectId: 'B', switch: true });
    expect(decideProjectSwitch(undefined, projects, 'B')).toEqual({ ok: true, projectId: 'B', switch: true });
  });
  it('a caller id that is no open tab counts as no caller', () => {
    expect(decideProjectSwitch({ caller: 'gone' }, projects, 'B')).toMatchObject({ switch: true });
  });
  it('unknown project is an error', () => {
    expect(decideProjectSwitch({ caller: 'b1' }, projects, 'Z')).toEqual({ ok: false, error: 'project not found' });
  });
  it('ctlMayFocus follows the same rule', () => {
    expect(ctlMayFocus({ caller: 'a1' }, projects)).toBe(false);
    expect(ctlMayFocus({ caller: 'a1', focus: true }, projects)).toBe(true);
    expect(ctlMayFocus({ caller: 'a1', focus: 'yes' }, projects)).toBe(false);
    expect(ctlMayFocus({}, projects)).toBe(true);
  });
});

describe('term target from ctl', () => {
  it('an explicit id is found in any project, not only the shown one', () => {
    expect(resolveCtlTerminal({ terminalId: 'child' }, projects, 'A')).toMatchObject({ ok: true, terminalId: 'child', project: { id: 'B' } });
    expect(resolveCtlTerminal({ caller: 'a1', terminalId: 'child' }, projects, 'A')).toMatchObject({ ok: true, terminalId: 'child', project: { id: 'B' } });
  });
  it('an unknown id is not found', () => {
    expect(resolveCtlTerminal({ terminalId: 'nope' }, projects, 'A')).toEqual({ ok: false, error: 'terminal not found: nope' });
  });
  it('without an id a tab caller works on its own project, not the shown one', () => {
    expect(resolveCtlTerminal({ caller: 'child' }, projects, 'A')).toMatchObject({ ok: true, terminalId: 'b1', project: { id: 'B' } });
    expect(ctlDefaultProject({ caller: 'child' }, projects, 'A')?.id).toBe('B');
  });
  it('without an id and without a tab caller: the shown project as before', () => {
    expect(resolveCtlTerminal({}, projects, 'A')).toMatchObject({ ok: true, terminalId: 'a1', project: { id: 'A' } });
    expect(resolveCtlTerminal({}, projects, null)).toEqual({ ok: false, error: 'no active project' });
  });
});

describe('term use from ctl', () => {
  const notFocused = { ok: true, projectId: 'A', switched: false, note: NOT_FOCUSED_NOTE };
  it('a tab caller does not change the shown tab of the shown project', () => {
    expect(decideTerminalActivate({ caller: 'a1', terminalId: 'a2' }, projects, 'A'))
      .toEqual({ ok: true, projectId: 'A', terminalId: 'a2', setActiveTab: false, showProject: false, reply: notFocused });
    // Also when the caller sits in another project.
    expect(decideTerminalActivate({ caller: 'b1', terminalId: 'a2' }, projects, 'A'))
      .toMatchObject({ setActiveTab: false, showProject: false, reply: notFocused });
  });
  it('with focus, or without a tab caller, the shown tab changes as before', () => {
    expect(decideTerminalActivate({ caller: 'a1', terminalId: 'a2', focus: true }, projects, 'A'))
      .toEqual({ ok: true, projectId: 'A', terminalId: 'a2', setActiveTab: true, showProject: false, reply: { ok: true } });
    expect(decideTerminalActivate({ terminalId: 'a2' }, projects, 'A'))
      .toMatchObject({ setActiveTab: true, showProject: false, reply: { ok: true } });
  });
  it('a tab in another project becomes its current tab; the project is shown only with focus', () => {
    expect(decideTerminalActivate({ caller: 'a1', terminalId: 'child' }, projects, 'A'))
      .toEqual({ ok: true, projectId: 'B', terminalId: 'child', setActiveTab: true, showProject: false, reply: { ok: true, projectId: 'B', switched: false, note: NOT_FOCUSED_NOTE } });
    expect(decideTerminalActivate({ caller: 'a1', terminalId: 'child', focus: true }, projects, 'A'))
      .toMatchObject({ setActiveTab: true, showProject: true, reply: { ok: true, projectId: 'B' } });
  });
  it('missing or unknown id is an error', () => {
    expect(decideTerminalActivate({ caller: 'a1' }, projects, 'A')).toEqual({ ok: false, error: 'terminal not found' });
    expect(decideTerminalActivate({ caller: 'a1', terminalId: 'gone' }, projects, 'A')).toEqual({ ok: false, error: 'terminal not found' });
  });
});
