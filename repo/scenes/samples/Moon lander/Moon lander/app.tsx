// Moon lander: bring the lander down onto a flat pad, slowly and upright,
// before the fuel runs out. Drawn a byte a cell in the 8-bit palette mode
// (frameos.pixels): the sky, the stars, the ground (outlined with integer
// Bresenham lines) and the instruments are kept in `base`; the lander (one of
// sixteen headings worked out once), its flame and the debris of a crash are
// drawn over it each frame and put back before the next.
//
// Turn with the buttons on the screen, the arrow keys or A/D, or the frame's
// buttons; fire the engine by holding the boost button, Up, W or Space, or
// by holding a finger anywhere on the sky. Each landing pad says what it
// multiplies the landing's score by; the narrower, the more.
import { rect, restore, line } from './gfx'
import { drawText, textWidth } from './font'
import { L, layout, drawControls, updateControls, inPlay } from './layout'
import { UI, GAME, familyColors, FAMILY_DARK, fillPalette, mix } from './palette'
import { input, held, consume, takeEvent, setButtonMap, nameAction, releaseAll, LEFT, RIGHT, UP, A, B, PAUSE } from './input'
import { stepsDue, restartClock, setSeed, rand, readSettings, highContrast, readScores, placeScore } from './core'
import { drawCard, cardKeyAt, scoreLines, drawHudBar, hudField, hudSlots, HUD } from './card'
import { turnShip, BOX, HALF, FOOT_LEFT, FOOT_RIGHT } from './ship'

nameAction('thrust', A)
nameAction('boost', A)
nameAction('start', A)

// --- the palette ---
const SKY = GAME
const STAR = GAME + 1 // four, twinkling
const GROUND_A = GAME + 5
const GROUND_B = GAME + 6
const GROUND_EDGE = GAME + 7
const PAD = GAME + 8
const PAD_LIGHT = GAME + 9
const PAD_TEXT = GAME + 10
const HULL_EDGE = GAME + 11
const HULL = GAME + 12
const WINDOW = GAME + 13
const GLINT = GAME + 14
const GOLD_EDGE = GAME + 15
const GOLD = GAME + 16
const LEG = GAME + 17
const FOOT = GAME + 18
const FLAME = GAME + 19 // three, flickering
const INSTR = GAME + 22
const INSTR_OK = GAME + 23
const INSTR_BAD = GAME + 24
const INSTR_DIM = GAME + 25
const FUEL_BAR = GAME + 26
const FUEL_EMPTY = GAME + 27

const COLORS = familyColors(0x070a18, 0xffb347, 0xffb347).concat([
  0x070a18, 0xffffff, 0x9fb4ff, 0xffe9a8, 0x5d6b9a,
  0x3a3550, 0x2c283f, 0xb8b0d8,
  0x8ef0c0, 0x44ff99, 0xc8ffe0,
  0x6c7488, 0xdfe5f2, 0x2c6bd6, 0xbfe3ff, 0x9c6d10, 0xf2c14e, 0xb8bfcc, 0xffffff,
  0xffb347, 0xff6a3d, 0xfff1a8,
  0xb8c2e0, 0x6fe39b, 0xff6b6b, 0x67708a, 0xffb347, 0x2a2f45,
])
// High contrast: white sky, the ground a black-and-white checker under a black edge, the lander black
// with a white window.
const DARK = FAMILY_DARK.concat([0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0])

const SETTINGS = ['contrast', 'pixelSize', 'controls', 'buttons', 'difficulty']
const DEFAULT_BUTTONS = 'LEFT=left, RIGHT=right, UP=thrust, DOWN=thrust, A=left, B=right, C=thrust, D=pause, ' +
  'KEY0=left, KEY1=right, BOOT=thrust, REFRESH=thrust, OK=thrust, ENTER=thrust, SELECT=pause, primary=thrust, ' +
  'next=right, prev=left, up=thrust, down=thrust, back=pause, menu=pause, refresh=thrust'

// --- the screen ---
let cells: Uint8Array | null = null
let base = new Uint8Array(0)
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
let frameColor: any = true
let mode = 'title' // title, play, pause, landed, crash, over
let modeSteps = 0
let redraw = true
let scores: number[] = []
let rank = -1
let idleSince = 0
let ship: { frames: Uint8Array; bottom: Int8Array } | null = null

// --- the world: the play area, its ground as the top row of each column ---
let sx0 = 0 // the play area
let sy0 = 0
let sw = 0
let sh = 0
let ground = new Int16Array(0)
// Pads: up to three, each from x0 to x1 (inclusive) at row y, multiplying by `times`.
const padX0 = new Int16Array(3)
const padX1 = new Int16Array(3)
const padY = new Int16Array(3)
const padTimes = new Int8Array(3)
let pads = 0

// --- the lander ---
let x = 0 // its middle, in cells of the play area
let y = 0
let vx = 0 // cells a second
let vy = 0
let heading = 0 // 0 upright, to 15, clockwise
let turnWait = 0
let fuel = 100
let fuelFull = 100
let thrusting = false
let level = 1
let score = 0
let landers = 3
let gameSeed = 1
let lastMultiplier = 1
let lastPoints = 0
let snapAt = 0
let pending = 0

// Debris after a crash.
const bitX = new Float64Array(28)
const bitY = new Float64Array(28)
const bitVX = new Float64Array(28)
const bitVY = new Float64Array(28)
const bitInk = new Uint8Array(28)
let bits = 0

// What was drawn over `base` last frame.
const drawn = new Int16Array(4 * 40)
let drawnCount = 0

const SIN = new Float64Array(16)
const COS = new Float64Array(16)
for (let k = 0; k < 16; k++) {
  SIN[k] = Math.sin((k * Math.PI) / 8)
  COS[k] = Math.cos((k * Math.PI) / 8)
}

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

function difficulty(): number {
  return settings.difficulty === 'easy' ? 0.8 : settings.difficulty === 'hard' ? 1.25 : 1
}

/** Gravity in cells a second a second: more with every level. */
function gravity(): number {
  return 2.4 * difficulty() * Math.min(1.8, 1 + (level - 1) * 0.08)
}

// --- the ground ---

function makeGround() {
  setSeed(gameSeed + level * 7919)
  ground = new Int16Array(sw)
  const top = Math.round(sh * 0.45)
  const bottom = sh - 3
  // The pads first: one to three, narrower ones count more.
  pads = 1 + rand(3)
  const widths = [26, 19, 14] // x2, x3, x5, in cells (the lander is 11 wide)
  const times = [2, 3, 5]
  let placed = 0
  for (let tries = 0; tries < 40 && placed < pads; tries++) {
    const kind = placed === 0 ? rand(3) : rand(3)
    const w = Math.min(widths[kind], (sw / 4) | 0)
    const x0 = 4 + rand(Math.max(1, sw - w - 8))
    let clear = true
    for (let i = 0; i < placed; i++) if (x0 < padX1[i] + 8 && x0 + w > padX0[i] - 8) clear = false
    if (!clear) continue
    padX0[placed] = x0
    padX1[placed] = x0 + w - 1
    padY[placed] = top + 6 + rand(Math.max(1, bottom - top - 12))
    padTimes[placed] = times[kind]
    placed++
  }
  pads = placed
  // The rest: points every few cells, jagged, joined by straight lines.
  const stepX = Math.max(4, (sw / 28) | 0)
  let prevX = 0
  let prevY = top + rand(bottom - top)
  for (let px = 0; px <= sw; ) {
    // A pad: flat across it.
    let pad = -1
    for (let i = 0; i < pads; i++) if (px >= padX0[i] - stepX && px <= padX1[i]) pad = i
    let nx = 0
    let ny = 0
    if (pad >= 0 && px < padX0[pad]) {
      nx = padX0[pad]
      ny = padY[pad]
    } else if (pad >= 0) {
      nx = padX1[pad]
      ny = padY[pad]
    } else {
      nx = Math.min(sw, px + stepX + rand(stepX))
      const jag = rand(3) === 0 ? 14 : 6
      ny = Math.max(top, Math.min(bottom, prevY + rand(2 * jag + 1) - jag))
    }
    for (let gx = prevX; gx <= nx && gx < sw; gx++) {
      ground[gx] = nx === prevX ? ny : prevY + Math.round(((ny - prevY) * (gx - prevX)) / (nx - prevX))
    }
    prevX = nx
    prevY = ny
    px = nx === px ? px + 1 : nx
  }
  for (let i = 0; i < pads; i++) for (let gx = padX0[i]; gx <= padX1[i]; gx++) ground[gx] = padY[i]
}

function drawWorld() {
  const cols = L.cols
  const rows = L.rows
  rect(base, cols, rows, sx0, sy0, sw, sh, SKY)
  // Stars: a fixed scatter, each one of four twinkling colors.
  setSeed(gameSeed * 3 + 1)
  const count = (sw * sh) / 90
  for (let i = 0; i < count; i++) {
    const sxx = rand(sw)
    const syy = rand(sh)
    if (syy < ground[sxx] - 2) base[(sy0 + syy) * cols + sx0 + sxx] = STAR + (i & 3)
  }
  // The ground: a checker of two shades below the edge.
  for (let gx = 0; gx < sw; gx++) {
    const from = ground[gx]
    for (let gy = from; gy < sh; gy++) base[(sy0 + gy) * cols + sx0 + gx] = ((gx + gy) & 1) ? GROUND_A : GROUND_B
  }
  // The edge, as lines between neighboring columns.
  for (let gx = 0; gx < sw - 1; gx++) line(base, cols, rows, sx0 + gx, sy0 + ground[gx], sx0 + gx + 1, sy0 + ground[gx + 1], GROUND_EDGE)
  // Pads: two rows thick, lights at their ends, the multiplier under them.
  for (let i = 0; i < pads; i++) {
    const px0 = sx0 + padX0[i]
    const pw = padX1[i] - padX0[i] + 1
    const py = sy0 + padY[i]
    rect(base, cols, rows, px0, py, pw, 2, PAD)
    base[(py - 1) * cols + px0] = PAD_LIGHT
    base[(py - 1) * cols + px0 + pw - 1] = PAD_LIGHT
    const label = 'X' + padTimes[i]
    const lw = textWidth(label, 1)
    if (py + 9 < sy0 + sh) {
      rect(base, cols, rows, px0 + ((pw - lw) >> 1) - 1, py + 3, lw + 2, 7, GROUND_B)
      drawText(base, cols, rows, label, px0 + ((pw - lw) >> 1), py + 4, 1, PAD_TEXT)
    }
  }
  setSeed(gameSeed + level * 104729)
}

// --- the instruments: drawn into base when they change, ten times a second at most ---
let shownAlt = -999
let shownH = -999
let shownV = -999
let shownFuel = -1
let instrAt = 0

function altitude(): number {
  const col = ((x | 0) % sw + sw) % sw
  return Math.max(0, ground[col] - (y + HALF - 2))
}

function drawInstruments(force: boolean) {
  const cols = L.cols
  const rows = L.rows
  const ts = L.ts
  const alt = Math.round(altitude() * 2)
  const h = Math.round(vx * 2)
  const v = Math.round(vy * 2)
  const f = Math.round((fuel * 100) / fuelFull)
  if (!force && alt === shownAlt && h === shownH && v === shownV && f === shownFuel) return
  shownAlt = alt
  shownH = h
  shownV = v
  shownFuel = f
  const ix = sx0 + 2 * ts
  const iy = sy0 + 2 * ts
  const lineH = 7 * ts
  const labelW = textWidth('FUEL ', ts)
  const boxW = labelW + textWidth('-000', ts) + 2 * ts
  restoreSky(ix - ts, iy - ts, boxW + 2 * ts, 4 * lineH + ts)
  const safeH = Math.abs(vx) <= safeVX()
  const safeV = vy <= safeVY()
  drawText(base, cols, rows, 'ALT', ix, iy, ts, INSTR_DIM)
  drawText(base, cols, rows, String(alt), ix + labelW, iy, ts, INSTR)
  drawText(base, cols, rows, 'HOR', ix, iy + lineH, ts, INSTR_DIM)
  drawText(base, cols, rows, (h > 0 ? '>' : h < 0 ? '<' : '') + Math.abs(h), ix + labelW, iy + lineH, ts, safeH ? INSTR_OK : INSTR_BAD)
  drawText(base, cols, rows, 'VER', ix, iy + 2 * lineH, ts, INSTR_DIM)
  drawText(base, cols, rows, String(v), ix + labelW, iy + 2 * lineH, ts, safeV ? INSTR_OK : INSTR_BAD)
  drawText(base, cols, rows, 'FUEL', ix, iy + 3 * lineH, ts, INSTR_DIM)
  const barW = textWidth('-000', ts)
  rect(base, cols, rows, ix + labelW, iy + 3 * lineH, barW, 5 * ts, FUEL_EMPTY)
  rect(base, cols, rows, ix + labelW, iy + 3 * lineH, Math.round((barW * f) / 100), 5 * ts, f < 20 ? INSTR_BAD : FUEL_BAR)
  if (cells) restore(cells, base, cols, rows, ix - ts, iy - ts, boxW + 2 * ts, 4 * lineH + ts)
}

/** The sky again over a box of the instruments: the stars stay where they were. */
function restoreSky(rx: number, ry: number, rw: number, rh: number) {
  const cols = L.cols
  for (let yy = ry; yy < ry + rh; yy++) {
    for (let xx = rx; xx < rx + rw; xx++) {
      const i = yy * cols + xx
      const v = base[i]
      if (v < STAR || v > STAR + 3) base[i] = SKY
    }
  }
}

function safeVX(): number {
  return 1.6 / difficulty()
}

function safeVY(): number {
  return 2.6 / difficulty()
}

// --- the HUD ---
let hudScore = -1
let hudLevel = -1
let hudLanders = -1

function drawHud(force: boolean) {
  if (force) {
    drawHudBar(base)
    hudScore = hudLevel = hudLanders = -1
    hudSlots('SCORE 00000', 'LEVEL 00', 'SHIPS 0')
  }
  let changed = false
  if (score !== hudScore) {
    hudScore = score
    hudField(base, HUD.lx, HUD.lw, 'SCORE', String(score))
    changed = true
  }
  if (level !== hudLevel) {
    hudLevel = level
    hudField(base, HUD.mx, HUD.mw, 'LEVEL', String(level))
    changed = true
  }
  if (landers !== hudLanders) {
    hudLanders = landers
    hudField(base, HUD.rx, HUD.rw, 'SHIPS', String(landers), true)
    changed = true
  }
  if (changed && !force && cells) restore(cells, base, L.cols, L.rows, L.hud.x, L.hud.y, L.hud.w, L.hud.h)
}

// --- what moves ---

function mark(mx: number, my: number, mw: number, mh: number) {
  if (drawnCount >= 40) return
  const k = drawnCount++ * 4
  drawn[k] = mx
  drawn[k + 1] = my
  drawn[k + 2] = mw
  drawn[k + 3] = mh
}

function eraseMoving() {
  for (let i = 0; i < drawnCount; i++) {
    const k = i * 4
    restore(cells!, base, L.cols, L.rows, drawn[k], drawn[k + 1], drawn[k + 2], drawn[k + 3])
  }
  drawnCount = 0
}

/** Puts a cell of the play area into `c`, if it is in the sky or on the ground (not over the HUD). */
function plot(c: Uint8Array, px: number, py: number, v: number) {
  if (px < 0 || py < 0 || px >= sw || py >= sh) return
  c[(sy0 + py) * L.cols + sx0 + px] = v
}

function drawMoving(c: Uint8Array) {
  const cols = L.cols
  if (mode === 'crash' || (mode === 'over' && bits)) {
    for (let i = 0; i < bits; i++) {
      plot(c, bitX[i] | 0, bitY[i] | 0, bitInk[i])
      mark(sx0 + (bitX[i] | 0), sy0 + (bitY[i] | 0), 1, 1)
    }
    return
  }
  const left = Math.round(x) - HALF
  const top = Math.round(y) - HALF
  const frames = ship!.frames
  const at = heading * BOX * BOX
  // The lander, clipped to the play area.
  for (let j = 0; j < BOX; j++) {
    const py = top + j
    if (py < 0 || py >= sh) continue
    const row = (sy0 + py) * cols
    for (let i = 0; i < BOX; i++) {
      const v = frames[at + j * BOX + i]
      if (!v) continue
      const px = left + i
      if (px >= 0 && px < sw) c[row + sx0 + px] = v
    }
  }
  mark(sx0 + Math.max(0, left), sy0 + Math.max(0, top), BOX, BOX)
  if (top + BOX <= 0) {
    // Above the sky: a mark at the top edge where it is.
    const px = Math.max(0, Math.min(sw - 3, Math.round(x) - 1))
    for (let i = 0; i < 3; i++) plot(c, px + i, 0, INSTR_BAD)
    plot(c, px + 1, 1, INSTR_BAD)
    mark(sx0 + px, sy0, 3, 2)
  }
  if (thrusting && mode === 'play') {
    // The flame: out of the bottom, along the heading, a flickering length.
    const length = 4 + rand(5)
    const dx = -SIN[heading]
    const dy = COS[heading]
    const sideX = COS[heading]
    const sideY = SIN[heading]
    for (let k = 0; k < length; k++) {
      const d = 6 + k
      const fx = x + dx * d
      const fy = y + dy * d
      const spread = k < 3 ? 1 : 0
      for (let s = -spread; s <= spread; s++) {
        const px = Math.round(fx + sideX * s)
        const py = Math.round(fy + sideY * s)
        plot(c, px, py, FLAME + ((k + s + 3) % 3))
        mark(sx0 + px, sy0 + py, 1, 1)
      }
    }
  }
}

// --- flying ---

function newDescent() {
  x = sw * (0.2 + rand(60) / 100)
  y = HALF + 2
  vx = (rand(2) ? 1 : -1) * (1.5 + rand(30) / 10) / difficulty()
  vy = 0
  heading = 0
  fuelFull = Math.max(40, Math.round((110 - (level - 1) * 6) / difficulty()))
  fuel = fuelFull
  thrusting = false
  bits = 0
  shownAlt = -999
}

/** Whether the lander touches the ground now. */
function touching(): boolean {
  const bottom = ship!.bottom
  const left = Math.round(x) - HALF
  const top = Math.round(y) - HALF
  for (let i = 0; i < BOX; i++) {
    const b = bottom[heading * BOX + i]
    if (b < 0) continue
    const col = ((left + i) % sw + sw) % sw
    if (top + b >= ground[col]) return true
  }
  return false
}

/** On the ground: landed (on a pad, upright, slow) or crashed. */
function touchdown(): boolean {
  const cx = Math.round(x)
  let pad = -1
  for (let i = 0; i < pads; i++) if (cx + FOOT_LEFT >= padX0[i] && cx + FOOT_RIGHT <= padX1[i]) pad = i
  const ok = pad >= 0 && heading === 0 && Math.abs(vx) <= safeVX() && vy <= safeVY()
  if (ok) {
    y = padY[pad] - (ship!.bottom[HALF + FOOT_LEFT] - HALF) - 1
    lastMultiplier = padTimes[pad]
    lastPoints = (50 + Math.round((fuel * 100) / fuelFull)) * lastMultiplier * (1 + ((level - 1) >> 1))
    score += lastPoints
  }
  return ok
}

function crash() {
  // The lander in pieces: its cells fly apart.
  bits = 0
  const frames = ship!.frames
  const at = heading * BOX * BOX
  for (let k = 0; k < 400 && bits < 28; k++) {
    const i = rand(BOX * BOX)
    const v = frames[at + i]
    if (!v) continue
    bitX[bits] = x - HALF + (i % BOX)
    bitY[bits] = y - HALF + ((i / BOX) | 0)
    bitVX[bits] = (rand(41) - 20) / 14 + vx / 30
    bitVY[bits] = -(rand(30) + 8) / 14
    bitInk[bits] = rand(3) === 0 ? FLAME + rand(3) : v
    bits++
  }
}

function step(heldBits: number, pressed: number) {
  const dt = 1 / 60
  // Turning: a step on the press, then one every seventh step while held.
  const turn = (pressed & LEFT ? -1 : 0) + (pressed & RIGHT ? 1 : 0)
  if (turn) {
    heading = (heading + turn + 16) & 15
    turnWait = 12
  } else if (heldBits & (LEFT | RIGHT)) {
    if (--turnWait <= 0) {
      heading = (heading + (heldBits & LEFT ? -1 : 1) + 16) & 15
      turnWait = 6
    }
  }
  const touchThrust = input.touchDown && inPlay(input.touchX, input.touchY)
  thrusting = fuel > 0 && ((heldBits & (A | UP)) !== 0 || touchThrust)
  const g = gravity()
  vy += g * dt
  if (thrusting) {
    const power = g * 2.3
    vx += SIN[heading] * power * dt
    vy -= COS[heading] * power * dt
    fuel = Math.max(0, fuel - 7 * dt)
  }
  x += vx * dt
  y += vy * dt
  if (x < 0) x += sw
  if (x >= sw) x -= sw
  if (y < -40) {
    y = -40
    vy = Math.max(0, vy)
  }
}

// --- cards ---

function card(full: boolean) {
  const lines: any[] = []
  if (!fast) {
    lines.push({ text: 'MOON', scale: 4, ink: UI.CARD_TITLE })
    lines.push({ text: 'LANDER', scale: 4, ink: UI.CARD_TITLE })
    lines.push({ text: '', gap: 3 })
    lines.push({ text: 'A REAL-TIME GAME', ink: UI.CARD_INK })
    lines.push({ text: 'FOR A FAST SCREEN: LCD OR HDMI', ink: UI.CARD_INK })
    lines.push({ text: '', gap: 3, optional: true })
    lines.push(...scoreLines(scores, -1))
  } else if (mode === 'title') {
    lines.push({ text: 'MOON', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'LANDER', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'DOWN ON A PAD: SLOW AND UPRIGHT', ink: UI.CARD_DIM, optional: true })
    lines.push({ text: '', gap: 3 })
    lines.push(...scoreLines(scores, -1))
    lines.push({ text: '', gap: 3, optional: true })
    lines.push({ text: 'TAP OR PRESS A TO START', ink: UI.CARD_BLINK })
    lines.push({ text: 'ARROWS TURN  UP OR SPACE: ENGINE', ink: UI.CARD_DIM, optional: true })
  } else if (mode === 'pause') {
    lines.push({ text: 'PAUSED', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: '', gap: 2 })
    lines.push({ text: 'GO ON', key: 1 })
    lines.push({ text: 'NEW GAME', key: 2 })
  } else if (mode === 'landed') {
    lines.push({ text: 'LANDED!', scale: 3, ink: UI.CARD_TITLE })
    lines.push({ text: 'PAD X' + lastMultiplier + '  +' + lastPoints, scale: 2, ink: UI.CARD_INK })
    lines.push({ text: 'NEXT: LEVEL ' + (level + 1), ink: UI.CARD_DIM })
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

function animatePalette(now: number) {
  if (high) return
  // Stars twinkle, the pads' lights blink, the flame flickers.
  for (let i = 0; i < 4; i++) {
    const t = ((now >> 3) + i * 64) & 255
    palette[STAR + i] = mix(COLORS[STAR + i], COLORS[SKY], t < 128 ? t : 255 - t)
  }
  palette[PAD_LIGHT] = (now / 400) & 1 ? 0x44ff99 : 0x0f5a35
  palette[FLAME] = rand(2) ? 0xffb347 : 0xffd27a
  palette[FLAME + 1] = rand(2) ? 0xff6a3d : 0xff8f4a
  palette[UI.CARD_BLINK] = (now / 500) & 1 ? COLORS[UI.CARD_INK] : COLORS[UI.CARD_DIM]
  palette[UI.CARD_HI] = mix(0xffb347, 0xff6b9e, (now / 2) & 255)
  // A crash lights the sky for a moment.
  palette[SKY] = mode === 'crash' && modeSteps < 10 ? mix(0x070a18, 0xff6a3d, 160 - modeSteps * 16) : COLORS[SKY]
}

// --- keeping the game ---

function remember() {
  frameos.remember('game', mode === 'play' || mode === 'pause' || mode === 'crash' || mode === 'landed'
    ? { level, score, landers, gameSeed } : null)
}

// --- the frame ---

function newScreen(app: any) {
  const pixelSize = Number(settings.pixelSize) || 0
  layout(width, height, pixelSize, {
    left: { items: [{ bit: LEFT, glyph: 'rotl' }, { bit: RIGHT, glyph: 'rotr' }] },
    right: { items: [{ bit: A, glyph: 'boost' }] },
    pauseBit: PAUSE,
    name: 'MOON LANDER',
    hud: ['SCORE 00000', 'LEVEL 00', 'SHIPS 0'],
  }, fast && controlsOn(), round)
  cells = new Uint8Array(L.cols * L.rows)
  base = new Uint8Array(L.cols * L.rows)
  drawnCount = 0
  scores = readScores(app.state.scores)
  sx0 = L.play.x
  sy0 = L.play.y
  sw = L.play.w
  sh = L.play.h
  if (!ship) {
    ship = turnShip([HULL_EDGE, HULL, WINDOW, GLINT, GOLD_EDGE, GOLD, LEG, FOOT])
  }
  redraw = true
}

function startGame() {
  level = 1
  score = 0
  landers = 3
  gameSeed = (Date.now() ^ (Math.random() * 0x7fffffff)) | 0
  makeGround()
  newDescent()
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
  const key = [width, height, settings.pixelSize, fast && controlsOn(), high, round].join(':')
  if (key === screenKey || !(fresh || mode !== 'play')) return
  screenKey = key
  newScreen(app)
  fillPalette(palette, COLORS, DARK, high)
  if (fresh) {
    const kept = fast ? frameos.recall('game') : null
    if (kept && typeof kept === 'object' && kept.level) {
      level = kept.level
      score = kept.score | 0
      landers = kept.landers || 3
      gameSeed = kept.gameSeed | 0
      mode = 'pause'
    } else {
      gameSeed = 7
      mode = 'title'
    }
  }
  makeGround()
  newDescent()
  idleSince = now
  restartClock(now)
}

export function get(app: any, context: any) {
  const now = Date.now()
  ensure(app, context, now)
  const c = cells!
  if (!fast) {
    card(true)
    c.set(base)
    frameos.setNextSleep(3600)
    return frameos.pixels(c, palette, { width: L.cols, height: L.rows, pixelSize: L.px })
  }

  const pressed = consume()
  const touched = input.touchStarted
  input.touchStarted = false
  const tx = input.touchX
  const ty = input.touchY
  if (mode === 'play' || mode === 'crash') {
    if (pressed & PAUSE || (touched && ty < L.hud.y + L.hud.h)) {
      mode = 'pause'
      redraw = true
      remember()
    }
  } else if (mode === 'pause') {
    const k = touched ? cardKeyAt(tx, ty) : 0
    if (k === 2 || pressed & B) startGame()
    else if (k === 1 || (touched && !k) || pressed & (A | PAUSE)) {
      mode = 'play'
      redraw = true
      restartClock(now)
      releaseAll()
    }
  } else if (mode === 'title' || (mode === 'over' && modeSteps > 40)) {
    if (touched || pressed & (A | PAUSE | UP)) startGame()
  }

  const heldBits = held()
  const steps = stepsDue(now)
  if (mode === 'play') pending |= pressed
  for (let s = 0; s < steps; s++) {
    modeSteps++
    if (mode === 'play') {
      step(heldBits, pending)
      pending = 0
      if (touching()) {
        if (touchdown()) {
          mode = 'landed'
          thrusting = false
          redraw = true
        } else {
          landers--
          crash()
          mode = 'crash'
        }
        modeSteps = 0
        remember()
      }
    } else if (mode === 'crash') {
      for (let i = 0; i < bits; i++) {
        bitVY[i] += gravity() / 60
        bitX[i] += bitVX[i]
        bitY[i] += bitVY[i]
        const col = ((bitX[i] | 0) % sw + sw) % sw
        if (bitY[i] >= ground[col] - 1) {
          bitY[i] = ground[col] - 1
          bitVX[i] *= 0.5
          bitVY[i] = -bitVY[i] * 0.3
        }
      }
      if (modeSteps > 100) {
        if (landers <= 0) {
          endGame(app)
        } else {
          newDescent()
          mode = 'play'
          redraw = true
        }
        break
      }
    } else if (mode === 'landed') {
      if (modeSteps > 120) {
        level++
        makeGround()
        newDescent()
        mode = 'play'
        redraw = true
        remember()
        break
      }
    } else {
      break
    }
  }

  if (redraw) {
    redraw = false
    rect(base, L.cols, L.rows, 0, 0, L.cols, L.rows, UI.BAR)
    drawWorld()
    // No instruments under the title card: they would show beside it.
    if (mode !== 'title') drawInstruments(true)
    drawHud(true)
    drawControls(base, held())
    if (mode === 'landed' || mode === 'pause') drawMoving(base)
    if (mode !== 'play' && mode !== 'crash') card(false)
    drawnCount = 0
    c.set(base)
  } else {
    eraseMoving()
    drawHud(false)
    if (mode === 'play' && now - instrAt > 100) {
      instrAt = now
      drawInstruments(false)
    }
  }
  if (mode === 'play' || mode === 'crash') {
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
    if (mode === 'play' || mode === 'crash') {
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
  if (mode === 'play' || mode === 'crash') return false
  return event === 'pointerDown' || event === 'keyDown' || event === 'gpio' || event === 'button'
}
