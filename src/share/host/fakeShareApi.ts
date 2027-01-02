// A share server that exists only in memory, for the tests and the development page (dev.tsx).
// Not imported by anything that ships. It follows src-tauri/src/share/host.rs in who can reach a
// share, and when a share ends, and reactions.rs beside it in who may react to what.
import { isSingleEmoji } from '../emojiText';
import type { ReactionChange } from '../protocol';
import { applyReaction, whyFull } from '../reactions/reactions';
import {
  COMMON_MAX, type ChatSendArgs, type CollabRequest, type CommonInvite, type CustomTls, type HostChatItem, type InstallPlan,
  type PrivateAddress, type PrivateTls, type RefusedReason, type RequestGate, type ShareApi, type SharedTab, type ShareErrorCode,
  type ShareHostView, type ShareInviteView, type ShareNotice, type ShareParticipant, type ShareWay, type TunnelState,
} from './shareApi';

type TlsErrorCode = Extract<ShareErrorCode, `tls${string}`>;

export const PUBLIC_BASE = 'https://quiet-river.example';
export const LOCAL_BASE = 'http://127.0.0.1:19996';
export const VPN: PrivateAddress = { address: '100.64.0.7', interface: 'utun4', kind: 'vpn' };
export const LAN: PrivateAddress = { address: '192.168.0.5', interface: 'en0', kind: 'lan' };
export const FINGERPRINT = Array.from({ length: 32 }, () => 'AB').join(':');
export const CERT_ENDS = 1_790_000_000_000;

export const fakeInvite = (name: string, more: Partial<ShareInviteView> = {}): ShareInviteView => ({
  id: `inv-${name}`,
  name,
  createdAt: 1_766_556_000_000,
  revokedAt: null,
  connected: false,
  ...more,
});

/** Connected, with a personal invite of the same name unless told otherwise. */
export const fakeParticipant = (name: string, more: Partial<ShareParticipant> = {}): ShareParticipant => ({
  id: `p-${name}`,
  name,
  invite: 'personal',
  ...(more.invite === 'common' ? {} : { inviteId: `inv-${name}` }),
  connected: true,
  chatMuted: false,
  waiting: 0,
  ...more,
});

export const fakeCommon = (more: Partial<CommonInvite> = {}): CommonInvite => ({
  createdAt: 1_766_556_000_000, max: COMMON_MAX.usual, connected: 0, open: true, ...more,
});

/**
 * Its link, fingerprint and number of guests follow from the rest (see createFakeShareApi). A
 * private one is without HTTPS unless told otherwise.
 */
export const fakeShare = (more: Partial<SharedTab> = {}): SharedTab => ({
  terminalId: 't1',
  shareId: 'share-t1',
  tabName: 'Claude',
  cliType: 'claude',
  state: 'live',
  reach: 'tunnel',
  privateAddress: null,
  privateTls: more.reach === 'private' ? 'off' : null,
  certFingerprint: null,
  link: null,
  guests: 0,
  invites: [],
  allowRequests: false,
  allowChat: true,
  allowNudge: true,
  participants: [],
  common: null,
  requestsFrom: 'personal',
  ...more,
});

export interface FakeShareApi extends ShareApi {
  /** Some chat messages were lost on the way to the window. */
  reloadChat(shareId: string): void;
  /** What the Rust side would say on its own. */
  setView(change: Partial<ShareHostView>): void;
  notify(notice: ShareNotice): void;
  /** What guests do. A guest that is not there yet comes with the common invite. */
  join(shareId: string, name: string): ShareParticipant;
  leave(shareId: string, participantId: string): void;
  typing(shareId: string, ids: string[]): void;
  /** Calls the host. The real server lets only so many of them through. */
  nudge(shareId: string, participantId: string): void;
  /** The agent waits with this question. Left out: it was answered. */
  asks(shareId: string, question?: number): void;
  /** Another program is in front in the tab: the server turns requests off. */
  agentChanged(shareId: string): void;
  /** Returns the id of the request. Sent even when requests are off, unlike the real server. */
  request(shareId: string, participantId: string, text: string, more?: Partial<CollabRequest>): string;
  chat(shareId: string, participantId: string, text: string, room?: HostChatItem['room']): HostChatItem;
  /** A guest reacts to a message, or takes it back. Also by somebody who was removed: `by` is given then. */
  react(shareId: string, by: string | ReactionChange['by'], messageId: string, emoji: string, on?: boolean): void;
  /** The server has no room for this message any more, and tells nobody. */
  forget(shareId: string, messageId: string): void;
  /** The author of a request wants this with it. Returns the id of the order. The real server checks who it is. */
  order(what: 'cancel' | 'send', requestId: string): string;
  readonly orderAnswers: Parameters<ShareApi['orderAnswer']>[0][];
  /** What the guests were told about the line. */
  readonly queues: Parameters<ShareApi['publishQueue']>[0][];
  /** What the app answered about requests, in order. */
  readonly answers: { requestId: string; accepted?: boolean; status?: 'sent' | 'refused'; reason?: RefusedReason }[];
}

export interface FakeOptions {
  /** What starting or resuming fails with. */
  fails?: ShareErrorCode;
  /** The app was restarted: the tokens of the invites given at first are gone. */
  restarted?: boolean;
  delayMs?: number;
  /** Those of this computer. Can be changed later, like a VPN that is turned off. */
  addresses?: PrivateAddress[];
  /** The host's own certificate, when one is set at first. */
  customTls?: CustomTls;
  /** What checking it fails with, and so setting it and starting with it. Can be changed later. */
  tlsFails?: TlsErrorCode;
  /** Left out: our own script, as on a computer without Homebrew. */
  installPlan?: InstallPlan;
  /** The first messages of the only share. */
  chats?: HostChatItem[];
  /** What a look at the terminal says. Can be changed later. */
  gate?: RequestGate;
}

const isLive = (s: SharedTab) => s.state === 'live';

/** It is on for as long as a live share needs it. */
const tunnelFor = (shares: SharedTab[]): TunnelState => {
  if (shares.some((s) => isLive(s) && s.reach === 'tunnel')) return 'on';
  return shares.some((s) => s.state === 'lost') ? 'lost' : 'off';
};

const refusal = (code: string) => ({ code, message: `made-up ${code}` });

function listeners<T>() {
  const all = new Set<(value: T) => void>();
  return {
    tell: (value: T) => { all.forEach((fn) => fn(value)); },
    on: async (fn: (value: T) => void) => { all.add(fn); return () => { all.delete(fn); }; },
  };
}

export function createFakeShareApi(initial: Partial<ShareHostView> = {}, options: FakeOptions = {}): FakeShareApi {
  const { fails, restarted = false, delayMs = 0 } = options;
  let own = options.customTls ?? null;

  const baseOf = ({ reach, privateAddress, privateTls }: SharedTab): string => {
    if (reach !== 'private') return reach === 'tunnel' ? PUBLIC_BASE : LOCAL_BASE;
    if (privateTls === 'custom') return `https://${own?.hostName ?? 'share.example.test'}:19996`;
    return `${privateTls === 'self' ? 'https' : 'http'}://${privateAddress}:19996`;
  };
  const complete = (v: ShareHostView): ShareHostView => ({
    ...v,
    linkBase: v.tunnel === 'on' ? PUBLIC_BASE : v.shares.some(isLive) ? LOCAL_BASE : null,
    shares: v.shares.map((s) => {
      const withCommon = s.participants.filter((p) => p.invite === 'common' && p.connected).length;
      return {
        ...s,
        link: isLive(s) ? `${baseOf(s)}/share/${s.shareId}` : null,
        certFingerprint: isLive(s) && s.privateTls === 'self' ? FINGERPRINT : null,
        guests: s.invites.filter((i) => i.connected).length + withCommon,
        common: s.common && { ...s.common, connected: withCommon },
        // The last choice is not kept.
        requestsFrom: s.allowRequests ? s.requestsFrom : 'personal',
      };
    }),
  });

  const first = initial.shares ?? [];
  let view = complete({ ready: true, tunnel: tunnelFor(first), linkBase: null, unsaved: false, shares: first, ...initial });
  const forgotten = new Set(restarted ? first.flatMap((s) => [s.shareId, ...s.invites.map((i) => i.id)]) : []);
  let made = 0;
  const commonTokens = new Map<string, string>();
  const chats = new Map<string, HostChatItem[]>(first[0] && options.chats ? [[first[0].shareId, options.chats]] : []);
  const answers: FakeShareApi['answers'] = [];
  const authors = new Map<string, { shareId: string; participantId: string }>();
  const orderAnswers: FakeShareApi['orderAnswers'] = [];
  const queues: FakeShareApi['queues'] = [];
  const orders = listeners<Parameters<Parameters<ShareApi['onOrder']>[0]>[0]>();
  const states = listeners<ShareHostView>();
  const notices = listeners<ShareNotice>();
  const requests = listeners<CollabRequest>();
  const typings = listeners<{ shareId: string; ids: string[] }>();
  const nudges = listeners<Parameters<Parameters<ShareApi['onNudge']>[0]>[0]>();
  const chatNews = listeners<{ shareId: string; item: HostChatItem }>();
  const chatReloads = listeners<{ shareId: string }>();
  const wait = () => (delayMs ? new Promise<void>((done) => { setTimeout(done, delayMs); }) : Promise.resolve());
  const addresses = () => options.addresses ?? [VPN, LAN];

  const withdrawals = listeners<Parameters<Parameters<ShareApi['onWithdrawn']>[0]>[0]>();
  /** Requests that wait, of people who are gone or may not ask any more. */
  const withdraw = () => {
    for (const [requestId, { shareId, participantId }] of [...authors]) {
      const share = view.shares.find((s) => s.shareId === shareId);
      const why = !share || !isLive(share) ? 'paused' : !share.allowRequests ? 'off'
        : share.participants.some((p) => p.id === participantId) ? null : 'removed';
      if (why && authors.delete(requestId)) withdrawals.tell({ shareId, requestIds: [requestId], why });
    }
  };
  const setView = (change: Partial<ShareHostView>) => {
    view = complete({ ...view, ...change });
    states.tell(view);
    withdraw();
  };
  const setShares = (shares: SharedTab[]) => setView({ shares, tunnel: tunnelFor(shares) });
  const change = (shareId: string, fn: (s: SharedTab) => SharedTab) =>
    setShares(view.shares.map((s) => (s.shareId === shareId ? fn(s) : s)));
  const without = (shareId: string) => { chats.delete(shareId); setShares(view.shares.filter((s) => s.shareId !== shareId)); };
  const find = (shareId: string) => {
    const share = view.shares.find((s) => s.shareId === shareId);
    if (!share) throw refusal('notFound');
    return share;
  };
  const changePerson = (shareId: string, id: string, fn: (p: ShareParticipant) => ShareParticipant) =>
    change(shareId, (s) => ({ ...s, participants: s.participants.map((p) => (p.id === id ? fn(p) : p)) }));
  const waits = (requestId: string, more: 1 | -1) => {
    const author = authors.get(requestId);
    if (!author) return;
    if (more === -1) authors.delete(requestId);
    changePerson(author.shareId, author.participantId, (p) => ({ ...p, waiting: Math.max(0, p.waiting + more) }));
  };
  /** A share without any usable invite ends. */
  const endIfEmpty = (shareId: string) => {
    const share = find(shareId);
    if (!share.common && share.invites.every((i) => i.revokedAt !== null)) without(shareId);
  };
  const say = (shareId: string, from: HostChatItem['from'], room: HostChatItem['room'], peer: string | undefined, text: string) => {
    const item: HostChatItem = { id: `m-new-${++made}`, at: Date.now(), room, ...(peer ? { peer } : {}), from, text };
    chats.set(shareId, [...(chats.get(shareId) ?? []), item]);
    chatNews.tell({ shareId, item });
    return item;
  };
  const reactionNews = listeners<{ shareId: string; reaction: ReactionChange }>();
  /** Told to everybody, but not when it is so already. */
  const reactTo = (shareId: string, reaction: ReactionChange) => {
    const items = chats.get(shareId) ?? [];
    const item = items.find(({ id }) => id === reaction.ref);
    if (!isSingleEmoji(reaction.emoji)) throw refusal('invalid');
    if (!item) throw refusal('messageGone');
    if (reaction.on && whyFull(item.reactions ?? [], reaction.by.id, reaction.emoji)) throw refusal('reactionsFull');
    const changed = applyReaction(items, reaction);
    if (changed === items) return;
    chats.set(shareId, [...changed]);
    reactionNews.tell({ shareId, reaction });
  };

  const tlsOf = ({ reach, privateTls }: ShareWay): PrivateTls | null => (reach === 'private' ? privateTls ?? null : null);
  const start = async (way: ShareWay) => {
    const { reach, privateAddress } = way;
    const tunnel = reach === 'tunnel';
    if (tunnel && view.tunnel !== 'on') setView({ tunnel: 'starting' });
    await wait();
    // Nothing is guessed: `wanted_reach` in commands.rs.
    if (reach === 'private' && (!privateAddress || !tlsOf(way))) throw refusal('invalid');
    if (reach === 'private' && !addresses().some((a) => a.address === privateAddress)) throw refusal('privateAddressMissing');
    // One address is shared in one way.
    const isOther = (s: SharedTab) => isLive(s) && s.reach === 'private' && s.privateAddress === privateAddress
      && s.privateTls !== tlsOf(way);
    if (reach === 'private' && view.shares.some(isOther)) throw refusal('reachMismatch');
    if (tlsOf(way) === 'custom' && !own) throw refusal('tlsNotSet');
    if (tlsOf(way) === 'custom' && options.tlsFails) throw refusal(options.tlsFails);
    if (fails && (tunnel || !fails.startsWith('tunnel'))) {
      setShares(view.shares);
      throw refusal(fails);
    }
  };
  /** `Reach::with` in registry.rs: a local share can be opened, no other changes while it is live. */
  const joined = (old: SharedTab, way: ShareWay) => {
    const { reach, privateAddress = null } = way;
    if (old.reach === 'local') return { reach, privateAddress, privateTls: tlsOf(way) };
    const same = reach === old.reach && privateAddress === old.privateAddress && tlsOf(way) === old.privateTls;
    if (reach !== 'local' && !same) throw refusal('reachMismatch');
    return {};
  };
  /** The share of the tab, or a new one, with another invite. */
  const addTo = (tab: Pick<SharedTab, 'terminalId' | 'tabName' | 'cliType'>, way: ShareWay, add: (s: SharedTab) => Partial<SharedTab>) => {
    const old = view.shares.find((s) => s.terminalId === tab.terminalId);
    const share = old ?? fakeShare({ ...tab, shareId: `share-${tab.terminalId}`, reach: 'local' });
    const next = { ...share, ...joined(share, way), ...add(share) };
    setShares(old ? view.shares.map((s) => (s === old ? next : s)) : [...view.shares, next]);
    return find(share.shareId);
  };
  const shareOf = (inviteId: string) => view.shares.find((s) => s.invites.some((i) => i.id === inviteId));
  const checkCustomTls = async () => {
    await wait();
    if (options.tlsFails) throw refusal(options.tlsFails);
    return { expiresAt: CERT_ENDS };
  };
  /** `cut_common` in registry.rs: a yes to everyone was for those people. */
  const noCommon = (s: SharedTab): SharedTab =>
    ({ ...s, participants: s.participants.filter((p) => p.invite !== 'common'), requestsFrom: 'personal' });
  /** Nobody new gets in with the common token any more: `throw_out` and `mute` in talk.rs. */
  const closeDoor = (shareId: string) => change(shareId, (s) => ({ ...s, common: s.common && { ...s.common, open: false } }));
  const inviteRevoke = async ({ inviteId }: { inviteId: string }) => {
    const share = shareOf(inviteId);
    if (!share) throw refusal('notFound');
    closeDoor(share.shareId);
    change(share.shareId, (s) => ({
      ...s,
      invites: s.invites.map((i) => (i.id === inviteId ? { ...i, revokedAt: Date.now(), connected: false } : i)),
      participants: s.participants.filter((p) => p.inviteId !== inviteId),
    }));
    endIfEmpty(share.shareId);
  };

  return {
    setView,
    answers,
    notify: notices.tell,
    join(shareId, name) {
      const known = find(shareId).participants.find((p) => p.name === name);
      const person = { ...(known ?? fakeParticipant(name, { invite: 'common' })), connected: true };
      change(shareId, (s) => ({
        ...s,
        participants: known ? s.participants.map((p) => (p === known ? person : p)) : [...s.participants, person],
        invites: s.invites.map((i) => (i.id === person.inviteId ? { ...i, connected: true } : i)),
      }));
      return person;
    },
    leave(shareId, participantId) {
      const inviteId = find(shareId).participants.find((p) => p.id === participantId)?.inviteId;
      change(shareId, (s) => ({
        ...s,
        participants: s.participants.map((p) => (p.id === participantId ? { ...p, connected: false } : p)),
        invites: s.invites.map((i) => (i.id === inviteId ? { ...i, connected: false } : i)),
      }));
    },
    typing: (shareId, ids) => typings.tell({ shareId, ids }),
    request(shareId, participantId, text, more = {}) {
      const share = view.shares.find((s) => s.shareId === shareId);
      const person = share?.participants.find((p) => p.id === participantId);
      const requestId = more.requestId ?? `rq-${++made}`;
      authors.set(requestId, { shareId, participantId });
      waits(requestId, 1);
      requests.tell({
        requestId,
        shareId,
        terminalId: share?.terminalId ?? 't1',
        at: Date.now(),
        text,
        author: { id: participantId, name: person?.name ?? participantId, invite: person?.invite ?? 'personal' },
        via: 'web',
        ...more,
      });
      return requestId;
    },
    chat(shareId, participantId, text, room = 'all') {
      const { name, invite } = find(shareId).participants.find((p) => p.id === participantId)!;
      const from = { id: participantId, name, ...(invite === 'common' ? { common: true as const } : {}) };
      return say(shareId, from, room, room === 'direct' ? participantId : undefined, text);
    },
    state: async () => view,
    async inviteCreate({ terminalId, tabName, cliType, guestName, reach, privateAddress, privateTls }) {
      const way = { reach, privateAddress, privateTls };
      await start(way);
      const invite = fakeInvite(guestName, { id: `inv-new-${++made}`, createdAt: Date.now() });
      const { shareId, link } = addTo({ terminalId, tabName, cliType }, way, (s) => ({ invites: [...s.invites, invite] }));
      return { shareId, inviteId: invite.id, link: link!, token: `tok-of-${invite.id}` };
    },
    async inviteSecret({ inviteId }) {
      const share = shareOf(inviteId);
      return share && !forgotten.has(inviteId) ? { link: share.link, token: `tok-of-${inviteId}` } : null;
    },
    inviteRevoke,
    async commonCreate({ terminalId, tabName, cliType, max = COMMON_MAX.usual, reach, privateAddress, privateTls }) {
      const way = { reach, privateAddress, privateTls };
      await start(way);
      const { shareId, link } = addTo({ terminalId, tabName, cliType }, way, (s) => ({
        participants: noCommon(s).participants, requestsFrom: 'personal', common: fakeCommon({ createdAt: Date.now(), max }),
      }));
      forgotten.delete(shareId);
      commonTokens.set(shareId, `tok-of-common-${++made}`);
      return { shareId, link: link!, token: commonTokens.get(shareId)! };
    },
    async commonSecret({ shareId }) {
      const { common, link } = find(shareId);
      if (!common) throw refusal('commonOff');
      return forgotten.has(shareId) ? null : { link, token: commonTokens.get(shareId) ?? `tok-of-common-${shareId}` };
    },
    async commonSetMax({ shareId, max }) {
      if (max < COMMON_MAX.min || max > COMMON_MAX.max) throw refusal('invalid');
      if (!find(shareId).common) throw refusal('commonOff');
      change(shareId, (s) => ({ ...s, common: s.common && { ...s.common, max } }));
    },
    async commonOff({ shareId }) {
      if (!find(shareId).common) throw refusal('commonOff');
      change(shareId, (s) => ({ ...noCommon(s), common: null }));
      endIfEmpty(shareId);
    },
    async resume({ shareId, tabName, cliType, reach, privateAddress, privateTls }) {
      const way = { reach, privateAddress, privateTls };
      await start(way);
      change(shareId, (s) => ({
        ...s, tabName, cliType, reach, privateAddress: privateAddress ?? null, privateTls: tlsOf(way), state: 'live', pausedBy: undefined,
        allowRequests: false,
      }));
      return { shareId, link: view.shares.find((s) => s.shareId === shareId)!.link! };
    },
    async pause({ shareId, agentQuit, agentUnknown }) {
      const share = view.shares.find((s) => s.shareId === shareId);
      // The first reason stays.
      if (!share || !isLive(share)) return;
      const reason = agentQuit ? 'agentQuit' : agentUnknown ? 'agentUnknown' : null;
      change(shareId, (s) => ({
        ...s,
        state: 'paused',
        pausedBy: reason ?? 'host',
        allowRequests: false,
        invites: s.invites.map((i) => ({ ...i, connected: false })),
        participants: s.participants.map((p) => ({ ...p, connected: false, waiting: 0 })),
      }));
      if (!reason) return;
      const { terminalId, tabName } = share;
      notices.tell({ kind: 'paused', tab: { terminalId, shareId, tabName }, reason });
    },
    async end({ shareId }) { without(shareId); },
    async endForTerminal({ terminalId }) {
      const share = view.shares.find((s) => s.terminalId === terminalId);
      if (share) without(share.shareId);
      return !!share;
    },
    publish: async ({ terminalId }) => view.shares.some((s) => s.terminalId === terminalId),
    async setHostName() {},
    async allowRequests({ shareId, on, who = 'personal' }) {
      if (!isLive(find(shareId))) throw refusal('paused');
      change(shareId, (s) => ({ ...s, allowRequests: on, requestsFrom: who }));
    },
    async allowChat({ shareId, on }) { find(shareId); change(shareId, (s) => ({ ...s, allowChat: on })); },
    async allowNudge({ shareId, on }) { find(shareId); change(shareId, (s) => ({ ...s, allowNudge: on })); },
    nudge(shareId, participantId) {
      const { terminalId, participants, question = 0 } = find(shareId);
      const { id, name, invite } = participants.find((p) => p.id === participantId)!;
      nudges.tell({ shareId, terminalId, question, author: { id, name, invite } });
    },
    asks(shareId, question) { change(shareId, (s) => ({ ...s, question })); },
    onNudge: nudges.on,
    async commonOpen({ shareId, open }) {
      if (!find(shareId).common) throw refusal('commonOff');
      // The token stays the same, but others may come with it than those who were allowed to ask.
      change(shareId, (s) => ({
        ...s, common: s.common && { ...s.common, open }, requestsFrom: open && !s.common?.open ? 'personal' : s.requestsFrom,
      }));
    },
    agentChanged(shareId) {
      const requestIds = [...authors].filter(([, author]) => author.shareId === shareId).map(([id]) => id);
      requestIds.forEach((id) => authors.delete(id));
      change(shareId, (s) => ({ ...s, allowRequests: false, participants: s.participants.map((p) => ({ ...p, waiting: 0 })) }));
      // Never with an empty list. The server only looks when a request is about to be typed.
      if (requestIds.length > 0) withdrawals.tell({ shareId, requestIds, why: 'changed' });
    },
    onChatReload: chatReloads.on,
    reloadChat: (shareId) => chatReloads.tell({ shareId }),
    async participantMute({ shareId, participantId, muted }) {
      const person = find(shareId).participants.find((p) => p.id === participantId);
      if (!person) throw refusal('participantNotFound');
      if (muted) closeDoor(shareId);
      // What this person has waiting is taken back.
      changePerson(shareId, participantId, (p) => ({ ...p, chatMuted: muted, waiting: muted ? 0 : p.waiting }));
    },
    async participantKick({ shareId, participantId }) {
      const person = find(shareId).participants.find((p) => p.id === participantId);
      if (!person) throw refusal('participantNotFound');
      if (person.inviteId) return inviteRevoke({ inviteId: person.inviteId });
      closeDoor(shareId);
      change(shareId, (s) => ({ ...s, participants: s.participants.filter((p) => p.id !== participantId) }));
    },
    async requestAck(answer) {
      answers.push(answer);
      if (!answer.accepted) waits(answer.requestId, -1);
      return true;
    },
    async requestDone(answer) { answers.push(answer); waits(answer.requestId, -1); },
    // Nothing is taken yet when a line starts here.
    async requestsReset() {},
    requestGate: async ({ shareId, requestId }) => {
      const share = view.shares.find((s) => s.shareId === shareId);
      if (!share || !isLive(share)) return { ok: false, reason: 'paused' };
      if (share.allowRequests && !authors.has(requestId)) return { ok: false, reason: 'withdrawn' };
      return share.allowRequests ? options.gate ?? { ok: true } : { ok: false, reason: 'notAllowed' };
    },
    ownGate: async ({ shareId }) => {
      const share = view.shares.find((s) => s.shareId === shareId);
      if (!share || !isLive(share)) return { ok: false, reason: 'paused' };
      return share.allowRequests ? options.gate ?? { ok: true } : { ok: false, reason: 'notAllowed' };
    },
    onWithdrawn: withdrawals.on,
    onOrder: orders.on,
    order(what, requestId) {
      const orderId = `order-${++made}`;
      const shareId = authors.get(requestId)?.shareId ?? 'share-t1';
      orders.tell({ orderId, shareId, terminalId: view.shares.find((s) => s.shareId === shareId)?.terminalId ?? 't1', requestId, what });
      return orderId;
    },
    orderAnswers,
    async orderAnswer(answer) { orderAnswers.push(answer); return true; },
    queues,
    async publishQueue(line) {
      queues.push(line);
      return view.shares.some((s) => s.terminalId === line.terminalId);
    },
    async chatSend(args: ChatSendArgs) {
      if (!isLive(find(args.shareId))) throw refusal('paused');
      return say(args.shareId, { id: 'host', name: '희성', host: true }, args.room, args.room === 'direct' ? args.participantId : undefined, args.text);
    },
    chatList: async ({ shareId }) => chats.get(shareId) ?? [],
    async tunnelCheck() {
      await wait();
      return { installed: fails !== 'tunnelMissing', path: null, version: null };
    },
    tunnelInstallPlan: async () => options.installPlan ?? { kind: 'command', command: 'sh /app/scripts/install-cloudflared.sh' },
    async privateAddresses() {
      await wait();
      return addresses();
    },
    customTls: async () => own,
    checkCustomTls,
    async setCustomTls(files) {
      const check = await checkCustomTls();
      own = { ...files, hostName: files.hostName.trim().toLowerCase() };
      return check;
    },
    async clearCustomTls() { own = null; },
    onState: states.on,
    onNotice: notices.on,
    onRequest: requests.on,
    onTyping: typings.on,
    onChat: chatNews.on,
    async chatReact({ shareId, messageId, emoji, on }) {
      const share = find(shareId);
      if (!isLive(share)) throw refusal('paused');
      if (!share.allowChat) throw refusal('chatOff');
      const peer = chats.get(shareId)?.find(({ id }) => id === messageId)?.peer;
      if (peer && !share.participants.some(({ id }) => id === peer)) throw refusal('participantNotFound');
      reactTo(shareId, { ref: messageId, emoji, on, by: { id: 'host', name: '희성', host: true } });
    },
    react(shareId, by, messageId, emoji, on = true) {
      const person = typeof by === 'string' ? find(shareId).participants.find(({ id }) => id === by)! : null;
      const author = person ? { id: person.id, name: person.name, ...(person.invite === 'common' ? { common: true as const } : {}) } : by;
      reactTo(shareId, { ref: messageId, emoji, on, by: author as ReactionChange['by'] });
    },
    forget(shareId, messageId) { chats.set(shareId, (chats.get(shareId) ?? []).filter(({ id }) => id !== messageId)); },
    onChatReaction: reactionNews.on,
  };
}
