import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from '../protocolFixture.json';
import type { GuestIdentity } from './guestIdentity';
import type { TokenStore } from './token';
import type { ShareState } from './transport';
import {
  BUSY_RETRY_MS, CONNECT_TIMEOUT_MS, PAUSED_RETRY_MS, RETRY_MAX_MS, STABLE_MS, createWsTransport, retryDelay, shareSocketUrl,
} from './wsTransport';

class FakeSocket {
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readonly url: string;
  constructor(url: string) { this.url = url; }
  send(data: string) { this.sent.push(data); }
  close() { this.closed = true; }
  receive(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

const { hello, snapshot, out, size, status, history, perm, people, typing, result, chats, chat } = fixture.server;
/** Device attributes, cursor position, colours, window size, mode reports. */
const QUERIES = '\u001b[c\u001b[>c\u001b[6n\u001b]10;?\u0007\u001b]11;?\u0007\u001b[18t\u001b[?1$p';

const { token: TOKEN, guest: GUEST_KEY, name: NAME } = fixture.client.auth;
const COMMON_TOKEN = 'bbg_tok-of-t1';

function setup(saved: string | null = TOKEN, savedName: string | null = null) {
  const sockets: FakeSocket[] = [];
  const states: ShareState[] = [];
  const messages: string[] = [];
  let stored = saved;
  let name = savedName;
  const tokens: TokenStore = { load: () => stored, save: t => { stored = t; }, clear: () => { stored = null; } };
  const identity: GuestIdentity = { key: () => GUEST_KEY, name: () => name, setName: next => { name = next; } };
  const transport = createWsTransport({
    url: 'wss://x.example/share/7f3a/ws',
    tokens,
    identity,
    createSocket: url => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const close = transport.open({ onState: s => states.push(s), onMessage: m => messages.push(m.t) });
  const last = () => sockets[sockets.length - 1];
  const goLive = () => { last().onopen?.(); last().receive(hello); last().receive(snapshot); };
  /** What the current connection has sent, without the first message. */
  const sent = () => last().sent.slice(1).map(text => JSON.parse(text));
  return {
    transport, close, sockets, states, messages, last, goLive, sent,
    state: () => states[states.length - 1], stored: () => stored, storedName: () => name,
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('createWsTransport', () => {
  it('sends the token once and nothing else by itself, whatever arrives', () => {
    const { goLive, last, sockets, state, messages } = setup(TOKEN, NAME);
    expect(last().sent).toEqual([]);
    goLive();
    last().receive({ ...out, data: QUERIES });
    last().receive(size);
    for (const msg of [perm, people, typing, result, chats, chat]) last().receive(msg);
    last().receive({ t: 'ask', data: 'something new' });
    last().onmessage?.({ data: new ArrayBuffer(8) });
    vi.advanceTimersByTime(600_000);
    expect(sockets).toHaveLength(1);
    expect(last().sent).toHaveLength(1);
    expect(JSON.parse(last().sent[0])).toEqual(fixture.client.auth);
    expect(messages).toEqual(['hello', 'snapshot', 'out', 'size', 'perm', 'people', 'typing', 'result', 'chats', 'chat']);
    expect(state()).toEqual({ phase: 'live' });
  });

  it('always sends the key of the browser, and a name only when there is one', () => {
    const { last } = setup();
    last().onopen?.();
    expect(JSON.parse(last().sent[0])).toEqual({ t: 'auth', v: 2, token: TOKEN, guest: GUEST_KEY });
  });

  describe('the name for a token of several people', () => {
    it('is asked for before connecting, then kept', () => {
      const { transport, sockets, last, state, stored, storedName } = setup(COMMON_TOKEN);
      expect([state(), sockets.length]).toEqual([{ phase: 'name' }, 0]);
      transport.submitName(NAME);
      expect([state(), storedName(), stored()]).toEqual([{ phase: 'connecting' }, NAME, COMMON_TOKEN]);
      last().onopen?.();
      expect(JSON.parse(last().sent[0])).toEqual({ ...fixture.client.auth, token: COMMON_TOKEN });
    });

    it('is not asked for again when it is known', () => {
      const { sockets, state } = setup(COMMON_TOKEN, NAME);
      expect([state(), sockets.length]).toEqual([{ phase: 'connecting' }, 1]);
    });

    it('is asked for when the server wants one, and the token stays', () => {
      const { transport, sockets, last, goLive, state, stored, storedName } = setup(TOKEN, 'bad name');
      last().onopen?.();
      last().receive({ t: 'end', reason: 'name' });
      last().onclose?.();
      vi.advanceTimersByTime(600_000);
      expect([state(), sockets.length]).toEqual([{ phase: 'name', refused: 'bad name' }, 1]);
      expect([stored(), storedName()]).toEqual([TOKEN, null]);
      transport.submitName(NAME);
      expect(sockets).toHaveLength(2);
      goLive();
      expect(JSON.parse(last().sent[0])).toEqual(fixture.client.auth);
      expect(state()).toEqual({ phase: 'live' });
    });
  });

  describe('what the guest sends', () => {
    it('is what the server expects, with an id for the answer', () => {
      const { transport, goLive, sent } = setup();
      goLive();
      const { request, chat: message, typing: mark, nudge } = fixture.client;
      expect(transport.sendRequest(request.text)).toBe(request.id);
      expect(transport.sendChat(message.room as 'host', message.text)).toBe(message.id);
      transport.setTyping(true);
      expect(transport.nudge?.()).toBe(true);
      expect(sent()).toEqual([request, message, mark, nudge]);
    });

    it('is a reaction with an id of the same count, and none without a connection', () => {
      const { transport, goLive, sent, close } = setup();
      const { react } = fixture.client;
      const send = () => transport.react!(react.ref, react.emoji, react.on);
      expect(send()).toBeNull();
      goLive();
      for (let i = 1; i < 7; i++) transport.sendChat('all', 'x');
      expect(send()).toBe(react.id);
      expect(sent().at(-1)).toEqual(react);
      close();
      expect(send()).toBeNull();
    });

    it('waits for the greeting, and is refused without a connection', () => {
      const { transport, last, sent, close, goLive } = setup();
      const tryAll = () => {
        transport.setTyping(true);
        transport.setTyping(false);
        return [transport.sendRequest('x'), transport.sendChat('all', 'x')];
      };
      expect(tryAll()).toEqual([null, null]);
      last().onopen?.();
      expect(tryAll()).toEqual([null, null]);
      expect(sent()).toEqual([]);
      last().receive(hello);
      expect(tryAll()).toEqual(['c1', 'c2']);
      const old = last();
      old.onclose?.();
      expect(tryAll()).toEqual([null, null]);
      vi.advanceTimersByTime(1_000);
      goLive();
      expect(tryAll()).toEqual(['c3', 'c4']); // no id is used again
      expect(old.sent).toHaveLength(1 + 4);
      close();
      expect(tryAll()).toEqual([null, null]);
    });

    it('says that a request is written at the first key, then every 4 s, and when it stops', () => {
      const { transport, goLive, sent } = setup();
      goLive();
      const on = { t: 'typing', on: true };
      const off = { t: 'typing', on: false };
      transport.setTyping(false); // nothing to take back
      for (let ms = 0; ms < 9_000; ms += 500) {
        transport.setTyping(true);
        vi.advanceTimersByTime(500);
      }
      expect(sent()).toEqual([on, on, on]);
      vi.advanceTimersByTime(60_000); // no key, no message
      transport.setTyping(false);
      transport.setTyping(false);
      expect(sent()).toEqual([on, on, on, off]);
      transport.setTyping(true);
      transport.sendRequest('done');
      expect(sent().slice(4)).toEqual([on, off, { t: 'request', id: 'c1', text: 'done' }]);
    });

    it('starts over with the mark on a new connection', () => {
      const { transport, goLive, last, sent } = setup();
      goLive();
      transport.setTyping(true);
      last().onclose?.();
      vi.advanceTimersByTime(1_000);
      goLive();
      transport.setTyping(true);
      expect(sent()).toEqual([{ t: 'typing', on: true }]);
    });

    it('has no half characters, which are no valid JSON for the server', () => {
      const { transport, goLive, last, sent } = setup();
      goLive();
      transport.sendRequest('a\ud83d b 😀');
      transport.sendChat('all', '\ude00');
      expect(sent().map(msg => msg.text)).toEqual(['a\ufffd b 😀', '\ufffd']);
      expect(last().sent.join('')).not.toMatch(/\\ud/i);
    });
  });

  it('never puts the token in the address', () => {
    expect(setup().last().url).toBe('wss://x.example/share/7f3a/ws');
  });

  it('asks for a token when there is none, then connects and keeps it', () => {
    const { transport, sockets, state, stored, last } = setup(null);
    expect(state()).toEqual({ phase: 'token' });
    expect(sockets).toHaveLength(0);
    transport.submitToken('tok-of-t2');
    expect(state()).toEqual({ phase: 'connecting' });
    expect(stored()).toBe('tok-of-t2');
    last().onopen?.();
    expect(JSON.parse(last().sent[0]).token).toBe('tok-of-t2');
  });

  it('is live from the first screen, not before', () => {
    const { last, state, messages } = setup();
    last().onopen?.();
    last().receive(hello);
    last().receive(out);
    expect(state()).toEqual({ phase: 'connecting' });
    last().receive(snapshot);
    last().receive(out);
    expect(state()).toEqual({ phase: 'live' });
    expect(messages).toEqual(['hello', 'snapshot', 'out']);
  });

  it('reconnects after a lost connection, waits longer each time, and takes a fresh screen', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { goLive, last, sockets, state, messages } = setup();
    goLive();
    last().onclose?.();
    expect(state()).toEqual({ phase: 'reconnecting' });
    for (const wait of [1_000, 2_000, 4_000]) {
      const before = sockets.length;
      vi.advanceTimersByTime(wait - 1);
      expect(sockets).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(before + 1);
      if (wait !== 4_000) last().onclose?.();
    }
    goLive();
    expect(state()).toEqual({ phase: 'live' });
    expect(messages.filter(t => t === 'snapshot')).toHaveLength(2);
    expect(sockets.every(s => s.sent.length <= 1)).toBe(true);
  });

  it('starts from the short wait again only after a connection that lasted', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { goLive, last, sockets } = setup();
    last().onclose?.();
    vi.advanceTimersByTime(1_000);
    goLive();
    last().onclose?.(); // dropped at once: 2 s now
    vi.advanceTimersByTime(1_999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    goLive();
    vi.advanceTimersByTime(STABLE_MS);
    last().onclose?.();
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(4);
  });

  it('gives up on a connection that shows no screen', () => {
    const { last, sockets, state } = setup();
    const first = last();
    first.onopen?.();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    expect(first.closed).toBe(true);
    expect(state()).toEqual({ phase: 'reconnecting' });
    vi.advanceTimersByTime(RETRY_MAX_MS);
    expect(sockets.length).toBeGreaterThan(1);
  });

  it('says that the terminal is not running when the host answers without a screen, and keeps trying', () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { last, sockets, state, states, messages } = setup();
    last().onopen?.();
    last().receive(hello);
    expect(state()).toEqual({ phase: 'connecting' });
    last().receive(status);
    last().receive(history);
    expect(state()).toEqual({ phase: 'waiting' });
    expect(messages).toEqual(['hello', 'status', 'history']);
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    expect(state()).toEqual({ phase: 'waiting' });
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    expect(state()).toEqual({ phase: 'waiting' });
    // Only a greeting this time: the same message once the wait is over, and a longer pause.
    last().onopen?.();
    last().receive(hello);
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS + 1_999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    expect(states.map(s => s.phase)).not.toContain('reconnecting');
    // The terminal is back.
    last().receive(hello);
    last().receive(status);
    last().receive(snapshot);
    expect(state()).toEqual({ phase: 'live' });
    // Now a real loss.
    last().onclose?.();
    expect(state()).toEqual({ phase: 'reconnecting' });
  });

  it('is not disturbed by late events of a connection it has replaced', () => {
    const { transport, goLive, last, sockets, state, stored, messages } = setup();
    goLive();
    const old = last();
    transport.submitToken('tok-of-t2');
    const seen = messages.length;
    old.receive(out);
    old.receive({ t: 'end', reason: 'replaced' });
    old.receive({ t: 'end', reason: 'revoked' });
    old.onclose?.();
    expect(state()).toEqual({ phase: 'connecting' });
    expect(stored()).toBe('tok-of-t2');
    expect(messages).toHaveLength(seen);
    goLive();
    vi.advanceTimersByTime(600_000);
    expect(state()).toEqual({ phase: 'live' });
    expect(sockets).toHaveLength(2);
    expect(old.sent).toHaveLength(1);
  });

  it.each(['refused', 'revoked'] as const)('%s: forgets the token, asks for one, never retries', reason => {
    const { goLive, last, sockets, state, stored } = setup();
    goLive();
    last().receive({ t: 'end', reason });
    last().onclose?.();
    vi.advanceTimersByTime(600_000);
    expect(state()).toEqual({ phase: 'token', reason });
    expect(stored()).toBeNull();
    expect(sockets).toHaveLength(1);
  });

  it('closing: looks every 30 s whether the host shares again, and says the same until then', () => {
    const { goLive, last, sockets, state, states, stored } = setup();
    goLive();
    last().receive({ t: 'end', reason: 'closing' });
    last().onclose?.();
    const paused = { phase: 'ended', reason: 'closing' };
    const seen = states.length;
    // Still paused, then the app is gone altogether, then a connection that hangs.
    vi.advanceTimersByTime(PAUSED_RETRY_MS - 1);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    last().onopen?.();
    last().receive({ t: 'end', reason: 'closing' });
    vi.advanceTimersByTime(PAUSED_RETRY_MS);
    expect(sockets).toHaveLength(3);
    last().onclose?.();
    vi.advanceTimersByTime(PAUSED_RETRY_MS);
    expect(sockets).toHaveLength(4);
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS + PAUSED_RETRY_MS);
    expect(sockets).toHaveLength(5);
    expect(states.slice(seen - 1).every(s => JSON.stringify(s) === JSON.stringify(paused))).toBe(true);
    expect(stored()).toBe('tok-of-t1');
    // Shared again.
    goLive();
    expect(state()).toEqual({ phase: 'live' });
    last().onclose?.();
    expect(state()).toEqual({ phase: 'reconnecting' });
  });

  it('busy: tries again by itself after a minute, or when the user asks', () => {
    const { transport, last, sockets, state, stored } = setup();
    last().onopen?.();
    last().receive({ t: 'end', reason: 'busy' });
    last().onclose?.();
    expect(state()).toEqual({ phase: 'ended', reason: 'busy' });
    vi.advanceTimersByTime(BUSY_RETRY_MS - 1);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    expect(state()).toEqual({ phase: 'reconnecting' });
    last().receive({ t: 'end', reason: 'busy' });
    transport.reconnect();
    expect(sockets).toHaveLength(3);
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
    expect(sockets).toHaveLength(3); // the minute was called off
    expect(stored()).toBe('tok-of-t1');
  });

  it.each(['closing', 'busy'] as const)('%s: no more tries once the view is closed', reason => {
    const { close, last, sockets } = setup();
    last().receive({ t: 'end', reason });
    close();
    vi.advanceTimersByTime(600_000);
    expect(sockets).toHaveLength(1);
  });

  it.each(['ended', 'replaced', 'slow'] as const)('%s: stops until the user asks', reason => {
    const { transport, goLive, last, sockets, state, stored } = setup();
    goLive();
    last().receive({ t: 'end', reason });
    last().onclose?.();
    vi.advanceTimersByTime(600_000);
    expect(state()).toEqual({ phase: 'ended', reason });
    expect(sockets).toHaveLength(1);
    expect(stored()).toBe(reason === 'ended' ? null : 'tok-of-t1');
    transport.reconnect();
    expect(sockets).toHaveLength(reason === 'ended' ? 1 : 2);
  });

  it('closes with the view and stays closed', () => {
    const { close, goLive, last, sockets, states } = setup();
    goLive();
    const seen = states.length;
    close();
    expect(last().closed).toBe(true);
    last().onclose?.();
    vi.advanceTimersByTime(600_000);
    expect(sockets).toHaveLength(1);
    expect(states).toHaveLength(seen);
  });
});

describe('retryDelay', () => {
  it('grows, is capped, and keeps half of the wait random', () => {
    expect(retryDelay(0, () => 0)).toBe(500);
    expect(retryDelay(0, () => 1)).toBe(1_000);
    expect(retryDelay(3, () => 1)).toBe(8_000);
    expect(retryDelay(5_000, () => 1)).toBe(RETRY_MAX_MS);
    expect(retryDelay(5_000, () => 0)).toBe(RETRY_MAX_MS / 2);
  });
});

describe('shareSocketUrl', () => {
  it('stays on the host that served the page', () => {
    expect(shareSocketUrl({ protocol: 'https:', host: 'x.example' }, '7f3a')).toBe('wss://x.example/share/7f3a/ws');
    expect(shareSocketUrl({ protocol: 'http:', host: '127.0.0.1:19995' }, '7f3a')).toBe('ws://127.0.0.1:19995/share/7f3a/ws');
  });
});
