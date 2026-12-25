// Climate clock: the time as large as the panel lets it be, the date, and the
// temperature and humidity inside, as this frame's own sensor reads them
// (frameos.climate()). With a place set, the weather outside stands beside
// it, from the network (outside.ts), each said to be what it is.
//
// It wakes as the minute turns, or as its own refresh interval says when that
// is longer (300: every five minutes, for a frame on its battery).

import { outside } from './outside'

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

const Drop = ({ x, y, s, fill }: any) => <path d={`M ${x} ${y - s} C ${x + s * 0.2} ${y - s * 0.6} ${x + s * 0.62} ${y - s * 0.1} ${x + s * 0.62} ${y + s * 0.32} A ${s * 0.62} ${s * 0.62} 0 0 1 ${x - s * 0.62} ${y + s * 0.32} C ${x - s * 0.62} ${y - s * 0.1} ${x - s * 0.2} ${y - s * 0.6} ${x} ${y - s} Z`} fill={fill} />

const Thermometer = ({ x, y, s, fill, inside }: any) => (
  <g>
    <rect x={x - s * 0.26} y={y - s} width={s * 0.52} height={s * 1.5} rx={s * 0.26} fill={fill} />
    <circle cx={x} cy={y + s * 0.5} r={s * 0.45} fill={fill} />
    <rect x={x - s * 0.1} y={y - s * 0.8} width={s * 0.2} height={s * 0.6} fill={inside} />
  </g>
)

/** A band of air: what it is and who says so, then the two numbers. */
function Air({ x, y, w, h, fill, ink, title, source, temperature, humidity }: any) {
  const pad = Math.min(w * 0.05, h * 0.14)
  const said = `${title}: ${source}`
  const small = Math.min(Math.max(14, h * 0.17), (w - pad * 2) / (said.length * 0.54))
  const value = Math.min(h * 0.46, w * 0.13)
  const mark = value * 0.42
  const wide = (text: string) => mark * 1.6 + text.length * value * 0.53
  // The room left over is shared out around the two.
  const gap = Math.max(0, w - wide(temperature) - wide(humidity)) / 3
  const heatX = x + gap
  const waterX = x + gap * 2 + wide(temperature)
  const top = y + pad + small
  const cy = top + (y + h - top) / 2
  const number = { y: cy + value * 0.35, fontSize: value, fontWeight: 'bold', fill: ink }
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} fill={fill} />
      <text x={x + w / 2} y={y + pad + small * 0.8} fontSize={small} textAnchor="middle" fill={ink}>{said}</text>
      <Thermometer x={heatX + mark * 0.5} y={cy} s={mark} fill={ink} inside={fill} />
      <text x={heatX + mark * 1.6} {...number}>{temperature}</text>
      <Drop x={waterX + mark * 0.65} y={cy} s={mark} fill={ink} />
      <text x={waterX + mark * 1.6} {...number}>{humidity}</text>
    </g>
  )
}

export function get(app: any, context: any) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const flat = app.frame.color === false
  const now = new Date()
  const every = Math.max(60, Number(app.state.refreshInterval) || 60)
  frameos.setNextSleep(every - ((Date.now() / 1000) % every))

  const degrees = (c: any) => (typeof c === 'number' ? `${(app.state.temperatureUnit === 'fahrenheit' ? c * 1.8 + 32 : c).toFixed(1)}°` : '--')
  const percent = (h: any) => (typeof h === 'number' ? `${Math.round(h)}%` : '--')
  const sensor = app.frame.climate === true
  const air = sensor ? frameos.climate(Number(app.state.correction) || 0) : { temperature: 21.4, humidity: 46 }
  const place = String(app.state.location || '').trim()
  const weather = place ? outside(place, Date.now()) : null

  const twelve = app.state.clock === '12h'
  const hour = twelve ? now.getHours() % 12 || 12 : now.getHours()
  const hh = twelve ? String(hour) : String(hour).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const date = `${DAYS[now.getDay()]}, ${MONTHS[now.getMonth()]} ${now.getDate()}`

  const ink = flat ? '#000000' : '#ffffff'
  const back = flat ? '#ffffff' : '#00124e'
  const tall = H > W
  const cx = W / 2
  // The air along the bottom, inside and outside side by side or, on a tall
  // frame, one over the other; the clock in what is left.
  const bandH = tall ? H * (weather ? 0.17 : 0.2) : H * 0.32
  const room = H - bandH * (tall && weather ? 2 : 1)
  const dateSize = Math.min(W * 0.068, room * 0.13)
  const digits = tall ? Math.min(W * 0.72, room * 0.44) : Math.min(W * 0.34, room * 0.78)
  const middle = (room - dateSize * 1.6) / 2
  const inside = {
    x: 0, y: room, w: weather && !tall ? W / 2 : W, h: bandH, title: 'Inside', source: sensor ? "this frame's sensor" : 'a demo, no sensor',
    temperature: degrees(air?.temperature), humidity: percent(air?.humidity), fill: flat ? '#000000' : '#a63d20', ink: '#ffffff',
  }
  const line = Math.max(2, Math.min(W, H) * 0.006)
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill={back} />
      {tall ? (
        <g>
          <text x={cx} y={middle - digits * 0.06} fontSize={digits} fontWeight="bold" textAnchor="middle" fill={ink}>{hh}</text>
          <text x={cx} y={middle + digits * 0.8} fontSize={digits} fontWeight="bold" textAnchor="middle" fill={ink}>{mm}</text>
        </g>
      ) : (
        <text x={cx} y={middle + digits * 0.37} fontSize={digits} fontWeight="bold" textAnchor="middle" fill={ink}>{`${hh}:${mm}`}</text>
      )}
      <text x={cx} y={room - dateSize * 0.8} fontSize={dateSize} textAnchor="middle" fill={ink}>{date}</text>
      <Air {...inside} />
      {weather && (
        <Air x={tall ? 0 : W / 2} y={tall ? room + bandH : room} w={inside.w} h={bandH} title="Outside" source={`${weather.name}, ${weather.problem || 'online'}`}
          temperature={degrees(weather.temperature)} humidity={percent(weather.humidity)} fill={flat ? '#ffffff' : '#0b5f73'} ink={ink} />
      )}
      {weather && flat && !tall && <rect x={W / 2} y={room} width={W / 2} height={line} fill={ink} />}
    </svg>
  )
}
