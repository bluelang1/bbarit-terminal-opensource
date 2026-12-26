/**
 * When the Discord and Slack pollers (App.tsx) may read which channel. The waits come from what the
 * service answered (src-tauri/src/chat_rate_limit.rs); this file only keeps to them.
 */

import { MAX_COMMAND_AGE_MS, type ChatService } from './chatAccess';

/** What `discord_*` and `slack_*` messages commands reject with (chat_rate_limit.rs `ChatError`). */
export type ChatCallError =
  | { kind: 'rate_limited'; retry_after_ms: number; global: boolean; message: string }
  /** Not sent: the messages before it to the same channel take too long. */
  | { kind: 'busy'; message: string }
  /** The service said no and would again: `code` is its own, such as `50007` or `missing_scope`. */
  | { kind: 'refused'; code: string; message: string }
  | { kind: 'failed'; message: string };

function isRateLimited(error: unknown): error is Extract<ChatCallError, { kind: 'rate_limited' }> {
  return (error as ChatCallError | null)?.kind === 'rate_limited';
}

/** A channel is read this often; also how often the list of linked channels is looked at. */
export const CHAT_POLL_MS = 3000;

/**
 * Between two reads of any channels. Slack allows about 50 `conversations.history` calls a minute
 * for the whole workspace: this is 40, the rest is for the Hub panel, which reads it too. Discord
 * publishes no number and asks not to assume one, so there only its answers count.
 */
const CALL_GAP_MS: Record<ChatService, number> = { slack: 1500, discord: 0 };

/** After a refusal, even when the service asks for less. */
const MIN_HOLD_MS = 1000;
/** Then the service is asked again, even when it asked for more: a day without commands helps nobody. */
const MAX_HOLD_MS = 15 * 60_000;
/** A longer wait is reported: commands sent meanwhile may be too old to run (MAX_COMMAND_AGE_MS). */
const LONG_HOLD_MS = 60_000;
/** So is a channel that rate limits kept from being read for longer than this, however short each wait was. */
const LONG_UNREAD_MS = MAX_COMMAND_AGE_MS;

const MIN_TIMER_MS = 100;

/**
 * Commands are not read for about `waitMs`, from every channel (`all`) or only from some. Called once,
 * and again only after every channel concerned was read twice within LONG_HOLD_MS.
 */
export type OnReadHeld = (service: ChatService, waitMs: number, all: boolean) => void;

/** How often a channel is read when nothing holds it (an idle direct message: chatDirectMessages.ts). */
export type PollMs = (channel: string) => number;
const everyChannelAlike: PollMs = () => CHAT_POLL_MS;

export interface ChatPollPacer {
  /** The channels to read now, the one that is due longest first. The clock is read before each. Only `call` and `open` use the turn up. */
  turns(channels: readonly string[]): Generator<string, void>;
  /** Runs one read of that channel and remembers how long the service said to wait. */
  call<T>(channel: string, read: () => Promise<T>): Promise<T>;
  /**
   * Runs a call that takes a turn but reads no channel (opening a direct message). Its rate limit is
   * not the one on reading, so it holds the channels only when it is on the whole bot; when to try
   * again is up to the caller.
   */
  open<T>(call: () => Promise<T>): Promise<T>;
  /** Until the next look, at most CHAT_POLL_MS. */
  waitMs(channels: readonly string[]): number;
}

/** The default clock never jumps when the computer's time is changed. */
export function createChatPollPacer(
  service: ChatService,
  now: () => number = () => performance.now(),
  onReadHeld: OnReadHeld = () => {},
  pollMs: PollMs = everyChannelAlike,
): ChatPollPacer {
  const lastRead = new Map<string, number>();
  /** By channel; ALL holds every channel. */
  const heldUntil = new Map<string, number>();
  const ALL = '';
  let lastCall = -Infinity;

  // For the report only. `late`: the channels (or ALL) whose commands are not read for long now.
  const late = new Set<string>();
  const refusedAt = new Map<string, number>();
  /** The last read that was not refused, or when the channel was first seen. */
  const answeredAt = new Map<string, number>();
  let lastLook = -Infinity;

  const dueAt = (channel: string) => (lastRead.get(channel) ?? -Infinity) + pollMs(channel);
  const held = (key: string) => heldUntil.get(key) ?? -Infinity;
  const freeAt = (channel: string) => Math.max(
    dueAt(channel),
    lastCall + CALL_GAP_MS[service],
    held(channel),
    held(ALL),
  );
  const hold = (key: string, waitMs: number) => {
    const ms = Math.min(waitMs, MAX_HOLD_MS);
    heldUntil.set(key, Math.max(held(key), now() + ms));
    if (ms > LONG_HOLD_MS) markLate(key, ms);
  };
  const holdRefused = (key: string, retryAfterMs: number) => {
    refusedAt.set(key, now());
    hold(key, Math.max(MIN_HOLD_MS, retryAfterMs));
  };
  const markLate = (key: string, ms: number) => {
    const first = late.size === 0;
    late.add(key);
    if (first) onReadHeld(service, ms, key === ALL);
  };
  const lookForUnread = (channels: readonly string[]) => {
    const at = now();
    // Nobody polled meanwhile (remote control was off, the computer slept): no limit's doing.
    if (at - lastLook > LONG_UNREAD_MS) answeredAt.clear();
    lastLook = at;
    for (const key of answeredAt.keys()) if (!channels.includes(key)) answeredAt.delete(key);
    for (const key of late) if (key !== ALL && !channels.includes(key)) late.delete(key);
    for (const channel of channels) {
      const answered = answeredAt.get(channel) ?? at;
      answeredAt.set(channel, answered);
      const refused = [ALL, channel].find((key) => (refusedAt.get(key) ?? -Infinity) >= answered);
      if (refused !== undefined && at - answered > LONG_UNREAD_MS) markLate(refused, at - answered);
    }
  };

  return {
    *turns(channels) {
      lookForUnread(channels);
      // `|| 0`: two channels that were never read (-Infinity - -Infinity is NaN) keep their order.
      for (const channel of [...channels].sort((a, b) => (dueAt(a) - dueAt(b)) || 0)) {
        if (freeAt(channel) <= now()) yield channel;
      }
    },

    async call(channel, read) {
      lastCall = now();
      lastRead.set(channel, lastCall);
      try {
        const output = await read();
        // The first read after a long wait is not enough: at one call a minute, that is all there is.
        const normalGap = LONG_HOLD_MS + pollMs(channel) - CHAT_POLL_MS;
        if (now() - (answeredAt.get(channel) ?? now()) <= normalGap) {
          late.delete(channel);
          late.delete(ALL);
        }
        answeredAt.set(channel, now());
        const wait = (output as { read_again_after_ms?: number } | null)?.read_again_after_ms;
        if (wait) hold(channel, wait);
        return output;
      } catch (error) {
        if (isRateLimited(error)) {
          // Slack counts per workspace, Discord per channel unless it says otherwise.
          holdRefused(service === 'slack' || error.global ? ALL : channel, error.retry_after_ms);
          // It was not read, so it is first in line; otherwise another channel could take every turn.
          lastRead.delete(channel);
        } else {
          answeredAt.set(channel, now());
          // Due again after CHAT_POLL_MS: waiting a longer `pollMs` once more could make a command too old.
          lastRead.set(channel, lastCall - pollMs(channel) + CHAT_POLL_MS);
        }
        throw error;
      }
    },

    async open(call) {
      lastCall = now();
      try {
        return await call();
      } catch (error) {
        if (isRateLimited(error) && error.global) holdRefused(ALL, error.retry_after_ms);
        throw error;
      }
    },

    waitMs(channels) {
      const next = Math.min(...channels.map(freeAt)) - now();
      return Math.ceil(Math.min(CHAT_POLL_MS, Math.max(0, next)));
    },
  };
}

/** One pacer per bot token: a poller that restarts keeps to the waits, another bot has its own. */
export function chatPacerByToken(service: ChatService, onReadHeld: OnReadHeld, pollMs?: PollMs, now?: () => number): (token: string) => ChatPollPacer {
  let current: { token: string; pacer: ChatPollPacer } | null = null;
  return (token) => {
    if (current?.token !== token) current = { token, pacer: createChatPollPacer(service, now, onReadHeld, pollMs) };
    return current.pacer;
  };
}

/** Polls now, then again `waitMs()` after each poll has ended. Returns the function that stops it. */
export function startChatPolling(poll: () => Promise<void>, waitMs: () => number): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const nextWait = () => {
    try {
      // A poll that returned at once, because an older one still runs, must not spin.
      return Math.max(MIN_TIMER_MS, waitMs());
    } catch {
      return CHAT_POLL_MS;
    }
  };
  const loop = async () => {
    await poll().catch(() => { /* the poller handles its own errors */ });
    if (!stopped) timer = setTimeout(() => { void loop(); }, nextWait());
  };
  void loop();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
