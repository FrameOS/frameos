// Drawing into the cells of the 8-bit palette mode: one byte a cell, an
// index into the palette. Everything draws into one grid set by setGrid() and
// is cut to the box set by setClip(). A row of one color is one native
// Uint8Array.fill, which is what keeps this fast on an ESP32: a loop of cell
// writes in QuickJS costs a few microseconds a cell there.

export let G: Uint8Array = new Uint8Array(1)
export let GW = 1 // a row's stride
export let GH = 1
let cx0 = 0
let cy0 = 0
let cx1 = 1
let cy1 = 1

export function setGrid(cells: Uint8Array, w: number, h: number) {
  G = cells
  GW = w
  GH = h
  setClip(0, 0, w, h)
}

export function setClip(x: number, y: number, w: number, h: number) {
  cx0 = Math.max(0, x | 0)
  cy0 = Math.max(0, y | 0)
  cx1 = Math.min(GW, (x + w) | 0)
  cy1 = Math.min(GH, (y + h) | 0)
}

export function rect(x: number, y: number, w: number, h: number, v: number) {
  let x0 = x | 0
  let y0 = y | 0
  let x1 = (x + w) | 0
  let y1 = (y + h) | 0
  if (x0 < cx0) x0 = cx0
  if (y0 < cy0) y0 = cy0
  if (x1 > cx1) x1 = cx1
  if (y1 > cy1) y1 = cy1
  if (x0 >= x1) return
  for (let r = y0; r < y1; r++) G.fill(v, r * GW + x0, r * GW + x1)
}

export function dot(x: number, y: number, v: number) {
  x |= 0
  y |= 0
  if (x >= cx0 && y >= cy0 && x < cx1 && y < cy1) G[y * GW + x] = v
}

/** A frame of one cell around a box, its corners left out. */
export function frame(x: number, y: number, w: number, h: number, v: number) {
  rect(x + 1, y, w - 2, 1, v)
  rect(x + 1, y + h - 1, w - 2, 1, v)
  rect(x, y + 1, 1, h - 2, v)
  rect(x + w - 1, y + 1, 1, h - 2, v)
}

/** A panel: a face with a rim and rounded corners. */
export function panel(x: number, y: number, w: number, h: number, face: number, rim: number) {
  rect(x + 1, y + 1, w - 2, h - 2, face)
  frame(x, y, w, h, rim)
}

// --- the font --------------------------------------------------------------
// Three dots wide and five high. Each glyph is five octal digits, a row each,
// the left dot the digit's 4.
const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,:!?-+/\'%()<>*#=_"'
const DOTS =
  '25755 65656 34443 65556 74647 74644 34553 55755 72227 11152 55655 44447 77555 57755 25552 65644 25563 65655 ' +
  '34216 72222 55557 55552 55775 55255 55222 71247 75557 26227 71747 71317 55711 74717 34757 71222 75757 75716 ' +
  '00000 00002 00024 02020 22202 61202 00700 02720 11244 22000 51245 12221 42224 12421 42124 05250 57575 07070 ' +
  '00007 55000'
const FONT = new Uint8Array(CHARS.length * 5)
const GLYPH = new Int8Array(128).fill(-1)
for (let i = 0; i < CHARS.length; i++) {
  GLYPH[CHARS.charCodeAt(i)] = i
  for (let r = 0; r < 5; r++) FONT[i * 5 + r] = DOTS.charCodeAt(i * 6 + r) - 48
}

/** Cells a line takes at `s` cells a dot. */
export function textW(t: string, s: number): number {
  return t.length ? (t.length * 4 - 1) * s : 0
}

/** Text from its top left; `ramp` steps the index down the five rows (a gradient). */
export function text(t: string, x: number, y: number, s: number, v: number, ramp = false) {
  x |= 0
  y |= 0
  for (let i = 0; i < t.length; i++) {
    let c = t.charCodeAt(i)
    if (c >= 97 && c <= 122) c -= 32
    const g = c < 128 ? GLYPH[c] : -1
    if (g < 0) continue
    const left = x + i * 4 * s
    for (let r = 0; r < 5; r++) {
      const bits = FONT[g * 5 + r]
      if (!bits) continue
      const ink = ramp ? v + r : v
      const top = y + r * s
      if (bits === 7) rect(left, top, 3 * s, s, ink)
      else {
        if (bits & 4) rect(left, top, s, s, ink)
        if (bits & 2) rect(left + s, top, s, s, ink)
        if (bits & 1) rect(left + 2 * s, top, s, s, ink)
      }
    }
  }
}

export function textC(t: string, cx: number, y: number, s: number, v: number, ramp = false) {
  text(t, cx - (textW(t, s) >> 1), y, s, v, ramp)
}

export function textR(t: string, right: number, y: number, s: number, v: number) {
  text(t, right - textW(t, s), y, s, v)
}

/** A headline: letters `v`..`v`+4 down the rows over a shadow. */
export function headline(t: string, cx: number, y: number, s: number, v: number, shadow: number) {
  const off = Math.max(1, s >> 1)
  textC(t, cx + off, y + off, s, shadow)
  textC(t, cx, y, s, v, true)
}

/** The biggest scale (at most `max`) at which `t` fits `w` cells. */
export function fit(t: string, w: number, max: number): number {
  let s = max
  while (s > 1 && textW(t, s) > w) s--
  return s
}

// --- sprites ---------------------------------------------------------------

/** w x h palette indexes, 255 see-through. */
export type Sprite = { w: number; h: number; d: Uint8Array }

/** A sprite from rows of letters, each letter's index from `inks` (a letter
 *  missing from it, or `.`, is see-through). */
export function art(rows: string[], inks: Record<string, number>): Sprite {
  let w = 0
  for (const r of rows) w = Math.max(w, r.length)
  const d = new Uint8Array(w * rows.length).fill(255)
  for (let y = 0; y < rows.length; y++) {
    const r = rows[y]
    for (let x = 0; x < r.length; x++) {
      const v = inks[r[x]]
      if (v !== undefined) d[y * w + x] = v
    }
  }
  return { w, h: rows.length, d }
}

/** Rows written as their left half and middle: the right half mirrors it. */
export function both(rows: string[]): string[] {
  return rows.map((r) => r + r.split('').reverse().join(''))
}

/** Lays `top` over `base` at (x, y) in a new sprite as big as both. */
export function stack(base: Sprite, top: Sprite, x: number, y: number, baseY: number): Sprite {
  const w = Math.max(base.w, x + top.w)
  const h = Math.max(baseY + base.h, y + top.h)
  const d = new Uint8Array(w * h).fill(255)
  const put = (s: Sprite, ox: number, oy: number) => {
    for (let r = 0; r < s.h; r++) {
      for (let c = 0; c < s.w; c++) {
        const v = s.d[r * s.w + c]
        if (v !== 255) d[(oy + r) * w + ox + c] = v
      }
    }
  }
  put(top, x, y)
  put(base, 0, baseY)
  return { w, h, d }
}

/** The same with a one-cell `ink` outline round every solid cell. */
export function outline(s: Sprite, ink: number): Sprite {
  const w = s.w + 2
  const h = s.h + 2
  const d = new Uint8Array(w * h).fill(255)
  for (let y = 0; y < s.h; y++) {
    for (let x = 0; x < s.w; x++) {
      if (s.d[y * s.w + x] === 255) continue
      for (let k = 0; k < 9; k++) {
        const at = (y + ((k / 3) | 0)) * w + x + (k % 3)
        if (d[at] === 255) d[at] = ink
      }
    }
  }
  for (let y = 0; y < s.h; y++) {
    for (let x = 0; x < s.w; x++) {
      const v = s.d[y * s.w + x]
      if (v !== 255) d[(y + 1) * w + x + 1] = v
    }
  }
  return { w, h, d }
}

export function mirror(s: Sprite): Sprite {
  const d = new Uint8Array(s.d.length)
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) d[y * s.w + x] = s.d[y * s.w + s.w - 1 - x]
  return { w: s.w, h: s.h, d }
}

/** A sprite at whole scale `s` from its top left. */
export function blit(sp: Sprite, x: number, y: number, s = 1) {
  x |= 0
  y |= 0
  for (let r = 0; r < sp.h; r++) {
    let run = -1
    let runV = 255
    for (let c = 0; c <= sp.w; c++) {
      const v = c < sp.w ? sp.d[r * sp.w + c] : 255
      if (v === runV) continue
      if (runV !== 255) rect(x + run * s, y + r * s, (c - run) * s, s, runV)
      run = c
      runV = v
    }
  }
}

/**
 * A sprite `w` x `h` cells with its bottom middle at (x, bottom), every
 * source cell one run a row. `lean` slides the top that far across (a kart
 * that turns); `tint`, when not 255, paints every solid cell one color.
 */
export function scaled(sp: Sprite, x: number, bottom: number, w: number, h: number, lean = 0, tint = 255) {
  if (w < 0.6 || h < 0.6) return
  const sw = sp.w
  const sh = sp.h
  const d = sp.d
  const top = bottom - h
  let y0 = (top + 0.5) | 0
  let y1 = (bottom + 0.5) | 0
  if (y0 < cy0) y0 = cy0
  if (y1 > cy1) y1 = cy1
  const step = w / sw
  for (let y = y0; y < y1; y++) {
    let sy = (((y + 0.5 - top) * sh) / h) | 0
    if (sy < 0) sy = 0
    if (sy >= sh) sy = sh - 1
    const left = x - w / 2 + (lean * (bottom - y)) / h
    const row = y * GW
    const src = sy * sw
    let sx = 0
    while (sx < sw) {
      const v = d[src + sx]
      let end = sx + 1
      while (end < sw && d[src + end] === v) end++
      if (v !== 255) {
        let a = (left + sx * step + 0.5) | 0
        let b = (left + end * step + 0.5) | 0
        if (a < cx0) a = cx0
        if (b > cx1) b = cx1
        if (a < b) G.fill(tint === 255 ? v : tint, row + a, row + b)
      }
      sx = end
    }
  }
}

/** A filled ellipse (a shadow, a puff). */
export function oval(cx: number, cy: number, rx: number, ry: number, v: number) {
  if (rx < 0.5 || ry < 0.5) return
  const y0 = Math.max(cy0, Math.ceil(cy - ry))
  const y1 = Math.min(cy1 - 1, Math.floor(cy + ry))
  for (let y = y0; y <= y1; y++) {
    const t = (y - cy) / ry
    const half = rx * Math.sqrt(Math.max(0, 1 - t * t))
    let a = (cx - half + 0.5) | 0
    let b = (cx + half + 0.5) | 0
    if (a < cx0) a = cx0
    if (b > cx1) b = cx1
    if (a < b) G.fill(v, y * GW + a, y * GW + b)
  }
}

/** A whole number with no string made (a clock drawn every frame); answers its width. */
export function num(n: number, x: number, y: number, s: number, v: number, digits = 1): number {
  n = n < 0 ? 0 : n | 0
  let count = 1
  for (let k = n; k >= 10; k = (k / 10) | 0) count++
  if (count < digits) count = digits
  let at = x + (count - 1) * 4 * s
  for (let i = 0; i < count; i++) {
    const g = (GLYPH[48 + (n % 10)]) * 5
    for (let r = 0; r < 5; r++) {
      const bits = FONT[g + r]
      if (bits & 4) rect(at, y + r * s, s, s, v)
      if (bits & 2) rect(at + s, y + r * s, s, s, v)
      if (bits & 1) rect(at + 2 * s, y + r * s, s, s, v)
    }
    n = (n / 10) | 0
    at -= 4 * s
  }
  return count * 4 * s - s
}
