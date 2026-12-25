// A share server that exists only in memory, for the tests and the development page (dev.tsx).
// Not imported by anything that ships. It follows src-tauri/src/share/host.rs in who can reach a
// share, and when a share ends.
import type {
  InstallPlan, PrivateAddress, ShareApi, SharedTab, ShareErrorCode, ShareHostView, ShareInviteView, ShareNotice, ShareWay, TunnelState,
} from './shareApi';

export const PUBLIC_BASE = 'https://quiet-river.example';
export const LOCAL_BASE = 'http://127.0.0.1:19996';
export const VPN: PrivateAddress = { address: '100.64.0.7', interface: 'utun4', kind: 'vpn' };
export const LAN: PrivateAddress = { address: '192.168.0.5', interface: 'en0', kind: 'lan' };

export const fakeInvite = (name: string, more: Partial<ShareInviteView> = {}): ShareInviteView => ({
  id: `inv-${name}`,
  name,
  createdAt: 1_766_556_000_000,
  revokedAt: null,
  connected: false,
  ...more,
});

/** Its link and number of guests follow from the rest (see createFakeShareApi). */
export const fakeShare = (more: Partial<SharedTab> = {}): SharedTab => ({
  terminalId: 't1',
  shareId: 'share-t1',
  tabName: 'Claude',
  cliType: 'claude',
  state: 'live',
  reach: 'tunnel',
  privateAddress: null,
  link: null,
  guests: 0,
  invites: [],
  ...more,
});

export interface FakeShareApi extends ShareApi {
  /** What the Rust side would say on its own. */
  setView(change: Partial<ShareHostView>): void;
  notify(notice: ShareNotice): void;
}

export interface FakeOptions {
  /** What starting or resuming fails with. */
  fails?: ShareErrorCode;
  /** The app was restarted: the tokens of the invites given at first are gone. */
  restarted?: boolean;
  delayMs?: number;
  /** Those of this computer. Can be changed later, like a VPN that is turned off. */
  addresses?: PrivateAddress[];
  /** Left out: our own script, as on a computer without Homebrew. */
  installPlan?: InstallPlan;
}

const isLive = (s: SharedTab) => s.state === 'live';

/** It is on for as long as a live share needs it. */
const tunnelFor = (shares: SharedTab[]): TunnelState => {
  if (shares.some((s) => isLive(s) && s.reach === 'tunnel')) return 'on';
  return shares.some((s) => s.state === 'lost') ? 'lost' : 'off';
};

const baseOf = ({ reach, privateAddress }: SharedTab): string =>
  (reach === 'tunnel' ? PUBLIC_BASE : reach === 'private' ? `http://${privateAddress}:19996` : LOCAL_BASE);

const complete = (v: ShareHostView): ShareHostView => ({
  ...v,
  linkBase: v.tunnel === 'on' ? PUBLIC_BASE : v.shares.some(isLive) ? LOCAL_BASE : null,
  shares: v.shares.map((s) => ({
    ...s,
    link: isLive(s) ? `${baseOf(s)}/share/${s.shareId}` : null,
    guests: s.invites.filter((i) => i.connected).length,
  })),
});

const refusal = (code: string) => ({ code, message: `made-up ${code}` });

export function createFakeShareApi(initial: Partial<ShareHostView> = {}, options: FakeOptions = {}): FakeShareApi {
  const { fails, restarted = false, delayMs = 0 } = options;
  const first = initial.shares ?? [];
  let view = complete({ ready: true, tunnel: tunnelFor(first), linkBase: null, unsaved: false, shares: first, ...initial });
  const forgotten = new Set(restarted ? first.flatMap((s) => s.invites.map((i) => i.id)) : []);
  let made = 0;
  const stateListeners = new Set<(v: ShareHostView) => void>();
  const noticeListeners = new Set<(n: ShareNotice) => void>();
  const wait = () => (delayMs ? new Promise<void>((done) => { setTimeout(done, delayMs); }) : Promise.resolve());
  const addresses = () => options.addresses ?? [VPN, LAN];

  const setView = (change: Partial<ShareHostView>) => {
    view = complete({ ...view, ...change });
    stateListeners.forEach((fn) => fn(view));
  };
  const setShares = (shares: SharedTab[]) => setView({ shares, tunnel: tunnelFor(shares) });
  const change = (shareId: string, fn: (s: SharedTab) => SharedTab) =>
    setShares(view.shares.map((s) => (s.shareId === shareId ? fn(s) : s)));
  const without = (shareId: string) => setShares(view.shares.filter((s) => s.shareId !== shareId));

  const start = async ({ reach, privateAddress }: ShareWay) => {
    const tunnel = reach === 'tunnel';
    if (tunnel && view.tunnel !== 'on') setView({ tunnel: 'starting' });
    await wait();
    if (reach === 'private' && !privateAddress) throw refusal('invalid');
    if (reach === 'private' && !addresses().some((a) => a.address === privateAddress)) throw refusal('privateAddressMissing');
    if (fails && (tunnel || !fails.startsWith('tunnel'))) {
      setShares(view.shares);
      throw refusal(fails);
    }
  };
  /** `Reach::with` in registry.rs: a local share can be opened, no other changes while it is live. */
  const joined = (old: SharedTab, reach: ShareWay['reach'], privateAddress: string | null) => {
    if (old.reach === 'local') return { reach, privateAddress };
    if (reach !== 'local' && (reach !== old.reach || privateAddress !== old.privateAddress)) throw refusal('reachMismatch');
    return {};
  };
  const shareOf = (inviteId: string) => view.shares.find((s) => s.invites.some((i) => i.id === inviteId));

  return {
    setView,
    notify: (notice) => { noticeListeners.forEach((fn) => fn(notice)); },
    state: async () => view,
    async inviteCreate({ terminalId, tabName, cliType, guestName, reach, privateAddress = null }) {
      await start({ reach, privateAddress: privateAddress ?? undefined });
      const invite = fakeInvite(guestName, { id: `inv-new-${++made}`, createdAt: Date.now() });
      const old = view.shares.find((s) => s.terminalId === terminalId);
      const share = old ?? fakeShare({ terminalId, tabName, cliType, shareId: `share-${terminalId}`, reach: 'local' });
      const next = { ...share, ...joined(share, reach, privateAddress), invites: [...share.invites, invite] };
      setShares(old ? view.shares.map((s) => (s === old ? next : s)) : [...view.shares, next]);
      const { shareId, link } = shareOf(invite.id)!;
      return { shareId, inviteId: invite.id, link: link!, token: `tok-of-${invite.id}` };
    },
    async inviteSecret({ inviteId }) {
      const share = shareOf(inviteId);
      return share && !forgotten.has(inviteId) ? { link: share.link, token: `tok-of-${inviteId}` } : null;
    },
    async inviteRevoke({ inviteId }) {
      const share = shareOf(inviteId);
      if (!share) throw refusal('notFound');
      const invites = share.invites.map((i) => (i.id === inviteId ? { ...i, revokedAt: Date.now(), connected: false } : i));
      if (invites.every((i) => i.revokedAt !== null)) without(share.shareId);
      else change(share.shareId, (s) => ({ ...s, invites }));
    },
    async resume({ shareId, tabName, cliType, reach, privateAddress }) {
      await start({ reach, privateAddress });
      change(shareId, (s) => ({ ...s, tabName, cliType, reach, privateAddress: privateAddress ?? null, state: 'live' }));
      return { shareId, link: view.shares.find((s) => s.shareId === shareId)!.link! };
    },
    async pause({ shareId, agentQuit, agentUnknown }) {
      const share = view.shares.find((s) => s.shareId === shareId);
      change(shareId, (s) => ({ ...s, state: 'paused' }));
      const reason = agentQuit ? 'agentQuit' : agentUnknown ? 'agentUnknown' : null;
      if (!reason || !share || !isLive(share)) return;
      const { terminalId, tabName } = share;
      noticeListeners.forEach((fn) => fn({ kind: 'paused', tab: { terminalId, shareId, tabName }, reason }));
    },
    async end({ shareId }) { without(shareId); },
    async endForTerminal({ terminalId }) {
      const share = view.shares.find((s) => s.terminalId === terminalId);
      if (share) without(share.shareId);
      return !!share;
    },
    publish: async ({ terminalId }) => view.shares.some((s) => s.terminalId === terminalId),
    async setHostName() {},
    async tunnelCheck() {
      await wait();
      return { installed: fails !== 'tunnelMissing', path: null, version: null };
    },
    tunnelInstallPlan: async () => options.installPlan ?? { kind: 'command', command: 'sh /app/scripts/install-cloudflared.sh' },
    async privateAddresses() {
      await wait();
      return addresses();
    },
    async onState(fn) { stateListeners.add(fn); return () => { stateListeners.delete(fn); }; },
    async onNotice(fn) { noticeListeners.add(fn); return () => { noticeListeners.delete(fn); }; },
  };
}
