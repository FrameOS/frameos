// The palette: indices 0-23 are the family's (the bars, the buttons, the
// HUD, the cards over the play area), the rest each game's own. A game gives
// every index a color and says which are dark in high contrast, where the
// same cells are drawn with two colors: black on white.
export const UI = {
  BG: 0, // the play area's background
  BAR: 1, // behind the controls
  SEP: 2, // the line between the controls and the play area
  HUD_BG: 3,
  HUD_INK: 4,
  HUD_DIM: 5,
  BTN_EDGE: 6,
  BTN: 7,
  BTN_ON: 8,
  BTN_INK: 9,
  BTN_INK_ON: 10,
  CARD: 11, // the title, pause and game-over cards
  CARD_EDGE: 12,
  CARD_INK: 13,
  CARD_TITLE: 14,
  CARD_DIM: 15,
  CARD_BLINK: 16, // "tap to start": blinks by its color
  CARD_SHADOW: 17,
  CARD_HI: 18, // a new high score: cycles
  CARD_KEY: 19, // a button on a card
  CARD_KEY_INK: 20,
}
export const GAME = 24 // the first index of the game's own

/** The family's colors, in the order of UI's indices, for a game with the accent `accent`. */
export function familyColors(bg: number, accent: number, title: number): number[] {
  return [
    bg, // BG
    0x10141f, // BAR
    0x2a3346, // SEP
    0x10141f, // HUD_BG
    0xe8ecf4, // HUD_INK
    0x8590a6, // HUD_DIM
    0x05070c, // BTN_EDGE
    0x2b3448, // BTN
    accent, // BTN_ON
    0xc9d2e3, // BTN_INK
    0x10141f, // BTN_INK_ON
    0x141a29, // CARD
    accent, // CARD_EDGE
    0xe8ecf4, // CARD_INK
    title, // CARD_TITLE
    0x8590a6, // CARD_DIM
    0xffffff, // CARD_BLINK
    0x05070c, // CARD_SHADOW
    0xffd34d, // CARD_HI
    accent, // CARD_KEY
    0x10141f, // CARD_KEY_INK
    0, 0, 0,
  ]
}

/** Which of the family's indices are black in high contrast (1) or white (0). */
export const FAMILY_DARK = [0, 0, 1, 0, 1, 1, 1, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 0, 1, 1, 0, 0, 0, 0]

/** Fills `palette` (256 entries) with the color table, or black and white where `high`. */
export function fillPalette(palette: Uint32Array, colors: number[], dark: number[], high: boolean) {
  for (let i = 0; i < 256; i++) {
    if (high) palette[i] = dark[i] ? 0x000000 : 0xffffff
    else palette[i] = i < colors.length ? colors[i] : 0
  }
}

/** A color between a and b, t from 0 to 256. */
export function mix(a: number, b: number, t: number): number {
  const r = ((a >> 16) & 255) + ((((b >> 16) & 255) - ((a >> 16) & 255)) * t >> 8)
  const g = ((a >> 8) & 255) + ((((b >> 8) & 255) - ((a >> 8) & 255)) * t >> 8)
  const bl = (a & 255) + (((b & 255) - (a & 255)) * t >> 8)
  return (r << 16) | (g << 8) | bl
}
