import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTabState } from './programStatus';
import {
  MAX_WAIT_MS,
  MIN_SUBMIT_DELAY_MS,
  QUIET_MS,
  WRITER_WAIT_MS,
  isCommandToken,
  isHumanTyping,
  isNonTypingInput,
  isWriting,
  dropQueuedAutoInput,
  noteHumanInput,
  setInputGateSubmitKeyResolver,
  queueAutoInput as queueInput,
  submitKeyFor,
  SUBMIT_REPEAT_GAP_MS,
  resetInputGate,
  setInputGateFallbackWriter,
  setInputGateHost,
  writeHumanInput,
  disposeInputGate,
  pendingUnsentText,
  autoInputRefusalMessage,
  autoInputResultMessage,
  followUnsent,
  unsentOutcomeMessage,
  cancelPendingUnsent,
  setInputGateTailReader,
  UNSENT_SETTLE_MS,
  AUTOMATIC_INPUT_MS,
  takeAutomaticInput,
  type UnsentOutcome,
} from './inputGate';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START } from './pasteChunks';

const T = 'term-1';

interface Write { data: string; at: number }

/** All here is the app's own unless a test says otherwise. What a guest may not: inputGateForeign.test.ts. */
const queueAutoInput: typeof queueInput = (id, text, opts) => queueInput(id, text, { origin: 'own', ...opts });

function fakeTerminal(opts: { bracketed?: boolean; state?: AgentTabState } = {}) {
  const writes: Write[] = [];
  const env = { bracketed: !!opts.bracketed, state: opts.state as AgentTabState | undefined, attached: true, running: true, replaying: false };
  const write = (data: string) => { writes.push({ data, at: Date.now() }); };
  setInputGateHost({
    getWriter: (id) => (id === T && env.attached ? write : null),
    getAgentState: () => env.state,
    isBracketedPaste: () => env.bracketed,
    isAgentRunning: () => env.running,
    isReplaying: () => env.replaying,
  });
  return { writes, env, write, text: () => writes.map((w) => w.data).join('') };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetInputGate();
});

afterEach(() => {
  resetInputGate();
  vi.useRealTimers();
});

describe('recent automatic inputs', () => {
  const send = async (text: string, opts: Parameters<typeof queueAutoInput>[2]) => {
    const p = queueAutoInput(T, text, { submitDelayMs: 200, ...opts });
    await vi.advanceTimersByTimeAsync(2000);
    return p;
  };

  it('knows a text the app submitted, once, whatever its line breaks', async () => {
    fakeTerminal({ state: 'idle' });
    expect((await send('one\r\ntwo ', { source: 'telegram' })).ok).toBe(true);
    expect(takeAutomaticInput('other', 'one\ntwo')).toBe(false);
    expect(takeAutomaticInput(T, 'one')).toBe(false);
    expect(takeAutomaticInput(T, ' one\ntwo')).toBe(true);
    expect(takeAutomaticInput(T, 'one\ntwo')).toBe(false);
    await send('a very long text', { source: 'ctl' });
    expect(takeAutomaticInput(T, 'a very', true)).toBe(true);
    await send('raw bytes\r', { source: 'ctl', submit: false });
    expect(takeAutomaticInput(T, 'raw bytes')).toBe(true);
  });

  it('not what a person clicked, nor after 30 s, nor in a closed tab', async () => {
    fakeTerminal({ state: 'idle' });
    for (const source of ['button', 'hub', 'editor', 'kanban'] as const) {
      await send('clicked', { source, force: true });
      expect(takeAutomaticInput(T, 'clicked')).toBe(false);
    }
    await send('late', { source: 'ctl' });
    await vi.advanceTimersByTimeAsync(AUTOMATIC_INPUT_MS);
    expect(takeAutomaticInput(T, 'late')).toBe(false);
    await send('closed', { source: 'ctl' });
    disposeInputGate(T);
    expect(takeAutomaticInput(T, 'closed')).toBe(false);
  });

  it('counts from the Enter, also when a dialog held it back', async () => {
    const t = fakeTerminal({ state: 'idle' });
    const p = queueAutoInput(T, 'held', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(100);
    t.env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(AUTOMATIC_INPUT_MS * 2);
    expect(await p).toMatchObject({ ok: false, unsent: true });
    expect(takeAutomaticInput(T, 'held')).toBe(false);
    t.env.state = 'idle';
    await vi.advanceTimersByTimeAsync(UNSENT_SETTLE_MS + 5000);
    expect(t.text()).toBe('held\r');
    expect(takeAutomaticInput(T, 'held')).toBe(true);
  });
});

describe('human input tracking', () => {
  it('treats input within the quiet window as typing', () => {
    noteHumanInput(T, 10_000);
    expect(isHumanTyping(T, QUIET_MS, 12_999)).toBe(true);
    expect(isHumanTyping(T, QUIET_MS, 13_000)).toBe(false);
    expect(isHumanTyping('other', QUIET_MS, 10_000)).toBe(false);
  });

  it('does not count mouse, focus or terminal query replies as typing', () => {
    expect(isNonTypingInput('\x1b[<64;10;5M')).toBe(true);
    expect(isNonTypingInput('\x1b[<0;1;1M\x1b[<0;1;1m')).toBe(true);
    expect(isNonTypingInput('\x1b[I')).toBe(true);
    expect(isNonTypingInput('\x1b[12;40R')).toBe(true);
    expect(isNonTypingInput('\x1b[?1;2c')).toBe(true);
    expect(isNonTypingInput('\x1b]11;rgb:0000/0000/0000\x1b\\')).toBe(true);
    expect(isNonTypingInput('a')).toBe(false);
    expect(isNonTypingInput('\x1b[A')).toBe(false);
    expect(isNonTypingInput('\r')).toBe(false);
    // Shift+F3 이 CPR 과 같은 바이트라 비입력으로 취급된다(알려진 한계).
    expect(isNonTypingInput('\x1b[1;2R')).toBe(true);

    const t = fakeTerminal();
    writeHumanInput(T, '\x1b[<64;10;5M', t.write);
    expect(isHumanTyping(T)).toBe(false);
    writeHumanInput(T, 'x', t.write);
    expect(isHumanTyping(T)).toBe(true);
    expect(t.text()).toBe('\x1b[<64;10;5Mx');
  });
});

describe('queueAutoInput', () => {
  it('waits while the human typed 1 s ago and writes once 3 s of quiet have passed', async () => {
    const t = fakeTerminal();
    noteHumanInput(T, Date.now() - 1000);
    const start = Date.now();
    const p = queueAutoInput(T, 'ls', { source: 'ctl', submit: false });

    await vi.advanceTimersByTimeAsync(1500);
    expect(t.writes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    const res = await p;
    expect(res.ok).toBe(true);
    expect(t.text()).toBe('ls');
    expect(t.writes[0].at - start).toBeGreaterThanOrEqual(QUIET_MS - 1000);
    expect(t.writes[0].at - start).toBeLessThan(QUIET_MS - 1000 + 200);
    if (res.ok) expect(res.waitedMs).toBeGreaterThanOrEqual(QUIET_MS - 1000);
  });

  it('gives up with "typing" after maxWaitMs of continuous typing and writes nothing', async () => {
    const t = fakeTerminal();
    noteHumanInput(T);
    const keepTyping = setInterval(() => noteHumanInput(T), 500);
    const p = queueAutoInput(T, 'echo hi', { source: 'telegram' });
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 500);
    expect(await p).toEqual({ ok: false, reason: 'typing' });
    clearInterval(keepTyping);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.writes).toHaveLength(0);
  });

  it('refuses a blocked agent unless forced', async () => {
    const t = fakeTerminal({ state: 'blocked' });
    expect(await queueAutoInput(T, 'go on', { source: 'scheduler' })).toEqual({ ok: false, reason: 'blocked' });
    expect(t.writes).toHaveLength(0);

    const forced = queueAutoInput(T, 'go on', { source: 'hub', force: true, submit: false });
    await vi.advanceTimersByTimeAsync(100);
    expect((await forced).ok).toBe(true);
    expect(t.text()).toBe('go on');
  });

  it('lets only a lone Esc through a blocked tab for the limit dialog exception', async () => {
    const t = fakeTerminal({ state: 'blocked' });
    expect(await queueAutoInput(T, '/model opus', { source: 'model-fallback', closeLimitDialog: true })).toEqual({ ok: false, reason: 'blocked' });
    expect(await queueAutoInput(T, '\x1b', { source: 'model-fallback', closeLimitDialog: true })).toEqual({ ok: false, reason: 'blocked' });
    expect(await queueAutoInput(T, '1', { source: 'model-fallback', closeLimitDialog: true, submit: false })).toEqual({ ok: false, reason: 'blocked' });
    expect(await queueAutoInput(T, '\x1b', { source: 'model-fallback', submit: false })).toEqual({ ok: false, reason: 'blocked' });
    expect(t.writes).toHaveLength(0);

    const esc = queueAutoInput(T, '\x1b', { source: 'model-fallback', closeLimitDialog: true, submit: false });
    await vi.advanceTimersByTimeAsync(100);
    expect((await esc).ok).toBe(true);
    expect(t.text()).toBe('\x1b');
  });

  it('refuses the limit-dialog Esc when the dialog closed before the write', async () => {
    const t = fakeTerminal({ state: 'blocked' });
    noteHumanInput(T); // the person is typing: the gate waits for quiet
    const esc = queueAutoInput(T, '\x1b', { source: 'model-fallback', closeLimitDialog: true, submit: false });
    t.env.state = 'idle'; // they picked an option meanwhile
    await vi.advanceTimersByTimeAsync(QUIET_MS + 200);
    expect(await esc).toEqual({ ok: false, reason: 'not-blocked' });
    expect(t.writes).toHaveLength(0);
  });

  it('re-checks blocked after waiting for quiet', async () => {
    const t = fakeTerminal({ state: 'working' });
    noteHumanInput(T);
    const p = queueAutoInput(T, 'next', { source: 'devreview' });
    await vi.advanceTimersByTimeAsync(1000);
    t.env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(await p).toEqual({ ok: false, reason: 'blocked' });
    expect(t.writes).toHaveLength(0);
  });

  it('a dialog that opens after the paste gets no Enter: blocked, text left unsent', async () => {
    const t = fakeTerminal({ state: 'working' });
    const p = queueAutoInput(T, 'wrap up now', { source: 'agent' }); // default delay >= 1200 ms
    await vi.advanceTimersByTimeAsync(100);
    expect(t.writes.map((w) => w.data)).toEqual(['wrap up now']);
    t.env.state = 'blocked'; // permission prompt opens before Enter
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ ok: false, reason: 'blocked', unsent: true });
    expect(t.writes.map((w) => w.data)).toEqual(['wrap up now']); // no Enter, nothing typed to clear it
    // A request that pasted nothing is a plain 'blocked'.
    const q = queueAutoInput(T, 'later', { source: 'agent' });
    await vi.advanceTimersByTimeAsync(100);
    expect(await q).toEqual({ ok: false, reason: 'blocked' });
  });

  it('checks blocked before each of two presses', async () => {
    const t = fakeTerminal({ state: 'working' });
    setInputGateSubmitKeyResolver(() => ({ key: '\x1b[13;2u', presses: 2 }));
    const p = queueAutoInput(T, '/cost', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(250);
    expect(t.writes.map((w) => w.data)).toEqual(['/cost', '\x1b[13;2u']);
    t.env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(1000);
    const res = await p;
    expect(res).toMatchObject({ ok: false, reason: 'blocked', unsent: true });
    expect(t.writes.map((w) => w.data)).toEqual(['/cost', '\x1b[13;2u']);
    // After the dialog only the owed second press is sent.
    t.env.state = 'working';
    await vi.advanceTimersByTimeAsync(QUIET_MS + UNSENT_SETTLE_MS);
    expect(await (res.ok ? undefined : res.pending)).toEqual({ outcome: 'sent' });
    expect(t.writes.map((w) => w.data)).toEqual(['/cost', '\x1b[13;2u', '\x1b[13;2u']);
  });

  describe('text left unsent behind a dialog', () => {
    async function leaveUnsent(text = 'wrap up now') {
      const t = fakeTerminal({ state: 'working' });
      const p = queueAutoInput(T, text, { source: 'agent', submitDelayMs: 500 });
      await vi.advanceTimersByTimeAsync(100);
      t.env.state = 'blocked';
      await vi.advanceTimersByTimeAsync(600);
      const res = await p;
      if (res.ok || !res.pending) throw new Error('expected unsent');
      let outcome: UnsentOutcome | null = null;
      void res.pending.then((o) => { outcome = o; });
      return { t, res, outcome: () => outcome };
    }

    it('presses Enter once after the dialog is answered and the person is quiet, never re-pastes', async () => {
      const { t, outcome } = await leaveUnsent();
      expect(pendingUnsentText(T)).toBe('wrap up now');
      await vi.advanceTimersByTimeAsync(10_000); // dialog still open: nothing
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now']);
      // The person answers the dialog with a key (while blocked): that answers it, no takeover.
      writeHumanInput(T, '1', t.write);
      t.env.state = 'working';
      await vi.advanceTimersByTimeAsync(QUIET_MS - 500);
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now', '1']); // waits for quiet
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now', '1', '\r']);
      expect(outcome()).toEqual({ outcome: 'sent' });
      expect(pendingUnsentText(T)).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes.filter((w) => w.data === 'wrap up now')).toHaveLength(1);
      expect(t.writes.filter((w) => w.data === '\r')).toHaveLength(1);
    });

    it('drops the record when a person types into the tab with no dialog open', async () => {
      const { t, outcome } = await leaveUnsent();
      t.env.state = 'working';
      await vi.advanceTimersByTimeAsync(200);
      writeHumanInput(T, 'x', t.write); // took the box over
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome()).toEqual({ outcome: 'dropped', why: 'human' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now', 'x']);
    });

    it('a later request waits for the pending text instead of being glued to it', async () => {
      const { t, outcome } = await leaveUnsent();
      // While the dialog is open a new request is refused as before (nothing pasted).
      const q1 = queueAutoInput(T, 'second', { source: 'scheduler', submitDelayMs: 200 });
      await vi.advanceTimersByTimeAsync(200);
      expect(await q1).toEqual({ ok: false, reason: 'blocked' });
      t.env.state = 'working';
      const q2 = queueAutoInput(T, 'third', { source: 'scheduler', submitDelayMs: 200 });
      await vi.advanceTimersByTimeAsync(QUIET_MS + 2000);
      expect(outcome()).toEqual({ outcome: 'sent' });
      expect((await q2).ok).toBe(true);
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now', '\r', 'third', '\r']);
    });

    it('a forced click with no dialog open submits the pending text with its own (merged); one aimed at the dialog does not', async () => {
      const { t, outcome } = await leaveUnsent();
      const k = queueAutoInput(T, '\r', { source: 'telegram', submit: false, force: true }); // answers the dialog
      await vi.advanceTimersByTimeAsync(50);
      expect((await k).ok).toBe(true);
      expect(outcome()).toBeNull();
      t.env.state = 'working';
      const b = queueAutoInput(T, 'go', { source: 'button', force: true, submitDelayMs: 200 });
      await vi.advanceTimersByTimeAsync(300);
      expect((await b).ok).toBe(true);
      // 'go' lands in the box after 'wrap up now' and one Enter submits both together: reported
      // honestly as merged (delivered), and the gate presses no Enter of its own afterwards.
      expect(outcome()).toEqual({ outcome: 'merged' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now', '\r', 'go', '\r']);
    });

    it('a forced key with no dialog open that does not submit is a takeover', async () => {
      const { t, outcome } = await leaveUnsent();
      t.env.state = 'working';
      const k = queueAutoInput(T, '\x1b', { source: 'slack', submit: false, force: true });
      await vi.advanceTimersByTimeAsync(50);
      expect((await k).ok).toBe(true);
      expect(outcome()).toEqual({ outcome: 'dropped', why: 'human' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now', '\x1b']);
    });

    it('drops as gone, no Enter, when the agent cleared its status on exit (rollup still idle)', async () => {
      const { t, outcome } = await leaveUnsent();
      t.env.state = 'idle';
      t.env.running = false; // state=clear: records emptied, reported stays true
      await vi.advanceTimersByTimeAsync(QUIET_MS + 1000);
      expect(outcome()).toEqual({ outcome: 'dropped', why: 'gone' });
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now']);
    });

    it('drops as gone, no Enter, when the last rows show a plain shell prompt', async () => {
      const { t, outcome } = await leaveUnsent();
      const reads: string[] = [];
      setInputGateTailReader(async (id) => { reads.push(id); return 'Resume this session with:\nclaude --resume x\n$ '; });
      t.env.state = 'idle'; // a crash can leave the last status behind
      await vi.advanceTimersByTimeAsync(QUIET_MS + 1000);
      expect(reads).toContain(T);
      expect(outcome()).toEqual({ outcome: 'dropped', why: 'gone' });
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now']);
    });

    it('presses when the last rows show the agent input box', async () => {
      const { t, outcome } = await leaveUnsent();
      setInputGateTailReader(() => '> wrap up now\n  ? for shortcuts');
      t.env.state = 'working';
      await vi.advanceTimersByTimeAsync(QUIET_MS + 1000);
      expect(outcome()).toEqual({ outcome: 'sent' });
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now', '\r']);
    });

    it('does nothing while saved output is replayed', async () => {
      const { t, outcome } = await leaveUnsent();
      t.env.replaying = true;
      t.env.state = 'working';
      await vi.advanceTimersByTimeAsync(10_000);
      expect(outcome()).toBeNull();
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now']);
      t.env.replaying = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(outcome()).toEqual({ outcome: 'sent' });
    });

    it('cancelPendingUnsent drops only the given source', async () => {
      const { t, outcome } = await leaveUnsent();
      expect(cancelPendingUnsent(T, 'devreview')).toBe(false); // queued by 'agent'
      expect(cancelPendingUnsent(T, 'agent')).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome()).toEqual({ outcome: 'dropped', why: 'cancelled' });
      t.env.state = 'working';
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.writes.map((w) => w.data)).toEqual(['wrap up now']);
    });

    it('bridge messages: queued first, then the final outcome', async () => {
      const { t, res } = await leaveUnsent();
      expect(autoInputResultMessage(res)).toContain('자동으로 누릅니다');
      expect(autoInputResultMessage({ ok: false, reason: 'blocked' })).toBe(autoInputRefusalMessage('blocked'));
      const seen: string[] = [];
      expect(followUnsent(res, (o) => seen.push(unsentOutcomeMessage(o)))).toBe(true);
      expect(followUnsent({ ok: false, reason: 'typing' }, () => seen.push('x'))).toBe(false);
      t.env.state = 'working';
      await vi.advanceTimersByTimeAsync(QUIET_MS + 1000);
      expect(seen).toEqual([unsentOutcomeMessage({ outcome: 'sent' })]);
    });

    it('drops without Enter on agent stop, terminal close or when the tab status is lost (unknown)', async () => {
      let r = await leaveUnsent();
      dropQueuedAutoInput(T);
      await vi.advanceTimersByTimeAsync(0);
      expect(r.outcome()).toEqual({ outcome: 'dropped', why: 'cancelled' });
      r = await leaveUnsent('b');
      disposeInputGate(T);
      await vi.advanceTimersByTimeAsync(0);
      expect(r.outcome()).toEqual({ outcome: 'dropped', why: 'disposed' });
      r = await leaveUnsent('c');
      r.t.env.state = undefined; // stale-status cleanup or pop-out detach: cannot confirm
      await vi.advanceTimersByTimeAsync(QUIET_MS + 1000);
      expect(r.outcome()).toEqual({ outcome: 'dropped', why: 'unknown' });
      expect(unsentOutcomeMessage({ outcome: 'dropped', why: 'unknown' })).toContain('확인할 수 없어');
      expect(r.t.writes.map((w) => w.data)).toEqual(['c']);
    });
  });

  it('forced input still presses Enter into a dialog that opened after the paste', async () => {
    const t = fakeTerminal({ state: 'working' });
    const p = queueAutoInput(T, 'go', { source: 'button', force: true, submitDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(100);
    t.env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(1000);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['go', '\r']);
  });

  it('stillWanted false drops a queued request unwritten', async () => {
    const t = fakeTerminal({ state: 'working' });
    let wanted = true;
    noteHumanInput(T);
    const p = queueAutoInput(T, 'note', { source: 'agent', stillWanted: () => wanted });
    await vi.advanceTimersByTimeAsync(1000);
    wanted = false;
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(await p).toStrictEqual({ ok: false, reason: 'cancelled' });
    expect(t.writes).toHaveLength(0);
  });

  it('wraps the body in bracketed paste and strips an inner end marker', async () => {
    const t = fakeTerminal({ bracketed: true });
    const p = queueAutoInput(T, `line1\nevil${BRACKETED_PASTE_END}rm -rf`, { source: 'telegram', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(500);
    expect((await p).ok).toBe(true);
    expect(t.writes.pop()?.data).toBe('\r');
    const out = t.text();
    expect(out.startsWith(BRACKETED_PASTE_START)).toBe(true);
    expect(out.endsWith(BRACKETED_PASTE_END)).toBe(true);
    expect(out.split(BRACKETED_PASTE_END)).toHaveLength(2); // only the closing marker
    expect(out).toBe(`${BRACKETED_PASTE_START}line1\revilrm -rf${BRACKETED_PASTE_END}`);
  });

  it('sends a single slash/dollar command token as raw keys in bracketed mode', async () => {
    const t = fakeTerminal({ bracketed: true });
    const p = queueAutoInput(T, '/review', { source: 'button', force: true, submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(500);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['/review', '\r']);
    expect(isCommandToken('$my-skill')).toBe(true);
    expect(isCommandToken('/mcp:list')).toBe(true);
    expect(isCommandToken('/review this PR')).toBe(false);
    expect(isCommandToken('/tmp/a')).toBe(false);
    expect(isCommandToken('review')).toBe(false);
  });

  it('sends control-key text raw even in bracketed mode', async () => {
    const t = fakeTerminal({ bracketed: true });
    const p = queueAutoInput(T, '\x03', { source: 'telegram', submit: false, force: true });
    await vi.advanceTimersByTimeAsync(10);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['\x03']);
  });

  it('sends Enter as a separate write at least 200 ms after the body', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'git status', { source: 'ctl' });
    await vi.advanceTimersByTimeAsync(6000);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['git status', '\r']);
    const gap = t.writes[1].at - t.writes[0].at;
    expect(gap).toBeGreaterThanOrEqual(MIN_SUBMIT_DELAY_MS);
    expect(gap).toBeGreaterThanOrEqual(1200); // terminalSubmitDelayMs floor
  });

  it('serializes two concurrent requests on the same terminal', async () => {
    const t = fakeTerminal({ bracketed: true });
    const a = queueAutoInput(T, 'first request', { source: 'ctl' });
    const b = queueAutoInput(T, 'second request', { source: 'scheduler' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await a).ok).toBe(true);
    expect((await b).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual([
      BRACKETED_PASTE_START, 'first request', BRACKETED_PASTE_END, '\r',
      BRACKETED_PASTE_START, 'second request', BRACKETED_PASTE_END, '\r',
    ]);
  });

  it('a refused request does not stall the next one', async () => {
    const t = fakeTerminal({ state: 'blocked' });
    const a = queueAutoInput(T, 'nope', { source: 'scheduler' });
    const b = queueAutoInput(T, 'yes', { source: 'hub', force: true, submit: false });
    await vi.advanceTimersByTimeAsync(100);
    expect((await a).ok).toBe(false);
    expect((await b).ok).toBe(true);
    expect(t.text()).toBe('yes');
  });

  it('holds human keys during the write and flushes them in order afterwards', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'auto text', { source: 'ctl' });
    await vi.advanceTimersByTimeAsync(10);
    expect(isWriting(T)).toBe(true);
    writeHumanInput(T, 'a', t.write);
    writeHumanInput(T, 'b', t.write);
    expect(t.writes.map((w) => w.data)).toEqual(['auto text']);
    await vi.advanceTimersByTimeAsync(6000);
    expect((await p).ok).toBe(true);
    expect(isWriting(T)).toBe(false);
    expect(t.writes.map((w) => w.data)).toEqual(['auto text', '\r', 'a', 'b']);
  });

  it('Ctrl-C during the write passes at once, drops held keys and cancels the pending Enter', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'auto text', { source: 'ctl' });
    await vi.advanceTimersByTimeAsync(10);
    writeHumanInput(T, '\x03', t.write);
    expect(t.writes.map((w) => w.data)).toEqual(['auto text', '\x03']);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toEqual({ ok: false, reason: 'cancelled', written: true });
    expect(t.writes.map((w) => w.data)).toEqual(['auto text', '\x03']);
    expect(isWriting(T)).toBe(false);
  });

  it('Ctrl-C after keys were already held discards them', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'auto text', { source: 'ctl' });
    await vi.advanceTimersByTimeAsync(10);
    writeHumanInput(T, 'a', t.write);
    writeHumanInput(T, 'b', t.write);
    writeHumanInput(T, '\x03', t.write);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toEqual({ ok: false, reason: 'cancelled', written: true });
    expect(t.writes.map((w) => w.data)).toEqual(['auto text', '\x03']);
    // 다음 자동 쓰기는 다시 Enter 를 보낸다(취소 플래그가 남지 않는다).
    const q = queueAutoInput(T, 'next one', { source: 'ctl', quietMs: 0 });
    await vi.advanceTimersByTimeAsync(6000);
    expect((await q).ok).toBe(true);
    expect(t.writes.map((w) => w.data).slice(-2)).toEqual(['next one', '\r']);
  });

  it('does not hold mouse or other non-typing sequences while writing', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'auto text', { source: 'ctl' });
    await vi.advanceTimersByTimeAsync(10);
    writeHumanInput(T, '\x1b[<64;10;5M', t.write);
    expect(t.writes.map((w) => w.data)).toEqual(['auto text', '\x1b[<64;10;5M']);
    await vi.advanceTimersByTimeAsync(6000);
    expect((await p).ok).toBe(true);
  });

  it('still flushes held keys when the writer throws', async () => {
    const t = fakeTerminal();
    let calls = 0;
    setInputGateHost({
      getWriter: () => (data: string) => {
        calls += 1;
        if (data === '\r') throw new Error('pty gone');
        t.write(data);
      },
    });
    const p = queueAutoInput(T, 'auto text', { source: 'ctl' });
    await vi.advanceTimersByTimeAsync(10);
    writeHumanInput(T, 'k', t.write);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toEqual({ ok: false, reason: 'disposed', written: true });
    expect(calls).toBe(2);
    expect(t.writes.map((w) => w.data)).toEqual(['auto text', 'k']);
    expect(isWriting(T)).toBe(false);
  });

  it('writes a gated body over 4096 chars as bracketed chunks', async () => {
    const t = fakeTerminal({ bracketed: true });
    const body = 'x'.repeat(4096 + 100);
    const p = queueAutoInput(T, body, { source: 'telegram' });
    await vi.advanceTimersByTimeAsync(6000);
    expect((await p).ok).toBe(true);
    expect(t.writes.pop()?.data).toBe('\r');
    expect(t.writes.map((w) => w.data.length)).toEqual([BRACKETED_PASTE_START.length, 4096, 100, BRACKETED_PASTE_END.length]);
    expect(t.text()).toBe(BRACKETED_PASTE_START + body + BRACKETED_PASTE_END);
  });

  it('submit:false sends raw bytes without bracketed paste', async () => {
    const t = fakeTerminal({ bracketed: true });
    const p = queueAutoInput(T, 'ls -la\r', { source: 'ctl', submit: false });
    await vi.advanceTimersByTimeAsync(10);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['ls -la\r']);
  });

  it('honours submitDelayMs for plain shells', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'git status', { source: 'ctl', submitDelayMs: MIN_SUBMIT_DELAY_MS });
    await vi.advanceTimersByTimeAsync(MIN_SUBMIT_DELAY_MS + 50);
    expect((await p).ok).toBe(true);
    const gap = t.writes[1].at - t.writes[0].at;
    expect(gap).toBeGreaterThanOrEqual(MIN_SUBMIT_DELAY_MS);
    expect(gap).toBeLessThan(MIN_SUBMIT_DELAY_MS + 50); // not the 1.2 s agent delay
  });

  it('waits for a writer and gives up with "no-writer"', async () => {
    const t = fakeTerminal();
    t.env.attached = false;
    const p = queueAutoInput(T, 'x y', { source: 'telegram' });
    await vi.advanceTimersByTimeAsync(WRITER_WAIT_MS + 200);
    expect(await p).toEqual({ ok: false, reason: 'no-writer' });
  });

  it('uses a writer that appears while waiting, and the App fallback resolver', async () => {
    const t = fakeTerminal();
    t.env.attached = false;
    const p = queueAutoInput(T, 'hello there', { source: 'telegram', submit: false });
    await vi.advanceTimersByTimeAsync(1000);
    t.env.attached = true;
    await vi.advanceTimersByTimeAsync(200);
    expect((await p).ok).toBe(true);
    expect(t.text()).toBe('hello there');

    setInputGateHost(null);
    const viaApp: string[] = [];
    setInputGateFallbackWriter((id) => (id === 'popped' ? (d: string) => { viaApp.push(d); } : null));
    const q = queueAutoInput('popped', 'cmd one', { source: 'ctl', submit: false });
    await vi.advanceTimersByTimeAsync(100);
    expect((await q).ok).toBe(true);
    expect(viaApp).toEqual(['cmd one']);
  });

  it('reports "disposed" when the terminal goes away before Enter', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'some prompt', { source: 'editor', force: true });
    await vi.advanceTimersByTimeAsync(50);
    t.env.attached = false;
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toEqual({ ok: false, reason: 'disposed', written: true });
    expect(isWriting(T)).toBe(false);
  });
});

describe('dropQueuedAutoInput (agent stop)', () => {
  it('cancels a request waiting for quiet and the ones queued behind it; later requests still run', async () => {
    const t = fakeTerminal();
    noteHumanInput(T);
    const waiting = queueAutoInput(T, 'note one', { source: 'agent' });
    const behind = queueAutoInput(T, 'note two', { source: 'agent' });
    await vi.advanceTimersByTimeAsync(500);
    dropQueuedAutoInput(T);
    const key = queueAutoInput(T, '\x1b', { source: 'agent', submit: false, force: true, quietMs: 0 });
    await vi.advanceTimersByTimeAsync(300);
    expect(await waiting).toEqual({ ok: false, reason: 'cancelled' });
    expect(await behind).toEqual({ ok: false, reason: 'cancelled' });
    expect((await key).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['\x1b']);
  });

  it('cancels a request still waiting for its writer', async () => {
    const t = fakeTerminal();
    t.env.attached = false;
    const p = queueAutoInput(T, 'hello', { source: 'agent' });
    await vi.advanceTimersByTimeAsync(200);
    dropQueuedAutoInput(T);
    t.env.attached = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toStrictEqual({ ok: false, reason: 'cancelled' });
    expect(t.writes).toHaveLength(0);
  });

  it('keeps the Enter of a request that is mid-write from being sent', async () => {
    const t = fakeTerminal();
    const p = queueAutoInput(T, 'continue the task', { source: 'agent', submitDelayMs: 1000 });
    await vi.advanceTimersByTimeAsync(100);
    expect(t.writes.map((w) => w.data)).toEqual(['continue the task']);
    dropQueuedAutoInput(T);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await p).toEqual({ ok: false, reason: 'cancelled', written: true });
    expect(t.writes.map((w) => w.data)).toEqual(['continue the task']);
  });

  it('is a no-op for an unknown terminal', () => {
    expect(() => dropQueuedAutoInput('nobody')).not.toThrow();
  });
});

describe('submit key (Claude Code with Enter rebound to newline)', () => {
  it('presses the resolved submit key instead of CR, and only for the terminals it names', async () => {
    const t = fakeTerminal();
    setInputGateSubmitKeyResolver((id) => (id === T ? '\x1b[13;9u' : undefined));
    expect(submitKeyFor(T)).toEqual({ key: '\x1b[13;9u', presses: 1 });
    expect(submitKeyFor('other')).toEqual({ key: '\r', presses: 1 });
    const p = queueAutoInput(T, 'review the diff', { source: 'agent', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(500);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['review the diff', '\x1b[13;9u']);
  });

  it('an explicit submitKey wins; without a resolver it stays CR', async () => {
    const t = fakeTerminal();
    const a = queueAutoInput(T, 'x', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(500);
    expect((await a).ok).toBe(true);
    setInputGateSubmitKeyResolver(() => '\x1b[13;2u');
    const b = queueAutoInput(T, 'y', { source: 'button', force: true, quietMs: 0, submitDelayMs: 200, submitKey: '\r' });
    await vi.advanceTimersByTimeAsync(500);
    expect((await b).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['x', '\r', 'y', '\r']);
  });

  it('reads the key when Enter is pressed (a dialog that opened meanwhile gets CR)', async () => {
    const t = fakeTerminal({ state: 'working' });
    setInputGateSubmitKeyResolver(() => (t.env.state === 'blocked' ? '\r' : '\x1b[13;2u'));
    const p = queueAutoInput(T, 'go', { source: 'agent', force: true, submitDelayMs: 1000 });
    await vi.advanceTimersByTimeAsync(100);
    t.env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(1500);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['go', '\r']);
  });

  it('presses twice, 300 ms apart, when the resolver says the first press only closes a menu', async () => {
    const t = fakeTerminal();
    const seen: string[] = [];
    // Without a text it is only asked what kind of tab this is.
    setInputGateSubmitKeyResolver((_id, text) => { if (text) seen.push(text); return text.startsWith('/') ? { key: '\x1b[13;2u', presses: 2 } : '\x1b[13;2u'; });
    const p = queueAutoInput(T, '/cost', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await p).ok).toBe(true);
    expect(t.writes.map((w) => w.data)).toEqual(['/cost', '\x1b[13;2u', '\x1b[13;2u']);
    expect(t.writes[2].at - t.writes[1].at).toBe(SUBMIT_REPEAT_GAP_MS);
    expect(seen).toEqual(['/cost']);
    const q = queueAutoInput(T, 'hello', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await q).ok).toBe(true);
    expect(t.writes.slice(3).map((w) => w.data)).toEqual(['hello', '\x1b[13;2u']);
  });

  it('a Ctrl-C between the two presses cancels the second', async () => {
    const t = fakeTerminal();
    setInputGateSubmitKeyResolver(() => ({ key: '\x1b[13;2u', presses: 2 }));
    const p = queueAutoInput(T, '/cost', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(250);
    writeHumanInput(T, '\x03', t.write);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toEqual({ ok: false, reason: 'cancelled', written: true });
    expect(t.writes.map((w) => w.data)).toEqual(['/cost', '\x1b[13;2u', '\x03']);
  });
});

describe('beforeSubmit', () => {
  const send = (beforeSubmit: () => boolean | Promise<boolean>) =>
    queueAutoInput(T, 'hello', { source: 'collab', submitDelayMs: 200, beforeSubmit });

  it('is asked after the submit delay, and yes presses Enter', async () => {
    const t = fakeTerminal({ state: 'idle' });
    const ask = vi.fn(async () => true);
    const p = send(ask);
    await vi.advanceTimersByTimeAsync(150);
    expect(t.text()).toBe('hello');
    expect(ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect((await p).ok).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(t.text()).toBe('hello\r');
  });

  it.each([
    ['false', () => false], ['a late false', async () => false],
    ['a throw', () => { throw new Error('x'); }], ['a rejection', () => Promise.reject(new Error('x'))],
  ] as [string, () => boolean | Promise<boolean>][])('%s: no Enter, the text stays, held keys follow, the next request runs', async (_, ask) => {
    const t = fakeTerminal({ state: 'idle' });
    const p = send(ask);
    await vi.advanceTimersByTimeAsync(100);
    writeHumanInput(T, 'k', t.write);
    await vi.advanceTimersByTimeAsync(500);
    expect(await p).toEqual({ ok: false, reason: 'cancelled', written: true });
    expect(t.text()).toBe('hellok');
    expect(pendingUnsentText(T)).toBeNull();
    const q = queueAutoInput(T, 'next', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(QUIET_MS + 1000);
    expect((await q).ok).toBe(true);
    expect(t.text()).toBe('helloknext\r');
  });

  it('is asked before each of two presses', async () => {
    const t = fakeTerminal({ state: 'idle' });
    setInputGateSubmitKeyResolver(() => ({ key: 'E', presses: 2 }));
    const answers = [true, false];
    const p = send(() => answers.shift()!);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await p).toEqual({ ok: false, reason: 'cancelled', written: true });
    expect(t.text()).toBe('helloE');
  });

  it('the checks of the gate come after the wait: a dialog that opened during it gets no Enter', async () => {
    const t = fakeTerminal({ state: 'idle' });
    const p = send(async () => { t.env.state = 'blocked'; return true; });
    await vi.advanceTimersByTimeAsync(500);
    expect(await p).toMatchObject({ ok: false, reason: 'blocked', unsent: true });
    expect(t.text()).toBe('hello');
  });

  it('is asked before the Enter that is owed after a dialog, too', async () => {
    const t = fakeTerminal({ state: 'idle' });
    let allowed = true;
    const p = send(() => allowed);
    await vi.advanceTimersByTimeAsync(100);
    t.env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(500);
    const res = await p;
    allowed = false;
    t.env.state = 'idle';
    await vi.advanceTimersByTimeAsync(5000);
    expect(!res.ok && await res.pending).toEqual({ outcome: 'dropped', why: 'cancelled' });
    expect(t.text()).toBe('hello');
  });

  it('left out: Enter comes in the same turn as the end of the delay', async () => {
    const t = fakeTerminal({ state: 'idle' });
    void queueAutoInput(T, 'hello', { source: 'ctl', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.writes.map((w) => w.data)).toEqual(['hello', '\r']);
    expect(t.writes[1].at - t.writes[0].at).toBeLessThanOrEqual(210);
  });
});

describe('a forced key for a dialog that is answered while the key waits in line', () => {
  /** A note whose Enter is owed, a click that keeps the gate busy, and the key behind that. */
  const setup = async (stillWanted: (state: AgentTabState | undefined) => boolean) => {
    const { env, text } = fakeTerminal({ state: 'idle' });
    const note = queueAutoInput(T, 'note', { source: 'agent', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(100);
    env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(200);
    const owed = await note;
    const outcomes: UnsentOutcome[] = [];
    followUnsent(owed, (o) => { outcomes.push(o); });
    expect(pendingUnsentText(T)).toBe('note');
    void queueAutoInput(T, 'y', { source: 'button', force: true, quietMs: 0, submitDelayMs: 1_000 });
    const key = queueAutoInput(T, '\r', { source: 'other', force: true, submit: false, quietMs: 0, stillWanted: () => stillWanted(env.state) });
    await vi.advanceTimersByTimeAsync(300);
    expect(text()).toBe('notey');
    env.state = 'idle';
    return { key, outcomes, text };
  };

  it('leaves the owed Enter to the gate when it is not wanted any more', async () => {
    const { key, outcomes, text } = await setup((state) => state === 'blocked');
    await vi.advanceTimersByTimeAsync(701);
    expect(await key).toEqual({ ok: false, reason: 'cancelled' });
    expect([text(), pendingUnsentText(T), outcomes]).toEqual(['notey\r', 'note', []]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect([text(), outcomes]).toEqual(['notey\r\r', [{ outcome: 'sent' }]]);
  });

  it('takes it over when it is still wanted', async () => {
    const { key, outcomes, text } = await setup(() => true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await key).ok).toBe(true);
    expect([text(), outcomes]).toEqual(['notey\r\r', [{ outcome: 'merged' }]]);
  });

  it.each([
    ['gives the owed Enter back when it stops being wanted while it waits for quiet', false],
    ['but not when the person typed after the text meanwhile', true],
  ])('%s', async (_name, typesOn) => {
    const { env, text } = fakeTerminal({ state: 'idle' });
    const note = queueAutoInput(T, 'note', { source: 'agent', submitDelayMs: 200 });
    await vi.advanceTimersByTimeAsync(100);
    env.state = 'blocked';
    await vi.advanceTimersByTimeAsync(200);
    const outcomes: UnsentOutcome[] = [];
    followUnsent(await note, (o) => { outcomes.push(o); });
    // Typed into the dialog, which is closed by that.
    writeHumanInput(T, '1', () => {});
    env.state = 'idle';
    await vi.advanceTimersByTimeAsync(10);
    let wanted = true;
    const key = queueAutoInput(T, '\r', { source: 'other', force: true, submit: false, quietMs: 1_000, stillWanted: () => wanted });
    await vi.advanceTimersByTimeAsync(500);
    if (typesOn) writeHumanInput(T, 'x', () => {});
    wanted = false;
    await vi.advanceTimersByTimeAsync(1_200);
    expect(await key).toEqual({ ok: false, reason: 'cancelled' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect([text(), outcomes]).toEqual(typesOn
      ? ['note', [{ outcome: 'dropped', why: 'human' }]] : ['note\r', [{ outcome: 'sent' }]]);
  });
});
