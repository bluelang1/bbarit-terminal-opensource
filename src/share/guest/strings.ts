// Texts of the guest view. The page runs outside the app, so it does not use the app's i18n.
// The Korean word for the host is "주인", as in the app (share.host.hostFallback in src/i18n/share.ts).

import type { AgentState, EndReason } from '../protocol';

/** What the page is about when the screen is not live. */
export type GuestStamp = 'connecting' | 'waiting' | 'reconnecting' | 'token' | EndReason;

export interface GuestStrings {
  /** One loud word for each; the sentences below say what happened. */
  stamp: Record<GuestStamp, string>;
  loadingTitle: string;
  /** Name of the terminal for a screen reader: also says what the keys do. */
  screen: string;
  status: Record<AgentState, string>;
  connecting: string;
  /** Connected, but the host has no such terminal running. */
  waiting: string;
  reconnecting: string;
  /** Shown while reconnecting: why it may never succeed. */
  reconnectingHint: string;
  end: Record<EndReason, string>;
  /** How old the picture under a message is. */
  lastUpdate(time: string): string;
  reconnect: string;
  viewOnly: string;
  /** Back to the newest output. */
  live: string;
  smaller: string;
  larger: string;
  /** Title of the menu, and the button that opens it with the size of now. */
  fontSize: string;
  fontNow(px: number): string;
  /** Under the size on the button: who chose it. */
  fontMode: { auto: string; whole: string; own: string };
  fontSmall: string;
  fontNormal: string;
  fontLarge: string;
  fontAuto: string;
  fontAutoHint: string;
  fontWhole: string;
  fontWholeHint: string;
  /** Opens zoom and requests where there is no room for a bar. */
  more: string;
  settings: string;
  theme: string;
  themeSystem: string;
  themeLight: string;
  themeDark: string;
  fullscreen: string;
  fullscreenOff: string;
  awake: string;
  on: string;
  off: string;
  keys: string;
  /** Key and what it does. */
  keyList: readonly (readonly [string, string])[];
  /** Copies what is selected in the terminal. */
  copySelection: string;
  copySelectionFailed: string;
  close: string;
  history: string;
  openHistory: string;
  closeHistory: string;
  resizeHistory: string;
  sheetFull: string;
  sheetHalf: string;
  search: string;
  found(shown: number, all: number): string;
  newestFirst: string;
  oldestFirst: string;
  orderHint: string;
  showMore: string;
  showLess: string;
  copy: string;
  copied: string;
  copyFailed: string;
  historyEmpty: string;
  historyEmptyHint: string;
  noMatch: string;
  noMatchHint: string;
  clearSearch: string;
  hostMark: string;
  /** Names until the host has given them. */
  hostFallback: string;
  tabFallback: string;
  automatic: string;
  truncated: string;
  truncatedHint: string;
  /** Above the token field: what this page is. */
  tokenIntro: string;
  tokenTitle: string;
  tokenHint: string;
  tokenLabel: string;
  tokenSubmit: string;
  tokenInvalid: string;
  badLink: string;
}

const ko: GuestStrings = {
  stamp: {
    connecting: '똑똑!', waiting: '쿨쿨…', reconnecting: '끊김!', token: '어서 와요!',
    ended: '끝!', closing: '잠깐!', replaced: '교대!', slow: '헉헉…', busy: '북적북적', refused: '앗!', revoked: '앗!',
  },
  loadingTitle: '공유 터미널',
  screen: '터미널 화면. 방향키로 움직이고 End 키로 최신 화면으로 돌아갑니다.',
  status: { working: '작업 중', blocked: '승인 대기 중', done: '완료', idle: '대기 중' },
  connecting: '연결하는 중… 잠시만 기다려 주세요.',
  waiting: '주인의 터미널이 실행 중이 아닙니다. 다시 켜지기를 기다리는 중…',
  reconnecting: '연결이 끊겼습니다. 다시 연결하는 중…',
  reconnectingHint: '계속 연결되지 않으면 주인에게 새 링크를 받으세요.',
  end: {
    ended: '공유가 끝났습니다. 다시 보려면 주인에게 새 초대를 요청하세요.',
    revoked: '이 초대는 더 이상 쓸 수 없습니다. 새 토큰을 받았다면 입력하세요.',
    replaced: '같은 토큰으로 다른 곳에서 접속해 이 연결이 끊겼습니다. 여기서 보려면 다시 연결하세요.',
    closing: '주인이 공유를 멈췄습니다. 다시 시작하면 자동으로 연결됩니다.',
    slow: '네트워크가 느려 화면을 따라가지 못해 연결을 끊었습니다. 다시 연결해 보세요.',
    refused: '접속할 수 없습니다. 링크와 토큰을 확인하세요.',
    busy: '지금은 연결할 수 없습니다. 잠시 후 자동으로 다시 연결합니다.',
  },
  lastUpdate: time => `마지막 화면: ${time}`,
  reconnect: '다시 연결',
  viewOnly: '보기 전용',
  live: '최신 화면',
  smaller: '글자 작게',
  larger: '글자 크게',
  fontSize: '글자 크기',
  fontNow: px => `글자 ${px}`,
  fontMode: { auto: '자동', whole: '전체', own: '직접' },
  fontSmall: '작게',
  fontNormal: '보통',
  fontLarge: '크게',
  fontAuto: '자동으로 맞추기',
  fontAutoHint: '읽기 좋게',
  fontWhole: '터미널 전체 보기',
  fontWholeHint: '잘리지 않게',
  more: '메뉴',
  settings: '설정',
  theme: '화면 색',
  themeSystem: '시스템',
  themeLight: '밝게',
  themeDark: '어둡게',
  fullscreen: '전체 화면',
  fullscreenOff: '전체 화면 끝내기',
  awake: '화면 꺼지지 않게',
  on: '켬',
  off: '끔',
  keys: '단축키',
  keyList: [
    ['H', '요청 이력 열고 닫기'], ['+ −', '글자 크기'], ['0', '글자 자동'], ['F', '전체 화면'],
    ['← ↑ ↓ →', '화면 움직이기'], ['End', '최신 화면'], ['?', '이 창 열고 닫기'],
  ],
  copySelection: '선택한 글자 복사',
  copySelectionFailed: 'Ctrl(⌘) + C 로 복사하세요',
  close: '닫기',
  history: '요청 이력',
  openHistory: '요청 이력 열기',
  closeHistory: '요청 이력 닫기',
  resizeHistory: '요청 이력 너비',
  sheetFull: '전체로',
  sheetHalf: '절반으로',
  search: '요청 검색',
  found: (shown, all) => `${all}개 중 ${shown}개`,
  newestFirst: '최신순',
  oldestFirst: '오래된순',
  orderHint: '순서 바꾸기',
  showMore: '펼치기',
  showLess: '접기',
  copy: '복사',
  copied: '복사됨!',
  copyFailed: '이 브라우저에서는 복사할 수 없습니다. 글자를 선택해 두었으니 직접 복사하세요.',
  historyEmpty: '아직 요청이 없습니다.',
  historyEmptyHint: '누군가 이 터미널에 요청을 보내면 여기에 쌓입니다.',
  noMatch: '맞는 요청이 없습니다.',
  noMatchHint: '다른 말로 찾아보세요.',
  clearSearch: '검색 지우기',
  hostMark: '(주인)',
  hostFallback: '주인',
  tabFallback: '터미널',
  automatic: '자동',
  truncated: '잘림',
  truncatedHint: '긴 요청이라 앞부분만 받았습니다.',
  tokenIntro: '다른 사람의 터미널을 보도록 초대받았습니다. 보기만 할 수 있고 입력은 할 수 없습니다.',
  tokenTitle: '토큰 입력',
  tokenHint: '초대받을 때 받은 토큰이나 링크 전체를 붙여 넣으세요.',
  tokenLabel: '토큰',
  tokenSubmit: '접속',
  tokenInvalid: '토큰을 찾을 수 없습니다. 받은 그대로 다시 붙여 넣으세요.',
  badLink: '링크가 올바르지 않습니다. 받은 링크를 그대로 여세요.',
};

const en: GuestStrings = {
  stamp: {
    connecting: 'Knock!', waiting: 'Zzz…', reconnecting: 'Snap!', token: 'Hello!',
    ended: 'The end', closing: 'Pause!', replaced: 'Swap!', slow: 'Phew…', busy: 'Crowded!', refused: 'Oops!', revoked: 'Oops!',
  },
  loadingTitle: 'Shared terminal',
  screen: 'Terminal screen. Arrow keys move the view, End goes back to the newest output.',
  status: { working: 'Working', blocked: 'Waiting for approval', done: 'Done', idle: 'Idle' },
  connecting: 'Connecting… One moment, please.',
  waiting: "The host's terminal is not running. Waiting for it to start…",
  reconnecting: 'Connection lost. Reconnecting…',
  reconnectingHint: 'If this does not succeed, ask the host for a new link.',
  end: {
    ended: 'The sharing has ended. To watch again, ask the host for a new invitation.',
    revoked: 'This invitation is no longer valid. If you received a new token, enter it.',
    replaced: 'The same token connected from another place, so this connection was closed. Reconnect to watch here.',
    closing: 'The host has stopped sharing for now. This page reconnects by itself when it starts again.',
    slow: 'The network was too slow to keep up with the screen, so the connection was closed. Try to reconnect.',
    refused: 'Could not connect. Check the link and the token.',
    busy: 'Cannot connect right now. This page tries again by itself in a moment.',
  },
  lastUpdate: time => `Last screen: ${time}`,
  reconnect: 'Reconnect',
  viewOnly: 'View only',
  live: 'Latest',
  smaller: 'Smaller text',
  larger: 'Larger text',
  fontSize: 'Text size',
  fontNow: px => `Text ${px}`,
  fontMode: { auto: 'auto', whole: 'whole', own: 'chosen' },
  fontSmall: 'Small',
  fontNormal: 'Normal',
  fontLarge: 'Large',
  fontAuto: 'Fit automatically',
  fontAutoHint: 'readable',
  fontWhole: 'Show the whole terminal',
  fontWholeHint: 'nothing cut',
  more: 'Menu',
  settings: 'Settings',
  theme: 'Colours',
  themeSystem: 'System',
  themeLight: 'Light',
  themeDark: 'Dark',
  fullscreen: 'Full screen',
  fullscreenOff: 'Leave full screen',
  awake: 'Keep the screen on',
  on: 'on',
  off: 'off',
  keys: 'Keys',
  keyList: [
    ['H', 'Open or close the requests'], ['+ −', 'Text size'], ['0', 'Automatic text size'], ['F', 'Full screen'],
    ['← ↑ ↓ →', 'Move the view'], ['End', 'Newest output'], ['?', 'Open or close this'],
  ],
  copySelection: 'Copy selected text',
  copySelectionFailed: 'Copy with Ctrl (⌘) + C',
  close: 'Close',
  history: 'Requests',
  openHistory: 'Open the requests',
  closeHistory: 'Close the requests',
  resizeHistory: 'Width of the requests',
  sheetFull: 'Larger',
  sheetHalf: 'Smaller',
  search: 'Search requests',
  found: (shown, all) => `${shown} of ${all}`,
  newestFirst: 'Newest',
  oldestFirst: 'Oldest',
  orderHint: 'Change the order',
  showMore: 'Show all',
  showLess: 'Show less',
  copy: 'Copy',
  copied: 'Copied!',
  copyFailed: 'This browser cannot copy here. The text is selected: copy it yourself.',
  historyEmpty: 'No requests yet.',
  historyEmptyHint: 'What people ask of this terminal will be listed here.',
  noMatch: 'No request matches.',
  noMatchHint: 'Try another word.',
  clearSearch: 'Clear the search',
  hostMark: '(host)',
  hostFallback: 'Host',
  tabFallback: 'Terminal',
  automatic: 'auto',
  truncated: 'Cut',
  truncatedHint: 'A long request: only its beginning was sent here.',
  tokenIntro: "You were invited to watch someone's terminal. You can only watch, not type.",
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
