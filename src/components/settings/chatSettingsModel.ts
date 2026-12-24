/**
 * Decisions of the Discord and Slack settings screens (ChatSettings.tsx), without React.
 * Every function that changes settings takes the current `config.agent` and returns only the keys
 * to change, so it can run inside a functional `updateConfig`. Who may do what is decided by
 * src/terminal/chatAccess.ts, not here.
 */

import type { AgentConfig } from '../../config/schema';
import {
  hasCommander,
  isChatChannelId,
  isChatUserId,
  keepChatAccess,
  type ChatAllowedChannel,
  type ChatService,
} from '../../terminal/chatAccess';

/** The switches App.tsx keeps its own copy of (`agentSettings`). */
export type ChatSwitches = Pick<AgentConfig, 'discordEnabled' | 'discordRemoteControl' | 'slackEnabled' | 'slackRemoteControl'>;
export type ChatAgent = ChatSwitches & Pick<AgentConfig, 'discordAllowedChannels' | 'slackAllowedChannels'>;
export type ChatPatch = Partial<ChatAgent>;

export interface ChatProject {
  id: string;
  displayName: string;
  discordChannelId?: string;
  slackChannelId?: string;
  /** Its open tabs. A tab gets its channel by a command from that channel. */
  tabs?: readonly ChatTab[];
}
export interface ChatTab {
  name: string;
  discordChannelId?: string;
  slackChannelId?: string;
}
export type ChatProjectLink = Pick<ChatProject, 'discordChannelId' | 'slackChannelId'>;

const KEYS = {
  discord: { enabled: 'discordEnabled', remoteControl: 'discordRemoteControl', channels: 'discordAllowedChannels', link: 'discordChannelId' },
  slack: { enabled: 'slackEnabled', remoteControl: 'slackRemoteControl', channels: 'slackAllowedChannels', link: 'slackChannelId' },
} as const;

export function readChat(service: ChatService, agent: ChatAgent): { enabled: boolean; remoteControl: boolean; channels: ChatAllowedChannel[] } {
  const k = KEYS[service];
  return { enabled: agent[k.enabled], remoteControl: agent[k.remoteControl], channels: agent[k.channels] };
}

export const setEnabled = (service: ChatService, on: boolean): ChatPatch => ({ [KEYS[service].enabled]: on });
export const setRemoteControl = (service: ChatService, on: boolean): ChatPatch => ({ [KEYS[service].remoteControl]: on });

/** Without a token nothing works, and a later token (maybe another bot) must not start with remote control on. */
export const tokenCleared = (service: ChatService): ChatPatch => ({ ...setEnabled(service, false), ...setRemoteControl(service, false) });

const setChannels = (service: ChatService, channels: ChatAllowedChannel[]): ChatPatch => ({ [KEYS[service].channels]: channels });

function changeRow(service: ChatService, agent: ChatAgent, channelId: string, change: (row: ChatAllowedChannel) => ChatAllowedChannel): ChatPatch {
  return setChannels(service, readChat(service, agent).channels.map((row) => (row.channelId === channelId ? change(row) : row)));
}

export type AddProblem = 'invalid' | 'listed';

/** `dm`: a Slack direct message. chatAccess.ts knows its id, but direct messages are not supported yet. */
export function addChannelProblem(service: ChatService, agent: ChatAgent, channelId: string): AddProblem | 'dm' | null {
  if (!isChatChannelId(service, channelId)) return 'invalid';
  if (service === 'slack' && channelId.trim().startsWith('D')) return 'dm';
  return readChat(service, agent).channels.some((row) => row.channelId === channelId.trim()) ? 'listed' : null;
}

/** A new channel cannot command: the switch and the people are separate choices. */
export function addChannel(service: ChatService, agent: ChatAgent, channelId: string, label = ''): ChatPatch {
  if (addChannelProblem(service, agent, channelId)) return {};
  const name = label.trim();
  return setChannels(service, [
    ...readChat(service, agent).channels,
    { channelId: channelId.trim(), ...(name ? { label: name } : {}), commands: false, allowedUserIds: [] },
  ]);
}

export function removeChannel(service: ChatService, agent: ChatAgent, channelId: string): ChatPatch {
  return setChannels(service, readChat(service, agent).channels.filter((row) => row.channelId !== channelId));
}

export function setChannelLabel(service: ChatService, agent: ChatAgent, channelId: string, label: string): ChatPatch {
  return changeRow(service, agent, channelId, (row) => ({ ...row, label: label.trim() || undefined }));
}

export function setChannelCommands(service: ChatService, agent: ChatAgent, channelId: string, on: boolean): ChatPatch {
  return changeRow(service, agent, channelId, (row) => ({ ...row, commands: on }));
}

export function addUserProblem(service: ChatService, row: ChatAllowedChannel, userId: string): AddProblem | null {
  if (!isChatUserId(service, userId)) return 'invalid';
  return row.allowedUserIds.includes(userId.trim()) ? 'listed' : null;
}

export function addUser(service: ChatService, agent: ChatAgent, channelId: string, userId: string): ChatPatch {
  return changeRow(service, agent, channelId, (row) => (
    addUserProblem(service, row, userId) ? row : { ...row, allowedUserIds: [...row.allowedUserIds, userId.trim()] }
  ));
}

export function removeUser(service: ChatService, agent: ChatAgent, channelId: string, userId: string): ChatPatch {
  return changeRow(service, agent, channelId, (row) => ({ ...row, allowedUserIds: row.allowedUserIds.filter((id) => id !== userId) }));
}

export const projectChannel = (service: ChatService, project: ChatProject): string => project[KEYS[service].link] ?? '';

/** Several projects may share a channel: for Slack, the link is also the project's Hub feed channel. */
export function linkedProjects<P extends ChatProject>(service: ChatService, projects: readonly P[], channelId: string): P[] {
  return projects.filter((p) => projectChannel(service, p) === channelId);
}

/** The update that links one project to a channel ('' = unlinks it). Other projects keep their link. */
export const projectLink = (service: ChatService, channelId: string): ChatProjectLink => ({ [KEYS[service].link]: channelId || undefined });

/**
 * Where the pollers in App.tsx type a command from this channel: the first tab linked to it, else
 * the current tab of the first linked project. null = linked to nothing, so the channel is not read.
 */
export function commandTarget(service: ChatService, projects: readonly ChatProject[], channelId: string): { project: ChatProject; tab?: ChatTab; hasTerminal: boolean } | null {
  for (const project of projects) {
    const tab = project.tabs?.find((x) => x[KEYS[service].link] === channelId);
    if (tab) return { project, tab, hasTerminal: true };
  }
  const project = linkedProjects(service, projects, channelId)[0];
  return project ? { project, hasTerminal: !!project.tabs?.length } : null;
}

/** Projects linked to a channel that is not on the list: no commands are taken from there. */
export function unlistedLinks<P extends ChatProject>(service: ChatService, agent: ChatAgent, projects: readonly P[]): P[] {
  const { channels } = readChat(service, agent);
  return projects.filter((p) => {
    const id = projectChannel(service, p);
    return !!id && !channels.some((row) => row.channelId === id);
  });
}

/**
 * What the poller in App.tsx does with these settings. `count`: the channels it reads;
 * `noTerminal`: those among them whose commands are dropped because no terminal is open.
 */
export function chatStatus(
  service: ChatService,
  agent: ChatAgent,
  projects: readonly ChatProject[],
  hasToken: boolean,
): { kind: 'noToken' | 'off' | 'remoteOff' | 'nothing' | 'reading'; count: number; noTerminal: number } {
  const { enabled, remoteControl, channels } = readChat(service, agent);
  const idle = { count: 0, noTerminal: 0 };
  if (!hasToken) return { kind: 'noToken', ...idle };
  if (!enabled) return { kind: 'off', ...idle };
  if (!remoteControl) return { kind: 'remoteOff', ...idle };
  const targets = channels.filter(hasCommander).flatMap((row) => commandTarget(service, projects, row.channelId) ?? []);
  return { kind: targets.length > 0 ? 'reading' : 'nothing', count: targets.length, noTerminal: targets.filter((x) => !x.hasTerminal).length };
}

/**
 * Settings saves its whole copy of `config.agent` when it closes; everything these screens write
 * must come from the current config instead, or the change would be undone by that save.
 */
export function keepChatSettings<T extends ChatAgent>(current: ChatAgent, next: T): T {
  return {
    ...keepChatAccess(current, next),
    discordEnabled: current.discordEnabled,
    discordRemoteControl: current.discordRemoteControl,
    slackEnabled: current.slackEnabled,
    slackRemoteControl: current.slackRemoteControl,
  };
}

/** Error text that may be shown: never with the bot token. */
export function chatErrorText(error: unknown, token: string): string {
  const text = error instanceof Error ? error.message : String(error);
  return token ? text.split(token).join('***') : text;
}
