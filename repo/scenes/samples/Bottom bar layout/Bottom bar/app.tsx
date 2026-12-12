// A bar below the scene it wraps: the date, the time, the Wi-Fi signal and the battery.
const pad = (n) => String(n).padStart(2, '0')
const on = (value) => value === true || value === 'true'

const clock = (now, seconds) =>
  `${pad(now.getHours())}:${pad(now.getMinutes())}${seconds ? `:${pad(now.getSeconds())}` : ''}`

// Four bars for the Wi-Fi signal, nothing on a frame that cannot tell.
function Signal({ rssi, color }) {
  if (rssi === null) {
    // On no network: the bars faint, a cross over them.
    return (
      <svg viewBox="0 0 40 30" className="w-[4vh] h-[3vh]">
        {[12, 18, 24, 30].map((height, i) => (
          <rect x={i * 11} y={30 - height} width={7} height={height} fill={color} fillOpacity={0.3} />
        ))}
        <path d="M2 2L11 11M11 2L2 11" fill="none" stroke={color} strokeWidth={3} />
      </svg>
    )
  }
  if (typeof rssi !== 'number') return null
  const level = rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : 1
  return (
    <div className="flex items-end gap-[0.4vh] h-[3vh]">
      {[1.2, 1.8, 2.4, 3].map((height, i) => (
        <div className={`w-[0.7vh] h-[${height}vh] bg-[${color}] ${i < level ? '' : 'opacity-30'}`} />
      ))}
    </div>
  )
}

const Battery = ({ percent }) => (typeof percent === 'number' ? <span>{`${percent}%`}</span> : null)
const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function get(app) {
  // A scene that asks for the whole panel (its "Full screen" setting) gets it.
  if (app.frame.fullScreen) return <yield />
  const { barColor, textColor, showSeconds } = app.state
  const now = new Date()
  return (
    <div className={`flex flex-col w-full h-full bg-[${barColor}] text-[${textColor}]`}>
      <yield />
      <div className="flex items-center h-[9vh] px-[3vw] gap-[2vw]">
        <span className="flex-1 text-[3.6vh] font-semibold truncate">
          {`${days[now.getDay()]} ${now.getDate()} ${months[now.getMonth()]}`}
        </span>
        <span className="text-[5vh] font-bold">{clock(now, on(showSeconds))}</span>
        <div className="flex-1 flex items-center justify-end gap-[1.5vw] text-[3vh] font-semibold">
          <Signal rssi={app.frame.wifiRssi} color={textColor} />
          <Battery percent={app.frame.batteryPercent} />
        </div>
      </div>
    </div>
  )
}
