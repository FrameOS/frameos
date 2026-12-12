// Cave flyer's game: an endless cave scrolling left a column at a time. A
// scroll is one native copyWithin of the field's cells and one new column
// on the right, so a frame costs a column or two of cells, not a screen. The
// flyer stays at a quarter of the width: holding the button lifts it,
// letting go lets it fall. Walls, pillars and gems are palette indexes in
// the cells, so a crash or a catch is read straight off the cells it covers.
import { blit, clip, fill, number, text, textWidth } from './gfx'
import { rfloat, rint } from './ui'
import {
  AIR, EDGE, EDGE2, FLY_DOWN, FLY_UP, GEM, GEM_DARK, GEM_HI, HUD, HUD_DIM, HUD_TEXT, PILLAR, PILLAR_EDGE, SPARK, TRAIL,
  TRAIL_N, WALL, WALL2, WALL3, WALL_LAST,
} from './art'

let cells: Uint8Array = new Uint8Array(1)
let cols = 1
let FY = 0 // the field: every row from FY down, the whole width
let FH = 1
let HH = 7 // the score strip
let flyX = 0
// A round panel (only the circle inside the square shows): the strip's text and
// pause button where the circle is wide enough for them, and a band under the
// field as deep as the circle hides below the flyer.
let hudLeft = 0
let hudTy = 0
let bandRows = 0
export const FIELD = new Int16Array(4)
/** The pause button in the strip: x, y, w, h. */
export const PAUSE_BOX = new Int16Array(4)

export function setField(c: Uint8Array, gridCols: number, gridRows: number, stripRows: number, roundEdge = 0) {
  cells = c
  cols = gridCols
  HH = stripRows
  FY = HH
  FH = gridRows - HH
  flyX = (cols / 4) | 0
  FIELD[0] = 0
  FIELD[1] = FY
  FIELD[2] = cols
  FIELD[3] = FH
  const size = Math.max(6, HH - 2)
  PAUSE_BOX[0] = cols - size - 1
  PAUSE_BOX[1] = 1
  PAUSE_BOX[2] = size
  PAUSE_BOX[3] = size
  hudLeft = 0
  hudTy = (HH - 5) >> 1
  bandRows = 0
  if (roundEdge > 0) roundField(gridRows, stripRows, size, roundEdge)
}

function roundField(gridRows: number, stripRows: number, size: number, edge: number) {
  const cx = cols / 2
  const cy = gridRows / 2
  const inner = Math.min(cols, gridRows) / 2 - edge
  const half = (d: number) => Math.sqrt(Math.max(0, inner * inner - d * d))
  // The distance, the gems and the pause button (the best does not fit), centred.
  const wide = 50 + size
  const top = Math.max(0, Math.floor(cy - half(wide / 2)))
  HH = top + stripRows
  FY = HH
  hudLeft = Math.round(cx - wide / 2)
  hudTy = top + ((stripRows - 5) >> 1)
  PAUSE_BOX[0] = hudLeft + wide - size
  PAUSE_BOX[1] = top + 1
  bandRows = Math.max(0, gridRows - Math.floor(cy + half(cx - flyX)))
  FH = gridRows - HH - bandRows
  // Dialogs: in the middle three quarters of the field, as wide as the circle there.
  const dy = Math.round(FH * 0.12)
  const hw = Math.floor(half(Math.max(Math.abs(FY + dy - cy), Math.abs(FY + FH - dy - cy))))
  FIELD[0] = Math.round(cx - hw)
  FIELD[1] = FY + dy
  FIELD[2] = 2 * hw
  FIELD[3] = FH - 2 * dy
}

// --- the cave's shape ---------------------------------------------------------------

let worldX = 0 // columns made so far
let ceil = 0 // rows of rock from the top and from the bottom
let floor = 0
let ceilTo = 0
let floorTo = 0
let retarget = 0
let obstacle = 0 // columns of the pillar being made, and its rows
let obsTop = 0
let obsWidth = 0
let obsKind = 0
let obsLen = 0
let obsMid = 0
let obsBottom = 0
let nextObstacle = 0
let nextGem = 0
let gemCol = -1 // the gem being made: its column (0..4) and middle row
let gemRow = 0
const NG = 8
const gemX = new Int16Array(NG).fill(-99) // gems in the field: their middle column and row
const gemY = new Int16Array(NG)
let difficulty = 1
let pickups = true
// A table of noise for the rock's speckles: two lookups a cell, no call.
const NOISE = new Uint8Array(256)
for (let i = 0; i < 256; i++) NOISE[i] = (i * 167 + 13) % 251 ^ ((i * 7) & 255)

function minGap(): number {
  const tight = [0.36, 0.3, 0.25][difficulty]
  const g = 0.56 - worldX / [9000, 6500, 4500][difficulty]
  return Math.max(16, (FH * (g > tight ? g : tight)) | 0)
}

/** A new cave from an open start. */
function freshCave() {
  worldX = 0
  ceil = floor = (FH * 0.12) | 0
  ceilTo = floorTo = ceil
  retarget = cols + 30 // the first screen and a bit: open, flat walls
  obstacle = 0
  nextObstacle = 160
  nextGem = 60
  gemCol = -1
  gemX.fill(-99)
  cells.fill(AIR, FY * cols, (FY + FH) * cols)
  for (let x = 0; x < cols; x++) column(x)
}

/** The cave's next column, at x. */
function column(x: number) {
  worldX++
  // Ceiling and floor drift towards heights picked every so often, never
  // closer than the gap allowed now.
  if (--retarget <= 0) {
    retarget = 14 + rint(30)
    const gap = minGap()
    const room = FH - gap - 4
    // The rock the gap leaves, shared out between ceiling and floor.
    const top = rint(room > 2 ? room : 2)
    ceilTo = 2 + top
    floorTo = 2 + (room - top) * (0.4 + rfloat() * 0.6)
  }
  ceil += (ceilTo - ceil) * 0.09
  floor += (floorTo - floor) * 0.09
  const gap = minGap()
  if (FH - ceil - floor < gap) {
    const over = gap - (FH - ceil - floor)
    ceil -= over / 2
    floor -= over / 2
  }
  // A little roughness on top of the drift: rock, not a curve.
  const rough = (worldX * 37) % 7
  const c = (ceil < 1 ? 1 : ceil | 0) + (rough === 0 ? 1 : rough === 3 ? -1 : 0)
  const f = FH - (floor < 1 ? 1 : floor | 0) + (rough === 5 ? -1 : rough === 1 ? 1 : 0)
  // A pillar now and then, with a way past it above or below.
  if (obstacle === 0 && --nextObstacle <= 0 && worldX > 120) {
    nextObstacle = [140, 100, 70][difficulty] + rint(80)
    obstacle = obsWidth = 5 + rint(4)
    const g = f - c
    obsKind = rint(3)
    obsLen = (g * (0.32 + rfloat() * 0.18)) | 0
    obsMid = c + ((g * (0.3 + rfloat() * 0.4)) | 0)
  }
  if (obstacle > 0) {
    // A crystal: longest in its middle columns, tapering to its sides.
    const k = obsWidth - obstacle
    const side = k < obsWidth - 1 - k ? k : obsWidth - 1 - k
    const len = (obsLen * (side === 0 ? 0.55 : side === 1 ? 0.85 : 1)) | 0
    if (obsKind === 0) {
      obsTop = c
      obsBottom = c + len
    } else if (obsKind === 1) {
      obsTop = f - len
      obsBottom = f
    } else {
      obsTop = obsMid - (len >> 2)
      obsBottom = obsMid + (len >> 2)
    }
  }
  // A gem in the open now and then.
  if (pickups && gemCol < 0 && --nextGem <= 0 && obstacle === 0) {
    nextGem = 40 + rint(60)
    gemCol = 0
    gemRow = c + 4 + rint(Math.max(1, f - c - 8))
    for (let g = 0; g < NG; g++) if (gemX[g] < -10) {
      gemX[g] = x + 2
      gemY[g] = gemRow
      break
    }
  }
  const pillar = obstacle > 0
  const pillarEdge = obstacle === 1 || obstacle === obsWidth
  let at = FY * cols + x
  for (let y = 0; y < FH; y++, at += cols) {
    let v = AIR
    if (y < c || y >= f) {
      const depth = y < c ? c - 1 - y : y - f
      const h = NOISE[(worldX + NOISE[y & 255]) & 255] % 11
      v = depth === 0 ? EDGE2 : depth < 2 ? EDGE : depth > 6 ? (h === 0 ? WALL2 : WALL3) : h < 2 ? WALL2 : WALL
    } else if (pillar && y >= obsTop && y < obsBottom) {
      v = pillarEdge || y === obsTop || y === obsBottom - 1 ? PILLAR_EDGE : PILLAR
    } else if (gemCol >= 0) {
      const half = 2 - (gemCol > 2 ? gemCol - 2 : 2 - gemCol)
      const dy = y - gemRow
      if (dy >= -half && dy <= half) v = gemCol === 2 && dy === 0 ? GEM_HI : dy === -half || dy === half ? GEM_DARK : GEM
    }
    cells[at] = v
  }
  if (obstacle > 0) obstacle--
  if (gemCol >= 0 && ++gemCol > 4) gemCol = -1
}

// --- the flyer and the run ------------------------------------------------------------------

export const S = { score: 0, distance: 0, gems: 0, over: false }
let y = 0 // the flyer's top row, in the field
let vy = 0
let scrolled = 0 // columns scrolled: the trail's clock
let owed = 0 // a fraction of a column
let speed = 0 // columns a second
let dying = 0
let flap = 0
const trailY = new Int16Array(TRAIL_N).fill(-1)
// What the flyer covers, put back before it moves.
const under = new Uint8Array(64)
let drawnX = -1
let drawnY = -1
let drawnSprite: any = FLY_UP

export function newRun(diff: number, gems: boolean) {
  difficulty = diff
  pickups = gems
  S.score = 0
  S.distance = 0
  S.gems = 0
  S.over = false
  dying = 0
  vy = 0
  speed = [30, 38, 46][diff]
  owed = 0
  trailY.fill(-1)
  drawnX = -1
  freshCave()
  y = (FH / 2 - 2) | 0
}

/** The title's cave: a still one with the flyer hovering in it. */
export function stillCave(diff: number) {
  difficulty = diff
  pickups = true
  freshCave()
  drawnX = -1
  y = (FH / 2 - 2) | 0
}

/** Takes the flyer away, runs `steps` steps with the button `down` or not, draws it again. */
export function frame(steps: number, down: boolean) {
  erase()
  for (let i = 0; i < steps && !S.over; i++) tick(down)
  if (!dying) draw(vy < 0.05 && (flap++ >> 2) & 1 ? FLY_DOWN : FLY_UP)
}

/** The title's flyer, bobbing up and down. */
export function hover(now: number) {
  erase()
  const target = (FH / 2 - 2 + Math.sin(now / 400) * FH * 0.08) | 0
  y = target
  draw((now >> 7) & 1 ? FLY_UP : FLY_DOWN)
}

function erase() {
  if (drawnX < 0) return
  const s = drawnSprite
  let k = 0
  for (let sy = 0; sy < s.h; sy++) {
    const row = (FY + drawnY + sy) * cols + drawnX
    for (let sx = 0; sx < s.w; sx++) cells[row + sx] = under[k++]
  }
  drawnX = -1
}

function draw(s: any) {
  const yy = y < 0 ? 0 : y > FH - s.h ? FH - s.h : y | 0
  let k = 0
  for (let sy = 0; sy < s.h; sy++) {
    const row = (FY + yy + sy) * cols + flyX
    for (let sx = 0; sx < s.w; sx++) under[k++] = cells[row + sx]
  }
  clip(0, FY, cols, FH)
  blit(s, flyX, FY + yy)
  drawnX = flyX
  drawnY = yy
  drawnSprite = s
}

function tick(down: boolean) {
  if (dying) {
    // Sparks fall away where it crashed; then the run is over.
    if (dying < 40 && dying % 3 === 0) spark()
    if (++dying > 70) S.over = true
    return
  }
  vy += down ? -0.1 : 0.085
  if (vy < -1.2) vy = -1.2
  if (vy > 1.5) vy = 1.5
  y += vy
  // Faster the further it goes: half as fast again by 3000.
  const rate = speed * (1 + Math.min(1.2, S.distance / 6000))
  owed += rate / 60
  while (owed >= 1) {
    owed -= 1
    scroll()
  }
  if (y < 0 || y > FH - 5) {
    crash()
    return
  }
  // What the flyer's cells would cover: rock is the end, a gem is caught.
  const s = vy < 0.05 ? FLY_DOWN : FLY_UP
  const yy = y | 0
  for (let sy = 0; sy < s.h; sy++) {
    const row = (FY + yy + sy) * cols + flyX
    for (let sx = 0; sx < s.w; sx++) {
      if (s.d[sy * s.w + sx] === 255) continue
      const v = cells[row + sx]
      if (v >= WALL && v <= WALL_LAST) {
        crash()
        return
      }
      if (v >= GEM && v <= GEM_DARK) catchGem(flyX + sx, yy + sy)
    }
  }
}

function scroll() {
  // Everything in the field one column left, and a new column on the right.
  const start = FY * cols
  cells.copyWithin(start, start + 1, (FY + FH) * cols)
  column(cols - 1)
  for (let g = 0; g < NG; g++) if (gemX[g] > -50) gemX[g]--
  S.distance++
  S.score++
  // The trail: one cell behind the flyer each column. Its entry 32 columns
  // ago is taken off the screen first, so it never lights up again.
  scrolled++
  const k = scrolled % TRAIL_N
  const oldY = trailY[k]
  const oldX = flyX - 1 - TRAIL_N
  if (oldY >= 0 && oldX >= 0) {
    const at = (FY + oldY) * cols + oldX
    if (cells[at] === TRAIL + k) cells[at] = AIR
  }
  const ty = ((y | 0) + 2) | 0
  if (ty >= 0 && ty < FH) {
    const at = (FY + ty) * cols + flyX - 1
    if (cells[at] === AIR) {
      cells[at] = TRAIL + k
      trailY[k] = ty
    } else trailY[k] = -1
  }
}

/** The trail's newest entry, for its palette. */
export function trailHead(): number {
  return scrolled % TRAIL_N
}

function catchGem(cx: number, cy: number) {
  for (let g = 0; g < NG; g++) {
    const gx = gemX[g]
    if (gx < -10 || cx < gx - 3 || cx > gx + 3 || cy < gemY[g] - 3 || cy > gemY[g] + 3) continue
    // Off the screen with it: its cells back to air.
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const x = gx + dx
        const yy = gemY[g] + dy
        if (x < 0 || x >= cols || yy < 0 || yy >= FH) continue
        const at = (FY + yy) * cols + x
        if (cells[at] >= GEM && cells[at] <= GEM_DARK) cells[at] = AIR
      }
    }
    gemX[g] = -99
    S.gems++
    S.score += 50
    sparkle = 12
    return
  }
}
let sparkle = 0
export function takeSparkle(): number {
  if (sparkle > 0) sparkle--
  return sparkle
}

function crash() {
  dying = 1
  drawnX = -1
  // The flyer breaks up where it was.
  const yy = y < 0 ? 0 : y > FH - 5 ? FH - 5 : y | 0
  fill(flyX, FY + yy, 7, 5, AIR)
  for (let k = 0; k < 10; k++) {
    const x = flyX + rint(9) - 1
    const r = yy + rint(7) - 1
    if (r >= 0 && r < FH && x >= 0) cells[(FY + r) * cols + x] = SPARK
  }
}

function spark() {
  const x = flyX + rint(12) - 3
  const r = ((y | 0) + rint(10) - 3) | 0
  if (r >= 0 && r < FH && x >= 0 && x < cols && cells[(FY + r) * cols + x] === AIR) cells[(FY + r) * cols + x] = SPARK
}

// --- the strip ------------------------------------------------------------------------------

let shownScore = -1
let shownGems = -1
let best = 0

export function setBest(n: number) {
  best = n
}

/** Distance, gems, best and the pause button, drawn again when they change. */
export function drawHud(force: boolean) {
  if (!force && shownScore === S.score && shownGems === S.gems) return
  shownScore = S.score
  shownGems = S.gems
  if (force && bandRows) {
    clip(0, FY + FH, cols, bandRows)
    fill(0, FY + FH, cols, bandRows, HUD)
  }
  clip(0, 0, cols, HH)
  fill(0, 0, cols, HH, HUD)
  const ty = hudTy
  const w = number(S.distance, 2 + hudLeft, ty, 1, HUD_TEXT, 4)
  text('M', 3 + hudLeft + w, ty, 1, HUD_DIM)
  let x = 3 + hudLeft + w + 8
  if (pickups) {
    // A small gem and how many.
    fill(x + 1, ty, 1, 5, GEM)
    fill(x, ty + 1, 3, 3, GEM)
    fill(x + 1, ty + 2, 1, 1, GEM_HI)
    x += 5
    x += number(S.gems, x, ty, 1, HUD_TEXT) + 6
  }
  const bx = PAUSE_BOX[0]
  if (x + textWidth('BEST 0000', 1) < bx - 2) {
    text('BEST', x, ty, 1, HUD_DIM)
    number(best, x + 18, ty, 1, HUD_TEXT, 4)
  }
  // The pause button: two bars in a box.
  const by = PAUSE_BOX[1]
  const bs = PAUSE_BOX[2]
  fill(bx, by, bs, bs, HUD_DIM)
  fill(bx + 1, by + 1, bs - 2, bs - 2, HUD)
  const bar = Math.max(1, (bs / 6) | 0)
  fill(bx + (bs >> 1) - bar - 1, by + 2, bar, bs - 4, HUD_TEXT)
  fill(bx + (bs >> 1) + 1, by + 2, bar, bs - 4, HUD_TEXT)
  clip(0, FY, cols, FH)
}

/** The run's place, to come back to after the interpreter was dropped. */
export function snapshot() {
  return { score: S.score, distance: S.distance, gems: S.gems }
}

export function resume(snap: any, diff: number, gems: boolean) {
  newRun(diff, gems)
  S.score = snap.score | 0
  S.distance = snap.distance | 0
  S.gems = snap.gems | 0
  worldX = S.distance
}
