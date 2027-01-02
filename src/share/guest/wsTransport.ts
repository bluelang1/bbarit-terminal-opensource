// Guest connection over a WebSocket. The first message is the token with who this browser is; after
// the greeting only what the guest sends on purpose follows: requests, chat, and that a request is
// being written. The server closes a guest that sends anything else.

import { PROTOCOL_VERSION, parseServerMsg, type ClientMsg, type EndReason } from '../protocol';
import { isCommonToken, type GuestIdentity } from './guestIdentity';
import type { TokenStore } from './token';
import type { ShareListener, ShareState, ShareTransport } from './transport';

export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 30_000;
/** No screen this long after connecting: the connection hangs, try another one. */
export const CONNECT_TIMEOUT_MS = 20_000;
/** A connection that lasted this long was a good one: the next retry starts from the short wait. */
export const STABLE_MS = 10_000;
/** After `closing`: how often to look whether the host shares again. */
export const PAUSED_RETRY_MS = 30_000;
/** After `busy`: the server counts connections per minute. */
export const BUSY_RETRY_MS = 60_000;
/** While a request is written. The server forgets the mark 6 s after the last message. */
export const TYPING_EVERY_MS = 4_000;

/** What to show while a connection is being made. A paused share keeps its message meanwhile. */
type TryingState = Extract<ShareState, { phase: 'connecting' | 'waiting' | 'reconnecting' }> | typeof PAUSED;
const PAUSED = { phase: 'ended', reason: 'closing' } as const;

/** `attempt` counts from 0. Half of the wait is random so guests do not all return at once. */
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 10));
  return Math.round(wait / 2 + (wait / 2) * random());
}

export function shareSocketUrl(location: Pick<Location, 'protocol' | 'host'>, shareId: string): string {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/share/${shareId}/ws`;
}

/** Half of a character (an emoji cut in two) is no valid JSON for the server, which would close the connection. */
const wholeCharacters = (text: string) => text.replace(/\p{Surrogate}/gu, '\ufffd');

export interface WsTransportOptions {
  url: string;
  tokens: TokenStore;
  identity: GuestIdentity;
  createSocket?: (url: string) => WebSocket;
}

export function createWsTransport({ url, tokens, identity, createSocket = u => new WebSocket(u) }: WsTransportOptions): ShareTransport {
  let listener: ShareListener | null = null;
  let socket: WebSocket | null = null;
  /** `socket` once the server has greeted: only then may anything but `auth` be sent. */
  let open: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  // Outlives the store, which may be unable to keep anything.
  let token: string | null = null;
  /** Never used twice, also not after a new connection: a late answer cannot be taken for another. */
  let lastId = 0;
  /** When the server last heard that a request is being written; null = it was told that it is not. */
  let typingSince: number | null = null;

  const report = (state: ShareState) => listener?.onState(state);

  /** Forgets the current socket first, so its late events change nothing. */
  const drop = () => {
    clearTimeout(timer);
    const old = socket;
    socket = null;
    open = null;
    typingSince = null;
    old?.close();
  };

  const send = (msg: ClientMsg): boolean => {
    if (!open) return false;
    open.send(JSON.stringify(msg));
    return true;
  };

  const connect = (trying: TryingState) => {
    drop();
    if (!token) {
      report({ phase: 'token' });
      return;
    }
    const name = identity.name();
    if (!name && isCommonToken(token)) {
      report({ phase: 'name' });
      return;
    }
    const auth: ClientMsg = { t: 'auth', v: PROTOCOL_VERSION, token, guest: identity.key(), ...(name ? { name } : {}) };
    report(trying);
    const ws = createSocket(url);
    socket = ws;
    let greeted = false;
    let waiting = false;
    let liveSince: number | null = null;

    const retry = (phase: 'waiting' | 'reconnecting') => {
      if (socket !== ws) return;
      drop();
      if (trying === PAUSED && !greeted) {
        // Still no answer, for example because the app was closed: keep looking now and then.
        connectAfter(PAUSED_RETRY_MS, PAUSED);
        return;
      }
      if (liveSince !== null && Date.now() - liveSince >= STABLE_MS) attempt = 0;
      report({ phase });
      connectAfter(retryDelay(attempt++), { phase });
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
      if (msg.t === 'hello') {
        greeted = true;
        open = ws;
      }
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

  const connectAfter = (ms: number, trying: TryingState) => {
    timer = setTimeout(() => connect(trying), ms);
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
    if (reason === 'name') {
      const refused = identity.name();
      identity.setName(null); // or a reload would send it again
      report({ phase: 'name', ...(refused ? { refused } : {}) });
      return;
    }
    if (reason === 'ended') forgetToken(); // the host ended the share: the token is void
    report({ phase: 'ended', reason });
    if (reason === 'closing') connectAfter(PAUSED_RETRY_MS, PAUSED);
    if (reason === 'busy') connectAfter(BUSY_RETRY_MS, { phase: 'reconnecting' });
  };

  const restart = () => {
    attempt = 0;
    connect({ phase: 'connecting' });
  };

  const setTyping = (on: boolean) => {
    if (!on) {
      if (typingSince !== null) send({ t: 'typing', on: false });
      typingSince = null;
      return;
    }
    if (typingSince !== null && Date.now() - typingSince < TYPING_EVERY_MS) return;
    if (send({ t: 'typing', on: true })) typingSince = Date.now();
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
    submitName(name) {
      identity.setName(name);
      if (listener) restart();
    },
    reconnect: restart,
    sendRequest(text) {
      setTyping(false);
      const id = `c${lastId + 1}`;
      if (!send({ t: 'request', id, text: wholeCharacters(text) })) return null;
      lastId++;
      return id;
    },
    sendChat(room, text) {
      const id = `c${lastId + 1}`;
      if (!send({ t: 'chat', id, room, text: wholeCharacters(text) })) return null;
      lastId++;
      return id;
    },
    react(ref, emoji, on) {
      const id = `c${lastId + 1}`;
      if (!send({ t: 'react', id, ref, emoji, on })) return null;
      lastId++;
      return id;
    },
    order: (what, ref) => send({ t: what, ref }),
    nudge: () => send({ t: 'nudge' }),
    setTyping,
  };
}
