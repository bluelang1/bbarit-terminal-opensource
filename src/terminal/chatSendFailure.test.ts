import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onChatLimitNotice } from './chatLimitNotice';
import { reportChatSendFailure } from './chatSendFailure';

const limited = { kind: 'rate_limited', retry_after_ms: 30_000, global: false, message: 'Not sent (0 of 1 parts went out).' };

describe('a message that was not sent because of a rate limit', () => {
  const seen: string[] = [];
  let off = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(120_000);
    seen.length = 0;
    off = onChatLimitNotice((notice) => seen.push(notice.service));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    off();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('is logged every time and shown once a minute per service', () => {
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    for (let i = 0; i < 3; i++) reportChatSendFailure('slack', limited);
    reportChatSendFailure('discord', limited);
    expect(seen).toEqual(['slack', 'discord']);
    expect(console.warn).toHaveBeenCalledTimes(4);
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 1, 1));
    reportChatSendFailure('slack', limited);
    expect(seen).toEqual(['slack', 'discord', 'slack']);
  });

  it('so is one that the full queue refused', () => {
    vi.setSystemTime(Date.UTC(2026, 0, 3));
    reportChatSendFailure('slack', { kind: 'busy', message: 'Not sent: too many Slack messages are waiting for this channel.' });
    expect(seen).toEqual(['slack']);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('other failures stay silent, as before', () => {
    vi.setSystemTime(Date.UTC(2026, 0, 2));
    for (const error of [{ kind: 'failed', message: 'HTTP 403' }, 'text', new Error('x'), null, undefined]) reportChatSendFailure('slack', error);
    expect(seen).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

it('every sender reports it', () => {
  const read = (path: string) => readFileSync(path, 'utf8');
  for (const [path, service] of [
    ['src/App.tsx', 'discord'],
    ['src/App.tsx', 'slack'],
    ['src/pm2/pm2Commands.ts', 'slack'],
  ]) {
    const [, after] = read(path).split(`invoke('${service}_send_message'`);
    expect(after.slice(0, 200), `${path} ${service}`).toContain(`reportChatSendFailure('${service}', e`);
  }
  // The two mirrors send through one function, which reports.
  for (const service of ['discord', 'slack']) {
    const [before] = read(`src/terminal/${service}Mirror.ts`).split(`invoke('${service}_send_message'`);
    expect(before.slice(-120), service).toContain(`sendMirrored('${service}', `);
  }
  expect(read('src/terminal/chatMirror.ts')).toContain('reportChatSendFailure(service, e);');
});
