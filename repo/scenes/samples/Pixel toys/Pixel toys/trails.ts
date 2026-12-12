// Glowing dots that fade: palettes of 32 levels a hue (index = hue * 32 +
// level, level 0 black), and a pass that dims what was drawn through a table.
// The pass is the cost of these effects in an interpreter, so it reads only
// the span of each row something was drawn in during the last 32 frames, and
// half the rows each frame (every other one, two steps at a time).
import { hsv, once } from './colors'

export const LEVELS = 32
export const HUES = 8

/** Eight hues of 32 levels, the brightest whitening as a spark's core does;
 *  made the first time an effect asks for it. */
export const rainbowTrails = once(() => {
  const out = new Uint32Array(HUES * LEVELS)
  for (let level = 1; level < LEVELS; level++) {
    const v = Math.pow(level / (LEVELS - 1), 1.6)
    const s = level > LEVELS - 6 ? 0.85 - (level - (LEVELS - 6)) * 0.15 : 0.85
    for (let hue = 0; hue < HUES; hue++) out[hue * LEVELS + level] = hsv(hue / HUES, s, v)
  }
  return out
})

export class Trails {
  cols: number
  rows: number
  fade: Uint8Array
  /** Frames a row stays worth dimming after something was drawn in it. */
  live: Uint8Array
  /** The span of each row drawn in since it last went dark. */
  lo: Int16Array
  hi: Int16Array
  frame = 0
  step: number
  single: Uint8Array | null = null

  constructor(cols: number, rows: number, step: number) {
    this.step = step
    this.cols = cols
    this.rows = rows
    this.fade = new Uint8Array(256)
    for (let i = 0; i < 256; i++) {
      const level = i & (LEVELS - 1)
      this.fade[i] = level > 2 * step ? i - 2 * step : 0
    }
    this.live = new Uint8Array(rows)
    this.lo = new Int16Array(rows).fill(cols)
    this.hi = new Int16Array(rows).fill(-1)
  }

  /** A dot at cell (x, y) of `value` (hue * 32 + level); nothing off the grid.
   *  Hot loops write the same inline (a call costs as much again). */
  plot(cells: Uint8ClampedArray, x: number, y: number, value: number) {
    x |= 0
    y |= 0
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return
    const at = y * this.cols + x
    if ((cells[at] & (LEVELS - 1)) < (value & (LEVELS - 1))) cells[at] = value
    this.live[y] = LEVELS
    if (x < this.lo[y]) this.lo[y] = x
    if (x > this.hi[y]) this.hi[y] = x
  }

  /** Every lit cell darker. With frameos.ops it is one native pass over all
   *  of them, a step a frame (FrameOS 2026.11.8+); without, half the rows a
   *  frame, two steps at a time, in the span they were drawn in. */
  dim(cells: Uint8ClampedArray) {
    if (typeof frameos !== 'undefined' && frameos.ops) {
      if (!this.single) {
        this.single = new Uint8Array(256)
        for (let i = 0; i < 256; i++) this.single[i] = (i & (LEVELS - 1)) > this.step ? i - this.step : 0
      }
      frameos.ops.map(cells, cells, this.single)
      return
    }
    const F = this.fade
    const live = this.live
    const lo = this.lo
    const hi = this.hi
    const w = this.cols
    for (let y = this.frame++ & 1; y < this.rows; y += 2) {
      const left = live[y]
      if (left === 0) continue
      const row = y * w
      for (let i = row + lo[y], end = row + hi[y]; i <= end; i++) cells[i] = F[cells[i]]
      if (left > 2) {
        live[y] = left - 2
      } else {
        live[y] = 0
        lo[y] = w
        hi[y] = -1
      }
    }
  }
}
