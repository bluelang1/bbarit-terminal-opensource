/**
 * Slack mirroring — thin wrapper around remoteMirror.ts
 */

import { invoke } from '@tauri-apps/api/core';
import {
  flushRemoteScreen,
  enqueueRemoteOutput,
  enqueueRemoteCommand,
  noteRemoteAgentState,
  type RemotePlatformConfig,
} from './remoteMirror';
import { currentChatMirrorLink, inCodeBlock, sendMirrored, splitLongScreen } from './chatMirror';

/** Sends only while the tab mirrors to that channel. False when the message should have gone out and did not. */
export const slackSendBestEffort = (text: string, channelId?: string, terminalId?: string): Promise<boolean> =>
  sendMirrored('slack', terminalId, text, channelId, (botToken, channel, t) => invoke('slack_send_message', { botToken, channel, text: t }));

const slackConfig: RemotePlatformConfig = {
  maxChunkSize: 3880, // with the code block still under the 3900 where the host splits a message
  sendFn: slackSendBestEffort,
  stateKey: 'slack',
  minGapMs: 30_000, // people read the channel: a program that repaints must not fill it
  link: (terminalId) => currentChatMirrorLink('slack', terminalId),
  format: inCodeBlock,
  split: splitLongScreen,
};

export const flushSlackScreen = (terminalId: string) =>
  flushRemoteScreen(terminalId, slackConfig);

export const enqueueSlackOutput = (terminalId: string, chunk: string) =>
  enqueueRemoteOutput(terminalId, chunk, slackConfig);

export const enqueueSlackCommand = (terminalId: string, data: string) =>
  enqueueRemoteCommand(terminalId, data, slackConfig);

export const noteSlackAgentState = (terminalId: string, agentState: string) =>
  noteRemoteAgentState(terminalId, agentState, slackConfig);
