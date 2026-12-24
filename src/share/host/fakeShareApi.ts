// A share server that exists only in memory, for the tests and the development page (dev.tsx).
// Not imported by anything that ships.
import type {
  ShareApi, SharedTab, ShareErrorCode, ShareHostView, ShareInviteView, ShareNotice,
} from './shareApi';

export const PUBLIC_BASE = 'https://quiet-river.example';
export const LOCAL_BASE = 'http://127.0.0.1:19996';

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
}

export function createFakeShareApi(initial: Partial<ShareHostView> = {}, options: FakeOptions = {}): FakeShareApi {
  const { fails, restarted = false, delayMs = 0 } = options;
  const complete = (v: ShareHostView): ShareHostView => {
    const live = v.shares.some((s) => s.state === 'live');
    const linkBase = !live ? null : v.tunnel === 'on' ? PUBLIC_BASE : LOCAL_BASE;
    return {
      ...v,
      linkBase,
      shares: v.shares.map((s) => ({
        ...s,
        link: s.state === 'live' ? `${linkBase}/share/${s.shareId}` : null,
        guests: s.invites.filter((i) => i.connected).length,
      })),
    };
  };
  let view = complete({ ready: true, tunnel: 'on', linkBase: null, unsaved: false, shares: [], ...initial });
  if (!initial.tunnel && !view.shares.some((s) => s.state === 'live')) view = { ...view, tunnel: 'off' };
  const forgotten = new Set(restarted ? view.shares.flatMap((s) => s.invites.map((i) => i.id)) : []);
  let made = 0;
  const stateListeners = new Set<(v: ShareHostView) => void>();
  const noticeListeners = new Set<(n: ShareNotice) => void>();
  const wait = () => (delayMs ? new Promise<void>((done) => { setTimeout(done, delayMs); }) : Promise.resolve());

  const setView = (change: Partial<ShareHostView>) => {
    view = complete({ ...view, ...change });
    stateListeners.forEach((fn) => fn(view));
  };
  const change = (shareId: string, fn: (s: SharedTab) => SharedTab) =>
    setView({ shares: view.shares.map((s) => (s.shareId === shareId ? fn(s) : s)) });
  /** The tunnel after somebody asked for one or not: one that is on stays. */
  const open = async (tunnel: boolean) => {
    const before = view.tunnel;
    if (tunnel && before !== 'on') setView({ tunnel: 'starting' });
    await wait();
    const aboutTunnel = fails?.startsWith('tunnel') ?? false;
    if (fails && (tunnel || !aboutTunnel)) {
      setView({ tunnel: before });
      throw { code: fails, message: `made-up ${fails}` };
    }
    return tunnel || before === 'on' ? 'on' : before;
  };
  const shareOf = (inviteId: string) => view.shares.find((s) => s.invites.some((i) => i.id === inviteId));

  return {
    setView,
    notify: (notice) => { noticeListeners.forEach((fn) => fn(notice)); },
    state: async () => view,
    async inviteCreate({ terminalId, tabName, cliType, guestName, tunnel }) {
      const now = await open(tunnel);
      const invite = fakeInvite(guestName, { id: `inv-new-${++made}`, createdAt: Date.now() });
      const old = view.shares.find((s) => s.terminalId === terminalId);
      const share = old ?? fakeShare({ terminalId, tabName, cliType, shareId: `share-${terminalId}` });
      const next = { ...share, invites: [...share.invites, invite] };
      setView({ tunnel: now, shares: old ? view.shares.map((s) => (s === old ? next : s)) : [...view.shares, next] });
      const { shareId, link } = shareOf(invite.id)!;
      return { shareId, inviteId: invite.id, link: link!, token: `tok-of-${invite.id}` };
    },
    async inviteSecret({ inviteId }) {
      const share = shareOf(inviteId);
      return share && !forgotten.has(inviteId) ? { link: share.link, token: `tok-of-${inviteId}` } : null;
    },
    async inviteRevoke({ inviteId }) {
      const revoke = (i: ShareInviteView) => (i.id === inviteId ? { ...i, revokedAt: Date.now(), connected: false } : i);
      change(shareOf(inviteId)!.shareId, (s) => ({ ...s, invites: s.invites.map(revoke) }));
    },
    async resume({ shareId, tunnel }) {
      const now = await open(tunnel);
      setView({ tunnel: now });
      change(shareId, (s) => ({ ...s, state: 'live' }));
      return { shareId, link: view.shares.find((s) => s.shareId === shareId)!.link! };
    },
    async pause({ shareId }) { change(shareId, (s) => ({ ...s, state: 'paused' })); },
    async end({ shareId }) { setView({ shares: view.shares.filter((s) => s.shareId !== shareId) }); },
    async endForTerminal({ terminalId }) {
      const rest = view.shares.filter((s) => s.terminalId !== terminalId);
      const ended = rest.length < view.shares.length;
      setView({ shares: rest });
      return ended;
    },
    publish: async ({ terminalId }) => view.shares.some((s) => s.terminalId === terminalId),
    async setHostName() {},
    async tunnelCheck() {
      await wait();
      return { installed: fails !== 'tunnelMissing', path: null, version: null };
    },
    async onState(fn) { stateListeners.add(fn); return () => { stateListeners.delete(fn); }; },
    async onNotice(fn) { noticeListeners.add(fn); return () => { noticeListeners.delete(fn); }; },
  };
}
