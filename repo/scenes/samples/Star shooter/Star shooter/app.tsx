// Star shooter: a vertical shoot-em-up in the 8-bit palette mode. Fly the
// Kestrel along the bottom of the Lantern Belt, shoot down moths, darts, pods
// and shellbacks wave after wave, catch power-ups (S spread, R rapid fire,
// O shield, B bomb) and face the Gloom barge every fifth wave.
//
// Everything is drawn into one Uint8Array of cells handed to frameos.pixels:
// the stars are still cells whose palette entries move, and each frame only
// what moved is taken away and drawn again. Touch: the D-pad and A / B in the
// panels, or drag anywhere on the field to fly (the ship follows the finger
// by as much as it moves). Keys: arrows or WASD, Space / Z fire, X bomb,
// Enter or P pause. GPIO buttons by the "Buttons" setting.
import { blit, clip, fill, restore, target, textCenter, textWidth, title } from './gfx'
import {
  A, B, START, TAP, dragging, handle, held as heldNow, lastTapX, lastTapY, press, ptrX, ptrY, releaseAll,
  setButtons, setHitTest, take, usingKeyboard,
} from './input'
import { drawControls, hit, layout, roundLayout, updateControls } from './controls'
import {
  UI_ACCENT, UI_BLINK, UI_DIM, UI_PANEL, UI_SHADOW, UI_TEXT, UI_TITLE, addScore, blink, cardCell, cellSize, choice, clockReset,
  drawGameOver, drawPause, drawScores, drawSlowCard, fastScreen, fitScale, highContrast, pauseChoice, readScores,
  reseed, stepsDue, uiColors,
} from './ui'
import { CAPSULE, FLAME, MY_SHIELD, SHIELD, SPACE, THEME, gameColors } from './art'
import { ROSTER, S, FIELD, drawHud, frame, hideBanner, setBest, newGame, redraw, resume, setField, snapshot, spaceColor, stars } from './game'

const STEP_MS = 1000 / 60
const IDLE_MS = 30000 // the title and game over animate this long, then sleep until a touch

let cells: Uint8Array | null = null
let bg: Uint8Array = new Uint8Array(1)
let cols = 0
let rows = 0
let px = 4
let width = 0
let height = 0
let L: any = null
let round = false // a round panel's whole canvas (context.round)
const pal = new Uint32Array(256)
// frameos.pixels' options, one object kept rather than one made a frame.
const opts = { width: 1, height: 1, pixelSize: 1 }

type Mode = 'title' | 'play' | 'pause' | 'over' | 'slow'
let mode: Mode = 'title'
let idleFrom = 0
let shownHeld = 0
let scores: number[] = []
let rank = -1
let overAt = 0
let overReady = false
let titlePage = -1
let snapAt = 0

// Settings, read from the scene's state about once a second.
let settingsAt = 0
let layoutKey = ''
let hc = false
let fast = true
let difficulty = 1
let lives = 3
let autoFire = 'auto'
let startWave = 1

export function get(app, context) {
  const now = Date.now()
  const w = context.imageWidth || app.frame.width
  const h = context.imageHeight || app.frame.height
  round = context.round === true
  if (!cells || w !== width || h !== height || now - settingsAt > 1000) settings(app, w, h, now)
  if (mode === 'slow') {
    frameos.setNextSleep(3600)
    return frameos.pixels(cells!, pal, opts)
  }
  let pressed = take()
  const held = heldNow()
  // A press that changes the mode is spent on that.
  if (mode === 'title') {
    if (pressed & (A | START | TAP)) {
      start(now)
      pressed = 0
    } else titleScreen(now)
  } else if (mode === 'pause') {
    let choice = 0
    if (pressed & TAP) choice = pauseChoice(lastTapX() / px, lastTapY() / px)
    if (choice === 1 || pressed & (A | START)) unpause(now)
    else if (choice === 2 || pressed & B) quit(now)
    pressed = 0
  } else if (mode === 'over') {
    if (!overReady && now - overAt > 1200) {
      overReady = true
      overDialog()
    }
    if (overReady && pressed & (A | START | TAP)) start(now)
    else if (overReady && pressed & B) quit(now)
    pressed = 0
  }
  if (mode === 'play') {
    if (pressed & START) pause()
    else play(now, held, pressed)
  }
  colors(now)
  if (L && held !== shownHeld) {
    updateControls(L, shownHeld, held)
    shownHeld = held
  }
  if (mode === 'pause' || ((mode === 'title' || mode === 'over') && now - idleFrom > IDLE_MS)) frameos.setNextSleep(3600)
  return frameos.pixels(cells!, pal, opts)
}

export function onEvent(app, context) {
  const event = context.event
  const payload = context.payload || {}
  if (event === 'close') {
    // Every finger lets go, and a game going on pauses.
    releaseAll()
    if (mode === 'play') press(START)
    return false
  }
  if (event === 'open') return mode !== 'slow'
  if (event === 'back') press(START)
  else if (event === 'forward') press(mode === 'play' ? 0 : A)
  else if (handle(event, payload) < 0) return false
  idleFrom = Date.now()
  // While playing the frame draws many times a second anyway.
  return mode !== 'play' && mode !== 'slow'
}

// --- settings and the layout -----------------------------------------------------------

function settings(app: any, w: number, h: number, now: number) {
  settingsAt = now
  const st = app.state
  const frame = app.frame
  const fresh = !cells
  if (fresh) scores = readScores(st.highScores)
  hc = highContrast(st.contrast, frame)
  fast = fastScreen(frame)
  difficulty = ['easy', 'normal', 'hard'].indexOf(choice(st.difficulty, ['normal', 'easy', 'hard']))
  lives = Number(choice(st.lives, ['3', '5', '1']))
  autoFire = choice(st.autoFire, ['auto', 'on', 'off'])
  startWave = Number(choice(st.startWave, ['1', '5', '10', '15']))
  setButtons(st.buttons)
  const size = cellSize(st.pixelSize, w, h, 120)
  const show = choice(st.controls, ['on', 'off']) === 'on'
  const vertical = choice(st.vertical, ['auto', 'on', 'off'])
  const upDown = vertical === 'on' || (vertical === 'auto' && h > w * 1.15)
  gameColors(pal, hc)
  uiColors(pal, THEME, hc)
  const key = [w, h, size, show, upDown, fast, round].join(':')
  if (key === layoutKey && !fresh) return
  layoutKey = key
  width = w
  height = h
  px = fast ? size : cardCell(size, w)
  cols = Math.max(40, Math.floor(w / px))
  rows = Math.max(40, Math.floor(h / px))
  cells = new Uint8Array(cols * rows)
  opts.width = cols
  opts.height = rows
  opts.pixelSize = px
  bg = new Uint8Array(cols * rows)
  target(cells, cols, rows)
  if (!fast) {
    mode = 'slow'
    drawSlowCard(cols, rows, 'STAR SHOOTER', ['A SHOOT-EM-UP FOR A FAST SCREEN:', 'LCD OR HDMI.', '',
      'ON E-PAPER IT SLEEPS HERE.'], scores)
    return
  }
  L = round ? roundLayout(cols, rows, px, upDown ? 4 : 2, 2, show, 'A', 'B', false, 'STAR SHOOTER')
    : layout(cols, rows, px, upDown ? 4 : 2, 2, show)
  const layoutNow = L
  setHitTest((x, y) => hit(layoutNow, x, y))
  setField(cells, bg, cols, rows, L.x, L.y, L.w, L.h, upDown)
  if (fresh) {
    reseed(now)
    idleFrom = now
    // An interpreter dropped mid-game (an ESP32 short of memory): back to the
    // wave it was in, paused.
    const snap = frameos.recall('snap') as any
    if (snap && snap.wave) {
      resume(snap, difficulty)
      mode = 'pause'
    } else mode = 'title'
  } else if (mode === 'play') mode = 'pause'
  if (mode === 'slow') mode = 'title'
  drawEverything(now)
}

/** The whole screen for the mode: after a new layout, a dialog closing. */
function drawEverything(now: number) {
  cells!.fill(UI_PANEL)
  clip(0, 0, cols, rows)
  drawControls(L!, heldNow())
  shownHeld = heldNow()
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  restore(bg, fx, fy, fw, fh)
  setBest(scores.length ? scores[0] : 0)
  drawHud(true)
  if (mode === 'title') {
    titlePage = -1
    titleScreen(now)
  } else if (mode === 'pause') {
    redraw()
    pauseDialog()
  } else if (mode === 'over') {
    redraw()
    overDialog()
  } else redraw()
}

// --- the modes -----------------------------------------------------------------------------

function start(now: number) {
  newGame(lives, difficulty, startWave)
  mode = 'play'
  rank = -1
  clockReset(now)
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  clip(fx, fy, fw, fh)
  restore(bg, fx, fy, fw, fh)
  redraw()
  drawHud(true)
}

function play(now: number, held: number, pressed: number) {
  const steps = stepsDue(now, STEP_MS, 4)
  const auto = autoFire === 'on' || (autoFire === 'auto' && !usingKeyboard())
  const fx = FIELD[0]
  const fy = FIELD[1]
  const drag = dragging()
  frame(steps, held, pressed, auto, drag, drag >= 0 ? ptrX[drag] / px - fx : 0, drag >= 0 ? ptrY[drag] / px - fy : 0)
  drawHud(false)
  if (S.over) {
    mode = 'over'
    overAt = now
    overReady = false
    idleFrom = now
    rank = addScore(scores, S.score)
    frameos.remember('snap', null)
    overDialog()
    return
  }
  if (now - snapAt > 1000) {
    snapAt = now
    frameos.remember('snap', snapshot())
  }
}

function pause() {
  mode = 'pause'
  releaseAll()
  frameos.remember('snap', snapshot())
  pauseDialog()
}

function unpause(now: number) {
  mode = 'play'
  clockReset(now)
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  clip(fx, fy, fw, fh)
  redraw()
}

function quit(now: number) {
  mode = 'title'
  S.wave = 0
  S.score = 0
  drawHud(true)
  idleFrom = now
  frameos.remember('snap', null)
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  clip(fx, fy, fw, fh)
  restore(bg, fx, fy, fw, fh)
  titlePage = -1
  titleScreen(now)
}

function pauseDialog() {
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  clip(fx, fy, fw, fh)
  drawPause(fx, fy, fw, fh, 'ENTER OR P: RESUME')
}

function overDialog() {
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  clip(fx, fy, fw, fh)
  restore(bg, fx, fy, fw, fh)
  drawGameOver(fx, fy, fw, fh, 'GAME OVER', ['SCORE ' + S.score, 'WAVE ' + S.wave], rank, scores, overReady)
}

// Plain space behind a line of the title (a cell all round): the stars are
// cells of the background whose color moves, and would twinkle in its letters.
function calm(cx: number, y: number, w: number, h: number) {
  fill(cx - (w >> 1) - 1, y - 1, w + 2, h + 2, SPACE)
}
// The name, centred on `cx` from `y`: at one cell a dot without the shadow,
// which would smear its letters.
function name(s: string, cx: number, y: number, big: number) {
  calm(cx, y, textWidth(s, big) + big, 6 * big)
  if (big > 1) title(s, cx, y, big, UI_TITLE, UI_SHADOW)
  else textCenter(s, cx, y, 1, UI_TITLE, true)
}
function line(s: string, cx: number, y: number, size: number, v: number) {
  calm(cx, y, textWidth(s, size), 5 * size)
  textCenter(s, cx, y, size, v)
}

/** The title: the name, then the enemies and the high scores taking turns. */
function titleScreen(now: number) {
  const page = ((now - idleFrom) / 5000) & 1
  if (page === titlePage) return
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  clip(fx, fy, fw, fh)
  // A game left while its wave's banner showed left the banner in the background: not under the title.
  hideBanner()
  restore(bg, fx, fy, fw, fh)
  titlePage = page
  const cx = fx + (fw >> 1)
  // The name takes at most a third of the field's height.
  const big = Math.max(1, Math.min(fitScale(7, fw - 6, 4), Math.floor(fh / 3 / 12)))
  let y = fy + Math.max(2, (fh / 14) | 0)
  if (textWidth('STAR SHOOTER', big) <= fw - 6) {
    name('STAR SHOOTER', cx, y, big)
    y += 7 * big
  } else {
    name('STAR', cx, y, big)
    name('SHOOTER', cx, y + 6 * big, big)
    y += 13 * big
  }
  const small = fitScale(24, fw - 4, 2)
  if (textWidth('HOLD THE LANTERN BELT', small) <= fw - 2) {
    line('HOLD THE LANTERN BELT', cx, y, small, UI_ACCENT)
    y += 9 * small
  }
  // The prompt, and under it the keys' line, a few cells clear of the field's bottom.
  const bottom = fy + fh - 8 * small - (fh > 90 ? 10 : 0)
  if (page === 0) {
    // The roster: each enemy, its name and its points.
    const rowH = Math.max(11, 9 * small)
    for (let i = 0; i < ROSTER.length && y + rowH <= bottom - 2; i++) {
      const [spr, name, points] = ROSTER[i]
      const line = name + ' ' + points
      const lw = 14 + textWidth(line, small)
      if (lw > fw - 2) break
      const x = cx - (lw >> 1)
      calm(cx, y - 1, lw, rowH)
      blit(spr, x + ((11 - spr.w) >> 1), y + ((rowH - spr.h) >> 1) - 1)
      textCenter(line, x + 14 + (textWidth(line, small) >> 1), y + ((rowH - 5 * small) >> 1) - 1, small, UI_TEXT)
      y += rowH
    }
  } else {
    calm(cx, y + 2, textWidth('10. 0000000', small), (scores.length ? 7 + scores.length * 7 : 12) * small)
    drawScores(scores, cx, y + 2, small)
  }
  line(textWidth('TAP OR PRESS A', small) <= fw - 2 ? 'TAP OR PRESS A' : 'TAP TO PLAY', cx, bottom, small, UI_BLINK)
  if (fh > 90 && textWidth('A FIRE   B BOMB', 1) < fw) line('A FIRE   B BOMB', cx, bottom + 7 * small, 1, UI_DIM)
}

// --- colors: what moves without a cell changing ------------------------------------------------

function colors(now: number) {
  const space = spaceColor(hc)
  pal[SPACE] = space
  stars(pal, now, hc, space)
  if (!hc) {
    pal[FLAME] = (now >> 6) & 1 ? 0xffc23a : 0xff6a1f
    const k = (now >> 7) & 3
    pal[CAPSULE] = k === 0 ? 0xffffff : k === 1 ? 0xffd84a : k === 2 ? 0x53ff8a : 0x5fd4ff
    pal[MY_SHIELD] = (now >> 7) & 1 ? 0x7fe7ff : 0x2f9fd0
    pal[SHIELD] = (now >> 8) & 1 ? 0x9ff3ff : 0x4fc7e8
  }
  blink(pal, now, hc ? 0xffffff : THEME.text, hc ? 0 : THEME.dim)
}
