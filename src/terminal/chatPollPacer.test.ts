import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatService } from './chatAccess';
import { chatPacerByToken, createChatPollPacer, startChatPolling } from './chatPollPacer';

const limited = (retry_after_ms: number, global = false) => ({ kind: 'rate_limited', retry_after_ms, global, message: 'limit' });

/** Polls like App.tsx, on a clock of its own. `answer` returns the result or throws; every read is logged. */
function run(service: ChatService, answer: (channel: string, at: number) => unknown = () => ({})) {
  let clock = 0;
  const pacer = createChatPollPacer(service, () => clock);
  const reads: Array<[string, number]> = [];
  return {
    pacer,
    reads,
    times: (channel: string) => reads.filter(([c]) => c === channel).map(([, at]) => at),
    async until(end: number, channels: string[], readMs = 0) {
      while (clock < end) {
        for (const channel of pacer.turns(channels)) {
          reads.push([channel, clock]);
          await pacer.call(channel, async () => {
            const at = clock;
            clock += readMs;
            return answer(channel, at);
          }).catch(() => {});
        }
        clock += pacer.waitMs(channels);
      }
    },
  };
}
const names = (n: number) => Array.from({ length: n }, (_, i) => `ch${i + 1}`);
const perMinute = (reads: Array<[string, number]>) => Math.max(...reads.map(([, from]) => reads.filter(([, at]) => at >= from && at < from + 60_000).length));

describe('without a rate limit', () => {
  it.each(['discord', 'slack'] as const)('%s: each channel is read every 3 s, as before', async (service) => {
    const r = run(service);
    await r.until(12_000, ['a']);
    expect(r.times('a')).toEqual([0, 3000, 6000, 9000]);
  });

  it('Slack: many channels together stay under 50 calls a minute, and take turns', async () => {
    for (const n of [2, 3, 10]) {
      const r = run('slack');
      await r.until(180_000, names(n), 100);
      expect(perMinute(r.reads)).toBeLessThanOrEqual(41);
      const counts = names(n).map((c) => r.times(c).length);
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    }
  });

  it('Discord: no invented limit, every channel is read every 3 s', async () => {
    const r = run('discord');
    await r.until(9000, names(10));
    for (const c of names(10)) expect(r.times(c)).toEqual([0, 3000, 6000]);
  });
});

describe('after a 429', () => {
  it('Slack: no channel is read before the given time, then it goes on', async () => {
    const r = run('slack', (_, at) => { if (at === 0) throw limited(30_000); });
    await r.until(40_000, ['a', 'b']);
    expect(r.reads.slice(0, 3)).toEqual([['a', 0], ['a', 30_000], ['b', 31_500]]);
  });

  it('Slack at one call a minute: one refused call per wait, and no channel is left out', async () => {
    let free = 0;
    const got: string[] = [];
    const r = run('slack', (channel, at) => {
      if (at < free) throw limited(free - at);
      free = at + 60_000;
      got.push(channel);
    });
    await r.until(600_000, ['a', 'b']);
    expect(r.reads.length).toBeLessThanOrEqual(21);
    expect(got.slice(0, 4)).toEqual(['a', 'b', 'a', 'b']);
  });

  it('Discord: only that channel waits, unless the limit is global', async () => {
    const one = run('discord', (c, at) => { if (c === 'a' && at === 0) throw limited(10_000); });
    await one.until(12_000, ['a', 'b']);
    expect(one.times('a')).toEqual([0, 10_000]);
    expect(one.times('b')).toEqual([0, 3000, 6000, 9000]);

    const all = run('discord', (c, at) => { if (c === 'a' && at === 0) throw limited(10_000, true); });
    await all.until(12_000, ['a', 'b']);
    expect(all.reads).toEqual([['a', 0], ['a', 10_000], ['b', 10_000]]);
  });

  it('Discord: a channel whose calls are used up waits, without a 429', async () => {
    const r = run('discord', (c, at) => (c === 'a' && at === 0 ? { read_again_after_ms: 8000 } : {}));
    await r.until(12_000, ['a', 'b']);
    expect(r.times('a')).toEqual([0, 8000, 11_000]);
    expect(r.times('b')).toEqual([0, 3000, 6000, 9000]);
  });

  it('another error changes nothing: read again 3 s later', async () => {
    const r = run('slack', () => { throw { kind: 'failed', message: 'HTTP 500' }; });
    await r.until(9000, ['a']);
    expect(r.times('a')).toEqual([0, 3000, 6000]);
  });

  it('the caller still gets the result or the error', async () => {
    const pacer = createChatPollPacer('slack', () => 0);
    await expect(pacer.call('a', async () => 'x')).resolves.toBe('x');
    await expect(pacer.call('a', async () => { throw limited(5); })).rejects.toEqual(limited(5));
  });
});

it('the wait is looked at again within 3 s, for a channel linked meanwhile', () => {
  const pacer = createChatPollPacer('discord', () => 0);
  expect(pacer.waitMs([])).toBe(3000);
  void pacer.call('a', async () => ({ read_again_after_ms: 60_000 }));
  expect([...pacer.turns(['b'])]).toEqual(['b']);
  expect(pacer.waitMs(['b'])).toBe(3000);
});

it('a restart with the same bot keeps the wait; another bot starts fresh', async () => {
  const byToken = chatPacerByToken('slack', () => 0);
  const pacer = byToken('tok-of-t1');
  await pacer.call('a', async () => { throw limited(60_000); }).catch(() => {});
  expect(byToken('tok-of-t1')).toBe(pacer);
  expect([...byToken('tok-of-t1').turns(['a'])]).toEqual([]);
  expect([...byToken('tok-of-t2').turns(['a'])]).toEqual(['a']);
});

// App.tsx is too large to mount in a test.
it('App.tsx reads channels only through the pacer', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  for (const [service, Output] of [['discord', 'DiscordGetMessagesOutput'], ['slack', 'SlackGetMessagesOutput']]) {
    expect(app).toContain(`const pacer = ${service}PacerRef.current(${service}BotToken);`);
    expect(app.split(`invoke<${Output}>(`)).toHaveLength(2);
    expect(app).toContain(`pacer.call(channelId, () => invoke<${Output}>('${service}_get_messages'`);
    expect(app).toContain(`pacer.waitMs(${service}CursorsRef.current.channels(`);
  }
  expect(app.split('for (const channelId of pacer.turns(channelIds)) {')).toHaveLength(3);
  expect(app.split('startChatPolling(pollOnce, ')).toHaveLength(3);
});

describe('startChatPolling', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('polls at once, waits after each poll ends, never spins, and stops', async () => {
    const ends: Array<() => void> = [];
    const poll = vi.fn(() => new Promise<void>((resolve) => { ends.push(resolve); }));
    const waitMs = vi.fn(() => 0);
    const stop = startChatPolling(poll, waitMs);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poll).toHaveBeenCalledTimes(1);

    ends[0]();
    await vi.advanceTimersByTimeAsync(99);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);

    stop();
    ends[1]();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poll).toHaveBeenCalledTimes(2);

    const stopBefore = startChatPolling(async () => { poll(); }, () => 3000);
    await vi.advanceTimersByTimeAsync(10);
    stopBefore();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poll).toHaveBeenCalledTimes(3);
  });
});
