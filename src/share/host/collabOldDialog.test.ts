// A dialog that is open for longer than the app keeps the agent's last report. The real gate, the real
// marks of the input box, the real reports.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { agentPresenceOf, setAgentPresenceHost } from '../../terminal/agentPresence';
import { submitKeyForTerminal } from '../../terminal/claudeSubmitKey';
import { inputBoxMayHoldText } from '../../terminal/inputBox';
import {
  queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput,
} from '../../terminal/inputGate';
import { dropLastCommand } from '../../terminal/lastCommand';
import { agentProgramRunning, rollupAgentState } from '../../terminal/programStatus';
import {
  agentInputState, dropStaleProgramStatus, handleProgramStatusOsc, handleShellIntegrationOsc, type ProgramStatusHost,
} from '../../terminal/programStatusHandler';
import { dropRequestHistory, requestHistoryOf } from '../../terminal/requestHistory';
import { requestRowsOf, startCollabQueue } from './collabQueueHost';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { createShareStore } from './shareStore';

const S = 'share-t1';
const people = ['민수', '지영'].map((name) => fakeParticipant(name));
const [MINSU, JIYOUNG] = people.map((p) => p.id);
const LONG_MS = 15 * 60_000;

let written = '';
let onWrite: (data: string) => void = () => {};
let tab: ProgramStatusHost;
/** What XTerminal does with a report, and with one that got too old. */
const tell = () => {
  const state = rollupAgentState(tab.programStatus!);
  window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state } }));
};
const report = (data: string) => handleProgramStatusOsc(tab, data, { onChange: tell });
const badge = () => (tab.programStatus?.reported ? rollupAgentState(tab.programStatus) : undefined);
const reportGetsOld = () => { dropStaleProgramStatus(tab); tell(); };
const write = (data: string) => { written += data; onWrite(data); };
const type = (data: string) => writeHumanInput('t1', data, write);
const settle = (ms = 3_000) => vi.advanceTimersByTimeAsync(ms);
const bare = (text: string) => text.replace(/\x1b\[20[01]~/g, '').replace(/^\[손님 [^\]]*\] /, '').replace(' [/손님]', '');
const prompts = () => written.split('\r').slice(0, -1).map(bare);
const lineOf = () => requestRowsOf('t1').map((r) => [r.text, r.state, ...(r.why ? [r.why] : [])]);
const history = () => requestHistoryOf('t1').map((r) => [r.text, r.status, ...(r.refusedReason ? [r.refusedReason] : [])]);

let stop: () => void = () => {};
async function setup() {
  const invites = people.map(({ inviteId, name }) => ({ id: inviteId!, name, createdAt: 1, revokedAt: null, connected: true }));
  const api = createFakeShareApi({ shares: [fakeShare({ allowRequests: true, invites, participants: people })] });
  const prepare = vi.fn(async () => {});
  stop = startCollabQueue(createShareStore(api), () => ({ readTail: async () => '', agentState: badge, prepare, guestWord: '손님' }), () => true);
  await settle(0);
  return { api, prepare, ask: (who: string, text: string) => api.request(S, who, text) };
}

beforeEach(() => {
  vi.useFakeTimers();
  written = ''; onWrite = () => {}; tab = { writeToPty: write };
  setAgentPresenceHost(() => agentPresenceOf(tab));
  setInputGateHost({
    getWriter: () => write, getAgentState: () => agentInputState(tab), isBracketedPaste: () => true,
    isAgentRunning: () => agentProgramRunning(tab.programStatus),
  });
  setInputGateSubmitKeyResolver((_, text) => ({
    ...submitKeyForTerminal({ cliType: 'claude', state: badge(), agentRunning: agentProgramRunning(tab.programStatus), text }),
    // The key is known here (App reads the settings of Claude Code).
    ...(agentProgramRunning(tab.programStatus) && badge() !== 'blocked' ? { uncertain: undefined } : {}),
  }));
  report('state=idle');
});
afterEach(() => {
  stop();
  resetInputGate();
  dropRequestHistory('t1');
  dropLastCommand('t1');
  setAgentPresenceHost(() => undefined);
  localStorage.clear();
  vi.useRealTimers();
});

describe('a dialog that is open for longer than the last report is kept', () => {
  async function behindOldDialog() {
    const all = await setup();
    report('state=blocked:kind=permission');
    all.ask(MINSU, 'a');
    await settle(1_000);
    reportGetsOld();
    await settle(LONG_MS);
    return all;
  }

  it('is still what the line waits for, and the badge of the tab says nothing of it', async () => {
    const { ask } = await behindOldDialog();
    expect(badge()).toBeUndefined();
    ask(JIYOUNG, 'b');
    await settle(1_000);
    expect([written, lineOf()]).toEqual(['', [['a', 'waiting', 'dialog'], ['b', 'waiting']]]);
  });

  it.each([['1'], ['\r'], ['\x1b[B', '\r'], ['\x1b']])('takes the answer of the host, and the line goes on by itself: %j', async (...keys) => {
    await behindOldDialog();
    keys.forEach(type);
    expect(inputBoxMayHoldText('t1')).toBe(false);
    await settle(10_000);
    // Nobody knows yet that it is answered.
    expect(written).toBe(keys.join(''));
    written = '';
    report('state=working');
    await settle(5_000);
    expect([written, lineOf()]).toEqual(['', [['a', 'waiting', 'working']]]);
    report('state=done');
    await settle(5_000);
    expect([prompts(), history()]).toEqual([['a'], [['a', 'sent']]]);
  });

  it('gets neither a text nor an Enter when only a child reports', async () => {
    await behindOldDialog();
    report('state=done:id=child-1');
    expect(agentPresenceOf(tab)).toBe('running');
    const own = queueAutoInput('t1', 'note', { source: 'agent', origin: 'own' });
    await settle(LONG_MS);
    expect(await own).toEqual({ ok: false, reason: 'blocked' });
    report('state=clear:id=child-1');
    await settle(LONG_MS);
    expect([written, lineOf()]).toEqual(['', [['a', 'waiting', 'dialog']]]);
    type('1');
    expect([written, inputBoxMayHoldText('t1')]).toEqual(['1', false]);
    written = '';
    report('state=done');
    await settle(5_000);
    expect(prompts()).toEqual(['a']);
  });

  it('is remembered when the report of a child gets old, too', async () => {
    await behindOldDialog();
    report('state=working:id=child-1');
    reportGetsOld();
    await settle(LONG_MS);
    expect([written, lineOf()]).toEqual(['', [['a', 'waiting', 'dialog']]]);
  });

  it('keeps the Enter that is owed for a text in the box until it is answered', async () => {
    const { ask } = await setup();
    onWrite = () => { onWrite = () => {}; report('state=blocked:kind=permission'); };
    ask(MINSU, 'a');
    await settle(5_000);
    expect(lineOf()).toEqual([['a', 'owed', 'dialog']]);
    reportGetsOld();
    await settle(LONG_MS);
    expect([prompts(), lineOf()]).toEqual([[], [['a', 'owed', 'dialog']]]);
    report('state=done');
    await settle(5_000);
    expect([prompts(), history()]).toEqual([['a'], [['a', 'sent']]]);
  });

  it.each([['\x1b[200~text\x1b[201~'], ['\x13', '\r']])('sets the mark for a longer text, and for an answer after Ctrl+S, as with any dialog: %j', async (...keys) => {
    await behindOldDialog();
    keys.forEach(type);
    expect(inputBoxMayHoldText('t1')).toBe(true);
  });

  it('ends with the agent', async () => {
    await behindOldDialog();
    handleShellIntegrationOsc(tab, 'A', { onChange: tell });
    await settle(5_000);
    expect([agentInputState(tab), written, history()]).toEqual([undefined, '', [['a', 'refused', 'no-agent']]]);
  });

  it('is not made up when the agent worked at its last report', async () => {
    const { ask } = await setup();
    report('state=working');
    ask(MINSU, 'a');
    await settle(1_000);
    reportGetsOld();
    await settle(LONG_MS);
    expect([agentInputState(tab), written, lineOf()]).toEqual([undefined, '', [['a', 'waiting', 'notRunning']]]);
  });
});
