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
import { currentChatMirrorLink, inCodeBlock, sendMirrored } from './chatMirror';

/** Sends only while the tab mirrors to that channel. False when the message should have gone out and did not. */
export const slackSendBestEffort = (text: string, channelId?: string, terminalId?: string): Promise<boolean> =>
  sendMirrored('slack', terminalId, text, channelId, (botToken, channel, t) => invoke('slack_send_message', { botToken, channel, text: t }));

const slackConfig: RemotePlatformConfig = {
  maxChunkSize: 3880, // with the code block still under the 3900 where the host splits a message
  sendFn: slackSendBestEffort,
  stateKey: 'slack',
  link: (terminalId) => currentChatMirrorLink('slack', terminalId),
  format: inCodeBlock,
};

export const flushSlackScreen = (terminalId: string) =>
  flushRemoteScreen(terminalId, slackConfig);

export const enqueueSlackOutput = (terminalId: string, chunk: string) =>
  enqueueRemoteOutput(terminalId, chunk, slackConfig);

export const enqueueSlackCommand = (terminalId: string, data: string) =>
  enqueueRemoteCommand(terminalId, data, slackConfig);
