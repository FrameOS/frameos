// Desk weather station: a thermometer, a clock and a hygrometer, three round
// dials in one case like the brass ones on a study wall, reading the air where
// the frame stands (frameos.climate()). Side by side on a wide frame, the
// clock above the other two on a tall one.
//
// It wakes as the minute turns, or as its own refresh interval says when that
// is longer.

const RAD = Math.PI / 180
// A dial's scale runs from lower left to lower right, over the top.
const FROM = -135
const SWEEP = 270

const point = (cx: number, cy: number, r: number, deg: number) => [cx + r * Math.sin(deg * RAD), cy - r * Math.cos(deg * RAD)]

function arc(cx: number, cy: number, r: number, a: number, b: number) {
  const [x1, y1] = point(cx, cy, r, a)
  const [x2, y2] = point(cx, cy, r, b)
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`
}

const Hand = ({ cx, cy, r, deg, width, color, tail = 0 }: any) => {
  const [x1, y1] = point(cx, cy, -r * tail, deg)
  const [x2, y2] = point(cx, cy, r, deg)
  return <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={width} strokeLinecap="round" />
}

const Face = ({ cx, cy, r, t }: any) => (
  <g>
    <circle cx={cx} cy={cy} r={r} fill={t.rim} />
    <circle cx={cx} cy={cy} r={r * 0.93} fill={t.face} />
  </g>
)

/** A dial with a scale from `min` to `max`, a number each `step`, the comfortable stretch marked. */
function Gauge({ cx, cy, r, t, min, max, step, value, text, label, good }: any) {
  const deg = (v: number) => FROM + ((Math.max(min, Math.min(max, v)) - min) / (max - min)) * SWEEP
  const marks = []
  for (let v = min; v <= max; v += step / 2) marks.push(v)
  return (
    <g>
      <Face cx={cx} cy={cy} r={r} t={t} />
      <path d={arc(cx, cy, r * 0.83, deg(good[0]), deg(good[1]))} fill="none" stroke={t.good} strokeWidth={r * 0.07} />
      {marks.map((v, i) => {
        const [x1, y1] = point(cx, cy, r * 0.87, deg(v))
        const [x2, y2] = point(cx, cy, r * (i % 2 ? 0.81 : 0.76), deg(v))
        return <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={t.ink} strokeWidth={r * (i % 2 ? 0.012 : 0.024)} />
      })}
      {marks.map((v, i) => {
        if (i % 2) return null
        const [x, y] = point(cx, cy, r * 0.61, deg(v))
        return <text x={x} y={y + r * 0.05} fontSize={r * 0.145} textAnchor="middle" fill={t.ink}>{v}</text>
      })}
      <text x={cx} y={cy + r * 0.38} fontSize={r * 0.125} textAnchor="middle" fill={t.ink}>{label}</text>
      <text x={cx} y={cy + r * 0.76} fontSize={r * 0.27} fontWeight="bold" textAnchor="middle" fill={t.ink}>{text}</text>
      {value === null ? null : <Hand cx={cx} cy={cy} r={r * 0.74} deg={deg(value)} width={r * 0.04} color={t.needle} tail={0.2} />}
      <circle cx={cx} cy={cy} r={r * 0.075} fill={t.ink} />
    </g>
  )
}

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']

function Clock({ cx, cy, r, t, now }: any) {
  const minutes = now.getMinutes()
  return (
    <g>
      <Face cx={cx} cy={cy} r={r} t={t} />
      {Array.from({ length: 60 }, (_, i) => {
        const [x1, y1] = point(cx, cy, r * 0.87, i * 6)
        const [x2, y2] = point(cx, cy, r * (i % 5 ? 0.83 : 0.78), i * 6)
        return <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={t.ink} strokeWidth={r * (i % 5 ? 0.01 : 0.03)} />
      })}
      {Array.from({ length: 12 }, (_, i) => {
        const [x, y] = point(cx, cy, r * 0.65, (i + 1) * 30)
        return <text x={x} y={y + r * 0.065} fontSize={r * 0.18} fontWeight="bold" textAnchor="middle" fill={t.ink}>{i + 1}</text>
      })}
      <text x={cx} y={cy + r * 0.37} fontSize={r * 0.12} textAnchor="middle" fill={t.ink}>{`${DAYS[now.getDay()]} ${now.getDate()}`}</text>
      <Hand cx={cx} cy={cy} r={r * 0.46} deg={(now.getHours() % 12) * 30 + minutes / 2} width={r * 0.07} color={t.ink} tail={0.2} />
      <Hand cx={cx} cy={cy} r={r * 0.74} deg={minutes * 6} width={r * 0.045} color={t.ink} tail={0.15} />
      <circle cx={cx} cy={cy} r={r * 0.075} fill={t.needle} />
    </g>
  )
}

const FLAT = { back: '#ffffff', rim: '#000000', face: '#ffffff', ink: '#000000', good: '#000000', needle: '#000000', words: '#000000' }
const BRASS = { back: '#4a2413', rim: '#d9a441', face: '#fff8e6', ink: '#000000', good: '#3f9b4f', needle: '#d01f1f', words: '#ffffff' }

export function get(app: any, context: any) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const t = app.frame.color === false ? FLAT : BRASS
  const now = new Date()
  const every = Math.max(60, Number(app.state.refreshInterval) || 60)
  frameos.setNextSleep(every - ((Date.now() / 1000) % every))

  const sensor = app.frame.climate === true
  const air = sensor ? frameos.climate(Number(app.state.correction) || 0) : { temperature: 21.4, humidity: 46 }
  const fahrenheit = app.state.temperatureUnit === 'fahrenheit'
  const degrees = air && (fahrenheit ? air.temperature * 1.8 + 32 : air.temperature)
  const heat = fahrenheit ? { min: 30, max: 110, step: 10, good: [68, 77] } : { min: 0, max: 40, step: 5, good: [20, 25] }

  // Whose numbers these are, along the bottom.
  const said = sensor ? "Inside, read by this frame's own sensor" : 'No climate sensor: a demo'
  const saidSize = Math.max(14, Math.min(W, H) * 0.045)
  const room = H - saidSize * 2

  // [thermometer, clock, hygrometer], each a center and a radius.
  let places: number[][]
  if (W >= H) {
    const r = Math.min(W * 0.155, room * 0.4)
    const big = Math.min(W * 0.175, room * 0.45)
    const gap = (W - 4 * r - 2 * big) / 4
    places = [[gap + r, room / 2, r], [W / 2, room / 2, big], [W - gap - r, room / 2, r]]
  } else {
    const r = Math.min(W * 0.235, room * 0.17)
    const big = Math.min(W * 0.44, room * 0.29)
    const gap = (room - 2 * r - 2 * big) / 3
    places = [[W * 0.255, room - gap - r, r], [W / 2, gap + big, big], [W * 0.745, room - gap - r, r]]
  }
  const [[tx, ty, tr], [cx, cy, cr], [hx, hy, hr]] = places
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill={t.back} />
      <Gauge cx={tx} cy={ty} r={tr} t={t} {...heat} value={degrees} text={air ? `${degrees.toFixed(1)}°` : '--'} label={fahrenheit ? 'FAHRENHEIT' : 'CELSIUS'} />
      <Clock cx={cx} cy={cy} r={cr} t={t} now={now} />
      <Gauge cx={hx} cy={hy} r={hr} t={t} min={0} max={100} step={10} good={[30, 60]} value={air && air.humidity} text={air ? `${Math.round(air.humidity)}%` : '--'} label="HUMIDITY" />
      <text x={W / 2} y={H - saidSize * 0.75} fontSize={saidSize} textAnchor="middle" fill={t.words}>{said}</text>
    </svg>
  )
}
