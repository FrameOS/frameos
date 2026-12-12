// Road racer: a pseudo-3D race against the clock in the 8-bit palette mode.
// The road curves and climbs over hills through forests, meadows and rocks;
// overtake the traffic, keep off the grass, and reach each checkpoint before
// the time runs out. Every lap the day goes on: dusk, then night, then day.
//
// The road is drawn a screen row at a time into one Uint8Array of cells for
// frameos.pixels (game.ts). Touch: the arrows steer and A / B are gas and
// brake (gas is automatic unless you play with a keyboard), or hold the left
// or the right half of the road to steer. Keys: arrows or A / D steer, Up, W,
// Space or Z for gas, Down, S or X to brake, Enter or P to pause. GPIO
// buttons by the "Buttons" setting.
import { clip, fill, target, textCenter, textWidth, title } from './gfx'
import {
  A, B, DOWN, START, TAP, UP, dragging, handle, held as heldNow, keyAction, lastTapX, lastTapY, press, ptrX,
  releaseAll, setButtons, setHitTest, take, usingKeyboard,
} from './input'
import { drawControls, hit, layout, roundLayout, updateControls } from './controls'
import {
  UI_ACCENT, UI_BLINK, UI_DIALOG, UI_DIM, UI_PANEL, UI_SHADOW, UI_TITLE, addScore, blink, cardCell, cellSize, choice, clockReset,
  dialog, drawGameOver, drawPause, drawScores, drawSlowCard, fastScreen, fitScale, highContrast, pauseChoice,
  readScores, reseed, stepsDue, uiColors,
} from './ui'
import { THEME, gameColors } from './art'
import { S, VIEW, attract, drawHud, frame, newRace, resume, setBest, setView, snapshot, takeLap } from './game'

const STEP_MS = 1000 / 60
const IDLE_MS = 30000 // the title and game over animate this long, then sleep until a touch

let cells: Uint8Array | null = null
let cols = 0
let rows = 0
let px = 5
let width = 0
let height = 0
let L: any = null
let round = false // a round panel's whole canvas (context.round)
const pal = new Uint32Array(256)
const opts = { width: 1, height: 1, pixelSize: 1 }

type Mode = 'title' | 'play' | 'pause' | 'over' | 'slow'
let mode: Mode = 'title'
let idleFrom = 0
let shownHeld = 0
let scores: number[] = []
let rank = -1
let overAt = 0
let overReady = false
let snapAt = 0

// Settings, read from the scene's state about once a second.
let settingsAt = 0
let layoutKey = ''
let hc = false
let fast = true
let difficulty = 1
let traffic = 2
let autoGas = 'auto'
let timeOfDay = 'cycle'
// The time of day shown (0 day, 1 dusk, 2 night, fractions between) and where it is going.
let phase = 0
let phaseTo = 0
let shownPhase = -1

// Up and Down are gas and brake on a keyboard.
function keys(code: string): number {
  const bits = keyAction(code)
  return bits === UP ? A : bits === DOWN ? B : bits
}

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
    } else {
      frame(stepsDue(now, STEP_MS, 4), 0, false, 0, true)
      titleOverlay(now)
    }
  } else if (mode === 'pause') {
    let pick = 0
    if (pressed & TAP) pick = pauseChoice(lastTapX() / px, lastTapY() / px)
    if (pick === 1 || pressed & (A | START)) unpause(now)
    else if (pick === 2 || pressed & B) quit(now)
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
    else play(now, held)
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
  if (event === 'close') {
    // Every finger lets go, and a game going on pauses.
    releaseAll()
    if (mode === 'play') press(START)
    return false
  }
  if (event === 'open') return mode !== 'slow'
  if (event === 'back') press(START)
  else if (event === 'forward') press(mode === 'play' ? 0 : A)
  else if (handle(event, context.payload || {}, keys) < 0) return false
  idleFrom = Date.now()
  return mode !== 'play' && mode !== 'slow'
}

// --- settings and the layout ---------------------------------------------------------------

function settings(app: any, w: number, h: number, now: number) {
  settingsAt = now
  const st = app.state
  const frame = app.frame
  const fresh = !cells
  if (fresh) scores = readScores(st.highScores)
  hc = highContrast(st.contrast, frame)
  fast = fastScreen(frame)
  difficulty = ['easy', 'normal', 'hard'].indexOf(choice(st.difficulty, ['normal', 'easy', 'hard']))
  traffic = ['none', 'light', 'normal', 'heavy'].indexOf(choice(st.traffic, ['normal', 'none', 'light', 'heavy']))
  autoGas = choice(st.autoGas, ['auto', 'on', 'off'])
  timeOfDay = choice(st.timeOfDay, ['cycle', 'day', 'dusk', 'night'])
  setButtons(st.buttons)
  // Round: smaller cells, so a pause dialog fits the view above the buttons (a round canvas has fewer anyway).
  const size = cellSize(st.pixelSize, w, h, round ? 120 : 96)
  const show = choice(st.controls, ['on', 'off']) === 'on'
  uiColors(pal, THEME, hc)
  shownPhase = -1
  const key = [w, h, size, show, fast, round].join(':')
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
  target(cells, cols, rows)
  if (!fast) {
    mode = 'slow'
    gameColors(pal, 0, hc)
    drawSlowCard(cols, rows, 'ROAD RACER', ['A RACE AGAINST THE CLOCK', 'FOR A FAST SCREEN: LCD OR HDMI.', '',
      'ON E-PAPER IT SLEEPS HERE.'], scores)
    return
  }
  // A bar along the bottom on every screen: the road wants the width.
  L = round ? roundLayout(cols, rows, px, 2, 2, show, 'A', 'B', false, 'ROAD RACER', true) : layout(cols, rows, px, 2, 2, show, 'A', 'B', false)
  const layoutNow = L
  setHitTest((x, y) => hit(layoutNow, x, y))
  setView(cells, cols, L.x, L.y, L.w, L.h)
  setBest(scores.length ? scores[0] : 0)
  if (fresh) {
    reseed(now)
    idleFrom = now
    const snap = frameos.recall('snap') as any
    if (snap && snap.lap) {
      resume(snap, difficulty, traffic)
      mode = 'pause'
    } else {
      mode = 'title'
      attract()
    }
  } else if (mode === 'play') mode = 'pause'
  if (mode === 'slow') {
    mode = 'title'
    attract()
  }
  drawEverything()
}

function drawEverything() {
  cells!.fill(UI_PANEL)
  clip(0, 0, cols, rows)
  drawControls(L, heldNow())
  shownHeld = heldNow()
  drawHud(true, mode !== 'title')
  frame(0, 0, false, 0, mode === 'title')
  if (mode === 'pause') pauseDialog()
  else if (mode === 'over') overDialog()
}

// --- the modes -------------------------------------------------------------------------------

function start(now: number) {
  newRace(difficulty, traffic)
  mode = 'play'
  rank = -1
  clockReset(now)
  if (timeOfDay === 'cycle') phase = phaseTo = 0
  drawHud(true, true)
}

function play(now: number, held: number) {
  const gas = autoGas === 'on' || (autoGas === 'auto' && !usingKeyboard())
  // A finger on the road steers: left or right of the middle.
  const drag = dragging()
  let pointer = 0
  if (drag >= 0) {
    const x = ptrX[drag] / px - VIEW[0]
    pointer = x < VIEW[2] * 0.42 ? -1 : x > VIEW[2] * 0.58 ? 1 : 0
  }
  frame(stepsDue(now, STEP_MS, 4), held, gas, pointer, false)
  drawHud(false, true)
  if (takeLap() && timeOfDay === 'cycle') phaseTo += 1
  if (S.over) {
    mode = 'over'
    overAt = now
    overReady = false
    idleFrom = now
    rank = addScore(scores, S.score)
    setBest(scores.length ? scores[0] : 0)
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
}

function quit(now: number) {
  mode = 'title'
  idleFrom = now
  frameos.remember('snap', null)
  attract()
  drawHud(true, false)
}

function pauseDialog() {
  clip(VIEW[0], VIEW[1], VIEW[2], VIEW[3])
  drawPause(VIEW[0], VIEW[1], VIEW[2], VIEW[3], 'ENTER OR P: RESUME')
}

function overDialog() {
  clip(VIEW[0], VIEW[1], VIEW[2], VIEW[3])
  drawGameOver(VIEW[0], VIEW[1], VIEW[2], VIEW[3], 'TIME UP', ['SCORE ' + S.score, 'LAP ' + S.lap], rank, scores,
    overReady)
}

/** Over the title's drive: the name, then the high scores, taking turns. */
function titleOverlay(now: number) {
  const vx = VIEW[0]
  const vy = VIEW[1]
  const vw = VIEW[2]
  const vh = VIEW[3]
  clip(vx, vy, vw, vh)
  const cx = vx + (vw >> 1)
  const small = fitScale(24, vw - 4, 2)
  const y = vy + ((vh * 0.6) | 0)
  if ((((now - idleFrom) / 6000) | 0) & 1 && scores.length) {
    const s = small
    const bw = Math.min(vw - 4, 64 * s)
    const bh = Math.min(vh - 4, (12 + scores.length * 7) * s)
    dialog(cx - (bw >> 1), vy + 3, bw, bh)
    drawScores(scores, cx, vy + 3 + 3 * s, s)
  } else {
    const big = Math.max(1, Math.min(fitScale(10, vw - 6, 4), Math.floor(vh / 4 / 6)))
    if (big > 1) title('ROAD RACER', cx, vy + 3 + big, big, UI_TITLE, UI_SHADOW)
    else {
      // At one cell a dot a shadow would smear the letters (a watch, a 2.8"
      // panel): the name on a box of its own, as the lines under it are.
      const w = textWidth('ROAD RACER', 1)
      fill(cx - (w >> 1) - 2, vy + 2, w + 4, 9, UI_DIALOG)
      textCenter('ROAD RACER', cx, vy + 4, 1, UI_TITLE, true)
    }
    const tag = 'BEAT THE CLOCK'
    // Under the name and its shadow (two cells clear of them), and over the prompt, or not at all.
    const ty = vy + 7 + 6 * big + (big > 1 ? (big / 2) | 0 : 1)
    if (textWidth(tag, small) + 4 <= vw && ty + 5 * small + 4 <= y - 2) {
      fill(cx - (textWidth(tag, small) >> 1) - 2, ty - 2, textWidth(tag, small) + 4, 5 * small + 4, UI_DIALOG)
      textCenter(tag, cx, ty, small, UI_ACCENT)
    }
  }
  const label = textWidth('TAP OR PRESS A', small) + 4 <= vw ? 'TAP OR PRESS A' : 'TAP TO PLAY'
  fill(cx - (textWidth(label, small) >> 1) - 2, y - 2, textWidth(label, small) + 4, 5 * small + 4, UI_DIALOG)
  textCenter(label, cx, y, small, UI_BLINK)
  if (vh > 70 && textWidth('A GAS  B BRAKE', 1) < vw - 4) textCenter('A GAS  B BRAKE', cx, y + 6 * small + 2, 1, UI_DIM)
}

// --- colors -------------------------------------------------------------------------------------

function colors(now: number) {
  const fixed = timeOfDay === 'day' ? 0 : timeOfDay === 'dusk' ? 1 : timeOfDay === 'night' ? 2 : -1
  if (fixed >= 0) phase = phaseTo = fixed
  // A new lap: the light changes over three seconds.
  else if (phase < phaseTo) phase = Math.min(phaseTo, phase + 1 / 90)
  if (phase !== shownPhase) {
    shownPhase = phase
    gameColors(pal, phase, hc)
  }
  blink(pal, now, hc ? 0xffffff : THEME.text, hc ? 0 : THEME.dim)
}
