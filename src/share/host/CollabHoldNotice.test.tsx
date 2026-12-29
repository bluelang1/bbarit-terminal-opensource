// What the bar says when guests' requests or automatic input stand still, and the button that ends it.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranslation, LOCALE_LABELS, type Locale } from '../../i18n';
import { dropInputBox, inputBoxMayHoldText, leftoverOf, markInputBox, markLeftover, notePoppedOut, noteStashKey } from '../../terminal/inputBox';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from '../../terminal/inputGate';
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
const button = (text: string) => screen.getByText<HTMLButtonElement>(text);
const clear = () => act(async () => { fireEvent.click(button(s.holdClear)); await vi.advanceTimersByTimeAsync(10_000); });

beforeEach(() => {
  vi.useFakeTimers();
  written = '';
  setInputGateHost({ getWriter: () => (data) => { written += data; }, getAgentState: () => 'idle', getColumns: () => 100 });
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

  it('names the guest whose text is left, before anything else; after Clear the host still has to say that it is gone', async () => {
    await setup();
    act(() => { writeHumanInput('t1', 'x', () => {}); setCollabHold('t1', { kind: 'box' }); markLeftover('t1', '민수', 1, false); });
    const text = fill(s.holdLeftover, { name: '민수' });
    expect(screen.getByRole('alert').textContent).toBe(text);
    await act(async () => { fireEvent.click(button(s.holdClear)); });
    // Clear not again while the presses are written, but the other one is never off.
    expect([written, button(s.holdClear).disabled, button(s.holdBoxEmpty).disabled]).toEqual(['\x15', true, false]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(written).toMatch(/^\x15{8,}$/);
    expect([screen.getByRole('alert').textContent, button(s.holdClear).disabled]).toEqual([text, false]);
    act(() => { fireEvent.click(button(s.holdBoxEmpty)); });
    expect([leftoverOf('t1'), inputBoxMayHoldText('t1'), screen.queryByRole('alert')]).toEqual([undefined, false, null]);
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
});

it.each([
  ['was in a window of its own', 'poppedOut', () => notePoppedOut('t1')],
  ['has seen a Ctrl+S', 'stashUsed', () => noteStashKey('t1', '\x13')],
] as const)('says in a tab that %s that only the button ends it', async (_what, name, happens) => {
  const hint = (locale: Locale) => getTranslation(locale, `terminal.inputHold.${name}`);
  await setup();
  act(() => { markInputBox('t1'); setCollabHold('t1', { kind: 'box' }); });
  expect([screen.getByRole('alert').title, button(s.holdBoxEmpty).title]).toEqual([s.holdBox, '']);
  act(happens);
  expect([screen.getByRole('alert').title, button(s.holdBoxEmpty).title]).toEqual([`${s.holdBox}\n${hint('ko')}`, hint('ko')]);
  act(() => dropInputBox('t1'));
  const hints = (Object.keys(LOCALE_LABELS) as Locale[]).map(hint);
  expect([new Set(hints).size, hints.includes(`terminal.inputHold.${name}`)]).toEqual([8, false]);
});

it('sends to Bring Back, and shows no button, while input waits for a tab that is in another window', async () => {
  setInputGateHost({ getWriter: () => null });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', uncertain: true, needsReport: true, isClaudeTab: true, isNotSending: true }));
  await setup(false);
  void queueAutoInput('t1', 'note', { source: 'agent', waitForBox: true, fallbackWrite: (data) => { written += data; } });
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  const text = (locale: Locale) => getTranslation(locale, 'terminal.inputHold.otherWindow');
  expect([screen.getByRole('alert').textContent, screen.queryByRole('button'), written]).toEqual([fill(text('ko'), { count: 1 }), null, '']);
  const texts = (Object.keys(LOCALE_LABELS) as Locale[]).map(text);
  expect([new Set(texts).size, texts.every((t) => t.includes('{count}'))]).toEqual([8, true]);
});

describe('a tab that is not shared', () => {
  it('has the bar for text that is left after the share has ended', async () => {
    const { bar, scope } = await setup(false);
    expect(bar()).toBeNull();
    act(() => markLeftover('t1', '민수', 1));
    expect(bar()!.textContent).toContain('민수');
    expect(scope.className).toBe('has-share-bar');
    await clear();
    expect(bar()).not.toBeNull();
    act(() => { fireEvent.click(button(s.holdBoxEmpty)); });
    expect(bar()).toBeNull();
    expect(scope.className).toBe('');
  });

  it.each([false, true])('says how much automatic input waits behind the host’s text, and the button lets it go (shared: %s)', async (shared) => {
    setInputGateSubmitKeyResolver(() => ({ key: '\r', needsReport: true, isClaudeTab: true }));
    const { bar } = await setup(shared);
    const text = (key: 'waiting' | 'isEmpty', locale: Locale = 'ko') => getTranslation(locale, `terminal.inputHold.${key}`);
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    act(() => { writeHumanInput('t1', 'draft', () => {}); });
    // Nothing waits: no word about it.
    expect(screen.queryByRole('alert')).toBeNull();
    void queueAutoInput('t1', 'one', { source: 'agent', waitForBox: true });
    void queueAutoInput('t1', 'two', { source: 'scheduler' });
    await wait(60_000);
    expect(screen.getByRole('alert').textContent).toBe(fill(text('waiting'), { count: 2 }));
    expect([bar() !== null, written]).toEqual([true, '']);
    act(() => { fireEvent.click(button(text('isEmpty'))); });
    expect(screen.queryByRole('alert')).toBeNull();
    await wait(10_000);
    expect(written).toBe('one\rtwo\r');
    const texts = (Object.keys(LOCALE_LABELS) as Locale[]).map((locale) => text('waiting', locale));
    expect(new Set(texts).size).toBe(8);
    expect(texts.every((t) => t.includes('{count}'))).toBe(true);
  });
});
