import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { sendSlackMessage } from './pm2Commands';

describe('sendSlackMessage', () => {
  beforeEach(() => { invoke.mockReset(); });

  // The host escapes the text; a request of its own from here would skip that.
  it('sends through the host command, with the text as typed', async () => {
    invoke.mockResolvedValue(undefined);
    expect(await sendSlackMessage('tok-of-t1', 'C0000001', '<!channel> a & b')).toBe(true);
    expect(invoke.mock.calls).toEqual([
      ['slack_send_message', { botToken: 'tok-of-t1', channel: 'C0000001', text: '<!channel> a & b' }],
    ]);
  });

  it('a refused message is false, not an exception', async () => {
    invoke.mockRejectedValue('Slack API error: channel_not_found');
    expect(await sendSlackMessage('tok-of-t1', 'C0000001', 'hi')).toBe(false);
  });
});
