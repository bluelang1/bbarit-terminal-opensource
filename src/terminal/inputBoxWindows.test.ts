// A Claude tab in a window of its own: the keys of the host come there, and the automatic input of the app
// comes from another window. Both windows with their real modules, one storage, and its news by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoInputOptions } from './inputGate';

const T = 'term-1';
const KEYS = ['empty', 'text'].map((kind) => `octo-input-box-${kind}:${T}`);
let written = '';
const write = (data: string) => { written += data; };
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);

async function openWindow() {
  vi.resetModules();
  let onStorage: (e: { key: string; newValue: string | null }) => void = () => {};
  const add = vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: unknown) => {
    if (type === 'storage') onStorage = listener as typeof onStorage;
  });
  const box = await import('./inputBox');
  const gate = await import('./inputGate');
  const keys = await import('./claudeSubmitKey');
  add.mockRestore();
  await keys.refreshClaudeSubmitKey(async () => ({ chat: {} }), { force: true });
  const self = {
    box, gate, isShown: false,
    /** Keys that the other window has changed, and that this one has not heard of yet. */
    unheard: new Set<string>(),
    human: (...typed: string[]) => { changedBy(other); typed.forEach((data) => gate.writeHumanInput(T, data, write)); changedBy(self); },
    auto: (text: string, opts: Partial<AutoInputOptions> = {}) =>
      gate.queueAutoInput(T, text, { source: 'agent', origin: 'own', fallbackWrite: write, ...opts }),
    guest: () => gate.queueAutoInput(T, 'GUEST', {
      source: 'collab', origin: 'foreign', guestName: 'Bob', submitDelayMs: 200, maxWaitMs: 0, fallbackWrite: write,
    }),
    knows: () => [box.inputBoxMayHoldText(T), box.knownTextOf(T)],
    hear: () => {
      const keys = [...self.unheard];
      self.unheard.clear();
      keys.forEach((key) => { onStorage({ key, newValue: localStorage.getItem(key) }); changedBy(self); });
    },
  };
  const state = () => (self.isShown ? 'idle' as const : undefined);
  gate.setInputGateHost({
    getWriter: () => (self.isShown ? write : null), getAgentState: state, isAgentRunning: () => self.isShown, isBracketedPaste: () => false,
  });
  gate.setInputGateSubmitKeyResolver((_id, text) => keys.submitKeyForTerminal({ cliType: 'claude', state: state(), agentRunning: self.isShown, text }));
  return self;
}
type Win = Awaited<ReturnType<typeof openWindow>>;

/** `shown` has the terminal and gets the keys, `other` writes there from outside. */
let shown: Win;
let other: Win;
let saved: (string | null)[] = [];
/** A window hears only of what another one has changed, never of its own changes. */
function changedBy(self: { unheard: Set<string> }) {
  KEYS.forEach((key, i) => {
    const now = localStorage.getItem(key);
    if (now !== saved[i]) (self === shown ? other : shown).unheard.add(key);
    saved[i] = now;
  });
}
/** What was written since the last time by a request that was waiting is of the other window. */
const news = () => { changedBy(other); shown.hear(); other.hear(); };
/** In both windows, like the event of the hook. Only the main window knows its own text again. */
const report = (text: string, isApps = false) => {
  changedBy(other);
  other.box.promptReported(T, { text, isApps });
  changedBy(other);
  shown.box.promptReported(T, { text });
  changedBy(shown);
  news();
};
/** The terminal is shown in the other window from now on. */
const move = () => {
  news();
  [shown, other] = [other, shown];
  shown.isShown = true; other.isShown = false;
  shown.box.attachInputBox(T);
  changedBy(shown);
  news();
};

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  written = '';
  shown = await openWindow();
  other = await openWindow();
  shown.isShown = true;
  shown.box.confirmInputBoxEmpty(T);
  other.box.confirmInputBoxEmpty(T);
  saved = KEYS.map((key) => localStorage.getItem(key));
});
afterEach(() => { shown.gate.resetInputGate(); other.gate.resetInputGate(); localStorage.clear(); vi.useRealTimers(); });

const sendNote = async (opts: Partial<AutoInputOptions> = {}) => {
  const sent = other.auto('note', opts);
  await settle(50);
  news();
  await settle();
  news();
  expect((await sent).ok).toBe(true);
};

describe('input of a window that does not show the terminal', () => {
  it.each([['a letter', 'h', 'mixed'], ['an arrow', '\x1b[A', null]] as const)(
    'its report does not end the mark for what the host typed since: %s', async (_what, key, known) => {
      await sendNote();
      shown.human(key);
      report('note', true);
      news();
      expect([shown.knows(), other.knows()]).toEqual([[true, known], [true, known]]);
      move();
      const guest = shown.guest();
      await settle();
      expect([await guest, written]).toEqual([{ ok: false, reason: 'typing' }, `note\r${key}`]);
    },
  );

  it('ends no mark there either when nobody typed, also not when it was sure of the key', async () => {
    await sendNote({ submitKey: '\r' });
    report('note', true);
    expect([shown.knows(), other.knows(), localStorage.getItem(KEYS[0])]).toEqual([[true, null], [true, null], null]);
  });

  it('leaves the picture of the keys: the draft after it holds the next one, and its report ends all', async () => {
    await sendNote();
    report('note', true);
    shown.human('h', 'i');
    news();
    const next = other.auto('next', { waitForBox: true });
    await settle(60_000);
    expect(written).toBe('note\rhi');
    shown.human('\r');
    report('hi');
    expect([shown.knows(), other.knows()]).toEqual([[false, null], [false, null]]);
    await settle();
    expect([(await next).ok, written]).toEqual([true, 'note\rhi\rnext\r']);
  });

  it('text pasted but not sent, and what the host types behind it, are not taken for the prompt of the host', async () => {
    void other.auto('note', { submit: false });
    await settle();
    news();
    expect(shown.knows()).toEqual([true, 'mixed']);
    shown.human('h', 'i', '\r');
    report('notehi');
    expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
  });

  it('text that came behind the Enter of the host keeps the mark, also before the news of it', async () => {
    shown.human('h', 'i');
    news();
    void other.auto('note', { waitForBox: true });
    await settle();
    shown.human('\r');
    other.hear();
    await settle(150);
    expect(written).toBe('hi\rnote');
    shown.box.promptReported(T, { text: 'hi' });
    expect([shown.knows()[0], localStorage.getItem(KEYS[0])]).toEqual([true, null]);
  });

  it('does not let input of the window with the terminal, written at the same time, call the box empty', async () => {
    const own = shown.auto('own');
    await settle(50);
    void other.auto('note', { submit: false });
    await settle();
    expect([(await own).ok, shown.knows()[0], localStorage.getItem(KEYS[0])]).toEqual([true, true, null]);
  });
});

it('the button ends the mark from either window', async () => {
  for (const win of [other, shown]) {
    await sendNote();
    expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
    win.box.confirmInputBoxEmpty(T);
    changedBy(win);
    news();
    expect([shown.knows(), other.knows()]).toEqual([[false, null], [false, null]]);
  }
});

it('a late report of a prompt from before the move ends nothing', async () => {
  shown.human('h', 'i', '\r');
  move();
  shown.human('\x1b[A');
  report('hi');
  expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
  // Back again: the terminal is there, and not attached yet.
  other.isShown = true;
  other.box.promptReported(T, { text: 'hi' });
  expect([other.knows()[0], localStorage.getItem(KEYS[0])]).toEqual([true, null]);
});
