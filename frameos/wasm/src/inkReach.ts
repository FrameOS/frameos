/**
 * The inks' reach, ported from the section of that name in
 * `frameos/src/frameos/utils/dither.nim`: before a pixel is dithered, a color
 * the palette cannot mix (outside the convex hull of its colors in RGB) is
 * moved to the nearest color it can, and a color it can mix is left exactly
 * as it is. Whether a color is inside is integer arithmetic; where a color
 * outside goes is read from an 18³ grid of exact nearest points (every 15th
 * value of each channel), between the four corners of the tetrahedron the
 * color is in. Every number here stays below 2^53, so the arithmetic is the
 * Nim's to the bit.
 *
 * The SPA's copy is `frontend/src/utils/assetColors/inkReach.ts` (this
 * package is published, so it imports nothing from there): change both. The
 * digests in `panel-dither.test.ts` pin this one to the device.
 */
type RgbTriplet = [number, number, number]

const MAX_COLORS = 16
const GRID_STEP = 15
const GRID_SIZE = 18 // 255 / GRID_STEP + 1

/** A face of the hull: a color with n·c > d is past it. */
export interface InkFace {
  nx: number
  ny: number
  nz: number
  d: number
  a: RgbTriplet
  b: RgbTriplet
  c: RgbTriplet
}

export interface InkReach {
  faces: InkFace[]
  /** The nearest mix at each grid point, three bytes, red major. */
  grid: Uint8Array
}

/** The faces of the palette's convex hull (none for a palette on a line). */
export function inkFaces(palette: readonly (readonly number[])[]): InkFace[] {
  const colors: RgbTriplet[] = []
  for (const color of palette) {
    const r = color[0] ?? -1
    const g = color[1] ?? -1
    const b = color[2] ?? -1
    const inRange = [r, g, b].every((v) => v >= 0 && v <= 255)
    if (inRange && !colors.some((c) => c[0] === r && c[1] === g && c[2] === b)) {
      colors.push([r, g, b])
    }
  }
  const faces: InkFace[] = []
  if (colors.length < 3 || colors.length > MAX_COLORS) {
    return faces
  }
  for (let i = 0; i < colors.length; i++) {
    for (let j = i + 1; j < colors.length; j++) {
      for (let k = j + 1; k < colors.length; k++) {
        const a = colors[i]!
        const b = colors[j]!
        const c = colors[k]!
        const ux = b[0] - a[0]
        const uy = b[1] - a[1]
        const uz = b[2] - a[2]
        const vx = c[0] - a[0]
        const vy = c[1] - a[1]
        const vz = c[2] - a[2]
        const nx = uy * vz - uz * vy
        const ny = uz * vx - ux * vz
        const nz = ux * vy - uy * vx
        if (nx === 0 && ny === 0 && nz === 0) {
          continue
        }
        let above = false
        let below = false
        for (const m of colors) {
          const side = nx * (m[0] - a[0]) + ny * (m[1] - a[1]) + nz * (m[2] - a[2])
          if (side > 0) {
            above = true
          } else if (side < 0) {
            below = true
          }
        }
        if (above && below) {
          continue
        }
        const d = nx * a[0] + ny * a[1] + nz * a[2]
        if (!above) {
          faces.push({ nx, ny, nz, d, a, b, c })
        }
        if (!below) {
          faces.push({ nx: -nx, ny: -ny, nz: -nz, d: -d, a, b, c })
        }
      }
    }
  }
  return faces
}

function isPast(f: InkFace, r: number, g: number, b: number): boolean {
  return f.nx * r + f.ny * g + f.nz * b > f.d
}

/** The point of the triangle nearest to p, as [x, y, z, den]: (x, y, z) / den. */
function closestOnFace(f: InkFace, px: number, py: number, pz: number): [number, number, number, number] {
  const [ax, ay, az] = f.a
  const [bx, by, bz] = f.b
  const [cx, cy, cz] = f.c
  const abx = bx - ax
  const aby = by - ay
  const abz = bz - az
  const acx = cx - ax
  const acy = cy - ay
  const acz = cz - az
  const d1 = abx * (px - ax) + aby * (py - ay) + abz * (pz - az)
  const d2 = acx * (px - ax) + acy * (py - ay) + acz * (pz - az)
  if (d1 <= 0 && d2 <= 0) {
    return [ax, ay, az, 1]
  }
  const d3 = abx * (px - bx) + aby * (py - by) + abz * (pz - bz)
  const d4 = acx * (px - bx) + acy * (py - by) + acz * (pz - bz)
  if (d3 >= 0 && d4 <= d3) {
    return [bx, by, bz, 1]
  }
  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const den = d1 - d3
    return [ax * den + abx * d1, ay * den + aby * d1, az * den + abz * d1, den]
  }
  const d5 = abx * (px - cx) + aby * (py - cy) + abz * (pz - cz)
  const d6 = acx * (px - cx) + acy * (py - cy) + acz * (pz - cz)
  if (d6 >= 0 && d5 <= d6) {
    return [cx, cy, cz, 1]
  }
  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const den = d2 - d6
    return [ax * den + acx * d2, ay * den + acy * d2, az * den + acz * d2, den]
  }
  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const den = d4 - d3 + (d5 - d6)
    const w = d4 - d3
    return [bx * den + (cx - bx) * w, by * den + (cy - by) * w, bz * den + (cz - bz) * w, den]
  }
  const den = va + vb + vc
  return [ax * den + abx * vb + acx * vc, ay * den + aby * vb + acy * vc, az * den + abz * vb + acz * vc, den]
}

/** num / den rounded half up; both are non-negative here. */
function inkRound(num: number, den: number): number {
  return Math.floor((2 * num + den) / (2 * den))
}

/**
 * `[r, g, b]` if the inks can mix it, else the nearest color they can,
 * exactly (rounded). The faces' points are compared before they are rounded.
 */
export function nearestInkMix(faces: InkFace[], r: number, g: number, b: number): RgbTriplet {
  if (!faces.some((f) => isPast(f, r, g, b))) {
    return [r, g, b]
  }
  let result: RgbTriplet = [r, g, b]
  let best = Infinity
  let found = false
  for (const f of faces) {
    if (isPast(f, r, g, b)) {
      const [x, y, z, den] = closestOnFace(f, r, g, b)
      const ex = (x - r * den) / den
      const ey = (y - g * den) / den
      const ez = (z - b * den) / den
      const distance = ex * ex + ey * ey + ez * ez
      if (!found || distance < best) {
        found = true
        best = distance
        result = [inkRound(x, den), inkRound(y, den), inkRound(z, den)]
      }
    }
  }
  return result
}

/** The palette's hull and its grid (both empty for a palette with no hull). */
export function inkReach(palette: readonly (readonly number[])[]): InkReach {
  const faces = inkFaces(palette)
  if (faces.length === 0) {
    return { faces, grid: new Uint8Array(0) }
  }
  const grid = new Uint8Array(GRID_SIZE * GRID_SIZE * GRID_SIZE * 3)
  let at = 0
  for (let i = 0; i < GRID_SIZE; i++) {
    for (let j = 0; j < GRID_SIZE; j++) {
      for (let k = 0; k < GRID_SIZE; k++) {
        const [r, g, b] = nearestInkMix(faces, i * GRID_STEP, j * GRID_STEP, k * GRID_STEP)
        grid[at] = r
        grid[at + 1] = g
        grid[at + 2] = b
        at += 3
      }
    }
  }
  return { faces, grid }
}

let keptKey = ''
let kept: InkReach | null = null

/** The palette's reach, kept for the next dither to the same palette. */
export function inkReachFor(palette: readonly (readonly number[])[]): InkReach {
  const key = palette.map((c) => c.join(',')).join(';')
  if (kept === null || key !== keptKey) {
    kept = inkReach(palette)
    keptKey = key
  }
  return kept
}

/**
 * `[r, g, b]` if the inks can mix it, else the nearest mix as the grid has
 * it: the four corners of the grid's tetrahedron around the color.
 */
export function pulledIntoInks(reach: InkReach, r: number, g: number, b: number): RgbTriplet {
  if (!reach.faces.some((f) => isPast(f, r, g, b))) {
    return [r, g, b]
  }
  const i = Math.min(Math.floor(r / GRID_STEP), GRID_SIZE - 2)
  const j = Math.min(Math.floor(g / GRID_STEP), GRID_SIZE - 2)
  const k = Math.min(Math.floor(b / GRID_STEP), GRID_SIZE - 2)
  const fx = r - i * GRID_STEP
  const fy = g - j * GRID_STEP
  const fz = b - k * GRID_STEP
  const corner = (di: number, dj: number, dk: number): number =>
    (((i + di) * GRID_SIZE + j + dj) * GRID_SIZE + k + dk) * 3
  let c1: number, c2: number, w1: number, w2: number, w3: number
  if (fx >= fy) {
    if (fy >= fz) {
      ;[c1, c2, w1, w2, w3] = [corner(1, 0, 0), corner(1, 1, 0), fx, fy, fz]
    } else if (fx >= fz) {
      ;[c1, c2, w1, w2, w3] = [corner(1, 0, 0), corner(1, 0, 1), fx, fz, fy]
    } else {
      ;[c1, c2, w1, w2, w3] = [corner(0, 0, 1), corner(1, 0, 1), fz, fx, fy]
    }
  } else if (fz > fy) {
    ;[c1, c2, w1, w2, w3] = [corner(0, 0, 1), corner(0, 1, 1), fz, fy, fx]
  } else if (fz > fx) {
    ;[c1, c2, w1, w2, w3] = [corner(0, 1, 0), corner(0, 1, 1), fy, fz, fx]
  } else {
    ;[c1, c2, w1, w2, w3] = [corner(0, 1, 0), corner(1, 1, 0), fy, fx, fz]
  }
  const c0 = corner(0, 0, 0)
  const c3 = corner(1, 1, 1)
  const grid = reach.grid
  const mixed: RgbTriplet = [0, 0, 0]
  for (let ch = 0; ch < 3; ch++) {
    const g0 = grid[c0 + ch] ?? 0
    const g1 = grid[c1 + ch] ?? 0
    const g2 = grid[c2 + ch] ?? 0
    const g3 = grid[c3 + ch] ?? 0
    const acc = g0 * GRID_STEP + w1 * (g1 - g0) + w2 * (g2 - g1) + w3 * (g3 - g2)
    mixed[ch] = Math.floor((2 * acc + GRID_STEP) / (2 * GRID_STEP))
  }
  return mixed
}
