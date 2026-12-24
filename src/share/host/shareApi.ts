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
  /** Out of reach for the tunnel: its link works on this computer only. */
  localOnly: boolean;
  /** The same for all guests of the tab. Only while live. */
  link: string | null;
  /** How many are watching now. */
  guests: number;
  invites: ShareInviteView[];
}

export interface ShareHostView {
  /** False until the saved shares are loaded, right after the start of the app. */
  ready: boolean;
  /** One for all public shares. What it is says nothing about a local one. */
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
  /**
   * The agent quit, was killed or suspended, or nobody can tell whether it is there. Said once,
   * whether a window or the Rust side found out.
   */
  | { kind: 'paused'; tab: Pick<SharedTab, 'terminalId' | 'shareId' | 'tabName'>; reason: 'agentQuit' | 'agentUnknown' };

/** With one of the two reasons it is not the host's own doing, so all windows get the `paused` notice. */
export type SharePauseArgs = { shareId: string; agentQuit?: boolean; agentUnknown?: boolean };

export interface TunnelCheck {
  installed: boolean;
  path: string | null;
  version: string | null;
}

export interface SharePublishArgs {
  terminalId: string;
  /** null: the terminal has no agent status any more. Left out: unchanged. */
  status?: Status | null;
  /** The whole list, newest first. Left out: unchanged. */
  history?: HistoryItem[];
}

export interface ShareApi {
  state(): Promise<ShareHostView>;
  inviteCreate(args: {
    terminalId: string; tabName: string; cliType: string; guestName: string;
    /** true opens the whole share to the internet, a local one too. false leaves a public one public. */
    tunnel: boolean;
    /** Only into this share: `notFound` when it has ended, instead of a new one. */
    shareId?: string;
  }): Promise<NewShareInvite>;
  /** null: made before the app was last started, so nobody has its token any more but the guest. */
  inviteSecret(args: { inviteId: string }): Promise<ShareSecret | null>;
  /** The last usable invite takes the share with it. */
  inviteRevoke(args: { inviteId: string }): Promise<void>;
  /** With what runs in the tab now, which may not be what was shared. `tunnel: false` makes it local. */
  resume(args: { shareId: string; tabName: string; cliType: string; tunnel: boolean }): Promise<{ shareId: string; link: string }>;
  pause(args: SharePauseArgs): Promise<void>;
  end(args: { shareId: string }): Promise<void>;
  /** For a tab that is being closed. False: it was not shared. */
  endForTerminal(args: { terminalId: string }): Promise<boolean>;
  /** False: the terminal is not shared. */
  publish(args: SharePublishArgs): Promise<boolean>;
  /** An empty name is refused. */
  setHostName(args: { name: string }): Promise<void>;
  tunnelCheck(): Promise<TunnelCheck>;
  /** Both resolve to the function that stops listening. */
  onState(fn: (view: ShareHostView) => void): Promise<() => void>;
  onNotice(fn: (notice: ShareNotice) => void): Promise<() => void>;
}

export const EMPTY_VIEW: ShareHostView = { ready: false, tunnel: 'off', linkBase: null, unsaved: false, shares: [] };

export type PausedBy = 'restart' | 'host' | 'agentQuit' | 'agentUnknown' | 'tunnelLost';
const PAUSED_BY: readonly unknown[] = ['restart', 'host', 'agentQuit', 'agentUnknown', 'tunnelLost'] satisfies PausedBy[];
const LIFE_STATES: readonly unknown[] =['live', 'paused', 'lost'] satisfies ShareLifeState[];
const TUNNEL_STATES: readonly unknown[] = ['off', 'starting', 'on', 'lost'] satisfies TunnelState[];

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
  return {
    terminalId: text(v.terminalId),
    shareId: text(v.shareId),
    tabName: text(v.tabName),
    cliType: text(v.cliType),
    state: v.state as ShareLifeState,
    ...(PAUSED_BY.includes(v.pausedBy) ? { pausedBy: v.pausedBy as PausedBy } : {}),
    localOnly: v.localOnly === true,
    link: text(v.link) || null,
    guests: number(v.guests),
    invites: list(v.invites, toInvite),
  };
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
    if ((v.reason !== 'agentQuit' && v.reason !== 'agentUnknown') || !isObject(v.tab) || !text(v.tab.terminalId)) return null;
    const { terminalId, shareId, tabName } = v.tab;
    return { kind: 'paused', tab: { terminalId: text(terminalId), shareId: text(shareId), tabName: text(tabName) }, reason: v.reason };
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
  'portBusy', 'tunnelMissing', 'tunnelTimeout', 'tunnelFailed', 'closing', 'internal',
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

const nothing = () => {};

export const tauriShareApi: ShareApi = {
  state: async () => (isTauri() ? toHostView(await invoke('share_state')) : { ...EMPTY_VIEW, ready: true }),
  inviteCreate: (args) => invoke('share_invite_create', args),
  inviteSecret: (args) => invoke('share_invite_secret', args),
  inviteRevoke: (args) => invoke('share_invite_revoke', args),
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
  tunnelCheck: () => invoke('share_tunnel_check'),
  onState: async (fn) => (isTauri() ? listen('share-state', (e) => fn(toHostView(e.payload))) : nothing),
  onNotice: async (fn) => (isTauri()
    ? listen('share-notice', (e) => {
      const notice = toShareNotice(e.payload);
      if (notice) fn(notice);
    })
    : nothing),
};
