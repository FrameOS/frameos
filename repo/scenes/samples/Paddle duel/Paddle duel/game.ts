// Paddle duel's game. The rally is worked out along two axes, whatever way
// the screen is held: v from one player's end to the other's, u along the
// paddles. On a wide screen v runs left to right; on a tall one top to
// bottom, and the top player's numbers are drawn upside down for them.
// Player 0 is at v = 0 (left, or top), player 1 at the far end.
import { clip, fill, restore, target, text, textWidth } from './gfx'
import { UI_PANEL, rfloat, rint } from './ui'

export const FIELD = 0
export const LINE = 1
export const WALL = 2
export const P0 = 3 // a player's paddle, its shade, its score
export const P0_D = 4
export const P0_SCORE = 5
export const P1 = 6
export const P1_D = 7
export const P1_SCORE = 8
export const BALL = 9
export const BALL_GLOW = 10
export const GHOST = 11 // the ball's trail, two steps
export const GHOST2 = 12
export const BLOCK = 13
export const BLOCK_EDGE = 14
export const SPARK = 15
export const PAUSE_ICON = 16

let cells: Uint8Array = new Uint8Array(1)
let bg: Uint8Array = new Uint8Array(1)
let cols = 1
let rows = 1
let across = true // v runs across (paddles left and right)
let LU = 1 // the field along u and along v, in cells
let LV = 1
let PL = 8 // paddle length and thickness, and how far in from the end
let PT = 2
let PD = 4
let BS = 2 // the ball's size
// Where the field starts in the cells: 0, 0 but on a round panel, where it is
// a rectangle inside the circle and the scores sit in the arc above it.
let X0 = 0
let Y0 = 0
let round = false
/** The pause button: u, v, size. */
export const PAUSE = new Int16Array(3)

// --- the axes ------------------------------------------------------------------------------

function rect(u: number, v: number, du: number, dv: number, val: number) {
  if (across) fill(X0 + v, Y0 + u, dv, du, val)
  else fill(X0 + u, Y0 + v, du, dv, val)
}

function back(u: number, v: number, du: number, dv: number) {
  if (across) restore(bg, X0 + (v | 0), Y0 + (u | 0), (dv | 0) + 1, (du | 0) + 1)
  else restore(bg, X0 + (u | 0), Y0 + (v | 0), (du | 0) + 1, (dv | 0) + 1)
}

/** A pointer at scene pixels (x, y) in field cells: u and v. */
export function toU(x: number, y: number, px: number): number {
  return across ? y / px - Y0 : x / px - X0
}
export function toV(x: number, y: number, px: number): number {
  return across ? x / px - X0 : y / px - Y0
}

/** On a round panel: the field as a rectangle inside the circle, 4:3 along
 *  the way the ball goes (x, y, w, h in cells). */
export function roundField(gridCols: number, gridRows: number, px: number, sides: boolean): number[] {
  const r = Math.min(gridCols, gridRows) / 2 - Math.ceil(12 / px)
  const long = 2 * Math.floor(r * 0.8)
  const short = 2 * Math.floor(r * 0.6)
  const w = sides ? long : short
  const h = sides ? short : long
  return [Math.round((gridCols - w) / 2), Math.round((gridRows - h) / 2), w, h]
}
export function sideways(): boolean {
  return across
}
export function lengthV(): number {
  return LV
}

// --- the rally's state --------------------------------------------------------------------------

const NB = 2
const bOn = new Uint8Array(NB)
const bU = new Float32Array(NB)
const bV = new Float32Array(NB)
const bVU = new Float32Array(NB)
const bVV = new Float32Array(NB)
const bWait = new Int16Array(NB) // steps before a serve
// Where each ball was drawn the last three frames (a trail): u, v.
const trail = new Float32Array(NB * 6).fill(-99)

const padU = new Float32Array(2) // each paddle's top (u)
const padDrawn = new Float32Array(2).fill(-99)
export const score = new Int16Array(2)
let rally = 0
let speed0 = 1
let speed = 1
let speedUp = 1.05
let twoBalls = false
let blocks = false
let serveTo = 0
let winner = -1
let flash = 0
let flashBy = 0

// Blocks in the middle: u, v, du, dv each.
const NK = 3
const kU = new Float32Array(NK)
const kV = new Float32Array(NK)
const kDU = new Float32Array(NK)
const kDV = new Float32Array(NK)
let blockCount = 0

const NP = 24 // sparks
const pLife = new Uint8Array(NP)
const pU = new Float32Array(NP)
const pV = new Float32Array(NP)
const pVU = new Float32Array(NP)
const pVV = new Float32Array(NP)
const pAt = new Int32Array(NP).fill(-1)

export function setField(c: Uint8Array, layer: Uint8Array, gridCols: number, gridRows: number, sides: boolean, px: number,
    room: number[] | null = null) {
  cells = c
  bg = layer
  cols = gridCols
  rows = gridRows
  across = sides
  round = !!room
  X0 = room ? room[0] : 0
  Y0 = room ? room[1] : 0
  LU = room ? (across ? room[3] : room[2]) : across ? rows : cols
  LV = room ? (across ? room[2] : room[3]) : across ? cols : rows
  PL = Math.max(6, Math.round(LU * 0.2))
  PT = Math.max(2, Math.round(LV * 0.022))
  // The ends are no screen's edges inside a circle: no swipe to keep clear of.
  PD = room ? 3 : Math.max(3, Math.ceil(24 / px) + 1)
  BS = Math.max(2, Math.round(Math.min(LU, LV) * 0.028))
  const ps = Math.max(7, Math.ceil(48 / px))
  // Round: below the field (beside it when the ends are up and down), in the middle.
  PAUSE[0] = room ? (across ? LU + 2 : -2 - ps) : 2
  PAUSE[1] = ((LV - ps) / 2) | 0
  PAUSE[2] = ps
  target(cells, cols, rows)
  clip(0, 0, cols, rows)
  padU[0] = padU[1] = (LU - PL) / 2
}

/** A match: twists, how much faster each return makes the ball. */
export function newMatch(twist: string, faster: number) {
  score[0] = score[1] = 0
  winner = -1
  twoBalls = twist === 'balls' || twist === 'both'
  blocks = twist === 'blocks' || twist === 'both'
  speedUp = faster
  speed0 = LV / 130
  serveTo = rint(2)
  placeBlocks()
  drawField()
  serve()
}

function placeBlocks() {
  blockCount = 0
  if (!blocks) return
  // Three posts down the middle, leaving room to get past.
  const dv = Math.max(2, Math.round(LV * 0.03))
  const du = Math.max(3, Math.round(LU * 0.12))
  const at = [0.3, 0.5, 0.7]
  for (let k = 0; k < NK; k++) {
    kU[k] = Math.round(LU * at[k] - du / 2)
    kV[k] = Math.round(LV / 2 - dv / 2 + (k === 1 ? 0 : (k === 0 ? -1 : 1) * LV * 0.12))
    kDU[k] = du
    kDV[k] = dv
    blockCount++
  }
}

/** The empty field into the background layer and the cells. */
/** The table into the background; `scores` false leaves the score out (under the title card, whose top
 *  it would show past). */
export function drawField(scores = true) {
  target(bg, cols, rows)
  clip(0, 0, cols, rows)
  if (round) {
    // Round: the table around the field, and a line across each end.
    fill(0, 0, cols, rows, UI_PANEL)
    rect(0, 0, LU, LV, FIELD)
    for (let u = 0; u < LU; u += 2) {
      rect(u, 0, 1, 1, WALL)
      rect(u, LV - 1, 1, 1, WALL)
    }
  } else fill(0, 0, cols, rows, FIELD)
  // The walls along both sides and a dashed line across the middle.
  rect(0, 0, 1, LV, WALL)
  rect(LU - 1, 0, 1, LV, WALL)
  const dash = Math.max(2, (LU / 24) | 0)
  const mid = (LV / 2) | 0
  for (let u = 2; u < LU - 2; u += dash * 2) rect(u, mid, dash, 1, LINE)
  // The pause button, on the middle line by the first wall.
  const ps = PAUSE[2]
  rect(PAUSE[0], PAUSE[1], ps, ps, LINE)
  rect(PAUSE[0] + 1, PAUSE[1] + 1, ps - 2, ps - 2, FIELD)
  const bar = Math.max(1, (ps / 6) | 0)
  const c = (ps / 2) | 0
  if (across) {
    rect(PAUSE[0] + 2, PAUSE[1] + c - bar - 1, ps - 4, bar, PAUSE_ICON)
    rect(PAUSE[0] + 2, PAUSE[1] + c + 1, ps - 4, bar, PAUSE_ICON)
  } else {
    rect(PAUSE[0] + c - bar - 1, PAUSE[1] + 2, bar, ps - 4, PAUSE_ICON)
    rect(PAUSE[0] + c + 1, PAUSE[1] + 2, bar, ps - 4, PAUSE_ICON)
  }
  if (scores) drawScores()
  target(cells, cols, rows)
  clip(0, 0, cols, rows)
  cells.set(bg)
  padDrawn.fill(-99)
  pAt.fill(-1)
  trail.fill(-99)
}

/** Both scores, big, into the background: each player's in their half,
 *  the top player's upside down on a tall screen. */
function drawScores() {
  let s = Math.max(2, Math.min(7, Math.round(Math.min(LU, LV) / 22)))
  if (round) {
    // Round: in the arc above the field (beside it, the ends up and down), as big as fits the circle there.
    const r = Math.min(cols, rows) / 2 - 2
    for (; s > 1; s--) {
      const far = across ? rows / 2 - (Y0 - 3 - 5 * s) : cols / 2 - (X0 + LU + 3 + textWidth('15', s))
      const half = Math.sqrt(Math.max(0, r * r - far * far))
      if (half >= (across ? 3 + textWidth('15', s) : (LV * 0.08 | 0) + 5 * s + 3)) break
    }
  }
  for (let p = 0; p < 2; p++) {
    const str = String(score[p])
    const w = textWidth(str, s)
    const h = 5 * s
    const gap = Math.max(3, (LV * 0.08) | 0)
    if (round) {
      if (across) {
        const x = X0 + (p === 0 ? (LV >> 1) - 3 - w : (LV >> 1) + 3 + 1)
        fill(X0 + (p === 0 ? 0 : LV >> 1), Y0 - 3 - h - 1, LV >> 1, h + 2, UI_PANEL)
        text(str, x, Y0 - 3 - h, s, p === 0 ? P0_SCORE : P1_SCORE)
      } else {
        const x = X0 + LU + 3
        const y = Y0 + (p === 0 ? (LV >> 1) - gap - h : (LV >> 1) + gap + 1)
        fill(x - 1, y - 1, textWidth('15', s) + 2, h + 2, UI_PANEL)
        text(str, x, y, s, p === 0 ? P0_SCORE : P1_SCORE, false, p === 0)
      }
    } else if (across) {
      // Beside the middle line, near the top.
      const x = p === 0 ? (LV >> 1) - gap - w : (LV >> 1) + gap + 1
      fill(x - 1, 3, w + 2, h + 2, FIELD)
      text(str, x, 4, s, p === 0 ? P0_SCORE : P1_SCORE)
    } else {
      // Above and below the middle line, by the right wall.
      const x = LU - w - Math.max(3, (LU * 0.08) | 0)
      const y = p === 0 ? (LV >> 1) - gap - h : (LV >> 1) + gap + 1
      fill(x - 1, y - 1, w + 2, h + 2, FIELD)
      text(str, x, y, s, p === 0 ? P0_SCORE : P1_SCORE, false, p === 0)
    }
  }
  // The posts over everything, so a score never hides one.
  for (let k = 0; k < blockCount; k++) {
    rect(kU[k], kV[k], kDU[k], kDV[k], BLOCK_EDGE)
    if (kDU[k] > 2 && kDV[k] > 2) rect(kU[k] + 1, kV[k] + 1, kDU[k] - 2, kDV[k] - 2, BLOCK)
  }
}

function serve() {
  rally = 0
  speed = speed0
  for (let b = 0; b < NB; b++) {
    bOn[b] = b === 0 || twoBalls ? 1 : 0
    // From the middle, or beside the middle post when there are posts.
    bU[b] = LU * (blocks ? 0.6 : 0.5) - BS / 2
    bV[b] = LV / 2 - BS / 2
    bWait[b] = b === 0 ? 70 : 190
    const angle = (rfloat() - 0.5) * 1.0
    const dir = (b === 0 ? serveTo : 1 - serveTo) === 0 ? -1 : 1
    bVU[b] = Math.sin(angle) * speed
    bVV[b] = Math.cos(angle) * speed * dir
  }
}

// --- a step ----------------------------------------------------------------------------------

/**
 * One step. `move0` / `move1`: -1, 0, 1 (keys and buttons); `aim0` / `aim1`:
 * where a finger wants a paddle's middle (u), or -1; `ai` 0..2 plays player 0
 * for the computer, -1 for a person.
 */
export function tick(move0: number, move1: number, aim0: number, aim1: number, ai: number) {
  if (flash) flash--
  steer(0, move0, aim0, ai)
  steer(1, move1, aim1, -1)
  for (let b = 0; b < NB; b++) if (bOn[b]) moveBall(b)
  for (let i = 0; i < NP; i++) if (pLife[i]) {
    pLife[i]--
    pU[i] += pVU[i]
    pV[i] += pVV[i]
  }
}

const AI_EVERY = [22, 11, 5]
const AI_SPEED = [0.55, 0.85, 1.25]
const AI_MISS = [0.55, 0.3, 0.12]
let aiTarget = -1
let aiClock = 0

function steer(p: number, move: number, aim: number, ai: number) {
  const fast = Math.max(1, LU / 70)
  if (ai >= 0) {
    if (--aiClock <= 0) {
      aiClock = AI_EVERY[ai]
      aiTarget = predict() + (rfloat() - 0.5) * PL * AI_MISS[ai] * 2
    }
    const want = aiTarget - PL / 2
    const d = want - padU[p]
    const max = AI_SPEED[ai] * fast
    padU[p] += d > max ? max : d < -max ? -max : d
  } else if (aim >= 0) {
    // A finger: the paddle's middle goes where it is, quickly.
    const d = aim - PL / 2 - padU[p]
    const max = 4 * fast
    padU[p] += d > max ? max : d < -max ? -max : d
  } else if (move) padU[p] += move * 1.3 * fast
  if (padU[p] < 1) padU[p] = 1
  if (padU[p] > LU - 1 - PL) padU[p] = LU - 1 - PL
}

/** Where the computer thinks the nearest ball coming its way will cross its paddle's line. */
function predict(): number {
  let best = -1
  let soonest = 1e9
  for (let b = 0; b < NB; b++) {
    if (!bOn[b] || bVV[b] >= 0 || bWait[b] > 0) continue
    const t = (bV[b] - PD - PT) / -bVV[b]
    if (t < soonest) {
      soonest = t
      best = b
    }
  }
  if (best < 0) return LU / 2 // nothing coming: back to the middle
  // Along u, bouncing off the walls on the way.
  let u = bU[best] + BS / 2 + bVU[best] * soonest
  const span = LU - 2
  u = ((u - 1) % (2 * span) + 2 * span) % (2 * span)
  if (u > span) u = 2 * span - u
  return u + 1
}

function moveBall(b: number) {
  if (bWait[b] > 0) {
    bWait[b]--
    return
  }
  // In small steps, so a fast ball never passes through a paddle.
  const n = 1 + ((Math.abs(bVV[b]) + Math.abs(bVU[b])) | 0)
  for (let k = 0; k < n; k++) {
    bU[b] += bVU[b] / n
    bV[b] += bVV[b] / n
    if (bU[b] < 1) {
      bU[b] = 1
      bVU[b] = -bVU[b]
    } else if (bU[b] > LU - 1 - BS) {
      bU[b] = LU - 1 - BS
      bVU[b] = -bVU[b]
    }
    if (paddle(b, 0) || paddle(b, 1)) continue
    for (let q = 0; q < blockCount; q++) block(b, q)
    if (bV[b] < -BS - 2 || bV[b] > LV + 2) {
      point(bV[b] < 0 ? 1 : 0)
      return
    }
  }
}

function paddle(b: number, p: number): boolean {
  const face = p === 0 ? PD + PT : LV - PD - PT
  const coming = p === 0 ? bVV[b] < 0 : bVV[b] > 0
  if (!coming) return false
  const v = bV[b]
  const inV = p === 0 ? v <= face && v + BS > PD : v + BS >= face && v < LV - PD
  if (!inV) return false
  const u = bU[b] + BS / 2
  if (u < padU[p] - 1 || u > padU[p] + PL + 1) return false
  // Returned: off the paddle at an angle from where it hit, a little faster.
  rally++
  speed = Math.min(speed0 * 2.7, speed * speedUp)
  const off = Math.max(-1, Math.min(1, (u - (padU[p] + PL / 2)) / (PL / 2)))
  const angle = off * 1.05
  bVU[b] = Math.sin(angle) * speed
  bVV[b] = Math.cos(angle) * speed * (p === 0 ? 1 : -1)
  bV[b] = p === 0 ? face + 0.01 : face - BS - 0.01
  sparks(bU[b] + BS / 2, p === 0 ? face : face, p === 0 ? 1 : -1)
  return true
}

function block(b: number, q: number) {
  const u = bU[b]
  const v = bV[b]
  if (u + BS <= kU[q] || u >= kU[q] + kDU[q] || v + BS <= kV[q] || v >= kV[q] + kDV[q]) return
  // Out the way it came in: whichever side it is least deep into.
  const inU = Math.min(u + BS - kU[q], kU[q] + kDU[q] - u)
  const inV = Math.min(v + BS - kV[q], kV[q] + kDV[q] - v)
  if (inU < inV) {
    bVU[b] = -bVU[b]
    bU[b] += bVU[b] > 0 ? inU : -inU
  } else {
    bVV[b] = -bVV[b]
    bV[b] += bVV[b] > 0 ? inV : -inV
  }
}

let matchTo = 7

function point(by: number) {
  score[by]++
  flash = 18
  flashBy = by
  serveTo = 1 - by
  for (let b = 0; b < NB; b++) bOn[b] = 0
  target(bg, cols, rows)
  clip(0, 0, cols, rows)
  drawScores()
  target(cells, cols, rows)
  clip(0, 0, cols, rows)
  // The new number into the cells too.
  cells.set(bg)
  padDrawn.fill(-99)
  pAt.fill(-1)
  trail.fill(-99)
  if (score[by] >= matchTo) winner = by
  else serve()
}

export function setMatchTo(n: number) {
  matchTo = n
}

/** Who won the match: 0, 1, or -1 while it goes on. */
export function winnerOf(): number {
  return winner
}

function sparks(u: number, v: number, dir: number) {
  for (let i = 0, n = 6; i < NP && n > 0; i++) {
    if (pLife[i]) continue
    pLife[i] = 8 + rint(8)
    pU[i] = u
    pV[i] = v
    pVU[i] = (rfloat() - 0.5) * 1.6
    pVV[i] = dir * (0.3 + rfloat() * 0.9)
    n--
  }
}

/** Who scored last, and for how much longer the field shows it (a flash). */
export function flashing(): number {
  return flash ? flashBy + 1 : 0
}

// --- drawing ---------------------------------------------------------------------------------

/** Takes away what moved, and draws the paddles, the balls and the sparks where they are now. */
export function draw(step: number) {
  clip(0, 0, cols, rows)
  for (let i = 0; i < NP; i++) {
    if (pAt[i] >= 0) {
      cells[pAt[i]] = bg[pAt[i]]
      pAt[i] = -1
    }
  }
  for (let b = 0; b < NB; b++) {
    for (let k = 0; k < 3; k++) {
      const u = trail[b * 6 + k * 2]
      if (u > -50) back(u, trail[b * 6 + k * 2 + 1], BS, BS)
    }
  }
  for (let p = 0; p < 2; p++) {
    // Drawn every frame: a ball that crossed a paddle took cells of it away.
    const u = padU[p] | 0
    const v = p === 0 ? PD : LV - PD - PT
    if (padDrawn[p] > -50 && padDrawn[p] !== u) back(padDrawn[p], v, PL, PT)
    rect(u, v, PL, PT, p === 0 ? P0 : P1)
    // A darker back edge, so it reads as a bat.
    rect(u, p === 0 ? v : v + PT - 1, PL, 1, p === 0 ? P0_D : P1_D)
    padDrawn[p] = u
  }
  for (let b = 0; b < NB; b++) {
    const at = b * 6
    // Shift the trail: the oldest goes, the ball's last place is the newest ghost.
    trail[at + 4] = trail[at + 2]
    trail[at + 5] = trail[at + 3]
    trail[at + 2] = trail[at]
    trail[at + 3] = trail[at + 1]
    if (!bOn[b] || (bWait[b] > 0 && (step >> 3) & 1)) {
      trail[at] = -99
      continue
    }
    trail[at] = bU[b] | 0
    trail[at + 1] = bV[b] | 0
    if (trail[at + 4] > -50) rect(trail[at + 4], trail[at + 5], BS, BS, GHOST2)
    if (trail[at + 2] > -50) rect(trail[at + 2], trail[at + 3], BS, BS, GHOST)
    rect(trail[at], trail[at + 1], BS, BS, BALL)
    if (BS > 2) rect(trail[at] + 1, trail[at + 1] + 1, BS - 2, BS - 2, BALL_GLOW)
  }
  for (let i = 0; i < NP; i++) {
    if (!pLife[i]) continue
    const u = pU[i] | 0
    const v = pV[i] | 0
    if (u < 0 || v < 0 || u >= LU || v >= LV) continue
    const at = across ? (Y0 + u) * cols + X0 + v : (Y0 + v) * cols + X0 + u
    cells[at] = SPARK
    pAt[i] = at
  }
}

/** Where the computer's or a person's paddles are, for a fresh field. */
export function centrePaddles() {
  padU[0] = padU[1] = (LU - PL) / 2
}

/** The match's place, to come back to after the interpreter was dropped. */
export function snapshot() {
  return { s0: score[0], s1: score[1] }
}

export function resume(snap: any, twist: string, faster: number) {
  newMatch(twist, faster)
  score[0] = snap.s0 | 0
  score[1] = snap.s1 | 0
  drawField()
}
