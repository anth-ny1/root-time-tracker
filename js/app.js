/**
 * @file The composition root: boot, event wiring, the render loop, the effect
 * dispatcher, persistence, the wake lock, and the setup wizard controller.
 *
 * Every user action funnels through {@link commit}, so there is exactly one
 * place where an engine `Result` is honored: the game object is replaced, the
 * effects are applied in order, and the screen is repainted. The engine decides
 * every rule; this file only asks it questions and obeys the answers. When the
 * engine says a transition is illegal, the UI surfaces it as a toast rather
 * than working around it.
 */

import * as E from './engine.js';
import * as S from './storage.js';
import * as A from './audio.js';
import * as UI from './ui.js';
import { FACTIONS, getFaction } from './factions.js';

// ─────────────────────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────────────────────

/** @type {import('./engine.js').Game|null} The one live game, or null. */
let game = null;

/** Defaults for the *next* game (§9.3). */
let defaultSettings = E.normalizeSettings(E.DEFAULT_SETTINGS);

/** The non-persisted view struct (§5 step 3). */
const vs = {
  /** @type {'idle'|'setup'|'play'|'stats'} */
  screen: 'idle',
  /** @type {'peek'|'final'} */
  statsMode: 'final',
  extraArmed: false,
  storageWarned: false,
  /** @type {any} */
  setup: null,
  /** @type {{seatIndex:number, nickname:string, error:string}|null} */
  nickDraft: null
};

let intervalId = 0;
let expiryId = 0;
let warnId = 0;
let extraArmId = 0;
let uidSeq = 0;

/** @type {any} */
let wakeSentinel = null;
let wakeWanted = false;
let wakeNoteShown = false;

/** @type {(() => void)|null} What the confirm sheet's Yes button will run. */
let pendingConfirm = null;

/** The last roster seen this session, so a new game can pre-fill it (MN16). */
let lastRosterSource = null;

/**
 * Which expansion boxes are on the table, chosen on the entry screen. Factions
 * from an unchecked box are kept out of the draft entirely.
 * @type {Set<string>}
 */
let enabledBoxes = new Set(FACTIONS.map((f) => f.box));

/**
 * The base game, which is never optional — you cannot play an expansion without
 * it, so it is not offered as a choice and is always in `enabledBoxes`.
 */
const BASE_BOX = 'Base';

/** Every box in roster order, with how many factions it brings. */
function allBoxes() {
  const seen = [];
  for (const f of FACTIONS) {
    const found = seen.find((b) => b.name === f.box);
    if (found) found.count += 1;
    else seen.push({ name: f.box, count: 1 });
  }
  return seen;
}

/** Just the expansions — what the entry screen actually lets you toggle. */
function expansionBoxes() {
  return allBoxes().filter((b) => b.name !== BASE_BOX);
}

/** @returns {Set<number>} Ids the table can actually draft from. */
function allowedFactionIds() {
  return new Set(FACTIONS.filter((f) => enabledBoxes.has(f.box)).map((f) => f.id));
}

/** @returns {number} Seats the enabled boxes can dress, capped at MAX_SEATS. */
function maxSeats() {
  return Math.min(E.MAX_SEATS, allowedFactionIds().size);
}

/** Per-control double-tap guard (13.11). @type {Map<string, number>} */
const lastTap = new Map();

// ─────────────────────────────────────────────────────────────────────────────
// Small utilities
// ─────────────────────────────────────────────────────────────────────────────

/** @param {string} id @returns {any} */
function el(id) {
  return document.getElementById(id);
}

/**
 * Bind a click handler that can never take the page down.
 * @param {string} id
 * @param {(ev: Event) => void} handler
 * @returns {void}
 */
function on(id, handler) {
  const node = el(id);
  if (!node) return;
  node.addEventListener('click', (ev) => {
    try {
      handler(ev);
    } catch (err) {
      softFail(err);
    }
  });
}

/**
 * Bind a non-click handler with the same protection.
 * @param {string} id
 * @param {string} type
 * @param {(ev: Event) => void} handler
 * @returns {void}
 */
function onEvent(id, type, handler) {
  const node = el(id);
  if (!node) return;
  node.addEventListener(type, (ev) => {
    try {
      handler(ev);
    } catch (err) {
      softFail(err);
    }
  });
}

/**
 * An unexpected throw must never leave the UI dead: report it to the player as
 * a toast, keep the loop alive, and leave a breadcrumb that is not a console
 * *error* (the app's console must stay clean).
 * @param {unknown} err
 * @returns {void}
 */
function softFail(err) {
  try {
    console.warn('root-timer: recovered from an unexpected failure', err);
    UI.showToast('Something went wrong — the clock is still running.', 3000);
  } catch {
    /* nothing left to do */
  }
}

/**
 * 400 ms per-control guard against a double-tap (or a `touchend` + `click`
 * pair) skipping a seat. Returns `true` when the tap should be swallowed.
 * @param {string} id
 * @returns {boolean}
 */
function tooSoon(id, windowMs = E.DOUBLE_TAP_GUARD_MS) {
  const now = Date.now();
  const previous = lastTap.get(id) || 0;
  if (now - previous < windowMs) return true;
  lastTap.set(id, now);
  return false;
}

/**
 * The guard for a deliberate second tap on a two-step confirm. The full 400 ms
 * window exists to stop a double-tap skipping a seat; a confirm button already
 * has its own arming step, and an eager thumb on the red screen was getting
 * nothing at all (MJ5). 120 ms is still past any touch/click duplicate pair.
 */
const CONFIRM_TAP_GUARD_MS = 120;

/**
 * Unbiased-enough uniform float in `[0,1)` from `crypto.getRandomValues`
 * (available even on an insecure LAN origin), built from 53 random bits so the
 * modulo bias in a Fisher–Yates index is below one part in 2^53.
 * @returns {number}
 */
const rngBuffer = new Uint32Array(2);
function rng() {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(rngBuffer);
    return ((rngBuffer[0] >>> 5) * 67108864 + (rngBuffer[1] >>> 6)) / 9007199254740992;
  }
  return Math.random();
}

/**
 * Speak a duration the way a person would, for the live regions.
 * @param {number} ms
 * @returns {string}
 */
function spokenDuration(ms) {
  const total = Math.round(Math.max(0, ms) / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  const parts = [];
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  if (seconds > 0 || minutes === 0) parts.push(`${seconds} second${seconds === 1 ? '' : 's'}`);
  return parts.join(' ');
}

/**
 * @param {string} code
 * @returns {string} A human sentence for an engine error code.
 */
function errorMessage(code) {
  if (code === 'NO_SNAPSHOT') return 'There is nothing to undo.';
  return 'That isn’t possible right now.';
}

// ─────────────────────────────────────────────────────────────────────────────
// Persistence, theme, wake lock
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Write the game, surfacing a failed write as the one-off storage banner
 * (R10.4, AC28).
 * @returns {void}
 */
function persist() {
  if (!game) return;
  const ok = S.saveGame(game);
  if (!ok && !vs.storageWarned) {
    vs.storageWarned = true;
    UI.setStorageBanner(true);
  }
}

/**
 * @param {'system'|'light'|'dark'} theme
 * @returns {void}
 */
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  else delete root.dataset.theme;
}

/**
 * Request the screen wake lock. Absent on an insecure LAN origin and on several
 * browsers, so every failure path ends in a visible note rather than an error
 * (R2, R11.3, AC30).
 * @returns {Promise<void>}
 */
async function acquireWake() {
  wakeWanted = true;
  if (!game || game.settings.wakeLockEnabled !== true) return;
  const nav = globalThis.navigator;
  if (!nav || !('wakeLock' in nav) || !nav.wakeLock) {
    showWakeNote(wakeUnavailableReason());
    return;
  }
  if (wakeSentinel) return;
  try {
    wakeSentinel = await nav.wakeLock.request('screen');
    wakeSentinel.addEventListener('release', () => { wakeSentinel = null; });
  } catch {
    wakeSentinel = null;
    showWakeNote(wakeUnavailableReason());
  }
}

/**
 * Why the wake lock is not available. On a plain LAN http origin the API is
 * absent because the origin is insecure — not because the device lacks it, and
 * saying so points the user at the fix that exists (MN9).
 * @returns {'insecure'|'unsupported'}
 */
function wakeUnavailableReason() {
  return globalThis.isSecureContext === false ? 'insecure' : 'unsupported';
}

/** @returns {void} */
function releaseWake() {
  wakeWanted = false;
  if (!wakeSentinel) return;
  try {
    wakeSentinel.release();
  } catch {
    /* already gone */
  }
  wakeSentinel = null;
}

/**
 * @param {'insecure'|'unsupported'} [reason]
 * @returns {void}
 */
function showWakeNote(reason = 'unsupported') {
  if (wakeNoteShown) return;
  wakeNoteShown = true;
  UI.setWakeNote(true, reason);
}

// ─────────────────────────────────────────────────────────────────────────────
// The dispatcher
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Apply engine effects in the order the engine returned them (§2.4).
 * @param {import('./engine.js').Effect[]} effects
 * @returns {void}
 */
function applyEffects(effects) {
  for (const effect of effects || []) {
    try {
      switch (effect.type) {
        case 'alert':
          if (effect.kind === 'warn') {
            if (game && game.settings.soundEnabled) A.playWarn();
            if (game && game.settings.vibrationEnabled) A.vibrateWarn();
            UI.flashNumeral();
          } else {
            if (game && game.settings.soundEnabled) A.playZero();
            if (game && game.settings.vibrationEnabled) A.vibrateZero();
          }
          break;
        case 'wake':
          if (effect.action === 'acquire') void acquireWake();
          else releaseWake();
          break;
        case 'announce':
          UI.announce(effect.level, effect.text);
          break;
        case 'toast':
          UI.showToast(effect.text, effect.ms);
          break;
        case 'persist':
          persist();
          break;
        case 'clearGame':
          S.clearGame();
          break;
        case 'focusPrimary':
          UI.focusPrimary();
          break;
        default:
          break;
      }
    } catch (err) {
      softFail(err);
    }
  }
}

/**
 * Honor one engine `Result`.
 * @param {import('./engine.js').Result} result
 * @param {{quiet?:boolean}} [opts]
 * @returns {boolean} Whether the game changed.
 */
function commit(result, opts = {}) {
  if (!result) return false;
  if (result.error !== null && result.error !== undefined) {
    if (!opts.quiet) UI.showToast(errorMessage(result.error), 2500);
    return false;
  }
  const changed = result.changed !== false;
  if (changed) {
    game = result.game;
    UI.invalidateTickCache();
  }
  applyEffects(result.effects);
  if (changed) {
    armTimers();
    render();
  }
  return changed;
}

/**
 * Run an engine transition safely.
 * @param {(now:number) => import('./engine.js').Result} producer
 * @param {{control?:string, quiet?:boolean}} [opts]
 * @returns {boolean}
 */
function act(producer, opts = {}) {
  if (!game) return false;
  if (opts.control && tooSoon(opts.control)) return false;
  try {
    return commit(producer(Date.now()), opts);
  } catch (err) {
    softFail(err);
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The render loop (§1.3)
// ─────────────────────────────────────────────────────────────────────────────

/** @returns {void} */
function render() {
  const now = Date.now();
  try {
    UI.setScreen(vs.screen);
    if (vs.screen === 'idle') UI.renderBoxes(expansionBoxes(), enabledBoxes);
    UI.setPhase(vs.screen === 'setup' ? 'SETUP' : (game ? game.phase : 'IDLE'));
    if (vs.screen === 'setup' && vs.setup) {
      vs.setup.maxSeats = maxSeats();
      UI.renderSetup(vs.setup, setupValidation(vs.setup));
    }
    else if (vs.screen === 'play' && game) UI.renderPlay(game, now, vs);
    else if (vs.screen === 'stats' && game) UI.renderStats(game, now, vs);
  } catch (err) {
    softFail(err);
  }
}

/**
 * The 200 ms renderer plus the exact-expiry / exact-warning timeouts, armed
 * only while a clock is actually running.
 * @returns {void}
 */
function armTimers() {
  if (intervalId) { clearInterval(intervalId); intervalId = 0; }
  if (expiryId) { clearTimeout(expiryId); expiryId = 0; }
  if (warnId) { clearTimeout(warnId); warnId = 0; }
  if (!game || game.phase !== 'TURN_RUNNING') return;

  intervalId = setInterval(onInterval, 200);
  const now = Date.now();
  const toExpiry = E.msUntilExpiry(game, now);
  if (toExpiry !== null) {
    expiryId = setTimeout(() => { expiryId = 0; evaluate(); }, Math.max(0, toExpiry) + 25);
  }
  const toWarn = E.msUntilWarn(game, now);
  if (toWarn !== null) {
    warnId = setTimeout(() => { warnId = 0; evaluate(); }, Math.max(0, toWarn) + 25);
  }
}

/**
 * One evaluation: ask the engine whether anything is due, and if not just
 * repaint the numeral.
 * @returns {void}
 */
function evaluate() {
  if (!game) return;
  try {
    const now = Date.now();
    const result = E.tick(game, now);
    if (result.changed) commit(result);
    else if (vs.screen === 'play') UI.renderTick(game, now);
  } catch (err) {
    softFail(err);
  }
}

/** @returns {void} */
function onInterval() {
  evaluate();
}

// ─────────────────────────────────────────────────────────────────────────────
// PLAY actions
// ─────────────────────────────────────────────────────────────────────────────

/** @returns {void} */
function disarmExtra() {
  if (extraArmId) { clearTimeout(extraArmId); extraArmId = 0; }
  vs.extraArmed = false;
}

/** @returns {void} */
function onPrimary() {
  if (!game) return;
  // The fallback half of the iOS unlock (R9.2): the first tap of the giant
  // button is a real gesture, so use it.
  if (game.settings.soundEnabled && !A.isUnlocked()) {
    void A.unlock().then((ok) => {
      if (ok) UI.setSoundStatus(true, A.isSupported());
    });
  }
  disarmExtra();
  if (game.phase === 'BETWEEN_TURNS') act((now) => E.startTurn(game, now), { control: 'primary' });
  else act((now) => E.endTurn(game, now), { control: 'primary' });
}

/** @returns {void} */
function onPauseToggle() {
  if (!game) return;
  if (game.phase === 'TURN_RUNNING') act((now) => E.pause(game, now), { control: 'pause' });
  else if (game.phase === 'TURN_PAUSED') act((now) => E.resume(game, now), { control: 'pause' });
}

/**
 * Two-tap extra time (R6.4). The arming lives in the view struct, never in the
 * game.
 * @returns {void}
 */
function onExtra() {
  if (!game || game.phase !== 'TURN_EXPIRED') return;
  if (tooSoon('extra', CONFIRM_TAP_GUARD_MS)) return;
  if (!vs.extraArmed) {
    vs.extraArmed = true;
    if (extraArmId) clearTimeout(extraArmId);
    extraArmId = setTimeout(() => {
      extraArmId = 0;
      vs.extraArmed = false;
      render();
    }, E.CONFIRM_WINDOW_MS);
    render();
    return;
  }
  disarmExtra();
  const seatName = E.currentSeat(game).name;
  const step = E.grantStepMs(game.settings);
  act((now) => {
    const result = E.grantExtra(game, now);
    if (result.error === null) {
      // §9.11: the grant step is configurable, so the announcement must not
      // hard-code "one minute".
      result.effects = result.effects.map((effect) => (effect.type === 'announce'
        ? { ...effect, text: `${spokenDuration(step)} added for ${seatName}` }
        : effect));
    }
    return result;
  });
  UI.showToast(`${E.formatMinutes(step)} added for ${seatName}`, 2500);
}

/** @returns {void} */
function onUndo() {
  act((now) => E.undo(game, now), { control: 'undo' });
}

/**
 * Opening the menu or the stats peek pauses a running turn (R5.4).
 * @returns {void}
 */
function pauseIfRunning() {
  if (game && game.phase === 'TURN_RUNNING') {
    commit(E.pause(game, Date.now()), { quiet: true });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Setup wizard
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A fresh setup seat. Every seat is a faction; the nickname is optional.
 * @param {Set<number>} [taken] Faction ids already spoken for.
 * @returns {{uid:string, factionId:number|null, nickname:string}}
 */
function newSpec() {
  uidSeq += 1;
  // A new seat has no faction: it reads "Choose…" until somebody picks one.
  // Pre-filling was quicker to tap through but put factions on the table that
  // nobody had chosen, which is worse than one extra tap per seat.
  return { uid: `u${uidSeq}`, factionId: null, nickname: '' };
}

/**
 * @param {any} spec
 * @returns {import('./engine.js').SeatSpec}
 */
function toSeatSpec(spec) {
  return { factionId: spec.factionId, nickname: spec.nickname || '' };
}

/**
 * Rebuild setup specs from a finished game's roster, so the same four friends
 * do not re-tap eight tiles (MN16). Factions and nicknames both come back.
 * @param {import('./engine.js').Game|null} from
 * @returns {any[]|null}
 */
function rosterFrom(from) {
  if (!from || !Array.isArray(from.seats) || from.seats.length < E.MIN_SEATS) return null;
  lastRosterSource = {
    seats: from.seats.map((s) => ({ factionId: s.factionId, nickname: s.nickname || '' }))
  };
  const allowed = allowedFactionIds();
  return from.seats.map((seat) => {
    const spec = newSpec();
    const faction = getFaction(Number(seat.factionId));
    // A seat whose faction is no longer on the table comes back empty rather
    // than smuggling an excluded faction into the new game.
    if (faction && allowed.has(faction.id)) spec.factionId = faction.id;
    spec.nickname = String(seat.nickname || '').slice(0, E.MAX_NICKNAME);
    return spec;
  });
}

/**
 * @param {any[]|null} [seed] Optional pre-filled roster.
 * @returns {void}
 */
function startSetup(seed) {
  const seats = (seed && seed.length >= E.MIN_SEATS && seed.length <= E.MAX_SEATS)
    ? seed
    : [newSpec(), newSpec(), newSpec(), newSpec()];
  vs.setup = {
    step: 1,
    seats,
    order: seats.map((s) => s.uid),
    // Seats taken off the count are stashed here, most-recently-removed last, so
    // "+" gives back the seat that "−" just took away instead of a blank one.
    removed: [],
    draft: E.normalizeSettings(defaultSettings),
    editingIndex: -1
  };
  vs.nickDraft = null;
  vs.screen = 'setup';
  UI.setIdleNotice('');
  render();
}

/**
 * Four blank seats are one problem, not four: collapse the per-seat "no faction
 * chosen" messages into a single sentence (MN14).
 * @param {string[]} errors
 * @param {any[]} seats
 * @returns {string[]}
 */
function tidySeatErrors(errors, seats) {
  /** @type {number[]} */
  const unset = [];
  /** @type {string[]} */
  const rest = [];
  for (let i = 0; i < seats.length; i += 1) {
    const label = `Seat ${i + 1}`;
    const mine = errors.filter((e) => e.startsWith(`${label} `) || e.startsWith(`${label}'`));
    if (mine.length === 0) continue;
    if (mine.some((e) => e.includes('no faction chosen'))) {
      unset.push(i + 1);
      continue;
    }
    rest.push(...mine);
  }
  for (const e of errors) if (!/^Seat \d/.test(e)) rest.push(e);

  if (unset.length === 0) return rest;
  // One sentence, however many seats are still blank — four copies of the same
  // complaint reads as four separate failures (MN14).
  if (unset.length === seats.length) return [`Give every seat an identity to continue.`, ...rest];
  const list = unset.length === 1
    ? `Seat ${unset[0]}`
    : `Seats ${unset.slice(0, -1).join(', ')} and ${unset[unset.length - 1]}`;
  const verb = unset.length === 1 ? 'needs' : 'need';
  return [`${list} ${verb} an identity.`, ...rest];
}

/**
 * All three steps' validation in one pass; `ui.js` decides what to show. The
 * reach readout is deliberately NOT part of this: a low-reach table is a note,
 * never a blocker (R3.9).
 * @param {any} setup
 * @returns {{step1:string[], step2:Record<string,string>}}
 */
function setupValidation(setup) {
  const specs = setup.seats.map(toSeatSpec);
  const seatCheck = E.validateSeatSpecs(specs);
  return {
    // Two steps now: who is playing and in what order, then the clock.
    step1: seatCheck.ok ? [] : tidySeatErrors(seatCheck.errors, setup.seats),
    step2: E.validateSettings(setup.draft).errors
  };
}

/**
 * Add or remove one seat.
 *
 * Removing needs no confirmation — it is one tap to undo, and a confirm sheet
 * for "one fewer player" was pure friction. What makes that safe is the stash:
 * the removed seat is kept whole (faction *and* nickname) and the next "+"
 * hands it straight back, so a mis-tap costs nothing. Only when the stash is
 * empty does a genuinely new seat get allocated.
 *
 * @param {number} delta `+1` or `-1`.
 * @returns {void}
 */
function changeSeatCount(delta) {
  const setup = vs.setup;
  if (!setup) return;
  // Fewer boxes means fewer factions, and every seat needs a distinct one.
  if (delta > 0 && setup.seats.length >= maxSeats()) {
    UI.showToast(`Only ${maxSeats()} factions are on the table.`, 2600);
    return;
  }
  // The rule itself — stash on the way out, pop on the way back in — lives in
  // the engine, so it is unit-tested; app.js only supplies the uid minting.
  const result = E.changeSeatRoster({
    seats: setup.seats,
    removed: setup.removed,
    delta,
    createSeat: () => {
      // The engine offers a free faction id here; a brand-new seat deliberately
      // ignores it and starts empty. A seat coming back off the stash is a
      // different path and keeps whatever it was configured with.
      return newSpec();
    }
  });
  if (!result.changed) return;
  setup.seats = result.seats;
  setup.removed = result.removed;
  render();
}

/**
 * Give a seat a faction, swapping with whichever seat already holds it (R3.4).
 *
 * Tapping a taken faction is a legitimate thing to want — two players realise
 * they picked each other's — so it is never denied. The seat being edited takes
 * the faction; the seat that held it takes whatever the edited seat had, which
 * may be nothing at all.
 *
 * @param {number} index Seat being edited.
 * @param {number} factionId
 * @returns {void}
 */
function chooseFaction(index, factionId) {
  const setup = vs.setup;
  if (!setup) return;
  const spec = setup.seats[index];
  const faction = getFaction(factionId);
  if (!spec || !faction) return;
  if (spec.factionId === faction.id) {
    UI.closeSheets();
    return;
  }

  const ownerIndex = setup.seats.findIndex((s, i) => i !== index && s.factionId === faction.id);
  const previous = spec.factionId;
  spec.factionId = faction.id;

  if (ownerIndex >= 0) {
    setup.seats[ownerIndex].factionId = previous;
    const previousFaction = getFaction(previous ?? NaN);
    UI.showToast(previousFaction
      ? `Swapped — seat ${index + 1} takes ${faction.name}, seat ${ownerIndex + 1} takes ${previousFaction.name}.`
      : `Swapped — seat ${index + 1} takes ${faction.name}; seat ${ownerIndex + 1} now needs a faction.`,
    3500);
  }

  UI.closeSheets();
  render();
}

/**
 * @param {number} index Seat index whose faction is being chosen.
 * @returns {void}
 */
function openIdentityEditor(index) {
  const setup = vs.setup;
  if (!setup) return;
  setup.editingIndex = index;
  UI.renderFactionPicker(index, setup, enabledBoxes);
  UI.openSheet('faction-picker', document.activeElement);
}

/**
 * @param {number} index Seat index whose nickname is being edited.
 * @returns {void}
 */
function openNicknameEditor(index) {
  const setup = vs.setup;
  if (!setup) return;
  setup.editingIndex = index;
  vs.nickDraft = { seatIndex: index, nickname: setup.seats[index].nickname || '', error: '' };
  UI.renderNicknameEditor(index, setup, vs.nickDraft);
  UI.openSheet('nickname-editor', document.activeElement);
  const input = el('nickname-input');
  if (input) {
    try { input.focus({ preventScroll: true }); } catch { /* focus is a nicety */ }
  }
}

/**
 * Save (or clear) the nickname being edited. An empty field is a valid answer:
 * it means "no nickname", not an error — the faction is always there to fall
 * back on.
 * @returns {void}
 */
function saveNickname() {
  const setup = vs.setup;
  const draft = vs.nickDraft;
  if (!setup || !draft) return;
  const input = el('nickname-input');
  const raw = (input ? input.value : draft.nickname);
  const spec = setup.seats[draft.seatIndex];
  if (spec) spec.nickname = String(raw).trim().slice(0, E.MAX_NICKNAME);
  vs.nickDraft = null;
  UI.closeSheets();
  render();
}

/**
 * @param {number} step
 * @returns {void}
 */
function goToStep(step) {
  const setup = vs.setup;
  if (!setup) return;
  if (step < 1) {
    vs.setup = null;
    vs.screen = game ? 'play' : 'idle';
    render();
    return;
  }
  if (step > 2) return;
  setup.step = step;
  render();
}

/** @returns {void} */
function startGame() {
  const setup = vs.setup;
  if (!setup) return;
  // The seat list IS the turn order: it is dragged and shuffled in place on
  // step 1, and whoever ends up on top is the first player.
  const specs = setup.seats.map(toSeatSpec);

  const seatCheck = E.validateSeatSpecs(specs);
  if (!seatCheck.ok) {
    UI.showToast(seatCheck.errors[0], 3000);
    return;
  }
  const settingsCheck = E.validateSettings(setup.draft);
  if (!settingsCheck.ok) {
    UI.showToast(Object.values(settingsCheck.errors)[0], 3000);
    return;
  }

  try {
    game = E.createGame({ seatSpecs: specs, settings: setup.draft, now: Date.now() });
  } catch (err) {
    softFail(err);
    return;
  }
  defaultSettings = E.normalizeSettings(game.settings);
  S.saveSettings(defaultSettings);
  A.setMuted(!game.settings.soundEnabled);
  applyTheme(game.settings.theme);
  UI.invalidateTickCache();
  persist();
  vs.setup = null;
  vs.screen = 'play';
  vs.statsMode = 'final';
  armTimers();
  render();
  UI.focusPrimary();
}

// ─────────────────────────────────────────────────────────────────────────────
// Settings editing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Patch the draft (setup) or the live game settings, whichever is in force.
 * @param {Partial<import('./engine.js').Settings>} patch
 * @returns {void}
 */
function patchSettings(patch) {
  if (vs.setup) {
    vs.setup.draft = E.normalizeSettings({ ...vs.setup.draft, ...patch });
    // Keep the raw (possibly invalid) cross-field values visible so the wizard
    // can explain a cap below the allotment instead of silently fixing it.
    if (typeof patch.bankCapMinutes === 'number') {
      vs.setup.draft.bankCapMinutes = patch.bankCapMinutes;
    }
    if (typeof patch.allotmentMinutes === 'number') {
      vs.setup.draft.allotmentMinutes = patch.allotmentMinutes;
    }
    if (typeof patch.soundEnabled === 'boolean') A.setMuted(!patch.soundEnabled);
    render();
    return;
  }
  if (!game) return;
  commit(E.updateSettings(game, patch, Date.now()));
  if (game) {
    A.setMuted(!game.settings.soundEnabled);
    defaultSettings = E.normalizeSettings(game.settings);
    S.saveSettings(defaultSettings);
    if (game.phase === 'TURN_RUNNING' && game.settings.wakeLockEnabled) void acquireWake();
    if (!game.settings.wakeLockEnabled) releaseWake();
    UI.renderLiveSettings(game.settings);
  }
}

/**
 * The Sound switch is the unlock (MJ8): a `change` event is a real user
 * gesture, so turning it on can complete the iOS/Safari audio unlock right
 * there. If the unlock fails, the switch falls back to off and the note under
 * it explains why — the two controls can never contradict each other.
 * @param {boolean} wanted
 * @returns {void}
 */
function onSoundToggle(wanted) {
  if (!wanted) {
    UI.setSoundStatus(false, A.isSupported());
    patchSettings({ soundEnabled: false });
    return;
  }
  if (!A.isSupported()) {
    UI.setSoundStatus(false, false);
    patchSettings({ soundEnabled: false });
    return;
  }
  if (A.isUnlocked()) {
    UI.setSoundStatus(true, true);
    patchSettings({ soundEnabled: true });
    A.playTest();
    return;
  }
  void A.unlock().then((ok) => {
    UI.setSoundStatus(ok, A.isSupported());
    patchSettings({ soundEnabled: ok });
    if (game) UI.renderLiveSettings(game.settings);
    if (ok) A.playTest();
    else UI.showToast('This browser would not start audio.', 2500);
  });
}

/** Play the confirmation tone, unlocking first if the gesture allows it. */
function testSound() {
  void A.unlock().then((ok) => {
    UI.setSoundStatus(ok, A.isSupported());
    if (ok) {
      if (game ? game.settings.soundEnabled : defaultSettings.soundEnabled) A.playTest();
      else UI.showToast('Sound is ready — switch it on to hear the alerts.', 2500);
    } else {
      UI.showToast('This browser would not start audio.', 2500);
    }
  });
}

/**
 * Read a numeric input, tolerating a half-typed value.
 * @param {any} node
 * @param {number} fallback
 * @returns {number}
 */
function numberFrom(node, fallback) {
  const value = Number(node && node.value);
  return Number.isFinite(value) ? value : fallback;
}

// ─────────────────────────────────────────────────────────────────────────────
// Wiring
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Event} ev
 * @param {string} selector
 * @returns {any} The matching ancestor of the event target, or null.
 */
function closestFrom(ev, selector) {
  const target = ev.target;
  if (!target || typeof target.closest !== 'function') return null;
  return target.closest(selector);
}

/**
 * In-flight drag of an order row.
 * @type {{pointerId:number, uid:string, row:HTMLElement, rows:HTMLElement[],
 *   slots:{top:number,height:number}[], fromIndex:number, toIndex:number,
 *   startY:number, engaged:boolean, holdTimer:number, touch:boolean}|null}
 */
let orderDrag = null;

/** How far the finger may stray before a touch is read as a scroll, not a drag. */
const DRAG_SLOP_PX = 8;

/** A touch must rest this long before it takes over from page scrolling. */
const DRAG_HOLD_MS = 160;

/**
 * Where each row sits once `uid` has moved from `from` to `to`.
 * @param {number} count
 * @param {number} from
 * @param {number} to
 * @returns {number[]} `result[i]` is the slot that DOM row `i` should occupy.
 */
function slotFor(count, from, to) {
  const order = [];
  for (let i = 0; i < count; i += 1) if (i !== from) order.push(i);
  order.splice(to, 0, from);
  const result = new Array(count);
  order.forEach((domIndex, slot) => { result[domIndex] = slot; });
  return result;
}

/**
 * Push every row except the dragged one to the slot it would occupy if the drop
 * happened now. They each carry a CSS transition, so the move interpolates.
 * @param {number} to
 * @returns {void}
 */
function layoutDisplaced(to) {
  if (!orderDrag) return;
  const { rows, slots, fromIndex } = orderDrag;
  const target = slotFor(rows.length, fromIndex, to);
  rows.forEach((row, i) => {
    if (i === fromIndex) return;
    const offset = slots[target[i]].top - slots[i].top;
    row.style.transform = offset ? `translateY(${offset}px)` : '';
  });
}

/**
 * Direct-manipulation reordering on step 2. The row follows the pointer exactly;
 * the rows it displaces glide to their new slots. Nothing is committed to state
 * until the drop, so a cancelled drag costs nothing.
 *
 * A mouse engages immediately. A touch has to rest for {@link DRAG_HOLD_MS}
 * first, and any movement beyond {@link DRAG_SLOP_PX} before then hands the
 * gesture back to the page so a short list can still be scrolled past.
 *
 * The ↑/↓ buttons remain the keyboard- and screen-reader-accessible path.
 * @returns {void}
 */
function wireOrderDrag() {
  const list = el('seat-rows');
  if (!list) return;

  /** Drop every inline style the drag applied. */
  const clearStyles = () => {
    if (!orderDrag) return;
    for (const row of orderDrag.rows) {
      row.style.transition = '';
      row.style.transform = '';
      row.classList.remove('is-dragging', 'is-settling');
    }
  };

  const cancelDrag = () => {
    if (!orderDrag) return;
    clearTimeout(orderDrag.holdTimer);
    clearStyles();
    list.removeAttribute('data-dragging');
    orderDrag = null;
  };

  list.addEventListener('pointerdown', (ev) => {
    try {
      if (typeof ev.button === 'number' && ev.button !== 0) return;
      if (!vs.setup || !ev.target || !ev.target.closest) return;
      // The arrows are their own control and must not start a drag.
      // The identity and name buttons are their own controls; only the handle
      // starts a drag, so a tap meant for the faction picker never lifts a row.
      if (!ev.target.closest('.seat-row__handle')) return;
      const row = ev.target.closest('.seat-row');
      if (!row) return;
      const rows = Array.from(list.querySelectorAll('.seat-row'));
      if (rows.length < 2) return;
      cancelDrag();
      const fromIndex = rows.indexOf(row);
      const touch = ev.pointerType === 'touch' || ev.pointerType === 'pen';
      orderDrag = {
        pointerId: ev.pointerId,
        uid: row.dataset.seatUid,
        row,
        rows,
        slots: rows.map((r) => {
          const box = r.getBoundingClientRect();
          return { top: box.top, height: box.height };
        }),
        fromIndex,
        toIndex: fromIndex,
        startY: ev.clientY,
        engaged: !touch,
        holdTimer: 0,
        touch
      };
      if (touch) {
        orderDrag.holdTimer = setTimeout(() => {
          if (!orderDrag) return;
          orderDrag.engaged = true;
          beginDrag();
        }, DRAG_HOLD_MS);
      } else {
        // Mouse: engage now, and stop the browser starting a text selection
        // from this press. Touch keeps the default so a scroll can still win.
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        beginDrag();
      }
    } catch (err) {
      softFail(err);
      cancelDrag();
    }
  });

  /** Mark the drag live: lift the row and take over touch handling. */
  function beginDrag() {
    if (!orderDrag) return;
    // A mouse press on text would otherwise begin a native selection drag that
    // paints the faction names blue as the row moves. Clearing any selection
    // already in progress and suppressing the default keeps the drag clean.
    const selection = globalThis.getSelection && globalThis.getSelection();
    if (selection && typeof selection.removeAllRanges === 'function') {
      selection.removeAllRanges();
    }
    list.setAttribute('data-dragging', 'true');
    orderDrag.row.classList.add('is-dragging');
    try {
      list.setPointerCapture(orderDrag.pointerId);
    } catch {
      /* capture is a nicety; the document listeners below are the safety net */
    }
  }

  list.addEventListener('pointermove', (ev) => {
    try {
      if (!orderDrag || ev.pointerId !== orderDrag.pointerId || !vs.setup) return;
      const dy = ev.clientY - orderDrag.startY;

      if (!orderDrag.engaged) {
        // Still deciding: a real scroll gesture wins and the drag is dropped.
        if (Math.abs(dy) > DRAG_SLOP_PX) cancelDrag();
        return;
      }

      ev.preventDefault();
      orderDrag.row.style.transform = `translateY(${dy}px)`;

      const { slots, fromIndex } = orderDrag;
      const centre = slots[fromIndex].top + slots[fromIndex].height / 2 + dy;
      let to = fromIndex;
      for (let i = 0; i < slots.length; i += 1) {
        const slotCentre = slots[i].top + slots[i].height / 2;
        if (i < fromIndex && centre < slotCentre) { to = i; break; }
        if (i > fromIndex && centre > slotCentre) { to = i; }
      }
      if (to === orderDrag.toIndex) return;
      orderDrag.toIndex = to;
      layoutDisplaced(to);
    } catch (err) {
      softFail(err);
      cancelDrag();
    }
  });

  const drop = (ev) => {
    try {
      if (!orderDrag || (ev && ev.pointerId !== orderDrag.pointerId)) return;
      clearTimeout(orderDrag.holdTimer);
      if (!orderDrag.engaged) { cancelDrag(); return; }

      const { uid, row, slots, fromIndex, toIndex } = orderDrag;
      const setup = vs.setup;
      list.removeAttribute('data-dragging');

      const commit = () => {
        const held = orderDrag;
        orderDrag = null;
        if (held) {
          for (const r of held.rows) {
            r.style.transition = '';
            r.style.transform = '';
            r.classList.remove('is-dragging', 'is-settling');
          }
        }
        if (!setup || toIndex === fromIndex) { render(); return; }
        const moved = setup.seats.find((sp) => sp.uid === uid);
        if (moved) {
          const next = setup.seats.filter((sp) => sp.uid !== uid);
          next.splice(toIndex, 0, moved);
          setup.seats = next;
        }
        render();
      };

      // Settle the lifted row into the gap the others have already opened, then
      // rebuild. The rebuilt rows land exactly where the animation ended, so the
      // hand-off is invisible.
      const rest = slots[toIndex].top - slots[fromIndex].top;
      const current = row.style.transform;
      row.classList.remove('is-dragging');
      row.classList.add('is-settling');
      row.style.transform = `translateY(${rest}px)`;
      if (current === `translateY(${rest}px)` || reducedMotion()) {
        commit();
        return;
      }
      let done = false;
      const finish = () => { if (!done) { done = true; commit(); } };
      row.addEventListener('transitionend', finish, { once: true });
      setTimeout(finish, 260);
    } catch (err) {
      softFail(err);
      cancelDrag();
      render();
    }
  };

  list.addEventListener('pointerup', drop);
  list.addEventListener('pointercancel', cancelDrag);
  // The native image/text drag would fight the pointer-driven one.
  list.addEventListener('dragstart', (ev) => ev.preventDefault());
  list.addEventListener('selectstart', (ev) => {
    if (orderDrag && orderDrag.engaged) ev.preventDefault();
  });
}

/** @returns {boolean} True when the viewer asked for less animation. */
function reducedMotion() {
  const mq = globalThis.matchMedia;
  return typeof mq === 'function' && mq('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Change the turn order and let the list animate from its old arrangement to
 * the new one, rather than snapping.
 * @param {() => void} mutate Reorders `vs.setup.seats`.
 * @returns {void}
 */
function animateOrderChange(mutate) {
  const before = UI.captureOrderRects();
  mutate();
  render();
  UI.playOrderTransition(before);
}

/**
 * Bind every control once. Dynamic children are reached by delegation on their
 * static container, so `ui.js` can rebuild them freely.
 * @returns {void}
 */
function wireEvents() {
  // ── IDLE ──
  on('btn-new-game', () => startSetup(rosterFrom(lastRosterSource)));
  onEvent('box-list', 'change', (ev) => {
    const check = ev.target && ev.target.closest ? ev.target.closest('.box-row__check') : null;
    if (!check) return;
    const name = check.value;
    if (check.checked) enabledBoxes.add(name);
    else enabledBoxes.delete(name);
    // The base game is not a checkbox and never leaves the set, so the roster
    // can never empty out and no rescue is needed here.
    enabledBoxes.add(BASE_BOX);
    S.saveBoxes(Array.from(enabledBoxes));
    render();
  });

  // ── SETUP: step 1 ──
  on('btn-seat-count-dec', () => changeSeatCount(-1));
  on('btn-seat-count-inc', () => changeSeatCount(1));
  onEvent('seat-rows', 'click', (ev) => {
    const setup = vs.setup;
    if (!setup) return;
    const row = closestFrom(ev, '.seat-row');
    if (!row) return;
    const index = Number(row.getAttribute('data-seat-index'));
    if (closestFrom(ev, '.seat-row__nick-btn')) {
      openNicknameEditor(index);
      return;
    }
    if (closestFrom(ev, '.seat-row__identity-btn')) openIdentityEditor(index);
  });

  // ── SETUP: faction picker ──
  onEvent('faction-grid', 'click', (ev) => {
    const setup = vs.setup;
    const tile = closestFrom(ev, '.faction-tile');
    if (!setup || !tile) return;
    // A taken tile is not a dead tile: tapping it swaps the two seats (R3.4).
    chooseFaction(setup.editingIndex, Number(tile.getAttribute('data-faction-id')));
  });
  on('btn-faction-picker-close', () => UI.closeSheets());

  // ── SETUP: nickname editor ──
  on('btn-nickname-save', () => saveNickname());
  on('btn-nickname-clear', () => {
    const input = el('nickname-input');
    if (input) input.value = '';
    if (vs.nickDraft) vs.nickDraft.nickname = '';
    saveNickname();
  });
  on('btn-nickname-cancel', () => {
    vs.nickDraft = null;
    UI.closeSheets();
  });
  onEvent('nickname-input', 'input', (ev) => {
    if (vs.nickDraft) vs.nickDraft.nickname = ev.target.value;
  });
  onEvent('nickname-input', 'keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      saveNickname();
    }
  });

  // ── SETUP: turn order, on the same screen as the seats ──
  // The handle is a real button, so it is also the keyboard path: drag alone
  // would leave anyone not using a pointer with no way to reorder.
  onEvent('seat-rows', 'keydown', (ev) => {
    const setup = vs.setup;
    const handle = ev.target && ev.target.closest ? ev.target.closest('.seat-row__handle') : null;
    if (!setup || !handle) return;
    const step = ev.key === 'ArrowUp' ? -1 : (ev.key === 'ArrowDown' ? 1 : 0);
    if (step === 0) return;
    ev.preventDefault();
    const row = handle.closest('.seat-row');
    const uid = row && row.dataset.seatUid;
    const from = setup.seats.findIndex((sp) => sp.uid === uid);
    const to = from + step;
    if (from < 0 || to < 0 || to >= setup.seats.length) return;
    animateOrderChange(() => {
      const next = setup.seats.slice();
      [next[from], next[to]] = [next[to], next[from]];
      setup.seats = next;
    });
    // Keep focus on the seat that moved, so a run of presses keeps working.
    const list = el('seat-rows');
    const again = list && list.children[to];
    const btn = again && again.querySelector('.seat-row__handle');
    if (btn) btn.focus();
  });
  wireOrderDrag();
  on('btn-shuffle-order', () => {
    const setup = vs.setup;
    if (!setup) return;
    animateOrderChange(() => { setup.seats = E.shuffle(setup.seats, rng); });
    UI.showToast('Order shuffled.', 1800);
  });
  // ── SETUP: step 2 · timer & alerts ──
  onEvent('allotment-input', 'input', (ev) => {
    patchSettings({ allotmentMinutes: numberFrom(ev.target, 3) });
  });
  on('btn-allotment-dec', () => {
    if (!vs.setup) return;
    patchSettings({
      allotmentMinutes: Math.max(0.1, Math.round((vs.setup.draft.allotmentMinutes - 0.5) * 10) / 10)
    });
  });
  on('btn-allotment-inc', () => {
    if (!vs.setup) return;
    patchSettings({
      allotmentMinutes: Math.min(60, Math.round((vs.setup.draft.allotmentMinutes + 0.5) * 10) / 10)
    });
  });
  onEvent('allotment-chips', 'click', (ev) => {
    const chip = closestFrom(ev, '.chip');
    if (!chip) return;
    patchSettings({ allotmentMinutes: Number(chip.getAttribute('data-minutes')) });
  });
  onEvent('toggle-bank-cap', 'change', (ev) => {
    patchSettings({ bankCapEnabled: ev.target.checked === true });
  });
  onEvent('bank-cap-input', 'input', (ev) => {
    patchSettings({ bankCapMinutes: numberFrom(ev.target, 10) });
  });
  onEvent('warn-chips', 'click', (ev) => {
    const chip = closestFrom(ev, '.chip');
    if (!chip) return;
    patchSettings({ warnSeconds: Number(chip.getAttribute('data-seconds')) });
  });
  onEvent('toggle-sound', 'change', (ev) => onSoundToggle(ev.target.checked === true));
  on('btn-enable-sound', () => testSound());
  onEvent('toggle-vibration', 'change', (ev) => {
    patchSettings({ vibrationEnabled: ev.target.checked === true });
  });
  onEvent('toggle-wakelock', 'change', (ev) => {
    patchSettings({ wakeLockEnabled: ev.target.checked === true });
  });

  on('btn-setup-back', () => goToStep((vs.setup ? vs.setup.step : 1) - 1));
  on('btn-setup-next', () => goToStep((vs.setup ? vs.setup.step : 1) + 1));
  on('btn-start-game', () => startGame());

  // ── PLAY ──
  on('btn-primary', () => onPrimary());
  on('btn-pause', () => onPauseToggle());
  on('btn-extra', () => onExtra());
  on('btn-undo', () => onUndo());
  on('btn-gap-restore', () => act((now) => E.restoreGap(game, now), { control: 'gap' }));
  on('btn-gap-dismiss', () => act(() => E.dismissGap(game), { control: 'gap' }));

  // ── In-game action rail ──
  on('btn-stats-peek', () => {
    // Peeking at the tally must not spend anyone's time (R5.4).
    pauseIfRunning();
    UI.closeSheets(false);
    vs.statsMode = 'peek';
    vs.screen = 'stats';
    render();
  });
  on('btn-settings-open', (ev) => {
    pauseIfRunning();
    UI.closeSheets(false);
    if (game) UI.renderLiveSettings(game.settings);
    UI.openSheet('settings-sheet', ev.currentTarget);
  });
  on('btn-end-game', (ev) => {
    UI.closeSheets(false);
    pendingConfirm = () => {
      if (!act((now) => E.endGame(game, now), { control: 'endgame' })) return;
      vs.statsMode = 'final';
      vs.screen = 'stats';
      render();
    };
    UI.openConfirm({
      title: 'End the game?',
      text: 'The final tally will be shown. This can’t be undone.',
      confirmLabel: 'End game'
    }, ev.currentTarget);
  });
  on('btn-abandon', (ev) => {
    UI.closeSheets(false);
    pendingConfirm = () => {
      rosterFrom(game);
      S.clearGame();
      game = null;
      releaseWake();
      armTimers();
      vs.screen = 'idle';
      vs.setup = null;
      UI.setIdleNotice('');
      render();
    };
    UI.openConfirm({
      title: 'Abandon the game?',
      text: 'It is discarded without stats. This can’t be undone.',
      confirmLabel: 'Abandon'
    }, ev.currentTarget);
  });

  // ── Live settings sheet ──
  on('btn-settings-close', () => UI.closeSheets());
  onEvent('live-allotment-input', 'input', (ev) => {
    patchSettings({ allotmentMinutes: numberFrom(ev.target, 3) });
  });
  // MN15: the live sheet gets the same stepper + chips as setup step 4, so the
  // numeric keyboard never has to come up over a running game.
  on('btn-live-allotment-dec', () => {
    if (!game) return;
    patchSettings({
      allotmentMinutes: Math.max(0.1, Math.round((game.settings.allotmentMinutes - 0.5) * 10) / 10)
    });
  });
  on('btn-live-allotment-inc', () => {
    if (!game) return;
    patchSettings({
      allotmentMinutes: Math.min(60, Math.round((game.settings.allotmentMinutes + 0.5) * 10) / 10)
    });
  });
  onEvent('live-allotment-chips', 'click', (ev) => {
    const chip = closestFrom(ev, '.chip');
    if (!chip) return;
    patchSettings({ allotmentMinutes: Number(chip.getAttribute('data-minutes')) });
  });
  onEvent('live-cap-toggle', 'change', (ev) => {
    patchSettings({ bankCapEnabled: ev.target.checked === true });
  });
  onEvent('live-cap-input', 'input', (ev) => {
    patchSettings({ bankCapMinutes: numberFrom(ev.target, 10) });
  });
  onEvent('live-warn-chips', 'click', (ev) => {
    const chip = closestFrom(ev, '.chip');
    if (!chip) return;
    patchSettings({ warnSeconds: Number(chip.getAttribute('data-seconds')) });
  });
  onEvent('live-toggle-sound', 'change', (ev) => onSoundToggle(ev.target.checked === true));
  on('btn-live-enable-sound', () => testSound());
  onEvent('live-toggle-vibration', 'change', (ev) => {
    patchSettings({ vibrationEnabled: ev.target.checked === true });
  });
  onEvent('live-toggle-wakelock', 'change', (ev) => {
    patchSettings({ wakeLockEnabled: ev.target.checked === true });
  });

  // ── Confirm sheet ──
  on('btn-confirm-yes', () => {
    const action = pendingConfirm;
    pendingConfirm = null;
    UI.closeSheets(false);
    if (action) action();
  });
  on('btn-confirm-no', () => {
    pendingConfirm = null;
    UI.closeSheets();
  });

  // ── STATS ──
  on('btn-back-to-game', () => {
    vs.screen = 'play';
    vs.statsMode = 'final';
    render();
    UI.focusPrimary();
  });
  on('btn-copy-summary', () => {
    if (!game) return;
    const text = E.buildSummaryText(game, Date.now());
    void UI.copyText(text).then((ok) => {
      UI.showToast(ok ? 'Summary copied.' : 'Copy failed — select the text manually.', 3000);
    });
  });
  on('btn-rematch', () => {
    if (!act((now) => E.rematch(game, now), { control: 'rematch' })) return;
    vs.screen = 'play';
    vs.statsMode = 'final';
    render();
    UI.focusPrimary();
  });
  on('btn-new-game-stats', (ev) => {
    const seed = rosterFrom(game);
    const discard = () => {
      S.clearGame();
      game = null;
      releaseWake();
      armTimers();
      startSetup(seed);
    };
    // B4: from a *peek* this is the destructive path — a live game is being
    // thrown away — so it gets the same two-step confirm as Abandon (R5.3/T14).
    if (game && game.phase !== 'GAME_OVER') {
      pendingConfirm = discard;
      UI.openConfirm({
        title: 'Start a new game?',
        text: 'The game in progress is discarded without stats. This can’t be undone.',
        confirmLabel: 'Discard'
      }, ev.currentTarget);
      return;
    }
    discard();
  });

  // ── Global chrome ──
  on('btn-storage-dismiss', () => UI.setStorageBanner(false));
  on('scrim', () => {
    pendingConfirm = null;
    vs.nickDraft = null;
    UI.closeSheets();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (!UI.isSheetOpen()) return;
    pendingConfirm = null;
    vs.nickDraft = null;
    UI.closeSheets();
  });

  // ── Lifecycle ──
  document.addEventListener('visibilitychange', () => {
    try {
      if (document.visibilityState === 'hidden') {
        persist();
        return;
      }
      void A.resumeIfNeeded();
      if (game && game.phase === 'TURN_RUNNING' && wakeWanted) void acquireWake();
      evaluate();
      armTimers();
      render();
    } catch (err) {
      softFail(err);
    }
  });
  globalThis.addEventListener('pagehide', () => {
    try {
      persist();
    } catch {
      /* leaving anyway */
    }
  });
  globalThis.addEventListener('pageshow', (ev) => {
    try {
      if (!ev.persisted || !game) return;
      // A bfcache restore is a gap exactly like a reload: reconcile rather than
      // tick, so the zero alarm does not fire at a page that just reappeared.
      commit(E.reconcileOnLoad(game, Date.now()), { quiet: true });
      armTimers();
      render();
    } catch (err) {
      softFail(err);
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Boot (§5 step 4a)
// ─────────────────────────────────────────────────────────────────────────────

/** @returns {void} */
function boot() {
  UI.initUi();
  wireEvents();

  const savedBoxes = S.loadBoxes();
  if (savedBoxes) {
    const known = new Set(FACTIONS.map((f) => f.box));
    const kept = savedBoxes.filter((n) => known.has(n));
    enabledBoxes = new Set(kept);
    enabledBoxes.add(BASE_BOX);
  }

  const loadedSettings = S.loadSettings();
  defaultSettings = loadedSettings.settings;
  applyTheme(defaultSettings.theme);
  A.setMuted(!defaultSettings.soundEnabled);
  UI.setVibrationAvailable(A.canVibrate());
  UI.setSoundStatus(A.isUnlocked(), A.isSupported());
  if (!globalThis.navigator || !('wakeLock' in globalThis.navigator)) {
    showWakeNote(wakeUnavailableReason());
  }

  const loaded = S.loadGame();
  if (loaded.status === 'unavailable') {
    vs.storageWarned = true;
    UI.setStorageBanner(true);
  }
  if (loaded.status === 'corrupt' || loaded.status === 'version') {
    UI.setIdleNotice(loaded.status === 'corrupt'
      ? 'The saved game couldn’t be read, so it was discarded.'
      : 'The saved game came from a newer version, so it was discarded.');
    S.clearGame();
  }

  if (loaded.game) {
    game = loaded.game;
    A.setMuted(!game.settings.soundEnabled);
    applyTheme(game.settings.theme);
    const result = E.reconcileOnLoad(game, Date.now());
    if (result.error === null) {
      game = result.game;
      applyEffects(result.effects);
    }
    vs.screen = game.phase === 'GAME_OVER' ? 'stats' : 'play';
    vs.statsMode = 'final';
    if (game.phase === 'TURN_RUNNING') void acquireWake();
    // MJ7/R7.4: the assertive announcement fired only on the live transition,
    // so reopening the app on an expired turn said nothing at all.
    if (game.phase === 'TURN_EXPIRED') {
      UI.announce('assertive', `Time expired for ${E.currentSeat(game).name}.`);
    }
    armTimers();
  } else {
    vs.screen = 'idle';
  }

  render();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    try {
      boot();
    } catch (err) {
      softFail(err);
    }
  });
} else {
  try {
    boot();
  } catch (err) {
    softFail(err);
  }
}
