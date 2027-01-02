# BBARIT Terminal contributor guide

Read README.md, CONTRIBUTING.md, SECURITY.md, THIRD_PARTY.md, and
THIRD_PARTY_NOTICES.md before changing this React + Tauri desktop application.

- src/ contains the React interface; src-tauri/ contains the Rust host.
- bbarit-agent/ is the embedded agent, including its required vendor/semble crate.
- agent-browser-cli/ and bundled skills/personas are part of the application.
- Do not replace the embedded agent with the separately maintained agent OSS.
- Preserve unrelated work and runtime resources; keep third-party notices intact.
- Use the public development/build scripts. Do not restore production signing,
  updater endpoints, release uploads, or copied private Git history.
- Never commit API keys, tokens, browser profiles, user projects, databases,
  generated output, signing material, logs, or local verification captures.
- The app can execute commands and control browsers. Run it only when needed
  for the requested work, using an isolated project and local test data.
- Native platform claims require verification on that platform; a web build
  does not establish installed macOS or Windows behavior.

Useful source checks:

    python3 -B -m unittest discover -s tests -p 'export_opensource_test.py' -v
    python3 -B scripts/export-opensource.py --audit
    npm run test:run
    npm run build
    npm run check:bundled-scripts
    cargo test --manifest-path bbarit-agent/Cargo.toml --locked   # ~370 tests, seconds once built
    cargo test --manifest-path src-tauri/Cargo.toml --locked      # ~120 tests; first build ~3 min
    cargo test -p tauri-plugin-mcp-bridge --lib --manifest-path src-tauri/Cargo.toml  # vendored plugin guard
    cargo test -p board-store --manifest-path src-tauri/Cargo.toml --locked   # board store; BBARIT_TEST_PG_URL (+ BBARIT_TEST_PG_REQUIRED=1) adds PostgreSQL

Build/test gotchas:

- src-tauri needs `cmake` on PATH (whisper-rs build script); `brew install cmake`.
- `npm run test:run` prints jsdom "HTMLCanvasElement.getContext not implemented"
  stack traces from xterm; they are noise, check the pass/fail summary.
- ESLint has rules-of-hooks, exhaustive-deps, and no-unused-vars disabled; a
  clean lint does not mean hook usage is correct. `react-hooks/use-memo` is on
  (CI `source` job): dependency arrays must be plain identifiers/members, so
  compute e.g. `Math.floor(now / 30_000)` into a const first.
- A new worktree needs `npm ci` before vitest/lint/dev:screen; point cargo at the
  main checkout's cache with `CARGO_TARGET_DIR=<repo>/src-tauri/target`.
- CI gitleaks flags hex-looking strings in fixtures; use placeholders such as
  `tok-of-t1` and the password `test`.
- CI `source` job also runs `npm run test:source-build` (tests/share-bundle.test.mjs lists the
  files the guest bundle may hold); run it before pushing a change to src/share/guest or the
  shared chat modules.
- src-tauri/src/{pty,gateway,config,shannon}.rs are not in the `mod` tree of
  main.rs; edit main.rs, not those files.
- New scripts referenced from package.json or tauri resources must be added to
  opensource/manifest.json `extra_files`, or `--audit` fails.
- Local bridges (browser_bridge.rs, design_http.rs) are wrapped in
  `with_local_guard`: native clients must send no Origin; webview origins are
  allowlisted in `local_origin_allowed`.
- Upstream remote `upstream` = johunsang/bbarit-terminal-opensource; fork main
  shares ancestry with it, so `git merge upstream/main` works normally.
- Keep index.html free of inline <style>/<script>: Tauri adds a CSP nonce to
  them, which disables 'unsafe-inline' and breaks JS-injected styles in release.
- srcdoc previews inherit the webview CSP (src-tauri/tauri.conf.json); do not
  tighten script-src/style-src without moving previews to the design server.
- Product URLs come from src/config/endpoints.ts (VITE_BBARIT_*); do not add
  bbarit.com literals elsewhere. Local ports: bridge 19980/19981, design
  19985/19986, collab 19990, share 19995/19996, mcp-bridge 9223/9323.
- Tab sharing (user doc: docs/TAB_SHARING.md). Rust, src-tauri/src/share/: registry = who may watch, server =
  guest page + WebSocket, host = starts/stops server and tunnel with the live shares, tunnel =
  our own cloudflared, store = kv key `octo-share-registry` (refused by the kv commands too),
  commands = `share_*` + events `share-state` / `share-notice`. Port 19995/19996 is bound only
  while a share is live. Debug builds read the guest page from dist/: run `npm run build:share`
  once; the files are read when a share's listener starts, so pause and start the share again
  after a rebuild. Two promises: every terminal start and holder reconnect must reach
  `Registry::terminal_started` (`PtySelection::on_terminal_started`; spawn only through
  `AppState.pty`), and the frontend calls `share_end_for_terminal` on tab close and pauses or
  ends the share when the agent quits (Rust cannot tell a close from a restart).
  `share_resume` on a tab that has not started yet answers `terminalGone` and the share stays
  paused with its invites: start the deferred tab, then resume. `reach: "local"` makes a share
  `localOnly`: the server refuses it for anything that did not come straight to loopback.
  Third way, `reach: "private"` + `privateAddress` (`reach` is required: tunnel, private or local): the
  server also listens on that address (network.rs: RFC 1918 and 100.64/10 only, never a wildcard),
  only while a live share uses it. How a guest came is decided by the accepting listener
  (`Conn::entrance`), not by headers; a share opens to its own way and to loopback only.
  `private` also needs `privateTls`: `off`, `self` (HTTPS with a certificate from share/tls.rs, kept
  in ~/.config/octo/share-tls[.dev]/; `share_state` has `certFingerprint`, never the key) or `custom`
  (the host's PEM files and host name, set with `share_custom_tls_*`, saved in the share store's
  `customTls`, read again at each listener start; the link names the host name). The mode is
  part of `Reach`/`Way`: one address has one mode at a time, another one is `reachMismatch`.
  The 1 s watch pauses it with `addressGone` when this computer loses the address. An invite with
  another reach than the live share has is refused with `reachMismatch`. Tests never bind a real
  private address: they inject a loopback listener.
  A start that is cancelled (tab closed, share paused) kills its cloudflared at once, but only
  once the lookup of the program (which may ask the login shell) is over.
- Tab sharing, app side: `ShareHostRoot` (App.tsx, main window only) mounts dialog, notices and
  publisher from src/share/host/; the bar is a sibling below XTerminal; tab close and agent quit
  are in src/share/host/tabLifecycle.ts. Texts: src/i18n/share.ts (ko/en; other locales fall back
  to English). Agents only, two checks. Starting and resuming need both: a live OSC 7501 report
  (`agentPresenceOf`, src/terminal/agentPresence.ts, says `running`; gate `forAgentsOnly` in
  shareStore.ts) and, in Rust, a program in front of the tab's terminal instead of its shell
  (share/foreground.rs: the shell's process group is not the tty's foreground group; else
  `noAgent`). While live either signal pauses: tabLifecycle.ts, or `watch_agents` in host.rs, which
  looks every second, also at terminals no window has mounted, and pauses on the second look in a
  row, so 1–2 s of shell can be seen. Both send the one `paused` notice (`share_pause` with
  `agentQuit`). The bar's Pause button is `share_pause` without a reason (`pausedBy: "host"`, no
  notice; the only reason that is saved, the others are `restart` after one). Nothing resumes a
  paused share but the host. Rust cannot tell which program is in front (vim, ssh, tmux, a second
  shell pass), answers nothing on Windows (reports only), and refuses a shell with job control off.
- Tab sharing, guests' requests and chat: Rust checks and keeps people (talk.rs, words.rs, chats.rs,
  host_talk.rs) and never types; `share-request` goes to the main window only, and collabQueue.ts types it
  through `queueAutoInput` (source `collab`, never `force`; docs/AGENT_INPUT_GATE.md section 6). Any other
  way for guest text into a PTY is a security bug. `allowRequests` is off after every pause, resume and
  restart, refused on Windows (`noLook`), and bound to the front process group of when it was allowed.
  `removeInvisible` (src/share/protocol.ts) must equal `is_hidden` (words.rs); a test compares them.
  Kick, revoke and blocking a common guest set `common.open` false; `share_common_open` keeps the token.
  Look at the host UI without the app: `npx vite --config vite.share.config.ts`, /share-host-dev.html.
- tauri-plugin-mcp-bridge is vendored (src-tauri/vendor); upgrade by re-copying
  the crate and re-applying `upgrade_allowed` in websocket.rs.
- Fork auto-update: `npm run tauri:build:fork` layers src-tauri/tauri.fork.conf.json
  (fork minisign pubkey + GitHub latest.json endpoint) on the source config and
  keeps only TAURI_SIGNING_PRIVATE_KEY(_PASSWORD) in the env; never commit the
  private key. Every user-visible PR adds a Korean line under CHANGELOG.md
  `## [Unreleased]` (추가/변경/제거/수정/보안) and the same line in English under
  CHANGELOG.en.md (Added/Changed/Removed/Fixed/Security); a vitest keeps both files'
  versions and per-kind item counts equal. Releases: bump with
  scripts/bump-version.mjs, which moves [Unreleased] (in both files) into
  `## [X.Y.Z] - YYYY-MM-DD` and fixes the compare links (warns if empty;
  `--date`, `--no-changelog`), then run
  `cargo update -p octo-ui --offline` in src-tauri or `--locked` fails; then
  `gh workflow run fork-release.yml --ref main -f tag=v<version>` (draft
  release; body = that CHANGELOG section via scripts/changelog-section.mjs +
  .github/release/notes-header.md + generated PR list; a missing section
  only warns; GitHub creates the tag when the draft is published). Never push
  the tag by hand: Actions caches are scoped per ref, so a tag-ref run never
  restores the Rust cache (~35 min cold); the first main run is cold too.
- fork-release.yml creates the draft before the build and only uploads at the end
  (`--clobber`). A re-run or second dispatch reuses a draft of the same commit and stops
  on a draft of another commit (delete it first) or a published release. Publish only
  after the run is green: until then the draft has no `latest.json`. Do not merge
  `.github/workflows` changes while a release run is queued or running: GITHUB_TOKEN then
  gets HTTP 403 on creating the draft and a plain re-run fails again. Then either dispatch
  anew from main (ships main's current commit) or create the draft by hand with `--target
  <full SHA of the run>` and re-run (docs/RELEASE_HARDENING_RUNBOOK.md).
- After dispatching, `npm run release:watch -- <run-id>` (`--max 12`, `--dry-run`) re-runs
  the attempts that never got a macOS runner and stops on any other failure.
- fork-release.yml runs `cargo audit` inside src-tauri/ before the build and stops on a
  vulnerability (warnings pass). Only that lockfile ships; exceptions go into
  src-tauri/.cargo/audit.toml with the reason (run it from inside src-tauri/: `--file` from
  the repo root skips that config). CI job `audit` reports all three lockfiles and never
  fails. Check locally before dispatching a release.
- Workflow actions are pinned to a commit SHA with the version as a comment (a test in
  tests/export_opensource_test.py fails otherwise). To bump one: `gh api
  repos/<owner>/<repo>/commits/<tag> -q .sha`, then change SHA and comment together.
  dtolnay/rust-toolchain needs a SHA from its `master` plus the `toolchain:` input.
  The release job runs in the `release` environment; the GitHub settings are the owner's
  step (docs/RELEASE_HARDENING_RUNBOOK.md).
- The original installed app (com.octo.terminal, author-signed) cannot receive
  fork updates; only an installed fork build (com.bbarit.terminal.source) can.
- Fork releases sign the app with a fixed self-signed cert when the secrets
  FORK_CODESIGN_P12_BASE64 / FORK_CODESIGN_P12_PASSWORD exist (make them with
  scripts/fork-codesign-cert.sh <dir>); otherwise ad-hoc + warning. Ad-hoc ties
  TCC folder grants to the cdhash, so every update dropped them. The first update
  onto a cert-signed build asks once more; a lost/new cert means one more reset.
  Tauri 2.10 takes the identity from APPLE_SIGNING_IDENTITY (the wrapper maps
  FORK_CODESIGN_IDENTITY only for --fork-release); APPLE_CERTIFICATE is unusable
  (it only accepts Apple-prefixed "Developer ID…" certs with an OU).
- bbarit-ctl / tauri-dev-screen auto-scan accepts com.bbarit.terminal.source
  first and com.octo.terminal as fallback; BBARIT_BRIDGE_APP_ID pins one.
- Claude Code stores sessions in ~/.claude/projects/<cwd with every
  non-alphanumeric char replaced by "-">/*.jsonl; src/terminal/claudeSessionDir.ts
  probes it so `--continue` is only added when a transcript exists. It looks
  under $CLAUDE_CONFIG_DIR/projects when that is visible to the app process or
  ~/.config/octo/.env (read_env_var); a shell-rc-only export is not seen.
- "Claude (new session)" tabs carry TerminalInstance.claudeSessionId (uuid,
  claudeSessionSource 'app') and launch `claude --session-id <id>` first,
  `--resume <id>` afterwards; plain Claude tabs keep the shared `--continue`.
- Claude tabs launch with `--settings <bundled bbarit-session.json>` whose
  SessionStart hook POSTs the session id to `/api/claude-session`
  (src-tauri/resources/claude-hooks/); the id is stored with source 'hook' and
  resumed only when resumeLastSession is on. PTYs carry BBARIT_TERMINAL_ID /
  BBARIT_BRIDGE_PORT / BBARIT_CLAUDE_HOOK. Never write ~/.claude/settings.json.
- Terminal drops insert quoted paths + a space and never press Enter
  (insertDroppedPaths in XTerminal.tsx); paste keeps its own submit rules.
- `vite build` needs a ~5 GB Node heap (peak RSS 4.8 GB); on the 7 GB macOS
  CI runner set NODE_OPTIONS=--max-old-space-size=5120 or it aborts with OOM.
- Full-screen TUIs (Claude `tui: fullscreen`, alt buffer) scroll through the wheel
  bridge in XTerminal.tsx, not xterm scrollback; tick math lives in
  src/terminal/wheelTicks.ts (accumulate trackpad pixels, one tick per notch).
- Plain `#[tauri::command] fn` runs on the main thread; any subprocess or network
  work in it freezes the whole UI. Use `#[tauri::command(async)]` or a thread.
- PTY env and shell choice live in `pty_backend::build_shell_command` (pure, deps
  injected, snapshot-tested); `create_shell` only builds deps and calls the backend.
  All PTY Tauri commands forward to `AppState.pty: Arc<dyn PtyBackend>`.
  `create_cli_shell` was removed (no caller). Design: docs/PTY_HOLDER_DAEMON.md.
  Open PTYs only with `pty_backend::open_pty` (sets IUTF8), never `openpty` directly.
- Per-tab GitHub account: create_shell sets GH_TOKEN from Project.githubAccount >
  ~/.config/octo/github-accounts.json `owners` > owner==gh login (local only); org
  detection (`gh api user/orgs`) runs in the background and caches hits to that file.
  gh accounts come from ~/.config/gh/hosts.yml; never return or log tokens.
- PTY holder reattach: XTerminal asks src/terminal/ptyRecovery.ts (loaded from
  pty_list_recovered before applyRestoredProjects); recovered ids skip deferStart,
  create_shell and every startup-command injection. Holder isRestored = in that list.
- Quit with the holder: GOODBYE from exit_goodbye_reason (menu kill_all > update
  handover > terminal.keepRunningOnQuit, true by default, debug builds only if explicit).
- Project edit reuses the new-project modal (editingProjectId); save logic lives in
  src/projectEdit.ts. Category is forced to `coding` on load/save.
- Agent status comes from OSC 7501 (Claude Code >= 2.1.295 probes `ESC]7501;?`;
  XTerminal answers and feeds `agentStatus`). Terminals that have reported 7501
  skip the idle-timer done toast. Design: docs/AGENT_STATUS_OSC7501.md.
- Never write into a user PTY directly from new features; use `queueAutoInput`
  (src/terminal/inputGate.ts): refuses while blocked unless `force`, waits for
  3 s of human quiet, bracketed paste, Enter sent separately. `force: true` only
  for actions the user just clicked; `submit: false` sends raw bytes. Design:
  docs/AGENT_INPUT_GATE.md.
- Re-attaching a terminal replays saved PTY output through the parsers with
  `replayingOutput` set; output-driven handlers must not alert or reply during it.
- `bbarit-ctl term write` / `agent send` answer within ~4 s (src/terminal/ctlInput.ts): refused at once behind
  known text in the input box (`--force` sends it along, except behind a guest's text) and, as `elsewhere`, for
  a tab open in another window where Enter does not send (also with `--force`). Refused text is never typed later.
  `no-writer`: the tab has no PTY yet (restored and never opened; src/terminal/tabNotStarted.ts asks `check_pty_alive`).
- Gate reason `not-claude`: a guest's text is typed only into tabs of cliType `claude` whose agent has not quit. One exception,
  `hostSent: true`: the host's Send in a tab of another agent that does not report (`isManualTab`, src/terminal/manualTab.ts);
  set in collabQueueHost.ts only. `queueAutoInput` without `origin` and `force` counts as a guest's, so label the app's own input `origin: 'own'`.
- Request window of a shared tab: the line in src/share/host/collabQueue.ts is the only path that types requests, the host's own too (`addOwn`);
  a new feature adds to the line and never calls the gate for it. In manual tabs nothing goes by itself, and `hostSent` comes only from the
  host's press. Text of the line that stays without its Enter must mark the box, a guest's (`markLeftover`) and the host's (`textStays`) alike, or
  the next one goes out behind it. `looksLikeShellScreen` runs before the text and before Enter. Guests' `cancel` / `send` go through
  src-tauri/src/share/orders.rs (author checked by connection, a bucket of their own). Design:
  docs/superpowers/specs/2026-12-29-shared-request-window-design.md, for users docs/TAB_SHARING.md.
- One ctl request is cut at 5 s by the mcp-bridge (vendored `execute_js.rs`), whatever
  timeout ctl passes: an app handler must reply at once, and anything slower is polled from
  ctl (`agent send` polls `agent.status` for the submit watch, src/terminal/submitWatch.ts).
- Driving the dev app with ctl from a shell inside an app tab: `unset BBARIT_TERMINAL_ID
  BBARIT_TERM_TOKEN` first, or every agent command fails with "caller not verified".
- Every PTY gets `BBARIT_TERM_SCOPE=<ms>-<hex>`; closing a tab (and app exit) sweeps
  processes still carrying that token, even after setsid/nohup reparenting. Daemons
  in `scope_sweep_excluded` (tmux, pm2, Electron/Code, colima, docker, ollama…) are
  spared; start anything else that must outlive the tab with `env -u BBARIT_TERM_SCOPE`.
  macOS hides Apple platform binaries' environ, so /bin/sleep-style leftovers are
  not swept. Design: docs/TERMINAL_SCOPE_SWEEP.md.
- Button-click terminal sends use `queueButtonInput` (src/terminal/buttonInput.ts):
  force, no quiet wait, but still queued/bracketed. `setsid` does not exist on macOS;
  use `(cmd &)` double-fork when a test needs a process outside the PTY tree.
- Dev app vs installed app: both binaries are named `octo-ui`; the dev build has no
  bundle id, so `osascript quit app "octo-ui"`, `tell application id
  "com.bbarit.terminal.source"`, `pkill/killall octo-ui` hit the user's own app (and
  the Claude session inside it). Address the dev app only by pid from
  `pgrep -f 'src-tauri/target/debug/octo-ui$'`; quit it with
  `npm run ctl -- --port 9323 js "window.__TAURI__.core.invoke('plugin:process|exit', { code: 0 })"`
  (`code` is required or the call fails and the app stays up; the ctl call itself never
  returns, so run it in the background and confirm with pgrep) (normal quit path, keeps
  held terminals); System Events keystrokes are blocked by TCC.
- A dev launch writes defaults for new settings into the shared ~/.config/octo/config.json;
  back it up before and restore after a dev check. Protected paths (agents.budget and the
  other PROTECTED_CONFIG_PATHS in src/terminal/agentBoardStorage.ts) are not picked up from
  an edited file by a running app: change them through the Settings UI. Debug builds keep
  their SurrealDB under ~/.config/octo-dev/. Editing App.tsx reloads the page and drops
  in-memory state (budget marks, relay links), so set up a check after the last edit.
- To move between terminal tabs from a list while keeping keyboard focus in the list, call
  `noteKeyboardStaysInChrome()` (src/a11y/regions.ts) first; `openTaskCompleteTarget`
  records recent projects and the previous location, so do not use it for browsing.
- PTY holder: release builds default `terminal.ptyHolder` on and `keepRunningOnQuit` true
  (only `"off"`/false disable); debug builds need explicit `"on"`/true in
  ~/.config/octo/config.json (shared with the installed app: back up and restore).
  macOS spawns it as a one-shot launchd job `com.bbarit.terminal.pty-holder[.dev].<id>`
  (Linux systemd-run, setsid fallback; `BBARIT_PTY_HOLDER_SPAWN=setsid` forces it);
  finished jobs stay listed as `- 0 <label>` and are booted out later, never a live pid.
  Socket/log/info: ~/.config/octo/run/pty-holder[.dev].<id>.{sock,log,json}.
  `pty_backend_info` (ctl js) reports kind, spawnMethod, fallback reason and `holders[]`;
  `app_quit_kill_terminals` stops everything (`GOODBYE kill_all`); `app_relaunch_for_update`
  sends GOODBYE handover then restarts (8 s watchdog respawn). A holder with another
  protocol version is attached + DRAINed and a new one spawned; debug builds can force
  this with `BBARIT_PTY_HOLDER_PROTO_VERSION=<n>`. Holder exe must be replaced by a new
  inode (cargo/mv/codesign are; in-place `cp` gets SIGKILL). The holder survives app
  death and the BBARIT_TERM_SCOPE sweep; `dev:screen:start`'s sweep skips `--mode pty-holder`.
- PRs are squash-merged: a branch stacked on a merged branch needs
  `git rebase --onto main <old-base-sha>` or it carries duplicate commits. With merge commits
  in the stack instead: retarget the next PR (`gh pr edit <n> --base main`) before deleting the
  merged branch, merge the merged branch into the next one, check `git rev-parse
  origin/main^{tree} <merged-branch>^{tree}` are equal, then `git merge -s ours origin/main`.
- Tests that mount XTerminal mock `@tauri-apps/api/core` with `isTauri` too (tab sharing asks it
  on unmount), or every test in the file fails after the first unmount.
- Agent relay: tabs can run `node "$BBARIT_CTL" agent run|send|wait|status|list`
  (docs/AGENT_RELAY.md). Children open as background tabs in the caller's project with
  their own Claude session; blocked/done/exit notes are typed into the parent as one
  `<bbarit from=… state=…>` line through the input gate (never into plain shells).
  `agent.*` stays off the remote secretary allowlist. Dev builds resolve BBARIT_CTL from
  CARGO_MANIFEST_DIR, so a shared CARGO_TARGET_DIR still points at the right checkout.
- Getting-started guide: steps live in src/guide/steps.ts (ko/en `guide.step.*` keys,
  `data-guide` targets). A PR adding a user-facing feature worth teaching adds or
  updates a step; What's new reads CHANGELOG.md (ko) or CHANGELOG.en.md (other
  locales, Korean fallback per version) at build time. Window `tool-guide`
  (/guide, src/pages/GuidePage.tsx); the main window owns progress, spotlight and the
  one-time startup opening (src/guide/useGuideHost.ts; never in debug builds).
- Anything that polls `git_*` goes through `createStatusPoller` (src/git/statusPoll.ts:
  no overlap, waits 3x the last duration, cap 60 s); never a bare setInterval. Terminal
  tabs in one repo share a read (src/git/terminalGitStatus.ts). Background status reads
  pass `--no-optional-locks` so they never hold index.lock against a user commit.
- Effects that start polling are keyed on a string key with the data in refs; keying on
  `activeProject` / `busyTerminals` / `agentStatus` objects restarts them every render.
- UI freeze triage: `sample <octo-ui pid> 5` shows what the main thread is stuck in, and
  `pgrep -lf git` shows runaway subprocesses. Confirm the caller in code before blaming a panel.
- Terminal width: the 28 px button strip is a layout column, and all sizing goes through
  src/terminal/terminalStripLayout.ts (observer on the wrapper only). fit reserves a 14 px
  scrollbar lane; the alternate buffer gives it to text, resized on `onBufferChange`.
- App.css has a global `[title] { position: relative }` (tooltips): an absolutely
  positioned element that carries `title` needs its own `[title]` override. Titles are
  shown by App.tsx's custom `.octo-tooltip` (one line, ellipsis; a title with `\n` is shown
  multi-line). Nested elements with their own title overlap the parent's tooltip: put one
  title on the row and join the explanations with `\n`.
- Type-check like CI with `npx tsc -b` (project references). `tsc --noEmit -p .` misses
  test files under tsconfig.app.json; vitest does not type-check at all.
- Automatic input waits behind a permission dialog: queueAutoInput re-checks blocked before
  Enter and returns `unsent` (text left in the box); the gate then owns one pending record
  per terminal and presses only the owed Enter after the dialog is answered. Callers never
  paste the same text again. Docs: docs/AGENT_INPUT_GATE.md.
- New Tauri commands that read user files: check the path as text (and canonicalize into
  the allowed root), open regular files only, bound the read, never hold a lock during IO
  (src-tauri/src/claude_usage.rs `open_regular`).
- SurrealDB is 4.x on SurrealKV at ~/.config/octo/bbarit.v4.db (4.x cannot read the 2.x
  RocksDB `bbarit.db`). init_db imports the 1.1.72/1.1.73 backup `bbarit.db.export/bbarit-dump.json`
  (else `.prev.json`) once, in one transaction with the marker `bbarit_meta:db_import`, before
  DB.set, so no caller sees the store mid-import (src-tauri/src/db_import.rs). Never write
  `bbarit.db` or its `.export/`; a failed import leaves no marker and retries next start, and
  so does an old store without an export, including a lone `orchestra.db` or one in another
  candidate folder (db.rs find_old_store; an old store next to the new store always wins).
  A later merge: kv_store (by `key`) and skills_my (by `skill_id`) take the backup's row, after
  saving the clashing rows to `bbarit.v4.db.replaced-<UTC>.json` (removed again if the
  transaction fails; any replaced row always shows a notice); other tables keep the store's
  row (INSERT IGNORE). The
  transaction lifts field types of SCHEMALESS tables (REMOVE/re-DEFINE) so a retry accepts
  what the first import did; SCHEMAFULL tables stay typed. The UI notice comes
  from `db_import_status` (src/dbImportNotice.ts). A dump is final only when the sidecar
  `bbarit-dump.final` holds its exportedAt (JSON `final` is info only); a newer
  `bbarit-dump.refused.json` is reported, never imported. 4.x refuses `null` in `option<string>`
  fields (2.x took it): leave the key out instead of sending None as null.
- Last command (src/terminal/lastCommand.ts): shells commit on Enter only if the line was
  echoed on the cursor row (password prompts are not); agent tabs commit when OSC 7501
  reports work starting, since Enter is a newline there. Only human input and clicked
  buttons are fed; nothing is recorded inside the alternate buffer of a shell tab. An agent
  tab with no live 7501 report (not reported yet, or the agent quit to the shell) commits on
  plain Enter, after the same echo check; with a live report each line is echo-checked at
  Enter too and recorded on "working" only if every line was shown.
- Never store or forward typed text without the echo check: `whenShown` in
  src/terminal/lineWatch.ts, rules in echoCheck.ts, sinks (library, toast, tab title, chat
  mirrors) in libraryCapture.ts. It compares with a note taken before the line's first key:
  the typing line must have grown by exactly the typed text up to the cursor, or (agent tabs)
  one more block of whole rows must be exactly that text. Not shown at Enter: looked at again
  at 0.4, 1.5 and 4 s, in a shell only if the first keys were already echoed or text and Enter
  came in one write; the next line's first key ends the wait. Prompt words are a second
  layer only. Secrets visible in a command (`export TOKEN=…`) are still kept and mirrored.
- A covered or hidden dev app window stops animation frames, so xterm rows look blank
  while the buffer is full; check `document.visibilityState` before calling it a bug.
  Scripted typing goes through `writeHumanInput` (xterm has disableStdin set).
- Status bar DISK uses the walker in src-tauri/src/disk_usage.rs (same bytes as `du`,
  cancellable, skips home/root on auto). `src-tauri/target` grows past 50 GB with
  worktree builds; `cargo clean --manifest-path src-tauri/Cargo.toml` is safe.
- Gate merges on `gh pr checks <n>` unpiped (a pipe hides its exit code). Right
  after a push `--watch` can exit before checks start; poll until the exit code
  is not 8 (pending).
  src/guide/useGuideHost.tauri.test.ts is flaky in CI; rerun before suspecting the PR.
- board-store: PgStore methods wrap pg::PgOps (runs on a caller's connection, never
  begins/commits). New PostgreSQL operations go into PgOps first; on any Err the caller
  rolls back (atomically! helper). The crate is copied by hand into another repository;
  keep its files free of app-only dependencies.
- `bbarit-ctl js "…invoke('app_quit_kill_terminals')"` never returns once the app
  exits; run it in the background and confirm with `pgrep` instead.
- The board store lives in src-tauri/crates/board-store (workspace default member, no Tauri
  dependency, features `sqlite` / `pg`); app code opens boards only through
  `agent_board::local_store` / `pg_store`, which pass the machine name and app version.
- Squashing a branch with `git reset --soft origin/main` keeps the branch's old tree: rebase
  onto origin/main first, or the squash silently reverts whatever merged in between.
- Agent team board: design and stage notes in
  docs/superpowers/specs/2026-11-16-agent-team-board-v2-design.md; app side in
  src-tauri/src/agent_board/. PostgreSQL tests skip silently unless
  `BBARIT_TEST_PG_URL` is set (add `BBARIT_TEST_PG_REQUIRED=1` to fail instead);
  use a throwaway `docker run … postgres:16-alpine` and a fresh schema or
  container, never DROP/TRUNCATE. Server tables change only through Settings
  "Create / upgrade tables". Dev builds use `agent-board.dev.{db,secret}` and
  `agent-board-kept.dev/`.
- Settings tab ids differ from on-screen labels (`channels` shows as "Secretary"/"비서"); tell users
  the label for their `language` in ~/.config/octo/config.json. i18n keys and state can outlive
  removed UI (Telegram/Discord/Slack have no settings JSX): confirm the JSX renders before saying a
  screen exists.

The source allowlist is opensource/manifest.json. The exporter creates fresh
source directories and archives without Git history. It does not publish.
