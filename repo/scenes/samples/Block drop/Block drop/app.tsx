// Block drop: a falling-block puzzle. Shapes of four cells fall into a well
// ten wide and twenty deep; turn and slide them so they fill rows, and a
// full row clears. Drawn a byte a cell in the 8-bit palette mode
// (frameos.pixels): the well remembers what each of its cells shows and a
// frame rewrites only the cells that changed.
//
// On the screen: left, right, down (faster) and drop (all the way) on the
// left; turn and keep on the right. Keys: the arrows or WASD, Up / X / K
// turn, Z turns back, Space drops, C or Shift keeps, P pauses. On e-paper the
// pieces fall only when you say so: every press moves or turns, and Down
// lowers the piece one row, a slow puzzle; with the frame's buttons,
// pressing LEFT and RIGHT together turns.
import { rect } from './gfx'
import { drawText, textWidth } from './font'
import { L, layout, drawControls, updateControls } from './layout'
import { UI, GAME, familyColors, FAMILY_DARK, fillPalette, mix } from './palette'
import { input, held, consume, takeEvent, setButtonMap, nameAction, mapKey, releaseAll, LEFT, RIGHT, UP, DOWN, A, B, C, PAUSE } from './input'
import { stepsDue, restartClock, setSeed, getSeed, rand, readSettings, highContrast, readScores, placeScore } from './core'
import { drawCard, cardKeyAt, scoreLines, drawHudBar, hudField, hudSlots, HUD } from './card'
import { CELL_X, CELL_Y, KICK_X, KICK_Y, GRAVITY } from './pieces'

nameAction('rotate', A)
nameAction('turn', A)
nameAction('rotateback', B)
nameAction('hold', C)
nameAction('drop', UP)
nameAction('start', A)
// The usual keys for this kind of game: Up turns, Space drops all the way.
mapKey('ArrowUp', A)
mapKey('KeyW', A)
mapKey('KeyX', A)
mapKey('KeyK', A)
mapKey('KeyZ', B)
mapKey('KeyJ', B)
mapKey('Space', UP)
mapKey('KeyC', C)
mapKey('ShiftLeft', C)
mapKey('ShiftRight', C)

// --- the palette ---
const WELL_BG = GAME
const WELL_DOT = GAME + 1
const WELL_EDGE = GAME + 2
const WELL_EDGE_HI = GAME + 3
const GHOST = GAME + 4
const FLASH = GAME + 5
const PANEL_INK = GAME + 6
const BLOCK = GAME + 8 // seven shapes, three each: fill, light edge, dark edge

const PIECE_COLORS = [0x3dd6d0, 0xffd43b, 0xb57cf5, 0x6fdc6f, 0xff6b6b, 0x5c8df6, 0xffa94d]
const COLORS = familyColors(0x161226, 0xb57cf5, 0x3dd6d0).concat([
  0x0f0c1c, 0x2a2440, 0x4b4170, 0x7a6cb0, 0x8a80b0, 0xffffff, 0x8590a6, 0,
])
for (const color of PIECE_COLORS) COLORS.push(color, mix(color, 0xffffff, 120), mix(color, 0x000000, 100))
// High contrast: white well, black pieces with a white line along their top and left, the ghost an outline.
const DARK = FAMILY_DARK.concat([0, 0, 1, 1, 1, 1, 1, 0])
for (let i = 0; i < 7; i++) DARK.push(1, 0, 1)

const SETTINGS = ['contrast', 'pixelSize', 'controls', 'buttons', 'ghost', 'previews', 'hold', 'startLevel']
const DEFAULT_BUTTONS = 'LEFT=left, RIGHT=right, UP=drop, DOWN=down, A=left, B=right, C=rotate, D=down, ' +
  'KEY0=left, KEY1=right, BOOT=rotate, REFRESH=down, OK=rotate, ENTER=rotate, SELECT=hold, primary=rotate, next=right, prev=left, up=drop, down=down, back=hold, menu=pause, refresh=down'

// --- the screen ---
let cells: Uint8Array | null = null
const palette = new Uint32Array(256)
let screenKey = ''
let fast = true
let high = false
let width = 0
let height = 0
let round = false // drawing a round panel's whole canvas (context.round)
let envAt = -1e9
let settings: Record<string, any> = {}
let frameColor: any = true
let mode = 'title' // title, play, clear, pause, over
let modeSteps = 0
let redraw = true
let scores: number[] = []
let rank = -1
let idleSince = 0

// --- the well: 10 x 22 cells, the top two hidden ---
const W = 10
const H = 22
const TOP = 2
const board = new Uint8Array(W * H) // 0 empty, 1-7 a shape's color
const shown = new Int16Array(W * (H - TOP)) // what each visible cell shows now: -1 nothing yet
const want = new Int16Array(W * (H - TOP))
let b = 4 // a cell of the well, in cells of the picture
let mb = 2 // a cell of the previews
let wx = 0 // the well's inside, top left
let wy = 0
let px = 0 // the panel beside it
let panelW = 0

// --- the game ---
let piece = 0
let rot = 0
let x = 3
let y = 1
let holdPiece = -1
let holdUsed = false
const queue: number[] = []
let bag = ''
let score = 0
let lines = 0
let level = 1
let startLevel = 1
let fallAcc = 0
let lockSteps = 0
let lockMoves = 0
let dasLeft = 0
let dasRight = 0
let clearing = 0 // rows being cleared, as bits from the top
let dirty = true // the well must be worked out again
let panelDirty = true
let gameSeed = 1
let snapAt = 0
let pending = 0 // presses not acted on yet: a frame can come before a step is due
let ghostOn = true
let holdOn = true
let previews = 3

function env(app: any, context: any, now: number, force: boolean): boolean {
  if (!force && now - envAt < 1000) return false
  envAt = now
  const frame = app.frame
  width = (context && context.imageWidth) || width || frame.width
  height = (context && context.imageHeight) || height || frame.height
  if (context) round = context.round === true
  fast = frame.fast ?? !frame.paper
  frameColor = frame.color
  settings = readSettings(app, SETTINGS, now, true)
  setButtonMap(settings.buttons || DEFAULT_BUTTONS)
  high = highContrast(settings.contrast, frameColor)
  ghostOn = settings.ghost !== 'off'
  holdOn = settings.hold !== 'off'
  previews = Math.max(1, Math.min(3, Number(settings.previews) || 3))
  return true
}

function controlsOn(): boolean {
  const c = settings.controls || 'auto'
  if (c === 'off') return false
  if (c === 'on') return true
  return !(input.sawKeyboard && !input.sawTouch)
}

// --- the rules ---

function fits(p: number, r: number, cx: number, cy: number): boolean {
  const at = (p * 4 + r) * 4
  for (let k = 0; k < 4; k++) {
    const xx = cx + CELL_X[at + k]
    const yy = cy + CELL_Y[at + k]
    if (xx < 0 || xx >= W || yy >= H) return false
    if (yy >= 0 && board[yy * W + xx]) return false
  }
  return true
}

/** The next shape: the seven in a shuffled bag, a new bag when it is empty. */
function draw(): number {
  if (!bag) {
    let order = '0123456'
    bag = ''
    while (order) {
      const i = rand(order.length)
      bag += order[i]
      order = order.slice(0, i) + order.slice(i + 1)
    }
  }
  const p = bag.charCodeAt(0) - 48
  bag = bag.slice(1)
  return p
}

/** The next piece at the top. False when it does not fit: the game is over. */
function spawn(p: number): boolean {
  piece = p
  rot = 0
  x = p === 1 ? 4 : 3
  y = 1
  fallAcc = 0
  lockSteps = 0
  lockMoves = 0
  dirty = true
  return fits(piece, rot, x, y)
}

function nextPiece(): boolean {
  const p = queue.shift()!
  while (queue.length < 3) queue.push(draw())
  panelDirty = true
  holdUsed = false
  return spawn(p)
}

function move(dx: number): boolean {
  if (!fits(piece, rot, x + dx, y)) return false
  x += dx
  moved()
  return true
}

function turn(dir: number): boolean {
  const r = (rot + dir + 4) & 3
  for (let k = 0; k < KICK_X.length; k++) {
    const kx = KICK_X[k] * (dir < 0 ? -1 : 1)
    if (fits(piece, r, x + kx, y + KICK_Y[k])) {
      rot = r
      x += kx
      y += KICK_Y[k]
      moved()
      return true
    }
  }
  return false
}

/** A move or a turn on the ground gives the piece a little longer before it locks (fifteen times). */
function moved() {
  dirty = true
  if (lockMoves < 15 && !fits(piece, rot, x, y + 1)) {
    lockSteps = 0
    lockMoves++
  }
}

function keep() {
  if (!holdOn || holdUsed) return
  const was = holdPiece
  holdPiece = piece
  holdUsed = true
  panelDirty = true
  if (was < 0) {
    const p = queue.shift()!
    while (queue.length < 3) queue.push(draw())
    spawn(p)
  } else {
    spawn(was)
  }
  holdUsed = true
}

function ghostY(): number {
  let gy = y
  while (fits(piece, rot, x, gy + 1)) gy++
  return gy
}

/** Puts the piece into the well. Returns the full rows, as bits; -1 when it locked above the top. */
function lock(): number {
  const at = (piece * 4 + rot) * 4
  let visible = false
  for (let k = 0; k < 4; k++) {
    const yy = y + CELL_Y[at + k]
    if (yy >= 0) board[yy * W + x + CELL_X[at + k]] = piece + 1
    if (yy >= TOP) visible = true
  }
  dirty = true
  if (!visible) return -1
  let full = 0
  for (let row = 0; row < H; row++) {
    let n = 0
    for (let col = 0; col < W; col++) if (board[row * W + col]) n++
    if (n === W) full |= 1 << row
  }
  return full
}

const LINE_SCORES = [0, 100, 300, 500, 800]

function clearRows(full: number) {
  let n = 0
  for (let row = 0; row < H; row++) {
    if (!(full & (1 << row))) continue
    n++
    board.copyWithin(W, 0, row * W)
    board.fill(0, 0, W)
  }
  score += LINE_SCORES[n] * level
  lines += n
  level = Math.max(level, startLevel + Math.floor(lines / 10))
  dirty = true
}

function gravity(): number {
  return GRAVITY[Math.min(GRAVITY.length - 1, level - 1)] - (level > GRAVITY.length ? 1 : 0)
}

// --- drawing ---

function placeWell() {
  const p = L.play
  const ts = L.ts
  b = Math.max(2, Math.floor((p.h - 2) / (H - TOP)))
  for (; b > 2; b--) {
    mb = Math.max(2, Math.round(b * 0.6))
    panelW = Math.max(textWidth('NEXT', ts), 4 * mb) + 2 * ts + 2
    if (W * b + 2 + panelW + 3 <= p.w) break
  }
  mb = Math.max(2, Math.round(b * 0.6))
  panelW = Math.max(textWidth('NEXT', ts), 4 * mb) + 2 * ts + 2
  const total = W * b + 2 + 2 + panelW
  wx = p.x + ((p.w - total) >> 1) + 1
  wy = p.y + ((p.h - (H - TOP) * b) >> 1)
  px = wx + W * b + 3
}

function drawWellFrame() {
  const c = cells!
  const cols = L.cols
  const rows = L.rows
  const p = L.play
  rect(c, cols, rows, p.x, p.y, p.w, p.h, UI.BG)
  rect(c, cols, rows, wx - 1, wy - 1, W * b + 2, (H - TOP) * b + 2, WELL_EDGE)
  rect(c, cols, rows, wx - 1, wy - 1, W * b + 2, 1, WELL_EDGE_HI)
  rect(c, cols, rows, wx - 1, wy - 1, 1, (H - TOP) * b + 2, WELL_EDGE_HI)
  shown.fill(-1)
  dirty = true
  panelDirty = true
}

/** One cell of the well: empty, a shape's color (1-7), its ghost (8-14), or flashing (15). */
function drawCell(col: number, row: number, code: number) {
  const c = cells!
  const cols = L.cols
  const rows = L.rows
  const cx = wx + col * b
  const cy = wy + row * b
  if (code === 0) {
    rect(c, cols, rows, cx, cy, b, b, WELL_BG)
    if (b >= 4) c[cy * cols + cx] = WELL_DOT
  } else if (code <= 7) {
    block(c, cx, cy, b, BLOCK + (code - 1) * 3)
  } else if (code <= 14) {
    rect(c, cols, rows, cx, cy, b, b, GHOST)
    if (b >= 3) rect(c, cols, rows, cx + 1, cy + 1, b - 2, b - 2, WELL_BG)
  } else {
    rect(c, cols, rows, cx, cy, b, b, FLASH)
  }
}

/** A block with a light top and left and a dark bottom and right. */
function block(c: Uint8Array, cx: number, cy: number, size: number, ink: number) {
  const cols = L.cols
  const rows = L.rows
  rect(c, cols, rows, cx, cy, size, size, ink + 2)
  rect(c, cols, rows, cx, cy, size - 1, size - 1, ink + 1)
  if (size >= 3) rect(c, cols, rows, cx + 1, cy + 1, size - 2, size - 2, ink)
}

/** What the well should show now, compared with what it shows: only the cells that differ are drawn. */
function drawWell() {
  for (let row = TOP; row < H; row++) {
    const flashing = (clearing >> row) & 1
    for (let col = 0; col < W; col++) want[(row - TOP) * W + col] = flashing ? 15 : board[row * W + col]
  }
  if (mode === 'play' || mode === 'pause') {
    const at = (piece * 4 + rot) * 4
    if (ghostOn) {
      const gy = ghostY()
      for (let k = 0; k < 4; k++) {
        const row = gy + CELL_Y[at + k] - TOP
        if (row >= 0) want[row * W + x + CELL_X[at + k]] = piece + 8
      }
    }
    for (let k = 0; k < 4; k++) {
      const row = y + CELL_Y[at + k] - TOP
      if (row >= 0) want[row * W + x + CELL_X[at + k]] = piece + 1
    }
  }
  for (let i = 0; i < W * (H - TOP); i++) {
    if (want[i] !== shown[i]) {
      shown[i] = want[i]
      drawCell(i % W, (i / W) | 0, want[i])
    }
  }
}

/** A shape in its first turn, small, centered in a box 4 x 2 of size `size` at (bx, by). */
function mini(p: number, bx: number, by: number, size: number) {
  const at = p * 16
  let minX = 9
  let maxX = 0
  let minY = 9
  let maxY = 0
  for (let k = 0; k < 4; k++) {
    minX = Math.min(minX, CELL_X[at + k])
    maxX = Math.max(maxX, CELL_X[at + k])
    minY = Math.min(minY, CELL_Y[at + k])
    maxY = Math.max(maxY, CELL_Y[at + k])
  }
  const ox = bx + ((4 * size - (maxX - minX + 1) * size) >> 1)
  const oy = by + ((2 * size - (maxY - minY + 1) * size) >> 1)
  for (let k = 0; k < 4; k++) {
    block(cells!, ox + (CELL_X[at + k] - minX) * size, oy + (CELL_Y[at + k] - minY) * size, size, BLOCK + p * 3)
  }
}

function drawPanel() {
  const c = cells!
  const cols = L.cols
  const rows = L.rows
  const ts = L.ts
  const p = L.play
  rect(c, cols, rows, px, p.y, panelW, p.h, UI.BG)
  panelDirty = false
  // Under the title card nothing: its edges would show past the card.
  if (mode === 'title') return
  let top = wy
  const inner = px + ts + 1
  drawText(c, cols, rows, 'NEXT', inner, top, ts, PANEL_INK)
  top += 5 * ts + 2 * ts
  for (let i = 0; i < previews && i < queue.length; i++) {
    if (mode !== 'title') mini(queue[i], inner, top, i === 0 ? mb : Math.max(2, mb - 1))
    top += 3 * mb
  }
  if (holdOn) {
    top += ts
    drawText(c, cols, rows, 'KEEP', inner, top, ts, PANEL_INK)
    top += 5 * ts + 2 * ts
    rect(c, cols, rows, inner - 1, top - 1, 4 * mb + 2, 2 * mb + 2, holdUsed ? UI.HUD_DIM : WELL_EDGE)
    rect(c, cols, rows, inner, top, 4 * mb, 2 * mb, WELL_BG)
    if (holdPiece >= 0) mini(holdPiece, inner, top, mb)
  }
  panelDirty = false
}

let hudScore = -1
let hudLines = -1
let hudLevel = -1

function drawHud(force: boolean) {
  const c = cells!
  if (force) {
    drawHudBar(c)
    hudScore = hudLines = hudLevel = -1
    hudSlots('SCORE 00000', 'LINES 000', 'LVL 00')
  }
  if (score !== hudScore) {
    hudScore = score
    hudField(c, HUD.lx, HUD.lw, 'SCORE', String(score), false, HUD.ly)
  }
  if (lines !== hudLines) {
    hudLines = lines
    hudField(c, HUD.mx, HUD.mw, 'LINES', String(lines), false, HUD.my)
  }
  if (level !== hudLevel) {
    hudLevel = level
    hudField(c, HUD.rx, HUD.rw, 'LVL', String(level), true, HUD.ry)
  }
}

function animatePalette(now: number) {
  if (high) {
    palette[FLASH] = (modeSteps >> 2) & 1 ? 0x000000 : 0xffffff
    return
  }
  palette[FLASH] = (modeSteps >> 2) & 1 ? 0xffffff : 0xb57cf5
  palette[UI.CARD_BLINK] = (now / 500) & 1 ? COLORS[UI.CARD_INK] : COLORS[UI.CARD_DIM]
  palette[UI.CARD_HI] = mix(0xffd43b, 0xff6b9e, (now / 2) & 255)
  // The well's edge glows with the level's color after a clear.
  palette[WELL_EDGE] = mix(COLORS[WELL_EDGE], PIECE_COLORS[(level - 1) % 7], mode === 'clear' ? 200 : 60)
}

// --- cards ---

function card() {
  const lines: any[] = []
  if (mode === 'title') {
    lines.push({ text: 'BLOCK', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'DROP', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: fast ? 'FILL A ROW TO CLEAR IT' : 'A SLOW PUZZLE: DOWN LOWERS A ROW', ink: UI.CARD_DIM, optional: true })
    lines.push({ text: '', gap: 3 })
    lines.push(...scoreLines(scores, -1))
    lines.push({ text: '', gap: 3, optional: true })
    lines.push({ text: fast ? 'TAP OR PRESS A TO START' : 'PRESS TO START', ink: UI.CARD_BLINK })
    if (fast) lines.push({ text: 'UP TURNS  SPACE DROPS', ink: UI.CARD_DIM, optional: true })
  } else if (mode === 'pause') {
    lines.push({ text: 'PAUSED', scale: 2, ink: UI.CARD_TITLE })
    lines.push({ text: '', gap: 2 })
    lines.push({ text: 'GO ON', key: 1 })
    lines.push({ text: 'NEW GAME', key: 2 })
  } else if (mode === 'over') {
    lines.push({ text: 'GAME', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'OVER', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'SCORE ' + score, scale: 2, ink: UI.CARD_INK })
    if (rank >= 0) lines.push({ text: rank === 0 ? 'NEW HIGH SCORE!' : 'A HIGH SCORE!', ink: UI.CARD_HI })
    lines.push({ text: '', gap: 2, optional: true })
    lines.push(...scoreLines(scores, rank))
    lines.push({ text: '', gap: 2, optional: true })
    lines.push({ text: fast ? 'TAP TO PLAY AGAIN' : 'PRESS TO PLAY AGAIN', ink: UI.CARD_BLINK })
  }
  if (lines.length) drawCard(cells!, lines, false)
}

// --- keeping the game ---

function snapshot(): any {
  let cellsText = ''
  for (let i = 0; i < board.length; i++) cellsText += String.fromCharCode(48 + board[i])
  return { board: cellsText, piece, rot, x, y, queue: queue.slice(), bag, holdPiece, holdUsed, score, lines, level, startLevel, seed: getSeed(), over: mode === 'over' }
}

function restoreGame(s: any): boolean {
  if (!s || typeof s !== 'object' || typeof s.board !== 'string' || s.board.length !== board.length) return false
  for (let i = 0; i < board.length; i++) board[i] = s.board.charCodeAt(i) - 48
  piece = s.piece | 0
  rot = s.rot & 3
  x = s.x | 0
  y = s.y | 0
  queue.length = 0
  for (const q of s.queue || []) queue.push(q | 0)
  while (queue.length < 3) queue.push(draw())
  bag = String(s.bag || '')
  holdPiece = s.holdPiece ?? -1
  holdUsed = !!s.holdUsed
  score = s.score | 0
  lines = s.lines | 0
  level = s.level || 1
  startLevel = s.startLevel || 1
  setSeed(s.seed | 0)
  dirty = panelDirty = true
  return true
}

function remember() {
  frameos.remember('game', mode === 'play' || mode === 'pause' || mode === 'clear' ? snapshot() : null)
}

// --- the frame ---

function newScreen(app: any) {
  const pixelSize = Number(settings.pixelSize) || 0
  const right = holdOn ? [{ bit: A, glyph: 'rotr' }, { bit: C, glyph: 'hold' }] : [{ bit: B, glyph: 'rotl' }, { bit: A, glyph: 'rotr' }]
  layout(width, height, pixelSize, {
    left: { items: [{ bit: LEFT, glyph: 'left' }, { bit: RIGHT, glyph: 'right' }, { bit: UP, glyph: 'drop' }, { bit: DOWN, glyph: 'down' }], cross: true },
    right: { items: right },
    pauseBit: PAUSE,
    aspect: 0.85,
    name: 'BLOCK DROP',
  }, controlsOn(), round)
  cells = new Uint8Array(L.cols * L.rows)
  scores = readScores(app.state.scores)
  placeWell()
  redraw = true
}

function startGame() {
  board.fill(0)
  score = 0
  lines = 0
  startLevel = Math.max(1, Number(settings.startLevel) || 1)
  level = startLevel
  holdPiece = -1
  holdUsed = false
  gameSeed = (Date.now() ^ (Math.random() * 0x7fffffff)) | 0
  setSeed(gameSeed)
  bag = ''
  queue.length = 0
  while (queue.length < 3) queue.push(draw())
  clearing = 0
  pending = 0
  mode = 'play'
  modeSteps = 0
  nextPiece()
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

/** After a piece came to rest: rows to clear (flashing first, where frames are fast), then the next. */
function afterLock(app: any, full: number) {
  if (full < 0) {
    endGame(app)
    return
  }
  if (full && fast) {
    clearing = full
    mode = 'clear'
    modeSteps = 0
    return
  }
  if (full) clearRows(full)
  if (!nextPiece()) endGame(app)
}

function ensure(app: any, context: any, now: number) {
  const fresh = !cells
  if (!env(app, context, now, fresh) && !fresh) return
  const key = [width, height, settings.pixelSize, round, controlsOn(), high, holdOn, previews].join(':')
  if (key === screenKey || !(fresh || mode !== 'play')) return
  screenKey = key
  newScreen(app)
  fillPalette(palette, COLORS, DARK, high)
  if (fresh) {
    setSeed(Date.now() | 0)
    while (queue.length < 3) queue.push(draw())
    const kept = fast ? frameos.recall('game') : app.state.game
    if (kept && restoreGame(kept) && !kept.over) mode = fast ? 'pause' : 'play'
    else mode = 'title'
  }
  idleSince = now
  restartClock(now)
}

export function get(app: any, context: any) {
  const now = Date.now()
  ensure(app, context, now)
  const c = cells!
  if (fast) play(app, now)
  if (redraw) {
    redraw = false
    rect(c, L.cols, L.rows, 0, 0, L.cols, L.rows, UI.BAR)
    drawWellFrame()
    drawWell()
    drawPanel()
    drawHud(true)
    drawControls(c, fast ? held() : 0)
    if (mode !== 'play' && mode !== 'clear') card()
  } else {
    if (dirty) {
      dirty = false
      drawWell()
    }
    if (panelDirty) drawPanel()
    drawHud(false)
    updateControls(c, held())
  }
  animatePalette(now)
  if (!fast) {
    frameos.setNextSleep(3600)
  } else if (mode === 'title' || mode === 'pause' || mode === 'over') {
    frameos.setNextSleep(now - idleSince < 60000 ? 0.5 : 3600)
  } else {
    idleSince = now
  }
  return frameos.pixels(c, palette, { width: L.cols, height: L.rows, pixelSize: L.px })
}

function play(app: any, now: number) {
  const pressed = consume()
  const touched = input.touchStarted
  input.touchStarted = false
  const tx = input.touchX
  const ty = input.touchY
  if (mode === 'play' || mode === 'clear') {
    if (pressed & PAUSE || (touched && ty < L.hud.y + L.hud.h)) {
      mode = 'pause'
      redraw = true
      remember()
      return
    }
  } else if (mode === 'pause') {
    const k = touched ? cardKeyAt(tx, ty) : 0
    if (k === 2 || pressed & B) startGame()
    else if (k === 1 || (touched && !k) || pressed & (A | PAUSE | UP)) {
      mode = 'play'
      redraw = true
      restartClock(now)
    }
    return
  } else if (mode === 'title' || (mode === 'over' && modeSteps > 40)) {
    if (touched || pressed & (A | PAUSE | UP)) startGame()
    return
  }
  const heldBits = held()
  const steps = stepsDue(now)
  pending |= pressed
  let first = true
  for (let s = 0; s < steps; s++) {
    modeSteps++
    if (mode === 'clear') {
      dirty = true // the flashing rows
      if (modeSteps >= 20) {
        clearRows(clearing)
        clearing = 0
        mode = 'play'
        panelDirty = true
        if (!nextPiece()) {
          endGame(app)
          return
        }
      }
      continue
    }
    if (mode !== 'play') return
    const p = first ? pending : 0
    if (first) pending = 0
    first = false
    // Sideways: once on the press, then again and again while held.
    if (p & LEFT) { move(-1); dasLeft = 0 }
    else if (heldBits & LEFT) { if (++dasLeft >= 10 && (dasLeft - 10) % 2 === 0) move(-1) }
    if (p & RIGHT) { move(1); dasRight = 0 }
    else if (heldBits & RIGHT) { if (++dasRight >= 10 && (dasRight - 10) % 2 === 0) move(1) }
    if (p & A) turn(1)
    if (p & B) turn(-1)
    if (p & C) keep()
    if (p & UP) {
      const gy = ghostY()
      score += 2 * (gy - y)
      y = gy
      afterLock(app, lock())
      continue
    }
    // Falling: faster while Down is held.
    const soft = (heldBits & DOWN) !== 0
    const every = soft ? Math.min(2, gravity()) : gravity()
    if (++fallAcc >= every) {
      fallAcc = 0
      if (fits(piece, rot, x, y + 1)) {
        y++
        if (soft) score++
        dirty = true
        lockSteps = 0
      }
    }
    if (!fits(piece, rot, x, y + 1)) {
      if (++lockSteps >= 30) afterLock(app, lock())
    }
  }
  if (mode === 'play' && now - snapAt > 1000) {
    snapAt = now
    remember()
  }
}

/** E-paper: one press, one move. Nothing falls by itself. */
function slowStep(app: any, bits: number) {
  if (mode === 'title' || mode === 'over') {
    startGame()
    frameos.setState('game', snapshot())
    return
  }
  if (bits & PAUSE) return
  if (bits & LEFT) move(-1)
  if (bits & RIGHT) move(1)
  if (bits & A) turn(1)
  if (bits & B) turn(-1)
  if (bits & C) keep()
  if (bits & UP) {
    y = ghostY()
    afterLock(app, lock())
  } else if (bits & DOWN) {
    if (fits(piece, rot, x, y + 1)) y++
    else afterLock(app, lock())
  }
  if (mode === 'play') frameos.setState('game', snapshot())
  redraw = true
}

export function onEvent(app: any, context: any) {
  const event = context.event
  const payload = context.payload || {}
  if (event === 'close') {
    if (fast && (mode === 'play' || mode === 'clear')) {
      mode = 'pause'
      redraw = true
      remember()
    }
    releaseAll()
    return false
  }
  if (event === 'open') return true
  if (event === 'back' || event === 'forward') {
    if (!fast) return false
    if ((mode === 'play' || mode === 'clear') && event === 'back') {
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
    // E-paper. Buttons act when they are let go, so two pressed together (LEFT and RIGHT) can turn the
    // piece; a double press of Down drops it. A tap or a key acts at once.
    let bits = consume()
    if (event === 'gpio') {
      bits = 0
      if (payload.action === 'up' && input.combo) {
        const combo = input.combo
        input.combo = 0
        bits = (combo & LEFT) && (combo & RIGHT) ? A : combo
      }
    } else if (event === 'button') {
      const doubled = input.doubled
      input.doubled = 0
      // A double press of Down drops.
      bits = doubled & DOWN ? UP : 0
    }
    if (input.touchStarted) {
      input.touchStarted = false
      if (mode === 'title' || mode === 'over') bits |= A
    }
    if (!bits) return false
    slowStep(app, bits)
    return true
  }
  if (mode === 'play' || mode === 'clear') return event === 'pointerDown' || event === 'keyDown' || event === 'gpio'
  return event === 'pointerDown' || event === 'keyDown' || event === 'gpio' || event === 'button'
}
