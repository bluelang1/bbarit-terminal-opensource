/**
 * Discord mirroring — thin wrapper around remoteMirror.ts
 */

import { invoke } from '@tauri-apps/api/core';
import {
  flushRemoteScreen,
  enqueueRemoteOutput,
  enqueueRemoteCommand,
  type RemotePlatformConfig,
} from './remoteMirror';
import { currentChatMirrorLink, inCodeBlock, sendMirrored } from './chatMirror';

/** Sends only to a channel that may receive mirrored text. False when the message should have gone out and did not. */
export const discordSendBestEffort = (text: string, channelId?: string): Promise<boolean> =>
  sendMirrored('discord', text, channelId, (botToken, channel, t) => invoke('discord_send_message', { botToken, channelId: channel, text: t }));

const discordConfig: RemotePlatformConfig = {
  maxChunkSize: 1950, // with the code block still under the 2000 where Discord's limit and the host's split are
  sendFn: discordSendBestEffort,
  stateKey: 'discord',
  link: (terminalId) => currentChatMirrorLink('discord', terminalId),
  format: inCodeBlock,
};

export const flushDiscordScreen = (terminalId: string) =>
  flushRemoteScreen(terminalId, discordConfig);

export const enqueueDiscordOutput = (terminalId: string, chunk: string) =>
  enqueueRemoteOutput(terminalId, chunk, discordConfig);

export const enqueueDiscordCommand = (terminalId: string, data: string) =>
  enqueueRemoteCommand(terminalId, data, discordConfig);
