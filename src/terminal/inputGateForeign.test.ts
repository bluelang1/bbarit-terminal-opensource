// The text of a guest goes into a Claude tab only, and only while Claude Code is not known to have quit there.
// Everywhere else the input gate refuses it at once. With the real submit key, which knows the kind of tab.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentQuitToShell, setAgentPresenceHost, type AgentPresence } from './agentPresence';
import { refreshClaudeSubmitKey, resetClaudeSubmitKey, submitKeyForTerminal } from './claudeSubmitKey';
import { leftoverOf, resetInputBoxes } from './inputBox';
import {
  autoInputRefusalMessage, queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, waitingInputCount, writeHumanInput,
  type AutoInputOptions,
} from './inputGate';
import type { AgentTabState } from './programStatus';

const T = 'term-1';
const REFUSED = { ok: false, reason: 'not-claude' };
let written = '';
let cliType: string | undefined;
let state: AgentTabState | undefined;
let presence: AgentPresence | undefined;
const write = (data: string) => { written += data; };
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
const send = (text: string, opts: Partial<AutoInputOptions> = {}) => queueAutoInput(T, text, { source: 'agent', submitDelayMs: 200, ...opts });
const guest = (opts: Partial<AutoInputOptions> = {}) => send('GUEST', { source: 'collab', origin: 'foreign', guestName: 'Bob', maxWaitMs: 0, ...opts });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  resetInputGate();
  resetClaudeSubmitKey();
  written = ''; cliType = 'claude'; state = 'idle'; presence = 'running';
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isAgentRunning: () => state !== undefined });
  setInputGateSubmitKeyResolver((_id, text) => submitKeyForTerminal({ cliType, state, agentRunning: state !== undefined, text }));
  setAgentPresenceHost(() => presence);
  await refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true });
});
afterEach(() => {
  resetInputGate(); resetClaudeSubmitKey(); setAgentPresenceHost(() => undefined); localStorage.clear(); vi.useRealTimers();
});

describe.each(['codex', 'shell', 'gemini', undefined])('a tab that is not a Claude tab: %s', (kind) => {
  beforeEach(() => { cliType = kind; });

  it('does not get the text of a guest behind a draft that was put away with Ctrl+S', async () => {
    state = undefined; presence = 'unknown';
    for (const key of ['my draft', '\x13']) writeHumanInput(T, key, write);
    await settle();
    const result = guest();
    await settle();
    expect([await result, written]).toEqual([REFUSED, 'my draft\x13']);
  });

  it('refuses it at once, also when an agent reports there, and never types it later', async () => {
    writeHumanInput(T, 'd', write);
    // No time goes by: it does not wait for the host, the box or the writer.
    expect(await guest({ waitForBox: true, maxWaitMs: 60_000 })).toEqual(REFUSED);
    expect(waitingInputCount(T)).toBe(0);
    setInputGateHost(null);
    expect(await guest()).toEqual(REFUSED);
    await settle(60_000);
    expect(written).toBe('d');
    expect(leftoverOf(T)).toBeUndefined();
  });

  it('refuses it whatever else the sender says: forced, without a label, or labelled as its own with the name of a guest', async () => {
    for (const opts of [{ force: true }, { origin: undefined, guestName: undefined }, { origin: undefined, force: true }, { origin: 'own' }] as const) {
      expect(await guest(opts)).toEqual(REFUSED);
    }
    expect(written).toBe('');
  });

  it("still gets the app's own input, and a click", async () => {
    void send('note', { origin: 'own' });
    void send('click', { source: 'button', force: true });
    await settle();
    expect(written).toBe('note\rclick\r');
  });
});

describe('a Claude tab', () => {
  it('gets the text of a guest', async () => {
    const result = guest();
    await settle();
    expect([(await result).ok, written]).toEqual([true, 'GUEST\r']);
  });

  it.each(['shell', 'left'] as const)('does not when Claude Code has quit: %s. The own input is not held up', async (now) => {
    presence = now;
    state = undefined;
    // What the app knows then (`agentQuitToShell`).
    if (now === 'shell') expect(agentQuitToShell({ agentLeft: 'prompt', programStatus: undefined, lastCommandStartAt: 1, replayingOutput: false })).toBe(true);
    expect(await guest()).toEqual(REFUSED);
    void send('note', { origin: 'own' });
    await settle();
    expect(written).toBe('note\r');
  });

  it('does not when Claude Code quits while the text waits for the box', async () => {
    writeHumanInput(T, 'd', write);
    const result = guest({ waitForBox: true });
    await settle();
    expect(waitingInputCount(T)).toBe(1);
    presence = 'shell';
    await settle(200);
    expect(await result).toEqual(REFUSED);
    await settle();
    expect(written).toBe('d');
  });

  it('presses no Enter when Claude Code quits after the text was written', async () => {
    const result = guest({ submitDelayMs: 500 });
    await settle(100);
    expect(written).toBe('GUEST');
    presence = 'shell';
    await settle();
    expect([await result, written]).toEqual([{ ...REFUSED, written: true }, 'GUEST']);
  });
});

describe('what the host sends by hand (`hostSent`)', () => {
  const sent = (opts: Partial<AutoInputOptions> = {}) => guest({ hostSent: true, ...opts });
  beforeEach(() => { cliType = 'codex'; state = undefined; presence = 'left'; });

  it.each(['left', 'unknown'] as const)('goes into an agent tab without reports: %s', async (now) => {
    presence = now;
    const result = sent();
    await settle();
    expect([(await result).ok, written]).toEqual([true, 'GUEST\r']);
  });

  it.each<[string, string | undefined, AgentTabState | undefined, AgentPresence]>([
    ['an agent reports there', 'codex', 'idle', 'running'], ['the shell is back', 'codex', undefined, 'shell'],
    ['it is a shell tab', 'shell', undefined, 'unknown'], ['nobody knows the kind of the tab', undefined, undefined, 'unknown'],
    ['Claude Code has quit in a Claude tab', 'claude', undefined, 'left'],
  ])('is refused like any other when %s', async (_, kind, now, seen) => {
    cliType = kind; state = now; presence = seen;
    expect(await sent()).toEqual(REFUSED);
    expect(await sent({ force: true })).toEqual(REFUSED);
    expect(written).toBe('');
  });

  it('counts for a request of the line only', async () => {
    expect(await sent({ source: 'agent' })).toEqual(REFUSED);
  });

  it('gets no Enter when the shell is back, or an agent reports, after the text was written', async () => {
    for (const change of [() => { presence = 'shell'; }, () => { state = 'idle'; presence = 'running'; }]) {
      resetInputBoxes();
      written = ''; state = undefined; presence = 'left';
      const result = sent({ submitDelayMs: 500 });
      await settle(100);
      change();
      await settle();
      expect([await result, written]).toEqual([{ ...REFUSED, written: true }, 'GUEST']);
    }
  });

  it('nor the Enter that is owed behind a dialog: who reports one is not such a tab any more', async () => {
    const result = sent({ submitDelayMs: 500 });
    await settle(100);
    state = 'blocked'; presence = 'running';
    await settle();
    expect(await result).toMatchObject({ reason: 'blocked', unsent: true });
    state = 'idle';
    await settle(20_000);
    expect(written).toBe('GUEST');
    expect(leftoverOf(T)?.name).toBe('Bob');
  });

  it('is said in one place in the app: by the line, for a click of the host', () => {
    const sources = import.meta.glob<string>(['/src/**/*.{ts,tsx}', '!/src/**/*.test.{ts,tsx}'], { query: '?raw', import: 'default', eager: true });
    const uses = Object.entries(sources).filter(([, text]) => /\bhostSent\b/.test(text));
    expect(uses.map(([file]) => file).sort()).toEqual(['/src/share/host/collabQueueHost.ts', '/src/terminal/inputGate.ts']);
    const [, line] = uses.find(([file]) => file.endsWith('collabQueueHost.ts'))!;
    expect(line.match(/\bhostSent\b/g)).toHaveLength(1);
    expect(line).toContain('...(isHostSent && { hostSent: true })');
    // The gate only reads it.
    const [, gate] = uses.find(([file]) => file.endsWith('inputGate.ts'))!;
    expect(gate).not.toMatch(/hostSent\s*:\s*true/);
  });
});

it('the refusal has a text of its own', () => {
  expect(autoInputRefusalMessage('not-claude')).toMatch(/Claude/);
});
