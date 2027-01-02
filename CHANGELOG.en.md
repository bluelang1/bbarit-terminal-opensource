# Changelog

User-visible changes in this fork (bluelang1/bbarit-terminal-opensource), by version.
English mirror of [CHANGELOG.md](CHANGELOG.md) (Korean); both list the same versions and entries.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).
The same notes appear on the [GitHub Releases](https://github.com/bluelang1/bbarit-terminal-opensource/releases) page.

A PR with a user-visible change adds a Korean line to CHANGELOG.md and the same line in English here, under [Unreleased]. Groups: Added, Changed, Removed, Fixed, Security.

## [Unreleased]

### Added

- While the agent in a shared tab waits for an approval or an answer, the guest page says "The host has to answer a question in the terminal" and has a button "Call the host". Pressing it shows a notice in the app that says who is waiting (click it to go to the tab), and a system notification while you are not looking at the app window (your notification settings apply). Until you answer, the share bar below the terminal turns amber and says who is waiting and how often they called, and the share mark beside the tab name (a green ring now) becomes a green bell. Each guest can call once in 30 seconds, and all guests of a tab three times a minute. Turn off "Allow calls" in the row below the terminal to remove the button. Only the host can answer, as before.
- When "Allow others to type" is on in a shared tab, a "Requests" window appears below the terminal. It lists the requests that wait, in the order they will go in, and says why the first one has not gone in yet. Requests wait while the agent works, while an approval dialog is open, while you type in the terminal, and while text is left in the input box. ✕ cancels a request (not once it has started to go in; one whose text went in but was held back by an approval dialog can still be cancelled, and its text stays in the input box). "Send" sends the first request right away. When it waits because text of yours may be in the input box, make sure that the box is empty before you press it; that counts for this one time only. "Send" is off while the agent works, while an approval dialog is open, and while a guest's text, or text the app typed for you, is left in the input box. Folded, the window shows only how many wait.
- You can put requests of your own into the same line as the guests': write in the field at the bottom of the "Requests" window and press "Add" or Enter. They wait for their turn by the same rules, go in exactly as you wrote them, and guests see them, too (up to 4,000 characters each, 20 in a tab).
- The guests' page lists all waiting requests in their order, too, and says on a guest's own ones how many are before them. Guests can cancel only their own requests, with ✕. When a guest's own request is the first and nothing is in the way, "Send" appears as well, but only for a moment, because the app then sends it by itself.
- Tabs of agents that do not report their state to the app, such as Codex and Gemini, can be shared, too. The app cannot tell there whether the agent is working or an approval dialog is open, so requests never go in by themselves: check the screen, then press "Send" on the first request in the "Requests" window (guests cannot). **If the agent has quit to a shell, pressing "Send" can run the text as a command.** When the screen looks like a shell prompt, "Send" types nothing at first and tells you; press it again within 10 seconds to send the request anyway. The app does not recognise every prompt. When the app knows that the shell is back, the share pauses and waiting requests are cancelled. Plain shell tabs still cannot be shared.
- Automatic approval: the app can press Yes for you on the yes/no approval requests of Claude Code. "Approve automatically in all tabs" in the Approval requests tab of the prompt panel switches it on everywhere, and the shield button before a terminal's name (on its tab, or at the top of its pane when the screen is split) switches it on or off for that tab alone. The app asks once more before it switches it on everywhere. It is off at first, and off again after the app restarts. **The app does not know what it approves, so while it is on, a command that deletes files runs without asking too.** These are left to you: `Do you want to create …?` (a command that creates files is approved), questions, sign-ins, plans, requests that already wait, and any request the app does not know or whose first answer is not a plain Yes. It never picks "don't ask again". It is not available in a shared tab whose guests may send requests, in a tab that takes commands from a chat, or in a tab the secretary gave work. The last 50 automatic approvals are listed in the same tab, with the time.
- The button strip at the right of a terminal has a new "Edit input in editor" button above "Clear input". It does what pressing Ctrl+G does: the text you are writing opens in your external editor (vim and so on). It appears only in Claude, Codex, Gemini and pi tabs. The tooltip of a button that has a keyboard shortcut now shows the shortcut in parentheses, for example "Settings (⌘+,)".
- When text that an agent sent into a Claude tab with `agent run` or `agent send` was submitted but no work started within 8 seconds, `agent status` and `agent list` (and the table `agent wait` prints at the end) now show `idle (not-started?)` (`submitNotStarted` with `--json`). `agent send` checks for up to 10 seconds (it returns as soon as work starts) that an idle Claude tab starts working, and if it does not, adds a warning and `notStarted` (`--no-wait-start` skips the check). `agent wait` and `agent run` without `--bg` warn once, right away, when they see such a tab while waiting. So a tab stuck with the text still in its input box is easy to spot.
- The prompt panel on the right has a new History tab. For the tab in view, if it is a Claude tab opened by the app, it lists the prompts exactly as Claude Code received them (recalled and completed ones included), newest first, with the time (the same text sent twice is two rows); click a row to send that text again (only while Claude is running and not waiting for an answer). A prompt is marked "auto" when the app sent the same text within the previous 30 seconds, for example from a scheduled job or `bbarit-ctl` (one that Claude picks up later may show as yours). Up to 200 per tab are kept in the app's database on this computer and deleted when you close the tab. Prompts are stored as sent, nothing is redacted, so a password or key pasted into a prompt is stored too. Shell commands, other agents and a Claude started by hand in a shell are not kept.
- Right-click a web link in a terminal and the menu starts with "Open link" (default browser), "Open in (browser name)" (one per browser installed on this Mac, macOS only) and "Copy link address". Right-click a file or folder path (only when it really exists on this computer) for "Show in Finder" (Explorer on Windows, file manager on Linux), "Open in editor" (only files the editor opens) and "Copy path" (the full path). It also works in a Claude tab that uses the full screen. The top of the menu shows the real address or path; Esc closes the menu.
- You can share a tab with a running agent, so that others can watch it in a browser. Right-click the tab, choose "Share this tab…" and type the guest's name to get a link and a token; the guest opens the link in a browser and enters the token. Guests watch the screen, the agent's status and the request history. They cannot send requests unless you allow it, and cannot answer when the agent asks for an approval. They also see output from before you started sharing, and passwords or tokens on the screen are not hidden. Sharing over the internet needs `cloudflared` (it uses a Cloudflare tunnel); without it a tab can be shared with guests in a private network such as a VPN, at a private address of this computer, or to a browser on this computer only. Only tabs where the agent reports that it is running can be shared (Claude Code 2.1.295 or newer). A share pauses when the agent quits or the app restarts, and starting it again makes a new internet link. Up to 64 guests can watch at once. The guest's page keeps the text at a readable size on a phone too; what does not fit is reached with a finger or the arrow keys. It follows the newest output, and the guest can change the text size or show the whole screen at once. The request history can be opened and closed, resized, searched and copied from, and the page has a full-screen button, a light and a dark theme, and keys (`?` lists them). Details are in [docs/TAB_SHARING.md](docs/TAB_SHARING.md).
- When `cloudflared`, which sharing a tab over the internet needs, is not on this computer, the "Share this tab…" window shows an install button right under "Internet link". It runs the install command in a new terminal tab, so you can watch it, and the note goes away by itself once the install is done. With Homebrew it uses Homebrew; without it (macOS and Linux) a script that comes with the app downloads Cloudflare's official file, checks it and installs it to `~/.config/octo/bin`; on Windows it uses winget. If none of these is possible, the button opens the download page.
- When you share a tab in a private network you can choose its "Protection" and encrypt it with HTTPS. "Certificate made by this app" works right away, but the guest has to get past a browser warning the first time; the sharing window shows the certificate's fingerprint, which the guest can compare to be sure it is your computer. With "My own certificate" you enter a certificate file, a key file and a host name, for example from Let's Encrypt or Tailscale, and guests see no warning. At first "Off" is chosen for the address of a VPN and "Certificate made by this app" for any other. The app asks before a share that was encrypted starts again without encryption.
- The bar below the terminal of a shared tab has a "Pause" button. It disconnects your guests at once and keeps the invites and tokens. "Start again" opens the share the same way as before (the link stays the same in the private network and on this computer only; an internet link is a new one). While it is paused you can also change the way and the protection in "Manage invites".
- You can let the guests of a shared tab send requests. Turn on "Allow others to type" below the terminal and confirm the warning; what a guest writes is then typed into Claude Code in that tab as `[guest name] … [/guest]`. Requests go in by themselves only in Claude tabs. In the tab of an agent that does not report its state, such as Codex, you send each one by hand, and a plain shell tab takes none. It is off at first, and goes off again when sharing pauses or the app restarts. **People you allow can make the agent do anything it may do on this computer, and in a tab that does not ask for approvals it happens right away.** Unless you choose otherwise, only guests with a personal invite can send requests. Requests are typed one at a time while the agent is idle, and are dropped if they could not be typed within 2 hours. In the list of participants you can block a guest's input or remove a guest. It is not available on Windows yet.
- Guests can choose a "Style" in the settings menu of their page. It starts with "Calm", which has the colours of the terminal and thin lines; "Comic" is the look with heavy lines and drawn parts. It is separate from the colours (system, light, dark), and each guest's choice is kept in their own browser.
- Guests can choose "Terminal colours" in the settings menu of their page. It starts with "Match the theme": the terminal is light on a light page and dark on a dark one. "Dark" and "Light" keep it that way whatever the page is, and each guest's choice is saved in their own browser. Colours that a program sets itself (such as the red and green backgrounds of a diff) are not replaced; text on them may be darkened to stay readable.
- While a guest writes in the request field or the chat field of their page, a ✕ button is at the right end of the field. It clears everything typed there at once. Requests already sent stay as they are.
- You can chat with the guests of a shared tab. "Chat" below the terminal opens a Chat tab in the prompt panel, where you write to everyone or to one person. Chat never goes to the agent, and it is gone when you end sharing or quit the app.
- The chat of a shared tab has a 😀 button beside the field (in the app's Chat tab and on the guests' page). It opens a panel with emoji, and the ones you pick go in where the caret is. The panel stays open, so you can pick several in a row; Esc or a press elsewhere closes it. The ones used last come first. The request field has none.
- A new "Common invite" lets several people in with one link and one token (2 to 50 at the same time, 10 at first). Guests type their own names, which are marked as not checked. When you remove or block somebody (also a guest with a personal invite), it lets nobody new in. "Let new people in again" keeps the same token, so the person you removed could come back from another browser; "New token" prevents that. Both switch requests that everyone could send back to personal invites only, and tell you so.
- You can react to messages in the share chat with an emoji (in the app's Chat tab and on the guests' page). Press the button that appears when you point at a message, or hold the message on a phone, to get 👍 ❤️ 😂 😮 😢 🙏 and a + for any other emoji. The reactions stand below the message with the number of people (point at one, or hold it on a phone, to see who reacted), and pressing your own reaction again takes it back. The unread count does not go up.
- Web addresses (`http://`, `https://`) in the chat of a shared tab can be clicked. In the app they open in the default browser of this computer, and the first link to a site asks first, with the full address and who sent it. After that, links to the site open at once. On the guests' page they open in a new tab.

### Changed

- The chat of a shared tab looks like a messenger. Your messages are in bubbles at the right, those of others in bubbles of another color at the left, and messages that one person writes within 5 minutes of each other stand close together with the name shown once. The time is no longer on every message: it is shown in the middle after a pause of more than 10 minutes and on a new day, and pointing at a bubble shows its exact time. The Chat tab in the app and the guests' page look the same way.
- The project tab of the prompt panel is always called "This project" instead of the work folder's name, so a long project name no longer pushes the other tabs aside. Hover over the tab to see which project it is.
- While a draft of yours is in the input box of a Claude tab, automatic input (agent notes, scheduled runs and the like) waits instead of being added behind it. The bar below the terminal shows how much is waiting, and it is typed once you send your text or press "The input box is empty". A one-time schedule is not lost when you quit the app while it waits: after the next start it runs once, as soon as it can be typed into its tab. The exception is a tab with an agent that never reports its status, such as Codex: after a restart a schedule that waited there does not run by itself, but keeps waiting until you press "Run now" in the list of schedules. Remote messages (Telegram, Discord, Slack) wait for up to 20 seconds and then report that nothing was sent; `term write`, `agent send` and a prompt clicked in the request history do not wait and tell you why at once. `term write` and `agent send` now always answer within about 4 seconds, and text they reported as not sent is not typed later either. When the app does not know what is in the box, for example after Esc or an arrow key, only guests' requests wait for the button; your own automatic input is typed as before and can end up behind your draft. In a tab that was ever popped out into its own window, guests' requests wait for that button even after you have sent your text. Once you have pressed Ctrl+S (put a draft away) in a Claude tab, they wait for that button after every prompt sent there.

### Fixed

- A notice at the bottom right that came again during the 0.2 seconds in which the same notice was closing (for example another guest pressing "Call the host" just as you close the notice) no longer disappears together with the old one.
- With Enter rebound to a line break in Claude Code, text sent with `term write` or `agent send` to a Claude tab that was popped out into its own window was reported as sent, but stayed in the input box. It is now refused with the reason that the tab is open in another window. Agent notes sent to a tab while it is open in another window are not delivered; `agent status` and `agent wait` still show the state of the child agent. A schedule whose tab was popped out into its own window failed with "no live terminal", and a one-time schedule was switched off. Now a one-time schedule runs after you have brought its tab back, and a recurring one tells you that it did not run and comes again at its next time. The last run time of a schedule also changed when its command had not been typed. It now changes only when the command was really typed.
- When a folder could not be shown in Finder (Explorer on Windows) from an "open folder" button in Settings, the file list or the editor, nothing happened. The reason is now shown in a notice.
- Cmd+click (Ctrl+click on Windows and Linux) on a link printed by Claude only showed a warning window, and nothing opened after OK. The link now opens in the default browser right away, without the warning. On macOS, Ctrl+click on a web link or path only shows the menu, like a right-click. The clickable area of a link or path is also no longer shifted to the left when Korean or other wide characters come before it on the line.
- Pressing Cmd (Ctrl on Windows and Linux) while the pointer already rests on a link or a file path in a terminal now shows the underline and the hand pointer at once. Before, the pointer had to leave the link and come back.
- Ctrl+C in a terminal could fail to stop the running program. After a program such as an agent had copied text to the clipboard, Ctrl+C only copied that text again. It now copies only when text is selected in the terminal, and then clears the selection; otherwise it always sends the interrupt. One press of Ctrl+C could also send the interrupt twice; it is now sent once.
- While a Korean syllable was being composed, Ctrl keys such as Ctrl+U, Ctrl+D and Ctrl+Z did not reach the terminal. Now the half-typed syllable is entered first and then the key is sent. Only Ctrl+C drops the syllable and sends the interrupt.
- On macOS, right after switching the input source from English to Korean, the first syllable typed in a terminal could arrive split into its letters ("ㅎㅏ" instead of "하"). The first letter now waits at the cursor for a moment and is sent joined, as "하". A letter typed alone, such as "ㅋ", is sent after one second, or at once when you press another key.
- In programs that read input line by line (`read`, `cat`, commands that ask a simple question), erasing Korean text with Backspace passed broken characters to the program. Tabs that are already open are not changed. When terminals are kept running on quit (the default), the fix applies to tabs opened after you have quit once with "Quit and End All Terminals", or restarted the computer.
- The tooltip of the button that closes all terminals wrongly said "Close Tab". It now says "Close All Terminals".
- In the Word, Excel, PowerPoint and PDF editors, Cmd+S (Ctrl+S on Windows and Linux) after using a button or list in the toolbar, and Save in the command palette, did not save. They now do. When nothing is saved because the document has not been loaded yet, or because it is unclear which document is meant, a notice says so.
- Saving a Word, Excel, PowerPoint or PDF file again could bring back the content from before the last save: for PDF when you pressed save twice quickly, for the others when you had switched to another tab and back in between. This no longer happens. A file edited while it is being saved stays marked as unsaved, and holding the save key saves only once.
- Pressing the save shortcut outside the PDF editor, such as in the chat input, also saved an open PDF file. It no longer does.
- Closing all editors with Cmd+Option+W (Ctrl+Alt+W on Windows and Linux) or from the command palette also closed unsaved files without asking, and the changes were lost. It now asks about each unsaved file before closing it without saving, like the "Close all" button. If the question cannot be shown, the file stays open.
- Messenger links were lost when the app restarted. The Slack channel linked to a project in Settings, and the Discord or Slack channel linked to a tab with a command from the channel, were not saved and had to be linked again after every start (a tab's Telegram link was already kept). Sending `/project` again from a channel moves its link to the new tab, and the commands after it run there. A kept link does not let a channel in: commands from a channel that is not allowed are still ignored.
- In the chat of a shared tab, ❤️ turned into a black heart and a family emoji such as 👨‍👩‍👧 fell apart into three people. Emoji now look the way they were sent. Invisible characters outside an emoji are still removed.

### Security

- The HTML cleaning library the built-in database uses (ammonia) is now 4.2.7, which fixes the security advisory RUSTSEC-2026-0716.
- `bbarit-ctl config get` and the remote secretary's settings lookup (`config.get`) now also show the environment variable values of MCP servers and projects, passwords, tokens and API keys as `[hidden]`. Before, an agent in a tab could read those values as they are with this command. Writing `[hidden]` back with `config set` keeps the saved value; when it is not certain which value is meant, or when an MCP server would keep its saved secret values but get another command, other arguments or other environment variables next to them (the same for `octo_write_config`), nothing is saved and the reason is shown. The Settings window is unchanged.
- Text typed in a terminal without being shown on screen (a `sudo` password, an SSH key passphrase, a token) was stored as is in the list of the prompt panel on the right. A line is stored now only after the app has seen its text newly appear on screen since you began typing it; text typed on a line that asks for a password, or inside a full-screen program such as vim, less or tmux opened from a shell, is not stored. The same check keeps such text out of the task-complete notification, out of the chat (Telegram) linked to a tab with command mirroring on, and out of the "last command" of a tab whose agent had quit or crashed. When several lines are pasted at once, a chat gets only the first. Lines that cannot be confirmed are dropped, so a command or prompt that appears on screen late can be missing from the list. Secrets written visibly in a command (such as `export TOKEN=…`) are still stored and still sent to the chat (which hides only a few known token formats). Entries stored earlier are not deleted automatically: if you see a password or similar text in the prompt panel, delete it with the trash button.
- Discord and Slack remote control (off by default) now takes commands only from allowed people in allowed channels. Before, a message from anyone in a linked channel ran in the terminal. After this update nobody can send commands until channels and people are on the list, and nothing is sent to a channel that is not on it (there is no settings screen yet: quit the app and fill in `agent.discordAllowedChannels` / `agent.slackAllowedChannels` in `~/.config/octo/config.json`; channels are listed by id only, and nothing is sent any more to a Slack channel linked by its `#name`). Old messages waiting in a channel are no longer run when the app starts, and a message sent more than two minutes ago never runs (also after the computer wakes up or is back online, or when the bot gets permission to read a channel's history later).
- The app's MCP config and storage tools for agents (`octo_write_config`, `octo_kv_*`) can no longer turn on or change access for Telegram, Discord and Slack, change the secretary password, the agent team or the team board settings, or read or replace saved tokens, API keys, passwords, the prompt library and a tab's prompt history. The Discord and Slack settings and the secretary password cannot be changed with `config.patch` either, and `octo_read_config` shows passwords, tokens, API keys and environment variable values as `[hidden]`. When the app starts with no settings file, Telegram, Discord and Slack start turned off. Sending to Telegram works only while Telegram is on and only to an allowed chat, and the tool that read the bot's incoming messages (`octo_telegram_updates`) is gone. A Broker Harness window left open no longer puts old settings back when the settings change.
- Auto-update now refuses a downloaded file whose signature names a different version than the one announced. An old build re-uploaded as a "new version" can no longer roll the app back. The protection applies to updates made after this version is installed.
- A web page on a look-alike address could pass the origin check that the Web Terminal and remote secretary server makes when it accepts a live connection. Any address starting with `localhost` passed, so `localhost.<something>` did too; now the whole host name must match, and the port too when both sides name one. Passing the check never gave access by itself: the connection still needs the access token, so this alone did not open a terminal or the secretary. The check is an extra protection that keeps another site's page from connecting with a token that has leaked.
- The Telegram integration (off by default) now only talks to chats allowed at this computer. Anything another chat sends to the bot, including `/projects` and `/project`, is ignored without a reply, and no screen or command text is sent to such a chat. A chat saved in a tab's "connect chat" window is added to the allowed list (a private chat may send commands, a group may not). Group chats work only after the group setting (off by default) is turned on, and only commands from the people you name are accepted. Chats that were already linked are moved to the allowed list once, on the first start after the update, but they receive no screen or command text and cannot send commands until you confirm them in Settings (an unknown chat used to be able to link itself). The settings screen for that comes in a later version; until then these chats stay off (saving the old link again in the "connect chat" window does not turn them on; it shows a note). If remote control was on when they were moved, it is turned off once. The "connect chat" window no longer saves a chat ID that is not a number (such as `@name`) and says why. Agents in a tab cannot change the Telegram settings with `config.patch`. Discord bot tokens are now hidden too when the screen is sent to Telegram.

## [1.1.74] - 2026-12-22

### Fixed

- A child tab that an agent opened with `agent run` while you were looking at another project, or while the terminal area was not shown (editor, PM2 or Hub view, collapsed terminal), no longer sits on an empty screen: it now starts at once in the background without changing what you see. An agent in a tab that calls `project switch`, `term use` and the like no longer changes the project or tab on your screen (only with `--focus`), and `term read`/`write`/`close --id` also find tabs in other projects.
- Hovering or selecting a Claude tab no longer widens it and pushes the tabs after it to the right. Claude tabs now have a fixed width (230px); when the buttons appear, the tab name gives them room.
- Hovering a button inside a tab no longer shows the tab name's tooltip on top of the button's. Over a button, only the button's tooltip shows.
- The status dots in the left project list are no longer cut off when a project has 6 or more tabs. Up to 5 tabs still show one dot per tab; from 6 the row shows one dot per state present (waiting, working, done, idle) and the tab count. Hover the project row: under the folder path the tooltip lists each tab's state (from 6 tabs, the count per state).

### Security

- The database engine that stores settings, projects and skills is upgraded to a version with the security fixes (RUSTSEC-2026-0453, RUSTSEC-2026-0454). The new version cannot read the old store directly, so on the first start after the update the data is moved once from the backup that 1.1.72 and 1.1.73 made (`~/.config/octo/bbarit.db.export/`) into the new store (`~/.config/octo/bbarit.v4.db`). 1.1.73 writes a last backup when it quits and when it restarts for an update, so normally everything up to that moment is moved. The old store (`bbarit.db`) and the backup folder are kept as they are, never deleted or changed. A backup that is not such a last one (made by 1.1.72, or 1.1.73 could not finish its backup at quit, so it may be out of date) is still moved, and the app says so once. Without a backup (1.1.72 and 1.1.73 were never started) the app starts without the old data, says so, and moves it automatically on a later start once a backup exists (also when only the older store name `orchestra.db` is there). Settings and my-skills entries saved in the meantime that the backup also holds are set back to the backup's values, and the values they replace are kept in `~/.config/octo/bbarit.v4.db.replaced-<time>.json`; the app then says how many were set back and where that file is. A damaged store that has to be recreated is reported as well.

## [1.1.73] - 2026-12-21

### Changed

- The data backup (`bbarit.db.export`) is now made on every app start (it used to be skipped when the last one was under 6 hours old), and also before an update is installed, when the app quits, and right before it restarts for an update, so the next update (the one that moves to the new storage) can carry over every setting and project up to the last moment. If the backup before installing cannot be made, the update is not installed and the app says why. Quitting and the update restart can take a few seconds longer; if the backup at quit does not finish within 20 seconds, the app stops waiting and the previous backup stays as it was. When more than half of the settings and your own skills are gone, the previous backup is kept as `bbarit-dump.larger.json` before the new one is written; when the data looks empty, the previous backup is not replaced and the new one is kept separately as `bbarit-dump.refused.json`.

## [1.1.72] - 2026-12-20

### Added

- Agent team wrap-up budget (Settings → Agent → Agent team): when a child agent passes 40 requests or 200k tokens of context on one assignment (20 minutes for CLIs whose usage cannot be read), the app types one line into its tab, once, asking it to write what is done, what is left and the check results to its task summary and stop, and tells the lead to give the rest to a new child. Nothing is stopped or interrupted; while a person is typing or the agent waits for approval the note waits (after three refusals only the lead is told), and Team status marks the row "asked to wrap up". CLIs that do not report their status (codex and others besides Claude Code) and tabs that look like a shell prompt are never typed into; only the lead is told. Each value can be set to 0 to turn it off, and agents cannot change them.- "Approval requests" tab in the right prompt panel: every agent waiting for you (approval, question or sign-in) across all projects and tabs, in the order the requests arrived (after an app restart, requests already waiting are ordered by when the app saw them again), one or two lines each led by its number (1, 2, 3 …) (project and tab name, short text). Clicking an item or moving with Up/Down or Tab/Shift+Tab switches the left view to that tab while the keyboard stays in the list; Enter moves into that terminal. ⌘+Shift+K (Ctrl+Shift+K on Windows and Linux) opens the panel on this tab and moves the keyboard into the list without changing the left view, and pressing it again closes the panel (also listed under Settings → Shortcuts). The panel remembers the last tab you picked (current project, All or Approval requests) and opens on it next time, also after an app restart. The tab label and the closed panel's edge button show how many are waiting, and the tab never types anything into a terminal (no approve/deny buttons). The getting-started guide has a step for it.
- Agent team board "Board server" usage type (Settings → Agent → Agent team board): teams live on a board server your group runs and several computers share them. Choosing it asks first (teams on this computer or on PostgreSQL stay where they are; nothing is copied to the server); then save the server address and press "Sign in". Entering the code shown on the screen on the approval page gives this computer its own token; while waiting the screen shows the time left and Cancel, and Try again after a denial or an expired code. Once signed in it shows the account, role, computer name, the start of the token, the server, how many tasks this computer holds, and a notice when the address differs from the signed-in server or the account is suspended, with "Sign out" (releases the tasks it holds) and "Sign out on this computer only" for when the server cannot be reached. Switching to another usage type always asks, and offers to sign out while signed in. `agent board` and `agent task` go to the server's HTTPS API; the server decides who acts and who may approve, and the app first checks the local modes' rules (only the claiming tab works on a task, only the root tab or a person approves or reopens). The token is kept only in `~/.config/octo/board-server.token` (owner-only), never in the config file, the screen, command results, logs or tab environment variables (a tab running as the same user can read that file; keeping it in the Keychain comes later). Features the server does not offer (clearing a board, `read --new`, sync, restore, Copy data, cleaning up old teams and others) are refused with a message saying so and hidden in Settings. Team status and its badges follow the server's change stream and re-read only the teams that changed (reconnecting with growing waits when the connection drops); reading on a timer stays as a slower fallback.
- Agent relay `agent run --worktree [name]`: a child agent works in its own git worktree (`<repo>/.bbarit/worktrees/<name>`) on a new branch `agent/<name>`, so several children no longer overwrite each other's edits in one folder, and the child is told to only commit on that branch and not to push, merge or switch branches. `agent status`, `agent list` and the notes typed into the parent show the branch, and the worktree folder is kept out of `git status` through the repo's `.git/info/exclude` (`.gitignore` is not touched). Outside a git repository no tab is opened and an error is returned; worktrees and branches are never deleted automatically.
- Agent relay `agent stop [terminalId | --children] [--close]` and a stop-team button in the top bar: interrupt one child agent or all of your children with the interrupt key a person would press (Esc for Claude and bbarit, Ctrl+C for shells and ollama). CLIs whose interrupt key is not confirmed (Codex, Gemini, …) get no key and the result says so; only `--close` stops them by closing the tab. Automatic input queued for that tab is dropped first, so a waiting note cannot set the child going again, and the tab and its output stay so you can continue with `agent send` (`--close` also closes the tab). The red stop-team button appears next to the bell and window-pin buttons only while a relay child it can interrupt is working; it stops every relay child that is working or waiting for input the same way and types nothing into the parent tabs. `agent run --worktree` now creates the worktree in the background in the app while `bbarit-ctl` waits up to 120 s.
- Agent relay safety limits and an audit log: so children starting children cannot fan out without end, `agent run` refuses past 6 live children per tab, depth 2 (grandchildren) or 12 relay agents in the app, creates no tab or worktree, and says which limit was hit and what to do (adjust with `agents.maxChildren`, `maxDepth` and `maxTotal` in the config file). Who started, messaged and stopped whom, and refused runs, are written one line each to `~/.config/octo/agent-relay.log` (only the first 120 characters of a prompt, rotated every 1 MiB) and shown by `agent log [--tail N]`; `agent status` and `agent list` show each child's depth.
- Agent relay `agent run --model <model> --effort <level>`: start a Claude child agent on the model (`haiku`, `sonnet`, `opus` or a full model name) and effort (`low`, `medium`, `high`, `xhigh`, `max`) you choose. These values come before the model and flags in Settings → Agent, stay the same when the tab is opened again to continue its conversation, and the app never switches that child's model because of a usage limit. A value with characters that are not allowed, or either option on a CLI other than Claude (Codex, Gemini, …), opens no tab and gives the reason in one line. `agent status` and `agent list` show the model and effort, and the bbarit-agents skill's lead mode has a default model table by kind of work (lookups on the smallest model, implementation and review on the middle one, the lead's own model only for the lead).
- Agent relay team board `agent board post|read|teams|clear`: one relay team (the tab that started the first agent plus every agent below it) now shares a board. Agents post findings, decisions, questions and done summaries (`--kind`, up to 2000 characters / 40 lines) and read it when they choose with `agent board read --new`, which shows only teammates' posts they have not seen yet, oldest first (it says when more are unread; the whole board can be filtered by kind, author or search text). A post is never typed into any tab, and the read output is headed as notes from teammate agents, not instructions. Child agents are told to read the board when they start and to post their results. Boards are stored in `~/.config/octo/agent-board.db` (SQLite, open it with `sqlite3`), keeping the latest 5000 posts per team; a board with no post or task change for 30 days is deleted when the app starts. Clearing a board (`agent board clear`) works only inside the team's root tab (refused when the calling tab is not verified).
- Agent relay team tasks `agent task add|list|show|claim|done|…`: the team board now has a task list next to it. Anyone adds tasks and the first tab to claim one (`claim`, or `--next` by priority) owns it, so two children no longer do the same work. A task moves from open → claimed ⇄ blocked → (review) → done, failed or cancelled, and every change is kept in its history (`show --history`). Finishing a task with a one-line summary and its branch, commit and check result posts a done note on the board automatically; a task can wait for others (`--after`), need another tab's approval (`--review`), and be retried a set number of times after it fails. The app holds a claim while its tab is open, hands it back as soon as the tab closes or its program exits, and if the app dies another tab can take it after about 5 minutes (`agents.board.leaseSeconds`, `renewSeconds`, `staleMinutes` in the config file). The root tab can pin a team-wide note with `agent board post --kind announce`, and posts can be linked to a task with `--task <n>`. Child agents are told how to claim and finish tasks. The board file is converted to the new format on first open with its data kept; app versions before this one do not open the converted file.
- Choose where the agent team board is stored (Settings → Agent → Agent team board): usage type "SQLite only" (default, a file on this computer), "Both (sync)" (works like SQLite only until the next update) or "PostgreSQL only" (several computers share boards on one server). It has PostgreSQL connection fields (host, port, database, user, SSL mode, schema), a password that is saved but never shown again (`~/.config/octo/agent-board.secret`, 0600, never in config.json), Test connection (server version, TLS, schema version, privileges and what to do next), "Create / upgrade tables" that shows the statements before running them, "Copy data" in a direction you choose that never deletes the source (into an empty board, or merging teams that are not there yet), "Clean up old teams" for the server that shows how many first and asks to confirm, and a status line. Connection fields change only when you press Apply, and the password is only sent to the server it was saved for. When the server cannot be reached only board commands fail with `team board unavailable: …` and the rest of the relay keeps working; it never silently falls back to SQLite. Tables are created only from the button. `BBARIT_BOARD_DATABASE_URL` (environment or `~/.config/octo/.env`) replaces the connection fields. Agents cannot read or change these settings through `config get|set`.
- Team status view (the gauge button in the top bar): the gauge overlay now has tabs [Team status | Dashboard] and remembers the last one. Team status shows one team's "Needs you" list (approve or reject a review with a required reason, retry a failed task, agents waiting for an answer, blocked and stale work), a state bar with counts and a 2-hour done trend, each agent's state and held tasks (click to go to its tab; nothing is typed), a task board grouped into five columns and a list (filter by state, agent, label, search), task details (body, result, dependencies, history, and approve, reject, retry, reopen, edit, cancel after a confirmation), an activity feed with a note box, and relay limit usage with the last hour of `agent run` refusals (time, limit and calling tab only, read from the audit log). What a person does is recorded with author "user", and a person never claims or finishes a task. The gauge button and project tabs carry a badge with the number of items that need you, and projects with a team get a Team status button next to the stop-team button. When the team board is unavailable the last snapshot stays, greyed, with Retry and Open Settings. The layout adapts to the window width (wide, medium, narrow). A Dependencies tab draws what waits on what (hovering or focusing a task lights its whole chain, arrow keys move between tasks, a click opens it) and switches to a collapsible list when there are too many tasks, the chain is too long, tasks wait on each other or the window is narrow. A Timeline tab shows all tasks against done over time and how long each task sat in each state (with the median time in review and blocked); every chart can be shown as a table. "Open in its own window" puts Team status in a small window you can pin on top; it follows the theme of the project that owns the team, and approving, rejecting and the other actions work there too. The getting-started guide has a Team status step.
- Agent team board sync (usage type "Both (sync)"): the board is written to this computer's file as before, and whenever the PostgreSQL server is reachable the app sends this computer's teams and receives other computers' teams every 30 s (2 s after a write). Board commands keep working offline, and changes made offline (deletions included) are sent once the server is back. Other computers' teams appear in Team status under "Other computers (read-only)": reading, search and history work, every write by an agent or a person is refused with "this team lives on <name>; it is read-only here", and they never count for the needs-you badges. Computers in "PostgreSQL only" cannot write a syncing computer's team either. Settings gains a "Computer name" field, the sync state (on, paused, offline, server busy, last sent and received, changes waiting, rows skipped, rows the server refused with the reason, last error), "Sync now" and "Remove other computers' teams" (only with sync off; asks first; removes them from this computer only), and the Team status Computers card shows the same state. When another computer already uses the name, the board file was copied to another computer, or this computer's name changed while its teams carry the old one, sync pauses and says what to do. Rows received from the server go through the same checks as local input; rows that fail are counted and not written. The PostgreSQL tables move to version 3, so with "PostgreSQL only" or "Both (sync)" press "Create / upgrade tables" in Settings once after updating.
- Agent team board sync, part 3: Settings "Restore my teams from the server" (for a new computer or a lost board file; it first shows how many teams, tasks and notes would come down and asks; when another installation holds the same name it is taken over only after confirmation and only if that installation has been silent for 15 minutes), notes for another computer's team (people and agents alike; the team's home computer turns them into numbered notes on its next sync, until then the activity shows "waiting to be delivered", and a refused note or one not taken for 7 days shows "not delivered"), and "Take over this team" in Team status for a team whose home computer is gone (only after its home has not synced for `agents.board.adoptAfterHours`, 24 hours by default, and after confirmation; two computers taking over at once cannot both succeed, and an old home that comes back finds its copy read-only, with the changes it made meanwhile reported and not applied). Notes for other computers' teams and taking over need PostgreSQL tables version 4: press "Create / upgrade tables" in Settings once (sync itself keeps working with version 3). A server rebuilt at the same address, or restored from a backup, is now noticed: the pull starts over and this computer's teams are sent again (shown once in Settings).
- Switch to Opus when the Fable limit is hit (Settings → Agent → Claude Code, off by default): when a Claude tab with no model chosen by a person hits the usage limit of the primary model (default `claude-fable-5-2`), the app closes the limit dialog with Esc, sends `/model opus` and then "Continue" so the refused request goes on. After the limit resets it sends `/model <primary>` while the tab is idle. The tab shows an "Opus · auto" badge with the reset time, and this survives an app restart. Tabs whose model was set in settings, flags or by a typed `/model` are left alone. When the optional usage file (`~/.claude/logs/model-usage.json`) shows the primary at 100 %, new tabs start on Opus too. Claude Code's `/model` also saves the model as the default for new sessions.

- Settings → Agent → "Agent team in tabs" switch (on by default): turned off, child agents opened as app tabs (`agent run`, `send`, `wait`, `stop`, `status`, `list`) and the team board and tasks (`agent board …`, `agent task …`) are refused with an `agents_disabled` error ("agent team is turned off…", telling the agent to do the work in its own tab) and nothing is typed into any tab. Notes waiting for parents are dropped and child tabs already open are left as they are (running children are not stopped, so the stop-team button stays for a person to stop them); the Team status tab (the gauge opens on Dashboard), the popped-out Team status window, project tab badges and the getting-started Team status step are hidden, and board sync pauses (board data and settings stay). Turning it back on restores everything without a restart. Claude Code's own subagents are not affected, and agents cannot read or change the switch through `config get|set`.
- Lead agent mode: when a Claude tab's prompt contains "리드 에이전트로 진행해줘" (change it under Settings → Agent → Agent team, "Lead agent phrase") or "proceed as the lead agent", the app adds lead-mode context to that request, and the tab splits the goal into tasks, starts and runs child agents (implementers in their own worktrees, a tester, a reviewer that is a different agent), gates the work on checks and approval, and reports back. You only state the goal. It pushes, opens PRs or merges to main only when asked, and adds nothing while "Agent team in tabs" is off or the app is not running. The phrase is one line of 2–60 characters, agents cannot change it, and the prompt is never sent to the app.
- Agent team pull model: `agent task claim --next --label <role>` (repeatable or a comma list) claims only tasks carrying one of those role labels (same order and exit code 4 when nothing is ready). Lead agent mode now works this way: the lead adds tasks with a role label (`impl`, `test`, `review`, …) and starts one child per role, and the children claim work themselves, record results, submit work that needs review and take the next task while waiting for the lead to approve or reject (on a rejection they read the reason, fix and submit again). The bundled skill gains a "Working from the list" section.
- A "Runner" block in the board server settings: set the path of the runner for a board server (a separate program you install and sign in with in a terminal; the path is checked as a real executable when you save) to see whether it runs, its name, account, connection, start time, the workers (idle, busy, at most, suggested at most) and any usage-limited product, and the list of workers (state, task, product, since), with Start, Stop and Refresh. The state is read only while the block is on screen, never twice at once, with longer waits when the program is slow; a missing program, a program that cannot be run, not being signed in (the program's own words), unexpected output and a timeout are shown as such. The runner runs apart from the app, so it keeps running after the app quits; its output goes to `~/.config/octo/run/board-runner.log` (readable only by you). With no path the block only explains in one line what a runner is. Not on Windows yet.
- Per-agent usage in Team status: each Claude agent shows one line with its requests so far, the size of its conversation now, the tokens it has used (input, cache write, cache read and output on hover) and how many times the conversation was compacted, with a team total above the list ("n of m agents counted" when some cannot be read). Tabs that are not Claude, or whose conversation is unknown, say "usage not available" instead of 0, and helpers a tab starts inside itself are not counted yet. The numbers are read only while Team status (or its own window) is open, about every 15 s, and agents started with `agent run --model/--effort` show that model and effort next to their name.

### Changed

- The right-side prompt panel can be resized by dragging its left edge (drag left to widen, right to narrow; 240 to 720 px and never more than 60% of the window). The width is kept across app restarts, and double-clicking the edge resets it to the default 300 px.
- Agent team skill (bbarit-agents): a child agent does one task and stops. The lead sizes tasks to finish in about 40 requests, reads a finished child's result from the task summary (`agent task show`) instead of its screen (`term read`), and once the summary and check result are on the board closes that tab and gives the next task to a new child. An empty summary is asked about once before closing, and a worktree child is closed only after its work is committed. This is a wording change to stop long-lived agents from using most of the usage; the app itself behaves as before.
- Agent team skill (bbarit-agents): at the end of a milestone, or once the lead's conversation has been compacted, the lead closes all its children and posts a checkpoint file to the board: what is done, decisions and their reasons, the person's decisions (in their own words, dated), the rules to keep, what is next, open questions, and where branches and files are. The person opens a new Claude tab and pastes the one line the lead gives; the new lead reads only that checkpoint, repeats the person's decisions and rules back, starts work only after the person clearly confirms, and then the person closes the old lead tab. This is a wording change; there is no single command for it yet.
- To move the internal database (SurrealDB) to a newer version with security fixes in the next update, the app now leaves a backup of stored data (settings, projects, skills and more) in `~/.config/octo/bbarit.db.export/` on every start (only the latest copy is kept; the existing database is left as is). The backup is written in the background a few seconds after start, so it does not slow startup, and the app works as usual if it fails. A store with no data never overwrites an earlier backup that holds settings.

### Fixed

- Automatic input (relay notes, remote messages, scheduled runs and the like) no longer presses Enter when an approval prompt opens after the text was pasted, so that Enter can no longer answer the prompt. The text stays unsent in the input box and is not pasted again. Buttons the user clicks work as before.
- Text left in the input box by such a prompt: once the prompt is answered and nobody has typed for 3 seconds, the app presses Enter once to send it (it is never pasted again). Other automatic input that arrives meanwhile waits and is sent separately instead of being glued to it, and typing into that tab while no prompt is open counts as taking it over, so it is not sent automatically. No Enter is pressed when the agent has ended (a shell prompt shows) or the tab's status cannot be confirmed. Telegram, Discord, Slack and scheduled runs first say "sent once the prompt is answered" instead of "not sent", then report whether it was sent. The dev/review harness waits for it to be sent instead of stopping.
- Terminal copy: text selected by dragging some time ago no longer returns to the clipboard. While a selection stayed on screen, any click in the app copied it again over whatever was copied since, and Cmd/Ctrl+C or a right-click just after a program that owns the mouse (such as Claude Code) had copied something put a much older selection there instead. A selection is now auto-copied once, when it changes, and is forgotten when it is cleared.
- Agent tab status dot: right after a program such as Claude Code starts in a tab and before it reports its state, screen repaints alone no longer turn the dot green (working). The app also keeps the last 30 status events per tab for troubleshooting.
- When Claude Code's Enter is rebound to newline (`chat:newline` in `keybindings.json`), agent relay briefs, `agent send`, notes and other automatic input were only pasted into the input box and never submitted. Claude tabs now get the submit key configured in Claude Code (Shift+Enter or Cmd+Enter). When that key also dismisses the autocomplete menu, input that starts with `/` or ends with an `@` mention gets a second press so it really runs. If submit is bound only to a key the app cannot send, `agent run` and `agent send` show a warning.
- Agent team board (file on this computer): when several connections opened a new board file at the same moment, one of them could fail at once with "database is locked" instead of waiting. Switching the file to WAL mode now retries while it is busy, for up to 5 seconds like every other write.
- Team status: the "Agents" number in the summary at the top now counts the same agents as the Agents list below (the lead and all its relay children). It used to leave out the lead and closed or finished tabs, so it looked smaller than the list. A team whose children were started with `agent run` now also appears in the team picker and shows its Agents list before the lead posts a task or a note to the board (it used to show "No agent team in this project"); such teams also count for the project tab badge and the Team status button.
- A new "Claude" tab no longer picks up the conversation of a relay child agent (`agent run`) that ran in the same folder. When the most recent conversation belongs to a child, or is the own conversation of another open tab ("Claude (new session)" included), the tab resumes the most recent conversation that is not, or starts a new one when there is none. Child conversation ids are kept in `~/.config/octo/claude-child-sessions.json`, so they are skipped after the child tab closes or the app restarts. A child with no record (started before this version) is recognised by its first message being the brief `agent run` types (`<bbarit from="…" reach="…">`), for the 32 most recent conversations.

### Security

- The agent relay now checks which tab is calling: every tab gets its own token (`BBARIT_TERM_TOKEN`), and `agent run`, `send`, `wait`, `status`, `list` and `stop` accept a caller tab only when its token matches. One tab can therefore no longer act as another tab by passing that tab's id with `--caller` or an environment variable (so the agents it starts are not linked to that tab or counted against that tab's limits), and `--caller <id>` alone no longer works (that tab's token is needed too). Requests sent without a caller (for example `agent stop <childId>`) work as before. Tabs opened before the update keep working while they still run in the PTY holder; otherwise open the tab again. Refused calls are written to the audit log. This does not stop a malicious program running as the same user.
- Dependency security update (part 1): Rust dependencies moved to versions that fix known vulnerabilities (lockfiles only, no code change). Advisories reported by the security audit dropped from 60 to 19 for the app and from 30 to 9 for the embedded agent. The rest need newer versions of the libraries that pull them in and follow separately.
- Dependency security update (part 2): the library the embedded agent uses for WebSocket connections (Codex responses, Gemini music generation) moved to a version that uses the fixed TLS library. The intermediate certificate with a known private key, which allowed intercepting connections, is now rejected on this path too. Advisories reported by the security audit dropped from 19 to 12 for the app and from 9 to 2 for the embedded agent.
- Dependency security update (part 3): SQLite and rsa. The SQLite library shared by the app and the embedded agent (rusqlite 0.43, bundled SQLite bindings 0.40) and the database connection library (sqlx 0.9) were upgraded so the bundled SQLite C library carries the fix for a known vulnerability (CVE-2026-119375), and the RSA library the embedded agent uses to sign Google service-account sign-ins moved to 0.10, which fixes a timing side channel that could leak the private key. MySQL connections still support the RSA password exchange for servers without TLS. Advisories reported by the security audit dropped from 12 to 10 for the app and from 2 to 0 for the embedded agent.
- Dependency security update (part 4): Tauri 2.12 and the auto-update plugin. Tauri, the framework the app is built on, moved to 2.12 and the auto-update plugin to 2.14, and the other Tauri plugins it uses (shell, dialog, opener, clipboard, notification, single instance, process) and the interface's Tauri packages moved to the matching versions. The zip library used to unpack update files moves to 9.x, which fixes six known vulnerabilities. Advisories reported by the security audit dropped from 10 to 4 for the app.
- Dependency security update (part 5): screen capture on Linux and Windows. The unmaintained screen capture library (screenshots) was replaced by its successor xcap 0.10. The XML library on the Linux Wayland path no longer carries two known vulnerabilities, and with several displays the primary one is captured. macOS keeps using the system capture tool. Advisories reported by the security audit dropped from 4 to 2 for the app; the remaining two (SurrealDB) go away in the next update, after the data has been moved.

## [1.1.71] - 2026-11-13

### Added

- Window pin: new buttons next to the bell in the top bar. The pin keeps the main window above other windows, and while it is on the app's other windows (guide, tool windows, detached terminals) stay on top too so they never open behind it (the desktop pet is unchanged). On macOS a stacked-windows button also makes the main window follow you to the desktop (Space) you switch to (it is on one desktop at a time and arrives behind that desktop's windows; turn the pin on as well to keep it in view while you move). Both are off by default, stay as you left them after a restart, and are also under Settings > Terminal > Window.

## [1.1.70] - 2026-11-12

### Added

- Move between screen regions by keyboard: F6 moves focus through the top bar, toolbar, project list, sidebar, editor, terminal header and tabs, terminal, right quick-command buttons, open panel, prompt library and bottom status bar, and Shift+F6 goes the other way. It works inside a terminal, so you can leave a terminal without the mouse, and each region puts focus back where you last were (or on the selected project or tab). Once you leave, the terminal no longer pulls focus back; clicking it, F6 back into it, a hint pick, a project/tab switch shortcut, or Enter/Space on a project or terminal tab returns to it. Tab walking the screen skips terminal inputs (Tab inside a terminal still completes in the shell). On Mac laptop keyboards you may need Fn+F6. The keys are listed in Settings > Shortcuts; while the feature is on F6 is not passed to terminal programs, and switching it off there sends F6 / Shift+F6 to the terminal as before (mc, htop, nano).
- “Codex (new session)” in the add-AI-terminal menu and the command palette. Even with "Resume Last Session" turned on in Settings, this tab never picks up the folder's latest Codex conversation (`codex resume --last`); it always starts a new one, and tabs are named like “Codex (new session) 1”. After an app restart the tab starts a new conversation again (unlike Claude, Codex offers no way to pin a session to a tab and resume it). Codex child tabs started by the agent relay start the same way, so they no longer pick up the parent's conversation.

### Fixed

- After changing the terminal font size or the window size, Claude Code's status line and bottom lines could stay blank until Ctrl+L. They now redraw.
- Starting with this version, folder access permissions (Documents, Desktop, Downloads) survive app updates. Until now macOS forgot them on every update, so terminals in `~/Documents` failed with `Operation not permitted`. The first update onto this version asks for the permission once more.
- Hint mode: on small icon buttons (the toolbar and the terminal pane buttons) the label box now sits centred just below the button (above it when there is no room) instead of covering the icon, so you can tell which button each label belongs to.
- AI tool tabs no longer print a false "CLI not found" message when the tool is installed but exits with an error (for example when it cannot read the current folder). The message now appears only when the tool is really not installed, and the tool's own error stays visible.
- Hint mode: picking the terminal layout, Office or tool (☰) menu now puts keyboard focus inside it. Arrow Up/Down and Home/End move between items, Enter/Space choose, and Esc closes the menu and returns focus to the terminal you were using. Keys pressed while the menu is open no longer reach the terminal.
- In confirmation dialogs, Enter no longer confirms while the Cancel button has focus. When a dialog opens, focus now moves to one of its buttons (Cancel for actions that cannot be undone, such as deleting; otherwise the confirm button); Enter and Space press the focused button, Tab stays inside the dialog, and Esc cancels. When the dialog closes, focus goes back to where it was (usually the terminal).
- In the tabs view, the Tab key no longer moves into the input and buttons of terminal tabs that are not on screen. Tab now only visits the terminal you can see.
- The Tab key now moves through the top toolbar in the order the buttons appear on screen, left to right. Before, it jumped around, starting at the hide-toolbar button on the far right. The button layout is unchanged.

## [1.1.69] - 2026-11-12

### Added

- Keyboard hint mode: press ⌘J (Alt+J on Windows/Linux) and a yellow label appears on projects, terminal tabs, terminal panes and panel/view switches (sidebar, editor and terminal show/hide, view modes, toolbar panel buttons, settings and similar); type the label to go there. Picking a terminal pane puts the cursor in that terminal. Ordinary action buttons such as close or delete get no label. With many targets some labels are two characters; Backspace removes one, and Esc or the same shortcut closes hint mode and returns focus to the terminal. Works while the Korean input method is on; Settings > Shortcuts picks the style (raised, flat, dark, colour by kind) and size (small, normal).

### Changed

- The next/previous project shortcuts (⌘⇧] / ⌘⇧[, plus Ctrl⇧] / Ctrl⇧[ on macOS) now follow the project list as shown on screen instead of most-recently-used order. Next is the project below (to the right in the top tabs), previous the one above, wrapping around at the ends; projects inside a collapsed group are skipped. The project number shortcuts (Ctrl+1~9 on macOS, Alt+1~9 on Windows/Linux) use the same on-screen order.

### Fixed

- Programs running in a terminal no longer keep drawing for the old column count right after the terminal font size changes, and the shell prompt no longer moves down a line (leaving blank lines behind) each time the font gets bigger or the window gets narrower. The new size is sent to the terminal immediately and the prompt stays in place.

## [1.1.68] - 2026-11-11

### Added

- The bottom status bar shows the selected project folder's disk size (DISK). It is measured once when you select the project; click it to measure again. The order is now CPU, MEM, DISK.

### Changed

- The bottom terminal strip (branch and change count per terminal) is now hidden by default. Turn on "Show bottom terminal strip" under Settings > Terminal > Display to bring it back; while it is off, git status is not read for it.
- The left project list now uses compact single-line rows so more projects fit on screen. The folder path moved to the row's hover tooltip, and the favorite, edit and close buttons appear on hover (favorite projects always show a star before the name).
- The left project list can be resized between 180 and 520 px by dragging its right edge, and the width is remembered across restarts. Double-click the edge to return to the default 260 px.
- Quick command buttons moved from the bottom bar into a button strip on the right side of each terminal, which never covers terminal text; full-screen TUIs (such as Claude Code's full-screen mode) also get the unused scrollbar space for text. The order is clear input, clear all input, rerun, clear terminal, then your own buttons, and they run in that terminal. Buttons with an empty command are hidden, and clear input has a new backspace icon.
- The last-command display moved from the top of the terminal (yellow text that covered terminal output) to the left of the bottom status bar. It shows the selected terminal's command, shortened when long, with the full command on hover.

### Fixed

- The last-command display (bottom bar, terminal tabs) no longer joins several inputs or shows startup commands and automated input. Shells show the line run with Enter; agent tabs (Claude and others) show the prompt actually submitted, whichever Enter key submits it, and text cleared without sending is dropped.
- The whole app no longer freezes when a very large repository (hundreds of thousands of files) is the selected project: the git status shown under the terminals kept running `git status` without pause. Git commands no longer block the thread that draws the window, terminal tabs in the same repository share one status read, and refreshes (terminal git status and the Git panel) only run again after the previous one finishes, waiting longer on slow repositories (up to 60 seconds). Reading the status no longer takes Git's lock file, so staging or committing does not fail with "index.lock" errors.

## [1.1.67] - 2026-11-08

### Added

- On a fresh install a getting-started guide opens so you can learn by doing: opening a project, AI terminals, status dots, keep running, Git and the desktop pet. The first launch after an update shows what is new, and both can be reopened from the Help menu at any time.

### Changed

- The macOS menu bar (app, Edit, Help) follows the language chosen in settings (Korean/English).

## [1.1.66] - 2026-11-07

### Fixed

- Pressing the update button no longer shows the "work will be interrupted" warning while the PTY holder is on. With the holder on, work continues across the update, so it updates right away; the warning only appears when the holder is off.

## [1.1.65] - 2026-11-07

### Added

- Added this changelog (CHANGELOG.md); the release page also shows that version's changes above the install guide.
- A button at the top right of the Git popup (next to refresh) opens the selected project's repository page (GitHub, GitLab, Bitbucket and more) in the browser.
- The terminal sends Cmd+Enter separately from Enter. Claude Code can use `cmd+enter` as its send key (works during Korean input too).

### Changed

- Every release also uploads a DMG without the version in its name (`BBARIT-Terminal-Source_aarch64.dmg`), so the README download link always points to the latest version.

## [1.1.64] - 2026-11-07

### Added

- Desktop pet: minimize or close the app window and a small pixel octopus wanders your desktop. It walks, sits and sleeps; you can drag it or pin it in place, and its right-click menu opens the app, pins, hides or quits.
- The pet shows the state of Claude and Codex tabs. It pulls out a laptop while working, says "done" when a task finishes, and waves with a speech bubble when approval is needed. Clicking the bubble or double-clicking the pet opens that tab.
- The pet's outfit and effects change with the seasons (petals, sunglasses, autumn leaves, scarf and snow) and special days (Pepero Day, Valentine's Day, White Day, Halloween, Christmas).
- Settings turn the pet on or off and choose its character and movement (wander/stay put). The weather display is off by default and asks for location permission when turned on.
- Put your own character in `~/.config/octo/characters/<id>/character.json` to use it as the pet.
- Help → Character Tour shows every look of the pet in turn.

### Changed

- On macOS the window's close (red) button hides the window instead of quitting. Click the Dock icon or double-click the pet to open it again.

### Fixed

- Fixed the window flickering when hovering a theme swatch in the edit-project window (left over in 1.1.63).

## [1.1.63] - 2026-11-06

### Fixed

- Fixed the whole window shaking and its border colour flickering when hovering the font or theme buttons in the new-project and edit-project windows.

## [1.1.62] - 2026-11-05

### Added

- Choosing "Custom" as the project font opens a list of installed fonts that you can search and preview.
- When reopening the app restores terminals slowly, a "Waiting for terminal recovery…" notice appears.

### Changed

- The default font prefers FiraCode Nerd Font Mono and falls back to the bundled Fira Code when it is not installed.
- Terminal recovery text (restored marks, the exited banner, notices and more) is translated into 8 languages.

### Removed

- Removed the GitHub star request popup in the bottom right corner.

### Fixed

- Fixed a project font set to "Custom" not being applied. Separate windows (agent terminals and others) use the custom font too, and a missing font falls back to the default.
- Fixed the app starting again when "Quit and End All Terminals" was pressed during an update restart.

## [1.1.61] - 2026-11-05

### Added

- Terminals keep running when you quit or update the app, and even when it crashes (default on macOS and Linux). Reopening reattaches to the running shells and Claude work; tabs that ended while the app was closed are marked "Exited", and Enter restarts the shell.
- Added "Quit and End All Terminals" to the menu. A normal quit leaves terminals running.
- Settings gained a switch for this behaviour and a status line, and a one-time notice explains it. Windows keeps the previous behaviour.

### Changed

- Agent relay parent and child tab links survive reopening the app, and completion notices are no longer duplicated.

## [1.1.60] - 2026-11-03

### Added

- Agent relay: a Claude tab can start other agent tabs in the same project with `node "$BBARIT_CTL" agent run|send|wait|status|list`, hand them work, and get a one-line notice back when they finish or get stuck. Child Claude tabs keep their own conversations.
- Claude tabs remember their own conversation. With "Resume last session" on in settings, the tab returns to that conversation next time (following it across `/clear` and `/compact`). Your `~/.claude/settings.json` is never touched.
- Closing a tab (or quitting the app) also cleans up background processes started from that tab. Resident programs such as tmux, pm2, Docker and ollama are left alone; start anything that must outlive the tab with `env -u BBARIT_TERM_SCOPE`.
- Pressing update while an agent tab is working or waiting for approval lists the work that would be interrupted and asks once more.

### Changed

- Input that buttons send to the terminal (prompt library, skills, saved commands and more) is also queued so it never mixes with other input.
- Claude config folders moved with `CLAUDE_CONFIG_DIR` are recognised (when the variable is visible to the app or set in `~/.config/octo/.env`).

### Fixed

- Fixed conversation history of Claude tabs not being saved when the app was started from inside Claude Code.
- Fixed tabs still showing "working" or "waiting for approval" after returning to the shell prompt.

## [1.1.59] - 2026-11-02

### Added

- Claude tab status: tabs, the sidebar and the project list show whether Claude is working, finished, or waiting for approval or an answer (Claude Code 2.1.295 or later). Approval requests always notify; finished work notifies only when you are looking elsewhere.

### Changed

- Input the app sends on its own (scheduled jobs, messenger integrations, `bbarit-ctl` and more) waits until you have stopped typing for 3 seconds and is held while Claude waits for approval. `bbarit-ctl term write` waits up to 40 seconds and `--force` sends right away.

## [1.1.58] - 2026-10-28

### Fixed

- Fixed full-screen TUIs (such as Claude Code's full-screen mode) jumping a long way on a small trackpad movement. A mouse wheel scrolls once per notch.

## [1.1.57] - 2026-10-22

### Added

- Per-project GitHub accounts: terminal tabs open with the `gh` account that matches the repository owner, so work and personal repositories work side by side without `gh auth switch`. Organization membership is detected and remembered automatically.
- The pencil button in the sidebar and the right-click "Edit project" change a project's path, name, theme, font and GitHub account.

### Changed

- Opening a new terminal tab no longer freezes the app.
- The Local/SSH buttons show which one is selected.

## [1.1.56] - 2026-10-21

### Changed

- The toolbar image button shows an outlined picture icon instead of a filled square.

## [1.1.55] - 2026-10-21

### Added

- Added a "Clear all input (all lines)" button below the existing clear-input button to wipe a multi-line prompt at once. Shell tabs and the like still clear a single line.

### Fixed

- Fixed Ctrl+E/Ctrl+U typing the letters `e`/`u` in the built-in bbarit agent's API key entry and picker screens.

## [1.1.54] - 2026-10-21

### Added

- Dashboard button: opens your own dashboard inside the app from the toolbar (also in the tools menu). Change its address in Settings > Hub or the dashboard address bar (default `http://localhost:3000`) and close it with Esc. The dashboard page is isolated so it cannot control the app.

### Changed

- Dropping files on a terminal types only the quoted paths and a space, without pressing Enter. Dropping an image on a bbarit agent tab attaches it as `@path`.

## [1.1.53] - 2026-10-21

### Changed

- Reordering projects works like kanban cards: the item follows the pointer, its old spot stays as a dashed outline, and it slides into the new spot when dropped. No text gets selected while dragging.

### Fixed

- Fixed files dragged from Finder onto a terminal doing nothing.

## [1.1.52] - 2026-10-20

### Added

- Added a "Claude (new session)" tab to the new terminal menu and the command palette. Its conversation never mixes with other Claude tabs in the same project and continues after reopening the app.
- Dragging the project list or the top tabs to reorder them pushes neighbouring items aside to show where the item will land.

### Changed

- `bbarit-ctl` and `tauri-dev-screen` connect to the installed fork app (`com.bbarit.terminal.source`) first and fall back to the original author's app.

### Fixed

- Fixed Claude tabs ending with "No conversation found" when "Resume last session" was on in a project where Claude had never run.
- Fixed the drop position of files dragged on macOS being miscalculated.

## [1.1.51] - 2026-10-20

The first release of this fork, based on the original author's `v1.1.50`.

### Added

- Fork-only auto-update: new versions come from GitHub Releases signed with the fork's own key, and install only when you press the update button.
- The server address, product notices (`off` turns them off), lounge and release repository can be changed at build time with `VITE_BBARIT_*` environment variables.

### Changed

- Moved the design server ports to 19985/19986 and the default collaboration port to 19990 so they no longer clash with the development bridge (19981).

### Security

- The local bridges (19980/19981) and the design server reject requests from origins other than the app's own screens. Before, any web page open in a browser could ask the app to run shell commands or write files.
- The app-control WebSocket rejects connections from browser web pages and external hosts, so a web page cannot run scripts inside the app.
- A Content Security Policy (CSP) on the app's screens blocks loading remote scripts.
- Git commands no longer accept branches, remotes, paths or URLs that look like options, and PM2 app names and SSH user/host input can no longer inject command arguments.
- The built-in agent reads `.mcp.json` and `.bbarit/models.json` only in trusted projects, and `/trust no` takes precedence over the app's auto-approve run option.
- Updated or replaced dependencies with known vulnerabilities and removed unused ones.

[Unreleased]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.74...HEAD
[1.1.74]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.73...v1.1.74
[1.1.73]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.72...v1.1.73
[1.1.72]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.71...v1.1.72
[1.1.71]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.70...v1.1.71
[1.1.70]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.69...v1.1.70
[1.1.69]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.68...v1.1.69
[1.1.68]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.67...v1.1.68
[1.1.67]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.66...v1.1.67
[1.1.66]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.65...v1.1.66
[1.1.65]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.64...v1.1.65
[1.1.64]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.63...v1.1.64
[1.1.63]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.62...v1.1.63
[1.1.62]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.61...v1.1.62
[1.1.61]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.60...v1.1.61
[1.1.60]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.59...v1.1.60
[1.1.59]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.58...v1.1.59
[1.1.58]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.57...v1.1.58
[1.1.57]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.56...v1.1.57
[1.1.56]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.55...v1.1.56
[1.1.55]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.54...v1.1.55
[1.1.54]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.53...v1.1.54
[1.1.53]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.52...v1.1.53
[1.1.52]: https://github.com/bluelang1/bbarit-terminal-opensource/compare/v1.1.51...v1.1.52
[1.1.51]: https://github.com/bluelang1/bbarit-terminal-opensource/releases/tag/v1.1.51
