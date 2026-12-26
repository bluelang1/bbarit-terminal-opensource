/**
 * Which Discord / Slack channel a terminal's screen and commands are mirrored to. Pure: the saved
 * links and the settings come in, chatMirror.ts asks at every output and again at every send. The
 * Telegram counterpart is `telegramMirrorTarget` (telegramAccess.ts).
 */

import { chatSendTarget, type ChatAccessConfig, type ChatMirrorConfig, type ChatService } from './chatAccess';
import { tabsByChat, type ChatLinks } from './chatLinks';
import { redactSecrets } from './remoteMirror';

/** The `config.agent` fields that decide it. */
export type ChatMirrorRules = ChatAccessConfig & ChatMirrorConfig
  & Record<`${ChatService}${'Enabled' | 'MirrorCommands' | 'MirrorOutput'}`, boolean>;

export interface ChatMirrorProject {
  icon: string;
  displayName: string;
  terminals: (ChatLinks & { id: string; name: string })[];
}

export interface ChatMirrorLink {
  enabled: boolean;
  mirrorCommands: boolean;
  mirrorOutput: boolean;
  label: string;
  channelId: string;
}

const LABEL_MAX_CHARS = 100;

/**
 * The label stands above the code block, so it must stay one line and not open a block itself. A
 * tab can be named after a command, so secrets are hidden, before the cut; half a character that
 * the cut leaves is dropped.
 */
const plainLabel = (names: string): string => redactSecrets(names.replace(/`/g, "'").replace(/\s+/g, ' ').trim())
  .slice(0, LABEL_MAX_CHARS)
  .replace(/\p{Surrogate}/gu, '');

/** The channel, or '' (nothing is mirrored) unless the integration is on and it is on both lists. */
export function chatMirrorTarget(service: ChatService, rules: ChatMirrorRules, channelId: string | null | undefined): string {
  if (!rules[`${service}Enabled`]) return '';
  const id = chatSendTarget(service, rules, channelId);
  return id && rules[`${service}MirrorChannels`].includes(id) ? id : '';
}

/** Where this terminal mirrors to. Only the tab's own link counts, not its project's. */
export function chatMirrorLink(
  service: ChatService,
  rules: ChatMirrorRules,
  projects: readonly ChatMirrorProject[],
  terminalId: string,
): ChatMirrorLink | undefined {
  // Asked for every chunk of output: leave early while nobody opted in.
  if (!rules[`${service}Enabled`] || rules[`${service}MirrorChannels`].length === 0) return undefined;
  for (const [channelId, { project, terminal }] of tabsByChat(projects, `${service}ChannelId`)) {
    if (terminal.id !== terminalId) continue;
    const target = chatMirrorTarget(service, rules, channelId);
    if (!target) return undefined;
    return {
      enabled: true,
      mirrorCommands: rules[`${service}MirrorCommands`],
      mirrorOutput: rules[`${service}MirrorOutput`],
      label: plainLabel(`${project.icon} ${project.displayName} / ${terminal.name}`),
      channelId: target,
    };
  }
  return undefined;
}
