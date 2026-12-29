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
| page | `#1e1e2e` | `#eff1f5` | `#15131a` | `#fff6dc` |
| panels | `#181825` | `#e6e9ef` | `#231f2c` | `#fffdf6` |
| text | `#cdd6f4` | `#4c4f69` | `#ddd3ba` | `#111` |
| muted text | `#a6adc8` | `#5c5f77` | - | - |
| lines | `#313244` | `#ccd0da` | `#a08f6f` | `#111` |
| accent | `#89b4fa` | `#1e66f5` | several | several |
| on the accent | `#1e1e2e` | `#ffffff` | `#111` | `#111` |
| ok | `#a6e3a1` | `#40a02b` | `#58b083` | `#5be39b` |
| warning | `#f9e2af` | `#df8e1d` | `#d9655a` | `#ff5a4f` |

- Text is at least 4.5:1. The muted text first proposed for the light theme, `#6c6f85`, has 4.37 on the
  page and 4.06 on the panels, so it is `#5c5f77` (5.53 and 5.14).
- Accent, ok and warning are only lines and fills. In the light theme they are too pale for text
  (accent 4.34, ok 2.96, warning 2.31 on the page). The word beside them says the state.
- There is no red: what was refused, lost or cut has the warning colour and its word.
- The terminal stays dark in every theme, because programs on the host choose their colours for the
  background there. Page and terminal are one piece in Calm dark; in Calm light the page is around a
  dark terminal.

Places and order are the same in both styles. The thinner lines give a few pixels back to what is
inside them, and a notice is less high without its burst.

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
