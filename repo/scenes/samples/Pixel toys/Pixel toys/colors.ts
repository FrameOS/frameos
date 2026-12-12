// Palettes, built once when an effect starts, as Uint32Arrays of 0xRRGGBB:
// the runtime reads one in place, so handing it over every frame is free.
// An ESP32 has no double-precision FPU and a native call from QuickJS costs
// microseconds, so these keep to arithmetic: with a closure, an array and
// nine Math.* calls a color, a 256-color gradient took 300 ms there, and
// building every effect's palette when the app loaded was 2.2 s of it.

/** `make()`'s result, made the first time it is asked for: an effect's
 *  tables wait until the effect starts, not the app. */
export function once<T>(make: () => T): () => T {
  let made: T | undefined
  return () => (made === undefined ? (made = make()) : made)
}

/** 0..255, rounded (Math.round for every value that is not clamped). */
function channel(v: number): number {
  const c = (v + 0.5) | 0
  return c < 0 ? 0 : c > 255 ? 255 : c
}

export function rgb(r: number, g: number, b: number): number {
  return (channel(r) << 16) | (channel(g) << 8) | channel(b)
}

/** A hue (0..1), saturation and value (0..1) as 0xRRGGBB. */
export function hsv(h: number, s: number, v: number): number {
  const h6 = h * 6
  let i = h6 | 0
  if (i > h6) i-- // floor, below 0 too
  const f = h6 - i
  const V = v * 255
  const p = V * (1 - s)
  const q = V * (1 - f * s)
  const t = V * (1 - (1 - f) * s)
  const k = ((i % 6) + 6) % 6
  return k === 0 ? rgb(V, t, p) : k === 1 ? rgb(q, V, p) : k === 2 ? rgb(p, V, t)
    : k === 3 ? rgb(p, q, V) : k === 4 ? rgb(t, p, V) : rgb(V, p, q)
}

/** Stops [at (0..1), 0xRRGGBB] blended into `count` colors. */
export function gradient(count: number, stops: [number, number][]): Uint32Array {
  const out = new Uint32Array(count)
  let k = 0
  for (let i = 0; i < count; i++) {
    const at = count === 1 ? 0 : i / (count - 1)
    while (k < stops.length - 2 && at > stops[k + 1][0]) k++
    const s0 = stops[k]
    const s1 = stops[k + 1]
    const a0 = s0[0]
    const a1 = s1[0]
    const c0 = s0[1]
    const c1 = s1[1]
    let f = a1 === a0 ? 0 : (at - a0) / (a1 - a0)
    f = f < 0 ? 0 : f > 1 ? 1 : f
    const g = 1 - f
    out[i] = rgb(((c0 >> 16) & 255) * g + ((c1 >> 16) & 255) * f,
      ((c0 >> 8) & 255) * g + ((c1 >> 8) & 255) * f,
      (c0 & 255) * g + (c1 & 255) * f)
  }
  return out
}

/** The palette index whose color is brightest (or darkest). */
export function brightest(palette: Uint32Array, darkest = false): number {
  let best = 0
  let bestLuma = -1
  for (let i = 0; i < palette.length; i++) {
    const c = palette[i]
    const luma = ((c >> 16) & 255) * 77 + ((c >> 8) & 255) * 150 + (c & 255) * 29
    if (bestLuma < 0 || (darkest ? luma < bestLuma : luma > bestLuma)) {
      best = i
      bestLuma = luma
    }
  }
  return best
}
