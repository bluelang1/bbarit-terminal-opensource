// Everything the host side of a shared terminal asks of the Rust side, and the only file that knows
// its command and event names (src-tauri/src/share/commands.rs, types in host.rs). Stage 3 of
// docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md: guests watch, chat, and send
// requests when the host allows it.
//
// Tokens come back from inviteCreate, inviteSecret, commonCreate and commonSecret only. They go to
// the screen or the clipboard and nowhere else: not into a store, a log, a notice or an error text.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { ChatAuthor, EndReason, HistoryItem, LineReason, Reaction, ReactionChange, Status } from '../protocol';

/** `paused`: loaded after a restart, or paused by the host. `lost`: the tunnel broke. */
export type ShareLifeState = 'live' | 'paused' | 'lost';
export type TunnelState = 'off' | 'starting' | 'on' | 'lost';

/**
 * From where a share can be watched, besides this computer: over the internet (tunnel), at one
 * private address of this computer, or from nowhere else.
 */
export type Reach = 'tunnel' | 'private' | 'local';

/**
 * How a private share is encrypted: plain http, HTTPS with a certificate the app makes itself, or
 * with one of the host's own (`CustomTls`).
 */
export type PrivateTls = 'off' | 'self' | 'custom';

/** Where the host's own certificate is. Never what is in the files. */
export interface CustomTls {
  /** Full paths of PEM files. The certificate itself comes first in its file. */
  certPath: string;
  keyPath: string;
  /** The name in the links, in lower case. It has to lead to the private address; nobody checks that. */
  hostName: string;
}

export interface CustomTlsCheck {
  /** When the certificate ends, in milliseconds since the epoch. */
  expiresAt: number;
}

/**
 * What a start asks for. The Rust side refuses `private` without an address and without
 * `privateTls`, so one that is forgotten never opens a share without HTTPS.
 */
export type ShareWay = { reach: Reach; privateAddress?: string; privateTls?: PrivateTls };

export interface ShareInviteView {
  id: string;
  name: string;
  createdAt: number;
  revokedAt: number | null;
  connected: boolean;
}

/** common: the guest came with the token for everybody and chose the name itself. */
export type InviteKind = 'personal' | 'common';

/** A person who was connected since the share exists. */
export interface ShareParticipant {
  /** The same person has the same id for as long as the share exists. */
  id: string;
  name: string;
  invite: InviteKind;
  /** Only with a personal invite. */
  inviteId?: string;
  connected: boolean;
  chatMuted: boolean;
  /** How many requests of this guest wait for their turn. */
  waiting: number;
}

/** One link and token for several people. */
export interface CommonInvite {
  createdAt: number;
  /** Both count people: a second browser tab of the same person takes the place of the first. */
  max: number;
  connected: number;
  /** False after somebody was removed: only people who were here before get in with the token. */
  open: boolean;
}
/** Whose requests are taken while requests are allowed. `personal`: not those of the common invite. */
export type RequestsFrom = 'personal' | 'all';
/** The limits of `max`, and what it is when nobody chose one. Same as in the Rust side. */
export const COMMON_MAX = { min: 2, max: 50, usual: 10 } as const;

export interface SharedTab {
  terminalId: string;
  shareId: string;
  tabName: string;
  cliType: string;
  state: ShareLifeState;
  /** Why it is not live. Left out while it is, or when the Rust side says something newer. */
  pausedBy?: PausedBy;
  reach: Reach;
  /** Of a private share, also while this computer does not have it. */
  privateAddress: string | null;
  /** null unless the share is private. */
  privateTls: PrivateTls | null;
  /** SHA-256 of the certificate guests are shown, `AB:CD:…`. Only for `self`, and only while live. */
  certFingerprint: string | null;
  /** The same for all guests of the tab. Only while live. */
  link: string | null;
  /** How many are watching now. */
  guests: number;
  invites: ShareInviteView[];
  /** Guests may send requests that are typed into the tab. Off after every start and resume. */
  allowRequests: boolean;
  requestsFrom: RequestsFrom;
  allowChat: boolean;
  /** Guests may call the host while the agent waits for an answer. */
  allowNudge: boolean;
  /** While the agent waits for an answer: the number of that question. */
  question?: number;
  /** Without those who were removed. */
  participants: ShareParticipant[];
  common: CommonInvite | null;
}

/** The way a share has, to go on in the same one. Never a wider one, whatever is missing. */
export const wayOf = ({ reach, privateAddress, privateTls }: Pick<SharedTab, 'reach' | 'privateAddress' | 'privateTls'>): ShareWay =>
  (reach === 'private' && privateAddress ? { reach, privateAddress, ...(privateTls ? { privateTls } : {}) } : { reach });

export interface PrivateAddress {
  address: string;
  /** The network interface that has it, `utun4` for example. */
  interface: string;
  /** A VPN encrypts what passes through it, a local network does not. */
  kind: 'vpn' | 'lan';
}

export interface ShareHostView {
  /** False until the saved shares are loaded, right after the start of the app. */
  ready: boolean;
  /** One for all public shares. What it is says nothing about the others. */
  tunnel: TunnelState;
  /** The public address; without a tunnel the one on this computer. No slash at the end. */
  linkBase: string | null;
  /** The last change is not saved yet; the Rust side tries again by itself. */
  unsaved: boolean;
  shares: SharedTab[];
}

export interface ShareSecret {
  /** null while the share is not live. */
  link: string | null;
  token: string;
}

export interface NewShareInvite {
  shareId: string;
  inviteId: string;
  link: string;
  token: string;
}

export type NewCommonInvite = Omit<NewShareInvite, 'inviteId'>;

export interface ShareGuest {
  terminalId: string;
  shareId: string;
  /** "common" for every guest of the common invite: only `participantId` tells those apart. */
  inviteId: string;
  name: string;
  participantId?: string;
  common?: true;
}

export type ShareNotice =
  /** replaced: the same invite connected from somewhere else, and the older connection was dropped. */
  | { kind: 'connected' | 'replaced'; guest: ShareGuest }
  /** Without a reason the guest left by itself. */
  | { kind: 'disconnected'; guest: ShareGuest; reason: EndReason | null }
  | { kind: 'tunnelLost' }
  /** Not the host's own doing. Said once, whether a window or the Rust side found out. */
  | { kind: 'paused'; tab: Pick<SharedTab, 'terminalId' | 'shareId' | 'tabName'>; reason: PauseNews };

/** With one of the two reasons it is not the host's own doing, so all windows get the `paused` notice. */
export type SharePauseArgs = { shareId: string; agentQuit?: boolean; agentUnknown?: boolean };

export interface TunnelCheck {
  installed: boolean;
  path: string | null;
  version: string | null;
}

/** How cloudflared gets onto this computer. `page`: only by hand, from the download page. */
export type InstallPlan = { kind: 'command'; command: string } | { kind: 'page' };

export interface SharePublishArgs {
  terminalId: string;
  /** null: the terminal has no agent status any more. Left out: unchanged. */
  status?: Status | null;
  /** The whole list, newest first. Left out: unchanged. */
  history?: GuestHistoryItem[];
}

/** Why a guest's request was not typed. */
export type RefusedReason =
  | 'not-allowed' | 'blocked' | 'typing' | 'no-writer' | 'cancelled' | 'queue-full' | 'no-agent' | 'invalid' | 'too-long' | 'rate';

/** A line of the history as guests get it. The last four are only on requests of guests. */
export type GuestHistoryItem = Omit<HistoryItem, 'from' | 'common' | 'status' | 'reason'> & {
  /** Participant id. */
  from?: string;
  common?: true;
  status?: 'queued' | 'sent' | 'refused';
  reason?: RefusedReason;
};

/** A guest's text for the agent, as the server took it. Nothing in here is a reason to trust it. */
export interface CollabRequest {
  requestId: string;
  shareId: string;
  terminalId: string;
  at: number;
  text: string;
  author: { id: string; name: string; invite: InviteKind };
  via: 'web';
}

/** One message between people. Never typed anywhere. */
export interface HostChatItem {
  id: string;
  at: number;
  /** direct: between the host and one guest, `peer`. */
  room: 'all' | 'direct';
  /** Participant id, only with `direct`. */
  peer?: string;
  /** The host's id is "host". */
  from: ChatAuthor;
  text: string;
  /** In the order of their first use. Left out when there are none. */
  reactions?: Reaction[];
}

export interface RequestGate {
  ok: boolean;
  /** withdrawn: taken back, or not known. changed: another program than when requests were allowed. */
  reason?: 'paused' | 'notAllowed' | 'shell' | 'unknown' | 'withdrawn' | 'changed';
}

/** The author of a waiting request wants to take it back, or to have it typed now. The server knows that it is the author. */
export interface GuestOrder {
  orderId: string;
  shareId: string;
  terminalId: string;
  requestId: string;
  what: 'cancel' | 'send';
}

/** Requests that the server took back. They must not be typed any more, whatever is allowed later. */
export interface WithdrawnRequests {
  shareId: string;
  requestIds: string[];
  /** For the log only: the window does the same for each. */
  why: string;
}

export type ChatSendArgs = { shareId: string; text: string } & ({ room: 'all' } | { room: 'direct'; participantId: string });

export interface ShareApi {
  state(): Promise<ShareHostView>;
  /**
   * `reach`: another one than that of a live share opens a local one, with its earlier invites, and
   * is refused for any other (`reachMismatch`); `local` leaves the share as it is.
   */
  inviteCreate(args: {
    terminalId: string; tabName: string; cliType: string; guestName: string;
    /** Only into this share: `notFound` when it has ended, instead of a new one. */
    shareId?: string;
  } & ShareWay): Promise<NewShareInvite>;
  /** null: made before the app was last started, so nobody has its token any more but the guest. */
  inviteSecret(args: { inviteId: string }): Promise<ShareSecret | null>;
  /** The last usable invite takes the share with it. */
  inviteRevoke(args: { inviteId: string }): Promise<void>;
  /** Like inviteCreate, for several people. A second one replaces the token and drops who used it. */
  commonCreate(args: {
    terminalId: string; tabName: string; cliType: string; max?: number; shareId?: string;
  } & ShareWay): Promise<NewCommonInvite>;
  /** null: as with inviteSecret. */
  commonSecret(args: { shareId: string }): Promise<ShareSecret | null>;
  /** Nobody who is connected is dropped. */
  commonSetMax(args: { shareId: string; max: number }): Promise<void>;
  /** The last usable invite takes the share with it. */
  commonOff(args: { shareId: string }): Promise<void>;
  /** With what runs in the tab now, which may not be what was shared. The share gets this `reach`. */
  resume(args: { shareId: string; tabName: string; cliType: string } & ShareWay): Promise<{ shareId: string; link: string }>;
  pause(args: SharePauseArgs): Promise<void>;
  end(args: { shareId: string }): Promise<void>;
  /** For a tab that is being closed. False: it was not shared. */
  endForTerminal(args: { terminalId: string }): Promise<boolean>;
  /** False: the terminal is not shared. */
  publish(args: SharePublishArgs): Promise<boolean>;
  /** An empty name is refused. */
  setHostName(args: { name: string }): Promise<void>;
  /**
   * Refused unless the share is live (`paused`), where the system cannot tell what runs in the tab
   * (`noLook`, Windows), and while the tab's own shell is in front (`noAgent`). `who` is `personal`
   * when it is left out. `cancelled`: requests were stopped or chosen anew during the look, and the
   * state says what counts.
   */
  allowRequests(args: { shareId: string; on: boolean; who?: RequestsFrom }): Promise<void>;
  allowChat(args: { shareId: string; on: boolean }): Promise<void>;
  allowNudge(args: { shareId: string; on: boolean }): Promise<void>;
  /**
   * A guest calls the host, because the agent waits for an answer. For the main window only. The server has
   * checked already that it waits, and that nobody calls too often. `question` as in SharedTab.
   */
  onNudge(fn: (call: { shareId: string; terminalId: string; question: number; author: Pick<ShareParticipant, 'id' | 'name' | 'invite'> }) => void): Promise<() => void>;
  /**
   * Lets new people in again after somebody was removed or blocked, with the same token: who has it
   * can come back as somebody else. A new token opens it too, and keeps them out.
   */
  commonOpen(args: { shareId: string; open: boolean }): Promise<void>;
  /** Some chat messages were not told: ask for the list again. */
  onChatReload(fn: (chat: { shareId: string }) => void): Promise<() => void>;
  /** Chat and requests of this person. Muting one of the common invite closes it to new people. */
  participantMute(args: { shareId: string; participantId: string; muted: boolean }): Promise<void>;
  /** Personal: the invite is revoked. Common: this browser stays out until the share ends. */
  participantKick(args: { shareId: string; participantId: string }): Promise<void>;
  /** False: too late, the guest was told no already. The request must be dropped, never typed. */
  requestAck(args: { requestId: string; accepted: boolean; reason?: RefusedReason }): Promise<boolean>;
  requestDone(args: { requestId: string; status: 'sent' | 'refused'; reason?: RefusedReason }): Promise<void>;
  /** All that this window has taken so far is over, in every share. For its start, when it knows of none. */
  requestsReset(): Promise<void>;
  /** Right before a guest's text is typed: a fresh look at the share and at what runs in the tab. */
  requestGate(args: { shareId: string; requestId: string }): Promise<RequestGate>;
  /** The same before a text of the host's own from the line, which the server has no request for. */
  ownGate(args: { shareId: string }): Promise<RequestGate>;
  /** For the main window only. Resolves to the function that stops listening. */
  onWithdrawn(fn: (withdrawn: WithdrawnRequests) => void): Promise<() => void>;
  /** For the main window only, which answers each one within 3 seconds. */
  onOrder(fn: (order: GuestOrder) => void): Promise<() => void>;
  /** False: too late, the guest was told already that nobody answered. */
  orderAnswer(args: { orderId: string; ok: boolean; reason?: LineReason }): Promise<boolean>;
  /** The requests that wait, in their order, for the guests. False: the tab is not shared. */
  publishQueue(args: { terminalId: string; ids: string[]; authorCanSend: boolean }): Promise<boolean>;
  chatSend(args: ChatSendArgs): Promise<HostChatItem>;
  /** All that is in memory, oldest first. */
  chatList(args: { shareId: string }): Promise<HostChatItem[]>;
  /** `quick`: only in folders, without asking the login shell. For looking again and again. */
  tunnelCheck(args?: { quick: boolean }): Promise<TunnelCheck>;
  /** Installs nothing itself. */
  tunnelInstallPlan(): Promise<InstallPlan>;
  /** Those this computer has now, VPNs first. */
  privateAddresses(): Promise<PrivateAddress[]>;
  /** The host's own certificate for `privateTls: 'custom'`. null: none is set. */
  customTls(): Promise<CustomTls | null>;
  /** Changes nothing. What is wrong is told by the `tls…` code it rejects with. */
  checkCustomTls(args: CustomTls): Promise<CustomTlsCheck>;
  /** Checks too, and keeps only what is fine. Live shares go on with what they have until a pause. */
  setCustomTls(args: CustomTls): Promise<CustomTlsCheck>;
  clearCustomTls(): Promise<void>;
  /** All five resolve to the function that stops listening. */
  onState(fn: (view: ShareHostView) => void): Promise<() => void>;
  onNotice(fn: (notice: ShareNotice) => void): Promise<() => void>;
  /** For the main window only. */
  onRequest(fn: (request: CollabRequest) => void): Promise<() => void>;
  /** Who is writing a request now, as participant ids. */
  onTyping(fn: (typing: { shareId: string; ids: string[] }) => void): Promise<() => void>;
  /** The host's own messages too. */
  onChat(fn: (chat: { shareId: string; item: HostChatItem }) => void): Promise<() => void>;
  /**
   * `on` says how it should be, so the same one twice changes nothing. Answers with nothing: the change
   * comes through onChatReaction.
   */
  chatReact(args: { shareId: string; messageId: string; emoji: string; on: boolean }): Promise<void>;
  /** Somebody reacted to a message or took it back, the host too. The message may be gone here. */
  onChatReaction(fn: (chat: { shareId: string; reaction: ReactionChange }) => void): Promise<() => void>;
}

export const EMPTY_VIEW: ShareHostView = { ready: false, tunnel: 'off', linkBase: null, unsaved: false, shares: [] };

/** addressGone: this computer lost the private address of the share. */
export type PausedBy = 'restart' | 'host' | 'agentQuit' | 'agentUnknown' | 'tunnelLost' | 'addressGone';
const PAUSED_BY: readonly unknown[] = ['restart', 'host', 'agentQuit', 'agentUnknown', 'tunnelLost', 'addressGone'] satisfies PausedBy[];
/** The reasons that come with a notice. */
export type PauseNews = Extract<PausedBy, 'agentQuit' | 'agentUnknown' | 'addressGone'>;
const PAUSE_NEWS: readonly unknown[] = ['agentQuit', 'agentUnknown', 'addressGone'] satisfies PauseNews[];
const LIFE_STATES: readonly unknown[] = ['live', 'paused', 'lost'] satisfies ShareLifeState[];
const TUNNEL_STATES: readonly unknown[] = ['off', 'starting', 'on', 'lost'] satisfies TunnelState[];
const REACHES: readonly unknown[] = ['tunnel', 'private', 'local'] satisfies Reach[];
const PRIVATE_TLS: readonly unknown[] = ['off', 'self', 'custom'] satisfies PrivateTls[];
const GATE_REASONS: readonly unknown[] = [
  'paused', 'notAllowed', 'shell', 'unknown', 'withdrawn', 'changed',
] satisfies RequestGate['reason'][];
function gateAnswer(answer: unknown): RequestGate {
  if (isObject(answer) && answer.ok === true) return { ok: true };
  return { ok: false, reason: isObject(answer) && GATE_REASONS.includes(answer.reason) ? answer.reason as RequestGate['reason'] : 'unknown' };
}

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' ? v : '');
const number = (v: unknown) => (typeof v === 'number' ? v : 0);
const list = <T>(v: unknown, parse: (item: unknown) => T | null): T[] =>
  (Array.isArray(v) ? v.flatMap((item: unknown) => parse(item) ?? []) : []);
/** Whatever is not known to be personal gets the mark of a name that nobody checked. */
const inviteKind = (v: unknown): InviteKind => (v === 'personal' ? 'personal' : 'common');

function toInvite(v: unknown): ShareInviteView | null {
  if (!isObject(v) || !text(v.id)) return null;
  return {
    id: text(v.id),
    name: text(v.name),
    createdAt: number(v.createdAt),
    revokedAt: typeof v.revokedAt === 'number' ? v.revokedAt : null,
    connected: v.connected === true,
  };
}

function toParticipant(v: unknown): ShareParticipant | null {
  if (!isObject(v) || !text(v.id)) return null;
  return {
    id: text(v.id),
    name: text(v.name),
    invite: inviteKind(v.invite),
    ...(text(v.inviteId) ? { inviteId: text(v.inviteId) } : {}),
    connected: v.connected === true,
    chatMuted: v.chatMuted === true,
    waiting: number(v.waiting),
  };
}

function toSharedTab(v: unknown): SharedTab | null {
  if (!isObject(v) || !text(v.shareId) || !text(v.terminalId) || !LIFE_STATES.includes(v.state)) return null;
  const isPrivate = v.reach === 'private';
  const privateTls = isPrivate && PRIVATE_TLS.includes(v.privateTls) ? v.privateTls as PrivateTls : null;
  return {
    terminalId: text(v.terminalId),
    shareId: text(v.shareId),
    tabName: text(v.tabName),
    cliType: text(v.cliType),
    state: v.state as ShareLifeState,
    ...(PAUSED_BY.includes(v.pausedBy) ? { pausedBy: v.pausedBy as PausedBy } : {}),
    // The narrowest one, because starting again uses it. Also when it is not known how a private
    // share is encrypted: it must not come back without HTTPS.
    reach: REACHES.includes(v.reach) && (!isPrivate || privateTls) ? v.reach as Reach : 'local',
    privateAddress: text(v.privateAddress) || null,
    privateTls,
    certFingerprint: text(v.certFingerprint) || null,
    link: text(v.link) || null,
    guests: number(v.guests),
    invites: list(v.invites, toInvite),
    // Only a clear yes lets anybody type.
    allowRequests: v.allowRequests === true,
    allowChat: v.allowChat !== false,
    allowNudge: v.allowNudge !== false,
    question: typeof v.question === 'number' ? v.question : undefined,
    participants: list(v.participants, toParticipant),
    common: isObject(v.common)
      ? {
        createdAt: number(v.common.createdAt), max: number(v.common.max), connected: number(v.common.connected),
        open: v.common.open !== false,
      }
      : null,
    requestsFrom: v.requestsFrom === 'all' ? 'all' : 'personal',
  };
}

function toPrivateAddress(v: unknown): PrivateAddress | null {
  if (!isObject(v) || !text(v.address)) return null;
  return { address: text(v.address), interface: text(v.interface), kind: v.kind === 'vpn' ? 'vpn' : 'lan' };
}

/** Copies the known fields only, so nothing else that may be in the payload is kept. */
export function toHostView(v: unknown): ShareHostView {
  if (!isObject(v)) return EMPTY_VIEW;
  return {
    ready: v.ready === true,
    tunnel: TUNNEL_STATES.includes(v.tunnel) ? v.tunnel as TunnelState : 'off',
    linkBase: text(v.linkBase) || null,
    unsaved: v.unsaved === true,
    shares: list(v.shares, toSharedTab),
  };
}

export function toShareNotice(v: unknown): ShareNotice | null {
  if (!isObject(v)) return null;
  if (v.kind === 'tunnelLost') return { kind: 'tunnelLost' };
  if (v.kind === 'paused') {
    if (!PAUSE_NEWS.includes(v.reason) || !isObject(v.tab) || !text(v.tab.terminalId)) return null;
    const { terminalId, shareId, tabName } = v.tab;
    const tab = { terminalId: text(terminalId), shareId: text(shareId), tabName: text(tabName) };
    return { kind: 'paused', tab, reason: v.reason as PauseNews };
  }
  if (!isObject(v.guest) || !text(v.guest.terminalId)) return null;
  const { terminalId, shareId, inviteId, name, participantId, common } = v.guest;
  const guest: ShareGuest = {
    terminalId: text(terminalId), shareId: text(shareId), inviteId: text(inviteId), name: text(name),
    ...(text(participantId) ? { participantId: text(participantId) } : {}),
    ...(common === true ? { common } : {}),
  };
  if (v.kind === 'connected' || v.kind === 'replaced') return { kind: v.kind, guest };
  return v.kind === 'disconnected' ? { kind: v.kind, guest, reason: (text(v.reason) || null) as EndReason | null } : null;
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function toCollabRequest(v: unknown): CollabRequest | null {
  if (!isObject(v) || !isObject(v.author) || typeof v.text !== 'string' || !REQUEST_ID_RE.test(text(v.requestId))) return null;
  if (!text(v.shareId) || !text(v.terminalId) || !text(v.author.id)) return null;
  return {
    requestId: text(v.requestId),
    shareId: text(v.shareId),
    terminalId: text(v.terminalId),
    at: number(v.at) || Date.now(),
    text: v.text,
    author: { id: text(v.author.id), name: text(v.author.name), invite: inviteKind(v.author.invite) },
    via: 'web',
  };
}

export function toChatItem(v: unknown): HostChatItem | null {
  if (!isObject(v) || !isObject(v.from) || !text(v.id) || typeof v.text !== 'string') return null;
  const direct = v.room === 'direct';
  // One whose room is not clear must not turn up in the room of everybody.
  if ((!direct && v.room !== 'all') || (direct && !text(v.peer))) return null;
  const reactions = list(v.reactions, toReaction);
  return {
    id: text(v.id),
    at: number(v.at),
    room: direct ? 'direct' : 'all',
    ...(direct ? { peer: text(v.peer) } : {}),
    from: toAuthor(v.from),
    text: v.text,
    ...(reactions.length ? { reactions } : {}),
  };
}

const toAuthor = (v: Fields): ChatAuthor => ({
  id: text(v.id),
  name: text(v.name),
  ...(v.host === true ? { host: true } : {}),
  ...(v.common === true ? { common: true } : {}),
});

function toReaction(v: unknown): Reaction | null {
  if (!isObject(v) || !text(v.emoji)) return null;
  const by = list(v.by, (person) => (isObject(person) && text(person.id) ? toAuthor(person) : null));
  return by.length ? { emoji: text(v.emoji), by } : null;
}

export function toReactionChange(v: unknown): ReactionChange | null {
  if (!isObject(v) || !isObject(v.by) || !text(v.by.id) || !text(v.ref) || !text(v.emoji) || typeof v.on !== 'boolean') return null;
  return { ref: text(v.ref), emoji: text(v.emoji), on: v.on, by: toAuthor(v.by) };
}

/** One line with both. What follows `#` is never sent to a server. */
export const linkWithToken = (link: string, token: string) => `${link}#token=${token}`;

const ERROR_CODES = [
  'invalid', 'notFound', 'terminalGone', 'shell', 'noAgent', 'paused', 'cancelled', 'tooManyInvites', 'notReady', 'guestPageMissing',
  'portBusy', 'tunnelMissing', 'tunnelTimeout', 'tunnelFailed', 'privateAddressMissing', 'reachMismatch', 'closing', 'internal',
  // About people and chat.
  'participantNotFound', 'commonOff', 'textInvalid', 'textTooLong', 'chatOff', 'messageGone', 'reactionsFull',
  // About HTTPS at a private address; all but the first about the host's own certificate.
  'tlsFailed', 'tlsNotSet', 'tlsPathInvalid', 'tlsHostNameInvalid', 'tlsCertUnreadable', 'tlsKeyUnreadable', 'tlsNotACertificate',
  'tlsNotAKey', 'tlsKeyMismatch', 'tlsExpired', 'tlsNotYetValid', 'tlsNameMismatch', 'tlsEarlierInUse',
  // Said by the window, not by the Rust side, which cannot tell (shareStore.ts).
  'agentGone', 'agentUnknown',
  // The system cannot tell what runs in a tab.
  'noLook',
] as const;
export type ShareErrorCode = (typeof ERROR_CODES)[number];

export interface ShareError {
  code: ShareErrorCode;
  /** English, for the cases that a sentence of ours cannot explain. */
  message: string;
}

const TOKEN_RE = /(bb[sg]_)[A-Za-z0-9_-]+/g;

/** What a command rejected with, safe to show. Anything unknown is `internal`. */
export function shareError(error: unknown): ShareError {
  const fields = isObject(error) ? error : { message: error };
  return {
    code: ERROR_CODES.find((code) => code === fields.code) ?? 'internal',
    message: text(fields.message).replace(TOKEN_RE, '$1…').trim(),
  };
}

const nothing = () => {};

/** What cannot be read is left out. */
const listenTo = async <T>(event: string, parse: (payload: unknown) => T | null, fn: (value: T) => void) => (isTauri()
  ? listen(event, (e) => {
    const value = parse(e.payload);
    if (value) fn(value);
  })
  : nothing);

export const tauriShareApi: ShareApi = {
  state: async () => (isTauri() ? toHostView(await invoke('share_state')) : { ...EMPTY_VIEW, ready: true }),
  inviteCreate: (args) => invoke('share_invite_create', args),
  inviteSecret: (args) => invoke('share_invite_secret', args),
  inviteRevoke: (args) => invoke('share_invite_revoke', args),
  commonCreate: (args) => invoke('share_common_create', args),
  commonSecret: (args) => invoke('share_common_secret', args),
  commonSetMax: (args) => invoke('share_common_set_max', args),
  commonOff: (args) => invoke('share_common_off', args),
  resume: (args) => invoke('share_resume', args),
  pause: (args) => invoke('share_pause', args),
  end: (args) => invoke('share_end', args),
  endForTerminal: (args) => invoke('share_end_for_terminal', args),
  publish: ({ terminalId, status, history }) => invoke('share_publish', {
    terminalId,
    ...(status === undefined ? {} : { status }),
    ...(history === undefined ? {} : { history }),
  }),
  setHostName: (args) => invoke('share_set_host_name', args),
  allowRequests: (args) => invoke('share_allow_requests', args),
  allowChat: (args) => invoke('share_allow_chat', args),
  allowNudge: (args) => invoke('share_allow_nudge', args),
  onNudge: (fn) => listenTo('share-nudge', (v) => {
    if (!isObject(v) || !isObject(v.author) || !text(v.shareId) || !text(v.terminalId) || !text(v.author.id)) return null;
    if (typeof v.question !== 'number') return null;
    const { id, name, invite } = v.author;
    return { shareId: text(v.shareId), terminalId: text(v.terminalId), question: v.question, author: { id: text(id), name: text(name), invite: inviteKind(invite) } };
  }, fn),
  commonOpen: (args) => invoke('share_common_open', args),
  onChatReload: (fn) => listenTo('share-chat', (v) => (isObject(v) && v.reload === true && text(v.shareId)
    ? { shareId: text(v.shareId) }
    : null), fn),
  participantMute: (args) => invoke('share_participant_mute', args),
  participantKick: (args) => invoke('share_participant_kick', args),
  requestAck: async (args) => (await invoke('share_request_ack', args)) === true,
  requestDone: (args) => invoke('share_request_done', args),
  requestsReset: () => invoke('share_requests_reset'),
  requestGate: async (args) => gateAnswer(await invoke('share_request_gate', args)),
  ownGate: async (args) => gateAnswer(await invoke('share_own_gate', args)),
  onWithdrawn: (fn) => listenTo('share-request-withdrawn', (v) => (isObject(v) && text(v.shareId)
    ? { shareId: text(v.shareId), requestIds: list(v.requestIds, (id) => text(id) || null), why: text(v.why) }
    : null), fn),
  onOrder: (fn) => listenTo('share-request-order', (v) => {
    if (!isObject(v) || (v.what !== 'cancel' && v.what !== 'send')) return null;
    const order: GuestOrder = {
      orderId: text(v.orderId), shareId: text(v.shareId), terminalId: text(v.terminalId), requestId: text(v.requestId), what: v.what,
    };
    return order.orderId && order.terminalId && order.requestId ? order : null;
  }, fn),
  orderAnswer: (args) => invoke('share_order_answer', args),
  publishQueue: (args) => invoke('share_queue_publish', args),
  chatSend: (args) => invoke('share_chat_send', args),
  chatList: async (args) => list(await invoke('share_chat_list', args), toChatItem),
  tunnelCheck: (args) => invoke('share_tunnel_check', args),
  tunnelInstallPlan: () => invoke('share_tunnel_install_plan'),
  privateAddresses: async () => list(await invoke('share_private_addresses'), toPrivateAddress),
  customTls: () => invoke('share_custom_tls_get'),
  checkCustomTls: ({ certPath, keyPath, hostName }) => invoke('share_custom_tls_check', { certPath, keyPath, hostName }),
  setCustomTls: ({ certPath, keyPath, hostName }) => invoke('share_custom_tls_set', { certPath, keyPath, hostName }),
  clearCustomTls: () => invoke('share_custom_tls_clear'),
  onState: (fn) => listenTo('share-state', toHostView, fn),
  onNotice: (fn) => listenTo('share-notice', toShareNotice, fn),
  onRequest: (fn) => listenTo('share-request', toCollabRequest, fn),
  onTyping: (fn) => listenTo('share-typing', (v) => (isObject(v) && text(v.shareId)
    ? { shareId: text(v.shareId), ids: list(v.ids, (id) => text(id) || null) }
    : null), fn),
  onChat: (fn) => listenTo('share-chat', (v) => {
    const item = isObject(v) && text(v.shareId) ? toChatItem(v.item) : null;
    return item ? { shareId: text((v as Fields).shareId), item } : null;
  }, fn),
  chatReact: (args) => invoke('share_chat_react', args),
  onChatReaction: (fn) => listenTo('share-chat', (v) => {
    const reaction = isObject(v) && text(v.shareId) ? toReactionChange(v.reaction) : null;
    return reaction ? { shareId: text((v as Fields).shareId), reaction } : null;
  }, fn),
};
