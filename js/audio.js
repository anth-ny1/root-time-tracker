/**
 * @file Oscillator-synthesized alert tones, the iOS unlock lifecycle, and
 * vibration. No audio files, no `<audio>` element, no network, no DOM.
 *
 * Everything here is a silent no-op rather than a throw when audio is
 * unavailable, locked, or muted (R9.3, AC32): an alert that cannot be heard
 * must never be allowed to affect game state, and the visual channel (the red
 * expired surface, the numeral flash) always carries the same information.
 *
 * The mute flag lives here as the runtime source of truth; `app.js` mirrors it
 * into `settings.soundEnabled` and persists it through `storage.js`, which is
 * the only module allowed to name a storage key (§1.1).
 */

/** @type {AudioContext|null} */
let ctx = null;
let unlocked = false;
let muted = false;

/** Peak gain for a tone; the spec ceiling is 0.3 (R9.1). */
const PEAK = 0.28;
/** Attack/release ramp in seconds; avoids the click of a hard gate. */
const RAMP = 0.005;

/**
 * The `AudioContext` constructor, including the legacy Safari prefix.
 * @returns {typeof AudioContext|null}
 */
function contextCtor() {
  const g = /** @type {any} */ (globalThis);
  return g.AudioContext || g.webkitAudioContext || null;
}

/**
 * Is Web Audio available at all in this browser?
 * @returns {boolean}
 */
export function isSupported() {
  return contextCtor() !== null;
}

/**
 * Create the context if it does not exist yet. Deliberately lazy: constructing
 * an `AudioContext` outside a user gesture is what leaves it suspended forever
 * on iOS.
 * @returns {AudioContext|null}
 */
function ensureContext() {
  if (ctx !== null) return ctx;
  const Ctor = contextCtor();
  if (Ctor === null) return null;
  try {
    ctx = new Ctor();
  } catch {
    ctx = null;
  }
  return ctx;
}

/**
 * Complete the iOS/Safari audio unlock. Must be called from inside a real user
 * gesture (a `click`/`touchend` handler): it creates the context, resumes it,
 * and plays a ~30 ms near-silent buffer, which is what actually flips the
 * hardware route open (R9.2).
 *
 * @returns {Promise<boolean>} `true` when the context is running afterwards.
 */
export async function unlock() {
  const c = ensureContext();
  if (c === null) return false;
  try {
    if (c.state === 'suspended') await c.resume();
    const frames = Math.max(1, Math.round(c.sampleRate * 0.03));
    const buffer = c.createBuffer(1, frames, c.sampleRate);
    const source = c.createBufferSource();
    const gain = c.createGain();
    gain.gain.value = 0.0001;
    source.buffer = buffer;
    source.connect(gain);
    gain.connect(c.destination);
    source.start();
    unlocked = c.state === 'running';
    return unlocked;
  } catch {
    return false;
  }
}

/**
 * Has the unlock succeeded and is the context still running?
 * @returns {boolean}
 */
export function isUnlocked() {
  if (ctx === null) return false;
  if (ctx.state !== 'running') return false;
  return unlocked;
}

/**
 * Re-resume the context after the page comes back to the foreground — iOS
 * suspends it whenever the app is backgrounded (R9.2).
 * @returns {Promise<boolean>} `true` when the context is running afterwards.
 */
export async function resumeIfNeeded() {
  if (ctx === null) return false;
  try {
    if (ctx.state === 'suspended') await ctx.resume();
    if (ctx.state === 'running') unlocked = true;
    return ctx.state === 'running';
  } catch {
    return false;
  }
}

/**
 * Mute state. `true` silences every tone; vibration is governed separately by
 * the caller's `vibrationEnabled` setting.
 * @param {boolean} value
 * @returns {void}
 */
export function setMuted(value) {
  muted = value === true;
}

/** @returns {boolean} Whether tones are currently muted. */
export function isMuted() {
  return muted;
}

/**
 * Can a tone be produced right now?
 * @returns {boolean}
 */
function canPlay() {
  return !muted && ctx !== null && ctx.state === 'running' && unlocked;
}

/**
 * Schedule one enveloped sine beep.
 * @param {number} freq Hz.
 * @param {number} at Context time to start at, in seconds.
 * @param {number} dur Duration in seconds.
 * @returns {void}
 */
function beep(freq, at, dur) {
  const c = ctx;
  if (c === null) return;
  try {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, at);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(PEAK, at + RAMP);
    gain.gain.setValueAtTime(PEAK, Math.max(at + RAMP, at + dur - RAMP));
    gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(at);
    osc.stop(at + dur + 0.02);
  } catch {
    /* A hostile audio stack must never break the turn. */
  }
}

/**
 * The low-time warning: two 120 ms beeps at 880 Hz, 100 ms apart (R9.1).
 * @returns {void}
 */
export function playWarn() {
  if (!canPlay()) return;
  const t = /** @type {AudioContext} */ (ctx).currentTime + 0.01;
  beep(880, t, 0.12);
  beep(880, t + 0.22, 0.12);
}

/**
 * The zero alarm: three 200 ms beeps descending 440 → 385 → 330 Hz, 120 ms
 * apart (R9.1). Distinct from the warning in both pitch contour and length.
 * @returns {void}
 */
export function playZero() {
  if (!canPlay()) return;
  const t = /** @type {AudioContext} */ (ctx).currentTime + 0.01;
  beep(440, t, 0.2);
  beep(385, t + 0.32, 0.2);
  beep(330, t + 0.64, 0.2);
}

/**
 * A short confirmation tone for the "Enable sound" button, so the unlock is
 * audible rather than a matter of faith.
 * @returns {void}
 */
export function playTest() {
  if (!canPlay()) return;
  const t = /** @type {AudioContext} */ (ctx).currentTime + 0.01;
  beep(660, t, 0.1);
  beep(880, t + 0.14, 0.12);
}

/**
 * Is the Vibration API implemented? iOS Safari is the notable "no" (R9.4).
 * @returns {boolean}
 */
export function canVibrate() {
  return typeof globalThis.navigator !== 'undefined'
    && typeof globalThis.navigator.vibrate === 'function';
}

/**
 * Fire a vibration pattern, ignoring every failure mode.
 * @param {number[]} pattern
 * @returns {void}
 */
function vibrate(pattern) {
  if (!canVibrate()) return;
  try {
    globalThis.navigator.vibrate(pattern);
  } catch {
    /* Some engines throw when the document is not focused. */
  }
}

/** Warning buzz: a single 120 ms pulse (R9.4). @returns {void} */
export function vibrateWarn() {
  vibrate([120]);
}

/** Zero buzz: the distinct 5-part pattern (R9.4). @returns {void} */
export function vibrateZero() {
  vibrate([200, 100, 200, 100, 400]);
}
