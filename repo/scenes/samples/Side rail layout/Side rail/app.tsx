// A rail beside the scene it wraps: the time stacked up, the date, the Wi-Fi signal and the battery.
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
  const { barColor, textColor, side } = app.state
  const now = new Date()
  const rail = (
    <div className="flex flex-col items-center justify-between w-[14vw] h-full py-[3vh]">
      <div className="flex flex-col items-center font-bold text-[7vh]">
        <span>{pad(now.getHours())}</span>
        <span>{pad(now.getMinutes())}</span>
      </div>
      <div className="flex flex-col items-center text-[3vh] font-semibold">
        <span>{days[now.getDay()]}</span>
        <span>{`${now.getDate()} ${months[now.getMonth()]}`}</span>
      </div>
      <div className="flex flex-col items-center gap-[1vh] text-[2.6vh] font-semibold">
        <Signal rssi={app.frame.wifiRssi} color={textColor} />
        <Battery percent={app.frame.batteryPercent} />
      </div>
    </div>
  )
  return (
    <div className={`flex w-full h-full bg-[${barColor}] text-[${textColor}]`}>
      {side === 'right' ? null : rail}
      <yield />
      {side === 'right' ? rail : null}
    </div>
  )
}
