// Texts of the host side of a shared terminal. A flat table with `{name}` placeholders, like the
// app's i18n files, so that the keys can move there as they are (as `share.host.<key>`).
import type { ShareErrorCode } from './shareApi';

const ko = {
  // Dialog
  title: '이 탭 공유 (보기 전용)',
  close: '닫기',
  cancel: '취소',
  warningTitle: '공유하기 전에',
  warningAll: '손님은 이 탭의 화면에 나오는 것을 모두 봅니다. 파일 내용, 환경변수, 비밀번호나 토큰이 화면에 나오면 그대로 보입니다. 가려 주지 않습니다.',
  warningPast: '공유를 시작하기 전에 나온 출력과 이 탭에서 보낸 요청도 볼 수 있습니다.',
  warningViewOnly: '손님은 보기만 합니다. 입력하거나 승인할 수 없습니다.',
  warningContinue: '확인했습니다',

  hostName: '내 표시 이름',
  hostNameHint: '손님 화면에 이 이름으로 보입니다. 비워 두면 "주인" 으로 보입니다.',
  hostFallback: '주인',

  invite: '초대 만들기',
  guestName: '손님 이름',
  guestNameHint: '한 사람에 초대 하나씩 만드세요.',
  inviteCreate: '만들기',
  inviteCreating: '만드는 중… 인터넷 주소를 받는 데 몇 초 걸릴 수 있습니다.',
  nameEmpty: '손님 이름을 적으세요.',
  nameTooLong: '이름은 {max}자까지 쓸 수 있습니다.',
  nameTaken: '같은 이름의 초대가 이미 있습니다. 다른 이름을 쓰거나 그 초대를 먼저 끊으세요.',
  inviteNeedsLive: '공유를 다시 시작한 뒤에 새 초대를 만들 수 있습니다.',
  localOnly: '이 컴퓨터에서만 (터널 없이)',
  localOnlyHint: '이 컴퓨터의 브라우저로 확인할 때 씁니다. 다른 탭을 인터넷으로 공유해도 이 탭은 열리지 않습니다.',
  alreadyPublic: '이미 인터넷에 공유 중이라 새 초대도 인터넷 주소로 열립니다. 이 컴퓨터에서만 보이게 하려면 공유를 끝내고 새로 시작하세요.',
  goPublic: '이 탭의 공유가 인터넷에 열립니다',
  goPublicText: '지금은 이 컴퓨터에서만 볼 수 있습니다. 계속하면 인터넷 주소가 생기고, 전에 만든 초대도 인터넷에서 쓸 수 있게 됩니다.',
  goPublicOk: '인터넷에 열기',
  loading: '저장된 공유를 불러오는 중…',

  invites: '초대 목록',
  invitesEmpty: '아직 초대가 없습니다. 첫 초대를 만들면 공유가 시작됩니다.',
  link: '링크',
  token: '토큰',
  copyLink: '링크 복사',
  copyToken: '토큰 복사',
  copyBoth: '링크+토큰 한 번에 복사',
  copied: '복사했습니다',
  copyFailed: '복사하지 못했습니다.',
  copyHint: '링크와 토큰을 서로 다른 방법으로 보내면(예: 링크는 메신저, 토큰은 전화) 더 안전합니다.',
  secretGone: '토큰은 앱을 다시 켠 뒤에는 볼 수 없습니다 — 초대를 새로 만드세요. 손님이 가진 토큰은 그대로 쓸 수 있습니다.',
  connected: '접속 중',
  notConnected: '접속 안 함',
  revoked: '끊음',
  revoke: '끊기',
  revokeConfirm: '{name} 님의 초대를 끊을까요?',
  revokeConfirmText: '연결이 바로 끊기고, 보낸 토큰은 다시 쓸 수 없습니다.',
  revokeLastText: '마지막 초대라서 끊으면 이 탭의 공유도 끝납니다. 연결이 바로 끊기고, 보낸 토큰은 다시 쓸 수 없습니다.',

  // State of the share: dialog, bar and tab mark
  stateLive: '공유 중',
  statePaused: '공유 일시 중지',
  stateLost: '공유 연결 끊김',
  localBadge: '이 컴퓨터에서만',
  addressOn: '인터넷 주소: {address}',
  addressLocal: '인터넷에는 열려 있지 않습니다.',
  pausedText: '앱을 다시 켜서 공유가 멈춰 있습니다. 다시 시작하면 링크가 새로 나오니 손님에게 새 링크를 보내세요. 토큰은 그대로입니다.',
  lostText: '인터넷 연결이 끊겨 손님이 볼 수 없습니다. 다시 연결하면 링크가 새로 나오니 손님에게 새 링크를 보내세요. 토큰은 그대로입니다.',
  resume: '공유 다시 시작',
  reconnect: '다시 연결',
  working: '진행 중…',
  end: '공유 끝내기',
  endConfirm: '공유를 끝낼까요?',
  endConfirmText: '이 탭의 링크와 토큰이 모두 무효가 되고, 보고 있던 손님의 연결이 끊깁니다.',
  unsaved: '공유 상태를 저장하지 못해 다시 시도하는 중입니다. 저장되기 전에 앱을 끄면 끊은 초대가 다시 살아날 수 있습니다.',

  // Errors: one for each ShareErrorCode
  errorInvalid: '입력한 값을 쓸 수 없습니다.',
  errorNotFound: '이미 끝난 공유이거나 끊은 초대입니다.',
  errorTerminalGone: '이 탭이 실행 중이 아닙니다. 탭을 먼저 시작한 뒤 다시 시도하세요.',
  errorShell: '일반 셸 탭은 공유할 수 없습니다. 에이전트 탭만 공유할 수 있습니다.',
  errorPaused: '공유가 멈춰 있습니다. 먼저 공유를 다시 시작하세요.',
  errorCancelled: '시작하는 사이에 이 탭의 공유가 멈춰서 취소했습니다.',
  errorTooManyInvites: '초대가 너무 많습니다. 쓰지 않는 초대를 끊은 뒤 다시 만드세요.',
  errorNotReady: '저장된 공유를 아직 불러오는 중입니다. 잠시 후 다시 시도하세요.',
  errorGuestPageMissing: '손님용 웹 페이지가 빌드되지 않았습니다(개발 빌드). npm run build:share 를 실행한 뒤 다시 시도하세요.',
  errorPortBusy: '공유에 쓰는 포트를 다른 프로그램이 쓰고 있습니다. 그 프로그램을 끄고 다시 시도하세요.',
  errorTunnelMissing: 'cloudflared 가 없습니다. 초대 관리에서 설치 방법을 보세요.',
  errorTunnelTimeout: '인터넷 주소를 제때 받지 못했습니다. 다시 시도하거나 "이 컴퓨터에서만" 을 고르세요.',
  errorTunnelFailed: '인터넷 주소를 만들지 못했습니다. 다시 시도하거나 "이 컴퓨터에서만" 을 고르세요.',
  errorClosing: '앱이 종료되는 중입니다.',
  errorInternal: '하지 못했습니다. 잠시 후 다시 시도하세요.',

  // cloudflared
  missingTitle: 'cloudflared 를 설치해야 합니다',
  missingText: '손님이 인터넷으로 들어올 주소를 만드는 프로그램입니다. 손님은 아무것도 설치하지 않아도 됩니다.',
  missingMac: '터미널에서 아래 명령을 실행하세요.',
  missingOther: '아래 주소에서 받아 설치하세요.',
  missingCheck: '다시 확인',
  missingStill: '아직 찾지 못했습니다.',
  missingFound: 'cloudflared 를 찾았습니다. 다시 해 보세요.',

  // Bar
  barCount: '접속 {connected}명 / 초대 {invited}명',
  barOn: '인터넷 주소 켜짐',
  manage: '초대 관리',
  noticeConnected: '{name} 접속',
  noticeDisconnected: '{name} 연결 끊김',
  noticeReplaced: '{name}: 다른 곳에서 같은 초대로 접속해 기존 연결을 끊었습니다',
  guestFallback: '손님',
};

export type ShareStringKey = keyof typeof ko;
export type ShareStrings = Readonly<Record<ShareStringKey, string>>;

const en: ShareStrings = {
  title: 'Share this tab (view only)',
  close: 'Close',
  cancel: 'Cancel',
  warningTitle: 'Before you share',
  warningAll: 'Guests see everything on the screen of this tab. File contents, environment variables, passwords and tokens are shown as they are. Nothing is hidden.',
  warningPast: 'They can also see output from before you started sharing, and the requests sent in this tab.',
  warningViewOnly: 'Guests only watch. They cannot type or approve anything.',
  warningContinue: 'I understand',

  hostName: 'Your display name',
  hostNameHint: 'Guests see this name. If it is empty they see "Host".',
  hostFallback: 'Host',

  invite: 'New invite',
  guestName: 'Guest name',
  guestNameHint: 'Make one invite per person.',
  inviteCreate: 'Create',
  inviteCreating: 'Creating… getting an internet address can take a few seconds.',
  nameEmpty: 'Enter the name of the guest.',
  nameTooLong: 'A name can have up to {max} characters.',
  nameTaken: 'There is already an invite with this name. Use another name, or disconnect that invite first.',
  inviteNeedsLive: 'Start sharing again before you make a new invite.',
  localOnly: 'This computer only (no tunnel)',
  localOnlyHint: 'For a check in a browser on this computer. Sharing another tab over the internet does not open this one.',
  alreadyPublic: 'This tab is shared over the internet already, so a new invite uses the internet address too. To show it on this computer only, stop sharing and start anew.',
  goPublic: 'This share will be open to the internet',
  goPublicText: 'It can be seen on this computer only for now. If you continue it gets an internet address, and the invites you made before can be used over the internet too.',
  goPublicOk: 'Open to the internet',
  loading: 'Loading the saved shares…',

  invites: 'Invites',
  invitesEmpty: 'No invites yet. Sharing starts with the first one.',
  link: 'Link',
  token: 'Token',
  copyLink: 'Copy link',
  copyToken: 'Copy token',
  copyBoth: 'Copy link and token together',
  copied: 'Copied',
  copyFailed: 'Could not copy.',
  copyHint: 'It is safer to send the link and the token in different ways, for example the link by chat and the token by phone.',
  secretGone: 'The token cannot be shown after the app was restarted — make a new invite. The token your guest has still works.',
  connected: 'Connected',
  notConnected: 'Not connected',
  revoked: 'Disconnected for good',
  revoke: 'Disconnect',
  revokeConfirm: 'Disconnect the invite of {name}?',
  revokeConfirmText: 'The connection is cut right away, and the token you sent stops working.',
  revokeLastText: 'This is the last invite, so sharing of this tab ends with it. The connection is cut right away, and the token you sent stops working.',

  stateLive: 'Sharing',
  statePaused: 'Sharing paused',
  stateLost: 'Sharing: connection lost',
  localBadge: 'Local only',
  addressOn: 'Internet address: {address}',
  addressLocal: 'Can be seen on this computer only, not over the internet.',
  pausedText: 'Sharing stopped when the app was restarted. Starting again makes a new link: send it to your guests. Their tokens stay the same.',
  lostText: 'The internet connection broke, so guests cannot watch. Reconnecting makes a new link: send it to your guests. Their tokens stay the same.',
  resume: 'Start again',
  reconnect: 'Reconnect',
  working: 'Working…',
  end: 'Stop sharing',
  endConfirm: 'Stop sharing?',
  endConfirmText: 'All links and tokens of this tab stop working, and guests who are watching are disconnected.',
  unsaved: 'The state of the sharing could not be saved; trying again. If the app quits before it is saved, disconnected invites may work again.',

  errorInvalid: 'That value cannot be used.',
  errorNotFound: 'This share has ended, or the invite was disconnected.',
  errorTerminalGone: 'This tab is not running. Start the tab first, then try again.',
  errorShell: 'A plain shell tab cannot be shared, only an agent tab.',
  errorPaused: 'Sharing is paused. Start it again first.',
  errorCancelled: 'Cancelled, because sharing of this tab was stopped while this was starting.',
  errorTooManyInvites: 'There are too many invites. Disconnect the ones you do not need, then try again.',
  errorNotReady: 'The saved shares are still loading. Try again in a moment.',
  errorGuestPageMissing: 'The web page for guests is not built (development build). Run npm run build:share, then try again.',
  errorPortBusy: 'Another program uses the port for sharing. Quit that program, then try again.',
  errorTunnelMissing: 'cloudflared is missing. See Manage invites for how to install it.',
  errorTunnelTimeout: 'No internet address came in time. Try again, or choose "This computer only".',
  errorTunnelFailed: 'Could not get an internet address. Try again, or choose "This computer only".',
  errorClosing: 'The app is quitting.',
  errorInternal: 'That did not work. Try again in a moment.',

  missingTitle: 'cloudflared must be installed',
  missingText: 'It makes the internet address your guests use. Guests do not need to install anything.',
  missingMac: 'Run this command in a terminal.',
  missingOther: 'Download and install it from this address.',
  missingCheck: 'Check again',
  missingStill: 'Still not found.',
  missingFound: 'Found cloudflared. Try again.',

  barCount: '{connected} connected / {invited} invited',
  barOn: 'Internet address on',
  manage: 'Manage invites',
  noticeConnected: '{name} connected',
  noticeDisconnected: '{name} disconnected',
  noticeReplaced: '{name}: the same invite connected from another place, so the earlier connection was closed',
  guestFallback: 'Guest',
};

export const SHARE_STRINGS: Readonly<Record<'ko' | 'en', ShareStrings>> = { ko, en };

/** `language`: the app's setting; like the app itself, anything without a table is English. */
export const useShareStrings = (language: string): ShareStrings => (language === 'ko' ? ko : en);

/** `errorX` for every code; a code without a text does not compile. */
export function errorText(code: ShareErrorCode, s: ShareStrings): string {
  return s[`error${code[0].toUpperCase()}${code.slice(1)}` as `error${Capitalize<ShareErrorCode>}`];
}

export const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
