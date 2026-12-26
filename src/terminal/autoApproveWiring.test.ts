// The places that tell automatic approval who works in a tab.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_GONE_EVENT, setAgentPresenceHost, type AgentPresence } from './agentPresence';
import type { AgentLink, PendingNotes } from './agentRelay';
import { queueAutoInput } from './appInput';
import {
  autoApproveRefusal, dropAutoApproveTab, hasForeignWork, noteAgentSession, noteAutoApproveStatus, noteForeignWork, setAutoApproveTerminals,
  setChatDrivenTabs, startAutoApprove,
} from './autoApproveHost';
import { liveAgentStatus, reportsClaude } from './autoApproveTerminal';
import { resetInputGate, setInputGateHost } from './inputGate';
import { applyProgramStatusReport, createProgramStatusStore, parseProgramStatus, type ProgramStatusReport } from './programStatus';
import { hasRecentAnswer } from './recentAnswer';
import { addRelayChild, enqueueChildNote, sendChildNote, sendRelayText } from './relayWork';

const written: [string, string | null][] = [];

beforeEach(() => {
  written.length = 0;
  setAgentPresenceHost(() => 'running');
  setAutoApproveTerminals({ live: () => undefined, readScreen: () => null, isClaude: () => true });
  setChatDrivenTabs([]);
  // What a refusal says at the moment of the write.
  setInputGateHost({ getWriter: (id) => () => { written.push([id, autoApproveRefusal(id)]); }, getAgentState: () => 'idle' });
});
afterEach(() => {
  resetInputGate();
  ['parent', 'child'].forEach(dropAutoApproveTab);
  setAutoApproveTerminals(null);
  setAgentPresenceHost(() => undefined);
});

describe('agent run', () => {
  const link = (parentId: string): AgentLink => ({ childId: 'child', parentId, createdAt: 1, lastNotifiedTurn: -1 });

  it('passes the mark of the caller on to its child', () => {
    const links = new Map<string, AgentLink>();
    noteForeignWork('parent', 'guests');
    addRelayChild(links, link('parent'));
    expect(links.get('child')).toEqual(link('parent'));
    expect(autoApproveRefusal('child')).toBe('relay');
  });

  it.each(['parent', ''])('marks nothing for the caller "%s" without one', (parentId) => {
    addRelayChild(new Map(), link(parentId));
    expect(autoApproveRefusal('child')).toBeNull();
  });
});

describe('agent send', () => {
  it('passes the mark on before the text is written', async () => {
    noteForeignWork('parent', 'chat');
    await sendRelayText('parent', 'child', 'do this', { source: 'agent', submit: false });
    expect(written).toEqual([['child', 'relay']]);
  });

  it('marks nothing for a caller without one, or none at all', async () => {
    await sendRelayText('parent', 'child', 'a', { source: 'agent', submit: false });
    await sendRelayText(undefined, 'child', 'b', { source: 'agent', submit: false });
    expect(written).toEqual([['child', null], ['child', null]]);
    expect(hasRecentAnswer('child')).toBe(false);
  });

  it('counts as an answer to an open dialog when it is forced', async () => {
    await sendRelayText(undefined, 'child', '1', { source: 'agent', submit: false, force: true });
    expect(hasRecentAnswer('child')).toBe(true);
  });
});

describe('what a terminal says about its agent', () => {
  const state = (report: string, more = {}) => {
    const programStatus = createProgramStatusStore();
    if (report) applyProgramStatusReport(programStatus, parseProgramStatus(report) as ProgramStatusReport);
    return { programStatus, term: {}, writeToPty: () => {}, ...more };
  };

  it('is what was reported last', () => {
    expect(liveAgentStatus(state('state=blocked:kind=permission'))).toEqual({ state: 'blocked', kind: 'permission' });
  });

  it.each([
    ['while saved output is replayed', state('state=blocked:kind=permission', { replayingOutput: true })],
    ['before the first report', state('')],
    ['without a terminal', state('state=blocked:kind=permission', { term: null })],
    ['without a way to write', state('state=blocked:kind=permission', { writeToPty: undefined })],
    ['when it is not here', undefined],
  ])('is nothing %s', (_name, st) => {
    expect(liveAgentStatus(st)).toBeUndefined();
  });

  it.each([
    ['state=idle:app=claude-code', 'codex', true],
    ['state=idle:app=claude', undefined, true],
    ['state=idle:app=codex', 'claude', false],
    ['state=idle', 'claude', true],
    ['state=idle', 'codex', false],
    ['state=idle', undefined, false],
  ])('%s in a tab started with %s: Claude Code %s', (report, autoStartedCliType, expected) => {
    expect(reportsClaude(state(report, { autoStartedCliType }))).toBe(expected);
  });
});

// App.tsx cannot be rendered here, so its text is looked at.
describe('the writes of a chat in App.tsx', () => {
  const app = readFileSync('src/App.tsx', 'utf8');

  it('mark their tab first', () => {
    const lines = app.split('\n');
    const writes = lines.flatMap((line, i) => (/queueAutoInput\(.*source: '(telegram|discord|slack)'/.test(line) ? [lines.slice(i - 4, i).join('\n')] : []));
    expect(writes.length).toBe(10);
    for (const before of writes) expect(before).toMatch(/showLinkedTab\(binding\)|noteForeignWork\(term\.id, 'chat'\)/);
    expect(app).toMatch(/const showLinkedTab = [^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*noteForeignWork\(terminal\.id, 'chat'\);/);
  });

  it('every forced write counts as an answer, as App has the gate only through appInput.ts', () => {
    expect(app).toMatch(/import \{ queueAutoInput \} from '\.\/terminal\/appInput';/);
    expect(app).not.toMatch(/import \{[^}]*\bqueueAutoInput\b[^}]*\} from '\.\/terminal\/inputGate'/);
  });

  it('text, jobs, notes and briefs from another tab go through the functions that pass the mark on', () => {
    // A caller without a token of its tab could name a clean one: it counts as unknown.
    expect(app).toMatch(/const callerTab = async [^\n]*\n\s*const check = await checkAgentCaller\(r, cmd\);\n\s*return check\.ok && check\.verified === true \? check\.caller : undefined;/);
    expect(app).toMatch(/noteRelayWork\(callerVerified === true \? caller : undefined, terminalId\);/);
    expect(app).toMatch(/sendRelayText\(callerCheck\.verified === true \? caller : undefined, terminalId, wrapped, \{/);
    expect(readFileSync('scripts/bbarit-ctl.mjs', 'utf8')).toMatch(/\^\(terminal\\\.\(read\|write\)\|schedule\\\..*callerToken/s);
    expect(app).toMatch(/noteRelayWork\(await callerTab\(request\), terminalId\);\n\s*const result = await queueAutoInput\(terminalId, text, \{\n\s*source: 'ctl'/);
    expect(app).toMatch(/scheduleOrigin\(!!fromSecretary, await callerTab\(request\)\)/);
    expect(app).toMatch(/typeJob\(job, terminalId, \{ source: 'scheduler'/);
    expect(app).toMatch(/sendChildNote\(parentId, note, \{/);
    // The child can be closed while its last lines are read.
    expect(app).toMatch(/const wasForeign = hasForeignWork\(link\.childId\);\n\s*const tail = [^\n]*await readTerminalTail\(link\.childId/);
    expect(app).toMatch(/enqueueChildNote\(agentNoteQueueRef\.current, link, note, wasForeign\)/);
    // What a tab reads of another one.
    expect(app).toMatch(/noteReading\(await callerTab\(request\), terminalId\);\n\s*return \{ ok: true, terminalId, text: await readTerminalTail/);
    expect(app).toMatch(/if \(callerCheck\.verified === true\) ids\.forEach\(\(id\) => noteReading\(caller, id\)\);\n\s*const agents = await/);
    expect(app).toMatch(/await sendRelayText\(parentId, terminalId, text, \{/);
    expect(app).toMatch(/noteTabSession\(terminal\.id, terminal\.claudeSessionId\)/);
    expect(app).toMatch(/gatewayUiHandlerRef\.current\(request \|\| \{\}, true\)/);
  });

  it('bbarit-ctl says from which tab a job comes', () => {
    const ctl = readFileSync('scripts/bbarit-ctl.mjs', 'utf8');
    for (const cmd of ["'schedule.add', command: args.join(' ')", "'schedule.toggle', jobId: args[0], enabled: true", "'schedule.run', jobId: args[0]"]) {
      expect(ctl).toContain(`{ cmd: ${cmd}, ...by }`);
    }
  });
});

describe('a forced write of the app', () => {
  it('counts as an answer, and another one does not', async () => {
    await queueAutoInput('child', 'a', { source: 'kanban', submit: false });
    expect(hasRecentAnswer('child')).toBe(false);
    await queueAutoInput('child', 'a', { source: 'kanban', submit: false, force: true });
    expect(hasRecentAnswer('child')).toBe(true);
  });
});

describe('a relay child from its start to the end of its lead', () => {
  it('stays refused: marked, then the first prompt of its shell, then Claude Code', () => {
    let presence: AgentPresence | undefined;
    setAgentPresenceHost(() => presence);
    const stop = startAutoApprove();
    setChatDrivenTabs([]);
    noteForeignWork('parent', 'guests');
    addRelayChild(new Map(), { childId: 'child', parentId: 'parent', createdAt: 1, lastNotifiedTurn: -1 });
    presence = 'shell';
    window.dispatchEvent(new CustomEvent(AGENT_GONE_EVENT, { detail: { terminalId: 'child' } }));
    presence = 'running';
    noteAgentSession({ terminalId: 'child', sessionId: 'new', source: 'startup' });
    noteAutoApproveStatus({ terminalId: 'child', state: 'idle' });
    dropAutoApproveTab('parent');
    expect(autoApproveRefusal('child')).toBe('relay');
    // It quit after it had run: a new conversation is free of it.
    window.dispatchEvent(new CustomEvent(AGENT_GONE_EVENT, { detail: { terminalId: 'child' } }));
    noteAgentSession({ terminalId: 'child', sessionId: 'newer', source: 'startup' });
    expect(autoApproveRefusal('child')).toBeNull();
    stop();
  });
});

describe('work without a caller', () => {
  it('counts as from a marked tab while there is one anywhere', async () => {
    await sendRelayText(undefined, 'child', 'a', { source: 'agent', submit: false });
    noteForeignWork('parent', 'chat');
    await sendRelayText(undefined, 'child', 'b', { source: 'agent', submit: false });
    expect(written).toEqual([['child', null], ['child', 'relay']]);
  });
});

describe('the note of a child', () => {
  const link: AgentLink = { childId: 'child', parentId: 'parent', createdAt: 1, lastNotifiedTurn: -1 };
  const send = async (before: () => void) => {
    const queue: PendingNotes = new Map();
    before();
    enqueueChildNote(queue, link, 'its last lines');
    expect(queue.get('parent')).toEqual(['its last lines']);
    // Closed by the time the parent can take the note.
    dropAutoApproveTab('child');
    expect(autoApproveRefusal('parent')).toBeNull();
    await sendChildNote('parent', 'its last lines', { source: 'agent', submit: false });
  };

  it('marks the parent before it is written when the child has a mark', async () => {
    await send(() => noteForeignWork('child', 'guests'));
    expect(written).toEqual([['parent', 'relay']]);
  });

  it('marks nothing when the child has none', async () => {
    await send(() => {});
    expect(written).toEqual([['parent', null]]);
  });

  it('keeps the mark of a child that is closed while its last lines are read', async () => {
    const queue: PendingNotes = new Map();
    noteForeignWork('child', 'guests');
    const wasForeign = hasForeignWork('child');
    dropAutoApproveTab('child');
    enqueueChildNote(queue, link, 'read late', wasForeign);
    await sendChildNote('parent', 'read late', { source: 'agent', submit: false });
    expect(written).toEqual([['parent', 'relay']]);
  });
});
