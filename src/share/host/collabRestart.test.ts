// What is left of guests' requests after the app was started again, and that a common invite starts
// a share only where an agent runs.
import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rows: new Map<string, string>() }));
vi.mock('../../hooks/useKV', () => ({
  kvGet: async (key: string) => db.rows.get(key) ?? null,
  kvSet: async (key: string, value: string) => { db.rows.set(key, value); },
  kvDelete: async (key: string) => { db.rows.delete(key); },
  kvKeyDegraded: () => false,
}));

import { setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import {
  addRequest, dropRequestHistory, loadRequestHistory, requestHistoryKey, requestHistoryOf, type SharedRequest,
} from '../../terminal/requestHistory';
import { createFakeShareApi, fakeShare } from './fakeShareApi';
import type { SharedTab } from './shareApi';
import { createShareStore } from './shareStore';

const request = (id: string, status: SharedRequest['status']): SharedRequest => ({
  id, terminalId: 't1', at: 1, kind: 'prompt', text: `text of ${id}`, status, via: 'web',
  author: { id: 'p1', name: '민수', kind: 'guest', invite: 'personal' },
});

afterEach(() => {
  dropRequestHistory('t1');
  setAgentPresenceHost(() => undefined);
});

describe('requests that waited when the app quit', () => {
  it('are refused, and those of now go on waiting', async () => {
    db.rows.set(requestHistoryKey('t1'), JSON.stringify([request('waited', 'queued'), request('sent', 'sent')]));
    loadRequestHistory('t1');
    addRequest(request('now', 'queued'));
    const wanted = [
      ['now', 'queued', undefined], ['waited', 'refused', 'cancelled'], ['sent', 'sent', undefined],
    ];
    await vi.waitFor(() => {
      expect(requestHistoryOf('t1').map((r) => [r.id, r.status, r.refusedReason])).toEqual(wanted);
    });
    await vi.waitFor(() => {
      const saved = JSON.parse(db.rows.get(requestHistoryKey('t1'))!) as SharedRequest[];
      expect(saved.map((r) => [r.id, r.status, r.refusedReason])).toEqual(wanted);
    });
  });
});

describe('a common invite', () => {
  const ARGS = { terminalId: 't1', tabName: 'Claude', cliType: 'claude', reach: 'local' } as const;
  async function setup(presence: AgentPresence, shares: SharedTab[] = []) {
    setAgentPresenceHost(() => presence);
    const api = createFakeShareApi({ shares });
    const create = vi.spyOn(api, 'commonCreate');
    const store = createShareStore(api);
    store.subscribe(() => {});
    await vi.waitFor(() => expect(store.getSnapshot().shares).toHaveLength(shares.length));
    return { create, store };
  }

  it.each([['shell', 'agentGone'], ['unknown', 'agentUnknown']] as const)('starts nothing without an agent: %s', async (presence, code) => {
    const paused = [fakeShare({ state: 'paused', reach: 'local' })];
    for (const shares of [[], paused]) {
      const { create, store } = await setup(presence, shares);
      await expect(store.api.commonCreate(ARGS)).rejects.toMatchObject({ code });
      expect(create).not.toHaveBeenCalled();
    }
  });
  it('starts a share where an agent runs', async () => {
    const { create, store } = await setup('running');
    await store.api.commonCreate(ARGS);
    expect(create).toHaveBeenCalledWith(ARGS);
  });
  it('of a live share is left to the Rust side, for that share only', async () => {
    const { create, store } = await setup('unknown', [fakeShare({ reach: 'local' })]);
    await store.api.commonCreate(ARGS);
    expect(create).toHaveBeenCalledWith({ ...ARGS, shareId: 'share-t1' });
  });
});
