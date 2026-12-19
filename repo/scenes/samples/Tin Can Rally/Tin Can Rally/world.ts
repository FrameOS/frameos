// The track and how it is seen. A track is a map of 512 x 512 cells of the
// palette (the floor: off-road, road, curbs, pads, the start line), drawn
// once when a race starts from a closed line through a few points, and a
// path of nodes two cells apart along the middle of the road that the karts
// follow and count laps by.
//
// The view is a flat floor seen from behind the kart: each screen row below
// the horizon is one line across the map at the distance that row looks at,
// stepped cell by cell in fixed point (16 bits under the point). Above it the
// sky, and hills that turn with the camera.
import { G, GW, dot, oval, rect, scaled, setClip } from './draw'
import type { Sprite } from './draw'
import type { Track } from './data'
import {
  CURB_A, CURB_B, CRATE_S, FAR, HAZE, INK, LINE_K, LINE_W, NEAR, NUT_S, OFF_A, OFF_B, OUT, PAD, PAD_B, PROPS,
  PROP_WIDTH, ROAD_A, ROAD_B, SHADOW, SKY, STARS, SUN, WHITE,
} from './art'

export const MS = 512
export const MAP = new Uint8Array(MS * MS)
const MAX_NODES = 1600
export const NX = new Float32Array(MAX_NODES)
export const NZ = new Float32Array(MAX_NODES)
export const NA = new Float32Array(MAX_NODES) // the heading along the path there
export let NP = 1
export let ROAD_W = 28
export let TRACK: Track | null = null

// Props, crates and nuts: where they are.
export const MAX_PROPS = 90
export const propX = new Float32Array(MAX_PROPS)
export const propZ = new Float32Array(MAX_PROPS)
export const propK = new Uint8Array(MAX_PROPS)
export let props = 0
export const MAX_CRATES = 20
export const crateX = new Float32Array(MAX_CRATES)
export const crateZ = new Float32Array(MAX_CRATES)
export const crateWait = new Float32Array(MAX_CRATES) // seconds until it is back
export let crates = 0
export const MAX_NUTS = 48
export const nutX = new Float32Array(MAX_NUTS)
export const nutZ = new Float32Array(MAX_NUTS)
export const nutOn = new Uint8Array(MAX_NUTS)
export let nuts = 0

let seed = 1
export function srand(s: number) {
  seed = (s | 0) || 0x5bd1e995
}
/** [0, 1), from an xorshift. */
export function rand(): number {
  seed ^= seed << 13
  seed ^= seed >>> 17
  seed ^= seed << 5
  return (seed >>> 0) / 4294967296
}

// --- building a track ------------------------------------------------------

function disc(cx: number, cz: number, r: number, v: number) {
  const z0 = Math.max(0, Math.ceil(cz - r))
  const z1 = Math.min(MS - 1, Math.floor(cz + r))
  for (let z = z0; z <= z1; z++) {
    const dz = z - cz
    const half = Math.sqrt(r * r - dz * dz)
    const x0 = Math.max(0, Math.round(cx - half))
    const x1 = Math.min(MS, Math.round(cx + half) + 1)
    if (x0 < x1) MAP.fill(v, z * MS + x0, z * MS + x1)
  }
}

function put(x: number, z: number, v: number) {
  x = Math.round(x)
  z = Math.round(z)
  if (x >= 0 && z >= 0 && x < MS && z < MS) MAP[z * MS + x] = v
}

/** A strip across the road at node `i`, from `a` to `b` cells right of the middle. */
function across(i: number, a: number, b: number, v: number) {
  const nx = -Math.sin(NA[i])
  const nz = Math.cos(NA[i])
  for (let t = a; t <= b; t += 0.5) {
    put(NX[i] + nx * t, NZ[i] + nz * t, v)
    put(NX[i] + nx * t + Math.cos(NA[i]) * 0.7, NZ[i] + nz * t + Math.sin(NA[i]) * 0.7, v)
  }
}

/** The path: a closed Catmull-Rom curve through the points, cut into nodes two cells apart. */
function buildPath(points: string) {
  const P = points.split(' ').map((p) => p.split(',').map((v) => +v * 8))
  const n = P.length
  const fx: number[] = []
  const fz: number[] = []
  for (let i = 0; i < n; i++) {
    const a = P[(i - 1 + n) % n]
    const b = P[i]
    const c = P[(i + 1) % n]
    const d = P[(i + 2) % n]
    for (let k = 0; k < 24; k++) {
      const t = k / 24
      const t2 = t * t
      const t3 = t2 * t
      for (let j = 0; j < 2; j++) {
        const v = 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t2 +
          (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t3)
        if (j === 0) fx.push(v)
        else fz.push(v)
      }
    }
  }
  NP = 0
  NX[0] = fx[0]
  NZ[0] = fz[0]
  NP = 1
  let carry = 0
  const m = fx.length
  for (let i = 1; i <= m && NP < MAX_NODES; i++) {
    const ax = fx[i - 1]
    const az = fz[i - 1]
    const bx = fx[i % m]
    const bz = fz[i % m]
    const seg = Math.hypot(bx - ax, bz - az)
    let at = 2 - carry
    while (at <= seg && NP < MAX_NODES) {
      NX[NP] = ax + ((bx - ax) * at) / seg
      NZ[NP] = az + ((bz - az) * at) / seg
      NP++
      at += 2
    }
    carry = seg - (at - 2)
  }
  // The last node is about the first one again: drop it if it is too close.
  if (Math.hypot(NX[NP - 1] - NX[0], NZ[NP - 1] - NZ[0]) < 1) NP--
  for (let i = 0; i < NP; i++) {
    const j = (i + 1) % NP
    const k = (i - 1 + NP) % NP
    NA[i] = Math.atan2(NZ[j] - NZ[k], NX[j] - NX[k])
  }
}

/** Builds the map and everything on it. `withNuts` scatters nuts. */
export function loadTrack(t: Track, withNuts: boolean) {
  TRACK = t
  ROAD_W = t.width
  buildPath(t.points)
  // Off-road in a checker of 16-cell squares.
  for (let z = 0; z < MS; z++) {
    for (let b = 0; b < MS / 16; b++) MAP.fill(((b + (z >> 4)) & 1) ? OFF_B : OFF_A, z * MS + b * 16, z * MS + b * 16 + 16)
  }
  const half = ROAD_W / 2
  // Curbs striped along the edge, then the road over them in bands.
  for (let i = 0; i < NP; i++) disc(NX[i], NZ[i], half + 3, (i >> 2) & 1 ? CURB_B : CURB_A)
  for (let i = 0; i < NP; i++) disc(NX[i], NZ[i], half, ROAD_A)
  for (let i = 0; i < NP; i++) if ((i >> 3) & 1) across(i, -half, half, ROAD_B)
  // The start line: a checker two squares deep.
  for (let i = 0; i < 3; i++) {
    for (let t = -half; t < half; t += 3) {
      const v = ((Math.floor((t + half) / 3) + (i >> 1)) & 1) ? LINE_K : LINE_W
      across(i, t, Math.min(half, t + 2.5), v)
    }
  }
  // Boost pads: stripes of orange and yellow along the road.
  for (const pad of t.pads.split(';')) {
    const [share, side] = pad.split(',').map(Number)
    const at = Math.floor(share * NP)
    const mid = side * ROAD_W * 0.24
    for (let k = 0; k < 7; k++) across((at + k) % NP, mid - 4, mid + 4, (k >> 1) & 1 ? PAD_B : PAD)
  }
  // Crates in rows across the road.
  crates = 0
  for (const share of t.crates) {
    const at = Math.floor(share * NP) % NP
    const n = ROAD_W >= 30 ? 4 : 3
    for (let k = 0; k < n && crates < MAX_CRATES; k++) {
      const off = (k - (n - 1) / 2) * (ROAD_W / (n + 0.6))
      crateX[crates] = NX[at] - Math.sin(NA[at]) * off
      crateZ[crates] = NZ[at] + Math.cos(NA[at]) * off
      crateWait[crates] = 0
      crates++
    }
  }
  // Nuts in a line that weaves across the road.
  nuts = 0
  if (withNuts) {
    for (let k = 0; k < 40; k++) {
      const at = Math.floor(((k + 0.5) / 40) * NP)
      const off = Math.sin(k * 0.9) * ROAD_W * 0.3
      nutX[nuts] = NX[at] - Math.sin(NA[at]) * off
      nutZ[nuts] = NZ[at] + Math.cos(NA[at]) * off
      nutOn[nuts] = 1
      nuts++
    }
  }
  // Props by the road, the same every time this track is built.
  let h = 7
  for (let i = 0; i < t.name.length; i++) h = (h * 31 + t.name.charCodeAt(i)) | 0
  srand(h)
  props = 0
  for (let tries = 0; tries < 400 && props < MAX_PROPS; tries++) {
    const i = Math.floor(rand() * NP)
    const side = rand() < 0.5 ? -1 : 1
    const far = rand() < 0.3
    const d = half + 7 + rand() * (far ? 70 : 22)
    const x = NX[i] - Math.sin(NA[i]) * d * side
    const z = NZ[i] + Math.cos(NA[i]) * d * side
    if (x < 4 || z < 4 || x > MS - 4 || z > MS - 4) continue
    if (clearance(x, z) < half + 6) continue
    let near = false
    for (let p = 0; p < props && !near; p++) near = Math.abs(propX[p] - x) + Math.abs(propZ[p] - z) < 8
    if (near) continue
    propX[props] = x
    propZ[props] = z
    propK[props] = t.theme.kinds[Math.floor(rand() * t.theme.kinds.length)]
    props++
  }
}

/** How far (x, z) is from the middle of the road, roughly. */
function clearance(x: number, z: number): number {
  let best = 1e9
  for (let i = 0; i < NP; i += 2) {
    const d = (NX[i] - x) * (NX[i] - x) + (NZ[i] - z) * (NZ[i] - z)
    if (d < best) best = d
  }
  return Math.sqrt(best)
}

/** What the floor is at (x, z). */
export function surface(x: number, z: number): number {
  const tx = x | 0
  const tz = z | 0
  if ((tx | tz) & -MS) return OUT
  return MAP[tz * MS + tx]
}

export function isRoad(v: number): boolean {
  return v !== OFF_A && v !== OFF_B && v !== OUT
}

/** The node nearest (x, z), looking around `from`. */
export function nearestNode(x: number, z: number, from: number): number {
  let best = from
  let bestD = 1e12
  for (let k = -6; k <= 14; k++) {
    const i = (from + k + NP) % NP
    const d = (NX[i] - x) * (NX[i] - x) + (NZ[i] - z) * (NZ[i] - z)
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  return best
}

/** The nearest node of all (a kart put back on the track). */
export function nearestAll(x: number, z: number): number {
  let best = 0
  let bestD = 1e12
  for (let i = 0; i < NP; i++) {
    const d = (NX[i] - x) * (NX[i] - x) + (NZ[i] - z) * (NZ[i] - z)
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  return best
}

/** A good lap, in seconds: what the times to beat are made from. A kart
 *  steered well, drifting through the bends, covers a node in 0.03 s. */
export function parLap(): number {
  return NP * 0.03 + 0.3
}

// --- the view -----------------------------------------------------------------

export let VX = 0
export let VY = 0
export let VW = 1
export let VH = 1
export let HY = 1 // the horizon, rows down from the view's top
export let FOCAL = 1
export let CAM_H = 10
export const CAM_BACK = 15 // the camera behind the kart
const FAR_LIMIT = 420
let period = 1 // the hills' loop, in cells
let farH = new Uint8Array(1)
let nearH = new Uint8Array(1)
let skyline = 0
let night = false
let starRow = new Int16Array(1)
let starCol = new Int16Array(1)

export function setView(x: number, y: number, w: number, h: number) {
  VX = x
  VY = y
  VW = w
  VH = h
  HY = Math.round(h * 0.34)
  FOCAL = (w / 2) / Math.tan((37 * Math.PI) / 180)
  CAM_H = ((h * 0.94 - HY) * CAM_BACK) / FOCAL
  period = Math.max(w + 1, Math.round((w * 2 * Math.PI) / (2 * Math.atan(w / 2 / FOCAL))))
  makeHills()
}

/** The hills for the track's theme (and again when the view changes). */
export function makeHills() {
  if (!TRACK) return
  const t = TRACK.theme
  skyline = t.hills
  night = t.night
  farH = new Uint8Array(period)
  nearH = new Uint8Array(period)
  const tall = Math.max(3, HY * 0.55)
  const low = Math.max(2, HY * 0.22)
  srand(skyline * 977 + 13)
  let block = 0
  let blockH = 0
  for (let x = 0; x < period; x++) {
    const a = (x / period) * Math.PI * 2
    let f = 0
    let n = 0.5 + 0.3 * Math.sin(a * 6 + 1) + 0.2 * Math.sin(a * 13 + 2)
    if (skyline === 0) f = 0.45 + 0.25 * Math.sin(a * 3 + 0.5) + 0.15 * Math.sin(a * 7 + 1)
    else if (skyline === 1) {
      const p = Math.abs(Math.sin(a * 4 + 0.3))
      f = 0.25 + 0.7 * p * p + 0.1 * Math.sin(a * 17)
    } else if (skyline === 2) {
      f = 0.3 + 0.2 * Math.sin(a * 2) + 0.12 * Math.sin(a * 5 + 1)
      n = 0.35 + 0.25 * Math.sin(a * 9)
    } else {
      if (block <= 0) {
        block = 3 + Math.floor(rand() * 8)
        blockH = 0.3 + rand() * 0.7
      }
      block--
      f = blockH
      n = 0.25 + 0.2 * Math.sin(a * 11) + 0.15 * Math.sin(a * 23)
    }
    farH[x] = Math.max(0, Math.min(HY - 1, Math.round(f * tall)))
    nearH[x] = Math.max(0, Math.min(HY - 1, Math.round(n * low)))
  }
  starRow = new Int16Array(40)
  starCol = new Int16Array(40)
  for (let i = 0; i < 40; i++) {
    starRow[i] = Math.floor(rand() * Math.max(1, HY - tall))
    starCol[i] = Math.floor(rand() * period)
  }
}

let camX = 0
let camZ = 0
let fx = 1
let fz = 0
let rx = 0
let rz = 1
let camA = 0

/** Draws the sky and the floor as seen from (x, z) looking along `a`. */
export function drawWorld(x: number, z: number, a: number) {
  camX = x
  camZ = z
  camA = a
  fx = Math.cos(a)
  fz = Math.sin(a)
  rx = -fz
  rz = fx
  setClip(VX, VY, VW, VH)
  sky()
  floor()
}

function sky() {
  const top = VY
  for (let y = 0; y < HY; y++) G.fill(SKY + Math.min(7, ((y * 8) / HY) | 0), (top + y) * GW + VX, (top + y) * GW + VX + VW)
  // Where the hills' loop is at the left edge: turning right moves them left.
  let turn = camA / (Math.PI * 2)
  turn -= Math.floor(turn)
  const off = Math.floor(turn * period)
  if (night) {
    for (let i = 0; i < starRow.length; i++) {
      const c = (starCol[i] - off + period * 2) % period
      if (c < VW) G[(top + starRow[i]) * GW + VX + c] = STARS
    }
  }
  // The sun (or the moon) stands to the north west.
  const sunAt = (((-2.3 - camA) / (Math.PI * 2)) % 1 + 1) % 1
  const sx = ((0.5 - sunAt) * period + VW / 2 + period * 4) % period
  const sr = Math.max(2, HY * 0.12)
  if (sx < VW + sr) oval(VX + sx, top + HY * 0.3, sr, sr, SUN)
  // The hills, a column at a time from the horizon up.
  const base = (top + HY) * GW + VX
  for (let c = 0; c < VW; c++) {
    const at = (c + off) % period
    const f = farH[at]
    const n = nearH[(c + off * 2) % period]
    let o = base + c
    for (let k = 0; k < f; k++) {
      o -= GW
      G[o] = FAR
    }
    o = base + c
    for (let k = 0; k < n; k++) {
      o -= GW
      G[o] = NEAR
    }
  }
}

function floor() {
  const half = VW / 2
  for (let y = HY; y < VH; y++) {
    const row = (VY + y) * GW + VX
    const dy = y - HY + 0.5
    const dist = (CAM_H * FOCAL) / dy
    if (dist > FAR_LIMIT) {
      G.fill(HAZE, row, row + VW)
      continue
    }
    const step = dist / FOCAL
    const cx = camX + fx * dist
    const cz = camZ + fz * dist
    let px = ((cx - rx * step * half) * 65536) | 0
    let pz = ((cz - rz * step * half) * 65536) | 0
    const dx = (rx * step * 65536) | 0
    const dz = (rz * step * 65536) | 0
    const end = row + VW
    for (let o = row; o < end; o++) {
      const tx = px >> 16
      const tz = pz >> 16
      G[o] = (tx | tz) & -512 ? OUT : MAP[(tz << 9) | tx]
      px += dx
      pz += dz
    }
  }
}

// Where the last project() put a point: its column and ground row in the
// grid, and how many cells one unit of the world is there.
export let PJ_X = 0
export let PJ_Y = 0
export let PJ_S = 0

/** Projects (x, z) on the floor: answers its depth, under 1 when it is behind the camera. */
export function project(x: number, z: number): number {
  const dx = x - camX
  const dz = z - camZ
  const depth = dx * fx + dz * fz
  if (depth < 1) return 0
  const side = dx * rx + dz * rz
  PJ_S = FOCAL / depth
  PJ_X = VX + VW / 2 + side * PJ_S
  PJ_Y = VY + HY + CAM_H * PJ_S
  return depth
}

/** The bearing of (x, z) from the camera, against where it looks. */
export function bearing(x: number, z: number): number {
  return Math.atan2(z - camZ, x - camX)
}

/** Whether a point at `depth`, `width` across, could be in sight. */
export function inSight(depth: number, width: number): boolean {
  if (depth < 2 || depth > FAR_LIMIT) return false
  const s = FOCAL / depth
  return PJ_X + width * s > VX && PJ_X - width * s < VX + VW && PJ_Y > VY + HY
}

/** A sprite `w` units wide standing at (x, z) (projected last), `lift` units off the floor. */
export function stand(sp: Sprite, w: number, lift = 0, lean = 0, tint = 255, shadow = false) {
  const sw = w * PJ_S
  const sh = (sw * sp.h) / sp.w
  if (shadow) oval(PJ_X, PJ_Y - 0.3, sw * 0.46, Math.max(0.7, sw * 0.09), SHADOW)
  scaled(sp, PJ_X, PJ_Y - lift * PJ_S, sw, sh, lean * sw, tint)
}

// --- the things on the track, drawn far to near ----------------------------

const MAX_THINGS = 180
const thingD = new Float32Array(MAX_THINGS)
const thingK = new Int16Array(MAX_THINGS) // what: 0 a prop, 1 a crate, 2 a nut, 3+ the caller's
const thingI = new Int16Array(MAX_THINGS)
const order = new Int16Array(MAX_THINGS)
let things = 0

export function clearThings() {
  things = 0
}

/** Adds something at `depth` to draw, `kind` and `index` for the caller's drawing. */
export function addThing(depth: number, kind: number, index: number) {
  if (things >= MAX_THINGS) return
  thingD[things] = depth
  thingK[things] = kind
  thingI[things] = index
  things++
}

/** The props, crates and nuts in sight. `spin` turns the crates. */
export function addTrackThings() {
  for (let i = 0; i < props; i++) {
    const d = project(propX[i], propZ[i])
    if (d && inSight(d, PROP_WIDTH[propK[i]])) addThing(d, 0, i)
  }
  for (let i = 0; i < crates; i++) {
    if (crateWait[i] > 0) continue
    const d = project(crateX[i], crateZ[i])
    if (d && inSight(d, 3)) addThing(d, 1, i)
  }
  for (let i = 0; i < nuts; i++) {
    if (!nutOn[i]) continue
    const d = project(nutX[i], nutZ[i])
    if (d && inSight(d, 2)) addThing(d, 2, i)
  }
}

/** Draws every thing added, far first; `draw` draws the caller's own kinds. */
export function drawThings(t: number, draw: (kind: number, index: number) => void) {
  for (let i = 0; i < things; i++) {
    let j = i
    const d = thingD[i]
    while (j > 0 && thingD[order[j - 1]] < d) {
      order[j] = order[j - 1]
      j--
    }
    order[j] = i
  }
  setClip(VX, VY, VW, VH)
  for (let n = 0; n < things; n++) {
    const i = order[n]
    const k = thingK[i]
    const idx = thingI[i]
    if (k === 0) {
      project(propX[idx], propZ[idx])
      stand(PROPS[propK[idx]], PROP_WIDTH[propK[idx]])
    } else if (k === 1) {
      project(crateX[idx], crateZ[idx])
      const bob = Math.sin(t * 4 + idx) * 0.4 + 0.6
      oval(PJ_X, PJ_Y - 0.3, 1.3 * PJ_S, Math.max(0.6, 0.3 * PJ_S), SHADOW)
      stand(CRATE_S, 3.2, bob)
    } else if (k === 2) {
      project(nutX[idx], nutZ[idx])
      const w = 2 * Math.abs(Math.cos(t * 5 + idx))
      stand(NUT_S, Math.max(0.5, w), 0.8 + Math.sin(t * 3 + idx) * 0.3)
    } else draw(k, idx)
  }
}

// --- the map in the corner ------------------------------------------------------

let miniX = new Int16Array(1)
let miniZ = new Int16Array(1)
let miniN = 0
let miniScale = 1
let miniSize = 0

/** The track's outline at `size` cells, made once a race. */
export function makeMini(size: number) {
  miniSize = size
  miniScale = size / MS
  const seen = new Uint8Array(size * size)
  const xs: number[] = []
  const zs: number[] = []
  for (let i = 0; i < NP; i++) {
    const x = Math.floor(NX[i] * miniScale)
    const z = Math.floor(NZ[i] * miniScale)
    if (x < 0 || z < 0 || x >= size || z >= size || seen[z * size + x]) continue
    seen[z * size + x] = 1
    xs.push(x)
    zs.push(z)
  }
  miniX = new Int16Array(xs)
  miniZ = new Int16Array(zs)
  miniN = xs.length
}

/** Draws the outline at (x, y) and a dot for each of `n` karts (`dots` their colors, the player's last, larger). */
export function drawMini(x: number, y: number, kx: Float32Array, kz: Float32Array, dots: Uint8Array, n: number, me: number) {
  if (!miniSize) return
  for (let i = 0; i < miniN; i++) {
    const px = x + miniX[i]
    const py = y + miniZ[i]
    rect(px - 1, py - 1, 3, 3, INK)
  }
  for (let i = 0; i < miniN; i++) dot(x + miniX[i], y + miniZ[i], WHITE)
  for (let k = 0; k < n; k++) {
    if (k === me) continue
    rect(x + Math.floor(kx[k] * miniScale) - 1, y + Math.floor(kz[k] * miniScale) - 1, 2, 2, dots[k])
  }
  const mx = x + Math.floor(kx[me] * miniScale)
  const my = y + Math.floor(kz[me] * miniScale)
  rect(mx - 2, my - 2, 4, 4, INK)
  rect(mx - 1, my - 1, 2, 2, dots[me])
}
