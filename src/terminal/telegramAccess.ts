/**
 * Who may use the Telegram integration (config `agent.telegramAllowedChats` /
 * `agent.telegramAllowGroups`). Every incoming update and every mirrored message goes
 * through here; a chat that is not listed is ignored without a reply.
 * Design: docs/superpowers/specs/2026-11-23-telegram-settings-restore-design.md.
 *
 * Rows are added only by the person at the computer. Nothing that arrives from Telegram
 * may add one.
 */

export interface TelegramAllowedChat {
  /** Numeric chat id as text; negative = group. */
  chatId: string;
  /** Name shown to the user; '' = unknown. */
  label: string;
  /** May this chat send commands? Off = it only receives mirrored text. */
  commands: boolean;
  /** Groups only: the people whose messages count as commands. Missing or empty = nobody. */
  allowedUserIds?: string[];
}

/** The `config.agent` fields that decide access. */
export interface TelegramAccessConfig {
  telegramAllowedChats: TelegramAllowedChat[];
  /** Off = group chats get nothing, listed or not. */
  telegramAllowGroups: boolean;
  /** The chats linked before the allowlist existed have been moved into it (runs once). */
  telegramAccessMigrated: boolean;
  /** That move added chats (without commands); Settings asks the user to review them. */
  telegramReviewMigratedChats: boolean;
  /** That move found remote control on and turned it off; Settings tells the user. */
  telegramRemoteTurnedOff: boolean;
}

export const DEFAULT_TELEGRAM_ACCESS: TelegramAccessConfig = {
  telegramAllowedChats: [],
  telegramAllowGroups: false,
  telegramAccessMigrated: false,
  telegramReviewMigratedChats: false,
  telegramRemoteTurnedOff: false,
};

type Rules = Pick<TelegramAccessConfig, 'telegramAllowedChats' | 'telegramAllowGroups'>;

/** One item of `telegram_get_updates_any` (src-tauri/src/main.rs `TelegramIncoming`). */
export interface TelegramIncoming {
  update_id: number;
  chat_id: number;
  text: string;
  chat_title?: string | null;
  chat_username?: string | null;
  chat_type?: string | null;
  from_id?: number | null;
  from_name?: string | null;
}

export interface TelegramAccess {
  /** May receive mirrored text. */
  mirror: boolean;
  /** May send commands. */
  commands: boolean;
}

type Id = string | number | null | undefined;

const idText = (id: Id): string => {
  const s = typeof id === 'string' || typeof id === 'number' ? String(id).trim() : '';
  return /^-?[1-9]\d*$/.test(s) ? s : '';
};

const isGroupId = (chatId: string) => chatId.startsWith('-');

/**
 * What a chat may do. `chatType` is Telegram's `chat.type`; leave it out when only the id is
 * known (mirroring), then the sign of the id decides. A type that contradicts the id, a
 * channel, or a type we do not know gets nothing.
 */
export function isAllowedSender(
  allowed: readonly TelegramAllowedChat[],
  allowGroups: boolean,
  chatId: Id,
  fromId: Id,
  chatType: string | null | undefined,
): TelegramAccess {
  const nothing: TelegramAccess = { mirror: false, commands: false };
  const id = idText(chatId);
  const row = id ? allowed.find((c) => c.chatId === id) : undefined;
  if (!row) return nothing;

  const group = isGroupId(id);
  if (chatType && !(group ? ['group', 'supergroup'] : ['private']).includes(chatType)) return nothing;
  if (!group) return { mirror: true, commands: row.commands };
  if (!allowGroups) return nothing;

  const from = idText(fromId);
  return { mirror: true, commands: row.commands && !!from && !!row.allowedUserIds?.includes(from) };
}

/** The incoming updates that may be handled at all; the rest must cause nothing, not even a reply. */
export function telegramCommandUpdates<T extends Pick<TelegramIncoming, 'chat_id' | 'from_id' | 'chat_type'>>(
  rules: Rules,
  updates: readonly T[] | null | undefined,
): T[] {
  return (updates ?? []).filter((u) => (
    isAllowedSender(rules.telegramAllowedChats, rules.telegramAllowGroups, u?.chat_id, u?.from_id, u?.chat_type).commands
  ));
}

/** The chat a terminal mirrors to, or '' (nothing is sent) when that chat is not allowed. */
export function telegramMirrorTarget(rules: Rules, chatId: string | null | undefined): string {
  return isAllowedSender(rules.telegramAllowedChats, rules.telegramAllowGroups, chatId, null, null).mirror ? idText(chatId) : '';
}

/** Read the list from the config file: bad rows are dropped, and only an explicit `true` allows commands. */
export function normalizeTelegramAllowedChats(raw: unknown): TelegramAllowedChat[] {
  const out: TelegramAllowedChat[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const chatId = idText(r.chatId as Id);
    if (!chatId || out.some((c) => c.chatId === chatId)) continue;
    const row: TelegramAllowedChat = { chatId, label: typeof r.label === 'string' ? r.label : '', commands: r.commands === true };
    if (Array.isArray(r.allowedUserIds)) row.allowedUserIds = r.allowedUserIds.map(idText).filter(Boolean);
    out.push(row);
  }
  return out;
}

/**
 * Add a chat the person at the computer picked: a private chat may send commands, a group may
 * not until that is allowed in Settings. A chat already listed keeps its row.
 */
export function allowTelegramChat(allowed: TelegramAllowedChat[], chatId: Id, label = ''): TelegramAllowedChat[] {
  const id = idText(chatId);
  if (!id || allowed.some((c) => c.chatId === id)) return allowed;
  return [...allowed, { chatId: id, label, commands: !isGroupId(id) }];
}

type LinkedProject = {
  telegramChatId?: string | null;
  terminals?: ReadonlyArray<{ telegramChatId?: string | null }> | null;
};

/**
 * May this window move the linked chats now? The move is marked as done for good, so it must
 * only see the user's real project list:
 * - the Broker Harness window mounts the same App with its own, older copy of the config;
 * - after a failed read of the saved projects the list may be empty or out of date;
 * - a debug build has its own project database but shares config.json with the installed app,
 *   so it would use up the installed app's move.
 */
export function telegramMigrationDue(at: {
  mainWindow: boolean;
  projectsLoaded: boolean;
  projectsDegraded: boolean;
  debugBuild: boolean;
}): boolean {
  return at.mainWindow && at.projectsLoaded && !at.projectsDegraded && !at.debugBuild;
}

/**
 * One-time move of the chats already linked to projects and tabs into the allowlist. Returns
 * the `config.agent` fields to change, or null when it already ran.
 *
 * Before the allowlist, any chat could link itself (`/project <name>` from the chat), so a link
 * does not prove the user made it: every moved chat arrives without commands, and the user is
 * asked to review the list. If remote control was on, it is turned off once for the same reason.
 */
export function migrateTelegramAccess(
  agent: TelegramAccessConfig & { telegramRemoteControl: boolean },
  projects: readonly LinkedProject[],
): (Pick<TelegramAccessConfig, 'telegramAllowedChats' | 'telegramAccessMigrated'>
  & Partial<Pick<typeof agent, 'telegramRemoteControl' | 'telegramRemoteTurnedOff' | 'telegramReviewMigratedChats'>>) | null {
  if (agent.telegramAccessMigrated) return null;
  const before = agent.telegramAllowedChats;
  let allowed = before;
  for (const project of projects) {
    for (const linked of [project, ...(project.terminals ?? [])]) allowed = allowTelegramChat(allowed, linked.telegramChatId);
  }
  const moved = allowed.slice(before.length).map((row) => ({ ...row, commands: false }));
  return {
    telegramAllowedChats: [...before, ...moved],
    telegramAccessMigrated: true,
    ...(moved.length > 0 ? { telegramReviewMigratedChats: true } : {}),
    ...(agent.telegramRemoteControl ? { telegramRemoteControl: false, telegramRemoteTurnedOff: true } : {}),
  };
}

/**
 * Settings saves its whole copy of `config.agent` when it closes. That copy can be older than
 * the config (the move above, the connect-chat window), so the access fields come from `current`.
 */
export function keepTelegramAccess<T extends TelegramAccessConfig & { telegramRemoteControl: boolean }>(current: T, next: T): T {
  return {
    ...next,
    telegramAllowedChats: current.telegramAllowedChats,
    telegramAllowGroups: current.telegramAllowGroups,
    telegramRemoteControl: current.telegramRemoteControl,
    telegramAccessMigrated: current.telegramAccessMigrated,
    telegramReviewMigratedChats: current.telegramReviewMigratedChats,
    telegramRemoteTurnedOff: current.telegramRemoteTurnedOff,
  };
}
