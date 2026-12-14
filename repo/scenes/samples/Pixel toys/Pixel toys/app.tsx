// Pixel toys: effects that compute every cell of the picture in JS and hand
// the cells to frameos.pixels, the 8-bit palette mode: a byte a cell, an
// index into the effect's palette, written straight into the panel (no
// canvas, no SVG, no markup). The first is Hellfire, the PlayStation Doom
// fire, in three palettes. Each effect is a component: make(cols, rows)
// gives its cells, its palette and a step(). The footer along the bottom has
// Previous and Next, the effect's name, the frame rate and Hide; hidden, a
// tap along the bottom edge brings it back. A tap or a click anywhere else is
// the next effect, and so are Enter, Space and the right arrow; the left
// arrow is the previous one. So is a swipe left or right (or in from the
// right or left edge). On the ripples a tap drops a stone instead.
import { setSeed } from './random'
import { countFrame, drawFooter, footerHit, footerIn, footerOut, placeFooter, restartCount } from './footer'
import { makeFire } from './fire'
import { makeFireworks } from './fireworks'
import { makeFountain } from './fountain'
import { makeWaterfall } from './waterfall'
import { makeStarfield } from './starfield'
import { makeMatrix } from './matrix'
import { makeRipples } from './ripples'
import { makeBlobs } from './blobs'
import { makePlasma } from './plasma'
import { makeLife } from './life'

type Effect = {
  cells: Uint8Array | Uint8ClampedArray
  palette: Uint32Array
  text: number
  box: number
  step(): void
  poke?(x: number, y: number): void
}
// `small` and `large`: the automatic cell size on an ESP32 and elsewhere.
// `name`: the footer's, in the letters its font has.
type Kind = { id: string; name: string; make(cols: number, rows: number): Effect; small: number; large: number }

const KINDS: Kind[] = [
  { id: 'fire', name: 'HELLFIRE', make: (c, r) => makeFire(c, r, 'fire'), small: 8, large: 4 },
  { id: 'bluefire', name: 'HELLFIRE ICE', make: (c, r) => makeFire(c, r, 'blue'), small: 8, large: 4 },
  { id: 'greenfire', name: 'HELLFIRE TOXIC', make: (c, r) => makeFire(c, r, 'green'), small: 8, large: 4 },
  { id: 'fireworks', name: 'FIREWORKS', make: makeFireworks, small: 4, large: 2 },
  { id: 'fountain', name: 'FOUNTAIN', make: makeFountain, small: 4, large: 2 },
  { id: 'waterfall', name: 'WATERFALL', make: makeWaterfall, small: 4, large: 2 },
  { id: 'starfield', name: 'STARFIELD', make: makeStarfield, small: 4, large: 2 },
  { id: 'matrix', name: 'MATRIX RAIN', make: makeMatrix, small: 4, large: 2 },
  { id: 'ripples', name: 'RIPPLES', make: makeRipples, small: 8, large: 4 },
  { id: 'blobs', name: 'BLOBS', make: makeBlobs, small: 8, large: 4 },
  { id: 'plasma', name: 'PLASMA', make: makePlasma, small: 8, large: 4 },
  { id: 'life', name: 'LIFE', make: makeLife, small: 8, large: 4 },
]
const KIND: Record<string, Kind> = {}
for (const kind of KINDS) KIND[kind.id] = kind
const ORDER = KINDS.map((kind) => kind.id)

// What outlives a render while the interpreter does. An ESP32 short of
// memory drops the interpreter, and the effect starts again.
let key = ''
let effect: Effect | null = null
let cols = 0
let rows = 0
let size = 1
let counting = false

// The scene's own fields, read from its state: `effect`, `quality` (the pixel
// size, 0 for automatic) and `footer`. The app's one field (`seed`) is for a
// test or a show that repeats: nothing sets it here.
function settings(app: any) {
  const state = app.state
  return {
    effect: KIND[state.effect] ? state.effect : ORDER[0],
    asked: Math.round(Number(state.quality) || 0),
    footer: state.footer !== false && state.footer !== 'false',
    seed: Math.round(Number(app.config.seed) || 0),
  }
}

export function get(app, context) {
  footerOut() // what the footer covered in the frame before, back for the step
  const s = settings(app)
  const width = context.imageWidth || app.frame.width
  const height = context.imageHeight || app.frame.height
  const kind = KIND[s.effect]
  const round = context.round === true
  let px = s.asked >= 1 ? Math.min(32, s.asked) : app.frame.embedded ? kind.small : kind.large
  // A narrow screen (a watch, a 2.8" or 4.2" panel, a small round one) gets
  // finer cells, down to 4 px, so the footer has room across for its buttons
  // and the rate (on e-paper the name too, where the cells cost nothing).
  const across = round ? 90 : (app.frame.fast ?? !app.frame.paper) ? 60 : 100
  if (s.asked < 1 && Math.floor(width / px) < across && width >= across * 4) px = Math.max(4, Math.floor(width / across))
  const next = [s.effect, px, width, height].join(':')
  if (next !== key || !effect) {
    key = next
    setSeed(s.seed > 0 ? s.seed : Date.now() ^ (Math.random() * 0x7fffffff))
    size = px
    cols = Math.max(1, Math.floor(width / px))
    rows = Math.max(1, Math.floor(height / px))
    effect = kind.make(cols, rows)
    restartCount() // the rate shown becomes this effect's
  }
  placeFooter(effect.cells, cols, rows, size, width, height, round)
  effect.step()
  if (s.footer) {
    if (!counting) restartCount(true)
    counting = true
    countFrame()
    drawFooter(kind.name, effect.box, effect.text)
    footerIn(effect.cells)
  } else {
    counting = false
  }
  return frameos.pixels(effect.cells, effect.palette, { width: cols, height: rows, pixelSize: size })
}

// Which way an event moves through the effects: 1 the next, -1 the previous,
// 0 not at all. A swipe across the screen, or one in from an edge, which a
// touch frame's event map makes `forward` (from the right) or `back` (from
// the left); Enter, Space and the right arrow, or the left arrow (a key held
// down does not run through them); a tap or a click.
function stepOf(event: string, payload: any): number {
  if (event === 'forward') return 1
  if (event === 'back') return -1
  if (event === 'swipe') return payload.direction === 'left' ? 1 : payload.direction === 'right' ? -1 : 0
  if (event === 'keyDown') {
    if (payload.repeat || payload.ctrl || payload.alt || payload.meta) return 0
    const code = payload.code
    if (code === 'ArrowLeft') return -1
    return code === 'ArrowRight' || code === 'Enter' || code === 'NumpadEnter' || code === 'Space' ? 1 : 0
  }
  return event === 'tap' ? 1 : 0
}

export function onEvent(app, context) {
  const payload = context.payload || {}
  let step = 0
  if (context.event === 'tap') {
    const x = payload.x / size
    const y = payload.y / size
    // The footer's buttons, or the bottom edge of a hidden one, before
    // anything else; a tap on the bar between the buttons does nothing.
    const hit = footerHit(x, y, settings(app).footer)
    if (hit === 'hide' || hit === 'show') {
      frameos.setState('footer', hit === 'show')
      return true
    }
    if (hit === 'bar') return false
    if (hit) {
      step = hit === 'next' ? 1 : -1
    } else if (effect && effect.poke && x >= 0 && y >= 0 && x < cols && y < rows) {
      // A tap on the ripples drops a stone there.
      effect.poke(x, y)
      return true
    }
  }
  if (!step) step = stepOf(context.event, payload)
  if (!step) return false
  const at = ORDER.indexOf(settings(app).effect)
  frameos.setState('effect', ORDER[(at + step + ORDER.length) % ORDER.length])
  return true
}
