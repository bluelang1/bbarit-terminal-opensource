# Agent team: keep agents short (usage budget requirements)

Status: **proposal, not yet approved**. Written on 2026-12-07 from a usage measurement of
the maintainer's own sessions, revised the same day after a review against the code.
R1 and R2 (skill text) are in the bbarit-agents skill; R4 (`agent run --model/--effort`,
Claude only, with the skill's default model table) is built; R5 is built (data layer and
Team status display, sub-agent files not read yet); R3 is built (soft budget note); R6's first
version is built (skill procedure, the person opens the new lead tab); the `agent handoff`
command is not built. It builds on `2026-11-16-agent-team-board-v2-design.md` (the board
that exists today). The token fields and budgets of `2026-11-22-agent-mesh-design.md` are
already built in the separate board-server runner, which starts the CLI headless and reads
its usage report. A tab cannot use that code: these requirements apply the same rules to
local tabs with their own, simpler mechanism.

## Words used here

- **Request**: one call to the model. An agent makes one request per tool use, so a single
  prompt usually costs many requests. This is the unit that was measured.
- **Turn**: one prompt handed to an agent until it stops (the `turn="2"` of a `<bbarit …>`
  note). A child normally runs 1 to 3 turns. Budgets below are in requests, never in turns.

## Why

The maintainer's weekly usage limit fills by Thursday. Three weeks of session records
(2026-11-16 to 2026-12-07) were measured. Tokens are weighted roughly by price (input 1,
cache read 0.1, output 5), so the shares are estimates. The measurement script is not in
this repository, so the numbers below have not been reproduced by a second person.

- One long session that built this app used 51% of everything.
- Inside that session, implementation agents used 68%, the lead 20%, review agents 9%.
- 54 agents that ran 80 requests or more used 76% of all agent usage. The median agent ran
  36 requests; the longest ran 219.
- Long agents ended with 360k to 620k tokens of context. Every request reads the whole
  context again, so an agent that runs twice as long costs far more than twice as much.
- The lead reached 630k tokens of context and was compacted 17 times. 71% of its usage was
  reading its own context again.
- Review agents were cheap because they were short (27 requests on average).

So the cost is driven by **how long one agent lives**, not by how many agents there are.
A team feature saves usage only if it keeps every agent, the lead included, short.

One more observation from the same sessions: a written rule alone did not keep agents
short. Briefs that said "sized for about 40 requests, stop coding at 55" were still followed
by agents that ran into the 80-request cut-off again and again. That is why the budget
note (R3) comes before the other features.

## What the team feature does today

Checked in this worktree (`feat/board-runner-ui`, 797c296).

| Topic | Today |
|---|---|
| Child tab lifetime | Stays open after its task. `agent send` gives it more work. Closing is manual (`agent stop --close`), named only at the lead's wrap-up (`bbarit-agents/SKILL.md`). |
| Task size | No rule. The only limits are counts: 6 children, depth 2, 12 in total (`src/terminal/agentLimits.ts`). |
| Handoff | A child already ends with `agent task done --summary …` or `agent task submit --summary …`, and the board keeps it. The lead also gets a one-line `<bbarit …>` note with the last 3 screen lines (300 characters at most) and is pointed at `term read` for the rest. Nothing tells the lead to prefer the summary over the screen. |
| Lead lifetime | One lead session runs the whole team to the end. No step for moving to a new lead session. |
| Model per child | `agent run` takes a CLI type, `--worktree`, `--bg`, `--workdir`, `--name`, `--timeout`. No model or effort option. The launch adds `--model` only when the usage-limit fallback is active (`src/terminal/modelLimitFallback.ts`), so a child otherwise runs on whatever the CLI is configured to use, normally the same model as the lead. |
| Usage shown | Team status shows state, tasks and child counts. No requests, context size or tokens. The app only sees the tab's screen and its status signal; it has no usage numbers today. |

## Requirements

In the order they should be built. R1 and R2 are skill text only and can ship first.

### R1. One task per child, then close it (skill text)

- A child gets one task sized to finish in about 40 requests: one feature, or about 15
  files to read.
- When the task is done **and its summary and check result are on the board**, the lead
  closes the tab (`agent stop --close`). The next task goes to a new child.
- If the summary is empty or says nothing about checks, the lead asks once with
  `agent send` before closing: closing a tab throws its screen away, and after R2 the
  summary is all that is left.
- A child started with `--worktree` is closed only after its work is committed in that
  worktree. The worktree itself stays.
- `agent send` to a finished child is for a small fix to the work it just did, not for the
  next task.
- A task that will not fit is split before it is given out, not after the child runs long.

### R2. Hand off through the board, not through the screen (skill text)

- The child's summary is the handoff. When the result is long it goes to a file whose path
  is in the summary.
- The lead reads the task summary (`agent task show`). It does not `term read` a child's
  whole screen to learn the result; `term read` is for a child that is stuck.
- A new child that continues earlier work starts from the board entry and the files it
  names. It is not given the earlier conversation.

### R3. A soft budget that asks the agent to wrap up

- Each task has a request budget (default 40) and a context budget (default 200k tokens).
- When an agent passes either, the relay types one note into its tab through the input
  gate: write your progress to the task summary and stop. The lead gets a note that the
  task needs a new child.
- The budget does not kill the agent. It is a prompt, so half-written work is not lost.
- Counting needs a source of requests and context size, which the app does not have today:
  see R5 for where they come from. For CLIs without that source the budget falls back to
  wall-clock time since the prompt was typed (default 20 minutes), which the app can
  already measure.

**As built (2026-12-16).** `src/terminal/agentBudget.ts` (pure decision + watcher), wired in
`src/App.tsx`; details and the exact note texts in `docs/AGENT_RELAY.md` section 5-1.

- Settings → Agent → Agent team: `agents.budget` { `requests` 40, `contextTokens` 200000,
  `minutes` 20 }, 0 = off, clamped (5..1000, 100000..2000000, 1..600). A protected config path:
  agents can neither read nor change it.
- Requests count from a baseline: 0 for the `agent run` brief (new session); for an `agent send`
  from the child's own parent while it was not blocked, the first caught-up request number
  published after the send (the map at the send may be an idle poller's old read; a few
  requests are under-counted instead). That send is the only re-arm: an answer to
  a blocked question, a child reporting up, or anyone else's send keeps the assignment.
  Context is the latest request's size (not baselined). Time is used only when usage is
  unavailable for the tab. Usage still catching up (`caughtUp: false`, e.g. a record re-read
  from the start after an app restart) is no number: no baseline, no decision.
- Once per assignment, only while the child is `working`; never for the top tab, shells,
  stopped children or replayed reports. The child note goes through the gate unforced; after
  3 refusals the app gives up and only the lead is told. The lead note uses the child-note
  queue. Audit log event `budget`. Team status marks the child's row.
- Only children that report OSC 7501 are typed into. Other CLIs (codex etc.: "working" is only
  recent output, the gate cannot see a dialog, nothing notices the CLI exiting) and tabs whose
  screen ends in a plain shell prompt get a lead-only note ("It was not told … Check it and
  decide").
- Review fixes (2026-12-16): the gate re-checks `blocked` before each Enter press of unforced
  input; a dialog that opened after the paste gets no Enter (`blocked` + `unsent`), and the
  watcher then does not retry (the text may sit unsent in the input box) and tells the lead
  only. Each assignment has a generation: a note still queued in the gate when a new
  assignment arrives is dropped (`stillWanted`) and its result ignored. Notes name the task
  number (`agent task submit|done <#>`, `agent board post --kind done` without one); a test
  checks `bash -n` / `zsh -n` reject them.
- Budget state is in memory: after an app restart a child is not watched until its next
  assignment. Not verified in the running app (fake gate and timers only).

### R4. Model and effort per child

- `agent run` takes `--model` and `--effort` and passes them to the CLI it starts. The
  Claude CLI has both options (`claude --help`, checked 2026-12-07); for other CLIs the
  options are refused with a plain message until their own flags are mapped.
- The skill gives a default table: lookups on the smallest model, implementation and
  review on the middle one, the lead's own model only for the lead.

### R5. Show how long each agent has run

- Team status shows, per agent: requests so far, context size, and tokens used. A team
  total sits above the list.
- Source, Claude tabs only: the session record the CLI writes
  (`~/.claude/projects/<cwd>/<session id>.jsonl`; the app already knows the session id of
  tabs it started). Reading it is new work: a bounded tail read on a slow poll, never on
  the UI thread. Codex, Gemini and other CLIs show no numbers until a source is found for
  each; the status says "not available" rather than 0.
- The status signal the app listens to (OSC 7501) carries state, not usage, as far as was
  checked; if a CLI version adds usage to it, prefer that over reading files.

**As built (data layer, 2026-12-16; no UI yet).** Record shape checked on local session
records of Claude Code 2.1.303 to 2.1.335 (field names only):

- A model call is a `"type":"assistant"` line with `message.usage.input_tokens`,
  `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`. One call is
  written as several lines (one per content block) with the same `message.id`; `requestId`
  is missing on some lines. Lines are deduped on `message.id`, then `requestId`, then `uuid`.
- `message.model == "<synthetic>"` lines (local notices, API errors) carry zero usage and are
  not counted.
- Sub-agents are not in the session file: they are written to
  `<session id>/subagents/agent-*.jsonl` with `isSidechain: true`. Lines marked
  `isSidechain: true` inside the session file are counted apart; the `subagents` folder is
  not read yet, so sub-agent usage is not shown.
- A compaction is a `"type":"system"`, `"subtype":"compact_boundary"` line; it is counted.

Definitions:

- **requests**: distinct model calls of the tab's own (non-sidechain) conversation in that
  session file;
- **context size**: input + cache write + cache read tokens of the latest main-chain call
  (roughly what the next call carries);
- **tokens used**: running sums of input, cache write, cache read and output, kept apart, plus
  their total. No price is applied;
- `subagentRequests` / `subagentTokens`: sidechain calls found in the session file;
  `compactions`: compaction lines; `lastRequestAt`: time of the latest main-chain call.

Where: `src-tauri/src/claude_usage.rs`, command `claude_session_usage(projectDir, sessionId, workDir)`
(`#[tauri::command(async)]`). The front end passes the folder from `claudeProjectSessionDir`
(the existing cwd rule and `CLAUDE_CONFIG_DIR` handling), and Rust accepts it only when it is
a direct child of `<claude config>/projects` after resolving symlinks, the session id is a
uuid and the record file resolves inside that folder. Each file keeps a cursor (inode, byte
offset, running counters); a call reads at most 8 MiB of new bytes, leaves a partial last line
for later, skips invalid lines and lines over 4 MiB, and starts over when the file shrank or
was replaced. Only numbers and timestamps are returned. Checked against the largest local
record (82 MB): the same call count, compaction count and last context size as a `jq` count,
caught up in 10 reads.

`src/terminal/agentUsage.ts`: eligibility (Claude tab, uuid session id, local work dir;
otherwise `unavailable` with a reason), targets (relay children and the tabs that started
them), the number formatter, and a poller over `createStatusPoller` (15 s, 1 s while a record
is still catching up, 3x the last duration, 60 s cap, never overlapping). It is idle unless
something holds it (`retain()`): Team status while open, the R3 budget later. The result is a
map terminal id → usage. Not done yet: reading sub-agent files.

**As built (display, 2026-12-16).** `src/App.tsx` creates the one poller
(`createAgentUsagePoller(tauriAgentUsageDeps(invoke))`, never disposed: App lives as long as
the window) and holds it through `useAgentUsage` while Team status is shown (`teamStatusShown`:
the overlay's Team tab or the pop-out window, the same flag the guide uses). Targets come from
`usageTargetsOf` (`src/teamStatus/usage.ts`: relay links + every project's tabs, work dir =
`lastWorkDir`, else the project's). The numbers ride on `TeamMember.usage` (with
`model`/`effort` from `agentLaunch`), so the pop-out window gets them through the context it
already receives (`PopoutContext.members`, shape checked again by `asUsage` before rendering);
there is no second data path. `AgentList` adds one muted, wrapping line per agent:
"12 requests · context 45.2k · 1.2M tokens used · compacted 2×" (ko "요청 12번 · 지금 대화 크기
45.2k · 쓴 토큰 1.2M · 대화 줄이기 2번"), the token breakdown and the definitions in its tooltip,
"…" after the tokens while a long record is still being read, "usage not available" (with the
reason in the tooltip) for ineligible tabs, "reading usage…" before the first read and "no usage
yet" when the record cannot be read yet. Above the list: "Team: {requests} requests · {tokens}
tokens used", plus "n of m agents counted" when some agents have no numbers; agents without a
usage entry (closed tabs) are left out of m. Differences from the requirement above: the record is read
incrementally from a cursor (not a bounded tail read), and no price is applied.

**As built (review fixes, 2026-12-16).**

- Re-renders: the poller merges each poll into the previous map and notifies only when an
  entry changed (unchanged entries keep their object, an unchanged poll keeps the same Map),
  and entries carry no read time. A poll with the same numbers therefore re-renders nothing
  in App and leaves the pop-out context key unchanged. The subscription stays in App because
  the pop-out context is built there. One read runs at a time, also across release + retain.
- Context after a compaction: the `compact_boundary` line carries
  `compactMetadata.postTokens`; the context size is that number until the next call. When the
  line has none it is unknown ("–", never 0) until the next call.
- Error states: Rust gives one error, "session record not found", for a missing record and
  for a folder outside `<claude config>/projects` (checked lexically before the path is
  touched, then again after resolving symlinks). The view shows "no usage yet" for the first
  4 such reads, then "usage not available" with the reason in the tooltip; any other error
  shows "usage not available" at once. The total line is hidden while no agent has numbers
  yet and reads "usage not available" when none will ever report; it never shows 0 for
  unknown.
- Symlinked work dirs: Claude files a session under its physical cwd (`/tmp/w` is
  `-private-tmp-w` on macOS). The command also takes the tab's work dir and, when the folder
  the app computed has no record, tries the folder of the work dir's real path.
- File reads: the command is `async` and runs on the blocking pool; only regular files are
  opened (stat first, unix `O_NOFOLLOW | O_NONBLOCK`, type re-checked on the handle), and the
  cursor lock is not held during the read. A replaced record is detected by inode (unix) and
  by the hash of its first 256 bytes (every platform).

### R6. The lead also starts fresh at each milestone (skill text, then a command)

Last, because it is the one that can lose something that cannot be recovered: what a lead
hands over is decisions and their reasons, and whatever the checkpoint leaves out is gone.

- At the end of a milestone the lead posts a checkpoint to the board: what is done, what
  was decided and why, what is next, and open questions.
- **Decisions the person made are quoted in their own words**, with the date, not
  paraphrased. Standing rules the person gave (what must be asked first, what must never
  be done) are copied in full.
- The maintainer (or the lead) then starts a new lead tab that reads only that checkpoint.
  The old lead tab is closed only after the new lead has repeated the open decisions back
  and the person has not corrected them.
- First version: a written procedure in the skill. Later: one command, for example
  `agent handoff`, that posts the checkpoint, opens the new lead with it and closes the
  old tab.

**As built (first version, 2026-12-16).** Skill text only: `bbarit-agents/SKILL.md` section
"Starting a fresh lead at a milestone", for humans `docs/AGENT_RELAY.md` 5-2. No code changed.

- Trigger: end of a milestone, the lead's conversation compacted once, or the person sees the
  lead's context past about 150k in Team status (R5). The lead itself is not budgeted (R3 skips
  tabs without a relay parent, `agentBudget.ts`) and cannot see Team status.
- The old lead closes every child first, writes the checkpoint to
  `<repo top>/.bbarit/checkpoints/<date>-<milestone>.md` (headings Done / Decided / Person's
  decisions / Standing rules / Next / Open questions / Where things are; not committed, added to
  `info/exclude` if git shows it) and posts its path with `agent board post --kind decision`
  (a post holds 2000 characters / 40 lines). Paraphrases forced by compaction are marked and
  listed again as open questions.
- The person opens a new Claude tab and pastes one line naming the post and team id. The new
  lead reads only the post and the files, repeats the person's decisions and standing rules
  back, and starts nothing until the person answers with an explicit yes (silence is not a
  yes). Then the person closes the old lead tab.

Limits found in the code (why the person opens the tab):

- A tab with no relay link is its own team root (`teamRootOf`, `src/terminal/agentBoard.ts`),
  so the new lead tab is a new team. It can read the old board (`agent board read --team`) and
  old tasks (`agent task list|show --team`), but posts go only to its own team and task changes
  need a caller in the team: open tasks are added again, the old ones stay.
- `agent run` would make the new lead a child of the old one: the brief starts with `<bbarit`,
  so the lead-mode hook skips it (`user-prompt-submit.sh`); R3 sends it budget notes while the
  old lead lives; its blocked notes go to the old lead; when the old lead closes it becomes an
  orphan (`parentId ''`, team and depth kept, no notes, still counted toward `maxTotal`; App.tsx
  orphan pass, `orphanAgentLink`).
- Children of the old lead cannot be handed over; a child left open is orphaned the same way.
  Claims of a closed tab are released.
- A board with no post or task change for 30 days is deleted at app start, so the checkpoint
  file is the lasting copy.
- Not checked: opening the new tab from the old lead with `term create claude` + `term write`
  (not a relay child, so a new team); the procedure does not use it.

## Not in scope

- Hard token limits or billing.
- Changing how many children may run at once. The counts in `agentLimits.ts` stay.
- Automatic takeover by another worker when a lease runs out. That belongs to the
  board-server runner.
- Sharing code with the board-server runner. Only names and rules are kept the same (a
  budget that asks for a wrap-up, results handed over as a summary plus files).

## How to tell it worked

Measure the same three weeks again after R1 to R3 are in use, with the same script (add it
to the repository first so the numbers can be reproduced):

- The median agent stays near 36 requests and the share used by agents over 80 requests
  falls well below 76%.
- No lead session passes 200k tokens of context (after R6).
- Weekly usage for the same amount of shipped work goes down. If it does not, the task
  size in R1 is still too large.

## Not verified

- The usage shares in "Why" (one measurement, script not in the repository).
- Whether Codex, Gemini or other CLIs expose request counts or context size anywhere.
- Whether a Claude tab started without `--model` always uses the same model as the lead
  (it uses the CLI's configured default; a per-project setting could differ).
