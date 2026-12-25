// Climate clock: the time as large as the panel lets it be, the date, and the
// temperature and humidity where the frame stands (frameos.climate()).
//
// It wakes as the minute turns, or as its own refresh interval says when that
// is longer (300: every five minutes, for a frame on its battery).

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

export function get(app: any, context: any) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const flat = app.frame.color === false
  const now = new Date()
  const every = Math.max(60, Number(app.state.refreshInterval) || 60)
  frameos.setNextSleep(every - ((Date.now() / 1000) % every))

  const sensor = app.frame.climate === true
  const air = sensor ? frameos.climate(Number(app.state.correction) || 0) : { temperature: 21.4, humidity: 46 }
  const degrees = air && (app.state.temperatureUnit === 'fahrenheit' ? air.temperature * 1.8 + 32 : air.temperature)
  const temperature = air ? `${degrees.toFixed(1)}°` : '--'
  const humidity = air ? `${Math.round(air.humidity)}%` : '--'

  const twelve = app.state.clock === '12h'
  const hour = twelve ? now.getHours() % 12 || 12 : now.getHours()
  const hh = twelve ? String(hour) : String(hour).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const date = `${DAYS[now.getDay()]}, ${MONTHS[now.getMonth()]} ${now.getDate()}`

  const ink = flat ? '#000000' : '#ffffff'
  const back = flat ? '#ffffff' : '#00124e'
  const band = flat ? '#000000' : '#a63d20'
  const onBand = '#ffffff'
  const tall = H > W
  const cx = W / 2
  // The band with the room's air along the bottom, the clock in what is left.
  const bandH = tall ? H * 0.2 : H * 0.26
  const room = H - bandH
  const dateSize = Math.min(W * 0.068, room * 0.13)
  const digits = tall ? Math.min(W * 0.72, room * 0.44) : Math.min(W * 0.34, room * 0.78)
  const middle = (room - dateSize * 1.6) / 2
  const value = Math.min(bandH * 0.52, W * 0.12)
  const mark = value * 0.42
  // Both readings, the room left over shared out around them.
  const wide = (text: string) => mark * 1.6 + text.length * value * 0.53
  const gap = (W - wide(temperature) - wide(humidity)) / 3
  const y = H - bandH / 2
  const Air = ({ x, text, children }: any) => (
    <g>
      {children}
      <text x={x + mark * 1.6} y={y + value * 0.35} fontSize={value} fontWeight="bold" fill={onBand}>{text}</text>
    </g>
  )
  const heatX = gap
  const waterX = gap * 2 + wide(temperature)
  const under = sensor ? date : `${date} (no sensor: a demo)`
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
      <text x={cx} y={room - dateSize * 0.8} fontSize={Math.min(dateSize, (W * 0.92) / (under.length * 0.54))} textAnchor="middle" fill={ink}>
        {under}
      </text>
      <rect x={0} y={H - bandH} width={W} height={bandH} fill={band} />
      <Air x={heatX} text={temperature}><Thermometer x={heatX + mark * 0.5} y={y} s={mark} fill={onBand} inside={band} /></Air>
      <Air x={waterX} text={humidity}><Drop x={waterX + mark * 0.65} y={y} s={mark} fill={onBand} /></Air>
    </svg>
  )
}
