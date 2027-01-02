# Sharing a tab

Let somebody watch an agent tab in their browser. They see the screen, the agent's status and the
requests sent in the tab, and they can chat with you. They cannot type into the tab unless you
[let them send requests](#letting-guests-send-requests), and they can never approve or click anything
in it. How it is protected is in [SECURITY.md](../SECURITY.md), section "Tab sharing".

## How to use it

1. For guests on another computer, install `cloudflared` (macOS: `brew install cloudflared`), or
   press **Install** in the dialog of step 2 ([below](#installing-cloudflared-from-the-dialog)).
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
| hide the tab for a moment | **Pause** in the bar. Guests are cut off and told that you stopped sharing for now. The invites and their tokens stay. |
| start again after a pause | **Start again** (or **Reconnect**) in the bar. The tokens stay the same. An internet link is a new one: send it. In the private network and on this computer the link stays the same, with **My own certificate** as long as its host name does. |

## What guests see

- Everything the tab shows, **including output from before you started sharing**.
- The agent's status and the requests sent in the tab, also earlier ones.
- **Nothing is hidden.** A password, a token, an environment variable or a file's contents that
  appears on the screen is visible to every guest. Look at what is on the screen, and further up,
  before you invite somebody.
- The display name you set in the dialog.

They see no other tab, and nothing of the app around the terminal.

### What guests can do on their page

Guests cannot approve anything, and can send requests only while you allow it. On their own page they
can:

- **Chat** with everyone in the share, or with you alone ([below](#chat)).
- **Text size**: `−` / `+` change it by 1 px, and the menu between them has small (11), normal
  (14), large (18), "fit automatically" and "show the whole terminal". Keys `+`, `-`, `0`.
  On a phone two fingers zoom, and one finger moves the terminal.
- **Request history**: open and close it (`h`), drag its edge to resize it, search, expand a long
  request, copy one, and switch between newest first and oldest first. On a phone it is a sheet
  from the bottom that can take half or all of the height.
- **Full screen** (`f`, where the browser allows it), **light / dark / system theme**, **keep the
  screen on**, and **copy the selected text** of the terminal.
- **Style**, under the theme in the settings menu: **Calm** (the first one, in the colours of the
  terminal) or **Comic** (heavy lines and drawn parts), each with every theme.
- **Terminal colours**, under the style: **Match the theme** (the first one), **Dark** or **Light**;
  colours a program sets itself are not replaced; text may be darkened to stay readable.
- `?` lists the keys (on wide screens).

These choices are saved in the guest's browser only. The invite token is kept there only until the
browser tab is closed.

## One invite for several people

A personal invite is for one person, and you give the name. Under **Common invite** in **Manage
invites** you can also make one link and one token for several people. They can all be connected at the
same time: 10 at first, and you can set 2 to 50.

Guests of the common invite type their own name when they come in. **Nobody checks these names**, so
they are marked "chose this name themselves" wherever they show. If a name is in use already, a number
is added. A few names, such as "host", "admin" and your own display name, are refused. If it matters
who sent a request, make an invite for each person instead.

| Button | What happens |
| --- | --- |
| **New token** | Everybody who came with the old token is disconnected, and it stops working. |
| **Turn off** | The same, without a new token. Personal invites stay. If there are none, the share ends. |
| **Let new people in again** | Shown after somebody was removed or blocked, see [below](#blocking-and-removing-somebody). |

If everyone may send requests, each of these three changes that to **Only people with a personal
invite**, and so does making a common invite where there was none: other people can come in than when
you allowed it. Requests of common guests that still wait are not typed. To allow everyone again, turn
**Allow others to type** off and on.

## Letting guests send requests

A request is text that a guest writes on the page and that the app types into the agent of the shared
tab, with Enter.

**Whoever may send requests can make the agent do anything it may do on this computer**: change files,
run commands, use your accounts and your quota. The app starts Claude Code with approvals off unless
you chose otherwise, and then nothing asks you first. Guests can also ask the agent to show secrets,
and everybody who watches sees the answer. This goes on while you are away.

To switch it on:

1. Turn on **Allow others to type** in the row below the terminal. It is off at first.
2. Read the warning. If the tab was started with approvals off, or the app cannot tell, the first line
   says so. The app knows only how the tab was started, not a mode you changed inside the agent since.
3. Choose who may send requests: **Only people with a personal invite** (chosen at first), or everyone,
   also people with the common invite.
4. Press **Let these people use the agent on this computer**. The app asks this every time.

Turn the switch off to stop. Requests that still wait are not typed then, and their guests read that
they were cancelled, as in the history. **A request the agent already took goes on**: stop it in the agent.

The switch goes off by itself, and you have to turn it on again, when

- sharing pauses, for whatever reason, and so also after **Start again** and after a restart of the app,
- another program is in the tab than when you turned it on. The app checks this each time a request is
  about to be typed. That request and all others that wait are dropped, and a notice tells you, or
- you make an invite that opens the share in a wider way, or for another agent, than before.

### What happens to a request

- The guest writes it in the box under the terminal; ✕ at the right end of the field clears what is typed there.
- It has at most 4,000 characters. Line breaks are typed as " / ", so it is always one line. `@file` does
  not work: a space is put after the `@`. Characters that nobody can see are taken out.
- It is typed with a label around it, `[guest Minsu] fix the login test [/guest]`, so the agent and you
  can see where it came from, and it cannot start with a command such as `!` or `/`. The word is
  "손님" when the app is in Korean. The request history shows the text without the label.
- The app does not react to the phrase that makes an agent the lead of a team
  ([AGENT_RELAY.md](AGENT_RELAY.md), "Lead mode") when it is in a request. The agent still reads it, and
  a guest can ask it to start other agents like anything else.
- All requests of a tab, the guests' and yours, stand in **one line** and go in one at a time, in the order they
  came. In a Claude tab each goes in by itself once the agent has finished its turn. In a tab of an agent that
  does not report its status you [send each one by hand](#tabs-where-you-send-by-hand).
- What is in the way makes a request wait, not fail ([the reasons](#why-the-first-request-waits)). In a Claude
  tab a guest's text never answers a question of the agent: you do, and then the line goes on.
- The guest sees whether a request waits, was sent or was refused, and why. Everybody in the share sees
  it in the request history, and the whole line in its order above the request box.

Requests do not work in a plain shell tab. They do not work **on Windows** either, because the app cannot
check there what runs in the tab, and the switch is disabled. While the terminal is in a window of its own,
requests are refused.

### The Requests window

It is below the terminal while **Allow others to type** is on, and shows the line. ✕ takes a request out.
**Send** is on the first one and sends it now. Folded, the window shows only how many wait.

| | You | The guest who wrote it | Other guests |
|---|---|---|---|
| Cancel a request (✕) | any | yes | no |
| **Send** the first one now | yes | only when nothing is in the way; never in a tab where you send by hand | no |
| Say that the input box is empty | yes | no | no |

The app checks who wrote a request by the guest's connection, not by what the page shows. A guest whose input
you blocked can do neither. As the app sends the first request by itself as soon as nothing is in the way,
guests see **Send** only for a moment, if at all.

**Cancelling.** A request that has started to go in cannot be cancelled any more. One whose text is in the box
behind an open approval can, and its text stays in the box. A request that its guest cancels before anything of
it was typed leaves the history, too. One that you cancel stays there as refused.

**Requests of your own.** Write in the field at the bottom of the window, then press Enter or **Add**
(Shift+Enter makes a new line).

- They wait for the same things as those of the guests, and pass the same checks right before typing and before
  Enter. They are not taken when no agent is in the tab.
- They are typed as you wrote them, with their line breaks and without a label, so `/` commands and `@file`
  work. After a command that Claude Code answers without a turn, such as `/clear`, the line can stop with "The
  agent does not react": press **Send** on the next one.
- Guests see them in the line and in the history.
- When your text was typed and its Enter was not pressed, the row says that it was refused, and the text stays
  in the box. The next request then waits behind it ("Text the app typed for you is still in the input box"),
  and **Send** on it is off, because both would go out as one prompt. Send or clear the text, and if the line
  does not go on, press **The input box is empty** in the bar. What you send that way is a new row in the history.

#### Why the first request waits

| The window says | Why | **Send** |
| --- | --- | --- |
| "Goes in when the agent has finished" | The agent works. | off |
| "Answer the approval dialog first" | The agent waits for an approval or an answer. | off |
| "Goes in when you stop typing" | You typed in the terminal within the last 3 seconds. | off |
| "The terminal has text you were typing" | Text of yours may be in the input box. | says that the box is empty, for this one time. Your own automatic input that waits goes in after the request |
| "Text the app typed for you is still in the input box. …" | The app typed a text for you, a request of your own for example, and did not press Enter. | off: send or clear it, then press **The input box is empty** in the bar |
| "There is text left in the input box" | A guest's text was written there and not sent. | off: use **Clear** and **The input box is empty** in the bar |
| "The agent does not react" | It reported no work within 10 seconds after the last request. | on |
| "Check the key that sends a message" | You pressed **Send**, and the app knows no key that sends in this Claude Code. | on |
| "The agent's state is not known. The line goes on when it reports again" | The agent was there, and has not reported for a long time. | off |
| "Check the screen, then press Send" | A tab where you send by hand. | on |
| "This looks like a shell prompt. Check that the agent is running" | The same kind of tab, and you pressed **Send**. | on: a second press within 10 seconds sends it |
| "No agent is running" | The same kind of tab, and the program there takes no pastes, for example while it still starts. | off |

#### Tabs where you send by hand

By itself the app types requests only into a tab opened for Claude Code, whose status it knows. In a tab
opened for **another agent that does not report its status** (Codex, Gemini and others) nothing goes in until
you press **Send**, for your own requests as well. Guests can put requests into the line and cancel their own,
but not send them.

- **The app cannot see there whether the agent works or asks for an approval.** Look at the screen before you
  press: with a question open, the text and its Enter could answer it.
- **If the agent has quit to a shell, pressing Send can run the text in the line, a guest's or yours, as a
  command.** The app notices a shell in front of the tab itself, but not one inside tmux, ssh or another shell.
  There it can only look at the screen. When the end of it looks like a shell prompt, with or without a text
  behind it, nothing is typed and the request says so. If you see that it is no shell, press **Send** again
  within 10 seconds; that counts once, for that request.
- The app looks again before it presses Enter. When a shell prompt is there by then, the text stays in the box
  without its Enter and the request is refused.
- When an agent starts to report its status in such a tab, for example Claude Code that you started by hand,
  requests are refused.

#### Known limits of the line

- The app does not know every shell prompt, for example one with something at its right end. And an agent whose
  last row looks like a prompt needs a second press of **Send** each time.
- While the window of the app is hidden, the system slows its timers down, and requests can be typed later
  than otherwise. A look that comes late checks the tab once more before it refuses a request.
- The line is not saved. What waits when the app quits is not typed after the next start.
- The order cannot be changed.

### When requests stand still

The bar below the terminal says when requests need you:

| The bar says | Why, and what to do |
| --- | --- |
| "A request is waiting: your own text may be in the input box" | You pressed keys there and did not send or clear the text, or the app was restarted and cannot know. Send it, or empty the box and press **The input box is empty**. |
| "Text from … is still in the input box" | A guest's text was written, but its Enter was held back, for example because you removed the guest at that moment. Press **Clear**: the app presses Ctrl+U until all rows are gone, which can take 5 seconds. If the message stays, look at the box and press **The input box is empty** when it is. Until then the app types nothing there by itself, also no scheduled job. |
| "The agent did not react to the last request" | The agent did not report any work within 10 seconds. Look at the tab, then press **Go on** to have the next request typed. |
| "A request was refused: the app has no key that sends in this Claude Code" | In Claude Code's `keybindings.json` the text is sent with a key that the app cannot press. Bind `chat:submit` to `enter`, `shift+enter` or `cmd+enter`. |

These end such a message, and nothing else does:

- **You send the text, and Claude Code reports a prompt that is exactly the text the app knows to be in the
  box**, with nothing typed after it. Enter alone is no proof: it can also pick an entry of a menu. The app
  does not know the text after you edited it (an arrow key, Ctrl+U, Ctrl+C, a click into it; Backspace at the end is fine),
  after a menu completed it, when you sent a second prompt before the first was reported, or when there was
  text before a restart. Some `/` commands are not reported, nor is anything by Claude Code that you started
  by hand in another kind of tab. In all these cases press the button.
- **You press The input box is empty.** The button is always beside **Clear**.
- **The terminal is closed or gets a new shell.**
- In a tab of another agent that does not report its status: you press Enter, and what you typed was shown on
  the screen. Not for a prompt that you brought back with an arrow key. **Send** on a request ends it, too.

**Clear** does not end it: the app cannot see whether the box is empty, so look at it and press **The input
box is empty**. While Claude Code does not report its status, **Clear** presses nothing, because a question
may be open.

Only guests' requests wait whenever text **may** be in the box. Your own automatic input (agent notes,
scheduled jobs, `term write`, your messages from Telegram, Discord or Slack) waits only behind text the app
knows of: a draft you typed and left, or text of the app that was not sent. The same bar, with a count, says
so, also in a tab that is not shared. When the app does not know what is in the box, for example after Esc
or an arrow key, your own automatic input is typed, and it can end up behind a draft of yours. Text a guest
left in the box holds everything.

Ctrl+C and Ctrl+U in the tab do not end it. Ctrl+C may only stop the agent, and Ctrl+U removes one row and
leaves shell mode (`!`) on. So after you gave up a draft with Ctrl+C, a waiting request needs one more
click from you, unless you send a prompt of your own first.

**After the app was restarted, or its window was loaded again**, it cannot know whether a guest's text is
left in the input box of a tab in which requests were on. So the bar says "Text from Guest is still in the
input box" there, even when the box is empty. Until one of the above has ended that, whatever the app would
type there is refused: scheduled jobs, notes of other agents, and also buttons you click. Your first prompt
after the restart may not be enough. Look at the box first: Enter sends what is in it.

What Ctrl+U and Ctrl+C do to the text was measured in Claude Code 2.1.358, and in no other agent.

### When a guest calls you

While the agent waits for an approval or an answer, only you can go on. Every guest, also one who only
watches, then reads "The host has to answer a question in the terminal" and can press **Call the host**.

- They read it once the question has been open for 1.5 seconds. A dialog that the app approves by itself is
  gone before that.
- The app shows one notice with the guest's name and the tab; click it to go there. More calls about the same
  question go into the same notice with a count; the next question starts a new one. A name that the guest
  chose says so. The notice goes away when the question is answered.
- While no window of the app has the focus, the system shows a notification too, if your settings for
  waiting agents allow it, with the sound you chose there. It names the tab, but not the guest. No window
  comes forward by itself.
- Until the question is answered, the bar below the terminal is amber and says who waits and how often they
  called, **N connected** has a dot, and the share mark beside the tab's name (a green ring) is a green bell. Its
  tooltip says the same.
- The list of participants says "called just now" for a minute, or until the question is answered.
- **A tab in a window of its own:** the notice and the bell appear in the main window only, and the bar
  in the tab's own window does not change, so you may miss a call while you work in another window of the
  app; no notification of the system comes then either. A click on it leads to
  the tab's place in the main window, where a button shows the other window. Such a tab has no list of
  participants, so there is no "called just now" either.
- A call types nothing and answers nothing.
- Each guest can call once in 30 seconds, and all guests of the tab together three times a minute. The page
  counts down. A guest whose input you blocked cannot call.
- **Allow calls** in the row below the terminal turns it off for this share: guests still read why
  everything stopped, without the button. It is on at first and, like **Allow chat**, **not saved**: after a
  restart of the app calls are on again as soon as you start the share again.
- An agent that does not report its state to the app never shows this to guests.

### Blocking and removing somebody

Press **N connected** in the row below the terminal for the list of participants.

| | **Block input** | **Remove** |
| --- | --- | --- |
| The person | still watches, but cannot chat or send requests | is disconnected right away |
| Their waiting requests | not typed | not typed |
| Coming back | press the button again to allow input | personal invite: its token stops working. Common invite: that browser is refused until the share ends |
| The common invite | closes to new people | closes to new people |
| After a restart of the app | **forgotten**, but the common invite stays closed | still holds |

**Disconnect** next to a personal invite does the same as **Remove**.

Somebody with a personal invite who also came in with the common token, in the same browser, is in the list
twice. **Block input** on one of the two blocks both, and allowing input again is for both as well. The app
cannot tell that somebody in a different browser is the same person: block that one separately, and also one
that comes into the list only after the block. **Remove** the one with the personal invite to cut off both.
Removing the one from the common invite (it says "chose this name themselves") leaves the personal invite as
it is.

The common invite closes because anybody who has the token could come in again from another browser, as
somebody new. That goes for people with a personal invite too: they may have the common token as well.
Allowing input again does not open it. While it is closed, people who were here since the app was started can still come back,
and new ones are told to try later. After a restart the app knows none of them any more, so nobody gets
in with the common token until you open it again. To do that, in **Manage invites**:

- **Let new people in again** keeps the same token. The person you removed or blocked still has it and
  **can come back from another browser**. So if everyone could send requests, only people with a personal
  invite can from then on, until you allow everyone again.
- **New token** keeps that person out. Everybody else with the common invite is disconnected too and
  needs the new token. Requests go back to personal invites here as well.

## Chat

Press **Chat** in the row below the terminal. It opens the Chat tab of the prompt panel. You can write to
everyone or to one person. Guests can write to everyone or to you alone, not to each other in private.

- Chat goes to people. It is never typed into the terminal.
- It works at first, also while requests are off. **Allow chat** in the Chat tab turns it off for
  everybody, you included. **That is not saved**: after a restart of the app chat is on again as soon as
  you start the share again.
- Your own messages are at the right, those of others at the left. The name is shown once above messages
  that somebody writes within 5 minutes of each other. The time is shown after a pause of more than 10
  minutes and on a new day; point at a message to see its exact time.
- The 😀 button beside the field, in the app and on the guest page, opens a panel with emoji and puts the
  ones you pick where the caret is. The request field has none.
- A message has at most 2,000 characters and is shown as plain text. Only addresses
  that start with `http://` or `https://` can be clicked. In the app they open in the default browser of
  this computer, never in the app, and the first link to a site asks first: it shows the full address, the
  real (`xn--`) form of a host with other letters, and who sent it. `http://` and `https://` of one host are
  two sites. On the guest page they open in a new tab. An address that the app cannot open, such as
  `http://[::1]/`, is a link only on the guest page. Known limit: letters, Korean for example, written
  directly after the path of an address without a space become part of the link.
- The last 200 messages are kept for everyone's chat and for each private one, fewer if they are very
  long. They are in memory only: they stay when you pause, and are gone when the share ends or the app
  quits. Somebody who comes in later sees the earlier messages to everyone.

### Reactions

Point at a message and press the button beside it, or hold the message on a phone: 👍 ❤️ 😂 😮 😢 🙏 appear,
and **+** opens the panel with the other emoji. The reactions stand below the message. Press one to join it,
and press your own again to take it back.

- A reaction shows the emoji and how many people chose it. Point at it, go to it with the keyboard, or hold it
  on a phone, to see all names, your own first as "You". The host is marked "(host)" there, and names that
  guests chose themselves are marked as well. The button after the last reaction adds another one.
- Everybody who can see a message sees who reacted to it, also people who come in later: all guests in
  everyone's chat, only you and the guest in a private one.
- A reaction is not a new message: it does not count as unread, and there is no notice.
- A message takes at most 20 different emoji, and at most 6 of one person. A guest can react 10 times at
  once, then once a second, apart from the limit on messages; all guests of a tab together 40 times at once,
  then 600 times a minute. Very many reactions in one chat can fill it for others until messages go.
- While chat is off or the share is paused, reactions can be seen but not changed. So it is for a guest whose
  input you blocked, and for you in the private chat of somebody who was removed.
- Reactions stay when somebody leaves or is removed, with the name of that moment. They go when the message
  goes. A message that the app has dropped can still be on a screen: it is then "too old to react to".
- **A count is not a vote.** With the common invite one person can come in from several browsers and react as
  several people.

## When a tab can be shared

Only while an agent runs in it. To start sharing, or to start again after a pause, both of these
must be true:

- The agent reports its status to the terminal (OSC 7501, see
  [AGENT_STATUS_OSC7501.md](AGENT_STATUS_OSC7501.md)). Claude Code does so from version 2.1.295. A tab that
  was opened for another agent (Codex, Gemini and others) needs no report, unless the app knows that it shows
  a shell prompt.
- On macOS and Linux: a program is in the foreground of the tab's terminal, not the shell.

In a tab of another agent without reports, the share dialog and a row below the bar say: "The app cannot see
this tab's state. Its screen is shown as it is, and requests must be sent by hand." The share pauses when the
shell's prompt marks or the look at the foreground (below) show that the shell is back. When neither does, as
on Windows without prompt marks, **guests go on seeing whatever the tab shows**.

A plain shell tab cannot be shared, unless an agent reports in it. Neither can

- a tab of another agent whose shell marks its prompts but not the start of a command (OSC 133 `A` without
  `C`): to the app the prompt is still there,

- a tab whose shell runs with job control off (`set +m`), because the app cannot tell its programs
  from the shell, or
- a tab whose shell was replaced with `exec`, for example `exec claude` or `exec tmux`. The program
  then is the tab's own process, and looks like its shell to the app.

A share **pauses** when you press **Pause** in the bar. It also pauses by itself, and guests are cut
off, when

- the agent quits, crashes, is killed or is suspended with Ctrl-Z, and the tab shows the shell,
- the app cannot tell whether an agent is still running: no report is there 3 seconds after the
  start (not in a tab of another agent), five looks at the terminal in a row fail or get no answer (macOS and Linux), or the app
  lost the background process that keeps the terminal,
- the app restarts,
- the tunnel breaks (this pauses only the shares that use it), or
- this computer loses the private address of the share.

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

## Installing cloudflared from the dialog

While `cloudflared` is missing, the dialog shows, right under **Internet link**, the command that
installs it and an **Install** button. The button opens a new terminal tab in the open project and
runs the command there, so you see what happens. The keyboard stays in the dialog until you close
it; then it goes to the new tab. If the tab's shell has not started after 15 seconds, the command is
dropped and the dialog says so. The dialog looks again every 3 seconds, and the note goes away once
`cloudflared` is there. Only its first look also asks your login shell (for at most 5 seconds); the
others go through the usual folders and `PATH`.

| This computer has | What runs |
| --- | --- |
| Homebrew (macOS, Linux) | `brew install cloudflared` |
| no Homebrew (macOS, Linux; arm64 or x86-64) | `scripts/install-cloudflared.sh`, which comes with the app |
| winget (Windows) | `winget install --id Cloudflare.cloudflared` |
| none of these | nothing: the button opens Cloudflare's download page |

In a project on another computer (SSH) the button only says so, because its terminal tabs run
there.

The script downloads one fixed release from Cloudflare's GitHub page, now **2026.12.2**. It compares
the file with the SHA-256 written in the script and installs nothing if they differ. The program
lands in `~/.config/octo/bin/cloudflared`. The script needs no `sudo` and changes neither `PATH` nor
your shell's settings; to remove `cloudflared`, delete that file. It does take away the right of
other users to write to `~/.config/octo` and its `bin` folder, if they have it: the app uses the file
only if it, `bin` and `~/.config/octo` all belong to you, are no links, and are writable by nobody
else. If one of the two folders is a link, the script installs nothing. `cloudflared` does not update
itself. For a newer release, change the version and the four sums at the top of the script, as
described there.

## Private network

A tab can also be shared at one of this computer's own private addresses, for example the one it
has from Tailscale, another VPN or the local network. Guests in the same network open
`http://<address>:19995/share/…`, or `https://…` with HTTPS (port 19996 in development builds). No
tunnel program runs, and nothing passes through Cloudflare.

How to use it:

1. In **Share this tab…**, under **Who can open the link**, choose **Private network**.
2. Pick the **Address of this computer** your guests can reach. Addresses of a VPN come first. The
   app knows a VPN by the name of its network interface (`utun…`, `tun…`, `wg…`, `tailscale…`,
   `zt…`), not by the address: hotspots and mobile providers give out 100.64.0.0/10 addresses too.
   If no address is found, turn the VPN on or connect to the network, then press **Refresh**.
3. Choose the **Protection** below the address, or leave it as it is ([below](#protection-https)).
4. Type the guest's name, press **Create**, and send the link and the token. The system's firewall
   may ask once whether the app may accept incoming connections; allow it.
5. The guest must be in the same private network, for example signed in to the same VPN, and opens
   the link in a browser, exactly as it is, with its `http://` or `https://`.

The bar below the terminal then shows **Private network** and the address. If the share pauses
because the address is gone, connect to that network again and press **Start again**: the link
stays the same. Or open **Manage invites**, pick another address and send the new link. With
your own certificate the link holds its host name, not the address: it stays the same, and the
name must then lead to the new address.

What the app does:

- It offers IPv4 addresses from 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 and 100.64.0.0/10 that
  this computer has at that moment, and never listens at any other address besides loopback.
- It listens there only while at least one live share uses the address.
- Such a share opens at its own address and on this computer. It does not exist for guests who
  come through the tunnel or to another private address, not even with a valid token.
- A request that names another host, comes from a page of another origin or was passed on by a
  proxy is refused.
- When this computer loses the address (VPN off, another network), the share pauses, usually
  within 1 to 2 seconds. The same happens when the system fails to list its addresses even once,
  or does not answer for a few seconds. The share does not start again by itself.
- A live share keeps its way. To change it, press **Pause** in the bar, choose the new way in **Manage
  invites** and press **Start again** there: the tokens stay the same then, the link does not (only
  a move to another address with your own certificate keeps the link). The
  dialog asks first when that opens the share to more people or at another address.

### Protection (HTTPS)

| Protection | What it does | Chosen at first for |
| --- | --- | --- |
| **Off** | Plain http. In a local network the dialog warns that others there may be able to read along. | the address of a VPN |
| **Certificate made by this app** | HTTPS. The guest's browser shows a warning the first time. | every other address |
| **My own certificate** | HTTPS. Guests see no warning only if their browser trusts your certificate; the app does not check that. | never |

A live share keeps its protection, and the dialog shows which one it is. To change it, press
**Pause** in the bar, choose another protection in **Manage invites** and press **Start again** there:
the link is a new one then, the tokens stay the same. The dialog
asks first when a share that had HTTPS is to go on without. What you chose also stays when you pick
another address.

With **Certificate made by this app**:

1. The guest opens the link. The browser says that the connection is not private or not secure.
2. The guest chooses **Advanced** and then **Proceed**, or what these are called in their browser.
3. To be sure that it is really your computer, the guest opens the certificate details in the browser
   and compares the SHA-256 fingerprint with yours. The dialog shows it while the tab is shared, with
   a button to copy it. Read it out by phone, for example.

With **My own certificate**:

1. Enter the **Certificate file**, the **Key file** and the **Host name**. **Choose…** opens a window
   for choosing a file.
2. Press **Save**. The app checks the files and says until when the certificate is valid, or what is
   wrong. Only what is saved is used. **Clear** makes the app forget the paths and the name; it does
   not touch the files.
3. Create the invite. The link has the host name in it.

What to know about the app's certificate:

- The app makes the certificate itself, one per address, and keeps it for about a year. The key and
  the certificates are in `share-tls` (development builds: `share-tls.dev`) beside the app's
  settings file. Only your user account can read the key, and the app never shows or logs it.
- The link starts with `https://`. Loopback and the tunnel are not affected.
- Nobody vouches for such a certificate, so the guest's browser warns once and the guest has to go
  on past the warning. The connection is encrypted then. That it really leads to you is certain
  only if the guest compares the certificate's SHA-256 fingerprint with the one you read out.
- A certificate that ends within 30 days is made anew the next time sharing starts at that address.
  Guests see the warning again then, and the fingerprint is a new one.
- One address is shared without HTTPS, with the app's certificate or with your own. While a tab is
  live there, another tab can be shared at that address only in the same way.

What to know about a certificate of your own:

- The app needs the full paths of two PEM files, the certificate (with those that vouch for it
  after it) and its key without a password, and the host name the certificate is for. It saves the
  paths and the name, never what is in the files.
- Links then start with `https://<host name>:19995`. The name has to lead guests to the private
  address you share at. The app does not check that, and it still listens only at that address.
- The files are read when the first tab goes live at that address. After a renewal, pause every tab
  that is shared there, and only when all of them are paused start them again; until then guests get
  the earlier certificate. Another tab cannot be shared at that address meanwhile.
- **If somebody else may have the key**, new files alone do not help, and neither does a pause.
  A live share keeps the certificate and the key it started with. And whoever has the key may have
  read the tokens too, which a pause leaves valid. **Stop sharing** every tab that is shared at that
  address, then start anew with the new files and new invites. Have the old certificate revoked by
  whoever issued it.
- The app refuses files it cannot read, a key that belongs to another certificate, a certificate
  that has expired or is not valid yet, and one that is not for the host name. If that happens when
  you start again, the share stays paused.

#### Using a Tailscale certificate

This recipe was written from Tailscale's documentation. It has not been tried with this app.

1. In the Tailscale admin console, on the **DNS** page, turn on **MagicDNS** and **HTTPS
   Certificates**.
2. On this computer, run `tailscale cert <machine>.<tailnet>.ts.net` with the full name of this
   computer. It writes two files, `<machine>.<tailnet>.ts.net.crt` and
   `<machine>.<tailnet>.ts.net.key`.
3. In the dialog, pick the Tailscale address of this computer, then **My own certificate**. The
   `.crt` file is the certificate file, the `.key` file the key file, and
   `<machine>.<tailnet>.ts.net` the host name. Press **Save**.

- **The names of the machine and of the tailnet become public**: every such certificate is listed in
  public certificate logs. Rename the machine first if its name should stay private.
- The certificate is valid for 90 days, and the app does not renew it. Run the command again before
  it ends, with the files in the same place. Then pause every tab that is shared at that address, and
  only when all of them are paused start them again.
- Guests have to be in your tailnet, and use its DNS to find the name.

#### Using a Let's Encrypt certificate for your own domain

Let's Encrypt gives out certificates for a name such as `mac.example.com` also when that computer
cannot be reached from the internet, through the DNS challenge: an ACME program such as certbot puts
a TXT record into your domain's DNS to show that the domain is yours. Get the certificate that way,
point an A record of the name to this computer's private address, and enter `fullchain.pem`,
`privkey.pem` and the name under **My own certificate**. Some routers refuse DNS answers that lead to
private addresses; guests cannot open the link there. The name becomes public in the certificate
logs, and whoever looks it up sees the private address. The certificate has to be renewed in time,
by you or that program. After that, pause every tab that is shared at that address, and only when all
of them are paused start them again. This was not tried with this app either.

### What to know before you use it

- **Without HTTPS the connection is plain http.** A VPN such as Tailscale or WireGuard encrypts it
  on its way. In a local network nothing does: others there may be able to read the token and the
  screen. Do not use a network you do not trust.
- Everybody in that network can reach the port. Without a token they get the empty guest page.
  The app listens at an address, not at a network interface. On some systems somebody in another
  network of this computer, for example the same Wi-Fi, may therefore reach a VPN address without
  being in the VPN. They still need a token.
- **Another network can give this computer the same address**, 192.168.0.5 for example. The app
  notices that the address was gone only if it looks in between. If the computer sleeps and wakes
  up in the other network with the same address, the share goes on there. The tokens still
  protect it. Pause before you move, and start again only when you are back: the app cannot tell that
  the same address belongs to another network, and would open the share there without a question.
- The firewall of the system may ask whether the app may accept connections, or block them.

## Limits

- 64 guests at once over all tabs, 20 invites per tab.
- 2 to 50 people at once with the common invite of a tab. The last 8 of the 64 places are kept for
  personal invites. At most 10 new people can come with the common invite at once, then 10 a minute.
- One connection per personal invite, and one per browser with the common invite. When the same one
  connects from another place, the earlier connection is closed.
- One guest can send 3 requests at once, then one a second, and 5 chat messages at once, then one a
  second. All guests of a tab together can send 20 chat messages at once, then 600 a minute.
- One guest can have 3 requests waiting, all guests of a tab together 20 (the last 6 of these places are for
  personal invites). You can have 20 of your own waiting in a tab, and they take no places of the guests.
  A request has at most 4,000 characters, and is cancelled when it was not typed within 2 hours.
- Pressing ✕ and **Send** on the guest page has a limit of its own: 5 at once, then one a second. A guest who
  has cancelled 5 own requests within 60 seconds can send a new one only when the first of these is 60 seconds ago.
- The request history keeps the last 200 of a tab, fewer if they are very long. What still waits is not counted.
  A request that has waited while 200 newer rows came keeps its row only until it is sent or refused. A guest's
  request that the tab refuses at once (no agent is there, or it cannot be typed into) gets no row; the guest page
  shows it as refused, with the reason.
- The internet address is a temporary Cloudflare one. It changes with every new tunnel.
- The tokens you see in the dialog are gone after a restart of the app; the ones your guests
  have still work.

## Troubleshooting

| What you see | Why, and what to do |
| --- | --- |
| "cloudflared must be installed" | Install it, then press **Check again**. The app looks in the usual install folders, in `PATH`, and asks the login shell. |
| "No internet address came in time" | cloudflared got no address within 40 seconds. Check the internet connection and whether a firewall blocks it, then try again. |
| "Sharing: connection lost" | The tunnel broke. Press **Reconnect** and send the new link. |
| A guest's link stopped working after a restart | The share is paused: press **Start again**. The token stays the same. An internet link is a new one, because every new tunnel has a new address: send it. |
| "The app cannot tell whether an agent is running in this tab" | The agent has sent no status. Update Claude Code to 2.1.295 or newer. If you have that, send the agent a message and try again. |
| "Sharing paused: cannot tell whether an agent is running" | The app did not see the agent quit, but has no sign of it either. If it is still running, press **Start again**, and send the new link if it is an internet link. If that is refused, send the agent a message first. |
| "A tab can be shared only while an agent is running in it" | The tab shows its shell, the agent is suspended (type `fg`), job control is off in the shell, or the agent was started with `exec`. Start the agent in a normal shell, then try again. |
| "Another tab is already shared at this address with a different protection" | One address is shared in one way at a time. Choose the same **Protection** as for the other tab, or pause that one. |
| "Another tab is still shared at this address with the certificate from before" | You changed or renewed **My own certificate** while a tab was shared with it. A live share keeps the one it started with. Pause every tab at that address, and only when all of them are paused start them again. If somebody else may have the old key, stop sharing them instead ([why](#protection-https)). |
| "The certificate for HTTPS could not be prepared" | The small text below says why. If it says that `share-tls` or `key.der` is a link, belongs to another user or is open to other users, the app does not trust the key in it. Stop sharing, delete the `share-tls` folder (development builds: `share-tls.dev`) and try again. The app makes a new key and certificate: the fingerprint is a new one, and guests have to accept the certificate again. |
| A guest's browser says that the connection is not private | Expected with **Certificate made by this app**, see [Protection](#protection-https). |
| A guest's browser does not find the host name | With **My own certificate**, the name has to lead to the address you share at, also for the guest. |
| "Another program uses the port for sharing" | Port 19995 (19996 in development builds) is taken, for example by a second copy of the app. Quit that program. |
| "The web page for guests is not built" | Development builds only: run `npm run build:share` once. Release builds contain the page. |
| "No agent is running in this tab now, so guests cannot type into it" | The shell is in front of the tab. Start the agent, then turn on **Allow others to type** again. |
| "Requests turned off" | The agent in the tab ended or changed. Look at the tab, then turn the switch on again if you still want it. |
| A guest with the common invite cannot send requests | Only people with a personal invite may. That is also so after **Let new people in again**, **New token** and a new common invite, even if everyone could before. Turn the switch off and on again and choose everyone. |
| New people cannot come in with the common invite | Somebody was removed or blocked, or the invite is full. See [Blocking and removing somebody](#blocking-and-removing-somebody). |

## Where it lives in the code

`src-tauri/src/share/` has the server, the tunnel, the rules about who may watch, the look at the
terminal's foreground (`foreground.rs`), and requests, chat and participants (`talk.rs`, `chats.rs`,
`words.rs` for what a text or name may hold, `host_talk.rs`); `src/share/host/` the dialog, the bar, the
check of the agent's reports and the line of requests (`collabQueue.ts`); `src/share/guest/` the page
guests open. A request reaches the terminal only through the input gate, see
[AGENT_INPUT_GATE.md](AGENT_INPUT_GATE.md), section 6.

Commands of the app's windows for this part:

| Command | What it does |
| --- | --- |
| `share_allow_requests` | switches requests on (`who`: `personal` or `all`) or off. Fails with `noLook` where the system cannot say what runs in the tab, with `noAgent` when the shell is in front, and with `cancelled` when a later choice counts |
| `share_request_ack`, `share_request_gate`, `share_request_done` | the window takes a request, asks right before typing and before Enter whether it still may, and says how it ended |
| `share_own_gate` | the same question as `share_request_gate` for a text of the host's own from the line, which has no request on the server |
| `share_requests_reset` | the main window starts its line, also after a reload: frees the places of all requests it had taken before |
| `share_participant_mute`, `share_participant_kick` | **Block input** and **Remove** |
| `share_common_create`, `share_common_secret`, `share_common_set_max`, `share_common_open`, `share_common_off` | the common invite. `create` on one that exists makes a new token; `open` keeps the token. `create`, `off` and opening a closed one set `requestsFrom` from `all` to `personal` |
| `share_allow_chat`, `share_chat_send`, `share_chat_list` | chat |
| `share_chat_react` | sets the host's reaction to a message or takes it back (`on`). Returns nothing: the change comes as an event. Fails with `messageGone` and `reactionsFull`, besides the errors of `share_chat_send` |
| `share_allow_nudge`, event `share-nudge` | guests who call the host (limits in `nudge.rs`, notice in `guestCalls.tsx`) |

Events: `share-request` and `share-request-withdrawn` (main window only), `share-typing`, and `share-chat`
(with `reaction` instead of `item` for a reaction, and with `reload: true` when some were missed).
`share-state` also has `allowRequests`, `requestsFrom`, `allowChat`, `participants` and `common`.

Messages between the server and the guest page (version 2, `src/share/protocol.ts` and `mod.rs`): a guest
sends `auth` first and once, then `request`, `chat` and `typing`. The server adds `perm` (what this guest
may send now), `people`, `typing`, `result` (the answer to one request or message), `chats` and `chat`.

Reactions (`reactions.rs`, `src/share/reactions/`) add three things, still in version 2. A message in `chats`
and `chat` can have `reactions`, each with an `emoji` and the people in `by`.

| Message | From | What it says |
| --- | --- | --- |
| `hello` with `react: true` | server | It takes `react`. A page must not send it to a server without this. |
| `react` | guest | `ref`: the id of the message, `emoji`, and `on`: how it should be, so a repeat changes nothing. Answered with a `result`. |
| `reaction` | server | One change by one person: `ref`, `emoji`, `on` and `by`. To everybody who may see the message. |

The line of requests adds four things, still in version 2:

| Message | From | What it says |
| --- | --- | --- |
| `hello` with `queue: true` | server | It takes `cancel` and `send`. A page must not send them to a server without it: that one would close the connection. |
| `queue` | server | `ids`: what waits, in its order, without the one that goes in right now. `head`: the first one, and whether its author could send it now. At most once in 250 ms, and not after a `hello` while nothing waits. An older page ignores it. |
| `cancel`, `send` | guest | `ref`: the id of the request in `history` and `queue`. |

The server (`orders.rs`) checks by the connection who asks: `not-allowed` for somebody else's request, `rate`,
or `gone`. The rest goes to the main window as the event `share-request-order`, and the window answers with
`share_order_answer`. The guest gets a `result` whose `id` is that `ref`, with `tooLate`, `notHead`, `notNow` or
`gone` when the window said no, and `no-writer` without an answer within 3 seconds. The window publishes the
line with `share_queue_publish` (`queuePublisher.ts`).

Anything else from a guest closes the connection.
