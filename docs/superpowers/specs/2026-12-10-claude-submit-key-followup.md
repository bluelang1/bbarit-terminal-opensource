# Claude 탭 자동 입력이 제출되지 않는 버그 — 확인 결과와 남은 작업

- 상태: 확인 1차, 작업 보류 (다음 작업 때 이 문서부터 본다)
- 날짜: 2026-12-10
- 계기: Cosmea 세션(2026-12-07~10)에서 올라온 버그 리포트

## 결론

리포트의 주된 문제(Enter 를 줄바꿈으로 바꾼 사용자에게 자동 입력이 제출되지 않음)는
**main 에는 이미 고쳐져 있고, 설치된 앱에만 남아 있다.** 고친 변경(#76, 2026-11-16)이
마지막 릴리스 v1.1.71(2026-11-13)보다 뒤라서 아직 배포되지 않았다. `agent log` 가 거부되는
것도 같은 이유다. 그래서 대부분은 **다음 릴리스로 해결**되고, 새로 만들 것은 한 가지다.

## 리포트 항목별 확인 (origin/main 459b62e 기준)

| 리포트 항목 | main 상태 | 근거 |
|---|---|---|
| Claude 키 설정의 제출 키를 보낸다 | 있음. `keybindings.json` 의 Chat 설정을 읽어 Shift+Enter(`\x1b[13;2u`) 또는 Cmd+Enter(`\x1b[13;9u`)를 보낸다. 기본 설정이면 지금처럼 Enter | `src/terminal/claudeSubmitKey.ts`, `src-tauri/src/main.rs` `claude_chat_keybindings`, `src/App.tsx:6486` |
| 적용 범위(첫 프롬프트, `agent send`, `term write`, 자식→부모 보고) | 입력 게이트에서 한 번에 처리하므로 게이트를 타는 자동 입력 전부에 적용 | `src/terminal/inputGate.ts` `setInputGateSubmitKeyResolver`, `submitKeyFor` |
| 제출 키가 여러 개일 때 | 앱이 보낼 수 있는 키 중에서 고른다 | `CLAUDE_SUBMIT_BYTES` |
| 제출 키가 자동 완성 닫기 키이기도 한 경우 | `/명령`·`@파일` 로 끝나면 한 번 더 누른다 | `SubmitSpec.presses`, CHANGELOG `[Unreleased]` 수정 항목 |
| 단위 테스트 "제출 키가 Enter 가 아닌 경우" | 있음 | `claudeSubmitKey.test.ts`, `inputGate.test.ts` |
| 앱이 보낼 수 없는 키에만 제출이 묶인 경우 | `agent run`·`agent send` 가 경고를 보여 준다 | `scripts/bbarit-ctl.mjs:1157` |
| **제출했는데도 시작되지 않은 경우를 드러내기** | **없음.** 지금은 위 "보낼 수 없는 키" 경우에만 경고한다. 보낸 뒤에도 계속 idle 인지는 확인하지 않는다 | `bbarit-ctl.mjs`·`agentRelay.ts` 에 해당 검사 없음 |
| `agent log` 거부 | main 의 CLI 에는 있음(`run|send|wait|status|list|stop|log|board|task`) | `scripts/bbarit-ctl.mjs:1298` |
| `agent stop`·`board`·`task` 불일치 의심 | main 의 CLI 에 셋 다 있음. 문서와 CLI 는 main 에서 서로 맞는다 | 위와 같음, `docs/AGENT_RELAY.md` |

리포트가 나온 환경은 설치된 앱 1.1.71 이고, 그 뒤 main 에 19개 변경이 쌓여 있다. 리포트의
사용자 키 설정(Enter=줄바꿈, Shift+Enter·Cmd+Enter=제출, 자동 완성에서는 둘 다 닫기)은
main 의 코드가 다루는 경우에 그대로 해당한다.

아직 확인하지 못한 것:
- main 으로 빌드한 앱에서 이 키 설정으로 실제로 제출되는지. 코드와 단위 테스트만 봤고 앱으로
  돌려 보지는 않았다.
- `bbarit` 탭(내장 에이전트)은 Claude 키 설정을 쓰지 않으므로 대상이 아니라고 보지만 확인 필요.
- 게이트를 거치지 않고 PTY 에 직접 쓰는 경로가 남아 있는지(`term write-raw` 는 의도적으로 직접 쓴다).

## 남은 작업

1. **릴리스 전 실제 앱 확인** (새 코드 없음)
   - 개발용 앱에서, 이 키 설정이 있는 상태와 없는 상태(기본) 각각으로
     `agent run claude --bg "<프롬프트>"` → state 가 working 이 되는지, `agent send`, 자식 보고가
     부모에서 제출되는지를 실제 출력으로 남긴다.
   - 개발용 앱은 설치된 앱과 `~/.claude/keybindings.json` 을 같이 쓴다. 기본 상태 확인은
     `CLAUDE_CONFIG_DIR` 을 임시 폴더로 준 탭에서 한다(사용자 파일을 바꾸지 않는다).
2. **제출 뒤에도 시작되지 않은 경우를 결과에 드러내기** (새 코드, 작은 변경)
   - `agent run`·`agent send` 가 주입한 뒤 일정 시간 안에 탭이 working 으로 바뀌지 않으면
     결과에 경고를 싣는다. Claude 탭은 OSC 7501 상태로 판단한다. 상태를 보고하지 않는 CLI 는
     판단할 수 없으므로 경고하지 않는다.
   - 기다리는 시간과 `--json` 출력의 필드 이름은 구현 때 정한다. `ok` 를 실패로 바꾸지는 않는다
     (느리게 시작한 탭을 실패로 만들지 않기 위해).
3. **릴리스** — 위 1번이 통과하면 다음 버전에 포함된다. 릴리스 전에 의존성 검사 정리
   (`2026-11-26-dependency-audit-gate-design.md` 1단계)가 먼저 필요하다.

## 그때까지의 우회

설치된 앱 1.1.71 에서는 제출되지 않은 탭에
`term write-raw $'\x1b[13;2u' --id <terminalId>` 를 보내면 제출된다(리포트에서 두 탭으로 확인).

## 정할 것

- 리포트의 "키 설정 파일에서 읽을지, 빠릿 설정에 항목을 둘지"는 main 이 이미 파일에서 읽는
  쪽으로 구현했다. 다시 정할 필요 없음.
- 2번의 경고는 **넣는다** (2026-12-10 결정). `agent wait` 에도 같은 표시를 할지는 구현 때
  정한다.
