// Paddle duel: a paddle-and-ball game for two people at a touch frame on a
// table, or one against the computer, in the 8-bit palette mode. Each
// player drags their own paddle in their half (every finger is followed on
// its own, so both play at once); the ball comes off a paddle at an angle
// from where it hit and gets faster with every return. First to the
// match's points wins. Twists: posts in the middle, two balls.
//
// Keys: W / S (or A / D) for the left or top paddle, the arrows for the
// other, Space or Enter to start, P or Escape to pause; against the computer
// any of them moves yours. GPIO buttons by the "Buttons" setting.
import { box, clip, target, textCenter, textWidth, title } from './gfx'
import {
  A, B, DOWN, LEFT, RIGHT, START, TAP, UP, drags, handle, held as heldNow, lastTapX, lastTapY, press, ptrX, ptrY,
  releaseAll, setButtons, setHitTest, take,
} from './input'
import {
  UI_BLINK, UI_BORDER, UI_DIALOG, UI_DIM, UI_FACE, UI_ICON, UI_SHADOW, UI_TEXT, UI_TITLE, blink, cardCell, cellSize, choice,
  clockReset, dialog, drawPause, drawSlowCard, fastScreen, fitScale, highContrast, pauseChoice, stepsDue, uiColors, reseed,
} from './ui'
import {
  FIELD, PAUSE, centrePaddles, draw, drawField, flashing, lengthV, newMatch, resume, score, setField, setMatchTo,
  roundField, sideways, snapshot, tick, toU, toV, winnerOf,
} from './game'

const STEP_MS = 1000 / 60
const IDLE_MS = 30000

// The table: the field, its lines, each player's paddle, shade and score,
// the ball, its glow and trail, posts, sparks and the pause icon.
const COLORS = [0x0d2622, 0x2f5e54, 0x5a8a7e, 0xff8a3a, 0xa8481a, 0x6a3a22, 0x3ac8ff, 0x1a6a9a, 0x1f5470,
  0xffffff, 0xfff6c0, 0x7aa89a, 0x3e6a60, 0x1f4a42, 0x9ad8c8, 0xfff0a0, 0x9ad8c8]
const INK = '01111111111001111'
const THEME = {
  title: [0xfff6c0, 0xffd27a, 0xff9a4a, 0xff6a3a, 0xd83a3a], shadow: 0x061412, panel: 0x0a1c18, edge: 0x2f5e54,
  border: 0x5a8a7e, face: 0x163a33, lit: 0x3ac8ff, icon: 0xe8fff8, iconLit: 0x06201a, text: 0xe8fff8,
  dim: 0x8ab8aa, dialog: 0x0a1c18, dialogEdge: 0x9ad8c8, accent: 0x3ac8ff, good: 0xffe14a,
}

let cells: Uint8Array | null = null
let bg: Uint8Array = new Uint8Array(1)
let cols = 0
let rows = 0
let px = 4
let width = 0
let height = 0
const pal = new Uint32Array(256)
const opts = { width: 1, height: 1, pixelSize: 1 }
// Where the cards and dialogs go: the whole grid, or on a round panel
// (context.round) the field inside the circle.
let round = false
let AX = 0
let AY = 0
let AW = 0
let AH = 0
// The title card's room on a round panel: taller than the field, inside the circle.
let titleRoom: number[] | null = null

type Mode = 'title' | 'play' | 'pause' | 'over' | 'slow'
let mode: Mode = 'title'
let idleFrom = 0
let overAt = 0
let overReady = false
let snapAt = 0
let steps = 0
let vsComputer = true
let asked = 0 // a key that picked the players: 1 or 2

let settingsAt = 0
let layoutKey = ''
let hc = false
let fast = true
let difficulty = 1
let points = 7
let twist = 'none'
let faster = 1.05
let defaultMode = 'computer'
let record: any = {}

// The title's two buttons: x, y, w, h each (1 player, 2 players).
const pick = new Int16Array(8)

// W / S or A / D: the first paddle (left, top); the arrows: the second.
function keys(code: string): number {
  switch (code) {
    case 'KeyW': case 'KeyA': return LEFT
    case 'KeyS': case 'KeyD': return RIGHT
    case 'ArrowUp': case 'ArrowLeft': return UP
    case 'ArrowDown': case 'ArrowRight': return DOWN
    case 'Space': case 'Enter': case 'NumpadEnter': case 'KeyZ': return A
    case 'KeyP': case 'Escape': return START
    case 'Digit1': case 'Numpad1': asked = 1; return A
    case 'Digit2': case 'Numpad2': asked = 2; return A
  }
  return 0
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
  if (mode === 'title') {
    let players = 0
    if (pressed & TAP) players = hitPick(lastTapX() / px, lastTapY() / px)
    if (!players && pressed & (A | START)) players = asked || (defaultMode === 'two' ? 2 : 1)
    asked = 0
    if (players) {
      start(now, players === 1)
      pressed = 0
    }
  } else if (mode === 'pause' || (mode === 'over' && overReady)) {
    let choice = 0
    if (pressed & TAP) choice = pauseChoice(lastTapX() / px, lastTapY() / px)
    if (choice === 1 || pressed & (A | START)) {
      if (mode === 'pause') unpause(now)
      else start(now, vsComputer)
    } else if (choice === 2 || pressed & B) menu(now)
    pressed = 0
  } else if (mode === 'over' && now - overAt > 1500) {
    overReady = true
    overDialog()
  }
  if (mode === 'play') {
    if (pressed & START) pause()
    else play(now, held)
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
  else if (event === 'forward') press(mode === 'play' ? 0 : A)
  else if (handle(event, context.payload || {}, keys) < 0) return false
  idleFrom = Date.now()
  return mode !== 'play' && mode !== 'slow'
}

// --- settings and the layout -------------------------------------------------------------

function settings(app: any, w: number, h: number, now: number) {
  settingsAt = now
  const st = app.state
  const frame = app.frame
  const fresh = !cells
  if (fresh) record = readRecord(st.record)
  hc = highContrast(st.contrast, frame)
  fast = fastScreen(frame)
  difficulty = ['easy', 'normal', 'hard'].indexOf(choice(st.difficulty, ['normal', 'easy', 'hard']))
  points = Number(choice(st.points, ['7', '5', '11', '15']))
  setMatchTo(points)
  twist = choice(st.twist, ['none', 'blocks', 'balls', 'both'])
  faster = [1.03, 1.05, 1.08][['gentle', 'normal', 'fast'].indexOf(choice(st.speedUp, ['normal', 'gentle', 'fast']))]
  defaultMode = choice(st.mode, ['computer', 'two'])
  setButtons(st.buttons)
  for (let i = 0; i < COLORS.length; i++) pal[i] = hc ? (INK[i] === '1' ? 0xffffff : 0) : COLORS[i]
  uiColors(pal, THEME, hc)
  const sides = choice(st.sides, ['auto', 'across', 'updown'])
  const across = sides === 'across' || (sides === 'auto' && h <= w * 1.1)
  const size = cellSize(st.pixelSize, w, h, 110)
  const key = [w, h, size, across, fast, twist, round].join(':')
  if (key === layoutKey && !fresh) return
  layoutKey = key
  width = w
  height = h
  px = fast ? size : cardCell(size, w)
  cols = Math.max(40, Math.floor(w / px))
  rows = Math.max(40, Math.floor(h / px))
  cells = new Uint8Array(cols * rows)
  bg = new Uint8Array(cols * rows)
  opts.width = cols
  opts.height = rows
  opts.pixelSize = px
  target(cells, cols, rows)
  if (!fast) {
    mode = 'slow'
    drawSlowCard(cols, rows, 'PADDLE DUEL', ['A PADDLE GAME FOR TWO AT A', 'FAST TOUCH SCREEN: LCD OR HDMI.', '',
      'ON E-PAPER IT SLEEPS HERE.', '', recordLine()], null)
    return
  }
  const room = round ? roundField(cols, rows, px, across) : null
  AX = room ? room[0] : 0
  AY = room ? room[1] : 0
  AW = room ? room[2] : cols
  AH = room ? room[3] : rows
  setField(cells, bg, cols, rows, across, px, room)
  if (room) {
    const r = Math.min(cols, rows) / 2 - Math.ceil(12 / px)
    const th = Math.floor(r * 1.45)
    const tw = 2 * Math.floor(Math.sqrt(r * r - (th / 2) * (th / 2)))
    titleRoom = [Math.round((cols - tw) / 2), Math.round((rows - th) / 2), tw, th]
  } else titleRoom = null
  setHitTest((x, y) => {
    // The pause button on the middle line; anything else is a paddle's finger.
    if (mode !== 'play') return 0
    const u = toU(x, y, px)
    const v = toV(x, y, px)
    return u >= PAUSE[0] - 1 && u < PAUSE[0] + PAUSE[2] + 1 && v >= PAUSE[1] - 1 && v < PAUSE[1] + PAUSE[2] + 1 ? START : 0
  })
  if (fresh) {
    reseed(now)
    idleFrom = now
    const snap = frameos.recall('snap') as any
    if (snap && snap.mode) {
      vsComputer = snap.mode === 'computer'
      resume(snap, twist, faster)
      mode = 'pause'
    } else mode = 'title'
  } else if (mode === 'play' || mode === 'pause') {
    const snap = snapshot()
    resume(snap, twist, faster)
    mode = 'pause'
  } else if (mode === 'slow' || mode === 'over') mode = 'title'
  if (mode === 'title') titleScreen()
  else {
    draw(0)
    pauseDialog()
  }
}

function readRecord(raw: any): any {
  let r = raw
  if (typeof r === 'string') {
    try {
      r = JSON.parse(r)
    } catch (e) {
      r = null
    }
  }
  return r && typeof r === 'object' ? r : {}
}

function recordLine(): string {
  const key = ['easy', 'normal', 'hard'][difficulty]
  const r = record[key]
  if (!r || !(r[0] + r[1])) return ''
  return 'VS COMPUTER: ' + r[0] + ' WON ' + r[1] + ' LOST'
}

// --- the modes ----------------------------------------------------------------------------------

function start(now: number, computer: boolean) {
  vsComputer = computer
  mode = 'play'
  steps = 0
  centrePaddles()
  newMatch(twist, faster)
  clockReset(now)
}

function play(now: number, held: number) {
  // Fingers: each in its half moves that half's paddle; against the computer, any finger moves yours.
  let aim0 = -1
  let aim1 = -1
  const half = lengthV() / 2
  for (let id = 0; id < drags.length; id++) {
    if (!drags[id]) continue
    const u = toU(ptrX[id], ptrY[id], px)
    if (vsComputer || toV(ptrX[id], ptrY[id], px) >= half) aim1 = u
    else aim0 = u
  }
  const move0 = held & LEFT ? -1 : held & RIGHT ? 1 : 0
  let move1 = held & UP ? -1 : held & DOWN ? 1 : 0
  if (vsComputer && !move1) move1 = move0
  const n = stepsDue(now, STEP_MS, 4)
  for (let i = 0; i < n && winnerOf() < 0; i++) tick(vsComputer ? 0 : move0, move1, aim0, aim1, vsComputer ? difficulty : -1)
  steps++
  draw(steps)
  if (winnerOf() >= 0) {
    mode = 'over'
    overAt = now
    overReady = false
    idleFrom = now
    frameos.remember('snap', null)
    if (vsComputer) {
      const key = ['easy', 'normal', 'hard'][difficulty]
      const r = record[key] || [0, 0]
      if (winnerOf() === 1) r[0]++
      else r[1]++
      record[key] = r
      frameos.setState('record', record)
    }
    overDialog()
    return
  }
  if (now - snapAt > 1000) {
    snapAt = now
    const snap: any = snapshot()
    snap.mode = vsComputer ? 'computer' : 'two'
    frameos.remember('snap', snap)
  }
}

function pause() {
  mode = 'pause'
  releaseAll()
  const snap: any = snapshot()
  snap.mode = vsComputer ? 'computer' : 'two'
  frameos.remember('snap', snap)
  pauseDialog()
}

function unpause(now: number) {
  mode = 'play'
  cells!.set(bg)
  draw(steps)
  clockReset(now)
}

function menu(now: number) {
  mode = 'title'
  idleFrom = now
  frameos.remember('snap', null)
  titleScreen()
}

function pauseDialog() {
  clip(0, 0, cols, rows)
  drawPause(AX, AY, AW, AH, 'P: RESUME', 'PAUSED', score[0] + ' - ' + score[1])
}

function overDialog() {
  clip(0, 0, cols, rows)
  cells!.set(bg)
  const won = winnerOf()
  const across = sideways()
  const head = vsComputer ? (won === 1 ? 'YOU WIN!' : 'COMPUTER WINS') : across
    ? (won === 0 ? 'LEFT WINS!' : 'RIGHT WINS!') : (won === 0 ? 'TOP WINS!' : 'BOTTOM WINS!')
  const line = score[0] + ' - ' + score[1]
  if (overReady) drawPause(AX, AY, AW, AH, '', head, line, 'AGAIN', 'MENU')
  else {
    const s = fitScale(head.length, AW - 8, 4)
    title(head, AX + (AW >> 1), AY + (AH >> 1) - 3 * s, s, UI_TITLE, UI_SHADOW)
  }
}

/** The title: the table, and a card with the two ways to play. */
function titleScreen() {
  drawField(false)
  centrePaddles()
  draw(0)
  clip(0, 0, cols, rows)
  const rec = recordLine()
  const AX = titleRoom ? titleRoom[0] : 0
  const AY = titleRoom ? titleRoom[1] : 0
  const AW = titleRoom ? titleRoom[2] : cols
  const AH = titleRoom ? titleRoom[3] : rows
  // The biggest text that fits: the name at twice the size of the rest.
  let s = fitScale(20, AW - 8, 3)
  let big = 1
  for (; ; s--) {
    big = Math.max(1, Math.min(fitScale(7, AW - 10, 5), 2 * s))
    if (s === 1 || 13 * big + (41 + (rec ? 7 : 0)) * s + 8 <= AH - 4) break
  }
  // Its lines four cells clear of its sides.
  const dw = Math.min(AW - 4, Math.max(textWidth('PADDLE', big) + 8 * s, 40 * s, textWidth(rec, s) + 8 * s,
    textWidth('TAP ONE TO PLAY', s) + 8 * s))
  const dh = Math.min(AH - 4, 13 * big + 41 * s + (rec ? 7 * s : 0) + 8)
  const dx = AX + ((AW - dw) >> 1)
  const dy = AY + ((AH - dh) >> 1)
  dialog(dx, dy, dw, dh)
  const cx = AX + (AW >> 1)
  title('PADDLE', cx, dy + 3, big, UI_TITLE, UI_SHADOW)
  title('DUEL', cx, dy + 3 + 6 * big, big, UI_TITLE, UI_SHADOW)
  let y = dy + 4 + 13 * big
  const bw = dw - 6 * s
  const bh = 11 * s
  for (let i = 0; i < 2; i++) {
    const label = i === 0 ? '1 PLAYER' : '2 PLAYERS'
    const first = (defaultMode === 'two') === (i === 1)
    box(dx + 3 * s, y, bw, bh, UI_FACE, first ? UI_TITLE + 2 : UI_BORDER, UI_DIALOG)
    textCenter(label, cx, y + 3 * s, s, UI_ICON)
    pick[i * 4] = dx + 3 * s
    pick[i * 4 + 1] = y
    pick[i * 4 + 2] = bw
    pick[i * 4 + 3] = bh
    y += bh + 3 * s
  }
  textCenter('FIRST TO ' + points, cx, y, s, UI_TEXT)
  y += 7 * s
  if (rec) {
    textCenter(rec, cx, y, s, UI_DIM)
    y += 7 * s
  }
  textCenter('TAP ONE TO PLAY', cx, dy + dh - 7 * s - 1, s, UI_BLINK)
}

function hitPick(x: number, y: number): number {
  for (let i = 0; i < 2; i++) {
    const at = i * 4
    if (x >= pick[at] && y >= pick[at + 1] && x < pick[at] + pick[at + 2] && y < pick[at + 1] + pick[at + 3]) return i + 1
  }
  return 0
}

function colors(now: number) {
  // A point lights the table in the scorer's color for a moment.
  const f = mode === 'play' ? flashing() : 0
  pal[FIELD] = hc ? 0 : f === 1 ? 0x3a2a1e : f === 2 ? 0x16344a : COLORS[FIELD]
  blink(pal, now, hc ? 0xffffff : THEME.text, hc ? 0 : THEME.dim)
}
