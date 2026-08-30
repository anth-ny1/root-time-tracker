# Correctness review — Root Turn Timer

Reviewer: correctness pass. Scope: `REQUIREMENTS.md` §4–§13 and the 40 numbered
acceptance criteria, against `js/engine.js`, `js/factions.js`, `js/storage.js`,
`js/ui.js`, `js/audio.js`, `js/app.js`, `index.html`, `tests/engine.test.js`.

Method: read every source file; hand-traced the bank arithmetic across 3 rounds of
a 4-player game including an expiry and a grant; ran the 78-test suite (all pass);
wrote throwaway Node scripts that drive the engine directly; and drove the built
app in headless Chromium at 320×568, 375×667, 390×844 and 1280×900 to measure
layout, tap targets and the live state machine. No edits were made to the project.

---

## Summary

The **normal** path is arithmetically exact. A 3-round trace with a mid-game
expiry and a `+ Extra time` grant conserves time to the millisecond at every
step: `Σ bankMs + Σ totalUsedMs + turnUsedMs − Σ(granted allotments + extra
grants) == 0` after all 12 turns. Banks stay integral, the cap is applied at
exactly one moment, rollover is untouched at END TURN, and the timestamp model
(`bankMs` + `runningSince`, never a per-tick accumulator) is correctly
implemented — 1000 one-millisecond ticks land on the same number as one
1000 ms tick.

Every time leak I found is on an **exception** path: undo, the reload Restore
banner, a backwards system clock, and a mid-game cap reduction. One of them —
undo of a mis-tapped END TURN — is the single most commonly exercised recovery
feature in the app, and it hands the seat its whole turn back.

| Severity | Count |
|---|---|
| BLOCKER | 1 |
| MAJOR | 5 |
| MINOR | 8 |
| NIT | 6 |

Acceptance criteria: **36 PASS, 2 FAIL, 2 PARTIAL/UNVERIFIABLE.**

---

## BLOCKER

### B1 — Undo of a mis-tapped END TURN refunds the entire elapsed turn

**File:** `js/engine.js`, `undo()`, line 1214
```js
if (restored.phase === 'TURN_RUNNING') restored.runningSince = Math.round(now);
```

`endTurn()` takes its snapshot at line 1078 **before** `settleInPlace()` runs, so
the snapshot carries the seat's *turn-start* bank plus the original
`runningSince`. `undo()` then throws that anchor away and re-anchors to `now`.
The comment claims this implements R6.7's "time consumed after the transition
being undone is discarded" — but because the snapshot's bank was never settled,
re-anchoring also discards every millisecond consumed **before** the transition.

**Failure scenario (reproduced in the browser, 390×780 Chromium):**
Allotment 3:00. Marquise starts its turn and plays for 3 seconds. The numeral
reads `2:57`. A thumb brushes the giant END TURN button. The player taps UNDO
half a second later.

- Expected (R6.7): back in `TURN_RUNNING` with ≈`2:56` remaining.
- Actual: back in `TURN_RUNNING` with **`3:00`** remaining. The seat's chip badge
  had read `+2:57`; after undo the seat is whole again.

The longer the turn, the larger the gift. Engine-level check:

```
END TURN at T0+120s  → bank 1:00, turns 1
UNDO   at T0+122s    → phase TURN_RUNNING, remaining 3:00   (122 s handed back)
```

This is not a corner case — §6.4 states this exact mis-tap is the entire reason
undo exists. Any table that uses undo once per game is silently giving one player
a free turn.

**Suggested fix:** stop re-anchoring. Restore `runningSince` verbatim from the
snapshot so the elapsed segment continues to be charged from its original anchor
(the few seconds of deliberation are then charged, which is the honest reading of
R6.7). If you prefer not to charge the deliberation, settle the snapshot's
segment at snapshot time instead — i.e. in `endTurn()`/`startTurn()` take the
snapshot from a copy on which `settleInPlace()` has already run but the phase is
still `TURN_RUNNING`, and only then re-anchor in `undo()`. Either way, add the
regression test named in §7 below.

---

## MAJOR

### M2 — `restoreGap()` never settles the running segment, refunding play since the reload

**File:** `js/engine.js`, `restoreGap()`, lines 1354–1380 (specifically
`g.runningSince = null;` at 1370 with no `settleInPlace(g, now)` before it)

`reconcileOnLoad()` leaves a sub-bank gap in `TURN_RUNNING` with
`runningSince = now` and the banner up. `restoreGap()` then adds the gap to the
bank and clears `runningSince` **without settling**, so all play between the
reload and the Restore tap evaporates.

**Failure scenario:** turn has 5:00 on it, the phone is locked for 90 s, the
player unlocks and the app reloads showing `3:30` and the Restore banner. The
table debates for 45 seconds — the clock is running the whole time — then taps
**Restore**.

- Expected: `3:30 − 0:45 + 1:30 = 4:15`.
- Actual: `5:00`. (Verified: `bank 5:00, turnUsedMs 1:30`.)

The banner is dismissible and persists until a turn transition, so the window is
unbounded; the seat can bank arbitrarily much by leaving the banner up.

**Suggested fix:** call `settleInPlace(g, now)` as the first statement of
`restoreGap()` (it is a no-op when `runningSince === null`, i.e. the expired-gap
case), then add the gap.

### M3 — A backwards system clock refunds the whole running segment (violates R8.4)

**File:** `js/engine.js`, `tick()` lines 1240–1244, and `elapsedSince()` lines 146–150

R8.4: *"Never let a backwards clock refund time."* `elapsedSince()` correctly
clamps a negative delta to 0, but that is per-evaluation, not cumulative. When
`now < runningSince`, `tick()` re-anchors `runningSince = now` **without settling
the segment that already elapsed**, so the whole segment is returned. And even
without a tick, `remainingMs()` (line 917) returns the full bank the instant the
clock goes backwards, because `elapsedSince` yields 0.

**Failure scenario:** 3:00 turn. At +60 s the numeral correctly reads `2:00`.
The device performs an NTP correction (or crosses a DST boundary on a device
whose `Date.now` is not UTC-stable, or a player changes the clock).

- Expected: still ≈`2:00`.
- Actual: numeral jumps back to **`3:00`**, and `armTimers()` re-arms the expiry
  `setTimeout` for the full 3:00 — so the refund is durable, not cosmetic.

`Date.now()` is used everywhere and `performance.now()` is never used. That is
defensible for the *persisted* anchor (a monotonic clock does not survive a
reload), but it means the in-session countdown has no monotonic protection at
all.

**Suggested fix:** keep a monotonic high-water mark. Either (a) store a
`runningSincePerf` alongside `runningSince` and prefer
`performance.now() − runningSincePerf` for the live segment while the page lives,
falling back to wall clock after a reload; or (b) carry a `lastSeenNow` on the
game and, on detecting `now < runningSince`, settle
`max(0, lastSeenNow − runningSince)` into the bank before re-anchoring.

### M4 — Lowering the bank cap mid-game destroys banked time and writes a negative `turnGrantedMs`

**File:** `js/engine.js`, `applyGrantInPlace()`, lines 278–295

R5.3 makes the cap live-editable, and `updateSettings()` (line 1420) only
guarantees `cap ≥ allotment`. It does not guarantee `cap ≥ current carry-in`. The
grant then computes `after = min(carryIn + granted, cap)`, which can be **less
than `carryIn`**, so `seat.bankMs` *decreases* and
`g.turnGrantedMs = after − carryIn` goes negative — breaking R4.3's stated
guarantee that *"a seat always receives at least a full allotment's worth of
clock, no matter how the cap bites."*

**Failure scenario:** allotment 3:00, cap off. Marquise banks 9:00 over three
rounds. Mid-game the table opens ⋯ → Settings and turns the cap on at 5:00 (legal:
5 ≥ 3). Marquise starts its next turn.

- `bankMs` goes 9:00 → **5:00** (4 minutes destroyed, no log, no stat).
- `turnGrantedMs === −240000`.
- Sub-line reads `5:00 (capped)`.
- On the very next save/reload, `normalizeGame()` runs `nonNegInt()` on
  `turnGrantedMs` (line 866) and rewrites −240000 to **0**, after which
  `compositionParts()` computes `afterGrant = carryIn + 0 = 9:00` and the sub-line
  reads **`9:00 (capped)`** while the numeral shows `5:00`. Verified.

**Suggested fix:** floor the post-cap bank at the promised allotment:
`after = Math.max(Math.min(carryIn + granted, cap), granted)`. Additionally,
either clamp `bankCapMinutes` upward in `updateSettings()` when a live cap
reduction would bite an existing bank, or surface the loss in the confirm text.
Independently, `turnGrantedMs` should never be allowed negative.

### M5 — Stats report the round *in progress*, not rounds *played* (AC38 fails)

**File:** `js/engine.js`, `buildStats()`, line 1598 (`rounds: game.round`), surfaced
by `js/ui.js` `renderStats()` line 553 and `buildSummaryText()` line 1618

R6.3 increments `round` on the wrap, so after N complete rounds `game.round` is
N+1. §5.4 asks for "total rounds played" and AC38 asks for `3` after three full
rounds of four seats.

**Failure scenario:** 4 players, 12 turns, End game confirmed. Stats header and
the copied summary both read **`4` rounds** (verified: `game.round = 4`,
`buildStats().rounds = 4`). Every completed game over-reports by one.

**Suggested fix:** report completed rounds:
`rounds: Math.max(0, game.round - (game.currentIndex === 0 && game.turnUsedMs === 0 && game.runningSince === null ? 1 : 0))`,
or more simply track a `roundsCompleted` counter incremented alongside `round`
and report that. Whatever you pick, `buildSummaryText()` must use the same number.

### M6 — "New game" is live and unconfirmed during a non-destructive stats *peek*

**Files:** `js/app.js` lines 1188–1194 (`on('btn-new-game-stats', …)`);
`js/ui.js` `renderStats()` lines 581–582 hides `#btn-back-to-game` and
`#btn-rematch` by mode but never `#btn-new-game-stats`

R5.3 calls the stats peek "non-destructive". End game and Abandon both require a
two-step confirm. But the peek screen keeps a full-width **New game** button that
runs `S.clearGame(); game = null; startSetup();` with no confirm at all.

**Failure scenario (reproduced in the browser):** mid-game, a player opens ⋯ →
View stats to check who is hoarding time, then taps the bottom button intending
"back". The in-progress game is deleted from `localStorage` and from memory, and
the app lands on SETUP step 1. Verified after the tap:
`app.dataset.screen === 'setup'`, `localStorage['rootTimer.game.v1'] === null`.
Reloading cannot recover it. Undo cannot recover it.

**Suggested fix:** hide `#btn-new-game-stats` when `vs.statsMode === 'peek'` (one
line beside the existing `setHidden` calls), or route it through the same
`UI.openConfirm` flow as End game whenever a live game exists.

### M7 — Restoring a gap that caused an expiry hands the seat far more time than it ever had

**File:** `js/engine.js`, `restoreGap()`, lines 1360–1363 (`seat.bankMs += gap`)

R10.7 literally says "applies a grant of exactly `gapMs`", so the code follows the
written spec — but the spec is wrong here and the result is indefensible at a
table, so I am reporting it as a defect rather than a note.

**Failure scenario:** a seat has `0:20` left when the tab is closed. The tab is
reopened 5 minutes later. `reconcileOnLoad()` correctly expires the turn
(`bank 0:00`, `zeroCount 1`, `turnUsedMs +0:20`). The table taps **Restore** to
undo the accidental timeout.

- Expected: the seat gets back the `0:20` it actually had.
- Actual: `bank = 5:00`, `grantedExtraMs = 5:00`.

The existing test suite enshrines the extreme case: `reconcile: a very long
closure…` (test line 1193) asserts that a 12-hour closure restores a **12-hour**
bank and formats it `12:00:00`.

**Suggested fix:** cap the restore at what the seat actually lost —
`const refund = Math.min(gap, preGapBankMs)` — which requires stashing the pre-gap
bank (e.g. `g.gapConsumedMs`, already computable as `consumed` at
`reconcileOnLoad` line 1313) instead of the raw `gap`. Then `pendingGapMs` stays
the *display* value for the banner while `gapConsumedMs` is the *refund* value.
This also needs a REQUIREMENTS.md amendment to R10.7.

---

## MINOR

### m1 — END TURN tapped past zero does not count the zero

**File:** `js/engine.js`, `endTurn()` line 1079 — `settleInPlace()` clamps
`consumed` to the bank but never calls `expireInPlace()`.

**Scenario:** the tab is hidden past the expiry moment (timers throttled), the
player unhides and immediately taps END TURN in the same frame the visibility
handler runs, or simply taps within the ≤225 ms window between the true zero and
the expiry `setTimeout`. Result: `bankMs 0`, `totalUsedMs 180000`, but
`zeroCount 0` and no zero alert. R5.5 says `zeroCount` increments "on each entry
into TURN_EXPIRED", so the stat under-counts.
**Fix:** in `endTurn()`, if `elapsedSince(now, runningSince) >= seat.bankMs` and
`!g.zeroFired`, count the zero before committing the turn.

### m2 — Undo silently reverts live settings edits, and `app.js` does not re-sync after it

**Files:** `js/engine.js` `snapshotInPlace()` line 268 (copies the whole game,
settings included); `js/app.js` `onUndo()` line 472.

**Scenario:** during a turn a player opens ⋯ → Settings and turns sound off,
turns wake lock off and sets warn to 15 s. They then undo the START TURN.
Verified: settings snap back to `sound true / wake true / warn 30 / allotment 3`.
Worse, `onUndo` does not do what `patchSettings` does afterwards — it never calls
`A.setMuted()`, `S.saveSettings()`, `acquireWake()/releaseWake()` or
`UI.renderLiveSettings()` — so the audio module's mute flag, the wake lock, the
persisted `rootTimer.settings.v1` defaults and `game.settings` all disagree until
the next settings touch.
**Fix:** exclude `settings` from the undo snapshot (R6.6 scopes undo to *turn
transitions*), or re-run the post-patch sync block after every successful undo.

### m3 — `normalizeGame()` has no cross-field coherence check

**File:** `js/engine.js`, lines 786–878.

It validates `runningSince`↔`TURN_RUNNING` but nothing else. A save with
`phase: 'TURN_EXPIRED'` and `bankMs: 180000` is accepted verbatim: verified to
restore as a red expired screen showing `3:00` on the clock, where the only exits
are END TURN or a grant that adds *more* time. Similarly a `GAME_OVER` game with
`endedAt: null` is accepted (wall-clock then counts up forever).
**Fix:** in `normalizeGame`, force `bankMs = 0` for the current seat when
`phase === 'TURN_EXPIRED'`, and reject/repair `endedAt === null` under
`GAME_OVER`.

### m4 — The R5.3 ≥24 px dead zone above the primary button collapses to 18 px on small screens

**File:** `styles.css` line 1341ff (the `max-height` compact block) — measured in
Chromium: gap between `#btn-pause` and `#btn-primary` is **18 px** at 320×568,
24 px at 375×667, 390×844 and 1280×900.
R5.3 requires ≥24 px "so a fumbled thumb cannot hit it"; 320×568 is an explicitly
supported size (R11.6, 13.8). AC34's ≥8 px floor still passes.
**Fix:** set an explicit `margin-bottom: 24px` (or `gap`) on the secondary row
inside the compact block rather than letting it shrink with the rest.

### m5 — `+ Extra time` toasts success even when the engine refused the grant

**File:** `js/app.js`, `onExtra()` lines 454–468 — `UI.showToast(\`${step} added…\`)`
runs unconditionally after `act(...)`, whose return value is discarded.
**Scenario:** the confirm tap lands after the phase has moved (e.g. an
in-flight END TURN), `grantExtra` returns `ILLEGAL_TRANSITION`, the generic error
toast is shown, and then it is immediately overwritten by "1:00 added for
Marquise de Cat". Nothing was added.
**Fix:** `if (act(...)) UI.showToast(...)`.

### m6 — Discarded-save notices are mislabeled for missing/older schema versions

**File:** `js/storage.js`, `loadGame()` lines 182–188, with the notice strings in
`js/app.js` lines 1270–1274.
A save with **no** `schemaVersion` reports `status: 'version'` → *"came from a
newer version"* (it didn't). A save from an **older** version (`schemaVersion: 0`)
fails `normalizeGame`'s strict equality at line 790 and reports `'corrupt'` →
*"couldn't be read"*. Both discard safely (R10.5 satisfied), but the user is told
the wrong story, and there is no migration hook for a future v2.
**Fix:** distinguish `missing`, `older` and `newer`, and give `older` a message
that admits an upgrade happened.

### m7 — `restoreGap()` has no phase guard

**File:** `js/engine.js` line 1357 — the only guard is `pendingGapMs > 0`.
It will happily run from `BETWEEN_TURNS` or `GAME_OVER` and force
`phase = 'TURN_PAUSED'`. Today `pendingGapMs` is only set by `reconcileOnLoad`
and cleared on every transition, so it is unreachable — but it is one refactor
away from being a way to resurrect a finished game. The 50-step random walk in
the test suite calls `restoreGap` from arbitrary phases and only checks structural
invariants, so it would not catch a regression here.
**Fix:** add `if (!PLAYING.includes(game.phase)) return errResult(game, ILLEGAL);`

### m8 — Gap banner wording does not match R10.7

**File:** `js/ui.js` line 463: *"The timer ran 4:12 while the app was closed."*
R10.7/AC24 specify *"Timer ran 4:12 while the app was closed — **Restore**"*. The
Restore affordance exists as a separate button, so the meaning survives; only the
literal string differs. Flagged because AC24 quotes the string.

---

## NIT

- **n1** `index.html` lines 146–147, 170–171, 375–376, 388–389: `step="0.5"` with
  `min="0.1"` makes every ordinary value (3, 5, 10) step-invalid. No `:invalid`
  styling exists so nothing breaks today, but native spinners will snap to
  0.1/0.6/1.1/… Use `step="0.1"` or `min="0"` with JS clamping.
- **n2** `js/ui.js` `copyText()` lines 940–954: the `execCommand` fallback focuses
  the sr-only `#copy-fallback` textarea and never returns focus to
  `#btn-copy-summary`. Keyboard users lose their place after a fallback copy.
- **n3** `styles.css` line 1348: the R11.7 two-column landscape layout is gated on
  `(orientation: landscape) and (max-height: 500px)`, so a tablet in landscape
  keeps the single column. Arguably right per 13.9, but AC37 reads absolutely.
- **n4** `settings.vibrationEnabled` is never forced to `false` where
  `navigator.vibrate` is absent (R4.1 says "Forced off and hidden"); only the row
  is hidden (`js/ui.js` line 333). Harmless — `audio.js` `vibrate()` feature-detects
  before every call, so R9.4's "no call is ever attempted" holds.
- **n5** 13.14 two-tab resurrection: no `storage` listener (explicitly optional).
  Note the sharper variant: tab A confirms **Abandon** (`S.clearGame()`), then tab
  B's `pagehide` handler (`js/app.js` line 1227) writes its stale in-memory game
  back, resurrecting the abandoned game on the next launch.
- **n6** AC33's "numeral ≥97px" passes by 0.5 px: `clamp(72px, 26vw, 220px)` at
  375 px viewport = **97.5 px**. Any future horizontal padding change on `#timer`
  breaks the criterion. Consider `26.5vw` or an explicit floor.

---

## Answers to the specific questions asked

**1. Time arithmetic.** Conservation holds exactly on the happy path. Traced
3 rounds × 4 seats, allotment 3:00, cap off, including a seat that ran to zero in
round 3 and received a `+1:00` grant. At all 12 turn boundaries
`Σ bank + Σ used − Σ injected == 0` to the millisecond. Banks are integers
throughout (`Math.round` on every entry point; `elapsedSince` rounds). The cap is
applied at exactly one moment (R4.6 ✓) and grants bypass it (R6.5 ✓). The
`ceil`(remaining)/`round`(elapsed) formatter split is internally consistent: the
numeral and the sub-line are both derived from `formatRemaining` for bank-shaped
values, so `3:00 allotment + 1:51 banked` and a `4:51` numeral agree. Leaks exist
only on the exception paths above (B1, M2, M3, M4, M7).

**2. Timestamp reconciliation.** Correct for backgrounding, lock, reload and
bfcache: the model is timestamp-derived, `reconcileOnLoad` charges the gap once
and re-anchors, and `pageshow`/`visibilitychange` route through `reconcileOnLoad`
and `tick` respectively rather than double-charging. A *forwards* clock jump is
treated as elapsed time and expires the turn (13.12 ✓). A **backwards** jump is
the failure: see M3. `performance.now()` is never used; `Date.now()` is used
everywhere, which is right for the persisted anchor and wrong for the live
segment.

**3. State machine.** I found no state the app cannot leave. `TURN_EXPIRED` is a
genuine hard stop (`resume`/`pause`/`startTurn` all return `ILLEGAL_TRANSITION`,
verified; the Pause button is `hidden`, verified in the DOM). `GAME_OVER` always
offers Rematch/New game/Copy. A restored `TURN_RUNNING` with a future
`runningSince` self-heals via `elapsedSince`'s clamp. Transition guards are
complete and every illegal call returns the input object unchanged. Race
handling: the 200 ms interval, the expiry/warn `setTimeout`s and user taps all
funnel through `commit()` on one event loop and read the module-level `game` at
call time, so no lost update is possible; `expireInPlace` is idempotent via
`zeroFired`; the 400 ms per-control guard (`tooSoon`) is applied to primary,
pause, extra, undo, gap, endgame and rematch. Undo interacts correctly with round
boundaries (13.3 verified: round 2 ← 3, index N−1) and is correctly *not* consumed
or created by `grantExtra`. Undo's interactions with time (B1) and settings (m2)
are the defects.

**4. Persistence.** Solid. Every access is inside `try/catch`, availability is
probed with a real write/read/remove cycle (Safari private mode), the undo
snapshot is stripped before serializing (R10.2 ✓), structural validation rejects
bad phases, seat counts, banks, ids and `currentIndex`, and corrupt/future data
lands on IDLE with a notice and no console error (verified in the browser for
both `{not json` and `schemaVersion: 99`). Gaps: no cross-field coherence check
(m3), mislabeled notices for missing/older versions (m6), and the persistence
round-trip silently rewrites the negative `turnGrantedMs` that M4 can produce.
"Stale save resurrects after End game" is not reachable in one tab: `endGame`
persists `GAME_OVER`, and every exit (New game, Abandon, Rematch) clears or
overwrites first. It *is* reachable across two tabs (n5).

**5. Error handling.** No unguarded throw can freeze the UI. Every DOM listener
is wrapped by `on`/`onEvent` → `softFail`; `act`, `evaluate`, `render`,
`applyEffects` (per effect) and `boot` each carry their own `try/catch`; the
engine throws only `TypeError` for genuine programming errors (`assertGame`,
`assertNow`) and returns error *codes* for illegal transitions. Two soft spots:
`A.unlock().then(...)` and `UI.copyText(...).then(...)` have no `.catch`, so a
throw inside those callbacks becomes an unhandled rejection (no UI freeze, but no
breadcrumb either); and `act()` swallows a tap eaten by `tooSoon` with no
feedback, which is intended but indistinguishable from a dead button. One
genuinely swallowed engine error: `onExtra` (m5).

**6. Acceptance criteria.** Full table below.

**7. Test quality.** Section below.

---

## Acceptance-criteria audit

| # | Verdict | Justification |
|---|---|---|
| 1 | PASS | `boot()` sets `vs.screen='idle'` when `loaded.game` is null (`app.js:1290`); `#screen-idle` holds a single `#btn-new-game`. Verified in Chromium with empty storage. |
| 2 | PASS | `changeSeatCount` clamps to `MIN_SEATS`/`MAX_SEATS` (`app.js:566-594`); `renderSetup` disables `#btn-setup-next` whenever `validateSeatSpecs` returns errors (`ui.js:823-826`). |
| 3 | PASS | `renderFactionPicker` computes `owner` across all other seats and writes `data-taken`, `aria-disabled` and `Seat N` (`ui.js:845-857`); `styles.css:782` dims taken tiles; the click handler refuses and toasts (`app.js:870-873`). |
| 4 | PASS | `FACTIONS` is exactly 11 frozen entries with name/hex/glyph, id 11 = `Vagabond (2)` (`factions.js:50-62`). |
| 5 | PASS | `paint()` always writes the paired `--seat-fg` alongside `--seat-color`, never inheritance (`ui.js:97-101`); swatches carry `border: 2px solid var(--edge)` plus an inset `--edge-inner` hairline (`styles.css:415-416`). |
| 6 | PASS | Fisher–Yates over `crypto.getRandomValues` (`engine.js:460`, `app.js:143-150`); permutation proven over 200 seeds and 5 degenerate rngs; >1 ordering over 20 runs. |
| 7 | PASS | `rotateToFirst` (`engine.js:487-494`) applied in `startGame` (`app.js:670-671`); `['A','B','C','D']`, index 2 → `['C','D','A','B']`. |
| 8 | PASS | `startTurn` on an empty bank → `bankMs = allotmentMs`; `compositionLine` → `"3:00 allotment"` (`engine.js:650-656`). |
| 9 | PASS | Carry-in 1:50 + 3:00 → `4:50` numeral and `"3:00 allotment + 1:50 banked"`. |
| 10 | PASS | `applyGrantInPlace` caps after the grant and sets `turnCapped`; `compositionLine` → `"6:00 (capped)"`. |
| 11 | PASS | `validateSettings` keys the error to `bankCapMinutes` when `cap < allotment` (`engine.js:436-438`); `renderSetup` disables `#btn-start-game` on any step-4 error and prints `#bank-cap-error` (`ui.js:820-827`); `patchSettings` deliberately preserves the raw value so the message can be shown (`app.js:717-722`). |
| 12 | PASS | Verified in Chromium: ended a turn showing `2:57`, chip badge read `+2:57`, `data-current` moved to seat 2. |
| 13 | PASS | `pause()` settles and nulls the anchor; `remainingMs` is constant for any later `now` (`engine.js:1118-1131`). |
| 14 | PASS | `on('btn-menu')` calls `pauseIfRunning()` before opening (`app.js:1064-1068`); close does nothing. Verified: phase `TURN_PAUSED` while open **and** after close. |
| 15 | PASS | `tick` fires the warn branch once and sets `warnFired` (`engine.js:1268-1280`); `applyEffects` calls `UI.flashNumeral()` unconditionally on a warn plus sound/vibration per settings (`app.js:261-265`). |
| 16 | PASS | Verified in Chromium at a 0.2-min allotment: `data-phase="TURN_EXPIRED"`, numeral `0:00`; `expireInPlace` guards on `zeroFired` so the alert is emitted once and never loops (`engine.js:320-323`). |
| 17 | PASS | `startTurn`/`pause`/`resume` all return `ILLEGAL_TRANSITION` from `TURN_EXPIRED`; the Pause button is `hidden` in that phase (`ui.js:472`) — verified `#btn-pause.hidden === true`, `#btn-extra` visible. |
| 18 | PASS | Verified: first tap → label `Confirm +1:00`, phase still `TURN_EXPIRED`; second tap → phase `TURN_PAUSED`, numeral `1:00`. 3 s disarm via `CONFIRM_WINDOW_MS` (`app.js:446-450`). |
| 19 | PASS | `grantExtra` adds `grantStepMs` to both `bankMs` and `grantedExtraMs` with no cap applied (`engine.js:1176-1177`); proven with cap 3:00 well below the total. |
| 20 | **FAIL** | See **B1**. The seat's bank is *not* restored to its pre-END-TURN value; it is reset to the turn-start bank. Browser: ended at `2:57`, undo produced `3:00`. Seat, round, `turns` and the toast are all correct. |
| 21 | PASS | `undo` nulls `undoSnapshot`/`undoLabel` on the restored game; verified `#btn-undo.disabled === true` immediately after an undo. |
| 22 | PASS | `createGame` starts with `undoSnapshot: null`; `normalizeGame` always clears it (`engine.js:875-876`). Verified disabled at game start. |
| 23 | PASS | Verified in Chromium: pill stayed `ROUND 1` through seats 1–3 and flipped to `ROUND 2` with the current chip back to `MC` after seat 4 ended. |
| 24 | PASS | `reconcileOnLoad` yields `3:30` and `pendingGapMs = 90000` for a 90 s gap on a 5:00 turn; `renderPlay` shows `#gap-banner` whenever `pendingGapMs > 0`. Banner *wording* differs from the spec string (see **m8**). |
| 25 | PASS | `restoreGap` adds the gap to `bankMs` and `grantedExtraMs` and lands in `TURN_PAUSED`. (But see **M2**/**M7** for how much it adds.) |
| 26 | PASS | 0:20 bank, 60 s gap → `TURN_EXPIRED`, `bankMs 0`, `zeroCount 1`, `zeroFired true`; `data-phase` drives the red surface. No banner at exactly 60 s (`> 60000`), which AC26 does not ask for. |
| 27 | PASS | `reconcileOnLoad` returns `changed: false` with zero effects for `TURN_PAUSED` (`engine.js:1303-1308`); a 5-minute paused reload leaves `remainingMs` identical and `pendingGapMs` 0. |
| 28 | PASS | `writeRaw` returns `false` on a throwing `setItem`; `persist()` raises the single dismissible banner once via `vs.storageWarned` (`app.js:185-192`). Proven with a throwing stub. |
| 29 | PASS | Verified in Chromium for both `{not json` and `schemaVersion: 99`: screen `idle`, notice visible with the right text, zero `pageerror`/console errors. |
| 30 | PARTIAL | Code is correct — `acquireWake` handles a missing API and a rejected request, both routed to `showWakeNote()`; `index.html:212` reads exactly *"Not available on this device — keep your screen timeout long."* The "screen does not dim" half is not demonstrable in headless Chromium; needs a phone. |
| 31 | UNVERIFIABLE | `canVibrate()` uses `typeof navigator.vibrate === 'function'` (`audio.js:206`) and `setVibrationAvailable` hides both rows (`ui.js:333`); `vibrate()` re-checks before every call, so no call is possible on iOS. Requires real iOS and Android hardware to confirm. |
| 32 | PASS | `canPlay()` is false when `unlocked` is false, so `playZero()` is a no-op (`audio.js:134`); every effect is individually wrapped in `try/catch`. Reached `TURN_EXPIRED` in Chromium with audio never unlocked: red state shown, zero console errors. |
| 33 | PASS | Measured at 375×667: `scrollHeight === clientHeight === 667`, `#btn-primary` 200.1 px, `#timer-value` font-size 97.5 px. Passes by 0.5 px (**n6**). |
| 34 | PASS | Measured every visible `button`/`input`/`[tabindex]` on IDLE, all four setup steps, the faction picker, PLAY (`BETWEEN_TURNS` and `TURN_RUNNING`), the menu sheet and the stats peek at 320×568: none below 44×44. Adjacent spacing ≥8 px everywhere measured (the tightest, pause→primary, is 18 px). |
| 35 | PASS | `styles.css:1386-1394` collapses all animations/transitions to 1 ms and explicitly exempts the expired background. (1 ms rather than `none`, which is effectively an instant swap.) |
| 36 | PASS | `ui.js:498-499` writes `aria-label="End turn for <seat.name>"` on `#btn-primary` whenever the phase is not `BETWEEN_TURNS`. |
| 37 | PARTIAL | The state half passes: no JS listens to `resize`/`orientationchange`, so nothing re-inits or re-anchors the clock (13.7 ✓) and time is continuous. The layout half is gated on `max-height: 500px` (`styles.css:1348`), so a tablet rotated to landscape keeps one column (**n3**). |
| 38 | **FAIL** | See **M5**. Rows (4) and Avg = Total ÷ Turns are correct (`buildStats` line 1582), but the rounds figure reads `4` after three complete rounds. |
| 39 | PASS | `rematch` preserves roster order, ids, colors and settings while zeroing every bank and counter and resetting `round` to 1 (`engine.js:1486-1521`). |
| 40 | PASS | `index.html` references only `styles.css`, `manifest.webmanifest`, `icon.svg` and `js/app.js`; no `fetch`, `XMLHttpRequest`, `@import`, web font or off-origin `url()` anywhere in `js/` or `styles.css`. Audio is oscillator-generated. |

---

## Test quality

**Verdict: strong scaffolding, genuinely adversarial in places, but it asserts the
implementation back at itself at exactly the three points where the time
arithmetic is wrong — and it has no conservation law and no DOM coverage.**

What is good, and unusually so:
- Every test runs against an injected fake clock; the engine's `now`-as-parameter
  design makes this possible and the suite exploits it fully.
- `deepFreeze` + "no transition mutates its argument" (line 1410) is a real
  purity test, not a smoke test.
- The 50-transition random walk (line 1372) fires transitions in illegal orders,
  includes backwards time jumps, and asserts integer/non-negative invariants and
  the `runningSince`↔`TURN_RUNNING` biconditional.
- Degenerate-rng shuffle tests (`() => 1`, `() => NaN`) and throwing/absent
  `localStorage` stubs are exactly the right adversarial instincts.
- Formatter boundary tests (3,599,999 / 3,600,000 / 3,600,001) are precise.

Where it asserts the implementation back at itself:
1. **`undo: after endTurn restores seat, bank, round, and every stat counter`**
   (line 926). The `deepEqual` at line 942 *substitutes* the expected
   `runningSince` — `{ ...undone, runningSince: beforeSnapshot.runningSince }` —
   which is precisely the field B1 corrupts. The one field that would have caught
   the bug is normalized out of the comparison.
2. **`undo: restoring TURN_RUNNING re-anchors runningSince to now`** (line 1030)
   asserts `bankMs === 3*MIN` and `remainingMs === 3*MIN` after a 60-second turn
   was undone, and labels it *"time consumed after the undone transition is
   discarded"*. It codifies the refund as intended behavior. No test anywhere
   computes what the seat *should* have.
3. **`tick: a backwards clock refunds nothing and re-anchors runningSince`**
   (line 612) asserts `bankMs` is unchanged — but `bankMs` was never debited, so
   that assertion is vacuous. Line 622 then asserts
   `remainingMs(back.game, T0 - 5*MIN) === 180_000`, i.e. it asserts the full
   refund. The correct invariant (remaining must never increase) is never stated.
4. **`reconcile: a very long closure…`** (line 1184) asserts a 12-hour closure
   restores a 12-hour bank (`12:00:00`) without questioning it (M7).
5. **`grantExtra: accumulates grantedExtraMs across repeated grants`** (line 879)
   fabricates state the machine cannot produce: `g = { ...g, phase: 'TURN_EXPIRED' }`
   is spliced in to loop. A test that has to hand-edit `phase` is testing a
   function, not a behavior.

Missing tests, most valuable first:
1. **A conservation law in the random walk.** After every step assert
   `Σ bankMs + Σ totalUsedMs + turnUsedMs == Σ(post-cap allotments granted) + Σ grantedExtraMs − Σ(capped-away ms)`,
   tracking the right-hand side in the harness. This single assertion catches
   B1, M2, M3 and M4 at once and would have caught all four before shipping.
2. **Monotonicity in the random walk.** Assert `remainingMs` never increases
   except across `startTurn`, `grantExtra`, `restoreGap` and `undo`. Catches M3.
3. **Undo of a mis-tapped END TURN.** `startTurn`; advance 120 s; `endTurn`;
   `undo` at +2 s; assert `remainingMs ≈ 58 s`, not 180 s. Catches B1.
4. **`restoreGap` from `TURN_RUNNING` after play.** Reconcile a 90 s gap, advance
   45 s, `restoreGap`; assert `bankMs === preRestoreRemaining + gap`. Catches M2.
5. **`restoreGap` after a gap-caused expiry.** Assert the refund never exceeds
   the pre-gap bank. Catches M7.
6. **Cap lowered below carry-in.** `updateSettings({bankCapEnabled:true, bankCapMinutes:5})`
   on a seat carrying 9:00, then `startTurn`; assert `turnGrantedMs >= 0` and
   `bankMs >= allotmentMs`. Catches M4. (The random walk never lowers the cap, so
   it cannot reach this.)
7. **`buildStats().rounds` after exactly K complete rounds equals K.** Catches M5.
   The existing assertion (`stats.rounds === 2` at line 782) is taken mid-round-2
   and happens to look right.
8. **`endTurn` with `now` past the expiry** from `TURN_RUNNING`: assert
   `zeroCount === 1`. Catches m1.
9. **`normalizeGame` cross-field coherence**: `TURN_EXPIRED` with `bankMs > 0`
   must be rejected or repaired; `GAME_OVER` with `endedAt: null`. Catches m3.
10. **`restoreGap` from `BETWEEN_TURNS`/`GAME_OVER`** must be `ILLEGAL_TRANSITION`.
    Catches m7.
11. **Undo must not revert `settings`.** Catches m2.

Coverage gaps by module: `tests/` exercises `engine.js`, `factions.js` and
`storage.js` — **`app.js`, `ui.js` and `audio.js` have zero tests**, and there are
no DOM tests at all. Everything I had to verify in a browser is untested: the
400 ms double-tap guard, the two-tap extra-time arming and its 3 s disarm, the
R5.4 menu auto-pause, the gap banner rendering, the peek-mode New-game hazard
(M6), focus movement on state change, the storage banner, and the setup wizard's
Next/Start gating. A small jsdom or Playwright layer over `app.js` would cover
most of these cheaply; M6 in particular is invisible to any engine-only suite.
