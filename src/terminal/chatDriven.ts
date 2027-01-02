// The tabs that a Telegram / Discord / Slack chat may type into. Automatic approval stays off there:
// nobody at this computer has seen what the agent was asked to do.
import type { ChatAccessConfig } from './chatAccess';
import type { ChatLinks } from './chatLinks';
import type { TelegramAccessConfig } from './telegramAccess';

type Switches = Record<`${'telegram' | 'discord' | 'slack'}${'Enabled' | 'RemoteControl'}`, boolean>;
export type ChatDrivenConfig = Switches & ChatAccessConfig
  & Pick<TelegramAccessConfig, 'telegramAllowedChats' | 'telegramAllowGroups'>;

interface ProjectWithLinks extends ChatLinks {
  terminals: readonly (ChatLinks & { id: string })[];
}

/** The chats of each service that somebody may send commands from now. */
function commandingChats(agent: ChatDrivenConfig): Record<keyof ChatLinks, Set<string>> {
  const channels = (isOn: boolean, rows: ChatAccessConfig['discordAllowedChannels']) => new Set(
    isOn ? rows.filter((row) => row.commands && row.allowedUserIds.length > 0).map((row) => row.channelId) : [],
  );
  const telegram = agent.telegramEnabled && agent.telegramRemoteControl ? agent.telegramAllowedChats : [];
  return {
    telegramChatId: new Set(telegram.filter((row) => (
      row.commands && !row.needsReview
      && (!row.chatId.startsWith('-') || (agent.telegramAllowGroups && !!row.allowedUserIds?.length))
    )).map((row) => row.chatId)),
    discordChannelId: channels(agent.discordEnabled && agent.discordRemoteControl, agent.discordAllowedChannels),
    slackChannelId: channels(agent.slackEnabled && agent.slackRemoteControl, agent.slackAllowedChannels),
  };
}

/** Their ids. A chat that is linked to a whole project types into its active tab, so all of them count. */
export function chatDrivenTabs(projects: readonly ProjectWithLinks[], agent: ChatDrivenConfig): string[] {
  const chats = commandingChats(agent);
  const isDriven = (links: ChatLinks) => (Object.keys(chats) as (keyof ChatLinks)[])
    .some((key) => chats[key].has(String(links[key] ?? '').trim()));
  return projects.flatMap((project) => {
    const all = isDriven(project);
    return (project.terminals ?? []).filter((tab) => all || isDriven(tab)).map((tab) => tab.id);
  });
}
