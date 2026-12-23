// What the remote looks like: the three looks (a screen, color e-paper, a
// panel without color), the strip of LEDs, the brightness dial of beads, the
// palette bars and the icons. app.tsx decides what to show; this file only
// draws.

// ---------------------------------------------------------------- sizes

// Lengths for about 480 px of the shorter side, smaller on a smaller canvas
// (a big panel is made larger by the frame's render scale, not here). Text
// never goes below 11 px.
// The frame's scale has divided W and H: shrunk by those, a scene takes back the
// scale its owner set. So they shrink by the panel's own size, and grow with
// the scale for as long as `need` (w by h px at full size) has room.
// Never smaller on the glass than at scale 1.
export function sizer(W: number, H: number, scale = 1, need = [240, 240]) {
  const short = Math.min(W, H)
  const least = Math.max(0.6 / scale, Math.min(1, short / 480))
  const k = Math.max(least, Math.min(1, (short * scale) / 480, W / need[0], H / need[1]))
  return { W, H, k, s: (px: number) => Math.round(px * k), f: (px: number) => Math.max(Math.ceil(11 / scale), Math.round(px * k)) }
}
export type Sizes = ReturnType<typeof sizer>

// ---------------------------------------------------------------- colors

export type RGB = [number, number, number]
export const rgbOf = (hex: string): RGB => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) || 0) as RGB
const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
export const hexOf = (c: number[]) => hex2(c[0]) + hex2(c[1]) + hex2(c[2])
export const lit = (hex: string) => Math.max(...rgbOf(hex)) > 12

// A color at full strength: what a bead shows of an LED whatever the
// brightness (the dial says that).
export function full(hex: string) {
  const c = rgbOf(hex)
  const top = Math.max(...c)
  if (top < 8) return '000000'
  return hexOf(c.map((v) => (v * 255) / top))
}

// Color e-paper has six inks: an LED becomes the nearest one by its hue,
// white where it has little color.
function inkOf(hex: string) {
  const [r, g, b] = rgbOf(hex)
  const top = Math.max(r, g, b)
  const low = Math.min(r, g, b)
  if (top < 24) return '#000000'
  if (top - low < top * 0.28) return '#ffffff'
  let hue = 0
  if (top === r) hue = ((g - b) / (top - low)) * 60
  else if (top === g) hue = (2 + (b - r) / (top - low)) * 60
  else hue = (4 + (r - g) / (top - low)) * 60
  if (hue < 0) hue += 360
  if (hue < 22 || hue >= 290) return '#ff0000'
  if (hue < 70) return '#ffff00'
  if (hue < 170) return '#008000'
  return '#0000ff'
}

// ---------------------------------------------------------------- looks

// A screen: the deep night of a room with its lights on, amber as WLED's own
// default color. Color e-paper: black, white and the inks. A panel without
// color (or Contrast set to high): black on white.
export type Theme = {
  look: 'color' | 'ink' | 'high'
  page: string
  muted: string
  card: string
  cardLit: string
  button: string
  primary: string
  pill: string
  banner: string
  good: string
  ring: string
  qr: string
  tube: string
  dim: string
  edge: string
  accent: string
  // How an LED's color is drawn in this look.
  led: (hex: string) => string
}

const COLOR: Theme = {
  look: 'color',
  page: 'bg-gradient-to-b from-[#090a13] to-[#151829] text-slate-50',
  muted: 'text-slate-400',
  card: 'bg-[#171b2d] text-slate-50 active:bg-[#232843]',
  cardLit: 'bg-[#2a2414] text-[#fff4dc] border-2 border-[#ffb020]',
  button: 'bg-[#232841] text-slate-50 active:bg-[#30375a]',
  primary: 'bg-[#ffb020] text-[#1b1203] active:bg-[#ffc861]',
  pill: 'bg-[#1d2237] text-slate-200',
  banner: 'bg-[#3d1a27] text-rose-100',
  good: 'bg-[#11322a] text-emerald-100',
  ring: 'border-[3px] border-sky-300',
  qr: 'bg-white',
  tube: '#0c0e18',
  dim: '#2a3049',
  edge: '#3b4263',
  accent: '#ffb020',
  led: (hex) => `#${hex}`,
}
const INK: Theme = {
  look: 'ink',
  page: 'bg-black text-white',
  muted: 'text-white',
  card: 'bg-black text-white border-2 border-white',
  cardLit: 'bg-white text-black border-2 border-white',
  button: 'bg-black text-white border-2 border-white',
  primary: 'bg-[#ffff00] text-black',
  pill: 'bg-black text-white border-2 border-white',
  banner: 'bg-[#ff0000] text-white',
  good: 'bg-[#008000] text-white',
  ring: 'border-4 border-[#ffff00]',
  qr: 'bg-white',
  tube: '#000000',
  dim: '#000000',
  edge: '#ffffff',
  accent: '#ffff00',
  led: (hex) => inkOf(hex),
}
const HIGH: Theme = {
  look: 'high',
  page: 'bg-white text-black',
  muted: 'text-black',
  card: 'bg-white text-black border-2 border-black',
  cardLit: 'bg-black text-white border-2 border-black',
  button: 'bg-white text-black border-2 border-black',
  primary: 'bg-black text-white',
  pill: 'bg-white text-black border-2 border-black',
  banner: 'bg-black text-white',
  good: 'bg-black text-white',
  ring: 'border-4 border-black',
  qr: 'bg-white border-2 border-black',
  tube: '#ffffff',
  dim: '#ffffff',
  edge: '#000000',
  accent: '#000000',
  led: () => '#000000',
}

export function themeOf(app): Theme {
  const mode = String(app.state.contrast || 'auto')
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return HIGH
  return app.frame.paper === true ? INK : COLOR
}

// ---------------------------------------------------------------- icons

// Line icons in a 24x24 box, drawn in the text color.
const PATHS: Record<string, string> = {
  power: 'M12 3v8M6.6 6.6a7.6 7.6 0 1 0 10.8 0',
  back: 'M15 18l-6-6 6-6',
  next: 'M9 6l6 6-6 6',
  effects: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z',
  palette: 'M12 3a9 9 0 1 0 0 18c1.4 0 2-1 1.6-2.1-.5-1.3.4-2.4 1.7-2.4H18a3 3 0 0 0 3-3C21 7 17 3 12 3zM7.5 12.5h.01M9.5 8h.01M14.5 8h.01M17 11.5h.01',
  presets: 'M12 3.5l2.6 5.3 5.9.9-4.2 4.1 1 5.8L12 16.9l-5.3 2.7 1-5.8-4.2-4.1 5.9-.9z',
  playlist: 'M4 6h11M4 11h11M4 16h7M16 14v6l5-3z',
  lights: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z',
  speed: 'M4.5 17a8 8 0 1 1 15 0M12 14l4.5-4.5',
  intensity: 'M13 3L5 14h6l-1 7 8-11h-6z',
  colors: 'M8 8m-5 0a5 5 0 1 0 10 0a5 5 0 1 0-10 0M16 8m-5 0a5 5 0 1 0 10 0a5 5 0 1 0-10 0M12 15m-5 0a5 5 0 1 0 10 0a5 5 0 1 0-10 0',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  offline: 'M3 3l18 18M8.6 16.4a5 5 0 0 1 6.8 0M5 12.9a10 10 0 0 1 4.6-2.6M19 12.9a10 10 0 0 0-2.7-1.9M12 20h.01',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4.5V11h-6.5',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  sound: 'M9 18V6l10-2v12M9 18a3 3 0 1 1-6 0a3 3 0 1 1 6 0M19 16a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
}
export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] ${className || ''}`}>
      <path d={PATHS[name] || PATHS.lights} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---------------------------------------------------------------- the strip

// The LEDs as a strip of dots in a dark tube with their glow behind them, as
// many dots as fit (neighbors averaged), or a matrix as a grid. `colors` are
// the LEDs' "rrggbb", made bright enough to see (app.tsx).
export function Strip({ t, colors, w, h, mw, mh }: { t: Theme; colors: string[]; w: number; h: number; mw?: number; mh?: number }) {
  const parts: any[] = []
  const r = Math.round(Math.min(h / 2, 14) * 10) / 10
  parts.push(<rect x={1} y={1} width={w - 2} height={h - 2} rx={r} fill={t.tube} stroke={t.look === 'color' ? '#232741' : t.edge} strokeWidth={2} />)
  if (mw && mh && colors.length >= mw * mh) {
    const cell = Math.min((w - 8) / mw, (h - 8) / mh)
    const x0 = (w - cell * mw) / 2
    const y0 = (h - cell * mh) / 2
    for (let y = 0; y < mh; y++) {
      for (let x = 0; x < mw; x++) {
        const hex = colors[y * mw + x]
        const on = lit(hex)
        parts.push(
          <rect x={Math.round((x0 + x * cell + cell * 0.08) * 10) / 10} y={Math.round((y0 + y * cell + cell * 0.08) * 10) / 10}
            width={Math.round(cell * 0.84 * 10) / 10} height={Math.round(cell * 0.84 * 10) / 10} rx={Math.round(cell * 0.2 * 10) / 10}
            fill={on ? t.led(hex) : t.dim} stroke={on || t.look === 'color' ? 'none' : t.edge} strokeWidth={1} />,
        )
      }
    }
    return <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>{parts}</svg>
  }
  const pitch = Math.max(8, h * 0.42)
  const count = Math.max(1, Math.min(colors.length, Math.floor((w - h * 0.5) / pitch)))
  const dots = bucket(colors, count)
  const step = (w - h * 0.5) / count
  const dot = Math.max(1.6, Math.min(step * 0.4, h * 0.27))
  if (t.look === 'color' && dots.some(lit)) {
    const stops = bucket(dots, Math.min(dots.length, 40))
    parts.push(
      <linearGradient id="glow" gradientUnits="userSpaceOnUse" x1={h * 0.25} y1={0} x2={w - h * 0.25} y2={0}>
        {stops.map((hex, i) => (
          <stop offset={stops.length > 1 ? Math.round((i / (stops.length - 1)) * 1000) / 1000 : 0} stopColor={`#${hex}`} stopOpacity={lit(hex) ? 0.55 : 0} />
        ))}
      </linearGradient>,
      <rect x={4} y={h * 0.18} width={w - 8} height={h * 0.64} rx={h * 0.32} fill="url(#glow)" />,
    )
  }
  for (let i = 0; i < count; i++) {
    const hex = dots[i]
    const cx = Math.round((h * 0.25 + step * (i + 0.5)) * 10) / 10
    const on = lit(hex)
    if (t.look === 'high') {
      // Black dots, larger the brighter the LED; an LED that is off a ring.
      const [r0, g0, b0] = rgbOf(hex)
      const luma = (r0 * 0.3 + g0 * 0.59 + b0 * 0.11) / 255
      parts.push(
        on ? <circle cx={cx} cy={h / 2} r={Math.round(dot * (0.55 + 0.6 * Math.min(1, luma * 1.6)) * 10) / 10} fill="#000000" />
          : <circle cx={cx} cy={h / 2} r={Math.round(dot * 0.5 * 10) / 10} fill="#ffffff" stroke="#000000" strokeWidth={1.2} />,
      )
    } else if (on) {
      parts.push(<circle cx={cx} cy={h / 2} r={Math.round(dot * 10) / 10} fill={t.led(hex)} />)
      if (t.look === 'color') parts.push(<circle cx={cx} cy={h / 2} r={Math.round(dot * 0.42 * 10) / 10} fill="#ffffff" fillOpacity={0.45} />)
    } else {
      parts.push(<circle cx={cx} cy={h / 2} r={Math.round(dot * 0.62 * 10) / 10} fill={t.dim} stroke={t.edge} strokeWidth={1} />)
    }
  }
  return <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>{parts}</svg>
}

// `count` colors from a longer list, each the average of its share.
export function bucket(colors: string[], count: number): string[] {
  if (colors.length <= count) return colors.slice()
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const from = Math.floor((i * colors.length) / count)
    const to = Math.max(from + 1, Math.floor(((i + 1) * colors.length) / count))
    const sum = [0, 0, 0]
    for (let j = from; j < to; j++) {
      const c = rgbOf(colors[j])
      sum[0] += c[0]
      sum[1] += c[1]
      sum[2] += c[2]
    }
    out.push(hexOf(sum.map((v) => v / (to - from))))
  }
  return out
}

// ---------------------------------------------------------------- the dial

// Angles in degrees from the top, clockwise: the dial is a 270° arc open at
// the bottom.
const START = -135
const SPAN = 270
const at = (c: number, r: number, angle: number) => {
  const a = (angle * Math.PI) / 180
  return [Math.round((c + r * Math.sin(a)) * 10) / 10, Math.round((c - r * Math.cos(a)) * 10) / 10]
}
function arcPath(c: number, r: number, from: number, to: number) {
  const [x1, y1] = at(c, r, from)
  const [x2, y2] = at(c, r, to)
  return `M${x1} ${y1}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x2} ${y2}`
}

// Where on a dial a tap landed, as a brightness from 0 to 1, or null for its
// middle (the power button) and its open bottom: `inner` and `outer` are
// the ring's edges, as parts of the dial's size.
export function levelAt(x: number, y: number, D: number, inner = 0.3, outer = 0.54) {
  const c = D / 2
  const dx = x - c
  const dy = y - c
  const distance = Math.sqrt(dx * dx + dy * dy)
  if (distance < D * inner || distance > D * outer) return null
  const angle = (Math.atan2(dx, -dy) * 180) / Math.PI
  if (angle < START - 10 || angle > START + SPAN + 10) return null
  return Math.max(0, Math.min(1, (angle - START) / SPAN))
}

// The brightness as beads round a 270° arc, lit up to the level in the
// colors the LEDs show (`colors`, from the strip's start to its end), the
// last lit one larger. Off: every bead dark.
export function BeadDial({ t, D, level, on, colors }: { t: Theme; D: number; level: number; on: boolean; colors: string[] }) {
  const c = D / 2
  const n = D >= 320 ? 32 : D >= 220 ? 26 : 20
  const R = c - D * 0.07
  const r = Math.max(2.5, D * 0.03)
  const parts: any[] = []
  const strip = colors.length ? colors : ['ffb020']
  const lastLit = on ? Math.round(level * (n - 1)) : -1
  const glowAt = strip[Math.floor(strip.length / 2)] || 'ffb020'
  if (t.look === 'color' && on) {
    parts.push(
      <radialGradient id="dialglow" gradientUnits="userSpaceOnUse" cx={c} cy={c} r={R}>
        <stop offset="0" stopColor={`#${full(glowAt)}`} stopOpacity={0.12 + 0.22 * level} />
        <stop offset="0.7" stopColor={`#${full(glowAt)}`} stopOpacity={0.05 * level} />
        <stop offset="1" stopColor={`#${full(glowAt)}`} stopOpacity="0" />
      </radialGradient>,
      <circle cx={c} cy={c} r={R} fill="url(#dialglow)" />,
    )
  }
  parts.push(<path d={arcPath(c, R, START, START + SPAN)} fill="none" stroke={t.look === 'color' ? '#1f2438' : t.edge} strokeWidth={t.look === 'color' ? r * 0.9 : 1.5} strokeLinecap="round" />)
  for (let i = 0; i < n; i++) {
    const [x, y] = at(c, R, START + (SPAN * i) / (n - 1))
    const hex = full(strip[Math.min(strip.length - 1, Math.floor((i / n) * strip.length))]) || 'ffb020'
    const big = i === lastLit
    if (i <= lastLit) {
      const fill = t.look === 'high' ? '#000000' : t.look === 'ink' ? inkOf(hex === '000000' ? 'ffb020' : hex) : `#${hex === '000000' ? 'ffb020' : hex}`
      parts.push(<circle cx={x} cy={y} r={Math.round(r * (big ? 1.55 : 1) * 10) / 10} fill={fill} stroke={big ? (t.look === 'high' ? '#ffffff' : '#000000') : 'none'} strokeWidth={big ? 2 : 0} />)
      if (big && t.look !== 'color') parts.push(<circle cx={x} cy={y} r={Math.round(r * 1.9 * 10) / 10} fill="none" stroke={t.edge} strokeWidth={2} />)
    } else parts.push(<circle cx={x} cy={y} r={Math.round(r * 0.72 * 10) / 10} fill={t.dim} stroke={t.look === 'color' ? 'none' : t.edge} strokeWidth={1.2} />)
  }
  return <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>{parts}</svg>
}

// A round panel's rim: the strip itself as a ring of LEDs (300°, open at
// the bottom), and inside it the brightness as an arc.
export function LedRing({ t, D, colors, level, on }: { t: Theme; D: number; colors: string[]; level: number | null; on: boolean }) {
  const c = D / 2
  const n = Math.max(12, Math.min(colors.length || 48, Math.floor((Math.PI * D * 0.83) / 15)))
  const beads = bucket(colors.length ? colors : ['000000'], n)
  const R = c - 18
  const r = Math.max(2.5, Math.min(7, (Math.PI * 2 * R * (300 / 360)) / n / 2.6))
  const parts: any[] = []
  for (let i = 0; i < beads.length; i++) {
    const [x, y] = at(c, R, -150 + (300 * i) / Math.max(1, beads.length - 1))
    const hex = beads[i]
    if (lit(hex)) parts.push(<circle cx={x} cy={y} r={r} fill={t.led(hex)} />)
    else parts.push(<circle cx={x} cy={y} r={r * 0.62} fill={t.dim} stroke={t.edge} strokeWidth={1} />)
  }
  if (level !== null) {
    const R2 = R - 30
    const w = t.look === 'color' ? 9 : 6
    parts.push(<path d={arcPath(c, R2, START, START + SPAN)} fill="none" stroke={t.look === 'color' ? '#232841' : t.edge} strokeWidth={t.look === 'color' ? w : 1.5} strokeLinecap="round" />)
    if (on && level > 0) {
      const end = START + SPAN * Math.max(0.01, level)
      parts.push(<path d={arcPath(c, R2, START, end)} fill="none" stroke={t.accent} strokeWidth={w} strokeLinecap="round" />)
      const [x, y] = at(c, R2, end)
      parts.push(<circle cx={x} cy={y} r={w * 1.1} fill={t.look === 'high' ? '#ffffff' : '#ffffff'} stroke={t.look === 'color' ? t.accent : '#000000'} strokeWidth={3} />)
    }
  }
  return <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>{parts}</svg>
}

// ---------------------------------------------------------------- palettes

// A palette's stops, decoded: where each is (0 to 1) and its color.
export type Stop = { at: number; hex: string }

// A gradient bar of a palette, its colors as the LEDs would show them.
export function PaletteBar({ t, id, stops, w, h }: { t: Theme; id: string; stops: Stop[]; w: number; h: number }) {
  const r = Math.min(h / 2, 8)
  if (!stops.length)
    return (
      <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>
        <rect x={1} y={1} width={w - 2} height={h - 2} rx={r} fill="none" stroke={t.look === 'color' ? '#3b4263' : t.edge} strokeWidth={1.5} />
      </svg>
    )
  if (t.look === 'ink') {
    // Bands of ink, one a stop: a gradient would dither to noise.
    const parts: any[] = []
    for (let i = 0; i < stops.length; i++) {
      const from = stops[i].at
      const to = i + 1 < stops.length ? stops[i + 1].at : 1
      if (to <= from && i + 1 < stops.length) continue
      parts.push(<rect x={Math.round(from * w * 10) / 10} y={0} width={Math.max(1, Math.round((to - from) * w * 10) / 10 + 0.5)} height={h} fill={inkOf(stops[i].hex)} />)
    }
    parts.push(<rect x={1} y={1} width={w - 2} height={h - 2} rx={2} fill="none" stroke="#ffffff" strokeWidth={2} />)
    return <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>{parts}</svg>
  }
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={`w-[${w}px] h-[${h}px]`}>
      <linearGradient id={`p${id}`} gradientUnits="userSpaceOnUse" x1={0} y1={0} x2={w} y2={0}>
        {stops.map((stop) => (
          <stop offset={Math.round(stop.at * 1000) / 1000} stopColor={`#${stop.hex}`} />
        ))}
      </linearGradient>
      <rect x={0} y={0} width={w} height={h} rx={r} fill={`url(#p${id})`} />
      {t.look === 'high' ? <rect x={1} y={1} width={w - 2} height={h - 2} rx={r} fill="none" stroke="#000000" strokeWidth={2} /> : null}
    </svg>
  )
}

// One color slot as a round swatch (on a panel without color, its hex code
// says it: app.tsx).
export function Swatch({ t, hex, size }: { t: Theme; hex: string; size: number }) {
  const fill = t.look === 'high' ? (lit(hex) ? '#000000' : '#ffffff') : t.look === 'ink' ? inkOf(hex) : `#${hex}`
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px]`}>
      <circle cx={12} cy={12} r={10.5} fill={fill} stroke={t.look === 'color' ? '#ffffff' : t.edge} strokeOpacity={t.look === 'color' ? 0.25 : 1} strokeWidth={1.5} />
    </svg>
  )
}

// A setting from 0 to 255 as a bar (speed, intensity), its label over it.
export function Level({ t, z, icon, label, value, onTap }: { t: Theme; z: Sizes; icon: string; label: string; value: number; onTap?: (f: number) => void }) {
  const f = Math.max(0, Math.min(1, value / 255))
  return (
    <div onClick={onTap ? (e: any) => onTap(Math.max(0, Math.min(1, (e.localX ?? 0) / Math.max(1, e.width || 1)))) : undefined}
      className={`flex flex-col gap-[${z.s(5)}px] flex-1 min-w-0 rounded-[${z.s(14)}px] px-[${z.s(12)}px] py-[${z.s(9)}px] ${t.card}`}>
      <div className={`flex items-center gap-[${z.s(5)}px]`}>
        <Icon name={icon} size={z.f(15)} className={t.muted} />
        <span className={`flex-1 text-[${z.f(13)}px] truncate ${t.muted}`}>{label}</span>
        <span className={`text-[${z.f(13)}px] font-semibold`}>{`${Math.round(f * 100)}%`}</span>
      </div>
      <div className={`h-[${z.s(8)}px] rounded-full ${t.look === 'color' ? 'bg-[#2a3049]' : t.look === 'ink' ? 'border border-white' : 'border border-black'}`}>
        <div className={`h-full w-[${Math.round(f * 1000) / 10}%] rounded-full ${t.look === 'color' ? 'bg-[#ffb020]' : t.look === 'ink' ? 'bg-[#ffff00]' : 'bg-black'}`} />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- the QR code

// A code a phone can scan, on white, with modules a whole number of the
// panel's pixels.
export function Qr({ t, text, most, scale }: { t: Theme; text: string; most: number; scale: number }) {
  const code = frameos.qr(text)
  if (!code) return null
  const modules = code.size + 4
  const n = Math.max(1, Math.floor((most * scale) / modules))
  const side = Math.round((n * modules) / scale)
  return (
    <div className={`p-[3px] rounded-[8px] ${t.qr}`}>
      <svg viewBox={`-2 -2 ${modules} ${modules}`} className={`w-[${side}px] h-[${side}px]`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------- a round panel

// On a round panel only the circle inside the square shows: a block of UI
// goes in the square inside that circle, 12 px in from the rim.
export const insideCircle = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
