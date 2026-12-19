// Tin Can Rally's palette and sprites. The palette is laid out in slots: the
// track's own colors (0..31, set from its theme when a race starts), the
// things every track has (32..63), the eight drivers' (64..103, five each)
// and the menus' (104..127). Sprites are drawn as rows of letters and get a
// dark outline when they are made, so a kart reads on grass and road alike.
import { DRIVERS } from './data'
import type { Theme } from './data'
import { art, both, mirror, outline, stack } from './draw'
import type { Sprite } from './draw'

// The track, from its theme.
export const OFF_A = 0
export const OFF_B = 1
export const ROAD_A = 2
export const ROAD_B = 3
export const CURB_A = 4
export const CURB_B = 5
export const PAD = 6
export const PAD_B = 7
export const LINE_W = 8
export const LINE_K = 9
export const OUT = 10
export const HAZE = 11
export const SKY = 12 // .. 19, the top of the sky down to the horizon
export const FAR = 20
export const NEAR = 21
export const SUN = 22
export const PROP_A = 23
export const PROP_B = 24
export const PROP_C = 25
export const PROP_D = 26
export const TRUNK = 27
export const SHADOW = 28
export const STARS = 29
// Every track's.
export const INK = 32
export const WHITE = 33
export const TYRE = 34
export const METAL = 35
export const METAL_D = 36
export const CRATE = 37
export const CRATE_D = 38
export const BOLT = 39
export const NUT = 40
export const NUT_D = 41
export const JELLY = 42
export const JELLY_L = 43
export const GLASS = 44
export const LABEL = 45
export const CAN = 46
export const CAN_D = 47
export const BUBBLE = 48
export const SPARK_B = 49
export const SPARK_O = 50
export const SPARK_W = 51
export const DUST = 52
export const FLAME = 53
export const GOLD = 54
export const GOLD_D = 55
export const SILVER = 56
export const SILVER_D = 57
export const BRONZE = 58
export const BRONZE_D = 59
export const STAR = 60
export const STAR_OFF = 61
export const RED = 62
export const GREEN = 63
export const DRIVER = 64 // five a driver: kart, kart shade, head, head shade, accent
// The menus'.
export const TITLE = 104 // .. 108
export const TITLE_SH = 109
export const BG_A = 110
export const BG_B = 111
export const PANEL = 112
export const RIM = 113
export const FACE = 114
export const FACE_LIT = 115
export const TEXT = 116
export const DIM = 117
export const ACCENT = 118
export const BLINK = 119
export const HUD = 120
export const HUD_TEXT = 121
export const GOOD = 122
export const BAD = 123
export const SEL = 124
export const STAND = 125
export const STAND_D = 126
export const BAR_OFF = 127
// The place in a race below first, white to grey down its rows.
export const PLACE = 128 // .. 132

const FIXED = [
  0x1a1622, 0xf8f8f8, 0x24222a, 0xb0b4c0, 0x70748a, 0xc07a3a, 0x7a4a22, 0xffd23a, 0xf0c040, 0xa87a18,
  0x6ad050, 0xb8f0a0, 0x58c0a0, 0xe83a3a, 0xc8ccd8, 0x7a8094, 0xc8f4ff, 0x5ab8ff, 0xffa030, 0xfff8e0,
  0xc8b8a0, 0xff7a20, 0xffd23a, 0xb08a1a, 0xe0e4ec, 0x9aa0b0, 0xe0905a, 0x9a5a2a, 0xffe04a, 0x4a4a5a,
  0xe83a3a, 0x48c858,
]
const MENU = [
  0xfff6a0, 0xffd84a, 0xffa83a, 0xff6a3a, 0xe03a4a, 0x2a1030, 0x1e2a4a, 0x22305a, 0x141a30, 0x7080b0,
  0x2a3660, 0xffb43a, 0xf4f4f8, 0x9aa4c4, 0xffb43a, 0xf4f4f8, 0x10121c, 0xf4f8ff, 0x58d068, 0xff5a5a,
  0xffd23a, 0x8a90a8, 0x5a6078, 0x343c58,
]

const PLACE_RAMP = [0xffffff, 0xeef0f6, 0xd4d8e6, 0xb4bad0, 0x9098b4]

function lum(c: number): number {
  return ((c >> 16) & 255) * 0.3 + ((c >> 8) & 255) * 0.59 + (c & 255) * 0.11
}

function mix(a: number, b: number, t: number): number {
  const r = ((a >> 16) & 255) + ((((b >> 16) & 255) - ((a >> 16) & 255)) * t)
  const g = ((a >> 8) & 255) + ((((b >> 8) & 255) - ((a >> 8) & 255)) * t)
  const l = (a & 255) + (((b & 255) - (a & 255)) * t)
  return ((r | 0) << 16) | ((g | 0) << 8) | (l | 0)
}

/** Black and white on a panel with no color: by lightness, with the
 *  floor's and the menus' slots set so that what must differ does. */
function ink(pal: Uint32Array, from: number, to: number, light: number[], dark: number[]) {
  for (let i = from; i < to; i++) pal[i] = lum(pal[i]) > 120 ? 0xffffff : 0
  for (const i of light) pal[i] = 0xffffff
  for (const i of dark) pal[i] = 0
}

/** Everything but the track's colors. */
export function baseColors(pal: Uint32Array, hc: boolean) {
  for (let i = 0; i < FIXED.length; i++) pal[INK + i] = FIXED[i]
  for (let d = 0; d < DRIVERS.length; d++) {
    for (let k = 0; k < 5; k++) pal[DRIVER + d * 5 + k] = DRIVERS[d].colors[k]
  }
  for (let i = 0; i < MENU.length; i++) pal[TITLE + i] = MENU[i]
  for (let i = 0; i < PLACE_RAMP.length; i++) pal[PLACE + i] = hc ? 0xffffff : PLACE_RAMP[i]
  if (hc) {
    ink(pal, INK, DRIVER + 40, [WHITE, BUBBLE, SPARK_W, STAR, GOLD, SILVER, BRONZE], [INK, TYRE])
    for (let d = 0; d < DRIVERS.length; d++) {
      // Every kart and head white, their shades and the accents black.
      pal[DRIVER + d * 5] = 0xffffff
      pal[DRIVER + d * 5 + 1] = 0
      pal[DRIVER + d * 5 + 2] = 0xffffff
      pal[DRIVER + d * 5 + 3] = 0
      pal[DRIVER + d * 5 + 4] = 0
    }
    ink(pal, TITLE, BAR_OFF + 1, [TITLE, TITLE + 1, TITLE + 2, TITLE + 3, TITLE + 4, TEXT, DIM, ACCENT, BLINK, HUD_TEXT, GOOD, SEL, RIM, STAND],
      [TITLE_SH, BG_A, BG_B, PANEL, FACE, HUD, BAD, BAR_OFF, STAND_D])
    pal[FACE_LIT] = 0xffffff
  }
}

/** The card e-paper shows: dark words on white, the title red where the panel has red. */
export function paperColors(pal: Uint32Array, color: boolean) {
  pal[PANEL] = 0xffffff
  pal[RIM] = 0
  pal[TEXT] = 0
  pal[DIM] = 0
  pal[TITLE_SH] = 0xffffff
  for (let i = 0; i < 5; i++) pal[TITLE + i] = color ? 0xd02020 : 0
}

/** The track's colors. */
export function trackColors(pal: Uint32Array, t: Theme, hc: boolean) {
  pal[OFF_A] = t.off[0]
  pal[OFF_B] = t.off[1]
  pal[ROAD_A] = t.road[0]
  pal[ROAD_B] = t.road[1]
  pal[CURB_A] = t.curb[0]
  pal[CURB_B] = t.curb[1]
  pal[PAD] = 0xff8a1a
  pal[PAD_B] = 0xffe060
  pal[LINE_W] = 0xf8f8f8
  pal[LINE_K] = 0x202028
  pal[OUT] = t.off[1]
  pal[HAZE] = t.haze
  for (let i = 0; i < 8; i++) pal[SKY + i] = mix(t.sky[0], t.sky[1], i / 7)
  pal[FAR] = t.far
  pal[NEAR] = t.near
  pal[SUN] = t.sun
  for (let i = 0; i < 5; i++) pal[PROP_A + i] = t.props[i]
  pal[SHADOW] = mix(t.road[1], 0, 0.45)
  pal[STARS] = t.night ? 0xf0f0ff : t.sky[0]
  if (hc) {
    ink(pal, 0, 32, [OFF_A, OFF_B, CURB_A, PAD_B, LINE_W, OUT, HAZE, SKY, SKY + 1, SKY + 2, SKY + 3, SKY + 4, SKY + 5, SKY + 6, SKY + 7, SUN],
      [ROAD_A, ROAD_B, CURB_B, PAD, LINE_K, FAR, NEAR, SHADOW, PROP_B, PROP_D, TRUNK])
    pal[STARS] = 0xffffff
  }
}

// --- the karts ------------------------------------------------------------

const BODY_BACK = both(['....bbbb', '...bbbbb', '..bbbbbb', 'wwwbbbcc', 'wwwbBBcc', 'wwwBBBBB', 'wwwgGGgg', 'www.....'])
const BODY_FRONT = both(['........', '....bbbb', '..bbbbbb', 'wwbbbbbb', 'wwBBBBBB', 'wwgggggg', 'ww......'])
const BODY_SIDE = ['.........bbbb...', '..bbbbbbbbbbbb..', 'gbbbbbbbbbbbbbbb', 'gBBBBBBBBBBBBBBb', '.www.......wwww.',
  'wwwww.....wwwwww', '.www.......wwww.']

// Each driver's head from behind and from the front, eight cells by six:
// h head, H its shade, c the accent, k black, e white, g metal.
const HEADS = [
  // FIZZ, a soda can robot
  ['...cc...', '...gg...', '.hhhhhh.', '.HHHHHH.', '.hhhhhh.', '.hhhhhh.'],
  ['...cc...', '...gg...', '.hhhhhh.', '.hekhek.', '.HHHHHH.', '.hcccch.'],
  // BEA, a bumblebee
  ['.k....k.', '..k..k..', '.hhhhhh.', '.kkkkkk.', '.hhhhhh.', '..kkkk..'],
  ['.k....k.', '..k..k..', '.hhhhhh.', '.hkhhkh.', '.kkkkkk.', '..hhhh..'],
  // MOSS, a tortoise: his domed back from behind, his face in front of it
  ['..hhhh..', '.hHhhHh.', 'hHhhhhHh', 'hhHHHHhh', 'hHhhhhHh', 'cccccccc'],
  ['..hhhh..', '.hhcchh.', 'hhcccchh', 'hckcckch', 'hhcccchh', '.hhcchh.'],
  // GUS, a raccoon
  ['.hh..hh.', '.hk..kh.', '.hhhhhh.', 'hhhhhhhh', 'hHHHHHHh', '.hhhhhh.'],
  ['.hh..hh.', '.hk..kh.', '.hhhhhh.', 'hkkhhkkh', 'hkehhekh', '..hkkh..'],
  // RUBY, a fox
  ['h......h', 'hh....hh', 'hhhhhhhh', 'hhhhhhhh', '.hhhhhh.', '..cccc..'],
  ['h......h', 'hh....hh', 'hhhhhhhh', 'hkhhhhkh', '.ecccce.', '..ckkc..'],
  // DOT, an axolotl with frills
  ['c......c', '.c.hh.c.', 'c.hhhh.c', '.chhhhc.', 'c.hhhh.c', '..hhhh..'],
  ['c......c', '.c.hh.c.', 'c.hhhh.c', '.ckhhkc.', 'c.hhhh.c', '..hkkh..'],
  // TUBBS, a walrus
  ['..hhhh..', '.hhhhhh.', 'hhhhhhhh', 'hhhhhhhh', 'hHhhhhHh', '.hhhhhh.'],
  ['..hhhh..', '.hhhhhh.', 'hkhhhhkh', 'hhHHHHhh', 'hHccccHh', '.hc..ch.'],
  // KIKI, a magpie
  ['...hh...', '..hhhh..', '.hhhhhh.', '.hhhhhh.', '.cchhcc.', '..cccc..'],
  ['...hh...', '..hhhh..', '.hkhhkh.', '.hhgghh.', '.cchhcc.', '..cccc..'],
]

export type Kart = { back: Sprite; front: Sprite; left: Sprite; right: Sprite }
export const KARTS: Kart[] = []

export function makeKarts() {
  if (KARTS.length) return
  for (let i = 0; i < DRIVERS.length; i++) {
    const at = DRIVER + i * 5
    const inks: Record<string, number> = {
      b: at, B: at + 1, h: at + 2, H: at + 3, c: at + 4, k: INK, e: WHITE, g: METAL, G: METAL_D, w: TYRE,
    }
    const head = art(HEADS[i * 2], inks)
    const face = art(HEADS[i * 2 + 1], inks)
    const back = outline(stack(art(BODY_BACK, inks), head, 4, 0, 5), INK)
    const front = outline(stack(art(BODY_FRONT, inks), face, 4, 0, 4), INK)
    const left = outline(stack(art(BODY_SIDE, inks), head, 6, 0, 4), INK)
    KARTS.push({ back, front, left, right: mirror(left) })
  }
}

// --- things on the track ----------------------------------------------------

const T: Record<string, number> = {
  k: INK, w: WHITE, t: TYRE, m: METAL, M: METAL_D, b: CRATE, B: CRATE_D, y: BOLT, n: NUT, N: NUT_D, j: JELLY,
  J: JELLY_L, s: GLASS, l: LABEL, c: CAN, C: CAN_D, u: BUBBLE, f: FLAME, o: SPARK_O,
  a: PROP_A, A: PROP_B, p: PROP_C, P: PROP_D, r: TRUNK,
}

/** A crate of parts: what a racer drives through for an item. */
export const CRATE_S = outline(art(['BBBBBBBB', 'BbbbyybB', 'BbbyybbB', 'ByyyyybB', 'BbbyybbB', 'BbyybbbB', 'BbybbbbB', 'BBBBBBBB'], T), INK)
/** A nut, for the challenges that ask for them. */
export const NUT_S = outline(art(['.nnnn.', 'nNnnNn', 'nn..nn', 'nn..nn', 'nNnnNn', '.nnnn.'], T), INK)
/** The jelly blob one drops behind. */
export const JELLY_S = outline(art(['...JJ...', '..jJjj..', '.jjjjjj.', 'jjjjjjjj', 'jjjjjjjj'], T), INK)
/** The hop can one throws ahead: a can on a spring. */
export const HOPCAN_S = outline(art(['.CCC.', 'cccCc', 'lllll', 'lwlll', 'cccCc', '.CCC.', '..m..', '.m.m.', '..m..'], T), INK)

// Item icons for the box in the corner, nine by nine.
const ICON_ROWS = [
  [],
  ['...ss....', '...ll....', '..ssss...', '..slls...', '..swls...', '..slls...', '..ssss...', '..ffff...', '...ff....'],
  ['ss..ss..s', 'll..ll..l', 'ss..ss..s', 'sl.ssl.ss', 'sl.ssl.ss', 'ss.sss.ss', 'ff.fff.ff', '.f..f...f', '.........'],
  ['.........', '...JJ....', '..jJjj...', '.jjjjjj..', 'jjjjjjjj.', 'jjjjjjjj.', '.........', '.........', '.........'],
  ['..CCC....', '.cccCc...', '.lllll...', '.lwlll...', '.cccCc...', '..CCC....', '...m.....', '..m.m....', '...m.....'],
  ['..uuuu...', '.u....u..', 'u..w...u.', 'u.w....u.', 'u......u.', 'u......u.', '.u....u..', '..uuuu...', '.........'],
]
export const ICONS: Sprite[] = ICON_ROWS.map((rows) => (rows.length ? outline(art(rows, T), INK) : art(['.'], T)))

// The props by the road, each with its width in the world (a kart is 5).
export const PROP_PINE = 0
export const PROP_TREE = 1
export const PROP_BUSH = 2
export const PROP_MAPLE = 3
export const PROP_CACTUS = 4
export const PROP_ROCK = 5
export const PROP_FLOWERS = 6
export const PROP_TYRES = 7
export const PROP_LAMP = 8
export const PROP_PALM = 9
export const PROP_SNOWMAN = 10
export const PROP_CANS = 11
const PROP_ROWS: string[][] = [
  both(['...a', '..aA', '..aa', '.aaA', '..aa', '.aAa', 'aaaA', '.aaa', 'aAaa', 'aaaA', '...r', '...r']),
  both(['..aa', '.aAa', 'aaaa', 'aAaa', 'aaaA', '.aaa', '...r', '...r', '..rr']),
  both(['.aa', 'aAa', 'aaA']),
  both(['..pp', '.pPp', 'pppp', 'pPpp', 'pppP', '.ppp', '...r', '...r', '..rr']),
  ['..a..', '..aa.', 'a.aA.', 'aaaA.', '.aaa.', '..aAa', '..aaa', '..aA.', '..aa.', '..aa.'],
  both(['..pp', '.pPp', 'pppP', 'pPpp']),
  ['p.P.p.', '.a.a.p', 'Pa.a.a', 'a.p.a.', '.a.a.a'],
  both(['.ttt', 'tMMt', '.ttt', 'tMMt', '.ttt']),
  ['.pp.', 'pwwp', '.mm.', '..m.', '..m.', '..m.', '..m.', '..m.', '..m.', '..m.', '..M.', '.MMM'],
  ['aa..aa..', '.aaaa.aa', 'aa.raaa.', '...r..a.', '...r....', '...r....', '..r.....', '..r.....', '..r.....', '.rr.....'],
  both(['..w', '.ww', '..k', 'www', 'wwk', 'www']),
  ['.cc..', 'cllc.', 'cCCc.', '.ccc.', 'clllc', 'cwllc', 'cCCCc'],
]
export const PROP_WIDTH = [9, 10, 5, 10, 6, 6, 6, 4, 4, 9, 5, 5]
export const PROPS: Sprite[] = PROP_ROWS.map((rows) => outline(art(rows, T), INK))

// Trophies (gold, silver, bronze, none), medals and stars, for the menus.
const CUP_ROWS = ['g.ggg.g', 'gggGggg', 'g.ggG.g', '..gGg..', '...g...', '..gGg..', '.GGGGG.']
function cupIn(light: number, dark: number): Sprite {
  return outline(art(CUP_ROWS, { g: light, G: dark }), INK)
}
export const TROPHIES = [cupIn(GOLD, GOLD_D), cupIn(SILVER, SILVER_D), cupIn(BRONZE, BRONZE_D), cupIn(BAR_OFF, PANEL)]
const MEDAL_ROWS = ['r...r', '.r.r.', '..g..', '.ggg.', 'ggGgg', '.ggg.']
function medalIn(light: number, dark: number): Sprite {
  return outline(art(MEDAL_ROWS, { g: light, G: dark, r: RED }), INK)
}
export const MEDALS = [medalIn(GOLD, GOLD_D), medalIn(SILVER, SILVER_D), medalIn(BRONZE, BRONZE_D), medalIn(BAR_OFF, PANEL)]
const STAR_ROWS = ['..s..', '.sss.', 'sssss', '.sss.', '.s.s.']
export const STAR_ON = art(STAR_ROWS, { s: STAR })
export const STAR_NO = art(STAR_ROWS, { s: STAR_OFF })
// The three cups' own marks: an acorn, a kettle and a comet.
const CUP_MARKS = [
  ['..r..', '.ppp.', 'PPPPP', '.aaa.', '.aaa.', '..a..'],
  ['.m...', '..mm.', '.mmmm', 'mmMmm', 'mmmmM', '.mmm.'],
  ['....y', 'y..yy', '.yyyy', '..yyy', '.yy..', 'y....'],
]
export const MARKS: Sprite[] = CUP_MARKS.map((rows) =>
  outline(art(rows, { r: BRONZE_D, p: BRONZE, P: BRONZE_D, a: GOLD_D, m: SILVER, M: SILVER_D, y: GOLD }), INK))
