// What GuestShareView needs from a connection. The web page uses wsTransport.ts; the guest tab
// in the app (stage 4) can bring its own.

import type { EndReason, ServerMsg } from '../protocol';

export type ShareState =
  /** No usable token: ask for one. `reason` = why the last one stopped working. */
  | { phase: 'token'; reason?: 'refused' | 'revoked' }
  | { phase: 'connecting' }
  /** The host answered, but its terminal is not running. Tried again like a lost connection. */
  | { phase: 'waiting' }
  | { phase: 'live' }
  /** The connection was lost; it is tried again without the user doing anything. */
  | { phase: 'reconnecting' }
  /** The host's side closed it. `closing` and `busy` are tried again after a while, the others
   *  only when the user asks. */
  | { phase: 'ended'; reason: Exclude<EndReason, 'refused' | 'revoked'> };

export interface ShareListener {
  onState(state: ShareState): void;
  /** Everything except `end`, which becomes a state. `out` and `size` only after a `snapshot`. */
  onMessage(msg: Exclude<ServerMsg, { t: 'end' }>): void;
}

export interface ShareTransport {
  /** Starts with the known token, or reports the `token` state. The returned function closes it. */
  open(listener: ShareListener): () => void;
  submitToken(token: string): void;
  /** Connect again with the same token, after an `ended` state. */
  reconnect(): void;
}
