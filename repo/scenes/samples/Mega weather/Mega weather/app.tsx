// Everything about the weather of one place on one page, for a big panel: now,
// the next 48 hours, ten days, and the sun, moon, wind and air. One <svg>, each
// part drawn into a box, stacked on a tall canvas and in two columns on a wide
// one. Grounds are dark and words white, so they read on color e-paper too.
import { load, wall, kindOf, wordsFor } from './data'

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const HOUR = 3600000
const DAY = 24 * HOUR

type Box = { x: number; y: number; w: number; h: number }
type Theme = {
  mono: boolean; page: string; card: string; rim: string; text: string; day: string; line: string
  temp: string; rain: string; sun: string; moon: string; cloud: string; stroke: string; track: string
}
const COLOR: Theme = {
  mono: false, page: '#000000', card: '#00124e', rim: 'none', text: '#ffffff', day: '#0038d0', line: '#7f9cf0',
  temp: '#ffd400', rain: '#8cc8ff', sun: '#ffd400', moon: '#fff3c0', cloud: '#ffffff', stroke: 'none', track: '#0038d0',
}
const HIGH: Theme = {
  mono: true, page: '#ffffff', card: '#ffffff', rim: '#000000', text: '#000000', day: '#ffffff', line: '#000000',
  temp: '#000000', rain: '#000000', sun: '#ffffff', moon: '#ffffff', cloud: '#ffffff', stroke: '#000000', track: '#ffffff',
}

let T: Theme = COLOR
let K = 1 // a page unit in canvas pixels
let twelve = false

const n1 = (v: number) => v.toFixed(1)
const deg = (v: number) => `${Math.round(v)}°`
const two = (v: number) => (v < 10 ? '0' : '') + v
const date = (ms: number) => new Date(ms)
const hourText = (ms: number) => {
  const h = date(ms).getUTCHours()
  return twelve ? `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}` : two(h)
}
const clock = (ms: number) => {
  const d = date(ms)
  const h = d.getUTCHours()
  return twelve ? `${h % 12 || 12}:${two(d.getUTCMinutes())} ${h < 12 ? 'am' : 'pm'}` : `${two(h)}:${two(d.getUTCMinutes())}`
}

function Say({ x, y, size, anchor, bold, fill, children }: any) {
  return (
    <text x={x} y={y} fontSize={size * K} textAnchor={anchor || 'start'} fontWeight={bold ? 700 : 400} fill={fill || T.text}>
      {children}
    </text>
  )
}

const Card = ({ box }: { box: Box }) => (
  <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={8 * K} fill={T.card} stroke={T.rim} strokeWidth={T.mono ? 2 : 0} />
)

// ------------------------------------------------------------------ pictures

// A weather picture `s` wide, its middle at x, y.
function Icon({ code, isDay, x, y, s }: any) {
  const kind = kindOf(code)
  const w = T.mono ? 0.05 : 0
  const cloud = (dx: number, dy: number, k: number, fill: string) => (
    <path
      transform={`translate(${n1(x + dx * s)} ${n1(y + dy * s)}) scale(${(s * k).toFixed(2)})`}
      d="M-0.3 0.22 A0.17 0.17 0 0 1 -0.29 -0.12 A0.24 0.24 0 0 1 0.15 -0.2 A0.21 0.21 0 0 1 0.3 0.22 Z"
      fill={fill}
      stroke={T.stroke}
      strokeWidth={w / k}
    />
  )
  const sky = (cx: number, cy: number, r: number) => {
    if (!isDay) {
      const R = r * 1.25
      return (
        <path
          d={`M${n1(cx + R * 0.35)} ${n1(cy - R * 0.94)} A${n1(R)} ${n1(R)} 0 1 0 ${n1(cx + R * 0.94)} ${n1(cy + R * 0.35)} A${n1(R * 0.8)} ${n1(R * 0.8)} 0 0 1 ${n1(cx + R * 0.35)} ${n1(cy - R * 0.94)} Z`}
          fill={T.moon}
          stroke={T.stroke}
          strokeWidth={w * s}
        />
      )
    }
    let rays = ''
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4
      rays += `M${n1(cx + Math.cos(a) * r * 1.35)} ${n1(cy + Math.sin(a) * r * 1.35)} L${n1(cx + Math.cos(a) * r * 1.8)} ${n1(cy + Math.sin(a) * r * 1.8)} `
    }
    return (
      <g>
        <circle cx={cx} cy={cy} r={r} fill={T.sun} stroke={T.stroke} strokeWidth={w * s} />
        <path d={rays} fill="none" stroke={T.mono ? T.text : T.sun} strokeWidth={r * 0.28} strokeLinecap="round" />
      </g>
    )
  }
  if (kind === 'clear') return sky(x, y, s * 0.25)
  if (kind === 'partly') return <g>{sky(x + s * 0.14, y - s * 0.14, s * 0.18)}{cloud(-0.06, 0.1, 0.9, T.cloud)}</g>
  if (kind === 'cloudy') return <g>{cloud(0.14, -0.1, 0.75, T.mono ? T.cloud : '#9fb4dc')}{cloud(-0.06, 0.08, 1, T.cloud)}</g>
  if (kind === 'fog') {
    const bars = [0.2, 0.32, 0.44].map((dy, i) => `M${n1(x - s * (0.36 - i * 0.06))} ${n1(y + dy * s)} H${n1(x + s * (0.36 - i * 0.06))}`).join(' ')
    return <g>{cloud(0, -0.12, 0.95, T.cloud)}<path d={bars} stroke={T.text} strokeWidth={s * 0.05} strokeLinecap="round" fill="none" /></g>
  }
  if (kind === 'snow') {
    return (
      <g>
        {cloud(0, -0.12, 1, T.cloud)}
        {[-0.2, 0, 0.2].map((dx, i) => <circle cx={x + dx * s} cy={y + (i === 1 ? 0.4 : 0.28) * s} r={s * 0.055} fill={T.text} />)}
      </g>
    )
  }
  const drops = [-0.2, 0.02, 0.24].map((dx) => `M${n1(x + dx * s)} ${n1(y + 0.2 * s)} l${n1(-0.07 * s)} ${n1(0.2 * s)}`).join(' ')
  return (
    <g>
      {cloud(0, -0.12, 1, T.cloud)}
      {kind === 'storm' ? (
        <path d={`M${n1(x + 0.06 * s)} ${n1(y + 0.06 * s)} l${n1(-0.16 * s)} ${n1(0.22 * s)} h${n1(0.12 * s)} l${n1(-0.06 * s)} ${n1(0.2 * s)} l${n1(0.2 * s)} ${n1(-0.26 * s)} h${n1(-0.13 * s)} Z`} fill={T.mono ? T.text : T.sun} />
      ) : (
        <path d={drops} stroke={T.rain} strokeWidth={s * 0.065} strokeLinecap="round" fill="none" />
      )}
    </g>
  )
}

// An arrow the way the wind blows (it is named for where it comes from).
const Arrow = ({ x, y, s, from }: any) => (
  <path d="M0 -0.5 L0.34 0.42 L0 0.2 L-0.34 0.42 Z" fill={T.text} transform={`translate(${n1(x)} ${n1(y)}) rotate(${Math.round(from + 180)}) scale(${n1(s)})`} />
)
const compass = (from: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(from / 45) % 8]

// Blue for frost through green and yellow to red: hues the six inks can mix.
const HEAT: [number, number[]][] = [[-8, [60, 60, 230]], [2, [40, 140, 255]], [9, [40, 190, 110]], [17, [255, 212, 0]], [25, [255, 130, 0]], [33, [225, 25, 25]]]
function heat(value: number, fahrenheit: boolean) {
  const c = fahrenheit ? ((value - 32) * 5) / 9 : value
  let i = 1
  while (i < HEAT.length - 1 && c > HEAT[i][0]) i++
  const [a, from] = HEAT[i - 1]
  const [b, to] = HEAT[i]
  const t = Math.max(0, Math.min(1, (c - a) / (b - a)))
  return `rgb(${from.map((v, j) => Math.round(v + (to[j] - v) * t)).join(',')})`
}

// ---------------------------------------------------------------------- now

// What the rain does next, in a few words.
function rainWords(w: any) {
  const { hourly, minutely_15: soon } = w.data
  const wet = (v: number) => v >= (w.unit.rain === 'in' ? 0.004 : 0.1)
  if (w.data.current.precipitation > 0) {
    const end = hourly.precipitation.findIndex((v: number, i: number) => i > 0 && !wet(v))
    return end < 0 ? 'Wet for the next two days' : `Wet until ${clock(wall(hourly.time[end]))}`
  }
  const first = soon ? soon.precipitation.findIndex(wet) : -1
  if (first >= 0) return `Rain from ${clock(wall(soon.time[first]))}`
  const hour = hourly.precipitation.findIndex((v: number, i: number) => i > 0 && wet(v))
  if (hour < 0) return 'Dry for the next 48 hours'
  const at = wall(hourly.time[hour])
  const today = Math.floor(at / DAY) === Math.floor(w.now / DAY)
  return `Dry until ${today ? '' : DAYS[date(at).getUTCDay()] + ' '}${clock(at)}`
}

function skyOf(w: any) {
  const { current, daily } = w.data
  const kind = kindOf(current.weather_code)
  const dull = kind !== 'clear' && kind !== 'partly'
  const edge = Math.min(Math.abs(w.now - wall(daily.sunrise[0])), Math.abs(w.now - wall(daily.sunset[0]))) / 60000
  if (edge < 35) return dull ? ['#3a3470', '#8a5570'] : ['#33349a', '#d0603c']
  if (!current.is_day) return dull ? ['#000a2c', '#0028a0'] : ['#000418', '#0034d8']
  return dull ? ['#0030a0', '#0a46d8'] : ['#0038d8', '#0a50f8']
}

function Now({ w, box }: { w: any; box: Box }) {
  const { current: c, daily, hourly } = w.data
  const [top, low] = skyOf(w)
  const { x, y, h } = box
  const p = 14 * K
  const d = date(w.now)
  const brief = box.w < 360 * K
  const trend = (hourly.pressure_msl[3] ?? c.pressure_msl) - c.pressure_msl
  const facts: [string, string][] = [
    ['Humidity', `${Math.round(c.relative_humidity_2m)}%`],
    ['Dew point', deg(c.dew_point_2m)],
    ['Pressure', `${Math.round(c.pressure_msl)}${brief ? '' : trend > 0.6 ? ' rising' : trend < -0.6 ? ' falling' : ' steady'}`],
    ['Visibility', c.visibility == null ? '-' : c.visibility >= 10000 ? `${Math.round(c.visibility / 1000)} km` : `${n1(c.visibility / 1000)} km`],
    ['Cloud', `${Math.round(c.cloud_cover)}%`],
    ['UV today', `${Math.round(daily.uv_index_max[0] ?? 0)}`],
    ['Rain today', `${daily.precipitation_sum[0] ?? 0} ${w.unit.rain}`],
    ['Sunshine', `${n1((daily.sunshine_duration[0] ?? 0) / 3600)} h`],
  ]
  const cell = (box.w - 2 * p) / 4
  const rows = h >= 190 * K ? 2 : h >= 150 * K ? 1 : 0
  const foot = rows * 34 * K + (rows ? 6 * K : 0)
  const mid = y + 30 * K + (h - 30 * K - foot) / 2
  const big = Math.min(100, (h - foot) / K / 1.5, (box.w / K) / 5)
  const shown = deg(c.temperature_2m)
  const wide = shown.length * 0.56 - (shown[0] === '-' ? 0.42 : 0.18)
  const words = x + p + (big * (1.14 + wide) + 14) * K
  // The words as large as their room lets them be (a letter is about half as
  // wide as it is tall).
  const room = (x + box.w - p - words) / K
  const fit = (text: string, size: number) => Math.min(size, room / (text.length * 0.5))
  const word = Math.min(28, big * 0.3)
  const sky = wordsFor(c.weather_code)
  const range = `${deg(daily.temperature_2m_min[0])} to ${deg(daily.temperature_2m_max[0])}`
  const feels = room >= 230 ? `Feels like ${deg(c.apparent_temperature)}, today ${range}` : `Feels ${deg(c.apparent_temperature)}, ${range}`
  const rain = rainWords(w)
  return (
    <g>
      <defs>
        <linearGradient id="sky" x1="0" y1={y} x2="0" y2={y + h} gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={top} /><stop offset="1" stopColor={low} />
        </linearGradient>
      </defs>
      <rect x={x} y={y} width={box.w} height={h} rx={8 * K} fill={T.mono ? T.card : 'url(#sky)'} stroke={T.rim} strokeWidth={T.mono ? 2 : 0} />
      <Say x={x + p} y={y + 24 * K} size={18} bold>{w.place.name}</Say>
      <Say x={x + box.w - p} y={y + 24 * K} size={14} anchor="end">{`${brief ? DAYS[d.getUTCDay()].slice(0, 3) : DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${brief ? MONTHS[d.getUTCMonth()].slice(0, 3) : MONTHS[d.getUTCMonth()]}, ${clock(w.now)}`}</Say>
      <Icon code={c.weather_code} isDay={!!c.is_day} x={x + p + big * 0.54 * K} y={mid} s={big * 1.05 * K} />
      <Say x={x + p + big * 1.14 * K} y={mid + big * 0.36 * K} size={big} bold>{shown}</Say>
      <Say x={words} y={mid - 0.55 * word * K} size={fit(sky, word)} bold>{sky}</Say>
      <Say x={words} y={mid + 0.35 * word * K} size={fit(feels, Math.max(13, word * 0.58))}>{feels}</Say>
      <Say x={words} y={mid + 1.15 * word * K} size={fit(rain, Math.max(13, word * 0.58))} bold fill={T.temp}>{rain}</Say>
      {facts.slice(0, rows * 4).map(([label, value], i) => {
        const fx = x + p + (i % 4) * cell
        const fy = y + h - foot + Math.floor(i / 4) * 34 * K
        return (
          <g>
            <Say x={fx} y={fy + 8 * K} size={12}>{label}</Say>
            <Say x={fx} y={fy + 24 * K} size={15} bold>{value}</Say>
          </g>
        )
      })}
    </g>
  )
}

// ------------------------------------------------------------ the next 48 hours

function Hours({ w, box }: { w: any; box: Box }) {
  const { hourly } = w.data
  const n = hourly.time.length
  const { x, y, h } = box
  const p = 14 * K
  const step = (box.w - 2 * p) / (n - 1)
  const at = (i: number) => x + p + i * step
  const times = hourly.time.map(wall)
  const top = y + 52 * K // under the pictures
  const floor = y + h - 40 * K // over the hours and the wind
  const temps = hourly.temperature_2m
  const hi = Math.max(...temps)
  const lo = Math.min(...temps)
  const span = Math.max(hi - lo, 4)
  const rainTop = Math.max(...hourly.precipitation, w.unit.rain === 'in' ? 0.1 : 2)
  const rainRoom = (floor - top) * 0.42
  const ty = (v: number) => top + 16 * K + ((hi - v) / span) * (floor - top - 38 * K)
  // The daylight, as bands behind.
  const bands = []
  for (let i = 0; i < n; ) {
    let j = i
    while (j < n && hourly.is_day[j] === hourly.is_day[i]) j++
    if (hourly.is_day[i]) bands.push([i === 0 ? x : at(i) - step / 2, j === n ? x + box.w : at(j - 1) + step / 2])
    i = j
  }
  let line = ''
  for (let i = 0; i < n; i++) {
    const py = ty(temps[i])
    if (i === 0) line = `M${n1(at(0))} ${n1(py)}`
    else line += ` C${n1(at(i - 0.5))} ${n1(ty(temps[i - 1]))} ${n1(at(i - 0.5))} ${n1(py)} ${n1(at(i))} ${n1(py)}`
  }
  // Each day's warmest and coldest hour, named on the line.
  const marks: [number, boolean][] = []
  for (let i = 0; i < n; ) {
    let j = i
    while (j < n && Math.floor(times[j] / DAY) === Math.floor(times[i] / DAY)) j++
    if (j - i >= 6) {
      let a = i
      let b = i
      for (let m = i; m < j; m++) {
        if (temps[m] > temps[a]) a = m
        if (temps[m] < temps[b]) b = m
      }
      // Not where another day's is named already.
      for (const [m, up] of [[a, true], [b, false]] as [number, boolean][]) {
        if (marks.every(([other]) => Math.abs(other - m) > 3)) marks.push([m, up])
      }
    }
    i = j
  }
  const every = box.w / K >= 480 ? 4 : 6
  const ticks = times.map((t: number, i: number) => i).filter((i: number) => i > 0 && i < n - 1 && date(times[i]).getUTCHours() % every === 0)
  return (
    <g>
      <Card box={box} />
      {T.mono ? null : bands.map(([a, b]) => {
        // The card's round corners, where a band is at its edge.
        const l = a === x ? 8 * K : 0
        const q = b === x + box.w ? 8 * K : 0
        return <path d={`M${n1(a + l)} ${y} H${n1(b - q)} Q${n1(b)} ${y} ${n1(b)} ${n1(y + q)} V${n1(y + h - q)} Q${n1(b)} ${n1(y + h)} ${n1(b - q)} ${n1(y + h)} H${n1(a + l)} Q${n1(a)} ${n1(y + h)} ${n1(a)} ${n1(y + h - l)} V${n1(y + l)} Q${n1(a)} ${y} ${n1(a + l)} ${y} Z`} fill={T.day} />
      })}
      {T.mono ? bands.map(([a, b]) => <rect x={a} y={floor - 1} width={b - a} height={3 * K} fill={T.text} />) : null}
      {hourly.precipitation.map((v: number, i: number) => {
        const bar = (v / rainTop) * rainRoom
        return bar < 1 ? null : <rect x={at(i) - step * 0.4} y={floor - bar} width={step * 0.8} height={bar} fill={T.rain} />
      })}
      <path d={`M${x} ${n1(floor)} H${x + box.w}`} stroke={T.line} strokeWidth={K} fill="none" />
      {times.map((t: number, i: number) =>
        i > 0 && date(t).getUTCHours() === 0 ? (
          <g>
            <path d={`M${n1(at(i))} ${y + (T.mono ? 1 : 0)} V${n1(floor)}`} stroke={T.line} strokeWidth={K} fill="none" />
            {i < n - 5 ? <Say x={at(i) + 5 * K} y={y + 15 * K} size={13} bold>{DAYS[date(t).getUTCDay()]}</Say> : null}
          </g>
        ) : null,
      )}
      {date(times[0]).getUTCHours() < 19 ? <Say x={x + 8 * K} y={y + 15 * K} size={13} bold>Today</Say> : null}
      <path d={line} fill="none" stroke={T.temp} strokeWidth={3.2 * K} strokeLinecap="round" />
      {marks.map(([i, up]) => (
        <g>
          <circle cx={at(i)} cy={ty(temps[i])} r={3.6 * K} fill={T.text} />
          <Say x={Math.max(x + 16 * K, Math.min(x + box.w - 16 * K, at(i)))} y={ty(temps[i]) + (up ? -8 : 18) * K} size={15} bold anchor="middle">{deg(temps[i])}</Say>
        </g>
      ))}
      {ticks.map((i: number) => (
        <g>
          <Icon code={hourly.weather_code[i]} isDay={!!hourly.is_day[i]} x={at(i)} y={y + 34 * K} s={25 * K} />
          <Say x={at(i)} y={floor + 14 * K} size={12} anchor="middle">{hourText(times[i])}</Say>
          <Arrow x={at(i) - 9 * K} y={floor + 27 * K} s={11 * K} from={hourly.wind_direction_10m[i]} />
          <Say x={at(i) - 1 * K} y={floor + 31 * K} size={12} bold>{Math.round(hourly.wind_speed_10m[i])}</Say>
        </g>
      ))}
    </g>
  )
}

// ----------------------------------------------------------------- ten days

function Days({ w, box }: { w: any; box: Box }) {
  const { daily } = w.data
  const p = 14 * K
  const head = 20 * K
  const n = Math.min(daily.time.length, Math.floor((box.h - head - 4 * K) / (18 * K)))
  if (n < 2) return null
  const row = Math.min(30 * K, (box.h - head - 4 * K) / n)
  const lows = daily.temperature_2m_min.slice(0, n)
  const highs = daily.temperature_2m_max.slice(0, n)
  const lo = Math.min(...lows)
  const span = Math.max(Math.max(...highs) - lo, 4)
  const L = box.x + p
  const R = box.x + box.w - p
  const roomy = (R - L) / K >= 480
  // The columns, in page units from the left and from the right.
  const rain = L + 130 * K
  const barL = L + (roomy ? 218 : 172) * K
  const barR = R - (roomy ? 160 : 34) * K
  const tx = (v: number) => barL + ((v - lo) / span) * (barR - barL)
  const label = (cx: number, text: string, anchor = 'end') => <Say x={cx} y={box.y + 15 * K} size={12} anchor={anchor}>{text}</Say>
  return (
    <g>
      <Card box={box} />
      <Say x={L} y={box.y + 15 * K} size={13} bold>{`${n} days`}</Say>
      {label(rain, `Rain ${w.unit.rain}`)}
      {roomy ? label(rain + 42 * K, 'Risk') : null}
      {roomy ? [label(R - 88 * K, 'Wind'), label(R - 42 * K, 'Sun h'), label(R, 'UV')] : null}
      {lows.map((low: number, i: number) => {
        const y = box.y + head + i * row
        const base = y + row / 2 + 5 * K
        const high = highs[i]
        const when = date(wall(daily.time[i]))
        const mm = daily.precipitation_sum[i] ?? 0
        const thick = 8 * K
        return (
          <g>
            <path d={`M${L} ${n1(y)} H${R}`} stroke={T.line} strokeWidth={Math.max(1, K * 0.6)} fill="none" />
            <Say x={L} y={base} size={14} bold>{i === 0 ? 'Today' : `${DAYS[when.getUTCDay()].slice(0, 3)} ${when.getUTCDate()}`}</Say>
            <Icon code={daily.weather_code[i]} isDay x={L + 72 * K} y={y + row / 2} s={Math.min(23 * K, row * 0.98)} />
            <Say x={rain} y={base} size={14} anchor="end" bold={mm > 0}>{mm > 0 ? n1(mm) : '-'}</Say>
            {roomy ? <Say x={rain + 42 * K} y={base} size={13} anchor="end">{`${daily.precipitation_probability_max[i] ?? 0}%`}</Say> : null}
            <defs>
              <linearGradient id={`t${i}`} x1={tx(low)} y1="0" x2={tx(high)} y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor={heat(low, w.fahrenheit)} /><stop offset="1" stopColor={heat(high, w.fahrenheit)} />
              </linearGradient>
            </defs>
            <rect x={tx(low)} y={y + (row - thick) / 2} width={Math.max(thick, tx(high) - tx(low))} height={thick} rx={thick / 2} fill={T.mono ? T.text : `url(#t${i})`} />
            <Say x={tx(low) - 5 * K} y={base} size={14} anchor="end">{deg(low)}</Say>
            <Say x={Math.max(tx(high), tx(low) + thick) + 5 * K} y={base} size={14} bold>{deg(high)}</Say>
            {roomy ? (
              <g>
                <Say x={R - 88 * K} y={base} size={13} anchor="end">{Math.round(daily.wind_speed_10m_max[i] ?? 0)}</Say>
                <Say x={R - 42 * K} y={base} size={13} anchor="end">{n1((daily.sunshine_duration[i] ?? 0) / 3600)}</Say>
                <Say x={R} y={base} size={13} anchor="end">{Math.round(daily.uv_index_max[i] ?? 0)}</Say>
              </g>
            ) : null}
          </g>
        )
      })}
    </g>
  )
}

// ------------------------------------------------------- sun, moon, wind, air

const Head = ({ box, children }: any) => <Say x={box.x + 10 * K} y={box.y + 17 * K} size={13} bold>{children}</Say>

function Sun({ w, box }: { w: any; box: Box }) {
  const { daily } = w.data
  const rise = wall(daily.sunrise[0])
  const set = wall(daily.sunset[0])
  const cx = box.x + box.w / 2
  const foot = box.y + box.h - 40 * K
  const rx = Math.min(box.w / 2 - 20 * K, 60 * K)
  const ry = Math.min(foot - box.y - 30 * K, rx)
  const t = (w.now - rise) / (set - rise)
  const up = t >= 0 && t <= 1
  const a = Math.PI * (1 - t)
  const light = daily.daylight_duration[0]
  const more = Math.round((daily.daylight_duration[1] ?? light) - light)
  return (
    <g>
      <Card box={box} />
      <Head box={box}>Sun</Head>
      <path d={`M${n1(cx - rx)} ${n1(foot)} A${n1(rx)} ${n1(ry)} 0 0 1 ${n1(cx + rx)} ${n1(foot)}`} fill="none" stroke={T.mono ? T.text : T.sun} strokeWidth={2.4 * K} />
      <path d={`M${n1(box.x + 10 * K)} ${n1(foot)} H${n1(box.x + box.w - 10 * K)}`} stroke={T.text} strokeWidth={1.2 * K} fill="none" />
      {up ? <circle cx={cx + Math.cos(a) * rx} cy={foot - Math.sin(a) * ry} r={7 * K} fill={T.sun} stroke={T.text} strokeWidth={1.5 * K} /> : null}
      <Say x={cx} y={foot - 8 * K} size={14} bold anchor="middle">{`${Math.floor(light / 3600)} h ${Math.round((light % 3600) / 60)}`}</Say>
      <Say x={box.x + 10 * K} y={foot + 16 * K} size={13} bold>{clock(rise)}</Say>
      <Say x={box.x + box.w - 10 * K} y={foot + 16 * K} size={13} bold anchor="end">{clock(set)}</Say>
      <Say x={cx} y={foot + 32 * K} size={12} anchor="middle">{`${more < 0 ? '-' : '+'}${Math.abs(more) >= 60 ? `${n1(Math.abs(more) / 60)} min` : `${Math.abs(more)} s`} tomorrow`}</Say>
    </g>
  )
}

// How far the moon is past new, 0 to 1: the mean elongation and its six largest
// corrections (the mean alone is up to half a day off).
const MONTH = 29.530588853
function moonPhase(ms: number) {
  const d = (ms - 946728000000) / DAY
  const sin = (degrees: number) => Math.sin((degrees * Math.PI) / 180)
  const D = 297.8502 + 12.19074912 * d
  const sun = 357.5291 + 0.98560028 * d
  const moon = 134.9634 + 13.06499295 * d
  const far = D + 6.289 * sin(moon) - 2.1 * sin(sun) + 1.274 * sin(2 * D - moon) + 0.658 * sin(2 * D) + 0.214 * sin(2 * moon) + 0.11 * sin(D)
  return (((far / 360) % 1) + 1) % 1
}
function Moon({ box }: { box: Box }) {
  const phase = moonPhase(Date.now())
  const quarter = Math.round(phase * 4)
  const name = Math.abs(phase * 4 - quarter) * (MONTH / 4) < 1
    ? ['New moon', 'First quarter', 'Full moon', 'Last quarter'][quarter % 4]
    : ['Waxing crescent', 'Waxing gibbous', 'Waning gibbous', 'Waning crescent'][Math.floor(phase * 4)]
  const full = Math.round(((1.5 - phase) % 1) * MONTH)
  const cx = box.x + box.w / 2
  const r = Math.min((box.h - 66 * K) / 2, box.w * 0.26)
  const cy = box.y + 24 * K + r
  const inner = Math.abs(Math.cos(phase * Math.PI * 2)) * r
  const waxing = phase < 0.5
  const crescent = phase < 0.25 || phase > 0.75
  const lit = `M${cx} ${n1(cy - r)} A${n1(r)} ${n1(r)} 0 0 ${waxing ? 1 : 0} ${cx} ${n1(cy + r)} A${n1(inner)} ${n1(r)} 0 0 ${waxing === crescent ? 0 : 1} ${cx} ${n1(cy - r)} Z`
  return (
    <g>
      <Card box={box} />
      <Head box={box}>Moon</Head>
      <circle cx={cx} cy={cy} r={r} fill={T.mono ? T.text : '#000000'} stroke={T.text} strokeWidth={1.2 * K} />
      <path d={lit} fill={T.moon} />
      <Say x={cx} y={box.y + box.h - 24 * K} size={13} bold anchor="middle">{name}</Say>
      <Say x={cx} y={box.y + box.h - 8 * K} size={12} anchor="middle">{full >= 29 || full < 1 ? 'Full now' : full === 1 ? 'Full tomorrow' : `Full in ${full} days`}</Say>
    </g>
  )
}

function Wind({ w, box }: { w: any; box: Box }) {
  const { current: c } = w.data
  const cx = box.x + box.w / 2
  const r = Math.min((box.h - 66 * K) / 2, box.w * 0.26)
  const cy = box.y + 24 * K + r
  return (
    <g>
      <Card box={box} />
      <Head box={box}>Wind</Head>
      <circle cx={cx} cy={cy} r={r} fill={T.track} stroke={T.text} strokeWidth={1.2 * K} />
      <Arrow x={cx} y={cy} s={r * 1.5} from={c.wind_direction_10m} />
      <Say x={cx} y={box.y + box.h - 24 * K} size={13} bold anchor="middle">{`${compass(c.wind_direction_10m)} ${Math.round(c.wind_speed_10m)} ${w.unit.wind}`}</Say>
      <Say x={cx} y={box.y + box.h - 8 * K} size={12} anchor="middle">{`Gusts ${Math.round(c.wind_gusts_10m)}`}</Say>
    </g>
  )
}

const AIR: [number, string, string][] = [
  [20, 'Good', '#1fb050'], [40, 'Fair', '#b4d41e'], [60, 'Moderate', '#ffd400'], [80, 'Poor', '#ff8200'], [100, 'Very poor', '#e11919'], [1e9, 'Extreme', '#8a1060'],
]
const POLLEN: [string, string][] = [['alder_pollen', 'Alder'], ['birch_pollen', 'Birch'], ['grass_pollen', 'Grass'], ['mugwort_pollen', 'Mugwort'], ['ragweed_pollen', 'Ragweed'], ['olive_pollen', 'Olive']]
function Air({ w, box }: { w: any; box: Box }) {
  const { air } = w
  const L = box.x + 10 * K
  if (!air || air.european_aqi == null) return <g><Card box={box} /><Head box={box}>Air</Head><Say x={L} y={box.y + 40 * K} size={13}>No reading</Say></g>
  const aqi = air.european_aqi
  const level = AIR.findIndex(([most]) => aqi <= most)
  const width = box.w - 20 * K
  const part = width / AIR.length
  const bar = box.y + 48 * K
  const most = POLLEN.map(([key, name]) => [air[key] ?? 0, name] as [number, string]).sort((a, b) => b[0] - a[0])[0]
  const round = (v: number) => (v == null ? '-' : Math.round(v))
  const gap = Math.min(17 * K, (box.y + box.h - bar - 14 * K) / 3)
  return (
    <g>
      <Card box={box} />
      <Head box={box}>Air</Head>
      <Say x={L} y={box.y + 37 * K} size={15} bold>{`${AIR[level][1]}, ${Math.round(aqi)}`}</Say>
      {AIR.map(([, , color], i) => (
        <rect x={L + i * part + K} y={bar - (i === level ? 3 * K : 0)} width={part - 2 * K} height={(i === level ? 12 : 6) * K} fill={T.mono ? (i === level ? T.text : T.card) : color} stroke={i === level || T.mono ? T.text : 'none'} strokeWidth={1.2 * K} />
      ))}
      <Say x={L} y={bar + 8 * K + gap} size={12}>{`PM2.5 ${round(air.pm2_5)}, PM10 ${round(air.pm10)}`}</Say>
      <Say x={L} y={bar + 8 * K + gap * 2} size={12}>{`NO2 ${round(air.nitrogen_dioxide)}, O3 ${round(air.ozone)}`}</Say>
      <Say x={L} y={bar + 8 * K + gap * 3} size={12}>{most[0] >= 1 ? `${most[1]} pollen ${Math.round(most[0])}` : 'No pollen'}</Say>
    </g>
  )
}

// ------------------------------------------------------------------ the page

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const state = app.state
  const mode = state.contrast || 'auto'
  T = mode === 'high' || (mode === 'auto' && app.frame.color === false) ? HIGH : COLOR
  twelve = state.clock === '12h'
  const wide = W > H * 1.1 && W >= 600
  K = Math.max(0.95, wide ? Math.min(W / 800, H / 480) : Math.min(W / 600, H / 800))

  const w: any = load(state)
  w.fahrenheit = state.temperatureUnit === 'fahrenheit'
  w.unit = {
    rain: state.precipitationUnit === 'inch' ? 'in' : 'mm',
    wind: ({ ms: 'm/s', mph: 'mph', kn: 'kn' } as any)[state.windSpeedUnit] || 'km/h',
  }

  const g = 6 * K // between the parts
  const parts = []
  const tiles = (box: Box, columns: number) => {
    const rows = 4 / columns
    const tw = (box.w - g * (columns - 1)) / columns
    const th = (box.h - g * (rows - 1)) / rows
    return [Sun, Moon, Wind, Air].map((Tile, i) => (
      <Tile w={w} box={{ x: box.x + (i % columns) * (tw + g), y: box.y + Math.floor(i / columns) * (th + g), w: tw, h: th }} />
    ))
  }
  if (wide) {
    const left = (W - 3 * g) * 0.49
    const right = W - 3 * g - left
    const now = (H - 3 * g) * 0.45
    const hours = (H - 3 * g) * 0.42
    parts.push(<Now w={w} box={{ x: g, y: g, w: left, h: now }} />)
    parts.push(...tiles({ x: g, y: now + 2 * g, w: left, h: H - now - 3 * g }, 2))
    parts.push(<Hours w={w} box={{ x: left + 2 * g, y: g, w: right, h: hours }} />)
    parts.push(<Days w={w} box={{ x: left + 2 * g, y: hours + 2 * g, w: right, h: H - hours - 3 * g }} />)
  } else {
    // What a short canvas has no room for goes: the tiles, then the days.
    const room = H / K
    const inner = W - 2 * g
    const now = room < 420 ? H - 2 * g : 206 * K
    parts.push(<Now w={w} box={{ x: g, y: g, w: inner, h: now }} />)
    let y = now + 2 * g
    if (room >= 420) {
      const last = room >= 700 ? 134 * K : 0
      const rest = H - y - g - (last ? last + g : 0)
      const hours = room >= 560 ? rest * 0.45 : rest
      parts.push(<Hours w={w} box={{ x: g, y, w: inner, h: hours }} />)
      y += hours + g
      if (room >= 560) {
        parts.push(<Days w={w} box={{ x: g, y, w: inner, h: rest - hours - g }} />)
        y += rest - hours
      }
      if (last) parts.push(...tiles({ x: g, y, w: inner, h: last }, 4))
    }
  }
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <rect x="0" y="0" width={W} height={H} fill={T.page} />
      {parts}
    </svg>
  )
}
