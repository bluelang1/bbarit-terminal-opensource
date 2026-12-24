// A share server that exists only in memory, for the tests and the development page (dev.tsx).
// Not imported by anything that ships.
import type { ShareApi, ShareInviteView, ShareNotice, ShareStateView } from './shareApi';

export const fakeInvite = (name: string, more: Partial<ShareInviteView> = {}): ShareInviteView => ({
  inviteId: `inv-${name}`,
  name,
  createdAt: 1_766_556_000_000,
  revoked: false,
  connected: false,
  secretAvailable: true,
  ...more,
});

export const fakeShare = (more: Partial<ShareStateView> = {}): ShareStateView => ({
  shareId: 'share-t1',
  terminalId: 't1',
  tabName: 'Claude',
  state: 'live',
  linkBase: 'https://quiet-river.example',
  tunnel: 'up',
  unsaved: false,
  invites: [],
  ...more,
});

export interface FakeShareApi extends ShareApi {
  /** What the Rust side would say on its own. */
  setShares(shares: ShareStateView[]): void;
  notify(notice: ShareNotice): void;
}

export function createFakeShareApi(
  initial: ShareStateView[] = [], { cloudflared = true, delayMs = 0 } = {},
): FakeShareApi {
  let shares = initial;
  let made = 0;
  const stateListeners = new Set<(s: ShareStateView[]) => void>();
  const noticeListeners = new Set<(n: ShareNotice) => void>();
  const wait = () => (delayMs ? new Promise<void>((done) => { setTimeout(done, delayMs); }) : Promise.resolve());
  const setShares = (next: ShareStateView[]) => { shares = next; stateListeners.forEach((fn) => fn(next)); };
  const change = (shareId: string, fn: (s: ShareStateView) => ShareStateView) =>
    setShares(shares.map((s) => (s.shareId === shareId ? fn(s) : s)));
  const address = (tunnel: boolean): Pick<ShareStateView, 'state' | 'tunnel' | 'linkBase'> => {
    if (tunnel && !cloudflared) throw 'cloudflared-missing: cloudflared is not installed';
    return tunnel
      ? { state: 'live', tunnel: 'up', linkBase: 'https://quiet-river.example' }
      : { state: 'live', tunnel: 'off', linkBase: 'http://127.0.0.1:19996' };
  };
  const secret = (shareId: string, inviteId: string, linkBase: string | null) =>
    ({ link: `${linkBase ?? ''}/share/${shareId}`, token: `tok-of-${inviteId}` });

  return {
    setShares,
    notify: (notice) => { noticeListeners.forEach((fn) => fn(notice)); },
    state: async () => shares,
    async inviteCreate({ terminalId, tabName, guestName, tunnel }) {
      await wait();
      const now = address(tunnel);
      const invite = fakeInvite(guestName, { inviteId: `inv-new-${++made}`, createdAt: Date.now() });
      const old = shares.find((s) => s.terminalId === terminalId);
      const share = old ?? fakeShare({ terminalId, tabName, shareId: `share-${terminalId}` });
      const next = { ...share, ...now, invites: [...share.invites, invite] };
      setShares(old ? shares.map((s) => (s === old ? next : s)) : [...shares, next]);
      const { inviteId } = invite;
      return { shareId: next.shareId, inviteId, ...secret(next.shareId, inviteId, next.linkBase) };
    },
    async inviteSecret({ inviteId }) {
      const share = shares.find((s) => s.invites.some((i) => i.inviteId === inviteId && i.secretAvailable));
      return share ? secret(share.shareId, inviteId, share.linkBase) : null;
    },
    async inviteRevoke({ shareId, inviteId }) {
      change(shareId, (s) => ({
        ...s,
        invites: s.invites.map((i) => (i.inviteId === inviteId ? { ...i, revoked: true, connected: false } : i)),
      }));
    },
    async resume({ shareId, tunnel }) {
      await wait();
      const now = address(tunnel);
      change(shareId, (s) => ({ ...s, ...now }));
    },
    async pause({ shareId }) {
      change(shareId, (s) => ({ ...s, state: 'paused', tunnel: 'off', linkBase: null }));
    },
    async end({ shareId }) { setShares(shares.filter((s) => s.shareId !== shareId)); },
    async endForTerminal({ terminalId }) { setShares(shares.filter((s) => s.terminalId !== terminalId)); },
    async publish() {},
    async setHostName() {},
    tunnelCheck: async () => { await wait(); return { present: cloudflared }; },
    async onState(fn) { stateListeners.add(fn); return () => { stateListeners.delete(fn); }; },
    async onNotice(fn) { noticeListeners.add(fn); return () => { noticeListeners.delete(fn); }; },
  };
}
