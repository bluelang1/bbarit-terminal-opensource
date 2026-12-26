// What the bar says when the line of guests' requests stands still, and the button that ends it.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inputBoxMayHoldText, leftoverOf, markInputBox, markLeftover } from '../../terminal/inputBox';
import { resetInputGate, setInputGateHost, writeHumanInput } from '../../terminal/inputGate';
import { CollabBar } from './CollabBar';
import { setCollabHold } from './collabHold';
import { createFakeShareApi, fakeShare } from './fakeShareApi';
import { createShareStore } from './shareStore';
import { fill, SHARE_STRINGS } from './strings';

const s = SHARE_STRINGS.ko;
let written = '';

async function setup(shared = true) {
  const store = createShareStore(createFakeShareApi({ shares: shared ? [fakeShare()] : [] }));
  const rendered = render(
    <div>
      <div data-terminal-scope="t1" />
      <CollabBar terminalId="t1" tabName="My tab" cliType="claude" language="ko" onManage={vi.fn()} store={store} />
    </div>,
  );
  await act(async () => {});
  return { bar: () => rendered.container.querySelector<HTMLElement>('.share-bar'), scope: rendered.container.querySelector('[data-terminal-scope]')! };
}

beforeEach(() => {
  vi.useFakeTimers();
  written = '';
  setInputGateHost({ getWriter: () => (data) => { written += data; }, getAgentState: () => 'idle' });
});
afterEach(() => { cleanup(); setCollabHold('t1', null); resetInputGate(); vi.useRealTimers(); });

describe('the bar of a tab whose line stands still', () => {
  it('says nothing about it otherwise', async () => {
    await setup();
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => { markLeftover('t2', '민수', 1); setCollabHold('t2', { kind: 'box' }); });
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => setCollabHold('t2', null));
  });

  it('names the guest whose text is left, before anything else, and clears it', async () => {
    await setup();
    act(() => { markInputBox('t1'); setCollabHold('t1', { kind: 'box' }); markLeftover('t1', '민수', 1, false); });
    expect(screen.getByRole('alert').textContent).toBe(fill(s.holdLeftover, { name: '민수' }));
    await act(async () => { fireEvent.click(screen.getByText(s.holdClear)); });
    // Not again while the presses are written.
    expect([written, screen.getByText<HTMLButtonElement>(s.holdClear).disabled]).toEqual(['\x15', true]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(written).toMatch(/^\x15{100,}$/);
    expect(leftoverOf('t1')).toBeUndefined();
    expect(screen.getByRole('alert').textContent).toBe(s.holdBox);
  });

  it('marks a name that the guest chose, and not the word for a guest without a name', async () => {
    await setup();
    act(() => markLeftover('t1', '희성', 1, true));
    expect(screen.getByRole('alert').textContent).toBe(fill(s.holdLeftover, { name: `희성 (${s.chosenName})` }));
    act(() => markLeftover('t1', '', 1));
    expect(screen.getByRole('alert').textContent).toBe(fill(s.holdLeftover, { name: s.guestFallback }));
  });

  it('asks whether the box is empty', async () => {
    await setup();
    act(() => { markInputBox('t1'); setCollabHold('t1', { kind: 'box' }); });
    expect(screen.getByRole('alert').textContent).toBe(s.holdBox);
    act(() => { fireEvent.click(screen.getByText(s.holdBoxEmpty)); });
    expect([inputBoxMayHoldText('t1'), written]).toEqual([false, '']);
    // At once, not when the line looks again.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that the agent did not react, and goes on', async () => {
    await setup();
    const goOn = vi.fn();
    act(() => setCollabHold('t1', { kind: 'noReaction', goOn }));
    expect(screen.getByRole('alert').textContent).toBe(s.holdNoReaction);
    fireEvent.click(screen.getByText(s.holdGoOn));
    expect(goOn).toHaveBeenCalledTimes(1);
  });

  it('says that no key sends in this Claude Code, until the host has seen it', async () => {
    await setup();
    act(() => setCollabHold('t1', { kind: 'noSubmitKey' }));
    expect(screen.getByRole('alert').textContent).toContain('keybindings.json');
    act(() => { fireEvent.click(screen.getByText(s.holdSeen)); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is there for text that is left after the share has ended', async () => {
    const { bar, scope } = await setup(false);
    expect(bar()).toBeNull();
    act(() => markLeftover('t1', '민수', 1));
    expect(bar()!.textContent).toContain('민수');
    expect(scope.className).toBe('has-share-bar');
    await act(async () => { fireEvent.click(screen.getByText(s.holdClear)); await vi.advanceTimersByTimeAsync(10_000); });
    expect(bar()).toBeNull();
    expect(scope.className).toBe('');
  });
});

describe('text of a guest that Clear could not take away for sure', () => {
  it('can be said to be gone, and only then', async () => {
    await setup();
    act(() => { markLeftover('t1', '민수', 1, false); writeHumanInput('t1', '\x1b[D', () => {}); });
    expect(screen.queryByText(s.holdBoxEmpty)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText(s.holdClear)); await vi.advanceTimersByTimeAsync(10_000); });
    expect(leftoverOf('t1')).toBeDefined();
    act(() => { fireEvent.click(screen.getByText(s.holdBoxEmpty)); });
    expect([leftoverOf('t1'), inputBoxMayHoldText('t1'), screen.queryByRole('alert')]).toEqual([undefined, false, null]);
    // Not offered for the next one before Clear was tried.
    act(() => markLeftover('t1', '지영', 2, false));
    expect(screen.queryByText(s.holdBoxEmpty)).toBeNull();
  });
});
