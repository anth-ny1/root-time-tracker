# Root Turn Timer — Implementation Plan

Companion to `REQUIREMENTS.md` (v1.0). This document is the **contract** between two
code-writer agents working in parallel and an integrator. Where this plan and the
requirements disagree, this plan wins for *mechanics of the code* (names, shapes, file
ownership); the requirements win for *product behavior*. Every deviation is called out
explicitly in §9 (Resolved ambiguities).

**Target directory:** `/home/claude/root-timer/` — nothing outside it.

**Runtime constraints (non-negotiable):** static site, no build step, no bundler, no npm
packages, no CDN, no service worker, no network requests after initial asset load. Plain
HTML + CSS + native ES modules, served by `python3 -m http.server 8000` and opened from a
phone on the same LAN at `http://<host-ip>:8000/`.

**Note on `http:` and secure context.** On a LAN over plain `http:` the origin is *not* a
secure context, so `navigator.wakeLock`, `navigator.clipboard`, and `crypto.subtle` may be
absent. `crypto.getRandomValues` **is** available on insecure origins. Every one of these is
feature-detected with a working fallback (see §6 risks R2, R11). The app must be fully
functional over plain http.

---

## 1. ARCHITECTURE

### 1.1 Module responsibilities

| File | Owner | Responsibility | May import | May touch DOM? |
|---|---|---|---|---|
| `js/factions.js` | Writer A | Static data only: the 11 faction/color entries, paired foreground tokens, glyphs. Pure lookups. | nothing | **No** |
| `js/engine.js` | Writer A | The whole game: state shape, state machine, time arithmetic, stats, undo, reload reconciliation, formatters, shuffle/rotate. **Pure and DOM-free.** Every function that needs the time of day takes an explicit `now` argument. Never calls `Date.now()`, `setTimeout`, `localStorage`, or anything on `window`/`document`. | `./factions.js` | **No** |
| `js/storage.js` | Writer A | `localStorage` read/write, JSON parse/stringify, schema-version gating, quota/private-mode failure handling. The only module that names a storage key. | `./engine.js` | **No** (uses `window.localStorage` only, inside try/catch) |
| `tests/engine.test.js` | Writer A | `node:test` unit tests for `engine.js` + `factions.js`. | `node:test`, `node:assert/strict`, `../js/engine.js`, `../js/factions.js` | n/a |
| `package.json` | Writer A | Exactly `{"name":"root-timer","private":true,"type":"module"}`. Zero dependencies, zero scripts beyond `"test": "node --test tests/"`. Exists **only** so Node treats `js/*.js` as ES modules. Browsers and `http.server` ignore it. | — | n/a |
| `index.html` | Writer B | Static markup for all four screens + overlays, with the exact ids/classes/attributes of §2.9. | — | is the DOM |
| `styles.css` | Writer B | All styling: tokens, dark/light themes, seat-color system, one-handed play layout, safe-area insets, 44px targets, reduced motion, landscape, small/large viewports, expired red surface. | — | is the CSS |
| `manifest.webmanifest`, `icon.svg` | Writer B | Optional-by-spec PWA metadata. Must never be a dependency. | — | n/a |
| `js/ui.js` | Integrator | Pure-ish render layer: given a `Game` + `now`, write it into the existing DOM. Owns no state except DOM-node caches and transient timers (toast, flash, confirm window). | `./engine.js`, `./factions.js` | Yes |
| `js/app.js` | Integrator | Composition root: boot sequence, event listeners, the 200 ms render interval, expiry `setTimeout`, `visibilitychange`/`pagehide`, wake lock, clipboard, effect dispatch, double-tap guard, setup-wizard controller. | all of the above | Yes |
| `js/audio.js` | Integrator | Web Audio oscillator tones + unlock lifecycle + `navigator.vibrate`. | nothing | No (no `<audio>` element) |

### 1.2 Dependency direction (acyclic, one way)

```
                       factions.js  (data, no imports)
                            ▲
                            │
                        engine.js   (pure logic, DOM-free, injected clock)
                        ▲   ▲   ▲
              ┌─────────┘   │   └──────────┐
         storage.js       ui.js        (tests/engine.test.js)
              ▲             ▲
              └──── app.js ─┘────► audio.js
```

`index.html` loads exactly one script tag:
`<script type="module" src="js/app.js"></script>`. Everything else is imported.
No module other than `app.js` and `ui.js` may reference `document` or `window` (storage.js
touches `window.localStorage` only, guarded).

### 1.3 The render loop: `setInterval(200)`, not `requestAnimationFrame`

**Decision: a 200 ms `setInterval`, armed only while `phase === 'TURN_RUNNING'`, plus an
immediate synchronous render on every state change and on `visibilitychange`, plus a
`setTimeout` armed for the exact remaining milliseconds to catch expiry.** This matches R8.3
and is the right call independent of the spec:

1. **rAF stops completely in a background tab or a locked phone.** It does not throttle, it
   halts. A throttled `setInterval` still fires (typically ≥1 s) and therefore still gets a
   chance to run the "did we cross the warning/zero threshold?" check that R8.6/R8.7 require.
   rAF would give us *nothing* until the user looked at the screen.
2. **The display changes once per second.** rAF would repaint 60×/s to move a numeral once a
   second — 60× the wasted work on a phone we are deliberately holding awake with a wake lock
   for an hour. Battery is a real constraint here.
3. **200 ms is the right granularity.** The numeral is rendered with `Math.ceil` to the
   second, so worst-case visual lag on a second boundary is 200 ms — invisible at arm's
   length — while costing 5 wakeups/s instead of 60.
4. **rAF's one advantage is irrelevant.** rAF exists to sync with the compositor for smooth
   animation. Nothing here animates continuously; the pulse/flash are short CSS animations
   that the compositor drives on its own.

The interval is a **renderer only**. Drift, throttling, or total suspension of the interval
cannot corrupt the accounting, because the renderer never accumulates: it recomputes from
timestamps every time.

### 1.4 Timestamp accounting — why time stays honest

The state stores two numbers and derives everything else:

- `seat.bankMs` — the **settled** balance, an integer, never negative.
- `game.runningSince` — epoch ms at which the current running segment started, or `null`.

```
remaining(now) = runningSince === null
               ? seat.bankMs
               : seat.bankMs - (now - runningSince)
```

*Settling* (`bankMs = max(0, bankMs - (now - runningSince)); turnUsedMs += consumed;
runningSince = null`) happens on **every** exit from `TURN_RUNNING` and nowhere else.
Consequences that fall out for free:

- A skipped, delayed, or throttled tick loses nothing — the next evaluation reads the wall
  clock and gets the true value.
- A closed tab, a locked phone, or a reload is just a very long gap between evaluations
  (R10.6): reconciliation subtracts it exactly once.
- Backwards clock jumps are handled by one guard (R8.4): if `now < runningSince`, treat
  elapsed as 0 and re-anchor `runningSince = now`. Time is never refunded.
- No periodic writes to `localStorage` are needed while running (R10.3).

Because `engine.js` takes `now` as a parameter everywhere, all of this is deterministic and
unit-testable with a fake clock — no timers, no `sinon`, no fake-timer library.

---

## 2. THE INTERFACE CONTRACT

> **This section is normative.** Writer A implements exactly these signatures. Writer B
> implements exactly the DOM in §2.9–§2.11. Neither may rename, add, or omit anything here
> without it being an integration bug.

### 2.1 Conventions

- All modules are ES modules with **named exports only** (no default exports).
- All times are integer milliseconds. `now` is always epoch ms (`Date.now()`-compatible).
- All engine functions are **pure**: they never mutate their arguments and always return
  fresh objects. Deep-copy with `structuredClone` (available in all target browsers and Node
  ≥17); if it is missing, fall back to `JSON.parse(JSON.stringify(x))`.
- Money-shape: engine transition functions return a `Result` (§2.5), never a bare `Game`.
- Colors are uppercase `#RRGGBB` strings.

### 2.2 `js/factions.js`

```js
export const INK = '#101014';
export const PAPER = '#FFFFFF';

/** @typedef {{ id:number, name:string, box:string, colorName:string,
 *              colorHex:string, fgHex:string, glyph:string }} Faction */

/** Exactly 11 entries, in this order, ids 1..11. Frozen. */
export const FACTIONS = Object.freeze([ /* … */ ]);

/** The 11 selectable colors, derived from FACTIONS (same order, same hexes). Frozen. */
export const PALETTE = Object.freeze([
  /* { id, colorName, colorHex, fgHex, glyph } — glyph is the faction's glyph, used as the
     fallback glyph when a name-mode seat picks this color and its name yields no initials */
]);

export function getFaction(id);        // Faction | null
export function getPaletteEntry(hex);  // palette entry | null  (case-insensitive)
export function initialsFor(name);     // string, exactly 2 uppercase chars (see rules below)
```

`FACTIONS` data — copy verbatim, including `fgHex`:

| id | name | box | colorName | colorHex | fgHex | glyph |
|---|---|---|---|---|---|---|
| 1 | `Marquise de Cat` | `Base` | `Orange` | `#E07B18` | `#101014` | `MC` |
| 2 | `Eyrie Dynasties` | `Base` | `Blue` | `#3B7DD8` | `#101014` | `ED` |
| 3 | `Woodland Alliance` | `Base` | `Green` | `#2E8B4F` | `#101014` | `WA` |
| 4 | `Vagabond` | `Base` | `Charcoal grey` | `#5A5A63` | `#FFFFFF` | `VB` |
| 5 | `Lizard Cult` | `Riverfolk` | `Yellow` | `#E3C21A` | `#101014` | `LC` |
| 6 | `Riverfolk Company` | `Riverfolk` | `Teal` | `#0E9AAE` | `#101014` | `RC` |
| 7 | `Underground Duchy` | `Underworld` | `Navy` | `#2E2A8C` | `#FFFFFF` | `UD` |
| 8 | `Corvid Conspiracy` | `Underworld` | `Black-purple` | `#7A3FB0` | `#FFFFFF` | `CC` |
| 9 | `Lord of the Hundreds` | `Marauders` | `Dark red` | `#A8232B` | `#FFFFFF` | `LH` |
| 10 | `Keepers in Iron` | `Marauders` | `Silver` | `#C6CBD2` | `#101014` | `KI` |
| 11 | `Vagabond (2)` | `Base` | `Sand` | `#D9B382` | `#101014` | `V2` |

Note id 11's `name` is the literal string `Vagabond (2)` (R3.1 rendering requirement baked
into the data, so no caller has to special-case it).

`initialsFor(name)` rules (deterministic, unit-tested): trim; split on whitespace; if ≥2
words, take the first alphanumeric character of the first two words; if 1 word, take its
first two alphanumeric characters; uppercase; if fewer than 2 characters result, right-pad
with the second character or `'·'`. Always returns exactly 2 characters.

### 2.3 The state objects (complete, every field, every type)

#### `Settings`

```js
/** @typedef {{
 *   schemaVersion: 1,
 *   allotmentMinutes: number,   // 0.1–60, one decimal
 *   bankCapEnabled: boolean,
 *   bankCapMinutes: number,     // 0.1–240, always >= allotmentMinutes
 *   warnSeconds: number,        // 0–600 integer; 0 disables
 *   soundEnabled: boolean,
 *   vibrationEnabled: boolean,
 *   wakeLockEnabled: boolean,
 *   grantStepSeconds: number,   // 15–300 integer
 *   theme: 'system'|'light'|'dark'
 * }} Settings */

export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: 1, allotmentMinutes: 3, bankCapEnabled: false, bankCapMinutes: 10,
  warnSeconds: 30, soundEnabled: true, vibrationEnabled: true, wakeLockEnabled: true,
  grantStepSeconds: 60, theme: 'system'
});
```

#### `Seat`

```js
/** @typedef {{
 *   id: string,               // 's1'…'s6'; stable for the life of the game
 *   seatNumber: number,       // 1-based; the setup-screen seat number (used for "Seat 1" labels)
 *   mode: 'faction'|'name',
 *   factionId: number|null,   // 1..11 when mode==='faction', else null
 *   name: string,             // display name; faction name, or the typed name (1–16 chars, trimmed)
 *   glyph: string,            // exactly 2 chars
 *   colorHex: string,         // '#RRGGBB'
 *   fgHex: string,            // '#101014' | '#FFFFFF'
 *   bankMs: number,           // integer ≥ 0
 *   turns: number,            // integer ≥ 0; incremented when a turn ENDS
 *   totalUsedMs: number,      // integer ≥ 0; running time only, excludes paused time
 *   zeroCount: number,        // integer ≥ 0; ++ on each entry into TURN_EXPIRED
 *   grantedExtraMs: number,   // integer ≥ 0; + Extra time and gap Restore
 *   longestTurnMs: number,    // integer ≥ 0
 *   longestTurnRound: number|null
 * }} Seat */
```

#### `Game`

```js
/** @typedef {'BETWEEN_TURNS'|'TURN_RUNNING'|'TURN_PAUSED'|'TURN_EXPIRED'|'GAME_OVER'} Phase */

/** @typedef {{
 *   schemaVersion: 1,
 *   phase: Phase,
 *   createdAt: number,         // epoch ms, game object creation
 *   gameStartedAt: number,     // epoch ms, same as createdAt for a new game; reset on rematch
 *   endedAt: number|null,      // epoch ms when GAME_OVER was entered
 *   round: number,             // 1-based
 *   currentIndex: number,      // 0-based index into seats[]
 *   runningSince: number|null, // epoch ms or null
 *   turnCarryInMs: number,     // bank at the instant this turn's grant was applied, BEFORE the grant
 *   turnGrantedMs: number,     // allotment actually added by the grant, AFTER cap truncation
 *   turnCapped: boolean,       // true if the cap truncated this turn's grant
 *   turnUsedMs: number,        // settled running ms consumed so far in THIS turn (paused time excluded)
 *   warnFired: boolean,        // per-turn, reset on every startTurn
 *   zeroFired: boolean,        // per-turn, reset on every startTurn
 *   expiredDuringGap: boolean, // set by reconcileOnLoad when the gap caused expiry
 *   pendingGapMs: number,      // >0 ⇒ show the gap banner; 0 ⇒ no banner
 *   settings: Settings,        // the settings IN FORCE for this game (see §9.3)
 *   seats: Seat[],             // length 2–6, in play order; index 0 is the first player
 *   undoSnapshot: Game|null,   // never persisted (R10.2); its own undoSnapshot is always null
 *   undoLabel: string|null     // e.g. "end of Marquise de Cat's turn — Round 3"
 * }} Game */
```

Invariants the engine must maintain (and tests must assert):
- `seats.length >= 2 && seats.length <= 6`; all `id`, all `colorHex`, and all non-null
  `factionId` are unique across seats.
- `bankMs`, `turnUsedMs`, `totalUsedMs`, `grantedExtraMs`, `longestTurnMs` are non-negative
  **integers** (`Number.isInteger`) at all times — no float drift ever enters a stored field.
- `runningSince !== null` **iff** `phase === 'TURN_RUNNING'`.
- `undoSnapshot === null || undoSnapshot.undoSnapshot === null` (no nesting).

#### `SeatSpec` (input to `createGame`)

```js
/** @typedef {{ mode:'faction'|'name', factionId:number|null, name:string,
 *              colorHex:string }} SeatSpec */
```
`createGame` derives `id`, `seatNumber`, `glyph` (faction glyph, or `initialsFor(name)`),
and `fgHex` (from the palette entry for `colorHex`) itself.

### 2.4 `Effect` — the only way the engine talks to the outside world

```js
/** @typedef {
 *   | { type:'alert', kind:'warn'|'zero' }
 *   | { type:'wake',  action:'acquire'|'release' }
 *   | { type:'announce', level:'polite'|'assertive', text:string }
 *   | { type:'toast', text:string, ms:number }
 *   | { type:'persist' }        // caller should write the game to storage
 *   | { type:'clearGame' }      // caller should delete the saved game
 *   | { type:'focusPrimary' }
 * } Effect */
```

Rules: effects are returned in the order the caller must apply them; `persist` is always
last when present. The engine emits `alert` only when the corresponding alert is genuinely
due and un-fired (R8.7) and never in `TURN_PAUSED` / `BETWEEN_TURNS` / `GAME_OVER` (R9.6).
`app.js` maps `alert.kind === 'warn'` to *sound + vibrate + a 600 ms numeral flash* and
`'zero'` to *sound + vibrate* (the red surface is CSS, driven by `data-phase`).

### 2.5 `Result`

```js
/** @typedef {{ game:Game, effects:Effect[], error:string|null, changed:boolean }} Result */
```
- `error === null` on success. On an illegal transition (R6.1) the engine returns
  `{ game: <the unchanged input game>, effects: [], error: 'ILLEGAL_TRANSITION', changed:false }`
  — it **never throws** for a control-flow mistake. It may throw `TypeError` for genuinely
  malformed arguments (a programming error), which tests assert.
- `changed` is `false` when the call was a no-op (e.g. `tick` with nothing due), so
  `app.js` can skip a persist/render.

### 2.6 `js/engine.js` — the complete public API

```js
// ── constants ────────────────────────────────────────────────────────────────
export const SCHEMA_VERSION = 1;
export const DEFAULT_SETTINGS;                 // §2.3
export const PHASES = Object.freeze(['BETWEEN_TURNS','TURN_RUNNING','TURN_PAUSED',
                                     'TURN_EXPIRED','GAME_OVER']);
export const MIN_SEATS = 2, MAX_SEATS = 6;
export const DOUBLE_TAP_GUARD_MS = 400;        // 13.11, consumed by app.js
export const CONFIRM_WINDOW_MS = 3000;         // R6.4
export const TOAST_MS = 4000;                  // R6.9
export const GAP_BANNER_THRESHOLD_MS = 60000;  // R10.7

// ── settings ─────────────────────────────────────────────────────────────────
export function normalizeSettings(raw);        // any → Settings (clamped, defaults filled)
export function allotmentMs(settings);         // Math.round(allotmentMinutes * 60000)
export function bankCapMs(settings);           // Math.round(bankCapMinutes * 60000)
export function warnMs(settings);              // warnSeconds * 1000
export function grantStepMs(settings);         // grantStepSeconds * 1000
export function validateSettings(settings);    // → { ok:boolean, errors:{[field]:string} }
                                               //   'bankCapMinutes' error when cap < allotment (R4.3, AC11)

// ── creation / lifecycle ─────────────────────────────────────────────────────
export function createGame({ seatSpecs, settings, now });   // → Game (phase BETWEEN_TURNS,
                                                            //   round 1, currentIndex 0, banks 0)
export function normalizeGame(raw);            // any → Game | null  (null ⇒ discard, R10.5)
export function rematch(game, now);            // → Result (T13)
export function endGame(game, now);            // → Result (T12)

// ── transitions (all take `now`) ─────────────────────────────────────────────
export function startTurn(game, now);          // T3
export function endTurn(game, now);            // T7 / T8 / T9
export function pause(game, now);              // T4
export function resume(game, now);             // T5
export function grantExtra(game, now);         // T10 — adds grantStepMs, uncapped
export function undo(game, now);               // T11
export function tick(game, now);               // pure evaluation: expiry (T6) + due alerts
export function reconcileOnLoad(game, now);    // T15 / R10.6 / R10.8
export function restoreGap(game, now);         // R10.7 "Restore"
export function dismissGap(game);              // → Result, clears pendingGapMs only
export function updateSettings(game, patch, now); // R5.3 live edit; allotment/cap take effect
                                                  //   at the NEXT startTurn, never mid-turn

// ── selectors (read-only, no Result) ─────────────────────────────────────────
export function currentSeat(game);             // Seat
export function nextSeat(game);                // Seat  (wraps; with N=2 it is the other seat)
export function remainingMs(game, now);        // integer ≥ 0, live bank of the current seat
export function seatBankMs(game, seatId, now); // live for the current seat, settled for others
export function isRunning(game);               // phase === 'TURN_RUNNING'
export function canUndo(game);                 // undoSnapshot !== null
export function msUntilExpiry(game, now);      // integer ≥ 0, or null if not running
export function msUntilWarn(game, now);        // integer ≥ 0, or null if not due/applicable
export function compositionParts(game);        // { allotmentMs, carryInMs, capped:boolean }
export function buildStats(game, now);         // §2.7
export function buildSummaryText(game, now);   // string, plain text block for the clipboard

// ── formatters (pure, exported for ui.js AND for tests) ──────────────────────
export function formatRemaining(ms);           // ceil-to-second: 'M:SS' | 'H:MM:SS'
export function formatElapsed(ms);             // round-to-nearest-second: 'M:SS' | 'H:MM:SS'
export function formatBadge(ms);               // '+M:SS'; '+1h23' at ≥ 3_600_000 (13.6)
export function formatMinutes(ms);             // '3:00' — used by the composition sub-line
export function compositionLine(game);         // exact sub-line string (R4.9), see below

// ── setup helpers (pure; RNG injected) ───────────────────────────────────────
export function shuffle(array, rng);           // Fisher–Yates, unbiased; returns a NEW array
export function rotateToFirst(array, index);   // R5.1: cyclic rotation, no reshuffle
export function validateSeatSpecs(seatSpecs);  // → { ok, errors:string[] } — distinct identity
                                               //   and distinct color, 2–6 seats, name 1–16 chars
```

`rng` is `() => number` in `[0, 1)`. `app.js` supplies a `crypto.getRandomValues`-backed
implementation using **rejection sampling** on a `Uint32Array` (no modulo bias); tests supply
a deterministic sequence.

#### Exact behavior of the transitions

**`startTurn` (T3)** — legal only from `BETWEEN_TURNS`. In order:
1. `snapshot = deepCopy(game)` with `undoSnapshot: null`; set `game.undoSnapshot = snapshot`,
   `game.undoLabel = "start of " + seat.name + "'s turn — Round " + round`.
2. `turnCarryInMs = seat.bankMs`; `granted = allotmentMs(settings)`;
   `seat.bankMs = turnCarryInMs + granted`; if `bankCapEnabled`,
   `capped = seat.bankMs > bankCapMs`, `seat.bankMs = min(seat.bankMs, bankCapMs)`;
   `turnGrantedMs = seat.bankMs - turnCarryInMs`; `turnCapped = capped`.
3. `turnUsedMs = 0`; `warnFired = false`; `zeroFired = false`; `expiredDuringGap = false`;
   `pendingGapMs = 0`.
4. **Warning suppression (13.5):** if `warnSeconds === 0` or `seat.bankMs <= warnMs(settings)`,
   set `warnFired = true` (it can never fire this turn).
5. `runningSince = now`; `phase = 'TURN_RUNNING'`.
6. Effects: `[{wake:'acquire'}, {announce:'polite', text:"Round R, NAME, M minutes S seconds"},
   {focusPrimary}, {persist}]`.
7. Edge case: if `seat.bankMs === 0` after the grant (impossible with the ≥0.1-minute minimum,
   but assert it) fall straight through to `TURN_EXPIRED` via the same code path as `tick`.

**`endTurn` (T7/T8/T9)** — legal from `TURN_RUNNING`, `TURN_PAUSED`, `TURN_EXPIRED`.
1. Snapshot (as above) with `undoLabel = "end of " + seat.name + "'s turn — Round " + round`.
2. Settle if running (§1.4).
3. Commit stats to the current seat: `turns += 1`; `totalUsedMs += turnUsedMs`;
   if `turnUsedMs > longestTurnMs` then `longestTurnMs = turnUsedMs`,
   `longestTurnRound = round` (strictly greater — ties keep the earlier round).
4. `currentIndex = (currentIndex + 1) % N`; if `currentIndex === 0` then `round += 1` (R6.3).
5. Reset per-turn fields: `turnCarryInMs = 0`, `turnGrantedMs = 0`, `turnCapped = false`,
   `turnUsedMs = 0`, `warnFired = false`, `zeroFired = false`, `expiredDuringGap = false`,
   `pendingGapMs = 0`; `phase = 'BETWEEN_TURNS'`.
6. Effects: `[{wake:'release'}, {announce:'polite', text:"Round R, NEXTNAME, up next"},
   {focusPrimary}, {persist}]`.

**`pause` (T4)** — legal only from `TURN_RUNNING`. Settle; `phase='TURN_PAUSED'`. No snapshot.
Effects `[{wake:'release'}, {focusPrimary}, {persist}]`.

**`resume` (T5)** — legal only from `TURN_PAUSED`. `runningSince = now`;
`phase='TURN_RUNNING'`. No snapshot. Effects `[{wake:'acquire'}, {focusPrimary}, {persist}]`.
Re-arming alerts is `app.js`'s job, driven by `msUntilExpiry` / `msUntilWarn`.

**`tick` (T6 + R8.6/R8.7)** — legal from any phase; a no-op (`changed:false`, no effects)
unless `phase === 'TURN_RUNNING'`. When running:
- Apply the R8.4 monotonicity guard first: if `now < runningSince`, return a game with
  `runningSince = now` and `changed:true`, no effects.
- Compute `rem = bankMs - (now - runningSince)`.
- If `rem <= 0`: settle to exactly 0 (`turnUsedMs += bankMs`, `bankMs = 0`),
  `runningSince = null`, `phase = 'TURN_EXPIRED'`, and **if `zeroFired` is false**:
  `zeroFired = true`, `seat.zeroCount += 1`, effects
  `[{alert:'zero'}, {wake:'release'}, {announce:'assertive', text:"Time expired for NAME."},
  {focusPrimary}, {persist}]`. Idempotent: a second `tick` in `TURN_EXPIRED` returns
  `changed:false` and no effects (R8.5).
- Else if `!warnFired && warnSeconds > 0 && rem <= warnMs`: `warnFired = true`, effects
  `[{alert:'warn'}, {announce:'polite', text: formatRemaining(rem) + " remaining for NAME"},
  {persist}]`.
- Else `changed:false`, `effects: []`.

**`grantExtra` (T10)** — legal only from `TURN_EXPIRED`. `step = grantStepMs(settings)`;
`seat.bankMs += step` (**no cap**, R4.6/R6.5); `seat.grantedExtraMs += step`;
`zeroFired = false`; `warnFired` recomputed by the step-4 suppression rule against the new
bank; `expiredDuringGap = false`; `phase = 'TURN_PAUSED'`. **No snapshot** (a grant is not a
turn transition and must not consume the undo slot). Effects
`[{announce:'polite', text:"One minute added for NAME"}, {focusPrimary}, {persist}]`.

**`undo` (T11)** — legal from any of the four playing phases when `undoSnapshot !== null`.
Returns `{ game: {...snapshot, undoSnapshot:null, undoLabel:null}, effects:
[{toast, text:"Undid: " + undoLabel, ms:TOAST_MS},
 {wake: snapshot.phase==='TURN_RUNNING' ? 'acquire' : 'release'}, {focusPrimary}, {persist}] }`.
If the restored phase is `TURN_RUNNING`, **re-anchor** `runningSince = now` and leave
`bankMs` at the snapshot value (the time consumed after the undone transition is discarded,
R6.7). If `undoSnapshot === null`, return `error:'NO_SNAPSHOT'`.

**`reconcileOnLoad` (T15)** — the *only* function that may change a loaded game before render.
- `phase !== 'TURN_RUNNING'` or `runningSince === null` → verbatim, `changed:false`,
  `pendingGapMs = 0` (R10.8).
- Otherwise: `gap = max(0, now - runningSince)` (R8.4 guard applies);
  `consumed = min(gap, bankMs)`; `turnUsedMs += consumed`;
  `newBank = bankMs - gap`.
  - `newBank > 0` → `bankMs = newBank`, `runningSince = now`, phase stays `TURN_RUNNING`.
  - else → `bankMs = 0`, `runningSince = null`, `phase = 'TURN_EXPIRED'`,
    `seat.zeroCount += 1`, `zeroFired = true`, `expiredDuringGap = true`.
  - `pendingGapMs = gap > GAP_BANNER_THRESHOLD_MS ? gap : 0` (R10.7).
- Effects: `[{persist}]`, plus `{announce:'assertive', …}` when it expired during the gap.
  **No `alert` effect** — the zero sound must not fire on load, because audio is not unlocked
  (R10.10) and a beep on page load is hostile. The red surface carries it (13.4).

**`restoreGap` (R10.7)** — legal only when `pendingGapMs > 0`.
`seat.bankMs += pendingGapMs`; `seat.grantedExtraMs += pendingGapMs`; if `expiredDuringGap`
then `seat.zeroCount -= 1` (floor 0) and `expiredDuringGap = false`, `zeroFired = false`;
`phase = 'TURN_PAUSED'`; `runningSince = null`; `pendingGapMs = 0`. `turnUsedMs` is
**not** reduced (see §9.5). Effects `[{toast, text:"Restored M:SS"}, {focusPrimary},
{persist}]`.

**`endGame` (T12)** — legal from the four playing phases. Settle if running and commit the
current turn's stats **exactly as `endTurn` step 3 does** (turns += 1 only if
`turnUsedMs > 0`; see §9.6), then `phase='GAME_OVER'`, `endedAt = now`, `runningSince = null`,
`undoSnapshot = null`, `pendingGapMs = 0`. Effects `[{wake:'release'}, {persist}]`.

**`rematch` (T13)** — legal only from `GAME_OVER`. Same seats (id, seatNumber, mode,
factionId, name, glyph, colorHex, fgHex), all counters zeroed, `bankMs = 0`, `round = 1`,
`currentIndex = 0`, `phase='BETWEEN_TURNS'`, `gameStartedAt = now`, `endedAt = null`,
`undoSnapshot = null` (R6.8). Same `settings`. Effects `[{persist}]`.

**`updateSettings`** — merges `patch` into `game.settings` via `normalizeSettings`. If the
patch would make `bankCapMinutes < allotmentMinutes`, raise `bankCapMinutes` to
`allotmentMinutes` rather than rejecting (live edit must not deadlock). `warnSeconds` changes
apply to the current turn immediately: recompute the suppression rule — if the new threshold
is above the current remaining, set `warnFired = true`; if it is below and was previously
fired, leave `warnFired` alone (never re-fire in one turn). Effects `[{persist}]`.

#### `compositionLine(game)` — exact strings (R4.9, AC8/AC9/AC10)

```
carry === 0 && !capped :  "3:00 allotment"
carry  >  0 && !capped :  "3:00 allotment + 1:50 banked"
capped                 :  "6:00 (capped)"
```
Values via `formatMinutes`. The allotment shown is `turnGrantedMs` when not capped (which
equals the configured allotment), and the post-cap bank when capped.

#### Formatter rules (exhaustive)

- `formatRemaining(ms)`: `s = Math.ceil(Math.max(0, ms) / 1000)`. `s < 3600` → `M:SS`
  (no leading zero on minutes). `s >= 3600` → `H:MM:SS`.
- `formatElapsed(ms)`: identical but `Math.round`.
- `formatMinutes(ms)`: identical but `Math.round`; always `M:SS`/`H:MM:SS`.
- `formatBadge(ms)`: `s = Math.ceil(max(0,ms)/1000)`; `s < 3600` → `'+' + M:SS`; else
  `'+' + H + 'h' + zeroPad2(floor((s % 3600)/60))` → `+1h23`.
- Negative or non-finite input clamps to `0` and returns `0:00` / `+0:00` — never `NaN`.

### 2.7 `buildStats(game, now)` return shape

```js
{
  rounds: number,               // completed-or-in-progress round count = game.round
  wallClockMs: number,          // (endedAt ?? now) - gameStartedAt
  totalTrackedMs: number,       // Σ seat.totalUsedMs + (live turnUsedMs when running)
  rows: [{
    seatId: string, seatNumber: number, name: string, glyph: string,
    colorHex: string, fgHex: string,
    turns: number,
    totalUsedMs: number,
    avgPerTurnMs: number|null,  // null when turns === 0 ⇒ ui renders "—"
    zeroCount: number,
    grantedExtraMs: number,
    bankLeftMs: number          // live for the current seat when running
  }],                           // ordered by play order (seats[] order)
  longest: { ms:number, seatName:string, round:number|null } | null
}
```
`buildSummaryText` renders the same data as a fixed plain-text block:

```
Root Turn Timer — 3 rounds, 24:31 total
Marquise de Cat   3 turns  8:12 used  2:44 avg  0 zeros  0:00 extra  1:03 left
…
Longest turn: 4:20 — Eyrie Dynasties (round 2)
```

### 2.8 `js/storage.js` — the complete public API

```js
export const KEY_SETTINGS = 'rootTimer.settings.v1';
export const KEY_GAME = 'rootTimer.game.v1';

export function isAvailable();                 // boolean, memoized probe (write+read+remove)
export function loadSettings();                // → { settings:Settings, ok:boolean }
export function saveSettings(settings);        // → boolean (false ⇒ write failed)
export function loadGame();                    // → { game:Game|null, status:LoadStatus }
export function saveGame(game);                // → boolean
export function clearGame();                   // → boolean

/** @typedef {'ok'|'empty'|'corrupt'|'version'|'unavailable'} LoadStatus */
```

- `saveGame` **must strip** `undoSnapshot` and `undoLabel` before stringifying (R10.2).
- Every access is wrapped in `try/catch`; a throw returns `false` / `status:'unavailable'`
  and **never** propagates (R10.4, AC28).
- `loadGame` returns `status:'corrupt'` for unparseable JSON and `status:'version'` when
  `schemaVersion` is missing or `> SCHEMA_VERSION`; both return `game:null` (R10.5, AC29).
  Validation/coercion is delegated to `engine.normalizeGame`, which returns `null` for a
  structurally invalid game (bad phase, <2 or >6 seats, non-numeric banks, `currentIndex`
  out of range).
- `loadSettings` never fails hard: a corrupt settings blob yields `DEFAULT_SETTINGS` with
  `ok:false`.

### 2.9 The DOM contract — every id Writer B must provide

Writer B produces **static markup for every screen and overlay simultaneously**, with all
non-active screens carrying the `hidden` attribute. Root element ids:

**Global**
| id / selector | Element | Notes |
|---|---|---|
| `#app` | `<div>` wrapping everything | carries `data-phase="IDLE\|SETUP\|BETWEEN_TURNS\|TURN_RUNNING\|TURN_PAUSED\|TURN_EXPIRED\|GAME_OVER"` and `data-screen="idle\|setup\|play\|stats"` |
| `#screen-idle`, `#screen-setup`, `#screen-play`, `#screen-stats` | `<section>` | exactly one visible; others have `hidden` |
| `#live-polite` | `<div role="status" aria-live="polite" aria-atomic="true">` | visually hidden |
| `#live-assertive` | `<div role="alert" aria-live="assertive" aria-atomic="true">` | visually hidden |
| `#toast` | `<div role="status">` with `data-open="true\|false"` | contains `#toast-text` |
| `#storage-banner` | `<div>` `hidden` by default | contains `#storage-banner-text`, `#btn-storage-dismiss` |
| `#confirm-sheet` | `<div role="dialog" aria-modal="true">` `data-open` | `#confirm-title`, `#confirm-text`, `#btn-confirm-yes`, `#btn-confirm-no` |
| `#scrim` | `<div>` `data-open` | shared backdrop for all sheets |

**IDLE**
`#btn-new-game`, `#idle-notice` (`hidden`), `#idle-notice-text`.

**SETUP**
`#setup-stepper` containing four `.step-dot[data-step="1"…"4"]`;
`#setup-step-1`, `#setup-step-2`, `#setup-step-3`, `#setup-step-4` (`<section>`, non-active
ones `hidden`); `#btn-setup-back`, `#btn-setup-next`, `#btn-start-game`.

*Step 1* — `#seat-count-value`, `#btn-seat-count-dec`, `#btn-seat-count-inc`, `#seat-rows`
(empty container), `#tpl-seat-row` (`<template>` holding one `.seat-row` with
`data-seat-index`, and inside it `.seat-row__num`, `.seat-row__mode` containing two
`.seg-btn[data-mode="faction"]` / `[data-mode="name"]` with `aria-pressed`,
`.seat-row__identity-btn`, `.seat-row__swatch`, `.seat-row__glyph`, `.seat-row__name`),
`#step-1-validation`.

*Faction picker overlay* — `#faction-picker` (`data-open`, `role="dialog"`,
`aria-modal="true"`), `#faction-picker-title`, `#faction-grid` (empty container),
`#tpl-faction-tile` (`<template>` holding `.faction-tile` with `data-faction-id`,
`data-taken="true|false"`, `aria-disabled`, and inside it `.faction-tile__glyph`,
`.faction-tile__name`, `.faction-tile__taken`), `#btn-faction-picker-close`.

*Name editor overlay* — `#name-editor` (`data-open`, dialog), `#name-input`
(`maxlength="16"`), `#name-error`, `#color-grid` (empty container), `#tpl-color-swatch`
(`<template>` holding `.color-swatch` with `data-color-hex`, `data-taken`, `aria-pressed`),
`#btn-name-save`, `#btn-name-cancel`.

*Step 2* — `#order-list` (container), `#tpl-order-row` (`.order-row[data-seat-id]` with
`.order-row__handle`, `.order-row__pos`, `.order-row__glyph`, `.order-row__name`,
`.btn-order-up`, `.btn-order-down`), `#btn-shuffle-order`, `#toggle-pick-mode`
(checkbox/switch), `#pick-panel` (`hidden` unless pick mode), `#pick-ladder` (container of
`.ladder-slot[data-position]`), `#pick-pool` (container of `.pick-chip[data-seat-id]`),
`#btn-clear-ladder`, `#step-2-validation`.

*Step 3* — `#first-player-list` (container), `#tpl-first-player-row`
(`.first-player-row[data-seat-id]` with `aria-pressed`, `.first-player-row__glyph`,
`.first-player-row__name`), `#btn-random-first`, `#step-3-validation`.

*Step 4* — `#allotment-input` (`type="number"`, `inputmode="decimal"`, `step="0.5"`),
`#btn-allotment-dec`, `#btn-allotment-inc`, `#allotment-chips` (contains
`.chip[data-minutes="1|2|3|5|10"]` with `aria-pressed`), `#allotment-error`,
`#toggle-bank-cap`, `#bank-cap-row` (`hidden` when off), `#bank-cap-input`, `#bank-cap-error`,
`#warn-chips` (`.chip[data-seconds="0|15|30|60"]`), `#toggle-sound`, `#btn-enable-sound`,
`#sound-status`, `#vibration-row`, `#toggle-vibration`, `#vibration-unavailable` (`hidden`),
`#toggle-wakelock`, `#wakelock-note` (`hidden`).

**PLAY**
| id | Element | JS writes |
|---|---|---|
| `#play-topbar` | `<header>` | — |
| `#round-pill` | `<span>` | textContent `ROUND 3` |
| `#turn-strip` | `<div>` container | children rebuilt from `#tpl-seat-chip` |
| `#tpl-seat-chip` | `<template>` → `.seat-chip[data-seat-id][data-current][data-played]` containing `.seat-chip__glyph`, `.seat-chip__badge` | inline `--seat-color`/`--seat-fg` |
| `#btn-undo` | `<button>` | `disabled` + `aria-disabled` |
| `#btn-menu` | `<button>` | — |
| `#gap-banner` | `<div>` `hidden` | `#gap-banner-text`, `#btn-gap-restore`, `#btn-gap-dismiss` |
| `#seat-band` | `<div>` | inline `--seat-color`/`--seat-fg` |
| `#seat-band-name` | `<span>` | current seat name |
| `#timer` | `<div role="timer" aria-live="off">` with `data-len`, `data-flash` | — |
| `#timer-value` | `<span>` | the numeral string |
| `#composition-line` | `<p>` | R4.9 string |
| `#next-up-line` | `<p>` | `Next: Eyrie Dynasties` |
| `#secondary-row` | `<div>` | — |
| `#btn-pause` | `<button>` | label/`aria-label`, `hidden` when not applicable |
| `#btn-extra` | `<button>` with `data-armed="true\|false"` | `hidden` outside `TURN_EXPIRED` |
| `#btn-primary` | `<button>` | label, `aria-label`, `data-action="start\|end\|resume"` |

*Menu sheet* — `#menu-sheet` (`data-open`, dialog), `#btn-menu-close`, `#menu-paused-note`,
`#btn-menu-pause`, `#btn-menu-stats`, `#btn-menu-settings`, `#btn-menu-end-game`,
`#btn-menu-abandon`.

*Live settings sheet* — `#settings-sheet` (`data-open`, dialog), `#btn-settings-close`,
`#live-allotment-input`, `#live-cap-toggle`, `#live-cap-row`, `#live-cap-input`,
`#live-cap-error`, `#live-warn-chips` (`.chip[data-seconds]`), `#live-toggle-sound`,
`#btn-live-enable-sound`, `#live-sound-status`, `#live-vibration-row`,
`#live-toggle-vibration`, `#live-toggle-wakelock`, `#live-wakelock-note`,
`#live-settings-note` (static text: "Allotment and cap changes apply at the next turn.").

**STATS**
`#screen-stats[data-mode="peek|final"]`, `#stats-title`, `#stats-rounds`, `#stats-duration`,
`#stats-tracked`, `#stats-table` (`<table>`) with `#stats-tbody`, `#tpl-stats-row`
(`<template>` → `.stats-row[data-seat-id]` with cells `.stats-row__seat` — containing
`.stats-row__swatch`, `.stats-row__glyph`, `.stats-row__name` — plus `.stats-row__turns`,
`.stats-row__total`, `.stats-row__avg`, `.stats-row__zeros`, `.stats-row__extra`,
`.stats-row__bank`), `#stats-longest`, `#btn-copy-summary`, `#btn-rematch`,
`#btn-new-game-stats`, `#btn-back-to-game` (`hidden` unless `data-mode="peek"`),
`#copy-fallback` (a visually-hidden `<textarea readonly>` for the `execCommand` path).

### 2.10 State-attribute protocol (the one rule that prevents CSS/JS collisions)

**JS mutates only:** `textContent`, the `hidden` property, `disabled`, `aria-*`, `data-*`,
and the two inline custom properties `--seat-color` / `--seat-fg`. **JS never adds or
removes a class.** Classes are 100 % Writer B's. Every visual state is therefore expressed
as an attribute selector that Writer B must style:

| Attribute | Values | Where | Drives |
|---|---|---|---|
| `data-screen` | `idle` `setup` `play` `stats` | `#app` | which section is shown (belt-and-braces with `hidden`) |
| `data-phase` | the 5 phases + `IDLE` + `SETUP` | `#app` | **the red expired surface** (`#app[data-phase="TURN_EXPIRED"]`), pause/extra visibility |
| `data-open` | `true` `false` | sheets, overlays, `#toast`, `#scrim` | open/closed |
| `data-current` | `true` `false` | `.seat-chip` | enlarged + outlined |
| `data-played` | `true` `false` | `.seat-chip` | 60 % opacity, still ≥3:1 |
| `data-taken` | `true` `false` | `.faction-tile`, `.color-swatch` | disabled appearance |
| `data-mode` | `faction` `name` | `.seat-row` | which identity control shows |
| `data-armed` | `true` `false` | `#btn-extra` | "Confirm +1:00" styling |
| `data-len` | `4`…`8` | `#timer` | shrink the numeral for `1:23:45` (13.6) |
| `data-flash` | `true` absent | `#timer` | the 600 ms warning flash (R9.3) |
| `data-action` | `start` `end` `resume` | `#btn-primary` | label color/emphasis |
| `data-mode` | `peek` `final` | `#screen-stats` | shows/hides Back-to-game |
| `data-theme` | `light` `dark` absent | `<html>` | manual theme override (absent ⇒ follow `prefers-color-scheme`) |

Writer B must style **every listed value**, including the ones the current markup does not
show by default.

### 2.11 CSS custom properties Writer B must define

On `:root` (light), redefined under `@media (prefers-color-scheme: dark)` guarded as
`:root:not([data-theme="light"])`, and again under `:root[data-theme="dark"]`:

```
--bg              page background
--surface         cards, sheets, top bar
--surface-2       nested surfaces (chips, inputs)
--text            primary text            (≥4.5:1 on --bg)
--text-dim        secondary text          (≥4.5:1 on --bg)
--edge            neutral border token    (≥3:1 vs every swatch AND vs --bg)  ← R3.6
--accent          primary button fill
--accent-fg       text on --accent
--danger          destructive control
--expired-bg      #C62026 light / #8E1114 dark                                ← R7.1
--expired-fg      text on --expired-bg (≥4.5:1)
--focus           focus-ring color (≥3:1 on every background it appears over) ← R11.13
--radius          8px
--tap             44px  (minimum target)                                      ← R11.9
--gap             8px   (minimum gap between targets)
--safe-bottom     env(safe-area-inset-bottom, 0px)
--seat-color      per-seat fill   — default #5A5A63; overwritten inline by JS ← R3.5
--seat-fg         per-seat text   — default #FFFFFF; overwritten inline by JS
```

Any element painted in a seat color **must** use `background: var(--seat-color)`,
`color: var(--seat-fg)`, and `border: 2px solid var(--edge)`. Foreground is never inherited
(R3.5); a swatch never lacks a border (R3.6).

### 2.12 `js/audio.js` — the integrator's contract (fixed now so nothing shifts later)

```js
export function isSupported();                 // boolean — AudioContext constructor exists
export async function unlock();                // create ctx (lazily), resume(), play a ~30ms
                                               // near-silent buffer. → boolean
export function isUnlocked();                  // boolean
export async function resumeIfNeeded();        // call on visibilitychange → visible (R9.2)
export function playWarn();                    // 2 × 120ms @ 880Hz, 100ms apart
export function playZero();                    // 3 × 200ms, 440→385→330Hz, 120ms apart
export function canVibrate();                  // typeof navigator.vibrate === 'function'
export function vibrateWarn();                 // navigator.vibrate([120])
export function vibrateZero();                 // navigator.vibrate([200,100,200,100,400])
```
Peak gain ≤ 0.3, 5 ms attack/release ramp. Every function is a silent no-op (never a throw)
when audio is unavailable or locked (R9.3, AC32).

---

## 3. WORK PACKAGE A — engine, factions, storage, tests

**Writer A owns and may create/modify only:**
`js/factions.js`, `js/engine.js`, `js/storage.js`, `tests/engine.test.js`,
`package.json`.
Writer A must **not** create or touch `index.html`, `styles.css`, `js/ui.js`, `js/app.js`,
`js/audio.js`, `manifest.webmanifest`, or any icon.

### A1 — `js/factions.js`
The frozen `FACTIONS` table of §2.2 verbatim (AC4: exactly 11 entries, each with name, hex,
glyph; id 11 named `Vagabond (2)`), `PALETTE`, `getFaction`, `getPaletteEntry`,
`initialsFor`. No logic beyond lookups. → **AC4, AC5 (data half), R3.1, R3.5.**

### A2 — `js/engine.js`
Every export in §2.6 with the exact semantics of §2.6. Keyed to acceptance criteria:

| Area | AC / requirement |
|---|---|
| `createGame`, banks start at 0 | AC2 (validation), R4.2 |
| `validateSeatSpecs` distinct identity + color | AC2, AC3, R3.2/R3.3 |
| `shuffle` (unbiased Fisher–Yates, injected RNG) | AC6, §5.2 step 2 |
| `rotateToFirst` | **AC7** (A,B,C,D + first=C ⇒ C,D,A,B) |
| `startTurn` grant + cap + composition | **AC8, AC9, AC10**, R4.3, R4.6 |
| `validateSettings` cap ≥ allotment | **AC11** |
| `endTurn` rollover + stats + round wrap | **AC12, AC23**, R4.5, R6.3 |
| `pause`/`resume` no time loss | **AC13, AC14** |
| `tick` warn threshold, once | **AC15**, R8.6, R8.7 |
| `tick` zero, idempotent, exact 0 | **AC16**, R8.5, T6 |
| illegal transitions rejected from `TURN_EXPIRED` | **AC17**, R6.1, R6.2 |
| `grantExtra` uncapped, → `TURN_PAUSED` | **AC18, AC19**, R6.5 |
| `undo` full-state restore incl. round wrap | **AC20, AC21, AC22**, R6.6–R6.8, 13.3 |
| `reconcileOnLoad` | **AC24, AC26, AC27**, R10.6, R10.8 |
| `restoreGap` | **AC25**, R10.7 |
| `normalizeGame` rejects corrupt/future | **AC29**, R10.5 |
| `buildStats` / `buildSummaryText` | **AC38**, R5.5 |
| `rematch` | **AC39**, T13 |
| formatters incl. `H:MM:SS` + `+1h23` | R4.11, 13.6 |
| monotonicity guard | 13.12, R8.4 |

### A3 — `js/storage.js`
§2.8 exactly. Strips the undo snapshot (R10.2). Never throws (R10.4 → **AC28**). Version and
corruption gating (R10.5 → **AC29**).

### A4 — `package.json`
```json
{ "name": "root-timer", "private": true, "type": "module",
  "scripts": { "test": "node --test tests/" } }
```
No `dependencies`, no `devDependencies`. Writer A must never run `npm install`.

### A5 — `tests/engine.test.js`
`node:test` + `node:assert/strict`. Runs as `node --test tests/` from `/home/claude/root-timer`.
Every test drives a **fake clock** (a plain incrementing `let t = 1_700_000_000_000`), never a
real timer. Test names are fixed in §7.1. Writer A must also add a tiny in-file
`localStorage` stub only if a storage test needs it — do **not** add any dependency.

**Writer A's definition of done:** `node --test tests/` passes with zero failures, and
`node --input-type=module -e "import('./js/engine.js')"` shows no import of anything DOM.

---

## 4. WORK PACKAGE B — markup and styling

**Writer B owns and may create/modify only:**
`index.html`, `styles.css`, `manifest.webmanifest`, `icon.svg`.
Writer B must **not** create or touch anything under `js/` or `tests/`, and must not write
game logic. Writer B may include **at most one** `<script type="module">` block of ≤15 lines
whose sole purpose is to let the page be eyeballed — it may only toggle `hidden` /
`data-screen` / `data-phase` from a `?screen=` query parameter. It must be clearly commented
`<!-- PREVIEW STUB — integrator deletes this -->` and contain no timing, no state, no
storage. Preferred: no stub at all, using `?` nothing and simply shipping IDLE visible.

### B1 — `index.html`
- `<!doctype html>`, `<html lang="en">`, `<meta charset="utf-8">`,
  `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`
  (`viewport-fit=cover` is required for `env(safe-area-inset-*)` to be non-zero),
  `<meta name="color-scheme" content="light dark">`,
  `<link rel="stylesheet" href="styles.css">`,
  `<link rel="manifest" href="manifest.webmanifest">`,
  `<script type="module" src="js/app.js"></script>` (module scripts are deferred by default —
  do not add `defer`, and do **not** inline it).
- **Static markup for all four screens plus every overlay**, exactly the ids/classes/
  templates of §2.9. Non-active screens and all overlays carry `hidden` / `data-open="false"`.
- Every `<button>` has `type="button"`. Every icon-only control has an `aria-label`.
  Every `<template>` listed in §2.9 exists with the exact inner structure.
- `#btn-primary` starts with `data-action="start"` and a plausible label; the integrator
  overwrites it.
- Containers that JS fills (`#seat-rows`, `#faction-grid`, `#color-grid`, `#order-list`,
  `#pick-ladder`, `#pick-pool`, `#first-player-list`, `#turn-strip`, `#stats-tbody`) ship
  **empty** — no hand-written sample children, because JS clears them. Sample children may
  be placed *inside the `<template>`* instead.
- No inline styles except the two seat custom properties on `#seat-band` and `.seat-chip`
  (which the integrator overwrites) — set a sane default there so the static page looks right.

### B2 — `styles.css`
- All tokens of §2.11, in all three theme blocks (R11.14; `prefers-color-scheme`, plus
  `[data-theme]` overrides so a persisted toggle can win in both directions).
- `[hidden] { display: none !important; }` — **required**, since several `hidden` elements
  are also `display:flex` in their normal state.
- `html, body { margin:0; height:100%; overscroll-behavior:none; }` and
  `body { -webkit-text-size-adjust:100%; }` (R11.4).
- `#screen-play { height:100vh; height:100dvh; }` in that order (R11.5), plus
  `padding-bottom: max(12px, env(safe-area-inset-bottom))` on the primary-button region and
  `padding-top: env(safe-area-inset-top)` on the top bar.
- Play layout: CSS flex column; the numeral region is the flexible one
  (`flex:1 1 auto; min-height:0`) so the button never gets squeezed off-screen.
  `#btn-primary { min-height: max(30vh, 200px); width: calc(100% - 32px); }`
  (§5.3.7 → **AC33**); `#secondary-row` sits directly above with `margin-bottom: 24px`
  (R5.2 fumble gap) and `#btn-pause { min-height: 64px; }`.
- `#timer-value { font-size: clamp(72px, 26vw, 220px); font-weight:700;
  font-variant-numeric: tabular-nums; line-height:1; }` plus
  `#timer[data-len="7"] #timer-value, #timer[data-len="8"] #timer-value { font-size: clamp(48px, 16vw, 150px); }`
  so `1:23:45` never wraps or clips at 320px (13.6).
- `@media (max-height: 599px)`: collapse `#composition-line` + `#next-up-line` onto one row
  and set `#btn-primary { min-height: max(26vh, 160px); }` (R11.6).
- `@media (orientation: landscape) and (max-height: 500px)`: two columns — seat band +
  numeral left, `#btn-primary` filling the full height of the right column (R11.7).
- `@media (min-width: 900px)`: `#app > section { max-width:720px; margin-inline:auto; }`;
  numeral caps at 220px; the primary button does not exceed the column (R11.8, 13.9).
- Turn strip: horizontal scroll inside the top bar
  (`overflow-x:auto; -webkit-overflow-scrolling:touch; scrollbar-width:none`), chips never
  below 44px (13.8). `.seat-chip[data-current="true"]` enlarged + 3px outline;
  `[data-played="true"]` at `opacity:.6` with a border that still clears 3:1.
- Seat colors: `background:var(--seat-color); color:var(--seat-fg); border:2px solid var(--edge)`
  on `.seat-chip`, `#seat-band`, `.color-swatch`, `.faction-tile`, `.seat-row__swatch`,
  `.stats-row__swatch` (R3.5, R3.6 → **AC5**). `#seat-band-name { font-size: clamp(28px, 7vw, 40px); }`.
- Expired surface: `#app[data-phase="TURN_EXPIRED"] { background: var(--expired-bg);
  color: var(--expired-fg); }` cascading over the whole viewport, with `#btn-primary` in a
  high-contrast neutral (R7.1 → **AC16**).
- Warning flash: `#timer[data-flash] #timer-value { animation: flash 600ms 1; }`.
- Targets: every `button`, `input`, `[role="button"]`, `.chip`, `.seg-btn`, `.color-swatch`
  gets `min-height:var(--tap); min-width:var(--tap)` and adjacent targets ≥ `var(--gap)`
  apart (R11.9 → **AC34**). `touch-action: manipulation` on all interactive elements and
  `user-select:none` on the big buttons (kills the 300 ms tap delay and double-tap zoom).
- Focus: `:focus-visible { outline:3px solid var(--focus); outline-offset:2px; }`, never
  `outline:none` without a replacement (R11.13).
- `@media (prefers-reduced-motion: reduce) { *,*::before,*::after {
  animation-duration:1ms !important; animation-iteration-count:1 !important;
  transition-duration:1ms !important; scroll-behavior:auto !important; } }` — and the red
  expired surface must remain (it is a static background, not an animation) (R11.11 → **AC35**).
- Sheets/toast: transform-based, `data-open="false"` ⇒ hidden/off-screen; under reduced
  motion they simply appear.
- No `@import`, no `url()` pointing anywhere off-origin, no web fonts. System font stack
  only (**AC40**).

### B3 — `manifest.webmanifest` + `icon.svg`
Minimal: `name`, `short_name`, `start_url:"."`, `display:"standalone"`,
`background_color`, `theme_color`, one `icons` entry pointing at `icon.svg` with
`"sizes":"any"`, `"type":"image/svg+xml"`, `"purpose":"any maskable"`. `icon.svg` is a
hand-written SVG (no raster, no external refs). **The app must work identically if the
manifest 404s or is served with the wrong MIME type** — `python3 -m http.server` does not
know `.webmanifest` and may serve `application/octet-stream`. Nothing may depend on it
(§2.2 non-goal 7).

**Writer B's definition of done:** `python3 -m http.server`, open the page, and every screen
can be inspected by flipping `hidden` in devtools; zero console errors; zero network requests
beyond `index.html`, `styles.css`, `icon.svg`, `manifest.webmanifest`, and the JS modules;
`document.querySelectorAll('[id]')` covers every id in §2.9.

---

## 5. INTEGRATION STEP

The integrator owns `js/ui.js`, `js/app.js`, `js/audio.js` and touches nothing else. Order of
operations:

1. **Contract audit (before writing any code).** Run a checker over `index.html`: for every
   id and `<template>` in §2.9, assert presence. For every export in §2.6/§2.8, assert it is
   defined. Fix by *adding* the missing piece to the owner's file only; if A's semantics and
   B's markup genuinely conflict, this plan is the tiebreaker. Do this first, because it is
   the cheapest possible time to find a naming drift.
2. **`js/audio.js`** — implement §2.12 standalone. Verify a test tone by hand.
3. **`js/ui.js`** — one entry point plus focused helpers:
   ```js
   export function initUi();                       // caches nodes, clones templates
   export function renderAll(game, now, viewState);// full paint, idempotent
   export function renderTick(game, now);          // cheap path: numeral, badges, aria only
   export function showToast(text, ms);
   export function announce(level, text);
   export function setScreen(name); export function openSheet(id); export function closeSheets();
   ```
   `viewState` is the integrator's small non-persisted UI struct:
   `{ screen, statsMode:'peek'|'final', extraArmed:boolean, storageWarned:boolean,
      setup:{ step, seatSpecs, order, firstIndex, draftSettings } }`.
   `renderTick` must be allocation-light: it runs 5×/s.
4. **`js/app.js`** — in this order:
   a. boot: `loadSettings` → `loadGame` → `normalizeGame` → `reconcileOnLoad(game, Date.now())`
      → choose the screen from the restored phase, no prompt (R10.9); surface
      `status:'corrupt'|'version'` as the IDLE notice (AC29) and `'unavailable'` as the
      storage banner (AC28);
   b. a single `dispatch(fn, ...args)` helper that calls the engine, applies `effects` in
      order, persists, and re-renders — every user action goes through it, so there is exactly
      one place where effects are honored;
   c. the **400 ms double-tap guard** (13.11): a `Map<controlId, lastTs>` checked inside
      `dispatch`, and pointer handlers bound to `click` only (never both `touchend` and
      `click`);
   d. the render loop: `setInterval(200)` started on entering `TURN_RUNNING` and cleared on
      leaving it, plus `setTimeout(msUntilExpiry)` and `setTimeout(msUntilWarn)` re-armed on
      every transition and on `visibilitychange` → visible;
   e. `visibilitychange`: on hidden → `saveGame`; on visible → `audio.resumeIfNeeded()`,
      re-request wake lock if `TURN_RUNNING`, `dispatch(tick)` immediately, re-arm timeouts
      (R8.6, R11.2, 13.4). `pagehide` → `saveGame` (R10.3);
   f. wake lock: request/release inside try/catch driven purely by `{type:'wake'}` effects;
      on rejection set `#wakelock-note`/`#live-wakelock-note` visible with the R11.3 text;
   g. clipboard: `navigator.clipboard.writeText` when available **and** the page is a secure
      context, else select `#copy-fallback` and `document.execCommand('copy')`; toast on both
      outcomes (R11.15);
   h. the setup wizard controller (validation gating `#btn-setup-next`, faction/name pickers,
      order editing incl. the ↑/↓ buttons and the pick-ladder, `shuffle`/`rotateToFirst` with
      the crypto RNG, step 4 with the audio-unlock button);
   i. `#btn-extra` two-tap arm/confirm with a 3 s timeout (R6.4) — the arming lives in
      `viewState`, never in the game;
   j. delete Writer B's preview stub from `index.html` (the one permitted cross-file edit).
5. **Smoke pass on desktop**, then the LAN phone pass in §7.2.

---

## 6. RISK REGISTER

| # | Risk | Owner | Mitigation (mandatory) |
|---|---|---|---|
| R1 | **iOS audio never unlocks.** `AudioContext` starts suspended; iOS re-suspends it on background, and the hardware mute switch silences Web Audio invisibly. | Integrator (audio.js/app.js) | Create the context lazily inside the `#btn-enable-sound` gesture and again on the first `#btn-primary` tap; `resume()` + ~30 ms silent buffer; `resume()` again on every `visibilitychange`→visible; expose `isUnlocked()` in `#sound-status`. **Never** let a failed alert affect state — every play call is a try/catch no-op. Writer B: the red surface + numeral flash must be legible with the sound off (R9.3, AC32). |
| R2 | **Wake lock absent** — not just unsupported browsers: on plain `http:` LAN the whole `navigator.wakeLock` object is undefined (insecure context). | Integrator + Writer B | `if (!('wakeLock' in navigator)) …` then try/catch around `request()`, and a second try/catch on release. On failure show `#wakelock-note` ("Not available on this device — keep your screen timeout long"). Never a thrown error, never a console error (AC30). Timestamp accounting means a sleeping screen loses nothing. |
| R3 | **`100vh` on mobile Safari** includes the collapsing toolbar, so the primary button ends up under the chrome and the page scrolls. | Writer B | `height:100vh; height:100dvh;` in that order; `viewport-fit=cover` + `env(safe-area-inset-bottom)`; the play screen is `overflow:hidden` with a flex column whose *middle* element shrinks (`min-height:0`), never the button. Verify at 375×667 **and** 320×568 (AC33, R11.6). |
| R4 | **Background-tab throttling** stretches `setInterval` to ≥1 s (or stops it), and `setTimeout` fires late. | Integrator + Writer A | Accounting is timestamp-only (§1.4), so lateness costs nothing. `tick` also does threshold detection, so a warning/zero crossed while hidden fires once on the next visible render (R8.7). `visibilitychange`→visible does an immediate `dispatch(tick)` before anything else. `zeroFired`/`warnFired` make it idempotent (AC16). |
| R5 | **localStorage throws** (Safari private mode, quota, disabled site data) — a bare `localStorage.setItem` throw on boot kills the app. | Writer A | Every access in try/catch; a memoized `isAvailable()` probe; all-in-memory fallback; one dismissible `#storage-banner` (R10.4, AC28). `loadGame` returns a status enum instead of throwing; `normalizeGame` returns `null` for anything structurally wrong (AC29). |
| R6 | **Drift** from accumulating per-tick deltas — the classic timer bug. | Writer A | The engine has **no** accumulation path: `bankMs` changes only at settle points, always as `bank - (now - runningSince)`. Tests assert that 1000 ticks of 1 ms produce exactly the same bank as one tick of 1000 ms. Plus the R8.4 backwards-clock guard. |
| R7 | **Rapid double-tap on the giant button** skips a seat, or the tap fires twice (`touchend` + `click`). | Integrator | 400 ms per-control guard inside `dispatch` (13.11); bind `click` only; `touch-action: manipulation` (Writer B) to remove the 300 ms double-tap-zoom delay; engine returns `ILLEGAL_TRANSITION` rather than corrupting state if one slips through. |
| R8 | **Undo × persistence.** A persisted snapshot would let a reloaded page rewind past what the table has done; an unpersisted one must still leave the button correctly disabled. | Writer A | `saveGame` strips `undoSnapshot`/`undoLabel` (R10.2); `normalizeGame` always sets them to `null`; `canUndo()` is the single source for `#btn-undo.disabled` + `aria-disabled` (AC21, AC22). The snapshot is a whole-`Game` deep copy so a round-boundary undo restores `round` and `currentIndex` together (13.3, AC20). |
| R9 | **Faction color contrast** — Duchy navy vanishing on dark, Cult/Keepers/Vagabond II vanishing on light, and 11 categorical hues that cannot all be CVD-safe. | Writer A (data) + Writer B (CSS) | Paired `fgHex` shipped with the data and applied via `--seat-fg`, never inherited (R3.5). Every swatch/chip/band carries `border:2px solid var(--edge)` (R3.6). **Every seat rendering shows a name or the 2-letter glyph — no bare color dots anywhere** (R3.7); the turn strip uses glyphs (AC5). |
| R10 | **Tap latency / 300 ms delay** on a big button makes the timer feel wrong at the table. | Writer B + Integrator | `width=device-width` (kills the delay in modern engines) plus `touch-action: manipulation` on every control; no `:hover`-only affordances; `user-select:none` on the primary button so a long press does not select text; visible `:active` state so the tap is acknowledged before the re-render. |
| R11 | **`navigator.clipboard` undefined on insecure LAN origin**, so Copy summary throws. | Integrator | Feature-detect `navigator.clipboard?.writeText` **and** `window.isSecureContext`; otherwise the `#copy-fallback` textarea + `execCommand('copy')` path; toast on success *and* failure (R11.15). |
| R12 | **Static-server MIME traps.** `python3 -m http.server` serves unknown extensions as `application/octet-stream`, and modules are subject to strict MIME checking. | Both | All modules are `.js` (Python maps `.js` → `text/javascript`). **No `.mjs` files.** The `.webmanifest` may be mis-typed — nothing may depend on it. No import maps, no bare specifiers: every import is a relative path ending in `.js`. |

---

## 7. TEST PLAN

### 7.1 `tests/engine.test.js` — required tests, by exact name

Grouped with `describe`; names are fixed so a reviewer can map them to the spec.

**factions**
1. `factions: exposes exactly 11 entries with ids 1..11`
2. `factions: entry 11 is named "Vagabond (2)"`
3. `factions: every entry has a 2-char glyph, a #RRGGBB color, and an ink-or-white fg`
4. `factions: all 11 colorHex values are unique`
5. `factions: initialsFor returns exactly two uppercase chars for 1-word, 2-word, and unicode names`

**formatters**
6. `format: formatRemaining ceils to the second and never shows 0:00 above zero`
7. `format: formatRemaining switches to H:MM:SS at exactly 3600000ms`
8. `format: formatBadge renders +M:SS below an hour and +1h23 above`
9. `format: formatters clamp negative, NaN, and Infinity to zero`

**setup helpers**
10. `shuffle: is a permutation for every seeded rng sequence`
11. `shuffle: produces more than one ordering over 20 runs with 4 seats` (AC6)
12. `shuffle: does not mutate its input`
13. `rotateToFirst: A,B,C,D with first=C yields C,D,A,B` (AC7)
14. `rotateToFirst: index 0 is the identity`
15. `validateSeatSpecs: rejects duplicate factions, duplicate colors, <2 or >6 seats, and empty names` (AC2, AC3)
16. `validateSettings: rejects a bank cap below the allotment` (AC11)

**grant & cap**
17. `startTurn: first turn of an empty bank grants exactly one allotment` (AC8)
18. `startTurn: composition line reads "3:00 allotment" with zero carry-in` (AC8)
19. `startTurn: carry-in 1:50 plus 3:00 allotment yields 4:50 and the banked sub-line` (AC9)
20. `startTurn: the cap truncates after the grant and marks turnCapped` (AC10)
21. `startTurn: a seat always receives at least a full allotment even when capped` (R4.3)
22. `startTurn: resets warnFired/zeroFired and suppresses a warning larger than the bank` (13.5)

**countdown & settling**
23. `tick: remaining is bank minus elapsed and never accumulates drift` (R8.1)
24. `tick: 1000 one-millisecond ticks equal one 1000-millisecond tick exactly` (R6/drift)
25. `tick: crossing the warning threshold emits exactly one warn alert` (AC15)
26. `tick: reaching zero settles to exactly 0 and enters TURN_EXPIRED` (AC16)
27. `tick: a second tick in TURN_EXPIRED emits no further alert` (R8.5, AC16)
28. `tick: a threshold crossed while hidden fires once on the next tick` (R8.7, 13.4)
29. `tick: a backwards clock refunds nothing and re-anchors runningSince` (R8.4, 13.12)
30. `pause: settles elapsed and freezes remaining across arbitrary wall time` (AC13)
31. `resume: restarts from the settled bank with no time lost or gained` (AC13)
32. `pause/resume: paused time never enters totalUsedMs` (R5.5)

**turn flow, rounds, stats**
33. `endTurn: rolls the remaining bank over untouched` (AC12, R4.5)
34. `endTurn: advances currentIndex and increments round only on wrap` (AC23, R6.3)
35. `endTurn: with 2 seats the round increments every second turn` (13.1)
36. `endTurn: commits turns, totalUsedMs, and longestTurn with its round` (AC38)
37. `endTurn: an expired seat ends with a bank of exactly 0` (R4.5)
38. `buildStats: avgPerTurn equals totalUsed divided by turns, and is null at zero turns` (AC38, R5.5)
39. `buildStats: longest single turn reports value, seat, and round`
40. `buildSummaryText: contains every seat row and the longest-turn line`

**expired & grants**
41. `grantExtra: is illegal outside TURN_EXPIRED` (AC17, R6.2)
42. `grantExtra: adds grantStepMs, is not capped, and lands in TURN_PAUSED` (AC18, AC19, R6.5)
43. `grantExtra: accumulates grantedExtraMs across repeated grants` (AC19)
44. `grantExtra: does not create or consume an undo snapshot`
45. `resume: is illegal from TURN_EXPIRED` (AC17)

**undo**
46. `undo: after endTurn restores seat, bank, round, and every stat counter` (AC20)
47. `undo: across a round boundary restores round N and currentIndex N-1` (13.3)
48. `undo: after startTurn removes the granted allotment` (R6.6)
49. `undo: is disabled at game start, after a rematch, and after being consumed` (AC21, AC22, R6.8)
50. `undo: a new snapshot discards the previous one (single step, no redo)` (R6.6)
51. `undo: restoring TURN_RUNNING re-anchors runningSince to now` (R6.7)

**reload reconciliation**
52. `reconcile: TURN_RUNNING keeps running across the gap and subtracts it once` (AC24, R10.6)
53. `reconcile: a gap larger than the bank expires the turn and increments zeroCount` (AC26)
54. `reconcile: sets pendingGapMs only above the 60s threshold` (AC24, R10.7)
55. `reconcile: TURN_PAUSED, BETWEEN_TURNS, TURN_EXPIRED, and GAME_OVER restore verbatim` (AC27, R10.8)
56. `reconcile: gap time accrues to turnUsedMs clamped to the pre-gap bank` (R10.6)
57. `restoreGap: adds the gap back, credits grantedExtraMs, and pauses` (AC25)
58. `restoreGap: un-counts the zero when expiredDuringGap was set` (R10.7)

**lifecycle & schema**
59. `createGame: all banks 0, round 1, currentIndex 0, stats zeroed` (T2)
60. `rematch: same seats, order, and settings; banks, stats, and round reset` (AC39)
61. `endGame: settles a running clock into the stats and freezes them` (T12, AC38)
62. `normalizeGame: returns null for corrupt, missing, or future schemaVersion` (AC29, R10.5)
63. `normalizeGame: returns null for <2 seats, >6 seats, or an out-of-range currentIndex`
64. `normalizeGame: always clears undoSnapshot` (R10.2)
65. `engine: every stored ms field is an integer after a 50-transition random walk` (13.6)
66. `engine: no transition mutates the game object it was given` (purity)
67. `engine: illegal transitions return ILLEGAL_TRANSITION and change nothing` (R6.1)
68. `updateSettings: allotment changes take effect only at the next startTurn` (R5.3)

**storage** (with an in-file `localStorage` stub)
69. `storage: saveGame strips undoSnapshot and undoLabel` (R10.2)
70. `storage: a throwing localStorage yields false and never propagates` (AC28, R10.4)
71. `storage: loadGame reports corrupt for bad JSON and version for a future schema` (AC29)

### 7.2 Browser checklist, mapped to §12 acceptance criteria

Run over `python3 -m http.server 8000` on a phone on the LAN, plus one desktop pass.

| AC | Check | Where verified |
|---|---|---|
| 1 | Fresh profile → IDLE with one **New game** button | browser |
| 2, 3 | Seat count 2↔6; taken faction disabled and labeled "Seat 1"; Next gated | browser + tests 15 |
| 4, 5 | 11 tiles with name/hex/glyph; every swatch bordered, label ≥4.5:1 (spot-check with devtools contrast) | browser + tests 1–4 |
| 6, 7 | Shuffle 20× gives >1 ordering; first-player rotation preserves the cycle | tests 11, 13 + browser |
| 8–11 | Grant/carry-in/cap numerals and sub-lines; cap-below-allotment blocked | tests 17–21 + browser |
| 12, 23 | Chip badge `+1:12`; ROUND 1→2 after the 4th seat | tests 33, 34 + browser |
| 13, 14 | Pause holds the numeral for 30 real s; opening/closing ⋯ leaves `TURN_PAUSED` | browser (stopwatch) |
| 15, 16 | Warning fires once with a flash; zero turns the viewport red, plays once, no loop | browser (phone, sound on) |
| 17, 18, 19 | No resume affordance when expired; two-tap +Extra; Extra granted stat | tests 41–45 + browser |
| 20, 21, 22 | Undo restores everything + toast; then disabled; disabled after reload | tests 46–51 + browser |
| 24, 25, 26, 27 | Reload mid-turn with a stopwatch: ~3:30 + gap banner; Restore; 60 s closure expires; paused reload unchanged | tests 52–58 + browser (real reload) |
| 28, 29 | Safari private mode / hand-corrupted `rootTimer.game.v1` | tests 70, 71 + browser |
| 30 | Wake lock on Android Chrome; note shown where absent (and on plain http) | browser, both devices |
| 31 | iOS: no vibration toggle, `navigator.vibrate` never called; Android: toggle + buzz | browser, both devices |
| 32 | Never tap **Enable sound**; reach zero → red surface, no console error | browser |
| 33 | 375×667 and 320×568: no scroll, numeral ≥97 px, button ≥200 px (measure in devtools) | browser |
| 34 | Every target ≥44×44, ≥8 px apart (devtools ruler on each screen) | browser |
| 35 | `prefers-reduced-motion: reduce` emulation: no pulse/flash/slide, red surface intact | browser |
| 36 | VoiceOver/TalkBack: primary button announced as "End turn for <name>, button" | phone |
| 37 | Rotate mid-turn: two columns, time continuous, no reset | phone |
| 38, 39 | 3 rounds × 4 seats → End game: 3 rounds, 4 rows, avg = total/turns; Rematch resets | tests 36, 38, 60 + browser |
| 40 | Network panel: zero requests after the initial asset load, including during a full game | browser |

---

## 8. BUILD ORDER + DEPENDENCY-ORDERED CHECKLIST

**Phase 0 — now (done by this document).** The contract in §2 is frozen. Any change to it
must be made here first and announced to both writers.

**Phase 1 — fully parallel. A and B never touch the same file and never need to talk.**

- [ ] A1 `js/factions.js` — the 11-entry table, `getFaction`, `getPaletteEntry`, `initialsFor`
- [ ] A2 `js/engine.js` — constants → settings helpers → `createGame`/`normalizeGame` →
      selectors → formatters → transitions → `tick`/`reconcileOnLoad`/`restoreGap` →
      `buildStats`/`buildSummaryText` → `shuffle`/`rotateToFirst`
- [ ] A3 `js/storage.js`
- [ ] A4 `package.json`
- [ ] A5 `tests/engine.test.js` — all 71 named tests green under `node --test tests/`
- [ ] B1 `index.html` — every id/template of §2.9, all screens static
- [ ] B2 `styles.css` — tokens, themes, play layout, seat colors, expired surface, a11y,
      responsive breakpoints, reduced motion
- [ ] B3 `manifest.webmanifest` + `icon.svg`

**Phase 2 — integration (serial, single owner).**

- [ ] I0 Contract audit: every §2.9 id present in `index.html`; every §2.6/§2.8 export present
- [ ] I1 `js/audio.js` (§2.12), verified by ear
- [ ] I2 `js/ui.js` — `initUi` / `renderAll` / `renderTick` / toast / announce / screens
- [ ] I3 `js/app.js` boot + `dispatch` + effect application + persistence
- [ ] I4 `js/app.js` render loop (200 ms interval + expiry/warn `setTimeout` +
      `visibilitychange` + `pagehide`)
- [ ] I5 `js/app.js` setup-wizard controller (steps 1–4, pickers, shuffle, rotate, unlock)
- [ ] I6 Play-screen wiring: primary button, pause, extra-time two-tap, undo, gap banner,
      menu/settings sheets, confirms
- [ ] I7 Stats: peek + final, copy summary with fallback, rematch, new game
- [ ] I8 Wake lock + double-tap guard + storage banner + IDLE notice
- [ ] I9 Delete Writer B's preview stub

**Phase 3 — verification.**

- [ ] V1 `node --test tests/` green
- [ ] V2 Desktop pass of the §7.2 table
- [ ] V3 Phone pass on the LAN (`python3 -m http.server 8000`), iOS + Android
- [ ] V4 Network panel shows zero runtime requests (AC40)
- [ ] V5 375×667 and 320×568 layout measurements (AC33, AC34)

---

## 9. RESOLVED AMBIGUITIES AND CONTRADICTIONS

Recorded so neither writer re-litigates them.

**9.1 `manifest.webmanifest` vs non-goal 7.** The spec says a manifest is *not required and
must not be a dependency*; the build brief requires the file. **Resolution:** ship it, but as
inert metadata — no service worker, no install prompt, and the app must behave identically if
it 404s or is served with the wrong MIME type (which `python3 -m http.server` will do).

**9.2 A missing `turnUsedMs` in the §10.1 schema.** R10.6 says "usedThisTurn accrues gapMs",
and R5.5 says `totalUsedMs` accumulates each turn's elapsed running time excluding paused
time — but §10.1's persisted shape has no field to hold the in-progress turn's usage, so a
reload mid-turn would lose it. **Resolution:** add `turnUsedMs` to the `Game` schema (still
`schemaVersion: 1`, since no released version exists). Also added: `turnCapped`,
`expiredDuringGap` (referenced by R10.6/R10.7 but absent from §10.1), and `pendingGapMs`.

**9.3 Settings live in two places.** §10.1 stores settings under their own key, but R5.3
allows mid-game edits, and stats/undo must reproduce the settings in force at the time.
**Resolution:** `game.settings` is authoritative during play and is persisted inside the game
record; `rootTimer.settings.v1` holds the defaults for the *next* game. Both are written on a
settings change.

**9.4 rAF vs `setInterval`.** The brief asks for a decision; R8.3 mandates `setInterval(200)`.
Both agree — see §1.3 for the independent justification (rAF halts entirely when backgrounded,
which would defeat R8.6/R8.7, and repaints 60×/s for a 1 Hz display).

**9.5 Does the gap "Restore" also un-count the used time?** R10.7 says Restore is a *grant*;
AC25 specifies only that the time is added back and `grantedExtraMs` increases. **Resolution:**
`turnUsedMs`/`totalUsedMs` are **not** reduced — a grant never rewrites history (R6.5), so the
stats honestly read "the clock ran, and the table gave it back." Only `zeroCount` is
decremented, and only because R10.7 says so explicitly.

**9.6 `End game` mid-turn: does the in-progress turn count?** T12 says "settle any running
clock into stats" without saying whether `turns` increments. **Resolution:** the in-progress
turn is committed exactly as `endTurn` would, but `turns` increments **only if
`turnUsedMs > 0`** — otherwise ending the game from `BETWEEN_TURNS` would invent a zero-length
turn and break AC38's `avg = total / turns`.

**9.7 Rounding of the composition sub-line.** R4.11 rounds remaining time *up*; carry-in is a
raw ms value that could round down to a different second and contradict AC9 (`1:50` banked
after a turn that displayed `1:50`). **Resolution:** every bank-derived display (numeral,
badge, carry-in, cap) uses `ceil`; elapsed-time stats (totals, average, longest, game
duration) use `round`. Two formatters, both exported and tested.

**9.8 "10 factions plus Vagabond (2)" vs an 11-row table.** AC4 and §3.1 count differently.
**Resolution:** one array of 11 entries; row 11's `name` is literally `Vagabond (2)`. Both
readings are then satisfied by the same data.

**9.9 The turn-order strip is listed twice in §5.3** (as part of the top bar, and as its own
item 2). **Resolution:** the strip lives *inside* `#play-topbar`; item 2 describes its
contents, not a second row.

**9.10 "Numeral ≥97px tall" (AC33) is a font-size, not a glyph height.** `clamp(72px, 26vw,
220px)` at 375 px gives 97.5 px of font-size; cap height is naturally smaller. **Resolution:**
verify `getComputedStyle(el).fontSize >= 97px` at 375 px width. Do not inflate the clamp.

**9.11 `grantStepSeconds` has no UI.** §4.1 defines it (15–300) but neither the wizard nor the
settings sheet exposes it. **Resolution:** it stays at its 60 s default, is honored everywhere
(including the "Confirm +1:00" label, which is generated with `formatMinutes(grantStepMs)`
rather than hard-coded), and gets no control. Nothing is lost; adding a control would violate
"nothing else on PLAY" and clutter step 4.

**9.12 Test runner: `node:test`.** Chosen over an HTML runner because the engine is pure and
DOM-free by construction, so a browser adds nothing but ceremony, and `node --test tests/`
gives a real exit code for CI-style verification. The cost is one three-line `package.json`
whose only job is `"type": "module"` — no dependencies, no install, no build step, and the
browser ignores it entirely.
