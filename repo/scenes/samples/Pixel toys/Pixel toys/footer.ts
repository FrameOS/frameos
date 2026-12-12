// The footer: Previous and Next, the name of what shows, the frame rate and
// Hide, along the bottom. It is drawn in the picture's own cells, not as
// JSX: frameos.pixels cannot sit inside a JSX tree, and a second node drawing
// over it makes the render more than one node, after which the panel gets
// every cell again each frame (docs/realtime-rendering.md). The strip is
// drawn again only when its text changes (the frame rate, once a second);
// each frame it is copied over the bottom rows and what the picture had there
// is put back before the next step, so the footer neither slows what it
// measures nor feeds it, and the panel writes its cells only when they change.
import { drawGlyph, drawText, textWidth } from './font'

/** What a tap at a cell is: a button, the bar between them, the bottom edge
 *  that brings a hidden footer back, or nothing of the footer's. */
export type FooterHit = 'prev' | 'next' | 'hide' | 'show' | 'bar' | ''

const PREV = 0x1511 // the font's < and >
const NEXT = 0x4454
const ROWS = 9 // dots: a margin, a button (its glyph and a dot round it), a margin
const NARROWEST = 32 // dots: the two arrows and Hide, a dot round each glyph
const WITH_RATE = 57 // dots: and the rate, "-- FPS"

let fps: number | null = null
let frames = 0
let windowStart = 0

/** One more render: the rate over the last second, or null for a while. */
export function countFrame(): number | null {
  const now = Date.now()
  if (!windowStart) windowStart = now
  frames++
  const elapsed = now - windowStart
  if (elapsed >= 1000) {
    fps = Math.round((frames * 1000) / elapsed)
    frames = 0
    windowStart = now
  }
  return fps
}

/** Count from the next render: another effect, or the footer shown again.
 *  The number shown stays until the new one is in, unless `forget`. */
export function restartCount(forget = false) {
  frames = 0
  windowStart = 0
  if (forget) fps = null
}

// Where it goes, in cells: `scale` cells a dot of the font, `height` rows from
// `top` to the bottom (0: no room), the dot grid `left` cells in; and the
// cells, cell and image size that was worked out for.
let cols = 0
let rows = 0
let scale = 1
let height = 0
let top = 0
let left = 0
// How many dots wide the buttons' row is: the grid's width, or on a round
// panel the circle's where the strip lies.
let span = 0
let placedKind: any = null
let placedSize = 0
let placedWidth = 0
let placedHeight = 0
let placedRound = false
// The buttons' dots, [from, to), from the last strip drawn.
let prevFrom = 0
let prevTo = 0
let nextFrom = 0
let nextTo = 0
let hideFrom = 0
let strip: any = null
// What the strip shows, compared every frame without making a string.
let drawnName = ''
let drawnRate: number | null = null
let drawnBar = -1
let drawnInk = -1

/** The grid of `cells` this frame: `cols` x `rows`, `size` pixels a cell, a
 *  `width` x `height` image. The font's dot is ~4 px, more on a large
 *  screen, and never under a cell. `round`: only the circle inside the
 *  image shows, so the strip goes up into it and its buttons within the
 *  circle's width there, 12 px in from the rim. */
export function placeFooter(cells: any, gridCols: number, gridRows: number, size: number, width: number,
    imageHeight: number, round = false) {
  // The same grid as last frame, as it nearly always is: nothing to work out
  // (a Math.* call is a native call on an ESP32).
  const kind = cells.constructor
  if (gridCols === cols && gridRows === rows && kind === placedKind && size === placedSize &&
      width === placedWidth && imageHeight === placedHeight && round === placedRound) return
  placedKind = kind
  placedSize = size
  placedWidth = width
  placedHeight = imageHeight
  placedRound = round
  const target = Math.max(4, Math.floor(Math.min(width, imageHeight) / 160))
  const s = Math.max(1, Math.ceil(target / size))
  cols = gridCols
  rows = gridRows
  scale = s
  // No footer on a grid too small for it: a third of its rows at most, and
  // room for the buttons.
  if (round) {
    // The strip's bottom at three quarters of the way to the rim, and its
    // buttons as wide as the circle is there; higher, up to half way, where
    // the circle is too narrow there for the buttons and the rate.
    const r = Math.min(width, imageHeight) / 2 / size
    const inset = 12 / size
    const at = (k: number) => Math.floor(rows / 2 + (r * k) / 100)
    const across = (bottom: number) =>
      Math.floor((2 * Math.sqrt(Math.max(0, (r - inset) * (r - inset) - (bottom - rows / 2) ** 2))) / s)
    let bottom = at(72)
    for (let k = 72; k >= 50; k -= 2) {
      if (across(at(k)) < WITH_RATE) continue
      bottom = at(k)
      break
    }
    span = across(bottom)
    height = ROWS * s * 3 <= rows && span >= NARROWEST ? ROWS * s : 0
    top = bottom - height
    left = Math.max(0, Math.round(cols / 2 - (span * s) / 2))
  } else {
    span = Math.floor(cols / s)
    height = ROWS * s * 3 <= rows && Math.floor(cols / s) >= NARROWEST ? ROWS * s : 0
    top = rows - height
    left = (cols % s) >> 1
  }
  // The strip and what it covers are arrays of the cells' own kind: QuickJS
  // copies one typed array into another with memmove only when the two are
  // the same kind, and a byte at a time through property access otherwise.
  strip = height ? new kind(cols * height) : null
  under = null
  drawnBar = -1
}

function box(cells: any, x0: number, x1: number, value: number) {
  for (let y = scale; y < (ROWS - 1) * scale; y++) cells.fill(value, y * cols + left + x0 * scale, y * cols + left + x1 * scale)
}

/** The strip for this name and rate, in the picture's `bar` and `ink`
 *  colors; drawn again only when one of them changed. What does not fit
 *  goes, the name first, then the word FPS, then the rate. */
export function drawFooter(name: string, bar: number, ink: number) {
  if (!strip || (fps === drawnRate && bar === drawnBar && ink === drawnInk && name === drawnName)) return
  drawnName = name
  drawnRate = fps
  drawnBar = bar
  drawnInk = ink
  const rate = fps === null ? '--' : String(fps)
  strip.fill(bar)
  const dots = span
  const hideText = 'HIDE'
  for (const [pad, named, label] of [[3, true, ' FPS'], [2, true, ' FPS'], [1, true, ' FPS'], [2, false, ' FPS'],
      [1, false, ' FPS'], [1, false, ''], [1, false, null]] as [number, boolean, string | null][]) {
    const button = 3 + 2 * pad
    const hideWidth = textWidth(hideText, 1) + 2 * pad
    const text = label === null ? '' : rate + label
    const textWide = text ? textWidth(text, 1) + 2 : 0
    const nameWide = named ? textWidth(name, 1) + 2 : 0
    if (1 + button + 1 + button + nameWide + textWide + 2 + hideWidth + 1 > dots) continue
    prevFrom = 1
    prevTo = prevFrom + button
    nextFrom = prevTo + 1
    nextTo = nextFrom + button
    hideFrom = dots - 1 - hideWidth
    box(strip, prevFrom, prevTo, ink)
    box(strip, nextFrom, nextTo, ink)
    box(strip, hideFrom, dots - 1, ink)
    const y = 2 * scale
    drawGlyph(strip, cols, height, PREV, left + (prevFrom + pad) * scale, y, scale, bar)
    drawGlyph(strip, cols, height, NEXT, left + (nextFrom + pad) * scale, y, scale, bar)
    drawText(strip, cols, height, hideText, left + (hideFrom + pad) * scale, y, scale, bar)
    if (named) drawText(strip, cols, height, name, left + (nextTo + 2) * scale, y, scale, ink)
    if (text) drawText(strip, cols, height, text, left + (hideFrom - textWide) * scale, y, scale, ink)
    return
  }
}

// What the footer covers now, put back before the picture's next step. The
// view of those rows is kept, not made again each frame.
let under: any = null
let held: any = null
let heldAt = 0
let view: any = null
let viewOf: any = null
let viewAt = -1

/** The strip over the bottom rows of `cells` (a grid `cols` wide). */
export function footerIn(cells: any) {
  if (!strip) return
  const at = top * cols
  const count = strip.length
  if (cells !== viewOf || at !== viewAt || view.length !== count) {
    view = cells.subarray(at, at + count)
    viewOf = cells
    viewAt = at
  }
  if (!under || under.length !== count) under = new placedKind(count)
  under.set(view)
  cells.set(strip, at)
  held = cells
  heldAt = at
}

/** What the picture had under the footer, back where it was. */
export function footerOut() {
  if (!held || !under) return
  held.set(under, heldAt)
  held = null
}

/** A tap at cell (x, y): which part of the footer it is on. */
export function footerHit(x: number, y: number, shown: boolean): FooterHit {
  if (!height || y < top || (placedRound && y >= top + height) || x < 0) return ''
  if (!shown) return 'show'
  if (!prevTo) return 'bar'
  // Each button takes the taps of half the gap beside it, and the edges.
  const dot = (x - left) / scale
  if (dot < prevTo + 0.5) return 'prev'
  if (dot < nextTo + 1) return 'next'
  if (dot >= hideFrom - 1) return 'hide'
  return 'bar'
}
