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
export const FACTIONS = Object.freeze([
  Object.freeze({ id: 1, name: 'Marquise de Cat', box: 'Base', colorName: 'Orange', colorHex: '#F07418', fgHex: INK, glyph: 'MC', reach: 10, vagabond: false }),
  Object.freeze({ id: 2, name: 'Eyrie Dynasties', box: 'Base', colorName: 'Blue', colorHex: '#1B4DA8', fgHex: INK, glyph: 'ED', reach: 7, vagabond: false }),
  Object.freeze({ id: 3, name: 'Woodland Alliance', box: 'Base', colorName: 'Green', colorHex: '#33C63A', fgHex: INK, glyph: 'WA', reach: 3, vagabond: false }),
  Object.freeze({ id: 4, name: 'Vagabond', box: 'Base', colorName: 'Light gray', colorHex: '#9A9AA3', fgHex: PAPER, glyph: 'VB', reach: 5, vagabond: true }),
  Object.freeze({ id: 5, name: 'Vagabond (2)', box: 'Base', colorName: 'Dark gray', colorHex: '#5A5A63', fgHex: INK, glyph: 'V2', reach: 5, vagabond: true }),
  Object.freeze({ id: 6, name: 'Lizard Cult', box: 'Riverfolk', colorName: 'Yellow', colorHex: '#E3E82A', fgHex: INK, glyph: 'LC', reach: 2, vagabond: false }),
  Object.freeze({ id: 7, name: 'Riverfolk Company', box: 'Riverfolk', colorName: 'Teal', colorHex: '#0ECADE', fgHex: INK, glyph: 'RC', reach: 5, vagabond: false }),
  Object.freeze({ id: 8, name: 'Underground Duchy', box: 'Underworld', colorName: 'Pink', colorHex: '#F6B3B0', fgHex: PAPER, glyph: 'UD', reach: 8, vagabond: false }),
  Object.freeze({ id: 9, name: 'Corvid Conspiracy', box: 'Underworld', colorName: 'Black-purple', colorHex: '#7A3FB0', fgHex: PAPER, glyph: 'CC', reach: 3, vagabond: false }),
  Object.freeze({ id: 10, name: 'Lord of the Hundreds', box: 'Marauders', colorName: 'Dark red', colorHex: '#A8232B', fgHex: PAPER, glyph: 'LH', reach: 9, vagabond: false }),
  Object.freeze({ id: 11, name: 'Keepers in Iron', box: 'Marauders', colorName: 'Silver', colorHex: '#C6CBD2', fgHex: INK, glyph: 'KI', reach: 8, vagabond: false }),
  Object.freeze({ id: 12, name: 'Lilypad Diaspora', box: 'Homeland', colorName: 'Light green', colorHex: '#509050', fgHex: INK, glyph: 'LD', reach: 7, vagabond: false }),
  Object.freeze({ id: 13, name: 'Knaves of the Deepwood', box: 'Homeland', colorName: 'Charcoal Grey', colorHex: '#5A5A63', fgHex: PAPER, glyph: 'KD', reach: 4, vagabond: false }),
  Object.freeze({ id: 14, name: 'Twilight Council', box: 'Homeland', colorName: 'Brown', colorHex: '#774A30', fgHex: INK, glyph: 'TC', reach: 4, vagabond: false })
]);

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
