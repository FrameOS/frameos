// Geometry of strokes: a stroke is [color, width, x0, y0, x1, y1, ...] in
// the drawing's own units. Boxes are [x0, y0, x1, y1].

export type Stroke = (string | number)[]

// The box a stroke covers, its width included.
export const strokeBox = (stroke: Stroke): number[] => {
  const half = Number(stroke[1]) / 2 + 1
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (let i = 2; i + 1 < stroke.length; i += 2) {
    const x = stroke[i] as number
    const y = stroke[i + 1] as number
    if (x < x0) x0 = x
    if (x > x1) x1 = x
    if (y < y0) y0 = y
    if (y > y1) y1 = y
  }
  return [x0 - half, y0 - half, x1 + half, y1 + half]
}

export const unionBox = (a: number[] | null, b: number[]): number[] =>
  a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b.slice()

export const boxesMeet = (a: number[], b: number[]): boolean =>
  a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]

// How far (x, y) is from the segment (ax, ay)-(bx, by).
export const segmentDistance = (x: number, y: number, ax: number, ay: number, bx: number, by: number): number => {
  const dx = bx - ax
  const dy = by - ay
  const len = dx * dx + dy * dy
  let t = len > 0 ? ((x - ax) * dx + (y - ay) * dy) / len : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  const px = ax + t * dx - x
  const py = ay + t * dy - y
  return Math.sqrt(px * px + py * py)
}

// Whether a stroke passes within `reach` of (x, y), its own width included.
export const strokeNear = (stroke: Stroke, x: number, y: number, reach: number): boolean => {
  const r = reach + Number(stroke[1]) / 2
  if (stroke.length <= 4) {
    const dx = (stroke[2] as number) - x
    const dy = (stroke[3] as number) - y
    return dx * dx + dy * dy <= r * r
  }
  for (let i = 2; i + 3 < stroke.length; i += 2) {
    if (segmentDistance(x, y, stroke[i] as number, stroke[i + 1] as number, stroke[i + 2] as number, stroke[i + 3] as number) <= r) {
      return true
    }
  }
  return false
}

// The round-capped band a segment of width 2r paints, as horizontal strips
// `step` tall: [x, y, w, h] each. Clipped to these, a picture can be put
// back where an eraser went, which no SVG clip path could do here.
export const capsuleStrips = (ax: number, ay: number, bx: number, by: number, r: number, step: number): number[][] => {
  const strips = []
  // Rows on a grid of `step`, so the strips of neighbouring segments line
  // up and can be merged (mergeStrips).
  const top = Math.floor((Math.min(ay, by) - r) / step) * step
  const bottom = Math.ceil(Math.max(ay, by) + r)
  // Where a horizontal line at y enters and leaves the band: the end
  // circles' chords and the sides of the rectangle between them.
  const span = (y: number): number[] | null => {
    let lo = Infinity
    let hi = -Infinity
    for (const [cx, cy] of [[ax, ay], [bx, by]]) {
      const dy = y - cy
      if (dy * dy <= r * r) {
        const half = Math.sqrt(r * r - dy * dy)
        lo = Math.min(lo, cx - half)
        hi = Math.max(hi, cx + half)
      }
    }
    const dx = bx - ax
    const dy = by - ay
    const len = Math.sqrt(dx * dx + dy * dy)
    if (len > 0) {
      const nx = (-dy / len) * r
      const ny = (dx / len) * r
      const corners = [[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]]
      for (let i = 0; i < 4; i++) {
        const [x0, y0] = corners[i]
        const [x1, y1] = corners[(i + 1) % 4]
        if ((y0 <= y && y <= y1) || (y1 <= y && y <= y0)) {
          const x = y1 === y0 ? Math.min(x0, x1) : x0 + ((y - y0) / (y1 - y0)) * (x1 - x0)
          const x2 = y1 === y0 ? Math.max(x0, x1) : x
          lo = Math.min(lo, x, x2)
          hi = Math.max(hi, x, x2)
        }
      }
    }
    return hi >= lo ? [lo, hi] : null
  }
  for (let y = top; y < bottom; y += step) {
    // The strip is as wide as the band anywhere in it: its edges and middle.
    let lo = Infinity
    let hi = -Infinity
    for (const at of [y, y + step / 2, Math.min(y + step, bottom)]) {
      const s = span(at)
      if (s) {
        lo = Math.min(lo, s[0])
        hi = Math.max(hi, s[1])
      }
    }
    if (hi > lo) strips.push([Math.floor(lo), y, Math.ceil(hi) - Math.floor(lo), step])
  }
  return strips
}

// Strips of many segments, those of a row that overlap or touch joined:
// an eraser stroke as a few rects a row rather than a dozen a segment.
export const mergeStrips = (strips: number[][]): number[][] => {
  const rows = {}
  for (const strip of strips) (rows[strip[1]] = rows[strip[1]] || []).push(strip)
  const out = []
  for (const key of Object.keys(rows)) {
    const row = rows[key].sort((a, b) => a[0] - b[0])
    let cur = row[0].slice()
    for (let i = 1; i < row.length; i++) {
      const next = row[i]
      if (next[0] <= cur[0] + cur[2]) cur[2] = Math.max(cur[2], next[0] + next[2] - cur[0])
      else {
        out.push(cur)
        cur = next.slice()
      }
    }
    out.push(cur)
  }
  return out
}

// Points kept in all strokes.
export const pointCount = (strokes: Stroke[]): number => {
  let n = 0
  for (const s of strokes) n += (s.length - 2) / 2
  return n
}

// ------------------------------------------------------------- smooth ink
// A stroke is drawn as one curve through its points: straight from the first
// point to the middle of the first two, then a quadratic curve from middle to
// middle with each point between them as its control, and straight from the
// last middle to the last point. A finger's points come every few pixels, and
// the curve has no corners where they meet.
//
// Segment 0 is the first straight piece; segment k (from 1) the curve around
// point k, which is settled once point k + 1 is known; the tail to the last
// point is drawn when the finger lifts. So a stroke being drawn can be drawn
// a piece at a time, each piece exactly what the whole curve has there.

const num = (v: number): string => String(Math.round(v * 100) / 100)

// Path data for segments `from` up to the last settled one (and the tail when
// `final`), the points mapped by `mx` / `my` (drawing units to pixels).
// `drawn` is how many segments that makes: the `from` of the next piece.
export const inkPiece = (stroke: Stroke, from: number, final: boolean,
  mx: (v: number) => number = (v) => v, my: (v: number) => number = (v) => v): { d: string, drawn: number } => {
  const n = (stroke.length - 2) / 2
  const x = (k: number) => mx(stroke[2 + 2 * k] as number)
  const y = (k: number) => my(stroke[3 + 2 * k] as number)
  const midX = (k: number) => (x(k) + x(k + 1)) / 2
  const midY = (k: number) => (y(k) + y(k + 1)) / 2
  const settled = Math.max(0, n - 1)
  let d = ''
  let drawn = from
  if (from < settled) {
    d = from === 0 ? `M${num(x(0))} ${num(y(0))}` : `M${num(midX(from - 1))} ${num(midY(from - 1))}`
    for (let k = from; k < settled; k++) {
      d += k === 0 ? `L${num(midX(0))} ${num(midY(0))}` : `Q${num(x(k))} ${num(y(k))} ${num(midX(k))} ${num(midY(k))}`
    }
    drawn = settled
  }
  if (final && n >= 2) {
    if (!d) d = `M${num(midX(n - 2))} ${num(midY(n - 2))}`
    d += `L${num(x(n - 1))} ${num(y(n - 1))}`
    drawn = n
  }
  return { d, drawn }
}

// The whole stroke's path data (two points or more).
export const inkPath = (stroke: Stroke, mx?: (v: number) => number, my?: (v: number) => number): string =>
  inkPiece(stroke, 0, true, mx, my).d

// A stroke's points back out of the path inkPath wrote: the first point,
// each curve's control and the last point. Absolute commands only, as written.
export const inkPoints = (d: string): number[] => {
  const tokens = String(d || '').match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || []
  const out: number[] = []
  let last: number[] | null = null
  let cmd = ''
  for (let i = 0; i < tokens.length;) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++]
      continue
    }
    const take = cmd === 'Q' ? 4 : 2
    const args = tokens.slice(i, i + take).map(Number)
    i += take
    if (args.length < take || args.some((v) => !Number.isFinite(v))) break
    if (cmd === 'M' && !out.length) out.push(args[0], args[1])
    else if (cmd === 'Q') out.push(args[0], args[1])
    else if (cmd === 'L') last = args
  }
  if (last && out.length) out.push(last[0], last[1])
  return out
}

// Keeps a point when it is at least `step` from the stroke's last one: a
// finger reports every pixel or two, and nearer points only add weight.
export const addPoint = (stroke: Stroke, x: number, y: number, step: number): boolean => {
  const n = stroke.length
  if (n >= 4) {
    const dx = x - (stroke[n - 2] as number)
    const dy = y - (stroke[n - 1] as number)
    if (dx * dx + dy * dy < step * step) return false
  }
  stroke.push(x, y)
  return true
}

// When to show a stroke while it is drawn: at every move, on every panel.
// The frame draws as fast as its panel goes, and a move that comes while it
// is busy waits for the next picture with the positions it stood for
// (e.points). So an LCD shows the stroke at its frame rate, and e-paper one
// partial update after another, each with everything drawn while the one
// before was on the glass: the stroke follows the finger as closely as the
// glass can, with every point kept. (A pace of the app's own, a piece every
// 650 ms, was slower than the glass it waited for: the reTerminal E1003 runs
// one DU after another, about 340 ms each.)
export const inkPacer = () => ({
  // A press: its dot at once.
  down: (_fast: boolean): boolean => true,
  move: (_fast: boolean): boolean => true,
})
