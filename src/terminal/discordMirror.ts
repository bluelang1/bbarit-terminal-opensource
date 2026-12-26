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

/** Sends only to an allowed channel (chatAccess.ts). False when the message should have gone out and did not. */
export const discordSendBestEffort = async (text: string, channelId?: string): Promise<boolean> => {
  const t = (text || '').trim();
  if (!t) return true;
  const channel = chatSendTarget('discord', getConfigSnapshot().agent, channelId);
  if (!channel) return true;
  try {
    const botToken = ((await kvGet('octo-discord-bot-token')) || '').trim();
    if (botToken) await invoke('discord_send_message', { botToken, channelId: channel, text: t });
    return true;
  } catch (e) {
    reportChatSendFailure('discord', e);
    return false;
  }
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
