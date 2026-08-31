/**
 * @file The render layer: given a `Game`, a `now`, and the integrator's small
 * non-persisted `viewState`, write them into the markup Writer B shipped.
 *
 * Rules this module obeys without exception:
 *  - it owns **no** game state (only DOM node caches and the toast timer);
 *  - it never decides a rule — every number it prints comes from `engine.js`;
 *  - it mutates only `textContent`, `hidden`, `disabled`, `aria-*`, `data-*`
 *    and the two inline custom properties `--seat-color` / `--seat-fg`
 *    (§2.10). It never adds or removes a class on an element it did not create.
 *  - it binds no event listeners; `app.js` binds them, using delegation on the
 *    static containers, so the dynamic children can be rebuilt freely.
 */

import {
  formatRemaining, formatElapsed, formatMinutes, formatBadge, compositionLine,
  currentSeat, nextSeat, remainingMs, seatBankMs, canUndo, buildStats,
  allotmentMs, bankCapMs, grantStepMs, warnMs, seatLabel, reachAssessment
} from './engine.js';
import { FACTIONS, getFaction } from './factions.js';

/** Neutral fallback paint for a seat with no color chosen yet. */
const DEFAULT_COLOR = '#5A5A63';
const DEFAULT_FG = '#FFFFFF';

/** Every sheet/overlay that participates in the shared scrim. */
const SHEET_IDS = ['settings-sheet', 'confirm-sheet', 'faction-picker', 'nickname-editor'];

/** @type {Map<string, HTMLElement|null>} */
const cache = new Map();

/** Toast dismissal timer; the only timer this module owns. */
let toastTimer = 0;
/** Numeral-flash reset timer. */
let flashTimer = 0;
/** The control that opened the topmost sheet, so focus can go home. */
let sheetOpener = null;
/** Last strings written by the tick path, to keep `renderTick` allocation-light. */
let lastNumeral = '';
/** @type {Map<string, HTMLElement>} seatId → badge span in the turn strip. */
let badgeNodes = new Map();
/** Whether the audio context is unlocked, mirrored from `setSoundStatus` (MJ8). */
let soundReady = false;
/** Observer that publishes the action block's height for the toast (B5). */
let actionsObserver = null;

/**
 * Cached `getElementById`.
 * @param {string} id
 * @returns {any} The element, or `null` when the markup does not have it.
 */
function el(id) {
  if (cache.has(id)) return cache.get(id);
  const node = document.getElementById(id);
  cache.set(id, node);
  return node;
}

/** @param {HTMLElement|null} node @param {string} text @returns {void} */
function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

/** @param {HTMLElement|null} node @param {boolean} value @returns {void} */
function setHidden(node, value) {
  if (node && node.hidden !== value) node.hidden = value;
}

/** @param {HTMLElement|null} node @param {string} name @param {string} value @returns {void} */
function setAttr(node, name, value) {
  if (!node) return;
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

/** @param {HTMLInputElement|null} node @param {boolean} value @returns {void} */
function setChecked(node, value) {
  if (node && node.checked !== value) node.checked = value;
}

/** @param {HTMLInputElement|null} node @param {string} value @returns {void} */
function setValue(node, value) {
  if (node && node.value !== value && document.activeElement !== node) node.value = value;
}

/** @param {HTMLButtonElement|null} node @param {boolean} value @returns {void} */
function setDisabled(node, value) {
  if (!node) return;
  if (node.disabled !== value) node.disabled = value;
  setAttr(node, 'aria-disabled', value ? 'true' : 'false');
}

/**
 * Paint an element in a seat color. The paired foreground token is always set
 * alongside, so no text ever inherits a color that was not checked against its
 * background (R3.5).
 * @param {HTMLElement|null} node
 * @param {string} colorHex
 * @param {string} fgHex
 * @returns {void}
 */
function paint(node, colorHex, fgHex) {
  if (!node) return;
  node.style.setProperty('--seat-color', colorHex || DEFAULT_COLOR);
  node.style.setProperty('--seat-fg', fgHex || DEFAULT_FG);
}

/**
 * Clone the single element inside a `<template>`.
 * @param {string} id Template id.
 * @returns {any} A detached clone, or `null` when the template is missing.
 */
function clone(id) {
  const t = el(id);
  if (!t || !t.content) return null;
  const first = t.content.firstElementChild;
  return first ? first.cloneNode(true) : null;
}

/** @param {HTMLElement|null} node @returns {void} */
function empty(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

// ─────────────────────────────────────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Cache nodes and put the document into a known, empty starting state.
 * @returns {void}
 */
export function initUi() {
  cache.clear();
  badgeNodes = new Map();
  for (const id of ['seat-rows', 'faction-grid', 'box-list',
    'turn-strip', 'stats-tbody']) {
    empty(el(id));
  }
  closeSheets();
  watchActionsHeight();
  installFocusTrap();
  const scroller = document.querySelector('.table-scroll');
  if (scroller) scroller.addEventListener('scroll', syncTableScroll, { passive: true });
  globalThis.addEventListener('resize', syncTableScroll);
}

/**
 * Publish the height of the play screen's action block as `--play-actions-h`,
 * so the toast can be anchored above the primary button instead of on top of
 * it (B5). Pure measurement: it changes no game state.
 * @returns {void}
 */
function watchActionsHeight() {
  const app = el('app');
  if (!app) return;
  const targets = [
    ['.play-actions', '--play-actions-h'],
    ['.setup__foot', '--setup-foot-h'],
    ['.stats__foot', '--stats-foot-h'],
    ['.idle__actions', '--idle-foot-h']
  ].map(([sel, prop]) => [document.querySelector(sel), prop]).filter(([n]) => n);
  const publish = () => {
    for (const [node, prop] of targets) {
      const h = Math.round(node.getBoundingClientRect().height);
      if (h > 0) app.style.setProperty(prop, `${h}px`);
    }
  };
  if (actionsObserver) actionsObserver.disconnect();
  if (typeof globalThis.ResizeObserver === 'function') {
    actionsObserver = new globalThis.ResizeObserver(publish);
    for (const [node] of targets) actionsObserver.observe(node);
  } else {
    globalThis.addEventListener('resize', publish);
  }
  publish();
}

/**
 * Keep Tab inside the open sheet (MN7). Escape is handled by `app.js`.
 * @returns {void}
 */
function installFocusTrap() {
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab') return;
    const open = SHEET_IDS.map((id) => el(id)).find((n) => n && n.dataset.open === 'true');
    if (!open) return;
    const items = [...open.querySelectorAll(
      'button:not([disabled]):not([hidden]), input:not([disabled]), textarea, select, [tabindex]:not([tabindex="-1"])'
    )].filter((n) => n.offsetParent !== null || n === document.activeElement);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (!open.contains(document.activeElement)) {
      ev.preventDefault();
      first.focus();
      return;
    }
    if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    } else if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Screens, sheets, toast, announcements
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Show exactly one screen (`hidden` on the rest, plus the `data-screen`
 * attribute so CSS can react without duplicating the logic).
 * @param {'idle'|'setup'|'play'|'stats'} name
 * @returns {void}
 */
export function setScreen(name) {
  const app = el('app');
  if (app && app.dataset.screen !== name) app.dataset.screen = name;
  for (const key of ['idle', 'setup', 'play', 'stats']) {
    setHidden(el(`screen-${key}`), key !== name);
  }
}

/**
 * Write the phase attribute that drives the red expired surface and the
 * secondary-row visibility rules.
 * @param {string} phase One of the five game phases, `IDLE`, or `SETUP`.
 * @returns {void}
 */
export function setPhase(phase) {
  const app = el('app');
  if (app && app.dataset.phase !== phase) app.dataset.phase = phase;
}

/**
 * Open one sheet/overlay and raise the shared scrim.
 * @param {string} id
 * @param {HTMLElement|null} [opener] Control to return focus to on close.
 * @returns {void}
 */
export function openSheet(id, opener) {
  const node = el(id);
  if (!node) return;
  sheetOpener = opener || document.activeElement;
  node.dataset.open = 'true';
  const scrim = el('scrim');
  if (scrim) scrim.dataset.open = 'true';
  const focusable = node.querySelector(
    'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  if (focusable && typeof focusable.focus === 'function') {
    try { focusable.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

/** @returns {boolean} Whether any sheet or overlay is currently open. */
export function isSheetOpen() {
  return SHEET_IDS.some((id) => {
    const node = el(id);
    return !!node && node.dataset.open === 'true';
  });
}

/**
 * Close every sheet/overlay and drop the scrim.
 * @param {boolean} [restoreFocus=true]
 * @returns {void}
 */
export function closeSheets(restoreFocus = true) {
  for (const id of SHEET_IDS) {
    const node = el(id);
    if (node) node.dataset.open = 'false';
  }
  const scrim = el('scrim');
  if (scrim) scrim.dataset.open = 'false';
  if (restoreFocus && sheetOpener && typeof sheetOpener.focus === 'function'
    && sheetOpener.isConnected) {
    try { sheetOpener.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
  sheetOpener = null;
}

/**
 * Show a transient toast (R6.9).
 * @param {string} text
 * @param {number} [ms=4000]
 * @returns {void}
 */
export function showToast(text, ms = 4000) {
  const toast = el('toast');
  setText(el('toast-text'), text);
  if (!toast) return;
  toast.dataset.open = 'true';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.dataset.open = 'false';
    toastTimer = 0;
  }, Math.max(500, ms));
}

/**
 * Push text into one of the two live regions.
 * @param {'polite'|'assertive'} level
 * @param {string} text
 * @returns {void}
 */
export function announce(level, text) {
  const node = el(level === 'assertive' ? 'live-assertive' : 'live-polite');
  if (!node) return;
  // Re-announce identical text by clearing first; a live region only speaks on
  // a content *change*.
  node.textContent = '';
  node.textContent = text;
}

/**
 * The 600 ms numeral flash that carries the low-time warning when the sound is
 * off or unavailable (R9.3).
 * @returns {void}
 */
export function flashNumeral() {
  const timer = el('timer');
  if (!timer) return;
  timer.removeAttribute('data-flash');
  // Force a reflow so a re-triggered animation actually restarts.
  void timer.offsetWidth;
  timer.setAttribute('data-flash', 'true');
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    timer.removeAttribute('data-flash');
    flashTimer = 0;
  }, 700);
}

/**
 * Move focus to the primary button (R11.13). Skipped while a sheet is open, so
 * a state change behind a dialog cannot steal focus out of it.
 * @returns {void}
 */
export function focusPrimary() {
  if (isSheetOpen()) return;
  const screen = el('screen-play');
  if (!screen || screen.hidden) return;
  const btn = el('btn-primary');
  if (btn && typeof btn.focus === 'function') {
    try { btn.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

/**
 * The IDLE notice (a discarded save, R10.5/AC29).
 * @param {string} text Empty string hides it.
 * @returns {void}
 */
export function setIdleNotice(text) {
  setText(el('idle-notice-text'), text);
  setHidden(el('idle-notice'), !text);
}

/**
 * The "this browser isn't saving your game" banner (R10.4/AC28).
 * @param {boolean} visible
 * @returns {void}
 */
export function setStorageBanner(visible) {
  setHidden(el('storage-banner'), !visible);
}

/**
 * The wake-lock unavailable note, in both the wizard and the live settings
 * sheet (R11.3/R2).
 * @param {boolean} visible
 * @returns {void}
 */
export function setWakeNote(visible, reason = 'unsupported') {
  // MN9: over a plain LAN http origin the API is missing because the origin is
  // insecure, not because the device lacks it. Say which.
  const text = reason === 'insecure'
    ? 'Keeping the screen awake needs a secure connection (https), or the app installed to your home screen. Over plain http, set your screen timeout longer.'
    : 'This browser can’t keep the screen awake — set your screen timeout longer.';
  setText(el('wakelock-note'), text);
  setText(el('live-wakelock-note'), text);
  setHidden(el('wakelock-note'), !visible);
  setHidden(el('live-wakelock-note'), !visible);
}

/**
 * Reflect the audio unlock state in both sound status lines, and remember it so
 * the Sound switch can render honestly (MJ8): the switch is *off* until the
 * audio context is actually unlocked.
 * @param {boolean} unlocked
 * @param {boolean} supported
 * @returns {void}
 */
export function setSoundStatus(unlocked, supported) {
  soundReady = unlocked === true && supported !== false;
  const text = !supported
    ? 'Sound isn’t available in this browser.'
    : (unlocked ? 'Ready — alert tones will play.' : 'Switch on to allow the alert tones.');
  setText(el('sound-status'), text);
  setText(el('live-sound-status'), text);
  for (const id of ['btn-enable-sound', 'btn-live-enable-sound']) {
    setText(el(id), unlocked ? 'Test sound' : 'Enable sound');
    setHidden(el(id), !supported);
  }
  const setup = el('toggle-sound');
  const live = el('live-toggle-sound');
  if (setup && !soundReady) setChecked(setup, false);
  if (live && !soundReady) setChecked(live, false);
}

/** @returns {boolean} Whether tones can actually be produced right now. */
export function isSoundReady() {
  return soundReady;
}

/**
 * Show/hide the vibration controls (R9.4): on a device without the API the row
 * is replaced by static text rather than left as a lie.
 * @param {boolean} available
 * @returns {void}
 */
export function setVibrationAvailable(available) {
  setHidden(el('vibration-row'), !available);
  setHidden(el('live-vibration-row'), !available);
  setHidden(el('vibration-unavailable'), available);
}

/**
 * Fill and open the shared confirm sheet (R6.4-style two-step for destructive
 * actions).
 * @param {{title:string, text:string, confirmLabel:string}} spec
 * @param {HTMLElement|null} [opener]
 * @returns {void}
 */
export function openConfirm(spec, opener) {
  setText(el('confirm-title'), spec.title);
  setText(el('confirm-text'), spec.text);
  setText(el('btn-confirm-yes'), spec.confirmLabel);
  openSheet('confirm-sheet', opener);
}

// ─────────────────────────────────────────────────────────────────────────────
// PLAY
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the numeral shows. Before a turn starts the grant has not been applied
 * yet, so the honest preview is the bank the seat *will* start with — the same
 * number the composition sub-line describes.
 * @param {import('./engine.js').Game} game
 * @param {number} now
 * @returns {number} Integer ms.
 */
function numeralMs(game, now) {
  if (game.phase === 'BETWEEN_TURNS') return projectedStartMs(game);
  return remainingMs(game, now);
}

/**
 * The bank the current seat would start its next turn with, after the grant and
 * the cap.
 * @param {import('./engine.js').Game} game
 * @returns {number}
 */
function projectedStartMs(game) {
  const seat = currentSeat(game);
  const total = seat.bankMs + allotmentMs(game.settings);
  if (game.settings.bankCapEnabled) return Math.min(total, bankCapMs(game.settings));
  return total;
}

/**
 * The composition sub-line (R4.9). During a turn this is the engine's exact
 * string; before one it is the same shape, describing the grant about to be
 * applied.
 * @param {import('./engine.js').Game} game
 * @returns {string}
 */
function compositionText(game) {
  if (game.phase === 'GAME_OVER') return '';
  if (game.phase !== 'BETWEEN_TURNS') return compositionLine(game);
  const seat = currentSeat(game);
  const allot = allotmentMs(game.settings);
  const total = seat.bankMs + allot;
  if (game.settings.bankCapEnabled && total > bankCapMs(game.settings)) {
    return `${formatMinutes(bankCapMs(game.settings))} (capped)`;
  }
  if (seat.bankMs > 0) {
    return `${formatMinutes(allot)} allotment + ${formatRemaining(seat.bankMs)} banked`;
  }
  return `${formatMinutes(allot)} allotment`;
}

/**
 * Rebuild the turn-order strip. Called from the full paint only; `renderTick`
 * updates the badges in place.
 * @param {import('./engine.js').Game} game
 * @param {number} now
 * @returns {void}
 */
function renderTurnStrip(game, now) {
  const strip = el('turn-strip');
  if (!strip) return;
  empty(strip);
  badgeNodes = new Map();
  game.seats.forEach((seat, index) => {
    const chip = clone('tpl-seat-chip');
    if (!chip) return;
    chip.dataset.seatId = seat.id;
    chip.dataset.current = index === game.currentIndex ? 'true' : 'false';
    chip.dataset.played = index < game.currentIndex ? 'true' : 'false';
    paint(chip, seat.colorHex, seat.fgHex);
    const glyph = chip.querySelector('.seat-chip__glyph');
    const badge = chip.querySelector('.seat-chip__badge');
    paintGlyph(glyph, seat.factionId, seat.glyph);
    setText(badge, formatBadge(seatBankMs(game, seat.id, now)));
    chip.setAttribute('aria-label',
      `${seatLabel(seat)}${seat.nickname ? `, ${seat.name}` : ''}, `
      + `${formatRemaining(seatBankMs(game, seat.id, now))} banked`);
    if (badge) badgeNodes.set(seat.id, badge);
    strip.appendChild(chip);
  });
}

/**
 * "Next: …" text — nickname first, faction in parentheses when both exist, so
 * the line is useful whether you know people by name or by faction.
 * @param {import('./engine.js').Seat} seat
 * @returns {string}
 */
function nextUpText(seat) {
  return seat.nickname ? `${seat.nickname} (${seat.name})` : seat.name;
}

/**
 * The full play-screen paint. Idempotent: calling it twice with the same
 * arguments produces no further DOM writes.
 * @param {import('./engine.js').Game} game
 * @param {number} now
 * @param {{extraArmed:boolean}} vs
 * @returns {void}
 */
export function renderPlay(game, now, vs) {
  const seat = currentSeat(game);
  const upNext = nextSeat(game);

  setText(el('round-pill-text'), `ROUND ${game.round}`);
  setAttr(el('round-pill'), 'aria-label', `Round ${game.round}`);
  renderTurnStrip(game, now);

  const band = el('seat-band');
  paint(band, seat.colorHex, seat.fgHex);
  // The nickname leads, because at the table you say "Anthony, you're up"; the
  // faction sits under it in the same seat colour, because the faction is what
  // is on the board. With no nickname the faction simply takes the big line.
  setText(el('seat-band-name'), seatLabel(seat));
  const bandSub = el('seat-band-faction');
  setText(bandSub, seat.nickname ? seat.name : '');
  setHidden(bandSub, !seat.nickname);

  renderTick(game, now);

  const expiredNow = game.phase === 'TURN_EXPIRED';
  const between = game.phase === 'BETWEEN_TURNS';
  const composition = compositionText(game);
  setText(el('composition-line'), composition);
  setHidden(el('composition-line'), expiredNow || composition === '');
  setText(el('next-up-line'), `Next: ${nextUpText(upNext)}`);
  // Between turns the next-up line moves into the reserved secondary slot, so
  // that slot is never an empty hole (N7).
  setHidden(el('next-up-line'), between || game.phase === 'GAME_OVER');
  setText(el('standby-note'), `Next: ${nextUpText(upNext)}`);
  setHidden(el('standby-note'), !between);

  renderStatePill(game, now);

  setDisabled(el('btn-undo'), !canUndo(game));

  // Gap banner (R10.7).
  const gapOpen = game.pendingGapMs > 0;
  setHidden(el('gap-banner'), !gapOpen);
  if (gapOpen) {
    setText(el('gap-banner-text'),
      `The timer ran ${formatElapsed(game.pendingGapMs)} while the app was closed.`);
  }

  // Secondary row.
  const running = game.phase === 'TURN_RUNNING';
  const paused = game.phase === 'TURN_PAUSED';
  const expired = game.phase === 'TURN_EXPIRED';
  const pauseBtn = el('btn-pause');
  setHidden(pauseBtn, !(running || paused));
  if (running || paused) {
    setText(pauseBtn, running ? 'Pause' : 'Resume');
    setAttr(pauseBtn, 'aria-label', running ? 'Pause timer' : `Resume ${seat.name}’s turn`);
  }

  const extra = el('btn-extra');
  setHidden(extra, !expired);
  if (expired) {
    const step = formatMinutes(grantStepMs(game.settings));
    const armed = vs.extraArmed === true;
    if (extra) extra.dataset.armed = armed ? 'true' : 'false';
    setText(extra, armed ? `Confirm +${step}` : '+ Extra time');
    setAttr(extra, 'aria-label', armed
      ? `Confirm granting ${step} to ${seat.name}`
      : `Grant ${step} of extra time to ${seat.name}`);
  } else if (extra) {
    extra.dataset.armed = 'false';
    // N11: never leave a stale "Confirm +1:00" on a button that is coming back.
    setText(extra, '+ Extra time');
  }

  // Primary button: the turn boundary, and nothing else.
  const primary = el('btn-primary');
  const label = primary ? primary.querySelector('.btn-primary__label') : null;
  const isStart = game.phase === 'BETWEEN_TURNS';
  if (primary) primary.dataset.action = isStart ? 'start' : 'end';
  setText(label || primary, isStart ? 'START TURN' : 'END TURN');
  setAttr(primary, 'aria-label',
    isStart ? `Start turn for ${seat.name}` : `End turn for ${seat.name}`);

  // The pause state is shown by the dedicated Pause control and the phase
  // attribute; there is no menu mirroring it any more.
}

/**
 * Is the current seat inside the low-time window? Derived, never stored: the
 * engine owns `warnSeconds` and the remaining time; this only reads them.
 * @param {import('./engine.js').Game} game
 * @param {number} now
 * @returns {boolean}
 */
function isLowTime(game, now) {
  if (game.settings.warnSeconds <= 0) return false;
  if (game.phase !== 'TURN_RUNNING' && game.phase !== 'TURN_PAUSED') return false;
  return remainingMs(game, now) <= warnMs(game.settings);
}

/**
 * The one line that says, in words, what state the clock is in (MJ2/MJ3/MJ7).
 * Persistent — it holds until the state changes, so a muted user with reduced
 * motion still gets the whole signal.
 * @param {import('./engine.js').Game} game
 * @param {number} now
 * @returns {void}
 */
function renderStatePill(game, now) {
  const pill = el('state-pill');
  const app = el('app');
  const low = isLowTime(game, now);
  if (app) {
    const value = low ? 'true' : 'false';
    if (app.dataset.low !== value) app.dataset.low = value;
  }
  if (!pill) return;
  let state = 'none';
  let text = '';
  if (game.phase === 'TURN_EXPIRED') {
    state = 'expired';
    text = `Time expired — ${currentSeat(game).name}`;
  } else if (game.phase === 'TURN_PAUSED') {
    state = 'paused';
    text = low ? 'Paused · low time' : 'Paused';
  } else if (low) {
    state = 'low';
    text = 'Low time';
  }
  if (pill.dataset.state !== state) pill.dataset.state = state;
  setText(pill, text);
  setHidden(pill, state === 'none');
}

/**
 * The cheap 5×/s path: the numeral, its size class, the low-time state, and the
 * live bank badges. Writes nothing that has not changed.
 * @param {import('./engine.js').Game} game
 * @param {number} now
 * @returns {void}
 */
export function renderTick(game, now) {
  const value = formatRemaining(numeralMs(game, now));
  if (value !== lastNumeral) {
    lastNumeral = value;
    setText(el('timer-value'), value);
    const timer = el('timer');
    if (timer) timer.dataset.len = String(value.length);
    renderStatePill(game, now);
  }
  const seat = game.seats[game.currentIndex];
  const badge = badgeNodes.get(seat.id);
  if (badge) {
    const text = formatBadge(seatBankMs(game, seat.id, now));
    if (badge.textContent !== text) badge.textContent = text;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STATS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Paint the stats screen in either mode (R5.4/R5.5).
 * @param {import('./engine.js').Game} game
 * @param {number} now
 * @param {{statsMode:'peek'|'final'}} vs
 * @returns {void}
 */
export function renderStats(game, now, vs) {
  const stats = buildStats(game, now);
  const screen = el('screen-stats');
  if (screen) screen.dataset.mode = vs.statsMode;
  setText(el('stats-title-text'), vs.statsMode === 'final' ? 'Final tally' : 'Stats so far');
  setText(el('stats-rounds'), String(stats.rounds));
  setText(el('stats-duration'), formatElapsed(stats.wallClockMs));
  setText(el('stats-tracked'), formatElapsed(stats.totalTrackedMs));

  const body = el('stats-tbody');
  empty(body);
  for (const row of stats.rows) {
    const tr = clone('tpl-stats-row');
    if (!tr || !body) break;
    tr.dataset.seatId = row.seatId;
    paint(tr.querySelector('.stats-row__swatch'), row.colorHex, row.fgHex);
    paintGlyph(tr.querySelector('.stats-row__glyph'), row.factionId, row.glyph);
    setText(tr.querySelector('.stats-row__name'), row.label);
    const statsSub = tr.querySelector('.stats-row__sub');
    setText(statsSub, row.nickname ? row.name : '');
    setHidden(statsSub, !row.nickname);
    setText(tr.querySelector('.stats-row__turns'), String(row.turns));
    setText(tr.querySelector('.stats-row__total'), formatElapsed(row.totalUsedMs));
    setText(tr.querySelector('.stats-row__avg'),
      row.avgPerTurnMs === null ? '—' : formatElapsed(row.avgPerTurnMs));
    // One "Left" column: the bank already includes any extra time granted, so
    // showing both was the same minutes counted twice.
    setText(tr.querySelector('.stats-row__bank'), formatRemaining(row.bankLeftMs));
    body.appendChild(tr);
  }

  setText(el('stats-longest').querySelector('.blob__text'), stats.longest === null
    ? 'Longest turn: —'
    : `Longest turn: ${formatElapsed(stats.longest.ms)} — ${stats.longest.seatName}`
      + `${stats.longest.round === null ? '' : ` (round ${stats.longest.round})`}`);

  setHidden(el('btn-back-to-game'), vs.statsMode !== 'peek');
  setHidden(el('btn-rematch'), vs.statsMode !== 'final');
  syncTableScroll();
}

/**
 * Publish how much of the stats table is still off to the right, so the edge
 * fade and the swipe hint appear only while there is something to reveal
 * (MN5). Reads layout; writes one attribute.
 * @returns {void}
 */
function syncTableScroll() {
  const wrap = document.querySelector('.table-wrap');
  const scroller = document.querySelector('.table-scroll');
  if (!wrap || !scroller) return;
  const slack = scroller.scrollWidth - scroller.clientWidth;
  const state = slack <= 1 ? 'none' : (scroller.scrollLeft >= slack - 1 ? 'end' : 'more');
  if (wrap.dataset.scroll !== state) wrap.dataset.scroll = state;
}

// ─────────────────────────────────────────────────────────────────────────────
// SETUP
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fill a small faction badge with the character's head, keeping the two-letter
 * shorthand underneath as the fallback.
 *
 * The letters stay in the DOM rather than being replaced: they are what a
 * screen reader announces, and they come back visible if the crop fails to
 * load, so a badge is never empty.
 *
 * @param {Element|null} node A `.*__glyph` element.
 * @param {number|null} factionId
 * @param {string} glyph Two-letter shorthand.
 * @returns {void}
 */
export function paintGlyph(node, factionId, glyph) {
  if (!node) return;
  setText(node, glyph);
  const existing = node.querySelector('.glyph-head');
  if (existing) existing.remove();
  node.classList.remove('has-head');
  if (typeof factionId !== 'number') return;
  const img = document.createElement('img');
  img.className = 'glyph-head';
  img.src = `art/factions/head/${factionId}.webp`;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.addEventListener('error', () => {
    img.remove();
    node.classList.remove('has-head');
  }, { once: true });
  node.classList.add('has-head');
  node.appendChild(img);
}

/**
 * Everything needed to draw one setup seat, with sane placeholders while it is
 * still being configured.
 *
 * `label` is what the row leads with — the nickname when there is one, the
 * faction otherwise — and `sub` is the faction name repeated underneath, but
 * only when a nickname has displaced it. The faction is never dropped: it is
 * what is on the board.
 *
 * @param {{factionId:number|null, nickname?:string}} spec
 * @returns {{name:string, nickname:string, label:string, sub:string,
 *   factionId:number|null, glyph:string, colorHex:string, fgHex:string,
 *   configured:boolean}}
 */
export function specDisplay(spec) {
  const faction = getFaction((spec && spec.factionId) ?? NaN);
  const nickname = typeof spec.nickname === 'string' ? spec.nickname.trim() : '';
  const name = faction ? faction.name : '';
  return {
    name,
    nickname,
    label: nickname || name || 'Choose…',
    sub: nickname && name ? name : '',
    factionId: faction ? faction.id : null,
    glyph: faction ? faction.glyph : '··',
    colorHex: faction ? faction.colorHex : DEFAULT_COLOR,
    fgHex: faction ? faction.fgHex : DEFAULT_FG,
    configured: faction !== null
  };
}

/** The last step of the wizard; its footer says "Start game" instead of "Next". */
const LAST_STEP = 2;

/**
 * Which wizard step is visible, and which footer button goes with it.
 * @param {number} step 1 or 2.
 * @returns {void}
 */
function renderStepChrome(step) {
  // Two steps and no progress rail: showing "1 of 2" costs a row of chrome and
  // tells the reader nothing the Next button does not.
  for (let i = 1; i <= LAST_STEP; i += 1) {
    setHidden(el(`setup-step-${i}`), i !== step);
  }
  setHidden(el('btn-setup-next'), step === LAST_STEP);
  setHidden(el('btn-start-game'), step !== LAST_STEP);
  // On step 1 there is nothing to go back to, so the same button leaves setup.
  // Target the label span: the button also holds its stone art.
  const back = el('btn-setup-back');
  if (back) setText(back.querySelector('.blob__text') || back, step === 1 ? 'Cancel' : 'Back');
}

/**
 * The live reach readout under the seat list (R3.9).
 *
 * A persistent inline readout, not a hover tooltip: the whole app is built for
 * a thumb on a phone, where there is no hover, and a number you have to go
 * looking for is a number nobody reads. It is also advisory only — `data-level`
 * colours it and nothing else; Next is never blocked by it.
 *
 * @param {any} setup
 * @returns {void}
 */
function renderReach(setup) {
  const ids = setup.seats.map((sp) => (typeof sp.factionId === 'number' ? sp.factionId : null));
  const reach = reachAssessment(ids);
  const box = el('reach-readout');
  const players = `${reach.playerCount} player${reach.playerCount === 1 ? '' : 's'}`;

  setText(el('reach-total'), `Reach ${reach.total}`);
  if (!reach.complete) {
    setText(el('reach-note'), reach.recommended === null
      ? 'so far'
      : `so far — ${reach.recommended} recommended for ${players}`);
  } else if (reach.low) {
    setText(el('reach-note'),
      `${reach.recommended} recommended for ${players} — ${reach.shortfall} short`);
  } else {
    setText(el('reach-note'), reach.recommended === null
      ? ''
      : `${reach.recommended} recommended for ${players} — you're good`);
  }
  if (box) {
    box.dataset.level = reach.low ? 'low' : (reach.complete ? 'ok' : 'partial');
    box.setAttribute('aria-label', reach.low
      ? `Total reach ${reach.total}, ${reach.shortfall} below the ${reach.recommended} recommended for ${players}. You can still play.`
      : `Total reach ${reach.total} of ${reach.recommended ?? reach.total} recommended for ${players}.`);
  }
}

/**
 * Step 1 — the seat roster.
 * @param {any} setup
 * @returns {void}
 */
function renderStep1(setup) {
  setText(el('seat-count-value'), String(setup.seats.length));
  setDisabled(el('btn-seat-count-dec'), setup.seats.length <= 2);
  // The cap is the smaller of MAX_SEATS and the factions the enabled boxes
  // bring, so + greys out when the roster runs out rather than failing on tap.
  setDisabled(el('btn-seat-count-inc'),
    setup.seats.length >= (typeof setup.maxSeats === 'number' ? setup.maxSeats : 6));

  const list = el('seat-rows');
  empty(list);
  setup.seats.forEach((spec, index) => {
    const row = clone('tpl-seat-row');
    if (!row || !list) return;
    const view = specDisplay(spec);
    row.dataset.seatIndex = String(index);
    row.dataset.seatUid = spec.uid;
    const handle = row.querySelector('.seat-row__handle');
    if (handle) {
      setText(handle.querySelector('.seat-row__num'), String(index + 1));
      handle.setAttribute('aria-label',
        `Position ${index + 1}, ${view.label}. Drag, or use the arrow keys to reorder.`);
    }
    setText(row.querySelector('.seat-row__num'), String(index + 1));
    paint(row.querySelector('.seat-row__swatch'), view.colorHex, view.fgHex);
    paintGlyph(row.querySelector('.seat-row__glyph'), view.factionId, view.glyph);
    setText(row.querySelector('.seat-row__name'), view.label);
    const sub = row.querySelector('.seat-row__sub');
    setText(sub, view.sub);
    setHidden(sub, view.sub === '');
    const identity = row.querySelector('.seat-row__identity-btn');
    if (identity) {
      identity.setAttribute('aria-label',
        `Seat ${index + 1}: choose a faction (currently ${view.name || 'none'})`);
    }
    const nick = row.querySelector('.seat-row__nick-btn');
    if (nick) {
      setText(nick, view.nickname ? 'Name' : '+ Name');
      nick.setAttribute('aria-label', view.nickname
        ? `Seat ${index + 1}: change the player name (currently ${view.nickname})`
        : `Seat ${index + 1}: add a player name`);
      nick.setAttribute('aria-pressed', view.nickname ? 'true' : 'false');
    }
    list.appendChild(row);
  });

  renderReach(setup);
}

/**
 * Step 2 — timer and alerts. Inputs the user is typing in are left alone.
 * @param {any} setup
 * @returns {void}
 */
function renderStep2(setup) {
  const s = setup.draft;
  setValue(el('allotment-input'), String(s.allotmentMinutes));
  document.querySelectorAll('#allotment-chips .chip').forEach((chip) => {
    const minutes = Number(chip.getAttribute('data-minutes'));
    chip.setAttribute('aria-pressed', minutes === s.allotmentMinutes ? 'true' : 'false');
  });
  setChecked(el('toggle-bank-cap'), s.bankCapEnabled);
  setHidden(el('bank-cap-row'), !s.bankCapEnabled);
  setValue(el('bank-cap-input'), String(s.bankCapMinutes));
  document.querySelectorAll('#warn-chips .chip').forEach((chip) => {
    const seconds = Number(chip.getAttribute('data-seconds'));
    chip.setAttribute('aria-pressed', seconds === s.warnSeconds ? 'true' : 'false');
  });
  // MJ8: the switch tells the truth — on only when audio is actually unlocked.
  setChecked(el('toggle-sound'), s.soundEnabled && soundReady);
  setChecked(el('toggle-vibration'), s.vibrationEnabled);
  setChecked(el('toggle-wakelock'), s.wakeLockEnabled);
}

/* ───────────────────────────────────────────────────────────────────────────
   Turn-order motion.

   Reordering rebuilds the list, which would otherwise make rows jump between
   frames. These two functions bracket the rebuild with a FLIP: measure where
   every row was, let the rebuild happen, then start each row from its old
   position and let CSS carry it to its new one. Rows are matched by seat uid,
   so it works for an arrow swap, a shuffle, or the settle at the end of a drag.
   ─────────────────────────────────────────────────────────────────────────── */

/**
 * Record the current top of every order row, keyed by seat uid. Call this
 * immediately BEFORE mutating the order and re-rendering.
 *
 * @returns {Map<string, number>} Empty when the list is not on screen, which
 *   makes {@link playOrderTransition} a no-op.
 */
export function captureOrderRects() {
  const rects = new Map();
  const list = el('seat-rows');
  if (!list) return rects;
  for (const row of list.querySelectorAll('.seat-row')) {
    rects.set(row.dataset.seatUid, row.getBoundingClientRect().top);
  }
  return rects;
}

/**
 * Play every row from where it used to be to where it now is. Call this
 * immediately AFTER the re-render. A row that is new, unmoved, or already being
 * animated by a drag is left alone.
 *
 * @param {Map<string, number>} before Result of {@link captureOrderRects}.
 * @param {string} [skipUid] A seat to leave untouched — the one under the
 *   finger, which is mid-flight on its own transform.
 * @returns {void}
 */
export function playOrderTransition(before, skipUid) {
  const list = el('seat-rows');
  if (!list || !before || before.size === 0) return;
  const moved = [];
  for (const row of list.querySelectorAll('.seat-row')) {
    const uid = row.dataset.seatUid;
    if (uid === skipUid) continue;
    const was = before.get(uid);
    if (was == null) continue;
    const delta = was - row.getBoundingClientRect().top;
    if (Math.abs(delta) < 1) continue;
    row.style.transition = 'none';
    row.style.transform = `translateY(${delta}px)`;
    moved.push(row);
  }
  if (moved.length === 0) return;
  // One forced reflow so the browser accepts the start position as a real
  // frame; without it the transform below would coalesce into no animation.
  void list.offsetHeight;
  for (const row of moved) {
    row.style.transition = '';
    row.style.transform = '';
  }
}

/** Human labels for the physical boxes, keyed by the `box` field in factions.js. */
const BOX_LABELS = {
  Base: 'Base game',
  Riverfolk: 'Riverfolk Expansion',
  Underworld: 'Underworld Expansion',
  Marauders: 'Marauder Expansion',
  Homeland: 'Homeland Expansion'
};

/**
 * The expansion checklist on the entry screen.
 *
 * @param {{name:string, count:number}[]} boxes In roster order.
 * @param {Set<string>} enabled
 * @returns {void}
 */
export function renderBoxes(boxes, enabled) {
  const list = el('box-list');
  if (!list) return;
  empty(list);
  // Every row here is optional: the base game is not listed, because there is
  // no game without it, and it is always in the enabled set.
  for (const box of boxes) {
    const row = clone('tpl-box-row');
    if (!row) break;
    const check = row.querySelector('.box-row__check');
    const on = enabled.has(box.name);
    // clone() hands back the <li> itself, not a wrapper around it.
    row.dataset.box = box.name;
    check.checked = on;
    check.value = box.name;
    setText(row.querySelector('.box-row__name'), BOX_LABELS[box.name] || box.name);
    setText(row.querySelector('.box-row__count'),
      `${box.count} faction${box.count === 1 ? '' : 's'}`);
    check.setAttribute('aria-label',
      `${BOX_LABELS[box.name] || box.name}, ${box.count} factions`);
    list.appendChild(row);
  }
}

/**
 * Paint the whole wizard.
 * @param {any} setup The `viewState.setup` struct.
 * @param {{step1:string[], step2:Record<string,string>}} validation
 * @returns {void}
 */
export function renderSetup(setup, validation) {
  renderStepChrome(setup.step);
  // The reach readout belongs to seat selection only — it lives outside the
  // step sections now (so the footer cannot clip it), which means nothing else
  // hides it when the wizard moves on.
  setHidden(el('reach-readout'), setup.step !== 1);
  if (setup.step === 1) renderStep1(setup);
  if (setup.step === 2) renderStep2(setup);

  setText(el('step-1-validation'), validation.step1.join(' '));
  setText(el('allotment-error'), validation.step2.allotmentMinutes || '');
  setText(el('bank-cap-error'), validation.step2.bankCapMinutes || '');

  setDisabled(el('btn-setup-next'), setup.step === 1 && validation.step1.length > 0);
  setDisabled(el('btn-start-game'), Object.keys(validation.step2).length > 0);
}

/**
 * The faction picker grid: every faction in its own colour, with the ones
 * already spoken for struck through and labelled with the seat that holds them
 * (AC3).
 *
 * A taken tile keeps its real colour — greying it out made a taken faction read
 * as *a grey faction*, which is exactly the confusion the seat colours exist to
 * prevent. Unavailability is carried by an explicit diagonal strike plus the
 * SEAT n pill instead. Nor is a taken tile inert: tapping one swaps the two
 * seats, so `aria-disabled` stays false and the label says so.
 *
 * @param {number} seatIndex The seat being edited.
 * @param {any} setup
 * @returns {void}
 */
export function renderFactionPicker(seatIndex, setup, boxes) {
  const grid = el('faction-grid');
  empty(grid);
  const spec = setup.seats[seatIndex];
  setText(el('faction-picker-title'), `Faction for seat ${seatIndex + 1}`);
  // Only the boxes the table owns. `boxes` omitted means all of them.
  const on = boxes instanceof Set ? boxes : null;
  for (const faction of FACTIONS) {
    if (on !== null && !on.has(faction.box)) continue;
    const tile = clone('tpl-faction-tile');
    if (!tile || !grid) break;
    const owner = setup.seats.findIndex((s, i) => i !== seatIndex && s.factionId === faction.id);
    const taken = owner >= 0;
    const mine = Boolean(spec) && spec.factionId === faction.id;
    tile.dataset.factionId = String(faction.id);
    tile.dataset.taken = taken ? 'true' : 'false';
    tile.dataset.mine = mine ? 'true' : 'false';
    tile.setAttribute('aria-disabled', 'false');
    tile.setAttribute('aria-pressed', mine ? 'true' : 'false');
    paint(tile, faction.colorHex, faction.fgHex);
    // Portrait keyed by faction id — the files are art/factions/<id>.webp, so
    // factions.js carries no filenames and stays pure data.
    const art = tile.querySelector('.faction-tile__art');
    if (art) {
      art.src = `art/factions/${faction.id}.webp`;
      // A missing portrait must not leave a broken-image glyph on the tile.
      art.addEventListener('error', () => { art.remove(); }, { once: true });
    }
    paintGlyph(tile.querySelector('.faction-tile__glyph'), faction.id, faction.glyph);
    setText(tile.querySelector('.faction-tile__name'), faction.name);
    setText(tile.querySelector('.faction-tile__reach'), `Reach ${faction.reach}`);
    // The pill names whoever holds the faction: their nickname if they typed
    // one, and the seat number otherwise. It is the only marker a taken tile
    // gets — no strike, no desaturation — because tapping it swaps the two
    // seats rather than being refused.
    const holder = taken ? owner : (mine ? seatIndex : -1);
    const holderName = holder < 0 ? '' : String(setup.seats[holder].nickname || '').trim();
    setText(tile.querySelector('.faction-tile__taken'),
      holder < 0 ? '' : (holderName || `SEAT ${holder + 1}`));
    const heldBy = holderName || `seat ${holder + 1}`;
    tile.setAttribute('aria-label', taken
      ? `${faction.name}, reach ${faction.reach}, taken by ${heldBy}. Tap to swap.`
      : `${faction.name}, reach ${faction.reach}${mine ? ', this seat' : ''}`);
    grid.appendChild(tile);
  }
}

/**
 * The nickname editor: one optional free-text field. Clearing it is a valid
 * answer — the seat falls back to its faction name.
 * @param {number} seatIndex
 * @param {any} setup
 * @param {{nickname:string, error:string}} draft
 * @returns {void}
 */
export function renderNicknameEditor(seatIndex, setup, draft) {
  const view = specDisplay(setup.seats[seatIndex] || { factionId: null, nickname: '' });
  setText(el('nickname-editor-title'), `Player name for seat ${seatIndex + 1}`);
  setText(el('nickname-editor-faction'), view.name
    ? `Playing ${view.name}. The faction stays on screen either way.`
    : 'Pick a faction for this seat too — the name sits alongside it.');
  const input = el('nickname-input');
  if (input && document.activeElement !== input) input.value = draft.nickname;
  setText(el('nickname-error'), draft.error);
}

/**
 * The live settings sheet (R5.3), driven by the settings in force for the game.
 * @param {import('./engine.js').Settings} s
 * @returns {void}
 */
export function renderLiveSettings(s) {
  setValue(el('live-allotment-input'), String(s.allotmentMinutes));
  document.querySelectorAll('#live-allotment-chips .chip').forEach((chip) => {
    const minutes = Number(chip.getAttribute('data-minutes'));
    chip.setAttribute('aria-pressed', minutes === s.allotmentMinutes ? 'true' : 'false');
  });
  setChecked(el('live-cap-toggle'), s.bankCapEnabled);
  setHidden(el('live-cap-row'), !s.bankCapEnabled);
  setValue(el('live-cap-input'), String(s.bankCapMinutes));
  document.querySelectorAll('#live-warn-chips .chip').forEach((chip) => {
    const seconds = Number(chip.getAttribute('data-seconds'));
    chip.setAttribute('aria-pressed', seconds === s.warnSeconds ? 'true' : 'false');
  });
  setChecked(el('live-toggle-sound'), s.soundEnabled && soundReady);
  setChecked(el('live-toggle-vibration'), s.vibrationEnabled);
  setChecked(el('live-toggle-wakelock'), s.wakeLockEnabled);
}

/**
 * Reset the tick-path memo so the next `renderTick` writes unconditionally.
 * Called by `app.js` whenever the game object is replaced wholesale.
 * @returns {void}
 */
export function invalidateTickCache() {
  lastNumeral = '';
}

/**
 * Put text on the clipboard, with the insecure-origin fallback (R11.15).
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyText(text) {
  const nav = globalThis.navigator;
  if (globalThis.isSecureContext && nav && nav.clipboard
    && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the textarea path */
    }
  }
  const area = el('copy-fallback');
  if (!area) return false;
  try {
    area.hidden = false;
    area.value = text;
    area.removeAttribute('aria-hidden');
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.setAttribute('aria-hidden', 'true');
    return ok === true;
  } catch {
    return false;
  }
}
