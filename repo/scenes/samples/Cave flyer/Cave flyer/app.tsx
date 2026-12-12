// Cave flyer: a one-button game in the 8-bit palette mode. Hold to rise,
// let go to fall, and thread the Lumen through an endless cave that gets
// narrower and faster the further it goes. Catch the gems on the way.
//
// One button is anything: a finger or a click anywhere, any key, any GPIO
// button. So it plays on a frame with a single key as well as on a touch
// screen or in a browser. P or Escape pauses, and so does the button in the
// top right corner. The cave scrolls a column at a time with one native
// copyWithin of the cells (game.ts).
import { clip, target, textCenter, title } from './gfx'
import { START, TAP, dragging, handle, held as heldNow, lastTapX, lastTapY, press, releaseAll, setButtons, setHitTest, take } from './input'
import {
  UI_ACCENT, UI_BLINK, UI_SHADOW, UI_TEXT, UI_TITLE, addScore, blink, cardCell, cellSize, choice, clockReset, dialog,
  drawGameOver, drawPause, drawScores, drawSlowCard, fastScreen, fitScale, highContrast, pauseChoice, readScores,
  reseed, stepsDue, uiColors,
} from './ui'
import { CAVES, GEM, GLOW, HUD_TEXT, gameColors, theme, trailColors } from './art'
import { FIELD, PAUSE_BOX, S, drawHud, frame, hover, newRun, resume, setBest, setField, snapshot, stillCave, takeSparkle, trailHead } from './game'

const STEP_MS = 1000 / 60
const IDLE_MS = 30000

let cells: Uint8Array | null = null
let saved: Uint8Array | null = null // the field under the pause dialog
let cols = 0
let rows = 0
let px = 4
let width = 0
let height = 0
const pal = new Uint32Array(256)
const opts = { width: 1, height: 1, pixelSize: 1 }

type Mode = 'title' | 'play' | 'pause' | 'over' | 'slow'
let mode: Mode = 'title'
let idleFrom = 0
let scores: number[] = []
let rank = -1
let overAt = 0
let overReady = false
let snapAt = 0
let titlePage = -1

let settingsAt = 0
let layoutKey = ''
let hc = false
let fast = true
let difficulty = 1
let gems = true
let cave = 0
let colorKey = ''
let round = false // drawing a round panel's whole canvas (context.round)

// Every key is the button, but P and Escape pause.
function keys(code: string): number {
  return code === 'KeyP' || code === 'Escape' ? START : 16
}

export function get(app, context) {
  const now = Date.now()
  const w = context.imageWidth || app.frame.width
  const h = context.imageHeight || app.frame.height
  if (!cells || w !== width || h !== height || now - settingsAt > 1000) settings(app, w, h, now, context.round === true)
  if (mode === 'slow') {
    frameos.setNextSleep(3600)
    return frameos.pixels(cells!, pal, opts)
  }
  let pressed = take()
  // The button: anything held but pause, or a finger down anywhere on the cave.
  const down = (heldNow() & ~START) !== 0 || dragging() >= 0
  if (mode === 'title') {
    if (pressed & ~START) {
      start(now)
      pressed = 0
    } else titleScreen(now)
  } else if (mode === 'pause') {
    let pick = 0
    if (pressed & TAP) pick = pauseChoice(lastTapX() / px, lastTapY() / px)
    if (pick === 1 || (pick === 0 && pressed & ~TAP)) unpause(now)
    else if (pick === 2) quit(now)
    pressed = 0
  } else if (mode === 'over') {
    if (!overReady && now - overAt > 1000) {
      overReady = true
      overDialog()
    }
    if (overReady && pressed) start(now)
    pressed = 0
  }
  if (mode === 'play') {
    if (pressed & START) pause()
    else play(now, down)
  }
  colors(now)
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
  else if (event === 'forward') press(mode === 'play' ? 0 : 16)
  else if (handle(event, context.payload || {}, keys) < 0) return false
  idleFrom = Date.now()
  return mode !== 'play' && mode !== 'slow'
}

// --- settings and the layout ---------------------------------------------------------------

function settings(app: any, w: number, h: number, now: number, isRound: boolean) {
  settingsAt = now
  round = isRound
  const st = app.state
  const frame = app.frame
  const fresh = !cells
  if (fresh) {
    scores = readScores(st.highScores)
    setButtons('') // every GPIO key is the button
  }
  hc = highContrast(st.contrast, frame)
  fast = fastScreen(frame)
  difficulty = ['easy', 'normal', 'hard'].indexOf(choice(st.difficulty, ['normal', 'easy', 'hard']))
  gems = choice(st.gems, ['on', 'off']) === 'on'
  cave = ['amethyst', 'ember', 'frost'].indexOf(choice(st.cave, ['amethyst', 'ember', 'frost']))
  const colorsNow = cave + ':' + hc
  if (colorsNow !== colorKey) {
    colorKey = colorsNow
    gameColors(pal, cave, hc)
    uiColors(pal, theme(cave), hc)
  }
  const size = cellSize(st.pixelSize, w, h, 120)
  const key = [w, h, size, fast, round].join(':')
  if (key === layoutKey && !fresh) return
  layoutKey = key
  width = w
  height = h
  px = fast ? size : cardCell(size, w)
  cols = Math.max(40, Math.floor(w / px))
  rows = Math.max(40, Math.floor(h / px))
  cells = new Uint8Array(cols * rows)
  saved = null
  opts.width = cols
  opts.height = rows
  opts.pixelSize = px
  target(cells, cols, rows)
  if (!fast) {
    mode = 'slow'
    drawSlowCard(cols, rows, 'CAVE FLYER', ['A ONE-BUTTON GAME FOR', 'A FAST SCREEN: LCD OR HDMI.', '',
      'ON E-PAPER IT SLEEPS HERE.'], scores)
    return
  }
  // A strip for the score, tall enough for its pause button to take a finger.
  const strip = Math.max(7, Math.ceil(40 / px))
  setField(cells, cols, rows, strip, round ? Math.ceil(12 / px) : 0)
  setHitTest((x, y) => {
    const cx = x / px
    const cy = y / px
    return cx >= PAUSE_BOX[0] - 2 && cy < PAUSE_BOX[1] + PAUSE_BOX[3] + 2 ? START : 0
  })
  setBest(scores.length ? scores[0] : 0)
  if (fresh) {
    reseed(now)
    idleFrom = now
    const snap = frameos.recall('snap') as any
    if (snap && snap.distance) {
      resume(snap, difficulty, gems)
      mode = 'pause'
    } else mode = 'title'
  } else if (mode === 'play') {
    resume(snapshot(), difficulty, gems)
    mode = 'pause'
  }
  if (mode === 'slow') mode = 'title'
  if (mode === 'title') {
    stillCave(difficulty)
    titlePage = -1
  } else if (mode === 'over') newRun(difficulty, gems)
  drawHud(true)
  if (mode === 'pause') {
    frame(0, false)
    pauseDialog()
  } else if (mode === 'over') overDialog()
}

// --- the modes -------------------------------------------------------------------------------

function start(now: number) {
  newRun(difficulty, gems)
  mode = 'play'
  rank = -1
  clockReset(now)
  drawHud(true)
}

function play(now: number, down: boolean) {
  frame(stepsDue(now, STEP_MS, 4), down)
  drawHud(false)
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
  if (saved) cells!.set(saved)
  clockReset(now)
}

function quit(now: number) {
  mode = 'title'
  idleFrom = now
  frameos.remember('snap', null)
  stillCave(difficulty)
  titlePage = -1
  S.distance = 0
  S.gems = 0
  drawHud(true)
}

function pauseDialog() {
  // Keep what the dialog covers, to put back on resume.
  if (!saved || saved.length !== cells!.length) saved = new Uint8Array(cells!.length)
  saved.set(cells!)
  clip(FIELD[0], FIELD[1], FIELD[2], FIELD[3])
  drawPause(FIELD[0], FIELD[1], FIELD[2], FIELD[3], 'P OR ANY KEY: RESUME')
}

function overDialog() {
  clip(FIELD[0], FIELD[1], FIELD[2], FIELD[3])
  const lines = gems ? ['DISTANCE ' + S.distance, 'GEMS ' + S.gems, 'SCORE ' + S.score] : ['DISTANCE ' + S.distance]
  drawGameOver(FIELD[0], FIELD[1], FIELD[2], FIELD[3], 'CRASHED', lines, rank, scores, overReady, 'TAP OR ANY KEY')
}

/** The title: a still cave, the flyer hovering, and a card beside it. */
function titleScreen(now: number) {
  hover(now)
  const page = scores.length ? (((now - idleFrom) / 6000) | 0) & 1 : 0
  if (page === titlePage) return
  titlePage = page
  const fx = FIELD[0]
  const fy = FIELD[1]
  const fw = FIELD[2]
  const fh = FIELD[3]
  clip(fx, fy, fw, fh)
  // The card sits right of the flyer where there is room, else in the middle
  // (on a round panel, right of the flyer in the circle).
  const left = round ? Math.max(4, ((cols / 4) | 0) + 8 - fx) : fw >= 100 ? ((fw / 4) | 0) + 10 : 4
  const cw = fw - left - (round ? 1 : 4)
  const s = fitScale(20, cw - 4, 2)
  const big = Math.max(1, Math.min(fitScale(6, cw - 6, 4), Math.floor(fh / 4.5 / 12)))
  const ch = Math.min(fh - 8, 13 * big + 46 * s + 12)
  const cy = fy + ((fh - ch) >> 1)
  dialog(fx + left, cy, cw, ch)
  const cx = fx + left + (cw >> 1)
  let y = cy + 3
  // At one cell a dot the name has no shadow, which would smear its letters.
  if (big > 1) {
    title('CAVE', cx, y, big, UI_TITLE, UI_SHADOW)
    title('FLYER', cx, y + 6 * big, big, UI_TITLE, UI_SHADOW)
  } else {
    textCenter('CAVE', cx, y, 1, UI_TITLE, true)
    textCenter('FLYER', cx, y + 6, 1, UI_TITLE, true)
  }
  y += 13 * big + 2
  const prompt = cy + ch - 7 * s - 2
  if (page === 0) {
    // The rules in the middle of the room between the name and the prompt.
    const linesH = (gems ? 19 : 12) * s
    y += Math.max(0, (prompt - y - 2 * s - linesH) >> 1)
    textCenter('HOLD TO RISE', cx, y, s, UI_TEXT)
    textCenter('LET GO TO FALL', cx, y + 7 * s, s, UI_TEXT)
    if (gems) textCenter('CATCH THE GEMS', cx, y + 14 * s, s, UI_ACCENT)
  } else drawScores(scores.slice(0, 3), cx, y, s)
  textCenter('TAP OR ANY KEY', cx, prompt, s, UI_BLINK)
}

function colors(now: number) {
  trailColors(pal, trailHead(), cave, hc)
  if (!hc) {
    pal[GLOW] = (now >> 7) & 1 ? 0xffd040 : 0xff9a3a
    // The score flashes the gem's color when one is caught.
    pal[HUD_TEXT] = takeSparkle() ? CAVES[cave][GEM] : CAVES[cave][HUD_TEXT]
  }
  blink(pal, now, hc ? 0xffffff : 0xf4f0ff, hc ? 0 : 0x8080a0)
}
