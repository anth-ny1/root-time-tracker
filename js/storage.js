/**
 * @file The only module that knows a storage key exists.
 *
 * Wraps `window.localStorage` in enough defensiveness that a hostile storage
 * layer can never take the app down: every access is inside `try`/`catch`,
 * every failure is reported as a return value rather than a throw, and a
 * corrupt or future-versioned payload is discarded rather than trusted
 * (R10.4, R10.5, AC28, AC29).
 *
 * This module touches no DOM beyond `globalThis.localStorage`, and never
 * schedules anything. Callers decide when to write (R10.3).
 */

import { SCHEMA_VERSION, DEFAULT_SETTINGS, normalizeSettings, normalizeGame } from './engine.js';

/** Key holding the defaults for the *next* game (§9.3). */
export const KEY_SETTINGS = 'rootTimer.settings.v1';
/** Key holding the single most recent game. */
export const KEY_GAME = 'rootTimer.game.v1';

/** Which expansion boxes are on the table. */
export const KEY_BOXES = 'rootTimer.boxes.v1';

/**
 * @typedef {'ok'|'empty'|'corrupt'|'version'|'unavailable'} LoadStatus
 */

/**
 * Cached availability probe, keyed by the storage object it was run against so
 * that swapping `globalThis.localStorage` (tests, or a browser that hands out a
 * new object) re-probes instead of returning a stale answer.
 * @type {{ref: unknown, ok: boolean}|null}
 */
let probeCache = null;

/**
 * Fetch the storage object without letting a throwing getter escape. Reading
 * `localStorage` itself throws in some privacy configurations.
 * @returns {Storage|null}
 */
function getStore() {
  try {
    const store = /** @type {any} */ (globalThis).localStorage;
    return (store !== null && store !== undefined) ? store : null;
  } catch {
    return null;
  }
}

/**
 * Is `localStorage` usable for both reading and writing right now?
 *
 * Probes with a real write/read/remove cycle, because Safari's private mode
 * exposes the API and then throws a quota error on the first write. The result
 * is memoized per storage object.
 *
 * @returns {boolean} `false` when storage is missing, disabled, or over quota —
 *   in which case the app runs entirely in memory and shows one banner.
 */
export function isAvailable() {
  const store = getStore();
  if (store === null) {
    probeCache = null;
    return false;
  }
  if (probeCache !== null && probeCache.ref === store) return probeCache.ok;
  let ok = false;
  try {
    const probeKey = '__rootTimer.probe__';
    store.setItem(probeKey, '1');
    ok = store.getItem(probeKey) === '1';
    store.removeItem(probeKey);
  } catch {
    ok = false;
  }
  probeCache = { ref: store, ok };
  return ok;
}

/**
 * Read one key, returning `null` for anything that goes wrong.
 * @param {string} key
 * @returns {string|null}
 */
function readRaw(key) {
  try {
    const store = getStore();
    if (store === null) return null;
    const value = store.getItem(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Write one key, reporting success as a boolean.
 * @param {string} key
 * @param {string} value
 * @returns {boolean}
 */
function writeRaw(key, value) {
  try {
    const store = getStore();
    if (store === null) return false;
    store.setItem(key, value);
    return true;
  } catch {
    // Quota exceeded, private mode, or site data disabled. The caller keeps
    // playing from memory; nothing propagates (R10.4).
    return false;
  }
}

/**
 * Load the persisted default settings.
 *
 * Never fails hard: unusable storage, a missing key, or a corrupt blob all
 * yield the factory defaults with `ok: false`, so the wizard always has a
 * complete settings object to work from.
 *
 * @returns {{settings: import('./engine.js').Settings, ok: boolean}}
 */
export function loadSettings() {
  const raw = readRaw(KEY_SETTINGS);
  if (raw === null) return { settings: normalizeSettings(DEFAULT_SETTINGS), ok: false };
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { settings: normalizeSettings(DEFAULT_SETTINGS), ok: false };
    }
    return { settings: normalizeSettings(parsed), ok: true };
  } catch {
    return { settings: normalizeSettings(DEFAULT_SETTINGS), ok: false };
  }
}

/**
 * Persist the defaults for the next game.
 *
 * @param {import('./engine.js').Settings} settings Normalized before writing,
 *   so a partial or out-of-range object is still stored as something valid.
 * @returns {boolean} `false` when the write failed; the caller shows the
 *   "not saving your game" banner once and carries on.
 */
export function saveSettings(settings) {
  try {
    return writeRaw(KEY_SETTINGS, JSON.stringify(normalizeSettings(settings)));
  } catch {
    return false;
  }
}

/**
 * Load the single saved game.
 *
 * Version gating happens here (the schema is a storage concern); structural
 * validation is delegated to `engine.normalizeGame`, which returns `null` for a
 * game that could not be played safely — a bad phase, fewer than 2 or more than
 * 6 seats, a non-numeric bank, an out-of-range `currentIndex`.
 *
 * @returns {{game: import('./engine.js').Game|null, status: LoadStatus}}
 *   `status` distinguishes "nothing saved" from "we threw your game away", so
 *   the caller can surface the right IDLE notice (AC29).
 */
export function loadGame() {
  if (getStore() === null) return { game: null, status: 'unavailable' };
  const raw = readRaw(KEY_GAME);
  if (raw === null) {
    // Nothing came back: either there is genuinely no saved game, or storage is
    // present but unusable (private mode, disabled site data).
    return { game: null, status: isAvailable() ? 'empty' : 'unavailable' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { game: null, status: 'corrupt' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { game: null, status: 'corrupt' };
  }

  const version = /** @type {any} */ (parsed).schemaVersion;
  if (typeof version !== 'number' || !Number.isFinite(version) || version > SCHEMA_VERSION) {
    return { game: null, status: 'version' };
  }

  const game = normalizeGame(parsed);
  if (game === null) return { game: null, status: 'corrupt' };
  return { game, status: 'ok' };
}

/**
 * Persist the game.
 *
 * Strips `undoSnapshot` and `undoLabel` before stringifying (R10.2): a reload
 * is not a mis-tap, and carrying an undo across one would let a reloaded page
 * rewind to a state the table has moved past.
 *
 * @param {import('./engine.js').Game} game
 * @returns {boolean} `false` when the write failed or the game could not be
 *   serialized. Never throws.
 */
export function saveGame(game) {
  try {
    if (game === null || typeof game !== 'object') return false;
    const { undoSnapshot: _snapshot, undoLabel: _label, ...persistable } = game;
    return writeRaw(KEY_GAME, JSON.stringify({ ...persistable, schemaVersion: SCHEMA_VERSION }));
  } catch {
    return false;
  }
}

/**
 * Delete the saved game (Abandon, New game, or a discarded corrupt payload).
 *
 * @returns {boolean} `false` when the removal failed. Never throws.
 */
export function clearGame() {
  try {
    const store = getStore();
    if (store === null) return false;
    store.removeItem(KEY_GAME);
    return true;
  } catch {
    return false;
  }
}

/**
 * Which expansion boxes the table owns. Absent, unreadable or empty all mean
 * "everything", because a first run must offer the whole roster.
 *
 * @returns {string[]|null} Box names, or `null` for "not set — use them all".
 */
export function loadBoxes() {
  const raw = readRaw(KEY_BOXES);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const names = parsed.filter((n) => typeof n === 'string' && n.length > 0);
    return names.length > 0 ? names : null;
  } catch {
    return null;
  }
}

/**
 * @param {string[]} names
 * @returns {boolean} `false` when the write failed; the caller carries on.
 */
export function saveBoxes(names) {
  try {
    return writeRaw(KEY_BOXES, JSON.stringify(Array.from(names)));
  } catch {
    return false;
  }
}
