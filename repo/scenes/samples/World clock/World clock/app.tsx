// A world clock: a dot map of the world lit where the sun is up right now,
// twilight along the terminator and night beyond it, the cities marked on
// it, and a card per city with its time, how far it is ahead or behind, and
// its weather. It draws on the minute.
import { timeText, secondsToNextMinute, two } from './time'
import { subsolarPoint, sunAltitudeFrom } from './sun'
import { LAND_COLUMNS, isLand } from './land'

// Map rows from 84N to 60S (the land worth a dot), 3 degrees each.
const FIRST_ROW = 2
const LAST_ROW = 49

// A land dot's color by the sun's altitude there.
const SHADES: [number, string][] = [
  [-12, '#25324f'],
  [-6, '#4a4a72'],
  [-2, '#9a6f84'],
  [1, '#d9976b'],
  [5, '#f0cb86'],
  [12, '#f6e2a8'],
]

function hex(value: number) {
  const text = Math.max(0, Math.min(255, Math.round(value))).toString(16)
  return text.length < 2 ? '0' + text : text
}

function mix(a: string, b: string, t: number) {
  const pa = parseInt(a.substring(1), 16)
  const pb = parseInt(b.substring(1), 16)
  return '#' + hex(((pa >> 16) & 255) * (1 - t) + ((pb >> 16) & 255) * t) +
    hex(((pa >> 8) & 255) * (1 - t) + ((pb >> 8) & 255) * t) + hex((pa & 255) * (1 - t) + (pb & 255) * t)
}

function shadeAt(altitude: number) {
  if (altitude <= SHADES[0][0]) return SHADES[0][1]
  for (let i = 1; i < SHADES.length; i++) {
    if (altitude <= SHADES[i][0]) {
      return mix(SHADES[i - 1][1], SHADES[i][1], (altitude - SHADES[i - 1][0]) / (SHADES[i][0] - SHADES[i - 1][0]))
    }
  }
  return SHADES[SHADES.length - 1][1]
}

// The looks: the night sky, black ink on white where the panel shows no color
// (a dot's size says day or night there, not a grey), and solid inks on color
// e-paper, where a tint or a glow dithers to confetti.
const THEMES = {
  color: {
    page: '#0b1220', map: '#0e1729', glow: true, card: '#131d31', rim: '', head: '#8ea0bf', name: '#a9b6cf',
    text: '#ffffff', sub: '#8ea0bf', day: '#f0cb86', night: '#6d7fb3', sunIcon: '#f0cb86', moonIcon: '#9fb0de',
    sun: '#ffe39b', city: '#ffffff', halo: '', dayName: '#f0cb86', nightName: '#9fb0de',
  },
  high: {
    page: '#ffffff', map: '#ffffff', glow: false, card: '#ffffff', rim: '#000000', head: '#000000', name: '#000000',
    text: '#000000', sub: '#000000', day: '#000000', night: '#000000', sunIcon: '#000000', moonIcon: '#000000',
    sun: '#000000', city: '#000000', halo: '#ffffff', dayName: '#000000', nightName: '#000000',
  },
  inks: {
    page: '#000000', map: '#000000', glow: false, card: '#000000', rim: '#ffffff', head: '#ffffff', name: '#ffffff',
    text: '#ffffff', sub: '#ffffff', day: '#ffff00', night: '#ffffff', sunIcon: '#ffff00', moonIcon: '#ffffff',
    sun: '#ffff00', city: '#ffffff', halo: '#000000', dayName: '#ffff00', nightName: '#ffffff',
  },
}

function lookOf(app: FrameOSApp) {
  const mode = app.state.contrast || 'auto'
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return 'high'
  if (mode === 'auto' && app.frame.paper === true) return 'inks'
  return 'color'
}

// A land dot by the sun's altitude there: its color, and its size, which is
// what tells day from night in black and white (night is the full dot).
function dotOf(look: string, altitude: number) {
  if (look === 'high') return { color: '#000000', size: altitude <= -6 ? 1 : altitude <= 0 ? 0.75 : 0.5 }
  if (look === 'inks') return { color: altitude <= -6 ? '#0000ff' : altitude <= 0 ? '#ff0000' : '#ffff00', size: 1 }
  return { color: shadeAt(altitude), size: 1 }
}

function offsetText(seconds: number, short = false) {
  if (seconds === 0) return short ? '±0h' : 'Same time'
  const sign = seconds > 0 ? '+' : '−'
  const minutes = Math.round(Math.abs(seconds) / 60)
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return sign + h + (m ? ':' + two(m) : '') + 'h'
}

const Sun = ({ className }) => (
  <svg viewBox="0 0 24 24" className={className}>
    <circle cx={12} cy={12} r={5} fill="currentColor" />
    <path d="M12 1v3M12 20v3M1 12h3M20 12h3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />
  </svg>
)
const Moon = ({ className }) => (
  <svg viewBox="0 0 24 24" className={className}>
    <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" fill="currentColor" />
  </svg>
)

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const cities = Array.isArray(app.config.cities) ? app.config.cities : []
  if (!cities.length) {
    throw new Error('No cities yet')
  }
  const look = lookOf(app)
  const t = THEMES[look]
  const twelve = app.config.clock === '12h'
  const nowDate = new Date()
  const now = nowDate.getTime()
  frameos.setNextSleep(secondsToNextMinute(nowDate))
  const homeOffset = -nowDate.getTimezoneOffset() * 60
  const homeDay = Math.floor((now + homeOffset * 1000) / 86400000)

  const portrait = H > W
  const pad = Math.round(Math.min(W, H) * 0.035)
  const gap = Math.round(pad * 0.5)
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the header pads its ends, the
  // cards stop short of the bottom corners (their words are in from their
  // sides), and the list, whose words run to its sides, sits in from them.
  const corner = context.cornerRadius || 0
  const ends = Math.max(pad, Math.ceil(corner * 0.6))
  const edge = Math.max(pad, Math.ceil(corner * 0.35))
  const n = cities.length
  const longest = Math.max(...cities.map((city) => String(city.name).length))
  const rows = LAST_ROW - FIRST_ROW + 1
  // A card a city (its name, its time, how far ahead and its weather) where
  // a row of them leaves every name whole and every line inside its card:
  // the column count that gives the biggest names. Where none does (a watch,
  // a 2.8" screen, a 272 px strip), a line a city.
  const cardsFor = (columns: number) => {
    const cardW = Math.floor((W - pad * 2 - gap * (columns - 1)) / columns)
    const cardRows = Math.ceil(n / columns)
    const cardH = Math.round(Math.min(H * (portrait ? 0.13 : 0.2), (H * (portrait ? 0.55 : 0.42)) / cardRows))
    // A capital is about 0.6 of its size wide in FiraGO bold; the icon and the padding are three more.
    const small = Math.min(Math.round(cardH * 0.17), Math.floor(cardW / (longest * 0.6 + 3)))
    const cardText = Math.round(Math.min(cardH * 0.42, cardW * 0.2))
    const fits = small >= 10 && small * 2.4 + cardText + 8 <= cardH
    return { columns, cardW, cardRows, cardH, small, cardText, fits }
  }
  let cards = null
  for (let columns = Math.min(n, portrait ? (W >= 640 ? 3 : 2) : 4); columns >= 2; columns--) {
    const option = cardsFor(columns)
    if (option.fits && (!cards || option.small > cards.small)) cards = option
  }
  // The list: a line a city, in one column or two, the map beside it on a
  // wide strip and above it elsewhere.
  const wide = !cards && W >= H * 2
  // A line: the icon, the name, the time (wider on a 12-hour clock), the offset and the weather.
  const lineEms = longest * 0.6 + 10 + (twelve ? 2.2 : 0)
  const listColumns = !cards && !wide && (W - pad * 2 - gap) / 2 / lineEms >= 11 ? 2 : 1
  const listRows = Math.ceil(n / listColumns)
  const listW = wide ? Math.min(W * 0.5, (W - edge * 2) * 0.45) : (W - edge * 2 - gap * (listColumns - 1)) / listColumns
  const listSize = Math.max(10, Math.floor(Math.min(listW / lineEms, (wide ? H * 0.75 : H * 0.55) / listRows / 1.75)))
  const small = cards ? Math.max(10, cards.small) : listSize
  const headerH = small * 1.4 + pad
  const room = cards
    ? H - headerH - cards.cardRows * cards.cardH - (cards.cardRows - 1) * gap - pad - edge
    : wide
      ? H - headerH - pad - edge
      : H - headerH - listRows * Math.round(listSize * 1.75) - pad - edge
  const roomW = cards ? W - pad * 2 : wide ? W - edge * 2 - gap * 2 - listW : W - edge * 2
  // A round panel: the map across the top of the circle, as wide as the
  // circle is where its top edge is, and the cities a centred list under it.
  const round = context.round === true
  const R = Math.min(W, H) / 2 - 12
  const mapTopDy = R * 0.72
  const mapW = round
    ? Math.round(2 * Math.sqrt(R * R - mapTopDy * mapTopDy))
    : Math.round(Math.min(roomW, (room * LAND_COLUMNS) / rows))
  const cell = mapW / LAND_COLUMNS
  const mapH = Math.round(cell * rows)

  // The land as dots, one path a shade so the map stays a handful of elements.
  const subsolar = subsolarPoint(now)
  const byShade: Record<string, { color: string; width: number; d: string[] }> = {}
  // A big panel on an ESP32 has the least memory to spare: there a dot
  // stands for four cells (6 degrees), elsewhere for one (3 degrees).
  const block = app.frame.embedded && W * H > 1000000 ? 2 : 1
  const dot = cell * block
  const r = dot * 0.36
  for (let row = FIRST_ROW; row + block - 1 <= LAST_ROW; row += block) {
    const latitude = 90 - (row + block / 2) * 3
    const cy = (row - FIRST_ROW + block / 2) * cell
    for (let column = 0; column + block - 1 < LAND_COLUMNS; column += block) {
      let land = 0
      for (let dr = 0; dr < block; dr++) for (let dc = 0; dc < block; dc++) if (isLand(column + dc, row + dr)) land++
      if (land * 2 < block * block || land === 0) continue
      const longitude = -180 + (column + block / 2) * 3
      const altitude = sunAltitudeFrom(subsolar, latitude, longitude)
      const bucket = Math.round(Math.max(-12, Math.min(12, altitude)) / 2) * 2
      const key = String(bucket)
      const cx = (column + block / 2) * cell
      if (!byShade[key]) {
        const shade = dotOf(look, bucket)
        byShade[key] = { color: shade.color, width: r * 2 * shade.size, d: [] }
      }
      // A dot is a tiny round-capped stroke: far less to hold than a circle.
      byShade[key].d.push(`M${cx.toFixed(1)} ${cy.toFixed(1)}h0.1`)
    }
  }
  const project = (latitude: number, longitude: number) => [
    ((longitude + 180) / 360) * mapW,
    ((90 - latitude) / 3 - FIRST_ROW) * cell,
  ]
  const [sunX, sunY] = project(subsolar.latitude, subsolar.longitude)
  const utc = new Date(now)
  const mapArt = { t, mapW, mapH, cell, byShade, sunX, sunY, cities, project }

  if (round) {
    return roundWorld({ W, H, R, mapTopDy, mapArt, cities, now, homeOffset, homeDay, subsolar, twelve, utc, t })
  }

  const map = (
    <svg viewBox={`0 0 ${mapW} ${mapH}`} className={`w-[${mapW}px] h-[${mapH}px]`}>
      {mapLayers(mapArt)}
    </svg>
  )
  const header = (
    <div className={`flex items-baseline justify-between px-[${ends}px] pt-[${Math.round(pad * 0.6)}px]`}>
      <span className={`font-bold uppercase text-[${small}px] text-[${t.head}]`}>World clock</span>
      <span className={`uppercase text-[${small}px] text-[${t.head}]`}>{`UTC ${two(utc.getUTCHours())}:${two(utc.getUTCMinutes())}`}</span>
    </div>
  )
  const facts = (city) => {
    const local = new Date(now + city.offset * 1000)
    return {
      when: timeText(local.getUTCHours(), local.getUTCMinutes(), twelve),
      day: Math.floor((now + city.offset * 1000) / 86400000) - homeDay,
      lit: sunAltitudeFrom(subsolar, city.latitude, city.longitude) > -0.8,
      temperature: city.temperature == null ? '' : `${Math.round(city.temperature)}°`,
    }
  }

  if (!cards) {
    const size = listSize
    const big = Math.round(size * 1.35)
    const lineH = Math.round(size * 1.75)
    const list = (
      <div className={`grid grid-cols-${listColumns} gap-x-[${gap * 2}px] w-[${wide ? Math.round(listW) : W - edge * 2}px]`}>
        {cities.map((city) => {
          const { when, day, lit, temperature } = facts(city)
          return (
            <div className={`flex items-center h-[${lineH}px] border-b-[1px] border-[${t.rim || '#26324a'}]`}>
              {lit ? <Sun className={`w-[${size}px] h-[${size}px] text-[${t.sunIcon}]`} /> : <Moon className={`w-[${size}px] h-[${size}px] text-[${t.moonIcon}]`} />}
              <span className={`flex-1 truncate ml-[${Math.round(size * 0.4)}px] text-[${size}px] uppercase font-bold text-[${t.name}]`}>{city.name}</span>
              <span className={`font-bold text-[${big}px] text-[${t.text}] ml-[${Math.round(size * 0.5)}px]`}>{when}</span>
              {day ? <span className={`text-[${size}px] font-bold text-[${t.text}] ml-[${Math.round(size * 0.2)}px]`}>{day > 0 ? '+1' : '−1'}</span> : null}
              <span className={`text-[${size}px] text-[${t.sub}] ml-[${Math.round(size * 0.5)}px]`}>{offsetText(city.offset - homeOffset, true)}</span>
              <span className={`text-[${size}px] text-[${t.sub}] ml-[${Math.round(size * 0.5)}px] w-[${Math.round(size * 1.7)}px] text-right`}>{temperature}</span>
            </div>
          )
        })}
      </div>
    )
    return (
      <div className={`flex flex-col w-full h-full bg-[${t.page}] text-[${t.text}] font-[FiraGO]`}>
        {header}
        {wide ? (
          <div className={`flex flex-1 items-center justify-between min-h-0 px-[${edge}px] pb-[${edge}px]`}>
            {map}
            {list}
          </div>
        ) : (
          <div className={`flex flex-col flex-1 items-center justify-center min-h-0 px-[${edge}px] pb-[${edge}px]`}>
            <div className={`flex flex-1 items-center justify-center min-h-0`}>{map}</div>
            {list}
          </div>
        )}
      </div>
    )
  }

  const { columns, cardW, cardH, cardText } = cards
  const sub = small
  return (
    <div className={`flex flex-col w-full h-full bg-[${t.page}] text-[${t.text}] font-[FiraGO]`}>
      {header}
      <div className="flex flex-1 items-center justify-center min-h-0">{map}</div>
      <div className={`flex flex-wrap justify-center gap-[${gap}px] px-[${pad}px] pb-[${edge}px]`}>
        {cities.map((city) => {
          const { when, day, lit, temperature } = facts(city)
          return (
            <div className={`flex flex-col justify-center w-[${cardW}px] h-[${cardH}px] rounded-lg bg-[${t.card}] ${t.rim ? 'border-[2px] border-t-[4px]' : 'border-t-[3px]'} border-[${lit ? t.day : t.night}] px-[${Math.round(small * 0.8)}px] overflow-hidden`}>
              <div className={`flex items-center justify-between text-[${small}px] text-[${t.name}] uppercase font-bold`}>
                <span className="truncate">{city.name}</span>
                {lit ? <Sun className={`w-[${small}px] h-[${small}px] text-[${t.sunIcon}]`} /> : <Moon className={`w-[${small}px] h-[${small}px] text-[${t.moonIcon}]`} />}
              </div>
              <div className={`font-bold text-[${cardText}px] leading-none mt-[2px]`}>{when}</div>
              <div className={`flex justify-between text-[${sub}px] text-[${t.sub}] mt-[3px]`}>
                <span className="truncate">{offsetText(city.offset - homeOffset) + (day > 0 ? ' · Tomorrow' : day < 0 ? ' · Yesterday' : '')}</span>
                <span>{temperature}</span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// The map's layers: its ground (and the glow round the sun, where it can
// show), the land a path a shade, the sun and the cities.
function mapLayers({ t, mapW, mapH, cell, byShade, sunX, sunY, cities, project }) {
  return [
    t.glow ? (
      <radialGradient id="daylight" gradientUnits="userSpaceOnUse" cx={sunX} cy={sunY} r={mapW * 0.3}>
        <stop offset="0" stopColor="#3b5a8c" stopOpacity="0.55" />
        <stop offset="1" stopColor="#3b5a8c" stopOpacity="0" />
      </radialGradient>
    ) : null,
    <rect width={mapW} height={mapH} fill={t.map} />,
    t.glow ? <rect width={mapW} height={mapH} fill="url(#daylight)" /> : null,
    ...Object.keys(byShade).map((key) => <path d={byShade[key].d.join('')} fill="none" stroke={byShade[key].color} strokeWidth={byShade[key].width} strokeLinecap="round" />),
    t.glow ? <circle cx={sunX} cy={sunY} r={cell * 2.4} fill="#ffd36b" opacity={0.25} /> : <circle cx={sunX} cy={sunY} r={cell * 2.2} fill="none" stroke={t.sun} strokeWidth={Math.max(1, cell * 0.45)} />,
    <circle cx={sunX} cy={sunY} r={cell * 1.3} fill={t.sun} />,
    ...cities.map((city) => {
      const [x, y] = project(city.latitude, city.longitude)
      return (
        <g>
          {t.halo ? <circle cx={x} cy={y} r={cell * 1.25} fill="none" stroke={t.halo} strokeWidth={cell * 1.1} /> : null}
          <circle cx={x} cy={y} r={cell * 1.25} fill="none" stroke={t.city} strokeWidth={Math.max(1, cell * 0.35)} />
          <circle cx={x} cy={y} r={cell * 0.45} fill={t.city} />
        </g>
      )
    }),
  ]
}

// A round panel's whole canvas: UTC in the top arc, the map under it, and a
// line per city: its name ending left of the middle (gold by day, blue by
// night), its time and weather starting right of it, each as wide as the
// circle is there.
function roundWorld({ W, H, R, mapTopDy, mapArt, cities, now, homeOffset, homeDay, subsolar, twelve, utc, t }) {
  const { mapW, mapH } = mapArt
  const cx = W / 2
  const cy = H / 2
  const k = Math.min(W, H) / 466
  const mapX = cx - mapW / 2
  const mapY = cy - mapTopDy
  const listTop = mapY + mapH + 10 * k
  const listBottom = cy + R - 4 * k
  const rowH = Math.min(30 * k, (listBottom - listTop) / cities.length)
  const firstY = listTop + (listBottom - listTop - rowH * cities.length) / 2 + rowH * 0.68
  const nameSize = Math.max(14, Math.round(rowH * 0.5))
  const timeSize = Math.max(15, Math.round(rowH * 0.62))
  const gapX = 8 * k
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill={t.page} />
      <text x={cx} y={mapY - 12 * k} fontFamily="FiraGO" fontWeight={700} fontSize={Math.max(14, Math.round(15 * k))} fill={t.head} textAnchor="middle">
        {`WORLD CLOCK · UTC ${two(utc.getUTCHours())}:${two(utc.getUTCMinutes())}`}
      </text>
      <g transform={`translate(${mapX.toFixed(1)} ${mapY.toFixed(1)})`}>
        {mapLayers(mapArt)}
      </g>
      {cities.map((city, i) => {
        const y = firstY + i * rowH
        const dy = Math.max(Math.abs(y - cy), Math.abs(y - timeSize * 0.8 - cy))
        const half = Math.sqrt(Math.max(0, R * R - dy * dy)) - gapX
        const local = new Date(now + city.offset * 1000)
        const day = Math.floor((now + city.offset * 1000) / 86400000) - homeDay
        const lit = sunAltitudeFrom(subsolar, city.latitude, city.longitude) > -0.8
        const temperature = city.temperature == null ? '' : `${Math.round(city.temperature)}°`
        const fits = Math.max(2, Math.floor(half / (nameSize * 0.64)))
        const upper = String(city.name).toUpperCase()
        const name = upper.length > fits ? upper.slice(0, fits - 1) + '…' : upper
        const when = timeText(local.getUTCHours(), local.getUTCMinutes(), twelve)
        // Where the circle is narrow, a short name lends the time its room:
        // the row's middle moves left so the day and the weather still fit
        // (R is 12 px inside the glass: the weather may use 10 of them).
        const dayText = day > 0 ? ' +1' : day < 0 ? ' −1' : ''
        const room = half + 10 * k
        const need = when.length * timeSize * 0.6 + (dayText.length + (temperature ? temperature.length + 1 : 0)) * nameSize * 0.6
        const shift = Math.max(0, Math.min(half - name.length * nameSize * 0.64, need - room))
        return (
          <g>
            <text x={cx - gapX - shift} y={y} fontFamily="FiraGO" fontWeight={700} fontSize={nameSize} fill={lit ? t.dayName : t.nightName} textAnchor="end">
              {name}
            </text>
            <text x={cx + gapX - shift} y={y} fontFamily="FiraGO" fontWeight={700} fontSize={timeSize} fill={t.text}>
              {when}
              <tspan fontSize={nameSize} fontWeight={400} fill={t.sub}>{dayText + (temperature && need <= room + shift ? ' ' + temperature : '')}</tspan>
            </text>
          </g>
        )
      })}
    </svg>
  )
}
