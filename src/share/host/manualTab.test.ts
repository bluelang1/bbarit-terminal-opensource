// A shared tab whose agent does not report its state (Codex, Gemini, …): the line waits for the host, who
// sees the screen. The real gate, the real marks, the real submit key and a real xterm buffer.
import { Terminal } from 'xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { reportAgentGone, setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from '../../terminal/claudeSubmitKey';
import { confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf, markLeftover } from '../../terminal/inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from '../../terminal/inputGate';
import { dropLastCommand, setLastCommandHost, setLastCommandMode } from '../../terminal/lastCommand';
import { isManualTab } from '../../terminal/manualTab';
import type { AgentTabState } from '../../terminal/programStatus';
import { dropRequestHistory, requestHistoryOf } from '../../terminal/requestHistory';
import { collabHoldOf } from './collabHold';
import { MAX_LINE_AGE_MS, SHELL_OVERRIDE_MS } from './collabQueue';
import { addOwnRequest, requestRowsOf, sendRequestNow, startCollabQueue } from './collabQueueHost';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { createShareStore } from './shareStore';
import { startAgentQuitPause } from './tabLifecycle';

const guest = fakeParticipant('민수');
const S = 'share-t1';
let term: Terminal;
let written = '';
let cliType = 'codex';
let agent: AgentTabState | undefined;
let presence: AgentPresence | undefined = 'left';
let pastes = true;
let echoes = true;
let onWrite: (data: string) => void = () => {};
let tail: () => string = () => '';
const write= (data: string) => {
  written += data;
  if (data === '\r') term.write('\r\n'); else if (echoes) term.write(data);
  onWrite(data);
};
const type = (data: string) => writeHumanInput('t1', data, write);
const settle = (ms = 3_000) => vi.advanceTimersByTimeAsync(ms);
const report = (state: AgentTabState) => {
  agent = state; presence = 'running';
  window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state } }));
};
const bare = (text: string) => text.replace(/\x1b\[20[01]~/g, '').replace(/^\[손님 [^\]]*\] /, '').replace(' [/손님]', '');
const prompts = () => written.split('\r').slice(0, -1).map(bare);
const lineOf = () => requestRowsOf('t1').map((r) => [r.text, r.state, ...(r.why ? [r.why] : [])]);
const canSend = () => requestRowsOf('t1').map((r) => r.canSend);
const history = () => requestHistoryOf('t1').map((r) => [r.text, r.status, ...(r.refusedReason ? [r.refusedReason] : [])]);
let stops: (() => void)[] = [];

async function setup() {
  const invites = [{ id: guest.inviteId!, name: guest.name, createdAt: 1, revokedAt: null, connected: true }];
  const api = createFakeShareApi({ shares: [fakeShare({ cliType, allowRequests: true, invites, participants: [guest] })] });
  const store = createShareStore(api);
  stops.push(startAgentQuitPause(store));
  stops.push(startCollabQueue(store, () => ({ readTail: async () => tail(), agentState: () => agent, prepare: async () => {}, guestWord: '손님' }), () => true));
  await settle(0);
  return { api, store, ask: (text: string) => api.request(S, guest.id, text) };
}

beforeEach(async () => {
  vi.useFakeTimers();
  term = new Terminal({ cols: 80, rows: 12, allowProposedApi: true });
  written = ''; cliType = 'codex'; agent = undefined; presence = 'left'; pastes = true; echoes = true; onWrite = () => {}; tail = () => '';
  setAgentPresenceHost(() => presence);
  setInputGateHost({
    getWriter: () => write, getAgentState: () => agent, isBracketedPaste: () => pastes, isAgentRunning: () => presence === 'running',
  });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType, state: agent, agentRunning: presence === 'running', text }));
  setLastCommandHost({ term: () => term, agentExited: () => false });
  setLastCommandMode('t1', 'agent');
  await refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true });
});
afterEach(() => {
  stops.forEach((stop) => stop());
  stops = [];
  resetInputGate();
  resetClaudeSubmitKey();
  dropRequestHistory('t1');
  dropLastCommand('t1');
  setLastCommandHost(null);
  setAgentPresenceHost(() => undefined);
  localStorage.clear();
  term.dispose();
  vi.useRealTimers();
});

describe('which tabs are sent to by hand', () => {
  it.each<[string, AgentPresence | undefined, boolean]>([
    ['codex', 'unknown', true], ['codex', 'left', true], ['gemini', undefined, true], ['codex', 'running', false],
    ['claude', 'unknown', false], ['claude', 'left', false], ['shell', 'unknown', false], ['shell', 'left', false], ['', 'unknown', false],
  ])('%s with an agent that is %s: %s', (kind, now, isManual) => {
    cliType = kind; presence = now;
    expect(isManualTab('t1')).toBe(isManual);
  });
});

describe('the line of such a tab', () => {
  it.each(['left', 'unknown'] as const)('takes a request and sends none by itself, only what the host sends: %s', async (now) => {
    presence = now;
    const { ask } = await setup();
    const ids = [ask('a'), ask('b')];
    await settle();
    expect([lineOf(), canSend()]).toEqual([[['a', 'waiting', 'manual'], ['b', 'waiting']], [true, false]]);
    await settle(MAX_LINE_AGE_MS / 2);
    expect([written, history().map(([, status]) => status), collabHoldOf('t1')]).toEqual(['', ['queued', 'queued'], undefined]);
    expect([sendRequestNow('t1', ids[1]), sendRequestNow('t1', ids[0]), sendRequestNow('t1', ids[0])]).toEqual(['notHead', 'sending', 'notNow']);
    await settle();
    expect(prompts()).toEqual(['a']);
    // Nothing tells there that the agent is done, so the next one can go whenever the host says so.
    expect([lineOf(), canSend()]).toEqual([[['b', 'waiting', 'manual']], [true]]);
    await settle(60_000);
    expect(prompts()).toEqual(['a']);
    expect(sendRequestNow('t1', ids[1])).toBe('sending');
    await settle();
    expect([prompts(), lineOf()]).toEqual([['a', 'b'], []]);
  });

  it.each<[string, (api: Awaited<ReturnType<typeof setup>>['api']) => unknown]>([
    ['text of a guest is left in the box', () => markLeftover('t1', '철수', Date.now())],
    ['the saved output is written again', () => { presence = undefined; }],
    ['the guest is muted', (api) => api.participantMute({ shareId: S, participantId: guest.id, muted: true })],
    ['the program takes no pastes', () => { pastes = false; }],
    ['the host has just typed', () => type('x')],
  ])('sends nothing on a click while %s', async (_, act) => {
    const { api, ask } = await setup();
    const id = ask('a');
    await settle();
    await act(api);
    written = '';
    expect(sendRequestNow('t1', id)).toMatch(/notNow|gone/);
    await settle(1_000);
    expect(canSend()[0] ?? false).toBe(false);
    expect(written).toBe('');
  });

  it('waits for a program that takes pastes, and does not refuse the request', async () => {
    pastes = false;
    const { ask } = await setup();
    ask('a');
    await settle();
    expect([lineOf(), canSend()]).toEqual([[['a', 'waiting', 'notRunning']], [false]]);
    pastes = true;
    await settle();
    expect([lineOf(), canSend()]).toEqual([[['a', 'waiting', 'manual']], [true]]);
  });

  it('sends on the click of the host although a draft may be in the box, and does not say so for the next one', async () => {
    const { ask } = await setup();
    const id = ask('a');
    type('\x1b[A');
    await settle(5_000);
    expect([lineOf(), canSend(), collabHoldOf('t1')?.kind]).toEqual([[['a', 'waiting', 'box']], [true], 'box']);
    written = '';
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle();
    expect([prompts(), inputBoxMayHoldText('t1')]).toEqual([['a'], false]);
  });

  it('ends with the share when the agent quits to a shell prompt, and the shell gets nothing', async () => {
    const { api, store, ask } = await setup();
    const id = ask('a');
    ask('b');
    await settle();
    presence = 'shell';
    reportAgentGone('t1');
    await settle(0);
    expect(store.shareForTerminal('t1')).toMatchObject({ state: 'paused', pausedBy: 'agentQuit' });
    expect([lineOf(), sendRequestNow('t1', id)]).toEqual([[], 'gone']);
    presence = 'left';
    await store.api.resume({ shareId: S, tabName: 'Codex', cliType, reach: 'local' });
    expect(store.shareForTerminal('t1')).toMatchObject({ state: 'live', allowRequests: false });
    await api.allowRequests({ shareId: S, on: true });
    await settle(60_000);
    expect([written, history().map(([, status]) => status)]).toEqual(['', ['refused', 'refused']]);
  });

  it('gives the shell nothing either when only the system knows that it is in front', async () => {
    const { api, ask } = await setup();
    const id = ask('a');
    await settle();
    vi.spyOn(api, 'requestGate').mockResolvedValueOnce({ ok: false, reason: 'shell' });
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(60_000);
    expect([written, history()]).toEqual(['', [['a', 'refused', 'no-agent']]]);
  });

  it('is an ordinary one again when an agent reports there: refused as before, and nothing is typed', async () => {
    const { ask } = await setup();
    const id = ask('a');
    await settle();
    report('idle');
    expect(sendRequestNow('t1', id)).toBe('notNow');
    await settle(60_000);
    expect([written, lineOf(), history()]).toEqual(['', [], [['a', 'refused', 'no-agent']]]);
  });

  it.each(['idle', 'blocked'] as const)('types nothing twice and presses no Enter when it reports between the text and Enter: %s', async (state) => {
    const { ask } = await setup();
    const id = ask('a');
    await settle();
    onWrite = () => { onWrite = () => {}; report(state); };
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(5_000);
    report('done');
    await settle(60_000);
    expect([prompts(), bare(written), leftoverOf('t1')?.name, history()[0][1]]).toEqual([[], 'a', '민수', 'refused']);
  });
});

describe('a screen of such a tab that looks like a shell', () => {
  const PROMPT = 'Bye!\nuser@host ~ %';
  const behindPrompt = () => `${PROMPT} ${written.replace(/\x1b\[20[01]~/g, '')}`;

  it('gets nothing on the first click, says why, and is typed into on a second one within ten seconds', async () => {
    tail = behindPrompt;
    const { ask } = await setup();
    const id = ask('a');
    await settle();
    expect(lineOf()).toEqual([['a', 'waiting', 'manual']]);
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(5_000);
    // It stays there to be read, and is no reason for the bar.
    expect([written, lineOf(), canSend(), collabHoldOf('t1')]).toEqual(['', [['a', 'waiting', 'shellPrompt']], [true], undefined]);
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle();
    expect([prompts(), history()]).toEqual([['a'], [['a', 'sent']]]);
  });

  it('is asked about again after ten seconds, and for each request', async () => {
    tail = behindPrompt;
    const { ask } = await setup();
    const ids = [ask('a'), ask('b')];
    await settle();
    sendRequestNow('t1', ids[0]);
    await settle(SHELL_OVERRIDE_MS + 1_000);
    expect(lineOf()[0]).toEqual(['a', 'waiting', 'manual']);
    sendRequestNow('t1', ids[0]);
    await settle(1_000);
    expect([written, lineOf()[0]]).toEqual(['', ['a', 'waiting', 'shellPrompt']]);
    sendRequestNow('t1', ids[0]);
    await settle();
    expect(prompts()).toEqual(['a']);
    written = '';
    sendRequestNow('t1', ids[1]);
    await settle();
    expect([written, lineOf()]).toEqual(['', [['b', 'waiting', 'shellPrompt']]]);
  });

  it('uses the second click up, also when nothing was typed for it', async () => {
    tail = behindPrompt;
    const { api, ask } = await setup();
    const id = ask('a');
    await settle();
    sendRequestNow('t1', id);
    await settle(1_000);
    vi.spyOn(api, 'requestGate').mockImplementationOnce(async () => { type('x'); return { ok: true }; });
    sendRequestNow('t1', id);
    await settle(5_000);
    confirmInputBoxEmpty('t1');
    written = '';
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(1_000);
    expect([written, lineOf()]).toEqual(['', [['a', 'waiting', 'shellPrompt']]]);
  });

  it('says so also behind a draft, which is still there', async () => {
    tail = () => PROMPT;
    const { ask } = await setup();
    const id = ask('a');
    type('\x1b[A');
    await settle(5_000);
    written = '';
    sendRequestNow('t1', id);
    await settle(1_000);
    expect([written, lineOf(), inputBoxMayHoldText('t1')]).toEqual(['', [['a', 'waiting', 'shellPrompt']], true]);
  });

  it.each<[string, (api: Awaited<ReturnType<typeof setup>>['api']) => void]>([
    ['the agent quits and the text is behind the prompt of a shell', () => { tail = behindPrompt; }],
    ['the agent quits after it has read the text', () => { tail = () => PROMPT; }],
    ['the system says that a shell is in front', (api) => { vi.spyOn(api, 'requestGate').mockResolvedValue({ ok: false, reason: 'shell' }); }],
  ])('gets no Enter when, after the text was written, %s', async (_, act) => {
    tail = () => `› ${written}\n\n  57% left`;
    const { api, ask } = await setup();
    const id = ask('a');
    await settle();
    onWrite = () => { onWrite = () => {}; act(api); };
    expect(sendRequestNow('t1', id)).toBe('sending');
    await settle(60_000);
    expect([bare(written), prompts(), leftoverOf('t1')?.name, history()]).toEqual(['a', [], '민수', [['a', 'refused', 'no-agent']]]);
  });
});

describe('sharing such a tab', () => {
  const again = () => ({ shareId: S, tabName: 'Tab', cliType, reach: 'local' as const });
  const invite = () => ({ terminalId: 't2', tabName: 'Tab', cliType, guestName: '지영', reach: 'local' as const });

  it.each(['left', 'unknown'] as const)('starts and resumes without a report, and stays live: %s', async (now) => {
    presence = now;
    const { api, store } = await setup();
    const pause = vi.spyOn(api, 'pause');
    await store.api.inviteCreate(invite());
    await store.api.pause({ shareId: S });
    pause.mockClear();
    await store.api.resume(again());
    // A program that only asked for support, and saved output that was written again.
    window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state: 'idle', cleared: true, reset: true } }));
    window.dispatchEvent(new CustomEvent('octo-pty-replayed', { detail: { terminalId: 't1' } }));
    await settle(60_000);
    expect(pause).not.toHaveBeenCalled();
    expect(store.shareForTerminal('t1')?.state).toBe('live');
  });

  it.each<[string, string, AgentPresence, string]>([
    ['a shell prompt is there', 'codex', 'shell', 'agentGone'],
    ['it is a shell tab', 'shell', 'unknown', 'agentUnknown'], ['it is a shell tab in which something runs', 'shell', 'left', 'agentUnknown'],
    ['it is a Claude tab without a report', 'claude', 'unknown', 'agentUnknown'],
  ])('does not start, nor resume, when %s', async (_, kind, now, code) => {
    const { store } = await setup();
    await store.api.pause({ shareId: S });
    cliType = kind; presence = now;
    await expect(store.api.inviteCreate(invite())).rejects.toMatchObject({ code });
    await expect(store.api.resume(again())).rejects.toMatchObject({ code });
  });

  it.each(['left', 'unknown'] as const)('is paused as before in a Claude tab without a report: %s', async (now) => {
    cliType = 'claude'; presence = now;
    const { api, store } = await setup();
    await api.pause({ shareId: S });
    await api.resume(again());
    await settle(10_000);
    expect(store.shareForTerminal('t1')).toMatchObject({ state: 'paused', pausedBy: 'agentUnknown' });
  });
});

describe('the mark of the box in such a tab', () => {
  // The app has typed the text, so there is no echo of the host's keys to look for behind an Enter alone.
  it.each<[string, string, boolean]>([
    ['stays with an Enter alone', '', true],
    ['ends with an Enter behind more text that was on the screen', ' -la', false],
  ])('for a text of the host that the line has typed without its Enter %s', async (_, more, stays) => {
    const { api, ask } = await setup();
    vi.spyOn(api, 'ownGate').mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, reason: 'unknown' });
    addOwnRequest('t1', 'ls');
    ask('b');
    await settle();
    expect(sendRequestNow('t1', requestRowsOf('t1')[0].id)).toBe('sending');
    await settle(10_000);
    expect([bare(written), inputBoxMayHoldText('t1'), lineOf()]).toEqual(['ls', true, [['b', 'waiting', 'ownLeftover']]]);
    if (more) { type(more); await settle(1_000); }
    // Whatever was typed behind it, Send would send it along.
    expect([lineOf(), canSend()]).toEqual([[['b', 'waiting', 'ownLeftover']], [false]]);
    type('\r');
    await settle(10_000);
    expect([inputBoxMayHoldText('t1'), lineOf(), canSend()]).toEqual([stays, [['b', 'waiting', stays ? 'ownLeftover' : 'manual']], [!stays]]);
  });

  it('ends with the Enter of the host behind text that was on the screen', async () => {
    type('hello');
    await settle(100);
    expect(inputBoxMayHoldText('t1')).toBe(true);
    type('\r');
    expect(inputBoxMayHoldText('t1')).toBe(false);
  });

  it('ends a moment later when the agent draws late, but not when something was typed since', async () => {
    echoes = false;
    for (const more of ['', 'n']) {
      type('late');
      type('\r');
      expect(inputBoxMayHoldText('t1')).toBe(true);
      if (more) type(more);
      term.write('\r\n> late\r\n');
      await settle(5_000);
      expect(inputBoxMayHoldText('t1')).toBe(more !== '');
    }
  });

  it.each([
    ['was never shown', () => { echoes = false; type('secret'); }],
    ['came from the history', () => type('\x1b[A')],
    ['ends with a backslash, which makes a line break of it', () => type('one\\')],
  ])('stays after an Enter behind text that %s, until the host says that the box is empty', async (_, fill) => {
    fill();
    await settle(100);
    type('\r');
    await settle(10_000);
    // Nor does an input of the app that is shown end it.
    void queueAutoInput('t1', '/status', { source: 'button', force: true });
    await settle(10_000);
    expect(inputBoxMayHoldText('t1')).toBe(true);
    confirmInputBoxEmpty('t1');
    expect(inputBoxMayHoldText('t1')).toBe(false);
  });
});
