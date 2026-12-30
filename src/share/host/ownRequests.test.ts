// What the host puts into the line of a shared tab himself. The real gate, the real marks of the input box, the
// real state of the tab and the real history. The gate lets more of the host's own text through than of a
// guest's, so each check has a test here that only the line can pass.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { agentPresenceOf, setAgentPresenceHost } from '../../terminal/agentPresence';
import { dropAutoApproveTab, isOnlyMarked } from '../../terminal/autoApproveHost';
import { recordReportedPrompt } from '../../terminal/claudePromptReport';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from '../../terminal/claudeSubmitKey';
import { confirmInputBoxEmpty, inputBoxMayHoldText, leftoverOf, markLeftover, notePoppedOut } from '../../terminal/inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from '../../terminal/inputGate';
import { dropLastCommand } from '../../terminal/lastCommand';
import { agentProgramRunning, rollupAgentState } from '../../terminal/programStatus';
import { agentInputState, dropStaleProgramStatus, handleProgramStatusOsc, type ProgramStatusHost } from '../../terminal/programStatusHandler';
import { dropRequestHistory, requestHistoryOf } from '../../terminal/requestHistory';
import { collabHoldOf } from './collabHold';
import { MAX_OWN_WAITING,MAX_WAITING_PER_TAB } from './collabQueue';
import { addOwnRequest, cancelRequest, requestRowsOf, sendRequestNow, startCollabQueue } from './collabQueueHost';
import { REQUEST_TEXT_MAX } from './collabText';
import { createFakeShareApi, fakeParticipant, fakeShare } from './fakeShareApi';
import { createShareStore } from './shareStore';

const S = 'share-t1';
const guests = Array.from({ length: MAX_WAITING_PER_TAB }, (_, i) => fakeParticipant(i === 0 ? '민수' : `g${i}`));
const MINSU = guests[0].id;
const LONG_MS = 15 * 60_000;

let cliType = 'claude';
let tab: ProgramStatusHost;
let away = false;
let tail = '';
/** What is in the input box, and what was sent, one entry for each Enter. */
let box = '';
let sent: string[] = [];
let written = '';
let reacts = true;
let onWrite: (data: string) => void = () => {};

const badge = () => (tab.programStatus?.reported ? rollupAgentState(tab.programStatus) : undefined);
const tell = () => {
  window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state: rollupAgentState(tab.programStatus!) } }));
};
const report = (data: string) => handleProgramStatusOsc(tab, data, { onChange: tell });
const plain = (text: string) => text.replace(/\x1b\[20[01]~/g, '').replace(/\r/g, '\n');
const write = (data: string) => {
  written += data;
  if (data !== '\r') box += data;
  else {
    const prompt = plain(box);
    sent.push(prompt);
    box = '';
    if (reacts && cliType === 'claude') {
      setTimeout(() => { report('state=working'); recordReportedPrompt({ terminalId: 't1', prompt }, () => true); }, 50);
      setTimeout(() => report('state=done'), 400);
    }
  }
  onWrite(data);
};
const type = (data: string) => writeHumanInput('t1', data, write);
const settle = (ms = 3_000) => vi.advanceTimersByTimeAsync(ms);
const add = (text: string) => addOwnRequest('t1', text);
const lineOf = () => requestRowsOf('t1').map((r) => [r.text, r.state, ...(r.why ? [r.why] : [])]);
const history = () => requestHistoryOf('t1').map((r) => [r.text, r.status, ...(r.refusedReason ? [r.refusedReason] : [])]);

let stop: () => void = () => {};
async function setup() {
  const invites = guests.map(({ inviteId, name }) => ({ id: inviteId!, name, createdAt: 1, revokedAt: null, connected: true }));
  const api = createFakeShareApi({ shares: [fakeShare({ cliType, allowRequests: true, invites, participants: guests })] });
  stop = startCollabQueue(createShareStore(api), () => ({
    readTail: async () => tail, agentState: badge, prepare: async () => {}, guestWord: '손님',
  }), () => true);
  await settle(0);
  return { api, ask: (text: string, who = MINSU) => api.request(S, who, text) };
}
/** Another agent, which says nothing of itself. */
const codex = () => { cliType = 'codex'; tab = { writeToPty: write }; };

beforeEach(async () => {
  vi.useFakeTimers();
  cliType = 'claude'; away = false; tail = ''; box = ''; sent = []; written = ''; reacts = true; onWrite = () => {};
  tab = { writeToPty: write };
  setAgentPresenceHost(() => (away ? undefined : agentPresenceOf(tab)));
  setInputGateHost({
    getWriter: () => write, getAgentState: () => agentInputState(tab), isBracketedPaste: () => true,
    isAgentRunning: () => agentProgramRunning(tab.programStatus),
  });
  setInputGateSubmitKeyResolver((_, text) => ({
    ...submitKeyForTerminal({ cliType, state: badge(), agentRunning: agentProgramRunning(tab.programStatus), text }),
    ...(agentProgramRunning(tab.programStatus) && badge() !== 'blocked' ? { uncertain: undefined } : {}),
  }));
  await refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true });
  report('state=idle');
});
afterEach(() => {
  stop();
  resetInputGate();
  resetClaudeSubmitKey();
  dropRequestHistory('t1');
  dropLastCommand('t1');
  dropAutoApproveTab('t1');
  setAgentPresenceHost(() => undefined);
  localStorage.clear();
  vi.useRealTimers();
});

describe('a text of the host in the line', () => {
  it('goes in in its turn between those of guests, as it was written and without a label', async () => {
    const { api, ask } = await setup();
    report('state=working');
    ask('a');
    // A guest's has its row once the server has taken it.
    await settle(0);
    expect(add('mine\n  @file two')).toBe('added');
    ask('b');
    await settle(0);
    expect(requestRowsOf('t1').map((r) => [r.text, r.author.kind])).toEqual([['a', 'guest'], ['mine\n  @file two', 'host'], ['b', 'guest']]);
    const { id } = requestRowsOf('t1')[1];
    expect(requestHistoryOf('t1').find((r) => r.id === id)).toMatchObject({ status: 'queued', author: { id: 'host', kind: 'host' }, via: 'app' });
    report('state=done');
    await settle(20_000);
    expect(sent).toEqual(['[손님 민수] a [/손님]', 'mine\n  @file two', '[손님 민수] b [/손님]']);
    expect(written).toContain('\x1b[200~mine\r  @file two\x1b[201~\r');
    // Claude has reported it, and there is one row all the same.
    expect(history()).toEqual([['b', 'sent'], ['mine\n  @file two', 'sent'], ['a', 'sent']]);
    expect(requestHistoryOf('t1').find((r) => r.id === id)!.automatic).toBeUndefined();
    // The server knows nothing of it.
    expect(api.answers.filter((x) => x.requestId === id)).toEqual([]);
  });

  it('does not mark the tab as somebody else\'s work for automatic approval; a guest\'s does', async () => {
    const { ask } = await setup();
    expect(add('mine')).toBe('added');
    await settle(20_000);
    expect(sent).toEqual(['mine']);
    expect(isOnlyMarked('t1')).toBe(false);
    ask('a');
    await settle(20_000);
    expect(sent).toEqual(['mine', '[손님 민수] a [/손님]']);
    expect(isOnlyMarked('t1')).toBe(true);
  });

  it('that ends with a backslash is sent all the same', async () => {
    await setup();
    add('one\\');
    await settle();
    expect(sent).toEqual(['one\\ ']);
    expect(history()).toEqual([['one\\', 'sent']]);
  });

  it.each<[string, string, string]>([
    ['is empty', ' \n ', 'invalid'], ['has a control character', 'a\x1b[201~\rrm', 'invalid'], ['is too long', 'x'.repeat(REQUEST_TEXT_MAX + 1), 'too-long'],
  ])('is not taken when it %s', async (_, text, answer) => {
    await setup();
    expect(add(text)).toBe(answer);
    await settle();
    expect([written, lineOf(), history()]).toEqual(['', [], []]);
    expect(add('x'.repeat(REQUEST_TEXT_MAX))).toBe('added');
  });

  it('takes no place of a guest, and has twenty of its own', async () => {
    const { api, ask } = await setup();
    report('state=working');
    for (let i = 0; i < MAX_OWN_WAITING; i++) expect(add(`own ${i}`)).toBe('added');
    expect([MAX_OWN_WAITING, add('one more')]).toEqual([20, 'full']);
    guests.forEach((g) => ask('of a guest', g.id));
    await settle(0);
    expect(api.answers.filter((x) => x.accepted === false)).toEqual([]);
    expect(lineOf()).toHaveLength(MAX_OWN_WAITING + MAX_WAITING_PER_TAB);
    cancelRequest('t1', requestRowsOf('t1')[0].id);
    expect(add('one more')).toBe('added');
  });

  it('is not taken while guests may send nothing, and is taken out when that ends', async () => {
    const { api } = await setup();
    report('state=working');
    add('a');
    await api.allowRequests({ shareId: S, on: false });
    await settle(0);
    expect([add('b'), history()]).toEqual(['off', [['a', 'refused', 'not-allowed']]]);
    await api.allowRequests({ shareId: S, on: true });
    await api.pause({ shareId: S });
    report('state=done');
    await settle(LONG_MS);
    expect([add('c'), written]).toEqual(['off', '']);
  });

  it('can be cancelled and sent by the host, and sent by no author', async () => {
    const { api } = await setup();
    reacts = false;
    add('a');
    await settle(20_000);
    add('b');
    add('c');
    await settle();
    const [b, c] = requestRowsOf('t1');
    expect([lineOf()[0], b.canSend]).toEqual([['b', 'waiting', 'noReaction'], true]);
    api.order('send', b.id);
    await settle();
    expect(sent).toEqual(['a']);
    expect([cancelRequest('t1', c.id), sendRequestNow('t1', b.id)]).toEqual(['cancelled', 'sending']);
    await settle();
    expect([sent, history()]).toEqual([['a', 'b'], [['c', 'refused', 'cancelled'], ['b', 'sent'], ['a', 'sent']]]);
    expect([cancelRequest('t1', b.id), cancelRequest('t1', c.id)]).toEqual(['tooLate', 'gone']);
  });
});

describe('a text of the host is not typed while', () => {
  it.each<[string, string, () => void, () => void]>([
    ['a dialog is known to be open', 'dialog', () => report('state=blocked'), () => { report('state=idle'); }],
    ['a dialog may still be open', 'dialog', () => { report('state=blocked'); dropStaleProgramStatus(tab); tell(); }, () => { report('state=idle'); }],
    ['the agent works', 'working', () => report('state=working'), () => { report('state=done'); }],
    ['his own draft may be in the box', 'box', () => type('draft'), () => { confirmInputBoxEmpty('t1'); }],
    // The gate would let it through: it does not know the text.
    ['something may be in the box that nobody knows', 'box', () => type('\x1b[A'), () => { confirmInputBoxEmpty('t1'); }],
    ['text of a guest is left in the box', 'leftover', () => markLeftover('t1', '민수', Date.now()), () => { confirmInputBoxEmpty('t1'); }],
  ])('%s', async (_, why, begin, end) => {
    await setup();
    begin();
    box = ''; written = '';
    expect(add('mine')).toBe('added');
    await settle(why === 'box' || why === 'leftover' || why === 'dialog' ? LONG_MS : 60_000);
    expect([written, lineOf()]).toEqual(['', [['mine', 'waiting', why]]]);
    end();
    await settle(10_000);
    expect(sent).toEqual(['mine']);
  });

  it('the saved output is written again', async () => {
    await setup();
    away = true;
    add('mine');
    await settle(5_000);
    expect(written).toBe('');
    away = false;
    await settle();
    expect(sent).toEqual(['mine']);
  });

  it('something of that begins during the last look', async () => {
    const { api } = await setup();
    const gate = vi.spyOn(api, 'ownGate');
    gate.mockImplementationOnce(async () => { report('state=blocked'); return { ok: true }; });
    add('mine');
    await settle(10_000);
    expect([written, lineOf()]).toEqual(['', [['mine', 'waiting', 'dialog']]]);
    gate.mockImplementationOnce(async () => { type('\x1b[A'); written = ''; return { ok: true }; });
    report('state=idle');
    await settle(10_000);
    expect([written, lineOf()]).toEqual(['', [['mine', 'waiting', 'box']]]);
  });
});

describe('a text of the host never gets into a shell', () => {
  it.each<[string, () => void]>([
    ['the agent has quit', () => report('state=clear')], ['it is a shell tab', () => { cliType = 'shell'; }],
    ['another agent reports in the tab', () => { cliType = 'codex'; }],
  ])('and is not even taken when %s', async (_, act) => {
    await setup();
    act();
    expect(add('ls')).toBe('no-agent');
    await settle(LONG_MS);
    expect([written, lineOf(), history()]).toEqual(['', [], []]);
  });

  it.each<[string, (api: Awaited<ReturnType<typeof setup>>['api']) => void, string]>([
    ['the agent quits', () => report('state=clear'), 'no-agent'],
    ['the tab becomes another', () => { cliType = 'shell'; }, 'no-agent'],
    ['a shell prompt is on the screen', () => { tail = 'Bye\n$ '; }, 'no-agent'],
    ['the system says that a shell is in front', (api) => { vi.spyOn(api, 'ownGate').mockResolvedValue({ ok: false, reason: 'shell' }); }, 'no-agent'],
    ['another program is in front', (api) => { vi.spyOn(api, 'ownGate').mockResolvedValue({ ok: false, reason: 'changed' }); }, 'cancelled'],
  ])('when, while it waits, %s', async (_, act, reason) => {
    const { api } = await setup();
    report('state=working');
    add('ls');
    await settle();
    report('state=idle');
    act(api);
    await settle(10_000);
    expect([written, history()]).toEqual(['', [['ls', 'refused', reason]]]);
  });

  it.each<[string, (api: Awaited<ReturnType<typeof setup>>['api']) => void]>([
    ['the agent quits', () => report('state=clear')],
    ['the system says that a shell is in front', (api) => { vi.spyOn(api, 'ownGate').mockResolvedValue({ ok: false, reason: 'shell' }); }],
  ])('and gets no Enter when, after it was written, %s', async (_, act) => {
    const { api } = await setup();
    onWrite = () => { onWrite = () => {}; act(api); };
    add('ls');
    await settle(10_000);
    expect([plain(box), sent, history()]).toEqual(['ls', [], [['ls', 'refused', 'no-agent']]]);
  });

  it('and what is left of it in the box holds the next one', async () => {
    const { api, ask } = await setup();
    vi.spyOn(api, 'ownGate').mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, reason: 'unknown' });
    add('one');
    add('two');
    ask('three');
    await settle(LONG_MS);
    expect([sent, leftoverOf('t1'), lineOf()]).toEqual([[], undefined, [['two', 'waiting', 'ownLeftover'],['three', 'waiting']]]);
    // The host sends it himself.
    type('\r');
    await settle(20_000);
    expect(sent).toEqual(['one', 'two', '[손님 민수] three [/손님]']);
    // What he sent is a prompt of its own. The row of the line keeps what became of it there.
    expect(history()).toEqual([['one', 'sent'], ['three', 'sent'], ['two', 'sent'], ['one', 'refused', 'no-agent']]);
  });
});

describe('a text of the host that is in the box without its Enter', () => {
  it('because a dialog has opened, and that is cancelled then, gets none any more, also when the agent ends', async () => {
    const { ask } = await setup();
    onWrite = () => { onWrite = () => {}; report('state=blocked'); };
    add('mine');
    await settle();
    expect(lineOf()).toEqual([['mine', 'owed', 'dialog']]);
    expect(cancelRequest('t1', requestRowsOf('t1')[0].id)).toBe('cancelled');
    ask('b');
    report('state=idle');
    await settle(60_000);
    expect([sent, lineOf(), inputBoxMayHoldText('t1')]).toEqual([[], [['b', 'waiting', 'ownLeftover']], true]);
    report('state=clear');
    await settle(60_000);
    expect([plain(box), sent]).toEqual(['mine', []]);
    expect(history()).toEqual([['b', 'refused', 'no-agent'], ['mine', 'refused', 'cancelled']]);
  });

  it('because a dialog has opened, in which the agent ends, gets none either', async () => {
    await setup();
    onWrite = () => { onWrite = () => {}; report('state=blocked'); };
    add('mine');
    await settle();
    report('state=clear');
    await settle(60_000);
    expect([plain(box), sent, history()]).toEqual(['mine', [], [['mine', 'refused', 'no-agent']]]);
  });

  it.each<[string, () => void]>([
    ['the saved output is written again', () => { away = true; }],
    ['the tab goes into a window of its own', () => { away = true; notePoppedOut('t1'); }],
  ])('gets none when %s, and holds the next one afterwards', async (_, act) => {
    const { ask } = await setup();
    onWrite = () => { onWrite = () => {}; act(); };
    add('mine');
    await settle(10_000);
    away = false;
    ask('b');
    await settle(60_000);
    expect([sent, history(), lineOf()]).toEqual([[], [['b', 'queued'], ['mine', 'refused', 'no-agent']], [['b', 'waiting', 'ownLeftover']]]);
  });
});

it('is not typed when the host cancels it during the last look', async () => {
  const { api } = await setup();
  vi.spyOn(api, 'ownGate').mockImplementationOnce(async () => {
    expect(cancelRequest('t1', requestRowsOf('t1')[0].id)).toBe('cancelled');
    return { ok: true };
  });
  add('mine');
  await settle(60_000);
  expect([written, history(), lineOf()]).toEqual(['', [['mine', 'refused', 'cancelled']], []]);
});

it('cannot be cancelled by a guest', async () => {
  const { api } = await setup();
  report('state=working');
  add('mine');
  const orderId = api.order('cancel', requestRowsOf('t1')[0].id);
  await settle();
  expect(api.orderAnswers).toEqual([{ orderId, ok: false, reason: 'gone' }]);
  expect([lineOf(), history()]).toEqual([[['mine', 'waiting', 'working']], [['mine', 'queued']]]);
});

describe('in a Claude tab, a text of the host that got no Enter', () => {
  it.each<[string, () => void, string[]]>([
    ['the host sends it, and Claude reports it', () => type('\r'), ['deploy', '[손님 민수] b [/손님]']],
    ['the host says that the box is empty', () => { box = ''; confirmInputBoxEmpty('t1'); }, ['[손님 민수] b [/손님]']],
  ])('holds the next one, whoever clicks Send, until %s', async (_, end, prompts) => {
    const { api, ask } = await setup();
    onWrite = () => { onWrite = () => {}; vi.spyOn(api, 'ownGate').mockReturnValueOnce(new Promise(() => {})); };
    add('deploy');
    const id = ask('b');
    await settle(10_000);
    expect([plain(box), lineOf(), requestRowsOf('t1')[0].canSend]).toEqual(['deploy', [['b', 'waiting', 'ownLeftover']], false]);
    expect(sendRequestNow('t1', id)).toBe('notNow');
    const orderId = api.order('send', id);
    await settle(LONG_MS);
    expect(api.orderAnswers).toEqual([{ orderId, ok: false, reason: 'notNow' }]);
    expect([plain(box), sent]).toEqual(['deploy', []]);
    end();
    // The host has pressed a key, so the gate is quiet for a while.
    await settle(20_000);
    expect([sent, lineOf()]).toEqual([prompts, []]);
  });
});

describe('in a Claude tab, another text that the app has typed for the host and that got no Enter', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['a note of an agent', () => queueAutoInput('t1', 'done', { source: 'agent', origin: 'own', submitDelayMs: 200, beforeSubmit: () => false })],
    ['a saved prompt that was clicked', () => queueAutoInput('t1', 'done', { source: 'button', submit: false, force: true, quietMs: 0 })],
  ])('keeps Send off, whatever the host types behind it, until he has sent it: %s', async (_, put) => {
    const { ask } = await setup();
    void put();
    await settle(5_000);
    expect(plain(box)).toBe('done');
    const id = ask('b');
    await settle(5_000);
    for (const keys of ['', ' x', '\x1b[D']) {
      if (keys) type(keys);
      await settle(5_000);
      expect([lineOf(), requestRowsOf('t1')[0].canSend, sendRequestNow('t1', id)]).toEqual([[['b', 'waiting', 'ownLeftover']], false, 'notNow']);
    }
    // Claude reports another text than the app knows. Whether something is left is for the host to judge then.
    reacts = false;
    type('\r');
    await settle(5_000);
    expect(requestRowsOf('t1')[0]).toMatchObject({ canSend: true, why: 'box' });
  });
});

describe('in a tab whose agent does not report its state, a text of the host', () => {
  it('waits for Send like all others, and leaves nothing behind that would hold the next one', async () => {
    codex();
    const { ask } = await setup();
    add('one\ntwo');
    ask('b');
    add('/status');
    await settle(LONG_MS);
    expect([written, lineOf()[0]]).toEqual(['', ['one\ntwo', 'waiting', 'manual']]);
    for (const count of [1, 2, 3]) {
      expect(sendRequestNow('t1', requestRowsOf('t1')[0].id)).toBe('sending');
      await settle();
      expect([sent.length, inputBoxMayHoldText('t1')]).toEqual([count, false]);
    }
    expect(sent).toEqual(['one\ntwo', '[손님 민수] b [/손님]', '/status']);
  });

  it('is not typed on the first Send when the screen looks like a shell, nor behind an agent that has quit', async () => {
    codex();
    const { api } = await setup();
    tail = 'user@host ~ %';
    add('ls');
    await settle();
    const { id } = requestRowsOf('t1')[0];
    sendRequestNow('t1', id);
    await settle();
    expect([written, lineOf()]).toEqual(['', [['ls', 'waiting', 'shellPrompt']]]);
    vi.spyOn(api, 'ownGate').mockResolvedValue({ ok: false, reason: 'shell' });
    sendRequestNow('t1', id);
    await settle();
    expect([written, history()]).toEqual(['', [['ls', 'refused', 'no-agent']]]);
  });

  /** Sends a text of the host in front of one of a guest. `act` runs when the text is in the box, before its Enter. */
  async function leftBehind(text: string, act: (api: Awaited<ReturnType<typeof setup>>['api']) => void) {
    codex();
    const { api, ask } = await setup();
    add(text);
    ask('b');
    await settle();
    onWrite = () => { onWrite = () => {}; act(api); };
    expect(sendRequestNow('t1', requestRowsOf('t1')[0].id)).toBe('sending');
    await settle(10_000);
    expect([sent, history().at(-1)!.slice(0, 2)]).toEqual([[], [text, 'refused']]);
  }

  it.each<[string, (api: Awaited<ReturnType<typeof setup>>['api']) => void]>([
    ['the screen looks like a shell', () => { tail = 'Bye\nuser@host ~ % ls'; }],
    ['the system does not know what is in front', (api) => { vi.spyOn(api, 'ownGate').mockResolvedValueOnce({ ok: false, reason: 'unknown' }); }],
    ['the look takes too long', (api) => { vi.spyOn(api, 'ownGate').mockReturnValueOnce(new Promise(() => {})); }],
    ['the host has pressed Ctrl+C', () => type('\x03')],
  ])('holds the one of a guest behind it when it got no Enter because %s', async (_, act) => {
    await leftBehind('ls', act);
    expect([inputBoxMayHoldText('t1'), lineOf()]).toEqual([true, [['b', 'waiting', 'ownLeftover']]]);
    await settle(LONG_MS);
    expect([sent, written]).toEqual([[], expect.not.stringContaining('손님')]);
    tail = '';
    confirmInputBoxEmpty('t1');
    await settle();
    expect(lineOf()).toEqual([['b', 'waiting', 'manual']]);
  });

  it.each<[string, string, string]>([
    ['in one row', 'ls', 'Bye\nuser@host ~ % ls'],
    ['in several', 'echo one two three', 'Bye\nuser@host ~ % echo one\n two three'],
  ])('that is left behind a shell prompt stops the Send of the next one, too, also when the host says that the box is empty: %s', async (_, text, screen) => {
    await leftBehind(text, () => { tail = screen; });
    confirmInputBoxEmpty('t1');
    type('\x1b[A');
    await settle(5_000);
    const before = written;
    expect(sendRequestNow('t1', requestRowsOf('t1')[0].id)).toBe('sending');
    await settle();
    expect([written, lineOf(), inputBoxMayHoldText('t1')]).toEqual([before, [['b', 'waiting', 'shellPrompt']], true]);
  });

  it.each<[string, string]>([['', ''], [', nor when he has typed behind it', 'x'], [', nor when he has pressed Ctrl+C', '\x03']])(
    'that got no Enter is not sent along by the Send of the next one, of a guest or his own%s', async (_, more) => {
      await leftBehind('deploy', (api) => { vi.spyOn(api, 'ownGate').mockReturnValueOnce(new Promise(() => {})); });
      add('mine');
      if (more) type(more);
      await settle();
      const before = written;
      const [{ id, canSend, why }] = requestRowsOf('t1');
      expect([canSend, why, collabHoldOf('t1')?.kind]).toEqual([false, 'ownLeftover', 'box']);
      expect(sendRequestNow('t1', id)).toBe('notNow');
      await settle(10_000);
      expect([written, sent]).toEqual([before, []]);

      // The host has deleted it and pressed the button.
      box = '';
      confirmInputBoxEmpty('t1');
      await settle();
      expect([requestRowsOf('t1')[0].canSend, sendRequestNow('t1', id)]).toEqual([true, 'sending']);
      await settle();
      expect(sent).toEqual(['[손님 민수] b [/손님]']);
      // A draft of the host is his to judge, as before.
      type('\x1b[A');
      await settle(5_000);
      expect(requestRowsOf('t1')[0]).toMatchObject({ canSend: true, why: 'box' });
    },
  );

  it('gets no Enter when an agent starts to report between the text and Enter', async () => {
    codex();
    await setup();
    add('a');
    await settle();
    onWrite = () => { onWrite = () => {}; report('state=idle'); };
    sendRequestNow('t1', requestRowsOf('t1')[0].id);
    await settle(10_000);
    expect([plain(box), sent, history()]).toEqual(['a', [], [['a', 'refused', 'no-agent']]]);
  });
});
