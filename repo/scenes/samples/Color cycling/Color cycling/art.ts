// A scene's picture in the 8-bit palette mode: a byte a cell, each an index
// into 256 colors, some of which cycle. The picture is drawn once; what moves
// afterwards is only the colors, so a frame costs a palette and the panel
// rewrites only the cells whose color changed.
//
// Drawing is the slow part on an ESP32: it has no double-precision FPU and a
// native call (Math.*) from QuickJS costs microseconds, so per-cell loops keep
// to `| 0`, comparisons and values worked out once per row or column.
import { nextInt } from './random'

/** Colors that rotate through their range, `speed` places a second
 *  (negative: the other way); `blend` mixes neighbors for the moments between.
 *  A color moves toward the range's higher entries: lay a range out so its
 *  index grows the way things move (down a waterfall, up a flame). */
export type Cycle = { from: number; count: number; speed: number; blend: boolean }

// The 4x4 ordered-dither matrix, as thresholds in (0, 1).
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16)

export function mix(a: number, b: number, f: number): number {
  const ch = (s: number) => {
    const x = (a >> s) & 255
    return Math.round(x + (((b >> s) & 255) - x) * f) << s
  }
  return ch(16) | ch(8) | ch(0)
}

/** Stops [at (0..1), 0xRRGGBB] read at `at`. */
export function at(stops: number[][], t: number): number {
  let k = 0
  while (k < stops.length - 2 && t > stops[k + 1][0]) k++
  const [a0, c0] = stops[k]
  const [a1, c1] = stops[k + 1]
  return mix(c0, c1, Math.max(0, Math.min(1, a1 === a0 ? 0 : (t - a0) / (a1 - a0))))
}

/** `v` (0..1) as one of `n` levels, dithered by place so a gradient of a few
 *  colors reads as a smooth one. */
export function level(v: number, n: number, x: number, y: number): number {
  // `| 0`, not Math.floor: a native call per cell is a cost on an ESP32, and
  // anything below 0 is clamped either way.
  const l = (v * (n - 1) + BAYER[((y & 3) << 2) | (x & 3)]) | 0
  return l < 0 ? 0 : l >= n ? n - 1 : l
}

// Smoothstep in 1/256ths, as a table.
const SMOOTH = new Uint16Array(256)
for (let i = 0; i < 256; i++) SMOOTH[i] = Math.round(256 * (i / 256) * (i / 256) * (3 - 2 * (i / 256)))

/** Smooth noise in 0..1, `scale` cells to a feature, seeded. Integers inside
 *  but the last division: it runs for every cell of a scene, and an ESP32
 *  has no double-precision FPU, so every float step is a library call there. */
export function noise(scale: number) {
  const g = new Uint8Array(64 * 64)
  for (let i = 0; i < g.length; i++) g[i] = nextInt() >>> 24 // the high byte: xorshift's low bits correlate
  const k = Math.max(1, Math.round(256 / scale))
  return (x: number, y: number) => {
    const xs = (x * k) | 0
    const ys = (y * k) | 0
    const sx = SMOOTH[xs & 255]
    const sy = SMOOTH[ys & 255]
    const r0 = ((ys >> 8) & 63) << 6
    const r1 = (((ys >> 8) + 1) & 63) << 6
    const c0 = (xs >> 8) & 63
    const c1 = ((xs >> 8) + 1) & 63
    const top = (g[r0 | c0] << 8) + (g[r0 | c1] - g[r0 | c0]) * sx
    const bottom = (g[r1 | c0] << 8) + (g[r1 | c1] - g[r1 | c0]) * sx
    return ((top << 8) + (bottom - top) * sy) / 16777216
  }
}

// The footer's two colors, the last two of the 256: a scene's own colors
// stop short of them, so they never cycle and every scene's footer looks alike.
export const BAR = 254
export const INK = 255

export class Art {
  cols: number
  rows: number
  cells: Uint8Array
  colors = new Uint32Array(256)
  used = 0
  cycles: Cycle[] = []

  constructor(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
    this.cells = new Uint8Array(cols * rows)
    this.colors[BAR] = 0x14121c
    this.colors[INK] = 0xf4efe4
  }

  /** One more color; its index (the last one when the scene's are taken). */
  add(rgb: number): number {
    if (this.used >= BAR) return BAR - 1
    this.colors[this.used] = rgb
    return this.used++
  }

  /** `count` colors through `stops`, still; the first one's index. */
  ramp(count: number, stops: number[][]): number {
    const from = this.used
    for (let i = 0; i < count; i++) this.add(at(stops, count === 1 ? 0 : i / (count - 1)))
    return from
  }

  /** Colors that cycle; the first one's index. */
  cycle(colors: number[], speed: number, blend = true): number {
    const from = this.used
    for (const c of colors) this.add(c)
    this.cycles.push({ from, count: this.used - from, speed, blend })
    return from
  }

  /** Something passing over what is drawn (rain, snow, a star's twinkle):
   *  one cycling range of `count` per color it passes over, entry i of it
   *  `shade(under, i)`. The returned function puts cell `at` on the range for
   *  the color it shows now, at `phase`; a cell whose color has no room left
   *  for a range keeps its color. */
  over(count: number, speed: number, blend: boolean, shade: (under: number, i: number) => number) {
    const ranges = new Map<number, number>()
    return (at: number, phase: number) => {
      const under = this.cells[at]
      let from = ranges.get(under)
      if (from === undefined) {
        if (this.used + count > BAR) return
        const bg = this.colors[under]
        const colors: number[] = []
        for (let i = 0; i < count; i++) colors.push(shade(bg, i))
        from = this.cycle(colors, speed, blend)
        ranges.set(under, from)
      }
      this.cells[at] = from + (((phase % count) + count) % count)
    }
  }

  /** Row `y` from `x0` to `x1` in one of `n` colors from `from`, by `v`
   *  (0..1), dithered: the four levels a row can take worked out once. */
  row(y: number, x0: number, x1: number, from: number, n: number, v: number) {
    const l0 = from + level(v, n, 0, y)
    const l1 = from + level(v, n, 1, y)
    const l2 = from + level(v, n, 2, y)
    const l3 = from + level(v, n, 3, y)
    const cells = this.cells
    const base = y * this.cols
    for (let x = x0; x < x1; x++) {
      const k = x & 3
      cells[base + x] = k === 0 ? l0 : k === 1 ? l1 : k === 2 ? l2 : l3
    }
  }

  /** A filled ellipse of `index` (or `pick(x, y)`), centered at (cx, cy). */
  ellipse(cx: number, cy: number, rx: number, ry: number, index: number | ((x: number, y: number) => number)) {
    const pick = typeof index === 'number' ? null : index
    for (let y = Math.max(0, Math.floor(cy - ry)); y <= Math.min(this.rows - 1, Math.ceil(cy + ry)); y++) {
      for (let x = Math.max(0, Math.floor(cx - rx)); x <= Math.min(this.cols - 1, Math.ceil(cx + rx)); x++) {
        const dx = (x - cx) / rx
        const dy = (y - cy) / ry
        if (dx * dx + dy * dy <= 1) this.cells[y * this.cols + x] = pick ? pick(x, y) : (index as number)
      }
    }
  }

  /** A filled rectangle. */
  rect(x0: number, y0: number, w: number, h: number, index: number) {
    for (let y = Math.max(0, y0); y < Math.min(this.rows, y0 + h); y++) {
      const row = y * this.cols
      this.cells.fill(index, row + Math.max(0, x0), row + Math.min(this.cols, x0 + w))
    }
  }
}

/** The palette at `ms` of cycling: `base` with each range rotated. It runs
 *  every frame, so the blend between two colors is integers inline: on an
 *  ESP32 a call and three Math.round a color were 37 ms of a 68 ms frame. */
export function cycled(art: Art, ms: number, out: Uint32Array) {
  const base = art.colors
  out.set(base)
  for (const c of art.cycles) {
    const n = c.count
    const from = c.from
    let shift = ((ms / 1000) * c.speed) % n
    if (shift < 0) shift += n
    const whole = shift | 0
    const f = c.blend ? ((shift - whole) * 256) | 0 : 0
    // Entry i shows base[i - whole], blended toward base[i - whole - 1].
    let j = n - whole
    if (j >= n) j -= n
    let k = j === 0 ? n - 1 : j - 1
    for (let i = 0; i < n; i++) {
      const a = base[from + j]
      if (f === 0) {
        out[from + i] = a
      } else {
        const b = base[from + k]
        const r = (a >> 16) & 255
        const g = (a >> 8) & 255
        const bl = a & 255
        out[from + i] =
          ((r + ((((b >> 16) & 255) - r) * f >> 8)) << 16) |
          ((g + ((((b >> 8) & 255) - g) * f >> 8)) << 8) |
          (bl + (((b & 255) - bl) * f >> 8))
      }
      k = j
      if (++j === n) j = 0
    }
  }
}
