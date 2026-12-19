// What the thermostat looks like. The panel is the thermometer: a field
// whose height is a scale of degrees, filled from the bottom up to where the
// room is (warm while it heats, cool while it cools, calm while it waits),
// with a line across it for each set point carrying its number. app.tsx
// decides what to show; this file only draws.

// ---------------------------------------------------------------- sizes

// Lengths for about 480 px of the shorter side, a little smaller on a small
// canvas, and larger on a canvas whose shorter side is over 600 px (a big
// panel the frame's render scale left as it is).
// Small words (`f`) keep 11 px at least, to be read on a small panel.
export type Sizes = { W: number; H: number; k: number; s: (px: number) => number; f: (px: number) => number }
export function sizesFor(W: number, H: number): Sizes {
  const short = Math.min(W, H)
  const k = short > 600 ? short / 600 : Math.min(1, Math.max(0.6, short / 480))
  return { W, H, k, s: (px: number) => Math.max(1, Math.round(px * k)), f: (px: number) => Math.max(Math.min(px, 11), Math.round(px * k)) }
}

// The square inside a round panel's circle, 12 px in from its rim.
export const squareIn = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)

// ---------------------------------------------------------------- looks

// What a fill is made of: a gradient from its surface down, or lines of an
// ink on white where the panel has no shades.
export type Fill = { top: string; bottom: string; lines: boolean }

export type Theme = {
  look: 'color' | 'ink' | 'high'
  page: string
  muted: string
  card: string
  button: string
  chosen: string
  strong: string
  banner: string
  good: string
  badge: string
  badgeChosen: string
  qr: string
  airTop: string
  airBottom: string
  tick: string
  tickText: string
  band: string
  line: (end: string) => string
  thumb: string
  thumbEdge: string
  swatch: (family: string) => string
  fill: (family: string, busy: boolean) => Fill
}

// A screen: a deep night blue, each kind of work in its own colors, bright
// while the thermostat works and dim while it waits.
const SCREEN_FILLS: Record<string, [string, string, string, string]> = {
  heat: ['#fb923c', '#9a3412', '#6a3618', '#341a0c'],
  cool: ['#38bdf8', '#1e3a8a', '#1c4a6b', '#0f243b'],
  range: ['#34d399', '#065f46', '#1c5a4f', '#0e2e2a'],
  auto: ['#a78bfa', '#4c1d95', '#433670', '#211a3d'],
  dry: ['#facc15', '#92400e', '#5d4a16', '#2d240b'],
  fan: ['#a5b4fc', '#3730a3', '#373c6b', '#1c1f3d'],
  off: ['#475569', '#1e293b', '#334155', '#1a2232'],
}
const SCREEN: Theme = {
  look: 'color',
  page: 'bg-[#0b1222] text-slate-50',
  muted: 'text-slate-400',
  card: 'bg-[#151f36] text-slate-50',
  button: 'bg-[#1b2742] text-slate-100 active:bg-[#2b3b62]',
  chosen: 'bg-slate-50 text-[#0b1222]',
  strong: 'bg-slate-50 text-[#0b1222] active:bg-slate-300',
  banner: 'bg-[#4c1d2a] text-rose-100',
  good: 'bg-[#123b33] text-emerald-100',
  badge: 'bg-[#0b1222]/60 text-slate-50',
  badgeChosen: 'bg-[#0b1222]/80 text-white border-2 border-white',
  qr: 'bg-white',
  airTop: '#14203a',
  airBottom: '#0b1222',
  tick: '#475569',
  tickText: '#94a3b8',
  band: '#ffffff',
  line: (end) => (end === 'lo' ? '#fdba74' : end === 'hi' ? '#7dd3fc' : '#f8fafc'),
  thumb: '#f8fafc',
  thumbEdge: '#0b1222',
  swatch: (family) => (SCREEN_FILLS[family] || SCREEN_FILLS.off)[0],
  fill: (family, busy) => {
    const colors = SCREEN_FILLS[family] || SCREEN_FILLS.off
    return busy ? { top: colors[0], bottom: colors[1], lines: false } : { top: colors[2], bottom: colors[3], lines: false }
  },
}

// Color e-paper: white, each kind of work in its ink, solid while it works
// and in lines of that ink while it waits. No shade between the inks.
const INKS: Record<string, string> = {
  heat: '#ff0000', cool: '#0000ff', range: '#008000', auto: '#008000', dry: '#ffff00', fan: '#0000ff', off: '#000000',
}
const INK: Theme = {
  look: 'ink',
  page: 'bg-white text-black',
  muted: 'text-black',
  card: 'bg-white text-black border-2 border-black',
  button: 'bg-white text-black border-2 border-black',
  chosen: 'bg-black text-white border-2 border-black',
  strong: 'bg-black text-white border-2 border-black',
  banner: 'bg-[#ff0000] text-white',
  good: 'bg-[#008000] text-white',
  badge: 'bg-white text-black border-2 border-black',
  // A white edge, for a number on a solid fill of ink.
  badgeChosen: 'bg-black text-white border-2 border-white',
  qr: 'bg-white border-2 border-black',
  airTop: '#ffffff',
  airBottom: '#ffffff',
  tick: '#000000',
  tickText: '#000000',
  band: '',
  line: (end) => (end === 'lo' ? '#ff0000' : end === 'hi' ? '#0000ff' : '#000000'),
  thumb: '#ffffff',
  thumbEdge: '#000000',
  swatch: (family) => INKS[family] || '#000000',
  fill: (family, busy) => {
    const ink = family === 'dry' && !busy ? '#000000' : INKS[family] || '#000000'
    return { top: ink, bottom: ink, lines: !busy || family === 'off' }
  },
}

// A panel without color: black on white. Solid black while it works, lines
// while it waits.
const HIGH: Theme = {
  ...INK,
  look: 'high',
  banner: 'bg-black text-white',
  good: 'bg-white text-black border-2 border-black',
  line: () => '#000000',
  swatch: () => '#000000',
  fill: (family, busy) => ({ top: '#000000', bottom: '#000000', lines: !busy || family === 'off' }),
}

export function themeFor(app): Theme {
  const contrast = String(app.state.contrast || 'auto')
  if (contrast === 'high' || (contrast === 'auto' && app.frame.color === false)) return HIGH
  return app.frame.paper === true ? INK : SCREEN
}

// ---------------------------------------------------------------- numbers

// "21.5", "70": as many decimals as the step needs.
export function decimalsFor(step: number) {
  if (step >= 1 || step <= 0) return 0
  return step >= 0.1 ? 1 : 2
}
export function shown(value: number | null, decimals: number) {
  if (value === null) return '–'
  return value.toFixed(decimals)
}
// A room's temperature as Home Assistant gives it, one decimal at most.
export const roomText = (value: number | null) => (value === null ? '–' : String(Math.round(value * 10) / 10))

export function clockAt(ms: number, unit: string) {
  const d = new Date(ms)
  const minutes = String(d.getMinutes()).padStart(2, '0')
  if (unit !== '°F') return `${String(d.getHours()).padStart(2, '0')}:${minutes}`
  return `${d.getHours() % 12 || 12}:${minutes} ${d.getHours() < 12 ? 'am' : 'pm'}`
}

// ---------------------------------------------------------------- icons

// Line icons in a 24 px box, drawn in the color of the text around them.
const ICONS: Record<string, string> = {
  heat: 'M12 21a6 6 0 0 0 6-6c0-4-3-6-4-10-1.5 2-2 3.5-1.5 5.5C11 9.5 10 8 10 6.5 7.5 8.5 6 11.5 6 15a6 6 0 0 0 6 6z',
  cool: 'M12 2v20M4 7l16 10M20 7L4 17M9 3.5l3 2.5 3-2.5M9 20.5l3-2.5 3 2.5',
  heat_cool: 'M8 4v16M5 7l3-3 3 3M16 20V4M13 17l3 3 3-3',
  auto: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM8.5 16l3.5-8 3.5 8M9.8 13h4.4',
  dry: 'M12 3s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11z',
  fan_only:
    'M12 10.4a1.6 1.6 0 1 0 0 3.2a1.6 1.6 0 1 0 0-3.2zM12 10.4C11 6 12.5 3 15 3.5c2.4.5 1.5 4.6-1.4 7M13.6 12c4.4-1 7.4.5 6.9 3-.5 2.4-4.6 1.5-7-1.4M12 13.6c1 4.4-.5 7.4-3 6.9-2.4-.5-1.5-4.6 1.4-7M10.4 12C6 13 3 11.5 3.5 9c.5-2.4 4.6-1.5 7 1.4',
  off: 'M12 3v9M6.3 6.8a8 8 0 1 0 11.4 0',
  preset: 'M5 19c0-8 5-13 15-14-1 10-6 15-14 15M5 19l7-7',
  more: 'M9 6l6 6-6 6',
  back: 'M15 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M4.5 12.5l5 5L19.5 7',
  refresh: 'M4 12a8 8 0 0 1 13.7-5.6L20 9M20 4v5h-5M20 12a8 8 0 0 1-13.7 5.6L4 15M4 20v-5h5',
  room: 'M12 3a2.2 2.2 0 0 0-2.2 2.2v8.6a4.2 4.2 0 1 0 4.4 0V5.2A2.2 2.2 0 0 0 12 3zM12 9v7',
  humidity: 'M12 3s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11zM9 15a3 3 0 0 0 3 3',
  offline: 'M2 8.5a15 15 0 0 1 20 0M5.5 12a10 10 0 0 1 13 0M9 15.5a5 5 0 0 1 6 0M12 19h.01M3 3l18 18',
  key: 'M8 11V8a4 4 0 0 1 8 0v3M6 11h12v9H6zM12 14.5v2',
  home: 'M3 11.5L12 4l9 7.5M5.5 10v10h13V10M10 20v-5h4v5',
  waiting: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7v5l3.5 2',
  alert: 'M12 3.5L21.5 20h-19zM12 10v4.5M12 17.5h.01',
}
export function Icon({ name, size, className }: { name: string; size: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`w-[${size}px] h-[${size}px] shrink-0 ${className || ''}`}>
      <path d={ICONS[name] || ICONS.room} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---------------------------------------------------------------- the scale

// Where degrees stand in the field: `hi` at y = `top`, `lo` at y = `bottom`.
export type Scale = { top: number; bottom: number; lo: number; hi: number }
export const yOf = (sc: Scale, value: number) => sc.top + ((sc.hi - value) / (sc.hi - sc.lo)) * (sc.bottom - sc.top)
export const valueAt = (sc: Scale, y: number) => sc.hi - ((y - sc.top) / (sc.bottom - sc.top)) * (sc.hi - sc.lo)

// A scale from `top` to `bottom` px that shows `values` between the room
// kept free above them (`above`, for the number over the highest line) and
// below them (`below`), at least `least` degrees apart so a step is a
// visible move.
export function scaleFor(values: number[], top: number, bottom: number, above: number, below: number, least: number): Scale {
  const known = values.filter((value) => typeof value === 'number' && Number.isFinite(value))
  const most = known.length ? Math.max(...known) : 22
  const fewest = known.length ? Math.min(...known) : 18
  const span = Math.max(least, most - fewest)
  const middle = (most + fewest) / 2
  const innerTop = top + above
  const innerBottom = Math.max(innerTop + 20, bottom - below)
  const perDegree = (innerBottom - innerTop) / span
  return { top, bottom, hi: middle + span / 2 + above / perDegree, lo: middle - span / 2 - below / perDegree }
}

// A line on the scale: one set point, or one end of a range.
export type Mark = { end: 'one' | 'lo' | 'hi'; value: number; caption: string; icon: string; chosen: boolean; below: boolean }

type FieldProps = {
  t: Theme
  z: Sizes
  w: number
  h: number
  round: boolean
  corner: number
  sc: Scale
  room: number | null
  marks: Mark[]
  family: string
  busy: boolean
  unit: string
  decimals: number
  // The number blocks stay inside these rows (a header and a dock drawn over
  // the field keep their own).
  top: number
  bottom: number
  big: number
  quiet: string
  onSet?: (value: number, end: string, phase: 'down' | 'move' | 'up' | 'tap') => void
  fast: boolean
}

// The x range of a row of the field: the whole width, or the circle's chord.
function rowAt(p: FieldProps, y: number, inset: number) {
  if (!p.round) return [inset, p.w - inset]
  const r = Math.min(p.w, p.h) / 2
  const dy = Math.min(r, Math.abs(y - p.h / 2))
  const half = Math.sqrt(Math.max(0, r * r - dy * dy))
  return [p.w / 2 - half + inset, p.w / 2 + half - inset]
}

const round1 = (n: number) => Math.round(n * 10) / 10

// The steps between ticks and between labels, so labels stand apart.
function ticksFor(sc: Scale, unit: string, gap: number) {
  const perDegree = (sc.bottom - sc.top) / (sc.hi - sc.lo)
  const minor = unit === '°F' ? (perDegree >= 7 ? 1 : 2) : perDegree >= 9 ? 1 : 2
  const label = [1, 2, 5, 10, 20].find((each) => each >= minor && each * perDegree >= gap) || 20
  return { minor, label }
}

export function Field(p: FieldProps) {
  const { t, z, w, h, sc } = p
  const parts: any[] = []
  const cx = w / 2
  const r = Math.min(w, h) / 2
  const tickW = z.s(p.round ? 44 : 50)

  // The air.
  if (t.look === 'color') {
    parts.push(
      <linearGradient id="air" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={h}>
        <stop offset="0" stopColor={t.airTop} />
        <stop offset="1" stopColor={t.airBottom} />
      </linearGradient>,
    )
  }
  const air = t.look === 'color' ? 'url(#air)' : t.airTop
  parts.push(p.round ? <circle cx={cx} cy={h / 2} r={r} fill={air} /> : <rect x="0" y="0" width={w} height={h} rx={p.corner} fill={air} />)

  // The room's level, filled to the bottom.
  if (p.room !== null) {
    const fill = t.fill(p.family, p.busy)
    const surface = Math.max(p.round ? h / 2 - r + 2 : p.corner, Math.min(h - (p.round ? 2 : p.corner + 1), yOf(sc, p.room)))
    let shape = ''
    if (p.round) {
      const [left, right] = rowAt(p, surface, 0)
      const large = surface < h / 2 ? 1 : 0
      shape = `M${round1(right)} ${round1(surface)}A${r} ${r} 0 ${large} 1 ${round1(left)} ${round1(surface)}Z`
    } else {
      const c = p.corner
      shape = c
        ? `M0 ${round1(surface)}H${w}V${h - c}A${c} ${c} 0 0 1 ${w - c} ${h}H${c}A${c} ${c} 0 0 1 0 ${h - c}Z`
        : `M0 ${round1(surface)}H${w}V${h}H0Z`
    }
    if (fill.lines) {
      // Lines of the ink, a gap between them: a fill with no shade in it.
      const gap = Math.max(5, z.s(7))
      let lines = ''
      for (let y = surface + 2; y < h - 1; y += gap) {
        const [left, right] = rowAt(p, y, 2)
        if (right - left > 4) lines += `M${round1(left)} ${round1(y)}H${round1(right)}`
      }
      parts.push(<path d={lines} fill="none" stroke={fill.top} strokeWidth={2} />)
      const [left, right] = rowAt(p, surface, 0)
      parts.push(<line x1={left} y1={surface} x2={right} y2={surface} stroke={fill.top} strokeWidth={3} />)
    } else {
      parts.push(
        <linearGradient id="level" gradientUnits="userSpaceOnUse" x1="0" y1={surface} x2="0" y2={h}>
          <stop offset="0" stopColor={fill.top} />
          <stop offset="1" stopColor={fill.bottom} />
        </linearGradient>,
      )
      if (t.look === 'color' && p.busy) {
        // Warmth (or cold) rising off the surface while the thermostat works.
        const rise = z.s(70)
        parts.push(
          <linearGradient id="rise" gradientUnits="userSpaceOnUse" x1="0" y1={surface - rise} x2="0" y2={surface}>
            <stop offset="0" stopColor={fill.top} stopOpacity="0" />
            <stop offset="1" stopColor={fill.top} stopOpacity="0.28" />
          </linearGradient>,
        )
        const [left, right] = rowAt(p, surface - rise / 2, 0)
        parts.push(<rect x={left} y={surface - rise} width={right - left} height={rise} fill="url(#rise)" />)
      }
      parts.push(<path d={shape} fill="url(#level)" />)
    }
  }

  // A range: the band between its two lines.
  const lo = p.marks.find((mark) => mark.end === 'lo')
  const hi = p.marks.find((mark) => mark.end === 'hi')
  if (lo && hi && t.band) {
    const y1 = yOf(sc, hi.value)
    const y2 = yOf(sc, lo.value)
    const [a1, b1] = rowAt(p, y1, 0)
    const [a2, b2] = rowAt(p, y2, 0)
    parts.push(<path d={`M${round1(a1)} ${round1(y1)}H${round1(b1)}L${round1(b2)} ${round1(y2)}H${round1(a2)}Z`} fill={t.band} fillOpacity="0.07" />)
  }

  // Ticks down the right side, along the rim on a round panel.
  const { minor, label } = ticksFor(sc, p.unit, z.s(30))
  const labelSize = Math.max(11, z.s(14))
  let tickPath = ''
  const labels: any[] = []
  for (let v = Math.ceil(sc.lo / minor) * minor; v <= sc.hi; v += minor) {
    const y = yOf(sc, v)
    if (y < 4 || y > h - 4) continue
    const [, right] = rowAt(p, y, z.s(p.round ? 14 : 10))
    if (p.round && Math.abs(y - h / 2) > r * 0.86) continue
    const major = Math.abs(v / label - Math.round(v / label)) < 0.001
    // No label where the room's own number sits.
    const byRoom = p.room !== null && Math.abs(y - yOf(sc, p.room)) < z.s(18)
    tickPath += `M${round1(right - (major ? z.s(16) : z.s(8)))} ${round1(y)}H${round1(right)}`
    if (major && !byRoom) {
      labels.push(
        <text x={round1(right - z.s(22))} y={round1(y + labelSize * 0.35)} fontSize={labelSize} textAnchor="end" fill={t.tickText}>
          {String(Math.round(v))}
        </text>,
      )
    }
  }
  parts.push(<path d={tickPath} fill="none" stroke={t.tick} strokeWidth={t.look === 'color' ? 1.5 : 2} strokeLinecap="round" />)
  parts.push(...labels)

  // The lines and their handles.
  for (const mark of p.marks) {
    const y = round1(yOf(sc, mark.value))
    const [left, right] = rowAt(p, y, p.round ? z.s(16) : 0)
    const end = right - (p.round ? z.s(10) : tickW)
    const color = t.line(mark.end)
    const width = mark.chosen ? z.s(4) : z.s(2)
    // On e-paper a white edge keeps a line seen where it crosses a solid fill.
    if (t.look !== 'color') parts.push(<line x1={left} y1={y} x2={end} y2={y} stroke="#ffffff" strokeWidth={Math.max(2, width) + 4} />)
    parts.push(<line x1={left} y1={y} x2={end} y2={y} stroke={color} strokeWidth={Math.max(2, width)} strokeDasharray={mark.chosen ? '' : `${z.s(10)} ${z.s(7)}`} />)
    const knob = z.s(mark.chosen ? 11 : 8)
    if (t.look !== 'color') parts.push(<circle cx={end} cy={y} r={knob + z.s(3)} fill="#ffffff" />)
    parts.push(<circle cx={end} cy={y} r={knob} fill={mark.chosen ? color : t.thumb} stroke={mark.chosen ? t.thumbEdge : color} strokeWidth={z.s(3)} />)
  }

  const blocks: any[] = []
  // The numbers, each riding on its line: over it, or under it for the low
  // end of a range, turned the other way where the field ends.
  for (const mark of p.marks) {
    const y = yOf(sc, mark.value)
    const size = p.big
    const blockH = Math.round(size * 0.95 + z.s(16) * 1.35 + z.s(14))
    const gap = z.s(8)
    let top = mark.below ? y + gap : y - gap - blockH
    if (top < p.top) top = y + gap
    if (top + blockH > p.bottom) top = y - gap - blockH
    top = Math.round(Math.max(p.top, Math.min(p.bottom - blockH, top)))
    const block = (
      <div className={`flex flex-col rounded-[${z.s(14)}px] px-[${z.s(12)}px] py-[${z.s(6)}px] ${mark.chosen ? t.badgeChosen : t.badge}`}>
        <div className={`flex items-center gap-[${z.s(5)}px] uppercase`}>
          <Icon name={mark.icon} size={z.s(15)} />
          <span className={`text-[${z.f(14)}px] font-semibold tracking-wide`}>{mark.caption}</span>
        </div>
        <div className="flex items-start">
          <span className={`text-[${size}px] font-bold leading-none`}>{shown(mark.value, p.decimals)}</span>
          <span className={`text-[${Math.round(size * 0.42)}px] font-semibold leading-none pt-[${Math.round(size * 0.05)}px]`}>{p.unit || '°'}</span>
        </div>
      </div>
    )
    if (p.round) {
      blocks.push(<div className={`absolute left-0 top-[${top}px] w-[${w}px] flex justify-center`}>{block}</div>)
    } else {
      blocks.push(<div className={`absolute left-[${z.s(14)}px] top-[${top}px]`}>{block}</div>)
    }
  }
  // Nothing to set: the mode in its place.
  if (!p.marks.length && p.quiet) {
    blocks.push(
      <div className={`absolute left-0 top-[${p.top}px] w-[${w}px] h-[${p.bottom - p.top}px] flex items-center justify-center`}>
        <div className={`flex items-center gap-[${z.s(10)}px] rounded-[${z.s(16)}px] px-[${z.s(18)}px] py-[${z.s(10)}px] ${t.badge}`}>
          <span className={`text-[${Math.round(p.big * 0.62)}px] font-bold leading-none`}>{p.quiet}</span>
        </div>
      </div>,
    )
  }

  // The room's own number at its level, beside the ticks, stepping off a
  // set point's line that would run through it.
  if (p.room !== null) {
    const pillH = z.s(30)
    const level = yOf(sc, p.room)
    let y = level - pillH / 2
    for (const mark of p.marks) {
      const line = yOf(sc, mark.value)
      const clear = z.s(mark.chosen ? 14 : 11)
      if (y < line + clear && y + pillH > line - clear) y = level >= line ? line + clear : line - clear - pillH
    }
    y = Math.max(p.top, Math.min(p.bottom - pillH, y))
    const [, right] = rowAt(p, y + pillH / 2, 0)
    const inset = Math.round(w - right + (p.round ? z.s(52) : tickW + z.s(6)))
    blocks.push(
      <div className={`absolute left-0 top-[${Math.round(y)}px] w-[${w}px] flex justify-end pr-[${inset}px]`}>
        <div className={`flex items-center gap-[${z.s(3)}px] rounded-full px-[${z.s(9)}px] py-[${z.s(3)}px] ${t.badge}`}>
          <Icon name="room" size={z.s(15)} />
          <span className={`text-[${z.f(16)}px] font-semibold`}>{`${roomText(p.room)}°`}</span>
        </div>
      </div>,
    )
  }

  // A tap sets the line nearest to it; on a fast panel a finger is followed.
  const at = (e: any) => valueAt(sc, Number(e.localY) || 0)
  const handlers: any = {}
  if (p.onSet && p.marks.length) {
    if (p.fast) {
      handlers.onPointerDown = (e: any) => p.onSet!(at(e), nearest(p, e), 'down')
      handlers.onPointerMove = (e: any) => {
        if (!e.buttons) return false
        p.onSet!(at(e), '', 'move')
      }
      handlers.onPointerUp = (e: any) => p.onSet!(at(e), '', 'up')
    } else {
      handlers.onClick = (e: any) => p.onSet!(at(e), nearest(p, e), 'tap')
    }
  }
  return (
    <div {...handlers} className={`relative w-[${w}px] h-[${h}px]`}>
      <svg viewBox={`0 0 ${w} ${h}`} className={`absolute left-0 top-0 w-[${w}px] h-[${h}px]`}>
        {parts}
      </svg>
      {blocks}
    </div>
  )
}

// The end of a range nearest a tap.
function nearest(p: FieldProps, e: any) {
  const y = Number(e.localY) || 0
  let best = ''
  let distance = Infinity
  for (const mark of p.marks) {
    const d = Math.abs(yOf(p.sc, mark.value) - y)
    if (d < distance) {
      distance = d
      best = mark.end
    }
  }
  return best
}

// ---------------------------------------------------------------- pieces

export function Pill({ t, z, icon, text, onClick, className, size }: { t: Theme; z: Sizes; icon?: string; text: string; onClick?: () => void; className?: string; size?: number }) {
  const px = size || z.s(15)
  return (
    <div onClick={onClick} className={`flex items-center justify-center gap-[${z.s(6)}px] rounded-full px-[${z.s(13)}px] py-[${z.s(7)}px] min-w-0 ${className || t.button}`}>
      {icon ? <Icon name={icon} size={Math.round(px * 1.2)} /> : null}
      {text ? <span className={`text-[${px}px] font-semibold truncate`}>{text}</span> : null}
    </div>
  )
}

// A code a phone can scan, on white, each module a whole number of the
// panel's pixels.
export function Qr({ t, text, side, scale }: { t: Theme; text: string; side: number; scale: number }) {
  const code = frameos.qr(text)
  if (!code) return null
  const modules = code.size + 4
  const each = Math.max(1, Math.floor((side * scale) / modules))
  const drawn = Math.round((each * modules) / scale)
  return (
    <div className={`p-[3px] rounded-[8px] ${t.qr}`}>
      <svg viewBox={`-2 -2 ${modules} ${modules}`} className={`w-[${drawn}px] h-[${drawn}px]`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}
