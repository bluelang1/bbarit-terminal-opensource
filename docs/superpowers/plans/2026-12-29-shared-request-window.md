# Shared Request Window Implementation Plan

> **For agentic workers:** one task per implementer, in order; each task ends with its own tests, a
> full run, and a commit. A reviewer reads each task before the next starts. Steps use checkbox
> (`- [ ]`) syntax for tracking.

**Goal:** Make the existing per-tab guest request queue visible and controllable (list, cancel, send
now, host items), and let agent tabs that report no status be shared with manual sending.

**Architecture:** Extend `src/share/host/collabQueue.ts` (one FIFO line per terminal, already sends
through `queueAutoInput`); never add a second queue. The host UI subscribes to the queue through
`collabQueueHost.ts`; guests get the line through the existing `history` push plus two new client
messages checked in Rust (`src-tauri/src/share/talk.rs`).

**Tech Stack:** React + TypeScript (vitest), Tauri 2 / Rust (`cargo test --manifest-path
src-tauri/Cargo.toml --locked`, `CARGO_TARGET_DIR=/Users/heesungshim/RustroverProjects/bbarit-terminal-opensource/src-tauri/target`).

**Spec:** `docs/superpowers/specs/2026-12-29-shared-request-window-design.md` (Korean; read it first).
Code map with file:line: `/Users/heesungshim/RustroverProjects/bbarit-terminal-opensource/.claude/handoff/request-queue-recon.md`.

## Global Constraints

- Terminal writes only through `queueAutoInput`; "send now" must NOT use `queueButtonInput` (it skips
  the dialog and mark checks). Guests never get a keystroke channel.
- A refused or cancelled text is never typed later; no text is typed twice.
- Nothing is typed, and no Enter pressed, while a permission/question dialog is known to be open or
  during replay (`replayingOutput`).
- Guest-side permissions are enforced in Rust by connection -> participant, never by hiding buttons.
- Protocol stays v2. New server->guest message types are additive; new guest->server messages are
  sent only when `hello` carries the support flag (Rust `ClientMsg` is `deny_unknown_fields`).
- No new guessing rules for what the host typed in the terminal beyond the spec's section
  "주인이 터미널에 직접 칠 때".
- Texts: share UI strings live in `src/i18n/share.ts` (ko/en). Every user-visible task adds a Korean
  line to `CHANGELOG.md` `## [Unreleased]` and the same line in English to `CHANGELOG.en.md`
  (per-kind counts must stay equal).
- Fixtures: no hex-looking strings; placeholders like `tok-of-t1`, password `test`.
- Do not run the app in implementation tasks. Checks: `npm run test:run`, `npx tsc -b`,
  `npx eslint src`, `npm run check:bundled-scripts`; Rust tasks add the cargo test above.

## Review Focus

- Cancel racing the gate: cancel arrives after the first byte is written (text in the box, Enter
  owed behind a dialog) -> owed Enter is cancelled, item ends `refused/cancelled`, leftover bar
  shows; cancel after Enter -> answer "too late", nothing changes.
- Send-now on an item that is no longer the head, or pressed twice quickly -> one send at most.
- Host presses Send while a guest's leftover text is in the box -> button disabled, nothing typed.
- Share paused / requests switched off / guest muted or kicked while items wait -> items end, are
  never typed after the share resumes.
- A tab with no status reports whose agent quits to a shell with prompt marks while items wait ->
  share pauses, items end; nothing is typed into the shell.

---

### Task 1: The host sees the line and can cancel an item

**Files:**
- Modify: `src/share/host/collabQueue.ts`, `src/share/host/collabQueueHost.ts`
- Create: `src/share/host/RequestWindow.tsx`, `src/share/host/RequestWindow.test.tsx`
- Modify: `src/share/host/CollabBar.tsx` (mount under the bar), `src/i18n/share.ts`, `src/App.css`
  (or the stylesheet CollabBar uses)
- Test: `src/share/host/collabQueue.test.ts`

**Interfaces (produces):**

```ts
// collabQueue.ts
export type WaitReason = 'working' | 'dialog' | 'box' | 'leftover' | 'typing' | 'noReaction' | 'noSubmitKey' | 'notRunning';
export interface QueueRow {
  id: string;                               // server request id
  author: { id: string; name: string; kind: 'host' | 'guest' };
  text: string;
  cameAt: number;
  state: 'waiting' | 'writing' | 'owed';    // writing: first byte went in; owed: text in the box, Enter owed
  why?: WaitReason;                         // head row only: why it has not gone yet
}
export interface CollabQueue {
  // existing members stay
  rows(terminalId: string): readonly QueueRow[];            // stable identity until the line changes
  subscribeRows(fn: () => void): () => void;
  cancel(terminalId: string, requestId: string): 'cancelled' | 'tooLate' | 'gone';
}
// collabQueueHost.ts
export function useRequestRows(terminalId: string): readonly QueueRow[];   // useSyncExternalStore
export function cancelRequest(terminalId: string, requestId: string): 'cancelled' | 'tooLate' | 'gone';
```

- `cancel`: `waiting` -> remove, history `refused` with reason `cancelled`, `share_request_done`
  refused. `owed` -> cancel the owed Enter (`deps.cancelUnsent`), same ending; the text stays as a
  leftover for the existing leftover bar. `writing` or already sent -> `tooLate`. Unknown id -> `gone`.
- `RequestWindow`: props `{ terminalId: string }`. Renders nothing when the share does not allow
  requests. Collapsible (collapsed shows the count; state per terminal in memory). Rows in order
  with position (`▶` for the head), author name, text (one line, ellipsis, full text in `title`),
  `[✕]` on rows where `state !== 'writing'`. Under the head row one line for `why` (i18n keys
  `share.queue.why.<reason>`); `box` and `leftover` reuse the existing buttons of
  `CollabHoldNotice` rather than duplicating them.

- [ ] Step 1: failing tests in `collabQueue.test.ts`: rows reflect order and head `why` for each
  reason; `cancel` of a waiting row ends it `refused/cancelled` and it is never typed when the line
  moves on; `cancel` of an owed row calls `cancelUnsent` once and never presses Enter; `cancel`
  after writing answers `tooLate`; `subscribeRows` fires on add / end / reason change only.
- [ ] Step 2: run `npx vitest run src/share/host/collabQueue.test.ts`, expect the new tests to fail.
- [ ] Step 3: implement in `collabQueue.ts` / `collabQueueHost.ts`.
- [ ] Step 4: failing component tests in `RequestWindow.test.tsx` (rows, collapse, cancel click
  calls `cancelRequest`, no `[✕]` on a writing row, hidden when requests are off), then implement
  and mount in `CollabBar.tsx`.
- [ ] Step 5: full checks (see Global Constraints), CHANGELOG ko/en line, commit.

### Task 2: Waiting instead of refusing

**Files:** `src/share/host/collabQueue.ts` (+ test), `src-tauri/src/share/talk.rs` (+ tests),
`docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md` (one pointer line to the new spec).

- Dialog open (`blocked`): the head waits with `why: 'dialog'` instead of ending `refused`.
- Host typing / box mark / leftover: no `TYPING_LIMIT_MS` refusal; the head waits.
- Remove `AGE_LIMIT_MS` refusal and the `notHere` age refusal. New `export const MAX_LINE_AGE_MS =
  7_200_000`: an item older than that ends `refused` with the existing age reason. The Rust slot
  lifetime (talk.rs, currently 15 min) becomes 2 h; keep the 3 s answer patience.
- Per-guest 3 / per-tab 20 stay.

- [ ] Tests first for each bullet (old expectations that pinned the refusals are rewritten, listed
  in the commit message), implement, `cargo test` for talk.rs, full checks, CHANGELOG, commit.

### Task 3: Send now (host), and agent tabs without status reports

**Files:** `src/share/host/collabQueue.ts`, `collabQueueHost.ts`, `RequestWindow.tsx`,
`src/share/host/shareStore.ts` (`agentProblem`), `src/share/host/tabLifecycle.ts`,
`src/share/host/CollabBar.tsx`, `src/terminal/inputBox.ts` (mark ending in non-reporting tabs),
`src-tauri/src/share/host_talk.rs` (allow_requests_of / gate for non-reporting agent tabs), tests.

**Interfaces (produces):**

```ts
// collabQueue.ts
sendNow(terminalId: string, requestId: string, by: 'host' | 'author'): 'sending' | 'notHead' | 'notNow' | 'gone';
manualOnly(terminalId: string): boolean;   // agent tab kind that sends no status reports
// collabQueueHost.ts
export function sendRequestNow(terminalId: string, requestId: string): ReturnType<CollabQueue['sendNow']>;
```

- `sendNow` runs the normal attempt with "no waiting for ready": it still refuses (`notNow`) while a
  dialog is known open, during replay, while the agent is `working` in a reporting tab, when the
  submit key is unknown, and while a guest leftover is in the box. `by: 'host'` clears the host's
  own "box may hold text" mark for this one send (never remembered); `by: 'author'` requires the
  mark to be absent and `!manualOnly`.
- Non-reporting agent tabs (cliType is an agent kind other than `claude`, see
  `src/terminal/agentReadiness.ts` `AgentCliKind`; never `shell`): sharing is allowed without a
  `running` report; presence `shell` (prompt marks seen) still pauses the share as today. No
  automatic sending; the head waits with `why: 'notRunning'` replaced by a new reason `manual`
  (add to `WaitReason`). `CollabBar` always shows `share.manualTab.notice`
  ("이 탭은 앱이 상태를 알 수 없습니다. 화면이 그대로 보이고, 요청은 직접 보내야 합니다." /
  "The app cannot see this tab's state. Its screen is shown as it is, and requests must be sent by hand.").
- The gate's `not-claude` refusal for `origin: 'foreign'` (inputGate.ts `isForeignRefused`) gets one
  exception: a send that the host started by hand (`sendNow` with `by: 'host'`) in a `manualOnly`
  tab. Pass it as an explicit option (`hostSent: true`), not by dropping `origin`.
- Mark ending in `manualOnly` tabs: the host's own Enter (typed text was shown on screen, existing
  echo check) ends the mark; `[The input box is empty]`; the host's Send. The Claude-tab rules
  are untouched.

- [ ] Tests first per bullet (incl. the five Review Focus lines that land here), implement, cargo
  tests, full checks, CHANGELOG, commit.

### Task 4: Guests see the line, cancel their own item, send at their turn

**Files:** `src/share/protocol.ts`, `src/share/protocolFixture.json`, `src-tauri/src/share/mod.rs`
(ServerMsg / ClientMsg), `server.rs`, `talk.rs`, `commands.rs`, `src/share/guest/RequestBox.tsx`,
`src/share/guest/requests.ts`, `src/share/guest/wsTransport.ts`, `collabQueueHost.ts`, tests.

- `hello` gains `queue: true` (support flag). ServerMsg `queue{ ids: string[] }` (order of waiting
  server ids, pushed on change). ClientMsg `cancel{ ref: string }` and `send{ ref: string }`, sent
  only when `hello.queue`. Rust checks the connection's participant is the author; emits
  `ShareEvent` to the host window; the host answers through the existing `result` message with
  reasons `tooLate` / `notHead` / `notNow`.
- Guest UI: the whole line in order (same visibility as history), `[✕]` on own waiting rows,
  `[Send]` on the own head row when the tab is not `manualOnly` and the host reports it sendable.

- [ ] Tests first (Rust: author check, non-author refused, unknown ref; TS: parser, fixture, UI),
  implement, `npm run build:share` must succeed, full checks, CHANGELOG, commit.

### Task 5: The host's own requests in the line

**Files:** `collabQueue.ts` (Item no longer assumes a guest `CollabRequest`), `collabQueueHost.ts`,
`RequestWindow.tsx` (composer: textarea + [Add], Enter adds, Shift+Enter newline),
`src-tauri/src/share/commands.rs` (keep queued host rows for guests; a gate check without a
request id), `src/terminal/requestHistory.ts` (merge the queued host row with the `sent` row
recorded by `recordHostPrompt`), tests.

- Host items follow the same line rules as guest items, including waiting behind the host's own
  terminal draft mark. They skip the server's slot and rate limits but pass the "shell / program
  changed" check. They are typed without the guest wrapper line.

- [ ] Tests first, implement, cargo tests, full checks, CHANGELOG, commit.

### Task 6: Guide step and docs

**Files:** `src/guide/steps.ts` (+ ko/en `guide.step.*`, `data-guide` target on the request window),
`docs/AGENT_INPUT_GATE.md`, `CLAUDE.md` (two lines: request window rules, manual tabs), the spec's
"작성자가 정한 것" updated with what was built.

- [ ] Guide test updated, full checks, commit.

## After the tasks

Whole-branch review, then a live check with two real windows (host + guest) in a Claude tab and a
Codex tab; the dev window is never raised or pinned; back up `~/.config/octo/config.json`, diff
before restoring.
