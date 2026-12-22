// The faces with hands. Each fills the canvas and follows the glass: its
// tracks run round the rounded corners (`at`, `outline`), and what it
// writes sits inside them.
import {
  Backdrop, type Face, type Geo, type Info, Label, Moon, type Pal, Status, arrow, at, baton, box, circle, clockText,
  DAYS, dots, f, leaf, MONTHS, outline, polar, quiet, stroked, strokeWidth, sword, ticks, title, turned, two,
} from './kit'

// Where the hands point, in degrees from 12 o'clock.
function angles(t: Info) {
  const sec = t.seconds ? t.s : 0
  return { hour: ((t.h % 12) + t.min / 60 + sec / 3600) * 30, minute: (t.min + sec / 60) * 6, second: t.s * 6 }
}

// The twelve hours' numbers round a track.
function Numerals(props: { g: Geo; inset: number; size: number; color: string; text: (hour: number) => string | null }) {
  const out: any[] = []
  for (let hour = 1; hour <= 12; hour++) {
    const text = props.text(hour)
    if (!text) continue
    const [x, y] = at(props.g, hour * 30, props.inset)
    out.push(<Label x={x} y={y + props.size * 0.04} size={props.size} color={props.color} text={text} />)
  }
  return <g>{out}</g>
}

// A seconds hand: a line with a tail, and a disc on it where `disc` says.
function Seconds(props: { g: Geo; t: Info; color: string; length: number; width: number; tail?: number; disc?: number; discAt?: number }) {
  const { g, t } = props
  if (!t.seconds) return null
  const deg = angles(t).second
  const [x1, y1] = polar(g.cx, g.cy, -(props.tail || 0), deg)
  const [x2, y2] = polar(g.cx, g.cy, props.length, deg)
  const disc = props.disc ? polar(g.cx, g.cy, props.discAt || props.length, deg) : null
  return (
    <g>
      <line x1={f(x1)} y1={f(y1)} x2={f(x2)} y2={f(y2)} stroke={props.color} strokeWidth={f(props.width)} strokeLinecap="round" />
      {disc && <path d={circle(disc[0], disc[1], props.disc as number)} fill={props.color} />}
      <path d={circle(g.cx, g.cy, props.width * 2.2)} fill={props.color} />
    </g>
  )
}

function Hub(props: { g: Geo; r: number; color: string; dot?: string }) {
  return (
    <g>
      <path d={circle(props.g.cx, props.g.cy, props.r)} fill={props.color} />
      {props.dot && <path d={circle(props.g.cx, props.g.cy, props.r * 0.45)} fill={props.dot} />}
    </g>
  )
}

// A small window with the day of the month, centered on (x, y).
function DateWindow(props: { x: number; y: number; size: number; t: Info; fill: string; ink: string; rim: string }) {
  const w = props.size * 1.5
  const h = props.size * 1.15
  return (
    <g>
      <rect x={f(props.x - w / 2)} y={f(props.y - h / 2)} width={f(w)} height={f(h)} rx={f(h * 0.12)} fill={props.fill} stroke={props.rim} strokeWidth={f(Math.max(1, h * 0.06))} />
      <Label x={props.x} y={props.y + h * 0.03} size={props.size * 0.8} color={props.ink} text={String(props.t.day)} />
    </g>
  )
}

// Two spots for complications, above and below the center (left and right
// of it on a wide panel), `share` of the way to the edge.
function spots(g: Geo, share: number): [number, number][] {
  const d = g.m * share
  return g.W > g.H * 1.7 ? [[g.cx - d * 1.25, g.cy], [g.cx + d * 1.25, g.cy]] : [[g.cx, g.cy - d], [g.cx, g.cy + d]]
}

const classic: Face = {
  id: 'classic',
  name: 'Classic',
  kind: 'analog',
  palettes: [
    { name: 'Ivory', bg: '#f6efdd', bg2: '#e6d9bd', ink: '#1c1b19', dim: '#8d8169', accent: '#b4232c', panel: '#fffaf0' },
    { name: 'Midnight', bg: '#17202e', bg2: '#0c1119', ink: '#eef1f5', dim: '#5d6a7c', accent: '#e8b04b', panel: '#0b0f16' },
    { name: 'Salmon', bg: '#f0b7a0', bg2: '#df9a82', ink: '#24201f', dim: '#86594b', accent: '#1d3f8f', panel: '#fbe5dc' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.03)
    const [top, bottom] = spots(g, 0.42)
    const n = g.S * 0.085
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path strokeLinejoin="round" d={outline(g, e)} fill="none" stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.003))} />
        <path strokeLinejoin="round" d={outline(g, e + g.S * 0.04)} fill="none" stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.003))} />
        <path d={ticks(g, e, g.S * 0.04, 60, (i) => i % 5 !== 0)} stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.004))} />
        <path d={ticks(g, e, g.S * 0.055, 60, (i) => i % 5 === 0)} stroke={p.ink} strokeWidth={f(g.S * 0.012)} />
        <Numerals g={g} inset={e + g.S * 0.115} size={n} color={p.ink} text={(h) => (h === 3 ? null : String(h))} />
        {(() => {
          const [x, y] = at(g, 90, e + g.S * 0.115)
          return <DateWindow x={x - n * 0.2} y={y} size={n * 0.8} t={t} fill={p.panel as string} ink={p.ink} rim={p.dim} />
        })()}
        <Status t={t} x={top[0]} y={top[1] - g.S * 0.02} h={g.S * 0.04} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <Label x={bottom[0]} y={bottom[1]} size={g.S * 0.045} color={p.dim} text={DAYS[t.dow]} />
        <path d={turned(g, a.hour, leaf(g.m * 0.5, g.S * 0.055, g.S * 0.04))} fill={p.ink} />
        <path d={turned(g, a.minute, leaf(g.m * 0.78, g.S * 0.04, g.S * 0.05))} fill={p.ink} />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.86} width={Math.max(1.5, g.S * 0.006)} tail={g.m * 0.18} disc={g.S * 0.018} discAt={-g.m * 0.14} />
        <Hub g={g} r={g.S * 0.02} color={p.ink} dot={p.accent} />
      </g>
    )
  },
}

const railway: Face = {
  id: 'railway',
  name: 'Railway',
  kind: 'analog',
  palettes: [
    { name: 'White', bg: '#fbfbfa', ink: '#111111', dim: '#9a9a9a', accent: '#d6151b' },
    { name: 'Black', bg: '#111111', ink: '#f4f4f4', dim: '#5c5c5c', accent: '#e8251c' },
    { name: 'Yellow', bg: '#f6c600', ink: '#121212', dim: '#6b5800', accent: '#121212' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.035)
    const [top, bottom] = spots(g, 0.45)
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={ticks(g, e, g.S * 0.035, 60, (i) => i % 5 !== 0)} stroke={p.ink} strokeWidth={f(g.S * 0.009)} />
        <path d={ticks(g, e, g.S * 0.11, 60, (i) => i % 5 === 0)} stroke={p.ink} strokeWidth={f(g.S * 0.03)} />
        <Label x={top[0]} y={top[1]} size={g.S * 0.045} color={p.dim} text={`${DAYS[t.dow].slice(0, 3)} ${t.day}`} />
        <Status t={t} x={bottom[0]} y={bottom[1] - g.S * 0.02} h={g.S * 0.04} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <path d={turned(g, a.hour, baton(g.m * 0.56, g.S * 0.06, g.m * 0.14))} fill={p.ink} />
        <path d={turned(g, a.minute, baton(g.m * 0.86, g.S * 0.045, g.m * 0.16))} fill={p.ink} />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.6} width={Math.max(1.5, g.S * 0.01)} tail={g.m * 0.22} disc={g.S * 0.042} />
      </g>
    )
  },
}

const pilot: Face = {
  id: 'pilot',
  name: 'Pilot GMT',
  kind: 'analog',
  palettes: [
    { name: 'Black', bg: '#1d1f22', bg2: '#0c0d0f', ink: '#f2f2ef', dim: '#7d8289', accent: '#ffad1f', accent2: '#e7f3d6' },
    { name: 'Blue', bg: '#18304f', bg2: '#0a1628', ink: '#f2f2ef', dim: '#7389a6', accent: '#ff5f45', accent2: '#e7f3d6' },
    { name: 'Sand', bg: '#d8c9a8', bg2: '#bfae89', ink: '#1b1a17', dim: '#7a6d52', accent: '#a3261b', accent2: '#1b1a17' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.03)
    const n = g.S * 0.1
    const inner = e + g.S * 0.27
    const gmt = (t.utcH + t.utcMin / 60) * 15
    const [top, bottom] = spots(g, 0.3)
    const [tx, ty] = at(g, 0, e + g.S * 0.08)
    const tri = g.S * 0.045
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={ticks(g, e, g.S * 0.03, 60, (i) => i % 5 !== 0)} stroke={p.ink} strokeWidth={f(Math.max(1, g.S * 0.005))} />
        <path d={ticks(g, e, g.S * 0.05, 60, (i) => i % 5 === 0 && i !== 0)} stroke={p.ink} strokeWidth={f(g.S * 0.012)} />
        <path d={`M${f(tx)} ${f(ty + tri * 0.9)}L${f(tx - tri * 0.75)} ${f(ty - tri * 0.5)}H${f(tx + tri * 0.75)}Z`} fill={p.ink} />
        <path d={circle(tx - tri * 1.25, ty - tri * 0.35, tri * 0.17) + circle(tx + tri * 1.25, ty - tri * 0.35, tri * 0.17)} fill={p.ink} />
        <Numerals g={g} inset={e + g.S * 0.12} size={n} color={p.ink} text={(h) => (h === 12 ? null : String(h))} />
        {Array.from({ length: 12 }, (_, i) => {
          const hour = (i + 1) * 2
          const [x, y] = at(g, hour * 15, inner)
          return <Label x={x} y={y} size={g.S * 0.034} color={p.dim} text={String(hour)} />
        })}
        <path d={ticks(g, inner + g.S * 0.04, g.S * 0.015, 24, () => true)} stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.004))} />
        <Status t={t} x={top[0]} y={top[1] - g.S * 0.02} h={g.S * 0.036} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <Label x={bottom[0]} y={bottom[1]} size={g.S * 0.034} color={p.accent} text={`UTC ${two(t.utcH)}:${two(t.utcMin)}`} />
        <path d={turned(g, gmt, arrow(g.m * 0.5, g.S * 0.012, g.S * 0.05))} fill={p.accent} />
        <path d={turned(g, a.hour, sword(g.m * 0.5, g.S * 0.06, g.S * 0.03))} fill={p.accent2 as string} stroke={p.flat ? undefined : p.bg2} strokeWidth="1" />
        <path d={turned(g, a.minute, sword(g.m * 0.8, g.S * 0.045, g.S * 0.04))} fill={p.accent2 as string} stroke={p.flat ? undefined : p.bg2} strokeWidth="1" />
        <Seconds g={g} t={t} color={p.ink} length={g.m * 0.86} width={Math.max(1.5, g.S * 0.006)} tail={g.m * 0.16} />
        <Hub g={g} r={g.S * 0.02} color={p.ink} dot={p.bg2 || p.bg} />
      </g>
    )
  },
}

const diver: Face = {
  id: 'diver',
  name: 'Diver',
  kind: 'analog',
  inkPanel: true,
  palettes: [
    { name: 'Ocean', bg: '#0c2f57', bg2: '#061528', ink: '#ffffff', dim: '#7d97b8', accent: '#ff5a36', accent2: '#0d1a2b', panel: '#e9f6dc' },
    { name: 'Black', bg: '#15171a', bg2: '#070809', ink: '#ffffff', dim: '#6f747b', accent: '#e02b20', accent2: '#0f1012', panel: '#e9f6dc' },
    { name: 'Emerald', bg: '#0f4f37', bg2: '#06281b', ink: '#ffffff', dim: '#7fae98', accent: '#ffcf3d', accent2: '#0b2c1f', panel: '#e9f6dc' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const band = g.S * 0.1
    const mid = band / 2 + Math.max(2, g.S * 0.008)
    const lume = p.flat ? p.ink : p.panel as string
    const e = band + g.S * 0.05
    const [top, bottom] = spots(g, 0.4)
    const [dx, dy] = at(g, 90, e + g.S * 0.04)
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path strokeLinejoin="round" d={outline(g, mid)} fill="none" stroke={p.accent2 as string} strokeWidth={f(band)} />
        <path d={ticks(g, mid - band * 0.35, band * 0.3, 60, (i) => i < 15 && i % 5 !== 0)} stroke={p.ink} strokeWidth={f(Math.max(1, g.S * 0.005))} />
        <path d={ticks(g, mid - band * 0.35, band * 0.45, 60, (i) => i % 5 === 0 && i % 15 !== 0 && i !== 0)} stroke={p.ink} strokeWidth={f(g.S * 0.008)} />
        {[10, 20, 30, 40, 50].map((k) => {
          const [x, y] = at(g, k * 6, mid)
          return k === 10 || k === 20 || k === 40 || k === 50 ? <Label x={x} y={y} size={band * 0.5} color={p.ink} text={String(k)} /> : null
        })}
        {(() => {
          const [x, y] = at(g, 0, mid)
          const s = band * 0.4
          return <path d={`M${f(x)} ${f(y + s)}L${f(x - s)} ${f(y - s * 0.7)}H${f(x + s)}Z`} fill={p.accent} stroke={p.flat ? undefined : p.ink} strokeWidth="1.5" />
        })()}
        {(() => {
          const [x, y] = at(g, 180, mid)
          return <Label x={x} y={y} size={band * 0.5} color={p.ink} text="30" />
        })()}
        <path d={dots(g, e, g.S * 0.026, 12, (i) => i % 3 !== 0)} fill={lume} stroke={p.flat ? undefined : p.ink} strokeWidth="1" />
        <path d={ticks(g, e - g.S * 0.03, g.S * 0.075, 12, (i) => i === 6 || i === 9)} stroke={lume} strokeWidth={f(g.S * 0.035)} />
        {(() => {
          const [x, y] = at(g, 0, e - g.S * 0.025)
          const s = g.S * 0.04
          return <path d={`M${f(x)} ${f(y + s * 1.4)}L${f(x - s)} ${f(y)}H${f(x + s)}Z`} fill={lume} />
        })()}
        <DateWindow x={dx} y={dy} size={g.S * 0.06} t={t} fill="#ffffff" ink="#111111" rim={p.dim} />
        <Status t={t} x={top[0]} y={top[1] - g.S * 0.02} h={g.S * 0.036} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <Label x={bottom[0]} y={bottom[1] - g.S * 0.025} size={g.S * 0.04} color={p.ink} text="DIVER" />
        <Label x={bottom[0]} y={bottom[1] + g.S * 0.025} size={g.S * 0.03} color={p.accent} text="300 m / 1000 ft" />
        <path d={turned(g, a.hour, sword(g.m * 0.48, g.S * 0.075, g.S * 0.04))} fill={lume} stroke={p.flat ? undefined : p.ink} strokeWidth="1.5" />
        <path d={turned(g, a.minute, sword(g.m * 0.74, g.S * 0.05, g.S * 0.05))} fill={lume} stroke={p.flat ? undefined : p.ink} strokeWidth="1.5" />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.76} width={Math.max(1.5, g.S * 0.007)} tail={g.m * 0.16} disc={g.S * 0.025} discAt={g.m * 0.56} />
        <Hub g={g} r={g.S * 0.022} color={p.ink} />
      </g>
    )
  },
}

// A small dial at (x, y): `r` across, its ticks, a hand at `deg`.
function Subdial(props: { x: number; y: number; r: number; deg: number | null; p: Pal; label: string; marks: number; ring: string; ink: string; hand: string }) {
  const { x, y, r } = props
  let d = ''
  for (let i = 0; i < props.marks; i++) {
    const [x1, y1] = polar(x, y, r * 0.78, i * 360 / props.marks)
    const [x2, y2] = polar(x, y, r * 0.92, i * 360 / props.marks)
    d += `M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`
  }
  const hand = props.deg === null ? null : polar(x, y, r * 0.74, props.deg)
  return (
    <g>
      <path d={circle(x, y, r)} fill={props.ring} />
      <path d={d} stroke={props.ink} strokeWidth={f(Math.max(1, r * 0.04))} />
      <Label x={x} y={y + r * 0.42} size={r * 0.24} color={props.ink} text={props.label} />
      {hand && <line x1={f(x)} y1={f(y)} x2={f(hand[0])} y2={f(hand[1])} stroke={props.hand} strokeWidth={f(Math.max(1.5, r * 0.07))} strokeLinecap="round" />}
      <path d={circle(x, y, r * 0.08)} fill={props.hand} />
    </g>
  )
}

const racing: Face = {
  id: 'racing',
  name: 'Racing chronograph',
  kind: 'analog',
  palettes: [
    { name: 'Panda', bg: '#f2f1ed', ink: '#121212', dim: '#8b8b86', accent: '#d81f1f', panel: '#1b1b1d', accent2: '#ffffff' },
    { name: 'Reverse panda', bg: '#151517', ink: '#f2f2f2', dim: '#6a6a70', accent: '#ff3b2f', panel: '#ecebe6', accent2: '#121212' },
    { name: 'Gulf', bg: '#8ec5e6', ink: '#13202b', dim: '#4d6f86', accent: '#ff7a1a', panel: '#13202b', accent2: '#ffffff' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.03)
    const wide = g.W > g.H * 1.15
    const d = g.m * 0.42
    const sr = Math.min(g.m * 0.26, wide ? g.W * 0.12 : g.W * 0.15)
    const sub = (x: number, y: number, deg: number | null, label: string, marks: number) => (
      <Subdial x={x} y={y} r={sr} deg={deg} p={p} label={label} marks={marks} ring={p.panel as string} ink={p.accent2 as string} hand={p.accent} />
    )
    const left: [number, number] = [g.cx - d * (wide ? 1.2 : 1), g.cy]
    const right: [number, number] = [g.cx + d * (wide ? 1.2 : 1), g.cy]
    const low: [number, number] = [g.cx, g.cy + d * (wide ? 0.95 : 1)]
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={ticks(g, e, g.S * 0.03, 60, (i) => i % 5 !== 0)} stroke={p.ink} strokeWidth={f(Math.max(1, g.S * 0.004))} />
        <path d={ticks(g, e, g.S * 0.1, 60, (i) => i % 5 === 0 && i % 15 !== 0)} stroke={p.ink} strokeWidth={f(g.S * 0.014)} />
        <Numerals g={g} inset={e + g.S * 0.07} size={g.S * 0.1} color={p.ink} text={(h) => (h % 3 === 0 ? (h === 12 ? '12' : null) : null)} />
        {sub(left[0], left[1], t.seconds ? t.s * 6 : null, 'SEC', 12)}
        {sub(right[0], right[1], t.battery === undefined ? (t.h * 60 + t.min) / 4 : t.battery * 3.6, t.battery === undefined ? '24 H' : 'BATT', 10)}
        {sub(low[0], low[1], t.dow * 360 / 7, DAYS[t.dow].slice(0, 3), 7)}
        <Label x={g.cx} y={g.cy - d * 0.72} size={g.S * 0.04} color={p.ink} text="CHRONOGRAPH" />
        <Status t={t} x={g.cx} y={g.cy - d * 0.42 - g.S * 0.018} h={g.S * 0.034} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" percent={false} />
        <path d={turned(g, a.hour, baton(g.m * 0.52, g.S * 0.04, g.S * 0.03))} fill={p.ink} />
        <path d={turned(g, a.minute, baton(g.m * 0.84, g.S * 0.03, g.S * 0.04))} fill={p.ink} />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.9} width={Math.max(1.5, g.S * 0.006)} tail={g.m * 0.2} />
        <Hub g={g} r={g.S * 0.02} color={p.ink} dot={p.accent} />
      </g>
    )
  },
}

const bauhaus: Face = {
  id: 'bauhaus',
  name: 'Bauhaus',
  kind: 'analog',
  inkPanel: true,
  palettes: [
    { name: 'Primary', bg: '#f3efe6', ink: '#1b1b1b', dim: '#a19c90', accent: '#e23d28', accent2: '#f2b705', panel: '#1f4fa8' },
    { name: 'Graphite', bg: '#2a2a2c', ink: '#f3efe6', dim: '#6f6c66', accent: '#ff5a3c', accent2: '#ffc93c', panel: '#4b7bd6' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.04)
    const [top, bottom] = spots(g, 0.4)
    const s = g.S * 0.06
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={ticks(g, e, g.S * 0.025, 60, (i) => i % 5 !== 0)} stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.0035))} />
        <path d={ticks(g, e, g.S * 0.045, 60, (i) => i % 5 === 0)} stroke={p.ink} strokeWidth={f(Math.max(1.5, g.S * 0.006))} />
        <Numerals g={g} inset={e + g.S * 0.085} size={g.S * 0.05} color={p.ink} text={(h) => String(h)} />
        <path d={circle(top[0], top[1], s)} fill={p.accent} />
        <Label x={top[0]} y={top[1] + s * 0.05} size={s * 0.95} color="#ffffff" text={String(t.day)} />
        <path d={box(bottom[0] - s * 1.6, bottom[1] - s * 0.55, s * 1.1, s * 1.1)} fill={p.panel as string} />
        <path d={`M${f(bottom[0] + s * 0.5)} ${f(bottom[1] + s * 0.55)}L${f(bottom[0] + s * 1.6)} ${f(bottom[1] + s * 0.55)}L${f(bottom[0] + s * 1.05)} ${f(bottom[1] - s * 0.55)}Z`} fill={p.accent2 as string} />
        <Label x={bottom[0] - s * 1.05} y={bottom[1] + s * 0.03} size={s * 0.6} color="#ffffff" text={DAYS[t.dow].slice(0, 2)} />
        <Status t={t} x={g.cx} y={g.H - Math.max(g.safe, e) - g.S * 0.14} h={g.S * 0.032} color={p.dim} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <path d={turned(g, a.hour, baton(g.m * 0.5, g.S * 0.022, g.S * 0.04))} fill={p.ink} />
        <path d={turned(g, a.minute, baton(g.m * 0.8, g.S * 0.016, g.S * 0.05))} fill={p.ink} />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.86} width={Math.max(1.2, g.S * 0.005)} tail={g.m * 0.16} />
      </g>
    )
  },
}

const blueprint: Face = {
  id: 'blueprint',
  name: 'Blueprint',
  kind: 'analog',
  palettes: [
    { name: 'Blueprint', bg: '#164a8c', bg2: '#0f3769', ink: '#f4f8ff', dim: '#6f94c7', accent: '#ffd24a' },
    { name: 'Graph paper', bg: '#fbfbf6', ink: '#23364f', dim: '#b9cbe0', accent: '#e0452b' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const step = g.S / 20
    let grid = ''
    for (let x = step / 2; x < g.W; x += step) grid += `M${f(x)} 0V${g.H}`
    for (let y = step / 2; y < g.H; y += step) grid += `M0 ${f(y)}H${g.W}`
    const e = Math.max(10, g.S * 0.07)
    const thin = Math.max(1, g.S * 0.003)
    const sw = Math.max(1.2, g.S * 0.005)
    const [hx, hy] = polar(g.cx, g.cy, g.m * 0.5, a.hour)
    const yDim = g.H - Math.max(g.safe, g.S * 0.04) - g.S * 0.06
    const span = g.W - 2 * Math.max(g.safe + g.S * 0.04, g.S * 0.08)
    const x0 = g.cx - span / 2
    const x1 = g.cx + span / 2
    return (
      <g>
        <Backdrop g={g} p={p} />
        {!quiet(p) && <path d={grid} stroke={p.dim} strokeWidth={f(thin)} opacity="0.55" />}
        <path strokeLinejoin="round" d={outline(g, e)} fill="none" stroke={p.ink} strokeWidth={f(thin)} strokeDasharray={`${f(g.S * 0.03)} ${f(g.S * 0.015)}`} />
        <path d={`M${f(g.cx)} ${f(e)}V${f(g.H - e)}M${f(e)} ${f(g.cy)}H${f(g.W - e)}`} stroke={p.ink} strokeWidth={f(thin)} strokeDasharray={`${f(g.S * 0.05)} ${f(g.S * 0.012)} ${f(g.S * 0.01)} ${f(g.S * 0.012)}`} opacity="0.7" />
        <path d={ticks(g, e, g.S * 0.05, 12, () => true)} stroke={p.ink} strokeWidth={f(sw)} />
        <Numerals g={g} inset={e + g.S * 0.095} size={g.S * 0.04} color={p.ink} text={(h) => (h === 6 ? null : `${h * 30}\u00b0`)} />
        <path d={turned(g, a.hour, baton(g.m * 0.5, g.S * 0.035, g.S * 0.03))} fill="none" stroke={p.ink} strokeWidth={f(sw)} />
        <path d={turned(g, a.minute, baton(g.m * 0.78, g.S * 0.025, g.S * 0.04))} fill="none" stroke={p.ink} strokeWidth={f(sw)} />
        <Label x={hx + (hx > g.cx ? 1 : -1) * g.S * 0.07} y={hy - g.S * 0.04} size={g.S * 0.032} color={p.accent} text={`\u03b8 ${a.hour.toFixed(1)}\u00b0`} />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.84} width={Math.max(1, g.S * 0.004)} />
        <path d={circle(g.cx, g.cy, g.S * 0.025)} fill="none" stroke={p.ink} strokeWidth={f(sw)} />
        <path d={`M${f(x0)} ${f(yDim - g.S * 0.025)}V${f(yDim + g.S * 0.025)}M${f(x1)} ${f(yDim - g.S * 0.025)}V${f(yDim + g.S * 0.025)}` +
          `M${f(x0)} ${f(yDim)}H${f(g.cx - g.S * 0.13)}M${f(g.cx + g.S * 0.13)} ${f(yDim)}H${f(x1)}` +
          `M${f(x0 + g.S * 0.03)} ${f(yDim - g.S * 0.015)}L${f(x0)} ${f(yDim)}L${f(x0 + g.S * 0.03)} ${f(yDim + g.S * 0.015)}` +
          `M${f(x1 - g.S * 0.03)} ${f(yDim - g.S * 0.015)}L${f(x1)} ${f(yDim)}L${f(x1 - g.S * 0.03)} ${f(yDim + g.S * 0.015)}`} fill="none" stroke={p.ink} strokeWidth={f(thin)} />
        <Label x={g.cx} y={yDim} size={g.S * 0.034} color={p.ink} text={`${two(t.day)}.${two(t.month + 1)}.${t.year}`} />
        <Status t={t} x={g.cx} y={Math.max(g.safe, g.S * 0.04) + g.S * 0.05} h={g.S * 0.034} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

const KIDS = ['#ff595e', '#ff924c', '#ffca3a', '#c5ca30', '#8ac926', '#52a675', '#1982c4', '#4267ac', '#6a4c93', '#b5179e', '#f72585', '#ff7096']

const kids: Face = {
  id: 'kids',
  name: 'Kids',
  kind: 'analog',
  palettes: [
    { name: 'Sky', bg: '#8fd8ff', bg2: '#d7f1ff', ink: '#ffffff', dim: '#2a5d84', accent: '#ff4f7b', accent2: '#ffd23f' },
    { name: 'Candy', bg: '#ffc2dc', bg2: '#ffe7f1', ink: '#ffffff', dim: '#8a3a63', accent: '#3a86ff', accent2: '#ffd23f' },
    { name: 'Night', bg: '#1d2a5b', bg2: '#0d1430', ink: '#ffffff', dim: '#a8b8ff', accent: '#ffd23f', accent2: '#ffd23f' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.035)
    const bubble = g.S * 0.058
    const inset = e + g.S * 0.075 + bubble
    const ink = p.flat ? '#000000' : null
    const sun = g.S * 0.06
    return (
      <g>
        <Backdrop g={g} p={p} />
        {Array.from({ length: 12 }, (_, i) => {
          const k = (i + 1) * 5 % 60
          const [x, y] = at(g, k * 6, e + g.S * 0.025)
          return <Label x={x} y={y} size={g.S * 0.03} color={p.dim} text={two(k)} />
        })}
        {Array.from({ length: 12 }, (_, i) => {
          const hour = i + 1
          const [x, y] = at(g, hour * 30, inset)
          return (
            <g>
              <path d={circle(x, y, bubble)} fill={ink ? '#ffffff' : KIDS[i]} stroke={ink || undefined} strokeWidth={ink ? 2 : undefined} />
              <Label x={x} y={y + bubble * 0.06} size={bubble * 1.15} color={ink || p.ink} text={String(hour)} />
            </g>
          )
        })}
        <Label x={g.cx} y={g.cy + g.m * 0.42} size={g.S * 0.065} color={p.dim} text={title(DAYS[t.dow])} />
        <Status t={t} x={g.cx} y={g.cy - g.m * 0.45} h={g.S * 0.04} color={p.dim} dim={p.flat ? p.dim : '#ffffff'} low={p.accent} flat={p.flat} align="center" />
        <path d={turned(g, a.hour, baton(g.m * 0.44, g.S * 0.065, 0))} fill={p.flat ? '#000000' : '#ff924c'} stroke={p.flat ? undefined : '#ffffff'} strokeWidth="2" strokeLinejoin="round" />
        <path d={turned(g, a.minute, baton(g.m * 0.7, g.S * 0.045, 0))} fill={p.flat ? '#000000' : '#1982c4'} stroke={p.flat ? undefined : '#ffffff'} strokeWidth="2" strokeLinejoin="round" />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.76} width={Math.max(1.5, g.S * 0.007)} disc={g.S * 0.02} />
        <path d={circle(g.cx, g.cy, sun)} fill={p.flat ? '#ffffff' : p.accent2 as string} stroke={p.flat ? '#000000' : '#ffffff'} strokeWidth="2" />
        <path d={circle(g.cx - sun * 0.35, g.cy - sun * 0.2, sun * 0.12) + circle(g.cx + sun * 0.35, g.cy - sun * 0.2, sun * 0.12)} fill="#2b2b2b" />
        <path d={`M${f(g.cx - sun * 0.45)} ${f(g.cy + sun * 0.15)}Q${f(g.cx)} ${f(g.cy + sun * 0.65)} ${f(g.cx + sun * 0.45)} ${f(g.cy + sun * 0.15)}`} fill="none" stroke="#2b2b2b" strokeWidth={f(Math.max(1.5, sun * 0.1))} strokeLinecap="round" />
      </g>
    )
  },
}

// Stars that stay where they are, in a w by h box from y0 down: a hash of
// their number.
export function stars(w: number, h: number, count: number, seed: number, size: number, y0 = 0): string {
  let d = ''
  for (let i = 0; i < count; i++) {
    const a = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453
    const b = Math.sin(i * 269.5 + seed * 183.3) * 43758.5453
    d += circle((a - Math.floor(a)) * w, y0 + (b - Math.floor(b)) * h, size * (0.5 + ((i * 7) % 5) / 8))
  }
  return d
}

const space: Face = {
  id: 'space',
  name: 'Space',
  kind: 'analog',
  palettes: [
    { name: 'Deep space', bg: '#050816', bg2: '#141b45', ink: '#e8ecff', dim: '#4b5590', accent: '#7ee0ff', accent2: '#ffb347' },
    { name: 'Nebula', bg: '#1a0730', bg2: '#3b0f4f', ink: '#ffe9fb', dim: '#7b4d93', accent: '#ff7ad9', accent2: '#ffd36e' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const orbitH = g.m * 0.42
    const e = Math.max(8, g.S * 0.07)
    const [px, py] = polar(g.cx, g.cy, orbitH, a.hour)
    const [mx, my] = at(g, a.minute, e)
    const planet = g.S * 0.045
    const sat = at(g, a.second, Math.max(4, g.S * 0.025))
    const corner = Math.max(g.safe, g.S * 0.05)
    return (
      <g>
        <Backdrop g={g} p={p} />
        {!quiet(p) && <path d={stars(g.W, g.H, 70, 1, g.S * 0.004)} fill={p.ink} opacity="0.55" />}
        {!quiet(p) && <path d={stars(g.W, g.H, 18, 2, g.S * 0.007)} fill={p.ink} />}
        {!quiet(p) && (
          <defs>
            <radialGradient id="sun" gradientUnits="userSpaceOnUse" cx={g.cx} cy={g.cy} r={f(g.S * 0.16)}>
              <stop offset="0" stopColor="#fff6c7" />
              <stop offset="0.35" stopColor={p.accent2 as string} />
              <stop offset="1" stopColor={p.bg} stopOpacity="0" />
            </radialGradient>
          </defs>
        )}
        <path d={circle(g.cx, g.cy, orbitH)} fill="none" stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.003))} strokeDasharray={`${f(g.S * 0.012)} ${f(g.S * 0.012)}`} />
        <path strokeLinejoin="round" d={outline(g, e)} fill="none" stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.003))} strokeDasharray={`${f(g.S * 0.012)} ${f(g.S * 0.012)}`} />
        <path d={dots(g, e, g.S * 0.007, 12, () => true)} fill={p.dim} />
        {!quiet(p) && <path d={circle(g.cx, g.cy, g.S * 0.16)} fill="url(#sun)" />}
        <path d={circle(g.cx, g.cy, g.S * 0.05)} fill={p.flat ? '#000000' : '#fff3b0'} />
        <path d={circle(px, py, planet)} fill={p.accent} />
        <path d={`M${f(px - planet * 1.9)} ${f(py + planet * 0.35)}Q${f(px)} ${f(py - planet * 0.35)} ${f(px + planet * 1.9)} ${f(py - planet * 0.35)}`} fill="none" stroke={p.ink} strokeWidth={f(Math.max(1.2, planet * 0.16))} strokeLinecap="round" />
        <path d={circle(mx, my, g.S * 0.022)} fill={p.ink} />
        {t.seconds && <path d={box(sat[0] - g.S * 0.008, sat[1] - g.S * 0.008, g.S * 0.016, g.S * 0.016)} fill={p.accent2 as string} />}
        <Moon x={corner + g.S * 0.05} y={corner + g.S * 0.05} r={g.S * 0.04} phase={t.moon} lit={p.ink} dark={p.dim} />
        <Status t={t} x={g.W - corner} y={corner + g.S * 0.032} h={g.S * 0.036} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="right" percent={false} />
        <Label x={g.cx} y={g.cy + g.m * 0.62} size={g.S * 0.075} color={p.ink} text={clockText(t)} />
        <Label x={g.cx} y={g.cy + g.m * 0.74} size={g.S * 0.032} color={p.accent} text={`${DAYS[t.dow].slice(0, 3)} ${t.day} ${MONTHS[t.month].slice(0, 3)}  \u00b7  UTC ${two(t.utcH)}:${two(t.utcMin)}`} />
      </g>
    )
  },
}

const deco: Face = {
  id: 'deco',
  name: 'Art deco',
  kind: 'analog',
  palettes: [
    { name: 'Gold', bg: '#16130e', bg2: '#0a0806', ink: '#d9b45a', dim: '#5e4c2a', accent: '#f6e7b8', panel: '#1f1a12' },
    { name: 'Emerald', bg: '#0d2a22', bg2: '#061611', ink: '#e3c26b', dim: '#2f5a4b', accent: '#f6e7b8', panel: '#0f3128' },
    { name: 'Ivory', bg: '#efe6d2', bg2: '#ddd0b3', ink: '#1d1a14', dim: '#b9a77f', accent: '#8a6a1f', panel: '#f7f0e0' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.03)
    let rays = ''
    const far = Math.hypot(g.W, g.H)
    for (let i = 0; i < 36; i++) {
      const [x1, y1] = polar(g.cx, g.cy, g.S * 0.1, i * 10)
      const [x2, y2] = polar(g.cx, g.cy, far, i * 10)
      rays += `M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`
    }
    const roman = ['', 'I', 'II', 'III', 'IIII', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII']
    const [top, bottom] = spots(g, 0.4)
    return (
      <g>
        <Backdrop g={g} p={p} />
        {!quiet(p) && <path d={rays} stroke={p.dim} strokeWidth={f(Math.max(1, g.S * 0.004))} opacity="0.6" />}
        <path strokeLinejoin="round" d={outline(g, e)} fill="none" stroke={p.ink} strokeWidth={f(Math.max(1.5, g.S * 0.006))} />
        <path strokeLinejoin="round" d={outline(g, e + g.S * 0.02)} fill="none" stroke={p.ink} strokeWidth={f(Math.max(1, g.S * 0.003))} />
        <path d={ticks(g, e + g.S * 0.02, g.S * 0.025, 60, (i) => i % 5 !== 0)} stroke={p.ink} strokeWidth={f(Math.max(1, g.S * 0.003))} />
        <path strokeLinejoin="round" d={outline(g, e + g.S * 0.17)} fill={p.flat ? 'none' : p.panel} stroke={p.ink} strokeWidth={f(Math.max(1, g.S * 0.003))} opacity={p.flat ? undefined : 0.85} />
        <Numerals g={g} inset={e + g.S * 0.095} size={g.S * 0.065} color={p.ink} text={(h) => roman[h]} />
        <Label x={top[0]} y={top[1]} size={g.S * 0.04} color={p.accent} text={title(DAYS[t.dow])} />
        <Label x={bottom[0]} y={bottom[1] - g.S * 0.02} size={g.S * 0.034} color={p.ink} text={`${t.day} ${title(MONTHS[t.month])}`} />
        <Status t={t} x={bottom[0]} y={bottom[1] + g.S * 0.025} h={g.S * 0.03} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <path d={turned(g, a.hour, leaf(g.m * 0.48, g.S * 0.05, g.S * 0.05))} fill={p.ink} stroke={p.flat ? undefined : p.accent} strokeWidth="1" />
        <path d={turned(g, a.minute, leaf(g.m * 0.76, g.S * 0.035, g.S * 0.06))} fill={p.ink} stroke={p.flat ? undefined : p.accent} strokeWidth="1" />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.8} width={Math.max(1, g.S * 0.004)} tail={g.m * 0.14} />
        <Hub g={g} r={g.S * 0.025} color={p.ink} dot={p.bg} />
      </g>
    )
  },
}

const field: Face = {
  id: 'field',
  name: 'Field',
  kind: 'analog',
  palettes: [
    { name: 'Olive', bg: '#3a4429', bg2: '#232a18', ink: '#f2ead2', dim: '#9d987b', accent: '#ef7a2f', accent2: '#d8ebc3' },
    { name: 'Black', bg: '#18191a', bg2: '#0b0b0c', ink: '#f1efe8', dim: '#7c7c78', accent: '#ef7a2f', accent2: '#d8ebc3' },
    { name: 'Khaki', bg: '#c9b98f', bg2: '#ad9c72', ink: '#1f1c14', dim: '#6c6148', accent: '#9c2a1a', accent2: '#1f1c14' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(6, g.S * 0.03)
    const [top, bottom] = spots(g, 0.36)
    const w = g.S * 0.22
    const h = g.S * 0.075
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={ticks(g, e, g.S * 0.025, 60, (i) => i % 5 !== 0)} stroke={p.ink} strokeWidth={f(Math.max(1, g.S * 0.005))} />
        <path d={ticks(g, e, g.S * 0.045, 60, (i) => i % 5 === 0)} stroke={p.ink} strokeWidth={f(g.S * 0.014)} />
        <Numerals g={g} inset={e + g.S * 0.11} size={g.S * 0.1} color={p.ink} text={(h) => String(h)} />
        <Numerals g={g} inset={e + g.S * 0.205} size={g.S * 0.034} color={p.dim} text={(h) => String(h + 12)} />
        <Status t={t} x={top[0]} y={top[1] - g.S * 0.02} h={g.S * 0.036} color={p.ink} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <rect x={f(bottom[0] - w / 2)} y={f(bottom[1] - h / 2)} width={f(w)} height={f(h)} rx={f(h * 0.15)} fill={p.flat ? '#ffffff' : '#000000'} fillOpacity={p.flat ? undefined : 0.33} stroke={p.dim} strokeWidth="1.5" />
        <Label x={bottom[0]} y={bottom[1] + h * 0.04} size={h * 0.6} color={p.ink} text={`${DAYS[t.dow].slice(0, 3)} ${t.day}`} />
        <path d={turned(g, a.hour, arrow(g.m * 0.5, g.S * 0.04, g.S * 0.08))} fill={p.accent2 as string} stroke={p.flat ? undefined : '#000000'} strokeOpacity="0.5" strokeWidth="1" />
        <path d={turned(g, a.minute, sword(g.m * 0.8, g.S * 0.045, g.S * 0.04))} fill={p.accent2 as string} stroke={p.flat ? undefined : '#000000'} strokeOpacity="0.5" strokeWidth="1" />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.86} width={Math.max(1.5, g.S * 0.006)} tail={g.m * 0.16} />
        <Hub g={g} r={g.S * 0.02} color={p.ink} dot={p.accent} />
      </g>
    )
  },
}

const minimal: Face = {
  id: 'minimal',
  name: 'Minimal',
  kind: 'analog',
  palettes: [
    { name: 'Dark', bg: '#0b0b0c', ink: '#f5f5f7', dim: '#48484a', accent: '#ff9f0a' },
    { name: 'Light', bg: '#f2f2f0', ink: '#1c1c1e', dim: '#b8b8b5', accent: '#ff3b30' },
    { name: 'Sand', bg: '#e3d5bd', ink: '#2c2620', dim: '#a8977c', accent: '#2f6f6a' },
  ],
  draw(g, t, p) {
    const a = angles(t)
    const e = Math.max(8, g.S * 0.05)
    const [top, bottom] = spots(g, 0.4)
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={dots(g, e, g.S * 0.007, 60, (i) => i % 5 !== 0)} fill={p.dim} />
        <path d={ticks(g, e - g.S * 0.015, g.S * 0.04, 12, () => true)} stroke={p.ink} strokeWidth={f(Math.max(2, g.S * 0.009))} strokeLinecap="round" />
        <Label x={top[0]} y={top[1]} size={g.S * 0.042} color={p.dim} text={`${DAYS[t.dow].slice(0, 3)} ${t.day}`} />
        <Status t={t} x={bottom[0]} y={bottom[1] - g.S * 0.017} h={g.S * 0.034} color={p.dim} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
        <path d={turned(g, a.hour, baton(g.m * 0.5, g.S * 0.024, g.S * 0.02))} fill={p.ink} />
        <path d={turned(g, a.minute, baton(g.m * 0.82, g.S * 0.016, g.S * 0.02))} fill={p.ink} />
        <Seconds g={g} t={t} color={p.accent} length={g.m * 0.88} width={Math.max(1.2, g.S * 0.005)} tail={g.m * 0.12} />
        <path d={circle(g.cx, g.cy, g.S * 0.01)} fill={p.bg} />
      </g>
    )
  },
}

// The day as a dial: noon at the top, midnight at the bottom, the sun or the
// moon where the hour is, the sky above the horizon and the night under it.
const daynight: Face = {
  id: 'daynight',
  name: 'Day and night',
  kind: 'analog',
  palettes: [
    { name: 'Sky', bg: '#4fa3e0', bg2: '#0c1838', ink: '#ffffff', dim: '#9fb6d8', accent: '#ffd23f', accent2: '#e9eef7' },
    { name: 'Dusk', bg: '#ff9a62', bg2: '#21114a', ink: '#ffffff', dim: '#c9a7c9', accent: '#ffe066', accent2: '#e9eef7' },
  ],
  draw(g, t, p) {
    const e = Math.max(6, g.S * 0.03)
    const deg = (t.h + t.min / 60) * 15 + 180
    const day = t.h >= 6 && t.h < 18
    const [bx, by] = at(g, deg, e + g.S * 0.13)
    const corner = Math.max(g.safe, g.S * 0.04)
    const digits = g.S * 0.15
    const text = clockText(t)
    const width = strokeWidth(text, digits)
    return (
      <g>
        {quiet(p) ? <rect width={g.W} height={g.H} fill={p.bg} /> : (
          <g>
            <defs>
              <linearGradient id="sky" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={g.H}>
                <stop offset="0" stopColor={p.bg} />
                <stop offset="0.5" stopColor={p.bg} stopOpacity="0.85" />
                <stop offset="0.5" stopColor={p.bg2 as string} />
                <stop offset="1" stopColor="#03050d" />
              </linearGradient>
            </defs>
            <rect width={g.W} height={g.H} fill="url(#sky)" />
            <path d={stars(g.W, g.H / 2, 30, 3, g.S * 0.004, g.H / 2)} fill="#ffffff" opacity="0.7" />
          </g>
        )}
        <path d={`M0 ${f(g.cy)}H${g.W}`} stroke={p.flat ? '#000000' : p.ink} strokeWidth={f(Math.max(1, g.S * 0.004))} opacity="0.7" />
        <path d={ticks(g, e, g.S * 0.03, 24, (i) => i % 3 !== 0)} stroke={p.flat ? '#000000' : p.ink} strokeWidth={f(Math.max(1, g.S * 0.005))} opacity="0.8" />
        {Array.from({ length: 8 }, (_, i) => {
          const hour = i * 3
          const [x, y] = at(g, hour * 15 + 180, e + g.S * 0.05)
          return <Label x={x} y={y} size={g.S * 0.045} color={p.flat ? '#000000' : p.ink} text={String(hour)} />
        })}
        {day ? (
          <g>
            <path d={circle(bx, by, g.S * 0.07)} fill={p.flat ? '#000000' : p.accent} opacity={p.flat ? undefined : 0.3} />
            <path d={circle(bx, by, g.S * 0.045)} fill={p.flat ? '#000000' : p.accent} />
          </g>
        ) : (
          <Moon x={bx} y={by} r={g.S * 0.045} phase={t.moon} lit={p.flat ? '#000000' : p.accent2 as string} dark={p.flat ? '#ffffff' : '#2a3352'} />
        )}
        <path d={stroked(text, g.cx - width / 2, g.cy - digits - g.S * 0.03, digits)} fill="none" stroke={p.flat ? '#000000' : p.ink} strokeWidth={f(digits * 0.09)} strokeLinecap="round" strokeLinejoin="round" />
        <Label x={g.cx} y={g.cy + g.S * 0.07} size={g.S * 0.045} color={p.flat ? '#000000' : p.ink} text={`${title(DAYS[t.dow])} ${t.day} ${title(MONTHS[t.month])}`} />
        <Status t={t} x={g.cx} y={g.H - corner - g.S * 0.16} h={g.S * 0.036} color={p.flat ? '#000000' : p.ink} dim={p.flat ? '#000000' : p.dim} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

export const ANALOG: Face[] = [classic, railway, pilot, diver, racing, field, bauhaus, minimal, deco, blueprint, kids, space, daynight]
