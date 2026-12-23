// The faces with numbers. Their digits are shapes (seven segments, a dot
// matrix, strokes), so they look the same on every frame, and what they
// write keeps in from the glass's rounded corners (`pad`).
import {
  Backdrop, type Face, type Geo, type Info, Label, Moon, type Pal, Progress, Status, box, circle, clockText, corner, DAYS, f,
  fitted, hourOf, inWords, matrix, mix, matrixWidth, MONTHS, outline, quiet, segments, segWidth, stroked, strokeWidth, title, two,
} from './kit'
import { stars } from './analog'

// How far in from every edge a face's words and numbers keep.
function padOf(g: Geo): number {
  return Math.max(g.safe, g.S * 0.05)
}

function hhmm(t: Info): string {
  const h = hourOf(t)
  return (t.h24 || h >= 10 ? two(h) : ' ' + h) + ':' + two(t.min)
}

// Seven segments of `text`, as big as fit `w` by `h` (a digit 0.56 as wide
// as tall), centered on (cx, cy): the lit ones, and the unlit ones dimmed
// where `ghost` is a color.
function Segs(props: { text: string; cx: number; cy: number; w: number; h: number; color: string; ghost?: string; lean?: number; thick?: number }) {
  const unit = segWidth(props.text, 1, 0.2)
  const dw = Math.min(props.w / unit, props.h * 0.56)
  const dh = dw / 0.56
  const t = dw * (props.thick || 0.2)
  const width = segWidth(props.text, dw, dw * 0.2)
  const s = segments(props.text, props.cx - width / 2 - dh * (props.lean || 0) / 2, props.cy - dh / 2, dw, dh, t, dw * 0.2, props.lean || 0)
  return (
    <g>
      {props.ghost && <path d={s.off} fill={props.ghost} />}
      <path d={s.on} fill={props.color} />
    </g>
  )
}

// Dot matrix text centered on (cx, cy), as big as fits `w` (and `pitch` at most).
function Dots(props: { text: string; cx: number; cy: number; w: number; pitch: number; color: string; ghost?: string; round?: boolean; size?: number; glow?: boolean; anchor?: 'start' | 'middle' }) {
  const pitch = Math.min(props.pitch, props.w / Math.max(1, matrixWidth(props.text, 1)))
  const width = matrixWidth(props.text, pitch)
  const x = props.anchor === 'start' ? props.cx : props.cx - width / 2
  const m = matrix(props.text, x, props.cy - pitch * 3.5, pitch, pitch * (props.size || 0.82), props.round, !!props.ghost)
  return (
    <g>
      {props.ghost && <path d={m.off} fill={props.ghost} />}
      {props.glow && <path d={matrix(props.text, x, props.cy - pitch * 3.5, pitch, pitch * 1.5, true).on} fill={props.color} opacity="0.22" />}
      <path d={m.on} fill={props.color} />
    </g>
  )
}

// Stroke digits centered on (cx, cy), `h` tall, a pen `pen` of their height,
// glowing in `glow` where it is given.
function Strokes(props: { text: string; cx: number; cy: number; h: number; color: string; pen: number; glow?: string; flat?: boolean }) {
  const width = strokeWidth(props.text, props.h)
  const d = stroked(props.text, props.cx - width / 2, props.cy - props.h / 2, props.h)
  const pen = props.h * props.pen
  return (
    <g>
      {props.glow && !props.flat && <path d={d} fill="none" stroke={props.glow} strokeWidth={f(pen * 4)} strokeLinecap="round" strokeLinejoin="round" opacity="0.18" />}
      {props.glow && !props.flat && <path d={d} fill="none" stroke={props.glow} strokeWidth={f(pen * 2.2)} strokeLinecap="round" strokeLinejoin="round" opacity="0.45" />}
      <path d={d} fill="none" stroke={props.color} strokeWidth={f(pen)} strokeLinecap="round" strokeLinejoin="round" />
    </g>
  )
}

// The largest stroke digits of `text` that fit w by h.
function strokeFit(text: string, w: number, h: number): number {
  return Math.min(h, w / Math.max(0.1, strokeWidth(text, 1)))
}

const lcd: Face = {
  id: 'lcd',
  name: 'Retro LCD',
  kind: 'digital',
  palettes: [
    { name: 'Classic', bg: '#2b2d2f', bg2: '#141516', ink: '#1d2317', dim: '#c9cdc4', accent: '#d64541', panel: '#b7c2a0', accent2: '#9aa684' },
    { name: 'Night light', bg: '#1c2433', bg2: '#0b0f17', ink: '#0b2140', dim: '#c3cad6', accent: '#f2b134', panel: '#58b8ff', accent2: '#3d95dc' },
    { name: 'Gold', bg: '#b8975a', bg2: '#7d6131', ink: '#2a2316', dim: '#fff4d6', accent: '#6b1f12', panel: '#c9c19c', accent2: '#aea67f' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const px = Math.max(g.safe * 0.6, g.S * 0.06)
    const band = Math.max(g.S * 0.13, g.H * 0.17)
    // The screen as big as keeps its corners on the glass with room for the
    // case's words round it.
    const [ha, hb] = fitted(g, g.S * 0.1, g.W - px * 2, g.H - band * 2)
    const x0 = g.cx - ha
    const x1 = g.cx + ha
    const y0 = g.cy - hb
    const y1 = g.cy + hb
    const above = Math.min(band, y0)
    const below = Math.min(band, g.H - y1)
    const pw = x1 - x0
    const ph = y1 - y0
    const ip = pw * 0.06
    const lit = p.ink
    const ghost = quiet(p) ? undefined : mix(p.panel as string, p.ink, 0.11)
    const panel = p.flat ? '#ffffff' : null
    const big = hhmm(t)
    const secW = t.seconds ? pw * 0.2 : 0
    const bigW = pw - ip * 2 - secW
    const bigH = ph * 0.42
    const label = (x: number, y: number, text: string, anchor: 'start' | 'middle' | 'end' = 'middle', color = p.dim) =>
      <Label x={x} y={y} size={g.S * 0.034} color={p.flat ? '#000000' : color} text={text} anchor={anchor} />
    const bars = t.battery === undefined ? -1 : Math.ceil(t.battery / 20)
    const sig = t.rssi === undefined ? -1 : t.rssi === null ? 0 : t.rssi >= -60 ? 4 : t.rssi >= -70 ? 3 : t.rssi >= -80 ? 2 : 1
    const by = y1 - ph * 0.14
    const unit = ph * 0.05
    let barsOn = ''
    let barsOff = ''
    for (let i = 0; i < 5 && bars >= 0; i++) {
      const d = box(x0 + ip + i * unit * 1.5, by - unit, unit, unit * 2)
      if (i < bars) barsOn += d
      else barsOff += d
    }
    for (let i = 0; i < 4 && sig >= 0; i++) {
      const h = unit * (0.8 + i * 0.6)
      const d = box(x1 - ip - (4 - i) * unit * 1.3, by + unit - h, unit * 0.9, h)
      if (i < sig) barsOn += d
      else barsOff += d
    }
    return (
      <g>
        <Backdrop g={g} p={p} />
        {label(g.cx, y0 - above * 0.62, 'FRAMEOS', 'middle', p.flat ? '#000000' : p.accent)}
        {label(x0 + pw * 0.08, y0 - above * 0.28, 'LIGHT', 'start')}
        {label(x1 - pw * 0.08, y0 - above * 0.28, 'MODE', 'end')}
        {label(g.cx, y1 + below * 0.38, 'ALARM CHRONOGRAPH')}
        {label(g.cx, y1 + below * 0.68, 'WATER 50M RESIST', 'middle', p.flat ? '#000000' : p.accent)}
        <rect x={f(x0)} y={f(y0)} width={f(pw)} height={f(ph)} rx={f(g.S * 0.035)} fill={panel || p.panel} stroke={p.flat ? '#000000' : p.accent2} strokeWidth={f(g.S * 0.012)} />
        <Dots text={DAYS[t.dow].slice(0, 2)} cx={x0 + ip} cy={y0 + ph * 0.15} w={pw * 0.2} pitch={ph * 0.022} color={lit} ghost={ghost} anchor="start" />
        <Segs text={`${two(t.month + 1)}-${two(t.day)}`} cx={x1 - ip - pw * 0.2} cy={y0 + ph * 0.15} w={pw * 0.4} h={ph * 0.16} color={lit} ghost={ghost} lean={0.06} />
        <Segs text={big} cx={x0 + ip + bigW / 2} cy={y0 + ph * 0.48} w={bigW} h={bigH} color={lit} ghost={ghost} lean={0.06} />
        {t.seconds && <Segs text={two(t.s)} cx={x1 - ip - secW / 2} cy={y0 + ph * 0.48 + bigH * 0.2} w={secW} h={bigH * 0.5} color={lit} ghost={ghost} lean={0.06} />}
        {!t.h24 && <Dots text={t.h < 12 ? 'AM' : 'PM'} cx={x1 - ip - secW / 2} cy={y0 + ph * 0.3} w={secW} pitch={ph * 0.016} color={lit} />}
        {barsOff && ghost && <path d={barsOff} fill={ghost} />}
        <path d={barsOn} fill={lit} />
        {t.charging && <Dots text="CHG" cx={x0 + ip + unit * 8} cy={by} w={pw * 0.2} pitch={ph * 0.013} color={lit} anchor="start" />}
        {t.rssi === null && <Dots text="NO NET" cx={x1 - ip - unit * 6} cy={by} w={pw * 0.25} pitch={ph * 0.013} color={lit} />}
      </g>
    )
  },
}

const neon: Face = {
  id: 'neon',
  name: 'Neon',
  kind: 'digital',
  palettes: [
    { name: 'Synthwave', bg: '#0d0221', bg2: '#2b0b3f', ink: '#ffe6ff', dim: '#4d2a6b', accent: '#ff2a9d', accent2: '#2de2e6' },
    { name: 'Toxic', bg: '#03120a', bg2: '#0d2a1d', ink: '#efffe8', dim: '#1f4d33', accent: '#7dff3a', accent2: '#c64dff' },
    { name: 'Ice', bg: '#020b1a', bg2: '#0b2447', ink: '#f0fbff', dim: '#1e3d66', accent: '#55d6ff', accent2: '#ffffff' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const horizon = g.H * (g.tall ? 0.68 : 0.66)
    const text = clockText(t)
    const h = strokeFit(text, g.W - pad * 2, g.H * 0.2)
    const ty = Math.max(pad + g.S * 0.08 + h / 2, g.H * 0.27)
    const dateY = ty + h * 0.5 + g.S * 0.07
    // The sun sets under the date, never behind it.
    const sunR = Math.max(g.S * 0.08, Math.min(g.S * 0.22, horizon - dateY - g.S * 0.07))
    let grid = ''
    const rows = 7
    for (let k = 1; k <= rows; k++) {
      const y = horizon + (g.H - horizon) * Math.pow(k / rows, 1.8)
      grid += `M0 ${f(y)}H${g.W}`
    }
    const cols = 12
    for (let i = -cols; i <= cols; i++) {
      grid += `M${f(g.cx + i * g.W * 0.03)} ${f(horizon)}L${f(g.cx + i * g.W * 0.16)} ${g.H}`
    }
    let stripes = ''
    for (let k = 0; k < 6; k++) {
      const y = horizon - sunR * 0.55 + k * sunR * 0.11
      stripes += box(g.cx - sunR, y, sunR * 2, sunR * (0.025 + k * 0.012))
    }
    const sw = Math.max(1, g.S * 0.004)
    return (
      <g>
        <Backdrop g={g} p={p} />
        {!quiet(p) && <path d={stars(g.W, horizon * 0.9, 40, 5, g.S * 0.003)} fill={p.ink} opacity="0.6" />}
        {!quiet(p) && (
          <defs>
            <linearGradient id="sun" gradientUnits="userSpaceOnUse" x1="0" y1={f(horizon - sunR)} x2="0" y2={f(horizon)}>
              <stop offset="0" stopColor="#ffd319" />
              <stop offset="1" stopColor={p.accent} />
            </linearGradient>
          </defs>
        )}
        <path d={`M${f(g.cx - sunR)} ${f(horizon)}A${f(sunR)} ${f(sunR)} 0 0 1 ${f(g.cx + sunR)} ${f(horizon)}Z`} fill={p.flat ? '#000000' : p.night ? p.accent : 'url(#sun)'} />
        {!quiet(p) && <path d={stripes} fill={p.bg2 as string} />}
        <rect x="0" y={f(horizon)} width={g.W} height={f(g.H - horizon)} fill={p.flat ? '#ffffff' : p.bg} />
        {!quiet(p) && <path d={grid} stroke={p.accent2 as string} strokeWidth={f(sw * 3)} opacity="0.25" />}
        <path d={grid} stroke={p.flat ? '#000000' : p.accent2 as string} strokeWidth={f(sw)} />
        <path d={`M0 ${f(horizon)}H${g.W}`} stroke={p.flat ? '#000000' : p.accent} strokeWidth={f(sw * 2)} />
        <Strokes text={text} cx={g.cx} cy={ty} h={h} color={p.flat ? '#000000' : p.ink} pen={0.075} glow={p.accent} flat={quiet(p)} />
        <Dots text={`${DAYS[t.dow].slice(0, 3)} ${t.day} ${MONTHS[t.month].slice(0, 3)}`} cx={g.cx} cy={dateY}
          w={g.W - pad * 2} pitch={g.S * 0.009} color={p.flat ? '#000000' : p.accent2 as string} glow={!quiet(p)} round />
        <Status t={t} x={g.cx} y={pad} h={g.S * 0.036} color={p.flat ? '#000000' : p.accent2 as string} dim={p.dim} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

// A screw head at (x, y).
function screw(x: number, y: number, r: number): string {
  return circle(x, y, r)
}

const rugged: Face = {
  id: 'rugged',
  name: 'Rugged',
  kind: 'digital',
  palettes: [
    { name: 'Stealth', bg: '#1b1c1e', bg2: '#0a0a0b', ink: '#dff7e8', dim: '#3b3e42', accent: '#ff3b30', panel: '#0e1411', accent2: '#5f666d' },
    { name: 'Olive', bg: '#4a5637', bg2: '#262d1b', ink: '#e8f5d0', dim: '#6c7a52', accent: '#ffb020', panel: '#121710', accent2: '#8d9a72' },
    { name: 'Orange', bg: '#ff6a13', bg2: '#c94400', ink: '#1b1b1b', dim: '#ffa260', accent: '#1b1b1b', panel: '#c7d0c0', accent2: '#ffd2b0' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const di = Math.max(g.S * 0.15, g.safe * 0.9 + g.S * 0.04)
    const x0 = di * 0.7
    const x1 = g.W - di * 0.7
    const y0 = di
    const y1 = g.H - di
    const pw = x1 - x0
    const ph = y1 - y0
    const ip = pw * 0.07
    const lit = p.flat ? '#000000' : p.ink
    const ghost = quiet(p) ? undefined : mix(p.panel as string, p.ink, 0.08)
    const panel = p.flat ? '#ffffff' : p.panel as string
    const sr = g.S * 0.018
    const spots = [0, 1, 2, 3].map((k) => corner(g, g.S * 0.04 + sr, k))
    const lab = (x: number, y: number, text: string, anchor: 'start' | 'end' | 'middle') =>
      <Label x={x} y={y} size={g.S * 0.032} color={p.flat ? '#000000' : p.accent} text={text} anchor={anchor} />
    const tilt = t.tilt
    const lv = ph * 0.075
    return (
      <g>
        <Backdrop g={g} p={p} />
        {!quiet(p) && <path strokeLinejoin="round" d={outline(g, g.S * 0.02)} fill="none" stroke={p.accent2 as string} strokeWidth={f(g.S * 0.012)} opacity="0.6" />}
        <path d={spots.map(([x, y]) => screw(x, y, sr)).join('')} fill={p.flat ? '#ffffff' : p.accent2 as string} stroke="#000000" strokeOpacity={p.flat ? undefined : 0.5} strokeWidth="1.5" />
        <path d={spots.map(([x, y]) => `M${f(x - sr * 0.6)} ${f(y - sr * 0.6)}L${f(x + sr * 0.6)} ${f(y + sr * 0.6)}`).join('')} stroke="#000000" strokeOpacity={p.flat ? undefined : 0.6} strokeWidth={f(Math.max(1, sr * 0.25))} />
        {lab(spots[0][0] + sr * 2, spots[0][1], 'LIGHT', 'start')}
        {lab(spots[1][0] - sr * 2, spots[1][1], 'MODE', 'end')}
        {lab(spots[3][0] + sr * 2, spots[3][1], 'ADJUST', 'start')}
        {lab(spots[2][0] - sr * 2, spots[2][1], 'START', 'end')}
        <Label x={g.cx} y={y0 - di * 0.3} size={g.S * 0.04} color={p.flat ? '#000000' : p.ink} text="SHOCK RESIST" />
        <Label x={g.cx} y={y1 + di * 0.3} size={g.S * 0.03} color={p.flat ? '#000000' : p.dim} text={'20 BAR \u00b7 TOUGH'} />
        <rect x={f(x0)} y={f(y0)} width={f(pw)} height={f(ph)} rx={f(g.S * 0.05)} fill={panel} stroke={p.flat ? '#000000' : p.accent2 as string} strokeWidth={f(g.S * 0.015)} />
        <Dots text={DAYS[t.dow].slice(0, 3)} cx={x0 + ip} cy={y0 + ph * 0.13} w={pw * 0.3} pitch={ph * 0.02} color={lit} ghost={ghost} anchor="start" />
        <Segs text={`${t.month + 1}.${two(t.day)}`} cx={x1 - ip - pw * 0.17} cy={y0 + ph * 0.13} w={pw * 0.34} h={ph * 0.13} color={lit} ghost={ghost} lean={0.08} />
        <path d={`M${f(x0 + ip)} ${f(y0 + ph * 0.24)}H${f(x1 - ip)}`} stroke={lit} strokeWidth={f(Math.max(1, g.S * 0.004))} opacity="0.5" />
        <Segs text={hhmm(t)} cx={g.cx - (t.seconds ? pw * 0.09 : 0)} cy={y0 + ph * 0.5} w={pw - ip * 2 - (t.seconds ? pw * 0.2 : 0)} h={ph * 0.36} color={lit} ghost={ghost} lean={0.08} thick={0.22} />
        {t.seconds && <Segs text={two(t.s)} cx={x1 - ip - pw * 0.09} cy={y0 + ph * 0.56} w={pw * 0.17} h={ph * 0.16} color={lit} ghost={ghost} lean={0.08} />}
        <path d={`M${f(x0 + ip)} ${f(y0 + ph * 0.76)}H${f(x1 - ip)}`} stroke={lit} strokeWidth={f(Math.max(1, g.S * 0.004))} opacity="0.5" />
        <Status t={t} x={x0 + ip} y={y0 + ph * 0.87 - g.S * 0.017} h={g.S * 0.034} color={lit} dim={ghost || lit} low={p.accent} flat={p.flat} align="left" />
        {tilt ? (
          <g>
            <path d={circle(x1 - ip - lv, y0 + ph * 0.87, lv)} fill="none" stroke={lit} strokeWidth="1.5" />
            <path d={`M${f(x1 - ip - lv * 2)} ${f(y0 + ph * 0.87)}H${f(x1 - ip)}M${f(x1 - ip - lv)} ${f(y0 + ph * 0.87 - lv)}V${f(y0 + ph * 0.87 + lv)}`} stroke={lit} strokeWidth="1" opacity="0.5" />
            <path d={circle(x1 - ip - lv + Math.max(-1, Math.min(1, tilt.x)) * lv * 0.75, y0 + ph * 0.87 + Math.max(-1, Math.min(1, -tilt.y + (Math.abs(tilt.z) > 0.7 ? 0 : 1))) * lv * 0.75, lv * 0.3)} fill={lit} />
          </g>
        ) : <Dots text={t.h24 ? '24H' : t.h < 12 ? 'AM' : 'PM'} cx={x1 - ip - pw * 0.08} cy={y0 + ph * 0.87} w={pw * 0.16} pitch={ph * 0.016} color={lit} />}
      </g>
    )
  },
}

const terminal: Face = {
  id: 'terminal',
  name: 'Terminal',
  kind: 'digital',
  palettes: [
    { name: 'Green', bg: '#020802', ink: '#43ff7a', dim: '#167a35', accent: '#b8ffcb' },
    { name: 'Amber', bg: '#0b0600', ink: '#ffb52e', dim: '#7a5011', accent: '#ffe2a8' },
    { name: 'White', bg: '#0a0a0c', ink: '#e8e8e8', dim: '#6a6a6a', accent: '#ffffff' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const x = pad + g.S * 0.02
    const avail = g.W - x * 2
    const big = clockText(t, t.seconds)
    const bigPitch = Math.min(avail / matrixWidth(big, 1), g.H * 0.022)
    const lines: { text: string; color: string; big?: boolean }[] = [
      { text: 'FRAMEOS WATCH', color: p.dim },
      { text: '> TIME', color: p.ink },
      { text: big, color: p.accent, big: true },
      { text: '> DATE', color: p.ink },
      { text: `${DAYS[t.dow].slice(0, 3)} ${t.year}-${two(t.month + 1)}-${two(t.day)}`, color: p.accent },
      { text: '> STATUS', color: p.ink },
    ]
    const status: string[] = []
    if (t.battery !== undefined) status.push(`BAT ${Math.round(t.battery)}%${t.charging ? ' +' : ''}`)
    if (t.rssi !== undefined) status.push(t.rssi === null ? 'WIFI OFF' : `WIFI ${t.rssi} DBM`)
    if (!status.length) status.push('ALL SYSTEMS GO')
    for (const s of status) lines.push({ text: s, color: p.accent })
    const small = Math.min(avail / matrixWidth('FRAMEOS WATCH ', 1), g.H * 0.0095)
    const heights = lines.map((l) => (l.big ? bigPitch * 9.5 : small * 10))
    const total = heights.reduce((s, h) => s + h, 0) + small * 10
    let y = Math.max(pad, (g.H - total) / 2)
    const out: any[] = []
    let scan = ''
    if (!quiet(p)) for (let k = 0; k < g.H; k += 4) scan += `M0 ${k}H${g.W}`
    lines.forEach((l, i) => {
      const pitch = l.big ? bigPitch : small
      out.push(<Dots text={l.text} cx={x} cy={y + pitch * 3.5} w={avail} pitch={pitch} size={0.9} color={p.flat ? '#000000' : l.color} anchor="start" />)
      y += heights[i]
    })
    const cursor = !t.seconds || t.s % 2 === 0
    return (
      <g>
        <Backdrop g={g} p={p} />
        {out}
        <Dots text="> " cx={x} cy={y + small * 3.5} w={avail} pitch={small} size={0.9} color={p.flat ? '#000000' : p.ink} anchor="start" />
        {cursor && <path d={box(x + small * 12, y, small * 5, small * 7)} fill={p.flat ? '#000000' : p.ink} />}
        {!quiet(p) && <path d={scan} stroke="#000000" strokeWidth="1" opacity="0.35" />}
      </g>
    )
  },
}

const led: Face = {
  id: 'led',
  name: 'LED matrix',
  kind: 'digital',
  palettes: [
    { name: 'Red', bg: '#080606', ink: '#ff3b30', dim: '#2a0f0d', accent: '#ff8a80' },
    { name: 'Amber', bg: '#080604', ink: '#ffae1a', dim: '#2b1d06', accent: '#ffd68a' },
    { name: 'Green', bg: '#040805', ink: '#3dff6e', dim: '#0b2a13', accent: '#a8ffbf' },
    { name: 'Blue', bg: '#04060a', ink: '#3aa6ff', dim: '#0a1a2e', accent: '#a8d8ff' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const avail = g.W - pad * 2
    const text = hhmm(t)
    const pitch = Math.min(avail / matrixWidth(text, 1), g.H * 0.05)
    const small = Math.min(avail / matrixWidth('WED 30 SEP', 1), pitch * 0.5)
    const ghost = quiet(p) ? undefined : p.dim
    const color = p.flat ? '#000000' : p.ink
    const cy = g.cy - pitch * 2
    let sec = ''
    let secOff = ''
    const n = 30
    const sp = avail / n
    for (let i = 0; i < n; i++) {
      const d = circle(pad + sp * (i + 0.5), cy + pitch * 6.2, sp * 0.32)
      if (t.seconds && i <= Math.floor(t.s / 2)) sec += d
      else secOff += d
    }
    return (
      <g>
        <Backdrop g={g} p={p} />
        <Dots text={text} cx={g.cx} cy={cy} w={avail} pitch={pitch} color={color} ghost={ghost} round size={0.78} glow={!quiet(p)} />
        {ghost && <path d={secOff} fill={ghost} />}
        {t.seconds && <path d={sec} fill={color} />}
        <Dots text={`${DAYS[t.dow].slice(0, 3)} ${t.day} ${MONTHS[t.month].slice(0, 3)}`} cx={g.cx} cy={cy + pitch * 9.5} w={avail} pitch={small} color={p.flat ? '#000000' : p.accent} ghost={ghost} round size={0.78} />
        <Status t={t} x={g.cx} y={Math.max(pad, cy - pitch * 3.5 - g.S * 0.12)} h={g.S * 0.036} color={color} dim={p.flat ? '#000000' : p.dim} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

const nixie: Face = {
  id: 'nixie',
  name: 'Nixie',
  kind: 'digital',
  palettes: [
    { name: 'Orange', bg: '#1d120a', bg2: '#080503', ink: '#ffd6a0', dim: '#ff7a1a', accent: '#ff7a1a', panel: '#2a1c12' },
    { name: 'Blue', bg: '#0a1220', bg2: '#03060c', ink: '#d6f1ff', dim: '#3aa6ff', accent: '#3aa6ff', panel: '#121c2c' },
    { name: 'Green', bg: '#0b160d', bg2: '#030805', ink: '#d8ffd9', dim: '#36e05a', accent: '#36e05a', panel: '#132317' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const digits = (two(hourOf(t)) + two(t.min)).split('')
    const wide = g.W > g.H * 0.95
    const cols = wide ? 4 : 2
    const rows = wide ? 1 : 2
    const gx = g.S * (wide ? 0.025 : 0.04)
    const statusRoom = g.S * 0.14
    const colon = wide ? g.S * 0.06 : 0
    const tw = (g.W - pad * 2 - gx * (cols - 1) - colon) / cols
    const th = Math.min((g.H - pad * 2 - statusRoom * 2 - gx * (rows - 1)) / rows, tw * 1.9)
    const top = g.cy - (th * rows + gx * (rows - 1)) / 2
    const dh = th * 0.56
    let ghost = ''
    let glass = ''
    let mesh = ''
    let lit = ''
    let sockets = ''
    digits.forEach((dg, i) => {
      const col = wide ? i : i % 2
      const row = wide ? 0 : Math.floor(i / 2)
      const x = pad + col * (tw + gx) + (wide && i >= 2 ? colon : 0)
      const y = top + row * (th + gx)
      const cx = x + tw / 2
      const cy = y + th * 0.46
      const dw = dh * 0.6
      for (let k = 0; k < 10; k++) ghost += stroked(String(k), cx - dw / 2, cy - dh / 2, dh)
      lit += stroked(dg, cx - dw / 2, cy - dh / 2, dh)
      for (let k = 1; k < 6; k++) mesh += `M${f(x + tw * k / 6)} ${f(y + th * 0.08)}V${f(y + th * 0.84)}`
      sockets += box(x + tw * 0.08, y + th * 0.86, tw * 0.84, th * 0.14)
      glass += `M${f(x)} ${f(y + th * 0.86)}V${f(y + tw * 0.45)}A${f(tw / 2)} ${f(tw * 0.45)} 0 0 1 ${f(x + tw)} ${f(y + tw * 0.45)}V${f(y + th * 0.86)}Z`
    })
    const pen = dh * 0.07
    const colonDots = wide ? circle(g.cx, top + th * 0.36, colon * 0.12) + circle(g.cx, top + th * 0.56, colon * 0.12) : ''
    const blink = !t.seconds || t.s % 2 === 0
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={glass} fill="#ffffff" fillOpacity={p.flat ? undefined : 0.05} stroke={p.flat ? '#000000' : '#ffffff'} strokeOpacity={p.flat ? undefined : 0.25} strokeWidth={f(Math.max(1, g.S * 0.004))} />
        {!quiet(p) && <path d={mesh} stroke="#ffffff" strokeWidth="1" opacity="0.06" />}
        {!quiet(p) && <path d={ghost} fill="none" stroke={p.ink} strokeWidth={f(pen * 0.6)} opacity="0.08" strokeLinecap="round" />}
        {!quiet(p) && <path d={lit} fill="none" stroke={p.accent} strokeWidth={f(pen * 4)} opacity="0.2" strokeLinecap="round" strokeLinejoin="round" />}
        {!quiet(p) && <path d={lit} fill="none" stroke={p.accent} strokeWidth={f(pen * 2)} opacity="0.55" strokeLinecap="round" strokeLinejoin="round" />}
        <path d={lit} fill="none" stroke={p.flat ? '#000000' : p.ink} strokeWidth={f(pen)} strokeLinecap="round" strokeLinejoin="round" />
        <path d={sockets} fill={p.flat ? '#000000' : p.panel as string} />
        {colonDots && blink && <path d={colonDots} fill={p.flat ? '#000000' : p.accent} />}
        <Label x={g.cx} y={top - statusRoom * 0.5} size={g.S * 0.042} color={p.flat ? '#000000' : p.dim} text={`${title(DAYS[t.dow])} ${t.day} ${title(MONTHS[t.month])}`} />
        <Status t={t} x={g.cx} y={top + th * rows + gx * (rows - 1) + statusRoom * 0.35} h={g.S * 0.036} color={p.flat ? '#000000' : p.dim} dim={p.flat ? '#000000' : p.panel as string} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

const words: Face = {
  id: 'words',
  name: 'Words',
  kind: 'digital',
  palettes: [
    { name: 'Ink', bg: '#0f0f10', ink: '#f5f5f5', dim: '#5a5a5e', accent: '#ff8a3d' },
    { name: 'Paper', bg: '#f4efe4', ink: '#1d1b18', dim: '#b2a993', accent: '#c2412d' },
    { name: 'Ocean', bg: '#0b3954', bg2: '#06202f', ink: '#f2fbff', dim: '#4f7f99', accent: '#7fe3d0' },
  ],
  draw(g, t, p) {
    const pad = padOf(g) + g.S * 0.02
    const lines = inWords(t.h, t.min)
    const longest = Math.max(...lines.map((l) => l.length))
    const size = Math.min(g.S * 0.14, (g.W - pad * 2) / (longest * 0.66), (g.H - pad * 2 - g.S * 0.2) / (lines.length * 1.12))
    const block = lines.length * size * 1.12
    const y0 = g.cy - block / 2
    const key = (l: string) => l !== 'IT IS' && l !== 'PAST' && l !== 'TO'
    return (
      <g>
        <Backdrop g={g} p={p} />
        {lines.map((l, i) => (
          <Label x={pad} y={y0 + size * 1.12 * (i + 0.5)} size={size} color={key(l) ? (i === lines.length - 1 ? p.accent : p.ink) : p.dim} text={l} anchor="start" />
        ))}
        <Label x={pad} y={y0 + block + g.S * 0.06} size={g.S * 0.042} color={p.dim} text={`${clockText(t)}  \u00b7  ${title(DAYS[t.dow])} ${t.day} ${title(MONTHS[t.month])}`} anchor="start" />
        <Status t={t} x={pad} y={y0 - g.S * 0.1} h={g.S * 0.034} color={p.dim} dim={p.dim} low={p.accent} flat={p.flat} align="left" />
      </g>
    )
  },
}

const binary: Face = {
  id: 'binary',
  name: 'Binary',
  kind: 'digital',
  palettes: [
    { name: 'Cyan', bg: '#050b12', ink: '#38e1ff', dim: '#12303d', accent: '#c4f6ff' },
    { name: 'Lime', bg: '#080a04', ink: '#b6ff3b', dim: '#28360f', accent: '#eaffc4' },
    { name: 'Rose', bg: '#12060b', ink: '#ff5c9a', dim: '#3d1424', accent: '#ffd0e2' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const values = [Math.floor(hourOf(t) / 10), hourOf(t) % 10, Math.floor(t.min / 10), t.min % 10, Math.floor(t.s / 10), t.s % 10]
    const bits = [2, 4, 3, 4, 3, 4]
    const cols = t.seconds ? 6 : 4
    const label = g.S * 0.06
    const cell = Math.min((g.W - pad * 2 - label) / (cols + 0.8), (g.H - pad * 2 - g.S * 0.3) / 4.6)
    const gx = cell * 0.25
    const w = cols * cell + (cols / 2 - 1) * gx
    const x0 = g.cx - w / 2 + label / 2
    const y0 = g.cy - cell * 2
    let on = ''
    let off = ''
    for (let c = 0; c < cols; c++) {
      const x = x0 + c * cell + Math.floor(c / 2) * gx + cell / 2
      for (let b = 0; b < bits[c]; b++) {
        const y = y0 + (3 - b) * cell + cell / 2
        const d = circle(x, y, cell * 0.36)
        if (values[c] & (1 << b)) on += d
        else off += d
      }
    }
    const color = p.flat ? '#000000' : p.ink
    return (
      <g>
        <Backdrop g={g} p={p} />
        <path d={off} fill={p.flat ? 'none' : p.dim} stroke={p.flat ? '#000000' : undefined} strokeWidth={p.flat ? 1.5 : undefined} />
        {!quiet(p) && <path d={on} fill={p.ink} opacity="0.25" stroke={p.ink} strokeWidth={f(cell * 0.12)} />}
        <path d={on} fill={color} />
        {[8, 4, 2, 1].map((v, i) => <Label x={x0 - label * 0.6} y={y0 + i * cell + cell / 2} size={cell * 0.32} color={p.flat ? '#000000' : p.dim} text={String(v)} />)}
        {values.slice(0, cols).map((v, c) => <Label x={x0 + c * cell + Math.floor(c / 2) * gx + cell / 2} y={y0 + cell * 4.45} size={cell * 0.4} color={p.flat ? '#000000' : p.accent} text={String(v)} />)}
        <Label x={g.cx} y={y0 - cell * 0.8} size={g.S * 0.04} color={p.flat ? '#000000' : p.dim} text={`${title(DAYS[t.dow])} ${t.day} ${title(MONTHS[t.month])}`} />
        <Status t={t} x={g.cx} y={y0 + cell * 5.2} h={g.S * 0.034} color={color} dim={p.flat ? '#000000' : p.dim} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

const stacked: Face = {
  id: 'stacked',
  name: 'Stacked',
  kind: 'digital',
  palettes: [
    { name: 'Tangerine', bg: '#0c0c0d', ink: '#f4f4f4', dim: '#4d4d52', accent: '#ff7a1a' },
    { name: 'Mint', bg: '#0d1714', ink: '#effff8', dim: '#3c5a50', accent: '#3dffb5' },
    { name: 'Blush', bg: '#fdf0ec', ink: '#2b1f1d', dim: '#c9aaa2', accent: '#e8475f' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const wide = g.W > g.H * 1.15
    const hh = two(hourOf(t))
    const mm = two(t.min)
    const info = g.S * 0.13
    const w = wide ? (g.W - pad * 2 - g.S * 0.08) / 2 : g.W - pad * 2
    const h = wide ? g.H - pad * 2 - info * 2 : (g.H - pad * 2 - info * 2 - g.S * 0.06) / 2
    const dh = strokeFit('00', w, h) * 0.92
    const at = (i: number): [number, number] => wide ? [g.cx + (i ? 1 : -1) * (w / 2 + g.S * 0.04), g.cy] : [g.cx, g.cy + (i ? 1 : -1) * (dh / 2 + g.S * 0.03)]
    const [ax, ay] = at(0)
    const [bx, by] = at(1)
    const color = p.flat ? '#000000' : p.ink
    return (
      <g>
        <Backdrop g={g} p={p} />
        <Strokes text={hh} cx={ax} cy={ay} h={dh} color={p.flat ? '#000000' : p.accent} pen={0.13} />
        <Strokes text={mm} cx={bx} cy={by} h={dh} color={color} pen={0.13} />
        {t.seconds && wide && <path d={circle(g.cx, g.cy - dh * 0.15, g.S * 0.012) + circle(g.cx, g.cy + dh * 0.15, g.S * 0.012)} fill={p.dim} />}
        <Label x={g.cx} y={Math.min(ay, by) - dh / 2 - info * 0.45} size={g.S * 0.045} color={p.flat ? '#000000' : p.dim} text={`${title(DAYS[t.dow])} ${t.day} ${title(MONTHS[t.month])}${t.seconds ? '  \u00b7  ' + two(t.s) : ''}`} />
        <Status t={t} x={g.cx} y={Math.max(ay, by) + dh / 2 + info * 0.3} h={g.S * 0.036} color={p.flat ? '#000000' : p.dim} dim={p.flat ? '#000000' : p.dim} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

const flip: Face = {
  id: 'flip',
  name: 'Flip',
  kind: 'digital',
  palettes: [
    { name: 'Black', bg: '#0e0e10', ink: '#f2f2f2', dim: '#6b6b70', accent: '#ff453a', panel: '#232326', accent2: '#1a1a1c' },
    { name: 'White', bg: '#e9e7e2', ink: '#1c1c1e', dim: '#8e8b84', accent: '#d64541', panel: '#fbfbf9', accent2: '#efeeea' },
    { name: 'Cherry', bg: '#2a0d10', ink: '#fff1ec', dim: '#a5676a', accent: '#ffcf70', panel: '#8f1d23', accent2: '#7a171c' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const wide = g.W > g.H * 1.15
    const info = g.S * 0.12
    const gap = g.S * 0.05
    const cw = wide ? (g.W - pad * 2 - gap) / 2 : Math.min(g.W - pad * 2, (g.H - pad * 2 - info * 2 - gap) / 2 * 1.25)
    const ch = wide ? Math.min(g.H - pad * 2 - info * 2, cw * 0.85) : (g.H - pad * 2 - info * 2 - gap) / 2
    const cards = [two(hourOf(t)), two(t.min)]
    const out: any[] = []
    cards.forEach((text, i) => {
      const x = wide ? g.cx - gap / 2 - cw + i * (cw + gap) : g.cx - cw / 2
      const y = wide ? g.cy - ch / 2 : g.cy - gap / 2 - ch + i * (ch + gap)
      const dh = strokeFit(text, cw * 0.8, ch * 0.7)
      out.push(
        <g>
          <rect x={f(x)} y={f(y)} width={f(cw)} height={f(ch)} rx={f(g.S * 0.04)} fill={p.flat ? '#ffffff' : p.panel} stroke={p.flat ? '#000000' : undefined} strokeWidth={p.flat ? 2 : undefined} />
          {!quiet(p) && <rect x={f(x)} y={f(y + ch / 2)} width={f(cw)} height={f(ch / 2)} rx={f(g.S * 0.04)} fill={p.accent2 as string} />}
          <Strokes text={text} cx={x + cw / 2} cy={y + ch / 2} h={dh} color={p.flat ? '#000000' : p.ink} pen={0.14} />
          <path d={`M${f(x)} ${f(y + ch / 2)}H${f(x + cw)}`} stroke={p.flat ? '#ffffff' : p.bg} strokeWidth={f(Math.max(2, g.S * 0.008))} />
          <path d={box(x - g.S * 0.008, y + ch / 2 - g.S * 0.02, g.S * 0.016, g.S * 0.04) + box(x + cw - g.S * 0.008, y + ch / 2 - g.S * 0.02, g.S * 0.016, g.S * 0.04)} fill={p.flat ? '#000000' : p.dim} />
        </g>,
      )
    })
    const top = wide ? g.cy - ch / 2 : g.cy - gap / 2 - ch
    const bottom = wide ? g.cy + ch / 2 : g.cy + gap / 2 + ch
    return (
      <g>
        <Backdrop g={g} p={p} />
        {out}
        <Label x={g.cx} y={top - info * 0.45} size={g.S * 0.045} color={p.flat ? '#000000' : p.dim} text={`${title(DAYS[t.dow])} ${t.day} ${title(MONTHS[t.month])}`} />
        <Status t={t} x={g.cx} y={bottom + info * 0.3} h={g.S * 0.036} color={p.flat ? '#000000' : p.dim} dim={p.flat ? '#000000' : p.panel as string} low={p.accent} flat={p.flat} align="center" />
        {t.seconds && <Label x={wide ? g.cx : g.cx + cw / 2 - g.S * 0.04} y={wide ? g.cy + ch / 2 + info * 0.75 : g.cy} size={g.S * 0.04} color={p.flat ? '#000000' : p.accent} text={two(t.s)} />}
      </g>
    )
  },
}

// Pixel pictures, a row a string: a robot walking (two frames), a coin, a
// heart, a cloud.
const SPRITES: Record<string, string[]> = {
  bot1: ['...XX...', '.XXXXXX.', '.X.XX.X.', '.XXXXXX.', '..XXXX..', 'XXXXXXXX', '.XXXXXX.', '.X....X.', '.X....X.'],
  bot2: ['...XX...', '.XXXXXX.', '.X.XX.X.', '.XXXXXX.', '..XXXX..', 'XXXXXXXX', '.XXXXXX.', '..X..X..', '.X....X.'],
  coin: ['.XX.', 'XXXX', 'XXXX', '.XX.'],
  heart: ['.XX.XX.', 'XXXXXXX', 'XXXXXXX', '.XXXXX.', '..XXX..', '...X...'],
  cloud: ['..XXX...', '.XXXXXX.', 'XXXXXXXX'],
}

function sprite(name: string, x: number, y: number, px: number): string {
  let d = ''
  SPRITES[name].forEach((row, r) => {
    for (let c = 0; c < row.length; c++) if (row[c] === 'X') d += box(x + c * px, y + r * px, px, px)
  })
  return d
}

// A pixel game's screen: the score is the seconds of the day, the level the
// day of the year, the lives the battery, and a robot walks the minute along
// the ground picking up its coins.
const arcade: Face = {
  id: 'arcade',
  name: 'Arcade',
  kind: 'digital',
  inkPanel: true,
  palettes: [
    { name: 'Cabinet', bg: '#000000', ink: '#ffffff', dim: '#3a3a52', accent: '#ff2d55', accent2: '#3cff5a', panel: '#ffd23f' },
    { name: 'Handheld', bg: '#9bbc0f', ink: '#0f380f', dim: '#8bac0f', accent: '#306230', accent2: '#0f380f', panel: '#306230' },
    { name: 'Dusk', bg: '#1b1036', ink: '#fdf0ff', dim: '#3b2a63', accent: '#ff5d8f', accent2: '#7c5cff', panel: '#ffc857' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const avail = g.W - pad * 2
    const fx = p.flat ? '#000000' : null
    const big = hhmm(t)
    const small = Math.min(avail / matrixWidth('SCORE  LEVEL', 1) * 0.9, g.H * 0.012)
    const sp = Math.max(2, Math.floor(Math.min(avail / 48, g.H * 0.012)))
    const top = pad + small * 4
    const ground = g.H - pad - sp * 4
    // The time and the weekday between the score and the hearts.
    const roomTop = top + small * 10
    const roomBottom = ground - sp * 24
    const pitch = Math.max(2, Math.min(avail / matrixWidth(big, 1), g.H * 0.04, (roomBottom - roomTop - small * 10) / 7))
    const timeY = (roomTop + roomBottom) / 2 - small * 5 + pitch * 0.5
    // The robot walks across in a minute; the coins it has passed are gone.
    const share = t.seconds ? t.s / 59 : 0.5
    const botX = pad + (avail - sp * 8) * share
    let coins = ''
    const n = 6
    for (let i = 0; i < n; i++) {
      const x = pad + avail * (i + 0.5) / n - sp * 2
      if (x > botX + sp * 4) coins += sprite('coin', x, ground - sp * 12, sp)
    }
    let bricks = ''
    const bw = sp * 6
    for (let x = pad, k = 0; x < pad + avail; x += bw, k++) {
      bricks += box(x, ground, Math.min(bw - sp * 0.5, pad + avail - x), sp * 1.5)
      bricks += box(x + (k % 2 ? 0 : bw / 2), ground + sp * 2, Math.min(bw - sp * 0.5, Math.max(0, pad + avail - x - bw / 2)), sp * 1.5)
    }
    const drift = (t.min / 60) * avail
    const clouds = sprite('cloud', pad + (drift % avail) * 0.8, top + small * 8, sp) + sprite('cloud', pad + ((drift + avail * 0.55) % avail) * 0.8, top + small * 14, sp)
    let hearts = ''
    const lives = t.battery === undefined ? 3 : Math.max(0, Math.min(4, Math.ceil(t.battery / 25)))
    for (let i = 0; i < lives; i++) hearts += sprite('heart', pad + i * sp * 9, ground - sp * 22, sp)
    const bars = t.rssi === undefined ? -1 : t.rssi === null ? 0 : t.rssi >= -60 ? 3 : t.rssi >= -70 ? 2 : t.rssi >= -80 ? 1 : 0
    let link = ''
    for (let i = 0; i < 3 && bars >= 0; i++) {
      const h = sp * 2 * (i + 1)
      link += i < bars ? box(g.W - pad - sp * (9 - i * 3), ground - sp * 16 - h, sp * 2, h) : box(g.W - pad - sp * (9 - i * 3), ground - sp * 16 - sp, sp * 2, sp)
    }
    return (
      <g>
        <Backdrop g={g} p={p} />
        {!quiet(p) && <path d={clouds} fill={p.dim} />}
        <Dots text="SCORE" cx={pad + avail * 0.25} cy={top - small * 4} w={avail / 2} pitch={small} size={1} color={fx || p.accent} />
        <Dots text="LEVEL" cx={pad + avail * 0.75} cy={top - small * 4} w={avail / 2} pitch={small} size={1} color={fx || p.accent} />
        <Dots text={String((t.h * 3600 + t.min * 60 + (t.seconds ? t.s : 0)) * 10).padStart(6, '0')} cx={pad + avail * 0.25} cy={top + small * 5} w={avail / 2} pitch={small} size={1} color={fx || p.ink} />
        <Dots text={String(t.yday).padStart(3, '0')} cx={pad + avail * 0.75} cy={top + small * 5} w={avail / 2} pitch={small} size={1} color={fx || p.ink} />
        <Dots text={big} cx={g.cx} cy={timeY} w={avail} pitch={pitch} size={1} color={fx || p.ink} />
        <Dots text={DAYS[t.dow]} cx={g.cx} cy={timeY + pitch * 3.5 + small * 6} w={avail} pitch={small} size={1} color={fx || p.panel as string} />
        <path d={hearts} fill={fx || p.accent} />
        {link && <path d={link} fill={fx || p.ink} />}
        {t.rssi === null && <Dots text="NO LINK" cx={g.W - pad - sp * 4} cy={ground - sp * 25} w={avail / 2} pitch={small * 0.8} size={1} color={fx || p.ink} />}
        <path d={coins} fill={fx || p.panel as string} />
        <path d={sprite(t.s % 2 ? 'bot2' : 'bot1', botX, ground - sp * 9, sp)} fill={fx || p.ink} />
        <path d={bricks} fill={fx || p.accent2 as string} />
      </g>
    )
  },
}

const rings: Face = {
  id: 'rings',
  name: 'Rings',
  kind: 'digital',
  inkPanel: true,
  palettes: [
    { name: 'Activity', bg: '#000000', ink: '#ffffff', dim: '#1c1c1e', accent: '#fa114f', accent2: '#a6ff00', panel: '#00f0ff' },
    { name: 'Sunset', bg: '#140a1a', ink: '#fff4e8', dim: '#2d1d33', accent: '#ff6b35', accent2: '#ffc93c', panel: '#c86bfa' },
    { name: 'Mono', bg: '#f4f4f2', ink: '#111111', dim: '#e0e0dc', accent: '#111111', accent2: '#555555', panel: '#999999' },
  ],
  draw(g, t, p) {
    const w = Math.max(6, g.S * 0.045)
    const gap = w * 0.35
    const i0 = w / 2 + Math.max(3, g.S * 0.012)
    const text = clockText(t)
    const pad = i0 + 3 * (w + gap) + g.S * 0.04
    const dh = strokeFit(text, g.W - pad * 2 - g.safe * 0.4, g.H * 0.18)
    const dim = p.flat ? '#ffffff' : p.dim
    const ring = (k: number, share: number, color: string) =>
      <Progress g={g} inset={i0 + k * (w + gap)} share={share} color={p.flat ? '#000000' : color} width={w} under={p.flat ? undefined : dim} />
    return (
      <g>
        <rect width={g.W} height={g.H} fill={p.flat ? '#ffffff' : p.bg} />
        {ring(0, t.seconds ? (t.s + 1) / 60 : 0, p.panel as string)}
        {ring(1, (t.min + 1) / 60, p.accent2 as string)}
        {ring(2, ((t.h % 12) * 60 + t.min) / 720, p.accent)}
        <Strokes text={text} cx={g.cx} cy={g.cy - g.S * 0.02} h={dh} color={p.flat ? '#000000' : p.ink} pen={0.1} />
        <Label x={g.cx} y={g.cy + dh / 2 + g.S * 0.06} size={g.S * 0.045} color={p.flat ? '#000000' : p.ink} text={`${title(DAYS[t.dow])} ${t.day}`} opacity={p.flat ? undefined : 0.7} />
        <Status t={t} x={g.cx} y={g.cy - dh / 2 - g.S * 0.12} h={g.S * 0.034} color={p.flat ? '#000000' : p.ink} dim={p.flat ? '#000000' : '#555555'} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

// The sky at an hour: night, dawn, day, dusk, as two colors top to bottom.
const SKY: [number, string, string][] = [
  [0, '#050a1f', '#121a3d'], [5, '#0d1533', '#3a2a5c'], [6.5, '#4b5ba8', '#f6a26b'], [8, '#5aa7e8', '#bfe3ff'],
  [16, '#4b9be0', '#bde0ff'], [18, '#6b4ca0', '#ff8a5c'], [19.5, '#1d1b4d', '#6b3a6e'], [21, '#070c24', '#18204a'], [24, '#050a1f', '#121a3d'],
]

function skyAt(hour: number): [string, string] {
  for (let i = 0; i < SKY.length - 1; i++) {
    const [h0, a0, b0] = SKY[i]
    const [h1, a1, b1] = SKY[i + 1]
    if (hour >= h0 && hour < h1) {
      const k = (hour - h0) / (h1 - h0)
      return [mix(a0, a1, k), mix(b0, b1, k)]
    }
  }
  return [SKY[0][1], SKY[0][2]]
}

const sky: Face = {
  id: 'sky',
  name: 'Sky',
  kind: 'digital',
  palettes: [
    { name: 'The sky now', bg: '', ink: '#ffffff', dim: '#d8dce8', accent: '#ffd23f' },
    { name: 'Always dusk', bg: '#6b4ca0', bg2: '#ff8a5c', ink: '#ffffff', dim: '#e6d6ea', accent: '#ffd23f' },
    { name: 'Always night', bg: '#050a1f', bg2: '#18204a', ink: '#e8ecff', dim: '#8a94c0', accent: '#ffe9a8' },
  ],
  draw(g, t, p) {
    const pad = padOf(g)
    const hour = t.h + t.min / 60
    const [top, bottom] = p.bg ? [p.bg, p.bg2 || p.bg] : skyAt(hour)
    const sun = hour >= 6 && hour < 18
    const k = sun ? (hour - 6) / 12 : ((hour + 6) % 24) / 12
    const arcR = Math.min(g.W / 2 - pad, g.H * 0.32)
    const bx = g.cx - Math.cos(k * Math.PI) * arcR
    const by = g.H * 0.42 - Math.sin(k * Math.PI) * arcR * 0.75
    const text = clockText(t)
    const dh = strokeFit(text, g.W - pad * 2, g.H * 0.16)
    const night = !sun
    const color = p.flat ? '#000000' : p.ink
    return (
      <g>
        <Backdrop g={g} p={quiet(p) ? p : { ...p, bg: top, bg2: bottom }} />
        {night && !quiet(p) && <path d={stars(g.W, g.H * 0.6, 50, 7, g.S * 0.0035)} fill="#ffffff" opacity="0.75" />}
        {sun ? <path d={circle(bx, by, g.S * 0.05)} fill={p.flat ? '#000000' : p.accent} /> : <Moon x={bx} y={by} r={g.S * 0.04} phase={t.moon} lit={p.flat ? '#000000' : '#f4f1e1'} dark={p.flat ? '#ffffff' : mix(top, '#000000', 0.3)} />}
        {!quiet(p) && <path d={`M0 ${f(g.H * 0.78)}C${f(g.W * 0.25)} ${f(g.H * 0.72)} ${f(g.W * 0.45)} ${f(g.H * 0.8)} ${f(g.W * 0.7)} ${f(g.H * 0.74)}S${f(g.W)} ${f(g.H * 0.76)} ${g.W} ${f(g.H * 0.76)}V${g.H}H0Z`} fill="#000000" opacity="0.28" />}
        <Strokes text={text} cx={g.cx} cy={g.H * 0.56} h={dh} color={color} pen={0.06} />
        <Label x={g.cx} y={g.H * 0.56 + dh / 2 + g.S * 0.06} size={g.S * 0.045} color={color} text={`${title(DAYS[t.dow])} ${t.day} ${title(MONTHS[t.month])}`} />
        <Status t={t} x={g.cx} y={g.H - pad - g.S * 0.05} h={g.S * 0.034} color={color} dim={p.flat ? '#000000' : mix(bottom, '#ffffff', 0.35)} low={p.accent} flat={p.flat} align="center" />
      </g>
    )
  },
}

export const DIGITAL: Face[] = [lcd, rugged, neon, terminal, led, nixie, flip, stacked, words, binary, arcade, rings, sky]
