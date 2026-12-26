// A stop outlives the page: the Reload button in the header starts this module anew, not the app.
import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';

const CHANNEL = '100000000000000001';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock('../hooks/useKV', () => ({ kvGet: async () => 'tok-of-t1' }));
vi.mock('../config/ConfigContext', () => ({ getConfigSnapshot: () => ({ agent: {
  discordEnabled: true, discordMirrorOutput: true,
  discordAllowedChannels: [{ channelId: '100000000000000001', commands: false, allowedUserIds: [] }],
  discordMirrorChannels: ['100000000000000001'],
} }) }));

/** What the host process remembers (src-tauri/src/chat_mirror_stop.rs). */
let host: string[] = [];

beforeEach(() => {
  host = [];
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: { service: string; channelId: string }) => {
    if (command === 'chat_mirror_stop' && args) host.push(`${args.service}:${args.channelId}`);
    return command === 'chat_mirror_stopped' ? [...host] : undefined;
  });
});

/** The page starts: a fresh copy of the module, wired like in App.tsx. */
async function startPage() {
  vi.resetModules();
  const mirror = await import('./chatMirror');
  mirror.setChatMirrorProjects(() => [{ icon: 'P', displayName: 'web', terminals: [{ id: 't1', name: 'one', discordChannelId: CHANNEL }] }]);
  return { ...mirror, mirrors: () => mirror.currentChatMirrorLink('discord', 't1') !== undefined };
}

it('a stopped channel is still stopped after the page was reloaded', async () => {
  const before = await startPage();
  await before.loadChatMirrorStops();
  expect(before.mirrors()).toBe(true);
  before.stopChatMirror('discord', CHANNEL);
  expect(before.mirrors()).toBe(false);

  const after = await startPage();
  await after.loadChatMirrorStops();
  expect(after.mirrors()).toBe(false);
});

it('nothing is mirrored before the stops were read', async () => {
  const page = await startPage();
  expect(page.mirrors()).toBe(false);
  const loading = page.loadChatMirrorStops();
  expect(page.mirrors()).toBe(false);
  await loading;
  expect(page.mirrors()).toBe(true);
});

it.each([
  ['fails', async () => { throw new Error('no answer'); }],
  ['is not a list', async () => undefined],
])('nothing is mirrored when reading the stops %s', async (_, answer) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.invoke.mockImplementation(answer);
  const page = await startPage();
  await page.loadChatMirrorStops();
  expect(page.mirrors()).toBe(false);
});

it('a stop pressed while the stops are being read counts', async () => {
  const page = await startPage();
  let answer = (_: string[]) => {};
  mocks.invoke.mockImplementation((command: string) => (command === 'chat_mirror_stopped' ? new Promise<string[]>((resolve) => { answer = resolve; }) : Promise.resolve()));
  const loading = page.loadChatMirrorStops();
  page.stopChatMirror('discord', CHANNEL);
  answer([]);
  await loading;
  expect(page.mirrors()).toBe(false);
});

it('the main window reads the stops, and the host has no command that removes one', () => {
  expect(readFileSync('src/App.tsx', 'utf8')).toContain('void loadChatMirrorStops();');
  const main = readFileSync('src-tauri/src/main.rs', 'utf8');
  expect(main.match(/chat_mirror_stop::\w+,/g)).toEqual(['chat_mirror_stop::chat_mirror_stop,', 'chat_mirror_stop::chat_mirror_stopped,']);
});
