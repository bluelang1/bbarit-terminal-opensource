# Reactions on share-chat messages: design

Date: 2026-12-31. Code references are to main 41f34da. Paths: `rs/` = `src-tauri/src/share/`, `ts/` = `src/share/`.

Decided with the owner: a reaction button on hover (desktop) or long-press (touch), a quick row 👍 ❤️ 😂 😮 😢 🙏 and `+` for
the emoji panel; pills under the bubble, up to 2 names inline, from 3 on a count with the names on hover, long-press or
focus; the host marked "(host)"; one's own highlighted, a press sets it or takes it back; at most 20 different emoji on a
message; no unread count; seen by exactly those who see the message; ready for a later stage that stores the chat.

## 1. Today's facts that shape the design

- **Message ids are good keys.** The server makes them from 12 random bytes (`rs/talk.rs:1056`, `:1091`); host and guests see
  the same id. It survives reconnects and pauses, and is gone with the share or the app. The page's own `c1`, `c2`…
  (`ts/guest/wsTransport.ts:216`) only name what is on its way.
- **A message can be gone on the server and still be on a screen.** The server drops the oldest beyond 200 messages *or*
  256 KB per room (`rs/chats.rs:32`), and beyond 16 MB over all 1:1 rooms (`:66`). Page and app only count to 200
  (`ts/guest/chat.ts:49`, `ts/host/chatStore.ts:47`). So "that message is gone" is a normal answer.
- **Unknown things are treated differently in each direction.** The page ignores an unknown message (`ts/protocol.ts:295`,
  `ts/guest/wsTransport.ts:119`) and drops an unknown field (`ts/protocol.ts:214`). The server **closes the connection**
  for either (`rs/mod.rs:272`, `rs/server.rs:759`). `hello.queue` exists for that reason (`rs/mod.rs:240`).
- **A person** is a `Participant` (`rs/talk.rs:71`). With a personal invite its id is the invite id. With the common invite it
  is a random id, found again by the hash of the browser's key (`rs/registry.rs:451-473`). A common guest who comes back from
  the same browser with another name **keeps the old name**; another browser or cleared storage is a new person.
- **Names** change in one case only: a self-chosen one makes way for a new invite or the host's new name (`rs/talk.rs:463`).
  A self-chosen name in use gets a number, "Minsu (2)" (`:429`), but the host can give two invites the same name.
- **Messages outlive their author.** Removing somebody forgets the person, "not what he said" (`rs/talk.rs:421`).
- **The first list and later mail have no gap**: both start under one lock (`rs/registry.rs:1021-1031`), and mail keeps its
  order. A guest who does not read is cut (`rs/talk.rs:518`) and starts over with the full list.

## 2. Data model and protocol

### 2.1 Model

`ChatItem` (`rs/mod.rs:186`) and `HostChatItem` (`rs/talk.rs:241`) get `reactions: Vec<Reaction>`, left out when empty, in the order
of first use. `Reaction` is `{ emoji: String, by: Vec<ChatAuthor> }` (`rs/mod.rs:174`), `by` in the order people reacted. An emoji whose last person takes it back disappears; used again, it goes to the end. Reactions are
kept in the message (`Kept`, `rs/chats.rs:13`), so **they go when it goes**, and nobody is told: the bubble goes too.

### 2.2 Messages

| Message | From | Fields |
| --- | --- | --- |
| `hello` | server | new, optional `react: true`: this server takes `react` |
| `chats`, `chat` | server | an item may have `reactions: [{ emoji, by: [{ id, name, host?, common? }] }]` |
| `reaction` | server | one change by one person: `ref` (message id), `emoji`, `on`, `by: { id, name, host?, common? }` |
| `react` | guest | `id` (the page's own, same counter as `chat`), `ref`, `emoji`, `on` |
| `result` | server | as today, with the `id` of the `react` |

```json
{ "t": "react", "id": "c7", "ref": "m3", "emoji": "👍", "on": true }
{ "t": "reaction", "ref": "m3", "emoji": "👍", "on": true, "by": { "id": "p2", "name": "지영", "common": true } }
```

- **Set, not flip.** `on` says how it should be. When it is so already, nobody is told and the answer is `ok: true`, so a
  repeat after a lost answer is harmless.
- **Order.** `reaction` goes to everybody who may see the message, then `result` to the sender. The page applies it by
  (`ref`, emoji, `by.id`) and ignores one for a message it does not have.
- **Reconnect and late joiners:** `chats` has the current state and replaces the list (`withChats`, `ts/guest/chat.ts:29`).
- **Refusals** use existing words, so no parser table changes: `not-allowed`, `rate`, `invalid`, `gone` (not kept, or not this
  guest's to see), `queue-full` (a limit of 3.3). The comments at `RefusedReason` and `LineReason` have to say so.
- **Version stays 2.** Old page, new server: drops `reactions`, ignores `reaction`, never sends `react`. New page, old server:
  no `hello.react`, so no button. A later field in `react` needs a flag of its own.
- **Parsing:** `by` follows the rule of `from` (`ts/protocol.ts:221`: host mark and host id belong together). A wrong `reactions`
  is left out and the message still shows; a wrong `reaction` is ignored.

### 2.3 The host's window

- Command `share_chat_react` `{ shareId, messageId, emoji, on }` beside `share_chat_send` (`rs/commands.rs:372`). It returns
  nothing; the change comes back as an event, like everybody else's. New error codes: `messageGone`, `reactionsFull`.
- `ShareEvent::Reaction` goes out as `share-chat` with `reaction: { ref, emoji, on, by }` instead of `item` (`ChatNews`,
  `rs/host.rs:315`). Missed events lead to `reload: true`, as today (`:695`).
- **A race to close in `chatStore.ts`:** the answer of `share_chat_list` can arrive after a newer change and undo it. While a list
  is on its way, the store remembers the changes that arrive, and applies them again, in order, on top of it.

### 2.4 For the storage stage (shape only)

One row = message id, emoji, position, person id, name, host, common: `Reaction` flattened. Older pages can use the same
`ChatItem`, and `react` stays the same: where the server says `gone` today, it looks in the database then. That stage has to
decide one thing: person ids are per share, so after sharing again a returning person is new and "mine" is lost on old messages.

## 3. Server rules

### 3.1 Who may react to what

All under the registry's lock, like `chat_at` (`rs/talk.rs:1035`), in this order:

1. `speaker()` (`:536`): connected, not being cut, not paused. Otherwise nothing happens.
2. The right to write: chat allowed and not muted (`:1043`), else `not-allowed`. Also for taking back.
3. The rates (3.3), then the emoji rule (3.2), else `invalid`.
4. The message is looked up in the everyone room and in **this guest's own** 1:1 room only. `gone` gives no hint whether it is in
   somebody else's. The change goes to exactly those `deliver` (`:526`) would give the message to.
5. The other limits, only when something is added.

An `id` or `ref` that is not a word (`is_message_id`, `rs/words.rs:70`) closes the connection, as for `cancel`.

### 3.2 What counts as one emoji

New `single_emoji` in `rs/emoji.rs` and `isSingleEmoji` in `ts/emojiText.ts`. Nothing is cleaned. The **whole** text must be

- `ELEMENT (U+200D ELEMENT)*`, at most `MAX_IN_ONE_EMOJI` = 10 characters, `ELEMENT` being what `element_at` takes today
  (`rs/emoji.rs:52`): a pictograph, then U+FE0F if there is one, then a skin color if there is one; or
- a whole key: one of `0-9 # *`, U+FE0F, U+20E3 (the panel has 1️⃣ 2️⃣ 3️⃣).

Tag sequences are refused, and so are **flags of countries**: some systems draw them as two letters, which can spell words, and
the panel has none for that reason (`ts/emoji/emojiData.ts:1`). A made-up chain such as 💩‍💩 passes and may be drawn as
several pictures, five at most; the pill gives the emoji a greatest width and hides the rest.

**Same emoji:** ❤ and ❤️ look alike, so two texts are the same when they are equal without U+FE0F (`emoji_key`, `emojiKey`). The form
that came first is kept and sent to everybody. Skin colors are different emoji.

`src/share/reactionVectors.json` is read by both sides like `emojiVectors.json`: `{ name, in, ok, key? }`, with at least

- yes: 👍, 👍🏽, ❤ and ❤️ (same key), 👨‍👩‍👧, 🏳️‍🌈, 👩🏽‍⚕️, 1️⃣, `#️⃣`, 💩‍💩, and 👩🏻‍❤️‍💋‍👨🏿 (exactly 10 characters);
- no: empty, a space, `a`, `1`, `#`, 👍👍, 👍 with a space or a letter, 🇰🇷, 🇰, the flag of England, a chain of 11 characters, a
  joiner at the start or the end, U+FE0F alone, 🏽 alone (not a pictograph in `rs/emoji.rs`), `1` + U+20E3 without U+FE0F.

A vitest also checks that every emoji of the panel and of the quick row passes.

### 3.3 Limits

| What | Limit | Over it |
| --- | --- | --- |
| Different emoji on a message | 20 (owner) | `queue-full`; joining one that is there still works |
| Different emoji of one person on a message | 6, so the whole quick row fits | `queue-full` |
| People on one emoji | 100 (at most 64 guests are here at once, `rs/server.rs:165`) | `queue-full` |
| Reactions of one guest in one room | 100 | `queue-full` |
| Bytes of reactions in one room | 128 KB as sent, apart from the messages | `queue-full` |
| Rate of one guest / of all guests of a share | 10 at once, then 1 a second / 40 at once, then 600 a minute | `rate` |

- The rates are `Bucket`s of their own beside `chats` (`rs/talk.rs:92`) and `talked` (`:183`): reactions never use up messages.
  The host has no rate and no "100 in one room", as `host_chat` has none.
- **Reactions never push messages out.** One is about 300 bytes at worst (a name of 60 characters), so 128 KB hold at least 400
  and one guest can take about a quarter. Room comes back when messages leave or reactions are taken back.
- In 1:1 rooms their bytes also count toward `MAX_DIRECT_BYTES` (`rs/chats.rs:11`), in the loop of `keep` and before adding.
  `drop_oldest` subtracts them with the message.
- `chats` for a newcomer grows from at most 512 to 768 KB. It is one message with 10 seconds to be sent (`rs/server.rs:170`,
  `:1217`): do not raise the 128 KB without splitting that list.

### 3.4 People who leave

| What happens | Their reactions |
| --- | --- |
| Leaves, loses the connection, the share pauses | stay |
| Comes back with the same invite, or the common token in the same browser | same person: still "mine" |
| Comes with the common token in another browser | a new person (at most 10 new ones a minute, `rs/talk.rs:198`) |
| Blocked | stay; cannot add or take back until unblocked |
| Removed, or the invite is revoked | stay with the name, like the messages (open question 1) |
| A common guest long gone is forgotten to make room (`rs/talk.rs:408`) | stay in the everyone room; the 1:1 room goes |

## 4. Names

- **The server writes the name**, as for a message: `Participant::author()` (`rs/talk.rs:132`), or the host's (`:1095`). `react` has no
  name field, and one that is sent anyway closes the connection.
- **It is the name at that moment**, with its mark. Old pills keep an old name, as old messages do. Looking it up live
  would fail for people who were removed. "Mine" is decided by `by.id`, never by the name.
- In a pill a name (up to 60 characters) is cut with "…" at about 8em; **marks are never cut**. The list shows full names, one a
  line, so "Minsu, Jiyoung" as one self-chosen name cannot pass for two people there.
- Marks are elements of their own, as in `PersonName` (`ts/guest/Names.tsx:16`): "(host)" in a color nobody can write into a name,
  "(you)", "self-chosen". In the app the host is "Me", and its long "chose this name themselves" (`src/i18n/share.ts:349`)
  gets a short form for pills.

## 5. What people see

New folder `src/share/reactions/`, used by both sides like `src/share/emoji/`: `reactions.ts` (apply a change, labels; no React),
`Reactions.tsx` (button, row, pills, list of names), `reactions.css`. `tests/share-bundle.test.mjs` lists shared modules by name and
needs it. The CSS takes its colors like `emoji.css:9` and doubles the class like `emoji.css:46`, because `.share-chats button` is
styled as underlined text (`ts/guest/collab.css:164`, `calm.css:78`).

**Button.** Beside the bubble on its free side: right of others' messages, left of mine. A bubble is at most 78% wide (`collab.css:284`,
`share-host.css:472`), so 28 px fit and nothing moves. It is a sibling of the bubble, not inside: the bubble's `title` tooltip
would cover it. It has an `aria-label` and no `title`. It shows with the pointer on the message, with the focus, or while its row
is open; on touch it is there for screen readers only. Messages being sent or failed (`ts/guest/ChatPanel.tsx:107`) have none.

**Quick row.** Above the bubble, or below when the list has no room above, measured once on opening. It starts at the bubble's side: 7
buttons of 40 px fit a 320 px phone; 32 px in the app. Emoji that are mine are marked and take mine back. A choice closes it.

**Touch.** Pressing a bubble for 450 ms opens the row. Moving 10 px, scrolling or a second finger cancels it. A press on a link is left to
the browser. The system would select text at the same moment, so without hover bubbles cannot be selected, and the row gets
**Copy** as its last button, in a second line if needed (open question 2).

**Emoji panel.** `+` opens the unchanged `EmojiPicker`, titled "Choose a reaction", with the same recent ones. It opens **where the
composer's panel does** (an empty `share-emoji-place` element before the composer): at the message, a 336 px wide panel would be cut
off by the scrolling list. The message has an outline meanwhile. One choice closes it. Two panels are never open, because each
closes on a press or focus outside (`ts/emoji/EmojiPicker.tsx:62`, `:108`).

**Pills.** Under the bubble on its side, wrapping, at most 78% wide, 4 px before the next message, also inside a group. They are outside
the box in which a long message scrolls (`.share-chat-words`), so always in sight. Mine has a thicker edge and a fill, not only
a color: checked in calm and comic, light and dark, and on the app's black panel, where some accents are nearly black
(`share-host.css:499`) and the edge is white. Without the right to write they show names but do nothing (`aria-disabled`).

**List of names.** Opens on hover (300 ms), focus or a long press, which then is not a press. Stays while the pointer is in it, closes on
Escape or a press elsewhere, scrolls inside. Not a `title`: the app's tooltip is one text without marks, and touch gets nothing.

**My own change** shows at once, faded until the `result`. If refused it goes back, and a line above the composer says why: too fast,
no room, message too old, or not added. A lost connection forgets what is open; `chats` is the truth. The app waits for its event.

**Keyboard and screen readers**

- 200 messages must not be 200 Tab stops. The list has **one**: the button of the newest message, or the one used last. Up and Down go to
  the next message, Left and Right through its pills, End to the newest. Links keep their own stops.
- The row and the panel take the focus; Escape gives it back to the button, or to the list if the message is gone.
- Button: "React to the message of Minsu". Pill: "👍 2: Minsu, Jiyoung (self-chosen). Press to add yours" or "… to take yours back"; at
  most 10 names, then "and 12 more". The list of names is hidden from screen readers, because the label says it all.

**Scrolling**

- At the end, pills that add height keep the list at the end. The guest page needs an effect of its own for that: the present one
  watches the last id (`ts/guest/ChatPanel.tsx:58`), and its "mine is last" rule must not apply, or anybody's reaction would pull
  a reader down. "New messages" never shows for a reaction. The app's effect (`ts/host/ChatPanel.tsx:110`) runs already.
- Further up, a new pill must not move what is being read. Not every WebView takes care of that, so the list gets
  `overflow-anchor: none` and one shared hook that holds the first visible message in its place.

## 6. Notifications

No unread count, notice, sound or tab mark; `onNews` does not fire. For a reaction to **my** message, only while that room is on the
screen: the pill grows in within 150 ms (not with `prefers-reduced-motion`), and the guest page's live region says "Minsu reacted
👍 to your message"; a newer sentence replaces it. The app reads no chat aloud today, so nothing is added there.

## 7. SECURITY.md

- "only five kinds of messages from a guest" becomes **six**, with "a reaction to a chat message".
- Chat: a reaction is one emoji, checked by the server, and never reaches a terminal; with the limits of 3.3.
- Privacy: everybody who can see a message sees by name who reacted, also people who come in later. The reactions of somebody who
  left or was removed stay as long as the message.
- Known limit: with the common invite one person can react as several people from several browsers. A count is not a vote.

## 8. Tests

- **Rust.** `emoji.rs`: vectors, key. `chats.rs`: set, take back, order, each limit at and over its edge, bytes back to 0, gone with an
  evicted message, no message evicted by reactions, the 16 MB. `talk_tests.rs`: who gets a change in both rooms, `gone` for another's 1:1
  message, muted, chat off, paused, rates (chat still works), no-op told to nobody, reactions after leaving, return, removal and `make_way`.
  `mod.rs`: fixture; `react` with a `name` is refused. `server.rs`: `hello.react`, `reaction` before `result`, a newcomer's `chats`.
- **vitest.** Protocol: fixture, wrong `reactions` keeps the message, host mark rule. Vectors. Shared parts: repeats, 2 against 3 people, labels, one Tab
  stop, arrows, Escape, long press and what cancels it. Guest: no button without `hello.react`, own change back, disconnect, unread,
  end of the list. Host: the race of 2.3, reload, unread, `onNews`. `tests/share-bundle.test.mjs`.
- **By eye**, in both dev pages: four looks on a desktop and a 320 px phone, the app's panel at its narrowest, a long message, 20 pills, two long
  self-chosen names. Long press needs a real iPhone and Android phone.

## 9. Work split (one commit each, in this order)

1. **Server and protocol:** `rs/{mod,emoji,chats,talk,talk_tests,registry,server,host,host_talk,commands}.rs`, `src-tauri/src/main.rs`,
   `ts/{protocol.ts,protocolFixture.json,emojiText.ts,reactionVectors.json}` and tests. Nothing is visible yet.
2. **Shared parts and guest page:** `ts/reactions/*`, `ts/guest/` `chat.ts`, `useCollab.ts`, `transport.ts`, `wsTransport.ts`, `ChatPanel.tsx`,
   `GuestShareView.tsx`, `strings.ts`, `collab.css`, `calm.css`, `dev.tsx` and tests, `tests/share-bundle.test.mjs`. If it grows too large, long
   press with Copy is the part to split off.
3. **App and texts:** `ts/host/` `shareApi.ts`, `fakeShareApi.ts`, `chatStore.ts`, `ChatPanel.tsx`, `strings.ts`, `share-host.css`, `dev.tsx` and tests,
   `src/i18n/share.ts`; docs/TAB_SHARING.md (Chat, limits, commands, event, messages); SECURITY.md; one sentence in the guide's
   share step (`guide.step.share-tab.body`, 8 language files); and the changelogs:
   - CHANGELOG.md, 추가: "공유 대화의 메시지에 이모지로 반응할 수 있습니다. 누가 반응했는지 이름이 보이고, 읽지 않은 수는 늘지 않습니다."
   - CHANGELOG.en.md, Added: "You can react to messages in the share chat with an emoji. Names show who reacted, and the unread count does not go up."

## 10. Approaches considered

- **How reactions travel.** Picked: inside the message, plus one small message for each change. One consistent list for a newcomer, one shape
  to store. Sending all pills of a message on each change is simpler for the page, but can be tens of KB times every guest for one
  click. A separate list would have to be joined with the messages, and can name ones that are missing.
- **Who a person is.** Picked: the participant id, which survives a reconnect and is what messages use. By connection, a reload leaves
  reactions nobody can take back. By name, somebody else can have the same one.
- **Which emoji.** Picked: the rule of 3.2, which reuses tested code. Only the 358 of the panel would be tighter, but needs a second copy
  of the list on the server, and stored chats would depend on it.
- **A full room.** Picked: refuse. Dropping the oldest reactions would let one guest erase everybody's.

## 11. Open questions for the owner

1. **Do the reactions of a removed guest stay?** Recommended: yes, like the guest's messages. "No" adds a clean-up step on the server and one
   more message to the pages.
2. **On touch, may long-press replace selecting text, with a Copy button in the row?** Recommended: yes; otherwise the system's selection
   opens together with the row. The other way is a small button that always shows on phones.
3. **Is section 6 enough for a reaction to one's own message?** Recommended: yes, and nothing while the chat is closed. A mark on the Chat
   button would be a second kind of unread state on both sides.

## 12. As built

The owner said yes to all three questions of section 11. What differs from the sections above, or was open there:

- The components are in `ts/reactions/MessageReactions.tsx`, their state in `useReactions.ts` (section 5 said `Reactions.tsx`, which the Mac's
  file system takes for `reactions.ts`).
- The sentence of the guide is in `guide.step.share-requests.body`, which already explains the chat, not in `share-tab`.
- Pills grow in only at one's own messages.
- The host cannot react in the 1:1 room of a guest who was removed (`participantNotFound`), as nothing can be written there either.
- A repeat that changes nothing still counts for the rates.
- The app has no look for a change that is on its way. A second press before the event of the first is ignored.
- A pill has only the emoji and the number of people, never names (the owner, after seeing it in the app: names ate the narrow
  column). This replaces "up to 2 names inline" of sections 4 and 5. A button after the last pill opens the quick row, too.
- The list of names is running text: "You" first, then the others, each with the marks, separated by commas. Section 4 wanted one
  name a line, so that "Minsu, Jiyoung" as one name cannot pass for two people. Instead names are bold and the commas between
  people are not, and the marks stay elements of their own. The label of a pill has the same order and words.
- The list of names gets smaller and scrolls before it covers its own message. Only where a message fills a very low list it still does.
