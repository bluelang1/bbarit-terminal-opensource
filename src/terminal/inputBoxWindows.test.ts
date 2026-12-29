// A Claude tab in a window of its own: the keys of the host come there, and the automatic input of the app
// comes from another window. Both windows with their real modules, one storage, and its news by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoInputOptions } from './inputGate';

const T = 'term-1';
const KEYS = ['empty', 'text', 'stash-used'].map((kind) => `octo-input-box-${kind}:${T}`);
let written = '';
const write = (data: string) => { written += data; };
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);

async function openWindow(isMain: boolean) {
  vi.resetModules();
  vi.doMock('../mainWindow', () => ({ isMainWindow: () => isMain }));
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
/** The other window has the terminal from now on, and has not attached it yet. */
const handOver = () => {
  [shown, other] = [other, shown];
  shown.isShown = true; other.isShown = false;
};
const attach = () => { shown.box.attachInputBox(T); changedBy(shown); news(); };
/** From the main window into one of its own, as XTerminal.releaseTerminalRuntime does it. */
const popOut = () => { news(); shown.box.notePoppedOut(T); changedBy(shown); handOver(); attach(); };
const bringBack = () => { news(); handOver(); attach(); };
/** The host says so in the window that shows the terminal. */
const pressButton = (win = shown) => { win.box.confirmInputBoxEmpty(T); changedBy(win); news(); };

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  written = '';
  shown = await openWindow(true);
  other = await openWindow(false);
  shown.isShown = true;
  shown.box.confirmInputBoxEmpty(T);
  other.box.confirmInputBoxEmpty(T);
  saved = KEYS.map((key) => localStorage.getItem(key));
});
afterEach(() => {
  shown.gate.resetInputGate(); other.gate.resetInputGate(); localStorage.clear(); vi.doUnmock('../mainWindow'); vi.useRealTimers();
});

const sendNote = async (opts: Partial<AutoInputOptions> = {}) => {
  const sent = other.auto('note', opts);
  await settle(50);
  news();
  await settle();
  news();
  expect((await sent).ok).toBe(true);
};

describe('in a tab that was once in a window of its own, no report ends the mark', () => {
  const guestIsHeld = async () => {
    const before = written;
    const guest = shown.guest();
    await settle();
    expect([await guest, written]).toEqual([{ ok: false, reason: 'typing' }, before]);
  };

  it.each([['had heard of the draft', true], ['had not heard of it', false]])(
    'one from before the move, that comes between Bring Back and the attach; the main window %s', async (_what, hears) => {
      shown.human('h', 'i', '\r');
      popOut();
      shown.human('d', 'r', 'a', 'f', 't');
      if (hears) news();
      handOver();
      shown.box.promptReported(T, { text: 'hi' });
      expect([shown.knows()[0], localStorage.getItem(KEYS[0])]).toEqual([true, null]);
      attach();
      expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
      await guestIsHeld();
    },
  );

  it('one that comes while it is there, for what was sent there', async () => {
    popOut();
    shown.human('h', 'i', '\r');
    news();
    report('hi');
    expect([shown.knows()[0], other.knows()[0], localStorage.getItem(KEYS[0])]).toEqual([true, true, null]);
    // What the host has sent does not hold the app's own input: only a guest waits for the button.
    expect(shown.box.knownTextOf(T)).toBeNull();
    shown.human('o', 'k');
    expect(shown.box.knownTextOf(T)).toBe('mixed');
    await guestIsHeld();
  });

  it('one that comes after Bring Back, for what was sent in the main window', async () => {
    popOut();
    bringBack();
    shown.human('h', 'i', '\r');
    report('hi');
    expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
    await guestIsHeld();
  });

  it('one that comes after the app was started again', async () => {
    popOut();
    bringBack();
    shown.gate.resetInputGate(); other.gate.resetInputGate();
    shown = await openWindow(true);
    shown.isShown = true;
    attach();
    shown.human('h', 'i', '\r');
    shown.box.promptReported(T, { text: 'hi' });
    expect(shown.knows()[0]).toBe(true);
  });

  it('nor does an Enter while the window does not know yet which agent runs there', () => {
    popOut();
    shown.human('d', 'r', 'a', 'f', 't');
    news();
    handOver();
    shown.box.feedInputBox(T, '\r');
    expect([shown.knows()[0], localStorage.getItem(KEYS[0])]).toEqual([true, null]);
  });

  it.each(['the window of its own', 'the main window'])('the button does, pressed in %s, before and after Bring Back', (where) => {
    popOut();
    const pressed = where === 'the main window' ? other : shown;
    for (const next of [bringBack, () => {}]) {
      shown.human('h', 'i');
      news();
      expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
      pressButton(pressed);
      expect([shown.knows(), other.knows()]).toEqual([[false, null], [false, null]]);
      next();
    }
  });

  it('but in a tab that never was, it does', () => {
    shown.human('h', 'i', '\r');
    expect(shown.knows()[0]).toBe(true);
    shown.box.promptReported(T, { text: 'hi' });
    expect([shown.knows(), shown.box.wasPoppedOut(T)]).toEqual([[false, null], false]);
  });

  it.each([['a new shell', true], ['closing the tab', false]])('%s ends that', (_what, isNewShell) => {
    popOut();
    bringBack();
    expect([shown.box.wasPoppedOut(T), localStorage.getItem(`octo-input-box-popped-out:${T}`)]).toEqual([true, '1']);
    shown.box.dropInputBox(T, isNewShell);
    expect([shown.box.wasPoppedOut(T), localStorage.getItem(`octo-input-box-popped-out:${T}`)]).toEqual([false, null]);
    shown.human('h', 'i', '\r');
    shown.box.promptReported(T, { text: 'hi' });
    expect(shown.knows()[0]).toBe(false);
  });

  it('a new shell in the window of its own empties the box, but the tab is still there', () => {
    popOut();
    shown.human('h', 'i');
    shown.box.dropInputBox(T, true);
    expect([shown.knows()[0], shown.box.wasPoppedOut(T)]).toEqual([false, true]);
  });

  it('also when nothing can be saved', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    popOut();
    set.mockRestore();
    expect([shown.box.wasPoppedOut(T), other.box.wasPoppedOut(T)]).toEqual([true, true]);
  });
});

describe('Ctrl+S in one window counts in the other one', () => {
  const guestIsHeld = async () => {
    const before = written;
    const guest = shown.guest();
    await settle();
    expect([await guest, written]).toEqual([{ ok: false, reason: 'typing' }, before]);
  };

  it('pressed in the window of its own before that has attached the terminal', async () => {
    shown.human('d', 'r');
    news(); shown.box.notePoppedOut(T); changedBy(shown); handOver();
    shown.human('\x13');
    attach();
    pressButton();
    bringBack();
    expect(shown.knows()[0]).toBe(false);
    shown.human('h', 'i', '\r');
    report('hi');
    await guestIsHeld();
  });

  it('the main window has not seen the key, and sets the mark with its own Enter after Bring Back', async () => {
    popOut();
    shown.human('\x13');
    news();
    bringBack();
    expect([shown.box.isStashUsed(T), other.box.isStashUsed(T)]).toEqual([true, true]);
    pressButton();
    const note = shown.auto('note');
    await settle();
    expect((await note).ok).toBe(true);
    changedBy(shown);
    report('note', true);
    expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
    await guestIsHeld();
  });

  it('and a new shell in one window ends it in both', () => {
    popOut();
    shown.human('\x13');
    news();
    bringBack();
    shown.box.dropInputBox(T, true);
    changedBy(shown);
    news();
    expect([shown.box.isStashUsed(T), other.box.isStashUsed(T)]).toEqual([false, false]);
  });
});

describe('input of a window that does not show the terminal', () => {
  beforeEach(popOut);

  it.each([['a letter', 'h', 'mixed'], ['an arrow', '\x1b[A', null]] as const)(
    'its report does not end the mark for what the host typed since: %s', async (_what, key, known) => {
      await sendNote();
      shown.human(key);
      report('note', true);
      news();
      expect([shown.knows(), other.knows()]).toEqual([[true, known], [true, known]]);
      bringBack();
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

  it('leaves the picture of the keys: the draft after it holds the next one until it is sent', async () => {
    await sendNote();
    report('note', true);
    shown.human('h', 'i');
    news();
    const next = other.auto('next', { waitForBox: true });
    await settle(60_000);
    expect(written).toBe('note\rhi');
    shown.human('\r');
    report('hi');
    expect([shown.knows(), other.knows()]).toEqual([[true, null], [true, null]]);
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
  popOut();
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
  popOut();
  shown.human('\x1b[A');
  report('hi');
  expect([shown.knows()[0], other.knows()[0]]).toEqual([true, true]);
  // Back again: the terminal is there, and not attached yet.
  other.isShown = true;
  other.box.promptReported(T, { text: 'hi' });
  expect([other.knows()[0], localStorage.getItem(KEYS[0])]).toEqual([true, null]);
});
