/**
 * @file Unit tests for the Root Turn Timer engine, faction data, and storage.
 *
 * Everything runs against a fake clock — a plain incrementing number — because
 * the engine takes `now` as a parameter everywhere. No real timers, no fake
 * timer library, no dependencies. Run with `node --test tests/`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as E from '../js/engine.js';
import * as F from '../js/factions.js';
import * as S from '../js/storage.js';

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures and helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Fake epoch anchor. Every test derives its timestamps from this. */
const T0 = 1_700_000_000_000;

const MIN = 60_000;
const SEC = 1000;

/**
 * Build N faction seat specs from the top of the roster.
 * @param {number} n
 * @returns {import('../js/engine.js').SeatSpec[]}
 */
function specs(n) {
  return F.FACTIONS.slice(0, n).map((f) => ({ factionId: f.id, nickname: '' }));
}

/**
 * Create a game with N seats and optional settings overrides.
 * @param {number} [n]
 * @param {object} [settings]
 * @param {number} [now]
 */
function newGame(n = 4, settings = {}, now = T0) {
  return E.createGame({
    seatSpecs: specs(n),
    settings: { ...E.DEFAULT_SETTINGS, ...settings },
    now
  });
}

/**
 * Assert a Result succeeded and hand back the new game.
 * @param {import('../js/engine.js').Result} res
 */
function ok(res) {
  assert.equal(res.error, null, `expected success, got error ${res.error}`);
  return res.game;
}

/** Collect the `type` of every effect in a Result. */
const effectTypes = (res) => res.effects.map((e) => e.type);

/** Deterministic PRNG (mulberry32) so shuffles are reproducible. */
function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Recursively freeze a value so any in-place mutation throws in strict mode. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Play one complete turn for the current seat: start, then end after `usedMs`.
 * @param {import('../js/engine.js').Game} game
 * @param {number} at Epoch ms at which the turn starts.
 * @param {number} usedMs
 */
function playTurn(game, at, usedMs) {
  const started = ok(E.startTurn(game, at));
  return ok(E.endTurn(started, at + usedMs));
}

/** Every millisecond field on a seat that must stay an integer. */
const SEAT_MS_FIELDS = ['bankMs', 'turns', 'totalUsedMs', 'zeroCount', 'grantedExtraMs', 'longestTurnMs'];
/** Every millisecond field on a game that must stay an integer. */
const GAME_MS_FIELDS = ['turnCarryInMs', 'turnGrantedMs', 'turnUsedMs', 'pendingGapMs', 'round', 'currentIndex'];

/** Assert the structural invariants that must hold after every transition. */
function assertInvariants(game) {
  assert.ok(game.seats.length >= E.MIN_SEATS && game.seats.length <= E.MAX_SEATS);
  assert.ok(E.PHASES.includes(game.phase));
  assert.equal(game.runningSince !== null, game.phase === 'TURN_RUNNING',
    'runningSince must be non-null iff TURN_RUNNING');
  assert.equal(game.lastSeenNow !== null && game.lastSeenNow !== undefined,
    game.runningSince !== null,
    'the clock high-water mark lives exactly as long as the running anchor');
  if (game.runningSince !== null) {
    assert.ok(Number.isInteger(game.lastSeenNow) && game.lastSeenNow >= game.runningSince,
      'the high-water mark can never precede the anchor it measures from');
  }
  assert.ok(game.currentIndex >= 0 && game.currentIndex < game.seats.length);
  assert.ok(game.undoSnapshot === null || game.undoSnapshot.undoSnapshot === null,
    'undo snapshots must never nest');
  for (const field of GAME_MS_FIELDS) {
    assert.ok(Number.isInteger(game[field]), `${field} must be an integer, got ${game[field]}`);
    assert.ok(game[field] >= 0, `${field} must be non-negative`);
  }
  const ids = new Set();
  const colors = new Set();
  const factions = new Set();
  for (const seat of game.seats) {
    for (const field of SEAT_MS_FIELDS) {
      assert.ok(Number.isInteger(seat[field]), `seat.${field} must be an integer, got ${seat[field]}`);
      assert.ok(seat[field] >= 0, `seat.${field} must be non-negative`);
    }
    assert.ok(!ids.has(seat.id), 'seat ids must be unique');
    ids.add(seat.id);
    assert.ok(!colors.has(seat.colorHex), 'seat colors must be unique');
    colors.add(seat.colorHex);
    if (seat.factionId !== null) {
      assert.ok(!factions.has(seat.factionId), 'faction ids must be unique');
      factions.add(seat.factionId);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The conservation law
//
// Every millisecond in the game came from somewhere and is somewhere. The left
// side of the law is what the game currently holds; the right side is what was
// ever put into it, minus what the cap was entitled to refuse. Both sides are
// computed from public state, and the right side's allotment terms are
// re-derived from R4.3 by the harness rather than read back out of the engine,
// so a grant that misbehaves cannot balance its own books.
// ─────────────────────────────────────────────────────────────────────────────

/** LHS: every millisecond the game still holds or has recorded as spent. */
function timeHeld(game) {
  return game.seats.reduce((sum, s) => sum + s.bankMs + s.totalUsedMs, 0) + game.turnUsedMs;
}

/** RHS term: every millisecond injected by the zero override or a gap restore. */
function extraGranted(game) {
  return game.seats.reduce((sum, s) => sum + s.grantedExtraMs, 0);
}

/**
 * Time the engine considers spent, including the segment currently running.
 * Measured to the later of `now` and the segment's high-water mark, which is
 * how the engine itself measures a running segment (R8.4).
 */
function timeSpent(game, now) {
  let live = 0;
  if (game.runningSince !== null) {
    const at = Math.max(now, game.lastSeenNow ?? game.runningSince, game.runningSince);
    live = Math.min(Math.round(at - game.runningSince), game.seats[game.currentIndex].bankMs);
  }
  return game.seats.reduce((sum, s) => sum + s.totalUsedMs, 0) + game.turnUsedMs + live;
}

/**
 * What R4.3 promises a start-of-turn grant will do, derived from the settings
 * and the carry-in alone: one whole allotment is granted, and the cap may
 * refuse whatever part of it would push the bank past the cap — but never any
 * part of the carry-in the seat already had.
 * @param {import('../js/engine.js').Game} game
 */
function expectedGrant(game) {
  const carryIn = E.currentSeat(game).bankMs;
  const allotment = E.allotmentMs(game.settings);
  const ceiling = game.settings.bankCapEnabled
    ? Math.max(E.bankCapMs(game.settings), carryIn)
    : Number.POSITIVE_INFINITY;
  const after = Math.min(carryIn + allotment, ceiling);
  return { carryIn, allotment, forfeited: carryIn + allotment - after, after };
}

// ─────────────────────────────────────────────────────────────────────────────
// factions
// ─────────────────────────────────────────────────────────────────────────────

describe('factions', () => {
  // These tests deliberately assert INVARIANTS over whatever the roster happens
  // to contain, never a second copy of the roster. A test that says
  // `getFaction(6).colorHex === '#0E9AAE'` cannot catch a bug — the only way to
  // fail it is to legitimately change the data, which is not a regression.
  // Anything that must hold for *every* entry, or that describes how a function
  // behaves, belongs here; specific colors, names and ids do not.

  it('factions: the roster is frozen and every id is a unique positive integer', () => {
    // Ids key saved games, so uniqueness and shape matter; the specific numbers
    // and the roster size are the author's to change freely.
    assert.ok(Object.isFrozen(F.FACTIONS));
    assert.ok(F.FACTIONS.length >= 2, 'a game needs at least two seats to choose from');
    for (const f of F.FACTIONS) {
      assert.ok(Object.isFrozen(f), `${f.name} entry frozen`);
      assert.ok(Number.isInteger(f.id) && f.id > 0, `${f.name} id`);
    }
    const ids = F.FACTIONS.map((f) => f.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate faction id');
  });

  it('getFaction: returns the entry for a known id and null for anything else', () => {
    // Driven off the data, so it keeps testing the lookup rather than the roster.
    for (const f of F.FACTIONS) assert.equal(F.getFaction(f.id), f);
    const unknown = Math.max(...F.FACTIONS.map((x) => x.id)) + 1;
    assert.equal(F.getFaction(unknown), null);
    assert.equal(F.getFaction(0), null);
    assert.equal(F.getFaction(-1), null);
    assert.equal(F.getFaction('1'), null, 'a numeric string is not an id');
    assert.equal(F.getFaction(null), null);
    assert.equal(F.getFaction(undefined), null);
    assert.equal(F.getFaction(NaN), null);
    assert.equal(F.getFaction(Infinity), null);
  });

  it('factions: every entry is well formed', () => {
    for (const f of F.FACTIONS) {
      assert.equal(typeof f.name, 'string');
      assert.ok(f.name.length > 0, `${f.name} name`);
      assert.ok(f.colorName.length > 0, `${f.name} colorName`);
      assert.ok(f.box.length > 0, `${f.name} box`);
      assert.equal(f.glyph.length, 2, `${f.name} glyph is exactly two characters`);
      assert.match(f.colorHex, /^#[0-9A-F]{6}$/, `${f.name} colorHex`);
      assert.ok(Number.isInteger(f.reach) && f.reach > 0, `${f.name} reach`);
      assert.equal(typeof f.vagabond, 'boolean', `${f.name} vagabond flag`);
    }
  });

  it('factions: names and glyphs are unique, colors need not be', () => {
    // Two seats with the same glyph or name are indistinguishable in the UI.
    // A shared colorHex is allowed on purpose (Vagabond (2) and Knaves of the
    // Deepwood) because those two never sit in the same game.
    for (const key of ['name', 'glyph']) {
      const values = F.FACTIONS.map((f) => f[key]);
      assert.equal(new Set(values).size, values.length, `duplicate faction ${key}`);
    }
  });

  it('readableOn: derives a label that is a readable shade of its own color', () => {
    // The point of deriving fgHex is that it can never fall out of contrast, and
    // that the label keeps the faction's hue instead of going flat black/white.
    for (const f of F.FACTIONS) {
      assert.equal(f.fgHex, F.readableOn(f.colorHex), `${f.name}: fgHex is derived, not hand-set`);
      assert.ok(
        F.contrastRatio(f.colorHex, f.fgHex) >= F.FG_CONTRAST_TARGET - 0.1,
        `${f.name}: ${f.fgHex} on ${f.colorHex} misses FG_CONTRAST_TARGET`
      );
      assert.notEqual(f.fgHex, '#000000', `${f.name}: a label should keep some of its hue`);
      assert.notEqual(f.fgHex, '#FFFFFF', `${f.name}: a label should keep some of its hue`);
    }
  });

  it('readableOn: is pure, and handles the extremes of the color space', () => {
    // Properties that must hold for any input, including colors no faction uses.
    const samples = ['#000000', '#FFFFFF', '#808080', '#767676', '#FF0000', '#00FF00',
      '#0000FF', '#123456', '#F6B3B0', '#010203', '#FEFEFE'];
    for (const hex of samples) {
      const once = F.readableOn(hex);
      assert.equal(F.readableOn(hex), once, `${hex}: same input, same output`);
      assert.match(once, /^#[0-9A-F]{6}$/, `${hex}: well-formed result`);
      assert.ok(F.contrastRatio(hex, once) > 1.5,
        `${hex}: the label must be distinguishable from its ground`);
    }
    // Mid-grey is the hardest case in the color space: neither direction has much
    // headroom. The bar is the module's own target, whatever it is tuned to.
    for (const hard of ['#767676', '#808080', '#7A7A7A']) {
      assert.ok(
        F.contrastRatio(hard, F.readableOn(hard)) >= F.FG_CONTRAST_TARGET - 0.1,
        `${hard}: even the worst case must reach FG_CONTRAST_TARGET`
      );
    }
  });

  it('contrastRatio: matches the WCAG definition at its known anchor points', () => {
    // Not a mirror of our data: these three values are fixed by the spec itself.
    assert.equal(Math.round(F.contrastRatio('#000000', '#FFFFFF') * 100) / 100, 21);
    assert.equal(F.contrastRatio('#123456', '#123456'), 1);
    assert.equal(F.contrastRatio('#FF0000', '#00FF00'), F.contrastRatio('#00FF00', '#FF0000'),
      'the ratio is symmetric');
  });

  it('factions: exactly two entries are flagged as Vagabonds', () => {
    // The engine's reach discount is defined in terms of this flag, so the count
    // is a real structural dependency rather than a restatement of the roster.
    assert.equal(F.FACTIONS.filter((f) => f.vagabond).length, 2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// reach
// ─────────────────────────────────────────────────────────────────────────────

/** Faction id by name, so the reach tests read like the rulebook. */
const idOf = (name) => F.FACTIONS.find((f) => f.name === name).id;

describe('reach', () => {
  it('reach: adding a seat raises the total by exactly that faction\'s reach', () => {
    // Stated as a property so retuning any faction\'s reach cannot break it: what
    // is being tested is that the sum accumulates, not what the numbers are.
    const nonVagabonds = F.FACTIONS.filter((f) => !f.vagabond);
    let picked = [];
    let running = 0;
    for (const f of nonVagabonds.slice(0, 6)) {
      picked = [...picked, f.id];
      running += f.reach;
      assert.equal(E.reachTotal(picked), running, `after adding ${f.name}`);
    }
    // Order must not matter for a roster with no Vagabond in it.
    assert.equal(E.reachTotal([...picked].reverse()), running);
    assert.equal(E.reachTotal([]), 0);
    assert.equal(E.reachTotal(null), 0);
    assert.equal(E.reachTotal('nonsense'), 0);
  });

  it('reach: unset and unknown seats contribute nothing', () => {
    const one = F.FACTIONS.find((f) => !f.vagabond);
    assert.equal(E.reachTotal([one.id, null, undefined, 99999, 'x', NaN, {}]), one.reach);
  });

  it('reach: the first Vagabond scores 5 and every further Vagabond scores 2', () => {
    assert.equal(E.reachTotal([idOf('Vagabond')]), 5);
    assert.equal(E.reachTotal([idOf('Vagabond (2)')]), 5,
      'a lone Vagabond (2) is still the first Vagabond in the game');
    assert.equal(E.reachTotal([idOf('Vagabond'), idOf('Vagabond (2)')]), 7);
    assert.equal(E.reachTotal([idOf('Vagabond (2)'), idOf('Vagabond')]), 7,
      'order of appearance decides, not which entry it is');
    // The discount is a rule, so state it as one: a second Vagabond adds
    // EXTRA_VAGABOND_REACH rather than its own reach, whatever either is.
    const [vb1, vb2] = F.FACTIONS.filter((f) => f.vagabond);
    assert.equal(E.reachTotal([vb1.id, vb2.id]), vb1.reach + E.EXTRA_VAGABOND_REACH);
    const others = F.FACTIONS.filter((f) => !f.vagabond).slice(0, 2);
    const base = others.reduce((sum, f) => sum + f.reach, 0);
    assert.equal(
      E.reachTotal([...others.map((f) => f.id), vb1.id, vb2.id]),
      base + vb1.reach + E.EXTRA_VAGABOND_REACH,
      'a full table with both Vagabonds discounts only the second'
    );
  });

  it('reach: every player-count threshold is the published minimum', () => {
    // This one IS a hardcoded table, deliberately. Unlike the roster, these
    // numbers are an external rule published by the game, not our data — pinning
    // them catches a typo, and they are not ours to retune. Everything else in
    // this file tests behaviour instead.
    assert.deepEqual(E.REACH_MINIMUMS, { 2: 17, 3: 18, 4: 21, 5: 25, 6: 28 });
    assert.equal(E.recommendedReach(2), 17);
    assert.equal(E.recommendedReach(3), 18);
    assert.equal(E.recommendedReach(4), 21);
    assert.equal(E.recommendedReach(5), 25);
    assert.equal(E.recommendedReach(6), 28);
    assert.equal(E.recommendedReach(1), null);
    assert.equal(E.recommendedReach(7), null);
    assert.equal(E.recommendedReach('4'), 21, 'numeric strings are coerced, not rejected');
    assert.equal(E.recommendedReach(4.5), null);
  });

  it('reach: the assessment flags a shortfall without ever blocking', () => {
    // 10 + 7 + 2 + 3 = 22, one over the 21 recommended for four players.
    const fine = [idOf('Marquise de Cat'), idOf('Eyrie Dynasties'),
      idOf('Lizard Cult'), idOf('Woodland Alliance')];
    const a = E.reachAssessment(fine);
    assert.equal(a.total, 22);
    assert.equal(a.recommended, 21);
    assert.equal(a.shortfall, 0);
    assert.equal(a.low, false);
    assert.equal(a.complete, true);

    const b = E.reachAssessment([idOf('Woodland Alliance'), idOf('Corvid Conspiracy'),
      idOf('Lizard Cult'), idOf('Twilight Council')]);
    assert.equal(b.total, 12);
    assert.equal(b.recommended, 21);
    assert.equal(b.shortfall, 9);
    assert.equal(b.low, true);
    assert.equal(b.playerCount, 4);
  });

  it('reach: an unfinished roster reports a subtotal and never warns', () => {
    const a = E.reachAssessment([idOf('Lizard Cult'), null, null, null]);
    assert.equal(a.total, 2);
    assert.equal(a.complete, false);
    assert.equal(a.low, false, 'a half-built roster must not cry wolf');
    assert.equal(a.recommended, 21);
    assert.equal(E.reachAssessment([]).recommended, null);
    assert.equal(E.reachAssessment([]).complete, false);
  });

  it('reach: each player count reaches its threshold exactly at the boundary', () => {
    // Hand-built rosters that land exactly on, and exactly one under, each
    // published minimum.
    const cases = [
      [2, 17, [idOf('Marquise de Cat'), idOf('Eyrie Dynasties')]],
      [3, 18, [idOf('Marquise de Cat'), idOf('Underground Duchy'), idOf('Corvid Conspiracy')]],
      [4, 21, [idOf('Marquise de Cat'), idOf('Eyrie Dynasties'),
        idOf('Woodland Alliance'), idOf('Riverfolk Company')]],
      [5, 25, [idOf('Marquise de Cat'), idOf('Eyrie Dynasties'), idOf('Vagabond'),
        idOf('Woodland Alliance'), idOf('Lizard Cult')]],
      [6, 28, [idOf('Marquise de Cat'), idOf('Lord of the Hundreds'), idOf('Vagabond'),
        idOf('Lizard Cult'), idOf('Corvid Conspiracy'), idOf('Woodland Alliance')]]
    ];
    for (const [count, minimum, ids] of cases) {
      assert.equal(ids.length, count);
      assert.equal(E.recommendedReach(count), minimum);
      const total = E.reachTotal(ids);
      const a = E.reachAssessment(ids);
      assert.equal(a.total, total);
      assert.equal(a.low, total < minimum, `${count} players, reach ${total} vs ${minimum}`);
      assert.equal(a.shortfall, Math.max(0, minimum - total));
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// formatters
// ─────────────────────────────────────────────────────────────────────────────

describe('formatters', () => {
  it('format: formatRemaining ceils to the second and never shows 0:00 above zero', () => {
    assert.equal(E.formatRemaining(0), '0:00');
    assert.equal(E.formatRemaining(1), '0:01');
    assert.equal(E.formatRemaining(999), '0:01');
    assert.equal(E.formatRemaining(1000), '0:01');
    assert.equal(E.formatRemaining(1001), '0:02');
    assert.equal(E.formatRemaining(180_000), '3:00');
    assert.equal(E.formatRemaining(110_000), '1:50');
    assert.equal(E.formatRemaining(72_000), '1:12');
    // Every value strictly above zero must render above 0:00.
    for (const ms of [1, 17, 500, 999]) {
      assert.notEqual(E.formatRemaining(ms), '0:00');
    }
  });

  it('format: formatRemaining switches to H:MM:SS at exactly 3600000ms', () => {
    assert.equal(E.formatRemaining(3_599_000), '59:59');
    assert.equal(E.formatRemaining(3_600_000), '1:00:00');
    assert.equal(E.formatRemaining(3_600_001), '1:00:01');
    assert.equal(E.formatRemaining(5_025_000), '1:23:45');
    assert.equal(E.formatElapsed(3_600_000), '1:00:00');
    assert.equal(E.formatElapsed(3_599_499), '59:59', 'elapsed rounds instead of ceiling');
    assert.equal(E.formatElapsed(3_599_500), '1:00:00');
    assert.equal(E.formatMinutes(180_000), '3:00');
  });

  it('format: formatBadge renders +M:SS below an hour and +1h23 above', () => {
    assert.equal(E.formatBadge(0), '+0:00');
    assert.equal(E.formatBadge(72_000), '+1:12');
    assert.equal(E.formatBadge(3_599_000), '+59:59');
    assert.equal(E.formatBadge(3_600_000), '+1h00');
    assert.equal(E.formatBadge(5_010_000), '+1h23');
    assert.equal(E.formatBadge(7_200_000), '+2h00');
  });

  it('format: formatters clamp negative, NaN, and Infinity to zero', () => {
    for (const bad of [-1, -100_000, NaN, Infinity, -Infinity, undefined, null, 'abc']) {
      assert.equal(E.formatRemaining(bad), '0:00', `formatRemaining(${String(bad)})`);
      assert.equal(E.formatElapsed(bad), '0:00', `formatElapsed(${String(bad)})`);
      assert.equal(E.formatMinutes(bad), '0:00', `formatMinutes(${String(bad)})`);
      assert.equal(E.formatBadge(bad), '+0:00', `formatBadge(${String(bad)})`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// setup helpers
// ─────────────────────────────────────────────────────────────────────────────

describe('setup helpers', () => {
  it('shuffle: is a permutation for every seeded rng sequence', () => {
    const input = ['A', 'B', 'C', 'D', 'E', 'F'];
    for (let seed = 0; seed < 200; seed += 1) {
      const out = E.shuffle(input, seededRng(seed));
      assert.equal(out.length, input.length);
      assert.deepEqual([...out].sort(), [...input].sort(), `seed ${seed}`);
    }
    // Degenerate rngs must still produce a permutation, never a hole.
    for (const rng of [() => 0, () => 0.999999, () => 1, () => -1, () => NaN]) {
      const out = E.shuffle(input, rng);
      assert.deepEqual([...out].sort(), [...input].sort());
    }
  });

  it('shuffle: produces more than one ordering over 20 runs with 4 seats', () => {
    const seats = ['A', 'B', 'C', 'D'];
    const seen = new Set();
    for (let i = 0; i < 20; i += 1) {
      const out = E.shuffle(seats, seededRng(i + 1));
      assert.deepEqual([...out].sort(), [...seats].sort());
      seen.add(out.join(''));
    }
    assert.ok(seen.size > 1, `expected more than one ordering, saw ${seen.size}`);
  });

  it('shuffle: does not mutate its input', () => {
    const input = Object.freeze(['A', 'B', 'C', 'D']);
    const copy = [...input];
    const out = E.shuffle(input, seededRng(7));
    assert.deepEqual([...input], copy);
    assert.notEqual(out, input);
    assert.throws(() => E.shuffle('nope', seededRng(1)), TypeError);
    assert.throws(() => E.shuffle(['a'], null), TypeError);
  });

  it('validateSeatSpecs: rejects duplicate factions, <2 or >6 seats, and over-long nicknames', () => {
    assert.ok(E.validateSeatSpecs(specs(2)).ok);
    assert.ok(E.validateSeatSpecs(specs(6)).ok);
    assert.equal(E.validateSeatSpecs(specs(1)).ok, false, 'one seat is not a game');
    assert.equal(E.validateSeatSpecs(specs(7)).ok, false, 'seven seats is too many');
    assert.equal(E.validateSeatSpecs([]).ok, false);
    assert.equal(E.validateSeatSpecs(null).ok, false);

    const dupFaction = specs(2);
    dupFaction[1] = { ...dupFaction[0] };
    assert.equal(E.validateSeatSpecs(dupFaction).ok, false, 'duplicate faction');

    const unset = specs(2);
    unset[1] = { factionId: null, nickname: '' };
    assert.equal(E.validateSeatSpecs(unset).ok, false, 'every seat needs a faction');

    const unknown = specs(2);
    unknown[1] = { factionId: 99, nickname: '' };
    assert.equal(E.validateSeatSpecs(unknown).ok, false, 'faction ids must be real');

    const nicknamed = specs(2);
    nicknamed[0] = { factionId: 1, nickname: 'Anthony' };
    nicknamed[1] = { factionId: 2, nickname: 'Anthony' };
    assert.ok(E.validateSeatSpecs(nicknamed).ok,
      'two players called Anthony are fine — the faction disambiguates them');

    const longNick = specs(2);
    longNick[0] = { factionId: 1, nickname: 'x'.repeat(17) };
    assert.equal(E.validateSeatSpecs(longNick).ok, false, '17 characters is too long');
    longNick[0] = { factionId: 1, nickname: 'x'.repeat(16) };
    assert.ok(E.validateSeatSpecs(longNick).ok, '16 characters is the limit');

    const noNick = specs(2).map((sp) => ({ factionId: sp.factionId }));
    assert.ok(E.validateSeatSpecs(noNick).ok, 'a nickname is optional');
  });

  it('seatCount: removing a seat stashes it and adding one restores it whole', () => {
    const seats = [
      { uid: 'a', factionId: 1, nickname: 'Anthony' },
      { uid: 'b', factionId: 2, nickname: '' },
      { uid: 'c', factionId: 3, nickname: 'Priya' },
      { uid: 'd', factionId: 4, nickname: '' }
    ];
    const down1 = E.changeSeatRoster({ seats, removed: [], delta: -1 });
    assert.equal(down1.changed, true);
    assert.equal(down1.seats.length, 3);
    assert.deepEqual(down1.removed.map((sp) => sp.uid), ['d']);

    const down2 = E.changeSeatRoster({ seats: down1.seats, removed: down1.removed, delta: -1 });
    assert.equal(down2.seats.length, 2);
    assert.deepEqual(down2.removed.map((sp) => sp.uid), ['d', 'c']);

    // Back up: the most recently removed seat returns first, configured.
    const up1 = E.changeSeatRoster({ seats: down2.seats, removed: down2.removed, delta: 1 });
    assert.equal(up1.restored, true);
    assert.equal(up1.seats.length, 3);
    assert.equal(up1.seats[2].uid, 'c');
    assert.equal(up1.seats[2].factionId, 3);
    assert.equal(up1.seats[2].nickname, 'Priya', 'the nickname comes back too');

    const up2 = E.changeSeatRoster({ seats: up1.seats, removed: up1.removed, delta: 1 });
    assert.equal(up2.seats[3].uid, 'd');
    assert.equal(up2.seats[3].factionId, 4);
    assert.deepEqual(up2.removed, [], 'the stash is empty again');

    // Nothing was mutated along the way.
    assert.equal(seats.length, 4);
    assert.equal(seats[3].factionId, 4);
  });

  it('seatCount: a fresh seat is only minted when the stash is empty', () => {
    const seats = [{ factionId: 1, nickname: '' }, { factionId: 2, nickname: '' }];
    const up = E.changeSeatRoster({ seats, removed: [], delta: 1 });
    assert.equal(up.restored, false);
    assert.equal(up.seats.length, 3);
    assert.equal(up.seats[2].factionId, 3, 'the first unclaimed faction');
    assert.equal(up.seats[2].nickname, '');

    const minted = [];
    const withFactory = E.changeSeatRoster({
      seats,
      removed: [],
      delta: 1,
      createSeat: (factionId) => {
        minted.push(factionId);
        return { uid: 'new', factionId, nickname: '' };
      }
    });
    assert.deepEqual(minted, [3]);
    assert.equal(withFactory.seats[2].uid, 'new');
  });

  it('seatCount: a restored seat whose faction was taken comes back unset', () => {
    // No faction is ever assigned to a seat nobody chose for. A clash clears
    // the seat instead, so it reads "Choose…" and step 1 keeps blocking.
    const stashed = { uid: 'x', factionId: 3, nickname: 'Priya' };
    const seats = [
      { uid: 'a', factionId: 1, nickname: '' },
      { uid: 'b', factionId: 3, nickname: '' }
    ];
    const up = E.changeSeatRoster({ seats, removed: [stashed], delta: 1 });
    assert.equal(up.seats[2].nickname, 'Priya', 'the nickname survives the clash');
    assert.equal(up.seats[2].factionId, null, 'cleared, not reassigned');
    assert.equal(stashed.factionId, 3, 'the stashed spec itself is not mutated');
  });

  it('seatCount: a restored seat with no faction stays unset', () => {
    const stashed = { uid: 'x', factionId: null, nickname: '' };
    const seats = [{ uid: 'a', factionId: 1, nickname: '' }, { uid: 'b', factionId: 2, nickname: '' }];
    const up = E.changeSeatRoster({ seats, removed: [stashed], delta: 1 });
    assert.equal(up.seats[2].factionId, null, 'never auto-filled on the way back in');
  });

  it('seatCount: the 2–6 range is respected and a no-op reports changed:false', () => {
    const two = [{ factionId: 1, nickname: '' }, { factionId: 2, nickname: '' }];
    const down = E.changeSeatRoster({ seats: two, removed: [], delta: -1 });
    assert.equal(down.changed, false);
    assert.equal(down.seats.length, 2);

    const six = F.FACTIONS.slice(0, 6).map((f) => ({ factionId: f.id, nickname: '' }));
    const up = E.changeSeatRoster({ seats: six, removed: [], delta: 1 });
    assert.equal(up.changed, false);
    assert.equal(E.changeSeatRoster({ seats: six, removed: [], delta: 0 }).changed, false);
  });

  it('seatLabel: the nickname wins when present, the faction otherwise', () => {
    assert.equal(E.seatLabel({ name: 'Marquise de Cat', nickname: 'Anthony' }), 'Anthony');
    assert.equal(E.seatLabel({ name: 'Marquise de Cat', nickname: '  ' }), 'Marquise de Cat');
    assert.equal(E.seatLabel({ name: 'Marquise de Cat' }), 'Marquise de Cat');
    assert.equal(E.seatLabel(null), '');
  });

  it('firstFreeFactionId: hands back the lowest unclaimed faction', () => {
    assert.equal(E.firstFreeFactionId([]), 1);
    assert.equal(E.firstFreeFactionId([1, 2, 3]), 4);
    assert.equal(E.firstFreeFactionId([1, null, 'x', 2]), 3);
    assert.equal(E.firstFreeFactionId(F.FACTIONS.map((f) => f.id)), null);
  });

  it('validateSettings: rejects a bank cap below the allotment', () => {
    const base = { ...E.DEFAULT_SETTINGS, allotmentMinutes: 3 };
    const bad = { ...base, bankCapEnabled: true, bankCapMinutes: 2 };
    const res = E.validateSettings(bad);
    assert.equal(res.ok, false);
    assert.ok(res.errors.bankCapMinutes, 'the error is keyed to the cap field');

    assert.ok(E.validateSettings({ ...base, bankCapEnabled: true, bankCapMinutes: 3 }).ok,
      'a cap equal to the allotment is legal');
    assert.ok(E.validateSettings({ ...base, bankCapEnabled: false, bankCapMinutes: 2 }).ok,
      'a stale cap behind a disabled toggle must not block Start game');
    assert.equal(E.validateSettings({ ...base, allotmentMinutes: 0 }).ok, false);
    assert.equal(E.validateSettings({ ...base, allotmentMinutes: 61 }).ok, false);
    assert.equal(E.validateSettings({ ...base, warnSeconds: 601 }).ok, false);
    assert.equal(E.validateSettings(null).ok, false, 'never throws on junk');
  });

  it('normalizeSettings: clamps every field and fills defaults', () => {
    assert.deepEqual(E.normalizeSettings(undefined), { ...E.DEFAULT_SETTINGS });
    const s = E.normalizeSettings({
      allotmentMinutes: 999, bankCapMinutes: -4, warnSeconds: 9999,
      grantStepSeconds: 1, theme: 'chartreuse', soundEnabled: 'yes'
    });
    assert.equal(s.allotmentMinutes, 60);
    assert.equal(s.bankCapMinutes, 0.1);
    assert.equal(s.warnSeconds, 600);
    assert.equal(s.grantStepSeconds, 15);
    assert.equal(s.theme, 'system');
    assert.equal(s.soundEnabled, true, 'non-boolean falls back to the default');
    assert.equal(E.normalizeSettings({ allotmentMinutes: 2.46 }).allotmentMinutes, 2.5,
      'allotment keeps one decimal');
    assert.equal(E.normalizeSettings({ allotmentMinutes: NaN }).allotmentMinutes, 3);
    // The derived millisecond helpers are always integers.
    assert.equal(E.allotmentMs(E.normalizeSettings({ allotmentMinutes: 0.1 })), 6000);
    assert.equal(E.warnMs(E.normalizeSettings({ warnSeconds: 30 })), 30_000);
    assert.equal(E.grantStepMs(E.normalizeSettings({ grantStepSeconds: 60 })), 60_000);
    assert.equal(E.bankCapMs(E.normalizeSettings({ bankCapMinutes: 6 })), 360_000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// grant & cap
// ─────────────────────────────────────────────────────────────────────────────

describe('grant & cap', () => {
  it('startTurn: first turn of an empty bank grants exactly one allotment', () => {
    const game = newGame(4);
    assert.equal(E.currentSeat(game).bankMs, 0);
    const started = ok(E.startTurn(game, T0));
    assert.equal(E.currentSeat(started).bankMs, 3 * MIN);
    assert.equal(E.remainingMs(started, T0), 3 * MIN);
    assert.equal(E.formatRemaining(E.remainingMs(started, T0)), '3:00');
    assert.equal(started.phase, 'TURN_RUNNING');
    assert.equal(started.runningSince, T0);
    assert.equal(started.turnCarryInMs, 0);
    assert.equal(started.turnGrantedMs, 3 * MIN);
    assert.equal(started.turnCapped, false);
    assert.deepEqual(effectTypes(E.startTurn(game, T0)),
      ['wake', 'announce', 'focusPrimary', 'persist']);
    assert.equal(E.startTurn(game, T0).effects.at(-1).type, 'persist', 'persist is last');
    assertInvariants(started);
  });

  it('startTurn: composition line reads "3:00 allotment" with zero carry-in', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    assert.equal(E.compositionLine(started), '3:00 allotment');
    assert.deepEqual(E.compositionParts(started),
      { allotmentMs: 3 * MIN, carryInMs: 0, capped: false });
  });

  it('startTurn: carry-in 1:50 plus 3:00 allotment yields 4:50 and the banked sub-line', () => {
    // Seat A uses 1:10 of its 3:00, banking 1:50; seat B plays; A comes round again.
    let g = newGame(2);
    g = playTurn(g, T0, 70 * SEC);
    assert.equal(g.seats[0].bankMs, 110 * SEC);
    g = playTurn(g, T0 + 100 * SEC, 5 * SEC);
    const started = ok(E.startTurn(g, T0 + 200 * SEC));
    assert.equal(E.currentSeat(started).id, 's1');
    assert.equal(E.currentSeat(started).bankMs, 290 * SEC);
    assert.equal(E.formatRemaining(E.remainingMs(started, T0 + 200 * SEC)), '4:50');
    assert.equal(E.compositionLine(started), '3:00 allotment + 1:50 banked');
  });

  it('startTurn: the cap truncates after the grant and marks turnCapped', () => {
    // Build a 4:30 bank with the cap off, then switch the cap on at 6:00.
    let g = newGame(2);
    g = playTurn(g, T0, 30 * SEC);          // A banks 2:30
    g = playTurn(g, T0 + 60 * SEC, 0);      // B plays
    g = playTurn(g, T0 + 120 * SEC, 60 * SEC); // A: 2:30 + 3:00 - 1:00 = 4:30
    g = playTurn(g, T0 + 200 * SEC, 0);     // B plays
    assert.equal(g.seats[0].bankMs, 270 * SEC);

    g = ok(E.updateSettings(g, { bankCapEnabled: true, bankCapMinutes: 6 }, T0 + 300 * SEC));
    const started = ok(E.startTurn(g, T0 + 300 * SEC));
    assert.equal(E.currentSeat(started).bankMs, 6 * MIN, 'capped at 6:00, not 7:30');
    assert.equal(started.turnCapped, true);
    assert.equal(started.turnGrantedMs, 90 * SEC, 'only 1:30 of the 3:00 fit');
    assert.equal(E.compositionLine(started), '6:00 (capped)');
    assert.equal(E.formatRemaining(E.remainingMs(started, T0 + 300 * SEC)), '6:00');
  });

  it('startTurn: a seat always receives at least a full allotment even when capped', () => {
    // Cap equal to the allotment: the harshest legal configuration.
    let g = newGame(2, { bankCapEnabled: true, bankCapMinutes: 3 });
    for (let i = 0; i < 6; i += 1) {
      const at = T0 + i * 400 * SEC;
      const started = ok(E.startTurn(g, at));
      assert.ok(E.currentSeat(started).bankMs >= E.allotmentMs(g.settings),
        'a capped seat still gets a whole allotment');
      g = ok(E.endTurn(started, at + 10 * SEC));
    }
  });

  it('startTurn: a cap dropped below an existing bank destroys nothing (M4)', () => {
    // R5.3 makes the cap live-editable and only enforces cap ≥ allotment, so a
    // table can legally set 5:00 while a seat is carrying 9:00.
    let g = newGame(2);
    for (let i = 0; i < 6; i += 1) g = playTurn(g, T0 + i * 10 * SEC, 0); // s1 banks 9:00
    assert.equal(g.seats[0].bankMs, 9 * MIN);

    g = ok(E.updateSettings(g, { bankCapEnabled: true, bankCapMinutes: 5 }, T0 + 100 * SEC));
    const started = ok(E.startTurn(g, T0 + 100 * SEC));
    assert.equal(started.seats[0].bankMs, 9 * MIN, 'four minutes are not confiscated');
    assert.equal(started.turnGrantedMs, 0, 'the cap simply admits none of the allotment');
    assert.ok(started.turnGrantedMs >= 0, 'and turnGrantedMs is never negative');
    assert.equal(started.turnCapped, true);
    assert.equal(E.compositionLine(started), '9:00 (capped)');
    assert.equal(E.formatRemaining(E.remainingMs(started, T0 + 100 * SEC)), '9:00',
      'the numeral and the sub-line agree');
    assertInvariants(started);
    // R4.3's promise still holds: the seat has at least an allotment of clock.
    assert.ok(started.seats[0].bankMs >= E.allotmentMs(started.settings));
    // And it survives the persistence round trip that used to rewrite −4:00 to 0.
    const reloaded = E.normalizeGame(JSON.parse(JSON.stringify(started)));
    assert.equal(E.compositionLine(reloaded), '9:00 (capped)');
    assert.equal(E.remainingMs(reloaded, T0 + 100 * SEC), 9 * MIN);
    // A cap above the carry-in still bites exactly as before.
    const biting = ok(E.startTurn(
      ok(E.updateSettings(g, { bankCapEnabled: true, bankCapMinutes: 10 }, T0 + 100 * SEC)),
      T0 + 100 * SEC
    ));
    assert.equal(biting.seats[0].bankMs, 10 * MIN);
    assert.equal(biting.turnGrantedMs, 60 * SEC);
    assert.equal(biting.turnCapped, true);
  });

  it('startTurn: resets warnFired/zeroFired and suppresses a warning larger than the bank', () => {
    // 0.5-minute allotment with a 60-second warning: the warning can never fire.
    const g = newGame(2, { allotmentMinutes: 0.5, warnSeconds: 60 });
    const started = ok(E.startTurn(g, T0));
    assert.equal(E.currentSeat(started).bankMs, 30 * SEC);
    assert.equal(started.warnFired, true, 'an unreachable warning is pre-fired');
    assert.equal(started.zeroFired, false);
    // No warn alert ever appears for this turn.
    let cur = started;
    for (let t = 1000; t <= 29_000; t += 1000) {
      const res = E.tick(cur, T0 + t);
      assert.ok(!res.effects.some((e) => e.type === 'alert' && e.kind === 'warn'));
      cur = res.game;
    }
    // warnSeconds === 0 suppresses it too.
    const noWarn = ok(E.startTurn(newGame(2, { warnSeconds: 0 }), T0));
    assert.equal(noWarn.warnFired, true);
    assert.equal(E.msUntilWarn(noWarn, T0), null);
  });

  it('startTurn: is illegal from every phase but BETWEEN_TURNS', () => {
    const running = ok(E.startTurn(newGame(2), T0));
    assert.equal(E.startTurn(running, T0 + SEC).error, 'ILLEGAL_TRANSITION');
    const paused = ok(E.pause(running, T0 + SEC));
    assert.equal(E.startTurn(paused, T0 + 2 * SEC).error, 'ILLEGAL_TRANSITION');
    const expired = ok(E.tick(running, T0 + 4 * MIN));
    assert.equal(E.startTurn(expired, T0 + 4 * MIN).error, 'ILLEGAL_TRANSITION');
    const over = ok(E.endGame(running, T0 + SEC));
    assert.equal(E.startTurn(over, T0 + 2 * SEC).error, 'ILLEGAL_TRANSITION');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// countdown & settling
// ─────────────────────────────────────────────────────────────────────────────

describe('countdown & settling', () => {
  it('tick: remaining is bank minus elapsed and never accumulates drift', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    assert.equal(E.remainingMs(started, T0), 180_000);
    assert.equal(E.remainingMs(started, T0 + 1), 179_999);
    assert.equal(E.remainingMs(started, T0 + 90_000), 90_000);
    assert.equal(E.remainingMs(started, T0 + 179_999), 1);
    assert.equal(E.remainingMs(started, T0 + 180_000), 0);
    assert.equal(E.remainingMs(started, T0 + 999_999), 0, 'never negative');
    assert.equal(E.msUntilExpiry(started, T0 + 90_000), 90_000);
    assert.equal(E.msUntilWarn(started, T0 + 90_000), 60_000);
    assert.equal(E.msUntilExpiry(newGame(4), T0), null, 'null when not running');
  });

  it('tick: 1000 one-millisecond ticks equal one 1000-millisecond tick exactly', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    let many = started;
    for (let i = 1; i <= 1000; i += 1) many = E.tick(many, T0 + i).game;
    const once = E.tick(started, T0 + 1000).game;
    const settledMany = ok(E.pause(many, T0 + 1000));
    const settledOnce = ok(E.pause(once, T0 + 1000));
    assert.equal(settledMany.seats[0].bankMs, settledOnce.seats[0].bankMs);
    assert.equal(settledMany.seats[0].bankMs, 179_000);
    assert.equal(settledMany.turnUsedMs, settledOnce.turnUsedMs);
    assert.equal(settledMany.turnUsedMs, 1000);
    // A long, irregular walk lands on exactly the same number as one jump.
    let walk = started;
    let t = T0;
    for (const step of [17, 3, 991, 1, 4000, 12, 55_000, 7, 1]) {
      t += step;
      walk = E.tick(walk, t).game;
    }
    assert.equal(E.remainingMs(walk, t), 180_000 - (t - T0));
  });

  it('tick: crossing the warning threshold emits exactly one warn alert', () => {
    const started = ok(E.startTurn(newGame(4), T0)); // 3:00, warn at 0:30
    const before = E.tick(started, T0 + 149_000);
    assert.equal(before.changed, false, 'nothing due at 0:31 remaining');
    assert.deepEqual(before.effects, []);

    const at = E.tick(started, T0 + 150_000);
    assert.equal(at.changed, true);
    assert.deepEqual(effectTypes(at), ['alert', 'announce', 'persist']);
    assert.equal(at.effects[0].kind, 'warn');
    assert.equal(at.game.warnFired, true);
    assert.match(at.effects[1].text, /remaining for Marquise de Cat/);

    const again = E.tick(at.game, T0 + 151_000);
    assert.equal(again.changed, false, 'the warning never fires twice in one turn');
    assert.deepEqual(again.effects, []);
    assert.equal(E.msUntilWarn(at.game, T0 + 151_000), null);
  });

  it('tick: reaching zero settles to exactly 0 and enters TURN_EXPIRED', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    const res = E.tick(started, T0 + 180_000);
    assert.equal(res.changed, true);
    assert.equal(res.game.phase, 'TURN_EXPIRED');
    assert.equal(res.game.seats[0].bankMs, 0);
    assert.equal(res.game.runningSince, null);
    assert.equal(res.game.turnUsedMs, 180_000);
    assert.equal(res.game.seats[0].zeroCount, 1);
    assert.equal(res.game.zeroFired, true);
    assert.deepEqual(effectTypes(res), ['alert', 'wake', 'announce', 'focusPrimary', 'persist']);
    assert.equal(res.effects[0].kind, 'zero');
    assert.equal(res.effects[2].level, 'assertive');
    assert.equal(res.effects[2].text, 'Time expired for Marquise de Cat.');
    assert.equal(E.formatRemaining(E.remainingMs(res.game, T0 + 999_999)), '0:00');
    // Overshooting the bank still settles to exactly zero, never below.
    const overshoot = E.tick(started, T0 + 10 * 180_000);
    assert.equal(overshoot.game.seats[0].bankMs, 0);
    assert.equal(overshoot.game.turnUsedMs, 180_000, 'used is clamped to the bank');
  });

  it('tick: a second tick in TURN_EXPIRED emits no further alert', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    const expired = ok(E.tick(started, T0 + 180_000));
    for (const t of [180_001, 181_000, 600_000]) {
      const again = E.tick(expired, T0 + t);
      assert.equal(again.changed, false, `tick at +${t}`);
      assert.deepEqual(again.effects, []);
      assert.equal(again.game, expired, 'a no-op returns the same object');
    }
    assert.equal(expired.seats[0].zeroCount, 1, 'the zero is counted exactly once');
  });

  it('tick: a threshold crossed while hidden fires once on the next tick', () => {
    // The page was hidden from 2:50 remaining until 0:40 remaining: one tick,
    // two thresholds' worth of elapsed time, exactly one warning.
    const started = ok(E.startTurn(newGame(4), T0));
    const res = E.tick(started, T0 + 170_000);
    assert.deepEqual(effectTypes(res), ['alert', 'announce', 'persist']);
    assert.equal(res.effects[0].kind, 'warn');
    assert.equal(res.game.phase, 'TURN_RUNNING', 'still running with 0:10 to go');
    assert.equal(E.remainingMs(res.game, T0 + 170_000), 10_000);
    // Hidden right through zero: one tick expires it and fires the zero once.
    const straightToZero = E.tick(started, T0 + 500_000);
    assert.equal(straightToZero.game.phase, 'TURN_EXPIRED');
    assert.equal(straightToZero.effects.filter((e) => e.type === 'alert').length, 1);
    assert.equal(straightToZero.effects[0].kind, 'zero');
  });

  it('tick: a backwards clock settles the elapsed segment before re-anchoring (M3)', () => {
    // R8.4: a backwards jump must never gift time. The minute that has already
    // been played is settled into the bank first, and only then is the anchor
    // moved — so the numeral goes on reading 2:00, not back to 3:00.
    const started = ok(E.startTurn(newGame(4), T0));
    const advanced = E.tick(started, T0 + 60_000).game; // the 200 ms renderer
    assert.equal(E.remainingMs(advanced, T0 + 60_000), 120_000);

    const back = E.tick(advanced, T0 - 5 * MIN); // NTP correction, clock jumps back
    assert.equal(back.changed, true);
    assert.deepEqual(effectTypes(back), ['persist'], 'the settle is durable');
    assert.equal(back.game.runningSince, T0 - 5 * MIN, 're-anchored');
    assert.equal(back.game.seats[0].bankMs, 120_000, 'the elapsed minute stays spent');
    assert.equal(back.game.turnUsedMs, 60_000, 'and is credited as time used');
    assert.equal(E.remainingMs(back.game, T0 - 5 * MIN), 120_000, 'no refund');
    assert.equal(E.msUntilExpiry(back.game, T0 - 5 * MIN), 120_000,
      'so the expiry timeout is re-armed for what is left, not for the whole turn');
    // Settled time is never handed back by any later movement of the clock.
    const backAgain = E.tick(back.game, T0 - 10 * MIN).game;
    assert.equal(backAgain.seats[0].bankMs, 120_000);
    // The selectors apply the same guard, so the numeral never jumps back up
    // even in the moments before the next tick lands.
    assert.equal(E.remainingMs(advanced, T0 - 999_999), 120_000);
    assert.equal(E.seatBankMs(advanced, 's1', T0 - 999_999), 120_000);
    // A seat with no observation behind it still cannot go negative.
    assert.equal(E.remainingMs(started, T0 - 999_999), 180_000);
    // A forwards jump beyond the bank simply expires the turn (13.12).
    const forward = E.tick(advanced, T0 + 10 * 3_600_000);
    assert.equal(forward.game.phase, 'TURN_EXPIRED');
  });

  it('tick: the backwards guard works off transitions alone, with no adopted no-op ticks', () => {
    // The high-water mark is refreshed by any result the caller keeps, so the
    // guard still bites for a caller that only adopts `changed` results: here
    // the 0:30 warning is the last thing the app committed before the jump.
    const started = ok(E.startTurn(newGame(4), T0));
    const warned = ok(E.tick(started, T0 + 150 * SEC));
    assert.equal(warned.warnFired, true);

    const back = ok(E.tick(warned, T0 - 5 * MIN));
    assert.equal(back.seats[0].bankMs, 30 * SEC, '2:30 of play stays spent');
    assert.equal(E.remainingMs(back, T0 - 5 * MIN), 30 * SEC);
    // A backwards jump can even carry the turn over its zero.
    const late = ok(E.tick(ok(E.tick(started, T0 + 179 * SEC + 900)), T0 - MIN));
    assert.equal(E.remainingMs(late, T0 - MIN), 100);
  });

  it('tick: a no-op tick carries the clock high-water mark and nothing else', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    const res = E.tick(started, T0 + 5 * SEC);
    assert.equal(res.changed, false, 'nothing to persist or re-render');
    assert.deepEqual(res.effects, []);
    assert.deepEqual(
      { ...res.game, lastSeenNow: null },
      { ...started, lastSeenNow: null },
      'the game is otherwise identical'
    );
    assert.equal(E.remainingMs(res.game, T0 + 5 * SEC), 175 * SEC, 'and the clock is unaffected');
    // Going backwards past a reading already taken is not an observation.
    assert.equal(E.tick(res.game, T0 + 4 * SEC).game.lastSeenNow, T0 + 5 * SEC);
  });

  it('pause: settles elapsed and freezes remaining across arbitrary wall time', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    const paused = ok(E.pause(started, T0 + 45_000));
    assert.equal(paused.phase, 'TURN_PAUSED');
    assert.equal(paused.runningSince, null);
    assert.equal(paused.seats[0].bankMs, 135_000);
    assert.equal(paused.turnUsedMs, 45_000);
    for (const later of [30_000, 5 * MIN, 3 * 3_600_000]) {
      assert.equal(E.remainingMs(paused, T0 + 45_000 + later), 135_000,
        'a paused clock does not move');
    }
    assert.deepEqual(effectTypes(E.pause(started, T0 + 45_000)),
      ['wake', 'focusPrimary', 'persist']);
    assert.equal(E.tick(paused, T0 + 10 * MIN).changed, false, 'tick is inert while paused');
    assert.equal(E.pause(paused, T0 + 46_000).error, 'ILLEGAL_TRANSITION');
  });

  it('resume: restarts from the settled bank with no time lost or gained', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    const paused = ok(E.pause(started, T0 + 45_000));
    const resumed = ok(E.resume(paused, T0 + 45_000 + 30 * SEC));
    assert.equal(resumed.phase, 'TURN_RUNNING');
    assert.equal(resumed.runningSince, T0 + 75_000);
    assert.equal(E.remainingMs(resumed, T0 + 75_000), 135_000, 'exactly where it stopped');
    assert.equal(E.remainingMs(resumed, T0 + 75_000 + 15_000), 120_000);
    assert.deepEqual(effectTypes(E.resume(paused, T0 + 75_000)),
      ['wake', 'focusPrimary', 'persist']);
    // Many pause/resume cycles must not drift by a single millisecond.
    let g = started;
    let t = T0;
    let used = 0;
    for (let i = 0; i < 20; i += 1) {
      g = ok(E.pause(g, t + 137));
      used += 137;
      t += 137;
      g = ok(E.resume(g, t + 9999));
      t += 9999;
    }
    assert.equal(E.remainingMs(g, t), 180_000 - used);
  });

  it('pause/resume: paused time never enters totalUsedMs', () => {
    let g = ok(E.startTurn(newGame(4), T0));
    g = ok(E.pause(g, T0 + 10 * SEC));
    g = ok(E.resume(g, T0 + 100 * SEC));   // 90 s of table talk
    g = ok(E.endTurn(g, T0 + 120 * SEC));  // 20 s more of play
    assert.equal(g.seats[0].totalUsedMs, 30 * SEC);
    assert.equal(g.seats[0].bankMs, 150 * SEC);
    assert.equal(g.seats[0].longestTurnMs, 30 * SEC);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// turn flow, rounds, stats
// ─────────────────────────────────────────────────────────────────────────────

describe('turn flow, rounds, stats', () => {
  it('endTurn: rolls the remaining bank over untouched', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    const ended = ok(E.endTurn(started, T0 + 108 * SEC)); // 1:12 left
    assert.equal(ended.seats[0].bankMs, 72 * SEC);
    assert.equal(E.formatBadge(ended.seats[0].bankMs), '+1:12');
    assert.equal(E.currentSeat(ended).id, 's2', 'the next seat is current');
    assert.equal(ended.phase, 'BETWEEN_TURNS');
    assert.equal(ended.runningSince, null);
    assert.equal(ended.turnUsedMs, 0, 'per-turn fields reset');
    assert.equal(ended.turnCarryInMs, 0);
    assert.equal(ended.turnGrantedMs, 0);
    assert.equal(ended.turnCapped, false);
    assert.equal(ended.warnFired, false);
    assert.equal(ended.zeroFired, false);
    assert.deepEqual(effectTypes(E.endTurn(started, T0 + 108 * SEC)),
      ['wake', 'announce', 'focusPrimary', 'persist']);
    // There is no end-of-turn cap application: the bank rolls over even above it.
    let capped = newGame(2, { bankCapEnabled: true, bankCapMinutes: 3 });
    capped = ok(E.startTurn(capped, T0));
    capped = ok(E.grantExtra(ok(E.tick(capped, T0 + 3 * MIN)), T0 + 3 * MIN));
    capped = ok(E.endTurn(capped, T0 + 3 * MIN));
    assert.equal(capped.seats[0].bankMs, 60 * SEC, 'granted time survives END TURN uncapped');
  });

  it('endTurn: advances currentIndex and increments round only on wrap', () => {
    let g = newGame(4);
    assert.equal(g.round, 1);
    for (let i = 0; i < 3; i += 1) {
      g = playTurn(g, T0 + i * 10 * SEC, 5 * SEC);
      assert.equal(g.round, 1, `round stays 1 after seat ${i + 1}`);
      assert.equal(g.currentIndex, i + 1);
    }
    g = playTurn(g, T0 + 100 * SEC, 5 * SEC);
    assert.equal(g.currentIndex, 0, 'wraps to the first player');
    assert.equal(g.round, 2, 'ROUND 1 → ROUND 2');
    g = playTurn(g, T0 + 200 * SEC, 5 * SEC);
    assert.equal(g.round, 2);
  });

  it('endTurn: with 2 seats the round increments every second turn', () => {
    let g = newGame(2);
    const rounds = [];
    for (let i = 0; i < 7; i += 1) {
      g = playTurn(g, T0 + i * 10 * SEC, SEC);
      rounds.push(g.round);
      assert.equal(E.nextSeat(g).id, g.currentIndex === 0 ? 's2' : 's1',
        'with two seats "next" is always the other seat');
    }
    assert.deepEqual(rounds, [1, 2, 2, 3, 3, 4, 4]);
  });

  it('endTurn: commits turns, totalUsedMs, and longestTurn with its round', () => {
    let g = newGame(2);
    g = playTurn(g, T0, 30 * SEC);                 // s1 round 1: 30 s
    g = playTurn(g, T0 + 60 * SEC, 10 * SEC);      // s2 round 1
    g = playTurn(g, T0 + 120 * SEC, 90 * SEC);     // s1 round 2: 90 s ← longest
    g = playTurn(g, T0 + 300 * SEC, 10 * SEC);     // s2 round 2
    g = playTurn(g, T0 + 400 * SEC, 90 * SEC);     // s1 round 3: ties, must not move
    const s1 = g.seats[0];
    assert.equal(s1.turns, 3);
    assert.equal(s1.totalUsedMs, 210 * SEC);
    assert.equal(s1.longestTurnMs, 90 * SEC);
    assert.equal(s1.longestTurnRound, 2, 'a tie keeps the earlier round');
    assert.equal(g.seats[1].turns, 2);
    assert.equal(g.seats[1].totalUsedMs, 20 * SEC);
  });

  it('endTurn: an expired seat ends with a bank of exactly 0', () => {
    let g = ok(E.startTurn(newGame(4), T0));
    g = ok(E.tick(g, T0 + 180_000));
    assert.equal(g.phase, 'TURN_EXPIRED');
    const ended = ok(E.endTurn(g, T0 + 200_000));
    assert.equal(ended.seats[0].bankMs, 0);
    assert.equal(ended.seats[0].turns, 1);
    assert.equal(ended.seats[0].totalUsedMs, 180_000);
    assert.equal(ended.seats[0].zeroCount, 1);
    assert.equal(ended.phase, 'BETWEEN_TURNS');
    // 13.2: the next turn for that seat begins with exactly one allotment.
    let g2 = ended;
    for (let i = 0; i < 3; i += 1) g2 = playTurn(g2, T0 + 300 * SEC + i * 10 * SEC, SEC);
    const again = ok(E.startTurn(g2, T0 + 400 * SEC));
    assert.equal(E.currentSeat(again).id, 's1');
    assert.equal(E.currentSeat(again).bankMs, 3 * MIN);
    assert.equal(E.compositionLine(again), '3:00 allotment');
  });

  it('endTurn: a tap at or past the true zero still counts the zero (m1)', () => {
    // The ≤225 ms window between the real zero and the expiry setTimeout, or the
    // frame a throttled background tab catches up on: R5.5 counts the zero.
    const started = ok(E.startTurn(newGame(4), T0));
    const res = E.endTurn(started, T0 + 3 * MIN + 100);
    const ended = ok(res);
    assert.equal(ended.seats[0].bankMs, 0);
    assert.equal(ended.seats[0].totalUsedMs, 3 * MIN, 'used is still clamped to the bank');
    assert.equal(ended.seats[0].zeroCount, 1);
    assert.ok(!res.effects.some((e) => e.type === 'alert'),
      'but the turn is over, so no alert fires after the fact');
    // Exactly at zero counts too.
    assert.equal(ok(E.endTurn(started, T0 + 3 * MIN)).seats[0].zeroCount, 1);
    // One millisecond short does not.
    assert.equal(ok(E.endTurn(started, T0 + 3 * MIN - 1)).seats[0].zeroCount, 0);
    // A zero the tick already counted is never counted twice.
    const expired = ok(E.tick(started, T0 + 3 * MIN));
    assert.equal(ok(E.endTurn(expired, T0 + 200 * SEC)).seats[0].zeroCount, 1);
    // And undo returns the seat to the expired state it was really in (R6.7).
    const undone = ok(E.undo(ended, T0 + 3 * MIN + 600));
    assert.equal(undone.phase, 'TURN_EXPIRED');
    assert.equal(undone.seats[0].zeroCount, 1);
  });

  it('buildStats: avgPerTurn equals totalUsed divided by turns, and is null at zero turns', () => {
    let g = newGame(4);
    g = playTurn(g, T0, 60 * SEC);
    g = playTurn(g, T0 + 100 * SEC, 30 * SEC);
    g = playTurn(g, T0 + 200 * SEC, 20 * SEC);
    g = playTurn(g, T0 + 300 * SEC, 10 * SEC);
    g = playTurn(g, T0 + 400 * SEC, 120 * SEC); // s1's second turn
    const stats = E.buildStats(g, T0 + 600 * SEC);
    assert.equal(stats.rows.length, 4);
    assert.equal(stats.rounds, 2, 'the game is in round 2');
    for (const row of stats.rows) {
      if (row.turns === 0) assert.equal(row.avgPerTurnMs, null);
      else assert.equal(row.avgPerTurnMs, row.totalUsedMs / row.turns);
    }
    assert.equal(stats.rows[0].turns, 2);
    assert.equal(stats.rows[0].totalUsedMs, 180 * SEC);
    assert.equal(stats.rows[0].avgPerTurnMs, 90 * SEC);
    assert.equal(stats.totalTrackedMs, 240 * SEC);
    assert.equal(stats.wallClockMs, 600 * SEC);
    assert.deepEqual(stats.rows.map((r) => r.seatId), ['s1', 's2', 's3', 's4'],
      'rows follow play order');
    // A brand-new game has no turns at all.
    const fresh = E.buildStats(newGame(3), T0);
    assert.ok(fresh.rows.every((r) => r.turns === 0 && r.avgPerTurnMs === null));
    assert.equal(fresh.longest, null);
    assert.equal(fresh.totalTrackedMs, 0);
  });

  it('buildStats: rounds reports the round the game is in, never below 1', () => {
    let g = newGame(4);
    assert.equal(E.buildStats(g, T0).rounds, 1,
      'a game that ends instantly still played round 1');
    let t = T0;
    for (let round = 1; round <= 3; round += 1) {
      for (let seat = 0; seat < 4; seat += 1) {
        assert.equal(E.buildStats(g, t).rounds, round, `mid round ${round}`);
        g = playTurn(g, t, 20 * SEC);
        t += 30 * SEC;
      }
    }
    assert.equal(g.round, 4, 'round 4 is on deck');
    assert.equal(E.buildStats(g, t).rounds, 4);
    assert.match(E.buildSummaryText(g, t), /^Root Turn Timer — 4 rounds, /);
    // It tracks the live round rather than lagging a pass behind it.
    const mid = ok(E.startTurn(g, t));
    assert.equal(E.buildStats(mid, t + 5 * SEC).rounds, 4);
    // Singular wording when the game never left round 1.
    const one = newGame(2);
    assert.equal(E.buildStats(one, T0).rounds, 1);
    assert.match(E.buildSummaryText(one, T0), /^Root Turn Timer — 1 round, /);
  });

  it('buildStats: longest single turn reports value, seat, and round', () => {
    let g = newGame(3);
    g = playTurn(g, T0, 20 * SEC);
    g = playTurn(g, T0 + 60 * SEC, 260 * SEC); // s2 overruns: settles at its 3:00 bank
    g = playTurn(g, T0 + 400 * SEC, 40 * SEC);
    const stats = E.buildStats(g, T0 + 500 * SEC);
    assert.ok(stats.longest !== null);
    assert.equal(stats.longest.seatName, g.seats[1].name, 'the overrunning seat');
    assert.equal(stats.longest.round, 1);
    assert.equal(stats.longest.ms, 180 * SEC, 'a turn cannot use more than its bank');
    // Live bank of the running seat is reflected in the row.
    const running = ok(E.startTurn(g, T0 + 500 * SEC));
    const live = E.buildStats(running, T0 + 530 * SEC);
    // s1 carried 2:40, was granted 3:00, and has run for 30 s: 5:10 live.
    assert.equal(live.rows[0].bankLeftMs, 310 * SEC);
    assert.equal(live.totalTrackedMs, 240 * SEC + 30 * SEC, 'in-progress usage counts');
  });

  it('buildSummaryText: contains every seat row and the longest-turn line', () => {
    let g = newGame(3);
    g = playTurn(g, T0, 20 * SEC);
    g = playTurn(g, T0 + 60 * SEC, 45 * SEC);
    const text = E.buildSummaryText(g, T0 + 200 * SEC);
    const lines = text.split('\n');
    assert.equal(lines.length, 5, 'header + 3 seats + longest');
    // Two of three seats have played, so the game is still in round 1.
    assert.match(lines[0], /^Root Turn Timer — 1 round, \d+:\d\d total$/);
    for (const seat of g.seats) assert.ok(text.includes(seat.name), `${seat.name} missing`);
    // Zeros and extra are gone; the bank already carries any granted time.
    assert.match(lines[1], /Marquise de Cat\s+1 turns\s+0:20 used\s+0:20 avg\s+\d+:\d\d left$/);
    assert.ok(!text.includes('zeros'), 'the zero column is gone');
    assert.ok(!text.includes('extra'), 'extra is folded into the remaining time');
    assert.match(lines[3], /—/, 'a seat with no turns shows an em dash for avg');
    assert.match(lines[4], /^Longest turn: 0:45 — Eyrie Dynasties \(round 1\)$/);
    assert.equal(E.buildSummaryText(newGame(2), T0).split('\n').at(-1), 'Longest turn: —');
  });

  it('nicknames: lead every label while the faction stays identifiable', () => {
    const g = E.createGame({
      seatSpecs: [{ factionId: 1, nickname: 'Anthony' }, { factionId: 2, nickname: '' }],
      settings: E.DEFAULT_SETTINGS,
      now: T0
    });
    const started = E.startTurn(g, T0);
    ok(started);
    const spoken = started.effects.find((e) => e.type === 'announce').text;
    assert.match(spoken, /^Round 1, Anthony, /, 'the announcement uses the nickname');
    assert.match(started.game.undoLabel, /^start of Anthony's turn/);

    const ended = E.endTurn(started.game, T0 + 10 * SEC);
    ok(ended);
    const next = ended.effects.find((e) => e.type === 'announce').text;
    assert.equal(next, 'Round 1, Eyrie Dynasties, up next',
      'a seat with no nickname is announced by its faction');

    const stats = E.buildStats(ended.game, T0 + 10 * SEC);
    assert.equal(stats.rows[0].name, F.getFaction(1).name, 'the faction is still carried');
    assert.equal(stats.rows[0].nickname, 'Anthony');
    assert.equal(stats.rows[0].label, 'Anthony');
    assert.equal(stats.rows[0].glyph, F.getFaction(1).glyph, 'the glyph stays the faction glyph');
    assert.equal(stats.rows[0].colorHex, F.getFaction(1).colorHex,
      'the colour still comes from the faction');
    assert.equal(stats.rows[1].label, F.getFaction(2).name, 'no nickname falls back to the faction');

    const text = E.buildSummaryText(ended.game, T0 + 10 * SEC);
    assert.ok(text.includes('Anthony (Marquise de Cat)'),
      'the summary keeps both halves of the identity');
    assert.ok(text.includes(F.getFaction(2).name));
    assert.equal(stats.longest.seatName, 'Anthony');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// expired & grants
// ─────────────────────────────────────────────────────────────────────────────

describe('expired & grants', () => {
  it('grantExtra: is illegal outside TURN_EXPIRED', () => {
    const between = newGame(4);
    assert.equal(E.grantExtra(between, T0).error, 'ILLEGAL_TRANSITION');
    const running = ok(E.startTurn(between, T0));
    assert.equal(E.grantExtra(running, T0 + SEC).error, 'ILLEGAL_TRANSITION');
    const paused = ok(E.pause(running, T0 + SEC));
    assert.equal(E.grantExtra(paused, T0 + 2 * SEC).error, 'ILLEGAL_TRANSITION');
    const over = ok(E.endGame(running, T0 + SEC));
    assert.equal(E.grantExtra(over, T0 + 2 * SEC).error, 'ILLEGAL_TRANSITION');
    // ...and the failed call changes nothing at all.
    const res = E.grantExtra(running, T0 + SEC);
    assert.equal(res.game, running);
    assert.equal(res.changed, false);
    assert.deepEqual(res.effects, []);
  });

  it('grantExtra: adds grantStepMs, is not capped, and lands in TURN_PAUSED', () => {
    // Cap 3:00 — well below the post-grant total, which must survive anyway.
    let g = newGame(2, { bankCapEnabled: true, bankCapMinutes: 3 });
    g = ok(E.startTurn(g, T0));
    g = ok(E.tick(g, T0 + 3 * MIN));
    assert.equal(g.phase, 'TURN_EXPIRED');
    const granted = ok(E.grantExtra(g, T0 + 3 * MIN));
    assert.equal(granted.phase, 'TURN_PAUSED', 'never auto-resumes');
    assert.equal(granted.runningSince, null);
    assert.equal(granted.seats[0].bankMs, 60 * SEC, 'the cap does not truncate a grant');
    assert.equal(granted.seats[0].grantedExtraMs, 60 * SEC);
    assert.equal(granted.zeroFired, false, 'the seat can expire again this turn');
    assert.equal(granted.expiredDuringGap, false);
    assert.deepEqual(effectTypes(E.grantExtra(g, T0 + 3 * MIN)),
      ['announce', 'focusPrimary', 'persist']);
    // The clock genuinely restarts from the granted time.
    const resumed = ok(E.resume(granted, T0 + 4 * MIN));
    assert.equal(E.remainingMs(resumed, T0 + 4 * MIN), 60 * SEC);
    const expiredAgain = ok(E.tick(resumed, T0 + 5 * MIN));
    assert.equal(expiredAgain.phase, 'TURN_EXPIRED');
    assert.equal(expiredAgain.seats[0].zeroCount, 2, 'a second zero in one turn counts');
  });

  it('grantExtra: accumulates grantedExtraMs across repeated grants', () => {
    // Reached the way a table reaches it — grant, resume, run out again — with
    // no hand-edited phase anywhere.
    let t = T0 + 3 * MIN;
    let g = ok(E.tick(ok(E.startTurn(newGame(2), T0)), t));
    for (let i = 1; i <= 4; i += 1) {
      assert.equal(g.phase, 'TURN_EXPIRED');
      g = ok(E.grantExtra(g, t));
      assert.equal(g.seats[0].grantedExtraMs, i * 60 * SEC, 'the stat accumulates');
      assert.equal(g.seats[0].bankMs, 60 * SEC, 'each grant is one step of clock');
      assert.equal(g.seats[0].zeroCount, i);
      if (i < 4) {
        g = ok(E.resume(g, t));
        t += 60 * SEC;
        g = ok(E.tick(g, t));
      }
    }
    const stats = E.buildStats(g, t);
    assert.equal(stats.rows[0].grantedExtraMs, 4 * 60 * SEC);
    assert.equal(stats.rows[0].zeroCount, 4);
  });

  it('grantExtra: does not create or consume an undo snapshot', () => {
    let g = ok(E.startTurn(newGame(2), T0));
    const snapshotBefore = g.undoSnapshot;
    const labelBefore = g.undoLabel;
    assert.ok(snapshotBefore !== null);
    g = ok(E.tick(g, T0 + 3 * MIN));
    g = ok(E.grantExtra(g, T0 + 3 * MIN));
    assert.deepEqual(g.undoSnapshot, snapshotBefore, 'the snapshot is untouched');
    assert.equal(g.undoLabel, labelBefore);
    assert.equal(E.canUndo(g), true);
    // Undo still rewinds the START TURN, not the grant.
    const undone = ok(E.undo(g, T0 + 4 * MIN));
    assert.equal(undone.phase, 'BETWEEN_TURNS');
    assert.equal(undone.seats[0].bankMs, 0);
    assert.equal(undone.seats[0].grantedExtraMs, 0);
  });

  it('resume: is illegal from TURN_EXPIRED', () => {
    const expired = ok(E.tick(ok(E.startTurn(newGame(2), T0)), T0 + 3 * MIN));
    assert.equal(E.resume(expired, T0 + 3 * MIN).error, 'ILLEGAL_TRANSITION');
    assert.equal(E.startTurn(expired, T0 + 3 * MIN).error, 'ILLEGAL_TRANSITION');
    assert.equal(E.pause(expired, T0 + 3 * MIN).error, 'ILLEGAL_TRANSITION');
    // Only END TURN, + Extra time and UNDO can leave the hard stop.
    assert.equal(E.endTurn(expired, T0 + 3 * MIN).error, null);
    assert.equal(E.grantExtra(expired, T0 + 3 * MIN).error, null);
    assert.equal(E.undo(expired, T0 + 3 * MIN).error, null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// undo
// ─────────────────────────────────────────────────────────────────────────────

describe('undo', () => {
  it('undo: after endTurn restores seat, bank, round, and every stat counter', () => {
    let g = newGame(4);
    g = playTurn(g, T0, 30 * SEC);
    const before = ok(E.startTurn(g, T0 + 60 * SEC));
    const beforeSnapshot = JSON.parse(JSON.stringify({ ...before, undoSnapshot: null, undoLabel: null }));
    const ended = ok(E.endTurn(before, T0 + 90 * SEC));
    assert.equal(ended.currentIndex, 2);

    const res = E.undo(ended, T0 + 120 * SEC);
    const undone = ok(res);
    assert.equal(undone.currentIndex, 1);
    assert.equal(undone.round, 1);
    assert.equal(undone.phase, 'TURN_RUNNING');
    assert.equal(undone.seats[1].turns, 0, 'the committed turn is un-committed');
    assert.equal(undone.seats[1].totalUsedMs, 0);
    // The seat is back mid-turn holding exactly what its clock showed when END
    // TURN was tapped: 3:00 granted, 0:30 of it already played (B1).
    assert.equal(undone.seats[1].bankMs, 150 * SEC);
    assert.equal(undone.turnUsedMs, 30 * SEC, 'the time it used stays used');
    assert.deepEqual(
      { ...undone, undoSnapshot: null, undoLabel: null, runningSince: null, lastSeenNow: null },
      {
        ...beforeSnapshot,
        runningSince: null,
        lastSeenNow: null,
        turnUsedMs: 30 * SEC,
        seats: beforeSnapshot.seats.map((s, i) => (i === 1 ? { ...s, bankMs: 150 * SEC } : s))
      },
      'every other field matches the pre-transition state'
    );
    assert.equal(undone.runningSince, T0 + 120 * SEC, 'the anchor moves to the undo (R6.7)');
    assert.equal(res.effects[0].type, 'toast');
    assert.match(res.effects[0].text, /^Undid: end of Eyrie Dynasties's turn — Round 1$/);
    assert.equal(res.effects[0].ms, E.TOAST_MS);
    assert.deepEqual(effectTypes(res), ['toast', 'wake', 'focusPrimary', 'persist']);
    assert.equal(res.effects[1].action, 'acquire', 'a restored running turn re-acquires the lock');
  });

  it('undo: across a round boundary restores round N and currentIndex N-1', () => {
    let g = newGame(4);
    for (let i = 0; i < 3; i += 1) g = playTurn(g, T0 + i * 10 * SEC, SEC);
    const lastOfRound = ok(E.startTurn(g, T0 + 100 * SEC));
    assert.equal(lastOfRound.currentIndex, 3);
    assert.equal(lastOfRound.round, 1);
    const wrapped = ok(E.endTurn(lastOfRound, T0 + 110 * SEC));
    assert.equal(wrapped.round, 2);
    assert.equal(wrapped.currentIndex, 0);

    const undone = ok(E.undo(wrapped, T0 + 120 * SEC));
    assert.equal(undone.round, 1, 'the round pill visibly decrements');
    assert.equal(undone.currentIndex, 3);
    assert.equal(undone.seats[3].turns, 0);
    // The same holds at a two-seat wrap (13.1 × 13.3).
    let two = newGame(2);
    two = playTurn(two, T0, SEC);
    const secondSeat = ok(E.startTurn(two, T0 + 10 * SEC));
    const rolled = ok(E.endTurn(secondSeat, T0 + 20 * SEC));
    assert.equal(rolled.round, 2);
    const back = ok(E.undo(rolled, T0 + 30 * SEC));
    assert.equal(back.round, 1);
    assert.equal(back.currentIndex, 1);
  });

  it('undo: after startTurn removes the granted allotment', () => {
    const between = newGame(4);
    const started = ok(E.startTurn(between, T0));
    assert.equal(started.seats[0].bankMs, 3 * MIN);
    const undone = ok(E.undo(started, T0 + 30 * SEC));
    assert.equal(undone.phase, 'BETWEEN_TURNS');
    assert.equal(undone.seats[0].bankMs, 0, 'the allotment is taken back');
    assert.equal(undone.turnGrantedMs, 0);
    assert.equal(undone.currentIndex, 0);
    assert.deepEqual(
      JSON.parse(JSON.stringify(undone)),
      JSON.parse(JSON.stringify(between)),
      'the game is bit-identical to before START TURN'
    );
  });

  it('undo: is disabled at game start, after a rematch, and after being consumed', () => {
    const fresh = newGame(4);
    assert.equal(E.canUndo(fresh), false);
    assert.equal(E.undo(fresh, T0).error, 'NO_SNAPSHOT');

    const started = ok(E.startTurn(fresh, T0));
    assert.equal(E.canUndo(started), true);
    const undone = ok(E.undo(started, T0 + SEC));
    assert.equal(E.canUndo(undone), false, 'the snapshot is consumed');
    assert.equal(undone.undoLabel, null);
    assert.equal(E.undo(undone, T0 + 2 * SEC).error, 'NO_SNAPSHOT');

    const over = ok(E.endGame(ok(E.startTurn(fresh, T0)), T0 + 10 * SEC));
    assert.equal(E.canUndo(over), false, 'endGame drops the snapshot');
    assert.equal(E.undo(over, T0 + 11 * SEC).error, 'ILLEGAL_TRANSITION');
    const again = ok(E.rematch(over, T0 + 20 * SEC));
    assert.equal(E.canUndo(again), false, 'a rematch starts with no undo');
  });

  it('undo: a new snapshot discards the previous one (single step, no redo)', () => {
    let g = newGame(4);
    const started1 = ok(E.startTurn(g, T0));
    const ended1 = ok(E.endTurn(started1, T0 + 30 * SEC));
    const started2 = ok(E.startTurn(ended1, T0 + 40 * SEC));
    assert.equal(started2.undoLabel, "start of Eyrie Dynasties's turn — Round 1");

    const undone = ok(E.undo(started2, T0 + 50 * SEC));
    assert.equal(undone.phase, 'BETWEEN_TURNS');
    assert.equal(undone.currentIndex, 1, 'we land on the state before the SECOND transition');
    assert.equal(undone.seats[0].turns, 1, 'the first END TURN is not rewound');
    assert.equal(E.canUndo(undone), false, 'and there is no redo, and no second step back');
    // Snapshots never nest.
    assert.equal(started2.undoSnapshot.undoSnapshot, null);
  });

  it('undo: restoring TURN_RUNNING keeps the time used and re-anchors to now', () => {
    const started = ok(E.startTurn(newGame(4), T0));
    const ended = ok(E.endTurn(started, T0 + 60 * SEC));
    const undone = ok(E.undo(ended, T0 + 300 * SEC));
    assert.equal(undone.phase, 'TURN_RUNNING');
    assert.equal(undone.runningSince, T0 + 300 * SEC, 're-anchored to now');
    assert.equal(undone.seats[0].bankMs, 2 * MIN, 'the minute it played is still spent');
    assert.equal(E.remainingMs(undone, T0 + 300 * SEC), 2 * MIN,
      'only the time consumed *after* the undone transition is discarded');
    assert.equal(undone.turnUsedMs, 60 * SEC);
  });

  it('undo: a mis-tapped END TURN comes back at 2:57, not 3:00 (B1)', () => {
    // R6.4's motivating scenario: a thumb brushes the giant button three
    // seconds into a 3:00 turn, and UNDO is tapped half a second later.
    const started = ok(E.startTurn(newGame(4), T0));
    assert.equal(E.formatRemaining(E.remainingMs(started, T0 + 3 * SEC)), '2:57');
    const ended = ok(E.endTurn(started, T0 + 3 * SEC));
    assert.equal(ended.seats[0].bankMs, 177 * SEC, 'the badge reads +2:57');

    const undone = ok(E.undo(ended, T0 + 3500));
    assert.equal(undone.phase, 'TURN_RUNNING');
    assert.equal(undone.currentIndex, 0);
    assert.equal(E.formatRemaining(E.remainingMs(undone, T0 + 3500)), '2:57',
      'the seat is not made whole again');
    assert.equal(undone.seats[0].turns, 0, 'but the turn is genuinely un-committed');
    assert.equal(undone.seats[0].totalUsedMs, 0);
    // The longer the turn, the larger the gift used to be: two full minutes.
    const long = ok(E.endTurn(ok(E.startTurn(newGame(4), T0)), T0 + 120 * SEC));
    const back = ok(E.undo(long, T0 + 122 * SEC));
    assert.equal(E.remainingMs(back, T0 + 122 * SEC), 60 * SEC, '3:00 − 2:00 played');
  });

  it('undo: an END TURN tapped from TURN_EXPIRED returns to TURN_EXPIRED (R6.7)', () => {
    const expired = ok(E.tick(ok(E.startTurn(newGame(4), T0)), T0 + 3 * MIN));
    const ended = ok(E.endTurn(expired, T0 + 190 * SEC));
    const undone = ok(E.undo(ended, T0 + 195 * SEC));
    assert.equal(undone.phase, 'TURN_EXPIRED');
    assert.equal(undone.runningSince, null);
    assert.equal(undone.seats[0].bankMs, 0);
    assert.equal(undone.seats[0].zeroCount, 1, 'the zero is neither lost nor doubled');
    assert.equal(undone.turnUsedMs, 3 * MIN);
  });

  it('undo: does not revert a live settings edit (m2)', () => {
    // R6.6 scopes undo to turn transitions. Reverting settings here would also
    // desynchronise the caller's audio, wake lock and persisted defaults.
    let g = ok(E.startTurn(newGame(4), T0));
    g = ok(E.updateSettings(g, {
      soundEnabled: false, wakeLockEnabled: false, warnSeconds: 15, allotmentMinutes: 5
    }, T0 + 10 * SEC));
    const undone = ok(E.undo(g, T0 + 20 * SEC));
    assert.equal(undone.phase, 'BETWEEN_TURNS');
    assert.equal(undone.settings.soundEnabled, false);
    assert.equal(undone.settings.wakeLockEnabled, false);
    assert.equal(undone.settings.warnSeconds, 15);
    assert.equal(undone.settings.allotmentMinutes, 5);
    assert.equal(undone.seats[0].bankMs, 0, 'while the turn itself is still rewound');
    // The new allotment is what the re-started turn is granted.
    assert.equal(ok(E.startTurn(undone, T0 + 30 * SEC)).seats[0].bankMs, 5 * MIN);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// reload reconciliation
// ─────────────────────────────────────────────────────────────────────────────

describe('reload reconciliation', () => {
  /** A game saved mid-turn with `bank` remaining at time `T0`. */
  function savedRunning(bankMs, settings = {}) {
    const g = ok(E.startTurn(newGame(4, { allotmentMinutes: 5, ...settings }), T0));
    const seats = g.seats.map((s, i) => (i === 0 ? { ...s, bankMs } : s));
    return { ...g, seats };
  }

  it('reconcile: TURN_RUNNING keeps running across the gap and subtracts it once', () => {
    const saved = savedRunning(5 * MIN);
    const res = E.reconcileOnLoad(saved, T0 + 90 * SEC);
    const g = ok(res);
    assert.equal(g.phase, 'TURN_RUNNING');
    assert.equal(g.seats[0].bankMs, 210 * SEC, '5:00 − 1:30 = 3:30');
    assert.equal(g.runningSince, T0 + 90 * SEC, 're-anchored so the gap is never re-charged');
    assert.equal(E.remainingMs(g, T0 + 90 * SEC), 210 * SEC);
    assert.equal(g.pendingGapMs, 90 * SEC);
    assert.equal(g.turnUsedMs, 90 * SEC);
    assert.equal(res.effects.at(-1).type, 'persist');
    assert.ok(!res.effects.some((e) => e.type === 'alert'), 'never beeps on load');
    // Reconciling the result again immediately must not charge the gap twice.
    const twice = ok(E.reconcileOnLoad(g, T0 + 90 * SEC));
    assert.equal(twice.seats[0].bankMs, 210 * SEC);
  });

  it('reconcile: a gap larger than the bank expires the turn and increments zeroCount', () => {
    const saved = savedRunning(20 * SEC);
    const res = E.reconcileOnLoad(saved, T0 + 60 * SEC);
    const g = ok(res);
    assert.equal(g.phase, 'TURN_EXPIRED');
    assert.equal(g.seats[0].bankMs, 0);
    assert.equal(g.runningSince, null);
    assert.equal(g.seats[0].zeroCount, 1);
    assert.equal(g.zeroFired, true);
    assert.equal(g.expiredDuringGap, true);
    assert.ok(!res.effects.some((e) => e.type === 'alert'), 'the red surface carries it, not a beep');
    assert.equal(res.effects[0].type, 'announce');
    assert.equal(res.effects[0].level, 'assertive');
    assert.equal(E.formatRemaining(E.remainingMs(g, T0 + 60 * SEC)), '0:00');
    // A gap exactly equal to the bank also expires (rem <= 0).
    const exact = ok(E.reconcileOnLoad(savedRunning(60 * SEC), T0 + 60 * SEC));
    assert.equal(exact.phase, 'TURN_EXPIRED');
  });

  it('reconcile: sets pendingGapMs only above the 60s threshold', () => {
    assert.equal(ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 30 * SEC)).pendingGapMs, 0);
    assert.equal(ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 60 * SEC)).pendingGapMs, 0,
      'exactly 60s is not "more than" 60s');
    assert.equal(ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 60_001)).pendingGapMs, 60_001);
    assert.equal(E.GAP_BANNER_THRESHOLD_MS, 60_000);
    // A short gap still moves the clock; it just does not raise the banner.
    const short = ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 30 * SEC));
    assert.equal(short.seats[0].bankMs, 270 * SEC);
  });

  it('reconcile: TURN_PAUSED, BETWEEN_TURNS, TURN_EXPIRED, and GAME_OVER restore verbatim', () => {
    const running = ok(E.startTurn(newGame(4), T0));
    const cases = {
      BETWEEN_TURNS: newGame(4),
      TURN_PAUSED: ok(E.pause(running, T0 + 45 * SEC)),
      TURN_EXPIRED: ok(E.tick(running, T0 + 3 * MIN)),
      GAME_OVER: ok(E.endGame(running, T0 + 45 * SEC))
    };
    for (const [phase, game] of Object.entries(cases)) {
      const stripped = { ...game, undoSnapshot: null, undoLabel: null };
      const res = E.reconcileOnLoad(stripped, T0 + 5 * MIN);
      assert.equal(res.changed, false, `${phase} must be a no-op`);
      assert.deepEqual(res.effects, []);
      assert.deepEqual(res.game, stripped, `${phase} restored verbatim`);
      assert.equal(E.remainingMs(res.game, T0 + 999 * MIN),
        E.remainingMs(stripped, T0), `${phase} loses no time to the gap`);
    }
    // AC27 concretely: a paused reload five minutes later is unchanged.
    const paused = cases.TURN_PAUSED;
    assert.equal(E.remainingMs(ok(E.reconcileOnLoad(paused, T0)) ?? paused, T0 + 5 * MIN),
      135 * SEC);
  });

  it('reconcile: gap time accrues to turnUsedMs clamped to the pre-gap bank', () => {
    const saved = { ...savedRunning(20 * SEC), turnUsedMs: 5 * SEC };
    const g = ok(E.reconcileOnLoad(saved, T0 + 10 * MIN));
    assert.equal(g.turnUsedMs, 25 * SEC, '5s already used + the 20s the bank could pay');
    // ...and that clamped value is what reaches the seat's totals.
    const ended = ok(E.endTurn(g, T0 + 10 * MIN));
    assert.equal(ended.seats[0].totalUsedMs, 25 * SEC);
    assert.equal(ended.seats[0].longestTurnMs, 25 * SEC);
    // A partial gap accrues exactly the gap.
    const partial = ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 90 * SEC));
    assert.equal(partial.turnUsedMs, 90 * SEC);
  });

  it('restoreGap: adds the gap back, credits grantedExtraMs, and pauses', () => {
    const loaded = ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 90 * SEC));
    assert.equal(loaded.pendingGapMs, 90 * SEC);
    const res = E.restoreGap(loaded, T0 + 95 * SEC);
    const g = ok(res);
    // The clock kept running for the 5 s between the reload and the tap, and
    // that play is settled first (M2): 3:30 − 0:05 + 1:30.
    assert.equal(g.seats[0].bankMs, 295 * SEC);
    assert.equal(g.seats[0].grantedExtraMs, 90 * SEC, 'logged as a grant, visible in stats');
    assert.equal(g.phase, 'TURN_PAUSED');
    assert.equal(g.runningSince, null);
    assert.equal(g.pendingGapMs, 0, 'the banner clears');
    assert.equal(g.turnUsedMs, 95 * SEC, 'a grant never rewrites history (§9.5)');
    assert.equal(res.effects[0].type, 'toast');
    assert.equal(res.effects[0].text, 'Restored 1:30');
    assert.deepEqual(effectTypes(res), ['toast', 'focusPrimary', 'persist']);
    assert.equal(E.restoreGap(g, T0 + 96 * SEC).error, 'ILLEGAL_TRANSITION',
      'nothing left to restore');
    // Dismiss is the other way out of the banner.
    const dismissed = ok(E.dismissGap(loaded));
    assert.equal(dismissed.pendingGapMs, 0);
    assert.equal(dismissed.seats[0].bankMs, 210 * SEC, 'dismiss gives nothing back');
    assert.equal(E.dismissGap(dismissed).changed, false);
  });

  it('restoreGap: un-counts the zero when expiredDuringGap was set', () => {
    const loaded = ok(E.reconcileOnLoad(savedRunning(20 * SEC), T0 + 5 * MIN));
    assert.equal(loaded.phase, 'TURN_EXPIRED');
    assert.equal(loaded.seats[0].zeroCount, 1);
    assert.equal(loaded.pendingGapMs, 5 * MIN);

    const g = ok(E.restoreGap(loaded, T0 + 5 * MIN));
    assert.equal(g.seats[0].zeroCount, 0, 'the gap-caused zero is un-counted');
    assert.equal(g.expiredDuringGap, false);
    assert.equal(g.zeroFired, false);
    assert.equal(g.phase, 'TURN_PAUSED');
    assert.equal(g.seats[0].bankMs, 5 * MIN);
    assert.equal(g.seats[0].grantedExtraMs, 5 * MIN);
    // A zero the player earned before the gap is NOT un-counted.
    const earned = { ...loaded, expiredDuringGap: false };
    assert.equal(ok(E.restoreGap(earned, T0 + 5 * MIN)).seats[0].zeroCount, 1);
    // zeroCount never goes below zero.
    const noZero = {
      ...loaded,
      seats: loaded.seats.map((s, i) => (i === 0 ? { ...s, zeroCount: 0 } : s))
    };
    assert.equal(ok(E.restoreGap(noZero, T0 + 5 * MIN)).seats[0].zeroCount, 0);
  });

  it('restoreGap: play with the banner up is charged, not gifted back (M2)', () => {
    // The reviewer's scenario: a 5:00 turn, the phone locked for 90 s, the app
    // reloads showing 3:30 with the banner up, the table debates for 45 s with
    // the clock running, then taps Restore. 3:30 − 0:45 + 1:30 = 4:15.
    const loaded = ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 90 * SEC));
    assert.equal(E.formatRemaining(E.remainingMs(loaded, T0 + 90 * SEC)), '3:30');
    const restored = ok(E.restoreGap(loaded, T0 + 135 * SEC));
    assert.equal(E.formatRemaining(restored.seats[0].bankMs), '4:15');
    assert.equal(restored.seats[0].bankMs, 255 * SEC, 'not 5:00');
    assert.equal(restored.turnUsedMs, 135 * SEC, 'every second played is accounted for');
    // The banner is unbounded in time, so the leak used to be unbounded too.
    const late = ok(E.restoreGap(loaded, T0 + 90 * SEC + 3 * MIN));
    assert.equal(late.seats[0].bankMs, 210 * SEC - 3 * MIN + 90 * SEC);
    assert.equal(E.dismissGap(loaded).game.seats[0].bankMs, 210 * SEC,
      'dismissing still settles nothing — the clock simply keeps running');
  });

  it('restoreGap: is illegal from BETWEEN_TURNS and GAME_OVER (m7)', () => {
    // Neither can hold an open turn, so neither may be restored into one.
    const over = ok(E.endGame(ok(E.startTurn(newGame(4), T0)), T0 + 10 * SEC));
    for (const game of [
      { ...newGame(4), pendingGapMs: 90 * SEC },
      { ...over, pendingGapMs: 90 * SEC }
    ]) {
      const res = E.restoreGap(game, T0 + 20 * SEC);
      assert.equal(res.error, 'ILLEGAL_TRANSITION', `${game.phase} must refuse`);
      assert.equal(res.game, game, 'and change nothing');
      assert.equal(res.changed, false);
    }
    // The reachable phases still work.
    const loaded = ok(E.reconcileOnLoad(savedRunning(5 * MIN), T0 + 90 * SEC));
    assert.equal(E.restoreGap(loaded, T0 + 95 * SEC).error, null);
  });

  it('reconcile: a very long closure is charged exactly once and stays integral', () => {
    const saved = savedRunning(5 * MIN);
    const twelveHours = 12 * 3_600_000;
    const g = ok(E.reconcileOnLoad(saved, T0 + twelveHours));
    assert.equal(g.phase, 'TURN_EXPIRED');
    assert.equal(g.seats[0].bankMs, 0);
    assert.equal(g.turnUsedMs, 5 * MIN, 'the seat cannot use more than it had');
    assert.equal(g.pendingGapMs, twelveHours);
    assertInvariants(g);
    const restored = ok(E.restoreGap(g, T0 + twelveHours));
    assert.equal(restored.seats[0].bankMs, twelveHours);
    assert.equal(E.formatRemaining(restored.seats[0].bankMs), '12:00:00');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// lifecycle & schema
// ─────────────────────────────────────────────────────────────────────────────

describe('lifecycle & schema', () => {
  it('createGame: all banks 0, round 1, currentIndex 0, stats zeroed', () => {
    const g = newGame(4);
    assert.equal(g.schemaVersion, E.SCHEMA_VERSION);
    assert.equal(g.phase, 'BETWEEN_TURNS');
    assert.equal(g.round, 1);
    assert.equal(g.currentIndex, 0);
    assert.equal(g.runningSince, null);
    assert.equal(g.createdAt, T0);
    assert.equal(g.gameStartedAt, T0);
    assert.equal(g.endedAt, null);
    assert.equal(g.undoSnapshot, null);
    assert.equal(g.pendingGapMs, 0);
    g.seats.forEach((s, i) => {
      assert.equal(s.id, `s${i + 1}`);
      assert.equal(s.seatNumber, i + 1);
      assert.equal(s.bankMs, 0);
      assert.equal(s.turns, 0);
      assert.equal(s.totalUsedMs, 0);
      assert.equal(s.zeroCount, 0);
      assert.equal(s.grantedExtraMs, 0);
      assert.equal(s.longestTurnMs, 0);
      assert.equal(s.longestTurnRound, null);
      assert.equal(s.glyph, F.FACTIONS[i].glyph);
      assert.equal(s.fgHex, F.FACTIONS[i].fgHex, 'the paired foreground travels with the seat');
    });
    assertInvariants(g);
    // A nickname is an addition to the faction, never a replacement for it:
    // colour, glyph and faction name all still come from the faction.
    const nicknamed = E.createGame({
      seatSpecs: [
        { factionId: 7, nickname: '  Ada Lovelace ' },
        { factionId: 1 }
      ],
      settings: E.DEFAULT_SETTINGS,
      now: T0
    });
    const f7 = F.getFaction(7);
    assert.equal(nicknamed.seats[0].name, f7.name);
    assert.equal(nicknamed.seats[0].nickname, 'Ada Lovelace', 'trimmed');
    assert.equal(nicknamed.seats[0].glyph, f7.glyph);
    assert.equal(nicknamed.seats[0].colorHex, F.getFaction(nicknamed.seats[0].factionId).colorHex);
    assert.equal(nicknamed.seats[0].fgHex, f7.fgHex);
    assert.equal(E.seatLabel(nicknamed.seats[0]), 'Ada Lovelace');
    assert.equal(nicknamed.seats[1].name, F.getFaction(1).name);
    assert.equal(nicknamed.seats[1].nickname, '', 'no nickname is the normal case');
    assert.equal(E.seatLabel(nicknamed.seats[1]), F.getFaction(1).name);
    // Malformed input is a programming error, not an illegal transition.
    assert.throws(() => E.createGame({ seatSpecs: specs(1), settings: {}, now: T0 }), TypeError);
    assert.throws(() => E.createGame({ seatSpecs: specs(2), settings: {}, now: 'soon' }), TypeError);
  });

  it('rematch: same seats, order, and settings; banks, stats, and round reset', () => {
    let g = newGame(4, { allotmentMinutes: 4, warnSeconds: 15 });
    g = playTurn(g, T0, 40 * SEC);
    g = playTurn(g, T0 + 100 * SEC, 20 * SEC);
    const over = ok(E.endGame(g, T0 + 200 * SEC));
    assert.equal(E.rematch(g, T0).error, 'ILLEGAL_TRANSITION', 'only legal from GAME_OVER');

    const res = E.rematch(over, T0 + 300 * SEC);
    const again = ok(res);
    assert.equal(again.phase, 'BETWEEN_TURNS');
    assert.equal(again.round, 1);
    assert.equal(again.currentIndex, 0);
    assert.equal(again.endedAt, null);
    assert.equal(again.gameStartedAt, T0 + 300 * SEC);
    assert.deepEqual(again.settings, over.settings, 'same settings');
    assert.deepEqual(
      again.seats.map((s) => [s.id, s.seatNumber, s.name, s.colorHex, s.glyph, s.factionId]),
      over.seats.map((s) => [s.id, s.seatNumber, s.name, s.colorHex, s.glyph, s.factionId]),
      'same roster in the same order'
    );
    for (const s of again.seats) {
      assert.equal(s.bankMs, 0);
      assert.equal(s.turns, 0);
      assert.equal(s.totalUsedMs, 0);
      assert.equal(s.zeroCount, 0);
      assert.equal(s.grantedExtraMs, 0);
      assert.equal(s.longestTurnMs, 0);
      assert.equal(s.longestTurnRound, null);
    }
    assert.deepEqual(effectTypes(res), ['persist']);
    assertInvariants(again);
  });

  it('endGame: settles a running clock into the stats and freezes them', () => {
    let g = newGame(4);
    g = playTurn(g, T0, 60 * SEC);
    const running = ok(E.startTurn(g, T0 + 100 * SEC));
    const over = ok(E.endGame(running, T0 + 145 * SEC));
    assert.equal(over.phase, 'GAME_OVER');
    assert.equal(over.endedAt, T0 + 145 * SEC);
    assert.equal(over.runningSince, null);
    assert.equal(over.seats[1].turns, 1, 'the in-progress turn is committed');
    assert.equal(over.seats[1].totalUsedMs, 45 * SEC);
    assert.equal(over.seats[1].bankMs, 135 * SEC);
    assert.equal(over.undoSnapshot, null);
    assert.deepEqual(effectTypes(E.endGame(running, T0 + 145 * SEC)), ['wake', 'persist']);

    const stats = E.buildStats(over, T0 + 999 * MIN);
    assert.equal(stats.wallClockMs, 145 * SEC, 'the wall clock freezes at endedAt');
    assert.equal(stats.totalTrackedMs, 105 * SEC);
    for (const row of stats.rows) {
      if (row.turns > 0) assert.equal(row.avgPerTurnMs, row.totalUsedMs / row.turns);
    }
    // §9.6: ending from BETWEEN_TURNS must not invent a zero-length turn.
    const cleanEnd = ok(E.endGame(g, T0 + 200 * SEC));
    assert.equal(cleanEnd.seats[1].turns, 0);
    assert.equal(E.endGame(cleanEnd, T0 + 300 * SEC).error, 'ILLEGAL_TRANSITION');
  });

  it('normalizeGame: returns null for corrupt, missing, or future schemaVersion', () => {
    const good = JSON.parse(JSON.stringify(newGame(3)));
    assert.ok(E.normalizeGame(good) !== null);
    for (const bad of [null, undefined, 42, 'game', [], {}, { schemaVersion: 1 }]) {
      assert.equal(E.normalizeGame(bad), null, `normalizeGame(${JSON.stringify(bad)})`);
    }
    assert.equal(E.normalizeGame({ ...good, schemaVersion: 2 }), null, 'future version');
    assert.equal(E.normalizeGame({ ...good, schemaVersion: undefined }), null, 'missing version');
    assert.equal(E.normalizeGame({ ...good, phase: 'TURN_SPINNING' }), null, 'bogus phase');
    assert.equal(E.normalizeGame({ ...good, seats: 'nope' }), null);
    assert.equal(E.normalizeGame({ ...good, round: 0 }), null);
    // Every seat must be a faction now: a save from the mode-toggle build has a
    // seat with no recognizable faction and is discarded rather than revived.
    assert.equal(
      E.normalizeGame({
        ...good,
        seats: good.seats.map((s, i) => (i === 0
          ? { ...s, factionId: null, name: 'Ada', colorHex: '#123456' }
          : s))
      }),
      null,
      'a seat with no faction invalidates the save'
    );
    // A nickname survives the round trip; the faction fields are re-derived.
    const withNick = {
      ...good,
      seats: good.seats.map((s, i) => (i === 0
        ? { ...s, nickname: '  Anthony  ', name: 'stale', colorHex: '#000000', glyph: 'ZZ' }
        : s))
    };
    const back = E.normalizeGame(withNick);
    assert.equal(back.seats[0].nickname, 'Anthony');
    assert.equal(back.seats[0].name, F.getFaction(back.seats[0].factionId).name,
      're-derived from the faction');
    assert.equal(back.seats[0].colorHex, F.getFaction(back.seats[0].factionId).colorHex);
    assert.equal(back.seats[0].glyph, F.getFaction(back.seats[0].factionId).glyph);
    assert.equal(
      E.normalizeGame({ ...good, seats: good.seats.map((s) => ({ ...s, bankMs: 'lots' })) }),
      null, 'non-numeric bank'
    );
    assert.equal(
      E.normalizeGame({ ...good, seats: good.seats.map((s) => ({ ...s, bankMs: -1 })) }),
      null, 'negative bank'
    );
    assert.equal(E.normalizeGame({ ...good, phase: 'TURN_RUNNING', runningSince: null }), null,
      'a running game with no anchor is incoherent');
  });

  it('normalizeGame: returns null for <2 seats, >6 seats, or an out-of-range currentIndex', () => {
    const good = JSON.parse(JSON.stringify(newGame(6)));
    assert.ok(E.normalizeGame(good) !== null, 'six seats is the legal maximum');
    assert.equal(E.normalizeGame({ ...good, seats: good.seats.slice(0, 1) }), null);
    assert.equal(E.normalizeGame({ ...good, seats: [] }), null);
    const seven = { ...good, seats: [...good.seats, { ...good.seats[0], id: 's7' }] };
    assert.equal(E.normalizeGame(seven), null);
    assert.equal(E.normalizeGame({ ...good, currentIndex: 6 }), null);
    assert.equal(E.normalizeGame({ ...good, currentIndex: -1 }), null);
    assert.equal(E.normalizeGame({ ...good, currentIndex: 1.5 }), null);
    const dupIds = { ...good, seats: good.seats.map((s) => ({ ...s, id: 's1' })) };
    assert.equal(E.normalizeGame(dupIds), null, 'duplicate seat ids');
    // Missing optional counters are filled in rather than rejected.
    const sparse = {
      ...good,
      turnUsedMs: undefined,
      pendingGapMs: undefined,
      seats: good.seats.map((s) => ({ ...s, zeroCount: undefined, longestTurnRound: undefined }))
    };
    const filled = E.normalizeGame(sparse);
    assert.ok(filled !== null);
    assert.equal(filled.turnUsedMs, 0);
    assert.equal(filled.pendingGapMs, 0);
    assert.equal(filled.seats[0].zeroCount, 0);
    assert.equal(filled.seats[0].longestTurnRound, null);
    assertInvariants(filled);
  });

  it('normalizeGame: repairs states the machine can never produce (m3)', () => {
    const expired = JSON.parse(JSON.stringify(
      ok(E.tick(ok(E.startTurn(newGame(3), T0)), T0 + 3 * MIN))
    ));
    // A red "time expired" screen with 3:00 on the clock has no legal exit but
    // END TURN, and no way to spend the time it is showing.
    const withBank = {
      ...expired,
      zeroFired: false,
      seats: expired.seats.map((s, i) => (i === 0 ? { ...s, bankMs: 3 * MIN } : s))
    };
    const fixed = E.normalizeGame(withBank);
    assert.ok(fixed !== null, 'repaired, not thrown away');
    assert.equal(fixed.seats[0].bankMs, 0);
    assert.equal(fixed.zeroFired, true, 'so the zero alert cannot fire a second time');
    assert.equal(E.formatRemaining(E.remainingMs(fixed, T0 + 9 * MIN)), '0:00');
    assertInvariants(fixed);
    // Only the current seat is touched.
    assert.equal(fixed.seats[1].bankMs, expired.seats[1].bankMs);

    // GAME_OVER with no endedAt makes the stats wall clock count up forever.
    const over = JSON.parse(JSON.stringify(
      ok(E.endGame(ok(E.startTurn(newGame(3), T0)), T0 + 45 * SEC))
    ));
    const noEnd = E.normalizeGame({ ...over, endedAt: null });
    assert.ok(noEnd !== null);
    assert.equal(noEnd.endedAt, over.gameStartedAt);
    assert.equal(E.buildStats(noEnd, T0 + 99 * MIN).wallClockMs,
      E.buildStats(noEnd, T0 + 5 * MIN).wallClockMs, 'frozen, not counting up');
    assert.equal(E.normalizeGame(over).endedAt, T0 + 45 * SEC, 'a real endedAt survives');
  });

  it('normalizeGame: always clears undoSnapshot', () => {
    const started = ok(E.startTurn(newGame(3), T0));
    assert.ok(started.undoSnapshot !== null);
    const roundTripped = E.normalizeGame(JSON.parse(JSON.stringify(started)));
    assert.equal(roundTripped.undoSnapshot, null);
    assert.equal(roundTripped.undoLabel, null);
    assert.equal(E.canUndo(roundTripped), false, 'the Undo button is disabled after a reload');
    // The rest of the game survives the round trip intact.
    assert.equal(roundTripped.phase, 'TURN_RUNNING');
    assert.equal(roundTripped.runningSince, T0);
    assert.equal(roundTripped.seats[0].bankMs, 3 * MIN);
  });

  it('engine: a seeded multi-round walk conserves time exactly after every transition', () => {
    // The property: after *every* single transition, over the full transition
    // set, in legal and illegal orders,
    //
    //   Σ bank + Σ used  ==  Σ allotments granted + Σ extra granted − Σ forfeited
    //
    // with the forfeited (capped-away) term tracked explicitly by the harness.
    // Undo rewinds grants, so the harness mirrors the engine's single snapshot
    // slot with a ledger snapshot taken and consumed at exactly the same points.
    const rng = seededRng(0x5EEDC0DE);
    const pick = (list) => list[Math.floor(rng() * list.length)];

    for (let run = 0; run < 40; run += 1) {
      let g = newGame(2 + Math.floor(rng() * 5), {
        allotmentMinutes: pick([0.1, 0.5, 1, 3, 7.3]),
        bankCapEnabled: rng() < 0.5,
        bankCapMinutes: pick([0.1, 2, 6, 240]),
        warnSeconds: pick([0, 15, 30, 600]),
        grantStepSeconds: pick([15, 60, 300])
      });
      let now = T0;
      /** Allotment milliseconds the engine has been asked to grant. */
      let granted = 0;
      /** Milliseconds the cap was entitled to refuse. */
      let forfeited = 0;
      /** Mirrors the engine's one undo snapshot: `null` when it holds none. */
      let ledger = null;

      const conserved = (label) => {
        assert.equal(
          timeHeld(g),
          granted + extraGranted(g) - forfeited,
          `run ${run} — ${label}: time is not conserved`
        );
      };
      conserved('new game');

      for (let step = 0; step < 60; step += 1) {
        const before = g;
        let move = pick([
          'startTurn', 'startTurn', 'endTurn', 'endTurn', 'pause', 'resume',
          'tick', 'tick', 'tick', 'expire', 'grantExtra', 'undo', 'undo',
          'restoreGap', 'dismissGap', 'reload', 'settings'
        ]);
        // The clock: mostly forwards in render-sized or table-sized steps, and
        // sometimes backwards (an NTP correction or an edited system clock).
        now += pick([
          Math.floor(rng() * 200),
          Math.floor(rng() * 5000),
          Math.floor(rng() * 90_000),
          -Math.floor(rng() * 120_000)
        ]);
        // Steer into the states the leaks lived in rather than waiting for the
        // dice: a closed app long enough to raise the banner, and a Restore or
        // Dismiss while the banner is up.
        if (before.pendingGapMs > 0 && rng() < 0.6) move = pick(['restoreGap', 'restoreGap', 'dismissGap']);
        if (move === 'expire') now += 10 * 60_000;
        if (move === 'reload' && rng() < 0.5) now += 61_000 + Math.floor(rng() * 600_000);
        // Measured at the same instant on both sides, so a clock that moved
        // backwards is not itself mistaken for a refund.
        const spentBefore = timeSpent(before, now);

        /** @type {import('../js/engine.js').Result|null} */
        let res = null;
        let undoingAStartTurn = false;
        let pendingLedger = null;

        switch (move) {
          case 'startTurn': {
            const exp = expectedGrant(g);
            res = E.startTurn(g, now);
            if (res.error === null) {
              pendingLedger = { granted, forfeited }; // snapshot precedes the grant
              granted += exp.allotment;
              forfeited += exp.forfeited;
              assert.equal(res.game.seats[res.game.currentIndex].bankMs, exp.after,
                `run ${run} — the grant did not follow R4.3`);
              assert.equal(res.game.turnGrantedMs, exp.allotment - exp.forfeited);
              assert.ok(res.game.turnGrantedMs >= 0, 'turnGrantedMs must never be negative');
              assert.ok(res.game.seats[res.game.currentIndex].bankMs >= exp.carryIn,
                'a grant must never shrink a bank');
            }
            break;
          }
          case 'endTurn':
            res = E.endTurn(g, now);
            if (res.error === null) pendingLedger = { granted, forfeited };
            break;
          case 'pause': res = E.pause(g, now); break;
          case 'resume': res = E.resume(g, now); break;
          case 'tick':
          case 'expire': res = E.tick(g, now); break;
          case 'grantExtra': res = E.grantExtra(g, now); break;
          case 'undo':
            undoingAStartTurn = E.canUndo(g) && g.undoSnapshot.phase === 'BETWEEN_TURNS';
            res = E.undo(g, now);
            break;
          case 'restoreGap': res = E.restoreGap(g, now); break;
          case 'dismissGap': res = E.dismissGap(g); break;
          case 'settings': {
            // A cap set below a bank that already exists is legal (R5.3 only
            // enforces cap ≥ allotment) and is exactly where the cap used to
            // start eating banked time.
            const biggestBank = Math.max(...g.seats.map((s) => s.bankMs));
            res = E.updateSettings(g, pick([
              { allotmentMinutes: 0.5 + rng() * 9 },
              { bankCapEnabled: true, bankCapMinutes: 0.5 + rng() * 4 }, // may bite a big bank
              { bankCapEnabled: true, bankCapMinutes: 1, allotmentMinutes: 0.5 }, // biting hard
              { bankCapEnabled: false },
              { warnSeconds: Math.floor(rng() * 60) },
              {
                bankCapEnabled: true,
                allotmentMinutes: 0.1,
                bankCapMinutes: Math.max(0.1, Math.round(biggestBank / 12_000) / 10)
              }
            ]), now);
            break;
          }
          case 'reload': {
            // A full trip through storage, then the load-time reconciliation.
            const restored = E.normalizeGame(JSON.parse(JSON.stringify(g)));
            assert.ok(restored !== null, `run ${run} — a live game failed to normalize`);
            g = restored;
            ledger = null; // R10.2: the snapshot does not survive a reload
            conserved(`${move} (normalize)`);
            res = E.reconcileOnLoad(g, now);
            break;
          }
          default: throw new Error(`unknown move ${move}`);
        }

        assert.ok(
          res.error === null || res.error === 'ILLEGAL_TRANSITION' || res.error === 'NO_SNAPSHOT',
          `run ${run} — unexpected error ${res.error}`
        );
        if (res.error !== null) {
          assert.equal(res.game, g, `${move} must return its argument unchanged on refusal`);
          assert.equal(res.changed, false);
          continue;
        }

        g = res.game;
        if (move === 'undo') {
          assert.ok(ledger !== null, `run ${run} — undo succeeded with no ledger snapshot`);
          granted = ledger.granted;
          forfeited = ledger.forfeited;
          ledger = null;
        } else if (pendingLedger !== null) {
          ledger = pendingLedger;
        }
        assert.equal(E.canUndo(g), ledger !== null,
          `run ${run} — the harness ledger and the engine snapshot disagree after ${move}`);

        conserved(`step ${step}: ${move}`);
        assertInvariants(g);

        // No transition may give back time already spent. The one designed
        // exception is undoing a START TURN, which un-plays the whole turn
        // (R6.7); undoing an END TURN must not (B1).
        if (!undoingAStartTurn) {
          assert.ok(
            timeSpent(g, now) >= spentBefore,
            `run ${run} step ${step} — ${move} refunded `
            + `${spentBefore - timeSpent(g, now)} ms of play (${before.phase} → ${g.phase})`
          );
        }
        assert.ok(Number.isInteger(E.remainingMs(g, now)));
      }
    }
  });

  it('engine: every stored ms field is an integer after a 50-transition random walk', () => {
    const rng = seededRng(20260829);
    for (let run = 0; run < 12; run += 1) {
      let g = newGame(2 + Math.floor(rng() * 5), {
        allotmentMinutes: [0.1, 0.5, 1, 3, 7.3][Math.floor(rng() * 5)],
        bankCapEnabled: rng() < 0.5,
        bankCapMinutes: [0.1, 2, 6, 240][Math.floor(rng() * 4)],
        warnSeconds: [0, 15, 30, 600][Math.floor(rng() * 4)],
        grantStepSeconds: [15, 60, 300][Math.floor(rng() * 3)]
      });
      let now = T0;
      const actions = [
        (x, t) => E.startTurn(x, t), (x, t) => E.endTurn(x, t),
        (x, t) => E.pause(x, t), (x, t) => E.resume(x, t),
        (x, t) => E.tick(x, t), (x, t) => E.grantExtra(x, t),
        (x, t) => E.undo(x, t), (x, t) => E.restoreGap(x, t),
        (x, t) => E.dismissGap(x), (x, t) => E.reconcileOnLoad(x, t),
        (x, t) => E.updateSettings(x, { allotmentMinutes: 1 + rng() * 9 }, t)
      ];
      for (let step = 0; step < 50; step += 1) {
        now += Math.floor(rng() * 90_000) - 5000; // includes backwards jumps
        const res = actions[Math.floor(rng() * actions.length)](g, now);
        assert.ok(res.error === null || res.error === 'ILLEGAL_TRANSITION' || res.error === 'NO_SNAPSHOT',
          `unexpected error ${res.error}`);
        if (res.error === null) g = res.game;
        assertInvariants(g);
        assert.ok(Number.isInteger(E.remainingMs(g, now)));
        for (const seat of g.seats) {
          assert.ok(Number.isInteger(E.seatBankMs(g, seat.id, now)));
        }
      }
      // The stats view survives whatever state the walk left behind.
      const stats = E.buildStats(g, now);
      assert.ok(Number.isInteger(stats.totalTrackedMs));
      assert.ok(typeof E.buildSummaryText(g, now) === 'string');
    }
  });

  it('engine: no transition mutates the game object it was given', () => {
    const build = () => {
      let g = newGame(3);
      g = playTurn(g, T0, 20 * SEC);
      return ok(E.startTurn(g, T0 + 60 * SEC));
    };
    const calls = [
      ['startTurn', (g) => E.startTurn(g, T0 + 90 * SEC)],
      ['endTurn', (g) => E.endTurn(g, T0 + 90 * SEC)],
      ['pause', (g) => E.pause(g, T0 + 90 * SEC)],
      ['resume', (g) => E.resume(g, T0 + 90 * SEC)],
      ['tick', (g) => E.tick(g, T0 + 90 * SEC)],
      ['tick-to-zero', (g) => E.tick(g, T0 + 900 * SEC)],
      ['tick-backwards', (g) => E.tick(g, T0)],
      ['grantExtra', (g) => E.grantExtra(g, T0 + 90 * SEC)],
      ['undo', (g) => E.undo(g, T0 + 90 * SEC)],
      ['endGame', (g) => E.endGame(g, T0 + 90 * SEC)],
      ['reconcileOnLoad', (g) => E.reconcileOnLoad(g, T0 + 900 * SEC)],
      ['restoreGap', (g) => E.restoreGap(g, T0 + 90 * SEC)],
      ['dismissGap', (g) => E.dismissGap(g)],
      ['updateSettings', (g) => E.updateSettings(g, { warnSeconds: 15 }, T0 + 90 * SEC)]
    ];
    for (const [name, call] of calls) {
      const game = build();
      const before = JSON.stringify(game);
      const res = call(deepFreeze(game)); // any in-place write would throw here
      assert.equal(JSON.stringify(game), before, `${name} mutated its argument`);
      if (res.changed) assert.notEqual(res.game, game, `${name} must return a new object`);
    }
    // Selectors are read-only too.
    const g = deepFreeze(build());
    E.buildStats(g, T0 + 90 * SEC);
    E.buildSummaryText(g, T0 + 90 * SEC);
    E.compositionLine(g);
    assert.ok(Object.isFrozen(g));
  });

  it('engine: illegal transitions return ILLEGAL_TRANSITION and change nothing', () => {
    const between = newGame(3);
    const running = ok(E.startTurn(between, T0));
    const paused = ok(E.pause(running, T0 + 10 * SEC));
    const expired = ok(E.tick(running, T0 + 3 * MIN));
    const over = ok(E.endGame(running, T0 + 10 * SEC));
    const table = [
      [between, ['endTurn', 'pause', 'resume', 'grantExtra', 'rematch']],
      [running, ['startTurn', 'resume', 'grantExtra', 'rematch']],
      [paused, ['startTurn', 'pause', 'grantExtra', 'rematch']],
      [expired, ['startTurn', 'pause', 'resume', 'rematch']],
      [over, ['startTurn', 'endTurn', 'pause', 'resume', 'grantExtra', 'endGame', 'undo']]
    ];
    for (const [game, illegalCalls] of table) {
      for (const name of illegalCalls) {
        const res = E[name](game, T0 + 5 * MIN);
        assert.equal(res.error, 'ILLEGAL_TRANSITION', `${game.phase} → ${name}`);
        assert.equal(res.changed, false);
        assert.deepEqual(res.effects, []);
        assert.equal(res.game, game, `${game.phase} → ${name} returned a different object`);
      }
    }
    // A genuinely malformed argument is a programming error and throws.
    assert.throws(() => E.startTurn(null, T0), TypeError);
    assert.throws(() => E.tick({ seats: [] }, 'now'), TypeError);
    assert.throws(() => E.remainingMs(newGame(2), NaN), TypeError);
  });

  it('updateSettings: allotment changes take effect only at the next startTurn', () => {
    const running = ok(E.startTurn(newGame(4), T0));
    assert.equal(E.remainingMs(running, T0), 3 * MIN);
    const patched = ok(E.updateSettings(running, { allotmentMinutes: 10 }, T0 + 30 * SEC));
    assert.equal(patched.settings.allotmentMinutes, 10);
    assert.equal(E.remainingMs(patched, T0 + 30 * SEC), 150 * SEC, 'the running turn is untouched');
    assert.equal(patched.seats[0].bankMs, 3 * MIN);

    const next = ok(E.startTurn(ok(E.endTurn(patched, T0 + 30 * SEC)), T0 + 40 * SEC));
    assert.equal(E.currentSeat(next).bankMs, 10 * MIN, 'the new allotment applies here');
    assert.deepEqual(effectTypes(E.updateSettings(running, { warnSeconds: 15 }, T0)), ['persist']);

    // A cap patched below the allotment is raised, never left deadlocked.
    const capped = ok(E.updateSettings(running, { bankCapEnabled: true, bankCapMinutes: 1 }, T0));
    assert.equal(capped.settings.bankCapMinutes, 3);
    assert.ok(E.validateSettings(capped.settings).ok);

    // warnSeconds applies to the current turn, but only in the suppressing direction.
    const raised = ok(E.updateSettings(running, { warnSeconds: 600 }, T0 + 30 * SEC));
    assert.equal(raised.warnFired, true, 'a threshold above the remaining time is suppressed');
    const lowered = ok(E.updateSettings(running, { warnSeconds: 15 }, T0 + 30 * SEC));
    assert.equal(lowered.warnFired, false, 'a reachable threshold can still fire');
    const alreadyFired = ok(E.updateSettings(
      ok(E.tick(running, T0 + 150 * SEC)), { warnSeconds: 5 }, T0 + 150 * SEC
    ));
    assert.equal(alreadyFired.warnFired, true, 'a fired warning never re-fires in one turn');
  });

  it('engine: rollover accumulates across many rounds and stays exact', () => {
    // Four seats, 3:00 each, everyone uses 1:00 a turn for 20 rounds: each seat
    // should be sitting on 40 minutes with no drift and no float.
    let g = newGame(4);
    let t = T0;
    for (let round = 0; round < 20; round += 1) {
      for (let seat = 0; seat < 4; seat += 1) {
        g = ok(E.startTurn(g, t));
        t += 60 * SEC;
        g = ok(E.endTurn(g, t));
        t += 3 * SEC; // between-turn shuffling costs nothing
      }
    }
    assert.equal(g.round, 21);
    for (const seat of g.seats) {
      assert.equal(seat.bankMs, 40 * MIN, 'twenty rounds of 2:00 rollover');
      assert.equal(seat.turns, 20);
      assert.equal(seat.totalUsedMs, 20 * MIN);
      assert.ok(Number.isInteger(seat.bankMs));
    }
    assertInvariants(g);
    // Above an hour the badge and numeral switch format (13.6).
    const started = ok(E.startTurn(g, t));
    assert.equal(E.formatRemaining(E.remainingMs(started, t)), '43:00');
    assert.equal(E.formatBadge(started.seats[1].bankMs), '+40:00');
    const big = ok(E.startTurn(
      { ...g, seats: g.seats.map((s, i) => (i === 0 ? { ...s, bankMs: 2 * 3_600_000 } : s)) }, t
    ));
    assert.equal(E.formatRemaining(E.remainingMs(big, t)), '2:03:00');
    assert.equal(E.formatBadge(E.remainingMs(big, t)), '+2h03');
  });

  it('engine: a two-player game runs end to end with a zero on the first turn', () => {
    // 13.1 × 13.2: N=2, seat 1 expires on its very first turn.
    let g = newGame(2, { allotmentMinutes: 1, warnSeconds: 15 });
    g = ok(E.startTurn(g, T0));
    const warned = E.tick(g, T0 + 45 * SEC);
    assert.equal(warned.effects[0].kind, 'warn');
    g = ok(E.tick(warned.game, T0 + 60 * SEC));
    assert.equal(g.phase, 'TURN_EXPIRED');
    assert.equal(g.seats[0].zeroCount, 1, 'zeroCount is 1 on turn 1');
    assert.equal(g.round, 1, 'nothing about round 1 is special');

    g = ok(E.endTurn(g, T0 + 70 * SEC));
    assert.equal(g.currentIndex, 1);
    assert.equal(g.round, 1);
    g = ok(E.endTurn(ok(E.startTurn(g, T0 + 80 * SEC)), T0 + 100 * SEC));
    assert.equal(g.round, 2, 'the round wraps after the second seat');
    assert.equal(g.currentIndex, 0);

    const second = ok(E.startTurn(g, T0 + 110 * SEC));
    assert.equal(E.currentSeat(second).bankMs, 60 * SEC, 'carry-in is 0 after expiring');
    assert.equal(E.compositionLine(second), '1:00 allotment');
    assert.equal(E.nextSeat(second).id, 's2');
    const stats = E.buildStats(second, T0 + 110 * SEC);
    assert.equal(stats.rows[0].zeroCount, 1);
    assert.equal(stats.rows[0].turns, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// storage
// ─────────────────────────────────────────────────────────────────────────────

describe('storage', () => {
  /**
   * A minimal in-file `localStorage` stub. No dependencies, no jsdom.
   * @param {{throwOnWrite?: boolean, throwOnRead?: boolean, seed?: Record<string,string>}} [opts]
   */
  function stubStorage(opts = {}) {
    const map = new Map(Object.entries(opts.seed ?? {}));
    return {
      map,
      getItem(key) {
        if (opts.throwOnRead) throw new DOMException('SecurityError');
        return map.has(key) ? map.get(key) : null;
      },
      setItem(key, value) {
        if (opts.throwOnWrite) throw new DOMException('QuotaExceededError');
        map.set(key, String(value));
      },
      removeItem(key) {
        if (opts.throwOnWrite) throw new DOMException('QuotaExceededError');
        map.delete(key);
      }
    };
  }

  /** Install a stub for the duration of `fn`, then restore. */
  function withStorage(stub, fn) {
    const had = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
    const prev = had ? globalThis.localStorage : undefined;
    Object.defineProperty(globalThis, 'localStorage', {
      value: stub, configurable: true, writable: true
    });
    try {
      return fn();
    } finally {
      if (had) {
        Object.defineProperty(globalThis, 'localStorage', {
          value: prev, configurable: true, writable: true
        });
      } else {
        delete globalThis.localStorage;
      }
    }
  }

  it('storage: saveGame strips undoSnapshot and undoLabel', () => {
    const store = stubStorage();
    withStorage(store, () => {
      const game = ok(E.startTurn(newGame(3), T0));
      assert.ok(game.undoSnapshot !== null, 'the fixture really has a snapshot');
      assert.equal(S.saveGame(game), true);
      const raw = store.map.get(S.KEY_GAME);
      assert.ok(!raw.includes('undoSnapshot'), 'the snapshot never reaches storage');
      assert.ok(!raw.includes('undoLabel'));
      const parsed = JSON.parse(raw);
      assert.equal(parsed.undoSnapshot, undefined);
      assert.equal(parsed.schemaVersion, E.SCHEMA_VERSION);
      assert.equal(parsed.turnUsedMs, 0, 'the in-progress turn usage IS persisted (§9.2)');
      const { game: loaded, status } = S.loadGame();
      assert.equal(status, 'ok');
      assert.equal(loaded.undoSnapshot, null);
      assert.equal(E.canUndo(loaded), false);
      assert.equal(loaded.seats[0].bankMs, 3 * MIN);
      assert.equal(loaded.runningSince, T0);
      // clearGame removes it.
      assert.equal(S.clearGame(), true);
      assert.deepEqual(S.loadGame(), { game: null, status: 'empty' });
    });
  });

  it('storage: a throwing localStorage yields false and never propagates', () => {
    withStorage(stubStorage({ throwOnWrite: true }), () => {
      assert.equal(S.isAvailable(), false);
      assert.equal(S.saveGame(newGame(2)), false);
      assert.equal(S.saveSettings(E.DEFAULT_SETTINGS), false);
      assert.equal(S.clearGame(), false);
      assert.deepEqual(S.loadGame(), { game: null, status: 'unavailable' });
      assert.deepEqual(S.loadSettings(), { settings: { ...E.DEFAULT_SETTINGS }, ok: false });
    });
    withStorage(stubStorage({ throwOnRead: true }), () => {
      assert.equal(S.isAvailable(), false);
      assert.equal(S.loadGame().game, null);
      assert.equal(S.loadSettings().ok, false);
    });
    // No storage object at all (a hardened browser) is equally survivable.
    withStorage(undefined, () => {
      assert.equal(S.isAvailable(), false);
      assert.equal(S.saveGame(newGame(2)), false);
      assert.equal(S.clearGame(), false);
      assert.deepEqual(S.loadGame(), { game: null, status: 'unavailable' });
      assert.equal(S.loadSettings().ok, false);
    });
  });

  it('storage: loadGame reports corrupt for bad JSON and version for a future schema', () => {
    const good = JSON.parse(JSON.stringify(newGame(3)));
    withStorage(stubStorage({ seed: { [S.KEY_GAME]: '{not json' } }), () => {
      assert.deepEqual(S.loadGame(), { game: null, status: 'corrupt' });
    });
    withStorage(stubStorage({ seed: { [S.KEY_GAME]: '"a string"' } }), () => {
      assert.equal(S.loadGame().status, 'corrupt');
    });
    withStorage(stubStorage({ seed: { [S.KEY_GAME]: JSON.stringify({ ...good, schemaVersion: 9 }) } }), () => {
      assert.deepEqual(S.loadGame(), { game: null, status: 'version' });
    });
    withStorage(stubStorage({ seed: { [S.KEY_GAME]: JSON.stringify({ ...good, schemaVersion: undefined }) } }), () => {
      assert.equal(S.loadGame().status, 'version', 'a missing version is a version failure');
    });
    withStorage(stubStorage({ seed: { [S.KEY_GAME]: JSON.stringify({ ...good, seats: [] }) } }), () => {
      assert.equal(S.loadGame().status, 'corrupt', 'structurally invalid games are discarded');
    });
    withStorage(stubStorage({ seed: { [S.KEY_GAME]: JSON.stringify(good) } }), () => {
      assert.equal(S.loadGame().status, 'ok');
    });
  });

  it('storage: settings round-trip and survive a corrupt blob', () => {
    const store = stubStorage();
    withStorage(store, () => {
      assert.deepEqual(S.loadSettings(), { settings: { ...E.DEFAULT_SETTINGS }, ok: false },
        'an empty store yields the factory defaults');
      const custom = E.normalizeSettings({ ...E.DEFAULT_SETTINGS, allotmentMinutes: 5, theme: 'dark' });
      assert.equal(S.saveSettings(custom), true);
      const { settings, ok: loadedOk } = S.loadSettings();
      assert.equal(loadedOk, true);
      assert.deepEqual(settings, custom);
      // A hand-corrupted blob never crashes the wizard.
      store.map.set(S.KEY_SETTINGS, '{{{');
      assert.deepEqual(S.loadSettings(), { settings: { ...E.DEFAULT_SETTINGS }, ok: false });
      store.map.set(S.KEY_SETTINGS, JSON.stringify({ allotmentMinutes: 'lots', warnSeconds: -9 }));
      const salvaged = S.loadSettings();
      assert.equal(salvaged.ok, true);
      assert.equal(salvaged.settings.allotmentMinutes, 3, 'junk fields fall back to defaults');
      assert.equal(salvaged.settings.warnSeconds, 0, 'out-of-range fields are clamped');
      assert.equal(S.KEY_SETTINGS, 'rootTimer.settings.v1');
      assert.equal(S.KEY_GAME, 'rootTimer.game.v1');
    });
  });

  it('storage: a saved running game reloads and reconciles the closed-app gap', () => {
    // End-to-end AC24: save mid-turn, "reload" 90 s later, land on 3:30 + banner.
    const store = stubStorage();
    withStorage(store, () => {
      const running = ok(E.startTurn(newGame(4, { allotmentMinutes: 5 }), T0));
      assert.equal(S.saveGame(running), true);
      const { game: loaded, status } = S.loadGame();
      assert.equal(status, 'ok');
      const res = E.reconcileOnLoad(loaded, T0 + 90 * SEC);
      const g = ok(res);
      assert.equal(g.phase, 'TURN_RUNNING');
      assert.equal(E.formatRemaining(E.remainingMs(g, T0 + 90 * SEC)), '3:30');
      assert.equal(g.pendingGapMs, 90 * SEC);
      assert.equal(E.formatElapsed(g.pendingGapMs), '1:30');
      assert.equal(E.canUndo(g), false, 'the Undo button is disabled after a reload');
      assertInvariants(g);
    });
  });
});
