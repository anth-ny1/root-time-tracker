/**
 * @file Static seat-identity data for the Root Turn Timer.
 *
 * Data only: the eleven selectable Root faction identities, the eleven-color
 * palette derived from them, and three pure lookup helpers. This module imports
 * nothing, touches no DOM, and holds no state.
 *
 * Colors are the accessibility-corrected values from the specification (§3.2):
 * Riverfolk teal pushed toward cyan to separate it from Woodland green,
 * Underground Duchy navy lightened so it clears 3:1 as a swatch on a dark
 * background, and Corvid set to a violet-leaning purple so it is both visible
 * on dark and separable from Lord of the Hundreds. Every entry ships the paired
 * foreground token (`fgHex`) that must be used for text drawn on the color, so
 * no caller ever has to let a foreground be picked by CSS inheritance (R3.5).
 */

/** Ink foreground token: used where it out-contrasts white on the seat color. */
export const INK = '#101014';

/** White foreground token: used where it out-contrasts ink on the seat color. */
export const PAPER = '#FFFFFF';

/**
 * @typedef {object} Faction
 * @property {number} id         1..11, stable identity used in saved games.
 * @property {string} name       Display name (id 11 is literally `Vagabond (2)`).
 * @property {string} box        Which physical box the faction ships in.
 * @property {string} colorName  Human-readable color name.
 * @property {string} colorHex   Uppercase `#RRGGBB` seat color.
 * @property {string} fgHex      `INK` or `PAPER`; the paired foreground token.
 * @property {string} glyph      Exactly two characters, the seat's shorthand.
 */

/**
 * @typedef {object} PaletteEntry
 * @property {number} id         Matches the faction id the color comes from.
 * @property {string} colorName  Human-readable color name.
 * @property {string} colorHex   Uppercase `#RRGGBB`.
 * @property {string} fgHex      `INK` or `PAPER`.
 * @property {string} glyph      Fallback glyph for a name-mode seat that picks
 *                               this color and whose name yields no initials.
 */

/**
 * The complete roster: exactly eleven entries, ids 1..11, in selection order.
 * Frozen; never mutate.
 *
 * @type {ReadonlyArray<Readonly<Faction>>}
 */
export const FACTIONS = Object.freeze([
  Object.freeze({ id: 1, name: 'Marquise de Cat', box: 'Base', colorName: 'Orange', colorHex: '#E07B18', fgHex: INK, glyph: 'MC' }),
  Object.freeze({ id: 2, name: 'Eyrie Dynasties', box: 'Base', colorName: 'Blue', colorHex: '#3B7DD8', fgHex: INK, glyph: 'ED' }),
  Object.freeze({ id: 3, name: 'Woodland Alliance', box: 'Base', colorName: 'Green', colorHex: '#33C63A', fgHex: INK, glyph: 'WA' }),
  Object.freeze({ id: 4, name: 'Vagabond', box: 'Base', colorName: 'Light gray', colorHex: '#9A9AA3', fgHex: PAPER, glyph: 'VB' }),
  Object.freeze({ id: 5, name: 'Vagabond (2)', box: 'Base', colorName: 'Dark gray', colorHex: '#5A5A63', fgHex: INK, glyph: 'V2' }),
  Object.freeze({ id: 6, name: 'Lizard Cult', box: 'Riverfolk', colorName: 'Yellow', colorHex: '#E3C21A', fgHex: INK, glyph: 'LC' }),
  Object.freeze({ id: 7, name: 'Riverfolk Company', box: 'Riverfolk', colorName: 'Teal', colorHex: '#0E9AAE', fgHex: INK, glyph: 'RC' }),
  Object.freeze({ id: 8, name: 'Underground Duchy', box: 'Underworld', colorName: 'Navy', colorHex: '#2E2A8C', fgHex: PAPER, glyph: 'UD' }),
  Object.freeze({ id: 9, name: 'Corvid Conspiracy', box: 'Underworld', colorName: 'Black-purple', colorHex: '#7A3FB0', fgHex: PAPER, glyph: 'CC' }),
  Object.freeze({ id: 10, name: 'Lord of the Hundreds', box: 'Marauders', colorName: 'Dark red', colorHex: '#A8232B', fgHex: PAPER, glyph: 'LH' }),
  Object.freeze({ id: 11, name: 'Keepers in Iron', box: 'Marauders', colorName: 'Silver', colorHex: '#C6CBD2', fgHex: INK, glyph: 'KI' }),
  Object.freeze({ id: 12, name: 'Lilypad Diaspora', box: 'Homeland', colorName: 'Light green', colorHex: '#509050', fgHex: INK, glyph: 'LD' }),
  Object.freeze({ id: 13, name: 'Knaves of the Deepwood', box: 'Homeland', colorName: 'Charcoal Grey', colorHex: '#5A5A63', fgHex: PAPER, glyph: 'KD'}),
  Object.freeze({ id: 14, name: 'Twilight Council', box: 'Homeland', colorName: 'Brown', colorHex: '#774A30', fgHex: INK, glyph: 'TC' })
]);

/**
 * The eleven selectable colors, derived from {@link FACTIONS} — same order,
 * same hexes, same paired foreground tokens. A name-mode seat picks from here.
 * Frozen; never mutate.
 *
 * @type {ReadonlyArray<Readonly<PaletteEntry>>}
 */
export const PALETTE = Object.freeze(FACTIONS.map((f) => Object.freeze({
  id: f.id,
  colorName: f.colorName,
  colorHex: f.colorHex,
  fgHex: f.fgHex,
  glyph: f.glyph
})));

/**
 * Look up a faction by its numeric id.
 *
 * @param {number} id Faction id, expected in 1..11.
 * @returns {Readonly<Faction>|null} The faction, or `null` when `id` matches
 *   nothing (including for non-numeric input — this never throws).
 */
export function getFaction(id) {
  if (typeof id !== 'number' || !Number.isFinite(id)) return null;
  return FACTIONS.find((f) => f.id === id) ?? null;
}

/**
 * Look up a palette entry by color, case-insensitively.
 *
 * @param {string} hex A `#RRGGBB` color string in any letter case.
 * @returns {Readonly<PaletteEntry>|null} The matching palette entry, or `null`
 *   when the color is not one of the eleven (or the input is not a string).
 */
export function getPaletteEntry(hex) {
  if (typeof hex !== 'string') return null;
  const key = hex.trim().toUpperCase();
  return PALETTE.find((p) => p.colorHex === key) ?? null;
}

/** Matches one Unicode letter or digit. */
const ALNUM = /[\p{L}\p{N}]/u;

/**
 * Derive a two-character glyph from a free-text player name.
 *
 * Rules (deterministic): trim; split on whitespace; with two or more words take
 * the first alphanumeric character of each of the first two words; with one word
 * take its first two alphanumeric characters; uppercase the result; if fewer
 * than two characters survive, right-pad with `'·'`.
 *
 * @param {string} name The typed player name (any case, any script).
 * @returns {string} Exactly two characters. Never throws; non-string input
 *   yields `'··'`.
 */
export function initialsFor(name) {
  if (typeof name !== 'string') return '··';
  const words = name.trim().split(/\s+/u).filter((w) => w.length > 0);
  /** @type {string[]} */
  const chars = [];
  if (words.length >= 2) {
    for (const word of words.slice(0, 2)) {
      const found = [...word].find((c) => ALNUM.test(c));
      if (found !== undefined) chars.push(found);
    }
  } else if (words.length === 1) {
    for (const c of words[0]) {
      if (ALNUM.test(c)) chars.push(c);
      if (chars.length === 2) break;
    }
  }
  while (chars.length < 2) chars.push('·');
  return chars.slice(0, 2).join('').toUpperCase();
}
