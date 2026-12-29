// Text of a guest that was not sent, after the page or the app was started again while the terminal
// ran on: whoever writes there next must still be kept out. `restart` loads the modules anew.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WINDOW = vi.hoisted(() => ({ label: 'main' }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: async () => undefined }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => WINDOW }));

const T = 'term-1';
let written = '';
let state: 'idle' | 'blocked' = 'idle';
let box: typeof import('./inputBox');
let gate: typeof import('./inputGate');
let recovery: typeof import('./ptyRecovery');

const write = (data: string) => { written += data; };
const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);
async function restart() {
  // The page that went away still hears the events of the window here. It must not know anything any more.
  box?.resetInputBoxes();
  vi.resetModules();
  box = await import('./inputBox');
  gate = await import('./inputGate');
  recovery = await import('./ptyRecovery');
  written = '';
  gate.setInputGateHost({ getWriter: () => write, getAgentState: () => state, isBracketedPaste: () => false, isAgentRunning: () => true });
  gate.setInputGateSubmitKeyResolver(() => ({ key: '\r', isClaudeTab: true }));
}
const recovered = () => window.dispatchEvent(new CustomEvent('octo-pty-recovered', { detail: { terminalId: T } }));
const guest = (beforeSubmit: () => boolean | Promise<boolean> = () => false) =>
  gate.queueAutoInput(T, 'secret words', { source: 'collab', guestName: 'Bob', submitDelayMs: 200, maxWaitMs: 0, beforeSubmit });
/** What another automatic writer gets into the terminal. */
const note = async () => {
  const result = gate.queueAutoInput(T, 'note', { source: 'agent' });
  await settle(gate.MAX_WAIT_MS + 1_000);
  return result;
};
const TYPING = { ok: false, reason: 'typing' };

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  state = 'idle';
  WINDOW.label = 'main';
  await restart();
});
afterEach(() => { gate.resetInputGate(); localStorage.clear(); vi.useRealTimers(); });

describe('text of a guest that was left in the box', () => {
  it('keeps the next writer out after a restart, until the host has sent or cleared it', async () => {
    void guest();
    await settle(500);
    expect(written).toBe('secret words');
    await restart();
    recovered();
    expect(box.leftoverOf(T)).toMatchObject({ from: 'collab', name: 'Bob' });
    expect(await note()).toEqual(TYPING);
    expect(written).toBe('');
    gate.writeHumanInput(T, '\r', write);
    expect((await note()).ok).toBe(true);
    // And it does not come back.
    await restart();
    recovered();
    expect((await note()).ok).toBe(true);
  });

  it('is known as soon as the list of terminals that ran on is, before they are drawn', async () => {
    void guest();
    await settle(500);
    await restart();
    recovery.setPtyRecovery({ kind: 'holder', recovered: [{ handle: 1, id: T, exited: false, dropped_bytes: 0 }] });
    expect(await note()).toEqual(TYPING);
  });

  it('is known when the app went away before the gate could mark it', async () => {
    void guest(() => new Promise(() => {}));
    await settle(300);
    expect(written).toBe('secret words');
    await restart();
    recovered();
    expect(await note()).toEqual(TYPING);
  });

  it('is known when the app went away while the Enter was owed', async () => {
    void guest(() => true);
    await settle(100);
    state = 'blocked';
    await settle(500);
    expect(gate.pendingUnsentText(T)).toBe('secret words');
    await restart();
    state = 'idle';
    recovered();
    expect(await note()).toEqual(TYPING);
  });

  it.each([['at once', 'idle'], ['after a dialog', 'blocked']] as const)('is not there after a restart when it was sent %s', async (_when, during) => {
    void guest(() => true);
    await settle(100);
    state = during;
    await settle(500);
    state = 'idle';
    await settle();
    expect(written).toBe('secret words\r');
    await restart();
    recovered();
    expect(box.leftoverOf(T)).toBeUndefined();
  });

  it('is saved as a fact, without a word of the text', async () => {
    void guest();
    await settle(500);
    const saved = JSON.stringify({ ...localStorage });
    expect(saved).toContain(T);
    expect(saved).not.toContain('secret');
  });

  it.each([[true, true], [false, false], [undefined, true]])(
    'remembers whether the guest chose the name (%s), and takes it for chosen when nobody said', async (guestCommon, common) => {
      void gate.queueAutoInput(T, 'secret words', {
        source: 'collab', guestName: 'Bob', guestCommon, submitDelayMs: 200, maxWaitMs: 0, beforeSubmit: () => false,
      });
      await settle(500);
      expect(box.leftoverOf(T)).toMatchObject({ name: 'Bob', common });
      await restart();
      recovered();
      expect(box.leftoverOf(T)).toMatchObject({ name: 'Bob', common });
    },
  );

  it('takes a name saved by an older version for one that the guest chose', async () => {
    void guest();
    await settle(500);
    const [key] = Object.keys(localStorage);
    localStorage.setItem(key, JSON.stringify({ from: 'collab', name: 'Bob', at: 1 }));
    await restart();
    recovered();
    expect(box.leftoverOf(T)).toEqual({ from: 'collab', name: 'Bob', common: true, at: 1 });
  });

  it('is forgotten with the terminal, and a damaged record still counts', async () => {
    void guest();
    await settle(500);
    const [key] = Object.keys(localStorage);
    gate.disposeInputGate(T);
    expect(Object.keys(localStorage)).toEqual([]);
    localStorage.setItem(key, '{"name":');
    await restart();
    recovered();
    expect(box.leftoverOf(T)).toMatchObject({ from: 'collab', name: '' });
  });
});

describe('text of the host that the line of a shared tab has typed, and that got no Enter', () => {
  it.each<[string, () => void]>([
    ['the host says that the box is empty', () => box.confirmInputBoxEmpty(T)],
    ['the terminal gets a new shell', () => box.dropInputBox(T, true)],
  ])('is still known as that after a restart, whatever the host types behind it, until %s', async (_, end) => {
    void gate.queueAutoInput(T, 'mine', { source: 'collab', origin: 'own', submitDelayMs: 200, maxWaitMs: 0, beforeSubmit: () => false });
    await settle(500);
    expect([written, box.holdsAppText(T)]).toEqual(['mine', true]);
    for (const keys of ['', 'x', '\x1b[A']) {
      await restart();
      recovered();
      if (keys) gate.writeHumanInput(T, keys, write);
      expect([box.holdsAppText(T), box.leftoverOf(T)]).toEqual([true, undefined]);
    }
    end();
    expect(box.holdsAppText(T)).toBe(false);
    await restart();
    recovered();
    box.markInputBox(T);
    expect(box.holdsAppText(T)).toBe(false);
  });
});

describe('a new shell under the id of a terminal that is gone', () => {
  it('starts with an empty box, now and when it is attached again', async () => {
    void guest();
    await settle(500);
    box.setGuestsMayType([T]);
    await restart();
    box.setGuestsMayType([]);
    expect(await recovery.createShellUnlessAlive(T, async () => {})).toBe('created');
    recovered();
    expect(box.leftoverOf(T)).toBeUndefined();
    expect(Object.keys(localStorage)).toEqual([`octo-input-box-empty:${T}`]);
    expect((await note()).ok).toBe(true);
  });

  it('ends a mark that is shown, and what the host may have typed', async () => {
    void guest();
    await settle(500);
    box.markInputBox(T);
    const told = vi.fn();
    box.subscribeInputBox(told);
    await recovery.createShellUnlessAlive(T, async () => {});
    expect([box.leftoverOf(T), box.inputBoxMayHoldText(T)]).toEqual([undefined, false]);
    expect(told).toHaveBeenCalled();
  });

  it('changes nothing when the old one still runs, or when no shell came', async () => {
    void guest();
    await settle(500);
    await restart();
    expect(await recovery.createShellUnlessAlive(T, async () => { throw new Error('PTY alive in holder'); })).toBe('alive');
    await expect(recovery.createShellUnlessAlive(T, async () => { throw new Error('no such folder'); })).rejects.toThrow('no such folder');
    recovered();
    expect(box.leftoverOf(T)).toMatchObject({ name: 'Bob' });
    expect(await note()).toEqual(TYPING);
  });
});

describe('the mark for text of the host after a restart', () => {
  const human = (...keys: string[]) => keys.forEach((key) => gate.writeHumanInput(T, key, write));
  const restarted = async () => { await restart(); recovered(); return box.inputBoxMayHoldText(T); };
  const created = () => recovery.createShellUnlessAlive(T, async () => {});

  it('is not set when the box was empty before, also after a second restart', async () => {
    await created();
    expect(await restarted()).toBe(false);
    expect(await restarted()).toBe(false);
    human('draft');
    box.confirmInputBoxEmpty(T);
    expect(await restarted()).toBe(false);
    expect((await note()).ok).toBe(true);
    expect(await restarted()).toBe(false);
  });

  it('is not set for a guest either then, though guests could type', async () => {
    await created();
    box.setGuestsMayType([T]);
    expect(await restarted()).toBe(false);
    expect(box.leftoverOf(T)).toBeUndefined();
  });

  it.each([
    ['nothing is known about it', async () => {}],
    ['the host had written something', async () => { await created(); human('d'); }],
    ['text of the app was on its way', async () => {
      await created();
      void gate.queueAutoInput(T, 'note', { source: 'agent' });
      await settle(100);
      expect(written).toBe('note');
    }],
    ['the host wrote after another window had emptied it', async () => {
      await created();
      human('d');
      localStorage.setItem(`octo-input-box-empty:${T}`, '1');
      human('e');
    }],
    ['the terminal was closed since', async () => { await created(); gate.disposeInputGate(T); }],
  ])('is set when %s', async (_when, act) => {
    await act();
    expect(await restarted()).toBe(true);
  });

  describe('when the host says that the box is empty while the app writes there', () => {
    const EMPTY = `octo-input-box-empty:${T}`;
    /** The button here, and in the window that shows the tab. */
    const BUTTONS: [string, () => void][] = [
      ['this window', () => box.confirmInputBoxEmpty(T)],
      ['another window', () => {
        [`octo-guest-text-left:${T}`, `octo-input-box-text:${T}`].forEach((key) => localStorage.removeItem(key));
        localStorage.setItem(EMPTY, '1');
        window.dispatchEvent(new StorageEvent('storage', { key: EMPTY, newValue: '1' }));
      }],
    ];
    const own = async () => { await created(); void gate.queueAutoInput(T, 'note', { source: 'agent', origin: 'own' }); await settle(100); };

    describe.each(BUTTONS)('in %s', (_where, press) => {
      it('is set: the text of the app is there', async () => {
        await own();
        press();
        expect(written).toBe('note');
        expect(await restarted()).toBe(true);
      });

      it('is set while the Enter of that text is owed, and not any more when it was pressed', async () => {
        await own();
        state = 'blocked';
        await settle();
        press();
        expect([written, localStorage.getItem(EMPTY)]).toEqual(['note', null]);
        state = 'idle';
        await settle();
        expect([written, localStorage.getItem(EMPTY)]).toEqual(['note\r', '1']);
        // The next word of the host counts again.
        human('d');
        press();
        expect(await restarted()).toBe(false);
      });

      it('is not set when that text was sent', async () => {
        await own();
        press();
        await settle();
        expect(written).toBe('note\r');
        expect(await restarted()).toBe(false);
      });

      it('still counts the text of a guest as one', async () => {
        await created();
        void guest(() => true);
        await settle(100);
        press();
        expect(written).toBe('secret words');
        expect(await restarted()).toBe(true);
        expect(box.leftoverOf(T)?.name).toBe('Bob');
      });
    });
  });
});

describe('the mark in two windows', () => {
  const KEY = `octo-guest-text-left:${T}`;
  /** What this window hears after another one has changed the storage. */
  const elsewhere = (key: string | null, newValue: string | null) => {
    if (key === null) localStorage.clear(); else if (newValue === null) localStorage.removeItem(key); else localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
  };
  const LEFT = JSON.stringify({ from: 'collab', name: 'Eve', common: false, at: 7 });

  it('ends here when the host has cleared the box in the other one', async () => {
    void guest();
    await settle(500);
    const told = vi.fn();
    box.subscribeInputBox(told);
    elsewhere('octo-guest-text-left:other', null);
    elsewhere('something-else', null);
    expect([box.leftoverOf(T)?.name, told.mock.calls.length]).toEqual(['Bob', 0]);
    elsewhere(KEY, null);
    expect([box.leftoverOf(T), told.mock.calls.length]).toEqual([undefined, 1]);
    expect((await note()).ok).toBe(true);
  });

  it('comes here when the other one has set it, and stays saved once', async () => {
    elsewhere(KEY, LEFT);
    expect(box.leftoverOf(T)).toEqual({ from: 'collab', name: 'Eve', common: false, at: 7 });
    expect(localStorage.getItem(KEY)).toBe(LEFT);
    expect(await note()).toEqual(TYPING);
  });

  it('stays when it was set again here before the news came, or when all of the storage was emptied', async () => {
    void guest();
    await settle(500);
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: null }));
    expect(box.leftoverOf(T)?.name).toBe('Bob');
    elsewhere(null, null);
    expect(box.leftoverOf(T)?.name).toBe('Bob');
  });

  it('does not come from late news about a mark that is gone', () => {
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: LEFT }));
    expect(box.leftoverOf(T)).toBeUndefined();
  });

  describe('for text of the host, while the tab is in a window of its own', () => {
    const EMPTY = `octo-input-box-empty:${T}`;
    const TEXT = `octo-input-box-text:${T}`;
    const human = (...keys: string[]) => keys.forEach((key) => gate.writeHumanInput(T, key, write));
    const here = () => [box.inputBoxMayHoldText(T), box.knownTextOf(T)];
    const own = async () => {
      const result = gate.queueAutoInput(T, 'note', { source: 'agent', origin: 'own' });
      await settle(gate.MAX_WAIT_MS + 1_000);
      return result;
    };
    beforeEach(() => {
      gate.setInputGateSubmitKeyResolver(() => ({ key: '\r', needsReport: true, isClaudeTab: true }));
      box.confirmInputBoxEmpty(T);
    });

    it('ends here when the box was emptied there', async () => {
      human('abc');
      expect(await own()).toEqual(TYPING);
      localStorage.removeItem(TEXT);
      elsewhere(EMPTY, '1');
      expect([...here(), localStorage.getItem(EMPTY), localStorage.getItem(TEXT)]).toEqual([false, null, '1', null]);
      expect((await own()).ok).toBe(true);
      // What is typed here now is known again.
      human('abc');
      expect(here()).toEqual([true, 'mixed']);
    });

    it('comes here with a draft that is typed there, and lets go when that was sent or edited there', async () => {
      elsewhere(EMPTY, null);
      expect(here()).toEqual([true, null]);
      elsewhere(TEXT, '1');
      expect(here()).toEqual([true, 'mixed']);
      expect(await own()).toEqual(TYPING);
      elsewhere(TEXT, null);
      expect(here()).toEqual([true, null]);
      expect((await own()).ok).toBe(true);
      elsewhere(EMPTY, '1');
      expect(here()).toEqual([false, null]);
    });

    it('is told to the other window: a draft, its Enter, a click into it, the button', () => {
      const told = () => [localStorage.getItem(EMPTY), localStorage.getItem(TEXT)];
      expect(told()).toEqual(['1', null]);
      human('a');
      expect(told()).toEqual([null, '1']);
      human('\r');
      expect(told()).toEqual([null, null]);
      human('b');
      expect(told()).toEqual([null, '1']);
      gate.noteMouse(T, '\x1b[<0;5;5M');
      expect(told()).toEqual([null, null]);
      box.confirmInputBoxEmpty(T);
      expect(told()).toEqual(['1', null]);
    });

    it('is decided by what is saved now, not by late news', () => {
      human('abc');
      window.dispatchEvent(new StorageEvent('storage', { key: EMPTY, newValue: '1' }));
      window.dispatchEvent(new StorageEvent('storage', { key: TEXT, newValue: null }));
      expect(here()).toEqual([true, 'mixed']);
      box.confirmInputBoxEmpty(T);
      window.dispatchEvent(new StorageEvent('storage', { key: EMPTY, newValue: null }));
      window.dispatchEvent(new StorageEvent('storage', { key: TEXT, newValue: '1' }));
      expect(here()).toEqual([false, null]);
    });

    it('is not called empty by input of the app that goes out here while a draft is begun there', async () => {
      const sent = gate.queueAutoInput(T, 'note', { source: 'agent', origin: 'own' });
      await settle(100);
      expect(written).toBe('note');
      // The news of it has not come yet.
      localStorage.setItem(TEXT, '1');
      await settle();
      expect((await sent).ok).toBe(true);
      expect(localStorage.getItem(EMPTY)).toBeNull();
    });

    it('ends when the tab comes back with an empty box, and holds on to a draft that is still there', async () => {
      const back = () => window.dispatchEvent(new CustomEvent('octo-pty-replayed', { detail: { terminalId: T } }));
      human('abc');
      localStorage.removeItem(TEXT);
      localStorage.setItem(EMPTY, '1');
      back();
      expect(here()).toEqual([false, null]);
      human('abc');
      back();
      expect([...here(), localStorage.getItem(TEXT)]).toEqual([true, 'mixed', '1']);
      // Also after a restart, until the host sends it or changes it.
      await restart();
      gate.setInputGateSubmitKeyResolver(() => ({ key: '\r', needsReport: true, isClaudeTab: true }));
      recovered();
      expect(await own()).toEqual(TYPING);
      human('\r');
      expect((await own()).ok).toBe(true);
    });
  });

  it('is not listened for any more after the end', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const stop = box.followOtherWindows();
    const listener = add.mock.calls.find(([type]) => type === 'storage')?.[1];
    const remove = vi.spyOn(window, 'removeEventListener');
    stop();
    expect(remove).toHaveBeenCalledWith('storage', listener);
    add.mockRestore();
    remove.mockRestore();
  });
});

describe('a terminal in which guests could type when the app went away', () => {
  it('counts as one with text of a guest in it, once', async () => {
    box.setGuestsMayType([T, 'other']);
    await restart();
    // The news about the shares may come before the terminal is attached.
    box.setGuestsMayType([]);
    recovered();
    expect(box.leftoverOf(T)).toMatchObject({ from: 'collab', name: '' });
    expect(await note()).toEqual(TYPING);
    // Nobody knows what these did.
    gate.writeHumanInput(T, '\x15\x03', write);
    expect(box.leftoverOf(T)).toBeDefined();
    gate.writeHumanInput(T, '\r', write);
    recovered();
    expect(box.leftoverOf(T)).toBeUndefined();
    expect((await note()).ok).toBe(true);
    await restart();
    recovered();
    expect(box.leftoverOf(T)).toBeUndefined();
  });

  it('does not when requests were switched off before, nor when they are on only since then', async () => {
    box.setGuestsMayType([T]);
    box.setGuestsMayType([]);
    await restart();
    box.setGuestsMayType([T]);
    recovered();
    expect(box.leftoverOf(T)).toBeUndefined();
  });

  it('does not in another window, while the one that types is still there', async () => {
    box.setGuestsMayType([T]);
    WINDOW.label = 'term-popout';
    await restart();
    recovered();
    expect(box.leftoverOf(T)).toBeUndefined();
  });

  it('does not when the host has emptied the box since', async () => {
    box.setGuestsMayType([T]);
    await restart();
    gate.writeHumanInput(T, 'x\r', write);
    recovered();
    expect(box.leftoverOf(T)).toBeUndefined();
  });
});
