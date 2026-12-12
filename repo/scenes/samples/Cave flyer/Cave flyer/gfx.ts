// Drawing into the cells of the 8-bit palette mode: a byte a cell, an index
// into the game's palette. Everything here draws into one target, set with
// target() when the cells are made; every shape is clipped to it. Rows are
// filled with Uint8Array.fill, which is one native memset a run: far cheaper
// than a loop of cell writes in QuickJS.

let C: Uint8Array = new Uint8Array(1)
let CW = 1 // the grid's width: a row's stride
// The clip box: nothing is drawn outside [X0, X1) x [Y0, Y1).
let X0 = 0
let Y0 = 0
let X1 = 1
let Y1 = 1

/** The cells everything draws into: a grid `w` cells wide and `h` high,
 *  clipped to all of it. */
export function target(cells: Uint8Array, w: number, h: number) {
  C = cells
  CW = w
  X0 = 0
  Y0 = 0
  X1 = w
  Y1 = h
}

/** Draw only inside this rectangle (a play area under a score strip). */
export function clip(x: number, y: number, w: number, h: number) {
  X0 = x
  Y0 = y
  X1 = x + w
  Y1 = y + h
}

/** A filled rectangle. */
export function fill(x: number, y: number, w: number, h: number, v: number) {
  let x0 = x | 0
  let x1 = (x + w) | 0
  let y0 = y | 0
  let y1 = (y + h) | 0
  if (x0 < X0) x0 = X0
  if (y0 < Y0) y0 = Y0
  if (x1 > X1) x1 = X1
  if (y1 > Y1) y1 = Y1
  if (x0 >= x1) return
  for (let r = y0; r < y1; r++) C.fill(v, r * CW + x0, r * CW + x1)
}

/** One cell. */
export function put(x: number, y: number, v: number) {
  if (x >= X0 && y >= Y0 && x < X1 && y < Y1) C[(y | 0) * CW + (x | 0)] = v
}

/** A button-ish box: a face with a border and its corners cut off (left as
 *  `under`, what the box sits on). */
export function box(x: number, y: number, w: number, h: number, face: number, border: number, under: number) {
  fill(x, y, w, h, border)
  fill(x + 1, y + 1, w - 2, h - 2, face)
  put(x, y, under)
  put(x + w - 1, y, under)
  put(x, y + h - 1, under)
  put(x + w - 1, y + h - 1, under)
}

/** Copies a rectangle from `layer` (cells of the same grid) back into the
 *  target: what a moving thing covered, put back. */
export function restore(layer: Uint8Array, x: number, y: number, w: number, h: number) {
  let x0 = x | 0
  let x1 = (x + w) | 0
  let y0 = y | 0
  let y1 = (y + h) | 0
  if (x0 < X0) x0 = X0
  if (y0 < Y0) y0 = Y0
  if (x1 > X1) x1 = X1
  if (y1 > Y1) y1 = Y1
  for (let r = y0; r < y1; r++) {
    const row = r * CW
    for (let i = row + x0; i < row + x1; i++) C[i] = layer[i]
  }
}

// --- sprites ---------------------------------------------------------------

/** A sprite: `w` x `h` palette indexes, 255 where it is see-through. */
export type Sprite = { w: number; h: number; d: Uint8Array }

/**
 * A sprite from a compact string: rows split by `|`, a character a cell, `.`
 * see-through, and every other character the palette index at its place in
 * `values` for its place in `keys` ("ab", [12, 13]: a is 12, b is 13).
 */
export function sprite(text: string, keys: string, values: number[]): Sprite {
  const lines = text.split('|')
  const h = lines.length
  let w = 0
  for (const line of lines) if (line.length > w) w = line.length
  const d = new Uint8Array(w * h).fill(255)
  for (let y = 0; y < h; y++) {
    const line = lines[y]
    for (let x = 0; x < line.length; x++) {
      const k = keys.indexOf(line[x])
      if (k >= 0) d[y * w + x] = values[k]
    }
  }
  return { w, h, d }
}

/** Draws a sprite with its top left at (x, y). `tint` (when not 255) paints
 *  every solid cell that one index: a flash when something is hit. */
export function blit(s: Sprite, x: number, y: number, tint = 255) {
  const sw = s.w
  const d = s.d
  x = x | 0
  y = y | 0
  let sx0 = 0
  let sy0 = 0
  let sx1 = sw
  let sy1 = s.h
  if (x < X0) sx0 = X0 - x
  if (y < Y0) sy0 = Y0 - y
  if (x + sx1 > X1) sx1 = X1 - x
  if (y + sy1 > Y1) sy1 = Y1 - y
  for (let sy = sy0; sy < sy1; sy++) {
    const src = sy * sw
    const dst = (y + sy) * CW + x
    for (let sx = sx0; sx < sx1; sx++) {
      const v = d[src + sx]
      if (v !== 255) C[dst + sx] = tint === 255 ? v : tint
    }
  }
}

/** Puts back what a sprite at (x, y) covered: only its solid cells, from `layer`. */
export function unblit(s: Sprite, x: number, y: number, layer: Uint8Array) {
  const sw = s.w
  const d = s.d
  x = x | 0
  y = y | 0
  let sx0 = 0
  let sy0 = 0
  let sx1 = sw
  let sy1 = s.h
  if (x < X0) sx0 = X0 - x
  if (y < Y0) sy0 = Y0 - y
  if (x + sx1 > X1) sx1 = X1 - x
  if (y + sy1 > Y1) sy1 = Y1 - y
  for (let sy = sy0; sy < sy1; sy++) {
    const src = sy * sw
    const dst = (y + sy) * CW + x
    for (let sx = sx0; sx < sx1; sx++) {
      if (d[src + sx] !== 255) C[dst + sx] = layer[dst + sx]
    }
  }
}

// --- text ------------------------------------------------------------------

// A 3x5 font, 15 bits a glyph, the top row first and each row's left dot its
// high bit. Letters, digits and a little punctuation; `@` is a heart.
const GLYPHS: Record<string, number> = {
  A: 0x2bed, B: 0x6bae, C: 0x3923, D: 0x6b6e, E: 0x79a7, F: 0x79a4, G: 0x396b, H: 0x5bed, I: 0x7497,
  J: 0x126a, K: 0x5bad, L: 0x4927, M: 0x5fed, N: 0x6b6d, O: 0x2b6a, P: 0x6ba4, Q: 0x2b73, R: 0x6bad,
  S: 0x388e, T: 0x7492, U: 0x5b6f, V: 0x5b6a, W: 0x5bfd, X: 0x5aad, Y: 0x5a92, Z: 0x72a7,
  0: 0x7b6f, 1: 0x2c97, 2: 0x73e7, 3: 0x73cf, 4: 0x5bc9, 5: 0x79cf, 6: 0x79ef, 7: 0x7249, 8: 0x7bef, 9: 0x7bcf,
  '-': 0x01c0, '+': 0x05d0, '<': 0x1511, '>': 0x4454, '.': 0x0002, ':': 0x0410, '/': 0x12a4, ' ': 0,
  '!': 0x2482, '?': 0x7282, "'": 0x2400, ',': 0x0014, '%': 0x52a5, '#': 0x5f7d, '*': 0x0aa8, '=': 0x0e38,
  '(': 0x2922, ')': 0x224a, '@': 0x5fd0, '_': 0x0007,
}

/** A character's 15 dots (0 for one the font lacks). */
export function glyphBits(ch: string): number {
  return GLYPHS[ch] ?? GLYPHS[ch.toUpperCase()] ?? 0
}

/** Cells a line of text takes at `scale`: 4 dots a letter, less the last gap. */
export function textWidth(text: string, scale: number): number {
  return text.length ? (text.length * 4 - 1) * scale : 0
}

/**
 * Text with its top left at (x, y), `scale` cells a dot. With `ramp` each row
 * of dots is one index further from `v` (v, v+1, ... v+4: a gradient down the
 * letters); with `upside` it is turned 180 degrees, for the player across the
 * table.
 */
export function text(s: string, x: number, y: number, scale: number, v: number, ramp = false, upside = false) {
  const n = s.length
  for (let g = 0; g < n; g++) {
    const ch = s[upside ? n - 1 - g : g]
    const bits = glyphBits(ch)
    if (!bits) continue
    const left = x + g * 4 * scale
    for (let i = 0; i < 15; i++) {
      const bit = upside ? i : 14 - i
      if (!(bits & (1 << bit))) continue
      const dotRow = (i / 3) | 0
      fill(left + (i % 3) * scale, y + dotRow * scale, scale, scale, ramp ? v + (upside ? 4 - dotRow : dotRow) : v)
    }
  }
}

/** Text centred on column `cx`. */
export function textCenter(s: string, cx: number, y: number, scale: number, v: number, ramp = false) {
  text(s, cx - ((textWidth(s, scale) / 2) | 0), y, scale, v, ramp)
}

/** A headline: gradient letters (`v` .. `v`+4) over a drop shadow `shadow`. */
export function title(s: string, cx: number, y: number, scale: number, v: number, shadow: number) {
  const x = cx - ((textWidth(s, scale) / 2) | 0)
  const off = scale > 1 ? (scale / 2) | 0 : 1
  text(s, x + off, y + off, scale, shadow)
  text(s, x, y, scale, v, true)
}

// The digits' glyphs, for numbers drawn every frame without making a string.
const DIGITS = new Int32Array(10)
for (let d = 0; d < 10; d++) DIGITS[d] = GLYPHS[String(d)]

/** A whole number at (x, y), at least `width` digits (zeros in front), with
 *  no string made: a speed or a clock drawn every frame. Answers its width. */
export function number(n: number, x: number, y: number, scale: number, v: number, width = 1): number {
  n = n < 0 ? 0 : n | 0
  let count = 1
  for (let k = n; k >= 10; k = (k / 10) | 0) count++
  if (count < width) count = width
  let at = x + (count - 1) * 4 * scale
  for (let i = 0; i < count; i++) {
    const bits = DIGITS[n % 10]
    for (let b = 0; b < 15; b++) {
      if (bits & (1 << (14 - b))) fill(at + (b % 3) * scale, y + ((b / 3) | 0) * scale, scale, scale, v)
    }
    n = (n / 10) | 0
    at -= 4 * scale
  }
  return count * 4 * scale - scale
}

