/**
 * FrameOS Warm for the previews that run no runtime: a port of
 * `frameos/src/frameos/utils/ink_light.nim` (the tables, `rowIntoLight`,
 * `photoRow`), of `lightFitLut` and the sharpening in `asset_colors.nim`, and
 * of Warm's rows in `dither_rows.nim`. Those say why each step is there; the
 * names here are theirs. The integer steps are the runtime's own; the tables
 * are worked out in doubles where it has floats, so an entry may be a level
 * off. `asset-colors.test.ts` and `test_asset_colors.nim` pin both to
 * `docs/ink-light-fixtures.json`. What a plane sends to a panel is never
 * drawn by this: the runtime packs that itself (docs/server-rendering.md).
 */
import type { RgbTriplet } from './profile'

type Vec = [number, number, number]
interface Face {
  n: Vec
  d: number
  /** The same in integers. */
  ni: Vec
  di: number
}
interface Band {
  at: number
  flat: number
  wide: number
  ink: Vec
}

const LIGHT_TOP = 4095
const LIGHT_LOW = -1024
const LIGHT_HIGH = LIGHT_TOP + 1024
const GRID_STEP = 15
const GRID_SIZE = 18
const FACE_EASE = 200
const FACE_SCALE = 4096
const FACE_SLACK = 6 * 4096
const DARK_STEPS = 16
const AXIS_LEVELS = 64
const LIGHT_WEIGHT = 0.1
const BLUE_LIGHT_WEIGHT = 0.5
const DARK_PAPER = 0.6
const SOLID_WHITE = 1 << 14
const SOLID_BLACK = 1 << 15
const SOLID_INK = 16384
const JITTER_TIMES = 5
/** `EndPointRange` * 255: how far the fit goes. */
const FIT_LIMIT = 102

const clamp = (value: number, low: number, high: number): number => (value < low ? low : value > high ? high : value)
const share256 = (value: number): number => clamp(value, 0, 256)
const eased = (v: number): number => (v * v * (768 - 2 * v)) >> 16
const luma = (c: Vec): number => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const each = (make: (channel: 0 | 1 | 2) => number): Vec => [make(0), make(1), make(2)]
const mix = (a: Vec, b: Vec, t: number): Vec => each((c) => a[c] + (b[c] - a[c]) * t)
/** Nim's `div`: towards zero. */
const div = (a: number, b: number): number => (a / b) | 0
const nearest = (v: number): number => Math.trunc(v + (v < 0 ? -0.5 : 0.5))

function linear(level: number): number {
  const v = level / 255
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}

function okLab(c: Vec): Vec {
  const l = Math.cbrt(Math.max(0, 0.4122215 * c[0] + 0.5363325 * c[1] + 0.051446 * c[2]))
  const m = Math.cbrt(Math.max(0, 0.2119035 * c[0] + 0.6806995 * c[1] + 0.107397 * c[2]))
  const s = Math.cbrt(Math.max(0, 0.0883025 * c[0] + 0.2817188 * c[1] + 0.6299787 * c[2]))
  return [
    0.2104543 * l + 0.7936178 * m - 0.004072 * s,
    1.9779985 * l - 2.4285922 * m + 0.4505937 * s,
    0.025904 * l + 0.7827718 * m - 0.8086758 * s,
  ]
}

function paperShare(y: number): number {
  const t = clamp((y - 0.25) / 0.3, 0, 1)
  return DARK_PAPER + (1 - DARK_PAPER) * t * t * (3 - 2 * t)
}

const mayBePure = (r: number, g: number, b: number): boolean => {
  const top = Math.max(r, g, b)
  return (top - Math.min(r, g, b)) * 10 > top * 6
}

function findFaces(inks: Vec[]): Face[] {
  const faces: Face[] = []
  for (let i = 0; i < inks.length; i++) {
    for (let j = i + 1; j < inks.length; j++) {
      for (let k = j + 1; k < inks.length; k++) {
        const u = each((c) => inks[j]![c] - inks[i]![c])
        const v = each((c) => inks[k]![c] - inks[i]![c])
        const cross: Vec = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
        const size = Math.sqrt(dot(cross, cross))
        if (size < 1e-6) {
          continue
        }
        const n = each((c) => cross[c] / size)
        const d = dot(n, inks[i]!)
        const sides = inks.map((ink) => dot(n, ink) - d)
        const above = sides.some((side) => side > 1e-4)
        const below = sides.some((side) => side < -1e-4)
        if (above === below) {
          continue
        }
        const sign = above ? -1 : 1
        const out = each((c) => n[c] * sign)
        faces.push({
          n: out,
          d: d * sign,
          ni: each((c) => nearest(out[c] * FACE_SCALE)),
          di: nearest(d * sign * FACE_SCALE * LIGHT_TOP) + FACE_SLACK,
        })
      }
    }
  }
  return faces
}

function findBands(inks: Vec[], blackIndex: number, whiteIndex: number): Band[] {
  const color = (c: Vec): Vec => {
    const mean = (c[0] + c[1] + c[2]) / 3
    return each((i) => c[i] - mean)
  }
  const pure: Vec[] = [
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const found: (Vec | null)[] = pure.map((wanted) => {
    const target = color(wanted)
    let best = 0.8
    let ink: Vec | null = null
    inks.forEach((candidate, i) => {
      const own = color(candidate)
      const size = Math.sqrt(dot(own, own))
      if (i === blackIndex || i === whiteIndex || size < 1e-6) {
        return
      }
      const near = dot(own, target) / (size * Math.sqrt(dot(target, target)))
      if (near > best) {
        best = near
        ink = candidate
      }
    })
    return ink
  })
  const [, , green, blue] = found
  const white = inks[whiteIndex]!
  found.push(green && blue ? each((c) => 0.45 * blue[c] + 0.35 * white[c] + 0.2 * green[c]) : null)
  const around: [number, number, number, number][] = [
    [0, 32, 144, 0],
    [5760, 32, 224, 0],
    [960, 100, 288, 1],
    [1920, 96, 400, 2],
    [3840, 128, 400, 3],
    [2960, 192, 512, 4],
  ]
  return around.flatMap(([at, flat, wide, which]) => {
    const ink = found[which]
    return ink ? [{ at, flat, wide, ink }] : []
  })
}

export class InkLight {
  readonly mixes: boolean
  private readonly inks: Vec[]
  private readonly faces: Face[]
  private readonly bands: Band[]
  private readonly black: Vec
  private readonly white: Vec
  private readonly whiteIndex: number
  private readonly blackIndex: number
  private readonly bright: number
  private readonly light = new Int16Array(256)
  private readonly numbers = new Uint8Array(LIGHT_TOP + 1)
  private readonly adapted = [new Int16Array(256), new Int16Array(256), new Int16Array(256)] as const
  private readonly solids = [new Uint16Array(256), new Uint16Array(256), new Uint16Array(256)] as const
  private grid: Uint8Array | null = null

  /** `palette`: its colors, without the hole. */
  constructor(private readonly palette: RgbTriplet[]) {
    this.inks = palette.map((color) => each((c) => linear(color[c])))
    this.faces = palette.length >= 4 ? findFaces(this.inks) : []
    this.mixes = this.faces.length > 0
    let whiteIndex = 0
    let blackIndex = 0
    this.inks.forEach((ink, i) => {
      if (Math.min(...ink) > Math.min(...this.inks[whiteIndex]!)) whiteIndex = i
      if (luma(ink) < luma(this.inks[blackIndex]!)) blackIndex = i
    })
    this.whiteIndex = whiteIndex
    this.blackIndex = blackIndex
    this.white = this.inks[whiteIndex] ?? [1, 1, 1]
    this.black = this.inks[blackIndex] ?? [0, 0, 0]
    this.bright = Math.trunc(luma(this.white) * LIGHT_TOP)
    this.bands = this.mixes ? findBands(this.inks, blackIndex, whiteIndex) : []
    for (let level = 0; level < 256; level++) {
      this.light[level] = nearest(linear(level) * LIGHT_TOP)
    }
    let level = 0
    for (let value = 0; value <= LIGHT_TOP; value++) {
      while (level < 255 && this.light[level + 1]! - value <= value - this.light[level]!) level++
      this.numbers[value] = level
    }
    for (const c of [0, 1, 2] as const) {
      for (let v = 0; v < 256; v++) {
        const number = this.light[v]!
        const tint = 1 + (this.white[c] / luma(this.white) - 1) * paperShare(number / LIGHT_TOP)
        this.adapted[c][v] = nearest(Math.min(LIGHT_TOP, number * tint))
        let solid = v < 2 ? SOLID_BLACK : v > 253 ? SOLID_WHITE : 0
        palette.forEach((color, i) => {
          if (Math.abs(color[c] - v) <= 1) solid |= 1 << i
        })
        this.solids[c][v] = solid
      }
    }
  }

  private numberOf(value: number): number {
    return this.numbers[clamp(value, 0, LIGHT_TOP)]!
  }

  private reach(start: Vec, to: Vec): number {
    let result = 1
    for (const face of this.faces) {
      const from = dot(face.n, start)
      const along = dot(face.n, to) - from
      if (along > 1e-7) {
        result = Math.min(result, Math.max(0, (face.d - from) / along))
      }
    }
    return result
  }

  /** How pure a color of sRGB numbers is, 0 .. 256, and of which band. */
  private pureShare(r: number, g: number, b: number): { pure: number; band: number } {
    const top = Math.max(r, g, b)
    const span = top - Math.min(r, g, b)
    let hue =
      top === r
        ? div(960 * (g - b), span)
        : top === g
          ? 1920 + div(960 * (b - r), span)
          : 3840 + div(960 * (r - g), span)
    if (hue < 0) hue += 5760
    let near = 0
    let band = 0
    this.bands.forEach((own, n) => {
      const here = Math.min(256, div((own.wide - Math.abs(hue - own.at)) * 256, own.wide - own.flat))
      if (here > near) {
        near = here
        band = n
      }
    })
    if (near <= 0) return { pure: 0, band: 0 }
    const full = Math.min(256, div(div(span * 2560, top) - 1536, 3))
    return { pure: (eased(full) * eased(near)) >> 8, band }
  }

  private towardsInk(c: Vec, ink: Vec): Vec {
    const pale = mix(ink, this.white, Math.min(...c) / Math.max(1e-6, ...c))
    const dark = luma(this.black)
    return mix(this.black, pale, clamp((luma(c) - dark) / Math.max(1e-6, luma(pale) - dark), 0, 1))
  }

  private filledGrid(): Uint8Array {
    if (this.grid) return this.grid
    const { faces, black, white } = this
    const dark = luma(black)
    const bright = luma(white)
    const neutral = each((c) => white[c] / bright)
    const greyLab = okLab(neutral)
    const axis = Array.from({ length: AXIS_LEVELS + 1 }, (_, level): Vec => {
      const y = dark + ((bright - dark) * level) / AXIS_LEVELS
      const mixed = mix(black, white, (y - dark) / Math.max(1e-6, bright - dark))
      const share = paperShare(y)
      const grey = each((c) => (1 + (neutral[c] - 1) * share) * y)
      return mix(mixed, grey, this.reach(mixed, grey))
    })
    const axisDots = axis.map((grey) => faces.map((face) => dot(face.n, grey)))
    const perLevel = AXIS_LEVELS / Math.max(1e-6, bright - dark)
    const grid = new Uint8Array(GRID_SIZE * GRID_SIZE * GRID_SIZE * 3)
    let at = 0
    for (let i = 0; i < GRID_SIZE; i++) {
      for (let j = 0; j < GRID_SIZE; j++) {
        for (let k = 0; k < GRID_SIZE; k++) {
          const at3: Vec = [i * GRID_STEP, j * GRID_STEP, k * GRID_STEP]
          const { pure, band } = mayBePure(...at3) ? this.pureShare(...at3) : { pure: 0, band: 0 }
          const plain = each((c) => this.light[at3[c]]! / LIGHT_TOP)
          const own = each((c) => this.adapted[c][at3[c]]! / LIGHT_TOP)
          // A bright yellow keeps its own hue too: under the panel's white it leaned
          // green, past what the inks mix, and went grey.
          const [red, green, blueLight] = plain
          const slant = green / Math.max(1e-6, red)
          const yellow =
            clamp(5 * slant - 3.5, 0, 1) *
            clamp(11 - 10 * slant, 0, 1) *
            clamp(4 - (4 * blueLight) / Math.max(1e-6, green), 0, 1) *
            clamp((5 * luma(plain)) / bright - 3, 0, 1)
          const color = mix(own, plain, Math.max(pure / 256, yellow))
          const colorDots = faces.map((face) => dot(face.n, color))
          let found = color
          if (faces.some((face, f) => colorDots[f]! > face.d + 0.001)) {
            const y = luma(color)
            const first = y > bright ? bright / y : 1
            const lab = okLab(color)
            const tint = Math.cbrt(y)
            const chroma = Math.hypot(lab[1] - greyLab[1] * tint, lab[2] - greyLab[2] * tint)
            const root = Math.cbrt(first)
            const blue = clamp(1.6 - (2 * Math.max(plain[0], plain[1])) / Math.max(1e-6, plain[2]), 0, 1)
            const lightWeight = LIGHT_WEIGHT + (BLUE_LIGHT_WEIGHT - LIGHT_WEIGHT) * blue
            let best = Infinity
            for (let step = 0; step < DARK_STEPS; step++) {
              const left = 1 - step / DARK_STEPS
              const share = first * left * left * left
              const stepY = y * share
              const lostLight = lab[0] * root * (1 - left)
              const costLight = lightWeight * lostLight * lostLight
              if (costLight >= best || (step > 0 && stepY < dark)) break
              const place = clamp((stepY - dark) * perLevel, 0, AXIS_LEVELS)
              const level = Math.min(AXIS_LEVELS - 1, Math.trunc(place))
              const part = place - level
              let over = 1
              let under = 1
              for (let f = 0; f < faces.length; f++) {
                const low = axisDots[level]![f]!
                const grey = low + (axisDots[level + 1]![f]! - low) * part
                const along = colorDots[f]! * share - grey
                if (along > 1e-7) {
                  const room = Math.max(0, faces[f]!.d - grey)
                  if (room * under < over * along) {
                    over = room
                    under = along
                  }
                }
              }
              const kept = over / under
              const lostColor = chroma * root * (1 - kept * left)
              const cost = costLight + lostColor * lostColor
              if (cost < best) {
                best = cost
                const grey = mix(axis[level]!, axis[level + 1]!, part)
                found = each((c) => grey[c] + (color[c] * share - grey[c]) * kept)
              }
            }
          }
          if (pure > 0) {
            found = mix(found, this.towardsInk(plain, this.bands[band]!.ink), pure / 256)
          }
          for (const c of [0, 1, 2] as const) {
            grid[at++] = this.numberOf(Math.trunc(found[c] * LIGHT_TOP + 0.5))
          }
        }
      }
    }
    this.grid = grid
    return grid
  }

  /** A color of sRGB numbers as the rows hold it, before any error reaches it. */
  colorIntoLight(r: number, g: number, b: number): Vec {
    const solid = this.solids[0][r]! & this.solids[1][g]! & this.solids[2][b]!
    if (solid !== 0) {
      const index =
        solid & SOLID_WHITE ? this.whiteIndex : solid & SOLID_BLACK ? this.blackIndex : 31 - Math.clz32(solid & -solid)
      return [SOLID_INK + index, 0, 0]
    }
    let own: Vec = [this.adapted[0][r]!, this.adapted[1][g]!, this.adapted[2][b]!]
    const pure = mayBePure(r, g, b) ? this.pureShare(r, g, b).pure : 0
    if (pure > 0) {
      const plain: Vec = [this.light[r]!, this.light[g]!, this.light[b]!]
      own = each((c) => own[c] + div((plain[c] - own[c]) * pure, 256))
    }
    let past = 0
    for (const face of this.faces) {
      past = Math.max(past, dot(face.ni, own) - face.di)
    }
    if (past <= 0) return own
    // Between the four corners of the grid's tetrahedron around the color.
    const grid = this.filledGrid()
    const cell = each((c) => Math.min(div([r, g, b][c]!, GRID_STEP), GRID_SIZE - 2))
    const steps = [GRID_SIZE * GRID_SIZE * 3, GRID_SIZE * 3, 3]
    const start = ((cell[0] * GRID_SIZE + cell[1]) * GRID_SIZE + cell[2]) * 3
    const [fx, fy, fz] = [r - cell[0] * GRID_STEP, g - cell[1] * GRID_STEP, b - cell[2] * GRID_STEP]
    // The channels from the farthest into the cell to the least far.
    const order =
      fx >= fy
        ? fy >= fz
          ? [0, 1, 2]
          : fx >= fz
            ? [0, 2, 1]
            : [2, 0, 1]
        : fz > fy
          ? [2, 1, 0]
          : fz > fx
            ? [1, 2, 0]
            : [1, 0, 2]
    const [w1, w2, w3] = order.map((c) => [fx, fy, fz][c]!) as Vec
    const c1 = start + steps[order[0]!]!
    const c2 = c1 + steps[order[1]!]!
    const c3 = c2 + steps[order[2]!]!
    const ease = Math.min(256, div((past >> 12) * 256, FACE_EASE))
    return each((c) => {
      const sum =
        grid[start + c]! * (GRID_STEP - w1) + grid[c1 + c]! * (w1 - w2) + grid[c2 + c]! * (w2 - w3) + grid[c3 + c]! * w3
      return own[c] + div((this.light[div(sum + (GRID_STEP >> 1), GRID_STEP)]! - own[c]) * ease, 256)
    })
  }

  /** One fitted color of a photo (`photoRow`): its numbers, its skin and its brightness. */
  photoColor(r: number, g: number, b: number): [number, number, number, number, number] {
    const { light, bright } = this
    const top = Math.max(r, g, b)
    const span = top - Math.min(r, g, b)
    if (span === 0) return [r, g, b, 0, r]
    const saturation = div(span * 256, top)
    let skin = 0
    let pink = 0
    if (top === r) {
      const hue = div(960 * (g - b), span)
      if (hue > -640 && hue < 832) {
        const known =
          (((eased(share256((saturation - 15) * 10)) * eased(share256((200 - saturation) * 5))) >> 8) *
            eased(share256(div((top - 40) * 41, 8)))) >>
          8
        pink =
          (((eased(share256(div((hue + 640) * 16, 15))) * eased(share256(div((192 - hue) * 8, 5)))) >> 8) * known) >> 8
        skin = (((eased(share256((hue - 32) * 2)) * eased(share256(div((832 - hue) * 4, 3)))) >> 8) * known) >> 8
      }
    }
    let lr = light[r]!
    let lg = light[g]!
    let lb = light[b]!
    const over = Math.min(lr - lb, 2 * (lr - lg))
    if (over > 0) {
      lb -= Math.min((over * 31 * (256 - pink)) >> 16, div(lb * 3, 5))
    }
    if (lg > lb && lg * 4 > lr * 3) {
      const leaf =
        (((share256((div(lg * 256, Math.max(1, lr)) - 192) * 5) * share256(div((lg - lb) * 256, lg) * 5)) >> 8) *
          share256((236 - saturation) * 5)) >>
        8
      if (leaf > 0) {
        lg -= (Math.max(0, lg - Math.max(lr, lb)) * leaf * 150) >> 16
        const y = (lr * 54 + lg * 183 + lb * 19) >> 8
        const kept = 256 - ((leaf * 20) >> 8)
        lr = y + div((lr - y) * kept, 256)
        lg = y + div((lg - y) * kept, 256)
        lb = y + div((lb - y) * kept, 256)
        lb -= (lb * leaf * 46) >> 16
      }
    }
    let y = (lr * 54 + lg * 183 + lb * 19) >> 8
    const lips = (pink * (256 - skin)) >> 8
    if (skin + pink > 0) {
      const kept = ((((256 - ((skin * 51) >> 8)) * (256 - (pink >> 2))) >> 8) * (256 - ((lips * 51) >> 8))) >> 8
      skin = Math.max(skin, lips)
      const gain = 4096 + div((123 - div(532 * share256(div((y - 819) * 5, 16)), 256)) * skin, 256)
      lr = ((y + div((lr - y) * kept, 256)) * gain) >> 12
      lg = ((y + div((lg - y) * kept, 256)) * gain) >> 12
      lb = ((y + div((lb - y) * kept, 256)) * gain) >> 12
      y = (y * gain) >> 12
    }
    if (top === b && saturation < 102) {
      const from = div(bright * 5, 8)
      if (y > from) {
        const whiter = (((share256(div((y - from) * 1376, bright)) * share256((102 - saturation) * 5)) >> 8) * 205) >> 8
        lr += div((y - lr) * whiter, 256)
        lg += div((y - lg) * whiter, 256)
        lb += div((y - lb) * whiter, 256)
      }
    }
    return [this.numberOf(lr), this.numberOf(lg), this.numberOf(lb), Math.min(255, skin), this.numberOf(y)]
  }

  /** The fit's map of sRGB numbers for a picture whose darkest and brightest greys are `lo` and `hi`. */
  fitLut(lo: number, hi: number): Uint8Array {
    const { numbers } = this
    const lumas = this.inks.map(luma)
    const dstLo = Math.min(...lumas)
    const dstHi = Math.max(...lumas)
    const srcLo = linear(Math.min(lo, FIT_LIMIT))
    const srcHi = linear(Math.max(hi, 255 - FIT_LIMIT))
    const scale = (dstHi - dstLo) / (srcHi - srcLo)
    const inkLo = numbers[Math.trunc(dstLo * LIGHT_TOP)]!
    const inkHi = numbers[Math.trunc(dstHi * LIGHT_TOP)]!
    const liftFrom = inkLo + (inkHi - inkLo) * 0.05
    const liftSpan = inkHi - liftFrom
    return Uint8Array.from({ length: 256 }, (_, level) => {
      const value = dstLo + Math.max(0, linear(level) - srcLo) * scale
      const plain = numbers[Math.min(LIGHT_TOP, Math.trunc(value * LIGHT_TOP + 0.5))]!
      const share = (plain - liftFrom) / liftSpan
      if (share <= 0 || share >= 1) return plain
      const lifted = Math.pow(share, 0.75)
      const near = clamp((lifted - 0.5) / 0.46, 0, 1)
      return Math.trunc(liftFrom + liftSpan * Math.min(1, lifted + 0.04 * near * near * (3 - 2 * near)) + 0.5)
    })
  }

  /** The palette index of every pixel, in light (`ditherRowOf`). */
  ditherIndices(pixels: Uint8ClampedArray | Uint8Array, width: number, height: number, jitterAmp: number): Uint8Array {
    const { numbers, palette } = this
    const amp = jitterAmp * JITTER_TIMES
    const count = palette.length
    // Flat: this is a slider's preview, millions of steps a picture.
    const colors = Int32Array.from(palette.flat())
    const inks = colors.map((level) => this.light[level]!)
    const indices = new Uint8Array(width * height)
    let current = new Int32Array(width * 3)
    let next = new Int32Array(width * 3)
    let lastKey = -1
    let last: Vec = [0, 0, 0]
    const loadRow = (row: Int32Array, y: number): void => {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4
        const r = pixels[at]!
        const g = pixels[at + 1]!
        const b = pixels[at + 2]!
        const key = (r << 16) | (g << 8) | b
        if (key !== lastKey) {
          lastKey = key
          last = this.colorIntoLight(r, g, b)
        }
        row[x * 3] = last[0]
        row[x * 3 + 1] = last[1]
        row[x * 3 + 2] = last[2]
      }
    }
    const push = (row: Int32Array, x: number, er: number, eg: number, eb: number, weight: number): void => {
      const at = x * 3
      if (row[at]! >= SOLID_INK) return // a solid ink takes no error
      row[at] = clamp(row[at]! + (((er * weight) / 16) | 0), LIGHT_LOW, LIGHT_HIGH)
      row[at + 1] = clamp(row[at + 1]! + (((eg * weight) / 16) | 0), LIGHT_LOW, LIGHT_HIGH)
      row[at + 2] = clamp(row[at + 2]! + (((eb * weight) / 16) | 0), LIGHT_LOW, LIGHT_HIGH)
    }
    if (height > 0) loadRow(current, 0)
    for (let y = 0; y < height; y++) {
      const hasNext = y + 1 < height
      if (hasNext) loadRow(next, y + 1)
      const noiseRow = Math.imul(y, 25070368)
      for (let x = 0; x < width; x++) {
        const r = current[x * 3]!
        const g = current[x * 3 + 1]!
        const b = current[x * 3 + 2]!
        if (r >= SOLID_INK) {
          indices[y * width + x] = r - SOLID_INK
          continue
        }
        // Interleaved gradient noise, on the pick alone.
        const noise = Math.imul((noiseRow + Math.imul(x, 288237660)) >>> 8, 13564) >>> 24
        const jitter = amp > 0 ? ((noise * (2 * amp + 1)) >> 8) - amp : 0
        const pickR = clamp(numbers[clamp(r, 0, LIGHT_TOP)]! + jitter, 0, 255)
        const pickG = clamp(numbers[clamp(g, 0, LIGHT_TOP)]! + jitter, 0, 255)
        const pickB = clamp(numbers[clamp(b, 0, LIGHT_TOP)]! + jitter, 0, 255)
        let index = 0
        let best = Infinity
        for (let i = 0; i < count; i++) {
          const distance =
            Math.abs(pickR - colors[i * 3]!) +
            Math.abs(pickG - colors[i * 3 + 1]!) +
            Math.abs(pickB - colors[i * 3 + 2]!)
          if (distance < best) {
            best = distance
            index = i
          }
        }
        indices[y * width + x] = index
        const er = r - inks[index * 3]!
        const eg = g - inks[index * 3 + 1]!
        const eb = b - inks[index * 3 + 2]!
        if (x + 1 < width) push(current, x + 1, er, eg, eb, 7)
        if (hasNext) {
          if (x > 0) push(next, x - 1, er, eg, eb, 3)
          push(next, x, er, eg, eb, 5)
          if (x + 1 < width) push(next, x + 1, er, eg, eb, 1)
        }
      }
      ;[current, next] = [next, current]
    }
    return indices
  }

  /** A photo as Warm's fit leaves it (`applyPhotoLut`): the map, its colors, a little sharpening. */
  fitPhoto(pixels: Uint8ClampedArray | Uint8Array, width: number, height: number, lo: number, hi: number): void {
    const lut = this.fitLut(lo, hi)
    const total = width * height
    const skins = new Uint8Array(total)
    const lumas = new Uint8Array(total)
    let lastKey = -1
    let last: readonly number[] = []
    for (let i = 0; i < total; i++) {
      const at = i * 4
      const [r, g, b] = [lut[pixels[at]!]!, lut[pixels[at + 1]!]!, lut[pixels[at + 2]!]!]
      const key = (r << 16) | (g << 8) | b
      if (key !== lastKey) {
        lastKey = key
        last = this.photoColor(r, g, b)
      }
      pixels[at] = last[0]!
      pixels[at + 1] = last[1]!
      pixels[at + 2] = last[2]!
      skins[i] = last[3]!
      lumas[i] = last[4]!
    }
    // Each pixel's surroundings, weighted 1 2 3 4 5 4 3 2 1 both ways.
    const blurred = new Uint8Array(total)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0
        for (let i = -4; i <= 4; i++) sum += lumas[y * width + clamp(x + i, 0, width - 1)]! * (5 - Math.abs(i))
        blurred[y * width + x] = (sum * 41943 + (1 << 19)) >> 20
      }
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x
        let sum = 0
        for (let k = -4; k <= 4; k++) sum += blurred[clamp(y + k, 0, height - 1) * width + x]! * (5 - Math.abs(k))
        const shade = clamp(200 - lumas[i]!, 0, 64)
        const off = clamp(25 * lumas[i]! - sum, -1200, 1200) * (255 - skins[i]! + ((skins[i]! * shade) >> 5))
        const add = (off * 41 + (1 << 18)) >> 19
        if (add !== 0) {
          for (let c = 0; c < 3; c++) pixels[i * 4 + c] = clamp(pixels[i * 4 + c]! + add, 0, 255)
        }
      }
    }
  }
}

let kept: { key: string; light: InkLight } | null = null

/** The palette's tables, kept for the next picture; null for one that is no body of colors (black and white, greys). */
export function inkLightFor(palette: RgbTriplet[]): InkLight | null {
  const inks = palette.filter(([r]) => r < 999)
  if (inks.length < 4 || inks.length > 8) return null
  const key = inks.join(';')
  if (kept?.key !== key) {
    kept = { key, light: new InkLight(inks) }
  }
  return kept.light.mixes ? kept.light : null
}
