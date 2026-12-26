/**
 * Who may use the Discord and Slack integrations (config `agent.discordAllowedChannels` /
 * `agent.slackAllowedChannels`), and which incoming messages are new. The Telegram counterpart is
 * telegramAccess.ts. A link between a channel and a project or tab never grants anything: links
 * live in the project list, which programs on this computer can change over the local bridge.
 *
 * Rows are added only by the person at the computer. Nothing that arrives from a channel may add one.
 */

export type ChatService = 'discord' | 'slack';

export interface ChatAllowedChannel {
  /** Discord: the channel's number as text. Slack: `C…`, `G…` or `D…` (a direct message), not `#name`. */
  channelId: string;
  /** Name shown to the user. */
  label?: string;
  /** May the people below send commands from this channel? Off = the channel only receives text. */
  commands: boolean;
  /** The people whose messages count as commands. Empty = nobody. Slack: `U…` or `W…`. */
  allowedUserIds: string[];
}

/** The `config.agent` fields that decide access. */
export interface ChatAccessConfig {
  discordAllowedChannels: ChatAllowedChannel[];
  slackAllowedChannels: ChatAllowedChannel[];
  /** May the people who command from a listed channel also do it in a direct message to the bot? (chatDirectMessages.ts) */
  discordDirectMessages: boolean;
  slackDirectMessages: boolean;
}

export const DEFAULT_CHAT_ACCESS: ChatAccessConfig = {
  discordAllowedChannels: [],
  slackAllowedChannels: [],
  discordDirectMessages: false,
  slackDirectMessages: false,
};

/** `discord_get_messages` (src-tauri/src/main.rs `DiscordGetMessagesOutput`). */
export interface DiscordGetMessagesOutput {
  messages: Array<{
    message_id: string;
    channel_id: string;
    author_id: string;
    author_username: string;
    author_is_bot: boolean;
    content: string;
  }>;
  /** The newest message id, counting the messages left out of `messages`. */
  last_message_id: string;
  /** Discord allows no other read of this channel before that (chatPollPacer.ts keeps to it). */
  read_again_after_ms?: number;
}

/** `slack_get_messages` (src-tauri/src/main.rs `SlackGetMessagesOutput`). */
export interface SlackGetMessagesOutput {
  messages: Array<{ ts: string; channel: string; user: string; text: string }>;
  /** The newest message's ts, counting the messages left out of `messages`. */
  latest_ts: string;
}

interface Outputs {
  discord: DiscordGetMessagesOutput;
  slack: SlackGetMessagesOutput;
}
type Message<S extends ChatService> = Outputs[S]['messages'][number];

const DISCORD_ID = /^[1-9]\d{14,19}$/;
const DISCORD_EPOCH_MS = 1420070400000n;

/**
 * An older message never runs. A cursor alone cannot tell: after sleep or an offline time, or once
 * the bot may read a channel's history, everything since the last read arrives at once, and an old
 * "enter" would answer whatever dialog is open now.
 */
export const MAX_COMMAND_AGE_MS = 120_000;

const SERVICES: {
  [S in ChatService]: {
    list: (access: ChatAccessConfig) => readonly ChatAllowedChannel[];
    channelId: RegExp;
    userId: RegExp;
    author: (message: Message<S>) => string;
    /** When it was sent (ms); NaN when that cannot be read. */
    sentAt: (message: Message<S>) => number;
    newest: (output: Outputs[S]) => string;
    /** The cursor that means "everything until this moment is old". */
    cursorAt: (ms: number) => string;
  };
} = {
  discord: {
    list: (a) => a.discordAllowedChannels,
    channelId: DISCORD_ID,
    userId: DISCORD_ID,
    author: (m) => m.author_id,
    // A Discord id holds its creation time above the low 22 bits.
    sentAt: (m) => (DISCORD_ID.test(m.message_id) ? Number((BigInt(m.message_id) >> 22n) + DISCORD_EPOCH_MS) : NaN),
    newest: (o) => o.last_message_id,
    cursorAt: (ms) => String((BigInt(Math.floor(ms)) - DISCORD_EPOCH_MS) << 22n),
  },
  slack: {
    list: (a) => a.slackAllowedChannels,
    channelId: /^[CDG][A-Z0-9]{6,}$/, // the same rule in chat_send_allowed (src-tauri/src/bridge_guard.rs)
    userId: /^[UW][A-Z0-9]{6,}$/,
    author: (m) => m.user,
    sentAt: (m) => Number(m.ts) * 1000,
    newest: (o) => o.latest_ts,
    cursorAt: (ms) => `${Math.floor(ms / 1000)}.000000`,
  },
};

/** The id as text, or '' when it is not one. A number is refused: Discord ids are too long for a JSON number and would be rounded. */
function idText(raw: unknown, shape: RegExp): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  return shape.test(id) ? id : '';
}

/** Is this a channel id of that service? A `#name` is not one. */
export function isChatChannelId(service: ChatService, id: string): boolean {
  return idText(id, SERVICES[service].channelId) !== '';
}

/** Read a list from the config file: bad rows and ids are dropped, and only an explicit `true` allows commands. */
export function normalizeAllowedChannels(service: ChatService, raw: unknown): ChatAllowedChannel[] {
  const { channelId: channelShape, userId: userShape } = SERVICES[service];
  const out: ChatAllowedChannel[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const channelId = idText(r.channelId, channelShape);
    if (!channelId || out.some((c) => c.channelId === channelId)) continue;
    const users = Array.isArray(r.allowedUserIds) ? r.allowedUserIds.map((u) => idText(u, userShape)).filter(Boolean) : [];
    out.push({
      channelId,
      ...(typeof r.label === 'string' && r.label ? { label: r.label } : {}),
      commands: r.commands === true,
      allowedUserIds: [...new Set(users)],
    });
  }
  return out;
}

function findChannel(service: ChatService, access: ChatAccessConfig, channelId: string | null | undefined): ChatAllowedChannel | undefined {
  const { list, channelId: shape } = SERVICES[service];
  const id = idText(channelId, shape);
  return id ? list(access).find((c) => c.channelId === id) : undefined;
}

/** The channel to send to, or '' (nothing is sent) when it is not listed. */
export function chatSendTarget(service: ChatService, access: ChatAccessConfig, channelId: string | null | undefined): string {
  return findChannel(service, access, channelId)?.channelId ?? '';
}

/** Is a message by this person in this channel a command? */
export function chatMayCommand(service: ChatService, access: ChatAccessConfig, channelId: string, userId: string | null | undefined): boolean {
  const row = findChannel(service, access, channelId);
  const user = idText(userId, SERVICES[service].userId);
  return !!row?.commands && !!user && row.allowedUserIds.includes(user);
}

/**
 * The people who may talk to the bot in a direct message: with the switch on, everyone who may
 * command from a listed channel. A channel that only receives text gives nobody this.
 */
export function chatDirectMessagePeople(service: ChatService, access: ChatAccessConfig): string[] {
  if (access[`${service}DirectMessages`] !== true) return [];
  return [...new Set(SERVICES[service].list(access).flatMap((c) => (c.commands ? c.allowedUserIds : [])))];
}

/**
 * The same rules plus one row for each open direct message (person to channel id) of those people:
 * only that person may command there. A channel that is on the list itself keeps its own row.
 */
export function chatAccessWithDirectMessages(service: ChatService, access: ChatAccessConfig, opened: ReadonlyMap<string, string>): ChatAccessConfig {
  const rows: ChatAllowedChannel[] = [];
  for (const person of chatDirectMessagePeople(service, access)) {
    const channelId = opened.get(person);
    if (channelId && !findChannel(service, access, channelId)) rows.push({ channelId, commands: true, allowedUserIds: [person] });
  }
  return rows.length === 0 ? access : { ...access, [`${service}AllowedChannels`]: [...SERVICES[service].list(access), ...rows] };
}

/**
 * Settings saves its whole copy of `config.agent` when it closes. That copy can be older than the
 * config, so these fields come from `current`.
 */
export function keepChatAccess<T extends ChatAccessConfig>(current: ChatAccessConfig, next: T): T {
  return {
    ...next,
    discordAllowedChannels: current.discordAllowedChannels,
    slackAllowedChannels: current.slackAllowedChannels,
    discordDirectMessages: current.discordDirectMessages,
    slackDirectMessages: current.slackDirectMessages,
  };
}

/**
 * Where the poller of one service has read up to, per channel, in memory only. A channel without a
 * cursor is read once just to learn its newest message, so messages from before the app started,
 * or from while the channel was not being read, never run. Nor does one older than
 * MAX_COMMAND_AGE_MS.
 */
export function createChatCursors<S extends ChatService>(service: S, now: () => number = Date.now) {
  const { author, sentAt, newest, cursorAt } = SERVICES[service];
  const cursors = new Map<string, string>();
  let token: string | null = null;
  let session = 0;

  return {
    /** The bot token in use, or null while remote control is off. A change forgets every cursor, and what is being read meanwhile. */
    sync(next: string | null): void {
      if (next === token) return;
      token = next;
      session += 1;
      cursors.clear();
    },

    /** The linked channels to read: those where somebody may command. The others lose their cursor. */
    channels(access: ChatAccessConfig, linked: readonly string[]): string[] {
      const read = linked.filter((id) => {
        const row = findChannel(service, access, id);
        return !!row?.commands && row.allowedUserIds.length > 0;
      });
      for (const id of cursors.keys()) if (!read.includes(id)) cursors.delete(id);
      return read;
    },

    /**
     * The new messages that may be handled at all; the rest must cause nothing, not even a reply.
     * `access` is read after the fetch, so a change made meanwhile counts.
     */
    async read(
      channelId: string,
      access: () => ChatAccessConfig,
      fetchAfter: (cursor: string | null) => Promise<Outputs[S]>,
    ): Promise<Message<S>[]> {
      const started = session;
      const cursor = cursors.get(channelId) ?? null;
      const output = await fetchAfter(cursor);
      if (session !== started) return [];
      if (cursor === null) {
        // Nothing came back: an empty channel, or one whose history the bot may not read (yet).
        cursors.set(channelId, newest(output) || cursorAt(now()));
        return [];
      }
      // Before anything is handled, and past the messages that are not.
      cursors.set(channelId, newest(output) || cursor);
      const messages = output.messages as Message<S>[];
      // The clock is read after the fetch too: the computer may have slept during it.
      const oldest = now() - MAX_COMMAND_AGE_MS;
      return messages.filter((m) => sentAt(m) >= oldest && chatMayCommand(service, access(), channelId, author(m)));
    },
  };
}
