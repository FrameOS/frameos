// Snake: eat, grow, and never bite yourself. Drawn a byte a cell in the
// 8-bit palette mode (frameos.pixels): each move rewrites only the tiles of
// the new head, the old head and the tail, and the body's gradient flows by
// rotating sixteen palette entries, not by drawing.
//
// Steer with the D-pad on the screen, a tap beside the head, the arrow keys
// or WASD, or GPIO buttons (turn left / turn right / step). Two quick turns
// both count. A fruit makes you longer; now and then a bonus star shows for a
// few seconds. On e-paper the game turns into a puzzle: every press is one
// step and nothing moves by itself.
import { rect } from './gfx'
import { L, layout, drawControls, updateControls, inPlay } from './layout'
import { UI, GAME, familyColors, FAMILY_DARK, fillPalette, mix } from './palette'
import { input, held, consume, takeEvent, setButtonMap, nameAction, releaseAll, LEFT, RIGHT, UP, DOWN, A, B, PAUSE } from './input'
import { stepsDue, restartClock, setSeed, rand, readSettings, highContrast, readScores, placeScore } from './core'
import { drawCard, cardKeyAt, scoreLines, drawHudBar, hudField, hudSlots, HUD } from './card'
import { MAZES } from './mazes'

// Actions of this game's own, for the "Buttons" setting.
const TURN_L = 256
const TURN_R = 512
nameAction('turnleft', TURN_L)
nameAction('turnright', TURN_R)
nameAction('step', A)
nameAction('start', A)

// --- the palette: the family's first, then the game's ---
const FIELD_A = GAME
const FIELD_B = GAME + 1
const WALL = GAME + 2
const WALL_HI = GAME + 3
const OBST = GAME + 4
const OBST_HI = GAME + 5
const EYE = GAME + 6
const FOOD = GAME + 7
const FOOD_HI = GAME + 8
const LEAF = GAME + 9
const BONUS = GAME + 10
const BONUS_HI = GAME + 11
const DUST = GAME + 12
const BODY0 = GAME + 16 // sixteen: the body's gradient, rotated

const COLORS = familyColors(0x0b1712, 0x5ee08a, 0x9af06a).concat([
  0x11241c, 0x0c1b15, 0x2f6b55, 0x4f9c7e, 0x6b5b48, 0x93806a, 0x07110c, 0xff5d5d,
  0xffd2c8, 0x7be39b, 0xffd34d, 0xfff3b8, 0x4a5650, 0, 0, 0,
])
// The gradient's sixteen colors, lime to deep green and back.
const GRADIENT: number[] = []
for (let i = 0; i < 16; i++) {
  const t = i < 8 ? i * 32 : (16 - i) * 32
  GRADIENT.push(mix(0xc8f560, 0x1e9e5a, t))
}
// High contrast: black on white. The body black, fruit black with a white shine, stones crossed.
const DARK = FAMILY_DARK.concat([0, 0, 1, 1, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1])

const SETTINGS = ['contrast', 'pixelSize', 'controls', 'buttons', 'speed', 'walls', 'grid', 'obstacles']
const DEFAULT_BUTTONS = 'LEFT=turnleft, RIGHT=turnright, UP=up, DOWN=down, A=turnleft, B=turnright, C=step, D=pause, ' +
  'KEY0=turnleft, KEY1=turnright, BOOT=step, REFRESH=step, OK=step, ENTER=step, SELECT=pause, primary=step, next=turnright, prev=turnleft, up=up, down=down, back=pause, menu=pause, refresh=step'

// --- the screen ---
let cells: Uint8Array | null = null
const palette = new Uint32Array(256)
let screenKey = ''
let fast = true
let high = false
let width = 0
let height = 0
// Drawing a round panel's whole canvas: the HUD, play area and controls inside its circle.
let round = false
let envAt = -1e9
let settings: Record<string, any> = {}
let embedded = false
let frameColor: any = true
let mode = 'title' // title, play, pause, dying, level, over
let modeSteps = 0 // steps since the mode began
let redraw = true // the whole picture, at the next frame
let scores: number[] = []
let rank = -1
let titleSince = 0

// --- the game: a grid of gw x gh tiles, t cells each, from cell (ox, oy) ---
let gw = 0
let gh = 0
let t = 4
let ox = 0
let oy = 0
let occ = new Uint8Array(0) // 0 empty, 1 body, 2 wall, 3 fruit, 4 star
let ring = new Int16Array(0) // the body's tiles, tail first
let tailAt = 0
let len = 0
let grow = 0
let dir = 0 // 0 right, 1 down, 2 left, 3 up
const queue = new Int8Array(2) // turns asked for, not taken yet
let queued = 0
let seq = 0 // moves made: the head's gradient index
let food = -1
let star = -1
let starLeft = 0 // steps (or moves, on e-paper)
let eaten = 0
let score = 0
let level = 1
let moves = 0
let moveAcc = 0
let gameSeed = 1
let deadAt = 0 // the tile the snake ran into
let crumbled = 0
let snapAt = 0
// The options the game started with.
let wrap = false
let obstacles = 'none'
let speed = 'normal'
let gridSize = 'auto'

const DX = [1, 0, -1, 0]
const DY = [0, 1, 0, -1]

/** The frame and the settings, read again at most once a second. True when they were read. */
function env(app: any, context: any, now: number, force: boolean): boolean {
  if (!force && now - envAt < 1000) return false
  envAt = now
  const frame = app.frame
  width = (context && context.imageWidth) || width || frame.width
  height = (context && context.imageHeight) || height || frame.height
  if (context) round = context.round === true
  fast = frame.fast ?? !frame.paper
  frameColor = frame.color
  embedded = !!frame.embedded
  settings = readSettings(app, SETTINGS, now, true)
  setButtonMap(settings.buttons || DEFAULT_BUTTONS)
  high = highContrast(settings.contrast, frameColor)
  return true
}

function controlsOn(): boolean {
  const c = settings.controls || 'auto'
  if (c === 'off') return false
  if (c === 'on') return true
  return !(input.sawKeyboard && !input.sawTouch)
}

// --- building a game ---

function setup(newGame: boolean) {
  // The grid in the play area: a tile is t cells, about 18 tiles across the short side ("small" fewer,
  // bigger tiles; "large" more).
  const p = L.play
  const target = gridSize === 'small' ? 10 : gridSize === 'large' ? 20 : 14
  const aw = p.w - 4
  const ah = p.h - 4
  t = Math.max(3, Math.floor(Math.min(aw, ah) / target))
  gw = Math.max(8, Math.floor(aw / t))
  gh = Math.max(6, Math.floor(ah / t))
  ox = p.x + ((p.w - gw * t) >> 1)
  oy = p.y + ((p.h - gh * t) >> 1)
  occ = new Uint8Array(gw * gh)
  ring = new Int16Array(gw * gh)
  if (newGame) {
    score = 0
    level = 1
    eaten = 0
    moves = 0
    gameSeed = (Date.now() ^ (Math.random() * 0x7fffffff)) | 0
  }
  buildLevel()
}

/** The walls of this level, the same every time for a game's seed. */
function buildWalls() {
  occ.fill(0)
  setSeed(gameSeed + level * 7919)
  if (obstacles === 'maze') {
    const maze = MAZES[(level - 1) % MAZES.length]
    for (const part of maze.split(';')) {
      const n = part.slice(1).split(',').map(Number)
      if (part[0] === 'h') wallLine(pct(n[0], gw), pct(n[1], gh), pct(n[2], gw), pct(n[1], gh))
      else wallLine(pct(n[0], gw), pct(n[1], gh), pct(n[0], gw), pct(n[2], gh))
    }
  } else if (obstacles === 'few') {
    const count = Math.max(3, Math.round((gw * gh) / 70))
    for (let i = 0; i < count; i++) {
      const x = 1 + rand(gw - 2)
      const y = 1 + rand(gh - 2)
      if (Math.abs(y - (gh >> 1)) <= 1) continue // keep the start row clear
      occ[y * gw + x] = 2
      const shape = rand(4)
      if (shape === 1 && x + 1 < gw - 1) occ[y * gw + x + 1] = 2
      if (shape === 2 && y + 1 < gh - 1 && Math.abs(y + 1 - (gh >> 1)) > 1) occ[(y + 1) * gw + x] = 2
    }
  }
}

/** The walls, a snake of four at the start and a fruit. */
function buildLevel() {
  buildWalls()
  // The snake: four tiles heading right, on the free row nearest the middle.
  let sx = 1
  let sy = gh >> 1
  find: for (let k = 0; k < gh; k++) {
    const y = (gh >> 1) + (k & 1 ? -((k + 1) >> 1) : k >> 1)
    if (y < 0 || y >= gh) continue
    let run = 0
    for (let x = 1; x < gw - 1; x++) {
      run = occ[y * gw + x] ? 0 : run + 1
      if (run >= 9) {
        sx = x - 8
        sy = y
        break find
      }
    }
  }
  len = 0
  tailAt = 0
  for (let i = 0; i < 4; i++) {
    ring[len++] = sy * gw + sx + i
    occ[sy * gw + sx + i] = 1
  }
  seq = 4
  dir = 0
  queued = 0
  grow = 0
  moveAcc = 0
  star = -1
  starLeft = 0
  food = -1
  placeFood()
}

function pct(v: number, n: number): number {
  return Math.max(0, Math.min(n - 1, Math.round((v / 100) * (n - 1))))
}

function wallLine(x0: number, y0: number, x1: number, y1: number) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) occ[y * gw + x] = 2
}

/** A free tile, from a random one onwards: always ends. -1 when the board is full. */
function freeTile(): number {
  const n = gw * gh
  const from = rand(n)
  for (let k = 0; k < n; k++) {
    const i = (from + k) % n
    if (!occ[i]) return i
  }
  return -1
}

function placeFood() {
  food = freeTile()
  if (food >= 0) occ[food] = 3
}

function headTile(): number {
  return ring[(tailAt + len - 1) % ring.length]
}

function multiplier(): number {
  if (speed === 'slow') return 1
  if (speed === 'fast') return 3
  if (speed === 'faster') return 2 + Math.floor(eaten / 10)
  return 2
}

/** Steps (of 1/60 s) between moves. */
function interval(): number {
  const perSecond = speed === 'slow' ? 6 : speed === 'fast' ? 13 : speed === 'faster' ? Math.min(18, 7 + eaten * 0.25) : 9
  return 60 / perSecond
}

// --- moving ---

/** A turn asked for: kept for the next moves (two at most), unless it goes nowhere new. */
function ask(d: number) {
  const last = queued ? queue[queued - 1] : dir
  if (d === last || d === ((last + 2) & 3) || queued >= 2) return
  queue[queued++] = d
}

function askBits(bits: number) {
  // Relative turns: from the way the snake will be heading.
  if (bits & TURN_L) ask(((queued ? queue[queued - 1] : dir) + 3) & 3)
  if (bits & TURN_R) ask(((queued ? queue[queued - 1] : dir) + 1) & 3)
  if (bits & LEFT) ask(2)
  if (bits & RIGHT) ask(0)
  if (bits & UP) ask(3)
  if (bits & DOWN) ask(1)
}

/** A tap on the board: turn toward it, across the way the snake is heading. */
function askToward(cx: number, cy: number) {
  const h = headTile()
  const hx = ox + (h % gw) * t + (t >> 1)
  const hy = oy + ((h / gw) | 0) * t + (t >> 1)
  const heading = queued ? queue[queued - 1] : dir
  if (heading === 0 || heading === 2) ask(cy < hy ? 3 : 1)
  else ask(cx < hx ? 2 : 0)
}

/** One move. False when the snake died. */
function move(): boolean {
  if (queued) {
    dir = queue[0]
    queue[0] = queue[1]
    queued--
  }
  const h = headTile()
  let x = (h % gw) + DX[dir]
  let y = ((h / gw) | 0) + DY[dir]
  if (x < 0 || y < 0 || x >= gw || y >= gh) {
    if (!wrap) {
      deadAt = h
      return false
    }
    x = (x + gw) % gw
    y = (y + gh) % gh
  }
  const next = y * gw + x
  const what = occ[next]
  const tail = ring[tailAt]
  if (what === 2 || (what === 1 && !(next === tail && grow === 0))) {
    deadAt = next
    return false
  }
  moves++
  if (what === 3) {
    eaten++
    score += 10 * multiplier()
    grow += 3
    food = -1
    if (eaten % 5 === 0 && star < 0) {
      star = -2 // placed after the move, off the head
    }
  } else if (what === 4) {
    score += (fast ? 20 + Math.ceil(starLeft / 60) * 10 : 20 + starLeft * 2) * multiplier()
    star = -1
    starLeft = 0
  }
  // The tail moves on unless the snake grows.
  if (grow > 0) {
    grow--
  } else {
    occ[tail] = 0
    tailAt = (tailAt + 1) % ring.length
    len--
    if (cells && !redraw) {
      drawTile(tail)
      drawSegment(ring[tailAt], 0)
    }
  }
  ring[(tailAt + len) % ring.length] = next
  len++
  occ[next] = 1
  seq++
  if (cells && !redraw) {
    drawSegment(h, len - 2)
    drawSegment(next, len - 1)
  }
  if (food < 0) {
    placeFood()
    if (cells && !redraw && food >= 0) drawTile(food)
  }
  if (star === -2) {
    star = freeTile()
    if (star >= 0) {
      occ[star] = 4
      starLeft = fast ? 6 * 60 : 30
      if (cells && !redraw) drawTile(star)
    }
  }
  return true
}

/** Counts the star down; it goes when it runs out. */
function starTick() {
  if (star < 0) return
  starLeft--
  if (starLeft <= 0) {
    occ[star] = 0
    if (cells && !redraw) drawTile(star)
    star = -1
  }
}

// --- drawing ---

function tileBg(i: number) {
  const tx = i % gw
  const ty = (i / gw) | 0
  rect(cells!, L.cols, L.rows, ox + tx * t, oy + ty * t, t, t, (tx + ty) & 1 ? FIELD_B : FIELD_A)
}

/** The index of the body's gradient for the k-th tile from the tail. */
function bodyInk(k: number): number {
  return BODY0 + ((seq - len + k) & 15)
}

/** Where tile i is in the body (0 the tail), or -1. */
function bodyIndex(i: number): number {
  for (let k = len - 1; k >= 0; k--) if (ring[(tailAt + k) % ring.length] === i) return k
  return -1
}

/** Tile i as what it holds now. */
function drawTile(i: number) {
  const c = cells!
  const cols = L.cols
  const rows = L.rows
  const x = ox + (i % gw) * t
  const y = oy + ((i / gw) | 0) * t
  const what = occ[i]
  if (what === 1) {
    drawSegment(i, -1)
    return
  }
  tileBg(i)
  const s = t - 1
  if (what === 2) {
    rect(c, cols, rows, x, y, t, t, OBST)
    if (t >= 4) {
      // A stone: lighter top-left, a cross through it in high contrast.
      rect(c, cols, rows, x, y, t, 1, OBST_HI)
      rect(c, cols, rows, x, y, 1, t, OBST_HI)
      rect(c, cols, rows, x + 1, y + (t >> 1), t - 2, 1, FIELD_A)
    }
  } else if (what === 3) {
    // A fruit: a round of the fruit's color, a shine and a leaf.
    const r = s >= 4 ? 1 : 0
    rect(c, cols, rows, x + r, y + 1, s - 2 * r, s - 1, FOOD)
    rect(c, cols, rows, x, y + 1 + r, s, s - 1 - 2 * r, FOOD)
    if (s >= 3) rect(c, cols, rows, x + 1, y + 2, 1, 1, FOOD_HI)
    rect(c, cols, rows, x + (s >> 1), y, s >= 4 ? 2 : 1, 1, LEAF)
  } else if (what === 4) {
    // A star: a diamond, bright in the middle.
    const mid = s >> 1
    for (let j = 0; j < s; j++) {
      const half = mid - Math.abs(j - mid)
      rect(c, cols, rows, x + mid - half, y + j, 2 * half + 1, 1, BONUS)
    }
    rect(c, cols, rows, x + mid, y + mid, 1, 1, BONUS_HI)
  }
}

/** A tile of the body, joined to the body tiles next to it in the snake; the head with eyes. */
function drawSegment(i: number, k: number) {
  const c = cells!
  const cols = L.cols
  const rows = L.rows
  if (k < 0) k = bodyIndex(i)
  if (k < 0) return
  tileBg(i)
  const x = ox + (i % gw) * t
  const y = oy + ((i / gw) | 0) * t
  const s = t - 1
  const ink = mode === 'over' || (mode === 'dying' && k >= len - crumbled) ? DUST : bodyInk(k)
  rect(c, cols, rows, x, y, s, s, ink)
  // Joins: the gap between two tiles is the gutter (right column, bottom row) of the left or upper one.
  const cap = ring.length
  for (let n = -1; n <= 1; n += 2) {
    const kk = k + n
    if (kk < 0 || kk >= len) continue
    const j = ring[(tailAt + kk) % cap]
    if (j === i + 1 && (j % gw) !== 0) rect(c, cols, rows, x + s, y, 1, s, ink)
    else if (j === i - 1 && (i % gw) !== 0) rect(c, cols, rows, x - 1, y, 1, s, ink)
    else if (j === i + gw) rect(c, cols, rows, x, y + s, s, 1, ink)
    else if (j === i - gw) rect(c, cols, rows, x, y - 1, s, 1, ink)
  }
  if (k === len - 1 && ink !== DUST) {
    // Eyes toward where it is heading.
    const e = s >= 5 ? 2 : 1
    const near = 1
    const far = s - 1 - e
    let ax = 0
    let ay = 0
    let bx = 0
    let by = 0
    if (dir === 0) { ax = far; ay = near; bx = far; by = s - 1 - e }
    else if (dir === 2) { ax = near; ay = near; bx = near; by = s - 1 - e }
    else if (dir === 1) { ax = near; ay = far; bx = s - 1 - e; by = far }
    else { ax = near; ay = near; bx = s - 1 - e; by = near }
    if (s >= 3) {
      rect(c, cols, rows, x + ax, y + ay, e, e, EYE)
      if (s >= 4) rect(c, cols, rows, x + bx, y + by, e, e, EYE)
    }
  }
}

function drawBoard() {
  const c = cells!
  const cols = L.cols
  const rows = L.rows
  const p = L.play
  rect(c, cols, rows, p.x, p.y, p.w, p.h, UI.BG)
  // The edge: solid walls, or dashes where the snake comes through on the other side.
  const bx = ox - 1
  const by = oy - 1
  const bw = gw * t + 2
  const bh = gh * t + 2
  if (wrap) {
    for (let i = 0; i < bw; i += 4) {
      rect(c, cols, rows, bx + i, by, 2, 1, WALL)
      rect(c, cols, rows, bx + i, by + bh - 1, 2, 1, WALL)
    }
    for (let j = 0; j < bh; j += 4) {
      rect(c, cols, rows, bx, by + j, 1, 2, WALL)
      rect(c, cols, rows, bx + bw - 1, by + j, 1, 2, WALL)
    }
  } else {
    rect(c, cols, rows, bx - 1, by - 1, bw + 2, bh + 2, WALL_HI)
    rect(c, cols, rows, bx, by, bw, bh, WALL)
  }
  for (let i = 0; i < gw * gh; i++) {
    if (occ[i] !== 1) drawTile(i)
  }
  for (let k = 0; k < len; k++) drawSegment(ring[(tailAt + k) % ring.length], k)
}

// The HUD: drawn again only when a number changes.
let hudScore = -1
let hudLen = -1
let hudLevel = -1

function drawHud(force: boolean) {
  const c = cells!
  const h = L.hud
  const ts = L.ts
  if (force) {
    drawHudBar(c)
    hudScore = hudLen = hudLevel = -1
  }
  if (force) hudSlots('SCORE 00000', 'LEN 000', obstacles === 'maze' ? 'LEVEL 00' : fast ? 'BEST 00000' : 'MOVES 0000')
  if (score !== hudScore) {
    hudScore = score
    hudField(c, HUD.lx, HUD.lw, 'SCORE', String(score))
  }
  if (len + grow !== hudLen) {
    hudLen = len + grow
    hudField(c, HUD.mx, HUD.mw, 'LEN', String(len + grow))
  }
  const value = obstacles === 'maze' ? level : fast ? scores[0] || 0 : moves
  if (value !== hudLevel) {
    hudLevel = value
    hudField(c, HUD.rx, HUD.rw, obstacles === 'maze' ? 'LEVEL' : fast ? 'BEST' : 'MOVES', String(value), true)
  }
}

// The body's colors flow toward the tail; a dying snake flashes; the star blinks before it goes.
function animatePalette(now: number) {
  if (high) return
  const phase = (now / 140) | 0
  for (let i = 0; i < 16; i++) {
    palette[BODY0 + i] = mode === 'dying' && modeSteps < 40 ? ((modeSteps / 5) & 1 ? 0xffffff : 0xff5d5d) : GRADIENT[(i + phase) & 15]
  }
  const pulse = (now >> 2) & 255
  palette[FOOD] = mix(0xff5d5d, 0xff9a7a, pulse > 127 ? 511 - 2 * pulse : 2 * pulse)
  const blinking = star >= 0 && fast && starLeft < 120 && ((now / 120) & 1)
  palette[BONUS] = blinking ? COLORS[FIELD_A] : mix(0xffd34d, 0xff9f40, (now / 3) & 255)
  palette[UI.CARD_BLINK] = (now / 500) & 1 ? COLORS[UI.CARD_INK] : COLORS[UI.CARD_DIM]
  palette[UI.CARD_HI] = mix(0xffd34d, 0xff5d9e, (now / 2) & 255)
}

// --- cards ---

function card() {
  const lines: any[] = []
  if (mode === 'title') {
    lines.push({ text: 'SNAKE', scale: 4, ink: UI.CARD_TITLE })
    lines.push({ text: fast ? 'EAT. GROW. DO NOT BITE.' : 'A PUZZLE: EVERY PRESS IS ONE STEP', ink: UI.CARD_DIM, optional: true })
    lines.push({ text: '', gap: 3 })
    lines.push(...scoreLines(scores, -1))
    lines.push({ text: '', gap: 3, optional: true })
    lines.push({ text: fast ? 'TAP OR PRESS A TO START' : 'PRESS ANY BUTTON TO START', ink: UI.CARD_BLINK })
    if (fast) lines.push({ text: 'ARROWS STEER  P PAUSES', ink: UI.CARD_DIM, optional: true })
  } else if (mode === 'pause') {
    lines.push({ text: 'PAUSED', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: '', gap: 2 })
    lines.push({ text: 'GO ON', key: 1 })
    lines.push({ text: 'NEW GAME', key: 2 })
  } else if (mode === 'level') {
    lines.push({ text: 'LEVEL ' + level, scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'SCORE ' + score, ink: UI.CARD_INK })
  } else if (mode === 'over') {
    lines.push({ text: 'GAME OVER', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'SCORE ' + score, scale: 2, ink: UI.CARD_INK })
    if (rank >= 0) lines.push({ text: rank === 0 ? 'NEW HIGH SCORE!' : 'A HIGH SCORE!', ink: UI.CARD_HI })
    lines.push({ text: '', gap: 2, optional: true })
    lines.push(...scoreLines(scores, rank))
    lines.push({ text: '', gap: 2, optional: true })
    lines.push({ text: fast ? 'TAP TO PLAY AGAIN' : 'PRESS TO PLAY AGAIN', ink: UI.CARD_BLINK })
  }
  // Inside the walls, off them.
  if (lines.length) drawCard(cells!, lines, false, { x: ox, y: oy, w: gw * t, h: gh * t })
}

// --- state that outlasts the module ---

function snapshot(): any {
  const body: number[] = []
  for (let k = 0; k < len; k++) body.push(ring[(tailAt + k) % ring.length])
  return {
    gw, gh, body, dir, seq, grow, food, star, starLeft, eaten, score, level, moves, gameSeed,
    wrap, obstacles, speed, gridSize, over: mode === 'over' || mode === 'dying',
  }
}

function restore(s: any): boolean {
  if (!s || typeof s !== 'object' || !Array.isArray(s.body) || s.gw !== gw || s.gh !== gh) return false
  wrap = !!s.wrap
  obstacles = s.obstacles || 'none'
  speed = s.speed || 'normal'
  gameSeed = s.gameSeed | 0
  level = s.level || 1
  buildWalls()
  len = 0
  tailAt = 0
  for (const i of s.body) {
    ring[len++] = i
    occ[i] = 1
  }
  dir = s.dir | 0
  seq = s.seq | 0
  grow = s.grow | 0
  food = s.food
  if (food >= 0) occ[food] = 3
  star = s.star
  starLeft = s.starLeft | 0
  if (star >= 0) occ[star] = 4
  eaten = s.eaten | 0
  score = s.score | 0
  moves = s.moves | 0
  return true
}

function remember() {
  frameos.remember('game', mode === 'play' || mode === 'pause' ? snapshot() : null)
}

// --- the frame ---

function newScreen(app: any) {
  const pixelSize = Number(settings.pixelSize) || 0
  layout(width, height, pixelSize > 0 ? pixelSize : 0, {
    left: { items: [{ bit: LEFT, glyph: 'left' }, { bit: RIGHT, glyph: 'right' }, { bit: UP, glyph: 'up' }, { bit: DOWN, glyph: 'down' }], cross: true },
    right: { items: [] },
    pauseBit: PAUSE,
    name: 'SNAKE',
    hud: ['SCORE 00000', 'LEN 000', 'BEST 00000'],
  }, controlsOn(), round)
  cells = new Uint8Array(L.cols * L.rows)
  scores = readScores(app.state.scores)
  redraw = true
}

function applyOptions() {
  wrap = settings.walls === 'wrap'
  obstacles = settings.obstacles || 'none'
  speed = settings.speed || 'normal'
  gridSize = settings.grid || 'auto'
}

function startGame() {
  applyOptions()
  setup(true)
  mode = 'play'
  modeSteps = 0
  redraw = true
  releaseAll()
}

function endGame(app: any) {
  scores = readScores(app.state.scores)
  rank = placeScore(scores, score)
  if (rank >= 0) frameos.setState('scores', scores)
  mode = 'over'
  modeSteps = 0
  redraw = true
  frameos.remember('game', null)
  if (!fast) frameos.setState('game', null)
}

/** The screen, made again when the frame, the cell size, the controls or the contrast changed (not in the
 *  middle of a game, unless the module is fresh). */
function ensure(app: any, context: any, now: number) {
  const fresh = !cells
  if (!env(app, context, now, fresh) && !fresh) return
  const key = [width, height, settings.pixelSize, controlsOn(), settings.grid, high, round].join(':')
  if (key === screenKey || !(fresh || mode !== 'play')) return
  screenKey = key
  newScreen(app)
  fillPalette(palette, COLORS, DARK, high)
  if (!high) for (let i = 0; i < 16; i++) palette[BODY0 + i] = GRADIENT[i]
  if (fresh || mode === 'title' || mode === 'over') {
    applyOptions()
    setup(false)
    // Back to where the game was: the game kept in memory (an LCD whose interpreter went), or on disk
    // (e-paper, where each press is a step).
    const kept = fast ? frameos.recall('game') : app.state.game
    if (kept && restore(kept) && !kept.over) mode = fast ? 'pause' : 'play'
    else if (mode !== 'over') mode = 'title'
  } else {
    // A new size in the middle of a game: start the board again.
    setup(false)
  }
  titleSince = now
  restartClock(now)
}

export function get(app: any, context: any) {
  const now = Date.now()
  ensure(app, context, now)
  const c = cells!

  if (!fast) return slowFrame(app)

  // Input: presses since the last frame.
  const pressed = consume()
  const touched = input.touchStarted
  input.touchStarted = false
  const tx = input.touchX
  const ty = input.touchY
  if (mode === 'play') {
    if (pressed & PAUSE || (touched && ty < L.hud.y + L.hud.h)) {
      mode = 'pause'
      redraw = true
      remember()
    } else {
      askBits(pressed)
      if (touched && inPlay(tx, ty)) askToward(tx, ty)
    }
  } else if (mode === 'pause') {
    const k = touched ? cardKeyAt(tx, ty) : 0
    if (k === 2 || pressed & B) startGame()
    else if (k === 1 || (touched && !k) || pressed & (A | PAUSE | LEFT | RIGHT | UP | DOWN)) {
      mode = 'play'
      redraw = true
      restartClock(now)
    }
  } else if (mode === 'title' || (mode === 'over' && modeSteps > 40)) {
    if (touched || pressed & (A | PAUSE | LEFT | RIGHT | UP | DOWN | TURN_L | TURN_R)) startGame()
  }

  // The game, in whole steps.
  const steps = stepsDue(now)
  for (let s = 0; s < steps; s++) {
    modeSteps++
    if (mode === 'play') {
      starTick()
      moveAcc++
      const every = interval()
      if (moveAcc >= every) {
        moveAcc -= every
        if (!move()) {
          mode = 'dying'
          modeSteps = 0
          crumbled = 0
        } else if (obstacles === 'maze' && eaten >= level * 10) {
          mode = 'level'
          modeSteps = 0
          score += 100 * level
          level++
          redraw = true
        }
      }
    } else if (mode === 'dying') {
      if (modeSteps > 40) {
        // Crumbles from the head to the tail.
        const n = Math.max(1, Math.ceil(len / 40))
        for (let i = 0; i < n && crumbled < len; i++) {
          crumbled++
          drawSegment(ring[(tailAt + len - crumbled) % ring.length], len - crumbled)
        }
        if (crumbled >= len && modeSteps > 60) {
          endGame(app)
          break
        }
      }
    } else if (mode === 'over') {
      break
    } else if (mode === 'level') {
      if (modeSteps > 90) {
        buildLevel()
        mode = 'play'
        modeSteps = 0
        redraw = true
      }
    } else {
      break
    }
  }

  if (redraw) {
    redraw = false
    rect(c, L.cols, L.rows, 0, 0, L.cols, L.rows, UI.BG)
    drawBoard()
    drawHud(true)
    drawControls(c, held())
    card()
  } else {
    drawHud(false)
    updateControls(c, held())
  }
  animatePalette(now)

  if (mode === 'play' && now - snapAt > 1000) {
    snapAt = now
    remember()
  }
  // Idle: the title, the pause card, game over. Blink a while, then sleep until a press.
  if (mode === 'title' || mode === 'pause' || mode === 'over') {
    frameos.setNextSleep(now - titleSince < 60000 ? 0.5 : 3600)
  } else {
    titleSince = now
  }
  return frameos.pixels(c, palette, { width: L.cols, height: L.rows, pixelSize: L.px })
}

// E-paper: each press was one step (onEvent made it); draw the board as it is now.
function slowFrame(app: any) {
  const c = cells!
  rect(c, L.cols, L.rows, 0, 0, L.cols, L.rows, UI.BG)
  drawBoard()
  drawHud(true)
  drawControls(c, 0)
  card()
  frameos.setNextSleep(3600)
  return frameos.pixels(c, palette, { width: L.cols, height: L.rows, pixelSize: L.px })
}

/** E-paper: a press is one step. */
function slowStep(app: any, bits: number, touched: boolean) {
  if (mode === 'title' || mode === 'over') {
    if (bits || touched) {
      startGame()
      frameos.setState('game', snapshot())
    }
    return
  }
  if (bits & PAUSE) {
    mode = mode === 'pause' ? 'play' : 'pause'
    return
  }
  if (mode === 'pause') {
    const k = touched ? cardKeyAt(input.touchX, input.touchY) : 0
    if (k === 2) startGame()
    else mode = 'play'
    return
  }
  queued = 0
  askBits(bits)
  if (touched && inPlay(input.touchX, input.touchY)) askToward(input.touchX, input.touchY)
  if (!(bits & (A | LEFT | RIGHT | UP | DOWN | TURN_L | TURN_R)) && !queued && !touched) return
  starTick()
  if (!move()) {
    endGame(app)
    return
  }
  if (obstacles === 'maze' && eaten >= level * 10) {
    score += 100 * level
    level++
    buildLevel()
  }
  frameos.setState('game', snapshot())
}

export function onEvent(app: any, context: any) {
  const event = context.event
  const payload = context.payload || {}
  if (event === 'close') {
    if (mode === 'play' && fast) {
      mode = 'pause'
      redraw = true
      remember()
    }
    releaseAll()
    return false
  }
  if (event === 'open') return true
  if (event === 'back' || event === 'forward') {
    // An edge swipe (or a key the frame maps): pause, and go on.
    if (!fast) return false
    if (mode === 'play' && event === 'back') {
      mode = 'pause'
      redraw = true
      remember()
      return true
    }
    if (mode === 'pause' && event === 'forward') input.pressed |= A
    return true
  }
  ensure(app, null, Date.now())
  const kind = takeEvent(event, payload)
  if (!kind) return false
  if (!fast) {
    // E-paper: act on the press now; get() draws it.
    const bits = consume()
    const touched = input.touchStarted
    input.touchStarted = false
    if (!bits && !touched) return false
    slowStep(app, bits, touched)
    return true
  }
  // A finger moving on the board changes nothing until it lifts or goes down again.
  return event !== 'pointerMove' && event !== 'pointerUp' && event !== 'keyUp'
}
