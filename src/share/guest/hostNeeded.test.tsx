// The banner while the agent waits for the host, and the button that calls the host.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMsg } from '../protocol';
import fixture from '../protocolFixture.json';
import { GuestShareView } from './GuestShareView';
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
  state({ phase: 'live' });
  message(hello);
  message({ ...perm, ...more });
  return {
    nudge, message, state,
    agent: (name: string) => message({ t: 'status', status: { state: name } }),
    answer: (ok: boolean, wait: number) => message({ t: 'nudge', ok, wait }),
    seconds: (n: number) => act(() => { vi.advanceTimersByTime(n * 1_000); }),
    text: () => container.querySelector('.share-needed [role="status"]')!.textContent,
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
    expect(page.text()).toBe(ko.hostNeeded);
    expect(button()).toBeTruthy();
    page.agent('working');
    expect([page.text(), button()]).toEqual(['', null]);
  });

  it.each([['an older server', { nudge: undefined }], ['the switch off, or a guest whose input is blocked', { nudge: false }]])('explains without a button: %s', (_name, more) => {
    const page = setup(more);
    page.agent('blocked');
    expect([page.text(), button()]).toEqual([ko.hostNeeded, null]);
  });

  it('calls once, counts down, and may call again then', () => {
    const page = setup();
    page.agent('blocked');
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
    page.agent('blocked');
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
    page.agent('blocked');
    fireEvent.click(button()!);
    page.answer(true, 30);
    page.agent('working');
    page.seconds(10);
    page.agent('blocked');
    expect(page.note()).toBe(ko.callWait(20));
    page.seconds(20);
    fireEvent.click(button()!);
    page.state({ phase: 'reconnecting' });
    expect(page.text()).toBe('');
    page.state({ phase: 'live' });
    page.message(hello);
    page.agent('blocked');
    expect(button()).toBeNull(); // until the server says again what is allowed
    page.message(perm);
    expect(isOff()).toBe(false);
  });
});
