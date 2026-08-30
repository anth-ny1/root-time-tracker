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
import { FACTIONS, getFaction, getPaletteEntry } from './factions.js';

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
  /** @type {{seatIndex:number, name:string, colorHex:string, error:string}|null} */
  nameDraft: null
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
    UI.setPhase(vs.screen === 'setup' ? 'SETUP' : (game ? game.phase : 'IDLE'));
    if (vs.screen === 'setup' && vs.setup) UI.renderSetup(vs.setup, setupValidation(vs.setup));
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

/** @returns {{uid:string, mode:'faction'|'name', factionId:number|null, name:string, colorHex:string}} */
function newSpec(taken) {
  uidSeq += 1;
  const spec = { uid: `u${uidSeq}`, mode: 'faction', factionId: null, name: '', colorHex: '' };
  // Pre-fill with the first faction nobody has claimed, in box order. A table
  // that just wants to start playing taps through the wizard without opening a
  // single picker; anyone who cares which faction they are still taps the seat
  // and changes it. `taken` is a Set of factionIds already spoken for.
  if (taken instanceof Set) {
    const free = FACTIONS.find((f) => !taken.has(f.id));
    if (free) {
      spec.factionId = free.id;
      spec.colorHex = free.colorHex;
      taken.add(free.id);
    }
  }
  return spec;
}

/**
 * The faction ids already claimed by a seat list, so a newly added seat does not
 * duplicate one.
 * @param {any[]} seats
 * @returns {Set<number>}
 */
function takenFactionIds(seats) {
  const set = new Set();
  for (const s of seats || []) {
    if (s && s.mode === 'faction' && typeof s.factionId === 'number') set.add(s.factionId);
  }
  return set;
}

/**
 * @param {any} spec
 * @returns {import('./engine.js').SeatSpec}
 */
function toSeatSpec(spec) {
  return {
    mode: spec.mode,
    factionId: spec.mode === 'faction' ? spec.factionId : null,
    name: spec.mode === 'faction' ? '' : spec.name,
    colorHex: spec.colorHex
  };
}

/**
 * Rebuild setup specs from a finished game's roster, so the same four friends
 * do not re-tap eight tiles (MN16). Faction identity is recovered by name; a
 * seat that was typed keeps its name and color.
 * @param {import('./engine.js').Game|null} from
 * @returns {any[]|null}
 */
function rosterFrom(from) {
  if (!from || !Array.isArray(from.seats) || from.seats.length < E.MIN_SEATS) return null;
  lastRosterSource = { seats: from.seats.map((s) => ({ name: s.name, colorHex: s.colorHex })) };
  return from.seats.map((seat) => {
    const spec = newSpec();
    const faction = FACTIONS.find((f) => f.name === seat.name && f.colorHex === (seat.colorHex || '').toUpperCase());
    if (faction) {
      spec.mode = 'faction';
      spec.factionId = faction.id;
      spec.colorHex = faction.colorHex;
    } else {
      spec.mode = 'name';
      spec.name = String(seat.name || '').slice(0, 16);
      spec.colorHex = (seat.colorHex || '').toUpperCase();
    }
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
    : (() => { const taken = new Set(); return [newSpec(taken), newSpec(taken), newSpec(taken), newSpec(taken)]; })();
  vs.setup = {
    step: 1,
    seats,
    order: seats.map((s) => s.uid),
    // MN1: position 1 is the obvious default and R5.1's rotation is a no-op for
    // it, so step 3 arrives with a valid choice instead of a dead end.
    firstUid: seats[0].uid,
    pickMode: false,
    ladder: seats.map(() => null),
    draft: E.normalizeSettings(defaultSettings),
    editingIndex: -1
  };
  vs.nameDraft = null;
  vs.screen = 'setup';
  UI.setIdleNotice('');
  render();
}

/**
 * Keep order/ladder/first-player consistent after the seat count changes.
 * @param {any} setup
 * @returns {void}
 */
function syncOrder(setup) {
  const ids = setup.seats.map((s) => s.uid);
  setup.order = setup.order.filter((uid) => ids.includes(uid));
  for (const uid of ids) if (!setup.order.includes(uid)) setup.order.push(uid);
  setup.ladder = setup.ladder.filter((uid) => uid === null || ids.includes(uid));
  while (setup.ladder.length < ids.length) setup.ladder.push(null);
  setup.ladder.length = ids.length;
  if (!setup.firstUid || !ids.includes(setup.firstUid)) setup.firstUid = setup.order[0] || null;
}

/**
 * A seat with neither a faction nor a color has one problem, not two: a faction
 * implies its color, so the second sentence is noise (MN14).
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
    if (mine.some((e) => e.includes('no faction chosen') || e.includes('needs a name'))) {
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
 * All four steps' validation in one pass; `ui.js` decides what to show.
 * @param {any} setup
 * @returns {{step1:string[], step2:string, step3:string, step4:Record<string,string>}}
 */
function setupValidation(setup) {
  const specs = setup.seats.map(toSeatSpec);
  const seatCheck = E.validateSeatSpecs(specs);
  const placed = setup.pickMode
    ? setup.ladder.filter((uid) => uid !== null).length
    : setup.order.length;
  return {
    step1: seatCheck.ok ? [] : tidySeatErrors(seatCheck.errors, setup.seats),
    step2: placed === setup.seats.length ? '' : 'Place every player in the ladder.',
    step3: setup.firstUid ? '' : 'Choose who goes first.',
    step4: E.validateSettings(setup.draft).errors
  };
}

/**
 * @param {number} delta
 * @returns {void}
 */
function changeSeatCount(delta) {
  const setup = vs.setup;
  if (!setup) return;
  const next = setup.seats.length + delta;
  if (next < E.MIN_SEATS || next > E.MAX_SEATS) return;
  if (delta > 0) {
    setup.seats.push(newSpec(takenFactionIds(setup.seats)));
    syncOrder(setup);
    render();
    return;
  }
  const doomed = setup.seats[setup.seats.length - 1];
  const view = UI.specDisplay(doomed);
  const drop = () => {
    setup.seats.pop();
    syncOrder(setup);
    render();
  };
  if (view.configured) {
    pendingConfirm = () => { drop(); };
    UI.openConfirm({
      title: `Remove seat ${setup.seats.length}?`,
      text: `${view.label} is configured. Removing the seat discards that choice.`,
      confirmLabel: 'Remove seat'
    }, el('btn-seat-count-dec'));
    return;
  }
  drop();
}

/**
 * @param {number} index Seat index whose identity is being edited.
 * @returns {void}
 */
function openIdentityEditor(index) {
  const setup = vs.setup;
  if (!setup) return;
  setup.editingIndex = index;
  const spec = setup.seats[index];
  if (spec.mode === 'faction') {
    UI.renderFactionPicker(index, setup);
    UI.openSheet('faction-picker', document.activeElement);
    return;
  }
  vs.nameDraft = { seatIndex: index, name: spec.name || '', colorHex: spec.colorHex || '', error: '' };
  UI.renderNameEditor(index, setup, vs.nameDraft);
  UI.openSheet('name-editor', document.activeElement);
}

/** @returns {void} */
function saveNameDraft() {
  const setup = vs.setup;
  const draft = vs.nameDraft;
  if (!setup || !draft) return;
  const input = el('name-input');
  const name = (input ? input.value : draft.name).trim();
  if (name.length < 1) {
    draft.error = 'Enter a name of 1–16 characters.';
    UI.renderNameEditor(draft.seatIndex, setup, draft);
    return;
  }
  if (!getPaletteEntry(draft.colorHex)) {
    draft.error = 'Choose a color.';
    UI.renderNameEditor(draft.seatIndex, setup, draft);
    return;
  }
  const spec = setup.seats[draft.seatIndex];
  spec.name = name.slice(0, 16);
  spec.colorHex = draft.colorHex;
  spec.factionId = null;
  vs.nameDraft = null;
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
  if (step > 4) return;
  if (step === 2 && setup.pickMode) {
    const complete = setup.ladder.every((uid) => uid !== null);
    if (complete) setup.order = setup.ladder.slice();
  }
  setup.step = step;
  render();
}

/** @returns {void} */
function startGame() {
  const setup = vs.setup;
  if (!setup) return;
  const ordered = setup.order
    .map((uid) => setup.seats.find((s) => s.uid === uid))
    .filter(Boolean);
  const firstIndex = Math.max(0, setup.order.indexOf(setup.firstUid));
  const specs = E.rotateToFirst(ordered, firstIndex).map(toSeatSpec);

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

/** In-flight drag of an order row. @type {{uid:string, active:boolean, timer:number}|null} */
let orderDrag = null;

/**
 * Long-press drag reordering on the step-2 handles (R5.2). The ↑/↓ buttons
 * remain the accessible path; this is the direct-manipulation one. Listeners
 * live on the static container, because a reorder rebuilds the rows.
 * @returns {void}
 */
function wireOrderDrag() {
  const list = el('order-list');
  if (!list) return;

  const endDrag = () => {
    if (orderDrag && orderDrag.timer) clearTimeout(orderDrag.timer);
    orderDrag = null;
  };

  list.addEventListener('pointerdown', (ev) => {
    try {
      const handle = ev.target && ev.target.closest ? ev.target.closest('.order-row__handle') : null;
      if (!handle || !vs.setup) return;
      const row = handle.closest('.order-row');
      if (!row) return;
      const uid = row.getAttribute('data-seat-id');
      endDrag();
      orderDrag = {
        uid,
        active: false,
        timer: setTimeout(() => {
          if (orderDrag) orderDrag.active = true;
        }, 200)
      };
    } catch (err) {
      softFail(err);
    }
  });

  list.addEventListener('pointermove', (ev) => {
    try {
      if (!orderDrag || !orderDrag.active || !vs.setup) return;
      ev.preventDefault();
      const from = vs.setup.order.indexOf(orderDrag.uid);
      if (from < 0) return;
      let to = from;
      const rows = list.querySelectorAll('.order-row');
      rows.forEach((row, index) => {
        const box = row.getBoundingClientRect();
        if (ev.clientY >= box.top && ev.clientY <= box.bottom) to = index;
      });
      if (to === from) return;
      const next = vs.setup.order.slice();
      next.splice(from, 1);
      next.splice(to, 0, orderDrag.uid);
      vs.setup.order = next;
      render();
    } catch (err) {
      softFail(err);
    }
  });

  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
    list.addEventListener(type, endDrag);
  }
}

/**
 * Bind every control once. Dynamic children are reached by delegation on their
 * static container, so `ui.js` can rebuild them freely.
 * @returns {void}
 */
function wireEvents() {
  // ── IDLE ──
  on('btn-new-game', () => startSetup(rosterFrom(lastRosterSource)));

  // ── SETUP: step 1 ──
  on('btn-seat-count-dec', () => changeSeatCount(-1));
  on('btn-seat-count-inc', () => changeSeatCount(1));
  onEvent('seat-rows', 'click', (ev) => {
    const setup = vs.setup;
    if (!setup) return;
    const row = closestFrom(ev, '.seat-row');
    if (!row) return;
    const index = Number(row.getAttribute('data-seat-index'));
    const seg = closestFrom(ev, '.seg-btn');
    if (seg) {
      const mode = seg.getAttribute('data-mode') === 'name' ? 'name' : 'faction';
      const spec = setup.seats[index];
      if (spec.mode !== mode) {
        const releasing = UI.specDisplay(spec);
        // R13.10 releases the identity immediately; MN2 asks that it not happen
        // invisibly, and that switching straight back restores what was there.
        const stash = spec.mode === 'faction'
          ? { mode: 'faction', factionId: spec.factionId, name: '', colorHex: spec.colorHex }
          : { mode: 'name', factionId: null, name: spec.name, colorHex: spec.colorHex };
        const free = (hex) => !setup.seats.some((s, i) => i !== index
          && (s.colorHex || '').toUpperCase() === (hex || '').toUpperCase());
        const restore = spec.stash && spec.stash.mode === mode && free(spec.stash.colorHex)
          ? spec.stash
          : null;
        spec.mode = mode;
        spec.factionId = restore ? restore.factionId : null;
        spec.name = restore ? restore.name : '';
        spec.colorHex = restore ? restore.colorHex : '';
        spec.stash = releasing.configured ? stash : null;
        if (!restore && releasing.configured) {
          UI.showToast(`${releasing.label} released for other seats.`, 2500);
        }
      }
      render();
      return;
    }
    if (closestFrom(ev, '.seat-row__identity-btn')) openIdentityEditor(index);
  });

  // ── SETUP: faction picker ──
  onEvent('faction-grid', 'click', (ev) => {
    const setup = vs.setup;
    const tile = closestFrom(ev, '.faction-tile');
    if (!setup || !tile) return;
    if (tile.dataset.taken === 'true') {
      UI.showToast('That faction is already taken.', 2000);
      return;
    }
    const faction = getFaction(Number(tile.getAttribute('data-faction-id')));
    if (!faction) return;
    const spec = setup.seats[setup.editingIndex];
    if (!spec) return;
    spec.mode = 'faction';
    spec.factionId = faction.id;
    spec.name = '';
    spec.colorHex = faction.colorHex;
    UI.closeSheets();
    render();
  });
  on('btn-faction-picker-close', () => UI.closeSheets());

  // ── SETUP: name editor ──
  onEvent('color-grid', 'click', (ev) => {
    const setup = vs.setup;
    const draft = vs.nameDraft;
    const swatch = closestFrom(ev, '.color-swatch');
    if (!setup || !draft || !swatch) return;
    if (swatch.dataset.taken === 'true') {
      UI.showToast('That color is already taken.', 2000);
      return;
    }
    draft.colorHex = swatch.getAttribute('data-color-hex') || '';
    draft.error = '';
    const input = el('name-input');
    if (input) draft.name = input.value;
    UI.renderNameEditor(draft.seatIndex, setup, draft);
  });
  on('btn-name-save', () => saveNameDraft());
  on('btn-name-cancel', () => {
    vs.nameDraft = null;
    UI.closeSheets();
  });
  onEvent('name-input', 'input', (ev) => {
    // Keep the draft in step with the field, so a re-render (a color tap, a
    // validation message) can never wipe what was typed.
    if (vs.nameDraft) vs.nameDraft.name = ev.target.value;
  });
  onEvent('name-input', 'keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      saveNameDraft();
    }
  });

  // ── SETUP: step 2 ──
  onEvent('order-list', 'click', (ev) => {
    const setup = vs.setup;
    const row = closestFrom(ev, '.order-row');
    if (!setup || !row) return;
    const uid = row.getAttribute('data-seat-id');
    const index = setup.order.indexOf(uid);
    if (index < 0) return;
    let target = index;
    if (closestFrom(ev, '.btn-order-up')) target = index - 1;
    else if (closestFrom(ev, '.btn-order-down')) target = index + 1;
    if (target === index || target < 0 || target >= setup.order.length) return;
    const next = setup.order.slice();
    next[index] = next[target];
    next[target] = uid;
    setup.order = next;
    render();
  });
  wireOrderDrag();
  on('btn-shuffle-order', () => {
    const setup = vs.setup;
    if (!setup) return;
    setup.order = E.shuffle(setup.order, rng);
    UI.showToast('Order shuffled.', 1800);
    render();
  });
  onEvent('toggle-pick-mode', 'change', (ev) => {
    const setup = vs.setup;
    if (!setup) return;
    setup.pickMode = ev.target.checked === true;
    if (setup.pickMode) setup.ladder = setup.seats.map(() => null);
    else setup.ladder = setup.seats.map(() => null);
    render();
  });
  onEvent('pick-pool', 'click', (ev) => {
    const setup = vs.setup;
    const chip = closestFrom(ev, '.pick-chip');
    if (!setup || !chip) return;
    const uid = chip.getAttribute('data-seat-id');
    const slot = setup.ladder.indexOf(null);
    if (slot < 0 || !uid) return;
    setup.ladder[slot] = uid;
    if (setup.ladder.every((u) => u !== null)) setup.order = setup.ladder.slice();
    render();
  });
  onEvent('pick-ladder', 'click', (ev) => {
    const setup = vs.setup;
    const chip = closestFrom(ev, '.pick-chip');
    if (!setup || !chip) return;
    const slot = Number(chip.getAttribute('data-slot-index'));
    if (!Number.isInteger(slot)) return;
    // Removing a placement closes the gap so the ladder always fills in order.
    setup.ladder.splice(slot, 1);
    setup.ladder.push(null);
    render();
  });
  on('btn-clear-ladder', () => {
    const setup = vs.setup;
    if (!setup) return;
    setup.ladder = setup.seats.map(() => null);
    render();
  });

  // ── SETUP: step 3 ──
  onEvent('first-player-list', 'click', (ev) => {
    const setup = vs.setup;
    const row = closestFrom(ev, '.first-player-row');
    if (!setup || !row) return;
    setup.firstUid = row.getAttribute('data-seat-id');
    render();
  });
  on('btn-random-first', () => {
    const setup = vs.setup;
    if (!setup || setup.order.length === 0) return;
    const picked = E.shuffle(setup.order, rng)[0];
    setup.firstUid = picked;
    const spec = setup.seats.find((s) => s.uid === picked);
    if (spec) UI.showToast(`${UI.specDisplay(spec).label} goes first.`, 2500);
    render();
  });

  // ── SETUP: step 4 ──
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
  on('btn-menu', (ev) => {
    pauseIfRunning();
    render();
    UI.openSheet('menu-sheet', ev.currentTarget);
  });
  on('btn-menu-close', () => UI.closeSheets());
  on('btn-gap-restore', () => act((now) => E.restoreGap(game, now), { control: 'gap' }));
  on('btn-gap-dismiss', () => act(() => E.dismissGap(game), { control: 'gap' }));

  // ── Menu sheet ──
  on('btn-menu-pause', () => {
    UI.closeSheets(false);
    onPauseToggle();
  });
  on('btn-menu-stats', () => {
    pauseIfRunning();
    UI.closeSheets(false);
    vs.statsMode = 'peek';
    vs.screen = 'stats';
    render();
  });
  on('btn-menu-settings', (ev) => {
    UI.closeSheets(false);
    if (game) UI.renderLiveSettings(game.settings);
    UI.openSheet('settings-sheet', ev.currentTarget);
  });
  on('btn-menu-end-game', (ev) => {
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
  on('btn-menu-abandon', (ev) => {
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
    vs.nameDraft = null;
    UI.closeSheets();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (!UI.isSheetOpen()) return;
    pendingConfirm = null;
    vs.nameDraft = null;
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
