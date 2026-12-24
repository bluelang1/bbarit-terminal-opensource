// Texts of the guest view. The page runs outside the app, so it does not use the app's i18n.

import type { AgentState, EndReason } from '../protocol';

export interface GuestStrings {
  /** `host` / `tab` can be empty until the host has named them. */
  title(host: string, tab: string): string;
  loadingTitle: string;
  status: Record<AgentState, string>;
  connecting: string;
  /** Connected, but the host has no such terminal running. */
  waiting: string;
  reconnecting: string;
  /** Shown while reconnecting: why it may never succeed. */
  reconnectingHint: string;
  end: Record<EndReason, string>;
  reconnect: string;
  viewOnly: string;
  history: string;
  historyEmpty: string;
  hostMark: string;
  hostFallback: string;
  automatic: string;
  truncated: string;
  tokenTitle: string;
  tokenHint: string;
  tokenLabel: string;
  tokenSubmit: string;
  tokenInvalid: string;
  badLink: string;
}

const ko: GuestStrings = {
  title: (host, tab) => `${host || '주인'}의 ${tab || '터미널'} (보기)`,
  loadingTitle: '공유 터미널',
  status: { working: '작업 중', blocked: '승인 대기 중', done: '완료', idle: '대기 중' },
  connecting: '연결하는 중…',
  waiting: '공유한 사람의 터미널이 실행 중이 아닙니다. 다시 켜지기를 기다리는 중…',
  reconnecting: '연결이 끊겼습니다. 다시 연결하는 중…',
  reconnectingHint: '계속 연결되지 않으면 공유한 사람에게 새 링크를 받으세요.',
  end: {
    ended: '공유가 끝났습니다.',
    revoked: '이 초대는 더 이상 쓸 수 없습니다. 새 토큰을 받았다면 입력하세요.',
    replaced: '같은 토큰으로 다른 곳에서 접속해 이 연결이 끊겼습니다.',
    closing: '주인이 공유를 멈췄습니다. 다시 시작하면 자동으로 연결됩니다.',
    slow: '네트워크가 느려 화면을 따라가지 못해 연결을 끊었습니다.',
    refused: '접속할 수 없습니다. 링크와 토큰을 확인하세요.',
    busy: '지금은 연결할 수 없습니다. 잠시 후 자동으로 다시 연결합니다.',
  },
  reconnect: '다시 연결',
  viewOnly: '보기 전용입니다',
  history: '요청 이력',
  historyEmpty: '아직 요청이 없습니다.',
  hostMark: '(주인)',
  hostFallback: '주인',
  automatic: '자동',
  truncated: '잘림',
  tokenTitle: '토큰 입력',
  tokenHint: '초대받을 때 받은 토큰이나 링크 전체를 붙여 넣으세요.',
  tokenLabel: '토큰',
  tokenSubmit: '접속',
  tokenInvalid: '토큰을 찾을 수 없습니다. 받은 그대로 다시 붙여 넣으세요.',
  badLink: '링크가 올바르지 않습니다. 받은 링크를 그대로 여세요.',
};

const en: GuestStrings = {
  title: (host, tab) => `${host || 'Host'}'s ${tab || 'terminal'} (view)`,
  loadingTitle: 'Shared terminal',
  status: { working: 'Working', blocked: 'Waiting for approval', done: 'Done', idle: 'Idle' },
  connecting: 'Connecting…',
  waiting: "The host's terminal is not running. Waiting for it to start…",
  reconnecting: 'Connection lost. Reconnecting…',
  reconnectingHint: 'If this does not succeed, ask the person who shared it for a new link.',
  end: {
    ended: 'The sharing has ended.',
    revoked: 'This invitation is no longer valid. If you received a new token, enter it.',
    replaced: 'The same token connected from another place, so this connection was closed.',
    closing: 'The host has stopped sharing for now. This page reconnects by itself when it starts again.',
    slow: 'The network was too slow to keep up with the screen, so the connection was closed.',
    refused: 'Could not connect. Check the link and the token.',
    busy: 'Cannot connect right now. This page tries again by itself in a moment.',
  },
  reconnect: 'Reconnect',
  viewOnly: 'View only',
  history: 'Requests',
  historyEmpty: 'No requests yet.',
  hostMark: '(host)',
  hostFallback: 'Host',
  automatic: 'auto',
  truncated: 'Cut',
  tokenTitle: 'Enter your token',
  tokenHint: 'Paste the token from your invitation, or the whole link.',
  tokenLabel: 'Token',
  tokenSubmit: 'Connect',
  tokenInvalid: 'No token found. Paste it again exactly as you received it.',
  badLink: 'This link is not complete. Open it exactly as you received it.',
};

export type GuestLanguage = 'ko' | 'en';

export function guestLanguage(browserLanguage: string | undefined): GuestLanguage {
  return /^ko\b/i.test(browserLanguage ?? '') ? 'ko' : 'en';
}

export const GUEST_STRINGS: Record<GuestLanguage, GuestStrings> = { ko, en };
