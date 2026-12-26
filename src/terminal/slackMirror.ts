/**
 * Slack mirroring — thin wrapper around remoteMirror.ts
 */

import { invoke } from '@tauri-apps/api/core';
import {
  flushRemoteScreen,
  enqueueRemoteOutput,
  enqueueRemoteCommand,
  type RemotePlatformConfig,
} from './remoteMirror';
import { kvGet } from '../hooks/useKV';
import { getConfigSnapshot } from '../config/ConfigContext';
import { chatSendTarget } from './chatAccess';
import { reportChatSendFailure } from './chatSendFailure';

/** Sends only to an allowed channel (chatAccess.ts). False when the message should have gone out and did not. */
export const slackSendBestEffort = async (text: string, channelId?: string): Promise<boolean> => {
  const t = (text || '').trim();
  if (!t) return true;
  const channel = chatSendTarget('slack', getConfigSnapshot().agent, channelId);
  if (!channel) return true;
  try {
    const botToken = ((await kvGet('octo-slack-bot-token')) || '').trim();
    if (botToken) await invoke('slack_send_message', { botToken, channel, text: t });
    return true;
  } catch (e) {
    reportChatSendFailure('slack', e);
    return false;
  }
};

const slackConfig: RemotePlatformConfig = {
  maxChunkSize: 3900,
  sendFn: slackSendBestEffort,
  stateKey: 'slack',
};

export const flushSlackScreen = (terminalId: string) =>
  flushRemoteScreen(terminalId, slackConfig);

export const enqueueSlackOutput = (terminalId: string, chunk: string) =>
  enqueueRemoteOutput(terminalId, chunk, slackConfig);

export const enqueueSlackCommand = (terminalId: string, data: string) =>
  enqueueRemoteCommand(terminalId, data, slackConfig);
