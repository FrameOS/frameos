// Star shooter's colors and sprites. Each palette index is one thing's color,
// so a flash, a flicker or the stars' motion is a palette change and costs
// no cell. Sprites are compact strings, left half and middle column only:
// the right half is the left one turned over.
import { glyphBits, sprite } from './gfx'

export const SPACE = 0
export const HUD = 1
export const SHIP = 2
export const SHIP_SHADE = 3
export const COCKPIT = 4
export const FLAME = 5
export const FLAME2 = 6
export const SHOT = 7
export const SHOT_CORE = 8
export const BULLET = 9
export const BULLET_CORE = 10
export const MOTH = 11
export const MOTH_WING = 12
export const EYE = 13
export const DART = 14
export const DART_SHADE = 15
export const DART_TIP = 16
export const POD = 17
export const POD_SHADE = 18
export const POD_CORE = 19
export const SHELL = 20
export const SHELL_SHADE = 21
export const SHIELD = 22
export const HULL = 23
export const HULL_DARK = 24
export const GLOW = 25
export const GLOW2 = 26
export const FLASH = 27
export const SPARK = 28 // .. 31, hot to cold
export const CAPSULE = 32
export const P_SPREAD = 33
export const P_RAPID = 34
export const P_SHIELD = 35
export const P_BOMB = 36
export const MY_SHIELD = 37
export const HUD_TEXT = 38
export const HUD_DIM = 39
export const BAR = 40
export const BAR_BACK = 41

// The stars: three layers, each a range of indexes laid down every column
// that has stars, so one bright entry walking through the range is a star
// falling down that column (see stars() in game.ts).
export const FAR = 64
export const FAR_P = 40
export const MID = FAR + FAR_P
export const MID_P = 28
export const NEAR = MID + MID_P
export const NEAR_P = 20

const COLORS = [
  0x070b1e, 0x0f1530, 0xdce6f2, 0x6f82a8, 0x45d4ff, 0xffc23a, 0xff5a1f, 0xfff27a, 0xffffff, 0xff4d8d,
  0xffd6e6, 0x9b5cff, 0xd6a4ff, 0xffe14d, 0xff7a3d, 0xa8361a, 0xffd78a, 0x3ddc97, 0x1d7a55, 0xeaff7a,
  0x4aa3ff, 0x1f4f99, 0x9ff3ff, 0x707b99, 0x363e57, 0xff3d6e, 0xffb3c6, 0xffffff, 0xffffff, 0xffe066,
  0xff8a2a, 0x8a1f2a, 0xffffff, 0x53ff8a, 0xffd84a, 0x5fd4ff, 0xff6a6a, 0x7fe7ff, 0xe8eefc, 0x7d88b0,
  0xff3d6e, 0x3a1626,
]
// In black and white: 1 white, 0 black. Bodies white, shading and details
// black, so every shape keeps its outline.
const INK = '001001111101101011101011010111101111111110'

export const THEME = {
  title: [0xfff6a0, 0xffd84a, 0xffa53a, 0xff6a3d, 0xe8366a],
  shadow: 0x2a1450,
  panel: 0x10142c,
  edge: 0x2c3566,
  border: 0x5868a8,
  face: 0x232b56,
  lit: 0x45d4ff,
  icon: 0xc8d4ff,
  iconLit: 0x0a1030,
  text: 0xe8eefc,
  dim: 0x8a95c0,
  dialog: 0x141a3a,
  dialogEdge: 0x6b7cc4,
  accent: 0x45d4ff,
  good: 0xffd84a,
}

/** The game's part of the palette (0..223), in color or black and white. */
export function gameColors(pal: Uint32Array, hc: boolean) {
  for (let i = 0; i < COLORS.length; i++) pal[i] = hc ? (INK[i] === '1' ? 0xffffff : 0) : COLORS[i]
}

/** Mirrors a left half (with the middle column) into a whole sprite. */
function sym(rows: string[]): string {
  return rows.map((r) => r + r.slice(0, -1).split('').reverse().join('')).join('|')
}

// The Kestrel, the player's ship.
export const KESTREL = sprite(
  sym(['....b', '...bc', '...bc', '..sbb', '.sbbb', 'sbbsb', 'sbs.b', 's..sf', '....f']),
  'bscf', [SHIP, SHIP_SHADE, COCKPIT, FLAME])
// Moths swoop down in a line, wings beating.
export const MOTH_A = sprite(sym(['w....', 'ww.bb', 'wwbbe', '.wbbb', '..wbb', '..w.b', '.w...']), 'wbe', [MOTH_WING, MOTH, EYE])
export const MOTH_B = sprite(sym(['.....', '.w.bb', 'wwbbe', 'wwbbb', 'w.wbb', '..w.b', '.....']), 'wbe', [MOTH_WING, MOTH, EYE])
// Darts hover, then dive at you.
export const DART_S = sprite(sym(['s...', 'sb..', 'sbbt', '.bbt', '.sbt', '..bt', '..sb', '...b', '...t']), 'sbt',
  [DART_SHADE, DART, DART_TIP])
// Pods settle and spit three ways.
export const POD_S = sprite(sym(['..sss', '.sggg', 'sggcc', 'sgcgg', 'sgcgc', 'sggcc', '.sggg', '..s.s']), 'sgc',
  [POD_SHADE, POD, POD_CORE])
// Shellbacks carry a shield underneath.
export const SHELL_S = sprite(sym(['...bbb', '.bbsss', 'bbsbbb', 'bsbbeb', 'bsbbbb', '.bsbbb', '..bs.s', '..b...']), 'bse',
  [SHELL, SHELL_SHADE, EYE])
export const SHELL_GUARD = sprite(sym(['.zzzzzz', 'zz.....']), 'z', [SHIELD])
// The Gloom barge, every fifth wave.
export const BARGE = sprite(sym([
  '........hhhhh', '.....hhhddddd', '...hhddhhhhhh', '.hhdhhhhhgggg', 'hhdhhhhhgGGGG', 'hdhhdhhhgGGee',
  'hdhhdhhhgGGee', 'hhdhhhhhgGGGG', '.hhdhhhhhgggg', '..hhddhhhhhhh', '..hd.hhdddddd', '..hd..hh.d..d',
  '..g....g.g..g']), 'hdgGe', [HULL, HULL_DARK, GLOW, GLOW2, EYE])
// The player's shield: a ring around the ship.
export const RING = sprite(sym(['...rrrr', '.rr....', 'r......', 'r......', 'r......', 'r......', 'r......', '.r.....',
  '..rr...', '....rrr']), 'r', [MY_SHIELD])
// Shots and bullets.
export const SHOT_S = sprite('c|s|s', 'cs', [SHOT_CORE, SHOT])
export const BULLET_S = sprite('cb|bb', 'cb', [BULLET_CORE, BULLET])
// A small ship and a bomb for the score strip.
export const LIFE_S = sprite(sym(['..b', '.bb', 'bbb', 'b.b']), 'b', [SHIP])
export const BOMB_S = sprite('.bb.|bbbb|bbbb|.bb.', 'b', [P_BOMB])

/** A power-up capsule: a ring around the letter, in its color. */
function capsule(letter: string, color: number) {
  const rows: string[] = []
  const bits = glyphBits(letter)
  rows.push('.rrr.')
  for (let r = 0; r < 5; r++) {
    let line = 'r'
    for (let c = 0; c < 3; c++) line += bits & (1 << (14 - r * 3 - c)) ? 'l' : '.'
    rows.push(line + 'r')
  }
  rows.push('.rrr.')
  return sprite(rows.join('|'), 'rl', [CAPSULE, color])
}
export const CAPSULES = [capsule('S', P_SPREAD), capsule('R', P_RAPID), capsule('O', P_SHIELD), capsule('B', P_BOMB)]
