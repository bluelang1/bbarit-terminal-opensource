// The places that tell automatic approval who works in a tab.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentLink } from './agentRelay';
import { setAgentPresenceHost } from './agentPresence';
import { autoApproveRefusal, dropAutoApproveTab, noteForeignWork, setAutoApproveTerminals, setChatDrivenTabs } from './autoApproveHost';
import { liveAgentStatus, reportsClaude } from './autoApproveTerminal';
import { resetInputGate, setInputGateHost } from './inputGate';
import { applyProgramStatusReport, createProgramStatusStore, parseProgramStatus, type ProgramStatusReport } from './programStatus';
import { hasRecentAnswer } from './recentAnswer';
import { addRelayChild, sendRelayText } from './relayWork';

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

  it('a forced `term write` counts as an answer', () => {
    expect(app).toMatch(/if \(request\?\.force === true\) noteAnswer\(terminalId\);\n\s*const result = await queueAutoInput\(terminalId, text, \{\n\s*source: 'ctl'/);
  });
});
