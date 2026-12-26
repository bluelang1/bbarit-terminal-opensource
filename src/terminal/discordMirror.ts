/**
 * Discord mirroring — thin wrapper around remoteMirror.ts
 */

import { invoke } from '@tauri-apps/api/core';
import {
  flushRemoteScreen,
  enqueueRemoteOutput,
  type RemotePlatformConfig,
} from './remoteMirror';
import { kvGet } from '../hooks/useKV';
import { getConfigSnapshot } from '../config/ConfigContext';
import { chatSendTarget } from './chatAccess';
import { reportChatSendFailure } from './chatSendFailure';

/** Sends only to an allowed channel (chatAccess.ts). */
export const discordSendBestEffort = (text: string, channelId?: string) => {
  const t = (text || '').trim();
  if (!t) return;
  const channel = chatSendTarget('discord', getConfigSnapshot().agent, channelId);
  if (!channel) return;
  kvGet('octo-discord-bot-token').then(raw => {
    const botToken = (raw || '').trim();
    if (!botToken) return;
    invoke('discord_send_message', { botToken, channelId: channel, text: t }).catch((e) => reportChatSendFailure('discord', e));
  }).catch(() => {});
};

const discordConfig: RemotePlatformConfig = {
  maxChunkSize: 1950,
  sendFn: discordSendBestEffort,
  stateKey: 'discord',
};

export const flushDiscordScreen = (terminalId: string) =>
  flushRemoteScreen(terminalId, discordConfig);

export const enqueueDiscordOutput = (terminalId: string, chunk: string) =>
  enqueueRemoteOutput(terminalId, chunk, discordConfig);
