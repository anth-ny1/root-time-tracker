# Root Turn Timer — Mobile UX & Front-End Review

Reviewer: mobile UX + front-end. No code was changed.

**Method.** Served the app with `python3 -m http.server 8080` and drove it with Playwright/Chromium
under touch emulation at `deviceScaleFactor: 2` in iPhone SE (375×667), iPhone 14 Pro (393×852),
Pixel 7 (412×915), landscape phone (844×390) and 320×568, in light and dark, with and without
`prefers-reduced-motion`, plus a viewport-height sweep (745 → 480) and a desktop pass at 1280×800.
~120 screenshots were captured and looked at. Contrast ratios and tap targets were computed
in-page against composited backgrounds; hit-testing used `document.elementFromPoint`. The
insecure-origin behaviour was verified against a non-localhost origin (`http://192.0.2.2:8080`).

The engine is careful, the faction picker is genuinely good, and the dark play screen is handsome.
Almost everything below is layout containment, state legibility, and polish — not logic.

---

## Top 5 changes that would most improve this app

1. **Fix the four layout-containment bugs that put controls out of reach.** `.sheet` has no
   `overflow`, so in landscape the game menu is cut off and *End game / Abandon are physically
   unreachable*. `.screen` uses `min-height: 100dvh` instead of `height`, so the setup **Next /
   Start game** footer and the stats **Rematch / New game** footer sit ~250 px below the fold on
   every phone. And on short viewports the composition and "Next:" lines get sliced in half by
   `.play-main { overflow: hidden }`. These are four one-line CSS fixes with outsized impact.
2. **Move the turn-order strip out of the top bar onto its own full-width row.** Right now the
   strip gets 107–199 px of width while four chips need 206 px — so **a 4-player game shows 3 of 4
   chips on every phone tested**, and a 6-player game shows 3 of 6. The feature that exists to
   show who is hoarding time cannot show it. There is 150–200 px of dead vertical space on the
   play screen to move it into.
3. **Give "low time" and "paused" persistent visual states, and put a word on the expired
   screen.** The low-time warning is a 600 ms opacity blink and nothing else — a muted user who
   glances at the phone at 0:25 sees a screen identical to 2:25, and with `prefers-reduced-motion`
   the blink is 1 ms, i.e. no warning at all. Paused and running differ only by the word in a small
   secondary button.
4. **Stop the two silent no-ops.** The toast overlays and *swallows taps on the bottom 40 % of the
   giant primary button* for 4 s after an undo; and the 400 ms same-control debounce eats the
   "Confirm +1:00" tap if the second tap lands under 400 ms — on the most stressful screen in the
   app, with zero feedback.
5. **Make setup cheap.** 13 taps and 4 scrolls to configure four players, every session, with a
   required first-player tap that has no default and a "Next" button you have to scroll to find.
   Pre-fill the previous roster, default the first player to position 1, and pin the footer.

---

# BLOCKER

### B1 — Landscape: "End game" and "Abandon game" are unreachable
**Files:** `styles.css` `.sheet` (max-height: 84dvh, no `overflow`), `.sheet__body` (line ~1249);
`index.html` `#menu-sheet .sheet__body` (missing `sheet__body--scroll`).

**Repro:** 844×390, any live game → tap ⋯. Measured: sheet box is 62.4 → 390 (max-height 327.6 px),
but menu items lay out at Pause 143–209, View stats 217–283, Settings 291–357, **End game 365–431,
Abandon 439–505** against a 390 px viewport. `.sheet` has `overflow: visible` and
`#menu-sheet .sheet__body` has `overflow-y: visible`, so the overflow spills past the viewport
bottom with nothing to scroll. Playwright cannot click `#btn-menu-end-game` at all ("element is
outside of the viewport" after scrolling). Screenshot `land-menu-open.png` shows the sheet
guillotined mid-word on "End game".

**Impact:** A phone in landscape on the table cannot end or abandon a game. Same failure on any
short viewport (iOS Safari with the keyboard up, split view).

**Fix:** `.sheet { overflow: hidden; }` and give `#menu-sheet`'s body the `sheet__body--scroll`
modifier (`flex: 1 1 auto; min-height: 0; overflow-y: auto`) — the settings sheet already does this
and behaves correctly.

---

### B2 — Setup and Stats footers are below the fold on every device
**File:** `styles.css` line 170 `.screen { min-height: 100vh; min-height: 100dvh }`,
line 479 `.screen--setup`, line 1050 `.screen--stats`.

**Repro:** open the app → **New game**. Measured `.setup__foot` top on *every* device: **y = 914**.
Viewports: SE 667, iPhone 14 Pro 852, Pixel 7 915, landscape 390. `.setup__body` has
`flex: 1 1 auto; min-height: 0; overflow-y: auto` — clearly intended to be the scroller — but
because the parent is `min-height` rather than `height`, the flex container grows with its content
and `scrollHeight === clientHeight` (840 = 840). The body never scrolls; the whole document does,
and the footer lands at the document bottom.

Same on stats: 6 seats at 375×667 puts `.stats__foot` at 599–756 (Rematch/New game clipped);
in landscape it is at **578–735 against a 390 px viewport** — entirely off-screen after End game.

**Impact:** A first-time user on step 1 sees three seat rows and *no way forward*. They must
discover that the page scrolls. Every wizard step repeats this, including **Start game**.

**Fix:** `.screen--setup, .screen--stats { height: 100dvh; max-height: 100dvh; }` (keep
`min-height: 100vh` as the fallback). `#screen-play` already does this correctly at line 812 and is
rock solid across the whole 745→480 height sweep.

---

### B3 — Landscape + gap-restore banner: the timer numeral is drawn on top of the seat band
**Files:** `styles.css` landscape two-column block; `#gap-banner`; `.play-main`.

**Repro:** 844×390, reload with a running turn that ran >60 s while closed
(`runningSince = now − 252000`). Screenshot `land-71-gapbanner-plus-toast.png`: **"4:07" is
rendered straight through the words "Marquise de Cat"** — the numeral and the seat band occupy the
same pixels. Measured: `#seat-band` top 69, `#gap-banner` top 69 — both claim the same origin in
the left column, and the 93.6 px banner leaves the numeral nowhere to go.

**Impact:** Neither the time nor whose turn it is can be read. This is the exact recovery screen a
table hits after someone locks the phone mid-turn.

**Fix:** In the landscape grid, make the banner a full-width row spanning both columns above the
two columns, and give the left column `min-height: 0` with the numeral a height-aware size
(see MJ4).

---

### B4 — "New game" from the stats *peek* destroys a live game with no confirmation
**Files:** `index.html` `#btn-new-game-stats` in `.stats__foot`; `js/app.js` new-game handler.

**Repro:** live game, round 3 → ⋯ → **View stats** → scroll → **New game**. Measured immediately
after: `localStorage.getItem('rootTimer.game.v1')` → **`null`**, `#confirm-sheet[data-open]` →
`"false"`, screen → `setup`. No confirm sheet, no toast, no undo.

`Rematch` is correctly `hidden` in peek mode; `New game` is not. R5.3/T14 requires a two-step
confirm for the destructive path, and this is the destructive path.

**Impact:** Two taps from a running game to a wiped game. The button sits 84 px under "Back to
game" in the same footer — the natural place for a mis-scroll to land (it is at y 641–697 on a
667 px viewport, i.e. mostly below the fold, so people scroll *toward* it).

**Fix:** hide `#btn-new-game-stats` in peek mode exactly as `#btn-rematch` is hidden, or route it
through the same confirm sheet Abandon uses.

---

### B5 — The toast covers and swallows taps on the primary button
**File:** `styles.css` `#toast` (line 1283) — `position: fixed; bottom: safe+20; z-index: 70`, no
`pointer-events`.

**Repro:** 375×667, start a turn, end it, tap **Undo**. Measured: toast rect 575–647; `#btn-primary`
rect 455–655. `document.elementFromPoint` at 75 % and 90 % of the button's height returns
`toast-text` and `toast`. `getComputedStyle(#toast).pointerEvents === 'auto'`.

**Impact:** For 4 s after every undo — precisely when the table is hurrying to restart the turn —
the bottom 40 % of the 200 px "hit me" button is dead. The user taps, nothing happens, no feedback.
The same overlap occurs for the copy-summary and grant toasts.

**Fix:** `#toast { pointer-events: none; }` (nothing in the toast is interactive), and lift it above
the primary button — anchor it to the bottom of `.play-main` rather than the viewport, or
`bottom: calc(var(--safe-bottom) + 12px + <primary height>)`.

---

# MAJOR

### MJ1 — The turn-order strip shows 3 chips no matter how many players there are
**Files:** `index.html` `#play-topbar` (round pill + strip + undo + menu on one row);
`styles.css` `#play-topbar`, `#turn-strip`.

**Measured** (`overflow-x: auto`, chips 46–49 px wide + 6 px gap → 206 px for four, 311 px for six):

| viewport | strip clientWidth | chips fully visible, 4 players | 6 players |
|---|---|---|---|
| 320 | 107 | **2 of 4** | 2 of 6 |
| 375 | 162 | **3 of 4** | 3 of 6 |
| 393 | 180 | **3 of 4** | 3 of 6 |
| 412 | 199 | **3 of 4** | 3 of 6 |
| 1280 (desktop) | wide | 4 of 4 | 6 of 6 |

The integrator flagged this at 390 px; it is worse than that — **it is broken at every phone width,
including for the default 4-player game.** Screenshot `se-20-between.png` shows the fourth chip
sliced vertically down the middle by the Undo button.

The remedy the code offers is a horizontal swipe inside a 44 px-tall, ~180 px-wide sliver at the
very top of the screen, adjacent to the notification shade pull-down on both iOS and Android. That
is the single worst place on a phone to ask for a horizontal drag, and it defeats R4.10's entire
purpose ("so the table can see who is hoarding time").

**Fix:** give the strip its own full-width row directly under the top bar (there is 150–200 px of
dead vertical space between "Next: …" and the secondary row on every device — see
`se-20-between.png`), and shrink the round pill to `R3` (currently `ROUND 3` at 12 px with `.1em`
tracking eats 99 px of the 375 px row). Six 46 px chips + gaps = 311 px, which fits a full-width
row at 320 px with room to spare.

---

### MJ2 — Low time has no persistent visual state, and none at all under reduced motion
**Files:** `styles.css` lines 1040–1047 (`@keyframes flash`, `#timer[data-flash]`),
lines 1386–1395 (reduced-motion block); `js/ui.js` `flashNumeral()`.

The only visual treatment for crossing `warnSeconds` is a single 600 ms opacity blink
(`opacity: 1 → .18 → 1 → .18 → 1`) of the numeral. Screenshot `se-40-warning-gapbanner.png` at
**0:25 remaining with a 30 s threshold** is pixel-for-pixel the same design as the screen at 2:25 —
same near-black numeral, same everything.

Under `prefers-reduced-motion: reduce`, the blanket `animation-duration: 1ms !important` reduces the
flash to nothing. So a user who is muted (iOS hardware silent switch — undetectable from the web,
as the spec itself notes) **and** has reduced motion on gets *zero* signal that they are 25 seconds
from a hard stop. R9.3 says "the visual channel alone must be sufficient to understand the state."
It is not.

Separately, a blink that drops text to 18 % opacity reads as a rendering glitch, not an alert.

**Fix:** add a persistent state — `#app[data-low="true"] #timer-value { color: var(--warn) }` plus a
thin amber rule under the numeral, held for the whole sub-threshold period, and keep it under
reduced motion (it is information, exactly like the red expired surface the code already exempts).
Replace the opacity blink with a single scale/colour pulse that never makes the digits unreadable.

---

### MJ3 — Paused and running are visually identical
**Files:** `index.html` `#secondary-row`; `js/ui.js` primary/pause labelling.

Compare `se-21-running.png` and `se-22-paused.png`: the only differences are the word "Pause" vs
"Resume" in a low-emphasis 64 px secondary button, and a numeral that happens to be still. Nothing
on the timer, the seat band, the primary button or the top bar changes.

At a table, three feet away, mid-conversation, nobody can tell whether the clock is running. That
matters here more than in most apps: the menu and the stats peek *silently pause the game* (R5.4,
which the code implements correctly — verified: opening ⋯ moves `TURN_RUNNING → TURN_PAUSED` and
closing leaves it paused). A user who opened the menu to check something and closed it will believe
the clock is running when it is not.

**Fix:** in `TURN_PAUSED`, replace the composition sub-line with a `PAUSED` pill in the warning
colour, and drop the numeral to ~55 % opacity. One state, unmistakable, no extra chrome.

---

### MJ4 — Short viewports slice the composition and "Next:" lines in half
**File:** `styles.css` `#timer-value { font-size: clamp(72px, 26vw, 220px) }`,
`.play-main { overflow: hidden }`.

**Repro:** 393×480 (screenshot `h480-play.png`). Measured: `#next-up-line` bottom 238 vs
`#secondary-row` top 226 — `.play-main`'s content is taller than its box, so `overflow: hidden`
guillotines the last two lines horizontally through their x-height. The result is a strip of
half-letters that reads as a broken render.

The same thing happens in *portrait* at 375×667 whenever the gap-restore banner is showing —
screenshot `se-71-gapbanner-plus-toast.png` shows "Next: Eyrie Dynasties" with its descenders cut
off. That is a normal, reachable state (reload after a >60 s absence).

The root cause: the numeral is sized purely off `vw` and never off available height. It stays at
102 px at 480 px tall.

**Fix:** `font-size: min(clamp(72px, 26vw, 220px), 22dvh)` on `#timer-value` (and the corresponding
`data-len="7"/"8"` rule), so the numeral yields height when there isn't any. Add `min-height: 0` to
`.play-main`'s children where needed.

---

### MJ5 — "Confirm +1:00" silently does nothing if you tap it too fast
**Files:** `js/app.js` 400 ms same-control idempotence guard (R13.11) applied to `#btn-extra`;
`index.html` `#btn-extra`.

**Measured** — arm the button, then confirm after N ms:

| gap between the two taps | result |
|---|---|
| 120 ms | **no grant**, phase stays `TURN_EXPIRED`, no toast, button still reads "Confirm +1:00" |
| 250 ms | **no grant**, same |
| 420 ms | grant applied, `TURN_PAUSED`, `1:00`, toast "1:00 added for Marquise de Cat" |
| 700 ms | grant applied |

R6.4's two-tap design assumes a deliberate second tap. But the debounce that exists to protect
`END TURN` from a double-tap is also gating the confirm, so an eager thumb — the normal thumb on
the red screen — gets nothing, with **no feedback of any kind**. The user's next move is to tap
again, which works; they never learn why the first attempt failed, and if the button had disarmed
in between they would have re-armed instead of granting.

**Fix:** exempt `#btn-extra` from the 400 ms guard (its own two-tap arming already provides the
protection the guard exists for), or shorten its window to ~120 ms. Either way, give a rejected tap
*some* feedback — a shake, or a brief "tap again to confirm".

---

### MJ6 — The storage banner covers the ⋯ menu and Undo on the play screen
**File:** `styles.css` `.storage-banner` (line 1310) — `position: fixed; top: safe+8; z-index: 65`.

**Measured** at 375×667 with the banner shown on PLAY: banner rect 12,8 → 363,70; `#play-topbar`
occupies 0–71 with `#btn-undo` and `#btn-menu` centred at y≈35. `document.elementFromPoint` at the
centre of `#btn-menu` returns **`btn-storage-dismiss`**; at the centre of `#btn-undo` it returns
**`storage-banner-text`**.

**Impact:** In exactly the situation where the user most needs the app to behave (Safari private
mode, site data disabled — the game is not being saved), they cannot open the menu, pause from the
menu, view stats, end the game, or undo, until they hit the small × . The banner text is not even
about play; it is about persistence.

**Fix:** make the banner participate in flow above `#play-topbar` (push the bar down) rather than
overlay it, or move it to the bottom above the toast. Never let a `role="status"` element sit on top
of controls.

---

### MJ7 — The expired screen never says what happened
**Files:** `index.html` `#composition-line`, `#next-up-line`, `js/ui.js` expired render;
`js/app.js` assertive announcement.

Screenshot `se-30-expired.png`: the red surface and `0:00` do the work, and they do it well — the
state reads instantly at three feet. But:

- The sub-line still reads **"3:00 allotment + 0:20 banked"**, a sentence about time that exists.
  Nothing on the screen says *expired*, *out of time*, or *hard stop*. Colour is the sole carrier
  of the most important state in the app, which is the one thing R3.7 refuses to allow anywhere else.
- **The `aria-live="assertive"` region is empty when the app opens directly into `TURN_EXPIRED`**
  (measured: `#live-assertive.textContent === ''` on a fresh load of a saved expired game). R7.4
  requires "Time expired for <seat>". It fires on the live transition only; the reload path
  (AC26 — a real, common path) announces nothing. A screen-reader user reopening the app is told
  nothing at all.
- `#composition-line` and `#next-up-line` in the expired state measure **4.03:1** (`#F4CFCC` on
  `#C62026`) at 16 px/600 — below the 4.5:1 R11.10 demands.

**Fix:** in `TURN_EXPIRED`, replace the composition line with `TIME EXPIRED — <seat>` in the
expired foreground; announce assertively on restore as well as on transition; lighten `--text-dim`
in the expired scope to `#FDE9E8` (≥ 5.5:1).

---

### MJ8 — The "Sound" switch is on while sound does not work
**Files:** `index.html` `#toggle-sound` (`checked`) + `#sound-status`; `js/ui.js`
`setSoundStatus()`; `js/app.js` `onPrimary()` unlock fallback.

On setup step 4 (`se-10-setup4.png`) the Sound switch renders **on** while the note underneath reads
*"Tap "Enable sound" to switch it on."* Two controls in the same row contradicting each other. A
first-time user reads the switch, not the 13 px note, and never taps the small ghost `Enable sound`
button.

The app does recover — `onPrimary()` attempts `A.unlock()` on the first tap of START TURN, which is
a genuine gesture and works. But the user has no way to know that, and if they mis-read the state
they may believe the sound failed and go hunting.

**Fix:** render the Sound switch as *off* (or indeterminate) until `audioUnlocked`, and make the
switch itself perform the unlock when turned on — the change event is a user gesture. Then the
separate "Enable sound" button can be a test-tone affordance, or can disappear entirely.

---

### MJ9 — Nothing responds to text-size settings
**File:** `styles.css` line 119 `-webkit-text-size-adjust: 100%`; 64 `font-size` declarations, **0 in
`rem`**.

**Measured:** setting `document.documentElement.style.fontSize = '24px'` changes nothing anywhere
(`se-92-bigtype-play.png` is byte-identical in layout to the default). Every size is a hard px
value, and `-webkit-text-size-adjust: 100%` explicitly opts out of Android Chrome's font boosting.

PLAY survives this because everything on it is already huge. SETUP and STATS do not: 15–16 px body
text, 13 px notes, a 12 px round pill and a **10 px** bank badge that no accessibility setting can
enlarge. WCAG 1.4.4 (Resize Text) is not met for those screens.

**Fix:** express the non-display type in `rem` off a `:root { font-size: 100% }` and drop the
`text-size-adjust` override (or set it to `auto`). Keep the numeral, seat band and primary button on
`clamp()` in viewport units — they are display type and are fine.

---

# MINOR

### MN1 — Setup step 3 has no default first player
`#btn-setup-next` is `disabled` on arrival with the validation "Choose who goes first." (verified on
all four viewports). Step 2 already established a cyclic order; position 1 is the obvious default
and R5.1's rotation is a no-op for it. Pre-select it, show it ticked, and let Next work immediately —
that removes a required tap and a dead-end state from the critical path.
Also: the step-3 rows show no position numbers, so the order established one screen earlier is
invisible here.

### MN2 — Switching Faction ↔ Name silently discards the seat's identity
Tapping the "Name" segment on a configured seat and tapping "Faction" back leaves the seat empty
(screenshot `se-06b-after-mode-toggle.png`) and re-disables Next with no explanation. R13.10 requires
the release; it does not require doing it invisibly. Show a toast ("Marquise de Cat released") or
restore the previous identity when the user switches straight back.

### MN3 — The sticky setup header slices the first field label
`se-10-setup4.png`: "MINUTES PER TURN" is cut horizontally in half by `.setup__head`
(`position: sticky; top: 0`) because `.setup__body` has no `scroll-padding-top`. Add
`scroll-padding-top: <head height>` and a small top padding.

### MN4 — Names truncate while whitespace goes unused
Step 2 (`se-07-setup2.png`): "Woodland …", "Undergrou…", "Corvid Con…" — truncated at ~190 px while
two 56 px arrow buttons and a drag handle consume the rest of a 343 px row. The stats table
(`se-stats6.png`) truncates "Lord of the …", "Undergrou…" in a 275 px seat column while the numeric
columns carry generous padding. The faction name is the primary identity; it should be the last
thing to give. Stack the ↑/↓ arrows vertically at 44×44, or let the name wrap to two lines.

### MN5 — The stats table hides two columns with no scroll affordance
Measured `.table-scroll`: `scrollWidth` 449 vs `clientWidth` 341 at 375 px. **Extra** and **Bank** —
the two stats the "+ Extra time" and banking features exist to report — are off-screen with only a
sliver of a column edge as a hint. Add a right-edge gradient mask that disappears at scroll end, or
fold Extra/Bank onto a second line per row and drop the horizontal scroll entirely.

### MN6 — No press feedback on most tappable things
`styles.css` sets `-webkit-tap-highlight-color: transparent` on `.chip, .seg-btn, .color-swatch,
.faction-tile, .menu-item, .first-player-row, .seat-row__identity-btn, .pick-chip, .ladder-slot`,
but only `.btn`, `.btn--top` and `#btn-primary` have an `:active` rule. So tapping a faction tile, a
warning chip, a Faction/Name segment, a menu item or a colour swatch produces **nothing at all**
until the resulting state change lands. Add `:active { transform: scale(.97); filter: brightness(.94) }`
to the same selector list.

### MN7 — Modals do not trap focus
Measured in the menu sheet (`aria-modal="true"`, scrim up): Tab past "Abandon game" moves focus to
`#turn-strip`, `#btn-undo`, `#btn-menu` — behind the scrim. Escape does close the sheet (good), and
initial focus does land inside it (good). Add a wrap-around trap, or `inert` on `#app`'s screens
while a sheet is open.

### MN8 — `#turn-strip` is the first tab stop on the play screen
Because it is a `overflow-x: auto` div, Chrome makes it focusable, so keyboard order on PLAY is
`turn-strip → btn-menu → btn-primary` (Undo is skipped while disabled — correct). A scroll container
as the first stop before any control is untidy; give it `role="group"` and a sensible position, or
`tabindex="-1"` once the strip is no longer scrollable (see MJ1).

### MN9 — Wake lock is silently dead on the stated deployment, and the copy blames the device
Verified on `http://192.0.2.2:8080`: `isSecureContext: false`, **`'wakeLock' in navigator === false`**,
`navigator.clipboard === undefined`. (Screen Wake Lock *is* supported in iOS Safari 16.4+ and Android
Chrome — the blocker is the insecure origin, not the browser.) `js/app.js:214` therefore always takes
the `showWakeNote()` path, and `#wakelock-note` reads *"Not available on this device — keep your
screen timeout long."* That is factually wrong and points the user at the wrong fix.
Two problems: (a) the note only ever appears inside setup step 4 and the settings sheet, so a user
who never opens either never learns the screen will sleep mid-turn; (b) the copy should say
*"Needs a secure connection (https). Over plain http, set your screen timeout longer."*
Clipboard degrades correctly — the `execCommand` fallback fired and produced "Summary copied."

### MN10 — "Add to Home Screen" on iOS will look broken
`index.html` head: `<link rel="apple-touch-icon" href="icon.svg">`. **iOS does not accept SVG for
`apple-touch-icon`** — it needs a PNG (180×180 ideally). `icon-192.png` already exists and is not
referenced. There is also no `<meta name="apple-mobile-web-app-capable" content="yes">` and no
`apple-mobile-web-app-status-bar-style`, so an iOS home-screen launch opens in Safari chrome rather
than standalone, and gets a screenshot thumbnail instead of the icon. On Android over plain http the
manifest will not trigger an install prompt at all (no secure context) — worth stating in the README
rather than leaving as a mystery.
Also `<meta name="theme-color" content="#14141B">` is a single dark value with no
`media="(prefers-color-scheme: light)"` companion, so in light mode the status-bar band is dark navy
above a cream app.

### MN11 — Woodland Alliance fails contrast everywhere it appears
Computed: ink `#101014` on `#2E8B4F` = **4.45:1** (needs 4.5). Affects `.faction-tile__name`
(16 px/700), `.faction-tile__glyph` (13 px/800), `.seat-chip__glyph` (13 px/800),
`.seat-chip__badge` (10 px/700) and `.stats-row__glyph` (11 px/800) — none of which qualify as
large text. The spec's own table records 4.45 and calls it a pass; it isn't. Darkening the green to
`#297A45` takes it to ≈5.0:1 and stays clearly separable from Riverfolk teal. Every other
faction/foreground pairing passed.

### MN12 — H:MM:SS shrinks the numeral far more than it needs to
`#timer[data-len="7"|"8"] { font-size: clamp(48px, 16vw, 150px) }` vs `26vw` for `M:SS`. Measured at
320 px: `1:23:45` renders at **51.2 px** and occupies 205 px inside a 296 px box — **90 px of unused
width**. The moment any seat banks past an hour, the numeral halves in height mid-game, which reads
as a bug. `clamp(56px, 21vw, 150px)` yields ~67 px at 320 and still fits.

### MN13 — 10 px bank badges and a 12 px round pill are below the table-legibility bar
At 375 CSS px on a ~65 mm-wide phone, 10 px ≈ 2.7 mm cap height ≈ 10 arcmin at three feet —
right at the acuity limit, in tabular figures, on a coloured chip. The numeral (97 px ≈ 97 arcmin)
and the seat band (28 px) are excellent; these two are not. Once the strip moves to its own row
(MJ1) there is room for 12–13 px badges.

### MN14 — Validation copy is redundant
Step 1 with one unset seat: *"Seat 4 has no faction chosen. Seat 4 has no color chosen."* A faction
implies its colour; the second sentence is noise and reads like a double failure. Say
"Seat 4 needs a faction."

### MN15 — Live settings sheet is a downgrade from the same settings in setup
`#live-allotment-input` is a bare `<input type="number">` with no −/+ steppers and no 1/2/3/5/10
chips, while setup step 4 has both (`se-24-settings.png` vs `se-10-setup4.png`). Tapping it raises
the numeric keyboard over the sheet mid-game. Reuse the stepper + chips control; it is the same
markup.

### MN16 — "New game" forgets the roster
Verified: after End game → New game, all four seat rows read "Choose…" and the count resets to the
default. The same four friends playing the same four factions re-tap eight tiles every session.
Pre-fill from the last game's roster (settings already persist), with the picker one tap away to
change anyone.

---

# NIT

- **N1 — The seat-colour glow is dated.** `#seat-band { box-shadow: … 0 18px 46px -16px var(--seat-color) }`
  paints a soft coloured bloom under the band. In dark mode (`se-dk-between.png`) it reads as a 2010
  Web 2.0 glow; over the red expired surface (`se-30-expired.png`) the blue band's halo turns into a
  muddy purple smear that looks like a compositing artifact. Drop it, or replace it with a 2 px
  bottom rule in the seat colour.
- **N2 — Two label systems on one screen.** Setup step 4 mixes uppercase-tracked micro-labels
  ("MINUTES PER TURN", "LOW-TIME WARNING") with sentence-case bold labels inside cards ("Cap banked
  time", "Sound", "Keep screen awake"). Pick one.
- **N3 — Uneven vertical rhythm in the wizard.** Gaps between blocks on step 4 run 16 / 8 / 28 / 12 px
  with no discernible scale. Put the whole wizard on a 4 px scale with two sizes (12 and 24).
- **N4 — Seat rows are 136 px tall for one choice.** The Faction/Name segmented control renders under
  every row, always, even though almost every game is all-factions. 4 seats = 568 px of list. Collapse
  the segment into a small "use a name instead" link inside the picker, or a per-row overflow.
- **N5 — Ragged faction grid.** Two-line tiles ("Woodland Alliance", "Underground Duchy") sit beside
  one-line tiles, and the eleventh tile is orphaned in the left column. `min-height: 82px` on every
  tile plus a matched line-height would square it up.
- **N6 — The idle screen is mostly void.** ~400 px of empty space between the blurb and "New game"
  (`smoke.png`, `se-01-idle.png`). `justify-content: space-between` with only three children. Either
  centre the group and pin the button, or fill the space with the one thing a first-timer would
  benefit from: a two-line "how it works" (grant → count down → bank the rest).
- **N7 — BETWEEN_TURNS leaves a visible hole.** `#secondary-row { visibility: hidden }` reserves 64 px
  plus a 24 px margin of nothing above the primary button. Reserving the space is right; make it look
  deliberate by putting the "Next: …" line there, or by moving the strip into it (MJ1).
- **N8 — Light and dark are two different brands.** Light uses a burnt-brown accent, dark uses gold
  amber. Both are attractive; together they don't read as one product. The dark play screen is the
  better of the two — consider pulling light's accent toward it.
- **N9 — Undo toast drops its final period.** Renders "…— Round 3" where R6.9 specifies "…— Round 3."
- **N10 — Destructive confirm puts "End game" in the thumb zone.** `se-25-confirm.png`: the red
  destructive button is bottom-right where the primary button normally lives. Swap it left, or make
  Cancel the wider of the two.
- **N11 — Extra-time button label goes stale after a grant.** `#btn-extra` still reads "Confirm
  +1:00" after the grant lands. Harmless today (the element is correctly `hidden` in `TURN_PAUSED`),
  but it will surface the moment the button is reused.
- **N12 — Name editor and the on-screen keyboard.** Focusing `#name-input` in the full-screen name
  overlay will raise a ~300 px keyboard over the colour grid *and* the Save button. Add
  `interactive-widget=resizes-content` to the viewport meta and make `.overlay__foot` sticky.
- **N13 — Desktop top bar spans the window, the column doesn't.** At 1280 px the bar's hairline runs
  edge-to-edge while `.screen--play` has 720 px side borders (`desktop-91-play.png`). Constrain the
  bar to the same column.
- **N14 — "Shuffle order" is under-weighted.** It is the fastest path through step 2 and renders as a
  small left-aligned ghost button below the list. Make it full-width and give it equal weight with
  the list.

---

## What was checked and is fine

- **No console errors, no page errors, no failed requests** in any scenario (the only console line is
  Chromium's `navigator.vibrate` gesture warning, which is a test-harness artifact).
- **Play screen height robustness:** never overflows or scrolls from 745 px down to 480 px; the
  primary button correctly steps 224 → 210 → 200 → 160 px and R11.6's <600 px fallback fires.
- **1:23:45 at 320 px** fits on one line with no clipping and `document.scrollWidth === 320`; bank
  badges switch to `+1h23` as specified.
- **Tap targets:** every interactive element measured ≥44×44 CSS px on every screen and viewport
  tested; no adjacency violations found.
- **Double-tap idempotence:** a synchronous double `click()` on END TURN advances exactly one seat;
  a triple click from `BETWEEN_TURNS` lands in `TURN_RUNNING`, not past it.
- **Menu auto-pause (R5.4/AC14):** opening ⋯ during a running turn moves to `TURN_PAUSED`, shows
  "Paused — the clock resumes only when you say so", and closing leaves it paused.
- **Escape closes sheets**; initial focus lands inside the sheet; focus returns to the primary button
  after a state change.
- **Polite announcements** are well written and fire correctly: "Round 1, Marquise de Cat, 3 minutes"
  on start, "Round 1, Eyrie Dynasties, up next" on end.
- **Corrupt / unavailable storage:** both produce their banner or notice and the app keeps working.
- **Taken factions** are genuinely `disabled` with an aria-disabled attribute, a "Seat N" label, a
  greyscale filter, and a "That faction is already taken." toast on a blocked tap.
- **Rematch is correctly hidden in peek mode** (unlike New game — see B4).
- **The faction picker** is the best-designed screen in the app: colour + name + 2-letter glyph,
  generous targets, obvious affordance, correct in both themes.
- **`overscroll-behavior: none`** on `html, body` and `touch-action: manipulation` on controls are
  both in place; no 300 ms tap delay, and pinch-zoom is not blocked.
- **The dark play screen** has the strongest hierarchy in the app.
