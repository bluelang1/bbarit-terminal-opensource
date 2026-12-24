// Everything the host side of a shared terminal asks of the Rust side (src-tauri/src/share), and
// the only file that knows its command and event names. View only: stage 2 of
// docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md.
//
// Tokens come back from inviteCreate and inviteSecret only. They go to the screen or the clipboard
// and nowhere else: not into a store, a log, a notice or an error text.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { HistoryItem, Status } from '../protocol';

/** `paused`: loaded after a restart, or paused by the host. `lost`: the tunnel broke. */
export type ShareLifeState = 'live' | 'paused' | 'lost';
export type TunnelState = 'off' | 'starting' | 'up' | 'lost';

export interface ShareInviteView {
  inviteId: string;
  name: string;
  createdAt: number;
  revoked: boolean;
  connected: boolean;
  /** The app that made this invite is still running, so inviteSecret has its token. */
  secretAvailable: boolean;
}

export interface ShareStateView {
  shareId: string;
  terminalId: string;
  tabName: string;
  state: ShareLifeState;
  /** Where links start, without a slash at the end. */
  linkBase: string | null;
  tunnel: TunnelState;
  /** The last change is not saved yet; the Rust side tries again by itself. */
  unsaved: boolean;
  invites: ShareInviteView[];
}

export interface ShareSecret {
  link: string;
  token: string;
}

export interface NewShareInvite extends ShareSecret {
  shareId: string;
  inviteId: string;
}

export interface ShareNotice {
  kind: 'connected' | 'disconnected' | 'replaced' | 'tunnel-lost';
  terminalId: string;
  name?: string;
}

export interface TunnelCheck {
  present: boolean;
  path?: string;
  version?: string;
}

export interface SharePublishArgs {
  terminalId: string;
  /** null: the terminal has no agent status any more. Left out: unchanged. */
  status?: Status | null;
  /** The whole list, newest first. Left out: unchanged. */
  history?: HistoryItem[];
}

export interface ShareApi {
  state(): Promise<ShareStateView[]>;
  inviteCreate(args: {
    terminalId: string; tabName: string; cliType: string; guestName: string; tunnel: boolean;
  }): Promise<NewShareInvite>;
  /** null: made before the app was last started. */
  inviteSecret(args: { inviteId: string }): Promise<ShareSecret | null>;
  inviteRevoke(args: { shareId: string; inviteId: string }): Promise<void>;
  resume(args: { shareId: string; tunnel: boolean }): Promise<void>;
  pause(args: { shareId: string }): Promise<void>;
  end(args: { shareId: string }): Promise<void>;
  /** For a tab that is being closed: works whether it is shared or not. */
  endForTerminal(args: { terminalId: string }): Promise<void>;
  publish(args: SharePublishArgs): Promise<void>;
  setHostName(args: { name: string }): Promise<void>;
  tunnelCheck(): Promise<TunnelCheck>;
  /** Both resolve to the function that stops listening. */
  onState(fn: (shares: ShareStateView[]) => void): Promise<() => void>;
  onNotice(fn: (notice: ShareNotice) => void): Promise<() => void>;
}

const LIFE_STATES: readonly unknown[] = ['live', 'paused', 'lost'] satisfies ShareLifeState[];
const TUNNEL_STATES: readonly unknown[] = ['off', 'starting', 'up', 'lost'] satisfies TunnelState[];
const NOTICE_KINDS: readonly unknown[] =
  ['connected', 'disconnected', 'replaced', 'tunnel-lost'] satisfies ShareNotice['kind'][];

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' ? v : '');

function toInvite(v: unknown): ShareInviteView | null {
  if (!isObject(v) || !text(v.inviteId)) return null;
  return {
    inviteId: text(v.inviteId),
    name: text(v.name),
    createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
    revoked: v.revoked === true,
    connected: v.connected === true,
    secretAvailable: v.secretAvailable === true,
  };
}

/** Copies the known fields only, so nothing else that may be in the payload is kept. */
export function toShareStates(payload: unknown): ShareStateView[] {
  if (!Array.isArray(payload)) return [];
  return payload.flatMap((v: unknown): ShareStateView[] => {
    if (!isObject(v) || !text(v.shareId) || !text(v.terminalId) || !LIFE_STATES.includes(v.state)) return [];
    return [{
      shareId: text(v.shareId),
      terminalId: text(v.terminalId),
      tabName: text(v.tabName),
      state: v.state as ShareLifeState,
      linkBase: text(v.linkBase) || null,
      tunnel: TUNNEL_STATES.includes(v.tunnel) ? v.tunnel as TunnelState : 'off',
      unsaved: v.unsaved === true,
      invites: Array.isArray(v.invites) ? v.invites.flatMap((i: unknown) => toInvite(i) ?? []) : [],
    }];
  });
}

export function toShareNotice(payload: unknown): ShareNotice | null {
  if (!isObject(payload) || !NOTICE_KINDS.includes(payload.kind) || !text(payload.terminalId)) return null;
  return {
    kind: payload.kind as ShareNotice['kind'],
    terminalId: text(payload.terminalId),
    ...(text(payload.name) ? { name: text(payload.name) } : {}),
  };
}

/** The link of a share, the same for all its guests. null while it has no working address. */
export function shareLink(share: ShareStateView): string | null {
  return share.state === 'live' && share.linkBase ? `${share.linkBase}/share/${share.shareId}` : null;
}

/** One line with both. What follows `#` is never sent to a server. */
export const linkWithToken = ({ link, token }: ShareSecret) => `${link}#token=${token}`;

const TOKEN_RE = /bbs_[A-Za-z0-9_-]+/g;

/** What a command rejected with, safe to show. */
export function shareError(error: unknown): { cloudflaredMissing: boolean; message: string } {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return {
    cloudflaredMissing: raw.startsWith('cloudflared-missing'),
    message: raw.replace(TOKEN_RE, 'bbs_…').trim(),
  };
}

const nothing = () => {};

export const tauriShareApi: ShareApi = {
  state: async () => (isTauri() ? toShareStates(await invoke('share_state')) : []),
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
  onState: async (fn) => (isTauri() ? listen('share-state', (e) => fn(toShareStates(e.payload))) : nothing),
  onNotice: async (fn) => (isTauri()
    ? listen('share-notice', (e) => {
      const notice = toShareNotice(e.payload);
      if (notice) fn(notice);
    })
    : nothing),
};
