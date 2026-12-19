// A Hue light's color as a screen shows it.
//
// The bridge says a color light's color as a point of the CIE 1931 diagram
// (`xy`), a white light's as a color temperature in mired (`ct`), and how
// bright either is as `bri` (1 to 254). These are turned into sRGB the way
// the color science says: xy to XYZ, XYZ to linear sRGB with the D65 matrix,
// a temperature to xy along the Planckian locus, the brightness taken as
// lightness (Hue's dimming is perceptual), and sRGB's own gamma last.

export type Rgb = [number, number, number]

// Linear sRGB of the point (x, y), its brightest channel at 1: the color at
// full brightness. A point outside sRGB's triangle (a Hue lamp's deep green
// or blue) keeps its hue; what sRGB cannot show of it is left out.
export function xyToLinear(x: number, y: number): Rgb {
  const yy = Math.max(0.0001, y)
  const X = x / yy
  const Z = (1 - x - y) / yy
  const r = 3.2404542 * X - 1.5371385 - 0.4985314 * Z
  const g = -0.969266 * X + 1.8760108 + 0.041556 * Z
  const b = 0.0556434 * X - 0.2040259 + 1.0572252 * Z
  const rgb: Rgb = [Math.max(0, r), Math.max(0, g), Math.max(0, b)]
  const top = Math.max(rgb[0], rgb[1], rgb[2])
  return top > 0 ? [rgb[0] / top, rgb[1] / top, rgb[2] / top] : [1, 1, 1]
}

// A color temperature in mired (153 is 6500 K, 500 is 2000 K) as a point on
// the Planckian locus: Kim, Kim and Lee's cubic fit (2002), 1667 K to 25000 K.
export function ctToXy(mired: number): [number, number] {
  const T = Math.max(1667, Math.min(25000, 1e6 / Math.max(1, mired)))
  const t1 = 1e3 / T
  const t2 = t1 * t1
  const t3 = t2 * t1
  const x = T <= 4000 ? -0.2661239 * t3 - 0.2343589 * t2 + 0.8776956 * t1 + 0.17991 : -3.0258469 * t3 + 2.1070379 * t2 + 0.2226347 * t1 + 0.24039
  const x2 = x * x
  const x3 = x2 * x
  const y =
    T <= 2222 ? -1.1063814 * x3 - 1.3481102 * x2 + 2.18555832 * x - 0.20219683
      : T <= 4000 ? -0.9549476 * x3 - 1.37418593 * x2 + 2.09137015 * x - 0.16748867
      : 3.081758 * x3 - 5.8733867 * x2 + 3.75112997 * x - 0.37001483
  return [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]
}

// How much light a brightness gives on a screen: `bri` taken as CIE
// lightness from 30 (the dimmest a lamp goes, still showing its color) to
// 100, as luminance.
export function luminanceOf(bri: number) {
  const f = Math.max(0, Math.min(1, (bri - 1) / 253))
  const L = 30 + 70 * f
  return Math.pow((L + 16) / 116, 3)
}

const encode = (v: number) => {
  const c = Math.max(0, Math.min(1, v))
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055
}
const hex2 = (v: number) => Math.round(encode(v) * 255).toString(16).padStart(2, '0')
export const hexOf = (rgb: Rgb) => `#${hex2(rgb[0])}${hex2(rgb[1])}${hex2(rgb[2])}`

// What a light, a scene's light or a preset is set to. `m` is the color
// mode: "xy" (a color), "ct" (a white) or "" (a lamp that only dims: its
// fixed warm white).
export type Look = { m: string; x?: number; y?: number; ct?: number; b?: number }

// A light's color in linear sRGB at its brightness.
export function linearOf(look: Look): Rgb {
  let base: Rgb
  if (look.m === 'xy' && typeof look.x === 'number' && typeof look.y === 'number') base = xyToLinear(look.x, look.y)
  else {
    const [x, y] = ctToXy(look.m === 'ct' && look.ct ? look.ct : 366)
    base = xyToLinear(x, y)
  }
  const k = luminanceOf(typeof look.b === 'number' ? look.b : 254)
  return [base[0] * k, base[1] * k, base[2] * k]
}
export const colorOf = (look: Look) => hexOf(linearOf(look))

// Several lights as one color: their light added up, as it mixes in a room,
// then made as bright as they are on average.
export function blendOf(looks: Look[]): string | null {
  if (!looks.length) return null
  const sum: Rgb = [0, 0, 0]
  let level = 0
  for (const look of looks) {
    const rgb = linearOf(look)
    sum[0] += rgb[0]
    sum[1] += rgb[1]
    sum[2] += rgb[2]
    level += Math.max(rgb[0], rgb[1], rgb[2])
  }
  const top = Math.max(sum[0], sum[1], sum[2])
  if (top <= 0) return null
  const k = level / looks.length / top
  return hexOf([sum[0] * k, sum[1] * k, sum[2] * k])
}

// ---------------------------------------------------------------- hex colors

export const rgbOf = (hex: string): number[] => {
  const v = parseInt(hex.slice(1, 7), 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}
// Relative luminance of an sRGB hex color, 0 to 1: what decides dark or light
// words on it.
export function lightnessOf(hex: string) {
  const lin = rgbOf(hex).map((v) => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}
function hueOf(hex: string) {
  const [r, g, b] = rgbOf(hex)
  const top = Math.max(r, g, b)
  const low = Math.min(r, g, b)
  if (top === low) return 0
  const d = top - low
  const h = top === r ? ((g - b) / d) % 6 : top === g ? (b - r) / d + 2 : (r - g) / d + 4
  return (h * 60 + 360) % 360
}
// The different colors among several, by hue, at most `most`: a room's
// lights or a scene's as the stops of a gradient.
export function paletteOf(colors: string[], most = 3): string[] {
  const kept: string[] = []
  for (const color of colors) {
    const [r, g, b] = rgbOf(color)
    const near = kept.some((other) => {
      const [r2, g2, b2] = rgbOf(other)
      return Math.abs(r - r2) + Math.abs(g - g2) + Math.abs(b - b2) < 48
    })
    if (!near) kept.push(color)
  }
  kept.sort((a, b) => hueOf(a) - hueOf(b))
  if (kept.length <= most) return kept
  // Evenly through them, the first and the last kept.
  return Array.from({ length: most }, (_, i) => kept[Math.round((i * (kept.length - 1)) / (most - 1))])
}
// A color mixed toward another: `f` of the way.
export function mix(a: string, b: string, f: number) {
  const x = rgbOf(a)
  const y = rgbOf(b)
  const v = x.map((c, i) => Math.round(c + (y[i] - c) * f))
  return `#${v.map((c) => c.toString(16).padStart(2, '0')).join('')}`
}
