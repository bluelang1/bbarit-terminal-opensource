// Guest connection over a WebSocket. It sends one message per connection, the token, and never
// anything else: the server closes a guest that sends more.

import { PROTOCOL_VERSION, parseServerMsg, type ClientMsg, type EndReason } from '../protocol';
import type { TokenStore } from './token';
import type { ShareListener, ShareState, ShareTransport } from './transport';

export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 30_000;
/** No screen this long after connecting: the connection hangs, try another one. */
export const CONNECT_TIMEOUT_MS = 20_000;
/** A connection that lasted this long was a good one: the next retry starts from the short wait. */
export const STABLE_MS = 10_000;

/** `attempt` counts from 0. Half of the wait is random so guests do not all return at once. */
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 10));
  return Math.round(wait / 2 + (wait / 2) * random());
}

export function shareSocketUrl(location: Pick<Location, 'protocol' | 'host'>, shareId: string): string {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/share/${shareId}/ws`;
}

export interface WsTransportOptions {
  url: string;
  tokens: TokenStore;
  createSocket?: (url: string) => WebSocket;
}

export function createWsTransport({ url, tokens, createSocket = u => new WebSocket(u) }: WsTransportOptions): ShareTransport {
  let listener: ShareListener | null = null;
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  // Outlives the store, which may be unable to keep anything.
  let token: string | null = null;

  const report = (state: ShareState) => listener?.onState(state);

  /** Forgets the current socket first, so its late events change nothing. */
  const drop = () => {
    clearTimeout(timer);
    const old = socket;
    socket = null;
    old?.close();
  };

  const connect = (phase: 'connecting' | 'waiting' | 'reconnecting') => {
    drop();
    if (!token) {
      report({ phase: 'token' });
      return;
    }
    const auth: ClientMsg = { t: 'auth', v: PROTOCOL_VERSION, token };
    report({ phase });
    const ws = createSocket(url);
    socket = ws;
    let greeted = false;
    let waiting = false;
    let liveSince: number | null = null;

    const retry = (reason: 'waiting' | 'reconnecting') => {
      if (socket !== ws) return;
      drop();
      if (liveSince !== null && Date.now() - liveSince >= STABLE_MS) attempt = 0;
      report({ phase: reason });
      timer = setTimeout(() => connect(reason), retryDelay(attempt++));
    };
    timer = setTimeout(() => retry(greeted ? 'waiting' : 'reconnecting'), CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (socket === ws) ws.send(JSON.stringify(auth));
    };
    ws.onclose = () => retry('reconnecting');
    ws.onmessage = event => {
      if (socket !== ws) return;
      const msg = parseServerMsg(event.data);
      if (!msg) return;
      if (msg.t === 'end') {
        drop();
        end(msg.reason);
        return;
      }
      if (msg.t === 'hello') greeted = true;
      // The server sends the screen before these two, unless the host has no such terminal.
      if ((msg.t === 'status' || msg.t === 'history') && liveSince === null && !waiting) {
        waiting = true;
        report({ phase: 'waiting' });
      }
      if (msg.t === 'snapshot' && liveSince === null) {
        liveSince = Date.now();
        clearTimeout(timer);
        report({ phase: 'live' });
      }
      // Output that continues a screen this connection never showed would garble the old one.
      if ((msg.t === 'out' || msg.t === 'size') && liveSince === null) return;
      listener?.onMessage(msg);
    };
  };

  const forgetToken = () => {
    token = null;
    tokens.clear();
  };

  const end = (reason: EndReason) => {
    if (reason === 'refused' || reason === 'revoked') {
      forgetToken();
      report({ phase: 'token', reason });
      return;
    }
    if (reason === 'ended') forgetToken(); // the host ended the share: the token is void
    report({ phase: 'ended', reason });
  };

  const restart = () => {
    attempt = 0;
    connect('connecting');
  };

  return {
    open(next) {
      listener = next;
      token ??= tokens.load();
      restart();
      return () => {
        if (listener !== next) return;
        listener = null;
        drop();
      };
    },
    submitToken(next) {
      token = next;
      tokens.save(next);
      if (listener) restart();
    },
    reconnect: restart,
  };
}
