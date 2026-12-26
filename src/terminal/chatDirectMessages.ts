/**
 * Direct messages (DMs) between the Discord or Slack bot and the people who may command from a
 * listed channel (config `agent.discordDirectMessages` / `agent.slackDirectMessages`, off by default).
 *
 * This file only knows which DM channel belongs to whom. An open DM becomes one more row of the
 * access list (`chatAccessWithDirectMessages`, chatAccess.ts), so every rule for channels holds
 * there too. The ids are kept in memory, never saved or logged.
 */

import { getConfigSnapshot } from '../config/ConfigContext';
import {
  chatAccessWithDirectMessages,
  chatDirectMessagePeople,
  isChatChannelId,
  type ChatAccessConfig,
  type ChatService,
} from './chatAccess';
import { reportDirectMessageRefused, reportDirectMessagesOverCap } from './chatLimitNotice';
import { CHAT_POLL_MS, type ChatCallError } from './chatPollPacer';

/**
 * Open DMs per service. Slack allows one read per 1.5 s for all chats together (chatPollPacer.ts), so
 * ten busy DMs make a listed channel wait about 15 s more, far from the 2 minutes after which its
 * commands do not run.
 */
const MAX_OPEN = 10;
/** After this long without a command a DM is read only every IDLE_POLL_MS, until the next command. */
const IDLE_AFTER_MS = 5 * 60_000;
/**
 * The other chats' turns come on top. Simulated for Slack with 10 idle DMs, a command in one waits at
 * most 32 s with 1 listed channel, 66 s with 20, 83 s with 30 and 99 s with 40; after 120 s it does not run.
 */
const IDLE_POLL_MS = 30_000;

/** Between two openings: Discord refuses a bot that opens many DMs at once. */
const OPEN_GAP_MS = 3000;
/** After a failure that may pass (offline, a rate limit), then twice as long each time. */
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 15 * 60_000;

/** A turn of the pacer that opens a DM instead of reading a channel; the person's id follows. */
const OPEN_TURN = 'open-dm:';

/** Refusals that are about the bot, so every DM would get the same. */
const REFUSES_BOT = ['401', 'missing_scope', 'no_permission', 'not_authed', 'invalid_auth', 'account_inactive', 'token_revoked', 'token_expired'];
/** Refusals of a send that are about the person or the bot, not about the text. */
const CLOSED_TO_BOT = ['50007', '50278', 'cannot_dm_bot', ...REFUSES_BOT];

export interface DirectMessageReports {
  /** `person` is null when the service refuses the bot altogether. */
  refused: (service: ChatService, person: string | null, code: string) => void;
  /** Only the first `max` people have a DM, `left` more would like one. */
  overCap: (service: ChatService, max: number, left: number) => void;
}

export function createDirectMessages(
  service: ChatService,
  now: () => number = () => performance.now(),
  report: DirectMessageReports = { refused: reportDirectMessageRefused, overCap: reportDirectMessagesOverCap },
) {
  /** Person to DM channel. */
  const opened = new Map<string, string>();
  /** DM channel to its last command, or to when it was opened. */
  const lastCommandAt = new Map<string, number>();
  const refused = new Set<string>();
  const retries = new Map<string, { at: number; waitMs: number }>();
  let botRefused = false;
  let overCapReported = false;
  /** No opening before that, whoever it is for. */
  let nextOpeningAt = -Infinity;
  let token: string | null = null;
  /** The last token that was not null: `nextOpeningAt` is that bot's. */
  let lastBot: string | null = null;
  let session = 0;

  const forget = () => {
    for (const known of [opened, lastCommandAt, refused, retries]) known.clear();
    botRefused = false;
    overCapReported = false;
  };

  const refuse = (person: string, code: string) => {
    if (botRefused) return;
    if (REFUSES_BOT.includes(code)) {
      botRefused = true;
      opened.clear();
      report.refused(service, null, code);
      return;
    }
    opened.delete(person);
    refused.add(person);
    report.refused(service, person, code);
  };

  return {
    /**
     * As in createChatCursors: the bot token in use, or null while remote control is off. A change
     * forgets everything, but the same bot still waits out its rate limit on opening.
     */
    sync(next: string | null): void {
      if (next === token) return;
      token = next;
      session += 1;
      forget();
      if (next !== null && next !== lastBot) {
        lastBot = next;
        nextOpeningAt = -Infinity;
      }
    },

    /** The access rules with the open DMs, by the config as it is now: a person taken off the list has none. */
    access(config: ChatAccessConfig): ChatAccessConfig {
      return chatAccessWithDirectMessages(service, config, opened);
    },

    /** The DM channels to read. */
    channels(config: ChatAccessConfig): string[] {
      return chatDirectMessagePeople(service, config).flatMap((person) => opened.get(person) ?? []);
    },

    /** For the pacer: how often this channel is read. */
    pollMs(channelId: string): number {
      const isOpen = [...opened.values()].includes(channelId);
      return isOpen && now() - (lastCommandAt.get(channelId) ?? -Infinity) >= IDLE_AFTER_MS ? IDLE_POLL_MS : CHAT_POLL_MS;
    },

    /** A command came from this channel. */
    heard(channelId: string): void {
      if (lastCommandAt.has(channelId)) lastCommandAt.set(channelId, now());
    },

    /** The next DM to open, as a turn for the pacer; none or one. */
    toOpen(config: ChatAccessConfig): string[] {
      const people = chatDirectMessagePeople(service, config);
      if (people.length === 0) forget();
      for (const person of refused) if (!people.includes(person)) refused.delete(person);
      if (botRefused) return [];
      const wanted = people.filter((person) => !refused.has(person));
      const served = wanted.slice(0, MAX_OPEN);
      for (const known of [opened, retries]) {
        for (const person of known.keys()) if (!served.includes(person)) known.delete(person);
      }
      if (wanted.length > MAX_OPEN && !overCapReported) {
        overCapReported = true;
        report.overCap(service, MAX_OPEN, wanted.length - MAX_OPEN);
      }
      if (now() < nextOpeningAt) return [];
      const next = served.find((p) => !opened.has(p) && (retries.get(p)?.at ?? -Infinity) <= now());
      return next ? [OPEN_TURN + next] : [];
    },

    /** Opens the DM when `turn` came from `toOpen`; false when it is a channel to read. Never throws. */
    async open(turn: string, call: (person: string) => Promise<string>): Promise<boolean> {
      if (!turn.startsWith(OPEN_TURN)) return false;
      const person = turn.slice(OPEN_TURN.length);
      const started = session;
      nextOpeningAt = now() + OPEN_GAP_MS;
      try {
        const channel = await call(person);
        if (session !== started) return true;
        if (!isChatChannelId(service, channel)) throw new Error('not a channel id');
        opened.set(person, channel);
        lastCommandAt.set(channel, now());
        retries.delete(person);
      } catch (e) {
        if (session !== started) return true;
        const error = e as ChatCallError | null;
        if (error?.kind === 'refused') {
          refuse(person, error.code);
          return true;
        }
        const waitMs = Math.min(MAX_RETRY_MS, (retries.get(person)?.waitMs ?? FIRST_RETRY_MS / 2) * 2);
        retries.set(person, { at: now() + waitMs, waitMs });
        // The limit is on opening, so the next person would run into it too.
        if (error?.kind === 'rate_limited') nextOpeningAt = Math.max(nextOpeningAt, now() + Math.min(MAX_RETRY_MS, error.retry_after_ms));
      }
      return true;
    },

    /** A read of this channel, or a send to it, failed. Ends the DM when the service will never allow it. */
    failed(channelId: string, e: unknown, what: 'read' | 'send'): void {
      const error = e as ChatCallError | null;
      if (error?.kind !== 'refused' || (what === 'send' && !CLOSED_TO_BOT.includes(error.code))) return;
      for (const [person, channel] of opened) if (channel === channelId) refuse(person, error.code);
    },
  };
}

/** The ones the pollers in App.tsx keep up to date. */
export const chatDirectMessages = {
  discord: createDirectMessages('discord'),
  slack: createDirectMessages('slack'),
};

/** Who may use that service now, open DMs included. */
export function currentChatAccess(service: ChatService): ChatAccessConfig {
  return chatDirectMessages[service].access(getConfigSnapshot().agent);
}
