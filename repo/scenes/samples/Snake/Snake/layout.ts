// Where everything goes, in cells: the cell size, the HUD strip along the
// top, the play area, and the on-screen controls — a bar along the bottom on
// a tall or square screen, a column each side on a wide one — plus the
// pause button. Also the controls' drawing and their hit-testing.
import { rect, roundRect } from './gfx'
import { drawText, textWidth } from './font'
import { UI } from './palette'

// The buttons' pictures: 8x8, '#' drawn. Triangles for the D-pad, so a press
// reads at a glance.
const GLYPHS: Record<string, string> = {
  left: '.....#......##.....###....####....####.....###......##.......#..',
  right: '..#.......##......###.....####....####....###.....##......#.....',
  up: '...................##.....####...######.########................',
  down: '................########.######...####.....##...................',
  pause: '.........##..##..##..##..##..##..##..##..##..##..##..##.........',
  rotr: '..####.#.#....###....####.......#.......#......#.#....#...####..',
  rotl: '#.####..##....#.###....#.......#.......##......#.#....#...####..',
  drop: '...##......##......##....######...####.....##...........########',
  hold: '#########......##.####.##.#..#.##.#..#.##.####.##......#########',
  boost: '...##.....####...##..##.##....##...##.....####...##..##.##....##',
}

export type Button = { bit: number; glyph: string; x: number; y: number; w: number; h: number }
export type Group = { items: { bit: number; glyph: string }[]; cross?: boolean }
export type Spec = { left: Group; right: Group; pauseBit: number; name?: string; hud?: string[] }

/** The current layout. Rectangles are cells: x, y, w, h. */
export const L = {
  px: 4, // pixels a cell
  cols: 0,
  rows: 0,
  ts: 1, // the text scale: dots of the font a cell
  side: false, // controls in columns at the sides
  controls: true,
  name: '', // the game's, at the top of the left column
  hud: { x: 0, y: 0, w: 0, h: 0 },
  play: { x: 0, y: 0, w: 0, h: 0 },
  buttons: [] as Button[],
  // A round panel's whole canvas: only the circle (cx, cy, r in cells, 12 px in from the rim) shows. The
  // HUD is two lines in the arc above the play area (hudY: their tops), the controls a row in the arc below.
  round: false,
  cx: 0,
  cy: 0,
  r: 0,
  hudY: [0, 0],
}

/** Half the width of the circle at row y (round panels), from its narrower edge for a `h` tall line. */
export function halfChord(y: number, h: number): number {
  const dy = Math.max(Math.abs(y - L.cy), Math.abs(y + h - L.cy))
  return Math.sqrt(Math.max(0, L.r * L.r - dy * dy))
}

const DIRS = 1 | 2 | 4 | 8 // left, right, up, down: a finger slides between these

/** Works the layout out for a `width` x `height` image. `pixelSize` 0 picks: about 120 cells across the
 *  short side (4 px a cell on a 480 px screen). */
// Laid out again with the bar under the play area: columns of buttons a finger can press left none between them.
let barOnly = false

export function layout(width: number, height: number, pixelSize: number, spec: Spec, controls: boolean, round?: boolean) {
  const short = width < height ? width : height
  const px = pixelSize > 0 ? pixelSize : Math.max(2, Math.round(short / 120))
  const cols = Math.floor(width / px)
  const rows = Math.floor(height / px)
  L.px = px
  L.cols = cols
  L.rows = rows
  L.ts = Math.max(1, Math.round(short / (120 * px)))
  L.controls = controls
  L.name = spec.name || ''
  const hudH = 5 * L.ts + 4
  const m = Math.ceil(24 / px) // a swipe from within 24 px of an edge is the frame's
  let b = Math.round(Math.min(150, Math.max(56, short * 0.13)) / px) // a button, at least 56 px
  const g = Math.max(1, Math.round(b / 8))
  const buttons: Button[] = []
  const pauseSize = Math.max(Math.ceil(44 / px), Math.round(b * 0.75))
  L.side = controls && !barOnly && width >= height * 1.25
  L.round = round === true
  if (L.round) {
    L.side = false
    roundLayout(spec, controls, short, b, g, pauseSize, hudH)
    return
  }
  if (!controls) {
    L.hud = { x: 0, y: 0, w: cols, h: hudH }
    L.play = { x: 0, y: hudH, w: cols, h: rows - hudH }
  } else if (L.side) {
    // A column each side, the play area between them.
    const groupW = (group: Group, size: number) => (group.cross ? 3 * size + 2 * g : Math.min(2, group.items.length) * (size + g) - g)
    const groupH = (group: Group, size: number) =>
      group.cross ? 3 * size + 2 * g : Math.ceil(group.items.length / 2) * (size + g) - g
    // The play area keeps at least its height in width (or 60% of the screen): the columns get the rest,
    // and the buttons shrink to fit them, to 44 px at the least.
    const room = (cols - Math.min(rows, Math.round(cols * 0.6))) >> 1
    const least = Math.ceil(44 / px)
    while (b > least && (Math.max(groupW(spec.left, b), groupW(spec.right, b), pauseSize) + m + 2 > room ||
        groupH(spec.left, b) + pauseSize + 2 * m + g > rows)) b--
    const colW = Math.max(groupW(spec.left, b), groupW(spec.right, b), pauseSize)
    if (cols - 2 * (m + colW + 2) < Math.round(Math.min(rows, Math.round(cols * 0.6)) * 0.75)) {
      // Two columns of buttons a finger can press leave the play area a sliver between them (a 320x240
      // panel): the controls go in a bar under it instead.
      barOnly = true
      try {
        layout(width, height, pixelSize, spec, controls, round)
      } finally {
        barOnly = false
      }
      return
    }
    place(buttons, spec.left, m + ((colW - groupW(spec.left, b)) >> 1), rows - m - groupH(spec.left, b), b, g, false)
    place(buttons, spec.right, cols - m - colW + ((colW - groupW(spec.right, b)) >> 1), rows - m - groupH(spec.right, b), b, g, true)
    buttons.push({ bit: spec.pauseBit, glyph: 'pause', x: cols - m - pauseSize - ((colW - pauseSize) >> 1), y: m, w: pauseSize, h: pauseSize })
    const playX = m + colW + 2
    const playW = cols - 2 * playX
    L.hud = { x: playX, y: 0, w: playW, h: hudH }
    L.play = { x: playX, y: hudH, w: playW, h: rows - hudH }
  } else {
    // A bar along the bottom: the left group, the pause button, the right group.
    const tall = rows - cols > 3 * b // room for a cross under a square play area
    const crossLeft = !!spec.left.cross && tall
    if (spec.left.cross && !tall && !spec.right.items.length && spec.left.items.length === 4) {
      // No room for a cross: left and right for the left thumb, up and down for the right.
      spec = { left: { items: spec.left.items.slice(0, 2) }, right: { items: spec.left.items.slice(2) }, pauseBit: spec.pauseBit }
    }
    const count = (crossLeft ? 3 : spec.left.items.length) + spec.right.items.length
    while (b > 8 && count * b + (count + 2) * g + pauseSize + 2 * m > cols) b--
    const barH = (crossLeft ? 3 * b + 2 * g : b) + m + 2 * g
    const top = rows - barH + 2 * g
    if (crossLeft) place(buttons, spec.left, m, top, b, g, false)
    else placeRow(buttons, spec.left.items, m, top, b, g)
    const rightW = spec.right.items.length * (b + g) - g
    placeRow(buttons, spec.right.items, cols - m - rightW, top, b, g)
    const leftEnd = m + (crossLeft ? 3 * b + 2 * g : spec.left.items.length * (b + g) - g)
    const mid = (leftEnd + cols - m - rightW) >> 1
    buttons.push({ bit: spec.pauseBit, glyph: 'pause', x: mid - (pauseSize >> 1), y: top + ((barH - m - 2 * g - pauseSize) >> 1),
      w: pauseSize, h: pauseSize })
    L.hud = { x: 0, y: 0, w: cols, h: hudH }
    L.play = { x: 0, y: hudH, w: cols, h: rows - hudH - barH }
  }
  L.buttons = buttons
  drawnHeld = -1
}

// A round panel: the HUD's two lines as high in the top arc as they fit, the controls in one row as low in
// the bottom arc as it fits (the buttons smaller, to 44 px, while that leaves the play area short), and the
// play area the widest rectangle between them inside the circle.
function roundLayout(spec: Spec, controls: boolean, short: number, b: number, g: number, pauseSize: number, hudH: number) {
  const px = L.px
  const cols = L.cols
  const rows = L.rows
  const ts = L.ts
  L.cx = cols / 2
  L.cy = rows / 2
  L.r = (short / 2 - 12) / px
  const hud = spec.hud || ['', '', '']
  const w1 = textWidth(hud[0] || '', ts) + 4 * ts
  const w2 = textWidth(hud[1] || '', ts) + (hud[2] ? textWidth(hud[2], ts) + 3 * ts : 0) + 4 * ts
  let y1 = Math.ceil(L.cy - L.r) + 1
  while (2 * halfChord(y1, 5 * ts) < w1 && y1 < L.cy) y1++
  let y2 = y1 + hudH
  while (2 * halfChord(y2, 5 * ts) < w2 && y2 < L.cy) y2++
  L.hudY = [y1 + 2, y2 + 2]
  const top = y2 + hudH + 1
  L.hud = { x: 0, y: 0, w: cols, h: top - 1 }
  // The row: the left group, the pause button, the right group. A lone cross is laid out flat, left and
  // right for the left thumb, up and down for the right.
  const lone = !!spec.left.cross && !spec.right.items.length && spec.left.items.length === 4
  const leftItems = lone ? spec.left.items.slice(0, 2) : spec.left.items
  const rightItems = lone ? spec.left.items.slice(2) : spec.right.items
  const items = controls ? [...leftItems, { bit: spec.pauseBit, glyph: 'pause' }, ...rightItems] : []
  const least = Math.ceil(44 / px)
  const side = Math.floor(L.r * Math.SQRT2)
  let bottom = Math.floor(L.cy + side / 2)
  let rowTop = 0
  let size = b
  let pause = pauseSize
  let gap = g
  if (items.length) {
    for (;;) {
      pause = Math.min(size, pauseSize)
      gap = Math.max(1, Math.round(size / 8))
      const rowW = (items.length - 1) * (size + gap) + pause
      const rowBottom = Math.floor(L.cy + Math.sqrt(Math.max(0, L.r * L.r - (rowW / 2) * (rowW / 2))))
      rowTop = rowBottom - size
      bottom = rowTop - 2 * gap
      if (size <= least || bottom - top >= side * 0.75) break
      size--
    }
  }
  const w = Math.min(cols, Math.floor(2 * Math.min(halfChord(top, 0), halfChord(bottom, 0))) - 2)
  L.play = { x: (cols - w) >> 1, y: top, w, h: bottom - top }
  const buttons: Button[] = []
  const rowW = (items.length - 1) * (size + gap) + pause
  let x = (cols - rowW) >> 1
  for (const item of items) {
    const s = item.glyph === 'pause' ? pause : size
    buttons.push({ bit: item.bit, glyph: item.glyph, x, y: rowTop + ((size - s) >> 1), w: s, h: s })
    x += s + gap
  }
  L.buttons = buttons
  drawnHeld = -1
}

function placeRow(buttons: Button[], items: { bit: number; glyph: string }[], x: number, y: number, b: number, g: number) {
  for (let i = 0; i < items.length; i++) buttons.push({ bit: items[i].bit, glyph: items[i].glyph, x: x + i * (b + g), y, w: b, h: b })
}

// A group in a column: a cross (up, left, right, down in its items' order: left, right, up, down), or two a
// row, filled from the bottom row up (`fromRight` puts a lone last one on the right).
function place(buttons: Button[], group: Group, x: number, y: number, b: number, g: number, fromRight: boolean) {
  const items = group.items
  if (group.cross) {
    const at = [[0, 1], [2, 1], [1, 0], [1, 2]]
    for (let i = 0; i < items.length && i < 4; i++) {
      buttons.push({ bit: items[i].bit, glyph: items[i].glyph, x: x + at[i][0] * (b + g), y: y + at[i][1] * (b + g), w: b, h: b })
    }
    return
  }
  const lines = Math.ceil(items.length / 2)
  for (let i = 0; i < items.length; i++) {
    const line = (i / 2) | 0
    const alone = items.length % 2 === 1 && i === items.length - 1
    const col = alone ? (fromRight || items.length === 1 ? (items.length === 1 ? 0 : 1) : 0) : i % 2
    buttons.push({ bit: items[i].bit, glyph: items[i].glyph, x: x + col * (b + g), y: y + (lines - 1 - line) * (b + g), w: b, h: b })
  }
}

/** The button under cell (x, y), or null. Each takes a little of the gap around it. */
export function buttonAt(x: number, y: number): Button | null {
  const buttons = L.buttons
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i]
    const slack = (btn.w >> 3) + 1
    if (x >= btn.x - slack && x < btn.x + btn.w + slack && y >= btn.y - slack && y < btn.y + btn.h + slack) return btn
  }
  return null
}

/** Whether a finger moving from one button to another carries the press along (the D-pad's). */
export function slides(bit: number): boolean {
  return (bit & DIRS) !== 0
}

/** True when cell (x, y) is in the play area. */
export function inPlay(x: number, y: number): boolean {
  const p = L.play
  return x >= p.x && y >= p.y && x < p.x + p.w && y < p.y + p.h
}

let drawnHeld = -1

/** The bars or columns around the play area and every button: on a screen change. */
export function drawControls(cells: Uint8Array, held: number) {
  if (!L.controls) return
  const cols = L.cols
  const rows = L.rows
  const p = L.play
  if (L.round) {
    const top = p.y + p.h
    rect(cells, cols, rows, 0, p.y, p.x, p.h, UI.BAR)
    rect(cells, cols, rows, p.x + p.w, p.y, cols - p.x - p.w, p.h, UI.BAR)
    rect(cells, cols, rows, 0, top, cols, rows - top, UI.BAR)
    rect(cells, cols, rows, p.x, top, p.w, 1, UI.SEP)
  } else if (L.side) {
    rect(cells, cols, rows, 0, 0, p.x, rows, UI.BAR)
    rect(cells, cols, rows, p.x + p.w, 0, cols - p.x - p.w, rows, UI.BAR)
    rect(cells, cols, rows, p.x - 1, 0, 1, rows, UI.SEP)
    rect(cells, cols, rows, p.x + p.w, 0, 1, rows, UI.SEP)
    // The game's name at the top of the left column, a word a line, where it fits.
    const words = L.name.split(' ')
    let y = Math.ceil(24 / L.px)
    for (const word of words) {
      const w = textWidth(word, L.ts)
      if (w > p.x - 4) break
      drawText(cells, cols, rows, word, (p.x - w) >> 1, y, L.ts, UI.HUD_DIM)
      y += 7 * L.ts
    }
  } else {
    const top = p.y + p.h
    rect(cells, cols, rows, 0, top, cols, rows - top, UI.BAR)
    rect(cells, cols, rows, 0, top, cols, 1, UI.SEP)
  }
  drawnHeld = -1
  updateControls(cells, held)
}

/** Draws again the buttons whose pressed look changed. Cheap: nothing when nothing did. */
export function updateControls(cells: Uint8Array, held: number) {
  if (!L.controls || held === drawnHeld) return
  const buttons = L.buttons
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i]
    const on = (held & btn.bit) !== 0
    if (drawnHeld >= 0 && on === ((drawnHeld & btn.bit) !== 0)) continue
    drawButton(cells, btn, on)
  }
  drawnHeld = held
}

function drawButton(cells: Uint8Array, btn: Button, on: boolean) {
  const cols = L.cols
  const rows = L.rows
  const r = btn.w >= 12 ? 2 : 1
  const glyph = btn.glyph
  // A button a few cells wide (a big e-paper's side columns, 12 px a cell) is its picture alone on the
  // bar, lit while pressed: in a face two cells narrower the 8x8 picture filled it, a black blob.
  const bare = btn.w <= 9 && !L.round && glyph[0] !== ':'
  if (bare) rect(cells, cols, rows, btn.x, btn.y, btn.w, btn.h, on ? UI.BTN_ON : UI.BAR)
  else {
    // An edge all round, darker below: the face sits up a cell until pressed.
    roundRect(cells, cols, rows, btn.x, btn.y, btn.w, btn.h, UI.BTN_EDGE, r)
    roundRect(cells, cols, rows, btn.x + 1, btn.y + 1 + (on ? 1 : 0), btn.w - 2, btn.h - 3, on ? UI.BTN_ON : UI.BTN, r)
  }
  const lift = on || bare ? 0 : 1
  const ink = on ? UI.BTN_INK_ON : UI.BTN_INK
  if (glyph[0] === ':') {
    // A letter of the font.
    const text = glyph.slice(1)
    const s = Math.max(1, Math.floor((btn.w * 0.45) / 5))
    drawText(cells, cols, rows, text, btn.x + ((btn.w - textWidth(text, s)) >> 1), btn.y + ((btn.h - 5 * s) >> 1) - lift + 1, s, ink)
    return
  }
  const bits = GLYPHS[glyph]
  if (!bits) return
  const s = Math.max(1, Math.floor((btn.w * 0.5) / 8))
  const x0 = btn.x + ((btn.w - 8 * s) >> 1)
  const y0 = btn.y + ((btn.h - 8 * s) >> 1) - lift + (bare ? 0 : 1)
  for (let j = 0; j < 8; j++) {
    for (let i = 0; i < 8; i++) {
      if (bits.charCodeAt(j * 8 + i) === 35) rect(cells, cols, rows, x0 + i * s, y0 + j * s, s, s, ink)
    }
  }
}
