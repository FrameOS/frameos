// Road racer's colors and sprites. Each palette index is one thing's color in
// three palettes (day, dusk and night); a lap changes the time of day by
// blending one palette into the next, which costs no cell. Sprites are
// compact strings, left half and middle column only where they are
// symmetric: the right half is the left one turned over.
import { sprite } from './gfx'

export const SKY = 0 // .. 7, the top of the sky down to the horizon
export const SUN = 8
export const CLOUD = 9
export const MOUNT = 10
export const HILL = 11
export const GROUND = 12
export const GRASS_L = 13
export const GRASS_D = 14
export const RUMBLE_L = 15
export const RUMBLE_D = 16
export const ROAD_L = 17
export const ROAD_D = 18
export const LANE = 19
export const PINE = 20
export const PINE_D = 21
export const TRUNK = 22
export const LEAF = 23
export const LEAF_D = 24
export const ROCK = 25
export const ROCK_D = 26
export const SIGN = 27
export const SIGN_INK = 28
export const POST = 29
export const CAR_A = 30 // body, shade: three traffic colors
export const CAR_A_D = 31
export const CAR_B = 32
export const CAR_B_D = 33
export const CAR_C = 34
export const CAR_C_D = 35
export const WINDOW = 36
export const TIRE = 37
export const TAIL = 38
export const PLAYER = 39
export const PLAYER_D = 40
export const STRIPE = 41
export const BANNER = 42
export const BANNER_2 = 43
export const HUD = 44
export const HUD_TEXT = 45
export const HUD_DIM = 46
export const TIME = 47
export const WARN = 48
export const DUST = 49
export const COUNT = 50

// Day, dusk and night, index by index.
const DAY = [
  0x2f6fd0, 0x3f80da, 0x5592e2, 0x6aa4e8, 0x80b6ee, 0x95c6f2, 0xaad4f5, 0xc0e2f8,
  0xfff5c0, 0xffffff, 0x8a9cc8, 0x4f8a5c, 0x5d9a48,
  0x63b043, 0x58a03a, 0xf2f2f2, 0xd03a3a, 0x75757e, 0x6c6c75, 0xf6f6f6,
  0x2f7a3a, 0x1f5a2a, 0x7a4a2a, 0x58a83a, 0x3a7a2a, 0x9a948a, 0x6a645c, 0xffd23a, 0x2a2a2a, 0x8a8a8a,
  0xd8323a, 0x8a1a22, 0x2f6fd8, 0x1a3a88, 0xf2c230, 0xa07a10, 0x1a2a3a, 0x18181c, 0xff4a3a,
  0xf4f4f8, 0xa0a4b4, 0xe8364a,
  0xf4f4f4, 0x202024, 0x0e1a2e, 0xf4f8ff, 0x8aa0c8, 0xffe14a, 0xff4a4a, 0xc8b89a,
]
const DUSK = [
  0x231a48, 0x3a2058, 0x5a2a66, 0x7e3468, 0xa84468, 0xd05a5e, 0xf07a52, 0xffa258,
  0xffd27a, 0xf8a08a, 0x5a3a6e, 0x3a2e50, 0x4a4a3a,
  0x5e7a34, 0x52702c, 0xf0e2d0, 0xc03a3a, 0x5c5862, 0x55515b, 0xffe2b0,
  0x2a5a34, 0x1c4226, 0x5a3a24, 0x4e7e32, 0x365a26, 0x7e7068, 0x56484a, 0xf2b23a, 0x2a2026, 0x6a6266,
  0xc82e38, 0x7a1a24, 0x3a5ac8, 0x1e2e70, 0xe8a830, 0x8a5a14, 0x2a1a30, 0x141016, 0xff5a3a,
  0xf0e8e8, 0x988ca0, 0xe8364a,
  0xf0e0d0, 0x2a2026, 0x1a1028, 0xfff0e0, 0xb090a8, 0xffd04a, 0xff5050, 0xa08470,
]
const NIGHT = [
  0x03040e, 0x050818, 0x080c22, 0x0b122c, 0x0e1736, 0x121d40, 0x16234a, 0x1c2c56,
  0xe8ecff, 0x1a2244, 0x222a4a, 0x10162a, 0x0e1a14,
  0x1c3a22, 0x17321c, 0xa0a0b0, 0x8a2a2a, 0x34343e, 0x2e2e38, 0xe0e0a8,
  0x123a20, 0x0a2614, 0x2a1c14, 0x1a4a22, 0x103418, 0x4a4a52, 0x30303a, 0xd0a83a, 0x141418, 0x4a4a52,
  0xa82a32, 0x5a141a, 0x2a4ab0, 0x141e5a, 0xc8962a, 0x6a4a10, 0x8ad0ff, 0x08080a, 0xff3a2a,
  0xd8dce8, 0x6a6e80, 0xd02e40,
  0xd8d8e0, 0x18181e, 0x060a18, 0xe8ecff, 0x6a78a8, 0xffe14a, 0xff4a4a, 0x5a5468,
]
export const PALETTES = [DAY, DUSK, NIGHT]
// In black and white: 1 white, 0 black.
const INK = '00000000100011110001010010101010101001010010011111'

/** The game's colors at `phase` (0 day, 1 dusk, 2 night, fractions between). */
export function gameColors(pal: Uint32Array, phase: number, hc: boolean) {
  if (hc) {
    for (let i = 0; i < COUNT; i++) pal[i] = INK[i] === '1' ? 0xffffff : 0
    return
  }
  const a = (phase | 0) % 3
  const b = (a + 1) % 3
  const t = phase - (phase | 0)
  const A = PALETTES[a]
  const B = PALETTES[b]
  for (let i = 0; i < COUNT; i++) {
    const ca = A[i]
    if (t === 0) {
      pal[i] = ca
      continue
    }
    const cb = B[i]
    const r = ((ca >> 16) & 255) + ((((cb >> 16) & 255) - ((ca >> 16) & 255)) * t)
    const g = ((ca >> 8) & 255) + ((((cb >> 8) & 255) - ((ca >> 8) & 255)) * t)
    const bl = (ca & 255) + (((cb & 255) - (ca & 255)) * t)
    pal[i] = ((r | 0) << 16) | ((g | 0) << 8) | (bl | 0)
  }
}

export const THEME = {
  title: [0xfff6a0, 0xffd84a, 0xff9a3a, 0xff5a3a, 0xd8325a],
  shadow: 0x2a1238,
  panel: 0x15151d,
  edge: 0x3a3a4c,
  border: 0x6a6a80,
  face: 0x2a2a38,
  lit: 0xffb43a,
  icon: 0xe0e0ec,
  iconLit: 0x1a1018,
  text: 0xf4f4f8,
  dim: 0x9a9ab0,
  dialog: 0x1a1a26,
  dialogEdge: 0x8a8aa8,
  accent: 0xffb43a,
  good: 0xffe14a,
}

function sym(rows: string[]): string {
  return rows.map((r) => r + r.slice(0, -1).split('').reverse().join('')).join('|')
}

// Roadside things, each with how wide it is in the world (the road is 2000).
export const PINE_S = sprite(sym(['...g', '..gg', '..gG', '.ggg', '..gG', '.ggg', 'ggGg', '.ggg', 'gggg', 'gGgg', '...t', '...t']),
  'gGt', [PINE, PINE_D, TRUNK])
export const OAK_S = sprite(sym(['..lll', '.lLll', 'lllLl', 'lLlll', '.lllL', '..lll', '....t', '....t', '...tt']),
  'lLt', [LEAF, LEAF_D, TRUNK])
export const ROCK_S = sprite(sym(['..rr', '.rRr', 'rrrR', 'rRrr']), 'rR', [ROCK, ROCK_D])
export const BUSH_S = sprite(sym(['.ll', 'lLl', 'llL']), 'lL', [LEAF, LEAF_D])
export const SIGN_L = sprite('yyyyyyy|yykyyyy|ykkkkky|yykyyyy|yyyyyyy|...p...|...p...|...p...', 'ykp', [SIGN, SIGN_INK, POST])
export const SIGN_R = sprite('yyyyyyy|yyyykyy|ykkkkky|yyyykyy|yyyyyyy|...p...|...p...|...p...', 'ykp', [SIGN, SIGN_INK, POST])

/** A car seen from behind, in body color `b` and shade `d`. */
function car(b: number, d: number) {
  return sprite(sym(['..bbbb', '.bwwww', '.bwwww', 'bbbbbb', 'btbbbb', 'bddddd', 'kk....']), 'bwtdk',
    [b, WINDOW, TAIL, d, TIRE])
}
export const CARS = [car(CAR_A, CAR_A_D), car(CAR_B, CAR_B_D), car(CAR_C, CAR_C_D)]

// The player's roadster: straight, and leaning into a left or a right turn.
const ROADSTER = ['......bbbb', '.....bwwww', '....bwwwww', '..bbbbbbbb', '.bbbbbbbbs', 'bbtttbbbbs', 'bbbbbbdddd',
  'kkkk......', 'kkkk......']
export const PLAYER_S = sprite(sym(ROADSTER), 'bwtdks', [PLAYER, WINDOW, TAIL, PLAYER_D, TIRE, STRIPE])
function lean(dir: number) {
  const rows = sym(ROADSTER).split('|')
  for (let r = 0; r < 3; r++) rows[r] = dir < 0 ? rows[r].slice(1) + '.' : '.' + rows[r].slice(0, -1)
  return sprite(rows.join('|'), 'bwtdks', [PLAYER, WINDOW, TAIL, PLAYER_D, TIRE, STRIPE])
}
export const PLAYER_LEFT = lean(-1)
export const PLAYER_RIGHT = lean(1)

// Kinds of roadside things: their sprite and width in the world.
export const KIND_SPRITES = [PINE_S, OAK_S, ROCK_S, BUSH_S, SIGN_L, SIGN_R]
export const KIND_WIDTH = [700, 1000, 520, 600, 420, 420]
export const K_PINE = 0
export const K_OAK = 1
export const K_ROCK = 2
export const K_BUSH = 3
export const K_SIGN_L = 4
export const K_SIGN_R = 5
