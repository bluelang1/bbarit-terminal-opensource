// Everything the host side of a shared terminal asks of the Rust side, and the only file that knows
// its command and event names (src-tauri/src/share/commands.rs, types in host.rs). View only:
// stage 2 of docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md.
//
// Tokens come back from inviteCreate and inviteSecret only. They go to the screen or the clipboard
// and nowhere else: not into a store, a log, a notice or an error text.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { EndReason, HistoryItem, Status } from '../protocol';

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
 * What a start asks for. The Rust side refuses `private` without an address, and without
 * `privateTls`: left out here, it is sent as `off`.
 */
export type ShareWay = { reach: Reach; privateAddress?: string; privateTls?: PrivateTls };

export interface ShareInviteView {
  id: string;
  name: string;
  createdAt: number;
  revokedAt: number | null;
  connected: boolean;
}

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

export interface ShareGuest {
  terminalId: string;
  shareId: string;
  inviteId: string;
  name: string;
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
  history?: HistoryItem[];
}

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
  /** `quick`: only in folders, without asking the login shell. For looking again and again. */
  tunnelCheck(args?: { quick: boolean }): Promise<TunnelCheck>;
  /** Installs nothing itself. */
  tunnelInstallPlan(): Promise<InstallPlan>;
  /** Those this computer has now, VPNs first. */
  privateAddresses(): Promise<PrivateAddress[]>;
  /** The host's own certificate for `privateTls: 'custom'`. null: none is set. */
  customTls(): Promise<CustomTls | null>;
  /** Changes nothing. What is wrong is told by the code it rejects with, see `tlsErrorCode`. */
  checkCustomTls(args: CustomTls): Promise<CustomTlsCheck>;
  /** Checks too, and keeps only what is fine. Live shares go on with what they have until a pause. */
  setCustomTls(args: CustomTls): Promise<CustomTlsCheck>;
  clearCustomTls(): Promise<void>;
  /** Both resolve to the function that stops listening. */
  onState(fn: (view: ShareHostView) => void): Promise<() => void>;
  onNotice(fn: (notice: ShareNotice) => void): Promise<() => void>;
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

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' ? v : '');
const number = (v: unknown) => (typeof v === 'number' ? v : 0);
const list = <T>(v: unknown, parse: (item: unknown) => T | null): T[] =>
  (Array.isArray(v) ? v.flatMap((item: unknown) => parse(item) ?? []) : []);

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
  const { terminalId, shareId, inviteId, name } = v.guest;
  const guest = { terminalId: text(terminalId), shareId: text(shareId), inviteId: text(inviteId), name: text(name) };
  if (v.kind === 'connected' || v.kind === 'replaced') return { kind: v.kind, guest };
  return v.kind === 'disconnected' ? { kind: v.kind, guest, reason: (text(v.reason) || null) as EndReason | null } : null;
}

/** One line with both. What follows `#` is never sent to a server. */
export const linkWithToken = (link: string, token: string) => `${link}#token=${token}`;

const ERROR_CODES = [
  'invalid', 'notFound', 'terminalGone', 'shell', 'noAgent', 'paused', 'cancelled', 'tooManyInvites', 'notReady', 'guestPageMissing',
  'portBusy', 'tunnelMissing', 'tunnelTimeout', 'tunnelFailed', 'privateAddressMissing', 'reachMismatch', 'closing', 'internal',
  // Said by the window, not by the Rust side, which cannot tell (shareStore.ts).
  'agentGone', 'agentUnknown',
] as const;
export type ShareErrorCode = (typeof ERROR_CODES)[number];

export interface ShareError {
  code: ShareErrorCode;
  /** English, for the cases that a sentence of ours cannot explain. */
  message: string;
}

const TOKEN_RE = /bbs_[A-Za-z0-9_-]+/g;

/** What a command rejected with, safe to show. Anything unknown is `internal`. */
export function shareError(error: unknown): ShareError {
  const fields = isObject(error) ? error : { message: error };
  return {
    code: ERROR_CODES.find((code) => code === fields.code) ?? 'internal',
    message: text(fields.message).replace(TOKEN_RE, 'bbs_…').trim(),
  };
}

/**
 * The Rust side's codes about HTTPS. They belong into ERROR_CODES once strings.ts has a text for
 * each, since a code without one does not compile. Until then `shareError` makes them `internal`.
 */
const TLS_ERROR_CODES = [
  'tlsFailed', 'tlsNotSet', 'tlsPathInvalid', 'tlsHostNameInvalid', 'tlsCertUnreadable', 'tlsKeyUnreadable', 'tlsNotACertificate',
  'tlsNotAKey', 'tlsKeyMismatch', 'tlsExpired', 'tlsNotYetValid', 'tlsNameMismatch',
] as const;
export type TlsErrorCode = (typeof TLS_ERROR_CODES)[number];

/** null when a command rejected with something that is not about HTTPS. */
export const tlsErrorCode = (error: unknown): TlsErrorCode | null =>
  TLS_ERROR_CODES.find((code) => isObject(error) && code === error.code) ?? null;

const nothing = () => {};

const withTls = <T extends ShareWay>(args: T): T => (args.reach === 'private' ? { privateTls: 'off', ...args } : args);

export const tauriShareApi: ShareApi = {
  state: async () => (isTauri() ? toHostView(await invoke('share_state')) : { ...EMPTY_VIEW, ready: true }),
  inviteCreate: (args) => invoke('share_invite_create', withTls(args)),
  inviteSecret: (args) => invoke('share_invite_secret', args),
  inviteRevoke: (args) => invoke('share_invite_revoke', args),
  resume: (args) => invoke('share_resume', withTls(args)),
  pause: (args) => invoke('share_pause', args),
  end: (args) => invoke('share_end', args),
  endForTerminal: (args) => invoke('share_end_for_terminal', args),
  publish: ({ terminalId, status, history }) => invoke('share_publish', {
    terminalId,
    ...(status === undefined ? {} : { status }),
    ...(history === undefined ? {} : { history }),
  }),
  setHostName: (args) => invoke('share_set_host_name', args),
  tunnelCheck: (args) => invoke('share_tunnel_check', args),
  tunnelInstallPlan: () => invoke('share_tunnel_install_plan'),
  privateAddresses: async () => list(await invoke('share_private_addresses'), toPrivateAddress),
  customTls: () => invoke('share_custom_tls_get'),
  checkCustomTls: ({ certPath, keyPath, hostName }) => invoke('share_custom_tls_check', { certPath, keyPath, hostName }),
  setCustomTls: ({ certPath, keyPath, hostName }) => invoke('share_custom_tls_set', { certPath, keyPath, hostName }),
  clearCustomTls: () => invoke('share_custom_tls_clear'),
  onState: async (fn) => (isTauri() ? listen('share-state', (e) => fn(toHostView(e.payload))) : nothing),
  onNotice: async (fn) => (isTauri()
    ? listen('share-notice', (e) => {
      const notice = toShareNotice(e.payload);
      if (notice) fn(notice);
    })
    : nothing),
};
