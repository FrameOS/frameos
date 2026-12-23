// What the scene looks like: its three looks (a screen, color e-paper, a
// panel without color), the price chart and the price clock, the power mix
// as a ring and as stacked areas, and the traffic light ahead. app.tsx
// decides what to show; this file only draws.

import type { Bar, Window } from './prices'
import { clock } from './prices'
import { GROUPS, RENEWABLE } from './energycharts'
import type { Mix, Signal } from './energycharts'

// ---------------------------------------------------------------- sizes

// Lengths for about 480 px of the shorter side, smaller on a smaller canvas
// (a big panel is made larger by the frame's render scale, not here).
// The frame's scale has divided W and H: shrunk by those, a scene takes back the
// scale its owner set. So they shrink by the panel's own size, and grow with
// the scale for as long as `need` (w by h px at full size) has room.
// Never smaller on the glass than at scale 1.
export function unitsOf(W: number, H: number, scale = 1, need = H > W * 1.2 ? [280, 460] : W < H * 1.2 ? [300, 340] : [480, 320]) {
  const short = Math.min(W, H)
  const least = Math.max(0.6 / scale, Math.min(1, short / 480))
  const k = Math.max(least, Math.min(1, (short * scale) / 480, W / need[0], H / need[1]))
  return (px: number) => Math.round(px * k)
}
export type U = (px: number) => number

// ---------------------------------------------------------------- looks

// `look`: a screen gets a night blue page with the prices on a scale from
// green to red; color e-paper a white page with bars in its inks; a panel
// without color (or Contrast set to high) black on white, with what is past
// drawn hollow.
export type Theme = {
  look: 'color' | 'ink' | 'high'
  page: string
  muted: string
  card: string
  tab: string
  tabOn: string
  chip: string
  banner: string
  ink: string
  faint: string
  grid: string
  now: string
  hollowPast: boolean
  price: (f: number, negative: boolean) => string
  light: (light: number | null) => string
  source: (key: string) => string
}

// A screen's scale from cheap to dear, and the blue of a price below zero.
const SCALE: [number, number[]][] = [
  [0, [52, 211, 153]],
  [0.3, [163, 230, 53]],
  [0.55, [250, 204, 21]],
  [0.78, [251, 146, 60]],
  [1, [244, 63, 94]],
]
const hex = (rgb: number[]) => '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
function along(f: number) {
  const x = Math.max(0, Math.min(1, f))
  for (let i = 1; i < SCALE.length; i++) {
    const [to, b] = SCALE[i]
    const [from, a] = SCALE[i - 1]
    if (x <= to) {
      const k = (x - from) / (to - from || 1)
      return hex([0, 1, 2].map((j) => a[j] + (b[j] - a[j]) * k))
    }
  }
  return hex(SCALE[SCALE.length - 1][1])
}

const SCREEN_SOURCES: Record<string, string> = {
  nuclear: '#c084fc', lignite: '#a16207', coal: '#78716c', gas: '#fb923c', oil: '#ef4444', other: '#94a3b8',
  bio: '#4ade80', hydro: '#22d3ee', storage: '#818cf8', windOff: '#3b82f6', windOn: '#7dd3fc', solar: '#fde047',
  imports: '#cbd5e1',
}
// Color e-paper has six inks: the sources go by kind.
const INK_SOURCES: Record<string, string> = {
  solar: '#ffff00', wind: '#0000ff', water: '#008000', nuclear: '#ff0000', fossil: '#000000', other: '#ffffff',
}

const COLOR: Theme = {
  look: 'color',
  page: 'bg-gradient-to-b from-[#0b1020] to-[#131c33] text-slate-50',
  muted: 'text-slate-400',
  card: 'bg-[#182238] text-slate-50',
  tab: 'text-slate-300 bg-[#182238]',
  tabOn: 'bg-slate-50 text-[#0b1020]',
  chip: 'bg-[#22304d] text-slate-100',
  banner: 'bg-[#3b1d2a] text-rose-100',
  ink: '#f8fafc',
  faint: '#94a3b8',
  grid: '#26324d',
  now: '#ffffff',
  hollowPast: false,
  price: (f, negative) => (negative ? '#38bdf8' : along(f)),
  light: (light) => (light === null ? '#64748b' : light >= 2 ? '#34d399' : light === 1 ? '#facc15' : '#f43f5e'),
  source: (key) => SCREEN_SOURCES[key] || '#94a3b8',
}
const INK: Theme = {
  look: 'ink',
  page: 'bg-white text-black',
  muted: 'text-black',
  card: 'bg-white text-black border-2 border-black',
  tab: 'bg-white text-black border-2 border-black',
  tabOn: 'bg-black text-white border-2 border-black',
  chip: 'bg-white text-black border-2 border-black',
  banner: 'bg-[#ff0000] text-white',
  ink: '#000000',
  faint: '#000000',
  grid: '#000000',
  now: '#000000',
  hollowPast: true,
  price: (f, negative) => (negative ? '#0000ff' : f < 1 / 3 ? '#008000' : f < 2 / 3 ? '#ffff00' : '#ff0000'),
  light: (light) => (light === null ? '#ffffff' : light >= 2 ? '#008000' : light === 1 ? '#ffff00' : '#ff0000'),
  source: (key) => INK_SOURCES[key] || '#ffffff',
}
const HIGH: Theme = {
  look: 'high',
  page: 'bg-white text-black',
  muted: 'text-black',
  card: 'bg-white text-black border-2 border-black',
  tab: 'bg-white text-black border-2 border-black',
  tabOn: 'bg-black text-white border-2 border-black',
  chip: 'bg-white text-black border-2 border-black',
  banner: 'bg-black text-white',
  ink: '#000000',
  faint: '#000000',
  grid: '#000000',
  now: '#000000',
  hollowPast: true,
  price: () => '#000000',
  light: () => '#000000',
  source: (key) => (key === 'renewable' ? '#000000' : '#ffffff'),
}

export function themeOf(app): Theme {
  const mode = String(app.state.contrast || 'auto')
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return HIGH
  if (mode === 'color') return COLOR
  return app.frame.paper === true ? INK : COLOR
}

// ---------------------------------------------------------------- the sources

export const SOURCE_NAMES: Record<string, string> = {
  nuclear: 'Nuclear', lignite: 'Lignite', coal: 'Hard coal', gas: 'Gas', oil: 'Oil', other: 'Other', bio: 'Biomass',
  hydro: 'Hydro', storage: 'Storage', windOff: 'Wind offshore', windOn: 'Wind onshore', solar: 'Solar', imports: 'Imports',
  wind: 'Wind', water: 'Hydro and biomass', fossil: 'Coal, gas and oil', renewable: 'Renewable', rest: 'Everything else',
}

// The sources as a look shows them, bottom of the stack first: a screen
// each on its own, color e-paper by kind in its inks, a panel without color
// renewable or not.
export function kindsOf(t: Theme): { key: string; of: string[] }[] {
  if (t.look === 'color') return GROUPS.map((key) => ({ key, of: [key] }))
  if (t.look === 'ink') {
    return [
      { key: 'nuclear', of: ['nuclear'] },
      { key: 'fossil', of: ['lignite', 'coal', 'gas', 'oil'] },
      { key: 'other', of: ['other', 'imports', 'storage'] },
      { key: 'water', of: ['bio', 'hydro'] },
      { key: 'wind', of: ['windOff', 'windOn'] },
      { key: 'solar', of: ['solar'] },
    ]
  }
  return [
    { key: 'renewable', of: RENEWABLE },
    { key: 'rest', of: GROUPS.filter((key) => RENEWABLE.indexOf(key) < 0) },
  ]
}

// The power made by each kind at slot `i` of the mix, in MW.
export function partsAt(t: Theme, mix: Mix, i: number) {
  return kindsOf(t).map((kind) => {
    let mw = 0
    for (const key of kind.of) mw += (mix.g[key] && mix.g[key][i]) || 0
    return { key: kind.key, mw }
  })
}

export function gw(mw: number) {
  const g = mw / 1000
  return g >= 10 ? g.toFixed(0) : g >= 0.1 ? g.toFixed(1) : g > 0 ? '<0.1' : '0'
}

// ---------------------------------------------------------------- icons

const PATHS: Record<string, string> = {
  bolt: 'M13 2L4.5 13.5H11L10 22l8.5-11.5H12L13 2z',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7v5l3.5 2',
  leaf: 'M5 19c0-8 5-13 15-14-1 10-6 15-14 15M5 19l7-7',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4.5V11h-6.5',
  back: 'M15 18l-6-6 6-6',
  down: 'M12 5v14M6 13l6 6 6-6',
  up: 'M12 19V5M6 11l6-6 6 6',
  offline: 'M3 3l18 18M8.6 16.4a5 5 0 0 1 6.8 0M5 12.9a10 10 0 0 1 4.6-2.6M19 12.9a10 10 0 0 0-2.7-1.9M12 20h.01',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
}
export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] ${className || ''}`}>
      <path d={PATHS[name] || PATHS.bolt} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---------------------------------------------------------------- numbers for axes

// A round step for about `count` lines over `span`.
function niceStep(span: number, count: number) {
  const rough = Math.max(1e-6, span / Math.max(1, count))
  const power = Math.pow(10, Math.floor(Math.log10(rough)))
  const f = rough / power
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * power
}
const fixed = (v: number, step: number) => {
  const text = step >= 1 ? String(Math.round(v)) : v.toFixed(step >= 0.1 ? 1 : 2)
  return v < 0 ? `−${text.replace('-', '')}` : text
}
const r1 = (v: number) => Math.round(v * 10) / 10

// ---------------------------------------------------------------- the price chart

export type ChartProps = {
  t: Theme
  W: number
  H: number
  u: U
  bars: Bar[]
  now: number
  sel: number
  // Bars to draw in full (a window); the others faded. Empty: all as usual.
  lit?: [number, number] | null
  values?: boolean
}

// Today and tomorrow as bars, one a slot (or an hour), from cheap (green) to
// dear (red), below zero in blue; what is past faded or hollow, the slot now
// marked, the one picked outlined with its price over it.
export function PriceChart(p: ChartProps) {
  const { t, W, H, u, bars } = p
  const padL = u(34)
  const padR = u(6)
  const padT = u(20)
  const padB = u(20)
  const cw = Math.max(10, W - padL - padR)
  const ch = Math.max(10, H - padT - padB)
  const n = Math.max(1, bars.length)
  const bw = cw / n
  const gap = bw >= 8 ? Math.max(1, bw * 0.16) : bw >= 3 ? 1 : 0
  const values = bars.map((bar) => bar.v).filter((v) => v !== null) as number[]
  const min = values.length ? Math.min(...values) : 0
  const max = values.length ? Math.max(...values) : 1
  const step = niceStep(Math.max(max, 0) - Math.min(min, 0) || 1, ch > u(160) ? 4 : 3)
  const top = Math.max(step, Math.ceil(max / step) * step)
  // Below zero only as far as the prices go, in quarter steps.
  const bottom = min < 0 ? Math.floor(min / (step / 4)) * (step / 4) : 0
  const y = (v: number) => r1(padT + (ch * (top - v)) / (top - bottom))
  const size = u(12)
  const parts: any[] = []

  for (let v = Math.ceil(bottom / step - 1e-9) * step; v <= top + step / 1000; v += step) {
    const at = y(v)
    parts.push(<line x1={padL} y1={at} x2={W - padR} y2={at} stroke={t.grid} strokeWidth={Math.abs(v) < step / 1000 ? 1.5 : 1}
      strokeDasharray={t.look === 'color' || Math.abs(v) < step / 1000 ? undefined : '2 4'} />)
    parts.push(<text x={padL - u(5)} y={at + size * 0.35} fontSize={size} textAnchor="end" fill={t.faint}>{fixed(v, step)}</text>)
  }

  // The days: a line between them and each one's name over it.
  const split = bars.findIndex((bar) => bar.day === 1)
  const xOf = (i: number) => r1(padL + i * bw)
  if (split > 0) {
    parts.push(<line x1={xOf(split)} y1={u(4)} x2={xOf(split)} y2={H - padB + u(4)} stroke={t.ink} strokeWidth={1.5} strokeDasharray="3 3" />)
  }
  const dayLabel = (i: number, text: string) => (
    <text x={xOf(i) + u(4)} y={padT - u(6)} fontSize={size} fontWeight="bold" fill={t.ink}>{text}</text>
  )
  if (bars.length) parts.push(dayLabel(0, bars[0].day === 0 ? 'Today' : 'Tomorrow'))
  if (split > 0) parts.push(dayLabel(split, 'Tomorrow'))

  // Hour marks: every 3 hours where they fit, else every 6 or 12.
  const hoursShown = bars.length ? (bars[bars.length - 1].end - bars[0].t) / 3600000 : 24
  const perHour = cw / Math.max(1, hoursShown)
  const every = perHour * 3 >= u(30) ? 3 : perHour * 6 >= u(30) ? 6 : 12
  for (let i = 0; i < bars.length; i++) {
    const d = new Date(bars[i].t)
    if (d.getMinutes() !== 0 || d.getHours() % every !== 0) continue
    const x = xOf(i)
    parts.push(<line x1={x} y1={H - padB} x2={x} y2={H - padB + u(4)} stroke={t.faint} strokeWidth={1} />)
    parts.push(<text x={x} y={H - u(4)} fontSize={size} textAnchor="middle" fill={t.faint}>{String(d.getHours()).padStart(2, '0')}</text>)
  }

  // The bars.
  const zero = y(0)
  const nowIndex = bars.findIndex((bar) => bar.t <= p.now && p.now < bar.end)
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar.v === null) continue
    const f = max > min ? (bar.v - min) / (max - min) : 0.5
    const color = t.price(f, bar.market !== null && bar.market < 0)
    const x = xOf(i) + gap / 2
    const w = Math.max(0.8, bw - gap)
    const yv = y(bar.v)
    const y0 = Math.min(zero, yv)
    const h = Math.max(1, Math.abs(zero - yv))
    const past = bar.end <= p.now
    const dim = p.lit ? i < p.lit[0] || i > p.lit[1] : past
    if (dim && t.hollowPast && w >= 3) {
      parts.push(<rect x={r1(x + 0.75)} y={r1(y0 + 0.75)} width={r1(w - 1.5)} height={r1(Math.max(0.5, h - 1.5))} fill="none" stroke={t.look === 'ink' ? '#000000' : color} strokeWidth={1.5} />)
    } else if (dim && t.hollowPast) {
      parts.push(<rect x={r1(x)} y={yv <= zero ? r1(yv) : r1(yv - 1.5)} width={r1(w)} height={1.5} fill={t.ink} />)
    } else {
      parts.push(<rect x={r1(x)} y={r1(y0)} width={r1(w)} height={r1(h)} fill={color} opacity={dim ? 0.32 : 1} />)
      // Yellow ink on white needs an edge to be seen.
      if (t.look === 'ink' && color === '#ffff00' && w >= 3) {
        parts.push(<rect x={r1(x + 0.5)} y={r1(y0 + 0.5)} width={r1(w - 1)} height={r1(Math.max(0.5, h - 1))} fill="none" stroke="#000000" strokeWidth={1} />)
      }
    }
  }

  // A bracket under the window lit.
  if (p.lit && p.lit[1] >= p.lit[0]) {
    const x1 = xOf(p.lit[0])
    const x2 = xOf(p.lit[1] + 1)
    const yb = H - padB + u(2)
    parts.push(<path d={`M${x1} ${yb - u(4)}V${yb}H${x2}V${yb - u(4)}`} fill="none" stroke={t.ink} strokeWidth={2.5} strokeLinejoin="round" />)
  }

  // Now: a mark over the bar and a line down through the chart.
  if (nowIndex >= 0) {
    const x = r1(xOf(nowIndex) + bw / 2)
    parts.push(<line x1={x} y1={padT} x2={x} y2={H - padB} stroke={t.now} strokeWidth={1.5} strokeDasharray="2 3" opacity={t.look === 'color' ? 0.7 : 1} />)
    const s = u(6)
    parts.push(<path d={`M${x - s} ${padT - s * 1.4}L${x + s} ${padT - s * 1.4}L${x} ${padT}Z`} fill={t.now} />)
  }

  // The bar picked: outlined, its price over it.
  if (p.sel >= 0 && p.sel < bars.length && bars[p.sel].v !== null) {
    const bar = bars[p.sel]
    const x = xOf(p.sel)
    const yv = y(bar.v as number)
    const y0 = Math.min(zero, yv)
    const h = Math.max(2, Math.abs(zero - yv))
    const w = Math.max(3, bw)
    parts.push(<rect x={r1(x - 1.5)} y={r1(y0 - 1.5)} width={r1(w + 3)} height={r1(h + 3)} fill="none" stroke={t.now} strokeWidth={2.5} />)
    if (p.values !== false) {
      const label = fixed(bar.v as number, 0.1)
      const lx = Math.max(padL + u(16), Math.min(W - padR - u(16), x + w / 2))
      const ly = Math.max(padT + size, y0 - u(6))
      parts.push(<text x={lx} y={ly} fontSize={u(13)} fontWeight="bold" textAnchor="middle" fill={t.ink} stroke={t.look === 'color' ? '#0b1020' : '#ffffff'} strokeWidth={3}>{label}</text>)
      parts.push(<text x={lx} y={ly} fontSize={u(13)} fontWeight="bold" textAnchor="middle" fill={t.ink}>{label}</text>)
    }
  }

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={`w-[${W}px] h-[${H}px]`}>
      {parts}
    </svg>
  )
}

// Which bar a tap at `x` (from the chart's left) is on, for PriceChart's
// layout of `W` px.
export function barAtX(x: number, W: number, n: number, u: U) {
  const padL = u(34)
  const cw = Math.max(10, W - padL - u(6))
  if (n <= 0) return -1
  return Math.max(0, Math.min(n - 1, Math.floor(((x - padL) / cw) * n)))
}

// ---------------------------------------------------------------- the price clock (round panels)

const polar = (c: number, r: number, deg: number) => {
  const a = (deg * Math.PI) / 180
  return [r1(c + r * Math.sin(a)), r1(c - r * Math.cos(a))]
}
const minuteAngle = (ms: number) => {
  const d = new Date(ms)
  return ((d.getHours() * 60 + d.getMinutes()) / 1440) * 360
}

// The next 24 hours around a dial, midnight at the top: a bar out from the
// middle for each slot, as long as it is dear; the hand points at now.
export function PriceClock({ t, D, bars, now, sel, lit }: { t: Theme; D: number; bars: Bar[]; now: number; sel: number; lit?: [number, number] | null }) {
  const c = D / 2
  const r0 = D * 0.3
  const rMax = D / 2 - Math.max(12, D * 0.03)
  const values = bars.map((bar) => bar.v).filter((v) => v !== null) as number[]
  const min = values.length ? Math.min(...values) : 0
  const max = values.length ? Math.max(...values) : 1
  const parts: any[] = []
  parts.push(<circle cx={c} cy={c} r={r0 - 1} fill="none" stroke={t.grid} strokeWidth={1.5} />)
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar.v === null) continue
    const span = ((bar.end - bar.t) / 86400000) * 360
    const a0 = minuteAngle(bar.t) + (t.look === 'color' && span > 2 ? 0.35 : 0)
    const a1 = a0 + span - (t.look === 'color' && span > 2 ? 0.7 : 0)
    const f = max > min ? (bar.v - min) / (max - min) : 0.5
    const r = r0 + Math.max(3, f * (rMax - r0))
    const color = t.price(f, bar.market !== null && bar.market < 0)
    const [x1, y1] = polar(c, r0, a0)
    const [x2, y2] = polar(c, r, a0)
    const [x3, y3] = polar(c, r, a1)
    const [x4, y4] = polar(c, r0, a1)
    const d = `M${x1} ${y1}L${x2} ${y2}L${x3} ${y3}L${x4} ${y4}Z`
    const dim = lit ? i < lit[0] || i > lit[1] : bar.end <= now
    if (dim && t.hollowPast) parts.push(<path d={d} fill="none" stroke={t.look === 'ink' ? '#000000' : color} strokeWidth={1} />)
    else {
      // Without color, a white edge between black wedges; yellow ink gets a black one.
      const edge = t.look === 'high' ? '#ffffff' : t.look === 'ink' && color === '#ffff00' ? '#000000' : undefined
      parts.push(<path d={d} fill={color} opacity={dim ? 0.3 : 1} stroke={edge} strokeWidth={edge ? (t.look === 'high' ? 1.5 : 0.75) : undefined} />)
    }
    if (i === sel) parts.push(<path d={d} fill="none" stroke={t.now} strokeWidth={2.5} />)
  }
  // Hours round the inside of the ring.
  const size = Math.max(10, Math.round(D * 0.032))
  for (const hour of [0, 3, 6, 9, 12, 15, 18, 21]) {
    const [x, yy] = polar(c, r0 - size * 1.1, (hour / 24) * 360)
    if (hour % 6 === 0) parts.push(<text x={x} y={yy + size * 0.35} fontSize={size} textAnchor="middle" fill={t.faint}>{String(hour)}</text>)
    else {
      const [a, b] = polar(c, r0 - size * 0.6, (hour / 24) * 360)
      parts.push(<circle cx={a} cy={b} r={1.5} fill={t.faint} />)
    }
  }
  // A window lit: an arc around it, outside the wedges.
  if (lit && bars[lit[0]] && bars[lit[1]]) {
    const a0 = minuteAngle(bars[lit[0]].t)
    const sweep = Math.min(359.9, ((bars[lit[1]].end - bars[lit[0]].t) / 86400000) * 360)
    const ra = rMax + Math.max(5, D * 0.015)
    const [ax, ay] = polar(c, ra, a0)
    const [bx, by] = polar(c, ra, a0 + sweep)
    parts.push(<path d={`M${ax} ${ay}A${ra} ${ra} 0 ${sweep > 180 ? 1 : 0} 1 ${bx} ${by}`} fill="none" stroke={t.ink} strokeWidth={Math.max(3, D * 0.012)} strokeLinecap="round" />)
  }
  // The hand: now.
  const [hx1, hy1] = polar(c, r0 - size * 2.2, minuteAngle(now))
  const [hx2, hy2] = polar(c, rMax + 2, minuteAngle(now))
  parts.push(<line x1={hx1} y1={hy1} x2={hx2} y2={hy2} stroke={t.now} strokeWidth={2.5} strokeLinecap="round" />)
  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>
      {parts}
    </svg>
  )
}

// Which bar of a PriceClock a tap at (x, y) is on.
export function barAtAngle(x: number, y: number, D: number, bars: Bar[]) {
  const dx = x - D / 2
  const dy = y - D / 2
  if (Math.sqrt(dx * dx + dy * dy) < D * 0.22) return -1
  let deg = (Math.atan2(dx, -dy) * 180) / Math.PI
  if (deg < 0) deg += 360
  for (let i = 0; i < bars.length; i++) {
    const a0 = minuteAngle(bars[i].t)
    const span = ((bars[i].end - bars[i].t) / 86400000) * 360
    if (deg >= a0 && deg < a0 + span) return i
  }
  return -1
}

// ---------------------------------------------------------------- the mix as a ring

export function MixRing({ t, D, parts, width }: { t: Theme; D: number; parts: { key: string; mw: number }[]; width?: number }) {
  const c = D / 2
  const sw = width || Math.max(10, D * 0.13)
  const r = c - sw / 2 - 1
  const total = parts.reduce((sum, part) => sum + part.mw, 0)
  const drawn: any[] = []
  drawn.push(<circle cx={c} cy={c} r={r} fill="none" stroke={t.grid} strokeWidth={sw} />)
  if (total > 0) {
    let angle = 0
    const gap = t.look === 'color' ? 0.8 : 0
    for (const part of parts) {
      const span = (part.mw / total) * 360
      if (span < 0.3) {
        angle += span
        continue
      }
      const from = angle + (span > gap * 3 ? gap : 0)
      const to = angle + span - (span > gap * 3 ? gap : 0)
      const color = t.source(part.key)
      const outline = color === '#ffffff'
      if (to - from >= 359.9) {
        drawn.push(<circle cx={c} cy={c} r={r} fill="none" stroke={color} strokeWidth={sw} />)
      } else {
        const [x1, y1] = polar(c, r, from)
        const [x2, y2] = polar(c, r, to)
        drawn.push(<path d={`M${x1} ${y1}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x2} ${y2}`} fill="none" stroke={color} strokeWidth={sw} />)
      }
      if (outline || t.look !== 'color') {
        // On paper each part gets its edges, so white ink shows.
        const [a1, b1] = polar(c, r - sw / 2, angle)
        const [a2, b2] = polar(c, r + sw / 2, angle)
        drawn.push(<line x1={a1} y1={b1} x2={a2} y2={b2} stroke="#000000" strokeWidth={1.5} />)
      }
      angle += span
    }
    if (t.look !== 'color') {
      drawn.push(<circle cx={c} cy={c} r={r - sw / 2} fill="none" stroke="#000000" strokeWidth={1.5} />)
      drawn.push(<circle cx={c} cy={c} r={r + sw / 2} fill="none" stroke="#000000" strokeWidth={1.5} />)
    }
  }
  return (
    <svg viewBox={`0 0 ${D} ${D}`} className={`absolute left-0 top-0 w-[${D}px] h-[${D}px]`}>
      {drawn}
    </svg>
  )
}

// ---------------------------------------------------------------- the mix over the day

// The last 24 hours as stacked areas, one a kind of source, the load as a
// dashed line over them; `cursor` a slot to mark.
export function MixArea({ t, W, H, u, mix, cursor }: { t: Theme; W: number; H: number; u: U; mix: Mix; cursor: number }) {
  const padL = u(30)
  const padR = u(6)
  const padT = u(8)
  const padB = u(20)
  const cw = W - padL - padR
  const ch = H - padT - padB
  const n = mix.s.length
  const size = u(12)
  if (n < 2) return <svg viewBox={`0 0 ${W} ${H}`} className={`w-[${W}px] h-[${H}px]`} />
  const kinds = kindsOf(t)
  const stacks: number[][] = []
  let peak = 1
  for (let i = 0; i < n; i++) {
    const parts = partsAt(t, mix, i)
    let sum = 0
    stacks.push(parts.map((part) => (sum += part.mw)))
    peak = Math.max(peak, sum, mix.load[i] || 0)
  }
  const step = niceStep(peak / 1000, 3) * 1000
  const top = Math.ceil(peak / step) * step
  const x = (i: number) => r1(padL + (cw * i) / (n - 1))
  const y = (mw: number) => r1(padT + ch * (1 - mw / top))
  const drawn: any[] = []
  for (let v = 0; v <= top + 1; v += step) {
    drawn.push(<line x1={padL} y1={y(v)} x2={W - padR} y2={y(v)} stroke={t.grid} strokeWidth={1} strokeDasharray={t.look === 'color' || v === 0 ? undefined : '2 4'} />)
    drawn.push(<text x={padL - u(4)} y={y(v) + size * 0.35} fontSize={size} textAnchor="end" fill={t.faint}>{String(Math.round(v / 1000))}</text>)
  }
  for (let k = kinds.length - 1; k >= 0; k--) {
    let d = ''
    for (let i = 0; i < n; i++) d += `${i ? 'L' : 'M'}${x(i)} ${y(stacks[i][k])}`
    for (let i = n - 1; i >= 0; i--) d += `L${x(i)} ${y(k ? stacks[i][k - 1] : 0)}`
    const color = t.source(kinds[k].key)
    drawn.push(<path d={`${d}Z`} fill={color} stroke={t.look === 'color' ? undefined : '#000000'} strokeWidth={t.look === 'color' ? undefined : 1} />)
  }
  let load = ''
  for (let i = 0; i < n; i++) if (mix.load[i] !== null && mix.load[i] !== undefined) load += `${load ? 'L' : 'M'}${x(i)} ${y(mix.load[i] as number)}`
  if (load) {
    drawn.push(<path d={load} fill="none" stroke={t.look === 'color' ? '#0b1020' : '#ffffff'} strokeWidth={4} />)
    drawn.push(<path d={load} fill="none" stroke={t.ink} strokeWidth={2} strokeDasharray="5 3" />)
  }
  for (let i = 0; i < n; i++) {
    const d = new Date(mix.s[i] * 1000)
    if (d.getMinutes() !== 0 || d.getHours() % 6 !== 0) continue
    drawn.push(<text x={x(i)} y={H - u(4)} fontSize={size} textAnchor="middle" fill={t.faint}>{String(d.getHours()).padStart(2, '0')}</text>)
  }
  if (cursor >= 0 && cursor < n) {
    drawn.push(<line x1={x(cursor)} y1={padT} x2={x(cursor)} y2={H - padB} stroke={t.now} strokeWidth={2} />)
  }
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={`w-[${W}px] h-[${H}px]`}>
      {drawn}
    </svg>
  )
}

// ---------------------------------------------------------------- the traffic light ahead

// The renewable share from now on as a line over a strip, each hour of it
// in the color of its traffic light.
export function ShareAhead({ t, W, H, u, signal, now, cursor }: { t: Theme; W: number; H: number; u: U; signal: Signal; now: number; cursor: number }) {
  const hours = aheadHours(signal, now)
  const padL = u(4)
  const padR = u(4)
  const padT = u(8)
  const padB = u(20)
  const strip = u(14)
  const cw = W - padL - padR
  const ch = H - padT - padB - strip - u(4)
  const size = u(12)
  const drawn: any[] = []
  if (!hours.length) return <svg viewBox={`0 0 ${W} ${H}`} className={`w-[${W}px] h-[${H}px]`} />
  const bw = cw / hours.length
  const y = (share: number) => r1(padT + ch * (1 - share / 100))
  for (const v of [0, 50, 100]) {
    drawn.push(<line x1={padL} y1={y(v)} x2={W - padR} y2={y(v)} stroke={t.grid} strokeWidth={1} strokeDasharray={t.look === 'color' || v === 0 ? undefined : '2 4'} />)
  }
  let line = ''
  let area = ''
  for (let i = 0; i < hours.length; i++) {
    const hour = hours[i]
    const x0 = r1(padL + i * bw)
    const color = t.light(hour.light)
    const sy = H - padB - strip
    if (t.look === 'high') {
      // No color: green a cell filled, yellow half of it, red an empty one.
      const fill = hour.light !== null && hour.light >= 2 ? strip : hour.light === 1 ? Math.round(strip / 2) : 0
      drawn.push(<rect x={x0 + 0.5} y={sy} width={r1(bw - 1)} height={strip} fill="#ffffff" stroke="#000000" strokeWidth={1} />)
      if (fill) drawn.push(<rect x={x0 + 0.5} y={sy + strip - fill} width={r1(bw - 1)} height={fill} fill="#000000" />)
    } else {
      drawn.push(<rect x={x0 + (bw > 4 ? 0.5 : 0)} y={sy} width={r1(bw - (bw > 4 ? 1 : 0))} height={strip} fill={color} stroke={t.look === 'ink' ? '#000000' : undefined} strokeWidth={t.look === 'ink' ? 1 : undefined} />)
    }
    if (hour.share !== null) {
      const px = r1(x0 + bw / 2)
      line += `${line ? 'L' : 'M'}${px} ${y(hour.share)}`
      area += `${area ? 'L' : `M${px} ${y(0)}L`}${px} ${y(hour.share)}`
    }
    const d = new Date(hour.t)
    // An hour's label, clear of "now" at the left.
    if (d.getHours() % (hours.length > 18 ? 6 : 3) === 0 && x0 - padL > size * 2.6) {
      drawn.push(<text x={x0} y={H - u(4)} fontSize={size} textAnchor="middle" fill={t.faint}>{String(d.getHours()).padStart(2, '0')}</text>)
    }
  }
  if (area && t.look === 'color') {
    const lastX = r1(padL + (hours.length - 0.5) * bw)
    drawn.unshift(<path d={`${area}L${lastX} ${y(0)}Z`} fill="#34d399" opacity={0.18} />)
  }
  if (line) drawn.push(<path d={line} fill="none" stroke={t.look === 'color' ? '#34d399' : t.ink} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />)
  drawn.push(<text x={padL} y={H - u(4)} fontSize={size} fill={t.ink} fontWeight="bold">now</text>)
  if (cursor >= 0 && cursor < hours.length) {
    const cx = r1(padL + (cursor + 0.5) * bw)
    drawn.push(<line x1={cx} y1={padT} x2={cx} y2={H - padB} stroke={t.now} strokeWidth={2} />)
  }
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={`w-[${W}px] h-[${H}px]`}>
      {drawn}
    </svg>
  )
}

// The signal from the hour now on, an hour a cell: the share's average and
// the light most of its slots had (the worst on a tie).
export function aheadHours(signal: Signal, now: number) {
  const out: { t: number; share: number | null; light: number | null }[] = []
  const hourNow = now - (now % 3600000)
  for (let i = 0; i < signal.s.length; i++) {
    const t = signal.s[i] * 1000
    if (t < hourNow) continue
    const start = t - (t % 3600000)
    let cell = out[out.length - 1] as any
    if (!cell || cell.t !== start) {
      cell = { t: start, share: null, light: null, sum: 0, n: 0, votes: {} }
      out.push(cell)
    }
    const share = signal.share[i]
    if (share !== null) {
      cell.sum += share
      cell.n++
      cell.share = cell.sum / cell.n
    }
    const light = signal.light[i]
    if (light !== null) {
      cell.votes[light] = (cell.votes[light] || 0) + 1
      let best: number | null = null
      for (const key of Object.keys(cell.votes)) {
        const k = Number(key)
        if (best === null || cell.votes[key] > cell.votes[best] || (cell.votes[key] === cell.votes[best] && k < best)) best = k
      }
      cell.light = best
    }
  }
  return out.map((cell: any) => ({ t: cell.t, share: cell.share, light: cell.light }))
}

// ---------------------------------------------------------------- pieces

export function Tabs({ t, u, view, onPick, small }: { t: Theme; u: U; view: string; onPick: (view: string) => void; small: boolean }) {
  const names: [string, string, string][] = [
    ['prices', small ? 'Prices' : 'Prices', 'chart'],
    ['best', small ? 'Best' : 'Best time', 'clock'],
    ['grid', small ? 'Grid' : 'Grid now', 'leaf'],
  ]
  return (
    <div className={`flex gap-[${u(6)}px]`}>
      {names.map(([key, label, icon]) => (
        <div onClick={() => onPick(key)}
          className={`flex items-center gap-[${u(5)}px] rounded-full px-[${u(small ? 9 : 12)}px] py-[${u(5)}px] ${view === key ? t.tabOn : t.tab}`}>
          {small ? null : <Icon name={icon} size={u(15)} />}
          <span className={`text-[${u(14)}px] font-semibold`}>{label}</span>
        </div>
      ))}
    </div>
  )
}

export function Chip({ t, u, text, color, onClick, className }: { t: Theme; u: U; text: string; color?: string; onClick?: () => void; className?: string }) {
  return (
    <div onClick={onClick} className={`flex items-center gap-[${u(6)}px] rounded-full px-[${u(10)}px] py-[${u(4)}px] ${className || t.chip}`}>
      {color ? <div className={`w-[${u(10)}px] h-[${u(10)}px] rounded-full bg-[${color}] ${color === '#ffffff' || t.look !== 'color' ? 'border border-black' : ''}`} /> : null}
      <span className={`text-[${u(13)}px] font-semibold truncate`}>{text}</span>
    </div>
  )
}

// A window in words for the list of next best ones.
export function windowLine(w: Window) {
  return `${clock(w.t)}–${clock(w.end)}`
}

// On a round panel only the circle shows: a block of UI goes in the square
// inside it, 12 px in from the rim.
export function squareIn(W: number, H: number) {
  return Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
}
