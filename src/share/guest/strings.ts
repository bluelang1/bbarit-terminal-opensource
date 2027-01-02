// Texts of the guest view. The page runs outside the app, so it does not use the app's i18n.
// The Korean word for the host is "주인", as in the app (share.host.hostFallback in src/i18n/share.ts).

import type { EmojiStrings } from '../emoji/emojiData';
import type { AgentState, ChatRoom, EndReason, LineReason, RefusedReason, RequestState } from '../protocol';
import type { ReactionStrings } from '../reactions/reactions';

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
  style: string;
  styleCalm: string;
  styleComic: string;
  terminalColors: string;
  terminalMatch: string;
  terminalDark: string;
  terminalLight: string;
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

  /** The form for a token that several people use. */
  nameIntro: string;
  nameTitle: string;
  nameHint: string;
  nameLabel: string;
  nameSubmit: string;
  nameEmpty: string;
  nameTooLong(max: number): string;
  nameRefused: string;
  /** Beside a name that its owner chose; nobody checked it. */
  commonMark: string;
  commonHint: string;

  people: string;
  peopleNow(count: number): string;
  youMark: string;

  /** In place of `viewOnly` once the host allows requests. */
  canRequest: string;
  requestLabel: string;
  requestPlaceholder: string;
  requestLocked: string;
  /** Also for the chat: there is no connection now. */
  notConnected: string;
  /** While an approval or a question is open in the terminal (HostNeeded.tsx). */
  hostNeeded: string;
  callHost: string;
  /** After the host was called, and when it is too early to call. */
  called(seconds: number): string;
  callWait(seconds: number): string;
  send: string;
  /** The button in the field, for the requests and the chat. */
  clearText: string;
  /** The button in the chat and its panel. The host's side has the same words (src/i18n/share.ts). */
  emoji: EmojiStrings;
  sendAs(name: string): string;
  sendKeys: string;
  charsLeft(count: number): string;
  /** Pasted text was longer than what fits. */
  textCut(max: number): string;
  waitingNow(count: number, max: number): string;
  waitingFull(max: number): string;
  /** Everybody's requests that wait. */
  line: string;
  /** On an own request in the line: it is the first, or so many are before it. */
  lineNext: string;
  lineBefore(count: number): string;
  cancelOwn: string;
  sendOwn: string;
  /** Why an own request was not cancelled or not sent. */
  orderRefused: Record<LineReason, string>;
  orderFailed: string;
  myRequests: string;
  requestSending: string;
  requestState: Record<RequestState, string>;
  refused: Record<RefusedReason, string>;
  /** A word of a newer server. */
  refusedUnknown: string;
  /** The connection went before the answer came. */
  lost: string;
  lostHint: string;
  /** Puts the text of something that was refused into the box again. */
  putBack: string;
  dismiss: string;
  /** Puts an old request into the box. */
  useAgain: string;
  /** After the names of who is writing. */
  typingAfter(count: number): string;
  andMore(count: number): string;

  chat: string;
  /** The side panel once it holds both. */
  panel: string;
  openPanel: string;
  closePanel: string;
  resizePanel: string;
  rooms: string;
  room: Record<ChatRoom, string>;
  roomHint: Record<ChatRoom, string>;
  chatLabel: Record<ChatRoom, string>;
  chatNote: string;
  chatLocked: string;
  chatEmpty: string;
  chatSending: string;
  chatFailed: string;
  chatRefused: Record<RefusedReason, string>;
  unread(count: number): string;
  newMessages: string;
  /** Read out by a screen reader. */
  newChat(name: string, text: string): string;
  reactions: ReactionStrings;
  /** Why a reaction was refused, where the chat has no words for it: no more room, or the message is not kept any more. */
  reactionRefused: Record<'queue-full' | 'gone', string>;
  reactionFailed: string;
  /** Read out: somebody has reacted to a message of this guest. */
  reacted(name: string, emoji: string): string;

  /** In place of `requestLocked` for a guest with a self-chosen name: those are allowed separately. */
  requestLockedCommon: string;
  /** Under the box: what is not typed as it is written. */
  requestAsTyped: string;
}

const koRefused: Record<RefusedReason, string> = {
  'not-allowed': '주인이 요청을 허용하지 않았습니다.',
  blocked: 'AI 가 승인을 기다리는 중이라 받지 못했습니다. 잠시 후 다시 보내세요.',
  // Its text got into the box, and not its Enter.
  typing: '주인의 입력란이 쓰이는 중이라 전송되지 않았습니다.',
  'no-writer': '주인의 앱이 요청을 받지 못했습니다. 잠시 후 다시 보내세요.',
  // Also when the program in the tab changed, and after two hours.
  cancelled: '기다리는 동안 취소되어 전달되지 않았습니다. 주인이 이 요청을 취소했거나, 공유나 요청을 멈췄거나, 너무 오래 기다린 요청입니다.',
  'queue-full': '기다리는 요청이 너무 많습니다. 앞의 요청이 끝나면 다시 보내세요.',
  // The host reads the same (share.host.reasonNoAgent).
  'no-agent': '탭에 실행 중인 AI 가 없거나, 상태를 알리지 않는 AI 라 요청을 입력할 수 없습니다.',
  invalid: '보낼 수 없는 글자가 들어 있거나 내용이 비어 있습니다.',
  'too-long': '글이 너무 깁니다. 줄여서 보내세요.',
  rate: '너무 빨리 보냈습니다. 잠시 후 다시 보내세요.',
};
const enRefused: Record<RefusedReason, string> = {
  'not-allowed': 'The host does not allow requests.',
  blocked: 'The agent is waiting for an approval and could not take it. Send it again in a moment.',
  typing: "The host's input box was in use, so it was not sent.",
  'no-writer': "The host's app could not take the request. Send it again in a moment.",
  cancelled: 'It was cancelled while it waited, and not sent: the host cancelled it, or stopped the sharing or the requests, or it waited too long.',
  'queue-full': 'Too many requests are waiting. Send it again when some are through.',
  'no-agent': 'No agent was running in the tab, or it does not report its status, so requests cannot be typed.',
  invalid: 'It has characters that cannot be sent, or it is empty.',
  'too-long': 'The text is too long. Make it shorter.',
  rate: 'That was too fast. Send it again in a moment.',
};

const ko: GuestStrings = {
  stamp: {
    connecting: '똑똑!', waiting: '쿨쿨…', reconnecting: '끊김!', token: '어서 와요!', name: '누구세요?',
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
    // Not "the same token": several people have the one of a common invite.
    replaced: '다른 탭이나 다른 곳에서 같은 손님으로 접속해 이 연결이 끊겼습니다. 여기서 보려면 다시 연결하세요.',
    closing: '주인이 공유를 멈췄습니다. 다시 시작하면 자동으로 연결됩니다.',
    slow: '네트워크가 느려 화면을 따라가지 못해 연결을 끊었습니다. 다시 연결해 보세요.',
    refused: '접속할 수 없습니다. 링크와 토큰을 확인하세요. 맞는데도 안 되면 주인에게 물어보세요.',
    busy: '지금은 연결할 수 없습니다. 접속한 사람이 많거나 주인이 새 손님을 받지 않는 중일 수 있습니다. 1분마다 자동으로 다시 연결합니다.',
    name: '이름을 적으면 들어갈 수 있습니다.',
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
  style: '화면 스타일',
  styleCalm: '차분',
  styleComic: '만화',
  terminalColors: '터미널 색',
  terminalMatch: '화면 색에 맞춤',
  terminalDark: '어둡게',
  terminalLight: '밝게',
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
  tokenIntro: '다른 사람의 터미널을 보도록 초대받았습니다. 주인이 허용하면 요청도 보낼 수 있습니다.',
  tokenTitle: '토큰 입력',
  tokenHint: '초대받을 때 받은 토큰이나 링크 전체를 붙여 넣으세요.',
  tokenLabel: '토큰',
  tokenSubmit: '접속',
  tokenInvalid: '토큰을 찾을 수 없습니다. 받은 그대로 다시 붙여 넣으세요.',
  badLink: '링크가 올바르지 않습니다. 받은 링크를 그대로 여세요.',

  nameIntro: '여러 사람이 함께 쓰는 초대입니다. 다른 사람에게 보일 이름을 정하세요.',
  nameTitle: '이름 정하기',
  nameHint: '이름 옆에 "직접 쓴 이름" 이라고 표시됩니다. 이미 있는 이름이면 뒤에 번호가 붙습니다.',
  nameLabel: '이름',
  nameSubmit: '들어가기',
  nameEmpty: '이름을 적어 주세요.',
  nameTooLong: max => `이름은 ${max}자까지 쓸 수 있습니다.`,
  nameRefused: '그 이름으로는 들어갈 수 없습니다. 다른 이름을 적어 주세요.',
  commonMark: '직접 쓴 이름',
  commonHint: '이 사람이 들어올 때 스스로 적은 이름입니다. 확인된 이름이 아닙니다.',

  people: '참가자',
  peopleNow: count => `${count}명`,
  youMark: '(나)',

  canRequest: '요청 가능',
  requestLabel: 'AI 에게 보낼 요청',
  requestPlaceholder: 'AI 에게 보낼 요청을 쓰세요',
  requestLocked: '보기 전용입니다. 주인이 아직 요청을 허용하지 않았습니다.',
  notConnected: '연결되면 보낼 수 있습니다.',
  hostNeeded: '주인이 터미널의 질문에 답해야 진행돼요',
  callHost: '주인 부르기',
  called: seconds => `불렀어요 · ${seconds}초 뒤에 다시 부를 수 있어요`,
  callWait: seconds => `${seconds}초 뒤에 부를 수 있어요`,
  send: '보내기',
  clearText: '입력한 글 지우기',
  emoji: {
    title: '이모지',
    recent: '최근 사용',
    category: {
      smileys: '표정', people: '사람과 손짓', nature: '동물과 자연', food: '음식', activities: '활동', objects: '여행과 사물', symbols: '기호',
    },
  },
  sendAs: name => `${name} 이름으로 보냅니다`,
  sendKeys: 'Enter 보내기 · Shift+Enter 줄 바꿈',
  charsLeft: count => `${count}자 남음`,
  textCut: max => `${max.toLocaleString('ko')}자까지만 들어갑니다. 넘은 글은 빠졌습니다.`,
  waitingNow: (count, max) => `대기 ${count}/${max}`,
  waitingFull: max => `내 요청 ${max}건이 대기 중입니다. 하나가 끝나면 보낼 수 있습니다.`,
  line: '기다리는 요청',
  lineNext: '다음 차례',
  lineBefore: count => `내 차례까지 ${count}건`,
  cancelOwn: '이 요청 취소',
  sendOwn: '이 요청 지금 보내기',
  orderRefused: {
    // For a cancel and for a send.
    tooLate: '이미 들어가고 있습니다.',
    notHead: '앞에 다른 요청이 있어 아직 보낼 수 없습니다.',
    notNow: '지금은 보낼 수 없습니다. 요청은 줄에 그대로 있습니다.',
    gone: '이 요청은 이미 줄에 없습니다.',
  },
  orderFailed: '처리하지 못했습니다. 잠시 후 다시 누르세요.',
  myRequests: '내가 보낸 요청',
  requestSending: '보내는 중',
  requestState: { queued: '대기 중', sent: '전달됨', refused: '거부됨' },
  refused: koRefused,
  refusedUnknown: '이유를 알 수 없습니다.',
  lost: '확인 안 됨',
  lostHint: '연결이 끊겨 전달됐는지 알 수 없습니다.',
  putBack: '다시 쓰기',
  dismiss: '이 줄 지우기',
  useAgain: '입력란에 넣기',
  typingAfter: () => ' 님이 요청을 쓰는 중…',
  andMore: count => ` 외 ${count}명`,

  chat: '대화',
  panel: '이력 · 대화',
  openPanel: '요청 이력과 대화 열기',
  closePanel: '요청 이력과 대화 닫기',
  resizePanel: '요청 이력과 대화 너비',
  rooms: '받는 사람',
  room: { all: '모두에게', host: '주인에게만' },
  roomHint: { all: '여기 있는 모두가 봅니다.', host: '주인과 나만 봅니다.' },
  chatLabel: { all: '모두에게 보낼 글', host: '주인에게만 보낼 글' },
  chatNote: '사람에게 보내는 글입니다. Claude 에게 가지 않습니다.',
  chatLocked: '주인이 대화를 막아 두었습니다. 보기만 할 수 있습니다.',
  chatEmpty: '아직 대화가 없습니다.',
  chatSending: '보내는 중…',
  chatFailed: '보내지 못함',
  chatRefused: {
    ...koRefused,
    'not-allowed': '주인이 대화를 허용하지 않았습니다.',
    'no-writer': '주인의 앱이 글을 받지 못했습니다. 잠시 후 다시 보내세요.',
  },
  unread: count => `새 글 ${count}개`,
  newMessages: '새 글',
  newChat: (name, text) => `새 대화, ${name}: ${text}`,
  reactions: {
    react: name => `${name} 님의 글에 반응하기`,
    choose: '반응 고르기',
    more: '다른 이모지',
    full: {
      kinds: '이 글에는 이모지 20가지가 모두 찼습니다. 이미 있는 것은 누를 수 있습니다.',
      own: '한 글에 6가지까지 반응할 수 있습니다.',
    },
    pills: '반응',
    press: { add: '누르면 나도 반응합니다', take: '누르면 내 반응을 지웁니다' },
    you: '나',
    andMore: count => ` 외 ${count}명`,
    copy: '글 복사',
    copied: '복사됨!',
    copyFailed: '이 브라우저에서는 복사할 수 없습니다. 글자를 선택해 두었으니 직접 복사하세요.',
  },
  reactionRefused: { 'queue-full': '반응을 더 달 수 없습니다. 이 글이나 이 대화의 한도에 닿았습니다.', gone: '오래된 글이라 이제 반응할 수 없습니다.' },
  reactionFailed: '반응을 바꾸지 못했습니다.',
  reacted: (name, emoji) => `${name} 님이 내 글에 ${emoji} 반응을 남겼습니다`,

  requestLockedCommon: '보기 전용입니다. 여러 사람이 함께 쓰는 초대로 들어오면 주인이 따로 허용해야 요청을 보낼 수 있습니다.',
  requestAsTyped: '줄을 바꾼 곳은 " / " 로 바뀌어 전달됩니다. @파일 로 파일을 넣을 수는 없습니다.',
};

const en: GuestStrings = {
  stamp: {
    connecting: 'Knock!', waiting: 'Zzz…', reconnecting: 'Snap!', token: 'Hello!', name: 'Who is it?',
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
    replaced: 'The same guest connected from another tab or place, so this connection was closed. Reconnect to watch here.',
    closing: 'The host has stopped sharing for now. This page reconnects by itself when it starts again.',
    slow: 'The network was too slow to keep up with the screen, so the connection was closed. Try to reconnect.',
    refused: 'Could not connect. Check the link and the token. If both are right, ask the host.',
    busy: 'Cannot connect right now. There may be too many people, or the host may not be letting new people in. This page tries again by itself every minute.',
    name: 'Enter a name to come in.',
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
  style: 'Style',
  styleCalm: 'Calm',
  styleComic: 'Comic',
  terminalColors: 'Terminal colours',
  terminalMatch: 'Match the theme',
  terminalDark: 'Dark',
  terminalLight: 'Light',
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
  tokenIntro: "You were invited to watch someone's terminal. If the host allows it, you can also send requests.",
  tokenTitle: 'Enter your token',
  tokenHint: 'Paste the token from your invitation, or the whole link.',
  tokenLabel: 'Token',
  tokenSubmit: 'Connect',
  tokenInvalid: 'No token found. Paste it again exactly as you received it.',
  badLink: 'This link is not complete. Open it exactly as you received it.',

  nameIntro: 'Several people use this invitation. Choose the name the others will see.',
  nameTitle: 'Choose a name',
  nameHint: 'It is marked as "self-chosen". If somebody has it already, a number is added.',
  nameLabel: 'Name',
  nameSubmit: 'Come in',
  nameEmpty: 'Enter a name.',
  nameTooLong: max => `A name can have up to ${max} characters.`,
  nameRefused: 'You cannot come in with that name. Enter another one.',
  commonMark: 'self-chosen',
  commonHint: 'This person chose the name when coming in. Nobody has checked it.',

  people: 'People here',
  peopleNow: count => (count === 1 ? '1 person' : `${count} people`),
  youMark: '(you)',

  canRequest: 'Requests on',
  requestLabel: 'Request for the agent',
  requestPlaceholder: 'Write a request for the agent',
  requestLocked: 'View only: the host has not allowed requests.',
  notConnected: 'You can send again once this page is connected.',
  hostNeeded: 'The host has to answer a question in the terminal',
  callHost: 'Call the host',
  called: seconds => `Called · you can call again in ${seconds} s`,
  callWait: seconds => `You can call in ${seconds} s`,
  send: 'Send',
  clearText: 'Clear what you typed',
  emoji: {
    title: 'Emoji',
    recent: 'Recent',
    category: {
      smileys: 'Smileys', people: 'People and gestures', nature: 'Animals and nature', food: 'Food', activities: 'Activities', objects: 'Travel and objects', symbols: 'Symbols',
    },
  },
  sendAs: name => `Sent as ${name}`,
  sendKeys: 'Enter sends · Shift+Enter new line',
  charsLeft: count => (count === 1 ? '1 character left' : `${count} characters left`),
  textCut: max => `Only ${max.toLocaleString('en')} characters fit. The rest was left out.`,
  waitingNow: (count, max) => `Waiting ${count}/${max}`,
  waitingFull: max => `${max} of your requests are waiting. You can send again when one is through.`,
  line: 'Waiting requests',
  lineNext: 'Next',
  lineBefore: count => `${count} before yours`,
  cancelOwn: 'Cancel this request',
  sendOwn: 'Send this request now',
  orderRefused: {
    tooLate: 'It is already going in.',
    notHead: 'Another request is before it, so it cannot be sent yet.',
    notNow: 'It cannot be sent right now. It stays in the line.',
    gone: 'This request is not in the line any more.',
  },
  orderFailed: 'That did not work. Try again in a moment.',
  myRequests: 'Requests you sent',
  requestSending: 'Sending',
  requestState: { queued: 'Waiting', sent: 'Sent', refused: 'Refused' },
  refused: enRefused,
  refusedUnknown: 'The reason is not known.',
  lost: 'Not certain',
  lostHint: 'The connection went away before the answer came.',
  putBack: 'Edit again',
  dismiss: 'Remove this line',
  useAgain: 'Put in the box',
  typingAfter: count => (count === 1 ? ' is writing a request…' : ' are writing a request…'),
  andMore: count => ` and ${count} more`,

  chat: 'Chat',
  panel: 'Requests · chat',
  openPanel: 'Open requests and chat',
  closePanel: 'Close requests and chat',
  resizePanel: 'Width of requests and chat',
  rooms: 'To',
  room: { all: 'Everyone', host: 'Host only' },
  roomHint: { all: 'Everybody here sees it.', host: 'Only you and the host see it.' },
  chatLabel: { all: 'Message to everyone', host: 'Message to the host only' },
  chatNote: 'This goes to people. It never goes to Claude.',
  chatLocked: 'The host has turned chat off for you. You can only read.',
  chatEmpty: 'No messages yet.',
  chatSending: 'Sending…',
  chatFailed: 'Not sent',
  chatRefused: {
    ...enRefused,
    'not-allowed': 'The host does not allow chat.',
    'no-writer': "The host's app could not take the message. Send it again in a moment.",
  },
  unread: count => (count === 1 ? '1 new message' : `${count} new messages`),
  newMessages: 'New messages',
  newChat: (name, text) => `New message, ${name}: ${text}`,
  reactions: {
    react: name => `React to the message of ${name}`,
    choose: 'Choose a reaction',
    more: 'More emoji',
    full: {
      kinds: 'This message has 20 different emoji, and takes no more. You can still join those that are there.',
      own: 'You can react to a message with 6 different emoji.',
    },
    pills: 'Reactions',
    press: { add: 'Press to add yours', take: 'Press to take yours back' },
    you: 'You',
    andMore: count => ` and ${count} more`,
    copy: 'Copy text',
    copied: 'Copied!',
    copyFailed: 'This browser cannot copy here. The text is selected: copy it yourself.',
  },
  reactionRefused: { 'queue-full': 'No more reactions can be added: this message or this chat has reached its limit.', gone: 'This message is too old to react to.' },
  reactionFailed: 'The reaction was not changed.',
  reacted: (name, emoji) => `${name} reacted ${emoji} to your message`,

  requestLockedCommon: 'View only: with an invitation for several people you can send requests only if the host allows that too.',
  requestAsTyped: 'Line breaks are sent as " / ", and @file does not work.',
};

export type GuestLanguage = 'ko' | 'en';

export function guestLanguage(browserLanguage: string | undefined): GuestLanguage {
  return /^ko\b/i.test(browserLanguage ?? '') ? 'ko' : 'en';
}

export const GUEST_STRINGS: Record<GuestLanguage, GuestStrings> = { ko, en };
