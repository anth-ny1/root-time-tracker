/**
 * @file The whole Root Turn Timer game: state shape, state machine, time
 * arithmetic, per-seat statistics, single-step undo, reload reconciliation,
 * formatters and setup helpers.
 *
 * This module is **pure and DOM-free**. It never reads a clock, never sets a
 * timer, never touches `window`, `document` or `localStorage`, and never
 * mutates an argument. Every function that needs the time of day takes an
 * explicit `now` (epoch milliseconds) parameter, which makes the entire game
 * deterministic and unit-testable against a fake clock.
 *
 * Time accounting (§1.4 of the plan) rests on exactly two stored numbers:
 * `seat.bankMs` — the settled balance — and `game.runningSince` — the epoch ms
 * at which the current running segment began, or `null`. Live remaining time is
 * always recomputed as `bankMs - (now - runningSince)`; nothing is ever
 * accumulated per tick, so a skipped, throttled or suspended tick costs
 * nothing.
 *
 * All times are integer milliseconds. Colors are uppercase `#RRGGBB`.
 */

import { FACTIONS, getFaction } from './factions.js';

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** Storage/state schema version. A saved game above this is discarded. */
export const SCHEMA_VERSION = 1;

/**
 * @typedef {object} Settings
 * @property {1} schemaVersion
 * @property {number} allotmentMinutes  0.1–60, one decimal place.
 * @property {boolean} bankCapEnabled
 * @property {number} bankCapMinutes    0.1–240; should be ≥ allotmentMinutes.
 * @property {number} warnSeconds       0–600 integer; 0 disables the warning.
 * @property {boolean} soundEnabled
 * @property {boolean} vibrationEnabled
 * @property {boolean} wakeLockEnabled
 * @property {number} grantStepSeconds  15–300 integer.
 * @property {'system'|'light'|'dark'} theme
 */

/**
 * Factory defaults for a brand-new install (§4.1).
 * @type {Readonly<Settings>}
 */
export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: 1,
  allotmentMinutes: 3,
  bankCapEnabled: false,
  bankCapMinutes: 10,
  warnSeconds: 30,
  soundEnabled: true,
  vibrationEnabled: true,
  wakeLockEnabled: true,
  grantStepSeconds: 60,
  theme: 'system'
});

/**
 * @typedef {'BETWEEN_TURNS'|'TURN_RUNNING'|'TURN_PAUSED'|'TURN_EXPIRED'|'GAME_OVER'} Phase
 */

/** The five phases a live game object can be in. `IDLE`/`SETUP` are UI-only. */
export const PHASES = Object.freeze([
  'BETWEEN_TURNS', 'TURN_RUNNING', 'TURN_PAUSED', 'TURN_EXPIRED', 'GAME_OVER'
]);

/** Minimum number of seats in a game. */
export const MIN_SEATS = 2;
/** Maximum number of seats in a game. */
export const MAX_SEATS = 6;
/** Maximum length of a seat's optional nickname, after trimming. */
export const MAX_NICKNAME = 16;

/** Window inside which a repeat activation of one control is ignored (13.11). */
export const DOUBLE_TAP_GUARD_MS = 400;
/** How long "+ Extra time" stays armed as "Confirm" before disarming (R6.4). */
export const CONFIRM_WINDOW_MS = 3000;
/** Toast lifetime (R6.9). */
export const TOAST_MS = 4000;
/** A closed-app gap longer than this raises the Restore banner (R10.7). */
export const GAP_BANNER_THRESHOLD_MS = 60000;

/** The valid theme values. */
const THEMES = ['system', 'light', 'dark'];

/** Illegal-transition error code returned by transitions (never thrown). */
const ILLEGAL = 'ILLEGAL_TRANSITION';
/** Returned by `undo` when there is nothing to undo. */
const NO_SNAPSHOT = 'NO_SNAPSHOT';

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Deep-copy a plain data value.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepCopy(value) {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      /* fall through to the JSON path for exotic values */
    }
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * Clamp a number into a range, falling back to `fallback` for non-finite input.
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampNumber(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Coerce to a non-negative integer, defaulting to 0.
 * @param {unknown} value
 * @returns {number}
 */
function nonNegInt(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * Wall-clock milliseconds elapsed since an anchor, with the R8.4 monotonicity
 * guard: a backwards clock yields 0, never a negative (a refund).
 * @param {number} now
 * @param {number} since
 * @returns {number} Integer ≥ 0.
 */
function elapsedSince(now, since) {
  const raw = now - since;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.round(raw);
}

/**
 * Assert that a value looks like a Game object, throwing for a genuine
 * programming error (as opposed to an illegal transition, which is data).
 * @param {unknown} game
 * @returns {asserts game is Game}
 */
function assertGame(game) {
  if (game === null || typeof game !== 'object' || !Array.isArray(/** @type {any} */ (game).seats)) {
    throw new TypeError('engine: expected a Game object');
  }
}

/**
 * Assert that `now` is a usable epoch-ms timestamp.
 * @param {unknown} now
 * @returns {asserts now is number}
 */
function assertNow(now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new TypeError('engine: expected `now` to be a finite epoch-ms number');
  }
}

/**
 * @typedef {object} Result
 * @property {Game} game       The resulting game (the input, unchanged, on error).
 * @property {Effect[]} effects Side effects for the caller, in application order.
 * @property {string|null} error `null` on success, else an error code.
 * @property {boolean} changed `false` when the call was a no-op.
 */

/**
 * @typedef {{type:'alert',kind:'warn'|'zero'}
 *   | {type:'wake',action:'acquire'|'release'}
 *   | {type:'announce',level:'polite'|'assertive',text:string}
 *   | {type:'toast',text:string,ms:number}
 *   | {type:'persist'}
 *   | {type:'clearGame'}
 *   | {type:'focusPrimary'}} Effect
 */

/**
 * Build a successful Result.
 * @param {Game} game
 * @param {Effect[]} effects
 * @returns {Result}
 */
function okResult(game, effects) {
  return { game, effects, error: null, changed: true };
}

/**
 * Build a no-op Result (nothing to do; caller may skip persist and render).
 * @param {Game} game
 * @returns {Result}
 */
function noopResult(game) {
  return { game, effects: [], error: null, changed: false };
}

/**
 * Build a failed Result. The input game is returned untouched (§2.5).
 * @param {Game} game
 * @param {string} error
 * @returns {Result}
 */
function errResult(game, error) {
  return { game, effects: [], error, changed: false };
}

/** Phases in which a turn is open and the game is being played. */
const PLAYING = ['BETWEEN_TURNS', 'TURN_RUNNING', 'TURN_PAUSED', 'TURN_EXPIRED'];

/**
 * Render a duration for a screen reader, e.g. `4 minutes 20 seconds`.
 * @param {number} ms
 * @returns {string}
 */
function speakDuration(ms) {
  const total = Math.ceil(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  /** @type {string[]} */
  const parts = [];
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} second${seconds === 1 ? '' : 's'}`);
  return parts.join(' ');
}

/**
 * Settle the running segment into the current seat's bank, in place, on a copy
 * the caller owns. Consumes at most the whole bank, credits `turnUsedMs`, and
 * drops the running anchor. This is the *only* place time leaves a bank.
 *
 * The segment is measured to the later of `now` and the high-water mark of the
 * segment (R8.4): a clock that has moved backwards since the last observation
 * must not shorten a segment that was already played.
 *
 * @param {Game} g A game copy that may be mutated.
 * @param {number} now
 * @returns {number} The milliseconds actually consumed.
 */
function settleInPlace(g, now) {
  if (g.runningSince === null) return 0;
  const seat = g.seats[g.currentIndex];
  const elapsed = elapsedSince(Math.max(now, segmentHighWater(g)), g.runningSince);
  const consumed = Math.min(elapsed, seat.bankMs);
  seat.bankMs -= consumed;
  g.turnUsedMs += consumed;
  g.runningSince = null;
  g.lastSeenNow = null;
  return consumed;
}

/**
 * Record the latest wall-clock reading the engine has been given for the
 * *current* running segment, in place (R8.4). This is a monotonic high-water
 * mark, never a state the game can be rewound to: it exists so that a clock
 * that jumps backwards can still be told how much of the running segment has
 * already elapsed, instead of silently refunding it.
 *
 * It is reset — not maxed — every time the running anchor moves, so it can
 * never carry a reading from an older segment (or an older session) into the
 * arithmetic of the current one.
 *
 * @param {Game} g A game copy that may be mutated.
 * @param {number} now
 */
function observeInPlace(g, now) {
  if (g.runningSince === null || g.runningSince === undefined) return;
  const at = Math.round(now);
  const seen = g.lastSeenNow;
  g.lastSeenNow = (typeof seen === 'number' && Number.isFinite(seen)) ? Math.max(seen, at) : at;
}

/**
 * Start (or restart) the running segment at `now`, in place: the anchor and the
 * monotonic high-water mark move together.
 * @param {Game} g A game copy that may be mutated.
 * @param {number} now
 */
function anchorInPlace(g, now) {
  g.runningSince = Math.round(now);
  g.lastSeenNow = Math.round(now);
}

/**
 * The largest wall-clock reading known to belong to the current running
 * segment. Used only by the backwards-clock guard.
 * @param {Game} g
 * @returns {number}
 */
function segmentHighWater(g) {
  const anchor = g.runningSince ?? 0;
  const seen = g.lastSeenNow;
  if (typeof seen !== 'number' || !Number.isFinite(seen)) return anchor;
  return Math.max(seen, anchor);
}

/**
 * Milliseconds elapsed in the current running segment, measured to the later of
 * `now` and the segment's high-water mark so that a backwards clock can neither
 * shorten the segment nor refund it (R8.4). `0` when nothing is running.
 * @param {Game} g
 * @param {number} now
 * @returns {number} Integer ≥ 0.
 */
function segmentElapsed(g, now) {
  if (g.runningSince === null) return 0;
  return elapsedSince(Math.max(now, segmentHighWater(g)), g.runningSince);
}

/**
 * Take an undo snapshot of `g` (a full deep copy with its own snapshot slot
 * emptied, so snapshots never nest) and install it, in place.
 * @param {Game} g A game copy that may be mutated.
 * @param {string} label Human-readable description of the undone action.
 */
function snapshotInPlace(g, label) {
  const snap = deepCopy({ ...g, undoSnapshot: null, undoLabel: null });
  g.undoSnapshot = snap;
  g.undoLabel = label;
}

/**
 * Apply the R4.3 grant (allotment, then cap) to the current seat, in place.
 *
 * The cap limits how much of the *allotment* lands in the bank; it never
 * confiscates time the seat had already banked. R5.3 makes the cap live-
 * editable and only guarantees `cap ≥ allotment`, so a table that turns the cap
 * on at 5:00 while a seat is carrying 9:00 would otherwise destroy four minutes
 * of banked time on that seat's next turn and write a negative `turnGrantedMs`
 * (which the persistence round-trip then rewrites to 0, desynchronising the
 * numeral from its composition sub-line). Flooring the post-cap bank at the
 * carry-in keeps `turnGrantedMs ≥ 0` by construction, keeps R4.5's "no
 * forfeiture" promise, and still stops the bank from growing any further while
 * it sits above the cap.
 *
 * @param {Game} g A game copy that may be mutated.
 */
function applyGrantInPlace(g) {
  const seat = g.seats[g.currentIndex];
  const carryIn = seat.bankMs;
  const granted = allotmentMs(g.settings);
  let after = carryIn + granted;
  let capped = false;
  if (g.settings.bankCapEnabled) {
    const ceiling = Math.max(bankCapMs(g.settings), carryIn);
    if (after > ceiling) {
      after = ceiling;
      capped = true;
    }
  }
  seat.bankMs = after;
  g.turnCarryInMs = carryIn;
  g.turnGrantedMs = after - carryIn;
  g.turnCapped = capped;
}

/**
 * Apply the 13.5 warning-suppression rule to the current turn, in place: a
 * warning that can never fire this turn is marked fired up front.
 * @param {Game} g A game copy that may be mutated.
 */
function suppressUnreachableWarnInPlace(g) {
  const seat = g.seats[g.currentIndex];
  if (g.settings.warnSeconds === 0 || seat.bankMs <= warnMs(g.settings)) {
    g.warnFired = true;
  }
}

/**
 * Enter TURN_EXPIRED from a running turn, in place, counting the zero once.
 * @param {Game} g A game copy that may be mutated.
 * @returns {boolean} `true` when this call actually counted a new zero.
 */
function expireInPlace(g) {
  const seat = g.seats[g.currentIndex];
  g.turnUsedMs += seat.bankMs;
  seat.bankMs = 0;
  g.runningSince = null;
  g.lastSeenNow = null;
  g.phase = 'TURN_EXPIRED';
  if (g.zeroFired) return false;
  g.zeroFired = true;
  seat.zeroCount += 1;
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Settings
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Coerce arbitrary input into a complete, in-range {@link Settings} object.
 * Missing or unusable fields fall back to {@link DEFAULT_SETTINGS}. Note that
 * this deliberately does **not** raise `bankCapMinutes` to the allotment — that
 * is a validation concern ({@link validateSettings}) during setup, and an
 * explicit repair inside {@link updateSettings} during play.
 *
 * @param {unknown} raw Any value, including `null`, a partial object, or junk.
 * @returns {Settings} A fresh, frozen-free settings object. Never throws.
 */
export function normalizeSettings(raw) {
  const src = (raw !== null && typeof raw === 'object') ? /** @type {any} */ (raw) : {};
  const allotmentMinutes = Math.round(
    clampNumber(src.allotmentMinutes, 0.1, 60, DEFAULT_SETTINGS.allotmentMinutes) * 10
  ) / 10;
  const bankCapMinutes = Math.round(
    clampNumber(src.bankCapMinutes, 0.1, 240, DEFAULT_SETTINGS.bankCapMinutes) * 10
  ) / 10;
  const warnSeconds = Math.round(
    clampNumber(src.warnSeconds, 0, 600, DEFAULT_SETTINGS.warnSeconds)
  );
  const grantStepSeconds = Math.round(
    clampNumber(src.grantStepSeconds, 15, 300, DEFAULT_SETTINGS.grantStepSeconds)
  );
  return {
    schemaVersion: SCHEMA_VERSION,
    allotmentMinutes,
    bankCapEnabled: typeof src.bankCapEnabled === 'boolean'
      ? src.bankCapEnabled : DEFAULT_SETTINGS.bankCapEnabled,
    bankCapMinutes,
    warnSeconds,
    soundEnabled: typeof src.soundEnabled === 'boolean'
      ? src.soundEnabled : DEFAULT_SETTINGS.soundEnabled,
    vibrationEnabled: typeof src.vibrationEnabled === 'boolean'
      ? src.vibrationEnabled : DEFAULT_SETTINGS.vibrationEnabled,
    wakeLockEnabled: typeof src.wakeLockEnabled === 'boolean'
      ? src.wakeLockEnabled : DEFAULT_SETTINGS.wakeLockEnabled,
    grantStepSeconds,
    theme: THEMES.includes(src.theme) ? src.theme : DEFAULT_SETTINGS.theme
  };
}

/**
 * The per-turn allotment in whole milliseconds.
 * @param {Settings} settings
 * @returns {number} Integer ms.
 */
export function allotmentMs(settings) {
  return Math.round(settings.allotmentMinutes * 60000);
}

/**
 * The bank cap in whole milliseconds (meaningful only when `bankCapEnabled`).
 * @param {Settings} settings
 * @returns {number} Integer ms.
 */
export function bankCapMs(settings) {
  return Math.round(settings.bankCapMinutes * 60000);
}

/**
 * The low-time warning threshold in milliseconds; `0` means "disabled".
 * @param {Settings} settings
 * @returns {number} Integer ms.
 */
export function warnMs(settings) {
  return Math.round(settings.warnSeconds * 1000);
}

/**
 * The size of one "+ Extra time" grant in milliseconds.
 * @param {Settings} settings
 * @returns {number} Integer ms.
 */
export function grantStepMs(settings) {
  return Math.round(settings.grantStepSeconds * 1000);
}

/**
 * Validate a settings object for the setup wizard's Start-game gate.
 *
 * The load-bearing cross-field rule is R4.3/AC11: with the cap enabled, the cap
 * must be at least the allotment, so a seat always receives a full allotment's
 * clock. Unlike {@link normalizeSettings} this reads the raw values, because
 * clamping them first would hide the very error the wizard has to report. The
 * cap is only checked when it is enabled, so a stale cap value behind a
 * switched-off toggle can never block Start game.
 *
 * @param {Settings} settings
 * @returns {{ok: boolean, errors: Record<string, string>}} `errors` is keyed by
 *   settings field name; empty when `ok`. Never throws.
 */
export function validateSettings(settings) {
  /** @type {Record<string, string>} */
  const errors = {};
  const raw = (settings !== null && typeof settings === 'object')
    ? /** @type {any} */ (settings) : {};
  const allotment = Number(raw.allotmentMinutes);
  const cap = Number(raw.bankCapMinutes);

  if (!Number.isFinite(allotment) || allotment < 0.1 || allotment > 60) {
    errors.allotmentMinutes = 'Per-turn minutes must be between 0.1 and 60.';
  }
  if (raw.bankCapEnabled === true) {
    if (!Number.isFinite(cap) || cap < 0.1 || cap > 240) {
      errors.bankCapMinutes = 'Bank cap minutes must be between 0.1 and 240.';
    } else if (Number.isFinite(allotment) && cap < allotment) {
      errors.bankCapMinutes = 'The bank cap cannot be lower than the per-turn allotment.';
    }
  }
  if (!Number.isFinite(Number(raw.warnSeconds))
    || Number(raw.warnSeconds) < 0 || Number(raw.warnSeconds) > 600) {
    errors.warnSeconds = 'The warning must be between 0 and 600 seconds.';
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

// ─────────────────────────────────────────────────────────────────────────────
// Setup helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Unbiased Fisher–Yates shuffle with an injected random source.
 *
 * @template T
 * @param {ReadonlyArray<T>} array The input; never mutated.
 * @param {() => number} rng Returns a float in `[0, 1)`.
 * @returns {T[]} A new array holding a permutation of `array`.
 * @throws {TypeError} When `array` is not an array or `rng` is not a function.
 */
export function shuffle(array, rng) {
  if (!Array.isArray(array)) throw new TypeError('shuffle: expected an array');
  if (typeof rng !== 'function') throw new TypeError('shuffle: expected an rng function');
  const out = array.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const r = rng();
    // A degenerate rng (out of range, or NaN) must still yield a valid index:
    // a shuffle may never drop or duplicate an element.
    const raw = Math.floor(r * (i + 1));
    const j = Number.isFinite(raw) ? Math.min(i, Math.max(0, raw)) : 0;
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/**
 * @typedef {object} SeatSpec
 * @property {number|null} factionId 1..14; `null` while the seat is unset.
 * @property {string} [nickname] Optional player name, 0–16 characters after
 *   trimming. The seat's color, glyph and faction name always come from the
 *   faction; a nickname is only ever an addition to it.
 */

/**
 * Validate the seat roster produced by setup step 1: 2–6 seats, every seat with
 * a real and distinct faction, every nickname at most 16 characters after
 * trimming (R3.2, R3.3, AC2, AC3). Nicknames need not be unique — the faction
 * beside the name always disambiguates two players called Sam.
 *
 * @param {ReadonlyArray<SeatSpec>} seatSpecs
 * @returns {{ok: boolean, errors: string[]}} Human-readable messages, empty
 *   when valid. Never throws.
 */
export function validateSeatSpecs(seatSpecs) {
  /** @type {string[]} */
  const errors = [];
  if (!Array.isArray(seatSpecs)) {
    return { ok: false, errors: ['Seats must be a list.'] };
  }
  if (seatSpecs.length < MIN_SEATS) errors.push(`A game needs at least ${MIN_SEATS} seats.`);
  if (seatSpecs.length > MAX_SEATS) errors.push(`A game allows at most ${MAX_SEATS} seats.`);

  const seenFactions = new Set();

  seatSpecs.forEach((spec, i) => {
    const label = `Seat ${i + 1}`;
    if (spec === null || typeof spec !== 'object') {
      errors.push(`${label} is not configured.`);
      return;
    }
    const faction = getFaction(spec.factionId ?? NaN);
    if (!faction) {
      errors.push(`${label} has no faction chosen.`);
    } else if (seenFactions.has(faction.id)) {
      errors.push(`${label} repeats the faction ${faction.name}.`);
    } else {
      seenFactions.add(faction.id);
    }
    const nickname = typeof spec.nickname === 'string' ? spec.nickname.trim() : '';
    if (nickname.length > MAX_NICKNAME) {
      errors.push(`${label}'s name is longer than ${MAX_NICKNAME} characters.`);
    }
  });

  return { ok: errors.length === 0, errors };
}

/**
 * The lowest-numbered faction nobody has claimed.
 * @param {ReadonlyArray<number|null|undefined>} takenIds
 * @returns {number|null} `null` only if all fourteen are taken, which cannot
 *   happen with six seats.
 */
export function firstFreeFactionId(takenIds, allowedIds) {
  const taken = new Set(
    (Array.isArray(takenIds) ? takenIds : []).filter((n) => typeof n === 'number')
  );
  // `allowedIds` narrows the roster to the boxes the table actually owns.
  // Omitted means the whole roster, so every existing caller is unaffected.
  const allowed = allowedIds instanceof Set
    ? allowedIds
    : (Array.isArray(allowedIds) ? new Set(allowedIds) : null);
  const free = FACTIONS.find((f) => !taken.has(f.id) && (allowed === null || allowed.has(f.id)));
  return free ? free.id : null;
}

/**
 * Add or drop one seat, with the removed-seat stash (R3.8).
 *
 * Removing a seat is not destructive and so asks for no confirmation: the seat
 * is moved to the stash whole, and the next addition pops it back with its
 * faction *and* its nickname intact. Only once the stash is empty does an
 * addition mint a brand-new seat. A restored seat whose faction was claimed
 * while it was away (a swap, or another seat added meanwhile) keeps its
 * nickname and is given the first free faction instead.
 *
 * Pure: neither input array is mutated, and the specs themselves are copied.
 *
 * @param {{seats: ReadonlyArray<any>, removed?: ReadonlyArray<any>,
 *   delta: number, createSeat?: (factionId: number|null) => any}} args
 *   `createSeat` mints a brand-new seat spec — `app.js` passes one that also
 *   assigns a uid. The default builds a bare `{factionId, nickname}`.
 * @returns {{seats: any[], removed: any[], changed: boolean, restored: boolean}}
 *   `changed` is false when the change would leave the 2–6 seat range.
 */
export function changeSeatRoster({ seats, removed = [], delta, createSeat }) {
  const current = Array.isArray(seats) ? seats.slice() : [];
  const stash = Array.isArray(removed) ? removed.slice() : [];
  const step = Number(delta);
  const next = current.length + step;
  if (!Number.isInteger(step) || step === 0
    || next < MIN_SEATS || next > MAX_SEATS) {
    return { seats: current, removed: stash, changed: false, restored: false };
  }

  if (step < 0) {
    const doomed = current.pop();
    if (doomed !== undefined) stash.push(doomed);
    return { seats: current, removed: stash, changed: true, restored: false };
  }

  const taken = current.map((s) => (s && typeof s.factionId === 'number' ? s.factionId : null));
  const recycled = stash.pop();
  if (recycled !== undefined) {
    const seat = { ...recycled };
    // A restored seat keeps whatever it was configured with, and otherwise
    // comes back UNSET rather than being handed a faction nobody picked:
    // a seat with no identity reads "Choose…" and blocks the step, which is
    // the honest state. Only a clash — its faction was claimed while it was
    // stashed — clears it.
    if (typeof seat.factionId === 'number' && taken.includes(seat.factionId)) {
      seat.factionId = null;
    }
    current.push(seat);
    return { seats: current, removed: stash, changed: true, restored: true };
  }

  const mint = typeof createSeat === 'function'
    ? createSeat
    : (factionId) => ({ factionId, nickname: '' });
  current.push(mint(firstFreeFactionId(taken)));
  return { seats: current, removed: stash, changed: true, restored: false };
}

// ─────────────────────────────────────────────────────────────────────────────
// Reach (R3.9)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The minimum total Reach the rulebook recommends for each player count. A
 * table below its number is perfectly playable — it just tends toward a quiet
 * game — so this is advisory, never a validation gate.
 * @type {Readonly<Record<number, number>>}
 */
export const REACH_MINIMUMS = Object.freeze({ 2: 17, 3: 18, 4: 21, 5: 25, 6: 28 });

/** Reach scored by a Vagabond that is not the first Vagabond in the game. */
export const EXTRA_VAGABOND_REACH = 2;

/**
 * Sum the Reach of a set of chosen factions.
 *
 * The one wrinkle is the Vagabond rule: the first Vagabond in the game scores
 * its full Reach (5) and every further Vagabond scores {@link
 * EXTRA_VAGABOND_REACH}. Both roster entries — `Vagabond` and `Vagabond (2)` —
 * are flagged as Vagabonds, so which one is discounted follows order of
 * appearance rather than which entry it is: a table that fields only
 * `Vagabond (2)` still has exactly one Vagabond and scores the full 5.
 *
 * @param {ReadonlyArray<number|null|undefined>} factionIds Ids in seat order;
 *   unset seats (`null`) contribute nothing.
 * @returns {number} Total Reach; `0` for an empty or unrecognized list.
 */
export function reachTotal(factionIds) {
  if (!Array.isArray(factionIds)) return 0;
  let total = 0;
  let vagabondsSeen = 0;
  for (const id of factionIds) {
    const faction = getFaction(typeof id === 'number' ? id : NaN);
    if (!faction) continue;
    if (faction.vagabond) {
      vagabondsSeen += 1;
      total += vagabondsSeen === 1 ? faction.reach : EXTRA_VAGABOND_REACH;
    } else {
      total += faction.reach;
    }
  }
  return total;
}

/**
 * The recommended minimum total Reach for a player count.
 * @param {number} playerCount
 * @returns {number|null} The threshold, or `null` outside 2–6 players.
 */
export function recommendedReach(playerCount) {
  const n = Number(playerCount);
  if (!Number.isInteger(n)) return null;
  return Object.prototype.hasOwnProperty.call(REACH_MINIMUMS, n)
    ? REACH_MINIMUMS[n]
    : null;
}

/**
 * The live reach readout for setup step 1 (R3.9).
 *
 * @param {ReadonlyArray<number|null|undefined>} factionIds Ids in seat order,
 *   one entry per seat including seats that are not set yet.
 * @returns {{total:number, recommended:number|null, shortfall:number,
 *   playerCount:number, complete:boolean, low:boolean}} `complete` is false
 *   while any seat is unset — the total is a running subtotal then, so `low` is
 *   suppressed rather than crying wolf. `low` is advisory: it colours the
 *   readout and nothing else, and never gates the Next button.
 */
export function reachAssessment(factionIds) {
  const ids = Array.isArray(factionIds) ? factionIds : [];
  const playerCount = ids.length;
  const total = reachTotal(ids);
  const recommended = recommendedReach(playerCount);
  const complete = playerCount > 0
    && ids.every((id) => getFaction(typeof id === 'number' ? id : NaN) !== null);
  const shortfall = recommended === null ? 0 : Math.max(0, recommended - total);
  return {
    total,
    recommended,
    shortfall,
    playerCount,
    complete,
    low: complete && shortfall > 0
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Formatters
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Clamp any input to a usable non-negative millisecond count.
 * @param {unknown} ms
 * @returns {number}
 */
function safeMs(ms) {
  const n = typeof ms === 'number' ? ms : Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

/**
 * Render whole seconds as `M:SS` below an hour and `H:MM:SS` at or above one.
 * @param {number} totalSeconds Integer ≥ 0.
 * @returns {string}
 */
function clockString(totalSeconds) {
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const ss = String(s).padStart(2, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}

/**
 * Format remaining (bank-derived) time, rounding **up** to the displayed second
 * so `0:00` appears only when the clock is genuinely at zero (R4.11).
 * @param {number} ms
 * @returns {string} `M:SS` or `H:MM:SS`. Negative, `NaN` and `Infinity` → `0:00`.
 */
export function formatRemaining(ms) {
  return clockString(Math.ceil(safeMs(ms) / 1000));
}

/**
 * Format elapsed (statistics-derived) time, rounding to the nearest second
 * (§9.7).
 * @param {number} ms
 * @returns {string} `M:SS` or `H:MM:SS`. Negative, `NaN` and `Infinity` → `0:00`.
 */
export function formatElapsed(ms) {
  return clockString(Math.round(safeMs(ms) / 1000));
}

/**
 * Format a configured duration (an allotment, a cap, a grant step) for the
 * composition sub-line and button labels.
 * @param {number} ms
 * @returns {string} `M:SS` or `H:MM:SS`.
 */
export function formatMinutes(ms) {
  return clockString(Math.round(safeMs(ms) / 1000));
}

/**
 * Format a seat's bank as the compact turn-strip badge: `+M:SS`, switching to
 * the space-saving `+1h23` form at or above one hour (13.6).
 * @param {number} ms
 * @returns {string}
 */
export function formatBadge(ms) {
  const total = Math.ceil(safeMs(ms) / 1000);
  if (total < 3600) return `+${clockString(total)}`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `+${h}h${String(m).padStart(2, '0')}`;
}

/**
 * The exact composition sub-line for the current turn (R4.9, AC8–AC10). It is
 * fixed for the duration of the turn — it describes the grant, not the clock.
 * @param {Game} game
 * @returns {string} One of `3:00 allotment`, `3:00 allotment + 1:50 banked`,
 *   or `6:00 (capped)`.
 */
export function compositionLine(game) {
  assertGame(game);
  const { allotmentMs: shown, carryInMs, capped } = compositionParts(game);
  if (capped) return `${formatMinutes(shown)} (capped)`;
  if (carryInMs > 0) return `${formatMinutes(shown)} allotment + ${formatRemaining(carryInMs)} banked`;
  return `${formatMinutes(shown)} allotment`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Creation and normalization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Seat
 * @property {string} id             `s1`…`s6`, stable for the life of the game.
 * @property {number} seatNumber     1-based setup-screen seat number.
 * @property {number} factionId     1..14; every seat is a faction.
 * @property {string} name           The faction's name.
 * @property {string} nickname       The player's name, or `''` when unset.
 * @property {string} glyph          Exactly two characters.
 * @property {string} colorHex       `#RRGGBB`.
 * @property {string} fgHex          Paired foreground token.
 * @property {number} bankMs         Integer ≥ 0; the settled balance.
 * @property {number} turns          Turns completed.
 * @property {number} totalUsedMs    Running time only; excludes paused time.
 * @property {number} zeroCount      Entries into TURN_EXPIRED.
 * @property {number} grantedExtraMs Extra-time grants and gap restores.
 * @property {number} longestTurnMs
 * @property {number|null} longestTurnRound
 */

/**
 * @typedef {object} Game
 * @property {1} schemaVersion
 * @property {Phase} phase
 * @property {number} createdAt
 * @property {number} gameStartedAt
 * @property {number|null} endedAt
 * @property {number} round             1-based.
 * @property {number} currentIndex      0-based index into `seats`.
 * @property {number|null} runningSince Non-null iff `phase === 'TURN_RUNNING'`.
 * @property {number|null} lastSeenNow  Monotonic high-water mark for the
 *   current running segment (R8.4). Never part of the undoable state.
 * @property {number} turnCarryInMs     Bank before this turn's grant.
 * @property {number} turnGrantedMs     Allotment actually added, after the cap.
 * @property {boolean} turnCapped
 * @property {number} turnUsedMs        Settled running ms used in THIS turn.
 * @property {boolean} warnFired
 * @property {boolean} zeroFired
 * @property {boolean} expiredDuringGap
 * @property {number} pendingGapMs      `> 0` ⇒ show the gap banner.
 * @property {Settings} settings        The settings in force for this game.
 * @property {Seat[]} seats             2–6 seats, in play order.
 * @property {Game|null} undoSnapshot   Never persisted; never nested.
 * @property {string|null} undoLabel
 */

/**
 * Trim a nickname and clamp it to {@link MAX_NICKNAME} characters.
 * @param {unknown} raw
 * @returns {string} `''` when there is no usable nickname.
 */
function normalizeNickname(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, MAX_NICKNAME);
}

/**
 * What to call a seat in one line: the player's nickname when they gave one,
 * otherwise the faction's name. Everything spoken or announced uses this; the
 * faction stays visible beside it in the UI, so the identity is never lost.
 *
 * @param {{name:string, nickname?:string}} seat
 * @returns {string}
 */
export function seatLabel(seat) {
  if (seat === null || typeof seat !== 'object') return '';
  const nickname = normalizeNickname(seat.nickname);
  return nickname !== '' ? nickname : String(seat.name ?? '');
}

/**
 * Build a Seat from a validated {@link SeatSpec}.
 * @param {SeatSpec} spec
 * @param {number} index 0-based position in play order.
 * @returns {Seat}
 * @throws {TypeError} When the spec carries no recognized faction.
 */
function seatFromSpec(spec, index) {
  const faction = getFaction(spec.factionId ?? NaN);
  if (!faction) throw new TypeError('seatFromSpec: seat has no faction');
  return {
    id: `s${index + 1}`,
    seatNumber: index + 1,
    factionId: faction.id,
    name: faction.name,
    nickname: normalizeNickname(spec.nickname),
    glyph: faction.glyph,
    colorHex: faction.colorHex,
    fgHex: faction.fgHex,
    bankMs: 0,
    turns: 0,
    totalUsedMs: 0,
    zeroCount: 0,
    grantedExtraMs: 0,
    longestTurnMs: 0,
    longestTurnRound: null
  };
}

/**
 * Create a fresh game (T2): every bank at 0, round 1, seat 0 on deck, all
 * statistics zeroed, no undo snapshot, phase `BETWEEN_TURNS`.
 *
 * @param {{seatSpecs: ReadonlyArray<SeatSpec>, settings: unknown, now: number}} args
 * @returns {Game}
 * @throws {TypeError} When the seat specs do not validate or `now` is not a
 *   finite number — both are programming errors; the wizard must gate on
 *   {@link validateSeatSpecs} first.
 */
export function createGame({ seatSpecs, settings, now }) {
  assertNow(now);
  const check = validateSeatSpecs(seatSpecs);
  if (!check.ok) {
    throw new TypeError(`createGame: invalid seat specs — ${check.errors.join(' ')}`);
  }
  const at = Math.round(now);
  return {
    schemaVersion: SCHEMA_VERSION,
    phase: 'BETWEEN_TURNS',
    createdAt: at,
    gameStartedAt: at,
    endedAt: null,
    round: 1,
    currentIndex: 0,
    runningSince: null,
    lastSeenNow: null,
    turnCarryInMs: 0,
    turnGrantedMs: 0,
    turnCapped: false,
    turnUsedMs: 0,
    warnFired: false,
    zeroFired: false,
    expiredDuringGap: false,
    pendingGapMs: 0,
    settings: normalizeSettings(settings),
    seats: seatSpecs.map((spec, i) => seatFromSpec(spec, i)),
    undoSnapshot: null,
    undoLabel: null
  };
}

/**
 * Coerce a value loaded from storage into a structurally sound {@link Game},
 * or reject it (R10.5). Rejection is signalled by `null`, never by throwing, so
 * a hand-corrupted `localStorage` entry can never crash the app.
 *
 * Always clears `undoSnapshot`/`undoLabel` (R10.2): a reload is not a mis-tap.
 *
 * @param {unknown} raw Parsed JSON, or anything at all.
 * @returns {Game|null} A fresh game object, or `null` to discard the save.
 */
export function normalizeGame(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = /** @type {any} */ (raw);

  if (src.schemaVersion !== SCHEMA_VERSION) return null;
  if (!PHASES.includes(src.phase)) return null;
  if (!Array.isArray(src.seats)) return null;
  if (src.seats.length < MIN_SEATS || src.seats.length > MAX_SEATS) return null;

  /** @type {Seat[]} */
  const seats = [];
  const seenIds = new Set();
  for (let i = 0; i < src.seats.length; i += 1) {
    const s = src.seats[i];
    if (s === null || typeof s !== 'object') return null;
    if (typeof s.id !== 'string' || s.id.length === 0) return null;
    if (seenIds.has(s.id)) return null;
    seenIds.add(s.id);
    const bank = Number(s.bankMs);
    if (!Number.isFinite(bank) || bank < 0) return null;
    // Every seat is a faction now. A save from the old name-mode build has no
    // recognizable faction on at least one seat, so it is discarded rather than
    // resurrected as a colorless ghost (R10.5).
    const faction = getFaction(Number(s.factionId));
    if (!faction) return null;
    const longestRound = Number(s.longestTurnRound);
    seats.push({
      id: s.id,
      seatNumber: Number.isFinite(Number(s.seatNumber)) ? Math.round(Number(s.seatNumber)) : i + 1,
      factionId: faction.id,
      name: faction.name,
      nickname: normalizeNickname(s.nickname),
      glyph: faction.glyph,
      colorHex: faction.colorHex,
      fgHex: faction.fgHex,
      bankMs: Math.round(bank),
      turns: nonNegInt(s.turns),
      totalUsedMs: nonNegInt(s.totalUsedMs),
      zeroCount: nonNegInt(s.zeroCount),
      grantedExtraMs: nonNegInt(s.grantedExtraMs),
      longestTurnMs: nonNegInt(s.longestTurnMs),
      longestTurnRound: Number.isFinite(longestRound) && longestRound > 0
        ? Math.round(longestRound) : null
    });
  }

  const currentIndex = Number(src.currentIndex);
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= seats.length) {
    return null;
  }
  const round = Number(src.round);
  if (!Number.isFinite(round) || round < 1) return null;

  const runningSinceRaw = src.runningSince;
  let runningSince = (runningSinceRaw === null || runningSinceRaw === undefined)
    ? null
    : Number(runningSinceRaw);
  if (runningSince !== null && !Number.isFinite(runningSince)) return null;
  // Invariant: runningSince is non-null iff the phase is TURN_RUNNING.
  if (src.phase === 'TURN_RUNNING' && runningSince === null) return null;
  if (src.phase !== 'TURN_RUNNING') runningSince = null;

  const createdAt = Number.isFinite(Number(src.createdAt)) ? Math.round(Number(src.createdAt)) : 0;
  const gameStartedAt = Number.isFinite(Number(src.gameStartedAt))
    ? Math.round(Number(src.gameStartedAt)) : createdAt;
  const endedAtRaw = Number(src.endedAt);
  let endedAt = Number.isFinite(endedAtRaw) && src.endedAt !== null ? Math.round(endedAtRaw) : null;

  // Cross-field coherence. A structurally valid save can still describe a state
  // the machine can never produce; restoring one verbatim strands the table in
  // it. Repair rather than reject, so a real game is never thrown away:
  //  • TURN_EXPIRED means the bank hit zero — a positive bank there would show a
  //    red "time expired" screen with time on the clock and no way to resume;
  //  • GAME_OVER with no `endedAt` makes the stats wall clock count up forever.
  if (src.phase === 'TURN_EXPIRED') {
    seats[currentIndex].bankMs = 0;
  }
  if (src.phase === 'GAME_OVER' && endedAt === null) {
    endedAt = gameStartedAt;
  }

  const seenRaw = Number(src.lastSeenNow);
  let lastSeenNow = (src.lastSeenNow === null || src.lastSeenNow === undefined
    || !Number.isFinite(seenRaw)) ? null : Math.round(seenRaw);
  if (runningSince === null) lastSeenNow = null;
  else if (lastSeenNow === null || lastSeenNow < runningSince) lastSeenNow = Math.round(runningSince);

  return {
    schemaVersion: SCHEMA_VERSION,
    phase: src.phase,
    createdAt,
    gameStartedAt,
    endedAt,
    round: Math.round(round),
    currentIndex,
    runningSince: runningSince === null ? null : Math.round(runningSince),
    lastSeenNow,
    turnCarryInMs: nonNegInt(src.turnCarryInMs),
    turnGrantedMs: nonNegInt(src.turnGrantedMs),
    turnCapped: src.turnCapped === true,
    turnUsedMs: nonNegInt(src.turnUsedMs),
    warnFired: src.warnFired === true,
    zeroFired: src.zeroFired === true || src.phase === 'TURN_EXPIRED',
    expiredDuringGap: src.expiredDuringGap === true,
    pendingGapMs: nonNegInt(src.pendingGapMs),
    settings: normalizeSettings(src.settings),
    seats,
    undoSnapshot: null,
    undoLabel: null
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Selectors
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The seat whose turn is current (or on deck).
 * @param {Game} game
 * @returns {Seat} A live reference into `game.seats`; treat as read-only.
 */
export function currentSeat(game) {
  assertGame(game);
  return game.seats[game.currentIndex];
}

/**
 * The seat that plays next, wrapping around the table. With two seats this is
 * always the other seat (13.1).
 * @param {Game} game
 * @returns {Seat} A live reference into `game.seats`; treat as read-only.
 */
export function nextSeat(game) {
  assertGame(game);
  return game.seats[(game.currentIndex + 1) % game.seats.length];
}

/**
 * Live remaining time for the current seat: the settled bank when stopped, the
 * bank minus the running segment when running. Never negative (R8.1, R8.4).
 * @param {Game} game
 * @param {number} now Epoch ms.
 * @returns {number} Integer ≥ 0.
 */
export function remainingMs(game, now) {
  assertGame(game);
  assertNow(now);
  const seat = game.seats[game.currentIndex];
  if (game.runningSince === null) return seat.bankMs;
  return Math.max(0, seat.bankMs - segmentElapsed(game, now));
}

/**
 * A named seat's bank: live for the seat whose clock is running, settled for
 * everyone else (R4.10).
 * @param {Game} game
 * @param {string} seatId
 * @param {number} now Epoch ms.
 * @returns {number} Integer ≥ 0; `0` for an unknown seat id.
 */
export function seatBankMs(game, seatId, now) {
  assertGame(game);
  assertNow(now);
  const index = game.seats.findIndex((s) => s.id === seatId);
  if (index < 0) return 0;
  if (index === game.currentIndex) return remainingMs(game, now);
  return game.seats[index].bankMs;
}

/**
 * Is a clock currently counting down?
 * @param {Game} game
 * @returns {boolean}
 */
export function isRunning(game) {
  assertGame(game);
  return game.phase === 'TURN_RUNNING';
}

/**
 * Is there an undo snapshot to restore? The single source of truth for the Undo
 * button's disabled state (R6.8).
 * @param {Game} game
 * @returns {boolean}
 */
export function canUndo(game) {
  assertGame(game);
  return game.undoSnapshot !== null && game.undoSnapshot !== undefined;
}

/**
 * Milliseconds until the current turn expires, for arming an exact `setTimeout`.
 * @param {Game} game
 * @param {number} now Epoch ms.
 * @returns {number|null} Integer ≥ 0, or `null` when no clock is running.
 */
export function msUntilExpiry(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'TURN_RUNNING') return null;
  return remainingMs(game, now);
}

/**
 * Milliseconds until the low-time warning is due, for arming a `setTimeout`.
 * @param {Game} game
 * @param {number} now Epoch ms.
 * @returns {number|null} Integer ≥ 0 (`0` meaning "due now"), or `null` when no
 *   warning can fire: not running, warnings disabled, or already fired.
 */
export function msUntilWarn(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'TURN_RUNNING') return null;
  if (game.warnFired || game.settings.warnSeconds === 0) return null;
  return Math.max(0, remainingMs(game, now) - warnMs(game.settings));
}

/**
 * The three numbers behind the composition sub-line (R4.9).
 * @param {Game} game
 * @returns {{allotmentMs: number, carryInMs: number, capped: boolean}} When the
 *   cap bit, `allotmentMs` is the post-cap bank the turn actually started with;
 *   otherwise it is the allotment that was granted.
 */
export function compositionParts(game) {
  assertGame(game);
  const afterGrant = game.turnCarryInMs + game.turnGrantedMs;
  return {
    allotmentMs: game.turnCapped ? afterGrant : game.turnGrantedMs,
    carryInMs: game.turnCarryInMs,
    capped: game.turnCapped === true
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Transitions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * T3 — start the current seat's turn: snapshot for undo, apply the grant and
 * the cap, reset the per-turn flags, and start the clock.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` unless the phase is
 *   `BETWEEN_TURNS`.
 */
export function startTurn(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'BETWEEN_TURNS') return errResult(game, ILLEGAL);

  const g = deepCopy(game);
  const seat = g.seats[g.currentIndex];
  snapshotInPlace(g, `start of ${seatLabel(seat)}'s turn — Round ${g.round}`);
  applyGrantInPlace(g);
  g.turnUsedMs = 0;
  g.warnFired = false;
  g.zeroFired = false;
  g.expiredDuringGap = false;
  g.pendingGapMs = 0;
  suppressUnreachableWarnInPlace(g);
  anchorInPlace(g, now);
  g.phase = 'TURN_RUNNING';

  // Defensive: a zero-length grant (impossible with the 0.1-minute minimum and
  // an enforced cap ≥ allotment) expires immediately, via the same path as tick.
  if (seat.bankMs === 0) {
    expireInPlace(g);
    return okResult(g, [
      { type: 'alert', kind: 'zero' },
      { type: 'wake', action: 'release' },
      { type: 'announce', level: 'assertive', text: `Time expired for ${seatLabel(seat)}.` },
      { type: 'focusPrimary' },
      { type: 'persist' }
    ]);
  }

  return okResult(g, [
    { type: 'wake', action: 'acquire' },
    {
      type: 'announce',
      level: 'polite',
      text: `Round ${g.round}, ${seatLabel(seat)}, ${speakDuration(seat.bankMs)}`
    },
    { type: 'focusPrimary' },
    { type: 'persist' }
  ]);
}

/**
 * T7/T8/T9 — end the current seat's turn: settle any running clock, snapshot
 * for undo, commit the turn's statistics, advance the seat and (on a wrap) the
 * round. Whatever remains in the bank rolls over untouched (R4.5).
 *
 * **The settle happens before the snapshot**, so the snapshot describes the
 * seat exactly as it stood at the instant END TURN was tapped: a seat that
 * ended a 3:00 turn showing 2:57 is snapshotted at 2:57, not at 3:00. Undoing a
 * mis-tap then hands back the turn, not the time already spent on it (R6.7).
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` outside `TURN_RUNNING`,
 *   `TURN_PAUSED` and `TURN_EXPIRED`.
 */
export function endTurn(game, now) {
  assertGame(game);
  assertNow(now);
  if (!['TURN_RUNNING', 'TURN_PAUSED', 'TURN_EXPIRED'].includes(game.phase)) {
    return errResult(game, ILLEGAL);
  }

  const g = deepCopy(game);
  const seat = g.seats[g.currentIndex];
  observeInPlace(g, now);

  if (g.phase === 'TURN_RUNNING' && g.runningSince !== null) {
    if (segmentElapsed(g, now) >= seat.bankMs) {
      // The tap landed at or past the true zero — inside the ≤225 ms window
      // before the expiry timeout, or on the frame a throttled background tab
      // catches up. The seat did run out, so R5.5's zero is counted here rather
      // than lost. No alert: the turn is over, and a beep after the fact is
      // noise, not information.
      expireInPlace(g);
    } else {
      settleInPlace(g, now);
      // Keep the anchor alive for the snapshot only: `runningSince` must stay
      // non-null while the snapshot's phase is TURN_RUNNING.
      anchorInPlace(g, now);
    }
  }

  snapshotInPlace(g, `end of ${seatLabel(seat)}'s turn — Round ${g.round}`);
  g.runningSince = null;
  g.lastSeenNow = null;

  seat.turns += 1;
  seat.totalUsedMs += g.turnUsedMs;
  if (g.turnUsedMs > seat.longestTurnMs) {
    seat.longestTurnMs = g.turnUsedMs;
    seat.longestTurnRound = g.round;
  }

  g.currentIndex = (g.currentIndex + 1) % g.seats.length;
  if (g.currentIndex === 0) g.round += 1;

  g.turnCarryInMs = 0;
  g.turnGrantedMs = 0;
  g.turnCapped = false;
  g.turnUsedMs = 0;
  g.warnFired = false;
  g.zeroFired = false;
  g.expiredDuringGap = false;
  g.pendingGapMs = 0;
  g.phase = 'BETWEEN_TURNS';

  const upNext = g.seats[g.currentIndex];
  return okResult(g, [
    { type: 'wake', action: 'release' },
    { type: 'announce', level: 'polite', text: `Round ${g.round}, ${seatLabel(upNext)}, up next` },
    { type: 'focusPrimary' },
    { type: 'persist' }
  ]);
}

/**
 * T4 — pause a running turn. Settles the elapsed segment so no time is lost or
 * gained, and takes **no** undo snapshot (a pause is not a turn transition).
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` unless running.
 */
export function pause(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'TURN_RUNNING') return errResult(game, ILLEGAL);

  const g = deepCopy(game);
  observeInPlace(g, now);
  settleInPlace(g, now);
  g.phase = 'TURN_PAUSED';
  return okResult(g, [
    { type: 'wake', action: 'release' },
    { type: 'focusPrimary' },
    { type: 'persist' }
  ]);
}

/**
 * T5 — resume a paused turn from its settled bank. Re-arming the alert timers
 * is the caller's job, driven by {@link msUntilExpiry} / {@link msUntilWarn}.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` unless paused — notably,
 *   `TURN_EXPIRED` is a hard stop and can never resume (R6.2, AC17).
 */
export function resume(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'TURN_PAUSED') return errResult(game, ILLEGAL);

  const g = deepCopy(game);
  anchorInPlace(g, now);
  g.phase = 'TURN_RUNNING';
  return okResult(g, [
    { type: 'wake', action: 'acquire' },
    { type: 'focusPrimary' },
    { type: 'persist' }
  ]);
}

/**
 * T10 — the zero override: grant one extra step of time to the expired seat.
 * The grant is **not** subject to the bank cap (R4.6/R6.5), is accumulated into
 * the seat's `grantedExtraMs` statistic, may be repeated, and leaves the game
 * in `TURN_PAUSED` so the table resumes deliberately. It takes no undo
 * snapshot: a grant is a real event, not a mis-tap.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` outside `TURN_EXPIRED`.
 */
export function grantExtra(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'TURN_EXPIRED') return errResult(game, ILLEGAL);

  const g = deepCopy(game);
  const seat = g.seats[g.currentIndex];
  const step = grantStepMs(g.settings);
  seat.bankMs += step;
  seat.grantedExtraMs += step;
  g.zeroFired = false;
  g.warnFired = false;
  suppressUnreachableWarnInPlace(g);
  g.expiredDuringGap = false;
  g.phase = 'TURN_PAUSED';
  g.runningSince = null;
  g.lastSeenNow = null;

  return okResult(g, [
    { type: 'announce', level: 'polite', text: `One minute added for ${seatLabel(seat)}` },
    { type: 'focusPrimary' },
    { type: 'persist' }
  ]);
}

/**
 * T11 — single-step undo of the last turn transition. Restores the snapshot
 * wholesale (seat, round, every bank, every counter, the phase) and consumes
 * it; there is no redo (R6.6, R6.7, 13.3).
 *
 * Two things are deliberately *not* rewound:
 *
 * 1. **Settings.** R6.6 scopes undo to turn transitions; a live settings edit
 *    made during the turn is a separate, deliberate act, and silently reverting
 *    it would also desynchronise the caller's audio, wake-lock and persisted
 *    settings from `game.settings`.
 * 2. **The monotonic clock high-water mark**, which describes the clock rather
 *    than the game.
 *
 * The restored running segment is re-anchored to `now`, so the seconds spent
 * noticing the mis-tap are not charged (R6.7). Because {@link endTurn} settles
 * *before* it snapshots, the time the seat had actually used when it tapped END
 * TURN stays used: undoing a turn that ended showing 2:57 comes back at 2:57.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'NO_SNAPSHOT'` when nothing can be undone,
 *   `'ILLEGAL_TRANSITION'` from `GAME_OVER`.
 */
export function undo(game, now) {
  assertGame(game);
  assertNow(now);
  if (!PLAYING.includes(game.phase)) return errResult(game, ILLEGAL);
  if (!canUndo(game)) return errResult(game, NO_SNAPSHOT);

  const label = game.undoLabel;
  const restored = deepCopy(game.undoSnapshot);
  restored.undoSnapshot = null;
  restored.undoLabel = null;
  restored.settings = deepCopy(game.settings);
  restored.lastSeenNow = null;
  if (restored.phase === 'TURN_RUNNING') {
    anchorInPlace(restored, now);
    // The live settings may have moved the warning threshold since the snapshot
    // was taken; apply the same suppressing-only rule updateSettings uses.
    if (restored.settings.warnSeconds === 0
      || remainingMs(restored, now) <= warnMs(restored.settings)) {
      restored.warnFired = true;
    }
  }

  return okResult(restored, [
    { type: 'toast', text: `Undid: ${label}`, ms: TOAST_MS },
    { type: 'wake', action: restored.phase === 'TURN_RUNNING' ? 'acquire' : 'release' },
    { type: 'focusPrimary' },
    { type: 'persist' }
  ]);
}

/**
 * T6 + R8.6/R8.7 — the pure evaluation step: detect expiry and any alert that
 * has come due. Safe to call at any rate from any phase; it accumulates
 * nothing, so calling it once or a thousand times over the same interval gives
 * bit-identical results.
 *
 * **Non-monotonic time (R8.4).** `now` can move backwards: an NTP correction, a
 * DST change on a device whose clock is not UTC-stable, or a player editing the
 * clock. The rule, applied here and nowhere else:
 *
 * > A backwards jump never gifts time. The segment that has already elapsed —
 * > measured against the highest reading seen since the anchor was set, with
 * > the delta clamped at 0 so it can never be a credit — is settled into the
 * > bank *first*, and only then is the anchor moved to `now`. Time that has
 * > been settled into a bank is never refunded by any later clock movement.
 *
 * The high-water mark is only as fresh as the last result the caller kept, so
 * `tick` returns an updated game even when `changed` is `false`: callers should
 * adopt `result.game` from every tick (the no-op result is otherwise identical,
 * and carries no effects, so nothing is persisted or re-rendered for it). A
 * caller that instead passes an already-monotonic `now` — `Math.max` of the
 * previous reading and `Date.now()` — makes the guard unreachable, which is the
 * belt-and-braces arrangement this engine is designed for.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `changed: false` with no effects when nothing is due (the
 *   returned game may still carry an advanced high-water mark).
 */
export function tick(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'TURN_RUNNING' || game.runningSince === null) return noopResult(game);

  // R8.4: settle what has already elapsed *before* re-anchoring, so a backwards
  // clock cannot hand the running segment back.
  let base = game;
  let rewound = false;
  if (now < game.runningSince) {
    const g = deepCopy(game);
    settleInPlace(g, now); // measured to the high-water mark, never to `now`
    anchorInPlace(g, now);
    base = g;
    rewound = true;
  }

  const seat = base.seats[base.currentIndex];
  const rem = seat.bankMs - segmentElapsed(base, now);

  if (rem <= 0) {
    const g = rewound ? base : deepCopy(base);
    observeInPlace(g, now);
    const counted = expireInPlace(g);
    /** @type {Effect[]} */
    const effects = [];
    if (counted) {
      effects.push(
        { type: 'alert', kind: 'zero' },
        { type: 'wake', action: 'release' },
        { type: 'announce', level: 'assertive', text: `Time expired for ${seatLabel(seat)}.` },
        { type: 'focusPrimary' }
      );
    } else {
      effects.push({ type: 'wake', action: 'release' }, { type: 'focusPrimary' });
    }
    effects.push({ type: 'persist' });
    return okResult(g, effects);
  }

  if (!base.warnFired && base.settings.warnSeconds > 0 && rem <= warnMs(base.settings)) {
    const g = rewound ? base : deepCopy(base);
    observeInPlace(g, now);
    g.warnFired = true;
    return okResult(g, [
      { type: 'alert', kind: 'warn' },
      {
        type: 'announce',
        level: 'polite',
        text: `${formatRemaining(rem)} remaining for ${seatLabel(seat)}`
      },
      { type: 'persist' }
    ]);
  }

  // A rewind settled real time into the bank, so it is a durable change.
  if (rewound) return okResult(base, [{ type: 'persist' }]);

  // Nothing is due. Advance the high-water mark only: no effects, no `changed`,
  // nothing for the caller to persist or re-render.
  if (segmentHighWater(game) >= Math.round(now)) return noopResult(game);
  const observed = deepCopy(game);
  observeInPlace(observed, now);
  return { game: observed, effects: [], error: null, changed: false };
}

/**
 * T15 / R10.6 / R10.8 — the only function that may change a loaded game before
 * it is first rendered.
 *
 * The clock keeps running across the gap: a locked phone or a closed tab does
 * not stop the turn at the table, so the honest accounting is that the time
 * elapsed. A gap longer than {@link GAP_BANNER_THRESHOLD_MS} raises the Restore
 * banner via `pendingGapMs` (R10.7). Deliberately emits **no** `alert` effect:
 * audio is not unlocked on load and a beep on page load is hostile; the red
 * surface carries the news.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `changed: false` for every non-running phase (R10.8).
 */
export function reconcileOnLoad(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'TURN_RUNNING' || game.runningSince === null) {
    if (game.pendingGapMs === 0) return noopResult(game);
    const cleared = deepCopy(game);
    cleared.pendingGapMs = 0;
    return okResult(cleared, [{ type: 'persist' }]);
  }

  const g = deepCopy(game);
  const seat = g.seats[g.currentIndex];
  // Measured to the later of `now` and the last reading this segment saw, so a
  // clock that moved backwards while the app was closed cannot wipe out play
  // the app had already observed (R8.4). Re-anchoring to `now` afterwards is
  // still correct: the table experiences the re-traversed interval as new time.
  const gap = segmentElapsed(g, now);
  const consumed = Math.min(gap, seat.bankMs);
  g.turnUsedMs += consumed;
  const newBank = seat.bankMs - gap;

  /** @type {Effect[]} */
  const effects = [];
  if (newBank > 0) {
    seat.bankMs = newBank;
    anchorInPlace(g, now);
    g.phase = 'TURN_RUNNING';
    g.expiredDuringGap = false;
  } else {
    seat.bankMs = 0;
    g.runningSince = null;
    g.lastSeenNow = null;
    g.phase = 'TURN_EXPIRED';
    seat.zeroCount += 1;
    g.zeroFired = true;
    g.expiredDuringGap = true;
    effects.push({
      type: 'announce',
      level: 'assertive',
      text: `Time expired for ${seatLabel(seat)}.`
    });
  }
  g.pendingGapMs = gap > GAP_BANNER_THRESHOLD_MS ? gap : 0;

  effects.push({ type: 'persist' });
  return okResult(g, effects);
}

/**
 * R10.7 — the gap safety valve: give back exactly the time that elapsed while
 * the app was closed, through the grant mechanism, so the stats record it
 * honestly as granted rather than silently rewriting history (§9.5).
 * `turnUsedMs` is intentionally **not** reduced; only `zeroCount` is un-counted,
 * and only when the gap itself caused the expiry.
 *
 * The banner is dismissible and survives until a turn transition, so the clock
 * is usually still running when Restore is tapped — after a reload the turn
 * carries on at the table. The running segment is therefore settled *first*:
 * the restore gives back the gap, never the play that happened after it.
 * A 3:30 turn that ran 45 s with the banner up lands on 3:30 − 0:45 + 1:30.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` when no gap is pending or the
 *   game is not in a playing phase.
 */
export function restoreGap(game, now) {
  assertGame(game);
  assertNow(now);
  // Only a phase that can actually hold an open turn may be restored into one.
  // `pendingGapMs` is set by `reconcileOnLoad` alone and cleared by every turn
  // transition, so this is unreachable today — but without it a future caller
  // could resurrect a finished game into TURN_PAUSED, or open a turn from
  // BETWEEN_TURNS whose allotment was never granted (m7).
  if (!['TURN_RUNNING', 'TURN_PAUSED', 'TURN_EXPIRED'].includes(game.phase)) {
    return errResult(game, ILLEGAL);
  }
  if (!(game.pendingGapMs > 0)) return errResult(game, ILLEGAL);

  const g = deepCopy(game);
  const seat = g.seats[g.currentIndex];
  const gap = g.pendingGapMs;
  observeInPlace(g, now);
  settleInPlace(g, now); // a no-op when the gap already expired the turn
  seat.bankMs += gap;
  seat.grantedExtraMs += gap;
  if (g.expiredDuringGap) {
    seat.zeroCount = Math.max(0, seat.zeroCount - 1);
    g.expiredDuringGap = false;
    g.zeroFired = false;
  }
  g.phase = 'TURN_PAUSED';
  g.runningSince = null;
  g.lastSeenNow = null;
  g.pendingGapMs = 0;
  // `warnFired` is deliberately left alone: an alert fires at most once per
  // turn (R8.7), and a restore does not begin a new turn.

  return okResult(g, [
    { type: 'toast', text: `Restored ${formatMinutes(gap)}`, ms: TOAST_MS },
    { type: 'focusPrimary' },
    { type: 'persist' }
  ]);
}

/**
 * Dismiss the gap banner without giving the time back (R10.7).
 *
 * @param {Game} game Never mutated.
 * @returns {Result} A no-op when no banner is showing.
 */
export function dismissGap(game) {
  assertGame(game);
  if (!(game.pendingGapMs > 0)) return noopResult(game);
  const g = deepCopy(game);
  g.pendingGapMs = 0;
  return okResult(g, [{ type: 'persist' }]);
}

/**
 * R5.3 — live settings edit. Allotment and cap changes take effect at the
 * **next** turn start, never mid-turn, because the grant has already been
 * applied to the running bank. A cap patched below the allotment is raised to
 * the allotment rather than rejected, so a live edit can never deadlock.
 *
 * `warnSeconds` applies to the current turn immediately, but only in the
 * suppressing direction: a threshold now above the remaining time is marked
 * fired, and a warning already fired this turn never fires twice.
 *
 * @param {Game} game Never mutated.
 * @param {Partial<Settings>} patch Fields to merge; unknown fields are ignored.
 * @param {number} now Epoch ms.
 * @returns {Result}
 */
export function updateSettings(game, patch, now) {
  assertGame(game);
  assertNow(now);
  if (patch !== null && typeof patch !== 'object') {
    throw new TypeError('updateSettings: expected a settings patch object');
  }

  const g = deepCopy(game);
  observeInPlace(g, now);
  const merged = normalizeSettings({ ...g.settings, ...(patch ?? {}) });
  if (merged.bankCapEnabled && merged.bankCapMinutes < merged.allotmentMinutes) {
    merged.bankCapMinutes = merged.allotmentMinutes;
  }
  g.settings = merged;

  if (g.phase === 'TURN_RUNNING' || g.phase === 'TURN_PAUSED') {
    const rem = remainingMs(g, now);
    if (merged.warnSeconds === 0 || rem <= warnMs(merged)) g.warnFired = true;
  }

  return okResult(g, [{ type: 'persist' }]);
}

/**
 * T12 — end the game. Settles any running clock and commits the in-progress
 * turn exactly as {@link endTurn} would, except that `turns` increments only
 * when the turn actually consumed time (§9.6) — otherwise ending from
 * `BETWEEN_TURNS` would invent a zero-length turn and break `avg = total/turns`.
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` from `GAME_OVER`.
 */
export function endGame(game, now) {
  assertGame(game);
  assertNow(now);
  if (!PLAYING.includes(game.phase)) return errResult(game, ILLEGAL);

  const g = deepCopy(game);
  const seat = g.seats[g.currentIndex];
  observeInPlace(g, now);
  settleInPlace(g, now);

  if (g.turnUsedMs > 0) {
    seat.turns += 1;
    seat.totalUsedMs += g.turnUsedMs;
    if (g.turnUsedMs > seat.longestTurnMs) {
      seat.longestTurnMs = g.turnUsedMs;
      seat.longestTurnRound = g.round;
    }
    g.turnUsedMs = 0;
  }

  g.phase = 'GAME_OVER';
  g.endedAt = Math.round(now);
  g.runningSince = null;
  g.lastSeenNow = null;
  g.undoSnapshot = null;
  g.undoLabel = null;
  g.pendingGapMs = 0;
  g.expiredDuringGap = false;

  return okResult(g, [
    { type: 'wake', action: 'release' },
    { type: 'persist' }
  ]);
}

/**
 * T13 — rematch: the same roster, order, first player and settings, with every
 * bank and every statistic reset and the round back to 1. No undo snapshot
 * survives (R6.8).
 *
 * @param {Game} game Never mutated.
 * @param {number} now Epoch ms.
 * @returns {Result} `error: 'ILLEGAL_TRANSITION'` unless the phase is
 *   `GAME_OVER`.
 */
export function rematch(game, now) {
  assertGame(game);
  assertNow(now);
  if (game.phase !== 'GAME_OVER') return errResult(game, ILLEGAL);

  const at = Math.round(now);
  const g = deepCopy(game);
  g.phase = 'BETWEEN_TURNS';
  g.gameStartedAt = at;
  g.endedAt = null;
  g.round = 1;
  g.currentIndex = 0;
  g.runningSince = null;
  g.lastSeenNow = null;
  g.turnCarryInMs = 0;
  g.turnGrantedMs = 0;
  g.turnCapped = false;
  g.turnUsedMs = 0;
  g.warnFired = false;
  g.zeroFired = false;
  g.expiredDuringGap = false;
  g.pendingGapMs = 0;
  g.undoSnapshot = null;
  g.undoLabel = null;
  g.seats = g.seats.map((s) => ({
    ...s,
    bankMs: 0,
    turns: 0,
    totalUsedMs: 0,
    zeroCount: 0,
    grantedExtraMs: 0,
    longestTurnMs: 0,
    longestTurnRound: null
  }));

  return okResult(g, [{ type: 'persist' }]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Statistics
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} StatsRow
 * @property {string} seatId
 * @property {number} seatNumber
 * @property {string} name     The faction's name.
 * @property {string} nickname The player's name, or `''`.
 * @property {string} label    Nickname when there is one, else the faction.
 * @property {string} glyph
 * @property {string} colorHex
 * @property {string} fgHex
 * @property {number} turns
 * @property {number} totalUsedMs
 * @property {number|null} avgPerTurnMs `null` at zero turns (UI renders "—").
 * @property {number} zeroCount
 * @property {number} grantedExtraMs
 * @property {number} bankLeftMs
 */

/**
 * @typedef {object} Stats
 * @property {number} rounds
 * @property {number} wallClockMs
 * @property {number} totalTrackedMs
 * @property {StatsRow[]} rows In play order.
 * @property {{ms: number, seatName: string, round: number|null}|null} longest
 */

/**
 * Build the statistics view from the stored per-seat counters (R5.5) — never
 * re-derived from a turn log, because there is no log.
 *
 * The in-progress turn's usage is included in `totalTrackedMs` (live while the
 * clock runs), so the total never dips when a turn is paused mid-flight.
 *
 * @param {Game} game
 * @param {number} now Epoch ms.
 * @returns {Stats}
 */
export function buildStats(game, now) {
  assertGame(game);
  assertNow(now);

  const inProgressUsed = PLAYING.includes(game.phase)
    ? game.turnUsedMs + (game.runningSince === null
      ? 0
      : Math.min(segmentElapsed(game, now), game.seats[game.currentIndex].bankMs))
    : 0;

  const rows = game.seats.map((seat) => ({
    seatId: seat.id,
    seatNumber: seat.seatNumber,
    name: seat.name,
    nickname: seat.nickname,
    label: seatLabel(seat),
    factionId: seat.factionId,
    glyph: seat.glyph,
    colorHex: seat.colorHex,
    fgHex: seat.fgHex,
    turns: seat.turns,
    totalUsedMs: seat.totalUsedMs,
    avgPerTurnMs: seat.turns > 0 ? seat.totalUsedMs / seat.turns : null,
    zeroCount: seat.zeroCount,
    grantedExtraMs: seat.grantedExtraMs,
    bankLeftMs: seatBankMs(game, seat.id, now)
  }));

  /** @type {{ms: number, seatName: string, round: number|null}|null} */
  let longest = null;
  for (const seat of game.seats) {
    if (seat.longestTurnMs > 0 && (longest === null || seat.longestTurnMs > longest.ms)) {
      longest = { ms: seat.longestTurnMs, seatName: seatLabel(seat), round: seat.longestTurnRound };
    }
  }

  const endedAt = game.endedAt === null ? now : game.endedAt;
  return {
    // The round the game was in when it ended, not the count of completed
    // passes. A game abandoned in its first round reports 1, because a round
    // that was played in — however briefly — is a round that happened.
    rounds: Math.max(1, game.round),
    wallClockMs: Math.max(0, Math.round(endedAt - game.gameStartedAt)),
    totalTrackedMs: game.seats.reduce((sum, s) => sum + s.totalUsedMs, 0) + inProgressUsed,
    rows,
    longest
  };
}

/**
 * Render the statistics as the fixed plain-text block that **Copy summary**
 * puts on the clipboard (R11.15).
 *
 * @param {Game} game
 * @param {number} now Epoch ms.
 * @returns {string} A multi-line block; no trailing newline.
 */
export function buildSummaryText(game, now) {
  const stats = buildStats(game, now);
  // A nicknamed seat prints as "Anthony (Marquise de Cat)": the summary is
  // pasted into a chat where the faction is the half everyone recognizes.
  const nameOf = (row) => (row.nickname ? `${row.nickname} (${row.name})` : row.name);
  const width = stats.rows.reduce((w, r) => Math.max(w, nameOf(r).length), 0);
  const lines = [
    `Root Turn Timer — ${stats.rounds} round${stats.rounds === 1 ? '' : 's'}, `
    + `${formatElapsed(stats.wallClockMs)} total`
  ];
  for (const row of stats.rows) {
    lines.push(
      `${nameOf(row).padEnd(width)}  ${row.turns} turns  `
      + `${formatElapsed(row.totalUsedMs)} used  `
      + `${row.avgPerTurnMs === null ? '—' : formatElapsed(row.avgPerTurnMs)} avg  `
      + `${formatRemaining(row.bankLeftMs)} left`
    );
  }
  lines.push(stats.longest === null
    ? 'Longest turn: —'
    : `Longest turn: ${formatElapsed(stats.longest.ms)} — ${stats.longest.seatName}`
      + `${stats.longest.round === null ? '' : ` (round ${stats.longest.round})`}`);
  return lines.join('\n');
}
