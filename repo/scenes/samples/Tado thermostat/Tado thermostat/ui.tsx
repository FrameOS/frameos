// What the thermostat looks like: the dial, the three looks (a screen, color
// e-paper, a panel without color), the room tiles and the sign-in screen.
// app.tsx decides what to show; this file only draws.

// ---------------------------------------------------------------- sizes

// Lengths for about 480 px of the shorter side, smaller on a smaller canvas;
// a big panel is made larger by the frame's render scale, not here.
export function sizesOf(W: number, H: number) {
  const k = Math.max(0.5, Math.min(1, Math.min(W, H) / 480))
  return { W, H, k, s: (px: number) => Math.round(px * k) }
}
export type Sizes = ReturnType<typeof sizesOf>

// ---------------------------------------------------------------- looks

// The color of a temperature (°C) on a screen: cool blues through green at
// 18° to amber and a warm red at the top.
const STOPS: [number, number[]][] = [
  [5, [96, 165, 250]],
  [14, [34, 211, 238]],
  [18, [52, 211, 153]],
  [20, [250, 204, 21]],
  [22, [251, 146, 60]],
  [25, [244, 63, 94]],
  [30, [225, 29, 72]],
]
const hex = (rgb: number[]) => '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
function warmth(c: number) {
  if (c <= STOPS[0][0]) return hex(STOPS[0][1])
  for (let i = 1; i < STOPS.length; i++) {
    const [to, b] = STOPS[i]
    const [from, a] = STOPS[i - 1]
    if (c <= to) {
      const f = (c - from) / (to - from)
      return hex([0, 1, 2].map((j) => a[j] + (b[j] - a[j]) * f))
    }
  }
  return hex(STOPS[STOPS.length - 1][1])
}
// Color e-paper: the same scale in its inks, no shade between them.
const ink = (c: number) => (c < 16 ? '#0000ff' : c < 19.5 ? '#00a000' : c < 22 ? '#ffff00' : '#ff0000')

// `look`: what the panel shows. A screen gets the deep blue with the warm
// scale and a glow; color e-paper the same on black in its inks; a panel
// without color (or Contrast set to high) black on white, no greys.
export type Theme = {
  look: 'color' | 'ink' | 'high'
  page: string
  muted: string
  card: string
  button: string
  primary: string
  chip: string
  banner: string
  qr: string
  track: string
  thin: boolean
  tick: string
  marker: string
  markerEdge: string
  thumb: string
  off: string
  accent: (c: number | null) => string
}

const COLOR: Theme = {
  look: 'color',
  page: 'bg-gradient-to-b from-[#0b1120] to-[#16213a] text-slate-50',
  muted: 'text-slate-400',
  card: 'bg-[#1b2640] text-slate-50',
  button: 'bg-[#25324f] text-slate-50 active:bg-[#34446a]',
  primary: 'bg-slate-50 text-[#0b1120] active:bg-slate-300',
  chip: 'bg-[#1b2640] text-slate-200',
  banner: 'bg-[#3b1d2a] text-rose-100',
  qr: 'bg-white',
  track: '#25324f',
  thin: false,
  tick: '#3a4a6e',
  marker: '#ffffff',
  markerEdge: '#0b1120',
  thumb: '#ffffff',
  off: '#64748b',
  accent: (c) => (c === null ? '#64748b' : warmth(c)),
}
const INK: Theme = {
  look: 'ink',
  page: 'bg-black text-white',
  muted: 'text-white',
  card: 'bg-black text-white border-2 border-white',
  button: 'bg-black text-white border-2 border-white',
  primary: 'bg-white text-black',
  chip: 'bg-black text-white border-2 border-white',
  banner: 'bg-[#ff0000] text-white',
  qr: 'bg-white',
  track: '#ffffff',
  thin: true,
  tick: '#ffffff',
  marker: '#ffffff',
  markerEdge: '#000000',
  thumb: '#ffffff',
  off: '#ffffff',
  accent: (c) => (c === null ? '#ffffff' : ink(c)),
}
const HIGH: Theme = {
  look: 'high',
  page: 'bg-white text-black',
  muted: 'text-black',
  card: 'bg-white text-black border-2 border-black',
  button: 'bg-white text-black border-2 border-black',
  primary: 'bg-black text-white border-2 border-black',
  chip: 'bg-white text-black border-2 border-black',
  banner: 'bg-black text-white',
  qr: 'bg-white border-2 border-black',
  track: '#000000',
  thin: true,
  tick: '#000000',
  marker: '#ffffff',
  markerEdge: '#000000',
  thumb: '#ffffff',
  off: '#000000',
  accent: () => '#000000',
}

export function themeOf(app): Theme {
  const mode = String(app.state.contrast || 'auto')
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return HIGH
  return app.frame.paper === true ? INK : COLOR
}
// Text in a temperature's color, where the look has colors.
export const tint = (t: Theme, c: number | null) => (t.look === 'high' ? '' : `text-[${t.accent(c)}]`)

// ---------------------------------------------------------------- numbers

// Temperatures are kept in °C; a home in °F shows whole degrees.
export type Units = { f: boolean; h12: boolean }
export const shown = (c: number, u: Units) => (u.f ? c * 1.8 + 32 : c)
export function degrees(c: number | null, u: Units) {
  if (c === null) return '–'
  const value = shown(c, u)
  return u.f ? String(Math.round(value)) : (Math.round(value * 10) / 10).toFixed(1)
}
export function clock(ms: number, u: Units) {
  const d = new Date(ms)
  const minutes = String(d.getMinutes()).padStart(2, '0')
  if (!u.h12) return `${String(d.getHours()).padStart(2, '0')}:${minutes}`
  const hours = d.getHours() % 12 || 12
  return `${hours}:${minutes} ${d.getHours() < 12 ? 'am' : 'pm'}`
}

// ---------------------------------------------------------------- icons

// Line icons in a 24x24 box, drawn in the text color.
const PATHS: Record<string, string> = {
  minus: 'M5 12h14',
  plus: 'M12 5v14M5 12h14',
  back: 'M15 18l-6-6 6-6',
  close: 'M18 6L6 18M6 6l12 12',
  flame: 'M12 3c.8 3.2 5 5.4 5 10a5 5 0 0 1-10 0c0-2.1 1-3.6 2.4-4.6.1 1.8.9 2.9 2.1 3.2-.4-3.1-.3-5.7.5-8.6z',
  drop: 'M12 3.5c3 3.8 6 7.1 6 10.5a6 6 0 0 1-12 0c0-3.4 3-6.7 6-10.5z',
  window: 'M5 3h14v18H5zM12 3v18M5 12h14',
  sliders: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7.5V12l3 2',
  away: 'M3 11l9-7 9 7M5.5 9.5V20h13V9.5M10 20v-5h4v5',
  power: 'M12 3v8M7.1 6.4a7.5 7.5 0 1 0 9.8 0',
  offline: 'M3 3l18 18M8.6 16.4a5 5 0 0 1 6.8 0M5 12.9a10 10 0 0 1 4.6-2.6M19 12.9a10 10 0 0 0-2.7-1.9M12 20h.01',
  thermo: 'M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4.5V11h-6.5',
  rooms: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  check: 'M5 12.5l4.5 4.5L19 7.5',
}
export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] ${className || ''}`}>
      <path d={PATHS[name] || PATHS.thermo} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---------------------------------------------------------------- the dial

// Angles in degrees from the top, clockwise: the dial is a 270° arc open at
// the bottom, from -135° (the lowest temperature) to 135° (the highest).
const START = -135
const SPAN = 270
const point = (c: number, r: number, angle: number) => {
  const a = (angle * Math.PI) / 180
  return [Math.round((c + r * Math.sin(a)) * 10) / 10, Math.round((c - r * Math.cos(a)) * 10) / 10]
}
const arc = (c: number, r: number, from: number, to: number) => {
  const [x1, y1] = point(c, r, from)
  const [x2, y2] = point(c, r, to)
  return `M${x1} ${y1}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x2} ${y2}`
}

export type DialProps = {
  t: Theme
  D: number
  lo: number
  hi: number
  set: number | null
  now: number | null
  u: Units
}

// Where on the dial a tap landed, as a temperature, or null for its middle
// and its open bottom. A finger dragged round it (`drag`) is followed
// anywhere but its very middle, and past either end it holds that end.
export function tempAt(x: number, y: number, D: number, lo: number, hi: number, drag = false) {
  const c = D / 2
  const dx = x - c
  const dy = y - c
  const distance = Math.sqrt(dx * dx + dy * dy)
  if (drag ? distance < D * 0.08 : distance < D * 0.3 || distance > D * 0.52) return null
  const angle = (Math.atan2(dx, -dy) * 180) / Math.PI
  if (drag && (angle < START || angle > START + SPAN)) return angle > 0 ? hi : lo
  if (angle < START - 8 || angle > START + SPAN + 8) return null
  const f = Math.max(0, Math.min(1, (angle - START) / SPAN))
  return lo + f * (hi - lo)
}

// The ring: a track, the part up to the setting in the temperatures'
// colors, a tick a degree, a dot where the room is and the knob where it is
// set. Drawn as an SVG under the numbers.
export function DialRing({ t, D, lo, hi, set, now, u }: DialProps) {
  const c = D / 2
  const sw = Math.max(6, D * 0.068)
  const R = c - sw * 0.78
  const angleOf = (temp: number) => START + (SPAN * (Math.max(lo, Math.min(hi, temp)) - lo)) / (hi - lo)
  const parts: any[] = []

  if (t.look === 'color' && set !== null) {
    parts.push(
      <radialGradient id="glow" gradientUnits="userSpaceOnUse" cx={c} cy={c} r={R}>
        <stop offset="0" stopColor={t.accent(set)} stopOpacity="0.26" />
        <stop offset="0.75" stopColor={t.accent(set)} stopOpacity="0.06" />
        <stop offset="1" stopColor={t.accent(set)} stopOpacity="0" />
      </radialGradient>,
      <circle cx={c} cy={c} r={R} fill="url(#glow)" />,
    )
  }

  // A tick for every whole degree, longer every five: in °F every 2°F and 10°F.
  const tickIn = R - sw / 2 - sw * 0.45
  const first = u.f ? Math.ceil(shown(lo, u) / 2) * 2 : Math.ceil(lo)
  const last = u.f ? shown(hi, u) : hi
  for (let v = first; v <= last + 0.001; v += u.f ? 2 : 1) {
    const temp = u.f ? (v - 32) / 1.8 : v
    const major = u.f ? v % 10 === 0 : v % 5 === 0
    const [x1, y1] = point(c, tickIn, angleOf(temp))
    const [x2, y2] = point(c, tickIn - sw * (major ? 0.55 : 0.28), angleOf(temp))
    parts.push(<line x1={x1} y1={y1} x2={x2} y2={y2} stroke={t.tick} strokeWidth={major ? 2 : 1.5} strokeLinecap="round" />)
  }

  parts.push(<path d={arc(c, R, START, START + SPAN)} fill="none" stroke={t.track} strokeWidth={t.thin ? 2 : sw} strokeLinecap="round" />)

  if (set !== null) {
    const end = angleOf(set)
    if (t.look === 'high') {
      if (end > START + 0.5) parts.push(<path d={arc(c, R, START, end)} fill="none" stroke="#000000" strokeWidth={sw} strokeLinecap="round" />)
    } else {
      parts.push(<circle cx={point(c, R, START)[0]} cy={point(c, R, START)[1]} r={sw / 2} fill={t.accent(lo)} />)
      // The arc in pieces of at most 6°, each in the color of its temperature.
      const pieces = Math.max(1, Math.ceil((end - START) / 6))
      const step = (end - START) / pieces
      for (let i = 0; i < pieces; i++) {
        const from = START + i * step
        const to = from + step + (i < pieces - 1 ? 0.6 : 0)
        const temp = lo + ((from + step / 2 - START) / SPAN) * (hi - lo)
        parts.push(<path d={arc(c, R, from, to)} fill="none" stroke={t.accent(temp)} strokeWidth={sw} />)
      }
    }
  }

  if (now !== null && now >= lo - 1 && now <= hi + 1) {
    const [x, y] = point(c, R, angleOf(now))
    parts.push(<circle cx={x} cy={y} r={sw * 0.24} fill={t.marker} stroke={t.markerEdge} strokeWidth={1.5} />)
  }

  if (set !== null) {
    const [x, y] = point(c, R, angleOf(set))
    parts.push(<circle cx={x} cy={y} r={sw * 0.72} fill={t.thumb} stroke={t.accent(set)} strokeWidth={t.look === 'high' ? 3 : sw * 0.2} />)
  }

  // The ends of the scale, inside the arc: not on a small dial, where the
  // words in its middle reach them.
  if (D < 320) {
    return (
      <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>
        {parts}
      </svg>
    )
  }
  const labelR = R - sw * 1.55
  const size = Math.max(10, Math.round(D * 0.036))
  const [lx, ly] = point(c, labelR, START + 4)
  const [hx, hy] = point(c, labelR, START + SPAN - 4)
  const fill = t.look === 'color' ? '#94a3b8' : t.tick
  parts.push(
    <text x={lx} y={ly + size * 0.35} fontSize={size} textAnchor="middle" fill={fill}>{`${degrees(lo, u).replace(/\.0$/, '')}°`}</text>,
    <text x={hx} y={hy + size * 0.35} fontSize={size} textAnchor="middle" fill={fill}>{`${degrees(hi, u).replace(/\.0$/, '')}°`}</text>,
  )

  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>
      {parts}
    </svg>
  )
}

// The set temperature, large: the whole degrees, and beside them the degree
// sign over the tenths (°C) or the sign alone (°F).
export function BigTemp({ c, u, size, className }: { c: number | null; u: Units; size: number; className: string }) {
  if (c === null) return <span className={`text-[${Math.round(size * 0.7)}px] font-bold leading-none ${className}`}>Off</span>
  const text = degrees(c, u)
  const [whole, tenth] = text.split('.')
  const small = Math.round(size * 0.4)
  return (
    <div className={`flex items-start ${className}`}>
      <span className={`text-[${size}px] font-bold leading-none`}>{whole}</span>
      <div className={`flex flex-col justify-between h-[${Math.round(size * 0.92)}px] pt-[${Math.round(size * 0.06)}px]`}>
        <span className={`text-[${small}px] font-semibold leading-none`}>°</span>
        {tenth === undefined ? null : <span className={`text-[${small}px] font-semibold leading-none`}>{`.${tenth}`}</span>}
      </div>
    </div>
  )
}

export function RoundButton({ t, icon, size, onClick }: { t: Theme; icon: string; size: number; onClick: () => void }) {
  return (
    <div onClick={onClick} className={`flex items-center justify-center rounded-full w-[${size}px] h-[${size}px] ${t.button}`}>
      <Icon name={icon} size={Math.round(size * 0.48)} />
    </div>
  )
}

export function Chip({ t, icon, text, size, onClick, className }: { t: Theme; icon?: string; text: string; size: number; onClick?: () => void; className?: string }) {
  return (
    <div onClick={onClick} className={`flex items-center gap-[${Math.round(size * 0.4)}px] rounded-full px-[${Math.round(size * 0.85)}px] py-[${Math.round(size * 0.4)}px] ${className || t.chip}`}>
      {icon ? <Icon name={icon} size={Math.round(size * 1.15)} /> : null}
      {text ? <span className={`text-[${size}px] font-semibold truncate`}>{text}</span> : null}
    </div>
  )
}

// ---------------------------------------------------------------- the QR code

// A code a phone can scan, on white, with modules a whole number of the
// panel's pixels.
export function QrCode({ t, text, most, scale }: { t: Theme; text: string; most: number; scale: number }) {
  const code = frameos.qr(text)
  if (!code) return null
  const modules = code.size + 4
  const n = Math.max(1, Math.floor((most * scale) / modules))
  const side = Math.round((n * modules) / scale)
  return (
    <div className={`p-[4px] rounded-[10px] ${t.qr}`}>
      <svg viewBox={`-2 -2 ${modules} ${modules}`} className={`w-[${side}px] h-[${side}px]`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------- a round panel

// On a round panel only the circle inside the square shows: a UI goes in
// the square inside that circle, 12 px in from the rim.
export function insideCircle(W: number, H: number) {
  return Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
}
export function Centered({ t, W, H, side, children }: { t: Theme; W: number; H: number; side: number; children: any }) {
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>{children}</div>
    </div>
  )
}
