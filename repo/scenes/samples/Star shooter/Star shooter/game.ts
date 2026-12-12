// Star shooter's game: the field, the ship, the waves, every pool of shots,
// bullets, sparks and power-ups, and drawing them. Everything moves in fixed
// steps of 1/60 s. Each frame puts back what moving things covered (from the
// background layer, the stars), runs the steps and draws them again, so the
// panel only rewrites the cells that changed.
import { blit, clip, fill, restore, target, text, textCenter, textWidth, title, unblit } from './gfx'
import { A, B, DOWN, LEFT, RIGHT, UP } from './input'
import { UI_SHADOW, UI_TITLE, rfloat, rint } from './ui'
import {
  BAR, BAR_BACK, BARGE, BOMB_S, BULLET_S, CAPSULES, DART_S, FAR, FAR_P, HUD, HUD_DIM, HUD_TEXT, KESTREL, LIFE_S,
  MID, MID_P, MOTH_A, MOTH_B, NEAR, NEAR_P, POD_S, RING, SHELL_GUARD, SHELL_S, SHOT_S, SPACE, SPARK, FLASH,
} from './art'

// --- the field ------------------------------------------------------------------

let cells: Uint8Array = new Uint8Array(1)
let bg: Uint8Array = new Uint8Array(1)
let cols = 1
let rows = 1
/** The field (where things fly) and the score strip above it, in cells. */
let FX = 0
let FY = 0
let FW = 1
let FH = 1
let HY = 0
let HH = 0
let canMoveUp = false

/** Lays the game out: the score strip at the top of the play area, the field below. */
export function setField(c: Uint8Array, layer: Uint8Array, gridCols: number, gridRows: number,
    x: number, y: number, w: number, h: number, upDown: boolean) {
  cells = c
  bg = layer
  cols = gridCols
  rows = gridRows
  HH = 7
  HY = y
  FX = x
  FY = y + HH
  FW = w
  FH = h - HH
  canMoveUp = upDown
  FIELD[0] = FX
  FIELD[1] = FY
  FIELD[2] = FW
  FIELD[3] = FH
  makeStars()
}

/** The field's x, y, width and height, for the screens drawn over it. */
export const FIELD = new Int16Array(4)

// --- the stars ------------------------------------------------------------------

// Columns with stars carry a layer's range of indexes down their length, so
// one bright entry walking through the range falls down every such column.
function starCell(x: number, y: number): number {
  const h = ((x * 73856093) ^ (x * 19349663 >>> 7)) >>> 0
  const layer = h % 23
  const off = (h >>> 8) & 255
  if (layer < 3) return FAR + ((y + off) % FAR_P)
  if (layer < 5) return MID + ((y + off) % MID_P)
  if (layer < 6) return NEAR + ((y + off) % NEAR_P)
  return SPACE
}

function makeStars() {
  bg.fill(SPACE)
  for (let x = 0; x < FW; x++) {
    if (starCell(x, 0) === SPACE && starCell(x, 1) === SPACE) continue
    for (let y = 0; y < FH; y++) bg[(FY + y) * cols + FX + x] = starCell(x, y)
  }
}

/** Puts the stars back over a rectangle of the field, in the layer and the cells. */
function clearLayer(x: number, y: number, w: number, h: number) {
  for (let yy = y; yy < y + h; yy++) {
    if (yy < FY || yy >= FY + FH) continue
    for (let xx = x; xx < x + w; xx++) {
      if (xx < FX || xx >= FX + FW) continue
      bg[yy * cols + xx] = starCell(xx - FX, yy - FY)
    }
  }
  restore(bg, x, y, w, h)
}

/** The stars' palette for this moment: each layer at its own speed, a trail above each star. */
export function stars(pal: Uint32Array, now: number, hc: boolean, space: number) {
  layer(pal, FAR, FAR_P, ((now * 7) / 1000) | 0, hc ? 0xffffff : 0x5a6488, hc ? space : 0x262c48, space)
  layer(pal, MID, MID_P, ((now * 16) / 1000) | 0, hc ? 0xffffff : 0xa9b8e6, hc ? space : 0x3a4470, space)
  layer(pal, NEAR, NEAR_P, ((now * 34) / 1000) | 0, 0xffffff, hc ? 0xffffff : 0x8090c8, space)
}

function layer(pal: Uint32Array, base: number, period: number, at: number, star: number, trail: number, space: number) {
  const head = at % period
  for (let j = 0; j < period; j++) {
    const d = (j - head + period) % period
    pal[base + j] = d === 0 ? star : d === period - 1 ? trail : space
  }
}

// A sine table: Math.sin is a native call, dear on an ESP32 in a loop.
const SIN = new Float32Array(256)
for (let i = 0; i < 256; i++) SIN[i] = Math.sin((i * Math.PI) / 128)

// --- the game's state -------------------------------------------------------------

const T_MOTH = 1
const T_DART = 2
const T_POD = 3
const T_SHELL = 4
const T_BOSS = 5
const SPRITES = [MOTH_A, MOTH_B, DART_S, POD_S, SHELL_S, BARGE]
const POINTS = [0, 100, 150, 250, 400, 5000]

const NE = 28
const eT = new Uint8Array(NE)
const eX = new Float32Array(NE)
const eY = new Float32Array(NE)
const eVX = new Float32Array(NE)
const eVY = new Float32Array(NE)
const eHP = new Int16Array(NE)
const eAge = new Int32Array(NE)
const eA = new Float32Array(NE) // a parameter: a moth's path centre, a dart's or a pod's height
const eB = new Float32Array(NE) // another: a moth's phase and swing
const eFire = new Int16Array(NE)
const eFlash = new Uint8Array(NE)
const eGuard = new Int8Array(NE)
const eSpr = new Int8Array(NE).fill(-1) // what was drawn, to take away
const eDX = new Int16Array(NE)
const eDY = new Int16Array(NE)
const eDG = new Uint8Array(NE)

const NS = 30 // the ship's shots
const sOn = new Uint8Array(NS)
const sX = new Float32Array(NS)
const sY = new Float32Array(NS)
const sVX = new Float32Array(NS)
const sDrawn = new Uint8Array(NS)
const sDX = new Int16Array(NS)
const sDY = new Int16Array(NS)

const NB = 48 // the enemies' bullets
const bOn = new Uint8Array(NB)
const bX = new Float32Array(NB)
const bY = new Float32Array(NB)
const bVX = new Float32Array(NB)
const bVY = new Float32Array(NB)
const bDrawn = new Uint8Array(NB)
const bDX = new Int16Array(NB)
const bDY = new Int16Array(NB)

const NP = 72 // sparks
const pLife = new Uint8Array(NP)
const pX = new Float32Array(NP)
const pY = new Float32Array(NP)
const pVX = new Float32Array(NP)
const pVY = new Float32Array(NP)
const pDrawn = new Int32Array(NP).fill(-1)

const NU = 4 // power-ups falling
const uOn = new Uint8Array(NU)
const uKind = new Uint8Array(NU)
const uX = new Float32Array(NU)
const uY = new Float32Array(NU)
const uDrawn = new Int8Array(NU).fill(-1)
const uDX = new Int16Array(NU)
const uDY = new Int16Array(NU)

const NQ = 24 // enemies about to come in: steps to wait, type, x, a parameter
const qWait = new Int16Array(NQ)
const qType = new Uint8Array(NQ)
const qX = new Float32Array(NQ)
const qA = new Float32Array(NQ)

export const S = {
  score: 0,
  lives: 3,
  wave: 0,
  bombs: 2,
  spread: 0,
  rapid: 0, // steps of rapid fire left
  shield: false,
  difficulty: 1,
  over: false,
}
let shipX = 0
let shipY = 0
let shipAlive = true
let shipDrawn = false
let shipDX = 0
let shipDY = 0
let ringDrawn = false
let invulnerable = 0
let respawn = 0
let endIn = 0
let cooldown = 0
let nextLife = 30000
let squads = 0
let squadIn = 0
let banner = 0
let bannerBox = [0, 0, 0, 0]
let bossWave = false
let bossHP = 0
let bossMax = 1
let flash = 0
let step = 0
let dragFromX = 0
let dragFromY = 0
let dragging = false

// --- starting ------------------------------------------------------------------------

export function newGame(lives: number, difficulty: number, wave: number) {
  S.score = 0
  S.lives = lives
  S.wave = 0
  S.bombs = 2
  S.spread = 0
  S.rapid = 0
  S.shield = false
  S.difficulty = difficulty
  S.over = false
  nextLife = 30000
  startWave(wave)
}

/** A wave from its start (a new one, or the one a restored game was in). */
export function startWave(n: number) {
  clearAll()
  S.wave = n
  bossWave = n % 5 === 0
  squads = bossWave ? 1 : Math.min(9, 3 + (n >> 1))
  squadIn = 100
  placeShip()
  showBanner(bossWave ? 'GLOOM BARGE' : '')
}

function placeShip() {
  shipX = (FW - KESTREL.w) / 2
  shipY = FH - KESTREL.h - 3
  shipAlive = true
  invulnerable = 150
  respawn = 0
  dragging = false
}

function clearAll() {
  eT.fill(0)
  sOn.fill(0)
  bOn.fill(0)
  pLife.fill(0)
  uOn.fill(0)
  qWait.fill(-1)
  endIn = 0
  flash = 0
  bossHP = 0
}

function showBanner(sub: string) {
  hideBanner()
  const big = Math.max(1, Math.min(3, Math.floor(FW / 40)))
  const head = 'WAVE ' + S.wave
  const w = Math.max(textWidth(head, big), textWidth(sub, 1)) + 4
  const h = 5 * big + (sub ? 9 : 2)
  const x = FX + ((FW - w) >> 1)
  const y = FY + ((FH * 0.38) | 0)
  bannerBox = [x, y, w, h + 2]
  // Into the background layer, so whatever flies over it puts it back.
  target(bg, cols, rows)
  clip(FX, FY, FW, FH)
  title(head, x + (w >> 1), y, big, UI_TITLE, UI_SHADOW)
  if (sub) textCenter(sub, x + (w >> 1), y + 5 * big + 4, 1, HUD_TEXT)
  target(cells, cols, rows)
  clip(FX, FY, FW, FH)
  restore(bg, x, y, w, h + 2)
  banner = 110
}

/** The wave's banner out of the background (a game left for the title while it showed). */
export function hideBanner() {
  if (!bannerBox[2]) return
  clearLayer(bannerBox[0], bannerBox[1], bannerBox[2], bannerBox[3])
  bannerBox = [0, 0, 0, 0]
}

// --- one frame ---------------------------------------------------------------------------

/**
 * Takes away what was drawn, runs `steps` steps with the buttons `held` (and
 * the presses since the last frame, `pressed`), and draws it all again.
 * `drag` is a finger on the field: its id, or -1, and where it is in cells.
 */
export function frame(steps: number, held: number, pressed: number, auto: boolean, drag: number, dragX: number, dragY: number) {
  clip(FX, FY, FW, FH)
  eraseAll()
  if (drag >= 0) {
    if (!dragging) {
      dragging = true
      dragFromX = dragX - shipX
      dragFromY = dragY - shipY
    }
  } else dragging = false
  for (let i = 0; i < steps; i++) {
    tick(held, pressed, auto, dragX, dragY)
    pressed = 0
  }
  drawAll()
}

/** The whole field again (after a dialog covered it). */
export function redraw() {
  clip(FX, FY, FW, FH)
  restore(bg, FX, FY, FW, FH)
  eSpr.fill(-1)
  sDrawn.fill(0)
  bDrawn.fill(0)
  pDrawn.fill(-1)
  uDrawn.fill(-1)
  shipDrawn = false
  ringDrawn = false
  drawAll()
}

function eraseAll() {
  if (shipDrawn) {
    unblit(KESTREL, shipDX, shipDY, bg)
    shipDrawn = false
  }
  if (ringDrawn) {
    unblit(RING, shipDX - 2, shipDY - 1, bg)
    ringDrawn = false
  }
  for (let i = 0; i < NE; i++) {
    const s = eSpr[i]
    if (s < 0) continue
    unblit(SPRITES[s], eDX[i], eDY[i], bg)
    if (eDG[i]) unblit(SHELL_GUARD, eDX[i] - 1, eDY[i] + SHELL_S.h, bg)
    eSpr[i] = -1
    eDG[i] = 0
  }
  for (let i = 0; i < NS; i++) if (sDrawn[i]) {
    restore(bg, sDX[i], sDY[i], 1, 3)
    sDrawn[i] = 0
  }
  for (let i = 0; i < NB; i++) if (bDrawn[i]) {
    restore(bg, bDX[i], bDY[i], 2, 2)
    bDrawn[i] = 0
  }
  for (let i = 0; i < NU; i++) if (uDrawn[i] >= 0) {
    restore(bg, uDX[i], uDY[i], 5, 7)
    uDrawn[i] = -1
  }
  for (let i = 0; i < NP; i++) {
    const at = pDrawn[i]
    if (at >= 0) {
      cells[at] = bg[at]
      pDrawn[i] = -1
    }
  }
}

function drawAll() {
  for (let i = 0; i < NU; i++) {
    if (!uOn[i]) continue
    uDX[i] = (FX + uX[i]) | 0
    uDY[i] = (FY + uY[i]) | 0
    blit(CAPSULES[uKind[i]], uDX[i], uDY[i])
    uDrawn[i] = uKind[i]
  }
  for (let i = 0; i < NE; i++) {
    const t = eT[i]
    if (!t) continue
    const s = t === T_MOTH ? ((eAge[i] >> 3) & 1) : t === T_DART ? 2 : t === T_POD ? 3 : t === T_SHELL ? 4 : 5
    const x = (FX + eX[i]) | 0
    const y = (FY + eY[i]) | 0
    blit(SPRITES[s], x, y, eFlash[i] ? FLASH : 255)
    eSpr[i] = s
    eDX[i] = x
    eDY[i] = y
    if (t === T_SHELL && eGuard[i] > 0) {
      blit(SHELL_GUARD, x - 1, y + SHELL_S.h, eFlash[i] ? FLASH : 255)
      eDG[i] = 1
    }
  }
  for (let i = 0; i < NB; i++) {
    if (!bOn[i]) continue
    const x = (FX + bX[i]) | 0
    const y = (FY + bY[i]) | 0
    blit(BULLET_S, x, y)
    bDX[i] = x
    bDY[i] = y
    bDrawn[i] = 1
  }
  for (let i = 0; i < NS; i++) {
    if (!sOn[i]) continue
    const x = (FX + sX[i]) | 0
    const y = (FY + sY[i]) | 0
    blit(SHOT_S, x, y)
    sDX[i] = x
    sDY[i] = y
    sDrawn[i] = 1
  }
  // The ship blinks while it cannot be hit.
  if (shipAlive && (invulnerable === 0 || ((invulnerable >> 2) & 1) === 0)) {
    shipDX = (FX + shipX) | 0
    shipDY = (FY + shipY) | 0
    blit(KESTREL, shipDX, shipDY)
    shipDrawn = true
    if (S.shield) {
      blit(RING, shipDX - 2, shipDY - 1)
      ringDrawn = true
    }
  }
  for (let i = 0; i < NP; i++) {
    const life = pLife[i]
    if (!life) continue
    const x = (FX + pX[i]) | 0
    const y = (FY + pY[i]) | 0
    if (x < FX || y < FY || x >= FX + FW || y >= FY + FH) continue
    const at = y * cols + x
    cells[at] = SPARK + (life > 18 ? 0 : life > 11 ? 1 : life > 5 ? 2 : 3)
    pDrawn[i] = at
  }
}

// --- one step -----------------------------------------------------------------------------

function tick(held: number, pressed: number, auto: boolean, dragX: number, dragY: number) {
  step++
  if (flash) flash--
  if (banner && --banner === 0) hideBanner()
  moveShip(held, pressed, auto, dragX, dragY)
  spawn()
  moveEnemies()
  moveShots()
  moveBullets()
  movePowerUps()
  moveSparks()
  if (endIn && --endIn === 0) S.over = true
}

function moveShip(held: number, pressed: number, auto: boolean, dragX: number, dragY: number) {
  if (!shipAlive) {
    if (respawn && --respawn === 0) {
      if (S.lives > 0) placeShip()
      else endIn = 30
    }
    return
  }
  if (invulnerable) invulnerable--
  const speed = 1.05
  if (dragging) {
    // The ship follows the finger by as much as it moved, quickly but not at once.
    const tx = dragX - dragFromX
    const ty = dragY - dragFromY
    const dx = tx - shipX
    const dy = ty - shipY
    shipX += dx > 3 ? 3 : dx < -3 ? -3 : dx
    if (canMoveUp) shipY += dy > 3 ? 3 : dy < -3 ? -3 : dy
  } else {
    if (held & LEFT) shipX -= speed
    if (held & RIGHT) shipX += speed
    if (canMoveUp && held & UP) shipY -= speed
    if (canMoveUp && held & DOWN) shipY += speed
  }
  const maxX = FW - KESTREL.w
  if (shipX < 0) shipX = 0
  if (shipX > maxX) shipX = maxX
  const top = canMoveUp ? FH * 0.3 : FH - KESTREL.h - 3
  if (shipY < top) shipY = top
  if (shipY > FH - KESTREL.h - 1) shipY = FH - KESTREL.h - 1
  if (cooldown) cooldown--
  if ((auto || held & A || pressed & A) && cooldown === 0) fire()
  if (pressed & B) bomb()
}

function fire() {
  cooldown = S.rapid ? 5 : 10
  const x = shipX + 4
  const y = shipY - 2
  shot(x, y, 0)
  if (S.spread) {
    shot(x - 2, y + 2, -0.45)
    shot(x + 2, y + 2, 0.45)
  }
}

function shot(x: number, y: number, vx: number) {
  for (let i = 0; i < NS; i++) {
    if (sOn[i]) continue
    sOn[i] = 1
    sX[i] = x
    sY[i] = y
    sVX[i] = vx
    return
  }
}

function bomb() {
  if (S.bombs <= 0 || !shipAlive) return
  S.bombs--
  flash = 14
  bOn.fill(0)
  for (let i = 0; i < NE; i++) if (eT[i]) hurt(i, eT[i] === T_BOSS ? 12 : 8)
}

function moveShots() {
  for (let i = 0; i < NS; i++) {
    if (!sOn[i]) continue
    sY[i] -= 2.6
    sX[i] += sVX[i]
    if (sY[i] < -3 || sX[i] < 0 || sX[i] >= FW) {
      sOn[i] = 0
      continue
    }
    const x = sX[i]
    const y = sY[i]
    for (let e = 0; e < NE; e++) {
      const t = eT[e]
      if (!t) continue
      const spr = SPRITES[t === T_MOTH ? 0 : t === T_DART ? 2 : t === T_POD ? 3 : t === T_SHELL ? 4 : 5]
      const ex = eX[e]
      const ey = eY[e]
      // A shellback's guard below it takes the shot first.
      const bottom = t === T_SHELL && eGuard[e] > 0 ? ey + spr.h + 2 : ey + spr.h
      if (x < ex || x >= ex + spr.w || y < ey || y >= bottom) continue
      sOn[i] = 0
      if (t === T_SHELL && eGuard[e] > 0) {
        eGuard[e]--
        eFlash[e] = 3
        sparks(x, y, 3, 8)
        if (eGuard[e] === 0) {
          S.score += 50
          sparks(ex + 5, ey + spr.h + 1, 10, 14)
        }
      } else hurt(e, 1)
      break
    }
  }
}

/** Damage to an enemy; at nothing left it goes up in sparks. */
function hurt(e: number, damage: number) {
  const t = eT[e]
  eHP[e] -= damage
  eFlash[e] = 3
  if (t === T_BOSS) bossHP = eHP[e] > 0 ? eHP[e] : 0
  if (eHP[e] > 0) return
  const spr = SPRITES[t === T_MOTH ? 0 : t === T_DART ? 2 : t === T_POD ? 3 : t === T_SHELL ? 4 : 5]
  const cx = eX[e] + (spr.w >> 1)
  const cy = eY[e] + (spr.h >> 1)
  eT[e] = 0
  if (t === T_BOSS) {
    S.score += POINTS[T_BOSS] * ((S.wave / 5) | 0)
    sparks(cx, cy, 60, 30)
    flash = 20
    bOn.fill(0)
    drop(cx - 2, cy, 0)
    drop(cx + 4, cy - 3, 3)
  } else {
    S.score += POINTS[t]
    sparks(cx, cy, t === T_SHELL ? 18 : 10, 20)
    if (t === T_SHELL || rint(100) < 7) drop(cx - 2, cy - 3, rint(100))
  }
  if (S.score >= nextLife) {
    S.lives++
    nextLife += 30000
  }
}

function drop(x: number, y: number, roll: number) {
  for (let i = 0; i < NU; i++) {
    if (uOn[i]) continue
    uOn[i] = 1
    // Spread 35%, rapid 30%, shield 20%, bomb 15%.
    uKind[i] = roll < 35 ? 0 : roll < 65 ? 1 : roll < 85 ? 2 : 3
    uX[i] = x < 0 ? 0 : x > FW - 5 ? FW - 5 : x
    uY[i] = y
    return
  }
}

function movePowerUps() {
  for (let i = 0; i < NU; i++) {
    if (!uOn[i]) continue
    uY[i] += 0.32
    if (uY[i] > FH) {
      uOn[i] = 0
      continue
    }
    if (shipAlive && uX[i] + 5 > shipX && uX[i] < shipX + KESTREL.w && uY[i] + 7 > shipY && uY[i] < shipY + KESTREL.h) {
      uOn[i] = 0
      const k = uKind[i]
      if (k === 0) S.spread = 1
      else if (k === 1) S.rapid = 600
      else if (k === 2) S.shield = true
      else S.bombs = S.bombs < 5 ? S.bombs + 1 : 5
      S.score += 100
      sparks(uX[i] + 2, uY[i] + 3, 8, 10)
    }
  }
  if (S.rapid > 1) S.rapid--
  else if (S.rapid === 1) S.rapid = 0
}

function sparks(x: number, y: number, n: number, life: number) {
  for (let i = 0; i < NP && n > 0; i++) {
    if (pLife[i]) continue
    pLife[i] = life - rint(6)
    pX[i] = x
    pY[i] = y
    const a = rfloat() * 6.283
    const v = 0.25 + rfloat() * 0.9
    pVX[i] = Math.cos(a) * v
    pVY[i] = Math.sin(a) * v
    n--
  }
}

function moveSparks() {
  for (let i = 0; i < NP; i++) {
    if (!pLife[i]) continue
    pLife[i]--
    pX[i] += pVX[i]
    pY[i] += pVY[i]
    pVX[i] *= 0.96
    pVY[i] *= 0.96
  }
}

// --- enemies -------------------------------------------------------------------------------

const SPEED = [0.48, 0.6, 0.75] // bullet speed by difficulty
const RATE = [0.4, 0.8, 1.3] // how often they fire

function spawn() {
  // Who is waiting to come in.
  let waiting = 0
  for (let q = 0; q < NQ; q++) {
    if (qWait[q] < 0) continue
    waiting++
    if (qWait[q]-- > 0) continue
    enemy(qType[q], qX[q], qA[q])
    qWait[q] = -1
  }
  let alive = 0
  for (let i = 0; i < NE; i++) if (eT[i]) alive++
  if (banner > 40) return
  if (squads > 0) {
    if (--squadIn <= 0 || (alive === 0 && waiting === 0)) {
      squad()
      squads--
      squadIn = Math.max(80, 170 - S.wave * 6)
    }
    return
  }
  if (alive === 0 && waiting === 0 && shipAlive && !endIn) {
    // Wave cleared.
    S.score += 100 * S.wave
    startWaveKeepShip(S.wave + 1)
  }
}

function startWaveKeepShip(n: number) {
  const x = shipX
  const y = shipY
  startWave(n)
  shipX = x
  shipY = y
  invulnerable = 0
}

function queue(type: number, wait: number, x: number, a: number) {
  for (let q = 0; q < NQ; q++) {
    if (qWait[q] >= 0) continue
    qWait[q] = wait
    qType[q] = type
    qX[q] = x
    qA[q] = a
    return
  }
}

function squad() {
  const n = S.wave
  if (bossWave) {
    queue(T_BOSS, 0, (FW - BARGE.w) / 2, 0)
    return
  }
  const kinds = n >= 4 ? 4 : n >= 3 ? 3 : n >= 2 ? 2 : 1
  const kind = 1 + rint(kinds)
  if (kind === T_MOTH) {
    const fromLeft = rint(2) === 0
    const count = n > 6 ? 6 : 5
    for (let k = 0; k < count; k++) queue(T_MOTH, k * 14, fromLeft ? FW * 0.3 : FW * 0.7, fromLeft ? 1 : -1)
  } else if (kind === T_DART) {
    const count = n > 7 ? 4 : 3
    for (let k = 0; k < count; k++) queue(T_DART, k * 26, 4 + rint(FW - 12), FH * (0.1 + rfloat() * 0.25))
  } else if (kind === T_POD) {
    queue(T_POD, 0, FW * 0.22, FH * (0.12 + rfloat() * 0.2))
    queue(T_POD, 30, FW * 0.7, FH * (0.12 + rfloat() * 0.2))
  } else {
    queue(T_SHELL, 0, 6 + rint(FW - 20), FH * (0.06 + rfloat() * 0.1))
    for (let k = 0; k < 3; k++) queue(T_MOTH, 30 + k * 14, FW * 0.5, rint(2) ? 1 : -1)
  }
}

function enemy(type: number, x: number, a: number) {
  for (let i = 0; i < NE; i++) {
    if (eT[i]) continue
    const d = S.difficulty
    eT[i] = type
    eAge[i] = 0
    eFlash[i] = 0
    eGuard[i] = 0
    eVX[i] = 0
    eVY[i] = 0
    eFire[i] = 60 + rint(120)
    if (type === T_MOTH) {
      eX[i] = x
      eY[i] = -MOTH_A.h
      eA[i] = x - MOTH_A.w / 2
      eB[i] = a // which way it swings
      eHP[i] = 1
    } else if (type === T_DART) {
      eX[i] = x
      eY[i] = -DART_S.h
      eA[i] = a
      eHP[i] = 1
    } else if (type === T_POD) {
      eX[i] = x - POD_S.w / 2
      eY[i] = -POD_S.h
      eA[i] = a
      eHP[i] = 3 + (d === 2 ? 1 : 0)
    } else if (type === T_SHELL) {
      eX[i] = x
      eY[i] = -SHELL_S.h
      eA[i] = a
      eHP[i] = 2 + (d === 2 ? 1 : 0)
      eGuard[i] = 4
      eVX[i] = rint(2) ? 0.35 : -0.35
    } else {
      eX[i] = x
      eY[i] = -BARGE.h
      eHP[i] = 70 + 35 * (((S.wave / 5) | 0) - 1) + (d === 2 ? 30 : d === 0 ? -20 : 0)
      bossHP = eHP[i]
      bossMax = eHP[i]
      eFire[i] = 90
    }
    return
  }
}

function aim(x: number, y: number, speed: number, spread: number) {
  const dx = shipX + 4 - x
  const dy = shipY + 4 - y
  const len = Math.sqrt(dx * dx + dy * dy) || 1
  bullet(x, y, (dx / len) * speed + spread, (dy / len) * speed)
}

function bullet(x: number, y: number, vx: number, vy: number) {
  for (let i = 0; i < NB; i++) {
    if (bOn[i]) continue
    bOn[i] = 1
    bX[i] = x
    bY[i] = y
    bVX[i] = vx
    bVY[i] = vy
    return
  }
}

function moveEnemies() {
  const d = S.difficulty
  const speed = SPEED[d] * (1 + (S.wave < 20 ? S.wave : 20) * 0.015)
  // Gentle at first: wave 1 fires at about half the rate, wave 12 on at twice.
  const rate = RATE[d] * (0.5 + (S.wave < 12 ? S.wave : 12) * 0.125)
  for (let i = 0; i < NE; i++) {
    const t = eT[i]
    if (!t) continue
    const age = ++eAge[i]
    if (eFlash[i]) eFlash[i]--
    let fire = false
    if (t === T_MOTH) {
      // Down and across, swinging round its centre line.
      eY[i] += 0.38 + S.wave * 0.012
      eX[i] = eA[i] + SIN[((age * 1.385) | 0) & 255] * FW * 0.3 * eB[i]
      if (eY[i] > FH + 2) eT[i] = 0
      fire = rint(1000) < 3 * rate
    } else if (t === T_DART) {
      if (age < 400 && eVY[i] === 0) {
        // In to its height, a wobble while it picks a line, then the dive.
        if (eY[i] < eA[i]) eY[i] += 0.7
        else eX[i] += SIN[((age * 8.15) | 0) & 255] * 0.3
        if (age > 70 + (i * 13) % 60) {
          const dx = shipX - eX[i]
          eVX[i] = dx / 70
          eVY[i] = 0.6
          aim(eX[i] + 3, eY[i] + 8, speed, 0)
        }
      } else {
        eVY[i] += 0.035
        eX[i] += eVX[i]
        eY[i] += eVY[i]
        if (eY[i] > FH + 2 || eX[i] < -8 || eX[i] > FW + 2) eT[i] = 0
      }
    } else if (t === T_POD) {
      if (age < 700) {
        if (eY[i] < eA[i]) eY[i] += 0.45
      } else eY[i] += 0.3
      if (eY[i] > FH + 2) eT[i] = 0
      if (eY[i] >= eA[i] && --eFire[i] <= 0) {
        eFire[i] = (150 / rate) | 0
        const x = eX[i] + 4
        const y = eY[i] + 7
        aim(x, y, speed, 0)
        aim(x, y, speed, -0.25)
        aim(x, y, speed, 0.25)
      }
    } else if (t === T_SHELL) {
      if (eY[i] < eA[i]) eY[i] += 0.4
      else {
        eX[i] += eVX[i]
        if (eX[i] < 1 || eX[i] > FW - SHELL_S.w - 1) eVX[i] = -eVX[i]
      }
      if (age > 1100) eY[i] += 0.5
      if (eY[i] > FH + 2) eT[i] = 0
      if (--eFire[i] <= 0 && eY[i] >= eA[i]) {
        eFire[i] = (110 / rate) | 0
        bullet(eX[i] + 1, eY[i] + 7, 0, speed)
        bullet(eX[i] + 8, eY[i] + 7, 0, speed)
      }
    } else {
      boss(i, age, speed, rate)
    }
    if (fire) aim(eX[i] + 4, eY[i] + 6, speed, 0)
    // Crashing into the ship.
    if (shipAlive && !invulnerable && eT[i]) {
      const spr = SPRITES[t === T_MOTH ? 0 : t === T_DART ? 2 : t === T_POD ? 3 : t === T_SHELL ? 4 : 5]
      if (eX[i] + spr.w > shipX + 1 && eX[i] < shipX + KESTREL.w - 1 && eY[i] + spr.h > shipY + 1 &&
          eY[i] < shipY + KESTREL.h - 1) {
        if (t !== T_BOSS) hurt(i, 99)
        hitShip()
      }
    }
  }
}

function boss(i: number, age: number, speed: number, rate: number) {
  if (eY[i] < 2) {
    eY[i] += 0.3
    return
  }
  eX[i] = (FW - BARGE.w) / 2 + SIN[((age * 0.489) | 0) & 255] * (FW - BARGE.w - 2) * 0.5
  const phase = ((age / 300) | 0) % 3
  if (--eFire[i] > 0) return
  const x = eX[i] + 12
  const y = eY[i] + 12
  if (phase === 0) {
    // A fan.
    eFire[i] = (75 / rate) | 0
    for (let k = -2; k <= 2; k++) bullet(x, y, k * 0.28 * speed, speed)
  } else if (phase === 1) {
    // Aimed pairs from the guns.
    eFire[i] = (48 / rate) | 0
    aim(eX[i] + 2, y, speed * 1.1, 0)
    aim(eX[i] + 22, y, speed * 1.1, 0)
  } else {
    // Darts out of the hold.
    eFire[i] = (190 / rate) | 0
    enemy(T_DART, eX[i] + 2, FH * 0.3)
    enemy(T_DART, eX[i] + 18, FH * 0.3)
  }
}

function moveBullets() {
  for (let i = 0; i < NB; i++) {
    if (!bOn[i]) continue
    bX[i] += bVX[i]
    bY[i] += bVY[i]
    const x = bX[i]
    const y = bY[i]
    if (y > FH || y < -2 || x < -2 || x > FW) {
      bOn[i] = 0
      continue
    }
    if (!shipAlive || invulnerable) continue
    // The ship's heart, a little smaller than its picture: grazing is fair.
    if (x + 2 > shipX + 2 && x < shipX + 7 && y + 2 > shipY + 2 && y < shipY + 8) {
      bOn[i] = 0
      hitShip()
    }
  }
}

function hitShip() {
  if (S.shield) {
    S.shield = false
    invulnerable = 60
    sparks(shipX + 4, shipY + 4, 12, 14)
    return
  }
  sparks(shipX + 4, shipY + 4, 40, 30)
  shipAlive = false
  S.lives--
  S.spread = 0
  S.rapid = 0
  respawn = 100
  flash = 8
  dragging = false
}

// --- what the screen shows besides the field ---------------------------------------------------

/** The bomb's flash: the space color for this moment. */
export function spaceColor(hc: boolean): number {
  if (!flash) return hc ? 0 : 0x070b1e
  if (hc) return flash & 2 ? 0xffffff : 0
  const k = flash * 12
  return ((7 + k) << 16) | ((11 + k) << 8) | (30 + k)
}

let shownScore = -1
let shownLives = -1
let shownBombs = -1
let shownWave = -1
let shownBoss = -1
let best = 0

/** The best score, shown in the strip before the first game. */
export function setBest(n: number) {
  best = n
}

/** The score strip, drawn again only when something on it changed. */
export function drawHud(force: boolean) {
  const bossBar = bossWave && bossHP > 0 ? Math.ceil((bossHP * 40) / bossMax) : -1
  if (!force && shownScore === S.score && shownLives === S.lives && shownBombs === S.bombs && shownWave === S.wave &&
      shownBoss === bossBar) return
  clip(0, 0, cols, rows)
  shownScore = S.score
  shownLives = S.lives
  shownBombs = S.bombs
  shownWave = S.wave
  shownBoss = bossBar
  fill(FX, HY, FW, HH, HUD)
  let s = String(S.score)
  while (s.length < 6) s = '0' + s
  text(s, FX + 1, HY + 1, 1, HUD_TEXT)
  // Lives and bombs from the right.
  let x = FX + FW - 1
  const lives = String(S.lives > 0 ? S.lives : 0)
  x -= textWidth(lives, 1)
  text(lives, x, HY + 1, 1, HUD_TEXT)
  x -= LIFE_S.w + 1
  blit(LIFE_S, x, HY + 2)
  const bombs = String(S.bombs)
  x -= textWidth(bombs, 1) + 3
  text(bombs, x, HY + 1, 1, HUD_TEXT)
  x -= BOMB_S.w + 1
  blit(BOMB_S, x, HY + 2)
  // The middle: the boss's health, or the wave.
  const left = FX + textWidth(s, 1) + 3
  const room = x - 2 - left
  if (bossBar >= 0 && room > 12) {
    fill(left, HY + 2, room, 3, BAR_BACK)
    fill(left, HY + 2, Math.max(1, ((room * bossBar) / 40) | 0), 3, BAR)
  } else {
    const w = S.wave ? 'WAVE ' + S.wave : 'HI ' + best
    if (room > textWidth(w, 1)) text(w, left + ((room - textWidth(w, 1)) >> 1), HY + 1, 1, HUD_DIM)
  }
  clip(FX, FY, FW, FH)
}

/** The game's place, to come back to after the interpreter was dropped. */
export function snapshot() {
  return { score: S.score, lives: S.lives, wave: S.wave, bombs: S.bombs, spread: S.spread, nextLife }
}

export function resume(snap: any, difficulty: number) {
  S.score = snap.score | 0
  S.lives = Math.max(1, snap.lives | 0)
  S.bombs = snap.bombs | 0
  S.spread = snap.spread | 0
  S.rapid = 0
  S.shield = false
  S.difficulty = difficulty
  S.over = false
  nextLife = snap.nextLife | 0 || 30000
  startWave(Math.max(1, snap.wave | 0))
}

/** The enemies for the title screen's roster. */
export const ROSTER: [any, string, number][] = [
  [MOTH_A, 'MOTH', 100], [DART_S, 'DART', 150], [POD_S, 'POD', 250], [SHELL_S, 'SHELLBACK', 400],
]
