// Room climate: what this frame's own sensor reads, inside (frameos.climate()),
// each with the last 24 hours as a line, its lowest and highest, and the dew
// point. The day is kept in the scene's state, a reading a quarter of an
// hour, so it grows only while this scene is the one the frame shows.
//
// A frame with no climate sensor shows a made-up day and says so.

type Reading = [slot: number, celsius: number, humidity: number]

const SLOT = 900 // seconds
const DAY = 86400 / SLOT

const tenth = (n: number) => Math.round(n * 10) / 10

/** The temperature this air would have to cool to for dew (Magnus). */
export function dewPoint(celsius: number, humidity: number): number {
  const g = Math.log(Math.max(humidity, 1) / 100) + (17.62 * celsius) / (243.12 + celsius)
  return (243.12 * g) / (17.62 - g)
}

/** The day so far with this reading in it: one a slot, none older than a day. */
export function remembered(history: any, correction: number, slot: number, air: { temperature: number; humidity: number }): Reading[] {
  // Another correction is another thermometer: its day starts anew.
  const kept: Reading[] = history && history.correction === correction && Array.isArray(history.readings) ? history.readings : []
  const day = kept.filter((r) => r[0] > slot - DAY && r[0] <= slot)
  if (!day.length || day[day.length - 1][0] < slot) day.push([slot, tenth(air.temperature), Math.round(air.humidity)])
  return day
}

const demoAt = (slot: number) => {
  const a = ((slot % DAY) / DAY) * Math.PI * 2
  return { temperature: 21 - 1.8 * Math.cos(a - 0.9) + 0.3 * Math.sin(a * 5), humidity: 47 + 6 * Math.cos(a - 0.3) + Math.sin(a * 7) }
}

function Panel({ x, y, w, h, fill, ink, line, label, value, unit, note, points, now, least, digits, flat, clock }: any) {
  const pad = Math.min(w, h) * 0.08
  const small = Math.max(14, Math.min(w, h) * 0.066)
  const big = Math.min(h * 0.3, (w - pad * 2) / 2.75)
  // The line's room, under the numbers and over the hours.
  const top = y + pad + small + big * 1.05 + small * 2.3
  const bottom = y + h - pad - small * 1.3
  const values = points.map((p: number[]) => p[1])
  let low = Math.min(...values)
  let high = Math.max(...values)
  const told = points.length > 1 ? `${low.toFixed(digits)} to ${high.toFixed(digits)}${unit}` : ''
  // Never less than `least` from bottom to top: a steady room is a flat line.
  const spare = Math.max(0, least - (high - low)) / 2
  low -= spare
  high += spare
  const px = (slot: number) => x + pad + (1 - (now - slot) / DAY) * (w - pad * 2)
  const py = (v: number) => bottom - ((v - low) / (high - low)) * (bottom - top)
  // A stretch the scene was not showing is a gap in the line.
  const runs: number[][][] = []
  for (const p of points) {
    const run = runs[runs.length - 1]
    if (run && p[0] - run[run.length - 1][0] <= 3) run.push(p)
    else runs.push([p])
  }
  const last = points[points.length - 1]
  const width = Math.max(2, small * 0.16)
  const hours = []
  for (let s = Math.ceil(now - DAY + 4); s < now - 3; s++) {
    const at = new Date(s * SLOT * 1000)
    if (at.getMinutes() === 0 && at.getHours() % 6 === 0) hours.push([s, clock(at)])
  }
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} fill={fill} />
      <text x={x + pad} y={y + pad + small * 0.8} fontSize={small} fill={ink}>{label}</text>
      <text x={x + pad} y={y + pad + small + big * 0.95} fontSize={big} fontWeight="bold" fill={ink}>{value}</text>
      {told && <text x={x + pad} y={y + pad + small + big * 0.95 + small * 1.5} fontSize={small} fill={ink}>{told}</text>}
      {note && <text x={x + w - pad} y={y + pad + small + big * 0.95 + small * 1.5} fontSize={small} textAnchor="end" fill={ink}>{note}</text>}
      {hours.map(([s, text]: any) => (
        <g>
          <line x1={px(s)} y1={top} x2={px(s)} y2={bottom} stroke={ink} strokeWidth={1} strokeOpacity={flat ? 1 : 0.35} strokeDasharray={`1 ${Math.round(small * 0.3)}`} />
          <text x={px(s)} y={bottom + small * 1.25} fontSize={small * 0.85} textAnchor="middle" fill={ink}>{text}</text>
        </g>
      ))}
      {runs.map((run) => run.length > 1 && (
        <polyline points={run.map((p) => `${tenth(px(p[0]))},${tenth(py(p[1]))}`).join(' ')} fill="none" stroke={line} strokeWidth={width} strokeLinejoin="round" strokeLinecap="round" />
      ))}
      <circle cx={px(last[0])} cy={py(last[1])} r={width * 2} fill={line} />
    </g>
  )
}

export function get(app: any, context: any) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const correction = Number(app.state.correction) || 0
  const fahrenheit = app.state.temperatureUnit === 'fahrenheit'
  const flat = app.frame.color === false
  const sensor = app.frame.climate === true
  const slot = Math.floor(Date.now() / 1000 / SLOT)

  let readings: Reading[]
  let air = sensor ? frameos.climate(correction) : demoAt(slot)
  if (!sensor) {
    readings = Array.from({ length: DAY }, (_, i) => slot - DAY + 1 + i).map((s) => [s, demoAt(s).temperature, demoAt(s).humidity])
  } else if (air) {
    readings = remembered(app.state.history, correction, slot, air)
    // Before the clock is set there is no day to keep.
    const kept = app.state.history?.readings
    if (slot * SLOT > 1700000000 && (app.state.history?.correction !== correction || kept?.[kept.length - 1]?.[0] !== slot)) {
      frameos.setState('history', { correction, readings })
    }
  } else {
    // The sensor did not answer: look again soon.
    frameos.setNextSleep(30)
    return (
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
        <rect width={W} height={H} fill="#ffffff" />
        <text x={W / 2} y={H / 2} fontSize={Math.min(W, H) * 0.06} textAnchor="middle" fill="#000000">The sensor did not answer</text>
      </svg>
    )
  }

  const degrees = (c: number) => (fahrenheit ? c * 1.8 + 32 : c)
  const clock = (at: Date) =>
    app.state.clock === '12h' ? `${at.getHours() % 12 || 12}${at.getHours() < 12 ? 'am' : 'pm'}` : `${String(at.getHours()).padStart(2, '0')}:00`
  const wide = W >= H
  const w = wide ? W / 2 : W
  // Whose numbers these are, over both.
  const said = sensor ? "Inside, measured by this frame's sensor" : 'A demo: this frame has no climate sensor'
  const saidSize = Math.max(14, Math.min(Math.min(W, H) * 0.045, (W * 0.94) / (said.length * 0.54)))
  const head = saidSize * 1.8
  const h = wide ? H - head : (H - head) / 2
  const look = flat ? { fill: '#ffffff', ink: '#000000', line: '#000000' } : { ink: '#ffffff' }
  const shared = { w, h, now: slot, clock, flat, ...look }
  const rule = Math.max(2, Math.min(W, H) * 0.005)
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={head} fill="#000000" />
      <text x={W / 2} y={head * 0.68} fontSize={saidSize} textAnchor="middle" fill="#ffffff">{said}</text>
      <Panel fill="#a63d20" line="#ffd9a0" {...shared} x={0} y={head} label={`Temperature (°${fahrenheit ? 'F' : 'C'})`} unit="°" digits={1} least={fahrenheit ? 7 : 4}
        value={`${degrees(air.temperature).toFixed(1)}°`}
        points={readings.map((r) => [r[0], degrees(r[1])])} />
      <Panel fill="#00124e" line="#7fd4ff" {...shared} x={wide ? w : 0} y={wide ? head : head + h} label="Humidity" unit="%" digits={0} least={20}
        value={`${Math.round(air.humidity)}%`} note={`Dew point ${Math.round(degrees(dewPoint(air.temperature, air.humidity)))}°`}
        points={readings.map((r) => [r[0], r[2]])} />
      {flat && (wide
        ? <rect x={w - rule / 2} y={head} width={rule} height={h} fill="#000000" />
        : <rect x={0} y={head + h - rule / 2} width={W} height={rule} fill="#000000" />)}
    </svg>
  )
}
