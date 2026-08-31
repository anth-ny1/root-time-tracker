# Root Turn Timer — Requirements Specification

Version 1.0 · Status: ready for implementation · Audience: implementer + reviewer

A per-turn time tracker for the board game *Root* (Leder Games). Static site: plain
`index.html` + CSS + JS served from a local HTTP server. No backend, no build step, no npm
dependencies, no external network calls at runtime. Primary target is a phone lying on or
held over a table — iOS Safari 16.4+ and Android Chrome 110+. Desktop browsers must work but
are not the design target.

---

## 1. Glossary

| Term | Meaning |
|---|---|
| **Seat** | One participating player, identified by a Root faction (or a plain name) and a color. |
| **Allotment** | The configured per-turn time grant, in minutes. Setting `allotmentMs`. |
| **Bank** | A seat's single authoritative time balance in ms. Counts down while that seat's turn runs. |
| **Carry-in** | The bank value a seat has at the instant its turn begins, *before* the allotment is granted. |
| **Turn** | One seat's period of play, from START TURN to END TURN. |
| **Round** | One full pass through the turn order, beginning with the first player. |
| **Expired** | A seat's bank reached 0 during its turn. |
| **Grant** | An explicit, logged addition of time to the current seat by the table's decision. |

---

## 2. Scope

### 2.1 In scope
Per-turn timing with rollover banking, hard stop at zero, manual/random turn order and first
player, Root faction seat identities, pause, single-step undo, low-time and zero alerts
(sound + vibration), round tracking, end-of-game statistics, crash/reload-safe persistence.

### 2.2 Non-goals (explicitly out of scope)
1. No accounts, no server, no cross-device sync, no analytics, no network requests.
2. No victory-point or score tracking; the app never decides that the game has ended.
3. No Root rules reference, card lookup, or faction ability text.
4. No simultaneous/chess-clock mode (only one clock runs at a time).
5. No per-action or per-phase sub-timers (e.g. Birdsong/Daylight/Evening).
6. No game history beyond the single most recent game; no multi-game archive.
7. No service worker, offline install prompt, or app-store packaging. (A `manifest.json` may
   be added later; it is not required and must not be a dependency.)
8. No localization; English only. No theming beyond the required light/dark support.
9. No file downloads or exports (see §11.4 — summary is copied to clipboard as text).
10. No spectator/second-screen mode.

---

## 3. Seat identities: Root factions and colors

### 3.1 Faction list
The complete faction roster (base game + Riverfolk + Underworld + Marauders + Homeland
expansions), verified against the published faction list:

| # | Faction | Box | Color name | Hex | Glyph | Reach |
|---|---|---|---|---|---|---|
| 1 | Marquise de Cat | Base | Orange | `#E07B18` | MC | 10 |
| 2 | Eyrie Dynasties | Base | Blue | `#3B7DD8` | ED | 7 |
| 3 | Woodland Alliance | Base | Green | `#33965A` | WA | 3 |
| 4 | Vagabond | Base | Charcoal grey | `#5A5A63` | VB | 5 |
| 5 | Lizard Cult | Riverfolk | Yellow | `#E3C21A` | LC | 2 |
| 6 | Riverfolk Company | Riverfolk | Teal | `#0E9AAE` | RC | 5 |
| 7 | Underground Duchy | Underworld | Navy | `#2E2A8C` | UD | 8 |
| 8 | Corvid Conspiracy | Underworld | Black-purple | `#7A3FB0` | CC | 3 |
| 9 | Lord of the Hundreds | Marauders | Dark red | `#A8232B` | LH | 9 |
| 10 | Keepers in Iron | Marauders | Silver | `#C6CBD2` | KI | 8 |
| 11 | Vagabond (2) | Base (2nd Vagabond) | Sand | `#D9B382` | V2 | 5 |
| 12 | Lilypad Diaspora | Homeland | Lily green | `#93C13F` † | LD | 7 |
| 13 | Twilight Council | Homeland | Twilight magenta | `#BF3E86` † | TC | 4 |
| 14 | Knaves of the Deepwood | Homeland | Deepwood brown | `#6B4227` † | KD | 4 |

† **Unconfirmed colors.** The three Homeland factions' official player colors could not be
found in any published source. The hexes above were chosen to be thematic, mutually distinct,
distinct from the other eleven, and to clear the same 4.5:1 bar against their paired
foreground. They are marked `UNCONFIRMED` in `js/factions.js` and are the only three values
that should change when the official colors surface.

**R3.1** All 14 entries above must be selectable. `Vagabond (2)` exists so that a game with
two Vagabonds can seat both; it is the only entry that duplicates a faction, and it renders
with that literal name.

**R3.2** Every seat is a faction — there is no name-only seat and no color picker. Each
faction may be assigned to at most one seat, and a seat's color, glyph and faction name all
come from the faction.

**R3.3** A seat may *additionally* carry a nickname: free text, 0–16 characters, trimmed,
optional, and not required to be unique (the faction disambiguates two players with the same
name). Where a seat is drawn, the nickname is the primary line and the faction name stays
visible beneath it (setup rows, the play-screen seat band, the stats table); the seat colour
and the 2-letter faction glyph are unchanged by a nickname, so the faction is identifiable at
a glance everywhere. Announcements, the undo label and the "Next:" line use the nickname when
there is one.

**R3.4** Selecting a faction another seat already holds is **not** blocked: it **swaps** the
two seats' factions (the edited seat takes the faction; the other seat takes whatever the
edited seat held). A toast names both halves of the swap. In the picker a taken faction keeps
its real colour and is marked with a diagonal strike plus a `SEAT n` pill — never desaturated,
because a grey tile reads as "a grey faction" rather than "unavailable".

**R3.8** Removing a seat requires no confirmation. The removed seat is pushed onto a stash
with its faction and nickname intact; the next seat added pops the stash instead of allocating
a blank seat, and a brand-new seat is minted only when the stash is empty. If the restored
seat's faction was claimed while it was away, it keeps its nickname and takes the first free
faction.

**R3.9 (Reach)** Setup step 1 shows a live, always-visible inline readout of the table's total
Reach — a persistent readout rather than a hover tooltip, because the app is built for a thumb
on a phone where there is no hover. It shows the total, the recommended minimum for the player
count, and the shortfall when the table is under it ("Reach 19 — 21 recommended for 4
players"). The recommended minimums are: 2 players 17, 3 players 18, 4 players 21, 5 players
25, 6 players 28. A shortfall is a **light** advisory: it colours the readout, it never
disables Next and it is never a validation error. While any seat is still unset the readout
reports a subtotal and does not warn. **Vagabond rule:** the first Vagabond in the game scores
its full Reach of 5 and every further Vagabond scores 2. Both roster entries (`Vagabond` and
`Vagabond (2)`) are Vagabonds, so it is order of appearance that decides — a table fielding
only `Vagabond (2)` still has exactly one Vagabond and scores 5.

### 3.2 Color verification and required adjustments
The palette was checked numerically. Findings and the resulting hard requirements:

- **Text on a seat-colored surface.** Each color has a required foreground token, chosen as
  the higher-contrast of ink `#101014` / white `#FFFFFF`. All 14 clear 4.5:1:
  Marquise ink 6.34, Eyrie ink 4.62, Alliance ink 4.45, Vagabond white 6.82, Cult ink 10.85,
  Riverfolk ink 5.65, Duchy white 11.50, Corvid white 6.63, Hundreds white 7.14,
  Keepers ink 11.64, Vagabond (2) ink 9.69, Lilypad ink 9.1, Twilight white 4.9,
  Knaves white 8.6.
  **R3.5** The implementation must store the paired foreground token with each color and use
  it; foreground must never be picked by CSS inheritance.

- **Adjustments already applied vs. the raw "canonical" hues.** Riverfolk teal was pushed
  toward cyan (`#0E9AAE`) to separate it from Woodland green; Underground Duchy navy was
  lightened from a near-black `#1E2A78` to `#2E2A8C` so it clears 3:1 as a swatch on the dark
  background (it was 1.47:1 and effectively invisible); Corvid was set to a violet-leaning
  `#7A3FB0` rather than true black so it is visible on dark backgrounds and separable from
  Lord of the Hundreds (those two were 1.03:1 apart in luminance as originally proposed).

- **Swatch on background.** Duchy `#2E2A8C` on dark `#12121A` is 1.62:1 and Cult/Keepers/
  Vagabond II on light `#FAFAF7` are 1.56–1.87:1.
  **R3.6** Every color swatch, chip, and seat band must carry a 2px border of the current
  theme's `--edge` token (a neutral at ≥3:1 against both the swatch and the background) so no
  swatch can vanish into its background in either theme.

- **Color-vision deficiency.** Simulated (Viénot) and measured with CIE76 ΔE, the closest
  pairs are: deuteranopia — Eyrie/Corvid ΔE 13, Alliance/Hundreds ΔE 17; protanopia —
  Duchy/Corvid ΔE 13, Alliance/Vagabond II ΔE 20; tritanopia — Cult/Vagabond II ΔE 6,
  Marquise/Vagabond II ΔE 8. Fourteen categorical colors cannot all be made CVD-safe — the
  three Homeland hues were placed in the emptiest hue gaps (lime, magenta, dark brown) for
  that reason.
  **R3.7 (load-bearing)** Color is never the sole carrier of seat identity. Every place a seat
  appears must also show at least one of: the faction/player name, or the 2-letter glyph from
  the table above. The turn-order strip uses glyphs, not bare dots.

---

## 4. Time model (authoritative arithmetic)

### 4.1 Settings
| Setting | Type | Default | Range / notes |
|---|---|---|---|
| `allotmentMinutes` | number | `3` | 0.1–60, one decimal place. `allotmentMs = round(allotmentMinutes * 60000)`. |
| `bankCapEnabled` | boolean | `false` | Optional cap on accumulated bank. |
| `bankCapMinutes` | number | `10` | 0.1–240. Must be ≥ `allotmentMinutes`; the UI blocks lower values. |
| `warnSeconds` | number | `30` | 0–600. `0` disables the low-time warning. |
| `soundEnabled` | boolean | `true` | Requires the unlock gesture (§9.2). |
| `vibrationEnabled` | boolean | `true` | Forced off and hidden where `navigator.vibrate` is absent. |
| `wakeLockEnabled` | boolean | `true` | |
| `grantStepSeconds` | number | `60` | 15–300. Size of one "grant extra time" press. |

### 4.2 The bank
**R4.1** Each seat holds exactly one time value, `bankMs` (integer ms, never negative). There
is no separate "time remaining this turn" field — the bank *is* the remaining time.

**R4.2** Every seat starts a new game with `bankMs = 0`.

**R4.3** **Grant on turn start.** The allotment is granted at the start of *each* of that
seat's turns, including its very first turn:

```
carryInMs = seat.bankMs                       // captured for display
seat.bankMs = carryInMs + allotmentMs
if (settings.bankCapEnabled)
    seat.bankMs = min(seat.bankMs, bankCapMs) // cap applied AFTER the grant
```

Because `bankCapMs >= allotmentMs` is enforced, a seat always receives at least a full
allotment's worth of clock, no matter how the cap bites.

**R4.4** **Countdown.** While the turn is running, the displayed remaining time is
`seat.bankMs - (now - runningSince)`. See §8.1 for the authoritative tick model.

**R4.5** **Rollover.** On END TURN, whatever remains stays in `seat.bankMs` untouched. There
is no end-of-turn cap application, no decay, and no forfeiture. An expired seat ends its turn
with `bankMs = 0`.

**R4.6** The cap is applied at exactly one moment: immediately after the grant in R4.3. Time
added by a grant-extra-time override (§6.3) is **not** capped.

**R4.7** Worked example — allotment 3:00, cap off:

| Event | carry-in | after grant | used | bank after |
|---|---|---|---|---|
| Seat A turn 1 | 0:00 | 3:00 | 1:10 | 1:50 |
| Seat A turn 2 | 1:50 | 4:50 | 0:20 | 4:30 |
| Seat A turn 3 | 4:30 | 7:30 | 7:30 (expired) | 0:00 |
| Seat A turn 4 | 0:00 | 3:00 | — | — |

With `bankCapEnabled` and cap 6:00, turn 3 would begin at 6:00, not 7:30.

### 4.3 What the display shows
**R4.8** The play screen's primary numeral is the **remaining time for this turn** — i.e. the
live bank. It is also, by definition, exactly what will roll over if END TURN is pressed now.

**R4.9** Directly beneath the numeral, a static (non-counting) sub-line shows the turn's
composition, fixed for the duration of the turn:
`3:00 allotment + 1:50 banked`. When carry-in is 0 it reads `3:00 allotment`. When the cap
truncated the grant it reads `6:00 (capped)`.

**R4.10** Each seat chip in the turn-order strip shows that seat's current `bankMs` as a small
`+M:SS` badge, so the table can see who is hoarding time. The current seat's badge shows the
live value.

**R4.11** Time formatting: `M:SS` below one hour, `H:MM:SS` at or above one hour, always with
tabular figures. No tenths of a second anywhere — sub-second digits are unreadable at arm's
length and add motion noise. Remaining time rounds **up** to the displayed second (so the
display reads `0:01` until the clock is genuinely at zero, and `0:00` appears only in the
expired state).

---

## 5. Screen flow

```
IDLE (home) ──► SETUP wizard (3 steps) ──► PLAY ──► STATS
   ▲                                        │  ▲      │
   └───────────── New game ◄────────────────┴──┴──────┘
                                       (peek / end game)
```

### 5.1 IDLE — home
Shown only when no saved game exists. Contents:
- App title and one line of explanation.
- **New game** — primary button, goes to SETUP step 1.
- Nothing else. If a saved in-progress game exists, IDLE is skipped entirely and the app
  opens directly on PLAY (§10.4).

### 5.2 SETUP — 3-step wizard
A horizontal step indicator (1–3: Seats · Order · Timer) at top; **Back** and **Next** at the
bottom; **Next** is disabled until the step validates. Settings persist between steps so Back
never loses data. There is no first-player step: the first player is simply whoever sits at
the top of the turn order from step 2.

**Step 1 — Seats and turn order (one screen).**
Choosing factions and fixing the running order happen together, because at the table the
order is rolled for BEFORE anyone drafts: a group that wants the app to pick the order needs
that answer first. The seat list *is* the turn order — row 1 goes first — so there is no
separate order array. Each row is dragged by its handle (which is also a button, so arrow
keys reorder it for anyone not using a pointer), and **Shuffle order** randomizes in place.
With only two steps left the progress rail was removed; the footer's Next/Start game says
everything it did.

**Step 1 — Seats.**
- Player-count stepper, 2–6, default 4. Decreasing the count needs no confirmation: the
  dropped seat is stashed whole and the next increase restores it (R3.8).
- One row per seat: the seat number, the faction swatch and glyph, the seat's label (nickname
  over faction name when a nickname is set), and a **+ Name** button for the optional nickname.
- Tapping the identity button opens a full-screen grid of the 14 faction tiles (colour + glyph
  + name + reach). The seat's own faction is outlined; taken factions keep their colour and
  are struck through with their `SEAT n` pill, and tapping one swaps the two seats (R3.4).
- Tapping **+ Name** opens a single optional text field (16 chars). Clearing it removes the
  nickname; the seat falls back to its faction name.
- A live reach readout is pinned to the bottom of the step (R3.9).
- Validation: every seat has a distinct faction. Reach never gates Next.

**(merged into step 1 — see above.)** ~~Step 2 — Turn order.~~
- The seats listed in current order. Any part of a row is a drag target (the ↑/↓ buttons
  excepted, and they remain the keyboard- and screen-reader-accessible path — drag alone is
  not accessible). A mouse lifts a row immediately; a touch must rest ~160ms first, and any
  movement beyond ~8px before that hands the gesture back to the page as a scroll.
- Reordering is interpolated, never snapped: the lifted row tracks the pointer exactly while
  the rows it displaces glide to their new slots, and the lifted row settles into the gap on
  release. Arrow swaps and shuffles animate through the same path (a FLIP across the rebuild).
  Nothing is committed to state until the drop, so a cancelled drag costs nothing. Under
  `prefers-reduced-motion` the reorder still happens but the motion does not.
- **Shuffle order** button — randomizes with an unbiased Fisher–Yates over `crypto.getRandomValues`.
- Validation: all N seats placed exactly once.

**R5.1** The first player is position 1 of the step-2 order — there is no separate rotation
step and no `firstUid` state. To change who starts, move that seat to the top (or shuffle).

**Step 3 — Timer & alerts.**
- Per-turn minutes (numeric input + −/+ steppers of 0.5, and quick chips 1 / 2 / 3 / 5 / 10).
- **Cap banked time** switch (default off) + cap minutes field, revealed when on; the field is
  clamped to ≥ the allotment with an inline explanation.
- Low-time warning seconds (chips 0 / 15 / 30 / 60, default 30).
- **Sound** switch + an **Enable sound** button that performs the audio unlock (§9.2) and
  plays a short test tone. The button shows a checkmark once unlocked.
- **Vibration** switch — rendered only if `navigator.vibrate` is a function; otherwise the row
  is replaced by the static text "Vibration isn't available on this device."
- **Keep screen awake** switch (default on).
- **Start game** primary button.

### 5.3 PLAY
Layout, top to bottom, in a single non-scrolling viewport (`100dvh`):

1. **Top bar** (fixed, ~56px): round pill `ROUND 3` · turn-order strip · **Undo** button ·
   **⋯ menu** button. On widths < 380px the strip scrolls horizontally within the bar.
2. **Turn-order strip**: N chips in order, each = seat color block + 2-letter glyph + `+M:SS`
   bank badge. The current seat's chip is enlarged and outlined; already-played chips in this
   round are dimmed to 60% opacity (still ≥3:1 against the background).
3. **Seat band**: full-width band in the current seat's color. The seat's label (the nickname
   when there is one, otherwise the faction name) sits at ≥28px in the paired foreground
   token; when a nickname is showing, the faction name sits under it as a smaller uppercase
   line in the same band, so the faction is never lost (R3.3).
4. **Timer numeral**: the dominant element. `font-size: clamp(72px, 26vw, 220px)`, weight 700,
   tabular figures, centered.
5. **Composition sub-line** (§4.9), ≥16px, secondary color.
6. **Next-up line**: `Next: Eyrie Dynasties`, ≥16px.
7. **Primary action button**: bottom-anchored, full width minus 16px margins,
   `min-height: max(30vh, 200px)`. Label and behavior depend on state (§6).
8. **Secondary action row** directly above the primary button, separated by ≥24px of empty
   space so a fumbled thumb cannot hit it: **Pause / Resume** (≥64px tall). In the expired
   state this row also holds **+ Extra time**.

**R5.2** The primary button is the only control in the lower 35% of the screen apart from that
secondary row, and it is reachable one-handed. Nothing else on PLAY is a tap target larger
than 88px.

**R5.3** The ⋯ menu opens a bottom sheet with: **Pause**, **View stats** (peek, non-destructive),
**Settings** (live-editable: warning seconds, sound, vibration, wake lock; allotment and cap
are editable and take effect at the *next* turn start, never mid-turn), **End game**
(destructive, two-step confirm), **Abandon game** (discard without stats, two-step confirm).

**R5.4** Opening the ⋯ menu or the stats peek automatically pauses a running turn and shows
"Paused" in the sheet; closing it returns to TURN_PAUSED, not TURN_RUNNING. The player must
explicitly resume. This prevents accidental time loss to menu browsing.

### 5.4 STATS / summary
Reachable as a peek during play, and as the terminal screen after **End game**.

- Header: the round the game was in when it ended (never below 1 — a game abandoned in
  its first round played round 1), wall-clock game duration, total tracked play time.
- Table, one row per seat, sorted by turn order: **Seat** (color + glyph + name) · **Turns** ·
  **Total used** · **Avg/turn** · **Left**.
  `Left` is the seat's remaining bank. Extra time granted is not a separate column: a grant
  is added to the bank, so showing both counted the same minutes twice. `zeroCount` is still
  tracked on the seat (undo and gap-restore un-count it) but is not displayed — how many
  times a seat ran out is not a statistic anyone reads after the game.
- Below: **Longest single turn** (value + seat + round).
- Buttons: **Copy summary** (plain text to clipboard), **Rematch** (same seats, order, first
  player and settings; all banks and stats reset), **New game** (back to SETUP step 1),
  and, in peek mode only, **Back to game**.

**R5.5** Stats are computed from stored per-seat counters, not re-derived from a turn log.
Definitions: `avgPerTurn = totalUsedMs / turns` (turns > 0, else "—"); a turn counts toward
`turns` at the moment it ends; `totalUsedMs` accumulates the actual elapsed running time of
each turn, excluding paused time; `zeroCount` increments on each entry into TURN_EXPIRED.

---

## 6. State machine

### 6.1 States
| State | Meaning |
|---|---|
| `IDLE` | No game exists. Home screen. |
| `SETUP` | Wizard in progress. No clock. |
| `BETWEEN_TURNS` | A seat is on deck; its allotment has **not** yet been granted. Clock stopped. |
| `TURN_RUNNING` | Current seat's clock is counting down. |
| `TURN_PAUSED` | Current seat's turn is open but the clock is stopped. |
| `TURN_EXPIRED` | Current seat's bank hit 0. Clock stopped and locked. |
| `GAME_OVER` | Game ended; stats are final and read-only. |

### 6.2 Transitions
| # | From | Trigger | To | Effects |
|---|---|---|---|---|
| T1 | `IDLE` | tap **New game** | `SETUP` | — |
| T2 | `SETUP` | tap **Start game** (valid) | `BETWEEN_TURNS` | Create game; `round = 1`; `currentIndex = 0`; all banks 0; stats zeroed; persist. |
| T3 | `BETWEEN_TURNS` | tap **START TURN** | `TURN_RUNNING` | Snapshot for undo; apply grant (R4.3); `runningSince = now`; acquire wake lock; arm alert timers. |
| T4 | `TURN_RUNNING` | tap **PAUSE** (or ⋯ menu / stats peek opens) | `TURN_PAUSED` | Settle elapsed into bank; `runningSince = null`; release wake lock; disarm alerts. |
| T5 | `TURN_PAUSED` | tap **RESUME** | `TURN_RUNNING` | `runningSince = now`; re-acquire wake lock; re-arm alerts. |
| T6 | `TURN_RUNNING` | bank reaches 0 | `TURN_EXPIRED` | Settle to exactly 0; `runningSince = null`; `zeroCount++`; fire zero alert; turn red; release wake lock. |
| T7 | `TURN_RUNNING` | tap **END TURN** | `BETWEEN_TURNS` | Snapshot for undo; settle elapsed; commit stats; advance seat; increment round if wrapped; persist. |
| T8 | `TURN_PAUSED` | tap **END TURN** | `BETWEEN_TURNS` | Same as T7 (no elapsed to settle). |
| T9 | `TURN_EXPIRED` | tap **END TURN** | `BETWEEN_TURNS` | Same as T7; bank ends at 0. |
| T10 | `TURN_EXPIRED` | **+ Extra time** confirmed | `TURN_PAUSED` | `bankMs += grantStepMs`; `grantedExtraMs += grantStepMs`; clear red; **does not** auto-resume. |
| T11 | `BETWEEN_TURNS` \| `TURN_RUNNING` \| `TURN_PAUSED` \| `TURN_EXPIRED` | tap **UNDO** (snapshot exists) | state stored in snapshot | Restore snapshot wholesale; discard snapshot. |
| T12 | any playing state | ⋯ → **End game** confirmed | `GAME_OVER` | Settle any running clock into stats; persist final stats. |
| T13 | `GAME_OVER` | **Rematch** | `BETWEEN_TURNS` | Same roster/order/settings; banks and stats reset; `round = 1`. |
| T14 | `GAME_OVER` \| any | **New game** / **Abandon** confirmed | `SETUP` \| `IDLE` | Clear saved game; keep settings. |
| T15 | any playing state | page load with saved game | reconciled state | Per §10.4. |

**R6.1** Every transition not in this table is illegal; controls that would trigger one must be
absent or disabled (not merely inert).

**R6.2** `TURN_EXPIRED` is a hard stop. The clock does not resume from it under any trigger
except T10 (grant) or T11 (undo). There is no "just keep playing" affordance.

**R6.3** Round increment rule: on T7/T8/T9, `currentIndex = (currentIndex + 1) mod N`; if the
new `currentIndex === 0`, `round++`.

### 6.3 The zero override — choice and justification
**Chosen mechanism: an explicit "grant extra time" button, not undo.**

Undo restores a prior state and is the tool for *input errors* ("I fat-fingered End Turn").
Running out of time is not an input error; it is a real event the table may choose to forgive
("his phone rang", "we misread a card"). Overloading undo for both would (a) make the granted
time invisible in the stats, and (b) make the undo history ambiguous. So:

**R6.4** In `TURN_EXPIRED` a **+ Extra time** button appears in the secondary row. It requires
two taps: the first turns the button into `Confirm +1:00` for 3 seconds, the second applies it.
Two taps are required because the expired screen is exactly where a startled thumb lands.

**R6.5** A grant adds `grantStepMs` (default 60s) to the current seat's bank, is **not** subject
to the bank cap, may be applied repeatedly, and is accumulated into that seat's `grantedExtraMs`
stat and shown on the stats screen. After a grant the state is `TURN_PAUSED` — the table
resumes deliberately.

### 6.4 Undo — depth and justification
**R6.6** Undo is **single-step** and covers exactly the last *turn transition* (T3 START TURN
or T7/T8/T9 END TURN). A snapshot of the complete game object is taken immediately before each
such transition; taking a new snapshot discards the previous one. There is no redo.

Justification: the failure this feature exists to fix is one specific, common, immediately
noticed mistake — a mis-tap on the giant button. It is noticed within seconds, before any
further transition. A deeper stack would require the table to reason about which of many past
states they are returning to, on a phone, mid-game; the cost/benefit is bad. Everything else
(a wrong faction, a wrong order) is fixed in setup or lived with.

**R6.7** Undo restores the snapshot *exactly*: current seat, round number, every seat's bank,
every stat counter, and the phase. Time consumed after the transition being undone is
discarded. A seat that was `TURN_EXPIRED` before the undone END TURN returns to `TURN_EXPIRED`.

**R6.8** The Undo button is disabled (visibly, with `aria-disabled="true"`) whenever no
snapshot exists — i.e. at game start, after a rematch, after a reload (snapshots are **not**
persisted, see R10.2), and after an undo has been consumed.

**R6.9** Undo is a single tap with no confirm, and shows a 4-second toast:
"Undid: end of Marquise de Cat's turn — Round 3." The toast has no action.

---

## 7. Zero behavior

**R7.1** On entering `TURN_EXPIRED`: the numeral reads `0:00`; the entire viewport background
switches to the alert red surface (`#8E1114` dark theme / `#C62026` light theme, each ≥4.5:1
against its foreground text); the primary button becomes `END TURN` in a high-contrast neutral;
the alert sound plays (§9); vibration fires (§9.4).

**R7.2** The red state persists until the turn ends, a grant is applied, or undo is used. It
does not time out or fade.

**R7.3** The alert sound plays **once** per entry into `TURN_EXPIRED` — it does not loop or
repeat. A looping alarm at a game table is hostile and gets muted, defeating the feature. A
`Silence` affordance is therefore unnecessary and must not be added.

**R7.4** While in `TURN_EXPIRED` the app must announce, via an `aria-live="assertive"` region:
"Time expired for Marquise de Cat."

---

## 8. Timing implementation rules

### 8.1 Authoritative model
**R8.1** Elapsed time is computed from wall-clock timestamps, never accumulated per animation
frame or per interval tick. The state carries:
- `bankMs` per seat — the settled balance,
- `runningSince` — epoch ms when the current running segment began, or `null`.

Live remaining = `runningSince === null ? bankMs : bankMs - (Date.now() - runningSince)`.

**R8.2** "Settling" a segment means `bankMs = max(0, bankMs - (Date.now() - runningSince))`
followed by `runningSince = null`. Settling happens on every transition out of `TURN_RUNNING`.

**R8.3** The display refreshes on a `setInterval` of 200ms (plus an immediate refresh on
`visibilitychange`). The interval is a *renderer only*; drift or throttling of the interval
cannot affect the accounting.

**R8.4** Monotonicity guard: if `Date.now() < runningSince` (system clock moved backwards, e.g.
NTP correction or the user changing the clock), treat elapsed as 0 for that evaluation and
reset `runningSince = Date.now()`. Never let a backwards clock refund time.

**R8.5** The zero transition (T6) must be detected by whichever comes first: the 200ms render
check, or a `setTimeout` armed for exactly the remaining milliseconds. Both paths must be
idempotent — entering `TURN_EXPIRED` twice for one turn is a defect.

### 8.2 Alerts and backgrounding
**R8.6** Warning and zero alerts are armed with `setTimeout` on entering `TURN_RUNNING` and
cleared on leaving it. Because background tabs throttle timers, the render check must **also**
compare the current remaining value against the thresholds and fire any alert that is due and
not yet fired for this turn.

**R8.7** Each alert fires at most once per turn (`warnFired`, `zeroFired` flags on the turn,
reset on every T3). If a threshold was crossed while the page was hidden, the alert fires once
on the next visible render rather than being skipped.

---

## 9. Sound, vibration, and iOS constraints

**R9.1** Audio uses the Web Audio API with oscillator-generated tones. No audio files, no
`<audio>` elements, no network fetches. Warning tone: two 120ms beeps at 880Hz, 100ms apart.
Zero tone: three 200ms beeps at 440Hz descending to 330Hz, 120ms apart. Peak gain ≤ 0.3 with a
5ms attack/release envelope (avoids clicks).

**R9.2 (iOS audio unlock)** An `AudioContext` starts suspended until resumed inside a user
gesture. The app must:
- create the `AudioContext` lazily on the **Enable sound** button in setup step 4 (and, as a
  fallback, on the first tap of START TURN), call `ctx.resume()`, and play a ~30ms
  near-silent buffer to complete the unlock;
- track `audioUnlocked`, shown in settings as "Sound ready" / "Tap to enable sound";
- call `ctx.resume()` again on every `visibilitychange` → visible, because iOS suspends the
  context when the app is backgrounded.

**R9.3** If audio is unavailable, blocked, or the device is on the iOS hardware silent switch
(undetectable from the web), the app must remain fully functional. Alerts therefore always
include the visual channel (§7.1 red viewport, and a 600ms flash of the numeral for the warning
threshold), and the visual channel alone must be sufficient to understand the state.

**R9.4 (vibration)** Vibration uses `navigator.vibrate`. It must be feature-detected with
`typeof navigator.vibrate === 'function'`. iOS Safari does not implement it; on such devices
the vibration setting is hidden (§5.2 step 4) and no call is ever attempted. Patterns:
warning `[120]`, zero `[200, 100, 200, 100, 400]`.

**R9.5** Sound and vibration also fire on the low-time warning when `warnSeconds > 0` and the
remaining time first crosses that threshold downward.

**R9.6** No alert of any kind fires in `TURN_PAUSED`, `BETWEEN_TURNS`, or `GAME_OVER`.

---

## 10. Persistence

### 10.1 Storage
**R10.1** Two `localStorage` keys, both JSON:
- `rootTimer.settings.v1` — `{ schemaVersion, allotmentMinutes, bankCapEnabled, bankCapMinutes,
  warnSeconds, soundEnabled, vibrationEnabled, wakeLockEnabled, grantStepSeconds, theme }`
- `rootTimer.game.v1` — `{ schemaVersion, phase, createdAt, round, currentIndex, runningSince,
  turnCarryInMs, turnGrantedMs, warnFired, zeroFired, seats: [{ id, factionId, name, nickname,
  glyph, colorHex, bankMs, turns, totalUsedMs, zeroCount, grantedExtraMs, longestTurnMs,
  longestTurnRound }], gameStartedAt, endedAt }`
  A loaded seat whose `factionId` is not one of the 14 invalidates the whole save (it is a
  relic of the pre-faction-only build), which is discarded per R10.5.

**R10.2** The undo snapshot is **not** persisted. A reload is not a mis-tap; carrying an undo
across a reload would let a reloaded page rewind to a state the table has moved past.

**R10.3** Writes happen on: every state transition, every settings change, `visibilitychange`
→ hidden, and `pagehide`. There is **no** periodic write while a timer runs — timestamp
accounting (§8.1) makes one unnecessary, and it avoids hammering storage.

**R10.4** All storage access is wrapped in try/catch. If `localStorage` is unavailable (Safari
private mode quota, disabled site data), the app runs entirely in memory and shows a single
dismissible banner: "This browser isn't saving your game — a reload will lose it." No other
behavior changes.

**R10.5** On load, if `schemaVersion` is missing or greater than the app's, the saved *game* is
discarded (settings are kept if they parse) and the user lands on IDLE with a notice. Corrupt
JSON is treated identically. The app must never crash on bad stored data.

### 10.2 Reload reconciliation (the rule)
**R10.6** On load with a saved game whose `phase === 'TURN_RUNNING'` and `runningSince !== null`:

```
gapMs   = max(0, Date.now() - runningSince)          // R8.4 guard applies
newBank = bankMs - gapMs
if (newBank > 0):  phase = TURN_RUNNING, bankMs = newBank, runningSince = Date.now()
else:              phase = TURN_EXPIRED, bankMs = 0, zeroCount++, zeroFired = true,
                   expiredDuringGap = true
usedThisTurn accrues gapMs (clamped so it never exceeds the pre-gap bank)
```

**The clock keeps running across the gap.** A locked phone or a closed tab does not stop the
turn at the table, so the honest accounting is that the time elapsed. Pausing on reload would
turn "lock the screen" into a free timeout.

**R10.7 (gap safety valve)** If `gapMs > 60000`, show a persistent banner above the timer:
"Timer ran 4:12 while the app was closed — **Restore**". Tapping **Restore** applies a grant of
exactly `gapMs` through the §6.3 grant mechanism (logged into `grantedExtraMs`, visible in
stats). If the gap caused expiry, Restore also moves the phase to `TURN_PAUSED` and decrements
`zeroCount` by 1 (because `expiredDuringGap` is set). The banner is dismissible and is cleared
by any turn transition.

**R10.8** On load in `TURN_PAUSED`, `BETWEEN_TURNS`, `TURN_EXPIRED`, or `GAME_OVER`, no time
reconciliation occurs; the state is restored verbatim.

**R10.9** On load, the app opens directly on the screen implied by the restored phase — PLAY
for the four playing states, STATS for `GAME_OVER`, IDLE otherwise. No "resume?" prompt.

**R10.10** Audio is never unlocked on load (no gesture); `audioUnlocked` resets to false and is
re-acquired on the first tap anywhere in the app.

---

## 11. Platform behaviors

### 11.1 Screen wake lock
**R11.1** When `wakeLockEnabled` and entering `TURN_RUNNING`, request
`navigator.wakeLock.request('screen')`. Release it on leaving `TURN_RUNNING` and on
`GAME_OVER`.

**R11.2** Wake locks are dropped by the OS when the page is hidden. On `visibilitychange` →
visible, if the phase is `TURN_RUNNING` and the setting is on, re-request it.

**R11.3** The request is wrapped in try/catch; a rejection (unsupported, insecure context,
low battery mode) must never surface as an error. Fallback: set the setting's row to read
"Not available on this device — keep your screen timeout long," and continue. **No** hidden
looping `<video>` workaround: it costs battery and decode capacity for a benefit the timestamp
model already provides — a screen that sleeps does not lose time (§10.6).

**R11.4** `document.body` must set `overscroll-behavior: none` and the play screen must not be
scrollable, so a pull-to-refresh gesture cannot reload the page mid-turn.

### 11.2 Layout and viewport
**R11.5** Use `100dvh` (with a `100vh` fallback) for the play screen so the iOS Safari toolbar
collapse does not clip the primary button. Respect `env(safe-area-inset-bottom)`.

**R11.6** The play screen must fit without scrolling at 375×667 CSS px (iPhone SE) and at
320×568. If the viewport height is below 600px, the composition sub-line and next-up line
collapse into one line and the primary button's `min-height` falls back to `max(26vh, 160px)`.

**R11.7** Landscape orientation: the layout switches to two columns — timer numeral and seat
band on the left, primary button filling the full height of the right column. Orientation
changes must never alter game state or restart the clock.

**R11.8** At viewport widths ≥ 900px the content is centered in a max-width 720px column; the
numeral caps at 220px. The app must not become a desktop-only layout.

### 11.3 Accessibility
**R11.9** All interactive targets are ≥44×44 CSS px, with ≥8px between adjacent targets. The
primary button is far larger (§5.3).

**R11.10** Text contrast ≥4.5:1 (≥3:1 for text at ≥24px bold); non-text UI boundaries ≥3:1.
This applies in both light and dark themes, including the red expired surface.

**R11.11** `prefers-reduced-motion: reduce` disables the low-time pulse, the flash, the toast
slide, and all transitions; state changes then read as instant swaps. The red expired surface
still appears (it is information, not decoration).

**R11.12** Screen reader labels for primary controls:
- primary button: `aria-label` matching its state — "Start turn for Marquise de Cat",
  "End turn for Marquise de Cat", "Resume Marquise de Cat's turn";
- pause: "Pause timer"; undo: "Undo last turn change"; extra time: "Grant one extra minute";
- the timer numeral is in a `role="timer"` container with `aria-live="off"`, and a separate
  `aria-live="polite"` region announces the remaining time once at the warning threshold and on
  every turn change ("Round 3, Eyrie Dynasties, 4 minutes 20 seconds");
- the expired announcement is `aria-live="assertive"` (R7.4).

**R11.13** Full keyboard operation: Space/Enter activates the focused control; visible focus
rings ≥3:1 against their background; focus moves to the primary button on every state change.

**R11.14** Both light and dark themes follow `prefers-color-scheme` with no manual toggle
required; if a toggle is provided it persists in settings.

### 11.4 Clipboard
**R11.15** **Copy summary** writes a plain-text block (rounds, per-seat table, longest turn) via
`navigator.clipboard.writeText`, falling back to a selected read-only `<textarea>` +
`document.execCommand('copy')` where the async API is unavailable or blocked. Success and
failure both produce a toast.

---

## 12. Acceptance criteria

Each item is independently verifiable by a reviewer with a phone and a stopwatch.

1. Given a fresh browser with no stored data, when the app is opened, then the IDLE screen
   appears with a single primary **New game** button.
2. Given setup step 1, when the player count is set to 2 and then to 6, then exactly that many
   seat rows are shown, no confirmation is asked on the way down, the seats that come back are
   the ones that left (same faction, same nickname), and Next is disabled only while a seat
   lacks a faction.
3. Given setup step 1, when a faction is assigned to seat 1, then that tile keeps its colour in
   every other seat's picker, is struck through, and is labelled "SEAT 1"; tapping it from
   seat 3 swaps the two seats' factions and a toast names both.
4. Given the faction picker, then exactly 14 entries are offered — the 10 factions of §3.1,
   "Vagabond (2)", and the three Homeland factions — each rendering its name, its hex color
   from §3.1, its 2-letter glyph and its reach.
5. Given any seat color swatch in either light or dark theme, then it has a visible border and
   its label text contrasts at ≥4.5:1 against the swatch.
6. Given setup step 2, when **Shuffle order** is tapped 20 times with 4 seats, then more than
   one distinct ordering is produced, and every ordering contains each seat exactly once.
7. Given a turn order of A,B,C,D in step 2, when the game starts, then A is the first player —
   the top of the order is the first player and the wizard has three steps, not four.
7a. Given four seats with reach 10, 7, 2 and 3, then the step-1 readout says "Reach 22" and
   "21 recommended for 4 players"; swapping one for a reach-3 faction drops it below the
   minimum, colours the readout and names the shortfall — and Next stays enabled throughout.
7b. Given a seat with the nickname "Anthony" playing the Marquise de Cat, then the play screen
   shows "Anthony" over "MARQUISE DE CAT" in orange, the strip chip still reads "MC", and the
   stats row reads "Anthony" over "Marquise de Cat".
8. Given an allotment of 3 minutes and a seat with an empty bank, when its turn starts, then the
   numeral reads `3:00` and the sub-line reads "3:00 allotment".
9. Given a seat ends a turn with 1:50 remaining, when that seat's next turn starts, then the
   numeral reads `4:50` and the sub-line reads "3:00 allotment + 1:50 banked".
10. Given `bankCapEnabled` with a 6:00 cap, an allotment of 3:00, and a seat carrying 4:30, when
    its turn starts, then the numeral reads `6:00` and the sub-line indicates the cap.
11. Given the setup screen, when the cap is set below the allotment, then the value is rejected
    with an inline message and Start game stays disabled.
12. Given a running turn, when END TURN is tapped with 1:12 showing, then that seat's chip badge
    reads `+1:12` and the next seat becomes current.
13. Given a running turn, when PAUSE is tapped and 30 real seconds pass, then RESUME is shown
    and the numeral is unchanged from the moment of pausing.
14. Given a running turn, when the ⋯ menu is opened and then closed, then the state is
    `TURN_PAUSED` and the clock has not resumed by itself.
15. Given a running turn with `warnSeconds = 30`, when the remaining time crosses 30 seconds,
    then the warning sound and (where supported) vibration fire exactly once, and the numeral
    flashes once.
16. Given a running turn, when the remaining time reaches zero, then the clock stops, the full
    viewport turns red, the zero alert plays exactly once and does not loop, and the numeral
    reads `0:00`.
17. Given the expired state, then no control can restart the clock except **+ Extra time** and
    **Undo**; there is no resume affordance.
18. Given the expired state, when **+ Extra time** is tapped once, then the button changes to
    "Confirm +1:00" and no time is added; when it is tapped a second time within 3 seconds,
    then 60 seconds is added, the red state clears, and the state is `TURN_PAUSED`.
19. Given a granted 60 seconds, then that seat's **Extra granted** stat on the stats screen
    increases by exactly 1:00, and the bank cap does not truncate the granted time.
20. Given END TURN was just tapped, when UNDO is tapped, then the previous seat is current
    again, its bank, the round number, and every stat counter are exactly as they were before
    the END TURN, and a toast names the undone action.
21. Given UNDO has been used once, then the Undo button is disabled until the next turn
    transition creates a new snapshot.
22. Given a game just started or a page just reloaded, then the Undo button is disabled.
23. Given a 4-player game, when the fourth seat ends its turn, then the round pill increments
    from `ROUND 1` to `ROUND 2` and the current seat returns to the first player.
24. Given a running turn with 5:00 remaining, when the page is reloaded after 90 real seconds,
    then the app opens directly on the play screen in `TURN_RUNNING` with approximately 3:30
    remaining (±1s) and a "Timer ran 1:30 while the app was closed — Restore" banner.
25. Given the banner from AC24, when **Restore** is tapped, then 1:30 is added back, the seat's
    **Extra granted** increases by 1:30, and the state becomes `TURN_PAUSED`.
26. Given a running turn with 0:20 remaining, when the page is closed for 60 seconds and
    reopened, then the state is `TURN_EXPIRED` with `0:00`, the red surface is shown, and the
    seat's **Hit zero** count has increased by 1.
27. Given a paused turn, when the page is reloaded after 5 minutes, then the remaining time is
    identical to what it was before the reload and no gap banner appears.
28. Given `localStorage` throws on write, then the app continues to run normally and shows one
    dismissible banner stating the game is not being saved.
29. Given corrupt or future-versioned data in `rootTimer.game.v1`, when the app loads, then it
    opens on IDLE with a notice and does not throw an uncaught error.
30. Given a running turn on a device supporting the Screen Wake Lock API, then the screen does
    not dim; given a device without it, then no error is shown and the wake-lock setting reads
    "Not available on this device".
31. Given an iOS device, then no vibration toggle is offered and `navigator.vibrate` is never
    called; given an Android device with vibration support, then the toggle is offered and the
    zero alert vibrates.
32. Given sound has never been enabled by a gesture, when the zero threshold is reached, then
    the red visual alert still appears and the app does not error.
33. Given a viewport of 375×667, then the play screen fits with no vertical scrolling, the
    timer numeral is ≥97px tall, and the primary button is ≥200px tall.
34. Given any screen, then every interactive element measures ≥44×44 CSS px and adjacent
    targets are ≥8px apart.
35. Given `prefers-reduced-motion: reduce`, then no pulsing, flashing, or sliding animation
    occurs, while the red expired surface still appears.
36. Given a screen reader, when the primary button is focused during a running turn, then it is
    announced as "End turn for &lt;current seat name&gt;, button".
37. Given the device is rotated mid-turn, then the layout reflows to two columns and the
    remaining time is continuous across the rotation (no reset, no jump).
38. Given a completed game that reached round 4 with 4 seats, when **End game** is confirmed,
    then the stats screen shows 4 rounds, 4 rows, and each row's Avg/turn equals its Total
    used divided by its Turns. A game ended during round 1 shows 1.
39. Given the stats screen, when **Rematch** is tapped, then the same seats, order, first
    player and settings are retained, all banks are 0, all stats are 0, and the round is 1.
40. Given the play screen, then no network request of any kind is issued after the initial
    page and asset load (verifiable in the network panel).

---

## 13. Edge cases

**13.1 Two-player game.** N = 2 is legal. The turn order strip shows 2 chips; the round
increments after every second turn. Undo across the wrap must restore `round` correctly (see
13.3). "Next: …" always names the other seat.

**13.2 Zero on the first turn.** With the bank starting at 0, a seat's first turn begins with
exactly one allotment. If it expires, `zeroCount` becomes 1 on turn 1 and the seat begins its
second turn with exactly one allotment again (carry-in 0). Nothing about round 1 is special.

**13.3 Undo across a round boundary.** When the last seat of round 2 ends its turn, `round`
becomes 3 and `currentIndex` becomes 0. Undo must restore `round = 2` and
`currentIndex = N-1`, because the snapshot captured the whole game object *before* the
transition. The round pill must visibly decrement. This is the main reason the snapshot is a
full-state copy rather than a diff.

**13.4 Backgrounding the tab mid-turn (not closed).** Background throttling stretches the
render interval to ≥1s (or stops it). Accounting is unaffected (§8.1). On return to visible the
display refreshes immediately, and any warning or zero threshold crossed while hidden fires once
at that moment (R8.7). If the turn expired while hidden, the app is already in `TURN_EXPIRED`
when the user looks at it, with the red surface shown; the zero sound plays on return only if
audio is unlocked, otherwise the visual state carries it. The §10.7 gap banner does **not**
appear for mere backgrounding — only after an actual page load.

**13.5 Fractional-minute timers.** `allotmentMinutes` accepts one decimal, minimum 0.1 (6
seconds). With a 0.5-minute allotment the numeral reads `0:30` and the warning threshold, if
larger than the allotment, is suppressed for that turn (a warning cannot fire before the turn
begins). Reviewers should verify that a 0.1-minute allotment expires in 6 ± 0.3 seconds.

**13.6 Long games / large banks.** With a 3-minute allotment, a slow-playing table and no cap,
a seat can accumulate well past an hour across 20 rounds. The formatter must switch to
`H:MM:SS` at 3,600,000 ms, and the numeral's `clamp()` must keep an 8-character string
(`1:23:45`) on one line at 320px width — reduce the font size for strings longer than 5
characters rather than wrapping or clipping. Bank badges in the order strip switch to a compact
`+1h23` form above one hour. Banks are stored as integers; no precision loss is acceptable.

**13.7 Device rotation.** Handled by CSS only (R11.7). No JS may re-init the timer, re-request
wake lock beyond the normal `visibilitychange` path, or re-render from a fresh state on
`resize`/`orientationchange`.

**13.8 Very small screens (320×568, 375×667).** Apply R11.6. The turn-order strip with 6 seats
must scroll horizontally within the top bar rather than shrinking chips below 44px. The
composition sub-line truncates with an ellipsis before the numeral shrinks.

**13.9 Very large screens (tablet, desktop ≥1280px).** Apply R11.8. The primary button must not
stretch to a 1200px-wide slab; it is capped at the 720px column. The numeral caps at 220px so a
desktop reviewer sees a sane layout.

**13.10 A seat is edited to a name after being a faction (or vice versa) mid-setup.** The
previously held faction and color are released for other seats immediately.

**13.11 Rapid double-tap of the primary button.** All primary-button handlers must be
idempotent within a 400ms window (ignore a second activation of the same control inside 400ms),
so a double-tap on END TURN cannot skip a seat.

**13.12 System clock change mid-turn.** Covered by R8.4: a backwards jump refunds nothing and
resets the segment anchor; a forwards jump is treated as elapsed time, and if it exceeds the
bank the turn expires (recoverable via the grant mechanism).

**13.13 Player count reduced in setup after seats are configured.** Confirm before dropping
configured seats; the dropped seats' factions and colors are released.

**13.14 Browser tab duplicated / two tabs open on the same game.** Only the tab that wrote last
wins; the app makes no attempt to coordinate. A `storage` event listener is optional; if
implemented, a non-focused tab must show "This game was changed in another tab — Reload" rather
than silently merging.
