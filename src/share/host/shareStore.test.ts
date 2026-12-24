import { beforeEach, describe, expect, it, vi } from 'vitest';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  unlisten: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    tauri.handlers.set(name, fn);
    return () => { tauri.handlers.delete(name); tauri.unlisten(name); };
  },
}));

import { fakeInvite, fakeShare } from './fakeShareApi';
import { shareError, shareLink, tauriShareApi } from './shareApi';
import { createShareStore, needsReconnect } from './shareStore';

const flush = () => new Promise((done) => { setTimeout(done, 0); });
const emit = (name: string, payload: unknown) => tauri.handlers.get(name)!({ payload });

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.unlisten.mockReset();
  tauri.handlers.clear();
});

describe('share store', () => {
  it('asks once, follows the event, and stops listening with the last subscriber', async () => {
    tauri.invoke.mockResolvedValue([fakeShare()]);
    const store = createShareStore(tauriShareApi);
    const changed = vi.fn();
    const stop = store.subscribe(changed);
    const stopNotices = store.subscribeNotices(() => {});
    await flush();
    expect(tauri.invoke.mock.calls).toEqual([['share_state']]);
    expect(store.shareForTerminal('t1')?.shareId).toBe('share-t1');
    expect(store.shareForTerminal('t2')).toBeUndefined();
    expect(store.anyLive()).toBe(true);
    expect(store.getSnapshot()).toBe(store.getSnapshot());

    emit('share-state', [fakeShare({ state: 'paused' })]);
    expect(store.anyLive()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);

    emit('share-state', []);
    expect(store.getSnapshot()).toEqual([]);
    stop();
    expect(tauri.unlisten).not.toHaveBeenCalled();
    stopNotices();
    await flush();
    expect(tauri.unlisten.mock.calls.flat().sort()).toEqual(['share-notice', 'share-state']);
  });

  it('does not let a late first answer replace a newer event', async () => {
    let answer!: (v: unknown) => void;
    tauri.invoke.mockReturnValue(new Promise((done) => { answer = done; }));
    const store = createShareStore(tauriShareApi);
    store.subscribe(() => {});
    await flush();
    emit('share-state', [fakeShare({ state: 'lost' })]);
    answer([fakeShare()]);
    await flush();
    expect(store.shareForTerminal('t1')?.state).toBe('lost');
  });

  it('keeps no token, whatever the payload holds', async () => {
    const leaky = { ...fakeInvite('민수'), token: 'tok-of-t1', link: 'x#token=tok-of-t1', tokenHash: 'tok-of-t1' };
    tauri.invoke.mockResolvedValue([{ ...fakeShare(), token: 'tok-of-t1', invites: [leaky] }]);
    const store = createShareStore(tauriShareApi);
    store.subscribe(() => {});
    await flush();
    const kept = JSON.stringify(store.getSnapshot());
    expect(kept).toContain('민수');
    expect(kept).not.toMatch(/token|tok-of/i);
  });

  it('survives a failed first question and broken payloads', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    tauri.invoke.mockRejectedValue('bbs_abc is secret');
    const store = createShareStore(tauriShareApi);
    store.subscribe(() => {});
    await flush();
    expect(log.mock.calls.flat().join(' ')).not.toContain('bbs_');
    for (const broken of [null, 'x', [null, {}, { ...fakeShare(), state: 'odd' }]]) emit('share-state', broken);
    expect(store.getSnapshot()).toEqual([]);
    log.mockRestore();
  });

  it('passes on notices it knows', async () => {
    tauri.invoke.mockResolvedValue([]);
    const heard = vi.fn();
    createShareStore(tauriShareApi).subscribeNotices(heard);
    await flush();
    emit('share-notice', { kind: 'connected', terminalId: 't1', name: '민수', token: 'tok-of-t1' });
    emit('share-notice', { kind: 'something', terminalId: 't1' });
    expect(heard.mock.calls).toEqual([[{ kind: 'connected', terminalId: 't1', name: '민수' }]]);
  });
});

describe('share api', () => {
  it('sends a null status, but not one that is left out', async () => {
    tauri.invoke.mockResolvedValue(undefined);
    await tauriShareApi.publish({ terminalId: 't1', status: null });
    await tauriShareApi.publish({ terminalId: 't1', history: [] });
    expect(tauri.invoke.mock.calls).toEqual([
      ['share_publish', { terminalId: 't1', status: null }],
      ['share_publish', { terminalId: 't1', history: [] }],
    ]);
  });

  it('gives a link only while the share is live', () => {
    expect(shareLink(fakeShare())).toBe('https://quiet-river.example/share/share-t1');
    expect(shareLink(fakeShare({ state: 'paused' }))).toBeNull();
    expect(shareLink(fakeShare({ linkBase: null }))).toBeNull();
  });

  it('knows a missing cloudflared and hides tokens in error texts', () => {
    expect(shareError('cloudflared-missing: not installed').cloudflaredMissing).toBe(true);
    expect(shareError(new Error('no bbs_9Kq2-x_ here'))).toEqual({ cloudflaredMissing: false, message: 'no bbs_… here' });
    expect(shareError({ odd: 1 }).message).toBe('');
  });

  it('asks for a reconnect when the tunnel broke, not after a restart', () => {
    expect(needsReconnect(fakeShare({ tunnel: 'lost' }))).toBe(true);
    expect(needsReconnect(fakeShare({ state: 'lost' }))).toBe(true);
    expect(needsReconnect(fakeShare({ state: 'paused', tunnel: 'lost' }))).toBe(false);
  });
});
