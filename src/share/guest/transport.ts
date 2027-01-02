// What GuestShareView needs from a connection. The web page uses wsTransport.ts; the guest tab
// in the app (stage 4) can bring its own.

import type { ChatRoom, EndReason, ServerMsg } from '../protocol';

export type ShareState =
  /** No usable token: ask for one. `reason` = why the last one stopped working. */
  | { phase: 'token'; reason?: 'refused' | 'revoked' }
  /** The token is for several people: ask who this is. `refused` = the name the server did not take. */
  | { phase: 'name'; refused?: string }
  | { phase: 'connecting' }
  /** The host answered, but its terminal is not running. Tried again like a lost connection. */
  | { phase: 'waiting' }
  | { phase: 'live' }
  /** The connection was lost; it is tried again without the user doing anything. */
  | { phase: 'reconnecting' }
  /** The host's side closed it. `closing` and `busy` are tried again after a while, the others
   *  only when the user asks. */
  | { phase: 'ended'; reason: Exclude<EndReason, 'refused' | 'revoked' | 'name'> };

export interface ShareListener {
  onState(state: ShareState): void;
  /** Everything except `end`, which becomes a state. `out` and `size` only after a `snapshot`. */
  onMessage(msg: Exclude<ServerMsg, { t: 'end' }>): void;
}

export interface ShareTransport {
  /** Starts with the known token, or reports the `token` state. The returned function closes it. */
  open(listener: ShareListener): () => void;
  submitToken(token: string): void;
  /** Connect again as this person, after a `name` state. The name is cleaned already. */
  submitName(name: string): void;
  /** Connect again with the same token, after an `ended` state. */
  reconnect(): void;
  /** Text for the agent. The id its `result` will carry, or null when there is no connection. */
  sendRequest(text: string): string | null;
  /** Text for people. As above. */
  sendChat(room: ChatRoom, text: string): string | null;
  /** How this guest's reaction to a message shall be. As above. Only after a `hello` with `react`. */
  react?(ref: string, emoji: string, on: boolean): string | null;
  /**
   * What this guest wants with an own waiting request; `ref` is its id in the history. False when there is no
   * connection. Only after a `hello` with `queue`. Without it the page has no buttons for that.
   */
  order?(what: 'cancel' | 'send', ref: string): boolean;
  /**
   * Calls the host, who has to answer the agent. False when there is no connection. Only after a `perm` with
   * `nudge`. Without it the page has no button for that.
   */
  nudge?(): boolean;
  /** Call it on every key while a request is written, and with false when the guest stops. */
  setTyping(on: boolean): void;
}
