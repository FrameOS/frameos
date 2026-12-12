// Brick breaker: keep the ball in play with the paddle and break every brick.
// Drawn a byte a cell in the 8-bit palette mode (frameos.pixels). The still
// picture (the background, the walls, the bricks, the HUD and the controls)
// is kept in `base`; what moves (balls, the paddle, falling capsules, laser
// shots, sparks) is drawn over it each frame, and put back from `base`
// before the next, so a frame writes a few hundred cells at most.
//
// Move the paddle by dragging anywhere on the play area, with the arrows on
// the screen, the arrow keys or A/D, or GPIO buttons. Lift the finger, press
// A, Space or Up to serve. Silver bricks take two hits, gold three, steel
// never breaks. Capsules fall from broken bricks: W wide paddle, M three
// balls, S slow ball, L laser (A fires), + an extra life.
import { rect, restore } from './gfx'
import { drawText } from './font'
import { L, layout, drawControls, updateControls, inPlay } from './layout'
import { UI, GAME, familyColors, FAMILY_DARK, fillPalette, mix } from './palette'
import { input, held, consume, takeEvent, setButtonMap, nameAction, releaseAll, LEFT, RIGHT, UP, A, B, PAUSE } from './input'
import { stepsDue, restartClock, setSeed, getSeed, rand, readSettings, highContrast, readScores, placeScore } from './core'
import { drawCard, cardKeyAt, scoreLines, drawHudBar, hudField, hudSlots, HUD } from './card'
import { levelRows } from './levels'

nameAction('fire', A)
nameAction('serve', A)
nameAction('start', A)

// --- the palette ---
const BG0 = GAME // four bands, top to bottom
const WALL = GAME + 4
const WALL_HI = GAME + 5
const WALL_LO = GAME + 6
const BRICK = GAME + 7 // six colors, three each: fill, light edge, dark edge
const SILVER = GAME + 25
const GOLD = GAME + 28
const STEEL = GAME + 31
const CRACK = GAME + 34
const PAD = GAME + 35
const PAD_HI = GAME + 36
const PAD_LO = GAME + 37
const PAD_END = GAME + 38
const PAD_GUN = GAME + 39
const BALL = GAME + 40
const BALL_LO = GAME + 41
const PILL = GAME + 42 // five kinds: wide, multi, slow, laser, life
const PILL_INK = GAME + 47
const PILL_EDGE = GAME + 48
const LASER = GAME + 49

const BRICK_COLORS = [0xff6b6b, 0xffa94d, 0xffd43b, 0x69db7c, 0x4dabf7, 0xb197fc]
const COLORS = familyColors(0x0e1230, 0x4dabf7, 0xffd43b).concat([
  0x10153a, 0x0e1333, 0x0c112d, 0x0a0e26, // the background's bands
  0x3b4a7a, 0x6070a8, 0x252f55, // walls
])
for (const color of BRICK_COLORS) COLORS.push(color, mix(color, 0xffffff, 110), mix(color, 0x000000, 110))
COLORS.push(0xb8c2d6, 0xeef2f8, 0x7a849a) // silver
COLORS.push(0xe8b730, 0xfff0a0, 0x9c7210) // gold
COLORS.push(0x5b6475, 0x8a93a6, 0x343a46) // steel
COLORS.push(0x1d2233) // crack
COLORS.push(0xd8dee9, 0xffffff, 0x8a93a6, 0xff6b6b, 0x4dabf7) // paddle
COLORS.push(0xffffff, 0xbfd6ff) // ball
COLORS.push(0x4dabf7, 0xb197fc, 0x69db7c, 0xff6b6b, 0xffd43b, 0x0e1230, 0xffffff) // capsules
COLORS.push(0xff8787) // laser
// High contrast: white field, black walls, paddle and ball; one-hit bricks white with black edges, the
// others black with white cracks.
const DARK = FAMILY_DARK.concat([0, 0, 0, 0, 1, 1, 1])
for (let i = 0; i < 6; i++) DARK.push(0, 1, 1)
DARK.push(1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1)

const SETTINGS = ['contrast', 'pixelSize', 'controls', 'buttons', 'speed', 'lives', 'powerups']
const DEFAULT_BUTTONS = 'LEFT=left, RIGHT=right, UP=fire, DOWN=fire, A=left, B=right, C=fire, D=pause, ' +
  'KEY0=left, KEY1=right, BOOT=fire, REFRESH=fire, OK=fire, ENTER=fire, SELECT=pause, primary=fire, next=right, prev=left, up=fire, down=fire, back=pause, menu=pause, refresh=fire'

// --- the screen ---
let cells: Uint8Array | null = null
let base = new Uint8Array(0)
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
let mode = 'title' // title, play, pause, lost, level, over
let modeSteps = 0
let redraw = true
let scores: number[] = []
let rank = -1
let idleSince = 0

// --- the field, in cells: the bricks' grid from (gx, gy), 12 x up to 10 bricks of bw x bh ---
const COLS = 12
const MAX_ROWS = 10
let fx = 0
let fy = 0
let fw = 0
let fh = 0
let wt = 2
let bw = 8
let bh = 3
let gx = 0
let gy = 0
const bricks = new Uint8Array(COLS * MAX_ROWS) // 0 none, 1-6 colors, 7-8 silver, 9-11 gold, 12 steel
let left = 0 // breakable bricks left

// --- what moves ---
let padX = 0 // the paddle's left edge
let padY = 0
let padW = 0
let padH = 2
let bs = 2 // the ball's size
const ballX = new Float64Array(3)
const ballY = new Float64Array(3)
const ballDX = new Float64Array(3) // direction, a unit vector
const ballDY = new Float64Array(3)
let balls = 0
let stuck = true // the ball waits on the paddle
let speed = 1 // cells a step
let speedUp = 1
const pillX = new Float64Array(4)
const pillY = new Float64Array(4)
const pillKind = new Int8Array(4)
let pills = 0
let pillW = 7
let pillH = 7
const shotX = new Float64Array(6)
const shotY = new Float64Array(6)
let shots = 0
const sparkX = new Float64Array(48)
const sparkY = new Float64Array(48)
const sparkVX = new Float64Array(48)
const sparkVY = new Float64Array(48)
const sparkLife = new Int16Array(48)
const sparkInk = new Uint8Array(48)
let wideLeft = 0
let slowLeft = 0
let laserLeft = 0
let fireCool = 0
let flash = 0

// --- the game ---
let level = 1
let score = 0
let lives = 3
let pool = 0 // the next capsule of the fixed pool
let gameSeed = 1
let snapAt = 0
let pending = 0 // presses not acted on yet: a frame can come before a step is due
const POOL = [0, 1, 2, 3, 0, 4, 1, 2, 0, 3, 1, 2] // wide, multi, slow, laser, life: the order they come in
const PILL_LETTERS = ['W', 'M', 'S', 'L', '+']

// What was drawn over `base` last frame: x, y, w, h each.
const drawn = new Int16Array(4 * 80)
let drawnCount = 0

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
  return true
}

function controlsOn(): boolean {
  const c = settings.controls || 'auto'
  if (c === 'off') return false
  if (c === 'on') return true
  return !(input.sawKeyboard && !input.sawTouch)
}

// --- the field ---

function placeField() {
  const p = L.play
  wt = Math.max(2, Math.round(p.w / 60))
  const innerW = p.w - 2 * wt - 2
  const innerH = p.h - wt - 1
  // Bricks no wider than the field is tall allows: a wide screen keeps a field you can see across.
  bw = Math.max(4, Math.min(Math.floor(innerW / COLS), Math.floor((innerH * 1.5) / COLS)))
  bh = Math.max(3, Math.round(bw * 0.5))
  fw = COLS * bw
  fx = p.x + ((p.w - fw) >> 1)
  fy = p.y + wt + 1
  fh = p.y + p.h - fy
  gx = fx
  gy = fy + 3 * bh
  padH = Math.max(2, Math.round(bw * 0.32))
  padY = fy + fh - padH - Math.max(3, bh)
  bs = Math.max(2, Math.round(bw / 3))
  pillW = Math.max(7, Math.round(bw * 0.9))
  pillH = 7
}

function loadLevel() {
  bricks.fill(0)
  const rows = levelRows(level)
  left = 0
  for (let r = 0; r < rows.length && r < MAX_ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const ch = rows[r][c]
      let v = 0
      if (ch >= 'a' && ch <= 'f') v = ch.charCodeAt(0) - 96
      else if (ch === '2') v = 7
      else if (ch === '3') v = 9
      else if (ch === '#') v = 12
      bricks[r * COLS + c] = v
      if (v && v !== 12) left++
    }
  }
}

function resetPaddle() {
  balls = 1
  stuck = true
  pills = 0
  shots = 0
  wideLeft = slowLeft = laserLeft = 0
  padW = Math.round(fw * 0.17)
  padX = fx + ((fw - padW) >> 1)
  speedUp = 1
  placeStuckBall()
}

function placeStuckBall() {
  ballX[0] = padX + (padW >> 1) - (bs >> 1)
  ballY[0] = padY - bs
}

function baseSpeed(): number {
  const factor = settings.speed === 'relaxed' ? 0.75 : settings.speed === 'fast' ? 1.3 : 1
  return (fh / 100) * factor * (1 + Math.min(0.3, (level - 1) * 0.03))
}

function launch() {
  stuck = false
  const angle = ((rand(41) - 20) * Math.PI) / 180
  ballDX[0] = Math.sin(angle)
  ballDY[0] = -Math.cos(angle)
}

// --- drawing the still picture into base ---

function bgRect(x: number, y: number, w: number, h: number) {
  // The background's four bands, darker toward the paddle.
  const cols = L.cols
  for (let yy = y; yy < y + h; yy++) {
    if (yy < 0 || yy >= L.rows) continue
    let band = (((yy - fy) * 4) / fh) | 0
    if (band < 0) band = 0
    if (band > 3) band = 3
    let x0 = x < 0 ? 0 : x
    let x1 = x + w > cols ? cols : x + w
    if (x1 > x0) base.fill(BG0 + band, yy * cols + x0, yy * cols + x1)
  }
}

/** Brick i into base, and into the cells. */
function drawBrick(i: number, toCells: boolean) {
  const cols = L.cols
  const rows = L.rows
  const c = i % COLS
  const r = (i / COLS) | 0
  const x = gx + c * bw
  const y = gy + r * bh
  const v = bricks[i]
  bgRect(x, y, bw, bh)
  if (v) {
    let fill = 0
    if (v <= 6) fill = BRICK + (v - 1) * 3
    else if (v <= 8) fill = SILVER
    else if (v <= 11) fill = GOLD
    else fill = STEEL
    const w = bw - 1
    const h = bh - 1
    rect(base, cols, rows, x, y, w, h, fill + 2)
    rect(base, cols, rows, x, y, w - 1, h - 1, fill + 1)
    if (w > 2 && h > 2) rect(base, cols, rows, x + 1, y + 1, w - 2, h - 2, fill)
    // Cracks: one for each hit taken.
    const damage = v === 8 ? 1 : v === 10 ? 1 : v === 11 ? 2 : 0
    for (let d = 0; d < damage; d++) {
      const cx = x + (((d + 1) * w) / (damage + 1)) | 0
      for (let k = 0; k < h; k++) {
        const xx = cx + ((k & 1) ? 1 : 0) - (d & 1)
        if (xx > x && xx < x + w - 1) base[(y + k) * cols + xx] = CRACK
      }
    }
    if (v === 12 && w >= 6) {
      // Rivets.
      base[(y + (h >> 1)) * cols + x + 1] = fill + 2
      base[(y + (h >> 1)) * cols + x + w - 2] = fill + 2
    }
  }
  if (toCells) restore(cells!, base, cols, rows, x, y, bw, bh)
}

function drawField() {
  const cols = L.cols
  const rows = L.rows
  const p = L.play
  rect(base, cols, rows, p.x, p.y, p.w, p.h, UI.BG)
  bgRect(fx, fy, fw, fh)
  // Walls: left, right, top.
  rect(base, cols, rows, fx - wt, fy - wt, wt, fh + wt, WALL)
  rect(base, cols, rows, fx + fw, fy - wt, wt, fh + wt, WALL)
  rect(base, cols, rows, fx - wt, fy - wt, fw + 2 * wt, wt, WALL)
  rect(base, cols, rows, fx - wt, fy - wt, fw + 2 * wt, 1, WALL_HI)
  rect(base, cols, rows, fx - wt, fy - wt, 1, fh + wt, WALL_HI)
  rect(base, cols, rows, fx + fw + wt - 1, fy - wt, 1, fh + wt, WALL_LO)
  for (let i = 0; i < COLS * MAX_ROWS; i++) if (bricks[i]) drawBrick(i, false)
}

// --- drawing what moves ---

function mark(x: number, y: number, w: number, h: number) {
  if (drawnCount >= 80) return
  const k = drawnCount++ * 4
  drawn[k] = x
  drawn[k + 1] = y
  drawn[k + 2] = w
  drawn[k + 3] = h
}

function eraseMoving() {
  const c = cells!
  for (let i = 0; i < drawnCount; i++) {
    const k = i * 4
    restore(c, base, L.cols, L.rows, drawn[k], drawn[k + 1], drawn[k + 2], drawn[k + 3])
  }
  drawnCount = 0
}

function drawMoving(c: Uint8Array) {
  const cols = L.cols
  const rows = L.rows
  // The paddle: light top, dark bottom, colored ends (cannons with the laser).
  const px = padX | 0
  rect(c, cols, rows, px, padY, padW, padH, PAD_LO)
  rect(c, cols, rows, px, padY, padW, padH - 1, PAD)
  rect(c, cols, rows, px + 1, padY, padW - 2, 1, PAD_HI)
  const end = Math.max(2, padW >> 3)
  const endInk = laserLeft > 0 ? PAD_GUN : PAD_END
  rect(c, cols, rows, px, padY, end, padH, endInk)
  rect(c, cols, rows, px + padW - end, padY, end, padH, endInk)
  if (laserLeft > 0) {
    rect(c, cols, rows, px, padY - 1, 1, 1, PAD_GUN)
    rect(c, cols, rows, px + padW - 1, padY - 1, 1, 1, PAD_GUN)
  }
  mark(px, padY - 1, padW, padH + 1)
  // Balls: round at three cells and up.
  for (let i = 0; i < balls; i++) {
    const x = ballX[i] | 0
    const y = ballY[i] | 0
    if (bs >= 3) {
      rect(c, cols, rows, x + 1, y, bs - 2, bs, BALL)
      rect(c, cols, rows, x, y + 1, bs, bs - 2, BALL)
      rect(c, cols, rows, x + bs - 2, y + bs - 2, 1, 1, BALL_LO)
    } else {
      rect(c, cols, rows, x, y, bs, bs, BALL)
    }
    mark(x, y, bs, bs)
  }
  // Capsules: a rounded pill with its letter.
  for (let i = 0; i < pills; i++) {
    const x = pillX[i] | 0
    const y = pillY[i] | 0
    rect(c, cols, rows, x + 1, y, pillW - 2, pillH, PILL_EDGE)
    rect(c, cols, rows, x, y + 1, pillW, pillH - 2, PILL_EDGE)
    rect(c, cols, rows, x + 1, y + 1, pillW - 2, pillH - 2, PILL + pillKind[i])
    const letter = PILL_LETTERS[pillKind[i]]
    drawText(c, cols, rows, letter, x + ((pillW - 3) >> 1), y + 1, 1, PILL_INK)
    mark(x, y, pillW, pillH)
  }
  for (let i = 0; i < shots; i++) {
    const x = shotX[i] | 0
    const y = shotY[i] | 0
    rect(c, cols, rows, x, y, 1, 3, LASER)
    mark(x, y, 1, 3)
  }
  for (let i = 0; i < 48; i++) {
    if (sparkLife[i] <= 0) continue
    const x = sparkX[i] | 0
    const y = sparkY[i] | 0
    if (x < fx || x >= fx + fw || y < fy || y >= fy + fh) continue
    c[y * cols + x] = sparkInk[i]
    mark(x, y, 1, 1)
  }
}

// --- the simulation ---

function brickAt(x: number, y: number): number {
  const c = Math.floor((x - gx) / bw)
  const r = Math.floor((y - gy) / bh)
  if (c < 0 || c >= COLS || r < 0 || r >= MAX_ROWS) return -1
  const i = r * COLS + c
  return bricks[i] ? i : -1
}

/** The first brick the box overlaps, or -1. */
function brickHit(x: number, y: number, w: number, h: number): number {
  let i = brickAt(x, y)
  if (i < 0) i = brickAt(x + w - 0.01, y)
  if (i < 0) i = brickAt(x, y + h - 0.01)
  if (i < 0) i = brickAt(x + w - 0.01, y + h - 0.01)
  return i
}

function hitBrick(i: number) {
  const v = bricks[i]
  if (v === 12) return // steel
  let next = 0
  if (v === 7) next = 8
  else if (v === 9) next = 10
  else if (v === 10) next = 11
  bricks[i] = next
  score += 5
  if (!next) {
    left--
    score += v <= 6 ? 10 : v <= 8 ? 30 : 60
    burst(i, v <= 6 ? BRICK + (v - 1) * 3 : v <= 8 ? SILVER : GOLD)
    // A capsule now and then, the next of the pool.
    if (settings.powerups !== 'off' && rand(100) < 16 && pills < 4) {
      const c = i % COLS
      const r = (i / COLS) | 0
      pillX[pills] = gx + c * bw + ((bw - pillW) >> 1)
      pillY[pills] = gy + r * bh
      pillKind[pills] = POOL[pool++ % POOL.length]
      pills++
    }
  }
  drawBrick(i, true)
}

function burst(i: number, ink: number) {
  const x = gx + (i % COLS) * bw + (bw >> 1)
  const y = gy + ((i / COLS) | 0) * bh + (bh >> 1)
  let made = 0
  for (let k = 0; k < 48 && made < 6; k++) {
    if (sparkLife[k] > 0) continue
    sparkX[k] = x + rand(bw) - (bw >> 1)
    sparkY[k] = y
    sparkVX[k] = (rand(21) - 10) / 20
    sparkVY[k] = -(rand(10) + 2) / 20
    sparkLife[k] = 20 + rand(15)
    sparkInk[k] = ink + rand(2)
    made++
  }
}

/** One step of ball i. False when it fell past the paddle. */
function moveBall(i: number): boolean {
  const v = speed * speedUp * (slowLeft > 0 ? 0.6 : 1)
  const n = Math.ceil(v / 0.5)
  const step = v / n
  for (let k = 0; k < n; k++) {
    // Across, then down: a brick in the way turns that direction back.
    let x = ballX[i] + ballDX[i] * step
    if (x < fx) {
      x = fx
      ballDX[i] = Math.abs(ballDX[i])
    } else if (x + bs > fx + fw) {
      x = fx + fw - bs
      ballDX[i] = -Math.abs(ballDX[i])
    } else {
      const b = brickHit(x, ballY[i], bs, bs)
      if (b >= 0) {
        ballDX[i] = -ballDX[i]
        x = ballX[i]
        hitBrick(b)
      }
    }
    ballX[i] = x
    let y = ballY[i] + ballDY[i] * step
    if (y < fy) {
      y = fy
      ballDY[i] = Math.abs(ballDY[i])
    } else {
      const b = brickHit(ballX[i], y, bs, bs)
      if (b >= 0) {
        ballDY[i] = -ballDY[i]
        y = ballY[i]
        hitBrick(b)
      }
    }
    // The paddle: where it lands on it sets the angle, up to 60 degrees from straight up.
    if (ballDY[i] > 0 && y + bs >= padY && ballY[i] + bs <= padY + 1 && x + bs > padX && x < padX + padW) {
      const rel = (x + bs / 2 - (padX + padW / 2)) / (padW / 2)
      const angle = (Math.max(-1, Math.min(1, rel)) * 60 * Math.PI) / 180
      ballDX[i] = Math.sin(angle)
      ballDY[i] = -Math.cos(angle)
      y = padY - bs
      speedUp = Math.min(1.5, speedUp + 0.015)
    }
    ballY[i] = y
    if (y > fy + fh) return false
  }
  // Never nearly flat: it would take forever to come back.
  if (Math.abs(ballDY[i]) < 0.25) {
    ballDY[i] = ballDY[i] < 0 ? -0.25 : 0.25
    ballDX[i] = ballDX[i] < 0 ? -0.968 : 0.968
  }
  return true
}

function catchPill(kind: number) {
  score += 25
  if (kind === 0) {
    if (wideLeft <= 0) {
      const grow = Math.round(fw * 0.26) - padW
      padX -= grow >> 1
      padW += grow
    }
    wideLeft = 15 * 60
  } else if (kind === 1) {
    // Two more balls from the first, a little to each side.
    for (let k = 0; k < 2 && balls < 3; k++) {
      const a = Math.atan2(ballDX[0], -ballDY[0]) + (k ? 0.45 : -0.45)
      ballX[balls] = ballX[0]
      ballY[balls] = ballY[0]
      ballDX[balls] = Math.sin(a)
      ballDY[balls] = -Math.abs(Math.cos(a))
      balls++
    }
  } else if (kind === 2) {
    slowLeft = 12 * 60
  } else if (kind === 3) {
    laserLeft = 12 * 60
  } else if (kind === 4) {
    lives = Math.min(6, lives + 1)
  }
}

function step(heldBits: number, pressed: number) {
  // The paddle: a finger on the play area puts its middle there; buttons and keys slide it.
  const speedPad = fw / 45
  if (input.touchDown && inPlay(input.touchX, input.touchY)) padX = input.touchX - padW / 2
  if (heldBits & LEFT) padX -= speedPad
  if (heldBits & RIGHT) padX += speedPad
  if (padX < fx) padX = fx
  if (padX + padW > fx + fw) padX = fx + fw - padW
  if (stuck) {
    placeStuckBall()
    if (pressed & (A | UP)) launch()
  } else if (pressed & (A | UP) && laserLeft > 0 && fireCool <= 0 && shots <= 4) {
    shotX[shots] = padX
    shotY[shots++] = padY - 3
    shotX[shots] = padX + padW - 1
    shotY[shots++] = padY - 3
    fireCool = 12
  }
  if (fireCool > 0) fireCool--
  if (wideLeft > 0 && --wideLeft === 0) {
    const shrink = padW - Math.round(fw * 0.17)
    padX += shrink >> 1
    padW -= shrink
  }
  if (slowLeft > 0) slowLeft--
  if (laserLeft > 0) laserLeft--
  if (flash > 0) flash--
  // Balls.
  if (!stuck) {
    for (let i = 0; i < balls; i++) {
      if (!moveBall(i)) {
        balls--
        ballX[i] = ballX[balls]
        ballY[i] = ballY[balls]
        ballDX[i] = ballDX[balls]
        ballDY[i] = ballDY[balls]
        i--
      }
    }
  }
  // Laser shots.
  for (let i = 0; i < shots; i++) {
    shotY[i] -= 3
    const b = brickHit(shotX[i], shotY[i], 1, 3)
    if (b >= 0 || shotY[i] < fy) {
      if (b >= 0) hitBrick(b)
      shots--
      shotX[i] = shotX[shots]
      shotY[i] = shotY[shots]
      i--
    }
  }
  // Capsules fall; the paddle catches them.
  for (let i = 0; i < pills; i++) {
    pillY[i] += fh / 300
    const caught = pillY[i] + pillH >= padY && pillY[i] <= padY + padH && pillX[i] + pillW > padX && pillX[i] < padX + padW
    if (caught || pillY[i] > fy + fh) {
      if (caught) catchPill(pillKind[i])
      pills--
      pillX[i] = pillX[pills]
      pillY[i] = pillY[pills]
      pillKind[i] = pillKind[pills]
      i--
    }
  }
  for (let i = 0; i < 48; i++) {
    if (sparkLife[i] <= 0) continue
    sparkLife[i]--
    sparkX[i] += sparkVX[i]
    sparkY[i] += sparkVY[i]
    sparkVY[i] += 0.04
  }
}

// --- HUD ---
let hudScore = -1
let hudLevel = -1
let hudLives = -1

function drawHud(force: boolean) {
  const c = cells!
  if (force) {
    drawHudBar(base)
    hudScore = hudLevel = hudLives = -1
    hudSlots('SCORE 000000', 'LEVEL 00', 'LIVES 0')
  }
  let changed = false
  if (score !== hudScore) {
    hudScore = score
    hudField(base, HUD.lx, HUD.lw, 'SCORE', String(score), false, HUD.ly)
    changed = true
  }
  if (level !== hudLevel) {
    hudLevel = level
    hudField(base, HUD.mx, HUD.mw, 'LEVEL', String(level), false, HUD.my)
    changed = true
  }
  if (lives !== hudLives) {
    hudLives = lives
    hudField(base, HUD.rx, HUD.rw, 'LIVES', String(lives), true, HUD.ry)
    changed = true
  }
  if (changed && !force) restore(c, base, L.cols, L.rows, L.hud.x, L.hud.y, L.hud.w, L.hud.h)
}

function animatePalette(now: number) {
  if (high) return
  palette[UI.CARD_BLINK] = (now / 500) & 1 ? COLORS[UI.CARD_INK] : COLORS[UI.CARD_DIM]
  palette[UI.CARD_HI] = mix(0xffd43b, 0xff6b9e, (now / 2) & 255)
  // A lost ball flashes the field red.
  for (let i = 0; i < 4; i++) palette[BG0 + i] = flash > 0 ? mix(COLORS[BG0 + i], 0x8a1f2c, flash * 12) : COLORS[BG0 + i]
  palette[LASER] = (now / 60) & 1 ? 0xff8787 : 0xffe066
  palette[PAD_GUN] = laserLeft > 0 && laserLeft < 120 && (now / 120) & 1 ? COLORS[PAD] : COLORS[PAD_GUN]
  const glint = (now >> 3) & 255
  palette[BALL] = slowLeft > 0 ? mix(0xffffff, 0x69db7c, glint) : 0xffffff
}

// --- cards ---

function card(full: boolean) {
  const lines: any[] = []
  if (!fast) {
    lines.push({ text: 'BRICK', scale: 4, ink: UI.CARD_TITLE })
    lines.push({ text: 'BREAKER', scale: 4, ink: UI.CARD_TITLE })
    lines.push({ text: '', gap: 3 })
    lines.push({ text: 'A REAL-TIME GAME', ink: UI.CARD_INK })
    lines.push({ text: 'FOR A FAST SCREEN: LCD OR HDMI', ink: UI.CARD_INK })
    lines.push({ text: '', gap: 3, optional: true })
    lines.push(...scoreLines(scores, -1))
  } else if (mode === 'title') {
    lines.push({ text: 'BRICK', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'BREAKER', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'BREAK THEM ALL', ink: UI.CARD_DIM, optional: true })
    lines.push({ text: '', gap: 3 })
    lines.push(...scoreLines(scores, -1))
    lines.push({ text: '', gap: 3, optional: true })
    lines.push({ text: 'TAP OR PRESS A TO START', ink: UI.CARD_BLINK })
    lines.push({ text: 'DRAG OR ARROWS MOVE  P PAUSES', ink: UI.CARD_DIM, optional: true })
  } else if (mode === 'pause') {
    lines.push({ text: 'PAUSED', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: '', gap: 2 })
    lines.push({ text: 'GO ON', key: 1 })
    lines.push({ text: 'NEW GAME', key: 2 })
  } else if (mode === 'level') {
    lines.push({ text: 'LEVEL ' + (level - 1), scale: 2, ink: UI.CARD_INK })
    lines.push({ text: 'CLEAR!', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'BONUS ' + 100 * (level - 1), ink: UI.CARD_DIM })
  } else if (mode === 'over') {
    lines.push({ text: 'GAME OVER', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'SCORE ' + score, scale: 2, ink: UI.CARD_INK })
    if (rank >= 0) lines.push({ text: rank === 0 ? 'NEW HIGH SCORE!' : 'A HIGH SCORE!', ink: UI.CARD_HI })
    lines.push({ text: '', gap: 2, optional: true })
    lines.push(...scoreLines(scores, rank))
    lines.push({ text: '', gap: 2, optional: true })
    lines.push({ text: 'TAP TO PLAY AGAIN', ink: UI.CARD_BLINK })
  }
  if (lines.length) drawCard(base, lines, full)
}

// --- keeping the game ---

function snapshot(): any {
  let b = ''
  for (let i = 0; i < bricks.length; i++) b += String.fromCharCode(65 + bricks[i])
  return { level, score, lives, pool, bricks: b, gameSeed, seed: getSeed() }
}

function restoreGame(s: any): boolean {
  if (!s || typeof s !== 'object' || typeof s.bricks !== 'string' || s.bricks.length !== bricks.length) return false
  level = s.level || 1
  score = s.score | 0
  lives = s.lives || 3
  pool = s.pool | 0
  gameSeed = s.gameSeed | 0
  setSeed(s.seed | 0)
  left = 0
  for (let i = 0; i < bricks.length; i++) {
    bricks[i] = s.bricks.charCodeAt(i) - 65
    if (bricks[i] && bricks[i] !== 12) left++
  }
  return true
}

function remember() {
  frameos.remember('game', mode === 'play' || mode === 'pause' || mode === 'lost' ? snapshot() : null)
}

// --- the frame ---

function newScreen(app: any) {
  const pixelSize = Number(settings.pixelSize) || 0
  layout(width, height, pixelSize, {
    left: { items: [{ bit: LEFT, glyph: 'left' }, { bit: RIGHT, glyph: 'right' }] },
    right: { items: [{ bit: A, glyph: ':A' }] },
    pauseBit: PAUSE,
    aspect: 1.1,
    name: 'BRICK BREAKER',
  }, fast && controlsOn(), round)
  cells = new Uint8Array(L.cols * L.rows)
  base = new Uint8Array(L.cols * L.rows)
  drawnCount = 0
  scores = readScores(app.state.scores)
  placeField()
  redraw = true
}

function startGame() {
  level = 1
  score = 0
  lives = Number(settings.lives) || 3
  pool = 0
  gameSeed = (Date.now() ^ (Math.random() * 0x7fffffff)) | 0
  setSeed(gameSeed)
  loadLevel()
  resetPaddle()
  speed = baseSpeed()
  mode = 'play'
  modeSteps = 0
  pending = 0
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
}

function ensure(app: any, context: any, now: number) {
  const fresh = !cells
  if (!env(app, context, now, fresh) && !fresh) return
  const key = [width, height, settings.pixelSize, round, fast && controlsOn(), high].join(':')
  if (key === screenKey || !(fresh || mode !== 'play')) return
  screenKey = key
  newScreen(app)
  fillPalette(palette, COLORS, DARK, high)
  if (fresh) {
    setSeed(Date.now() | 0)
    level = 1
    loadLevel()
    const kept = fast ? frameos.recall('game') : null
    if (kept && restoreGame(kept)) mode = 'pause'
    else mode = 'title'
  }
  resetPaddle()
  speed = baseSpeed()
  idleSince = now
  restartClock(now)
}

export function get(app: any, context: any) {
  const now = Date.now()
  ensure(app, context, now)
  const c = cells!
  if (!fast) {
    // E-paper: a title card, no game.
    redraw = false
    card(true)
    c.set(base)
    frameos.setNextSleep(3600)
    return frameos.pixels(c, palette, { width: L.cols, height: L.rows, pixelSize: L.px })
  }

  const pressed = consume()
  const touched = input.touchStarted
  const lifted = input.touchEnded
  input.touchStarted = false
  input.touchEnded = false
  const tx = input.touchX
  const ty = input.touchY
  if (mode === 'play' || mode === 'lost') {
    if (pressed & PAUSE || (touched && ty < L.hud.y + L.hud.h)) {
      mode = 'pause'
      redraw = true
      remember()
    } else if (lifted && stuck && mode === 'play' && inPlay(tx, ty)) {
      launch()
    }
  } else if (mode === 'pause') {
    const k = touched ? cardKeyAt(tx, ty) : 0
    if (k === 2 || pressed & B) startGame()
    else if (k === 1 || (touched && !k) || pressed & (A | PAUSE)) {
      mode = 'play'
      redraw = true
      restartClock(now)
    }
  } else if (mode === 'title' || (mode === 'over' && modeSteps > 40)) {
    if (touched || pressed & (A | PAUSE | UP)) startGame()
  }

  const heldBits = held()
  const steps = stepsDue(now)
  if (mode === 'play') pending |= pressed
  let firstStep = true
  for (let s = 0; s < steps; s++) {
    modeSteps++
    if (mode === 'play') {
      step(heldBits, firstStep ? pending : 0)
      if (firstStep) pending = 0
      firstStep = false
      if (!stuck && balls === 0) {
        lives--
        flash = 20
        if (lives <= 0) {
          endGame(app)
          break
        }
        mode = 'lost'
        modeSteps = 0
      } else if (left <= 0) {
        score += 100 * level
        level++
        mode = 'level'
        modeSteps = 0
        redraw = true
      }
    } else if (mode === 'lost') {
      if (flash > 0) flash--
      if (modeSteps > 45) {
        resetPaddle()
        mode = 'play'
      }
    } else if (mode === 'level') {
      if (modeSteps > 100) {
        loadLevel()
        resetPaddle()
        speed = baseSpeed()
        mode = 'play'
        redraw = true
        remember()
      }
    } else {
      break
    }
  }

  if (redraw) {
    redraw = false
    rect(base, L.cols, L.rows, 0, 0, L.cols, L.rows, UI.BAR)
    drawField()
    drawHud(true)
    drawControls(base, held())
    if (mode === 'pause') drawMoving(base)
    if (mode !== 'play' && mode !== 'lost') card(false)
    c.set(base)
    drawnCount = 0
  } else {
    drawHud(false)
    eraseMoving()
  }
  if (mode === 'play' || mode === 'lost') {
    drawMoving(c)
    updateControls(c, heldBits)
  }
  animatePalette(now)
  if (mode === 'play' && now - snapAt > 1000) {
    snapAt = now
    remember()
  }
  if (mode === 'title' || mode === 'pause' || mode === 'over') {
    frameos.setNextSleep(now - idleSince < 60000 ? 0.5 : 3600)
  } else {
    idleSince = now
  }
  return frameos.pixels(c, palette, { width: L.cols, height: L.rows, pixelSize: L.px })
}

export function onEvent(app: any, context: any) {
  const event = context.event
  const payload = context.payload || {}
  if (event === 'close') {
    if (mode === 'play' || mode === 'lost') {
      mode = 'pause'
      redraw = true
      remember()
    }
    releaseAll()
    return false
  }
  if (event === 'open') return true
  if (!fast) return false
  if (event === 'back' || event === 'forward') {
    if ((mode === 'play' || mode === 'lost') && event === 'back') {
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
  // While playing, the next frame comes by itself; a press wakes an idle card.
  if (mode === 'play' || mode === 'lost') return false
  return event === 'pointerDown' || event === 'keyDown' || event === 'gpio' || event === 'button'
}
