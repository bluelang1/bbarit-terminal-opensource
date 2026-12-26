import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../config/schema';
import { de } from '../i18n/de';
import { en } from '../i18n/en';
import { es } from '../i18n/es';
import { fr } from '../i18n/fr';
import { it as italian } from '../i18n/it';
import { ja } from '../i18n/ja';
import { ko } from '../i18n/ko';
import { zh } from '../i18n/zh';
import { isProtectedConfigPath, keepProtectedConfig } from './agentBoardStorage';
import { DEFAULT_CHAT_ACCESS, MAX_COMMAND_AGE_MS, chatMayCommand, chatSendTarget, createChatCursors, keepChatAccess, type ChatAccessConfig, type ChatService } from './chatAccess';
import { chatDirectMessages, createDirectMessages, currentChatAccess } from './chatDirectMessages';
import { chatLimitToast, onChatLimitNotice, reportDirectMessageRefused, reportDirectMessagesOverCap, type ChatLimitNotice } from './chatLimitNotice';
import { linkChatToTab } from './chatLinks';
import { createChatPollPacer } from './chatPollPacer';

const mocks = vi.hoisted(() => ({ agent: {} as Record<string, unknown> }));
vi.mock('../config/ConfigContext', () => ({ getConfigSnapshot: () => ({ agent: mocks.agent }) }));

const ME = 'U0000001';
const YOU = 'U0000002';
const READER = 'U0000003';
const STRANGER = 'U0000009';
const DM = { [ME]: 'D0000001', [YOU]: 'D0000002' } as Record<string, string>;

const off: ChatAccessConfig = {
  ...DEFAULT_CHAT_ACCESS,
  slackAllowedChannels: [
    { channelId: 'C0000001', commands: true, allowedUserIds: [ME, YOU] },
    { channelId: 'C0000002', commands: true, allowedUserIds: [ME] },
    { channelId: 'C0000003', commands: false, allowedUserIds: [READER] },
  ],
};
const on: ChatAccessConfig = { ...off, slackDirectMessages: true };
const without = (person: string): ChatAccessConfig => ({
  ...on,
  slackAllowedChannels: on.slackAllowedChannels.map((c) => ({ ...c, allowedUserIds: c.allowedUserIds.filter((u) => u !== person) })),
});

let clock = 0;
let notices: string[] = [];
let asked: string[] = [];
beforeEach(() => { clock = 1_000_000; notices = []; asked = []; });

const start = () => {
  const dms = createDirectMessages('slack', () => clock, {
    refused: (_, person, code) => notices.push(`${person ?? 'bot'} ${code}`),
    overCap: () => notices.push('cap'),
  });
  dms.sync('tok-of-t1');
  return dms;
};
type Dms = ReturnType<typeof start>;
const answer = async (person: string) => DM[person];
/** What the poller does every 3 s, with the openings only. */
const round = async (dms: Dms, access = on, call: (person: string) => Promise<string> = answer) => {
  for (const turn of dms.toOpen(access)) await dms.open(turn, (person) => { asked.push(person); return call(person); });
  clock += 3000;
};
const refusal = (code: string) => ({ kind: 'refused', code, message: 'x' });

describe('who gets a direct message', () => {
  it('nobody by default, and only an explicit true turns it on', async () => {
    for (const value of [undefined, 'true', 1, null, {}]) {
      const { agent } = validateConfig({ agent: { discordDirectMessages: value, slackDirectMessages: value } } as any);
      expect([agent.discordDirectMessages, agent.slackDirectMessages]).toEqual([false, false]);
    }
    expect(validateConfig({ agent: { slackDirectMessages: true } } as any).agent).toMatchObject({ discordDirectMessages: false, slackDirectMessages: true });

    const dms = start();
    await round(dms, off);
    await round(dms, { ...off, discordDirectMessages: true });
    expect(asked).toEqual([]);
  });

  it('only people who may command from a listed channel, each asked once, one at a time', async () => {
    const dms = start();
    expect(dms.toOpen(on)).toHaveLength(1);
    for (let i = 0; i < 5; i++) await round(dms);
    expect(asked).toEqual([ME, YOU]);
    expect(dms.channels(on)).toEqual(['D0000001', 'D0000002']);
  });

  it('openings are at least 3 s apart', async () => {
    const dms = start();
    await dms.open(dms.toOpen(on)[0], answer);
    clock += 2999;
    expect(dms.toOpen(on)).toEqual([]);
    clock += 1;
    expect(dms.toOpen(on)).toHaveLength(1);
  });

  it('neither an agent nor an older copy in Settings may change the switch', () => {
    for (const key of ['discordDirectMessages', 'slackDirectMessages']) {
      expect(isProtectedConfigPath(`agent.${key}`)).toBe(true);
      expect(keepProtectedConfig<unknown>({ agent: { [key]: false } }, { agent: { [key]: true } })).toEqual({ agent: { [key]: false } });
      expect(keepChatAccess({ ...off, [key]: true }, off)).toEqual({ ...off, [key]: true });
    }
  });
});

describe('a direct message is a chat like a channel', () => {
  it('only its own person may command there, and it gets the replies', async () => {
    const dms = start();
    await round(dms);
    await round(dms);
    const access = dms.access(on);
    expect(chatMayCommand('slack', access, 'D0000001', ME)).toBe(true);
    for (const person of [YOU, READER, STRANGER, '']) expect(chatMayCommand('slack', access, 'D0000001', person)).toBe(false);
    expect(chatSendTarget('slack', access, 'D0000001')).toBe('D0000001');
    expect(chatSendTarget('slack', access, 'D0000009')).toBe('');
    // The channels are as before, and the config itself is untouched.
    expect(chatMayCommand('slack', access, 'C0000001', YOU)).toBe(true);
    expect(chatMayCommand('slack', access, 'C0000002', YOU)).toBe(false);
    expect(on.slackAllowedChannels).toHaveLength(3);
    expect(chatSendTarget('slack', on, 'D0000001')).toBe('');
  });

  it('ends at once when the switch goes off or the person is taken off the list', async () => {
    const dms = start();
    await round(dms);
    for (const access of [off, without(ME)]) {
      expect(chatMayCommand('slack', dms.access(access), 'D0000001', ME)).toBe(false);
      expect(chatSendTarget('slack', dms.access(access), 'D0000001')).toBe('');
      expect(dms.channels(access)).toEqual([]);
    }
  });

  it('one that is on the list itself follows its own row', async () => {
    const dms = start();
    await round(dms);
    const listed = { ...on, slackAllowedChannels: [...on.slackAllowedChannels, { channelId: 'D0000001', commands: false, allowedUserIds: [ME] }] };
    expect(chatMayCommand('slack', dms.access(listed), 'D0000001', ME)).toBe(false);
  });

  it('is read without a link; what was sent before the start, or over 2 minutes ago, does not run', async () => {
    const dms = start();
    await round(dms);
    const T = Date.UTC(2026, 0, 1);
    const cursors = createChatCursors('slack', () => T);
    cursors.sync('tok-of-t1');
    expect(cursors.channels(dms.access(on), dms.channels(on))).toEqual(['D0000001']);
    const read = async (access: ChatAccessConfig, ...messages: Array<[user: string, text: string, ageS: number]>) => (await cursors.read('D0000001', () => dms.access(access), async () => ({
      latest_ts: `${T / 1000}.000000`,
      messages: messages.map(([user, text, ageS]) => ({ ts: `${T / 1000 - ageS}.000000`, channel: 'D0000001', user, text })),
    }))).map((m) => m.text);
    expect(await read(on, [ME, 'before the start', 1])).toEqual([]);
    expect(await read(on, [ME, 'old', 121], [STRANGER, 'rm', 1], [ME, '/project 1', 1])).toEqual(['/project 1']);
    expect(await read(without(ME), [ME, 'ls', 1])).toEqual([]);
  });

  it('is linked to one tab, like a channel', () => {
    const projects = [{ terminals: [{ id: 'a', slackChannelId: 'D0000001' }, { id: 'b' }] }];
    expect(linkChatToTab(projects, 'slackChannelId', 'D0000001', 'b')[0].terminals.map((t) => t.slackChannelId)).toEqual(['', 'D0000001']);
  });
});

describe('a direct message that cannot be opened', () => {
  it('refused: one notice per person, and it is not tried again', async () => {
    const dms = start();
    for (let i = 0; i < 100; i++) await round(dms, on, async (person) => { throw refusal(person === ME ? 'user_not_found' : 'cannot_dm_bot'); });
    expect(asked).toEqual([ME, YOU]);
    expect(notices).toEqual([`${ME} user_not_found`, `${YOU} cannot_dm_bot`]);
  });

  it('one person\'s refusal does not keep the others out', async () => {
    const dms = start();
    for (let i = 0; i < 3; i++) await round(dms, on, async (person) => { if (person === ME) throw refusal('50007'); return DM[person]; });
    expect(dms.channels(on)).toEqual(['D0000002']);
  });

  it('is tried again after the switch or the person was off, or with another token', async () => {
    const dms = start();
    const only = without(YOU);
    const fail = async () => { throw refusal('missing_scope'); };
    await round(dms, only, fail);
    await round(dms, { ...only, slackDirectMessages: false }, fail);
    await round(dms, only, fail);
    dms.sync('tok-of-t1');
    await round(dms, only, fail);
    expect(asked).toEqual([ME, ME]);
    dms.sync('tok-of-t2');
    await round(dms, only, fail);
    expect(asked).toEqual([ME, ME, ME]);
  });

  it('offline: again after 1, 2, 4 … at most 15 minutes, without a notice', async () => {
    const dms = start();
    const at: number[] = [];
    const began = clock;
    while (clock - began < 60 * 60_000) await round(dms, without(YOU), async () => { at.push(clock); throw { kind: 'failed', message: 'offline' }; });
    const gaps = at.slice(1).map((t, i) => Math.round((t - at[i]) / 60_000));
    expect(gaps).toEqual([1, 2, 4, 8, 15, 15]);
    expect(notices).toEqual([]);
    // An answer that is not a channel id counts as such a failure.
    const other = start();
    await round(other, on, async () => 'U0000001');
    expect(other.channels(on)).toEqual([]);
  });

  it('refused for the whole bot: one notice for the service, and nobody else is asked', async () => {
    for (const code of ['missing_scope', 'invalid_auth', '401']) {
      asked = [];
      notices = [];
      const dms = start();
      for (let i = 0; i < 10; i++) await round(dms, on, async () => { throw refusal(code); });
      expect(asked).toEqual([ME]);
      expect(notices).toEqual([`bot ${code}`]);
    }
    // Found out only when reading: every open direct message ends.
    notices = [];
    const dms = start();
    for (let i = 0; i < 3; i++) await round(dms);
    for (const channel of ['D0000001', 'D0000002']) dms.failed(channel, refusal('missing_scope'), 'read');
    expect([dms.channels(on), dms.toOpen(on)]).toEqual([[], []]);
    expect(notices).toEqual(['bot missing_scope']);
  });

  it('what comes back after remote control went off is dropped', async () => {
    const dms = start();
    const [turn] = dms.toOpen(on);
    await dms.open(turn, async (person) => { dms.sync(null); return DM[person]; });
    expect(dms.channels(on)).toEqual([]);
    dms.sync('tok-of-t1');
    clock += 3000;
    await dms.open(turn, async () => { dms.sync(null); throw refusal('invalid_auth'); });
    expect(notices).toEqual([]);
  });
});

describe('next to the channels, with the real pacer', () => {
  const MIN = 60_000;
  const LISTED = { slack: 'C0000001', discord: '100000000000000001' };
  const ids = (service: ChatService, kind: 'user' | 'dm', i: number) => (
    service === 'slack' ? `${kind === 'user' ? 'U' : 'D'}${String(i).padStart(7, '0')}` : `${kind === 'user' ? 2 : 3}${String(i).padStart(17, '0')}`
  );

  /**
   * Polls like App.tsx for `ms`, with one listed channel and `more` others. `open` answers or throws;
   * `talks`: did a command come with this read? `fails`: does this read fail, without a rate limit?
   */
  async function simulate(service: ChatService, people: number, ms: number, {
    open = (i: number): string => ids(service, 'dm', i),
    talks = (_channel: string, _at: number): boolean => false,
    fails = (_channel: string, _at: number): boolean => false,
    more = 0,
  } = {}) {
    const others = Array.from({ length: more }, (_, i) => `C1${String(i).padStart(6, '0')}`);
    const users = Array.from({ length: people }, (_, i) => ids(service, 'user', i));
    const config = {
      ...DEFAULT_CHAT_ACCESS,
      [`${service}DirectMessages`]: true,
      [`${service}AllowedChannels`]: [{ channelId: LISTED[service], commands: true, allowedUserIds: users }],
    };
    const dms = createDirectMessages(service, () => clock, {
      refused: (_, person, code) => notices.push(`${person ?? 'bot'} ${code}`),
      overCap: (_, max, left) => notices.push(`cap ${max}, ${left} without`),
    });
    dms.sync('tok-of-t1');
    const pacer = createChatPollPacer(service, () => clock, () => notices.push('late'), dms.pollMs);
    const began = clock;
    const calls: Array<[what: string, at: number]> = [];
    const turns = () => [LISTED[service], ...others, ...dms.channels(config), ...dms.toOpen(config)];
    while (clock - began < ms) {
      for (const turn of pacer.turns(turns())) {
        const at = clock - began;
        if (await dms.open(turn, (person) => pacer.open(async () => {
          calls.push(['open', at]);
          return open(users.indexOf(person));
        }))) continue;
        const read = await pacer.call(turn, async () => {
          if (fails(turn, at)) throw { kind: 'failed', message: 'timeout' };
          calls.push([turn, at]);
          return true;
        }).catch(() => false);
        if (read && talks(turn, at)) dms.heard(turn);
      }
      clock += Math.max(100, pacer.waitMs(turns()));
    }
    const times = (what: string) => calls.filter(([w]) => w === what).map(([, at]) => at);
    /** The longest time between two reads of that channel that worked, from `from` on: how old a command can get before it is read. */
    const longestGap = (channel: string, from = 0) => {
      const at = times(channel).filter((t) => t >= from);
      return Math.max(...at.slice(1).map((t, i) => t - at[i]), ms - at[at.length - 1]);
    };
    return { dms, config, times, longestGap, listedGap: (from = 0) => longestGap(LISTED[service], from) };
  }
  const limit = (retry_after_ms: number, global = false) => () => { throw { kind: 'rate_limited', retry_after_ms, global, message: 'x' }; };

  it.each(['slack', 'discord'] as const)('%s: a rate limit on opening that lasts does not stop the channels', async (service) => {
    const one = await simulate(service, 1, 10 * MIN, { open: limit(30_000) });
    expect(one.listedGap()).toBeLessThanOrEqual(6000);
    expect(one.times('open').map((t) => Math.round(t / MIN))).toEqual([0, 1, 3, 7]);
    // Another person would run into the same limit, so nobody is tried before it is over.
    const ten = await simulate(service, 10, 10 * MIN, { open: limit(90_000) });
    expect(ten.listedGap()).toBeLessThanOrEqual(6000);
    const opens = ten.times('open');
    expect(Math.min(...opens.slice(1).map((t, i) => t - opens[i]))).toBeGreaterThanOrEqual(90_000);
    expect(notices).toEqual([]);
  });

  it('a limit on opening is the bot\'s: another token does not wait for it, the same one still does', async () => {
    const dms = start();
    await dms.open(dms.toOpen(on)[0], limit(10 * MIN));
    dms.sync(null);
    dms.sync('tok-of-t1');
    expect(dms.toOpen(on)).toEqual([]);
    dms.sync(null);
    dms.sync('tok-of-t2');
    expect(dms.toOpen(on)).toHaveLength(1);
  });

  it('Discord: a limit on the whole bot holds the channels too, but only as long as it says', async () => {
    const { listedGap, times } = await simulate('discord', 1, 10 * MIN, { open: limit(30_000, true) });
    expect(listedGap()).toBeGreaterThanOrEqual(30_000);
    expect(listedGap()).toBeLessThanOrEqual(36_000);
    expect(times('open')).toHaveLength(4);
  });

  it('at most 10 people get one, the first on the list, and one notice says so', async () => {
    const { dms, config, times, listedGap } = await simulate('slack', 90, 30 * MIN);
    expect(dms.channels(config)).toEqual(Array.from({ length: 10 }, (_, i) => ids('slack', 'dm', i)));
    expect(times('open')).toHaveLength(10);
    expect(notices).toEqual(['cap 10, 80 without']);
    // While they are opened, once after the start, the openings and first reads go first.
    expect(listedGap()).toBeLessThanOrEqual(35_000);
    expect(listedGap(MIN)).toBeLessThanOrEqual(20_000);
    notices = [];
    await simulate('slack', 10, 2 * MIN);
    expect(notices).toEqual([]);
  });

  it('a person who was refused makes room for the next one', async () => {
    const { dms, config } = await simulate('slack', 11, 2 * MIN, {
      open: (i) => { if (i === 0) throw refusal('cannot_dm_bot'); return ids('slack', 'dm', i); },
    });
    expect(dms.channels(config)).toHaveLength(10);
    expect(dms.channels(config)).toContain(ids('slack', 'dm', 10));
  });

  it('ten people who all write: a listed channel is still read well within a minute', async () => {
    const { listedGap } = await simulate('slack', 10, 30 * MIN, { talks: () => true });
    expect(listedGap(MIN)).toBeLessThanOrEqual(20_000);
  });

  it('an idle read that fails once is tried again after 3 s, so the command waiting there still runs', async () => {
    const dm = ids('slack', 'dm', 0);
    let failedAt = 0;
    const { longestGap } = await simulate('slack', 1, 20 * MIN, {
      fails: (channel, at) => { const now = channel === dm && at > 10 * MIN && !failedAt; if (now) failedAt = at; return now; },
    });
    expect(failedAt).toBeGreaterThan(0);
    expect(longestGap(dm)).toBeLessThanOrEqual(35_000);
  });

  it('30 channels next to 10 idle direct messages: a command there is read at least 30 s before it is too old', async () => {
    const dm = ids('slack', 'dm', 0);
    const { longestGap } = await simulate('slack', 10, 40 * MIN, { more: 29 });
    expect(longestGap(dm, 10 * MIN)).toBeLessThanOrEqual(MAX_COMMAND_AGE_MS - 30_000);  });

  it('after 5 minutes without a command a direct message is read every 30 s, and a command brings it back', async () => {
    const dm = ids('slack', 'dm', 0);
    let talked = false;
    const { times, longestGap, listedGap } = await simulate('slack', 10, 30 * MIN, {
      talks: (channel, at) => { const now = channel === dm && at > 15 * MIN && !talked; talked ||= now; return now; },
    });
    const between = (from: number, to: number) => times(dm).filter((t) => t >= from * MIN && t < to * MIN).length;
    expect(between(0, 5)).toBeGreaterThan(15);
    expect(between(7, 14)).toBeLessThanOrEqual(15);
    expect(between(7, 14)).toBeGreaterThanOrEqual(12);
    expect(between(17, 20)).toBeGreaterThan(30);
    expect(between(23, 30)).toBeLessThanOrEqual(15);
    // Far from the 2 minutes after which a command does not run any more.
    expect(longestGap(dm)).toBeLessThanOrEqual(35_000);
    expect(listedGap(23 * MIN)).toBeLessThanOrEqual(7500);
    expect(notices).toEqual([]);
  });
});

describe('a direct message that stops working', () => {
  it('a refused read ends it with one notice; other errors do not', async () => {
    const dms = start();
    await round(dms);
    for (const e of [{ kind: 'failed', message: 'offline' }, { kind: 'rate_limited' }, new Error('x'), null]) dms.failed('D0000001', e, 'read');
    dms.failed('C0000001', refusal('missing_scope'), 'read');
    expect(dms.channels(on)).toEqual(['D0000001']);
    for (let i = 0; i < 3; i++) dms.failed('D0000001', refusal('channel_not_found'), 'read');
    expect(dms.channels(on)).toEqual([]);
    expect(notices).toEqual([`${ME} channel_not_found`]);
  });

  it('a refused send ends it only when it is about the person, not about the text', async () => {
    const dms = start();
    await round(dms);
    dms.failed('D0000001', refusal('msg_too_long'), 'send');
    expect(dms.channels(on)).toEqual(['D0000001']);
    dms.failed('D0000001', refusal('50007'), 'send');
    expect(dms.channels(on)).toEqual([]);
    expect(notices).toEqual([`${ME} 50007`]);
  });
});

it('the notice names the person and the reason in every language; the log only the reason', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seen: ChatLimitNotice[] = [];
  const stop = onChatLimitNotice((n) => seen.push(n));
  reportDirectMessageRefused('slack', ME, 'cannot_dm_bot');
  reportDirectMessageRefused('slack', null, 'missing_scope');
  reportDirectMessageRefused('slack', null, 'invalid_auth');
  reportDirectMessagesOverCap('slack', 10, 80);
  stop();
  expect(warn.mock.calls).toEqual([
    ['[slack] no direct messages with a listed person: cannot_dm_bot'],
    ['[slack] no direct messages with anyone: missing_scope'],
    ['[slack] no direct messages with anyone: invalid_auth'],
    ['[slack] direct messages with the first 10 listed people only, 80 have none'],
  ]);
  warn.mockRestore();
  for (const words of [de, en, es, fr, italian, ja, ko, zh]) {
    const [refused, scope, token, cap] = seen.map((n) => chatLimitToast(n, (key) => words[key]));
    expect(scope.title).toContain('Slack');
    expect(token.title).toBe(scope.title);
    expect(token.prompt).toContain('invalid_auth');
    expect(cap.title).toMatch(/10.*Slack|Slack.*10/);
    expect(cap.prompt).toContain('80');
    expect(token.title + token.prompt + cap.title + cap.prompt).not.toMatch(/[{}]|null/);
    expect(new Set([refused.id, scope.id, cap.id]).size).toBe(3);
    expect(refused.title).toContain(ME);
    expect(refused.title).toContain('Slack');
    expect(refused.prompt).toContain('cannot_dm_bot');
    expect(scope.prompt).toMatch(/im:write.*im:history/);
    expect(refused.title + refused.prompt + scope.title + scope.prompt).not.toMatch(/[{}]/);
    expect(refused.id).not.toBe(scope.id);
    expect(refused.kind).toBe('info');
  }
});

it('currentChatAccess is the config now plus the open direct messages', async () => {
  const dms = chatDirectMessages.slack;
  dms.sync('tok-of-t1');
  mocks.agent = { ...on };
  await dms.open(dms.toOpen(on)[0], answer);
  expect(chatSendTarget('slack', currentChatAccess('slack'), 'D0000001')).toBe('D0000001');
  mocks.agent = { ...off };
  expect(chatSendTarget('slack', currentChatAccess('slack'), 'D0000001')).toBe('');
  dms.sync(null);
});

// App.tsx is too large to mount in a test.
it('App.tsx opens direct messages only through the pacer, and forgets them with remote control off', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  for (const service of ['discord', 'slack']) {
    expect(app).toContain(`directMessages.sync(remoteOn ? ${service}BotToken : null);\n    if (!remoteOn) return;`);
    expect(app.split(`'${service}_open_direct_message'`)).toHaveLength(2);
    expect(app).toContain(`pacer.open(() => invoke<string>('${service}_open_direct_message', { botToken: ${service}BotToken, userId }))\n            ))) continue;`);
    expect(app).toContain(`chatPacerByToken('${service}', reportChatReadHeld, chatDirectMessages.${service}.pollMs)`);
    expect(app).toContain(`chatDirectMessages.${service}.failed(channel, e, 'send');`);
  }
  expect(app.split(`directMessages.failed(channelId, e, 'read');`)).toHaveLength(3);
  expect(app.split('if (messages.length > 0) directMessages.heard(channelId);')).toHaveLength(3);
});
