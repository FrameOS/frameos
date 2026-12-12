// Road racer's world and its drawing: a road of segments with curves and
// hills, projected the classic way (each segment's two ends through a
// camera above the car), drawn a screen row at a time into the cells. A row
// of road is a handful of runs (grass, rumble strip, asphalt, lane marks,
// rumble, grass), each one native Uint8Array.fill. Nearer segments are drawn
// first and each takes only the rows above the last, so a hill hides what is
// behind it; the sky and the mountains fill what is left, and the roadside
// things and the traffic are drawn far to near, cut off where a hill's crest
// hides them.
import { clip, fill, number, text, textCenter, textWidth, title } from './gfx'
import { A, B, LEFT, RIGHT } from './input'
import { UI_SHADOW, UI_TITLE, reseed, rfloat, rint } from './ui'
import {
  BANNER, BANNER_2, CARS, CLOUD, DUST, GRASS_D, GRASS_L, GROUND, HILL, HUD, HUD_DIM, HUD_TEXT, KIND_SPRITES, KIND_WIDTH,
  K_BUSH, K_OAK, K_PINE, K_ROCK, K_SIGN_L, K_SIGN_R, LANE, MOUNT, PLAYER_LEFT, PLAYER_RIGHT, PLAYER_S, POST, ROAD_D,
  ROAD_L, RUMBLE_D, RUMBLE_L, SKY, SUN, TIME, WARN,
} from './art'

// --- the world ------------------------------------------------------------------------

const SEG = 200 // a segment's length
const ROAD_W = 1000 // half the road's width
const CAM_H = 1000 // the camera, above the road
const DEPTH = 0.84 // 1 / tan(half the field of view)
const PLAYER_Z = CAM_H * DEPTH // from the camera to the car
const DRAW = 64 // segments drawn ahead
const N = 1440 // segments in a lap
const TRACK = N * SEG
const MAX_SPEED = SEG * 60 * 0.85 // a little under a segment a step
const DT = 1 / 60

const segCurve = new Float32Array(N)
const segY = new Float32Array(N + 1)
const sprA = new Int8Array(N).fill(-1)
const sprAX = new Float32Array(N)
const sprB = new Int8Array(N).fill(-1)
const sprBX = new Float32Array(N)
const segMark = new Uint8Array(N) // 1 the start line, 2 a checkpoint
let built = 0
let lastY = 0

function addSegment(curve: number, y: number) {
  if (built >= N) return
  segCurve[built] = curve
  segY[built] = lastY
  lastY = y
  built++
}

function easeIn(a: number, b: number, t: number) {
  return a + (b - a) * t * t
}
function easeInOut(a: number, b: number, t: number) {
  return a + (b - a) * (0.5 - Math.cos(t * Math.PI) / 2)
}

/** A stretch of road: `enter` segments easing into `curve`, `hold` of it,
 *  `leave` easing out, rising (or falling) `hill` x a segment's length. */
function addRoad(enter: number, hold: number, leave: number, curve: number, hill: number) {
  const startY = lastY
  const endY = startY + hill * SEG
  const total = enter + hold + leave
  for (let n = 0; n < enter; n++) addSegment(easeIn(0, curve, n / enter), easeInOut(startY, endY, n / total))
  for (let n = 0; n < hold; n++) addSegment(curve, easeInOut(startY, endY, (enter + n) / total))
  for (let n = 0; n < leave; n++) addSegment(easeInOut(curve, 0, n / leave), easeInOut(startY, endY, (enter + hold + n) / total))
}

// The course: enter, hold, leave, curve (+ right, - left), hill (+ up), five
// numbers a stretch.
const COURSE = '0,30,0,0,0 20,40,20,0,18 20,30,20,-3,0 20,40,20,0,-18 25,50,25,4,10 20,20,20,-2,-10 ' +
  '15,25,15,5,0 15,25,15,-5,0 30,40,30,0,28 20,40,20,3,-28 10,15,10,-4,0 10,15,10,4,0 10,15,10,-4,0 ' +
  '30,30,30,0,14 25,40,25,-3,-14 20,50,20,2,0 15,20,15,-6,6 20,40,20,0,-6 25,60,25,3,0 20,20,20,0,22 ' +
  '20,30,20,-4,-22 10,20,10,5,0 10,20,10,-5,0 30,40,30,0,0'

function buildTrack() {
  if (built) return
  for (const part of COURSE.split(' ')) {
    const v = part.split(',')
    addRoad(+v[0], +v[1], +v[2], +v[3], +v[4])
  }
  // Level again into the start line, then straight to the end of the lap.
  const left = N - built
  const y0 = lastY
  for (let n = 0; n < left; n++) addSegment(0, easeInOut(y0, 0, (n + 1) / left))
  segY[N] = segY[0]
  // The roadside: the same every game (a seeded generator), forests and
  // rocky stretches, a sign on the outside before each curve.
  reseed(20261118)
  for (let i = 8; i < N; i++) {
    const zone = ((i / 160) | 0) % 4 // 0 forest, 1 meadow, 2 rocks, 3 mixed
    if (i % 3 === 0 && rint(100) < (zone === 1 ? 45 : 80)) {
      const roll = rint(100)
      const k = zone === 0 ? (roll < 70 ? K_PINE : roll < 90 ? K_OAK : K_BUSH)
        : zone === 1 ? (roll < 50 ? K_BUSH : roll < 80 ? K_OAK : K_PINE)
        : zone === 2 ? (roll < 60 ? K_ROCK : roll < 80 ? K_BUSH : K_PINE)
        : (roll < 30 ? K_PINE : roll < 55 ? K_OAK : roll < 80 ? K_ROCK : K_BUSH)
      const side = rint(2) ? 1 : -1
      sprA[i] = k
      sprAX[i] = side * (1.35 + rfloat() * 1.6)
      if (rint(100) < 55) {
        sprB[i] = k === K_ROCK ? K_BUSH : k
        sprBX[i] = -side * (1.35 + rfloat() * 1.8)
      }
    }
    // A curve ahead: signs pointing its way.
    if (segCurve[i] === 0 && i + 40 < N && segCurve[i + 40] !== 0 && segCurve[i + 39] === 0) {
      for (let k = 0; k < 4; k++) {
        const at = i + k * 8
        sprA[at] = segCurve[i + 40] > 0 ? K_SIGN_R : K_SIGN_L
        sprAX[at] = segCurve[i + 40] > 0 ? -1.25 : 1.25
      }
    }
  }
  for (let i = 0; i < 4; i++) sprA[i] = sprB[i] = -1
  segMark[0] = 1
  segMark[(N / 3) | 0] = 2
  segMark[((2 * N) / 3) | 0] = 2
}

// --- the view and the background ----------------------------------------------------------

let cells: Uint8Array = new Uint8Array(1)
let cols = 1
let VX = 0 // the road's view, in cells
let VY = 0
let VW = 1
let VH = 1
let HY = 0 // the score strip above it
let carScale = 1
const P = 512 // the background's period, in cells
// The background's layers as runs of cells: for each height above the
// horizon (or each row, for the clouds) where its runs start in RUNS and how many.
let RUNS = new Int16Array(1)
let farAt = new Int32Array(1)
let farN = new Int16Array(1)
let nearAt = new Int32Array(1)
let nearN = new Int16Array(1)
let cloudAt = new Int32Array(1)
let cloudN = new Int16Array(1)
let horizon = 1
let sunX = 0
let sunY = 0
let sunR = 0

export const VIEW = new Int16Array(4)

/** The road's view inside the play area (x, y, w, h): a strip for the score on top. */
export function setView(c: Uint8Array, gridCols: number, x: number, y: number, w: number, h: number) {
  buildTrack()
  cells = c
  cols = gridCols
  HY = y
  VX = x
  VY = y + 7
  VW = w
  VH = h - 7
  VIEW[0] = VX
  VIEW[1] = VY
  VIEW[2] = VW
  VIEW[3] = VH
  carScale = Math.max(1, Math.round(VW / 100))
  horizon = VH >> 1
  sunR = Math.max(3, (VH * 0.07) | 0)
  sunX = (VW * 0.72) | 0
  sunY = (horizon * 0.42) | 0
  makeBackground()
}

function makeBackground() {
  // Two ridges as sums of waves around the loop: far mountains, near hills.
  const far = new Uint8Array(P)
  const near = new Uint8Array(P)
  const tall = Math.max(4, (horizon * 0.55) | 0)
  const low = Math.max(2, (horizon * 0.25) | 0)
  for (let x = 0; x < P; x++) {
    const a = (x / P) * Math.PI * 2
    const f = 0.55 + 0.25 * Math.sin(a * 3 + 1) + 0.15 * Math.sin(a * 7 + 2) + 0.08 * Math.sin(a * 17)
    const n = 0.5 + 0.25 * Math.sin(a * 5 + 4) + 0.15 * Math.sin(a * 11) + 0.1 * Math.sin(a * 23 + 1)
    far[x] = Math.max(0, (f * tall) | 0)
    near[x] = Math.max(0, (n * low) | 0)
  }
  const runs: number[] = []
  const layer = (heights: Uint8Array, levels: number, at: Int32Array, count: Int16Array) => {
    for (let d = 0; d < levels; d++) {
      at[d] = runs.length
      let n = 0
      let start = -1
      for (let x = 0; x <= P; x++) {
        const on = x < P && heights[x] > d
        if (on && start < 0) start = x
        if (!on && start >= 0) {
          runs.push(start, x)
          n++
          start = -1
        }
      }
      count[d] = n
    }
  }
  farAt = new Int32Array(horizon + 1)
  farN = new Int16Array(horizon + 1)
  nearAt = new Int32Array(horizon + 1)
  nearN = new Int16Array(horizon + 1)
  layer(far, horizon, farAt, farN)
  layer(near, horizon, nearAt, nearN)
  // Clouds: a few flat puffs high in the sky.
  cloudAt = new Int32Array(horizon + 1)
  cloudN = new Int16Array(horizon + 1)
  const puffs = [40, 4, 18, 150, 9, 26, 260, 3, 22, 360, 7, 30, 450, 12, 16]
  for (let r = 0; r < horizon; r++) {
    cloudAt[r] = runs.length
    let n = 0
    for (let k = 0; k < puffs.length; k += 3) {
      const cx = puffs[k]
      const cy = ((puffs[k + 1] * horizon) / 40) | 0
      const half = ((puffs[k + 2] * VH) / 120) | 0
      const dy = r - cy
      const tall2 = Math.max(1, (half / 5) | 0)
      if (dy < -tall2 || dy > tall2) continue
      const span = (half * Math.sqrt(1 - (dy * dy) / ((tall2 + 1) * (tall2 + 1)))) | 0
      runs.push(cx - span, cx + span)
      n++
    }
    cloudN[r] = n
  }
  RUNS = new Int16Array(runs)
}

// A row of the view: [x0, x1) in view cells, clipped, value v.
function row(y: number, x0: number, x1: number, v: number) {
  if (x0 < 0) x0 = 0
  if (x1 > VW) x1 = VW
  if (x0 >= x1) return
  const base = (VY + y) * cols + VX
  cells.fill(v, base + (x0 | 0), base + (x1 | 0))
}

// Runs of a layer at offset `off`, repeated round the loop.
function runs(y: number, at: number, count: number, off: number, v: number) {
  for (let k = 0; k < count; k++) {
    const a = RUNS[at + 2 * k] - off
    const b = RUNS[at + 2 * k + 1] - off
    for (let rep = -P; rep < VW + P; rep += P) {
      if (b + rep <= 0 || a + rep >= VW) continue
      row(y, a + rep, b + rep, v)
    }
  }
}

let farOff = 0
let nearOff = 0
let cloudOff = 0

function background(top: number) {
  const f = ((farOff % P) + P) % P | 0
  const n = ((nearOff % P) + P) % P | 0
  const c = ((cloudOff % P) + P) % P | 0
  for (let y = 0; y < top; y++) {
    if (y >= horizon) {
      row(y, 0, VW, GROUND)
      continue
    }
    row(y, 0, VW, SKY + ((y * 8) / horizon) | 0)
    const dy = y - sunY
    if (dy >= -sunR && dy <= sunR) {
      const span = SUN_SPAN[(((dy < 0 ? -dy : dy) * 16) / (sunR + 1)) | 0] * sunR
      row(y, sunX - span, sunX + span + 1, SUN)
    }
    if (cloudN[y]) runs(y, cloudAt[y], cloudN[y], c, CLOUD)
    const d = horizon - 1 - y
    if (farN[d]) runs(y, farAt[d], farN[d], f, MOUNT)
    if (nearN[d]) runs(y, nearAt[d], nearN[d], n, HILL)
  }
}

// How wide a circle is at 16ths of its radius from the middle.
const SUN_SPAN = new Float32Array(17)
for (let i = 0; i <= 16; i++) SUN_SPAN[i] = Math.sqrt(Math.max(0, 1 - (i / 16) * (i / 16)))

// --- the race ----------------------------------------------------------------------------

export const S = {
  score: 0,
  lap: 1,
  time: 0,
  speed: 0,
  over: false,
  difficulty: 1,
  traffic: 2,
}
let position = 0
let playerX = 0
let steer = 0 // -1, 0, 1: for the car's lean
let countdown = 0 // steps until the green light
let message = '' // a word in the middle of the view for a moment
let messageFor = 0
let shake = 0
let lastSeg = 0
let distance = 0 // segments driven
let ending = 0
let stepCount = 0
let lapChanged = false

const NC = 16 // traffic
let cars = 0
const carZ = new Float32Array(NC)
const carX = new Float32Array(NC)
const carV = new Float32Array(NC)
const carS = new Uint8Array(NC)
const carAhead = new Int8Array(NC)

const START_TIME = [42, 35, 28]
const BONUS = [19, 15, 12]
const TRAFFIC = [0, 5, 9, 14]

/** A race from the start line. */
export function newRace(difficulty: number, traffic: number) {
  S.score = 0
  S.lap = 1
  S.time = START_TIME[difficulty]
  S.speed = 0
  S.over = false
  S.difficulty = difficulty
  S.traffic = traffic
  position = 0
  playerX = 0
  countdown = 180
  message = ''
  messageFor = 0
  shake = 0
  lastSeg = 0
  distance = 0
  ending = 0
  placeTraffic()
}

/** The title's drive: on its own down the road, nobody racing. */
export function attract() {
  S.speed = MAX_SPEED * 0.62
  S.over = false
  countdown = 0
  playerX = 0
  S.traffic = 2
  placeTraffic()
}

function placeTraffic() {
  cars = TRAFFIC[S.traffic] + (S.lap > 1 ? Math.min(4, S.lap - 1) : 0)
  if (cars > NC) cars = NC
  for (let c = 0; c < cars; c++) {
    carZ[c] = ((position / SEG + 40 + c * (N / (cars + 1)) + rint(30)) % N) * SEG
    carX[c] = (rint(3) - 1) * 0.6
    carV[c] = MAX_SPEED * (0.35 + rfloat() * 0.3)
    carS[c] = rint(3)
    carAhead[c] = 1
  }
}

/** Runs one step: `held` buttons, `gas` true when the car accelerates by
 *  itself, `pointer` -1 / 0 / 1 a finger on the left or the right of the road. */
function tick(held: number, gas: boolean, pointer: number, demo: boolean) {
  stepCount++
  const seg = segOf(position + PLAYER_Z)
  const pct = S.speed / MAX_SPEED
  steer = 0
  if (demo) {
    // Follow the road: lean against the curve.
    playerX += (segCurve[seg] * 0.05 - playerX) * 0.05
  } else if (countdown > 0) {
    countdown--
    if (countdown === 0) {
      message = 'GO!'
      messageFor = 60
    }
  } else {
    const turn = DT * 2.2 * pct
    if (held & LEFT || pointer < 0) {
      playerX -= turn
      steer = -1
    }
    if (held & RIGHT || pointer > 0) {
      playerX += turn
      steer = 1
    }
    // A curve throws the car to the outside.
    playerX -= turn * pct * segCurve[seg] * 0.33
    const accelerate = !S.over && !ending && (held & A || gas) && !(held & B)
    if (held & B) S.speed -= MAX_SPEED * 0.9 * DT
    else if (accelerate) S.speed += (MAX_SPEED / 4.2) * DT * (1.1 - pct * 0.5)
    else S.speed -= (MAX_SPEED / 6) * DT
    // Off the road: grass is slow, and the roadside is hard.
    if ((playerX < -1 || playerX > 1) && S.speed > MAX_SPEED / 3.5) S.speed -= (MAX_SPEED / 1.4) * DT
    if (playerX < -1 || playerX > 1) hitRoadside(seg)
    hitTraffic()
  }
  if (playerX < -2.4) playerX = -2.4
  if (playerX > 2.4) playerX = 2.4
  if (S.speed < 0) S.speed = 0
  if (S.speed > MAX_SPEED) S.speed = MAX_SPEED
  const before = position
  position += S.speed * DT
  // The background turns with the road.
  const ahead = (position - before) / SEG
  farOff += segCurve[seg] * ahead * 1.2
  nearOff += segCurve[seg] * ahead * 2.6
  cloudOff += segCurve[seg] * ahead * 0.5
  if (position >= TRACK) {
    position -= TRACK
    if (!demo) {
      S.lap++
      message = 'LAP ' + S.lap
      messageFor = 120
      lapChanged = true
    }
  }
  moveTraffic()
  if (demo) return
  const now = segOf(position + PLAYER_Z)
  if (now !== lastSeg) {
    const moved = (now - lastSeg + N) % N
    distance += moved
    S.score += moved
    for (let k = 1; k <= moved; k++) {
      const s = (lastSeg + k) % N
      if (segMark[s] && countdown === 0) checkpoint()
    }
    lastSeg = now
  }
  if (countdown === 0 && !ending) {
    S.time -= DT
    if (S.time <= 0) {
      S.time = 0
      ending = 1
      message = 'TIME UP'
      messageFor = 9999
    }
  }
  if (ending && S.speed <= 0.5) {
    if (++ending > 90) S.over = true
  }
  if (messageFor) messageFor--
  if (shake) shake--
}

/** Whether a lap went by since the last call (the time of day moves on). */
export function takeLap(): boolean {
  const was = lapChanged
  lapChanged = false
  return was
}

function checkpoint() {
  const bonus = BONUS[S.difficulty] - (S.lap > 3 ? 2 : 0)
  S.time += bonus
  S.score += 500
  message = 'TIME +' + bonus
  messageFor = 110
}

function segOf(z: number): number {
  const s = (z / SEG) | 0
  return ((s % N) + N) % N
}

function hitRoadside(seg: number) {
  for (let k = 0; k < 2; k++) {
    const kind = k ? sprB[seg] : sprA[seg]
    if (kind < 0) continue
    const x = k ? sprBX[seg] : sprAX[seg]
    const half = KIND_WIDTH[kind] / ROAD_W / 2
    if (playerX + 0.35 > x - half && playerX - 0.35 < x + half) {
      // A tree or a rock: the car stops dead and bounces back to the road.
      S.speed = MAX_SPEED / 6
      playerX += x > playerX ? -0.15 : 0.15
      shake = 20
      return
    }
  }
}

function hitTraffic() {
  const z = position + PLAYER_Z
  for (let c = 0; c < cars; c++) {
    let dz = carZ[c] - z
    if (dz < -TRACK / 2) dz += TRACK
    if (dz > TRACK / 2) dz -= TRACK
    const ahead = dz > 0 ? 1 : -1
    if (carAhead[c] > 0 && ahead < 0 && S.speed > carV[c] && countdown === 0) {
      S.score += 50 // overtaken
    }
    carAhead[c] = ahead
    if (dz > 0 && dz < SEG * 1.2 && S.speed > carV[c] && playerX + 0.32 > carX[c] - 0.32 && playerX - 0.32 < carX[c] + 0.32) {
      // Into its back: down to its speed and a little behind it.
      S.speed = carV[c] * 0.7
      position = carZ[c] - PLAYER_Z - SEG * 1.3
      if (position < 0) position += TRACK
      shake = 14
    }
  }
}

function moveTraffic() {
  for (let c = 0; c < cars; c++) {
    carZ[c] += carV[c] * DT
    if (carZ[c] >= TRACK) carZ[c] -= TRACK
  }
}

// --- drawing -----------------------------------------------------------------------------

// Per segment drawn this frame (by its distance n ahead): where its near end
// is on screen, its scale, and the row nearer road was drawn down to.
const pX = new Float32Array(DRAW + 1)
const pY = new Float32Array(DRAW + 1)
const pW = new Float32Array(DRAW + 1)
const pS = new Float32Array(DRAW + 1)
const pClip = new Float32Array(DRAW + 1)
const pOn = new Uint8Array(DRAW + 1)
const carHead = new Int8Array(DRAW)
const carNext = new Int8Array(NC)

/** Runs the steps and draws the view. */
export function frame(steps: number, held: number, gas: boolean, pointer: number, demo: boolean) {
  for (let i = 0; i < steps; i++) tick(held, gas, pointer, demo)
  draw(demo)
}

function draw(demo: boolean) {
  clip(VX, VY, VW, VH)
  const halfW = VW / 2
  const halfH = VH / 2
  const base = segOf(position)
  const basePct = (position % SEG) / SEG
  const ps = segOf(position + PLAYER_Z)
  const pPct = ((position + PLAYER_Z) % SEG) / SEG
  const camY = segY[ps] + (segY[ps + 1] - segY[ps]) * pPct + CAM_H
  const camX = playerX * ROAD_W
  let maxY = VH
  let x = 0
  let dx = -(segCurve[base] * basePct)
  for (let n = 0; n < DRAW; n++) {
    const i = (base + n) % N
    const camZ = i < base ? position - TRACK : position
    const z1 = i * SEG - camZ
    const z2 = z1 + SEG
    pOn[n] = 0
    pClip[n] = maxY
    if (z1 <= DEPTH * 2) {
      x += dx
      dx += segCurve[i]
      continue
    }
    const s1 = DEPTH / z1
    const s2 = DEPTH / z2
    const x1 = halfW + s1 * (x - camX) * halfW
    const y1 = halfH - s1 * (segY[i] - camY) * halfH
    const w1 = s1 * ROAD_W * halfW
    const x2 = halfW + s2 * (x + dx - camX) * halfW
    const y2 = halfH - s2 * (segY[i + 1] - camY) * halfH
    const w2 = s2 * ROAD_W * halfW
    x += dx
    dx += segCurve[i]
    pX[n] = x1
    pY[n] = y1
    pW[n] = w1
    pS[n] = s1
    pOn[n] = 1
    if (y2 >= y1 || y2 >= maxY) continue
    segment(i, x1, y1, w1, x2, y2, w2, maxY)
    maxY = y2
  }
  background(maxY > 0 ? (maxY + 0.999) | 0 : 0)
  // The traffic, sorted into the segments it is in.
  carHead.fill(-1)
  for (let c = 0; c < cars; c++) {
    const n = (segOf(carZ[c]) - base + N) % N
    if (n >= DRAW) continue
    carNext[c] = carHead[n]
    carHead[n] = c
  }
  for (let n = DRAW - 1; n >= 0; n--) {
    if (!pOn[n]) continue
    const i = (base + n) % N
    const s = pS[n]
    const clipY = pClip[n]
    if (sprA[i] >= 0) thing(sprA[i], pX[n] + s * sprAX[i] * ROAD_W * halfW, pY[n], s * halfW, clipY)
    if (sprB[i] >= 0) thing(sprB[i], pX[n] + s * sprBX[i] * ROAD_W * halfW, pY[n], s * halfW, clipY)
    if (segMark[i]) arch(pX[n], pY[n], pW[n], clipY, segMark[i])
    for (let c = carHead[n]; c >= 0; c = carNext[c]) {
      const spr = CARS[carS[c]]
      const w = s * 620 * halfW
      scaled(spr, pX[n] + s * carX[c] * ROAD_W * halfW, pY[n], w, (w * spr.h) / spr.w, clipY)
    }
  }
  // The player's car.
  const car = steer < 0 ? PLAYER_LEFT : steer > 0 ? PLAYER_RIGHT : PLAYER_S
  const cw = car.w * carScale
  const ch = car.h * carScale
  const bump = (playerX < -1 || playerX > 1) && S.speed > 50 ? (stepCount >> 2) & 1 : 0
  const jolt = shake ? ((shake >> 1) & 1 ? 1 : -1) : 0
  scaled(car, halfW + jolt, VH - 1 - bump, cw, ch, VH)
  if (bump) {
    // Dust off the wheels on the grass.
    for (let k = 0; k < 4; k++) {
      const at = halfW - (cw >> 1) - 2 + rint(cw + 4)
      row(VH - 1 - rint(3), at, at + 1, DUST)
    }
  }
  if (!demo) overlay()
}

/** One segment of road between its near end (x1, y1, half width w1) and its
 *  far end, a row at a time, below `maxY` only. */
function segment(i: number, x1: number, y1: number, w1: number, x2: number, y2: number, w2: number, maxY: number) {
  const light = ((i / 3) | 0) & 1
  const grass = light ? GRASS_L : GRASS_D
  const rumble = light ? RUMBLE_L : RUMBLE_D
  const road = light ? ROAD_L : ROAD_D
  let top = (y2 + 0.5) | 0
  let bottom = (y1 + 0.5) | 0
  if (top < 0) top = 0
  if (bottom > maxY) bottom = (maxY + 0.5) | 0
  if (bottom > VH) bottom = VH
  const span = y1 - y2
  for (let y = top; y < bottom; y++) {
    const t = (y1 - y) / span
    const xc = x1 + (x2 - x1) * t
    const w = w1 + (w2 - w1) * t
    const r = w / 6
    const a = (xc - w) | 0
    const b = (xc + w) | 0
    const base = (VY + y) * cols + VX
    // Grass across the row, then the road over it.
    cells.fill(grass, base, base + VW)
    row(y, a - r, b + r, rumble)
    row(y, a, b, road)
    if (light && w > 10) {
      const lane = w > 40 ? 2 : 1
      const third = (2 * w) / 3
      row(y, a + third - (lane >> 1), a + third - (lane >> 1) + lane, LANE)
      row(y, b - third - (lane >> 1), b - third - (lane >> 1) + lane, LANE)
    }
  }
}

/** A roadside thing standing at (x, bottom), `unit` the scale of a world unit. */
function thing(kind: number, x: number, bottom: number, unit: number, clipY: number) {
  const spr = KIND_SPRITES[kind]
  const w = KIND_WIDTH[kind] * unit
  if (w < 1) return
  scaled(spr, x, bottom, w, (w * spr.h) / spr.w, clipY)
}

/** The start line or a checkpoint: two posts and a banner over the road. */
function arch(x: number, bottom: number, w: number, clipY: number, kind: number) {
  if (w < 3) return
  const postW = Math.max(1, w * 0.06)
  const h = w * 0.9
  const left = x - w * 1.15
  const right = x + w * 1.15
  const lim = clipY < VH ? clipY : VH
  clip(VX, VY, VW, Math.max(0, lim | 0))
  fill(VX + left - postW, VY + bottom - h, postW, h, POST)
  fill(VX + right, VY + bottom - h, postW, h, POST)
  const bh = Math.max(2, w * 0.22)
  const top = bottom - h
  fill(VX + left - postW, VY + top, right - left + 2 * postW, bh, BANNER)
  // A checked edge, then the word if it fits.
  const sq = Math.max(1, (bh / 4) | 0)
  for (let cx = left - postW, k = 0; cx < right + postW; cx += sq, k++) {
    fill(VX + cx, VY + top + (k & 1 ? 0 : bh - sq), sq, sq, BANNER_2)
  }
  const word = kind === 1 ? 'LAP' : 'CHECK'
  const sc = Math.max(1, Math.min(4, ((bh - 2 * sq) / 6) | 0))
  if (textWidth(word, sc) < right - left - 2 && bh - 2 * sq >= 5) {
    textCenter(word, VX + x, VY + top + ((bh - 5 * sc) >> 1), sc, BANNER_2)
  }
  clip(VX, VY, VW, VH)
}

/**
 * A sprite drawn `w` x `h` cells with its bottom middle at (x, bottom), in
 * view cells, nothing at or below `clipY` (a hill's crest in front of it).
 * Each source cell is one run a row: a near tree is a few fills a row.
 */
function scaled(spr: any, x: number, bottom: number, w: number, h: number, clipY: number) {
  if (w < 1 || h < 1) return
  const sw = spr.w
  const sh = spr.h
  const d = spr.d
  const x0 = x - w / 2
  const y0 = bottom - h
  let top = y0 < 0 ? 0 : (y0 + 0.5) | 0
  let end = (bottom + 0.5) | 0
  const lim = clipY < VH ? (clipY + 0.5) | 0 : VH
  if (end > lim) end = lim
  if (top >= end) return
  const step = w / sw
  for (let y = top; y < end; y++) {
    let sy = (((y - y0) * sh) / h) | 0
    if (sy >= sh) sy = sh - 1
    const src = sy * sw
    const base = (VY + y) * cols + VX
    for (let sx = 0; sx < sw; sx++) {
      const v = d[src + sx]
      if (v === 255) continue
      let a = (x0 + sx * step + 0.5) | 0
      let b = (x0 + (sx + 1) * step + 0.5) | 0
      if (a < 0) a = 0
      if (b > VW) b = VW
      if (a < b) cells.fill(v, base + a, base + b)
    }
  }
}

/** What the driver needs over the road: time, speed and gear, the countdown, a word. */
function overlay() {
  const big = Math.max(2, Math.min(3, (VW / 45) | 0))
  const t = Math.ceil(S.time)
  const warn = t <= 10 && (stepCount >> 4) & 1
  const tw = (t >= 10 ? 7 : 3) * big
  number(t, VX + ((VW - tw) >> 1) + 1, VY + 3, big, UI_SHADOW)
  number(t, VX + ((VW - tw) >> 1), VY + 2, big, warn ? WARN : TIME)
  // Speed and gear in the bottom corners, beside the car.
  const kmh = ((S.speed / MAX_SPEED) * 260) | 0
  const gear = S.speed < 1 ? 0 : 1 + Math.min(4, ((S.speed / MAX_SPEED) * 5) | 0)
  const y = VY + VH - 7
  // On small dark plates, so they read over grass and road alike.
  fill(VX + 1, y - 1, 26, 7, HUD)
  fill(VX + VW - 12, y - 1, 11, 7, HUD)
  const wn = number(kmh, VX + 2, y, 1, HUD_TEXT, 3)
  text('KMH', VX + 3 + wn, y, 1, HUD_DIM)
  text('G', VX + VW - 10, y, 1, HUD_DIM)
  if (gear) number(gear, VX + VW - 6, y, 1, HUD_TEXT)
  else text('N', VX + VW - 6, y, 1, HUD_TEXT)
  let word = message
  if (countdown > 0) word = countdown > 120 ? '3' : countdown > 60 ? '2' : '1'
  if (word && (messageFor || countdown > 0)) {
    const sc = Math.max(1, Math.min(4, Math.floor((VW - 4) / (word.length * 4))))
    title(word, VX + (VW >> 1), VY + ((VH * 0.3) | 0), sc, UI_TITLE, UI_SHADOW)
  }
}

// --- the score strip ------------------------------------------------------------------------

let shownScore = -1
let shownLap = -1
let best = 0

export function setBest(n: number) {
  best = n
}

/** Score, lap and best above the view, drawn again when they change. */
export function drawHud(force: boolean, playing: boolean) {
  if (!force && shownScore === S.score && shownLap === S.lap) return
  shownScore = S.score
  shownLap = S.lap
  clip(VX, HY, VW, 7)
  fill(VX, HY, VW, 7, HUD)
  if (playing) {
    number(S.score, VX + 1, HY + 1, 1, HUD_TEXT, 6)
    const lapW = textWidth('LAP 0', 1)
    text('LAP', VX + VW - lapW - 1, HY + 1, 1, HUD_DIM)
    number(S.lap, VX + VW - 4, HY + 1, 1, HUD_TEXT)
  } else {
    text('HI', VX + 1, HY + 1, 1, HUD_DIM)
    number(best, VX + 13, HY + 1, 1, HUD_TEXT, 6)
  }
  clip(VX, VY, VW, VH)
}

/** The race's place, to come back to after the interpreter was dropped. */
export function snapshot() {
  return { score: S.score, lap: S.lap, time: S.time, position, playerX, distance }
}

export function resume(snap: any, difficulty: number, traffic: number) {
  newRace(difficulty, traffic)
  S.score = snap.score | 0
  S.lap = snap.lap | 0 || 1
  S.time = Math.max(5, +snap.time || 0)
  position = +snap.position || 0
  playerX = +snap.playerX || 0
  distance = snap.distance | 0
  lastSeg = segOf(position + PLAYER_Z)
  countdown = 0
  placeTraffic()
}
