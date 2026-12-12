// The on-screen controls: a D-pad (left/right, or a cross) and up to two
// action buttons, drawn into the cells, with a pause button. On a wide screen
// they sit in panels at both sides (thumbs on a held tablet); on a square or
// tall one in a bar along the bottom. Buttons are at least ~60 px on the
// glass and ~24 px from the screen's edges, where a swipe belongs to the
// frame. The palette indexes they draw with are the kit's UI slots (ui.ts).
import { box, fill, text, textWidth } from './gfx'
import { A, B, DOWN, LEFT, RIGHT, START, UP } from './input'
import { UI_BORDER, UI_EDGE, UI_FACE, UI_ICON, UI_ICON_LIT, UI_LIT, UI_PANEL } from './ui'

const ICON_LEFT = 1
const ICON_RIGHT = 2
const ICON_UP = 3
const ICON_DOWN = 4
const ICON_A = 5
const ICON_B = 6
const ICON_PAUSE = 7

export type Layout = {
  /** The play area, in cells. */
  x: number
  y: number
  w: number
  h: number
  wide: boolean
  /** Buttons: 5 numbers each (bits, x, y, w, h) and an icon. */
  n: number
  b: Int16Array
  icon: Uint8Array
  /** Panels behind the buttons: x, y, w, h each. */
  np: number
  panels: Int16Array
  /** The D-pad's box, which picks a direction by where in it a finger is. */
  dx: number
  dy: number
  dw: number
  dh: number
  dpad: number
  gap: number
  px: number
  labelA: string
  labelB: string
}

/**
 * Where everything goes on a `cols` x `rows` grid of `px`-pixel cells.
 * `dpad` 0 (none), 2 (left and right) or 4 (a cross); `actions` 0, 1 (A) or
 * 2 (A and B); `show` false leaves the whole screen to the game. `sides`
 * false keeps the bar along the bottom on a wide screen too (a wide view).
 */
export function layout(cols: number, rows: number, px: number, dpad: number, actions: number, show: boolean,
    labelA = 'A', labelB = 'B', sides = true): Layout {
  const L: Layout = {
    x: 0, y: 0, w: cols, h: rows, wide: sides && cols >= rows * 1.25, n: 0, b: new Int16Array(40), icon: new Uint8Array(8),
    np: 0, panels: new Int16Array(8), dx: 0, dy: 0, dw: 0, dh: 0, dpad, gap: 1, px, labelA, labelB,
  }
  if (!show) return L
  let bs = Math.max(8, Math.ceil(60 / px)) // a button, in cells
  const edge = Math.max(2, Math.ceil(24 / px)) // kept free along the screen's edges
  const gap = Math.max(1, Math.round(bs / 6))
  L.gap = gap
  if (dpad === 4) bs = Math.max(7, Math.min(bs, Math.floor((rows - 2 * edge) / 3.6)))
  const padW = dpad === 4 ? 3 * bs : dpad === 2 ? 2 * bs + gap : 0
  const padH = dpad === 4 ? 3 * bs : dpad === 2 ? bs : 0
  const actW = actions === 2 ? 2 * bs + gap : actions === 1 ? bs : 0
  const actH = actions === 2 ? bs + (bs >> 1) : actions === 1 ? bs : 0
  const ps = Math.max(6, Math.round(bs * 0.65)) // the pause button
  const add = (bits: number, x: number, y: number, w: number, h: number, icon: number) => {
    const at = L.n * 5
    L.b[at] = bits
    L.b[at + 1] = x
    L.b[at + 2] = y
    L.b[at + 3] = w
    L.b[at + 4] = h
    L.icon[L.n] = icon
    L.n++
  }
  const panel = (x: number, y: number, w: number, h: number) => {
    L.panels.set([x, y, w, h], L.np * 4)
    L.np++
  }
  let padX = 0
  let padY = 0
  let actX = 0
  let actY = 0
  if (L.wide) {
    const side = Math.max(padW, actW, ps) + edge + 2 * gap
    L.x = side
    L.w = cols - 2 * side
    panel(0, 0, side, rows)
    panel(cols - side, 0, side, rows)
    // The thumbs' places: a little below the middle.
    padX = edge
    padY = Math.min(rows - edge - padH, Math.round(rows * 0.58 - padH / 2))
    actX = cols - edge - actW
    actY = Math.min(rows - edge - actH, Math.round(rows * 0.58 - actH / 2))
    add(START, cols - edge - ps, edge, ps, ps, ICON_PAUSE)
  } else {
    const content = Math.max(padH, actH, ps)
    const bar = content + edge + 2 * gap
    L.h = rows - bar
    panel(0, rows - bar, cols, bar)
    padX = edge
    padY = rows - edge - gap - content + ((content - padH) >> 1)
    actX = cols - edge - actW
    actY = rows - edge - gap - content + ((content - actH) >> 1)
    add(START, (cols - ps) >> 1, rows - edge - gap - content + ((content - ps) >> 1), ps, ps, ICON_PAUSE)
  }
  if (dpad === 2) {
    add(LEFT, padX, padY, bs, bs, ICON_LEFT)
    add(RIGHT, padX + bs + gap, padY, bs, bs, ICON_RIGHT)
  } else if (dpad === 4) {
    add(UP, padX + bs, padY, bs, bs, ICON_UP)
    add(LEFT, padX, padY + bs, bs, bs, ICON_LEFT)
    add(RIGHT, padX + 2 * bs, padY + bs, bs, bs, ICON_RIGHT)
    add(DOWN, padX + bs, padY + 2 * bs, bs, bs, ICON_DOWN)
  }
  L.dx = padX
  L.dy = padY
  L.dw = padW
  L.dh = padH
  if (actions === 2) {
    // B up and to the left, A down and to the right, as on a game pad.
    add(B, actX, actY, bs, bs, ICON_B)
    add(A, actX + bs + gap, actY + (bs >> 1), bs, bs, ICON_A)
  } else if (actions === 1) {
    add(A, actX, actY, bs, bs, ICON_A)
  }
  return L
}

/** What a pointer at (x, y) scene pixels presses: action bits, or 0 for the
 *  play area and the bare panels. */
export function hit(L: Layout, x: number, y: number): number {
  const cx = x / L.px
  const cy = y / L.px
  const g = L.gap
  // The D-pad as one pad: a direction by where on it the thumb is, so a
  // thumb rolling across it never falls between two buttons.
  if (L.dpad && cx >= L.dx - g && cx < L.dx + L.dw + g && cy >= L.dy - g && cy < L.dy + L.dh + g) {
    if (L.dpad === 2) return cx < L.dx + L.dw / 2 ? LEFT : RIGHT
    const mx = cx - (L.dx + L.dw / 2)
    const my = cy - (L.dy + L.dh / 2)
    const dead = L.dw / 6
    let bits = 0
    if (mx < -dead) bits |= LEFT
    if (mx > dead) bits |= RIGHT
    if (my < -dead) bits |= UP
    if (my > dead) bits |= DOWN
    return bits
  }
  for (let i = 0; i < L.n; i++) {
    const at = i * 5
    const bits = L.b[at]
    if (bits & (LEFT | RIGHT | UP | DOWN)) continue
    if (cx >= L.b[at + 1] - g && cy >= L.b[at + 2] - g && cx < L.b[at + 1] + L.b[at + 3] + g &&
        cy < L.b[at + 2] + L.b[at + 4] + g) return bits
  }
  return 0
}

/** Panels and every button. */
export function drawControls(L: Layout, held: number) {
  for (let i = 0; i < L.np; i++) {
    const at = i * 4
    const x = L.panels[at]
    const y = L.panels[at + 1]
    const w = L.panels[at + 2]
    const h = L.panels[at + 3]
    fill(x, y, w, h, UI_PANEL)
    // A line along the side that meets the play area.
    if (L.wide) fill(x === 0 ? x + w - 1 : x, y, 1, h, UI_EDGE)
    else fill(x, y, w, 1, UI_EDGE)
  }
  for (let i = 0; i < L.n; i++) drawButton(L, i, (held & L.b[i * 5]) !== 0)
}

/** Draws again only the buttons whose state changed between `was` and `now`. */
export function updateControls(L: Layout, was: number, now: number) {
  const changed = was ^ now
  if (!changed) return
  for (let i = 0; i < L.n; i++) if (changed & L.b[i * 5]) drawButton(L, i, (now & L.b[i * 5]) !== 0)
}

function drawButton(L: Layout, i: number, lit: boolean) {
  const at = i * 5
  const x = L.b[at + 1]
  const y = L.b[at + 2]
  const w = L.b[at + 3]
  const h = L.b[at + 4]
  box(x, y, w, h, lit ? UI_LIT : UI_FACE, UI_BORDER, UI_PANEL)
  const ink = lit ? UI_ICON_LIT : UI_ICON
  const cx = x + (w >> 1)
  const cy = y + (h >> 1) + (lit ? 1 : 0)
  const icon = L.icon[i]
  const r = Math.max(2, Math.round(w * 0.22))
  if (icon <= ICON_DOWN) arrow(icon, cx, cy, r, ink)
  else if (icon === ICON_PAUSE) {
    const bw = Math.max(1, Math.round(w / 7))
    fill(cx - bw - Math.max(1, bw >> 1), cy - r, bw, 2 * r, ink)
    fill(cx + Math.max(1, bw >> 1), cy - r, bw, 2 * r, ink)
  } else {
    const label = icon === ICON_A ? L.labelA : L.labelB
    // Letters about half the button's height, as wide as fit.
    let scale = Math.max(1, Math.floor((h * 0.5) / 5 + 0.5))
    while (scale > 1 && textWidth(label, scale) > w - 4) scale--
    text(label, cx - ((textWidth(label, scale) / 2) | 0), cy - ((5 * scale) >> 1), scale, ink)
  }
}

/** A filled triangle pointing `dir`, `r` cells from its tip to its base,
 *  centred on (cx, cy). */
function arrow(dir: number, cx: number, cy: number, r: number, v: number) {
  const half = (r + 1) >> 1
  for (let i = 0; i <= r; i++) {
    // i: how far from the tip; the span widens by one each side per step.
    if (dir === ICON_LEFT) fill(cx - half + i, cy - i, 1, 2 * i + 1, v)
    else if (dir === ICON_RIGHT) fill(cx + half - i, cy - i, 1, 2 * i + 1, v)
    else if (dir === ICON_UP) fill(cx - i, cy - half + i, 2 * i + 1, 1, v)
    else fill(cx - i, cy + half - i, 2 * i + 1, 1, v)
  }
}
