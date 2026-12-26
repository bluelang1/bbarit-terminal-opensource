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
import { DEFAULT_CHAT_ACCESS, chatMayCommand, chatSendTarget, createChatCursors, keepChatAccess, type ChatAccessConfig } from './chatAccess';
import { chatDirectMessages, createDirectMessages, currentChatAccess } from './chatDirectMessages';
import { chatLimitToast, onChatLimitNotice, reportDirectMessageRefused, type ChatLimitNotice } from './chatLimitNotice';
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
  const dms = createDirectMessages('slack', () => clock, (_, person, code) => notices.push(`${person} ${code}`));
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
    for (let i = 0; i < 100; i++) await round(dms, on, async (person) => { throw refusal(person === ME ? 'missing_scope' : 'cannot_dm_bot'); });
    expect(asked).toEqual([ME, YOU]);
    expect(notices).toEqual([`${ME} missing_scope`, `${YOU} cannot_dm_bot`]);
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

  it('a rate limit: the pacer holds it, and it takes a turn like a channel', async () => {
    const dms = start();
    const pacer = createChatPollPacer('slack', () => clock);
    const calls: string[] = [];
    let limited = true;
    const poll = async () => {
      for (const turn of pacer.turns(['C0000001', ...dms.channels(on), ...dms.toOpen(on)])) {
        const opened = await dms.open(turn, (person) => pacer.call(turn, async () => {
          calls.push(`open ${person}`);
          if (limited) throw { kind: 'rate_limited', retry_after_ms: 30_000, global: false, message: 'x' };
          return DM[person];
        }));
        if (!opened) await pacer.call(turn, async () => { calls.push(turn); });
      }
      clock += 500;
    };
    for (let i = 0; i < 58; i++) await poll();
    expect(calls).toEqual(['C0000001', `open ${ME}`]);
    limited = false;
    for (let i = 0; i < 120; i++) await poll();
    expect(calls.filter((c) => c.startsWith('open'))).toEqual([`open ${ME}`, `open ${ME}`, `open ${YOU}`]);
    expect(new Set(calls.slice(-6))).toEqual(new Set(['C0000001', 'D0000001', 'D0000002']));
    expect(calls.length).toBeLessThanOrEqual(2 + 41);
    expect(notices).toEqual([]);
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

describe('a direct message that stops working', () => {
  it('a refused read ends it with one notice; other errors do not', async () => {
    const dms = start();
    await round(dms);
    for (const e of [{ kind: 'failed', message: 'offline' }, { kind: 'rate_limited' }, new Error('x'), null]) dms.failed('D0000001', e, 'read');
    dms.failed('C0000001', refusal('missing_scope'), 'read');
    expect(dms.channels(on)).toEqual(['D0000001']);
    for (let i = 0; i < 3; i++) dms.failed('D0000001', refusal('missing_scope'), 'read');
    expect(dms.channels(on)).toEqual([]);
    expect(notices).toEqual([`${ME} missing_scope`]);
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
  reportDirectMessageRefused('slack', YOU, 'missing_scope');
  stop();
  expect(warn.mock.calls).toEqual([
    ['[slack] no direct messages with a listed person: cannot_dm_bot'],
    ['[slack] no direct messages with a listed person: missing_scope'],
  ]);
  warn.mockRestore();
  for (const words of [de, en, es, fr, italian, ja, ko, zh]) {
    const [refused, scope] = seen.map((n) => chatLimitToast(n, (key) => words[key]));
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
    expect(app).toContain(`pacer.call(channelId, () => invoke<string>('${service}_open_direct_message', { botToken: ${service}BotToken, userId }))\n            ))) continue;`);
    expect(app).toContain(`chatDirectMessages.${service}.failed(channel, e, 'send');`);
  }
  expect(app.split(`directMessages.failed(channelId, e, 'read');`)).toHaveLength(3);
});
