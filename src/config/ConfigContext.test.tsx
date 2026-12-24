import { readFileSync } from 'node:fs';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  label: 'main',
  file: {} as Record<string, any>,
  writes: [] as Array<Record<string, any>>,
  failRead: false,
  kv: {} as Record<string, string>,
}));

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: async (command: string, args?: { json: string }) => {
    if (command === 'kv_get_many') return h.kv;
    if (command === 'read_config') {
      if (h.failRead) return '{ broken';
      return JSON.stringify(h.file);
    }
    if (command === 'write_config') {
      h.file = JSON.parse(args!.json);
      h.writes.push(h.file);
    }
    return '';
  },
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: h.label }) }));

import { PROTECTED_CONFIG_PATHS } from '../terminal/agentBoardStorage';
import { ConfigProvider, getConfigSnapshot, useConfig } from './ConfigContext';
import { applyConfigPatch } from './configSecrets';
import { validateConfig } from './schema';

let api: ReturnType<typeof useConfig>;
function Probe() {
  api = useConfig();
  return null;
}

async function open(label: string) {
  h.label = label;
  render(<ConfigProvider><Probe /></ConfigProvider>);
  await waitFor(() => expect(api?.ready).toBe(true));
}

const chats = (...ids: string[]) => ids.map((chatId) => ({ chatId, label: '', commands: true }));
const chatIds = (config: Record<string, any>) => config.agent.telegramAllowedChats.map((c: { chatId: string }) => c.chatId);
const setPersona = (id: string) => api.updateConfig((prev) => ({ ...prev, agent: { ...prev.agent, bbaritPersona: id } as typeof prev.agent }));

beforeEach(() => {
  api = undefined as unknown as typeof api;
  h.file = { version: 2, language: 'en', agent: { telegramAllowedChats: chats('11', '12') } };
  h.writes = [];
  h.failRead = false;
  h.kv = {};
});
afterEach(() => cleanup());

describe('starting without a usable config file (old settings are read from the KV store)', () => {
  // Another program can write that store, so it may hold anything.
  const at = (config: unknown, path: string) => path.split('.').reduce<any>((v, k) => v?.[k], config);
  const protectedAgentKeys = PROTECTED_CONFIG_PATHS.filter((p) => p.startsWith('agent.')).map((p) => p.slice('agent.'.length));
  const planted = {
    ...Object.fromEntries(protectedAgentKeys.map((k) => [k, k === 'telegramAllowedChats' ? chats('99') : 'planted'])),
    claudeModel: 'opus',
  };

  it.each(['empty', 'broken'])('takes ordinary old settings but no protected one (%s file)', async (kind) => {
    h.file = {};
    h.failRead = kind === 'broken';
    h.kv = { 'octo-agent-settings': JSON.stringify(planted) };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await open('main');
    error.mockRestore();
    const defaults = validateConfig({});
    for (const config of kind === 'broken' ? [getConfigSnapshot()] : [getConfigSnapshot(), h.file]) {
      expect(at(config, 'agent.claudeModel')).toBe('opus');
      for (const path of PROTECTED_CONFIG_PATHS) expect(at(config, path), path).toEqual(at(defaults, path));
    }
  });
});

describe('saving the config from a window that is not the main one', () => {
  it('keeps what the main window saved since this window opened', async () => {
    await open('harness');
    h.file = { ...h.file, language: 'ko', agent: { telegramAllowedChats: chats('11') } };
    act(() => { setPersona('p1'); api.patchConfig({ regionKeys: false } as Parameters<typeof api.patchConfig>[0]); });
    await waitFor(() => expect(h.file.regionKeys).toBe(false));
    expect(h.file.agent.bbaritPersona).toBe('p1');
    expect(chatIds(h.file)).toEqual(['11']);
    expect(h.file.language).toBe('ko');
    // The window shows what is in the file now.
    await waitFor(() => expect(chatIds(getConfigSnapshot())).toEqual(['11']));
  });

  it('writes nothing when the file cannot be read', async () => {
    await open('harness');
    h.failRead = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => setPersona('p1'));
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(h.writes).toEqual([]);
    error.mockRestore();
  });
});

describe('saving the config from the main window', () => {
  it('writes its own state once after a short wait', async () => {
    await open('main');
    act(() => { setPersona('p1'); setPersona('p2'); });
    expect(h.writes).toEqual([]);
    await waitFor(() => expect(h.writes).toHaveLength(1));
    expect(h.file.agent.bbaritPersona).toBe('p2');
    expect(chatIds(h.file)).toEqual(['11', '12']);
  });

  it('config.patch gets its answer from the update itself', async () => {
    await open('main');
    let replies: Array<Promise<unknown>> = [];
    // Awaited outside act, which renders (and so runs the queued updater) only when it ends.
    act(() => {
      replies = [
        applyConfigPatch(api.updateConfig, 'language', 'ko'),
        applyConfigPatch(api.updateConfig, 'language', '[hidden]'),
      ];
    });
    expect(await Promise.all(replies)).toEqual([{ ok: true }, { ok: false, error: expect.stringContaining("'language' says [hidden]") }]);
    expect(getConfigSnapshot().language).toBe('ko');
    await waitFor(() => expect(h.file.language).toBe('ko'));
  });
});

it('the Broker Harness window does not answer gateway UI commands', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const listeners = app.split('\n').filter((line) => line.includes("'gateway-ui-command'"));
  expect(listeners).toHaveLength(1);
  expect(listeners[0]).toContain('if (!isHarnessWindowRef.current) void tauriListen');
});
