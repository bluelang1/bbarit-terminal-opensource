/**
 * When the Discord and Slack pollers (App.tsx) may read which channel. The waits come from what the
 * service answered (src-tauri/src/chat_rate_limit.rs); this file only keeps to them.
 */

import type { ChatService } from './chatAccess';

/** What `discord_*` and `slack_*` messages commands reject with (chat_rate_limit.rs `ChatError`). */
export type ChatCallError =
  | { kind: 'rate_limited'; retry_after_ms: number; global: boolean; message: string }
  | { kind: 'failed'; message: string };

export function isRateLimited(error: unknown): error is Extract<ChatCallError, { kind: 'rate_limited' }> {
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

const MIN_TIMER_MS = 100;

export interface ChatPollPacer {
  /** The channels to read now, the one that waited longest first. The clock is read before each. */
  turns(channels: readonly string[]): Generator<string, void>;
  /** Runs one read of that channel and remembers how long the service said to wait. */
  call<T>(channel: string, read: () => Promise<T>): Promise<T>;
  /** Until the next look, at most CHAT_POLL_MS. */
  waitMs(channels: readonly string[]): number;
}

/** The default clock never jumps when the computer's time is changed. */
export function createChatPollPacer(service: ChatService, now: () => number = () => performance.now()): ChatPollPacer {
  const lastRead = new Map<string, number>();
  const heldUntil = new Map<string, number>();
  let allHeldUntil = -Infinity;
  let lastCall = -Infinity;

  const last = (channel: string) => lastRead.get(channel) ?? -Infinity;
  const freeAt = (channel: string) => Math.max(
    last(channel) + CHAT_POLL_MS,
    lastCall + CALL_GAP_MS[service],
    heldUntil.get(channel) ?? -Infinity,
    allHeldUntil,
  );

  return {
    *turns(channels) {
      // `|| 0`: two channels that were never read (-Infinity - -Infinity is NaN) keep their order.
      for (const channel of [...channels].sort((a, b) => (last(a) - last(b)) || 0)) {
        if (freeAt(channel) > now()) continue;
        lastCall = now();
        lastRead.set(channel, lastCall);
        yield channel;
      }
    },

    async call(channel, read) {
      try {
        const output = await read();
        const wait = (output as { read_again_after_ms?: number } | null)?.read_again_after_ms;
        if (wait) heldUntil.set(channel, now() + wait);
        return output;
      } catch (error) {
        if (isRateLimited(error)) {
          const until = now() + error.retry_after_ms;
          // Slack counts per workspace, Discord per channel unless it says otherwise.
          if (service === 'slack' || error.global) allHeldUntil = Math.max(allHeldUntil, until);
          else heldUntil.set(channel, until);
          // It was not read, so it is first in line; otherwise another channel could take every turn.
          lastRead.delete(channel);
        }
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
export function chatPacerByToken(service: ChatService, now?: () => number): (token: string) => ChatPollPacer {
  let current: { token: string; pacer: ChatPollPacer } | null = null;
  return (token) => {
    if (current?.token !== token) current = { token, pacer: createChatPollPacer(service, now) };
    return current.pacer;
  };
}

/** Polls now, then again `waitMs()` after each poll has ended. Returns the function that stops it. */
export function startChatPolling(poll: () => Promise<void>, waitMs: () => number): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const loop = async () => {
    await poll().catch(() => { /* the poller handles its own errors */ });
    // A poll that returned at once, because an older one still runs, must not spin.
    if (!stopped) timer = setTimeout(() => { void loop(); }, Math.max(MIN_TIMER_MS, waitMs()));
  };
  void loop();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
