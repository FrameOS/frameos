// What every face draws with: the glass's shape, tracks that follow its
// rounded corners, hands, three kinds of digits drawn as shapes (seven
// segments, a 5x7 dot matrix and strokes: the frame's one built-in face is
// the same on every device, so a face's numbers are paths), the battery and
// Wi-Fi icons, and what the time says (the date, the week, the moon).

// Every coordinate is rounded to a tenth of a pixel.
export function f(n: number): number {
  return Math.round(n * 10) / 10
}

// The canvas, and the glass it shows on.
export type Geo = {
  W: number
  H: number
  cx: number
  cy: number
  // The shorter side, and half of it.
  S: number
  m: number
  // How round the glass's corners are (0 on square glass) and how round the
  // face's own tracks run: the glass's, or a watch case's on square glass.
  r: number
  R: number
  // Anything at a corner keeps this far in from both edges.
  safe: number
  tall: boolean
}

export function geoOf(W: number, H: number, r: number): Geo {
  const S = Math.min(W, H)
  return {
    W, H, cx: W / 2, cy: H / 2, S, m: S / 2, r,
    R: r > 0 ? r : Math.round(S * 0.12),
    safe: Math.ceil(r * 0.35),
    tall: H > W * 1.08,
  }
}

// The face's outline taken `inset` pixels in from every edge: half its
// width and height, and the radius of its corners, never sharper than a
// twentieth of the canvas and never past the glass's own.
export function track(g: Geo, inset: number) {
  const a = g.W / 2 - inset
  const b = g.H / 2 - inset
  return { a, b, rr: Math.min(Math.max(g.R - inset, g.S * 0.05), a, b) }
}

// Where the ray from the center at `deg` (0 is 12 o'clock, clockwise) meets
// that outline.
export function at(g: Geo, deg: number, inset: number): [number, number] {
  const { a, b, rr } = track(g, inset)
  const t = (deg - 90) * Math.PI / 180
  const dx = Math.cos(t)
  const dy = Math.sin(t)
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  let k = Math.min(ax > 1e-9 ? a / ax : 1e9, ay > 1e-9 ? b / ay : 1e9)
  if (k * ax > a - rr && k * ay > b - rr) {
    // In a corner: out to its arc.
    const ux = a - rr
    const uy = b - rr
    const dot = ax * ux + ay * uy
    k = dot + Math.sqrt(Math.max(0, dot * dot - ux * ux - uy * uy + rr * rr))
  }
  return [g.cx + dx * k, g.cy + dy * k]
}

// The largest box of the proportions `w` by `h` centered on the face that
// fits inside the outline `inset` in: its half width and half height. A
// face's screen keeps its corners on the glass this way, round glass too.
export function fitted(g: Geo, inset: number, w: number, h: number): [number, number] {
  const deg = 90 - Math.atan2(h, w) * 180 / Math.PI
  const [x] = at(g, deg, inset)
  const k = Math.min(1, (x - g.cx) / (w / 2))
  return [w / 2 * k, h / 2 * k]
}

// The middle of a corner of the outline `inset` in: 0 top left, 1 top
// right, 2 bottom right, 3 bottom left. Where a face puts a screw or a
// pusher's word, on any glass.
export function corner(g: Geo, inset: number, which: number): [number, number] {
  const { a, b, rr } = track(g, inset)
  const sx = which === 1 || which === 2 ? 1 : -1
  const sy = which >= 2 ? 1 : -1
  const k = rr * (1 - Math.SQRT1_2)
  return [g.cx + sx * (a - k), g.cy + sy * (b - k)]
}

// The outline as a path, from 12 o'clock clockwise, and how long it is.
export function outline(g: Geo, inset: number): string {
  const { a, b, rr } = track(g, inset)
  const L = f(g.cx - a), T = f(g.cy - b), Rx = f(g.cx + a), B = f(g.cy + b), q = f(rr)
  return `M${f(g.cx)} ${T}H${f(Rx - q)}A${q} ${q} 0 0 1 ${Rx} ${f(T + q)}V${f(B - q)}A${q} ${q} 0 0 1 ${f(Rx - q)} ${B}` +
    `H${f(L + q)}A${q} ${q} 0 0 1 ${L} ${f(B - q)}V${f(T + q)}A${q} ${q} 0 0 1 ${f(L + q)} ${T}Z`
}

export function outlineLength(g: Geo, inset: number): number {
  const { a, b, rr } = track(g, inset)
  return 4 * (a - rr) + 4 * (b - rr) + 2 * Math.PI * rr
}

// The first `share` of the outline from 12 o'clock, clockwise, as a path
// that stops there. (Not a dash over the whole outline: drawn that way a
// dash did not stop at the corners' arcs.)
export function outlinePart(g: Geo, inset: number, share: number): string {
  const { a, b, rr } = track(g, inset)
  const L = g.cx - a, T = g.cy - b, R = g.cx + a, B = g.cy + b
  // The pieces in order: a straight line to a point, or a quarter of a
  // circle round a corner's center from an angle (degrees, 0 = east).
  const pieces: ({ to: [number, number] } | { c: [number, number]; from: number })[] = [
    { to: [R - rr, T] }, { c: [R - rr, T + rr], from: -90 }, { to: [R, B - rr] }, { c: [R - rr, B - rr], from: 0 },
    { to: [L + rr, B] }, { c: [L + rr, B - rr], from: 90 }, { to: [L, T + rr] }, { c: [L + rr, T + rr], from: 180 },
    { to: [g.cx, T] },
  ]
  let left = Math.max(0, Math.min(1, share)) * outlineLength(g, inset)
  let x = g.cx
  let y = T
  let d = `M${f(x)} ${f(y)}`
  for (const piece of pieces) {
    if (left <= 0) break
    if ('to' in piece) {
      const [tx, ty] = piece.to
      const len = Math.hypot(tx - x, ty - y)
      const k = len > 0 ? Math.min(1, left / len) : 1
      x += (tx - x) * k
      y += (ty - y) * k
      d += `L${f(x)} ${f(y)}`
      left -= len
    } else {
      const len = Math.PI * rr / 2
      const sweep = 90 * Math.min(1, left / len)
      const t = (piece.from + sweep) * Math.PI / 180
      x = piece.c[0] + Math.cos(t) * rr
      y = piece.c[1] + Math.sin(t) * rr
      d += `A${f(rr)} ${f(rr)} 0 0 1 ${f(x)} ${f(y)}`
      left -= len
    }
  }
  return d
}

// Part of the outline, as a stroke: `share` of the way round from 12 o'clock.
export function Progress(props: { g: Geo; inset: number; share: number; color: string; width: number; under?: string }) {
  const { g, inset, width } = props
  const share = Math.max(0, Math.min(1, props.share))
  return (
    <g>
      {props.under && <path d={outline(g, inset)} fill="none" stroke={props.under} strokeWidth={f(width)} strokeLinejoin="round" />}
      {share > 0.001 && <path d={outlinePart(g, inset, share)} fill="none" stroke={props.color} strokeWidth={f(width)} strokeLinecap="round" strokeLinejoin="round" />}
    </g>
  )
}

// Ticks along an outline: one a minute, every `every`th one of the other kind.
export function ticks(g: Geo, inset: number, length: number, count: number, keep: (i: number) => boolean): string {
  let d = ''
  for (let i = 0; i < count; i++) {
    if (!keep(i)) continue
    const deg = i * 360 / count
    const [x1, y1] = at(g, deg, inset)
    const [x2, y2] = at(g, deg, inset + length)
    d += `M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`
  }
  return d
}

// A dot on the outline at every one of `count` places `keep` keeps.
export function dots(g: Geo, inset: number, radius: number, count: number, keep: (i: number) => boolean): string {
  let d = ''
  for (let i = 0; i < count; i++) {
    if (!keep(i)) continue
    const [x, y] = at(g, i * 360 / count, inset)
    d += circle(x, y, radius)
  }
  return d
}

export function circle(x: number, y: number, r: number): string {
  return `M${f(x - r)} ${f(y)}a${f(r)} ${f(r)} 0 1 0 ${f(2 * r)} 0a${f(r)} ${f(r)} 0 1 0 ${f(-2 * r)} 0Z`
}

export function box(x: number, y: number, w: number, h: number): string {
  return `M${f(x)} ${f(y)}h${f(w)}v${f(h)}h${f(-w)}Z`
}

// A shape drawn pointing up from the center, turned to `deg`: points in
// pixels, x across and y up the hand.
export function turned(g: Geo, deg: number, points: number[][], cx = g.cx, cy = g.cy): string {
  const t = deg * Math.PI / 180
  const c = Math.cos(t)
  const s = Math.sin(t)
  let d = ''
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i]
    d += (i ? 'L' : 'M') + f(cx + x * c + y * s) + ' ' + f(cy + x * s - y * c)
  }
  return d + 'Z'
}

// The kinds of hand: a list of points for `turned`.
export function baton(length: number, width: number, tail = 0): number[][] {
  const w = width / 2
  return [[-w, -tail], [-w, length], [w, length], [w, -tail]]
}

export function sword(length: number, width: number, tail = 0): number[][] {
  const w = width / 2
  return [[0, -tail], [-w, length * 0.12], [-w * 0.85, length * 0.82], [0, length], [w * 0.85, length * 0.82], [w, length * 0.12]]
}

export function leaf(length: number, width: number, tail = 0): number[][] {
  const w = width / 2
  return [[0, -tail], [-w * 0.35, 0], [-w, length * 0.45], [0, length], [w, length * 0.45], [w * 0.35, 0]]
}

export function arrow(length: number, width: number, head: number): number[][] {
  const w = width / 2
  return [[-w, 0], [-w, length - head], [-head * 0.6, length - head], [0, length], [head * 0.6, length - head], [w, length - head], [w, 0]]
}

// A point `distance` from the center at `deg`.
export function polar(cx: number, cy: number, distance: number, deg: number): [number, number] {
  const t = (deg - 90) * Math.PI / 180
  return [cx + Math.cos(t) * distance, cy + Math.sin(t) * distance]
}

// ---------------------------------------------------------------- digits

// Seven segments: a to g, a bit each.
const SEGMENTS = [0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f]

// How wide `text` is in seven segments `w` wide: digits and spaces `w`, a
// colon a third of it, each with a gap of `gap` after.
export function segWidth(text: string, w: number, gap: number): number {
  let x = 0
  for (const ch of text) x += (ch === ':' || ch === '.' ? w * 0.34 : w) + gap
  return x - gap
}

// The segments of `text` at (x, y), each digit w by h with strokes t thick,
// leaning `lean` (a share of the height) to the right at the top: the lit
// ones and the unlit ones, as two paths.
export function segments(text: string, x: number, y: number, w: number, h: number, t: number, gap: number, lean = 0) {
  let on = ''
  let off = ''
  const g = t * 0.12
  const skew = (px: number, py: number) => f(px + (y + h - py) * lean) + ' ' + f(py)
  const across = (x0: number, x1: number, yy: number) =>
    `M${skew(x0 + g, yy)}L${skew(x0 + g + t / 2, yy - t / 2)}L${skew(x1 - g - t / 2, yy - t / 2)}L${skew(x1 - g, yy)}` +
    `L${skew(x1 - g - t / 2, yy + t / 2)}L${skew(x0 + g + t / 2, yy + t / 2)}Z`
  const down = (xx: number, y0: number, y1: number) =>
    `M${skew(xx, y0 + g)}L${skew(xx + t / 2, y0 + g + t / 2)}L${skew(xx + t / 2, y1 - g - t / 2)}L${skew(xx, y1 - g)}` +
    `L${skew(xx - t / 2, y1 - g - t / 2)}L${skew(xx - t / 2, y0 + g + t / 2)}Z`
  let cx = x
  for (const ch of text) {
    if (ch === ':' || ch === '.') {
      const c = cx + w * 0.17
      const dot = (cy: number) => {
        const p = `M${skew(c - t / 2, cy - t / 2)}L${skew(c + t / 2, cy - t / 2)}L${skew(c + t / 2, cy + t / 2)}L${skew(c - t / 2, cy + t / 2)}Z`
        return p
      }
      on += ch === ':' ? dot(y + h * 0.3) + dot(y + h * 0.7) : dot(y + h - t / 2)
      cx += w * 0.34 + gap
      continue
    }
    const n = ch === '-' ? 0x40 : ch >= '0' && ch <= '9' ? SEGMENTS[ch.charCodeAt(0) - 48] : 0
    const L = cx + t / 2
    const R = cx + w - t / 2
    const T = y + t / 2
    const M = y + h / 2
    const B = y + h - t / 2
    const parts = [across(L, R, T), down(R, T, M), down(R, M, B), across(L, R, B), down(L, M, B), down(L, T, M), across(L, R, M)]
    for (let i = 0; i < 7; i++) {
      if (n & (1 << i)) on += parts[i]
      else off += parts[i]
    }
    cx += w + gap
  }
  return { on, off }
}

// A 5x7 dot matrix: each character's seven rows, five bits each, a letter of
// base 32 a row.
const CHARS = "0123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ-%./>_+!?#*<="
const ROWS = "ehjlphe4c4444eeh1248vv2421he26aiv22vgu11he68guhhev124888ehhehheehhf12c0cc0cc0ehhhvhhuhhuhhuehggghesihhhisvgguggvvggugggehgnhhfhhhvhhhe44444e72222ichikokihggggggvhrllhhhhhpljhhehhhhheuhhugggehhhliduhhukihfgge11uv444444hhhhhhehhhhha4hhhlllahha4ahhhhha444v1248gv000v000op248j300000cc01248g08421248000000v044v4404444404eh12404aavavaa04lel40248g84200v0v00"
const B32 = '0123456789abcdefghijklmnopqrstuv'

export function matrixWidth(text: string, pitch: number): number {
  return text.length ? text.length * 6 * pitch - pitch : 0
}

// `text` in the dot matrix at (x, y), a dot every `pitch` pixels and `size`
// across (`round` dots, else squares): the lit dots, and with `unlit` the
// rest of each character's 5x7 cell.
export function matrix(text: string, x: number, y: number, pitch: number, size: number, round = false, unlit = false) {
  let on = ''
  let off = ''
  const o = (pitch - size) / 2
  const dot = (px: number, py: number) => round ? circle(px + pitch / 2, py + pitch / 2, size / 2) : box(px + o, py + o, size, size)
  let cx = x
  for (const raw of text.toUpperCase()) {
    const at = CHARS.indexOf(raw)
    for (let row = 0; row < 7; row++) {
      const bits = at < 0 ? 0 : B32.indexOf(ROWS[at * 7 + row])
      for (let col = 0; col < 5; col++) {
        const lit = (bits >> (4 - col)) & 1
        if (lit) on += dot(cx + col * pitch, y + row * pitch)
        else if (unlit) off += dot(cx + col * pitch, y + row * pitch)
      }
    }
    cx += 6 * pitch
  }
  return { on, off }
}

// Digits as strokes, `h` tall and 0.6 h wide, for a pen of any width: each in
// a box 0.6 wide and 1 tall.
const STROKES: Record<string, string> = {
  '0': 'M.3 0A.3 .3 0 0 1 .6 .3V.7A.3 .3 0 0 1 0 .7V.3A.3 .3 0 0 1 .3 0Z',
  '1': 'M.12 .2L.36 0V1',
  '2': 'M.02 .3A.29 .29 0 0 1 .6 .3C.6 .55 0 .7 0 1H.6',
  '3': 'M.04 .16A.27 .24 0 1 1 .28 .47A.29 .26 0 1 1 .02 .86',
  '4': 'M.46 1V0L0 .68H.6',
  '5': 'M.56 0H.08L.04 .43A.29 .28 0 1 1 .02 .9',
  '6': 'M.52 .03C.2 .1 .02 .38 .02 .68A.28 .3 0 1 0 .58 .68A.28 .3 0 1 0 .02 .68',
  '7': 'M0 0H.6L.2 1',
  '8': 'M.06 .25A.24 .24 0 1 1 .54 .25A.24 .24 0 1 1 .06 .25ZM.01 .72A.29 .27 0 1 0 .59 .72A.29 .27 0 1 0 .01 .72Z',
  '9': 'M.58 .32A.28 .3 0 1 0 .02 .32A.28 .3 0 1 0 .58 .32C.58 .62 .4 .9 .08 .97',
  ':': 'M.12 .3L.12 .3001M.12 .7L.12 .7001',
  '-': 'M.08 .55H.52',
}

export function strokeWidth(text: string, h: number): number {
  let x = 0
  for (const ch of text) x += (ch === ':' ? 0.24 : 0.6) * h + 0.2 * h
  return Math.max(0, x - 0.2 * h)
}

// `text` in stroke digits at (x, y), `h` tall: one path to stroke.
export function stroked(text: string, x: number, y: number, h: number): string {
  let d = ''
  let cx = x
  for (const ch of text) {
    const shape = STROKES[ch]
    if (shape) d += scalePath(shape, cx, y, h)
    cx += (ch === ':' ? 0.24 : 0.6) * h + 0.2 * h
  }
  return d
}

// A path written in a unit box, moved to (x, y) and made `s` times bigger:
// every number but an arc's rotation and its two flags.
function scalePath(d: string, x: number, y: number, s: number): string {
  let out = ''
  let i = 0
  let cmd = ''
  let n = 0
  while (i < d.length) {
    const ch = d[i]
    if (/[A-Za-z]/.test(ch)) {
      cmd = ch
      n = 0
      out += ch
      i++
      continue
    }
    if (ch === ' ' || ch === ',') {
      i++
      continue
    }
    let j = i + 1
    while (j < d.length && /[0-9.]/.test(d[j]) && !(d[j] === '.' && d.slice(i, j).includes('.'))) j++
    const v = parseFloat(d.slice(i, j))
    let w = v
    if (cmd === 'A') {
      const k = n % 7
      w = k === 2 || k === 3 || k === 4 ? v : k === 5 ? x + v * s : k === 6 ? y + v * s : v * s
    } else if (cmd === 'H') w = x + v * s
    else if (cmd === 'V') w = y + v * s
    else w = n % 2 === 0 ? x + v * s : y + v * s
    out += (out.length && /[0-9.]$/.test(out) ? ' ' : '') + f(w)
    n++
    i = j
  }
  return out
}

// ---------------------------------------------------------------- status

// The battery: an outline `h` tall and twice as wide, filled to its level,
// with a bolt while it charges. Red under a fifth.
export function Battery(props: { x: number; y: number; h: number; color: string; level: number; charging?: boolean; low?: string; flat?: boolean }) {
  const { x, y, h, color } = props
  const w = h * 1.9
  const sw = Math.max(1, h * 0.12)
  const level = Math.max(0, Math.min(100, props.level))
  const inner = (w - sw * 4) * level / 100
  const fill = level < 20 && props.low && !props.flat ? props.low : color
  return (
    <g>
      <rect x={f(x + sw / 2)} y={f(y + sw / 2)} width={f(w - sw)} height={f(h - sw)} rx={f(h * 0.22)} fill="none" stroke={color} strokeWidth={f(sw)} />
      <rect x={f(x + w + sw * 0.3)} y={f(y + h * 0.3)} width={f(sw * 1.4)} height={f(h * 0.4)} rx={f(sw * 0.5)} fill={color} />
      {inner > 0.5 && <rect x={f(x + sw * 2)} y={f(y + sw * 2)} width={f(inner)} height={f(h - sw * 4)} rx={f(h * 0.08)} fill={fill} />}
      {props.charging && (
        <path d={`M${f(x + w * 0.56)} ${f(y - h * 0.08)}L${f(x + w * 0.3)} ${f(y + h * 0.56)}H${f(x + w * 0.5)}L${f(x + w * 0.42)} ${f(y + h * 1.08)}` +
          `L${f(x + w * 0.72)} ${f(y + h * 0.42)}H${f(x + w * 0.52)}Z`} fill={color} stroke={props.flat ? undefined : '#000000'} strokeOpacity="0.5" strokeWidth={f(sw * 0.5)} />
      )}
    </g>
  )
}

export function batteryWidth(h: number): number {
  return h * 1.9 + h * 0.12 * 1.7
}

// Wi-Fi: three arcs and a dot, as many lit as the signal is strong; on no
// network the arcs are dim and struck through.
export function Wifi(props: { x: number; y: number; h: number; color: string; dim: string; rssi: number | null }) {
  const { x, y, h, color, dim, rssi } = props
  const bars = rssi === null ? 0 : rssi >= -60 ? 3 : rssi >= -70 ? 2 : rssi >= -80 ? 1 : 0
  const cx = x + h * 0.7
  const cy = y + h * 0.95
  const sw = Math.max(1.2, h * 0.14)
  const arc = (k: number) => {
    const r = h * (0.28 + k * 0.27)
    const [x1, y1] = polar(cx, cy, r, -45)
    const [x2, y2] = polar(cx, cy, r, 45)
    return <path d={`M${f(x1)} ${f(y1)}A${f(r)} ${f(r)} 0 0 1 ${f(x2)} ${f(y2)}`} fill="none" stroke={k < bars ? color : dim} strokeWidth={f(sw)} strokeLinecap="round" />
  }
  return (
    <g>
      {arc(0)}
      {arc(1)}
      {arc(2)}
      <path d={circle(cx, cy - sw * 0.2, sw * 0.75)} fill={rssi === null ? dim : color} />
      {rssi === null && <path d={`M${f(x + h * 0.1)} ${f(y + h * 0.1)}L${f(x + h * 1.3)} ${f(y + h * 0.95)}`} stroke={color} strokeWidth={f(sw)} strokeLinecap="round" />}
    </g>
  )
}

export const wifiWidth = (h: number) => h * 1.4

// A speaker struck through, when the frame is muted.
export function Muted(props: { x: number; y: number; h: number; color: string }) {
  const { x, y, h, color } = props
  const sw = Math.max(1.2, h * 0.12)
  return (
    <g>
      <path d={`M${f(x)} ${f(y + h * 0.35)}H${f(x + h * 0.25)}L${f(x + h * 0.55)} ${f(y + h * 0.08)}V${f(y + h * 0.92)}L${f(x + h * 0.25)} ${f(y + h * 0.65)}H${f(x)}Z`} fill={color} />
      <path d={`M${f(x + h * 0.72)} ${f(y + h * 0.32)}L${f(x + h * 1.08)} ${f(y + h * 0.68)}M${f(x + h * 1.08)} ${f(y + h * 0.32)}L${f(x + h * 0.72)} ${f(y + h * 0.68)}`}
        stroke={color} strokeWidth={f(sw)} strokeLinecap="round" />
    </g>
  )
}

// The frame's state in a row: Wi-Fi, muted, the battery and its percent,
// each only where the frame can tell. `align` says which end (x, y) is.
export function Status(props: { t: Info; x: number; y: number; h: number; color: string; dim: string; low?: string; flat?: boolean; align?: 'left' | 'center' | 'right'; percent?: boolean; font?: number }) {
  const { t, h } = props
  const gap = h * 0.55
  const parts: { w: number; draw: (x: number) => any }[] = []
  if (t.rssi !== undefined) parts.push({ w: wifiWidth(h), draw: (x) => <Wifi x={x} y={props.y} h={h} color={props.color} dim={props.dim} rssi={t.rssi as number | null} /> })
  if (t.muted) parts.push({ w: h * 1.1, draw: (x) => <Muted x={x} y={props.y} h={h} color={props.color} /> })
  if (t.battery !== undefined) {
    parts.push({ w: batteryWidth(h), draw: (x) => <Battery x={x} y={props.y} h={h} color={props.color} level={t.battery as number} charging={t.charging} low={props.low} flat={props.flat} /> })
    if (props.percent !== false) {
      const size = props.font || h * 1.05
      const text = `${Math.round(t.battery as number)}%`
      const w = text.length * size * 0.56
      parts.push({ w, draw: (x) => <text x={f(x)} y={f(props.y + h / 2)} fontSize={f(size)} fill={props.color} dominantBaseline="middle">{text}</text> })
    }
  }
  if (!parts.length) return null
  const total = parts.reduce((s, p) => s + p.w, 0) + gap * (parts.length - 1)
  let x = props.align === 'right' ? props.x - total : props.align === 'center' ? props.x - total / 2 : props.x
  const out: any[] = []
  for (const p of parts) {
    out.push(p.draw(x))
    x += p.w + gap
  }
  return <g>{out}</g>
}

// ---------------------------------------------------------------- the time

export type Info = {
  now: Date
  // The time on the frame's clock.
  h: number
  min: number
  s: number
  ms: number
  // In UTC, for a second time zone.
  utcH: number
  utcMin: number
  h24: boolean
  // Whether the face shows seconds: on a panel that is fast, and not dimmed.
  seconds: boolean
  // The glass dimmed because nobody touched it (app.frame.dimmed): the face
  // is drawn in its night colors (nightOf), with nothing faint (quiet).
  dimmed: boolean
  day: number
  dow: number
  month: number
  year: number
  week: number
  yday: number
  yearShare: number
  dayShare: number
  // The moon: 0 new, 0.5 full.
  moon: number
  battery?: number
  charging?: boolean
  rssi?: number | null
  muted?: boolean
  tilt?: { x: number; y: number; z: number } | null
}

export const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY']
export const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER']

export function title(word: string): string {
  return word.charAt(0) + word.slice(1).toLowerCase()
}

export function two(n: number): string {
  return n < 10 ? '0' + n : String(n)
}

// The hour as the face shows it: 0 to 23, or 1 to 12.
export function hourOf(t: Info): number {
  return t.h24 ? t.h : t.h % 12 || 12
}

export function clockText(t: Info, seconds = false): string {
  const h = hourOf(t)
  return (t.h24 ? two(h) : String(h)) + ':' + two(t.min) + (seconds ? ':' + two(t.s) : '')
}

// The ISO week: Monday its first day, week 1 the one with the year's first Thursday.
export function isoWeek(d: Date): number {
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const dow = (day.getDay() + 6) % 7
  day.setDate(day.getDate() - dow + 3)
  const first = new Date(day.getFullYear(), 0, 4)
  return 1 + Math.round(((day.getTime() - first.getTime()) / 86400000 - 3 + ((first.getDay() + 6) % 7)) / 7)
}

// How far through its cycle the moon is: days since a new moon (6 January
// 2000, 18:14 UTC) over the synodic month.
export function moonPhase(ms: number): number {
  const days = (ms - Date.UTC(2000, 0, 6, 18, 14)) / 86400000
  const p = (days / 29.530588853) % 1
  return p < 0 ? p + 1 : p
}

// The moon at (x, y), `r` across: its dark disc and its lit part.
export function Moon(props: { x: number; y: number; r: number; phase: number; lit: string; dark: string }) {
  const { x, y, r, phase } = props
  const rx = Math.abs(Math.cos(phase * 2 * Math.PI)) * r
  const waxing = phase < 0.5
  const crescent = phase < 0.25 || phase > 0.75
  const top = `${f(x)} ${f(y - r)}`
  const bottom = `${f(x)} ${f(y + r)}`
  const d = `M${top}A${f(r)} ${f(r)} 0 0 ${waxing ? 1 : 0} ${bottom}A${f(rx)} ${f(r)} 0 0 ${waxing === crescent ? 0 : 1} ${top}Z`
  return (
    <g>
      <path d={circle(x, y, r)} fill={props.dark} />
      <path d={d} fill={props.lit} />
    </g>
  )
}

// The time in words, five minutes at a time: "TWENTY PAST TEN".
const NUMBERS = ['TWELVE', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE', 'TEN', 'ELEVEN']
export function inWords(h: number, min: number): string[] {
  const five = Math.round(min / 5) % 12
  const hour = (h + (Math.round(min / 5) >= 7 ? 1 : 0)) % 12
  const name = NUMBERS[hour]
  const past = ['', 'FIVE', 'TEN', 'QUARTER', 'TWENTY', 'TWENTY FIVE', 'HALF']
  if (Math.round(min / 5) === 12 || five === 0) return ['IT IS', name, "O'CLOCK"]
  if (five <= 6) return ['IT IS', past[five], 'PAST', name]
  return ['IT IS', past[12 - five], 'TO', name]
}

// `a` mixed with `b`, `k` of the way to `b`: two #rrggbb colors. (An SVG
// color here has no alpha of its own.)
export function mix(a: string, b: string, k: number): string {
  const pa = parseInt(a.slice(1), 16)
  const pb = parseInt(b.slice(1), 16)
  let out = '#'
  for (const s of [16, 8, 0]) {
    const v = Math.round(((pa >> s) & 255) * (1 - k) + ((pb >> s) & 255) * k)
    out += (v < 16 ? '0' : '') + v.toString(16)
  }
  return out
}

// A background: one color, or top to bottom between two where the panel shows them.
export function Backdrop(props: { g: Geo; p: Pal; id?: string }) {
  const { g, p } = props
  if (!p.bg2 || p.flat) return <rect width={g.W} height={g.H} fill={p.bg} />
  const id = props.id || 'bg'
  return (
    <g>
      <defs>
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={g.H}>
          <stop offset="0" stopColor={p.bg} />
          <stop offset="1" stopColor={p.bg2} />
        </linearGradient>
      </defs>
      <rect width={g.W} height={g.H} fill={`url(#${id})`} />
    </g>
  )
}

// A face's colors. `flat` is the high contrast look: black on white, with
// nothing faint, glowing or graded. `night` is a dimmed watch's (nightOf).
export type Pal = {
  name: string
  bg: string
  bg2?: string
  ink: string
  dim: string
  accent: string
  accent2?: string
  panel?: string
  flat?: boolean
  night?: boolean
}

// Whether a face leaves out what is faint, glowing or graded: ghost
// segments, glows, stars, scan lines. High contrast does (nothing faint on
// e-paper), and so does a dimmed watch, whose glass lights every pixel drawn.
export function quiet(p: Pal): boolean {
  return !!(p.flat || p.night)
}

// How light a color is, 0 to 1 (Rec. 601).
function luma(c: string): number {
  const n = parseInt(c.slice(1), 16)
  return (((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) / 255
}

// The same color as light as it was dark, its hue and saturation kept: each
// channel moved by as much as takes the lightest and darkest of them from
// summing to s to summing to 2 - s.
function flipped(c: string): string {
  const n = parseInt(c.slice(1), 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  const d = 255 - Math.max(...ch) - Math.min(...ch)
  return '#' + ch.map((v) => Math.max(0, Math.min(255, v + d)).toString(16).padStart(2, '0')).join('')
}

// A face's colors on a dimmed watch: black wherever it was paper, a panel or
// a gradient (an AMOLED's black is its pixels off). Where the paper or a panel
// was light, the dark inks drawn on it are made as light as they were dark,
// to read on the black; a dark face's inks stay as they are, its faint ones
// faint. `inkPanel`: the face's panel is an ink (Face), kept.
export function nightOf(p: Pal, inkPanel = false): Pal {
  const surface = !inkPanel && !!p.panel
  const light = luma(p.bg) > 0.5 || (surface && luma(p.panel as string) > 0.5)
  const ink = (c: string) => (light && luma(c) < 0.5 ? flipped(c) : c)
  return {
    ...p, bg: '#000000', bg2: undefined, panel: surface ? '#000000' : p.panel,
    ink: ink(p.ink), dim: ink(p.dim), accent: ink(p.accent), accent2: p.accent2 === undefined ? undefined : ink(p.accent2),
    flat: false, night: true,
  }
}

export type Face = {
  id: string
  name: string
  kind: 'analog' | 'digital'
  palettes: Pal[]
  // Its `panel` is a color it draws with (a diver's lume, a ring), not a
  // surface: kept at night (nightOf), where a surface goes black.
  inkPanel?: boolean
  draw: (g: Geo, t: Info, p: Pal) => any
}

export const HIGH: Pal = { name: 'High contrast', bg: '#ffffff', ink: '#000000', dim: '#000000', accent: '#000000', accent2: '#000000', panel: '#ffffff', flat: true }

// Text in the frame's face, centered on (x, y).
export function Label(props: { x: number; y: number; size: number; color: string; text: string; anchor?: 'start' | 'middle' | 'end'; opacity?: number }) {
  return (
    <text x={f(props.x)} y={f(props.y)} fontSize={f(props.size)} fill={props.color} textAnchor={props.anchor || 'middle'}
      dominantBaseline="middle" opacity={props.opacity}>{props.text}</text>
  )
}
