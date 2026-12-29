# Guest page: a choice of style

Date: 2026-12-29. Status: built (web page of a shared tab only).

## Intent

The page that guests open had one look: comic, with ink outlines, hard shadows and drawn bursts. Next
to a terminal somebody reads for an hour that is loud. Guests now choose between two styles in the
settings menu, directly under the theme. The style and the theme are independent (2 x 3), each guest
chooses for themselves, and the choice stays in that browser. Nothing goes to the server or the host.

The first style is **Calm**. An unknown or unreadable stored value is Calm, too.

## The two styles

**Comic** is the look as it was in the light theme. In the dark theme it is softer (2026-12-30): the
one ink colour, 17:1 on the page, was the text and every thick outline and hurt the eyes. Outlines now
have their own variable, `--share-edge`: the ink in the light, `#a08f6f` in the dark (5.8:1 on the page,
5.1:1 on the panels). The dark text is 12.4:1, and the yellow, pink, cyan, mint and red fills are a step
darker, with their words still at 5.3:1 or more. Calm sets `--share-edge` to its own ink.

**Calm** takes the colours of the terminal: lines of 1 px, corners of 2 px, no shadows, no pattern, no
movement, normal weights except for titles, names and problems. The bursts and the empty speech
bubble are hidden, their words stay as plain text. The states keep their signs and words.

| | Calm dark | Calm light | Comic dark | Comic light |
|---|---|---|---|---|
| page | `#1e1e2e` | `#dcdbd7` | `#15131a` | `#fff6dc` |
| panels | `#181825` | `#e4e3df` | `#231f2c` | `#fffdf6` |
| text | `#cdd6f4` | `#24273a` | `#ddd3ba` | `#111` |
| muted text | `#a6adc8` | `#454960` | - | - |
| lines | `#313244` | `#6c6e76` | `#a08f6f` | `#111` |
| pressed | `#313244` | `#c9c8c3` | several | several |
| accent | `#89b4fa` | `#1b4db8` | several | several |
| on the accent | `#1e1e2e` | `#f4f3ef` | `#111` | `#111` |
| ok | `#a6e3a1` | `#22611a` | `#58b083` | `#5be39b` |
| warning | `#f9e2af` | `#7a4700` | `#d9655a` | `#ff5a4f` |

- Text is at least 4.5:1.
- Calm light was changed on 2026-12-30: the page was so bright around the dark terminal that it hurt the
  eyes, and lines of 1.3:1 could not be seen. The page is dimmer and a little warm (L* 87), nothing is
  white, and on the page and the panels the text has 10.6 and 11.5, the muted text and the edge of a
  field 6.4 and 6.9, the lines 3.7 and 4.0. The lines are now too dark to be a background, so a pressed
  button has its own colour.
- Accent, ok and warning are lines and fills; the word beside them says the state. In the light theme
  they are dark enough for small text (accent 5.4, ok 5.4, warning 5.5 on the page). The accent is too
  dark on the terminal, so the frame of its focus is `#1e66f5` there (3.3).
- There is no red: what was refused, lost or cut has the warning colour and its word.
- The colours of the terminal are a choice of their own, see below. Page and terminal are one piece in
  Calm dark.

Places and order are the same in both styles. The thinner lines give a few pixels back to what is
inside them, and a notice is less high without its burst.

## Colours of the terminal

Added on 2026-12-30. A dark terminal in the middle of a light page is hard on the eyes, but some guests
want exactly that. So there is a third choice, "Terminal colours", under the style:

- **Match the theme** (the first one): light on a light page, dark on a dark one, also when the system
  changes while the page is open.
- **Dark** and **Light**: always that, whatever the page is.

It is independent of theme and style, and stored in the browser as `terminal` in `GuestPrefs`. An
unknown or unreadable value is Match. The host's own colours are not sent, and nothing about this goes
to the server.

The dark colours are the ones there were. The light ones come from Catppuccin Latte, made darker. The
background is a warm grey a little lighter than the panels of Calm light, because Latte's `#eff1f5`
is bluish and brighter than everything around it. Contrast on the background:

| | normal | | bright | |
|---|---|---|---|---|
| background | `#ebeae5` | - | | |
| text, cursor | `#3f4259` | 8.2 | | |
| black | `#5c5f77` | 5.2 | `#62657b` | 4.8 |
| red | `#c30e35` | 5.1 | `#a50b2c` | 6.5 |
| green | `#2c7520` | 4.8 | `#235f19` | 6.4 |
| yellow | `#8f5a00` | 4.8 | `#774a00` | 6.3 |
| blue | `#1a56d6` | 5.2 | `#1546b3` | 6.8 |
| magenta | `#a83a88` | 4.8 | `#8c2e71` | 6.4 |
| cyan | `#0f6f76` | 4.9 | `#0b5a60` | 6.6 |
| white | `#7a7d90` | 3.4 | `#7f8297` | 3.1 |

The two whites are lighter because programs use them as backgrounds, too. As text they are readable
all the same: `minimumContrastRatio` is 4.5 for every palette, as in the host's terminal, and xterm
changes text that has less. That also covers programs that write in a light colour of their own.

What follows the terminal and not the page: the area below the rows (`--share-screen-bg`), the scroll
bars, and the frame that shows the focus. `data-terminal="light|dark"` on `.share-guest` says which it
is. The buttons and the header over the terminal have a background of their own.

**Limit:** the palette covers the default colours and the 16 named ones. What a program chooses from
the 256 colours above those, or as RGB, stays as it is. The red and green rows of a diff in Claude Code
are dark bars on a light terminal; their text is still 4.5:1, but less clear than on a dark terminal
(measured with the sample page: 4.5 and 4.7 instead of 9.8 and 5.5). Dim text is 2.4:1 instead of 3.9.
Changing such colours would need a guess about what each one means, so it is not tried. A guest whom it
disturbs chooses Dark.

Approaches considered:

1. **Follow the theme at first, with a fixed choice for those who want one (chosen).** The page is in
   one piece without the guest doing anything.
2. **Dark at first, light on request.** Best for the colours programs write out, but a guest with a
   light system keeps the bright page around a dark block, which was the complaint.
3. **Send the host's palette.** The guest would see what the host sees. It needs the protocol, the
   server and the app, and the host's taste would decide about the guest's eyes.

## How

- `data-style="calm|comic"` on `.share-guest`, next to `data-theme`; the stored choice is `style` in
  `GuestPrefs` (`layout.ts`).
- `calm.css` comes after the other two. It sets the custom properties again and takes back what the
  comic style writes out. Every selector starts with `.share-guest[data-style="calm"]`; a test checks
  it, so Calm cannot reach the comic style. A test reads the colours and computes the contrast.
- `page.css` paints the page before the script runs, in Calm. `main.tsx` puts the stored style on
  `<html>` first thing, `applyPageTheme` keeps it there with the colours of the browser's own parts. A
  guest who chose Comic can see the calm background until the script runs, as with a chosen theme.

A new part of the page needs its comic rules and, where those write out a colour, a line of 2 px or
more, a shadow or a weight, a rule in `calm.css`.

## Approaches considered

1. **One attribute and custom properties, in the one stylesheet of the page (chosen).** Changes at
   once, works like the theme, needs no request, and the comic rules stay untouched.
2. **Two stylesheets, one loaded.** Sizes and places would be there twice and drift apart. The app's
   server hands out fixed file names, so a second file would need a change in Rust, and changing the
   style would show the page without one for a moment.
3. **A default set by the host.** Needs the protocol, the server and a setting in the app for a matter
   of taste of the person who looks. It can still be added: it would only replace the default.
