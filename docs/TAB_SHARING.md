# Sharing a tab (view only)

Let somebody watch an agent tab in their browser. They see the screen, the agent's status and the
requests sent in the tab. They cannot type, approve or click anything in it. How it is protected
is in [SECURITY.md](../SECURITY.md), section "Tab sharing".

## How to use it

1. For guests on another computer, install `cloudflared` (macOS: `brew install cloudflared`).
   It makes the internet address. Guests install nothing. Without it a tab can still be shared
   with "This computer only".
2. Right-click the tab of a running agent and choose **Share this tab…**.
3. Read the warning, type the guest's name and press **Create**. Make one invite per person, so
   that you can disconnect one without the others.
4. Send the guest the **link** and the **token**. Sending them in two different ways is safer.
5. The guest opens the link in a browser and enters the token.

While a tab is shared, a bar below its terminal shows how many guests are connected, and the
status bar shows how many tabs are shared. **Manage invites** in the bar, or **Manage invites…** in
the tab's right-click menu, opens the list of invites again.

| To | Do this |
| --- | --- |
| remove one guest | **Disconnect** next to the invite. The connection is cut right away and the token stops working. With the last invite the share ends too. |
| end sharing | **Stop sharing** in the bar or the dialog, or close the tab. All its links and tokens stop working. |
| start again after a pause | **Start again** (or **Reconnect**) in the bar, then send the new link. The tokens stay the same. |

## What guests see

- Everything the tab shows, **including output from before you started sharing**.
- The agent's status and the requests sent in the tab, also earlier ones.
- **Nothing is hidden.** A password, a token, an environment variable or a file's contents that
  appears on the screen is visible to every guest. Look at what is on the screen, and further up,
  before you invite somebody.
- The display name you set in the dialog.

They see no other tab, and nothing of the app around the terminal.

### What guests can do on their page

Guests cannot type into the tab or approve anything. On their own page they can:

- **Text size**: `−` / `+` change it by 1 px, and the menu between them has small (11), normal
  (14), large (18), "fit automatically" and "show the whole terminal". Keys `+`, `-`, `0`.
  On a phone two fingers zoom, and one finger moves the terminal.
- **Request history**: open and close it (`h`), drag its edge to resize it, search, expand a long
  request, copy one, and switch between newest first and oldest first. On a phone it is a sheet
  from the bottom that can take half or all of the height.
- **Full screen** (`f`, where the browser allows it), **light / dark / system theme**, **keep the
  screen on**, and **copy the selected text** of the terminal.
- `?` lists the keys (on wide screens).

These choices are saved in the guest's browser only. The invite token is never saved there.

## When a tab can be shared

Only while an agent runs in it. To start sharing, or to start again after a pause, both of these
must be true:

- The agent reports its status to the terminal (OSC 7501, see
  [AGENT_STATUS_OSC7501.md](AGENT_STATUS_OSC7501.md)). Claude Code does so from version 2.1.295.
- On macOS and Linux: a program is in the foreground of the tab's terminal, not the shell.

So a plain shell and an agent without such reports cannot be shared. Neither can

- a tab whose shell runs with job control off (`set +m`), because the app cannot tell its programs
  from the shell, or
- a tab whose shell was replaced with `exec`, for example `exec claude` or `exec tmux`. The program
  then is the tab's own process, and looks like its shell to the app.

A share **pauses** by itself, and guests are cut off, when

- the agent quits, crashes, is killed or is suspended with Ctrl-Z, and the tab shows the shell,
- the app cannot tell whether an agent is still running: no report is there 3 seconds after the
  start, five looks at the terminal in a row fail or get no answer (macOS and Linux), or the app
  lost the background process that keeps the terminal,
- the app restarts, or
- the tunnel breaks (this pauses only the shares that use it).

Nothing starts again by itself.

The app looks once a second whether the shell is in the foreground, and pauses when it is there
twice in a row. **Guests may see about 1 to 2 seconds of the shell before that.** An agent that
says itself that it quits is often noticed sooner.

What the app does **not** notice:

- **Another program that you start by hand in the shared tab**, such as vim, ssh, tmux or a second
  shell. If it follows the agent so quickly that the app does not find the shell twice in between,
  guests go on watching, and see that program. An agent that you started inside a second shell
  quits back to that shell, which is not noticed either. The same goes for a second shell or tmux
  that your `.zshrc` starts without `exec`: to the app it is a program in the tab, not the tab's
  shell. End the share before you use the tab for something else.
- **After an agent was killed, what the tab shows next.** A killed agent does not take its last
  report back. If the shell has no prompt marks, a tab that shows another program by then can be
  shared anew, as if the agent were still there.
- **On Windows, an agent that is killed.** There the app relies on the agent's own reports, the end
  of the terminal's process and the shell's prompt marks
  ([SHELL_PROMPT_OSC133.md](SHELL_PROMPT_OSC133.md)). Without any of these, guests see the shell
  until you stop sharing.

If you close the tab or stop sharing while the internet address is still being made, `cloudflared`
is stopped at once. Only while the app is still looking for the `cloudflared` program (it may have
to ask your login shell) does that wait until the search is over. Nobody can watch in the meantime.

## Limits

- 64 guests at once over all tabs, 20 invites per tab.
- One connection per invite. When the same invite connects from another place, the earlier
  connection is closed.
- The internet address is a temporary Cloudflare one. It changes with every new tunnel.
- The tokens you see in the dialog are gone after a restart of the app; the ones your guests
  have still work.

## Troubleshooting

| What you see | Why, and what to do |
| --- | --- |
| "cloudflared must be installed" | Install it, then press **Check again**. The app looks in the usual install folders, in `PATH`, and asks the login shell. |
| "No internet address came in time" | cloudflared got no address within 40 seconds. Check the internet connection and whether a firewall blocks it, then try again. |
| "Sharing: connection lost" | The tunnel broke. Press **Reconnect** and send the new link. |
| A guest's link stopped working after a restart | Every new tunnel has a new address. Press **Start again** and send the new link; the token stays the same. |
| "The app cannot tell whether an agent is running in this tab" | The agent has sent no status. Update Claude Code to 2.1.295 or newer. If you have that, send the agent a message and try again. |
| "Sharing paused: cannot tell whether an agent is running" | The app did not see the agent quit, but has no sign of it either. If it is still running, press **Start again** and send the new link. If that is refused, send the agent a message first. |
| "A tab can be shared only while an agent is running in it" | The tab shows its shell, the agent is suspended (type `fg`), job control is off in the shell, or the agent was started with `exec`. Start the agent in a normal shell, then try again. |
| "Another program uses the port for sharing" | Port 19995 (19996 in development builds) is taken, for example by a second copy of the app. Quit that program. |
| "The web page for guests is not built" | Development builds only: run `npm run build:share` once. Release builds contain the page. |

## Where it lives in the code

`src-tauri/src/share/` has the server, the tunnel, the rules about who may watch and the look at
the terminal's foreground (`foreground.rs`); `src/share/host/` the dialog, the bar and the check of
the agent's reports; `src/share/guest/` the page guests
open.
