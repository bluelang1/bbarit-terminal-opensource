import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { shareError, tauriShareApi, toHostView, wayOf } from './shareApi';
import { createShareStore, STATE_RETRY_MS } from './shareStore';

/** As src-tauri/src/share/host.rs (HostView, SharedTab) and registry.rs (InviteView) write it. */
const invite = { id: 'i1', name: '민수', createdAt: 1, revokedAt: null, connected: true };
const tab = {
  terminalId: 't1', shareId: 's1', tabName: 'Claude', cliType: 'claude', state: 'live', reach: 'private', privateAddress: '100.64.0.7',
  privateTls: 'self', certFingerprint: 'AB:CD', link: 'https://a.example/share/s1', guests: 1, invites: [invite],
  allowRequests: true, requestsFrom: 'all', allowChat: false, allowNudge: false, common: { createdAt: 2, max: 10, connected: 1, open: false },
  participants: [
    { id: 'p1', name: '민수', invite: 'personal', inviteId: 'i1', connected: true, chatMuted: false, waiting: 2 },
    { id: 'p2', name: '지영', invite: 'common', connected: false, chatMuted: true, waiting: 0 },
  ],
};
const wire = (more: object = {}, tabMore: object = {}) => ({
  ready: true, tunnel: 'on', linkBase: 'https://a.example', unsaved: false, shares: [{ ...tab, ...tabMore }], ...more,
});
const guest = { terminalId: 't1', shareId: 's1', inviteId: 'i1', name: '민수' };

const flush = () => vi.advanceTimersByTimeAsync(0);
const emit = (name: string, payload: unknown) => tauri.handlers.get(name)!({ payload });

beforeEach(() => {
  vi.useFakeTimers();
  tauri.invoke.mockReset();
  tauri.unlisten.mockReset();
  tauri.handlers.clear();
});
afterEach(() => { vi.useRealTimers(); });

describe('share store', () => {
  it('asks once, follows the event, and stops listening with the last subscriber', async () => {
    tauri.invoke.mockResolvedValue(wire());
    const store = createShareStore(tauriShareApi);
    expect(store.getSnapshot().ready).toBe(false);
    const changed = vi.fn();
    const stop = store.subscribe(changed);
    const stopNotices = store.subscribeNotices(() => {});
    await flush();
    expect(tauri.invoke.mock.calls).toEqual([['share_state']]);
    expect(store.getSnapshot()).toEqual(wire());
    expect(store.shareForTerminal('t1')?.shareId).toBe('s1');
    expect(store.shareForTerminal('t2')).toBeUndefined();
    expect(store.anyLive()).toBe(true);
    expect(store.getSnapshot()).toBe(store.getSnapshot());

    emit('share-state', wire({}, { state: 'paused', link: null }));
    expect(store.anyLive()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);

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
    emit('share-state', wire({}, { state: 'lost' }));
    answer(wire());
    await flush();
    expect(store.shareForTerminal('t1')?.state).toBe('lost');
  });

  it('keeps no token, whatever the payload holds', async () => {
    const leaky = { ...invite, token: 'tok-of-t1', tokenHash: 'tok-of-t1' };
    tauri.invoke.mockResolvedValue(wire({ token: 'tok-of-t1' }, { token: 'tok-of-t1', invites: [leaky] }));
    const store = createShareStore(tauriShareApi);
    store.subscribe(() => {});
    await flush();
    const kept = JSON.stringify(store.getSnapshot());
    expect(kept).toContain('민수');
    expect(kept).not.toMatch(/token|tok-of/i);
  });

  it('asks again after a failure, and says nothing of what the error said', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    tauri.invoke.mockRejectedValueOnce({ code: 'internal', message: 'bbs_abc is secret' }).mockResolvedValue(wire());
    const store = createShareStore(tauriShareApi);
    store.subscribe(() => {});
    await flush();
    expect(store.getSnapshot().ready).toBe(false);
    expect(log.mock.calls.flat().join(' ')).not.toContain('bbs_');
    await vi.advanceTimersByTimeAsync(STATE_RETRY_MS);
    expect(store.getSnapshot().ready).toBe(true);
    log.mockRestore();
  });

  it('passes on notices it knows', async () => {
    tauri.invoke.mockResolvedValue(wire());
    const heard = vi.fn();
    createShareStore(tauriShareApi).subscribeNotices(heard);
    await flush();
    emit('share-notice', { kind: 'connected', guest: { ...guest, token: 'tok-of-t1' } });
    emit('share-notice', { kind: 'disconnected', guest, reason: 'slow' });
    emit('share-notice', { kind: 'tunnelLost' });
    emit('share-notice', { kind: 'something', guest });
    emit('share-notice', { kind: 'connected' });
    expect(heard.mock.calls.flat()).toEqual([
      { kind: 'connected', guest }, { kind: 'disconnected', guest, reason: 'slow' }, { kind: 'tunnelLost' },
    ]);
  });
});

describe('share api', () => {
  it('drops what it cannot read', () => {
    expect(toHostView(null).shares).toEqual([]);
    const shares = [null, {}, { ...tab, state: 'odd' }, { ...tab, localOnly: false, invites: [null, { name: 'x' }, invite] }];
    expect(toHostView(wire({ shares, tunnel: 'odd' }))).toEqual(wire({ tunnel: 'off' }));
    // A way it does not know never counts as the internet.
    expect(toHostView(wire({}, { reach: 'odd', privateAddress: null })).shares[0]).toMatchObject({ reach: 'local', privateAddress: null });
  });

  it('starts a private share again as it was encrypted, and never without HTTPS by accident', async () => {
    tauri.invoke.mockResolvedValue({ shareId: 's1', link: 'x' });
    const again = { shareId: 's1', tabName: 'Claude', cliType: 'claude' };
    const wayFrom = (more: object) => wayOf(toHostView(wire({}, more)).shares[0]);
    for (const privateTls of ['off', 'self', 'custom']) {
      expect(wayFrom({ state: 'paused', privateTls })).toEqual({ reach: 'private', privateAddress: '100.64.0.7', privateTls });
      await tauriShareApi.resume({ ...again, ...wayFrom({ state: 'paused', privateTls }) });
      expect(tauri.invoke).toHaveBeenLastCalledWith('share_resume', { ...again, reach: 'private', privateAddress: '100.64.0.7', privateTls });
    }
    for (const privateTls of [undefined, null, 'better']) expect(wayFrom({ privateTls })).toEqual({ reach: 'local' });
    expect(wayFrom({ reach: 'tunnel', privateTls: 'self' })).toEqual({ reach: 'tunnel' });
    // Nothing is made up for one that was forgotten: the Rust side refuses it. Other ways have none.
    await tauriShareApi.resume({ ...again, reach: 'private', privateAddress: '10.0.0.8' });
    expect(tauri.invoke).toHaveBeenLastCalledWith('share_resume', { ...again, reach: 'private', privateAddress: '10.0.0.8' });
    await tauriShareApi.resume({ ...again, reach: 'local' });
    expect(tauri.invoke).toHaveBeenLastCalledWith('share_resume', { ...again, reach: 'local' });
  });

  it('sends only the paths and the name of an own certificate, and knows the codes about it', async () => {
    tauri.invoke.mockResolvedValue({ expiresAt: 1 });
    const files = { certPath: '/a/cert.pem', keyPath: '/a/key.pem', hostName: 'a.test' };
    expect(await tauriShareApi.checkCustomTls(files)).toEqual({ expiresAt: 1 });
    await tauriShareApi.setCustomTls(files);
    await tauriShareApi.clearCustomTls();
    await tauriShareApi.customTls();
    expect(tauri.invoke.mock.calls).toEqual([
      ['share_custom_tls_check', files], ['share_custom_tls_set', files], ['share_custom_tls_clear'], ['share_custom_tls_get'],
    ]);
    const expired = { code: 'tlsExpired', message: 'the certificate has expired' };
    expect(shareError(expired)).toEqual(expired);
  });

  it('reads the private addresses, and takes a kind it does not know for a network without encryption', async () => {
    tauri.invoke.mockResolvedValue([
      { address: '100.64.0.7', interface: 'utun4', kind: 'vpn' }, null, { interface: 'en1' }, { address: '10.0.0.8', interface: 'en0', kind: 'odd' },
    ]);
    expect(await tauriShareApi.privateAddresses()).toEqual([
      { address: '100.64.0.7', interface: 'utun4', kind: 'vpn' }, { address: '10.0.0.8', interface: 'en0', kind: 'lan' },
    ]);
    expect(tauri.invoke).toHaveBeenCalledWith('share_private_addresses');
  });

  it('sends a null status, but not one that is left out', async () => {
    tauri.invoke.mockResolvedValue(true);
    await tauriShareApi.publish({ terminalId: 't1', status: null });
    await tauriShareApi.publish({ terminalId: 't1', history: [] });
    expect(tauri.invoke.mock.calls).toEqual([
      ['share_publish', { terminalId: 't1', status: null }],
      ['share_publish', { terminalId: 't1', history: [] }],
    ]);
  });

  it('knows the error codes and hides tokens in error texts', () => {
    expect(shareError({ code: 'tunnelMissing', message: 'x' })).toEqual({ code: 'tunnelMissing', message: 'x' });
    expect(shareError({ code: 'new one', message: 'no bbs_9Kq2-x_ here' })).toEqual({ code: 'internal', message: 'no bbs_… here' });
    expect(shareError('command not found')).toEqual({ code: 'internal', message: 'command not found' });
    expect(shareError(new Error('broken')).code).toBe('internal');
    expect(shareError(undefined)).toEqual({ code: 'internal', message: '' });
  });
});
