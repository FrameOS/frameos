// Cave flyer's colors and sprites, in three caves: amethyst, ember and frost.
// The trail behind the flyer is a range of 32 palette entries, one per
// column scrolled: its fade is the palette's, so no trail cell is redrawn.
import { sprite } from './gfx'

export const AIR = 0
export const HUD = 2
export const HUD_TEXT = 3
export const HUD_DIM = 4
export const WALL = 8 // walls are 8..15: what the flyer crashes into
export const WALL2 = 9
export const WALL3 = 10
export const EDGE = 11
export const EDGE2 = 12
export const PILLAR = 13
export const PILLAR_EDGE = 14
export const WALL_LAST = 15
export const BODY = 16
export const WING = 17
export const EYE = 18
export const GLOW = 19
export const GEM = 20
export const GEM_HI = 21
export const GEM_DARK = 22
export const SPARK = 24
export const TRAIL = 32 // .. 63
export const TRAIL_N = 32

// air, -, hud, hud text, hud dim, -, -, -, wall, wall2, wall3, edge, edge2, pillar, pillar edge, -,
// body, wing, eye, glow, gem, gem hi, gem dark, -, spark
const AMETHYST = [0x0c0718, 0, 0x150c26, 0xf0e6ff, 0x9a86c0, 0, 0, 0, 0x3a1f5c, 0x55307e, 0x24123c, 0xb07ee8,
  0xe0b8ff, 0x8a4ab8, 0xe8c8ff, 0, 0xfff0a0, 0x7fe8ff, 0x101020, 0xffd040, 0x4ef0b0, 0xe8fff4, 0x1a8a68, 0, 0xffffff]
const EMBER = [0x140806, 0, 0x1e0c08, 0xfff0e0, 0xc09080, 0, 0, 0, 0x4a1a12, 0x6a2618, 0x2a0e0a, 0xff7a2a,
  0xffd04a, 0x9a3a1a, 0xffb060, 0, 0xe8f4ff, 0x9ad8ff, 0x101020, 0x7ae8ff, 0x7aa8ff, 0xf0f6ff, 0x2a4ac8, 0, 0xffe0a0]
const FROST = [0x061420, 0, 0x0a1c2c, 0xeaf6ff, 0x86a8c4, 0, 0, 0, 0x2a5a7e, 0x3c7aa0, 0x183a56, 0xc8f0ff,
  0xffffff, 0x5a9ac0, 0xe8faff, 0, 0xffd27a, 0xff8a5a, 0x201010, 0xffb03a, 0xff6a9a, 0xfff0f6, 0xa02a5a, 0, 0xffffff]
export const CAVES = [AMETHYST, EMBER, FROST]
// The trail's colors, newest first, per cave.
const TRAILS = [[0xfff0a0, 0xffd040, 0xd08aff], [0xe8f4ff, 0x7ae8ff, 0xff7a2a], [0xffd27a, 0xffb03a, 0xc8f0ff]]
// In black and white: 1 white.
const INK = '0001100000011010110110101000'

export const THEMES = [
  { title: [0xfff0ff, 0xe8c0ff, 0xc890ff, 0xa060f0, 0x7a3ad0], accent: 0x7fe8ff, panel: 0x150c26, face: 0x2a1a44, lit: 0xd08aff },
  { title: [0xfff6c0, 0xffd860, 0xffa03a, 0xff6a2a, 0xd8302a], accent: 0xffb03a, panel: 0x1e0c08, face: 0x3a1a12, lit: 0xff9a4a },
  { title: [0xffffff, 0xd8f4ff, 0xa8e0ff, 0x70c0f0, 0x3a90d0], accent: 0xffd27a, panel: 0x0a1c2c, face: 0x1a3a56, lit: 0x8ad8ff },
]

/** The kit's theme for a cave. */
export function theme(cave: number) {
  const t = THEMES[cave]
  return {
    title: t.title, shadow: 0x05030a, panel: t.panel, edge: 0x6a6a90, border: 0x8a8ab0, face: t.face, lit: t.lit,
    icon: 0xf0f0ff, iconLit: 0x101018, text: 0xf4f0ff, dim: 0xa0a0c0, dialog: t.panel, dialogEdge: 0xa0a0d0,
    accent: t.accent, good: 0xffe14a,
  }
}

/** The game's part of the palette. */
export function gameColors(pal: Uint32Array, cave: number, hc: boolean) {
  const c = CAVES[cave]
  for (let i = 0; i < 32; i++) {
    const v = i < c.length ? c[i] : 0
    pal[i] = hc ? (i < INK.length && INK[i] === '1' ? 0xffffff : 0) : v
  }
}

/** The trail's fade for this moment: `head` is the entry drawn last. */
export function trailColors(pal: Uint32Array, head: number, cave: number, hc: boolean) {
  const t = TRAILS[cave]
  const air = hc ? 0 : CAVES[cave][AIR]
  for (let j = 0; j < TRAIL_N; j++) {
    const age = (head - j + TRAIL_N) % TRAIL_N
    let color = air
    if (hc) color = age < 10 && age % 3 !== 2 ? 0xffffff : 0
    else if (age < 4) color = t[0]
    else if (age < 9) color = t[1]
    else if (age < 16) color = mix(t[2], air, (age - 9) / 7)
    pal[TRAIL + j] = color
  }
}

function mix(a: number, b: number, t: number): number {
  const r = ((a >> 16) & 255) + ((((b >> 16) & 255) - ((a >> 16) & 255)) * t)
  const g = ((a >> 8) & 255) + ((((b >> 8) & 255) - ((a >> 8) & 255)) * t)
  const bl = (a & 255) + (((b & 255) - (a & 255)) * t)
  return ((r | 0) << 16) | ((g | 0) << 8) | (bl | 0)
}

// The Lumen, a little glowing flyer, wings up and wings down.
export const FLY_UP = sprite('..ww...|...ww..|gbbbbbe|.bbbbb.|.......', 'wgbe', [WING, GLOW, BODY, EYE])
export const FLY_DOWN = sprite('.......|.bbbbb.|gbbbbbe|...ww..|..ww...', 'wgbe', [WING, GLOW, BODY, EYE])
