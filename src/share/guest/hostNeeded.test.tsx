// The banner while the agent waits for the host, and the button that calls the host.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMsg } from '../protocol';
import fixture from '../protocolFixture.json';
import { GuestShareView } from './GuestShareView';
import { roomAboveFor } from './layout';
import { GUEST_STRINGS } from './strings';
import { WEB_GUEST_THEME } from './theme';
import type { ShareListener, ShareTransport } from './transport';

const ko = GUEST_STRINGS.ko;
const { hello, perm, status } = fixture.server;

beforeEach(() => {
  vi.useFakeTimers();
  // jsdom has neither; xterm needs both to open.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true, writable: true,
    value: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, writable: true, value: () => null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); });

function setup(more: object = {}, size = { width: 1440, height: 900 }) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(size.width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(size.height);
  let listener!: ShareListener;
  const nudge = vi.fn(() => true);
  const transport: ShareTransport = {
    open: (next) => { listener = next; return () => {}; },
    submitToken() {}, submitName() {}, reconnect() {}, setTyping() {}, sendRequest: () => null, sendChat: () => null, nudge,
  };
  const { container } = render(<GuestShareView transport={transport} strings={ko} theme={WEB_GUEST_THEME} />);
  const message = (msg: unknown) => act(() => listener.onMessage(msg as Exclude<ServerMsg, { t: 'end' }>));
  const state = (next: Parameters<ShareListener['onState']>[0]) => act(() => listener.onState(next));
  const seconds = (n: number) => act(() => { vi.advanceTimersByTime(n * 1_000); });
  const agent = (name: string) => message({ t: 'status', status: { state: name } });
  state({ phase: 'live' });
  message(hello);
  message({ ...perm, ...more });
  return {
    nudge, message, state, seconds, agent,
    /** A dialog that stays: takes the 1.5 seconds until the page says so. */
    asks: () => { agent('blocked'); seconds(1.5); },
    answer: (ok: boolean, wait: number) => message({ t: 'nudge', ok, wait }),
    text: () => container.querySelector('.share-needed [role="status"]')!.textContent,
    takesRoom: () => container.querySelector('.share-needed')!.hasAttribute('data-shown'),
    note: () => container.querySelector('.share-needed-note')?.textContent,
    spoken: () => container.querySelector('.share-spoken')!.textContent,
  };
}
const button = () => screen.queryByRole('button', { name: ko.callHost });
const isOff = () => button()!.getAttribute('aria-disabled') === 'true';

describe('while the agent waits for the host', () => {
  it.each([['wide', 1440, 900], ['tall', 390, 844], ['short', 844, 390]])('says so to everybody, also who only watches: %s', (_name, width, height) => {
    const page = setup({ request: false }, { width, height });
    expect([page.text(), button()]).toEqual(['', null]);
    page.message(status);
    page.seconds(1.5);
    expect(page.text()).toBe(ko.hostNeeded);
    expect(button()).toBeTruthy();
    page.agent('working');
    expect([page.text(), button(), page.takesRoom()]).toEqual(['', null, false]);
  });

  it('says nothing about a dialog that the app of the host approves by itself', () => {
    const page = setup();
    const nothing = () => expect([page.text(), button(), page.takesRoom()]).toEqual(['', null, false]);
    for (let i = 0; i < 3; i += 1) {
      page.agent('blocked');
      nothing();
      page.seconds(1.4);
      nothing();
      page.agent('working');
      page.seconds(0.2);
      nothing();
    }
    page.agent('blocked');
    page.seconds(1.4);
    nothing();
    page.seconds(0.1);
    expect([page.text(), page.takesRoom()]).toEqual([ko.hostNeeded, true]);
  });

  it('leaves room to scroll the rows clear only where it floats over them', () => {
    expect((['wide', 'tall', 'short'] as const).map(layout => [roomAboveFor(layout, false), roomAboveFor(layout, true)]))
      .toEqual([[0, 0], [0, 0], [44, 108]]);
  });

  it.each([['an older server', { nudge: undefined }], ['the switch off, or a guest whose input is blocked', { nudge: false }]])('explains without a button: %s', (_name, more) => {
    const page = setup(more);
    page.asks();
    expect([page.text(), button()]).toEqual([ko.hostNeeded, null]);
  });

  it('calls once, counts down, and may call again then', () => {
    const page = setup();
    page.asks();
    button()!.focus();
    fireEvent.click(button()!);
    fireEvent.click(button()!);
    expect(page.nudge).toHaveBeenCalledTimes(1);
    expect([isOff(), page.note()]).toEqual([true, undefined]);
    page.answer(true, 30);
    expect(page.note()).toBe(ko.called(30));
    expect(page.spoken()).toBe(ko.called(30));
    page.seconds(12);
    expect(page.note()).toBe(ko.called(18));
    expect(page.spoken()).toBe(ko.called(30)); // not every second
    expect(document.activeElement).toBe(button());
    fireEvent.click(button()!);
    expect(page.nudge).toHaveBeenCalledTimes(1);
    page.seconds(18);
    expect([isOff(), page.note()]).toEqual([false, undefined]);
    fireEvent.click(button()!);
    expect(page.nudge).toHaveBeenCalledTimes(2);
  });

  it('says how long when others have called too often, and does not claim that it called', () => {
    const page = setup();
    page.asks();
    fireEvent.click(button()!);
    page.answer(false, 57);
    expect(page.note()).toBe(ko.callWait(57));
    page.seconds(57);
    fireEvent.click(button()!);
    page.answer(false, 0);
    expect([isOff(), page.note()]).toEqual([false, undefined]);
  });

  it('does not say "called" about the next question, and forgets a press that got no answer', () => {
    const page = setup();
    page.asks();
    fireEvent.click(button()!);
    page.answer(true, 30);
    page.agent('working');
    page.seconds(10);
    page.asks();
    expect(page.note()).toBe(ko.callWait(19));
    page.seconds(19);
    fireEvent.click(button()!);
    page.state({ phase: 'reconnecting' });
    expect(page.text()).toBe('');
    page.state({ phase: 'live' });
    page.message(hello);
    page.asks();
    expect(button()).toBeNull(); // until the server says again what is allowed
    page.message(perm);
    expect(isOff()).toBe(false);
  });

  it.each([['before', true], ['after', false]])('nor when the answer to the press comes late: %s the next question', (_name, before) => {
    const page = setup();
    page.asks();
    fireEvent.click(button()!);
    page.agent('working');
    if (before) {
      page.answer(true, 30);
      expect(page.spoken()).toBe('');
      page.asks();
    } else {
      page.asks();
      page.answer(true, 30);
    }
    expect(page.note()).toBe(ko.callWait(before ? 29 : 30));
  });
});
