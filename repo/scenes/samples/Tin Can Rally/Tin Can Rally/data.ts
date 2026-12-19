// Tin Can Rally's cast, cups, tracks and challenges. The racers are critters
// from a junkyard town who build their karts out of whatever they find.

export type Driver = {
  name: string
  kart: string
  about: string
  speed: number // 1..5
  accel: number
  grip: number
  weight: number
  colors: number[] // kart, kart shade, head, head shade, accent (0xRRGGBB)
}

export const DRIVERS: Driver[] = [
  { name: 'FIZZ', kart: 'SODA JET', about: 'A SODA CAN ROBOT. NEVER RUSTS.', speed: 3, accel: 3, grip: 3, weight: 3,
    colors: [0x3fa7e8, 0x1f6aa8, 0xb8dff4, 0x7fb4d2, 0xff4848] },
  { name: 'BEA', kart: 'BUZZBOX', about: 'A BUMBLEBEE COURIER IN A HURRY.', speed: 2, accel: 5, grip: 4, weight: 1,
    colors: [0xf6c21c, 0xb88a0c, 0xffd83a, 0xc8a020, 0x26262e] },
  { name: 'MOSS', kart: 'BOULDER', about: 'A TORTOISE. SLOW TO START.', speed: 5, accel: 1, grip: 2, weight: 5,
    colors: [0x6c8a3a, 0x48602a, 0x4fa64a, 0x2f7034, 0xc8b878] },
  { name: 'GUS', kart: 'RUMMAGE', about: 'A RACCOON WHO KEEPS EVERY BOLT.', speed: 3, accel: 3, grip: 5, weight: 2,
    colors: [0x8a5ac8, 0x5a3a8a, 0xa6a6b4, 0x6e6e7e, 0x2a2a34] },
  { name: 'RUBY', kart: 'EMBER', about: 'A FOX WHO TAKES EVERY CORNER FLAT OUT.', speed: 4, accel: 3, grip: 2, weight: 3,
    colors: [0xe83a3a, 0xa01e28, 0xf08a32, 0xb85a1a, 0xfff2e0] },
  { name: 'DOT', kart: 'BUBBLER', about: 'AN AXOLOTL. SMILES AT EVERYONE.', speed: 3, accel: 4, grip: 3, weight: 2,
    colors: [0x2ec8b0, 0x1a8a7a, 0xf6a0c0, 0xd06a96, 0xa05ae0] },
  { name: 'TUBBS', kart: 'ICEBERG', about: 'A WALRUS. HARD TO PUSH AROUND.', speed: 4, accel: 2, grip: 2, weight: 5,
    colors: [0xe8e8f4, 0xa0a8c0, 0x9a6a48, 0x6e4a30, 0xfff8e8] },
  { name: 'KIKI', kart: 'SHINY', about: 'A MAGPIE WHO GRABS ANYTHING THAT GLINTS.', speed: 3, accel: 4, grip: 4, weight: 1,
    colors: [0x2a4ad8, 0x18288a, 0x30303c, 0x18181e, 0xf4f4f8] },
]

// A theme: the floor, the sky and what grows by the road, 0xRRGGBB.
export type Theme = {
  off: number[] // off-road, two shades
  road: number[] // two shades
  curb: number[]
  sky: number[] // top, horizon
  far: number
  near: number
  sun: number
  haze: number
  props: number[] // four colors the props are painted with, then a trunk
  kinds: number[] // which props grow here (art.ts PROP_*)
  hills: number // the skyline: 0 rolling hills, 1 peaks, 2 dunes, 3 towers
  night: boolean
}

function theme(text: string, kinds: number[], hills: number, night = false): Theme {
  const c = text.split(' ').map((h) => parseInt(h, 16))
  return {
    off: [c[0], c[1]], road: [c[2], c[3]], curb: [c[4], c[5]], sky: [c[6], c[7]], far: c[8], near: c[9], sun: c[10],
    haze: c[11], props: [c[12], c[13], c[14], c[15], c[16]], kinds, hills, night,
  }
}

export const THEMES = {
  meadow: theme('5fae3e 52a036 6e6e78 66666f e8e8ee d83838 3c86d8 a8d8f6 7c96c0 4c8a4a fff4b0 c8e4f4 2f8a3a 1f6a2c 6cba44 3f8a2a 7a4a2a', [0, 1, 2], 0),
  park: theme('6cc048 5eb23e 7a7480 716b77 f6d22a 2a2a30 4aa0e8 c0e8ff 8aa8d0 58a050 fffad0 d8f0ff 3a9a44 247030 f05a8a f6e04a 7a4a2a', [0, 1, 6], 0),
  autumn: theme('c0a040 b39236 6a645e 615b56 f2f2f2 3a6ad8 5a7ac8 f0c890 9a7a8a 8a6a3a fff0b8 f4dcb0 d8622a a83a1a f2a830 8a6a2a 5a3a22', [0, 1, 3], 0),
  desert: theme('e2b874 d8ac66 8a7a6a 80705f f6f0e0 e05a30 3a8ae0 f8d8a0 c88a6a b8704a fff8d8 f8e4c0 4f9a4a 2f7a34 b05a3a 8a4026 6a4a2a', [4, 5, 3], 2),
  salt: theme('eceef4 dfe2ea 4a6a9a 43608e f6c230 2a2a34 2a7ad8 c8e4ff a0b4d8 c0c8dc ffffff e4eef8 9aa4b8 6e7890 f6c230 d8323a 4a4a54', [5, 7, 8], 1),
  beach: theme('f0d890 e6cc80 8a8a92 80808a ffffff 2a8ae8 3aa8f0 c8f0ff 4ac0d8 88c070 fffad8 e0f6ff 3aa04a 268034 e8c070 8a6a40 7a5a34', [9, 5, 1], 2),
  snow: theme('eef4fa e2eaf4 7a92b0 7088a8 d83a4a f4f4f8 7aa8e0 dceaf8 aabcd8 e8eef6 fff8f0 e8f0fa 2a6a4a 1a4a34 f4f4f8 f08a2a 6a4a32', [0, 10, 5], 1),
  night: theme('3a3440 332e39 2a2a34 25252e 30e0d0 f040b0 080818 2a2050 1c1830 2a2438 f0f0c8 1a1828 4a4a58 30303a f6d040 d84838 2a2a30', [11, 7, 8], 3, true),
  aurora: theme('c8d4e8 bccade 4a5a7a 43536f 6af0b0 f4f4f8 06081c 1a3a5a 2a3a5a 3a4a6a e8f0ff 2a3a58 1a4a3a 103024 d8e8f8 f08a2a 4a3a2a', [0, 10, 5], 1, true),
}

export type Track = { name: string; theme: Theme; width: number; points: string; crates: number[]; pads: string }

// Each track: its name, theme, road width, then the line it follows, closed,
// as points on a 64 x 64 grid (the map is 512 cells a side), the places of
// the rows of crates (a share of the lap) and the boost pads (share,side;...).
function track(name: string, t: Theme, width: number, points: string, crates: number[], pads: string): Track {
  return { name, theme: t, width, points, crates, pads }
}

export type Cup = { name: string; icon: number; tracks: Track[] }

export const CUPS: Cup[] = [
  { name: 'ACORN CUP', icon: 0, tracks: [
    track('MEADOW LOOP', THEMES.meadow, 30, '12,10 52,10 57,20 52,32 40,34 36,44 50,48 52,56 12,56 8,44 8,22', [0.2, 0.55, 0.8], '0.08,0;0.62,-1'),
    track('BUMBLE PARK', THEMES.park, 28, '10,9 30,8 40,16 54,9 58,24 46,30 56,40 54,56 36,54 28,44 18,55 8,46 15,32 7,20', [0.18, 0.5, 0.78], '0.3,1;0.7,0'),
    track('MILL ROAD', THEMES.autumn, 28, '8,8 54,8 56,21 22,22 16,30 22,38 54,38 56,48 50,56 10,56 6,40 6,20', [0.15, 0.45, 0.75], '0.02,0;0.52,1'),
    track('MAPLE RIDGE', THEMES.autumn, 26, '32,6 50,10 58,26 48,34 56,46 44,58 30,50 20,58 8,48 15,36 6,24 16,10', [0.2, 0.48, 0.8], '0.12,-1;0.6,1;0.9,0'),
  ] },
  { name: 'KETTLE CUP', icon: 1, tracks: [
    track('DUNE DASH', THEMES.desert, 30, '10,32 14,12 30,6 44,14 54,8 60,22 50,32 58,46 46,58 30,52 18,58 8,48', [0.15, 0.45, 0.72], '0.3,0;0.82,0'),
    track('CACTUS CANYON', THEMES.desert, 26, '8,8 24,8 28,21 37,21 40,8 58,10 56,30 40,30 38,40 56,44 52,58 30,58 26,45 14,48 6,30', [0.17, 0.5, 0.82], '0.07,0;0.4,1;0.7,-1'),
    track('SALT FLATS', THEMES.salt, 34, '8,20 20,6 44,6 58,18 58,44 44,58 20,58 8,44', [0.25, 0.5, 0.75], '0.12,-1;0.38,1;0.62,-1;0.88,1'),
    track('TIDEPOOL BAY', THEMES.beach, 28, '10,10 26,6 34,16 48,8 58,18 50,30 58,42 50,56 36,50 24,58 8,52 14,40 6,28', [0.2, 0.52, 0.8], '0.05,0;0.66,0'),
  ] },
  { name: 'COMET CUP', icon: 2, tracks: [
    track('FROST LAKE', THEMES.snow, 28, '12,8 50,6 58,18 46,26 56,38 54,56 38,58 30,46 20,56 8,50 12,34 6,20', [0.18, 0.48, 0.78], '0.32,1;0.58,0'),
    track('MOONLIT YARD', THEMES.night, 26, '8,10 24,6 28,18 40,18 44,6 58,12 55,26 42,28 42,36 55,42 54,58 32,56 28,44 16,58 6,48 14,32 6,22', [0.14, 0.46, 0.76], '0.06,0;0.55,-1'),
    track('AURORA PASS', THEMES.aurora, 26, '30,6 46,6 58,16 54,28 44,30 40,40 54,44 56,56 40,58 28,50 14,58 6,46 16,36 8,24 14,10', [0.2, 0.5, 0.82], '0.1,0;0.68,1'),
    track('TIN CAN SPIRAL', THEMES.night, 26, '8,8 54,8 57,30 44,34 44,20 22,20 20,40 40,44 56,46 54,58 8,58 6,32', [0.16, 0.42, 0.7, 0.9], '0.04,0;0.3,0;0.62,0'),
  ] },
]

export const TRACKS: Track[] = []
for (const cup of CUPS) for (const t of cup.tracks) TRACKS.push(t)

/** Points for each place, first to eighth. */
export const POINTS = [10, 8, 6, 5, 4, 3, 2, 1]

export const CLASSES = ['ROOKIE', 'PRO', 'ACE']

// What the crates hold. A pick depends on the place: the leaders get things
// to defend with, the ones at the back things to catch up with.
export const ITEM_NAMES = ['', 'SODA ROCKET', 'SODA X3', 'JELLY BLOB', 'HOP CAN', 'SOAP BUBBLE']
export const SODA = 1
export const SODA3 = 2
export const JELLY = 3
export const HOPCAN = 4
export const BUBBLE = 5
// Weights of items 1..5 for the front (1st, 2nd), the middle and the back (6th..8th).
export const ITEM_ODDS = [
  [20, 0, 45, 5, 30],
  [30, 5, 20, 30, 15],
  [20, 35, 0, 35, 10],
]

// A duel's rival drives at `pace` of a kart's top speed, with no catching up.
export type Challenge = { name: string; kind: number; track: number; goal: number[]; rival: number; laps: number; pace?: number }
export const C_TIME = 0 // under the times (seconds) for one, two and three stars
export const C_NUTS = 1 // nuts picked up
export const C_DUEL = 2 // beat the rival: by 0 s, 2 s, 4 s
export const C_DRIFT = 3 // drift boosts

export const CHALLENGES: Challenge[] = [
  { name: 'FIRST SPIN', kind: C_TIME, track: 0, goal: [0, 0, 0], rival: -1, laps: 3 },
  { name: 'NUT HUNT', kind: C_NUTS, track: 1, goal: [15, 25, 34], rival: -1, laps: 2 },
  { name: 'SLOW AND STEADY', kind: C_DUEL, track: 2, goal: [0, 2, 4], rival: 2, laps: 3, pace: 0.91 },
  { name: 'LEAF SWEEPER', kind: C_DRIFT, track: 3, goal: [3, 6, 9], rival: -1, laps: 2 },
  { name: 'SAND NUTS', kind: C_NUTS, track: 4, goal: [15, 25, 34], rival: -1, laps: 2 },
  { name: 'FOX HUNT', kind: C_DUEL, track: 5, goal: [0, 2, 4], rival: 4, laps: 3, pace: 0.94 },
  { name: 'FLAT OUT', kind: C_TIME, track: 6, goal: [0, 0, 0], rival: -1, laps: 3 },
  { name: 'TIDE TURNER', kind: C_DRIFT, track: 7, goal: [3, 6, 9], rival: -1, laps: 2 },
  { name: 'ICE DANCE', kind: C_DRIFT, track: 8, goal: [3, 6, 9], rival: -1, laps: 2 },
  { name: 'NIGHT SHIFT', kind: C_NUTS, track: 9, goal: [15, 25, 34], rival: -1, laps: 2 },
  { name: 'SHINY THINGS', kind: C_DUEL, track: 10, goal: [0, 2, 4], rival: 7, laps: 3, pace: 0.96 },
  { name: 'THE LAST CAN', kind: C_TIME, track: 11, goal: [0, 0, 0], rival: -1, laps: 3 },
]

/** What a challenge asks, in a line. */
export function challengeGoal(c: Challenge): string {
  if (c.kind === C_NUTS) return 'PICK UP NUTS IN ' + c.laps + ' LAPS'
  if (c.kind === C_DUEL) return 'BEAT ' + DRIVERS[c.rival].name + ' ONE ON ONE'
  if (c.kind === C_DRIFT) return 'DRIFT BOOSTS IN ' + c.laps + ' LAPS'
  return 'BEAT THE CLOCK, ' + c.laps + ' LAPS'
}
