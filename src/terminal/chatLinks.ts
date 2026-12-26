/**
 * The links between a project or tab and a Telegram / Discord / Slack chat, as they are written to
 * and read from the saved project list. A link only says where a chat's messages go: whether the
 * chat may command or receive anything is decided when a message is read or sent
 * (telegramAccess.ts, chatAccess.ts), so restoring one grants nothing.
 */

import { isChatChannelId } from './chatAccess';
import { isTelegramChatId } from './telegramAccess';

export interface ChatLinks {
  telegramChatId?: string;
  discordChannelId?: string;
  slackChannelId?: string;
}

const LINK_KEYS = ['telegramChatId', 'discordChannelId', 'slackChannelId'] as const;

const text = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '');

/** The links to save; one that is not set is left out. */
export function chatLinksToSave(from: ChatLinks): ChatLinks {
  const out: ChatLinks = {};
  for (const key of LINK_KEYS) {
    const id = text(from[key]);
    if (id) out[key] = id;
  }
  return out;
}

/**
 * The links of a saved project or tab; anything that is not an id of that service is dropped.
 * Every field is always present, so spreading the result over the saved object removes a bad value.
 */
export function chatLinksFromSaved(saved: unknown): Record<keyof ChatLinks, string | undefined> {
  const raw = (saved && typeof saved === 'object' ? saved : {}) as Record<string, unknown>;
  const read = (key: keyof ChatLinks, isId: (id: string) => boolean) => {
    const id = text(raw[key]);
    return isId(id) ? id : undefined;
  };
  return {
    telegramChatId: read('telegramChatId', isTelegramChatId),
    discordChannelId: read('discordChannelId', (id) => isChatChannelId('discord', id)),
    slackChannelId: read('slackChannelId', (id) => isChatChannelId('slack', id)),
  };
}

interface LinkedProject {
  terminals: (ChatLinks & { id: string })[];
}

/** The tab each chat's messages go to: the first one in list order that has the link. */
export function tabsByChat<P extends LinkedProject>(
  projects: readonly P[],
  key: keyof ChatLinks,
): Map<string, { project: P; terminal: P['terminals'][number] }> {
  const out = new Map<string, { project: P; terminal: P['terminals'][number] }>();
  for (const project of projects) {
    for (const terminal of project.terminals || []) {
      const id = text(terminal[key]);
      if (id && !out.has(id)) out.set(id, { project, terminal });
    }
  }
  return out;
}

/** The same projects with some tabs changed; a project whose tabs all stay is returned as it is. */
function changeTabs<P extends LinkedProject>(projects: P[], change: (tab: P['terminals'][number]) => P['terminals'][number]): P[] {
  return projects.map((p) => {
    const terminals = (p.terminals || []).map(change);
    return terminals.some((t, i) => t !== p.terminals[i]) ? { ...p, terminals } : p;
  });
}

/**
 * Link a chat to a tab. A chat is linked to at most one tab, so every other tab in every project
 * loses its link to that chat: otherwise its messages would keep going to the old tab. Everything
 * that links a tab must go through here. An empty id only unlinks the tab.
 */
export function linkChatToTab<P extends LinkedProject>(projects: P[], key: keyof ChatLinks, chatId: string, tabId: string): P[] {
  const id = text(chatId);
  // The tab may be gone by now: then the chat keeps the link it has.
  if (!projects.some((p) => p.terminals?.some((t) => t.id === tabId))) return projects;
  return changeTabs(projects, (t) => {
    if (t.id === tabId) return { ...t, [key]: id };
    return id && text(t[key]) === id ? { ...t, [key]: '' } : t;
  });
}

/**
 * For a loaded list, where earlier versions could save two tabs with the same chat. The first tab in
 * list order keeps the link: that is the tab the chat's commands went to until now (tabsByChat), so
 * an update does not send them somewhere else. The saved list does not say which link is newer.
 */
export function oneTabPerChat<P extends LinkedProject>(projects: P[]): P[] {
  return LINK_KEYS.reduce((list, key) => {
    const kept = tabsByChat(list, key);
    return changeTabs(list, (t) => {
      const id = text(t[key]);
      return id && kept.get(id)?.terminal !== t ? { ...t, [key]: undefined } : t;
    });
  }, projects);
}
