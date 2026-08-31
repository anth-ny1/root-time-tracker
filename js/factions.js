/**
 * @file Static seat-identity data for the Root Turn Timer.
 *
 * Data only: the fourteen selectable Root faction identities and one pure
 * lookup helper. This module imports nothing, touches no DOM, and holds no
 * state. Every seat in a game is a faction; a seat may additionally carry a
 * free-text nickname, which lives on the seat, not here.
 *
 * The ids, colors and `fgHex` pairings below are Anthony's own, chosen to match
 * the physical components. They are deliberately NOT normalised for contrast:
 * five pairings sit below 4.5:1 (Eyrie, both Vagabonds, Underground Duchy,
 * Twilight Council) and that is a considered choice, not an oversight. Do not
 * "fix" them. Vagabond (2) and Knaves of the Deepwood intentionally share a hex;
 * they never appear in the same game. Every entry still ships a paired
 * foreground token (`fgHex`) so no caller has to let CSS inheritance pick one.
 *
 * `reach` is the faction's published Reach number, used by the setup-screen
 * reach readout. The "first Vagabond scores 5, any further Vagabond scores 2"
 * rule is a *rule*, so it lives in `engine.js`; the data only flags which
 * entries are Vagabonds.
 */

/** Ink foreground token: used where it out-contrasts white on the seat color. */
export const INK = '#101014';

/** White foreground token: used where it out-contrasts ink on the seat color. */
export const PAPER = '#FFFFFF';

/* ───────────────────────────────────────────────────────────────────────────
   Readable foreground, derived from each faction's own color.

   Rather than dropping flat black or flat white on a seat color, every label is
   set in a shade of that color: the same hue, pushed dark or light — whichever
   direction has room — until it clears the contrast bar. Marquise orange gets a
   deep burnt umber, Underground Duchy pink a deep rose, Eyrie blue a pale
   cornflower. Base colors are never touched; only the text drawn on them.
   ─────────────────────────────────────────────────────────────────────────── */

/** Contrast we aim for between a label and the seat color it sits on. */
export const FG_CONTRAST_TARGET = 3.5;

/** @param {string} hex @returns {[number, number, number]} 0..1 sRGB */
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
}

/** @param {number} r @param {number} g @param {number} b @returns {string} */
function rgbToHex(r, g, b) {
  const c = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

/** WCAG relative luminance. @param {string} hex @returns {number} */
function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two hexes. @returns {number} 1..21 */
export function contrastRatio(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** @param {string} hex @returns {{h:number, s:number, l:number}} h 0..360, s/l 0..1 */
function hexToHsl(hex) {
  const [r, g, b] = hexToRgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r) h = 60 * (((g - b) / d) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  return { h: (h + 360) % 360, s, l };
}

/** @param {number} h @param {number} s @param {number} l @returns {string} */
function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const seg = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6];
  return rgbToHex(seg[0] + m, seg[1] + m, seg[2] + m);
}

/**
 * A label color for text drawn on `hex`: the same hue, shifted toward whichever
 * end has more headroom, stopping at the first shade that clears
 * `FG_CONTRAST_TARGET`. Saturation is eased off as the shade approaches the end
 * of its range so a light tint reads as a tint rather than a neon.
 *
 * Deterministic and pure — the same input always yields the same shade.
 *
 * @param {string} hex Base `#RRGGBB` seat color.
 * @returns {string} An uppercase `#RRGGBB` shade of that color.
 */
export function readableOn(hex) {
  const { h, s } = hexToHsl(hex);
  // Whichever direction has more contrast headroom is the one with room to move.
  const darker = contrastRatio(hex, '#000000') >= contrastRatio(hex, '#FFFFFF');
  // Seeded from the generated candidates only, never from pure black/white, so a
  // color with no headroom still gets the most extreme shade OF ITSELF rather
  // than losing its hue entirely.
  let best = hex;
  let bestRatio = 0;
  // Walk from the base outward in 1% lightness steps and take the first shade
  // that clears the bar; keep the best seen as a fallback for the rare color
  // where nothing does.
  for (let step = 1; step <= 100; step += 1) {
    // Clamped short of 0 and 1: at true black or true white HSL drops the hue
    // entirely, and a label that has lost its faction's color defeats the point.
    const l = darker ? Math.max(0.06, 0.5 - step / 200) : Math.min(0.96, 0.5 + step / 200);
    // Ease saturation down at the extremes: full chroma at mid, softer at the ends.
    const sat = Math.min(1, s * (1 - Math.abs(l - 0.5) * 0.9));
    const candidate = hslToHex(h, sat, l);
    const ratio = contrastRatio(hex, candidate);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = candidate;
    }
    if (ratio >= FG_CONTRAST_TARGET) return candidate;
  }
  return best;
}

/**
 * @typedef {object} Faction
 * @property {number} id         1..14, stable identity used in saved games.
 * @property {string} name       Display name (id 5 is literally `Vagabond (2)`).
 * @property {string} box        Which physical box the faction ships in.
 * @property {string} colorName  Human-readable color name.
 * @property {string} colorHex   Uppercase `#RRGGBB` seat color.
 * @property {string} fgHex      `INK` or `PAPER`; the paired foreground token.
 * @property {string} glyph      Exactly two characters, the seat's shorthand.
 * @property {number} reach      Published Reach number for this faction.
 * @property {boolean} vagabond  True for the Vagabond entries, which share the
 *                               "only the first one is worth full Reach" rule.
 */

/**
 * The complete roster: fourteen entries, ids 1..14, in selection order. Frozen;
 * never mutate.
 *
 * Ids 1–14 and every color here are the user's own values; do not change them
 * without asking.
 *
 * @type {ReadonlyArray<Readonly<Faction>>}
 */
const RAW_FACTIONS = [
  Object.freeze({ id: 1, name: 'Marquise de Cat', box: 'Base', colorName: 'Orange', colorHex: '#F07418', glyph: 'MC', reach: 10, vagabond: false }),
  Object.freeze({ id: 2, name: 'Eyrie Dynasties', box: 'Base', colorName: 'Blue', colorHex: '#1B4DA8', glyph: 'ED', reach: 7, vagabond: false }),
  Object.freeze({ id: 3, name: 'Woodland Alliance', box: 'Base', colorName: 'Green', colorHex: '#33C63A', glyph: 'WA', reach: 3, vagabond: false }),
  Object.freeze({ id: 4, name: 'Vagabond', box: 'Base', colorName: 'Light gray', colorHex: '#9A9AA3', glyph: 'VB', reach: 5, vagabond: true }),
  Object.freeze({ id: 5, name: 'Vagabond (2)', box: 'Riverfolk', colorName: 'Dark gray', colorHex: '#5A5A63', glyph: 'V2', reach: 5, vagabond: true }),
  Object.freeze({ id: 6, name: 'Lizard Cult', box: 'Riverfolk', colorName: 'Yellow', colorHex: '#E3E82A', glyph: 'LC', reach: 2, vagabond: false }),
  Object.freeze({ id: 7, name: 'Riverfolk Company', box: 'Riverfolk', colorName: 'Teal', colorHex: '#0ECADE', glyph: 'RC', reach: 5, vagabond: false }),
  Object.freeze({ id: 8, name: 'Underground Duchy', box: 'Underworld', colorName: 'Pink', colorHex: '#F6B3B0', glyph: 'UD', reach: 8, vagabond: false }),
  Object.freeze({ id: 9, name: 'Corvid Conspiracy', box: 'Underworld', colorName: 'Black-purple', colorHex: '#7A3FB0', glyph: 'CC', reach: 3, vagabond: false }),
  Object.freeze({ id: 10, name: 'Lord of the Hundreds', box: 'Marauders', colorName: 'Dark red', colorHex: '#A8232B', glyph: 'LH', reach: 9, vagabond: false }),
  Object.freeze({ id: 11, name: 'Keepers in Iron', box: 'Marauders', colorName: 'Silver', colorHex: '#C6CBD2', glyph: 'KI', reach: 8, vagabond: false }),
  Object.freeze({ id: 12, name: 'Lilypad Diaspora', box: 'Homeland', colorName: 'Light green', colorHex: '#509050', glyph: 'LD', reach: 7, vagabond: false }),
  Object.freeze({ id: 13, name: 'Knaves of the Deepwood', box: 'Homeland', colorName: 'Charcoal Grey', colorHex: '#353343', glyph: 'KD', reach: 4, vagabond: false }),
  Object.freeze({ id: 14, name: 'Twilight Council', box: 'Homeland', colorName: 'Brown', colorHex: '#774A30', glyph: 'TC', reach: 4, vagabond: false })
];

/**
 * The complete roster. `fgHex` is DERIVED from each entry's `colorHex` by
 * {@link readableOn}, so a label is always a readable shade of its own faction
 * color and no hand-maintained pairing can drift out of contrast.
 *
 * @type {ReadonlyArray<Readonly<Faction>>}
 */
export const FACTIONS = Object.freeze(
  RAW_FACTIONS.map((f) => Object.freeze({ ...f, fgHex: readableOn(f.colorHex) }))
);

/**
 * Look up a faction by its numeric id.
 *
 * @param {number} id Faction id, expected in 1..14.
 * @returns {Readonly<Faction>|null} The faction, or `null` when `id` matches
 *   nothing (including for non-numeric input — this never throws).
 */
export function getFaction(id) {
  if (typeof id !== 'number' || !Number.isFinite(id)) return null;
  return FACTIONS.find((f) => f.id === id) ?? null;
}
