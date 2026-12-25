// Comfort zone: the room as a dot on a chart of temperature and humidity, the
// stretch most people are comfortable in marked, with one word for how the
// air is and one line on what would help. The reading is the frame's own
// (frameos.climate()).

const RANGE = { t0: 10, t1: 34, good: { t0: 20, t1: 26, h0: 30, h1: 60 } }

/** How the air is, and what would help. */
export function verdict(celsius: number, humidity: number): { word: string; advice: string } {
  const { t0, t1, h0, h1 } = RANGE.good
  const heat = celsius < t0 ? 'Cool' : celsius > t1 ? 'Warm' : ''
  const water = humidity < h0 ? 'dry' : humidity > h1 ? 'humid' : ''
  const word = heat && water ? `${heat} and ${water}` : heat || (water && water[0].toUpperCase() + water.slice(1)) || 'Comfortable'
  const advice =
    humidity > 70 ? 'Damp enough for mould: air the room'
    : water === 'humid' ? 'Air the room for ten minutes'
    : water === 'dry' ? 'A humidifier or drying laundry helps'
    : heat === 'Cool' ? 'Time for a jumper, or the heating'
    : heat === 'Warm' ? 'Shade the windows, air it at night'
    : 'Nothing to do'
  return { word, advice }
}

export function get(app: any, context: any) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const flat = app.frame.color === false
  const fahrenheit = app.state.temperatureUnit === 'fahrenheit'
  const degrees = (c: number) => (fahrenheit ? c * 1.8 + 32 : c)
  const sensor = app.frame.climate === true
  const air = sensor ? frameos.climate(Number(app.state.correction) || 0) : { temperature: 22.4, humidity: 46 }
  // The sensor did not answer: look again soon.
  if (!air) frameos.setNextSleep(30)
  const said = air ? verdict(air.temperature, air.humidity) : { word: 'No reading', advice: 'The sensor did not answer' }

  const ink = flat ? '#000000' : '#ffffff'
  const back = flat ? '#ffffff' : '#0b4a45'
  const zone = flat ? '#ffffff' : '#2f9e6b'
  const dot = flat ? '#000000' : '#ffcf4a'
  const S = Math.min(W, H)
  const tall = H > W
  const pad = S * 0.06
  const small = S * 0.048
  // The words beside the chart, or above it on a tall frame.
  const words = tall ? { x: pad, y: pad, w: W - pad * 2 } : { x: pad, y: pad, w: W * 0.4 - pad }
  const box = tall
    ? { x: pad + small * 1.9, y: H * 0.4, w: W - pad * 2 - small * 1.9, h: H * 0.6 - pad - small * 1.6 }
    : { x: W * 0.44 + small * 1.9, y: pad, w: W * 0.56 - pad - small * 1.9, h: H - pad * 2 - small * 1.6 }
  const px = (c: number) => box.x + ((Math.max(RANGE.t0, Math.min(RANGE.t1, c)) - RANGE.t0) / (RANGE.t1 - RANGE.t0)) * box.w
  const py = (h: number) => box.y + box.h - (Math.max(0, Math.min(100, h)) / 100) * box.h
  const { good } = RANGE
  const line = Math.max(2, S * 0.005)
  const thin = Math.max(1, S * 0.0025)
  const dash = `${S * 0.008} ${S * 0.014}`

  // The word fits its room, on two lines where it is two words and a joint.
  const lines = said.word.includes(' and ') ? [said.word.replace(/ and .*/, ' and'), said.word.replace(/.* and /, '')] : [said.word]
  const longest = Math.max(...lines.map((l) => l.length))
  const head = Math.min(S * 0.13, words.w / (longest * 0.58))
  const advice: string[] = ['']
  const room = Math.floor(words.w / (small * 0.54))
  for (const word of (sensor ? said.advice : 'No climate sensor: a demo').split(' ')) {
    const last = advice[advice.length - 1]
    if (last && last.length + 1 + word.length > room) advice.push(word)
    else advice[advice.length - 1] = last ? `${last} ${word}` : word
  }
  const value = Math.min(S * 0.12, words.w / 4.6)
  const yHead = words.y + head * 0.8
  const yAdvice = yHead + (lines.length - 1) * head * 1.05 + small * 1.7
  const yValue = tall ? box.y - pad * 0.9 : H - pad
  const degreeMarks = [10, 14, 18, 22, 26, 30, 34]
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill={back} />
      {lines.map((l, i) => <text x={words.x} y={yHead + i * head * 1.05} fontSize={head} fontWeight="bold" fill={ink}>{l}</text>)}
      {advice.map((l, i) => <text x={words.x} y={yAdvice + i * small * 1.3} fontSize={small} fill={ink}>{l}</text>)}
      {sensor && <text x={words.x} y={yValue - value * 0.95} fontSize={Math.min(small, words.w / 15.5)} fill={ink}>Inside, this frame's sensor:</text>}
      {air && (
        <text x={words.x} y={yValue} fontSize={value} fontWeight="bold" fill={ink}>
          {`${degrees(air.temperature).toFixed(1)}° ${Math.round(air.humidity)}%`}
        </text>
      )}
      <rect x={px(good.t0)} y={py(good.h1)} width={px(good.t1) - px(good.t0)} height={py(good.h0) - py(good.h1)} rx={S * 0.02} fill={zone} stroke={ink} strokeWidth={line} />
      {degreeMarks.map((c) => (
        <g>
          <line x1={px(c)} y1={box.y + box.h} x2={px(c)} y2={box.y + box.h + small * 0.3} stroke={ink} strokeWidth={thin} />
          <text x={px(c)} y={box.y + box.h + small * 1.35} fontSize={small * 0.85} textAnchor="middle" fill={ink}>{`${Math.round(degrees(c))}°`}</text>
        </g>
      ))}
      {[0, 30, 60, 100].map((h) => (
        <text x={box.x - small * 0.4} y={py(h) + small * (h === 100 ? 0.65 : h === 0 ? 0 : 0.3)} fontSize={small * 0.85} textAnchor="end" fill={ink}>{`${h}%`}</text>
      ))}
      <path d={`M ${box.x} ${box.y} V ${box.y + box.h} H ${box.x + box.w}`} fill="none" stroke={ink} strokeWidth={line} />
      {air && (
        <g>
          <line x1={box.x} y1={py(air.humidity)} x2={px(air.temperature)} y2={py(air.humidity)} stroke={ink} strokeWidth={thin} strokeDasharray={dash} />
          <line x1={px(air.temperature)} y1={py(air.humidity)} x2={px(air.temperature)} y2={box.y + box.h} stroke={ink} strokeWidth={thin} strokeDasharray={dash} />
          <circle cx={px(air.temperature)} cy={py(air.humidity)} r={S * 0.032} fill={dot} stroke={flat ? '#ffffff' : '#000000'} strokeWidth={line} />
        </g>
      )}
    </svg>
  )
}
