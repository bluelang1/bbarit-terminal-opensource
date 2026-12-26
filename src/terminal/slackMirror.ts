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

/** Sends only to an allowed channel (chatAccess.ts). */
export const slackSendBestEffort = (text: string, channelId?: string) => {
  const t = (text || '').trim();
  if (!t) return;
  const channel = chatSendTarget('slack', getConfigSnapshot().agent, channelId);
  if (!channel) return;
  kvGet('octo-slack-bot-token').then(raw => {
    const botToken = (raw || '').trim();
    if (!botToken) return;
    invoke('slack_send_message', { botToken, channel, text: t }).catch((e) => reportChatSendFailure('slack', e));
  }).catch(() => {});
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
