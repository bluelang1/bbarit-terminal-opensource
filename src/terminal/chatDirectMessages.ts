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
import { reportDirectMessageRefused } from './chatLimitNotice';
import type { ChatCallError } from './chatPollPacer';

/** Between two openings: Discord refuses a bot that opens many DMs at once. */
const OPEN_GAP_MS = 3000;
/** After a failure that may pass (offline), then twice as long each time. */
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 15 * 60_000;

/** A turn of the pacer that opens a DM instead of reading a channel; the person's id follows. */
const OPEN_TURN = 'open-dm:';

/** Refusals of a send that are about the person or the bot, not about the text. */
const CLOSED_TO_BOT = ['50007', '50278', 'cannot_dm_bot', 'missing_scope'];

export function createDirectMessages(
  service: ChatService,
  now: () => number = () => performance.now(),
  onRefused: (service: ChatService, person: string, code: string) => void = reportDirectMessageRefused,
) {
  /** Person to DM channel. */
  const opened = new Map<string, string>();
  const refused = new Set<string>();
  const retries = new Map<string, { at: number; waitMs: number }>();
  let lastOpening = -Infinity;
  let token: string | null = null;
  let session = 0;

  const refuse = (person: string, code: string) => {
    opened.delete(person);
    refused.add(person);
    onRefused(service, person, code);
  };

  return {
    /** As in createChatCursors: the bot token in use, or null while remote control is off. A change forgets everything. */
    sync(next: string | null): void {
      if (next === token) return;
      token = next;
      session += 1;
      opened.clear();
      refused.clear();
      retries.clear();
    },

    /** The access rules with the open DMs, by the config as it is now: a person taken off the list has none. */
    access(config: ChatAccessConfig): ChatAccessConfig {
      return chatAccessWithDirectMessages(service, config, opened);
    },

    /** The DM channels to read. */
    channels(config: ChatAccessConfig): string[] {
      return chatDirectMessagePeople(service, config).flatMap((person) => opened.get(person) ?? []);
    },

    /** The next DM to open, as a turn for the pacer; none or one. */
    toOpen(config: ChatAccessConfig): string[] {
      const people = chatDirectMessagePeople(service, config);
      for (const known of [opened, refused, retries]) {
        for (const person of known.keys()) if (!people.includes(person)) known.delete(person);
      }
      if (now() - lastOpening < OPEN_GAP_MS) return [];
      const next = people.find((p) => !opened.has(p) && !refused.has(p) && (retries.get(p)?.at ?? -Infinity) <= now());
      return next ? [OPEN_TURN + next] : [];
    },

    /** Opens the DM when `turn` came from `toOpen`; false when it is a channel to read. Never throws. */
    async open(turn: string, call: (person: string) => Promise<string>): Promise<boolean> {
      if (!turn.startsWith(OPEN_TURN)) return false;
      const person = turn.slice(OPEN_TURN.length);
      const started = session;
      lastOpening = now();
      try {
        const channel = await call(person);
        if (session !== started) return true;
        if (!isChatChannelId(service, channel)) throw new Error('not a channel id');
        opened.set(person, channel);
        retries.delete(person);
      } catch (e) {
        if (session !== started) return true;
        const error = e as ChatCallError | null;
        if (error?.kind === 'refused') refuse(person, error.code);
        // After a rate limit the pacer says when.
        else if (error?.kind !== 'rate_limited') {
          const waitMs = Math.min(MAX_RETRY_MS, (retries.get(person)?.waitMs ?? FIRST_RETRY_MS / 2) * 2);
          retries.set(person, { at: now() + waitMs, waitMs });
        }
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
