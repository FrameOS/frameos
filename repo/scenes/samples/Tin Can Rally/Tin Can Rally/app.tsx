// Tin Can Rally: a kart racer in the 8-bit palette mode. Eight critters from
// a junkyard town race karts made of cans: three cups of four tracks for
// points against the seven others, time trials for medals, and twelve
// challenges for stars. Crates on the track hold items (a soda rocket, a
// jelly blob to drop, a hop can to throw, a soap bubble), pads boost, and a
// drift held through a bend pays out a boost of its own.
//
// The world is a flat map seen from behind the kart (world.ts), drawn a row
// of cells at a time into one Uint8Array for frameos.pixels. Keys: arrows or
// WASD steer, Space or Shift drifts, X or C uses the item, Down brakes,
// Escape or P pauses. Touch: the buttons along the bottom, or a finger on
// either half of the road. A frame's own keys: Prev and Next steer (or pick
// a lane, with the steering assist), Action uses the item, Back pauses.
import { DRIVERS, CUPS, TRACKS, POINTS, CLASSES, CHALLENGES, C_TIME, C_NUTS, C_DUEL, C_DRIFT, SODA3 } from './data'
import {
  BLINK, DIM, DRIVER, FACE, FACE_LIT, GOLD, INK, ICONS, PANEL, RIM, SEL, TEXT, baseColors, makeKarts, paperColors,
  trackColors,
} from './art'
import { blit, panel, rect, setClip, setGrid, textC, textW } from './draw'
import { BACK, DOWN, DRIFT, ITEM, LEFT, OK, PAUSE, RIGHT, TAP, UP, fingerX, freeFinger, handle, held, lastKind, lastTap, releaseAll, setHitTest, take } from './input'
import { M_CH, M_DEMO, M_GP, M_TT, R, clock, draw, giveItem, hud, kd, myItem, results, run, setHud, setRival, startRace } from './race'
import type { Controls } from './race'
import { BACK_ID, GO_ID, NEXT_ID, PREV_ID, card, challenges, cups, drivers, hitAt, mainMenu, podium, setScreen, shelf, slowCard, table, title, tracks } from './screens'
import type { Area } from './screens'
import { VW, VX, loadTrack, makeHills, makeMini, parLap, rand, setView, srand } from './world'

let cells: Uint8Array | null = null
const pal = new Uint32Array(256)
const opts = { width: 1, height: 1, pixelSize: 1 }
let cols = 0
let rows = 0
let px = 5
let width = 0
let height = 0
let round = false
let layoutKey = ''
const A: Area = { x: 0, y: 0, w: 1, h: 1, u: 1 }

type Mode = 'title' | 'menu' | 'driver' | 'cup' | 'tracks' | 'challenges' | 'shelf' | 'race' | 'pause' | 'results' |
  'standings' | 'podium' | 'done' | 'slow'
let mode: Mode = 'title'
let sel = 0
let after: 'gp' | 'tt' | 'ch' = 'gp'
let idleFrom = 0
let dirty = true

// The settings, read about once a second.
let settingsAt = 0
let hc = false
let fast = true
let laps = 3
let steering = 'auto'
let showPad = true

// --- what is kept ---------------------------------------------------------------

type GrandPrix = { cup: number; cls: number; race: number; pts: number[] }
type Progress = { cups: number[][]; best: number[]; medals: number[]; stars: number[]; driver: number; cls: number; gp: GrandPrix | null }
let P: Progress = blank()

function blank(): Progress {
  return { cups: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], best: new Array(12).fill(0), medals: new Array(12).fill(0),
    stars: new Array(12).fill(0), driver: 0, cls: 1, gp: null }
}

function nums(v: any, n: number, max: number): number[] {
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    const x = Array.isArray(v) ? +v[i] : 0
    out.push(x > 0 && x <= max ? x : 0)
  }
  return out
}

/** The private `progress` field: trophies, best times, medals, stars, a cup in progress. */
function readProgress(raw: any): Progress {
  let v = raw
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch (e) {
      v = null
    }
  }
  const p = blank()
  if (!v || typeof v !== 'object') return p
  for (let c = 0; c < 3; c++) p.cups[c] = nums(v.cups && v.cups[c], 3, 3)
  p.best = nums(v.best, 12, 3600)
  p.medals = nums(v.medals, 12, 3)
  p.stars = nums(v.stars, 12, 3)
  p.driver = Math.max(0, Math.min(7, v.driver | 0))
  p.cls = Math.max(0, Math.min(2, v.cls ?? 1))
  const g = v.gp
  if (g && typeof g === 'object' && g.cup >= 0 && g.cup < 3 && g.race > 0 && g.race < 4) {
    p.gp = { cup: g.cup | 0, cls: Math.max(0, Math.min(2, g.cls | 0)), race: g.race | 0, pts: nums(g.pts, 8, 999) }
  }
  return p
}

function save() {
  frameos.setState('progress', JSON.parse(JSON.stringify(P)))
}

function starCount(): number {
  let n = 0
  for (const s of P.stars) n += s
  return n
}

function trophyCount(): number {
  let n = 0
  for (const c of P.cups) for (const t of c) if (t) n++
  return n
}

// --- the frame ---------------------------------------------------------------------

let last = 0
let owed = 0

function stepsDue(now: number): number {
  let gap = now - last
  last = now
  if (gap < 0 || gap > 300) gap = 1000 / 60
  owed += gap
  let n = Math.floor(owed / (1000 / 60))
  owed -= n * (1000 / 60)
  if (n > 4) {
    n = 4
    owed = 0
  }
  return n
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
  // In a race the presses are the race's (controls()); elsewhere they pick.
  if (mode !== 'race') react(take(), now)
  frame(now)
  // Blink by the palette alone.
  pal[BLINK] = ((now / 450) | 0) & 1 ? pal[DIM] : pal[TEXT]
  const animated = mode === 'race' || mode === 'title'
  if (!animated || (mode === 'title' && now - idleFrom > 40000)) frameos.setNextSleep(3600)
  return frameos.pixels(cells!, pal, opts)
}

export function onEvent(app, context) {
  const event = context.event
  if (event === 'close') {
    releaseAll()
    if (mode === 'race') pauseRace()
    return false
  }
  if (event === 'open') return mode !== 'slow'
  if (!handle(event, context.payload || {}, Date.now())) return false
  idleFrom = Date.now()
  return mode !== 'race' && mode !== 'slow'
}

// --- settings and the layout --------------------------------------------------------

function settings(app: any, w: number, h: number, now: number) {
  settingsAt = now
  const st = app.state
  const fresh = !cells
  if (fresh) {
    P = readProgress(st.progress)
    makeKarts()
  }
  hc = st.contrast === 'high' || ((st.contrast || 'auto') === 'auto' && app.frame.color === false)
  fast = app.frame.fast ?? !app.frame.paper
  laps = Math.max(1, Math.min(5, Number(st.laps) || 3))
  steering = ['auto', 'on', 'off'].indexOf(st.steering) >= 0 ? st.steering : 'auto'
  showPad = st.controls !== 'off'
  baseColors(pal, hc)
  const asked = Number(st.pixelSize) | 0
  const size = asked >= 1 ? Math.min(16, asked) : Math.max(2, Math.round(Math.min(w, h) / (fast ? 100 : 160)))
  const key = [w, h, size, fast, round, showPad].join(':')
  if (key === layoutKey && !fresh) {
    if (TRACK_LOADED >= 0) trackColors(pal, TRACKS[TRACK_LOADED].theme, hc)
    if (mode === 'slow') paperColors(pal, !hc)
    return
  }
  layoutKey = key
  width = w
  height = h
  racePx = size
  // The menus want 108 cells across and 96 down where the menus go: finer cells
  // where the race's leave fewer (a square, a portrait or a round panel).
  const side = round ? Math.min(w, h) * 0.72 : 0
  menuPx = Math.max(1, Math.min(size, Math.floor((round ? side : w) / 108), Math.floor((round ? side : h) / 96)))
  grid(gridOf(mode))
  setHitTest(hitTest)
  if (!fast) {
    mode = 'slow'
    paperColors(pal, !hc)
    slowCard(A, P.cups, P.medals, starCount())
    return
  }
  if (fresh) {
    idleFrom = now
    toTitle()
  } else if (mode === 'race') {
    // A new size mid-race: the view again, and a pause.
    raceView()
    pauseRace()
  } else if (mode === 'title') demoView()
  dirty = true
}

let racePx = 5
let menuPx = 5

/** The race and the title's race have the race's cells; the menus theirs. */
function gridOf(m: Mode): number {
  return m === 'race' || m === 'title' || m === 'pause' || m === 'done' || m === 'slow' ? racePx : menuPx
}

/** Cells of `size` pixels over the canvas, and the area the menus and numbers keep to. */
function grid(size: number) {
  px = size
  cols = Math.max(48, Math.floor(width / px))
  rows = Math.max(48, Math.floor(height / px))
  cells = new Uint8Array(cols * rows)
  opts.width = cols
  opts.height = rows
  opts.pixelSize = px
  setGrid(cells, cols, rows)
  cells.fill(INK)
  if (round) {
    const side = Math.floor(Math.min(cols, rows) * 0.72)
    A.x = (cols - side) >> 1
    A.y = (rows - side) >> 1
    A.w = side
    A.h = side
  } else {
    A.x = 0
    A.y = 0
    A.w = cols
    A.h = rows
  }
  A.u = Math.max(1, Math.floor(Math.min(A.w, A.h) / 120))
  setScreen(0, 0, cols, rows)
}

/** Moves to the cells the mode draws in, when they are not the ones there are. */
function ensureGrid() {
  const want = gridOf(mode)
  if (want === px) return
  grid(want)
  if (mode === 'title') demoView()
  else if (want === racePx) raceView()
  dirty = true
}

let TRACK_LOADED = -1

function useTrack(t: number, nuts: boolean) {
  loadTrack(TRACKS[t], nuts)
  TRACK_LOADED = t
  trackColors(pal, TRACKS[t].theme, hc)
}

// The on-screen buttons of a race, x, y, w, h and bits each.
const pad = new Int16Array(5 * 6)
let padCount = 0
let barY = 0

function raceView() {
  padCount = 0
  barY = A.y + A.h
  if (showPad) {
    const edge = Math.max(2, Math.ceil(20 / px))
    let bs = Math.max(8, Math.ceil(56 / px))
    const gap = Math.max(1, Math.round(bs / 6))
    const add = (bits: number, x: number, y: number, w: number) => {
      pad.set([x, y, w, bs, bits], padCount * 5)
      padCount++
    }
    if (round) {
      // Over the world: the arrows where the circle is widest, the rest on its axis.
      const r = Math.min(cols, rows) >> 1
      const cx = cols >> 1
      const cy = rows >> 1
      bs = Math.max(7, Math.min(bs, Math.floor(r * 0.27)))
      const pauseW = Math.max(5, Math.round(bs * 0.7))
      add(LEFT, cx - r + edge, cy - (bs >> 1), bs)
      add(RIGHT, cx + r - edge - bs, cy - (bs >> 1), bs)
      const low = cy + Math.round(r * 0.6) - (bs >> 1)
      add(DRIFT, cx - Math.round(r * 0.5) - (bs >> 1), low, bs)
      add(ITEM, cx + Math.round(r * 0.5) - (bs >> 1), low, bs)
      add(PAUSE, cx - (pauseW >> 1), cy - r + edge + 1, pauseW)
    } else {
      const pauseW = Math.max(6, Math.round(bs * 0.7))
      while (bs > 6 && 2 * edge + 4 * bs + 2 * gap + pauseW + 4 * gap > A.w) bs--
      barY = A.y + A.h - (bs + 2 * gap + 1)
      const y = barY + gap + 1
      add(LEFT, A.x + edge, y, bs)
      add(RIGHT, A.x + edge + bs + gap, y, bs)
      add(PAUSE, A.x + ((A.w - pauseW) >> 1), y, pauseW)
      add(DRIFT, A.x + A.w - edge - 2 * bs - gap, y, bs)
      add(ITEM, A.x + A.w - edge - bs, y, bs)
    }
  }
  views()
}

function demoView() {
  padCount = 0
  barY = A.y + A.h
  views()
}

// The world fills the screen above the buttons (on a round panel, past the
// square the numbers keep to).
function views() {
  if (round) setView(0, 0, cols, rows)
  else setView(A.x, A.y, A.w, barY - A.y)
  setHud(A.x, A.y, A.w, barY - A.y, !round)
  makeHills()
  makeMini(Math.max(16, Math.min(60, Math.floor(Math.min(A.w, barY - A.y) * 0.3))))
}

function hitTest(x: number, y: number): number {
  if (mode !== 'race') return 0
  const cx = Math.floor(x / px)
  const cy = Math.floor(y / px)
  for (let i = 0; i < padCount; i++) {
    const at = i * 5
    const g = 1
    if (cx >= pad[at] - g && cy >= pad[at + 1] - g && cx < pad[at] + pad[at + 2] + g && cy < pad[at + 1] + pad[at + 3] + g) return pad[at + 4]
  }
  return 0
}

function drawPad(bits: number) {
  if (!padCount) return
  setClip(0, 0, cols, rows)
  if (!round) {
    rect(A.x, barY, A.w, A.y + A.h - barY, PANEL)
    rect(A.x, barY, A.w, 1, RIM)
  }
  for (let i = 0; i < padCount; i++) {
    const at = i * 5
    const x = pad[at]
    const y = pad[at + 1]
    const w = pad[at + 2]
    const h = pad[at + 3]
    const b = pad[at + 4]
    const lit = (bits & b) !== 0
    panel(x, y, w, h, lit ? FACE_LIT : FACE, lit ? SEL : RIM)
    const ink = lit ? INK : TEXT
    const cx = x + (w >> 1)
    const cy = y + (h >> 1)
    const r = Math.max(2, Math.round(w * 0.22))
    if (b === LEFT || b === RIGHT) {
      for (let k = 0; k <= r; k++) {
        const col = b === LEFT ? cx - (r >> 1) + k : cx + (r >> 1) - k
        rect(col, cy - k, 1, 2 * k + 1, ink)
      }
    } else if (b === PAUSE) {
      const bw = Math.max(1, Math.round(w / 6))
      rect(cx - bw - 1, cy - r, bw, 2 * r, ink)
      rect(cx + 1, cy - r, bw, 2 * r, ink)
    } else if (b === DRIFT) {
      const word = textW('DRIFT', 1) <= w - 2 ? 'DRIFT' : 'D'
      textC(word, cx, cy - 2, 1, ink)
    } else {
      const icon = R.mode !== M_DEMO && w >= 12 ? myItem() : 0
      if (icon) blit(ICONS[icon], cx - (ICONS[icon].w >> 1), cy - (ICONS[icon].h >> 1))
      else textC(textW('ITEM', 1) <= w - 2 ? 'ITEM' : 'I', cx, cy - 2, 1, ink)
    }
  }
}

// --- the modes -------------------------------------------------------------------------------

let demoTrack = 0
let demoFrom = 0

function toTitle() {
  mode = 'title'
  srand(Date.now())
  demoTrack = Math.floor(rand() * TRACKS.length)
  useTrack(demoTrack, false)
  demoView()
  const order = [0, 1, 2, 3, 4, 5, 6, 7]
  for (let i = 7; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const t = order[i]
    order[i] = order[j]
    order[j] = t
  }
  startRace(M_DEMO, order, -1, 99, 0.96)
  demoFrom = Date.now()
  last = Date.now()
}

function menuItems(): string[] {
  const items = ['GRAND PRIX', 'TIME TRIAL', 'CHALLENGES', 'TROPHY SHELF']
  if (P.gp) items.unshift('GO ON WITH THE ' + CUPS[P.gp.cup].name.replace(' CUP', ''))
  return items
}

function toMenu() {
  mode = 'menu'
  sel = 0
}

/** Moves `sel` by the arrows through `n` items (Next and Prev walk them all). */
function walk(pressed: number, n: number, across = 1) {
  if (pressed & (UP)) sel = (sel - across + n) % n
  if (pressed & DOWN) sel = (sel + across) % n
  if (pressed & LEFT) sel = (sel - 1 + n) % n
  if (pressed & RIGHT) sel = (sel + 1) % n
}

function tapped(pressed: number): number {
  if (!(pressed & TAP)) return -2
  const [x, y] = lastTap()
  return hitAt(Math.floor(x / px), Math.floor(y / px))
}

function react(pressed: number, now: number) {
  if (!pressed) return
  dirty = true
  const tap = tapped(pressed)
  const pick = (pressed & (OK | DRIFT)) !== 0
  const back = (pressed & BACK) !== 0 || tap === BACK_ID
  if (mode === 'title') {
    if (pressed & (OK | DRIFT | TAP | ITEM | LEFT | RIGHT | UP | DOWN)) toMenu()
  } else if (mode === 'menu') {
    const items = menuItems()
    if (back) return toTitle()
    walk(pressed, items.length)
    let go = pick ? sel : tap >= 0 && tap < items.length ? tap : -1
    if (go < 0) return
    if (!P.gp) go++
    if (go === 0) continueCup()
    else if (go === 1) chooseDriver('gp')
    else if (go === 2) chooseDriver('tt')
    else if (go === 3) chooseDriver('ch')
    else {
      mode = 'shelf'
    }
  } else if (mode === 'driver') {
    if (back) return toMenu()
    if (pressed & (LEFT | RIGHT | UP | DOWN)) {
      walk(pressed, 8, 4)
      return
    }
    let go = pick
    if (tap >= 0 && tap < 8) {
      go = tap === sel
      sel = tap
    } else if (tap === PREV_ID) sel = (sel + 7) % 8
    else if (tap === NEXT_ID) sel = (sel + 1) % 8
    else if (tap === GO_ID) go = true
    if (!go) return
    P.driver = sel
    save()
    if (after === 'gp') {
      mode = 'cup'
      sel = 0
    } else if (after === 'tt') {
      mode = 'tracks'
      sel = 0
    } else {
      mode = 'challenges'
      sel = 0
    }
  } else if (mode === 'cup') {
    if (back) return chooseDriver('gp')
    walk(pressed, 4)
    const go = pick ? sel : tap >= 0 && tap < 4 ? tap : -1
    if (go === 3) {
      P.cls = (P.cls + 1) % 3
      sel = 3
      save()
    } else if (go >= 0) startCup(go)
  } else if (mode === 'tracks') {
    if (back) return chooseDriver('tt')
    walk(pressed, TRACKS.length)
    const go = pick ? sel : tap >= 0 && tap < TRACKS.length ? tap : -1
    if (go >= 0) startTrial(go)
  } else if (mode === 'challenges') {
    if (back) return chooseDriver('ch')
    walk(pressed, CHALLENGES.length)
    const go = pick ? sel : tap >= 0 && tap < CHALLENGES.length ? tap : -1
    if (go >= 0) startChallenge(go)
  } else if (mode === 'shelf') {
    if (back || pick || tap >= 0) toMenu()
  } else if (mode === 'race') {
    if (back || pressed & PAUSE || (pressed & OK && lastKind() === 'key')) pauseRace()
  } else if (mode === 'pause') {
    walk(pressed & ~(LEFT | RIGHT), 3)
    const go = pick ? sel : tap >= 0 && tap < 3 ? tap : back ? 0 : -1
    if (go === 0) {
      mode = 'race'
      last = now
    } else if (go === 1) restart()
    else if (go === 2) quit()
  } else if (mode === 'results') {
    if (pick || tap >= 0 || back) toStandings()
  } else if (mode === 'standings') {
    if (pick || tap >= 0 || back) nextRace()
  } else if (mode === 'podium') {
    if (pick || tap >= 0 || back) {
      toMenu()
      mode = 'shelf'
    }
  } else if (mode === 'done') {
    walk(pressed & ~(LEFT | RIGHT), 2)
    const go = pick ? sel : tap >= 0 && tap < 2 ? tap : back ? 1 : -1
    if (go === 0) restart()
    else if (go === 1) {
      mode = runKind === M_TT ? 'tracks' : 'challenges'
      sel = runIndex
    }
  }
}

function chooseDriver(next: 'gp' | 'tt' | 'ch') {
  after = next
  mode = 'driver'
  sel = P.driver
}

// --- races --------------------------------------------------------------------------------------

let runKind = M_GP
let runIndex = 0 // the cup's race, the track or the challenge
let runTrack = 0
let finishedAt = 0
let lastResults: { kart: number; time: number }[] = []
let doneHead = ''
let doneLines: string[] = []
let doneInk: number[] = []
let podiumLine = ''
let podiumTrophy = 0
let podiumTop: number[] = []

const SKILL = [0.9, 0.955, 0.985]

function beginRace(track: number, kind: number, nuts: boolean) {
  runKind = kind
  runTrack = track
  useTrack(track, nuts)
  raceView()
  mode = 'race'
  finishedAt = 0
  R.assist = false
  last = Date.now()
}

function startCup(cup: number) {
  P.gp = { cup, cls: P.cls, race: 0, pts: [0, 0, 0, 0, 0, 0, 0, 0] }
  save()
  cupRace()
}

function continueCup() {
  if (!P.gp) return
  cupRace()
}

function cupRace() {
  const g = P.gp!
  beginRace(g.cup * 4 + g.race, M_GP, false)
  // The grid: on the first race the player starts at the back; after it by the points, the leader in front.
  const others = [0, 1, 2, 3, 4, 5, 6, 7].filter((d) => d !== P.driver)
  let grid: number[]
  if (g.race === 0) grid = others.concat([P.driver])
  else grid = [0, 1, 2, 3, 4, 5, 6, 7].sort((a, b) => g.pts[b] - g.pts[a] || a - b)
  startRace(M_GP, grid, grid.indexOf(P.driver), laps, SKILL[g.cls])
}

function startTrial(t: number) {
  runIndex = t
  beginRace(t, M_TT, false)
  startRace(M_TT, [P.driver], 0, laps, 1)
  giveItem(0, SODA3, 3)
}

function startChallenge(c: number) {
  runIndex = c
  const ch = CHALLENGES[c]
  beginRace(ch.track, M_CH, ch.kind === C_NUTS)
  if (ch.kind === C_DUEL) {
    const rival = ch.rival === P.driver ? (ch.rival + 1) % 8 : ch.rival
    startRace(M_CH, [rival, P.driver], 1, ch.laps, ch.pace ?? 0.93)
    setRival(ch.pace ?? 0.93)
  } else {
    startRace(M_CH, [P.driver], 0, ch.laps, 1)
    if (ch.kind === C_TIME) giveItem(0, SODA3, 3)
  }
}

function restart() {
  if (runKind === M_GP) cupRace()
  else if (runKind === M_TT) startTrial(runIndex)
  else startChallenge(runIndex)
}

function quit() {
  toMenu()
}

function pauseRace() {
  if (mode !== 'race') return
  mode = 'pause'
  sel = 0
  releaseAll()
}

let laneNow = 0
let laneAt = 0

function controls(now: number): Controls {
  const h = held()
  const p = take()
  if (p) react(p & (BACK | PAUSE | OK), now)
  R.assist = R.over || steering === 'on' || (steering === 'auto' && lastKind() === 'pad')
  let steer = 0
  if (h & LEFT) steer -= 1
  if (h & RIGHT) steer += 1
  const f = freeFinger()
  if (f >= 0) {
    const x = Math.floor(fingerX[f] / px) - VX
    if (x < VW * 0.42) steer = -1
    else if (x > VW * 0.58) steer = 1
  }
  // With the assist the arrows pick a lane: a press moves one, a key held moves on.
  const lane = (p & RIGHT ? 1 : 0) - (p & LEFT ? 1 : 0)
  if (lane) {
    laneNow = Math.max(-2, Math.min(2, laneNow + lane))
    laneAt = now
  } else if (h & (LEFT | RIGHT) && now - laneAt > 350 && lastKind() !== 'pad') {
    laneNow = Math.max(-2, Math.min(2, laneNow + (h & RIGHT ? 1 : -1)))
    laneAt = now
  }
  // A frame's Action key held drifts where the steering is the player's; a tap of it is the item.
  const drift = (h & DRIFT) !== 0 || ((h & OK) !== 0 && !R.assist && lastKind() === 'pad')
  return { steer, gas: true, brake: (h & DOWN) !== 0, drift, item: (p & ITEM) !== 0, lane: laneNow }
}

const NONE: Controls = { steer: 0, gas: true, brake: false, drift: false, item: false, lane: 0 }

function frame(now: number) {
  ensureGrid()
  if (mode === 'title') {
    run(stepsDue(now), NONE)
    draw(now)
    hud(now, '')
    const line = trophyCount() + ' TROPHIES  ' + starCount() + ' STARS'
    title(A, now, line)
    if (now - demoFrom > 45000) toTitle()
    return
  }
  if (mode === 'race') {
    const c = controls(now)
    if (mode !== 'race') return frame(now)
    run(stepsDue(now), c)
    draw(now)
    hud(now, extraLine())
    drawPad(held())
    if (R.over && !finishedAt) finishedAt = now
    if (finishedAt && now - finishedAt > 2600) finish()
    return
  }
  if (!dirty) return
  dirty = false
  const tally = trophyCount() + ' TROPHIES, ' + starCount() + ' STARS'
  if (mode === 'menu') mainMenu(A, menuItems(), sel, tally)
  else if (mode === 'driver') drivers(A, sel, after === 'gp' ? 'TO THE CUPS' : after === 'tt' ? 'TO THE TRACKS' : 'TO THE CHALLENGES')
  else if (mode === 'cup') cups(A, sel, P.cls, P.cups)
  else if (mode === 'tracks') tracks(A, sel, P.best, P.medals, clock)
  else if (mode === 'challenges') challenges(A, sel, P.stars)
  else if (mode === 'shelf') shelf(A, P.cups, P.medals, starCount())
  else if (mode === 'pause') {
    draw(now)
    hud(now, extraLine())
    card(above(), 'PAUSED', [TRACKS[runTrack].name], ['GO ON', 'START AGAIN', 'QUIT'], sel)
  } else if (mode === 'results') resultsTable()
  else if (mode === 'standings') standingsTable()
  else if (mode === 'podium') podium(A, CUPS[P.gp ? P.gp.cup : lastCup].name, podiumTop, podiumLine, podiumTrophy)
  else if (mode === 'done') {
    draw(now)
    card(above(), doneHead, doneLines, ['TRY AGAIN', runKind === M_TT ? 'OTHER TRACKS' : 'CHALLENGES'], sel, doneInk)
  }
}

/** The menus' area above the race's buttons, for a card over the race. */
function above(): Area {
  setClip(0, 0, cols, rows)
  return { x: A.x, y: A.y, w: A.w, h: barY - A.y, u: A.u }
}

function extraLine(): string {
  if (runKind === M_CH) {
    const ch = CHALLENGES[runIndex]
    if (ch.kind === C_NUTS) return 'NUTS ' + R.nuts
    if (ch.kind === C_DRIFT) return 'BOOSTS ' + R.boosts
  }
  if (runKind === M_TT && R.lapTimes.length) return 'BEST ' + clock(Math.min(...R.lapTimes))
  return ''
}

// --- the end of a race ---------------------------------------------------------------------------

let lastCup = 0

function finish() {
  lastResults = results()
  const mine = lastResults.find((r) => r.kart === 0)!
  const myTime = mine.time
  dirty = true
  sel = 0
  if (runKind === M_GP) {
    const g = P.gp!
    for (let p = 0; p < lastResults.length; p++) g.pts[kd[lastResults[p].kart]] += POINTS[p]
    g.race++
    lastCup = g.cup
    if (g.race >= 4) P.gp = null
    save()
    gpAfter = g
    mode = 'results'
    return
  }
  const par = parLap() * R.laps
  if (runKind === M_TT) {
    const medal = myTime <= par ? 1 : myTime <= par * 1.1 ? 2 : myTime <= par * 1.22 ? 3 : 0
    const t = runIndex
    const record = !P.best[t] || myTime < P.best[t]
    if (record) P.best[t] = Math.round(myTime * 10) / 10
    if (medal && (!P.medals[t] || medal < P.medals[t])) P.medals[t] = medal
    save()
    doneHead = record ? 'NEW RECORD!' : 'FINISHED'
    doneLines = ['TIME ' + clock(myTime), medal ? ['GOLD', 'SILVER', 'BRONZE'][medal - 1] + ' MEDAL' : 'NO MEDAL THIS TIME',
      'GOLD UNDER ' + clock(par)]
    doneInk = [TEXT, medal ? GOLD : DIM, DIM]
  } else {
    const ch = CHALLENGES[runIndex]
    let got = 0
    let line = ''
    if (ch.kind === C_TIME) {
      got = myTime <= par ? 3 : myTime <= par * 1.1 ? 2 : myTime <= par * 1.22 ? 1 : 0
      line = 'TIME ' + clock(myTime) + ', 3 STARS UNDER ' + clock(par)
    } else if (ch.kind === C_NUTS) {
      got = R.nuts >= ch.goal[2] ? 3 : R.nuts >= ch.goal[1] ? 2 : R.nuts >= ch.goal[0] ? 1 : 0
      line = R.nuts + ' NUTS: ' + ch.goal.join(', ') + ' FOR STARS'
    } else if (ch.kind === C_DRIFT) {
      got = R.boosts >= ch.goal[2] ? 3 : R.boosts >= ch.goal[1] ? 2 : R.boosts >= ch.goal[0] ? 1 : 0
      line = R.boosts + ' DRIFT BOOSTS: ' + ch.goal.join(', ') + ' FOR STARS'
    } else {
      const rival = lastResults.find((r) => r.kart === 1)!
      const margin = rival.time - myTime
      got = margin > ch.goal[2] ? 3 : margin > ch.goal[1] ? 2 : margin > 0 ? 1 : 0
      line = margin > 0 ? 'WON BY ' + margin.toFixed(1) + ' S' : 'LOST BY ' + (-margin).toFixed(1) + ' S'
    }
    if (got > P.stars[runIndex]) P.stars[runIndex] = got
    save()
    doneHead = got ? got + (got > 1 ? ' STARS!' : ' STAR') : 'NO STARS YET'
    doneLines = [ch.name, line]
    doneInk = [GOLD, TEXT]
  }
  mode = 'done'
}

let gpAfter: GrandPrix | null = null

function resultsTable() {
  const rows = lastResults.map((r, p) => ({
    name: DRIVERS[kd[r.kart]].name, value: clock(r.time), color: DRIVER + kd[r.kart] * 5 + 2, me: r.kart === 0,
    plus: '+' + POINTS[p],
  }))
  table(A, TRACKS[runTrack].name, rows, 'TAP OR PRESS A KEY')
}

function standingsTable() {
  const g = gpAfter!
  const order = [0, 1, 2, 3, 4, 5, 6, 7].sort((a, b) => g.pts[b] - g.pts[a] || a - b)
  const rows = order.map((d) => ({ name: DRIVERS[d].name, value: String(g.pts[d]), color: DRIVER + d * 5 + 2, me: d === P.driver }))
  table(A, 'STANDINGS ' + Math.min(4, g.race) + '/4', rows, g.race >= 4 ? 'TAP FOR THE PODIUM' : 'TAP FOR THE NEXT RACE')
}

function toStandings() {
  mode = 'standings'
}

function nextRace() {
  const g = gpAfter!
  if (g.race < 4) {
    cupRace()
    return
  }
  const order = [0, 1, 2, 3, 4, 5, 6, 7].sort((a, b) => g.pts[b] - g.pts[a] || a - b)
  podiumTop = order.slice(0, 3)
  const place = order.indexOf(P.driver)
  podiumTrophy = place < 3 ? place + 1 : 0
  if (podiumTrophy) {
    const was = P.cups[g.cup][g.cls]
    if (!was || podiumTrophy < was) P.cups[g.cup][g.cls] = podiumTrophy
    save()
  }
  podiumLine = podiumTrophy ? ['GOLD', 'SILVER', 'BRONZE'][podiumTrophy - 1] + ' TROPHY, ' + CLASSES[g.cls] + ' CLASS!'
    : 'PLACE ' + (place + 1) + '. TRY AGAIN!'
  mode = 'podium'
}
