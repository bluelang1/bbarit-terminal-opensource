# 자동 입력 게이트 (사람이 치는 중엔 끼어들지 않기)

작성일 2026-11-02. 상태: 구현됨(아래 "구현 메모"). [AGENT_STATUS_OSC7501.md](AGENT_STATUS_OSC7501.md) 위에 올라간다.

## 배경

빠릿은 사람 말고도 여러 경로가 사용자 터미널에 글자를 써 넣는다.

| 경로 | 위치 | 지금 방식 |
|---|---|---|
| 로컬 제어 `terminal.write` (bbarit-ctl, 브리지 UI 커맨드) | `src/App.tsx` `case 'terminal.write'` | 텍스트 쓰고 `terminalSubmitDelayMs` 뒤 `\r` |
| 스케줄러 잡 | `src/App.tsx` `runSchedulerJob` | `command + '\n'` 즉시 |
| Telegram 수신 | `src/App.tsx` `writeToTerminalWhenReady` | 줄마다 `\r`, 80 ms 간격 |
| Discord / Slack 수신 | `src/App.tsx` Discord·Slack 폴러 | 명령 텍스트 쓰고 타이머 뒤 `\r`. `ctrl+c`/`esc`/`enter` 는 사용자가 명시한 커맨드일 때만 `\x03`/`\x1b`/`\r` |
| 개발/리뷰어 쌍 릴레이 | `src/devreview/devReviewPair.ts` `throwToTerminal`, `submitTerminalInput` | 텍스트, 지연 뒤 `\r`. 6 초마다 |
| 허브 항목 → 에이전트 터미널 | `src/App.tsx` 허브 주입 | setTimeout 으로 `\r` |
| 에디터 → 터미널 프롬프트 | `src/App.tsx` `onTerminalPrompt` | 텍스트, 500 ms, `\r` |
| 칸반 → 콘솔 | `src/App.tsx` `onSendToConsole` | `prompt + '\n'` |
| 브리지 HTTP `write_to_pty` 직접 호출 | `src-tauri/src/browser_bridge.rs` | Rust 에서 PTY 로 바로 씀 |

공통 문제:

- **사람이 치는 도중에 끼어든다.** 사용자가 프롬프트를 입력하는 중에 Telegram 명령이나
  릴레이 텍스트가 섞여 들어가면 두 입력이 한 줄에 합쳐진다.
- **대기 중인 다이얼로그에 답을 해 버린다.** Claude Code 가 권한 승인(`y/n`)을 기다리는데
  자동 입력이 `\r` 을 보내면 그게 승인이 된다.
- **bracketed paste 를 안 쓴다.** 여러 줄 텍스트가 줄마다 제출되거나, 텍스트 안의 특수
  시퀀스가 입력 상태를 바꾼다. 사람이 붙여넣을 때만 `writePasteChunked` 가 bracketed paste
  를 쓴다.
- **큐가 없다.** 두 경로가 동시에 쓰면 바이트가 섞인다.

herdr-core 의 `input.rs` 가 같은 문제를 푼 방식을 따른다: 터미널마다 하나의 큐, 사람이
3 초 조용할 때까지 대기, bracketed paste, Enter 는 따로 200 ms 뒤, blocked 상태면 거부.

## 설계

### 1. 새 모듈 `src/terminal/inputGate.ts`

```ts
export type AutoInputSource =
  | 'ctl' | 'scheduler' | 'telegram' | 'discord' | 'slack'
  | 'devreview' | 'hub' | 'editor' | 'kanban' | 'button' | 'agent' | 'other';

export interface AutoInputOptions {
  submit?: boolean;        // 기본 true. 텍스트 뒤에 Enter 를 보낸다
  force?: boolean;         // blocked 상태여도 쓴다 (사용자가 직접 누른 버튼 등)
  quietMs?: number;        // 기본 QUIET_MS = 3000
  maxWaitMs?: number;      // 기본 MAX_WAIT_MS = 20000
  source: AutoInputSource;
}

export type AutoInputResult =
  | { ok: true; waitedMs: number }
  | { ok: false; reason: 'blocked' | 'typing' | 'no-writer' | 'disposed' };

export function noteHumanInput(terminalId: string, at?: number): void;
export function isHumanTyping(terminalId: string, quietMs?: number, now?: number): boolean;
export function queueAutoInput(terminalId: string, text: string, opts: AutoInputOptions): Promise<AutoInputResult>;
```

동작 (터미널마다 직렬, 프라미스 체인으로 구현):

1. **쓰기 함수 확보.** `terminalWritersRef`/`terminalStates` 의 `writeToPty` 가 없으면 최대
   7 초(기존 Telegram 재시도 시간과 같음) 기다렸다가 `no-writer` 로 끝낸다.
2. **blocked 검사.** 그 터미널의 7501 상태가 `blocked` 이고 `force` 가 아니면 `blocked`
   로 즉시 끝낸다. 호출자가 사용자에게 "에이전트가 승인을 기다리는 중이라 보내지 않음"
   을 알린다.
3. **조용할 때까지 대기.** 마지막 사람 입력에서 `quietMs` 가 지날 때까지 100 ms 간격으로
   확인한다. `maxWaitMs` 를 넘으면 `typing` 으로 끝낸다. 쓰지 않는다.
4. **본문 쓰기.** xterm 의 `term.modes.bracketedPasteMode` 가 켜져 있으면
   `\x1b[200~` + 본문 + `\x1b[201~` 로 감싼다. 본문 안의 `\x1b[201~` 는 먼저 제거한다.
   4096 자 단위 청크와 서로게이트 보호는 기존 `writePasteChunked` 의 규칙을 그대로 쓴다
   (공통 함수로 뽑는다).
5. **Enter.** `submit` 이면 200 ms 뒤 `\r` 하나를 따로 쓴다. 에이전트 TUI 는 큰 붙여넣기
   뒤 입력창을 다시 그리는 시간이 필요하므로 `terminalSubmitDelayMs(text)` 와 200 ms 중
   큰 값을 쓴다.
6. **사람 키 보류.** 4–5 단계가 진행되는 동안 들어온 사람 키 입력은 보류했다가 끝난 뒤
   순서대로 PTY 에 보낸다. `sendToPty` 가 `inputGate.isWriting(terminalId)` 를 보고
   `inputGate.holdHumanInput(terminalId, data)` 로 넘긴다. 보류 시간은 길어야 1–2 초다.
   `\x03`(Ctrl-C) 은 보류하지 않고 즉시 보낸다. 사용자가 멈추려는 것이기 때문이다.

### 2. 사람 입력 시각 기록

- `src/XTerminal.tsx` 의 `sendToPty` (xterm `onData`/`onBinary` 가 부르는 곳) 에서
  `noteHumanInput(terminalId)` 를 부른다.
- IME 오버레이 입력 경로(`inputValue` 를 `writeToPty` 로 보내는 곳)에서도 부른다.
- 마우스·휠 시퀀스는 기록하지 않는다. 스크롤은 "치는 중" 이 아니다.
- 드롭·붙여넣기는 사람이 한 행동이므로 기록한다.

### 3. 호출 경로 교체

아래는 모두 `queueAutoInput` 으로 바꾼다. 각 경로의 기존 `\r` 타이머와 줄 분할 로직은
제거하고 게이트에 맡긴다.

| 경로 | source | submit | force |
|---|---|---|---|
| `terminal.write` ctl 커맨드 | `ctl` | 커맨드의 `submit` 값 | `false` (`force` 옵션을 커맨드에 추가해 명시할 때만) |
| 스케줄러 | `scheduler` | `true` | `false` |
| Telegram / Discord / Slack 수신 | 각각 | `true` | `false`. 거부되면 같은 채널로 "에이전트가 대기 중이라 보내지 않았습니다" 회신 |
| devreview 릴레이 | `devreview` | `true` | `false`. 거부되면 다음 틱에 재시도 |
| 허브 주입, 에디터 프롬프트, 칸반 전송 | 각각 | `true` | `true` (사용자가 방금 클릭했다) |

Telegram 수신은 게이트보다 먼저 허용 목록(`src/terminal/telegramAccess.ts`)을 거친다. 명령이 허용된
채팅·보낸 사람이 아니면 게이트까지 오지 않고 회신도 없다. Discord·Slack 수신도 같다
(`src/terminal/chatAccess.ts`: 명령이 허용된 채널에서 그 채널에 허용된 사람이 보낸 새 글만 온다. 앱을
켜기 전이나 원격 제어를 끈 동안 쌓인 글은 오지 않는다. 보낸 지 2분이 지난 글도 오지 않는다: 잠자기·
오프라인 뒤나 봇이 채널 기록 읽기 권한을 늦게 받은 뒤에 밀린 글이 한꺼번에 와도, 예전 `enter` 가 지금 떠
있는 승인 창에 답하지 않는다).

Discord·Slack·Telegram 의 `ctrl+c`/`esc`/`enter` 커맨드는 사용자가 명시적으로 보낸 것이므로
게이트를 `submit: false, force: true` 로 통과시킨다. 원격에서 권한 프롬프트에 Enter 로 답하는
경로를 막지 않기 위해서다. (초안에는 "선행 제어문자를 없앤다" 고 썼으나 그런 코드는 없었다.)

단순 버튼 클릭(스킬 실행, 저장된 명령, PM2 뷰어, 페르소나 브리프 등)은 사용자가 그 자리에
있으므로 이번에는 바꾸지 않는다. 다음 단계에서 `force: true` 로 옮길 수 있다.

### 4. 브리지의 Rust 직접 쓰기

`browser_bridge.rs` 가 `write_to_pty` 를 Rust 에서 바로 PTY 로 넘기는 경로는 프런트
게이트를 거치지 않는다. 이번 범위에서는 **바꾸지 않고** 제한으로 적는다. 브리지 클라이언트
(`bbarit-ctl`, `tauri-dev-screen`)는 UI 커맨드 `terminal.write` 를 쓰도록 안내한다.
Rust 쪽 게이트가 필요해지면 `write_to_pty` 에 `origin` 을 추가하는 별도 문서로 다룬다.

### 5. 바꾸지 않는 것

- 사람 키 입력 자체의 지연. 보류는 자동 쓰기 중 1–2 초뿐이다.
- `write_to_pty` Tauri 커맨드 시그니처와 Rust 코드.
- 기존 사람 붙여넣기 `writePasteChunked` 의 동작(공통 함수로 추출만).
- 설정 스키마. `QUIET_MS` 는 상수로 둔다.

### 6. 공유 탭 손님의 요청 (`collab`, 2026-12-26 추가)

공유 탭의 손님이 보낸 요청([TAB_SHARING.md](TAB_SHARING.md))은 `src/share/host/collabQueue.ts` 의 줄을 거쳐
게이트로만 들어온다. 다른 길은 없고 `force` 도 쓰지 않는다. 메인 창에서만 돈다.

`queueAutoInput(id, 글, { source: 'collab', submit: true, maxWaitMs: 0, guestName, stillWanted, beforeSubmit })`

기다리는 일은 게이트가 아니라 이 줄이 한다(`maxWaitMs: 0`). 0.5 초마다 처음부터 다시 확인한다.

보장하는 것:

- **한 번에 하나, 쉬는 에이전트에만.** 에이전트가 `working` 이면 기다린다. 요청을 보낸 뒤에는 에이전트가
  `working` 을 알리고 그 일을 끝낼 때까지 다음 요청을 치지 않는다. 10 초 안에 `working` 이 없으면 줄이
  멈추고 막대에 "계속 진행" 버튼이 나온다.
- **한 줄로, 이름표를 붙여서.** `[guest 이름] 글 [/guest]`(한국어는 `손님`). 줄바꿈은 " / " 가 된다. 이름표가
  앞에 있어 `!`·`/`·`#` 로 시작하는 입력창 명령이 되지 않는다. 제어 문자가 남아 있으면 치지 않는다.
- **주인의 글 뒤에 붙지 않는다.** `src/terminal/inputBox.ts` 가 "입력창에 주인의 글이 있을 수 있음" 을 터미널마다
  기억한다. 켜지는 경우와 꺼지는 경우는 아래 "표시를 켜는 것", "표시를 끝내는 것" 이 전부다.
- **글을 쓰기 직전(`stillWanted`)과 Enter 직전(`beforeSubmit`)에 다시 묻는다.** 공유가 살아 있는지, 요청이 허용돼
  있는지, 에이전트가 있고 bracketed paste 가 켜져 있는지 본다. 쓰기 직전에는 `share_request_gate` 의 답이
  1.5 초보다 오래됐으면 쓰지 않고 처음부터 다시 확인한다. Enter 직전에는 `share_request_gate` 를 새로 부른다.
  `beforeSubmit` 이 1.5 초 안에 답하지 않으면 "아니오" 로 본다. 승인 창 때문에 밀린 Enter(pending unsent)를
  누르기 전에도 묻는다.

거부하는 것(손님에게 이유가 간다):

| 경우 | 결과 |
|---|---|
| 에이전트가 승인을 기다림 | 바로 `blocked` |
| Claude 탭이 아님(아래 "손님의 글은 Claude 탭에만") | 바로 `no-agent` |
| 셸이 앞에 있음, 상태 보고 없음, bracketed paste 꺼짐, 시스템이 답하지 않음 | `no-agent` |
| 요청 허용이 꺼짐 | `not-allowed` |
| 공유가 멈추거나 끝남, 손님을 막거나 내보냄, 탭의 프로그램이 바뀜, 도착한 지 10 분이 지남 | `cancelled` |
| 첫 시도부터 2 분 동안 입력창을 쓰는 중 | `typing` |
| 이 창에 터미널이 없음(7 초) | `no-writer` |

**남은 글(`leftover`).** 글을 쓴 뒤 Enter 를 누르지 않게 되면 게이트가 그 터미널에 표시를 남긴다(`guestName` 이
있을 때만). 표시가 있는 동안에는 `force` 를 포함해 어떤 자동 입력도 그 터미널에 쓰지 않고, 기다리다
`typing` 으로 끝난다. 표시가 끝나는 경우는 아래 "표시를 끝내는 것" 이 전부다. 공유가 끝난 뒤에도 남은 글이 있으면 막대가 나온다. 이름은 손님이
직접 정한 것이면(`guestCommon`, 값이 없어도 그렇게 본다) "본인이 정한 이름" 표시와 함께 나온다.

**표시를 끝내는 것(이것이 전부다).** 주인의 글 표시와 손님 글의 표시(`leftover`) 모두에 해당한다.

1. **Claude Code 가 바로 그 글을 받았다고 보고함.** 앱이 스스로 끝내는 유일한 경우다. 번들 훅(`UserPromptSubmit`)이
   알린 프롬프트가 입력창에 있던 글 전체와 똑같고, Enter 뒤에 아무것도 들어가지 않았을 때만이다(`promptReported`).
   **한 번이라도 별도 창으로 떼어 낸 탭에서는 이렇게 끝나지 않는다**(`wasPoppedOut`). 아래 "떼어 낸 창".
   Ctrl+S 를 한 번이라도 누른 에이전트 탭도 그렇다(`isStashUsed`). 아래 "표시를 켜는 것".
2. **주인이 막대의 "입력창이 비어 있음" 을 누름.** 손님 글이 남았을 때는 "지우기" 옆에 항상 있고, 자동 입력이
   기다릴 때도 나온다. 누르는 중인 "지우기" 도 멈춘다.
3. **터미널이 닫히거나 같은 id 로 새 셸이 생김.** 에이전트가 끝나 밀린 Enter 를 버린 때(`gone`)에는 표시를 만들지 않는다.
4. **상태(7501)를 알리지 않는 에이전트와 셸에서만, 사람이 누른 Enter.** 승인 창이 열려 있으면 세지 않는다.

"지우기", Ctrl+U, Ctrl+C, Backspace, Esc, 지난 시간은 표시를 끝내지 않는다. 한 창에서 끝난 손님 글의 표시는 다른
창에서도 끝난다.

**표시를 켜는 것.**

- 사람이 누른 키와 붙여넣기, 끌어다 놓기, 화살표로 바뀐 휠. 빈 입력창의 Ctrl+C 도 켠다(멈춘 프롬프트가 돌아올 수 있다).
  보내는 키와 Ctrl+U 만은 빈 입력창에 아무것도 넣지 않으므로 켜지 않는다.
- 앱이 썼지만 Enter 를 누르지 못한 글. 버튼이나 `submit: false` 가 보내지 않고 넣은 글.
- 앱이 보낸 Esc, Ctrl+C 같은 키(`agent stop`, 메신저의 키, `term write`). 멈춘 프롬프트가 돌아올 수 있다. 글은 모르는 것이 된다.
- 앱이 누른 Enter 가 보내는 키인지 확실하지 않을 때(`uncertain`: 상태 보고가 없거나 키 설정을 아직 못 읽음). 줄바꿈이었을 수
  있다. 그 글이 그대로 보고되면 끝난다.
- 승인 창이 열려 있을 때(`blocked`)는 창에 답하는 키 하나(숫자, y·n, Enter, Tab, Shift+Tab, Esc, 화살표)로 켜지지 않는다.
  다른 키나 더 긴 글은 켠다.
- 에이전트 탭의 Ctrl+S(초안 치워 두기). Claude Code 는 치워 둔 글을 **다음 프롬프트를 보낸 직후** 입력창에 되돌려 놓는다. 그래서
  에이전트 탭에 Ctrl+S 가 한 번이라도 들어가면(사람이든 앱이든, 입력창에 무엇이 있든, 터미널이 다시 붙기 전이든)
  `octo-input-box-stash-used:<터미널 id>` 를 적는다(`noteStashKey`). 앱은 치워 둔 글이 지금 어디 있는지 따라가지 않는다. 그 탭에서는
  **Enter(사람이든 앱이든, 승인 창에 답한 것도)마다 표시를 다시 켜고, 버튼으로만 끝난다**(`noteEnterAfterStash`, `onlyButtonEnds`).
  프롬프트 보고는 표시를 끝내지 못하고, 버튼은 다음 Enter 까지만 유효하다. 버튼은
  "입력창이 **지금** 비어 있다" 는 주인의 말이다. 프롬프트의 Enter 와 Claude Code 가 치워 둔 글을 되돌려 놓는 사이에 누르면, 글이
  돌아와도 다음 Enter 까지 표시가 없다. 이 값은 모든 창이 함께 보고 앱을 다시 켜도 남으며, 탭을
  닫거나 새 셸이 생길 때만 지워진다. 셸 탭의 Ctrl+S(출력 멈춤)는 세지 않는다. **한계: 앱은 기본 키 Ctrl+S 만 안다.** Claude Code 에서
  치워 두기를 다른 키로 바꿨으면 이 보호가 없다.
- 마우스 누름은 켜지 않는다. 글을 더하지 않기 때문이다. 이미 켜져 있으면 그대로 두고, 커서가 옮겨졌을 수 있어 입력창의
  글을 모르는 것으로 바꾼다(`noteMouse`).
- 앱을 다시 켜거나 다른 창에서 돌아와 터미널이 다시 붙을 때. 표시가 없었다고 저장돼 있으면
  (`octo-input-box-empty:<터미널 id>`) 켜지 않는다. 이 값은 무엇이든 쓰기 전에 지우므로, 없으면 모르는 것으로 보고 켠다.

**앱이 쓰는 중에 누른 버튼.** 앱의 글이 입력창에 들어가는 중이거나 그 글의 Enter 가 밀려 있을 때 "입력창이 비어 있음" 을 누르면(다른
창에서 눌러도 같다), 그 글을 뺀 나머지만 비었다고 본다(`automaticWriteComes`, `automaticWriteOver`). 그 글이 보내지기 전에는 비어
있다고 저장하지 않으므로, 앱을 다시 켜도 손님의 글이 그 뒤에 붙지 않는다.

**손님의 글은 Claude 탭에만.** 종류가 `claude` 인 탭이 아니면(Codex, 셸, 셸에서 손으로 켠 Claude 도) 게이트가 `foreign` 글을 바로
`not-claude` 로 거부한다. 쌓아 두지 않고 나중에 입력하지도 않는다. 다른 탭에서는 입력창에 무엇이 있는지 앱이 알 방법이 없기 때문이다.
Claude 탭이라도 에이전트가 끝난 것을 알면(`agentPresenceHere` 가 `shell` 이나 `left`) 같은 이유로 거부한다. 들어올 때, 기다리는 동안,
글을 쓰기 직전, Enter 직전에 본다(`isForeignRefused`). `guestName` 이 있는 글과, `origin` 도 `force` 도 없는 글은 손님의 글로 본다.

예외는 하나, `hostSent: true` 다. 상태를 알리지 않는 다른 에이전트의 탭(`isManualTab`, src/terminal/manualTab.ts: 종류가 셸도 `claude` 도
아니고 `agentPresence` 가 `running` 이 아님)에서 주인이 화면을 보고 요청 창의 [보내기] 를 누른 그 한 건에만 붙는다. 붙이는 곳은
`collabQueueHost.ts` 하나뿐이고(inputGateForeign.test.ts 가 소스 전체를 훑어 확인), 자동 전송과 손님의 전송에는 붙지 않는다. `source` 가
`collab` 이 아니거나, 셸 프롬프트가 돌아온 것을 알거나(`shell`), 에이전트가 상태를 알리기 시작하면(`running`) 붙어 있어도 거부한다. Enter
직전에도 같다. 다른 검사(남은 손님 글, 조용한 3초, `beforeSubmit`)는 그대로다. 이런 탭의 승인 창은 앱이 볼 수 없으므로 주인이 판단한다.

이런 탭의 "글이 있을 수 있음" 표시는 주인의 Enter 만으로는 풀리지 않는다. 친 글이 화면에 보였을 때만(`needsEcho`, lastCommand.ts 의 에코
확인) 풀리고, 그 뒤에 무엇이든 더 들어왔으면 풀리지 않는다. 나머지는 버튼과 [보내기] 가 푼다(줄에서 쓴 글이 남은 경우는 아래). Claude 탭의 규칙은 그대로다.

이런 탭에서 에이전트가 tmux, ssh, 안쪽 셸에서 끝나면 앱도 Rust 도 셸이 된 것을 모른다. 그때 [보내기] 를 누르면 줄에 있는 글(손님의
글과 주인의 글)이 명령으로 실행될 수 있다. 그래서 줄(`collabQueue.ts`)이 글을 쓰기 전과 Enter 직전(`beforeSubmit`)에 화면 끝을 본다(`looksLikeShellScreen`,
agentReadiness.ts). 프롬프트 뒤에 아직 보내지 않은 글이 있어도(`user@host % ls`) 셸로 본다. 쓰기 전에 셸로 보이면 아무것도 쓰지 않고
이유 `shellPrompt` 를 보이며, 주인이 10초 안에 다시 누르면 그 한 건만 보낸다(화면 확인은 두 번 모두 건너뛰고, Rust 의 확인은 그대로
한다). Enter 직전에 보이면 Enter 를 누르지 않고 그 건은 거부로 끝난다. 모르는 모양의 프롬프트는 놓친다.

줄에서 쓴 글이 Enter 없이 남으면 어떤 탭에서든 다음 건이 그 뒤에 붙지 않는다. 손님의 글은 남은 글(`leftover`)로, 주인의 글은 "글이 있을
수 있음" 으로 표시한다(`textStays` 는 `source` 가 `collab` 이면 상태를 알리지 않는 탭에서도 표시한다). 이런 탭에서 앱이 쓴 글은 에코 확인의
대상이 아니므로 주인이 Enter 만 누르면 표시가 풀리지 않는다. 주인이 뒤에 글을 더 쳐서 화면에 보인 다음의 Enter 와 버튼이 푼다.
Claude 탭에서는 그 글이 프롬프트로 보고되거나 버튼을 누르면 풀린다. 그때까지 요청 창의 [보내기] 는 꺼져 있고(이유 `ownLeftover`,
`holdsAppText`), 주인이 그 뒤에 글을 더 쳐도 같다. [보내기] 로 "비어 있음" 을 대신하면 두 글이 한 프롬프트로 나가기 때문이다. 빈 입력창에
앱이 넣고 보내지 못한 다른 글(에이전트의 알림, 눌러서 넣은 프롬프트)도 같다. 다만 이 글은 Claude 탭에서 주인이 Enter 를 누르면 나간 것으로
보고 [보내기] 를 다시 켠다(`endsWithEnter`). 앱을 다시 켠 뒤에는 어느 쪽인지 모르므로 버튼으로만 풀린다.

손님에게는 `not-claude` 가 따로 가지 않고 `no-agent` 의 문구가 보인다. Codex 가 돌고 있는 탭도 요청을 받으므로, 이 거부는 셸 탭이거나
에이전트가 끝났거나 다른 에이전트의 탭에서 상태를 알리기 시작했을 때만 나온다. 마지막 경우에는 이유가 정확하지 않다.

**무엇이 기다리나.** 누구의 글인지로 나눈다(`queueAutoInput` 의 `origin`). 빠뜨리면 엄한 쪽인 `foreign` 이다.

- `foreign`(손님의 요청): 표시가 있으면 언제나 기다린다. 앱이 입력창의 글을 모를 때도 같다.
- `own`(앱, 주인의 에이전트와 예약, 주인의 메신저): 앱이 **아는 글**이 입력창에 있을 때만 기다린다(`knownTextOf`). 아는 글은
  사람이 쳐서 그대로 둔 글과, 앱이 썼지만 보내지 못한 글이다. 표시만 있고 글을 모르면(Esc, 화살표, Tab, 클릭 뒤 등) 3초 조용한
  뒤 바로 쓴다. 그러지 않으면 Esc 한 번에 에이전트 팀 전체가, 또는 밖에서 휴대폰으로 보내는 주인이 버튼을 누를 때까지 막힌다.
- 손님의 글이 남아 있으면(`leftover`) 둘 다, 버튼 클릭까지 기다린다.

| 호출 | `source` | `origin` | 아는 글이 있을 때 |
|---|---|---|---|
| 손님의 요청 (`collabQueueHost.ts`) | `collab` | `foreign` | 자기 규칙대로(위 표) |
| 요청 창에 쓴 주인의 글 (`collabQueueHost.ts`) | `collab` | `own` | 줄이 표시만 있어도 기다림. 게이트가 `own` 에 묻지 않는 것(탭 종류, 셸, 앞의 프로그램)도 줄이 확인 |
| 자식 에이전트의 알림 (`src/terminal/agentNotes.ts`) | `agent` | `own` | 끝날 때까지 기다림(`waitForBox`) |
| 예약 실행 (`src/scheduler/jobRunner.ts`) | `scheduler` | `own` | 끝날 때까지. 같은 명령이 이미 기다리면 다음 것은 거부 |
| 예산 알림, `agent run` 의 첫 글 | `agent` | `own` | 20초 뒤 `typing` |
| `agent send`, `term write` (`ctlInput.ts`) | `agent`, `ctl` | `own` | 바로 거부하고 이유를 알림(아래 "ctl 의 답") |
| Telegram, Discord, Slack 의 글 | 각각 | `own` | 20초 뒤 `typing`, 같은 채팅으로 이유를 답함 |
| 개발·리뷰 쌍, 모델 한도 전환 | `devreview`, `model-fallback` | `own` | 20초 뒤 `typing` |
| 요청 기록에서 누른 프롬프트 (`historyResend.ts`) | `button` | `own` | 바로 거부하고 토스트로 이유를 알림 |
| `agent stop` 의 키, 메신저의 Ctrl+C·Esc·Enter | 각각 | `own` | `force` 라 기다리지 않음 |
| 방금 누른 다른 버튼, 허브, 에디터, 칸반 | 각각 | 없음 | `force` 라 기다리지 않음 |

메신저가 `own` 인 이유: 명령을 보낼 수 있게 허용된 사람은 이미 그 탭에서 무엇이든 실행할 수 있다. 손님은 그렇지 않다.

예외와 순서:

- 앱만 쓴 글 뒤에는 `own` 의 키(Enter 등)가 갈 수 있다. `term write` 를 글과 Enter 로 나누어 보내는 경우다. 사람이 그 뒤에
  무엇이든 쳤으면 기다린다.
- 주인이 Enter 를 누른 뒤에는 보고가 오지 않아도 `own` 은 3초 조용한 뒤 나간다. 보고되지 않는 `/` 명령 때문이다. 그 Enter 가
  메뉴의 항목만 골랐다면 자동 입력이 남은 글 뒤에 붙을 수 있다.
- 기다리는 요청은 게이트의 줄 밖(`lane`)에 서므로 버튼 클릭과 "지우기" 를 막지 않는다. 지금 나갈 수 있는 것 중 먼저 온 것이
  나간다. 버튼을 기다리는 `foreign` 이 뒤의 `own` 을 막지 않는다.
- 기다리는 동안에도 `stillWanted` 를 계속 묻는다. 예약 실행과 알림은 그 사이 에이전트가 끝나면(`watchAgentQuit`) 버린다.
  남은 셸이 그 글을 실행하지 않게 하려는 것이다. "스케줄 실행" 알림은 실제로 입력된 뒤에 나간다.
- 막대는 공유하지 않는 탭에도 나오고, 지금 표시 때문에 멈춘 것만 센다.
- 셸과 상태를 알리지 않는 에이전트의 탭에서는 주인의 글 때문에 기다리지 않는다(손님의 요청만 기다린다).

**글을 비교하는 방법.** 친 글은 두지 않는다. 숨은 입력(비밀번호)일 수 있기 때문이다. 입력창이 비었을 때부터 들어간 글
전체의 글자 수와 해시만 메모리에 두고(`textDigest.ts`) 보고된 프롬프트 전체와 비교한다. 해시는 키마다 이어 계산하는 동기
방식(32비트 두 개, 시작값은 페이지마다 무작위)이라 같은지 가리는 데만 쓴다. 짧은 글을 이 메모리를 읽는 사람에게서 지켜
주지는 못한다. 에이전트가 상태를 알리지 않는 동안에는 친 키의 기록을 만들지 않는다. 보고를 기다리는 Enter 는 하나만
기억한다. 그 보고가 왔는데 뒤에 친 글이 있으면 표시는 남고, 그 뒤의 글이 이제 입력창의 글이다.

앱이 그리는 입력창의 모습은 낙관적이어도 된다. 보고가 그 모습과 똑같을 때만 표시가 끝나므로, 모습이 틀리면 표시가 남을
뿐이다. 따라가는 것은 끝에 친 글자, 붙여넣은 글, 줄바꿈으로 정해진 키, 그리고 글 끝의 Backspace 다. Backspace 를 위해 최근
2,000자까지 글자마다 그 앞의 해시를 둔다. 글은 두지 않지만, 앞부분마다 해시가 있으면 이 메모리를 읽는 사람은 글자를 하나씩
맞춰 볼 수 있다. 기록은 Enter, 붙여넣기, 입력창을 모르게 되는 키, 버튼에서 지운다. 결합 문자, 이모지, ZWJ 처럼 앞 글자와 한
덩어리인 것을 지우면 모르는 것으로 본다.

**오래 열린 승인 창.** 10분 동안 보고도 출력도 없으면 앱은 마지막 상태를 버린다(`dropStaleProgramStatus`). 버린 상태가
`blocked` 였으면 창이 아직 열려 있을 수 있다고 기억한다(`dialogMayBeOpen`). 그동안 게이트와 손님 요청의 줄은 그 탭을
`blocked` 로 본다(`agentInputState`). 글도 Enter 도 넣지 않고, 이미 붙여넣은 글의 남은 Enter 도 창에 답할 때까지 기다리며,
주인의 키는 창의 답이라 표시를 만들지 않는다. 탭의 상태 표시는 전처럼 비어 있다. 기억은 에이전트 본체(id 없는 보고)가 다시
보고하거나, 새 질의·셸 프롬프트·프로세스 종료·새 셸이 오면 끝난다. 하위 에이전트의 보고로는 끝나지 않는다. 프롬프트를
알리지 않는 셸에서 에이전트만 죽으면 새 에이전트나 새 셸이 뜰 때까지 남는다.

**버튼을 눌러야 하는 경우.** 앱이 입력창의 글을 모르면 다음 프롬프트를 보내도 표시가 끝나지 않는다. 이때 버튼이 필요한 것은
손님의 요청뿐이다. `own` 은 그대로 나간다. 대신 한 번 모르게 된 뒤에는 버튼을 누를 때까지 새로 치는 글도 모르므로, `own` 이
그 글 뒤에 붙을 수 있다. 다음 경우에 모르게 된다.

- 글을 고치거나 버림: 화살표, Tab, Esc, Ctrl+U, Ctrl+C, 단어 지우기(Option+Backspace, Ctrl+W), 글 안을 마우스로 누름, `\` 뒤의
  Enter. 글 끝에서 Backspace 로 고친 것은 괜찮다.
- Backspace 로 붙여넣은 글이나 이모지·결합 문자를 지움, 또는 2,000자 넘게 지움.
- 메뉴가 글을 바꿈(`@` 파일, `/` 명령), 이미지나 파일처럼 Claude Code 가 다른 글로 바꿔 받는 붙여넣기.
- 보고되지 않는 `/` 명령.
- 앞 프롬프트의 보고가 오기 전에 두 번째 프롬프트를 보냄(Claude 가 일하는 동안 둘을 줄 세움).
- 다른 종류의 탭에서 손으로 켠 Claude Code. 번들 훅이 없어 보고하지 않는다.
- 표시가 있던 채로 앱을 다시 켰거나, 표시가 없었다는 기록이 없음(이 기록이 없던 버전에서 올라온 첫 실행 포함).
- 손님의 글을 "지우기" 로 지운 뒤.

**앱이 아직 스스로 "비었다" 고 보는 곳.** 똑같은 글의 보고도 버튼도 없이 표시가 없어지거나 생기지 않는 경우는 이것이 전부다.

1. 표시가 없는 입력창에 앱이 글을 붙이고 누른 Enter. 터미널이 이 창에 있고 보내는 키가 확실할 때만이다. 그 Enter 가 보내지
   못했으면 다음 자동 입력이 그 글 뒤에 붙는다.
2. 상태를 알리지 않는 탭에서 사람이 누른 Enter.
3. 터미널이 닫히거나 같은 id 로 새 셸이 생김.
4. 저장된 "비어 있음"(`octo-input-box-empty`)을 넘겨받음: 다시 켠 뒤, 창을 옮긴 뒤, 다른 창이 끝냈을 때. 그 값은 위의 경우나
   버튼, 보고로만 저장된다.

**ctl 의 답.** 브리지는 요청 하나를 5초에 끊는다. 답을 못 받은 쪽은 같은 글을 다시 보내므로, `term write` 와 `agent send` 는
그 전에 답한다(`queueCtlInput`).

- 아는 글이 입력창에 있으면 기다리지 않고 바로 거부한다. 그 글을 보내거나 지우거나 `--force` 를 쓰라고 알린다. 손님의 글이
  남아 있으면 `--force` 도 바로 거부한다.
- 앱을 켠 뒤 아직 열지 않아 PTY 가 없는 탭이면 4초 안에 열리기를 기다린 뒤 `no-writer` 와 "has not started yet: nothing was sent" 를
  답한다. 페이지를 새로 읽으면 PTY 가 살아 있는 탭도 아직 열지 않은 탭이 되므로, 거부하기 전에 백엔드에 PTY 가 살아 있는지
  묻는다(`isTabNotStarted`, 1초 안에 답이 없으면 없는 것으로 본다). 이미 연 탭은 묻지 않으므로, 셸이 끝난 탭에 쓴 글은 여전히
  보낸 것으로 답할 수 있다.
- 사람이 치는 중이거나 다른 자동 입력이 먼저면 4초까지 기다린 뒤 거부한다. "nothing was sent" 라고 답한 글은 줄에서 빠져
  나중에도 입력되지 않으므로 다시 보내도 두 번 가지 않는다.
- 4초가 됐을 때 이미 쓰는 중이면(긴 글은 Enter 까지 최대 5초) `ok` 와 "do not send it again" 을 답한다. Enter 가 실제로
  눌렸는지는 그 답에 없다.
- 승인 창 때문에 Enter 만 밀렸으면 `blocked` 와 "do not send it again" 이다. 창에 답하면 게이트가 Enter 를 누른다.
- 창이 가려져 타이머가 늦어지면 답이 5초를 넘을 수 있다. 그때 받는 것은 `Script execution timeout` 이고, 갔는지는 화면을
  보아야 안다.

**한 번만 실행하는 예약.** 입력되거나 거부된 뒤에만 끝난 것으로 저장한다. 그전에는 `waiting` 으로 저장되어, 앱을 다시 켜면 그
탭이 준비됐을 때(에이전트에게 갈 글이면 에이전트가 돌고 있다고 보고할 때) 한 번 입력한다. 쓰기 직전에 localStorage 에 적어
두므로 입력된 예약은 목록을 저장하기 전에 앱이 꺼져도 다시 실행되지 않는다. 기다리는 동안 끄거나 지우면 입력되지 않는다.

- **상태를 알리지 않는 에이전트(Codex 등)의 탭에서 기다리던 예약은 앱을 다시 켠 뒤 스스로 실행되지 않는다.** 에이전트가 돌고
  있는지 앱이 알 수 없고, 셸이면 그 글이 명령으로 실행되기 때문이다. 사람이 "지금 실행" 을 누를 때까지 `waiting` 으로 남는다.
- "지금 실행" 은 활성 탭이 아니라 기다리던 그 탭에 입력하고, 입력된 뒤에만 끝난 것으로 저장한다. 게이트가 거부하면 예약은
  기다리던 그대로 남는다. 그 탭이 닫혔으면 이유를 알리고 예약을 끈다.

**떼어 낸 창.** 탭이 창을 옮기는 동안에는 어느 창도 친 글을 모두 보지 못한다. 그래서 탭을 한 번이라도 별도 창으로 떼어 내면 그
탭의 표시는 **버튼으로만** 끝난다(어느 창에서 눌러도 된다). 프롬프트 보고도, 사람이 누른 Enter(위 4번)도 끝내지 못한다. 떼어 내기
직전에 메인 창이 `octo-input-box-popped-out:<터미널 id>` 를 적고(`notePoppedOut`), 별도 창도 다시 붙을 때 적는다. 탭을 되돌리거나
앱을 다시 켜도 남고, 탭을 닫거나 메인 창에서 새 셸이 생길 때만 지워진다. 별도 창에서 새 셸이 생기면 표시는 끝나지만 이 값은
남는다. 버튼에 마우스를 올리면 이 이유가 나온다. 보낸 글은 아는 글이 아니므로 `own` 은 전처럼 입력되고, 손님의 요청만 버튼을
기다린다. 메인 창이 떼어 낸 탭에 알림을 쓰면 그때도 표시가 켜진다. 처음부터 자기 창에서 연 에이전트(스크럼, 노트 만들기)는
떼어 낸 탭이 아니다. 메인 창이 그런 터미널에 쓰면 `octo-input-box-outside:<터미널 id>` 가 바뀌고, Enter 뒤로 바뀌었으면 보고가
와도 표시는 남는다.

**떼어 낸 탭의 보내는 키.** 메인 창은 떼어 낸 탭에서 어떤 에이전트가 도는지 모르므로 누를 수 있는 것이 맨 Enter 뿐이다. Claude Code
에서 Enter 가 줄바꿈이면 글이 제출되지 않는다. 이때(`isSubmitKeyElsewhere`) Enter 가 필요한 자동 입력은 쓰지 않는다. `term write`
와 `agent send` 는 `--force` 여도 바로 `elsewhere` 로 거부하고, 버튼도 바로 거부하며,
나머지는 기다리는 시간이 지나면 `elsewhere` 로 끝난다. 보내는 쪽이 키를 정했거나(`submitKey`) Enter 가 보내는 키이면 전처럼 쓴다.

**떼어 낸 탭의 알림과 예약.** Enter 가 무엇이든 떼어 낸 탭에는 입력하지 않는다. 에이전트 알림과 예산 알림은 전달되지 않는다. 쌓아
두지도 않고, 탭을 되돌린 뒤에 입력하지도 않는다(`agentNotes.ts`). 자식의 상태는 `agent status` 와 `agent wait` 로 볼 수 있다. 한 번만
실행하는 예약은 `waiting` 으로 저장만 하고, 탭이 돌아와 어떤 에이전트가 도는지 알게 된 뒤 타이머가 입력한다. 반복 예약은 알림과 함께
거부하고 켜진 채로 다음 시각을 기다린다. "지금 실행" 은 바로 `elsewhere` 로 거부하고 실행한 것으로 적지 않는다(`jobRunner.ts`).
저장된 출력을 재생할 때 나온 상태 보고는 아무것도 입력하게 하지 않는다.

**부모가 도는지 모를 때의 알림.** 에이전트 알림은 이 창이 직접 아는 상태(`agentPresenceHere`)가 `running` 일 때만 입력한다. 탭을 되돌린
뒤 저장된 출력을 다시 그리는 동안이나 오래된 보고를 버린 뒤처럼 `unknown` 이면 버리지 않고 기다리며, 5초마다 다시 본다. 에이전트가 끝난
것을 알면(`shell`, `left`) 버린다. 기다리는 것은 이미 줄에 선 알림뿐이다: 부모의 상태 보고가 아직 하나도 없을 때 새로 온 알림은
줄에 서기 전에 버려진다(`App.tsx` `parentAcceptsNotes`, 알려진 한계).

**거부된 글이 입력창에 있는지.** 거부 결과의 `written: true` 는 이유가 무엇이든 "글은 썼고 Enter 는 누르지 않았다" 는 뜻이다. 그 글을
다시 보내거나 대기열에 되돌리지 않는다. `written` 이 없으면 아무것도 쓰지 않은 것이다.


별도 창에서 친 글도 메인 창의 자동 입력을 멈춘다(아래 "표시는 창끼리 맞춘다"). 기다리는 건수와 막대는 메인
창의 "별도 창으로 떼어 냄" 안내 아래에 나온다. 별도 창에서는 글을 보내거나 지우면 된다. 손님의 요청은 떼어 낸 동안 거부된다.
남은 빈틈은 이렇다.

- 메인 창은 별도 창에서 사람이 **지금 치는 중인지** 모른다. 그래서 3초 조용함을 기다리지 않고, 별도 창에서 Enter, Esc,
  화살표를 누르는 순간 기다리던 자동 입력이 바로 나갈 수 있다. 그 순간 이어서 친 글과 섞일 수 있다.
- 메인 창이 자동 입력을 쓰는 1~2초 동안 별도 창의 키는 보류되지 않는다.
- 소식은 `storage` 이벤트로 오므로, 첫 글자를 친 바로 그 순간에 나가던 자동 입력은 막지 못한다.

- 에이전트가 상태를 알리지 않는 동안에는 승인 창이 열려 있을 수 있어 "지우기" 도 아무 키도 누르지 않는다.
- 앱이 누를 수 있는 보내는 키가 없으면 손님의 요청은 `no-writer` 로 거부하고, 막대가 `keybindings.json` 을 고치라고
  알린다.

**Ctrl+U 는 화면 한 줄만 지운다.** Claude Code 2.1.358 에서 잰 것이다(2026-12-26). 한 번 누르면 커서 앞의 글이
그 화면 줄에서만 지워지고, 빈 줄에서는 앞의 줄바꿈이 지워진다. 639자(화면 6줄)는 6번, 세 줄짜리 글은 5번, 한 줄은
1번, `[Pasted text #n]` 으로 접힌 4,000자는 1번 눌러야 비었다. 빈 입력창에서 더 눌러도 아무 일이 없었다. Ctrl+C 는
한 번에 세 줄짜리 글을 비웠다(한 번만 확인). Codex 등 다른 에이전트에서는 확인하지 못했다. 그래서 `inputBox.ts` 가
입력창에 들어간 글의 크기(글자 수와 줄바꿈 수, 글 자체는 아님)를 세고 이렇게 쓴다.

- "지우기" 는 화면 줄 수의 최댓값(한 줄에 터미널 너비의 절반이 안 되게 들어간다고 본다)에 8번을 더해 20 ms 간격으로
  누른다. 한 번 클릭에 최대 240번(약 5초)이다. 그
  동안 사람이 친 키는 보류한다. 도중에 승인 창이 열리거나 자동 입력이 멈추면 그만둔다. 글의 크기나 터미널 너비를
  모르면 240번을 누른다. 모자라면 다시 클릭한다.
- 표시는 언제나 남는다. Ctrl+U 는 커서 뒤의 글을 지우지 못하고, 앱은 입력창을 읽지 않기 때문이다. 주인이 입력창을 보고
  "입력창이 비어 있음" 을 누른다.

**표시는 앱을 다시 켜도 남는다.** 글을 쓰기 전에 localStorage(`octo-guest-text-left:<터미널 id>`)에 이름, 이름을
직접 정했는지, 시각을 적는다. 글은 적지 않는다. 글이 보내지면 지우고, 터미널이 다시 붙을 때 읽는다. 요청이 켜져
있던 터미널(`octo-guests-may-type`)은 적힌 것이 없어도, 입력창이 비어 있었다는 기록(`octo-input-box-empty`)이 없으면 표시가 있는 것으로 시작한다. 그때는 다시
켜기 전의 글을 앱이 모르므로, 주인이 "입력창이 비어 있음" 을 누를 때까지 그 탭의 자동 입력과 버튼 입력이 기다리다
거부된다. 같은 id 로 새 셸을 만들면(`create_shell` 성공) 표시를 지우고, 되살아난 터미널에
다시 붙을 때는 그대로 둔다. 앱이 주인 대신 쓴 글이 Enter 없이 남은 것도 같은 방법으로 적어(`octo-input-box-app-text:<터미널 id>`, 글은 적지
않음) 다시 켠 뒤에도 요청 창의 [보내기] 가 꺼져 있다. 그때는 앱이 그 글을 모르므로 Claude 탭에서는 버튼으로만 풀린다.

**표시는 창끼리 맞춘다.** 탭을 별도 창으로 떼어 내고 그 창에서 입력창을 비우면 `storage` 이벤트로 다른 창의 표시도
끝나고, 다른 창이 남긴 표시는 이 창에도 생긴다. 주인의 글은 `octo-input-box-empty:<터미널 id>`(비어 있음)와
`octo-input-box-text:<터미널 id>`(아는 글이 있음, `1` 만 적고 글은 적지 않음)로 맞춘다. 소식의 내용이 아니라 지금 저장된
값으로 정한다. 다른 창의 글은 있다는 것만 알고 내용은 모르므로, 그 글을 이 창에서 보내면 표시가 스스로 끝나지 않는다. 터미널이
다시 붙을 때도 이 값을 읽는다. 그래서 앱을 다시 켠 뒤에도 쓰다 만 글이 `own` 을 멈춘다.

**보류한 Enter 는 남은 글을 보내지 않는다.** 자동 쓰기가 글만 넣고 Enter 를 누르지 못한 채 끝나면, 그동안 보류한
사람 키는 글을 보내는 첫 키(Enter, 줄바꿈, 그 터미널의 전송 키) 앞까지만 쓰고 나머지는 버린다. 주인이 그 글을 보지
못하고 누른 키이기 때문이다. 붙여넣기 안의 줄바꿈은 해당하지 않는다. 앞에 Ctrl+U 나 Ctrl+C 가 있어도 글이 지워졌다는
증명이 아니므로 같다. 손님의 글만이 아니라 모든 자동 입력과, 밀린 Enter(pending unsent)가 취소된 경우에도 같다.
주인에게 따로 알리지 않으므로 Enter 를 다시 눌러야 한다.

한계: 에이전트가 자기 프로세스 그룹 안에서 연 편집기는 에이전트와 구별하지 못한다. 에이전트가 이미 받은
요청은 되돌리지 못한다.

## 검증

- `src/terminal/inputGate.test.ts` (가짜 타이머, 가짜 writer):
  - 사람이 1 초 전에 쳤으면 쓰지 않고 기다렸다가 3 초가 지나면 쓴다.
  - 계속 치면 `maxWaitMs` 뒤 `typing` 으로 끝나고 아무것도 쓰지 않는다.
  - blocked 면 `blocked`, `force` 면 쓴다.
  - bracketed 모드에서 `\x1b[200~…\x1b[201~` 로 감싸고 본문 안 `\x1b[201~` 를 제거한다.
  - `submit` 이면 본문과 `\r` 이 두 번의 쓰기로 나뉘고 간격이 200 ms 이상이다.
  - 같은 터미널에 두 요청을 동시에 넣으면 바이트가 섞이지 않고 순서대로 쓴다.
  - 쓰는 동안 들어온 사람 키는 끝난 뒤 순서대로 나가고, `\x03` 은 즉시 나간다.
- `npm run test:run`, `npm run build`, `npm run lint`.
- 실기: Claude 탭에 프롬프트를 치는 도중 `bbarit-ctl` 로 `terminal.write` 를 보내 3 초 뒤에
  들어오는지. 권한 프롬프트가 떠 있을 때 보내면 거부되는지. Telegram 으로 여러 줄을 보냈을
  때 한 번에 붙여넣기 되는지.

## 이후 과제

- 브리지 Rust 경로 게이트(`origin` 필드).
- ~~버튼 클릭 경로를 `force: true` 로 통일.~~ 완료: `source: 'button'` + `src/terminal/buttonInput.ts`
  ([TERMINAL_SCOPE_SWEEP.md](TERMINAL_SCOPE_SWEEP.md) "버튼 클릭 경로" 구현 메모). XTerminal 내부의 스킬 가로채기·
  `/clear` 단축·시작 명령은 아직 직접 쓴다.
- OSC 133 수신 후 "셸 프롬프트에 있을 때만 제출" 같은 더 정확한 상태 기반 제출.

## 구현 메모

- 모델 한도 전환(docs/MODEL_LIMIT_FALLBACK.md)만 `closeLimitDialog: true` 로 blocked 거부의 좁은 예외를
  쓴다: `submit: false` 인 Esc 한 글자만 blocked 탭에 쓴다(Claude Code 의 `/rate-limit-options` 창 닫기).
  다른 글자에 이 옵션을 붙여도 그대로 'blocked' 로 거부한다. 출처는 `model-fallback`.

구현: `src/terminal/inputGate.ts`, `src/terminal/pasteChunks.ts`(사람 붙여넣기에서 추출, 동작 동일),
테스트 `inputGate.test.ts`, `pasteChunks.test.ts`.

연결 방식:

- writer 해석 순서: XTerminal 이 모듈 로드 시 `setInputGateHost` 로 등록한 호스트(XTerminal 의
  `terminalStates` 의 `writeToPty`) → App 이 `setInputGateFallbackWriter` 로 등록한
  `terminalWritersRef` → 호출자가 넘긴 `fallbackWrite`. 실제 살아 있는 상태 맵은
  `src/terminal/terminalStates.ts` 가 아니라 XTerminal 안의 맵이다(앞 파일은 타입만 쓰인다).
- blocked 상태: XTerminal 이 내보내는 `getTerminalAgentState(terminalId)` (7501 저장소를
  `rollupAgentState` 로 계산, 보고가 없으면 undefined). 상태를 따로 복제하지 않는다.
- 사람 입력: `sendToPty` 의 마지막 PTY 쓰기와 IME 입력 막대·붙여넣기 이벤트·컨텍스트 메뉴
  경로가 모두 `writeHumanInput()` 를 거친다. 마우스(SGR/X10)·포커스 보고·터미널 질의 응답
  (CPR, DA, DECRPM, OSC/DCS)은 "치는 중" 으로 기록하지도 보류하지도 않는다. 그래서
  `\x1b[1;2R` 같은 Shift/Ctrl+F3 키도 CPR 과 바이트가 같아 비입력으로 취급된다(알려진 한계).
  XTerminal 의 마우스·휠 브리지는 `invoke('write_to_pty')` 를 직접 불러 보류를 거치지 않는다.
- 보류 시간: 자동 쓰기의 본문~Enter 동안이다. Enter 지연이 `terminalSubmitDelayMs` 라 약
  8.8K 자 텍스트부터 상한 5 초까지 늘어난다(설계의 "1–2 초" 보다 길 수 있다).
- Ctrl-C: 자동 쓰기 중 사람이 누르면 바로 보내고, 보류한 키를 버리고, 남은 자동 Enter 를
  취소한다(결과 `cancelled`).

설계와 다른 점:

- `AutoInputOptions.fallbackWrite` 추가. ctl 의 팝아웃 터미널, 허브·에디터·칸반·devreview 의
  기존 `invoke('write_to_pty')` 직접 쓰기를 마운트되지 않은 터미널용 마지막 수단으로 남긴다.
  이 경우 blocked/bracketed 정보는 없다.
- 공백 없는 슬래시/달러 명령 하나(`/^[\/$][\w:.-]+$/`, 예 `/review`, `$skill`)도 bracketed paste
  없이 키로 보낸다(`isCommandToken`). Claude/Codex 슬래시 자동완성이 키 입력을 봐야 한다.
- 키 입력 판정: 제어 문자·이스케이프 시퀀스로만 된 텍스트나 한 글자(`\x03`, `\x1b`, `\r`, `y`
  등)는 bracketed paste 로 감싸지 않고 그대로 보낸다. 감싸면 키가 아니라 글자로 붙여넣어진다.
  `submit: false`(ctl `write-raw`) 도 바이트 그대로 보낸다 — 안에 든 `\r` 은 예전처럼 제출된다.
- bracketed 모드에서는 본문 줄바꿈을 사람 붙여넣기와 같이 `\r` 로 바꾼다.
- blocked 는 대기 전과 조용해진 뒤 두 번 검사한다. 쓰기 직전과 Enter 직전에 writer 를 다시
  찾고, 없으면 `disposed`.
- **Enter 누르기 직전마다 blocked 를 다시 본다(2026-12-16, 에이전트 예산 리뷰).** 붙여넣기와 Enter
  사이는 1.2 초 이상(`terminalSubmitDelayMs`)이라 그 사이 열린 권한 창이 Enter 를 답으로 받을 수
  있었다. `force` 가 아니면(한도 창 Esc 예외 포함, `mayWriteWhileBlocked`) 누를 때마다(두 번 누르는
  경우 둘 다) 검사하고, blocked 면 누르지 않고 `{ ok: false, reason: 'blocked', unsent: true }` 를
  돌려준다(본문이 비었으면 `unsent` 없이). 붙여넣은 글은 입력창에 보내지 않은 채 남는다. 지우는 키를
  치지 않는다: 창이 열린 동안 어떤 키든 창으로 간다. 사람의 "치는 중" 은 다시 보지 않는다: 본문~Enter
  사이 사람 키는 보류됐다가 끝난 뒤 나가므로 Enter 를 가로채지 않는다. `force`(사용자가 누른 버튼)는
  예전 그대로 누른다.
  - `unsent` 를 받은 쪽은 같은 글을 다시 보내지 않는다(두 번 붙는다). 릴레이 노트(`flushNotes`):
    그 노트는 대기열에서 빼고 나머지만 blocked 해제 뒤 보낸다. 에이전트 예산: 다시 치지 않고 리드에게만
    알린다(게이트가 나중에 Enter 를 누른다고 적는다). ctl `terminal.write` / `agent.send`: 오류 문구에
    "Enter 를 아직 누르지 않았고 입력창에서 기다리다 창에 답하면 제출된다, 다시 보내지 말 것" 을 더한다.
- **입력창에 남은 글(pending unsent)을 게이트가 끝까지 맡는다(2026-12-20, #102 리뷰 후속).** 위처럼
  Enter 직전에 막히면 게이트는 터미널마다 하나의 기록 `{text, at, source, 남은 Enter 횟수}` 를 남기고
  결과에 `pending: Promise<UnsentOutcome>` 을 붙인다(`{ outcome: 'sent' }`, `{ outcome: 'merged' }`
  또는 `{ outcome: 'dropped', why: 'human' | 'gone' | 'unknown' | 'disposed' | 'cancelled' }`).
  - 재생 중(`isReplaying`, 저장된 PTY 출력 재생)에는 아무것도 하지 않는다.
  - Enter 직전 확인(셸에 Enter 를 넣지 않는다): 상태가 없으면(`getAgentState` undefined: 10 분 stale
    정리, 팝아웃 분리, 호스트 없음) `unknown` — 확인할 수 없음이지 "에이전트 종료" 가 아니다. 상태는
    있는데 `isAgentRunning`(`agentProgramRunning`)이 false 면 `gone`: Claude Code 는 끝날 때
    `state=clear` 를 보내 레코드가 비고 rollup 은 idle 로 읽힌다. App 이 `setInputGateTailReader` 로 등록한
    마지막 12 줄이 `looksLikePlainShellPrompt`(sendToChild 와 같은 검사)면 `gone`. 읽기는 비동기라 읽은
    뒤 blocked·재생·사람 입력을 다시 본다.
  - 제출: 게이트는 7501 상태를 밀어 받지 않고 호스트의 `getAgentState` 를 `POLL_MS` 로 읽는다. 탭이
    `blocked` 를 벗어난 지 `UNSENT_SETTLE_MS`(500 ms) 이상, 다른 자동 쓰기가 없고, 사람이 그 요청의
    `quietMs`(기본 3 초) 동안 조용하면 남은 Enter 만 누른다(두 번 누르는 제출키는 못 누른 횟수만). 글은
    다시 붙여넣지 않는다. 누르는 동안 다시 blocked 가 되면 멈추고 다음 해제를 기다린다. Enter 는
    원래 요청의 쓰기 함수 해석(`fallbackWrite` 포함)을 그대로 쓴다.
  - 버림(Enter 없이, 글은 입력창에 그대로): 승인 창이 없을 때(`blocked` 아님) 사람이 그 탭에 친 키
    (`writeHumanInput`, 마우스·질의 응답 제외)는 `human` — 사람이 입력창을 넘겨받았다. **승인 창이 열린
    동안 친 키는 창의 답이라 버리지 않는다**(키보드로 승인하는 일반 경우). 위 Enter 직전 확인의
    `gone`/`unknown`, `disposeInputGate` 는 `disposed`, `dropQueuedAutoInput`(agent stop)과
    `cancelPendingUnsent(terminalId, source?)`(그 출처가 넣은 기록만)는 `cancelled`.
  - 뒤따르는 요청: forced 가 아닌 새 요청은 기록이 끝날 때까지 기다린다(그 글 뒤에 이어 붙지 않게).
    그 사이 탭이 blocked 면 예전처럼 바로 `blocked`(붙여넣지 않음), `maxWaitMs` 를 넘겨도 `blocked`.
    forced 요청은 기다리지 않는다: 창이 열려 있으면 창의 답이라 기록을 두고, 없으면 기록을 넘겨받아
    그대로 쓴다. 그 요청이 끝나 Enter 를 눌렀으면(`submit` 이거나 바이트에 CR) 남은 글은 그 입력 뒤에
    이어 붙은 채 함께 제출된 것이라 `merged`(보내진 것으로 다루고 다시 보내지 않는다), 아니면 `human`.
  - 호출부: Telegram/Discord/Slack 과 스케줄러는 `autoInputResultMessage(res)` 로 "글은 넣었고 승인 창에
    답하면 Enter 를 누른다" 를 먼저 알리고, `followUnsent(res, …)` 로 받은 결과를 `unsentOutcomeMessage`
    로 이어서 알린다(스케줄러는 `dropped` 일 때만 실패 알림). devreview 릴레이는 멈추지 않고 결과를
    기다린다: `sent` 면 끝(Kimi 추가 CR 포함, 하네스가 멈췄으면 추가 CR 생략), `merged` 면 끝, `dropped` 면
    `onGiveUp(…, 'unsent, <why>')` 로 사람에게 넘긴다. 기다리는 동안 하네스가 멈추면(멈추는 곳이 많아
    1 초마다 `isStopped` 확인) `cancelPendingUnsent(id, 'devreview')` 로 게이트의 Enter 를 취소하고 조용히
    끝난다. 다시 붙여넣는 재시도는 어디에도 없다.
  - 보기용: `pendingUnsentText(terminalId)`. 다시 보내는 데 쓰지 않는다.
- `stillWanted?: () => boolean`: 조용해진 뒤 본문을 쓰기 직전에 한 번 묻는다. false 면 쓰지 않고
  `cancelled`. 에이전트 예산이 새 할당이 온 뒤 대기열에 남은 옛 노트를 버리는 데 쓴다. forced 요청이 눌러야 할
  Enter 의 기록을 넘겨받을 때는 그 전에도 묻고, false 면 기록을 그대로 둔다. 넘겨받은 뒤 조용해지기를 기다리다
  false 가 되면 기록을 돌려준다(그 사이 사람이 친 키가 있으면 `human`).
- `AutoInputOptions.submitDelayMs` 추가. 기본은 설계대로 `max(200, terminalSubmitDelayMs(text))`
  (에이전트 TUI). ctl `terminal.write`, 스케줄러, Telegram/Discord/Slack 은 대상이 일반 셸
  (`!isInteractiveAgentTerminal(cliType)`)이면 200 ms 를 넘긴다.
- **Discord·Slack 의 "선행 `\x03`/`\x1b`" 는 코드에 없었다.** 있던 것은 사용자가 `ctrl+c`/`esc`/
  `enter` 를 명시적으로 보낸 키 명령이다. 지우지 않고 Telegram 의 같은 버튼과 함께 게이트로
  보낸다(`submit: false, force: true`; 원격 승인용 Enter 가 blocked 에 막히면 안 되므로).
  일반 명령은 `submit: true, force: false` 이고 예전 35 ms 뒤 `\r` 타이머는 지웠다.
- Telegram 은 줄마다 80 ms 간격 루프를 지우고 전체 텍스트를 한 번의 붙여넣기로 보낸다.
  거부되면 같은 채팅/채널로 `autoInputRefusalMessage()` 문구를 회신한다.
- devreview: 거부되면 하네스별·터미널별 순서 큐에서 6 초(릴레이 틱) 뒤 다시 시도한다. 대상이
  `blocked` 면 하네스가 멈출 때까지(`stop()` 포함) 횟수 제한 없이 기다리고, `typing`/`no-writer`
  는 20 회에서 포기하며 `emit` + `escalateToHuman` 으로 사람에게 넘긴다(조용히 버리지 않는다).
  첫 시도는 하네스가 멈춘 직후에도 한 번은 나간다(병합 완료 안내). 이 큐 때문에 리뷰 요청이 앞
  메시지의 Enter 뒤로 밀려 기존 테스트 4 개에 3 초 대기를 더했다. 추가 CR(1.5/3.5/6 초)은
  Kimi 에게만 보내고, 릴레이 Enter 뒤에 사람이 입력했으면 건너뛴다.
- 스케줄러(`src/scheduler/jobRunner.ts`)의 "실행" 알림과 마지막 실행 시각은 명령이 실제로 입력된 뒤에만 나온다. 거부되면 실패
  알림만 나온다. 예약의 규칙:
  - 자기 탭이 정해진 예약은 그 탭에만 입력한다. 탭이 닫혔거나 아직 시작되지 않았으면 활성 탭으로 가지 않고 거부한다.
  - 기다리는 동안 예약을 끄거나 지우면 알림 없이 입력하지 않는다. 명령을 고치면 예전 명령은 입력하지 않고, 새 명령은 예약 시각에
    (한 번만 실행하는 예약의 시각이 이미 지났으면 다음 타이머에) 입력한다.
  - 기다리는 동안 에이전트가 끝나면 거부한다. 에이전트를 기다리던 예약의 "지금 실행" 은 에이전트가 끝난 것이 확실할 때만
    (`agentQuitToShell`) 거부한다. 상태를 알리지 않는 에이전트는 프롬프트 표시만으로 끝났다고 보지 않는다.
  - 기다리는 동안 탭이 닫히면 입력하지 않고 "터미널이 닫혀 보내지 않았습니다" 라고 알린다. 시각이 된 한 번만 실행하는 예약은 끄고,
    반복 예약은 켜 둔다. 둘 다 실행한 것으로 적지 않는다.
  - 한 번만 실행하는 예약을 시각 전에 "지금 실행" 했는데 기다리는 사이 시각이 되면 그 클릭이 그 예약의 실행이다. 한 번만 입력한다.
- 에디터 프롬프트는 예전에 `\r` 두 번(500 ms, 800 ms)을 보냈다. 이제 한 번이다.
- ctl 응답은 게이트 결과를 기다린다. 앞 요청 대기 + 최대 20 초 + 제출 지연이 브리지 UI 커맨드
  타임아웃(30 초, `agent_gateway.rs`)을 넘을 수 있다. `bbarit-ctl term write` 의 응답 타임아웃은
  그보다 긴 40 초가 기본이다(`--timeout` 으로 바꿀 수 있다). 브리지가 30 초에 먼저 끊으면 ctl 은
  타임아웃 오류를 받지만 쓰기는 앱에서 계속 진행된다. `--force` 는 `force: true` 로 넘어간다.
- 칸반 → 콘솔: 예전 `prompt + '\n'` 은 Claude 에서 줄바꿈만 넣고 제출하지 않았다. 이제 게이트가
  Enter 를 따로 보내 자동 제출된다.

이번에 바꾸지 않은 쓰기(다음 단계에서 `force: true` 로 옮길 후보. App·페이지·컴포넌트의 버튼 경로는
이후 `queueButtonInput` 으로 옮겼다):

- XTerminal: 스킬 가로채기의 `\x15`, `/clear` 단축(`\x15/clear\r`), 입력 지우기(`\x05\x15`),
  시작 명령·재시도·tmux 자동 시작, SSH 수정 재주입, DSR/7501 응답.
- App: 스킬 실행, 저장된 명령/프롬프트 라이브러리, PM2 뷰어, 페르소나 브리프, 어시스트 바,
  Scrum/Harness 페이지, 노트 모달 등 버튼 클릭 경로(`terminalWritersRef.current[...]` 직접 호출).

알려진 제한: 브리지 HTTP `write_to_pty`(`src-tauri/src/browser_bridge.rs`)는 Rust 에서 PTY 로
바로 써서 게이트를 거치지 않는다. Rust 코드는 바꾸지 않았다(4 절).
