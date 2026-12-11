// High fidelity weather panel for Open-Meteo data.
//
// Everything is drawn as responsive SVG that FrameOS rasterizes for the frame.
// Text uses native SVG <text> nodes; icons come from the "Weather icon set (JS)" app.


function esc(value) {
  return ('' + value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function textWidth(str, size) {
  return ('' + str).length * size * 0.58
}

function fitSize(str, size, maxWidth) {
  const w = textWidth(str, size)
  return w > maxWidth ? (size * maxWidth) / w : size
}

function text(str, x, y, size, color, weight, anchor) {
  const svgAnchor = anchor || 'start'
  const fontWeight = weight > size * 0.13 ? '700' : '600'
  return (
    '<text x="' + x.toFixed(2) + '" y="' + y.toFixed(2) + '"' +
    ' fill="' + esc(color) + '" font-family="PT Sans" font-size="' + size.toFixed(2) + '"' +
    ' font-weight="' + fontWeight + '" text-anchor="' + svgAnchor + '"' +
    ' dominant-baseline="alphabetic">' + esc(str) + '</text>'
  )
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function hexToRgb(hex) {
  const h = hex.charAt(0) === '#' ? hex.substring(1) : hex
  return [
    parseInt(h.substring(0, 2), 16),
    parseInt(h.substring(2, 4), 16),
    parseInt(h.substring(4, 6), 16),
  ]
}

function rgbToHex(r, g, b) {
  const to2 = (v) => {
    const s = Math.round(clamp(v, 0, 255)).toString(16)
    return s.length < 2 ? '0' + s : s
  }
  return '#' + to2(r) + to2(g) + to2(b)
}

function mix(hexA, hexB, t) {
  const a = hexToRgb(hexA)
  const b = hexToRgb(hexB)
  return rgbToHex(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t)
}

// Temperature to color, anchored on celsius; fahrenheit values are converted.
const TEMP_STOPS = [
  [-15, '#7FA9F0'],
  [0, '#7CC4E8'],
  [10, '#8FD0A8'],
  [18, '#F2C94C'],
  [27, '#F2994A'],
  [38, '#EB5757'],
]

function tempColor(value, unit) {
  let c = value
  if (unit && unit.indexOf('F') >= 0) {
    c = ((value - 32) * 5) / 9
  }
  if (c <= TEMP_STOPS[0][0]) {
    return TEMP_STOPS[0][1]
  }
  for (let i = 1; i < TEMP_STOPS.length; i++) {
    if (c <= TEMP_STOPS[i][0]) {
      const t = (c - TEMP_STOPS[i - 1][0]) / (TEMP_STOPS[i][0] - TEMP_STOPS[i - 1][0])
      return mix(TEMP_STOPS[i - 1][1], TEMP_STOPS[i][1], t)
    }
  }
  return TEMP_STOPS[TEMP_STOPS.length - 1][1]
}

function parseIso(iso) {
  // "2026-01-18T22:15" -> parts; no Date object to stay deterministic.
  const datePart = iso.split('T')[0]
  const timePart = iso.split('T')[1] || '00:00'
  const d = datePart.split('-')
  const t = timePart.split(':')
  return {
    y: parseInt(d[0], 10),
    mo: parseInt(d[1], 10),
    d: parseInt(d[2], 10),
    h: parseInt(t[0], 10),
    mi: parseInt(t[1] || '0', 10),
  }
}

const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

const I18N = {
  en: {
    days: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'],
    months: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
    today: 'TODAY', daily: 'DAILY', hourly: 'HOURLY', nextHours: 'NEXT {n} HOURS', feels: 'FEELS',
    wind: 'WIND', precip: 'PRECIP', sunrise: 'SUNRISE', sunset: 'SUNSET', unavailable: 'WEATHER UNAVAILABLE',
    noHourly: 'NO HOURLY DATA', noDaily: 'NO DAILY DATA', code: 'CODE',
    conditions: {
      '0': 'Clear sky',
      '1': 'Mainly clear',
      '2': 'Partly cloudy',
      '3': 'Overcast',
      '45': 'Fog',
      '48': 'Icy fog',
      '51': 'Light drizzle',
      '53': 'Drizzle',
      '55': 'Dense drizzle',
      '56': 'Freezing drizzle',
      '57': 'Freezing drizzle',
      '61': 'Light rain',
      '63': 'Rain',
      '65': 'Heavy rain',
      '66': 'Freezing rain',
      '67': 'Freezing rain',
      '71': 'Light snow',
      '73': 'Snow',
      '75': 'Heavy snow',
      '77': 'Snow grains',
      '80': 'Rain showers',
      '81': 'Rain showers',
      '82': 'Violent showers',
      '85': 'Snow showers',
      '86': 'Snow showers',
      '95': 'Thunderstorm',
      '96': 'Storm with hail',
      '99': 'Storm with hail',
    }
  },
  nl: {
    days: ['ZO', 'MA', 'DI', 'WO', 'DO', 'VR', 'ZA'],
    months: ['JAN', 'FEB', 'MRT', 'APR', 'MEI', 'JUN', 'JUL', 'AUG', 'SEP', 'OKT', 'NOV', 'DEC'],
    today: 'VANDAAG', daily: 'DAGEN', hourly: 'PER UUR', nextHours: 'VOLGENDE {n} UUR', feels: 'VOELT ALS',
    wind: 'WIND', precip: 'NEERSLAG', sunrise: 'ZONSOP', sunset: 'ZONSONDER', unavailable: 'WEER NIET BESCHIKBAAR',
    noHourly: 'GEEN UURDATA', noDaily: 'GEEN DAGDATA', code: 'CODE',
    conditions: {
      '0': 'Heldere hemel',
      '1': 'Meestal helder',
      '2': 'Gedeeltelijk bewolkt',
      '3': 'Bewolkt',
      '45': 'Mist',
      '48': 'IJsmist',
      '51': 'Lichte motregen',
      '53': 'Motregen',
      '55': 'Dichte motregen',
      '56': 'IJzelmotregen',
      '57': 'IJzelmotregen',
      '61': 'Lichte regen',
      '63': 'Regen',
      '65': 'Zware regen',
      '66': 'IJzel',
      '67': 'IJzel',
      '71': 'Lichte sneeuw',
      '73': 'Sneeuw',
      '75': 'Zware sneeuw',
      '77': 'Sneeuwkorrels',
      '80': 'Regenbuien',
      '81': 'Regenbuien',
      '82': 'Hevige buien',
      '85': 'Sneeuwbuien',
      '86': 'Sneeuwbuien',
      '95': 'Onweer',
      '96': 'Onweer met hagel',
      '99': 'Onweer met hagel',
    }
  },
  fr: {
    days: ['DIM', 'LUN', 'MAR', 'MER', 'JEU', 'VEN', 'SAM'],
    months: ['JAN', 'FÉV', 'MAR', 'AVR', 'MAI', 'JUIN', 'JUIL', 'AOÛ', 'SEP', 'OCT', 'NOV', 'DÉC'],
    today: 'AUJOURD’HUI', daily: 'JOURS', hourly: 'HEURES', nextHours: '{n} PROCHAINES HEURES', feels: 'RESSENTI',
    wind: 'VENT', precip: 'PLUIE', sunrise: 'LEVER', sunset: 'COUCHER', unavailable: 'MÉTÉO INDISPONIBLE',
    noHourly: 'PAS DE DONNÉES HORAIRES', noDaily: 'PAS DE DONNÉES JOUR', code: 'CODE',
    conditions: {
      '0': 'Ciel clair',
      '1': 'Principalement clair',
      '2': 'Partiellement nuageux',
      '3': 'Couvert',
      '45': 'Brouillard',
      '48': 'Brouillard givrant',
      '51': 'Bruine légère',
      '53': 'Bruine',
      '55': 'Bruine dense',
      '56': 'Bruine verglaçante',
      '57': 'Bruine verglaçante',
      '61': 'Pluie légère',
      '63': 'Pluie',
      '65': 'Forte pluie',
      '66': 'Pluie verglaçante',
      '67': 'Pluie verglaçante',
      '71': 'Neige légère',
      '73': 'Neige',
      '75': 'Forte neige',
      '77': 'Grains de neige',
      '80': 'Averses',
      '81': 'Averses',
      '82': 'Averses violentes',
      '85': 'Averses de neige',
      '86': 'Averses de neige',
      '95': 'Orage',
      '96': 'Orage avec grêle',
      '99': 'Orage avec grêle',
    }
  },
  de: {
    days: ['SO', 'MO', 'DI', 'MI', 'DO', 'FR', 'SA'],
    months: ['JAN', 'FEB', 'MÄR', 'APR', 'MAI', 'JUN', 'JUL', 'AUG', 'SEP', 'OKT', 'NOV', 'DEZ'],
    today: 'HEUTE', daily: 'TAGE', hourly: 'STÜNDLICH', nextHours: 'NÄCHSTE {n} STUNDEN', feels: 'GEFÜHLT',
    wind: 'WIND', precip: 'REGEN', sunrise: 'SONNENAUFG.', sunset: 'SONNENUNTERG.', unavailable: 'WETTER NICHT VERFÜGBAR',
    noHourly: 'KEINE STUNDENDATEN', noDaily: 'KEINE TAGESDATEN', code: 'CODE',
    conditions: {
      '0': 'Klarer Himmel',
      '1': 'Meist klar',
      '2': 'Teilweise bewölkt',
      '3': 'Bedeckt',
      '45': 'Nebel',
      '48': 'Eisnebel',
      '51': 'Leichter Nieselregen',
      '53': 'Nieselregen',
      '55': 'Starker Nieselregen',
      '56': 'Gefrierender Nieselregen',
      '57': 'Gefrierender Nieselregen',
      '61': 'Leichter Regen',
      '63': 'Regen',
      '65': 'Starker Regen',
      '66': 'Gefrierender Regen',
      '67': 'Gefrierender Regen',
      '71': 'Leichter Schnee',
      '73': 'Schnee',
      '75': 'Starker Schnee',
      '77': 'Schneekörner',
      '80': 'Regenschauer',
      '81': 'Regenschauer',
      '82': 'Heftige Schauer',
      '85': 'Schneeschauer',
      '86': 'Schneeschauer',
      '95': 'Gewitter',
      '96': 'Gewitter mit Hagel',
      '99': 'Gewitter mit Hagel',
    }
  }
}

function langPack(language) {
  return I18N[language] || I18N.en
}

function label(p, key) {
  return langPack(p.language)[key] || I18N.en[key] || key
}

function dayName(language, index) {
  const pack = langPack(language)
  return (pack.days || DAY_NAMES)[index] || DAY_NAMES[index]
}

function monthName(language, index) {
  const pack = langPack(language)
  return (pack.months || MONTH_NAMES)[index] || MONTH_NAMES[index]
}

function translateCondition(language, code, fallback) {
  const pack = langPack(language)
  return (pack.conditions && pack.conditions['' + code]) || fallback
}

function dayOfWeek(y, mo, d) {
  // Sakamoto's algorithm, 0 = Sunday.
  const t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4]
  let yy = y
  if (mo < 3) {
    yy -= 1
  }
  return (yy + Math.floor(yy / 4) - Math.floor(yy / 100) + Math.floor(yy / 400) + t[mo - 1] + d) % 7
}

function fmtTemp(v) {
  const r = Math.round(v)
  return (r === 0 ? 0 : r) + '°'
}

function unitLetter(unit) {
  return ('' + (unit || '°C')).indexOf('F') >= 0 ? 'F' : 'C'
}

function fmtPrecip(v) {
  return Math.round(v * 10) / 10 + ''
}

function fmtClock(iso) {
  const p = iso.split('T')
  return p.length > 1 ? p[1] : iso
}

function iconFragment(iconSet, code, isDay, x, y, size) {
  if (!iconSet || !iconSet.icons) {
    return ''
  }
  const map = iconSet.map || {}
  const icons = iconSet.icons
  let key = map['' + code] || 'cloudy'
  if (!isDay && icons[key + '-night']) {
    key = key + '-night'
  }
  if (!icons[key]) {
    key = icons['cloudy'] ? 'cloudy' : ''
  }
  if (!key) {
    return ''
  }
  const vb = iconSet.viewBox || 64
  const s = size / vb
  return '<g transform="translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ') scale(' + s.toFixed(4) + ')">' + icons[key] + '</g>'
}

function conditionLabel(iconSet, code, language) {
  const fallback = iconSet && iconSet.labels && iconSet.labels['' + code] ? iconSet.labels['' + code] : label({ language: language }, 'code') + ' ' + code
  return translateCondition(language, code, fallback)
}

// ---------------------------------------------------------------------------
// Themes
// ---------------------------------------------------------------------------

function skyFor(code, isDay) {
  if (code >= 95) {
    return ['#252A40', '#4A5578']
  }
  if (code >= 71 && code <= 86 && code !== 80 && code !== 81 && code !== 82) {
    return isDay ? ['#5D7A9C', '#A9BFD6'] : ['#1F2A3F', '#44546F']
  }
  if (code >= 51) {
    return isDay ? ['#3E5C7A', '#7395B0'] : ['#141E2C', '#31445C']
  }
  if (code >= 45) {
    return isDay ? ['#6E7B8A', '#A3AEBA'] : ['#242B34', '#4A545F']
  }
  if (code >= 2) {
    return isDay ? ['#3E6FB0', '#84AED6'] : ['#161E38', '#35426A']
  }
  return isDay ? ['#2E6FD0', '#7FB8EE'] : ['#111834', '#2C3B6E']
}

// Which look a panel gets: 'high' (black on white: asked for with Low
// contrast, and where the panel shows no color, whose greys dither to dots on
// 1-bit e-paper and fade on 16 greys), 'inks' (white paper and the colour
// e-paper's own solid inks: its dither turns a gradient, a grey or a pastel
// into confetti), or 'sky' (the sky's gradient, on screens).
function lookFor(app, lowContrast) {
  const frame = app.frame || {}
  if (lowContrast || frame.color === false) {
    return 'high'
  }
  return frame.paper ? 'inks' : 'sky'
}

function themeFor(code, isDay, look) {
  if (look === 'high' || look === 'inks') {
    // Every word in black: on these panels a grey is no colour of its own.
    const inks = look === 'inks'
    return {
      flat: true,
      bgTop: '#FFFFFF',
      bgBottom: '#FFFFFF',
      text: '#000000',
      sub: '#000000',
      faint: '#000000',
      line: '#000000',
      grid: '#000000',
      rain: inks ? '#0000FF' : '#000000',
      areaFill: 'none',
      barSolid: inks ? '#FF0000' : '#000000',
      curve: inks ? '#FF0000' : '#000000',
    }
  }
  const sky = skyFor(code, isDay)
  return {
    flat: false,
    bgTop: sky[0],
    bgBottom: sky[1],
    text: '#FFFFFF',
    sub: 'rgba(255,255,255,0.78)',
    faint: 'rgba(255,255,255,0.45)',
    line: '#FFFFFF',
    grid: 'rgba(255,255,255,0.22)',
    rain: '#9BDCFF',
    areaFill: 'rgba(255,255,255,0.16)',
    barSolid: '',
    curve: '',
  }
}

// ---------------------------------------------------------------------------
// Data extraction
// ---------------------------------------------------------------------------

function hourlySeries(forecast, count) {
  const hourly = forecast.hourly || {}
  const times = hourly.time || []
  const cur = forecast.current_weather || {}
  const nowIso = cur.time || (times.length ? times[0] : '')
  let start = 0
  for (let i = 0; i < times.length; i++) {
    if (times[i] >= nowIso.substring(0, 14) + '00') {
      start = i
      break
    }
    if (i === times.length - 1) {
      start = i
    }
  }
  const out = []
  for (let i = start; i < times.length && out.length < count; i++) {
    const p = parseIso(times[i])
    out.push({
      iso: times[i],
      hour: p.h,
      dow: dayOfWeek(p.y, p.mo, p.d),
      temp: (hourly.temperature_2m || [])[i],
      precip: (hourly.precipitation || [])[i] || 0,
      code: (hourly.weathercode || [])[i] || 0,
      wind: (hourly.windspeed_10m || [])[i],
      isDay: hourIsDay(p.h, forecast),
    })
  }
  return out
}

function hourIsDay(hour, forecast) {
  // Approximate day/night per hour from the first day's sunrise/sunset.
  const daily = forecast.daily || {}
  const sunrise = (daily.sunrise || [])[0]
  const sunset = (daily.sunset || [])[0]
  if (!sunrise || !sunset) {
    return hour >= 7 && hour < 20
  }
  const riseH = parseIso(sunrise).h
  const setH = parseIso(sunset).h
  return hour >= riseH && hour <= setH
}

function dailySeries(forecast, count) {
  const daily = forecast.daily || {}
  const times = daily.time || []
  const out = []
  for (let i = 0; i < times.length && out.length < count; i++) {
    const p = parseIso(times[i])
    out.push({
      iso: times[i],
      dow: dayOfWeek(p.y, p.mo, p.d),
      dayNum: p.d,
      min: (daily.temperature_2m_min || [])[i],
      max: (daily.temperature_2m_max || [])[i],
      precip: (daily.precipitation_sum || [])[i] || 0,
      code: (daily.weathercode || [])[i] || 0,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Round panels
// ---------------------------------------------------------------------------

// A round panel shows only the circle inside its square (docs/scene-guide.md
// "Round panels"), 12 px in from the rim. On the panel's whole canvas that is
// this canvas's own circle; in a row of a split (the scene's stacked and full
// modes) the row says where it starts, as a share of the frame's height
// (roundTop), and the circle's centre is above or below the row's. Null on
// every other panel, which keeps its layout as it was.
function roundCircle(app, context, W, H) {
  if (!app.frame || !app.frame.round) {
    return null
  }
  if (context.round) {
    return { cx: W / 2, cy: H / 2, r: Math.min(W, H) / 2 - 12 }
  }
  const share = parseFloat('' + app.config.roundTop)
  const frameW = Number(app.frame.width) || W
  const frameH = Number(app.frame.height) || H
  if (!Number.isFinite(share) || Math.abs(frameW - W) > 2) {
    return null
  }
  return { cx: W / 2, cy: frameH / 2 - share * frameH, r: Math.min(frameW, frameH) / 2 - 12 }
}

// What the circle shows of the row at y: [left, right].
function chordAt(p, y) {
  const c = p.circle
  const dy = y - c.cy
  const half = Math.abs(dy) >= c.r ? 0 : Math.sqrt(c.r * c.r - dy * dy)
  return [Math.max(0, c.cx - half), Math.min(p.W, c.cx + half)]
}

// What a block from y0 down to y1 may use: the narrowest of its rows, the one
// farthest from the centre.
function chordBetween(p, y0, y1) {
  return chordAt(p, Math.abs(y0 - p.circle.cy) > Math.abs(y1 - p.circle.cy) ? y0 : y1)
}

// The left and right a block from y0 to y1 lays out between: the padding, and
// on a round panel the circle too.
function sidesBetween(p, y0, y1) {
  if (!p.circle) {
    return [p.pad, p.W - p.pad]
  }
  const span = chordBetween(p, y0, y1)
  return [Math.max(p.pad, span[0]), Math.min(p.W - p.pad, span[1])]
}

// ---------------------------------------------------------------------------
// Shared chrome
// ---------------------------------------------------------------------------

// On a flat page the rows of a split meet with nothing between them: a lower
// row draws a rule along its top.
function rowRule(p) {
  if (!p.theme.flat || !p.lowerRow) {
    return ''
  }
  const sides = p.circle ? sidesBetween(p, 0, 0) : [p.pad, p.W - p.pad]
  const y = p.hair / 2
  return '<line x1="' + sides[0].toFixed(2) + '" y1="' + y.toFixed(2) + '" x2="' + sides[1].toFixed(2) + '" y2="' + y.toFixed(2) +
    '" stroke="' + p.theme.grid + '" stroke-width="' + p.hair + '"/>'
}

function backgroundSvg(p) {
  if (p.theme.flat) {
    return '<rect x="0" y="0" width="' + p.W + '" height="' + p.H + '" fill="' + p.theme.bgTop + '"/>'
  }
  return (
    '<linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="' + p.H + '">' +
    '<stop offset="0" stop-color="' + p.theme.bgTop + '"/>' +
    '<stop offset="1" stop-color="' + p.theme.bgBottom + '"/>' +
    '</linearGradient>' +
    '<rect x="0" y="0" width="' + p.W + '" height="' + p.H + '" fill="url(#bg)"/>'
  )
}

function headerSvg(p, title) {
  if (p.circle) {
    return roundHeaderSvg(p, title)
  }
  const parts = []
  const size = p.base
  const y = p.pad + size
  const titleSize = Math.max(p.minText, size * 0.82)
  if (p.showLocation && p.locationName) {
    // The place shrinks to what the title on its right leaves it (its mixed
    // case runs narrower than textWidth's all-caps guess: half an em a letter),
    // down to three fifths; past that it is the place alone, without its
    // region and country.
    const room = Math.max(p.W - p.pad * 2 - textWidth(title, titleSize) - size, size * 4)
    const place = placeFitting(p.locationName, size, room)
    const placeW = ('' + place).length * size * 0.5
    const placeSize = Math.max(p.minText, placeW > room ? (size * room) / placeW : size)
    parts.push(text(place, p.pad, y, placeSize, p.theme.text, placeSize * 0.14, 'start'))
    parts.push(text(title, p.W - p.pad, y, titleSize, p.theme.sub, titleSize * 0.13, 'end'))
  } else {
    const headSize = Math.max(p.minText, size * 0.9)
    parts.push(text(title, p.pad, y, headSize, p.theme.sub, headSize * 0.13, 'start'))
  }
  return { svg: parts.join(''), bottom: y + size * 0.6 }
}

// The place's whole name where it fits at three fifths of its size, else
// its first part ("Brussels" of "Brussels, Brussels Capital, Belgium").
function placeFitting(name, size, room) {
  const whole = '' + name
  if (whole.length * size * 0.5 * 0.62 <= room || whole.indexOf(',') < 0) {
    return whole
  }
  return whole.split(',')[0].trim()
}

// The header on a round panel: centred, the place on a line of its own and
// the date under it, lowered to where the circle is as wide as the first line
// and each line fitted to the circle where it is.
function roundHeaderSvg(p, title) {
  const parts = []
  const size = p.base
  const lines = []
  const c0 = p.circle
  if (p.showLocation && p.locationName) {
    const place = placeFitting(p.locationName, size, c0.r * 1.3)
    lines.push({ str: place, size: size, color: p.theme.text, weight: size * 0.14 })
    lines.push({ str: title, size: Math.max(p.minText, size * 0.82), color: p.theme.sub, weight: size * 0.11 })
  } else {
    lines.push({ str: title, size: Math.max(p.minText, size * 0.9), color: p.theme.sub, weight: size * 0.12 })
  }
  const c = p.circle
  const want = Math.min(textWidth(lines[0].str, lines[0].size) + size, c.r * 1.3)
  let top = Math.max(p.pad, c.cy - Math.sqrt(Math.max(0, c.r * c.r - (want * want) / 4)))
  let baseline = top
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    baseline = top + line.size * 0.85
    const span = chordBetween(p, top, baseline + line.size * 0.2)
    const fitted = Math.max(p.minText, fitSize(line.str, line.size, span[1] - span[0] - size * 0.5))
    parts.push(text(line.str, c.cx, baseline, fitted, line.color, line.weight * (fitted / line.size), 'middle'))
    top = baseline + line.size * 0.4
  }
  return { svg: parts.join(''), bottom: baseline + size * 0.6 }
}

function windArrow(x, y, r, deg, color, lw) {
  // Arrow points in the direction the wind blows toward.
  const d = 'M0 ' + (-r).toFixed(2) + ' L' + (r * 0.62).toFixed(2) + ' ' + (r * 0.85).toFixed(2) +
    ' L0 ' + (r * 0.35).toFixed(2) + ' L' + (-r * 0.62).toFixed(2) + ' ' + (r * 0.85).toFixed(2) + ' Z'
  return (
    '<g transform="translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ') rotate(' + ((deg + 180) % 360).toFixed(1) + ')">' +
    '<path d="' + d + '" fill="' + color + '" stroke="' + color + '" stroke-width="' + lw +
    '" stroke-linejoin="round"/></g>'
  )
}

// ---------------------------------------------------------------------------
// Current conditions panel
// ---------------------------------------------------------------------------

function renderCurrent(p) {
  const parts = []
  const cur = p.forecast.current_weather || {}
  const units = p.forecast.current_weather_units || {}
  const daily = p.forecast.daily || {}
  const isDay = cur.is_day === 1

  let top = p.pad
  if (p.showLocation) {
    const h = headerSvg(p, dateTitle(p, cur))
    parts.push(h.svg)
    top = h.bottom
  }

  const tempStr = fmtTemp(cur.temperature || 0)
  const condStr = conditionLabel(p.icons, cur.weathercode || 0, p.language)
  const feelsStr = feelsLine(p, daily)
  const cells = p.showDetails ? detailCells(p, cur, units, daily) : []

  // A short, wide row (the top of the stacked mode on a landscape panel) puts
  // the conditions and the details beside the temperature instead of under it,
  // where they had no room and the details were left out.
  if (!p.circle && p.W >= p.H * 2.4) {
    const wide = renderCurrentWide(p, top, cur, isDay, tempStr, condStr, feelsStr, cells)
    if (wide) {
      return parts.join('') + wide
    }
  }

  // On a round panel the last row ends where the circle is still 1.5 r wide.
  const floor = p.circle ? Math.min(p.H - p.pad, p.circle.cy + p.circle.r * 0.66) : p.H - p.pad
  const band = floor - top
  // The lines under the temperature take their share of the band, never
  // less than their words need; the temperature keeps the rest, at least
  // about two fifths of it, or the details go.
  let feelsH = feelsStr ? clamp(band * 0.13, p.minText * 1.45, p.base * 1.6) : 0
  let condH = clamp(band * 0.17, p.minText * 1.7, p.base * 1.9)
  let detailsH = cells.length ? clamp(band * 0.25, p.minText * 3.8, 92 * p.k) : 0
  if (detailsH > 0 && band - detailsH - condH - feelsH < band * 0.36) {
    detailsH = 0
  }

  const heroTop = top
  const heroBottom = floor - detailsH - condH - feelsH
  const heroH = Math.max(40, heroBottom - heroTop)
  let iconSize = clamp(Math.min(heroH * 0.9, p.W * 0.36), 34, 260 * p.k)
  let tempSize = clamp(Math.min(heroH * 0.95, p.W * 0.38), 30, 220 * p.k)
  let gapHero = iconSize * 0.12
  let tempW = textWidth(tempStr, tempSize)
  let heroW = iconSize + gapHero + tempW
  if (p.circle) {
    // As wide as the circle is at the hero's top or bottom, whichever is narrower.
    const sides = sidesBetween(p, heroTop, heroTop + heroH)
    const room = sides[1] - sides[0]
    if (heroW > room) {
      const k = room / heroW
      iconSize *= k
      tempSize *= k
      gapHero *= k
      tempW *= k
      heroW = room
    }
  }
  const heroX = (p.W - heroW) / 2
  const heroMidY = heroTop + heroH / 2
  parts.push(iconFragment(p.icons, cur.weathercode || 0, isDay, heroX, heroMidY - iconSize / 2, iconSize))
  const tempBase = heroMidY + tempSize * 0.42
  parts.push(text(tempStr, heroX + iconSize + gapHero, tempBase, tempSize, p.theme.text, tempSize * 0.15, 'start'))

  const condY = heroBottom + condH * 0.72
  const condSides = sidesBetween(p, condY - condH * 0.7, condY + condH * 0.2)
  const condSize = Math.max(p.minText, fitSize(condStr, condH * 0.82, condSides[1] - condSides[0]))
  parts.push(text(condStr, p.W / 2, condY, condSize, p.theme.text, condH * 0.11, 'middle'))

  if (feelsStr) {
    const feelsY = condY + feelsH * 0.76
    const feelsSides = sidesBetween(p, feelsY - feelsH * 0.55, feelsY + feelsH * 0.15)
    const feelsSize = Math.max(p.minText, fitSize(feelsStr, feelsH * 0.64, feelsSides[1] - feelsSides[0]))
    parts.push(text(feelsStr, p.W / 2, feelsY, feelsSize, p.theme.sub, feelsSize * 0.13, 'middle'))
  }

  if (detailsH > 0) {
    parts.push(renderDetailCells(p, cells, floor - detailsH, detailsH))
  }
  return parts.join('')
}

// "FRI 27 NOV" for the header, from the forecast's own clock.
function dateTitle(p, cur) {
  const dateIso = (cur.time || p.weather.date || '').substring(0, 10)
  if (!dateIso) {
    return ''
  }
  const dp = parseIso(dateIso)
  return dayName(p.language, dayOfWeek(dp.y, dp.mo, dp.d)) + ' ' + dp.d + ' ' + monthName(p.language, dp.mo - 1)
}

// "FEELS -6° · H 2° L -3°", or '' when the forecast has neither.
function feelsLine(p, daily) {
  const bits = []
  const apparent = currentApparent(p.forecast)
  if (apparent !== null) {
    bits.push(label(p, 'feels') + ' ' + fmtTemp(apparent))
  }
  if ((daily.temperature_2m_max || []).length) {
    bits.push('H ' + fmtTemp(daily.temperature_2m_max[0]) + ' L ' + fmtTemp(daily.temperature_2m_min[0]))
  }
  return bits.join(' · ')
}

// The current conditions in one band: the temperature, the conditions beside
// it, and the details as two rows of two. Null when that does not fit at a
// size worth it (the caller stacks them instead).
function renderCurrentWide(p, top, cur, isDay, tempStr, condStr, feelsStr, cells) {
  const bottom = p.H - p.pad
  const h = bottom - top
  const avail = p.W - p.pad * 2
  const gapMin = p.base * 1.4

  let condSize = clamp(h * 0.3, p.minText * 1.3, p.base * 1.7)
  const feelsSize = Math.max(p.minText, p.base * 0.9)
  // "FEELS -6° · H 2° L -3°" on one line, or on two where the row needs the
  // room for its details (and has the height for a second line).
  const feelsOne = feelsStr ? [feelsStr] : []
  const feelsTwo = feelsStr && feelsStr.indexOf(' · ') > 0 ? feelsStr.split(' · ') : feelsOne
  const widthOf = (lines) => Math.max(textWidth(condStr, condSize) * 0.9, ...lines.map((l) => textWidth(l, feelsSize) * 0.9))
  let feelsLines = feelsOne
  let textW = widthOf(feelsLines)

  // The details: label over value, two columns of two.
  const dl = Math.max(p.minText, p.base * 0.72)
  const dv = Math.max(p.minText * 1.2, p.base * 1.05)
  const rowH = dl * 1.3 + dv * 1.15
  const rowGap = p.base * 0.45
  const cellGap = p.base * 1.3
  let colA = 0
  let colB = 0
  for (let i = 0; i < cells.length; i++) {
    const arrowW = cells[i].arrow !== undefined ? dv * 0.85 : 0
    const w = Math.max(textWidth(cells[i].label, dl), textWidth(cells[i].value, dv) + arrowW)
    if (i % 2 === 0) {
      colA = Math.max(colA, w)
    } else {
      colB = Math.max(colB, w)
    }
  }
  const rows = Math.ceil(cells.length / 2)
  let detW = cells.length ? colA + (colB > 0 ? cellGap + colB : 0) : 0
  let showCells = cells.length > 0 && rows * rowH + (rows - 1) * rowGap <= h

  // The temperature as tall as the band, smaller where the rest needs the room.
  const heroFor = (k) => {
    const icon = h * 0.9 * k
    const temp = h * 0.98 * k
    return { icon: icon, temp: temp, gap: icon * 0.1, w: icon * 1.1 + textWidth(tempStr, temp) }
  }
  const fits = (withCells) => {
    const rest = textW + (withCells ? detW + gapMin : 0) + gapMin
    const full = heroFor(1)
    return Math.min(1, (avail - rest) / full.w)
  }
  let k = fits(showCells)
  if (showCells && k < 0.62 && feelsTwo.length > 1 && condSize + feelsSize * 3.2 <= h) {
    feelsLines = feelsTwo
    textW = widthOf(feelsLines)
    k = fits(true)
  }
  // Without its details the band is worth it only on a very wide row: on a
  // less wide one the stacked arrangement keeps them, or keeps the look.
  if (showCells && k < (feelsLines.length > 1 ? 0.5 : 0.62)) {
    if (p.W < p.H * 3.2) {
      return null
    }
    showCells = false
    k = fits(false)
  }
  if (k < (showCells && feelsLines.length > 1 ? 0.5 : 0.55)) {
    return null
  }
  if (!showCells) {
    detW = 0
  }
  const hero = heroFor(k)
  const used = hero.w + textW + detW
  const gaps = showCells ? 2 : 1
  const gap = clamp((avail - used) / (gaps + 1), gapMin, p.base * 4)
  let x = (p.W - (used + gap * gaps)) / 2
  const mid = top + h / 2
  const parts = []

  parts.push(iconFragment(p.icons, cur.weathercode || 0, isDay, x, mid - hero.icon / 2, hero.icon))
  parts.push(text(tempStr, x + hero.icon + hero.gap, mid + hero.temp * 0.36, hero.temp, p.theme.text, hero.temp * 0.15, 'start'))
  x += hero.w + gap

  const blockH = condSize + feelsLines.length * feelsSize * 1.6
  const condBase = mid - blockH / 2 + condSize * 0.8
  parts.push(text(condStr, x, condBase, condSize, p.theme.text, condSize * 0.14, 'start'))
  for (let i = 0; i < feelsLines.length; i++) {
    parts.push(text(feelsLines[i], x, condBase + feelsSize * 1.6 * (i + 1), feelsSize, p.theme.sub, feelsSize * 0.13, 'start'))
  }
  x += textW + gap

  if (showCells) {
    const gridH = rows * rowH + (rows - 1) * rowGap
    const lineX = x - gap / 2
    parts.push(
      '<line x1="' + lineX.toFixed(2) + '" y1="' + (mid - gridH / 2).toFixed(2) + '" x2="' + lineX.toFixed(2) +
      '" y2="' + (mid + gridH / 2).toFixed(2) + '" stroke="' + p.theme.grid + '" stroke-width="' + p.hair + '"/>'
    )
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]
      const cx = x + (i % 2 === 0 ? 0 : colA + cellGap)
      const rowTop = mid - gridH / 2 + Math.floor(i / 2) * (rowH + rowGap)
      parts.push(text(cell.label, cx, rowTop + dl, dl, p.theme.faint, dl * 0.13, 'start'))
      const valueBase = rowTop + dl * 1.3 + dv * 0.9
      let vx = cx
      if (cell.arrow !== undefined) {
        parts.push(windArrow(cx + dv * 0.3, valueBase - dv * 0.34, dv * 0.32, cell.arrow || 0, p.theme.sub, 1))
        vx += dv * 0.85
      }
      parts.push(text(cell.value, vx, valueBase, dv, p.theme.text, dv * 0.13, 'start'))
    }
  }
  return parts.join('')
}

function currentApparent(forecast) {
  const hourly = forecast.hourly || {}
  const cur = forecast.current_weather || {}
  const times = hourly.time || []
  const apparent = hourly.apparent_temperature || []
  if (!times.length || !apparent.length || !cur.time) {
    return null
  }
  const key = cur.time.substring(0, 14) + '00'
  for (let i = 0; i < times.length; i++) {
    if (times[i] === key) {
      return apparent[i]
    }
  }
  return null
}

function detailCells(p, cur, units, daily) {
  const cells = []
  const windUnit = (units.windspeed || 'km/h').toUpperCase()
  cells.push({
    label: label(p, 'wind'),
    value: Math.round(cur.windspeed || 0) + ' ' + windUnit,
    arrow: cur.winddirection,
  })
  const dailyUnits = p.forecast.daily_units || {}
  const precip = (daily.precipitation_sum || [])[0]
  cells.push({
    label: label(p, 'precip'),
    value: (precip === undefined ? '0' : Math.round(precip * 10) / 10) + ' ' + (dailyUnits.precipitation_sum || 'mm').toUpperCase(),
  })
  const sunrise = (daily.sunrise || [])[0]
  const sunset = (daily.sunset || [])[0]
  if (sunrise) {
    cells.push({ label: label(p, 'sunrise'), value: fmtClock(sunrise) })
  }
  if (sunset) {
    cells.push({ label: label(p, 'sunset'), value: fmtClock(sunset) })
  }
  return cells
}

function renderDetailCells(p, cells, top, height) {
  const parts = []
  const sides = sidesBetween(p, top, top + height)
  const left = sides[0]
  parts.push(
    '<line x1="' + left.toFixed(2) + '" y1="' + top.toFixed(2) + '" x2="' + sides[1].toFixed(2) + '" y2="' + top.toFixed(2) +
    '" stroke="' + p.theme.grid + '" stroke-width="' + p.hair + '"/>'
  )

  const n = cells.length
  const cellW = (sides[1] - left) / n
  const innerW = cellW * 0.86
  const labelBase = clamp(height * 0.18, p.minText, 13 * p.k)
  const valueBase = clamp(height * 0.27, p.minText * 1.2, 19 * p.k)
  for (let i = 0; i < n; i++) {
    const cx = left + cellW * (i + 0.5)
    const cell = cells[i]
    const labelSize = fitSize(cell.label, labelBase, innerW)
    parts.push(text(cell.label, cx, top + height * 0.34, labelSize, p.theme.faint, labelSize * 0.13, 'middle'))
    const hasArrow = cell.arrow !== undefined
    const midY = top + height * 0.68
    let valueSize = fitSize(cell.value, valueBase, hasArrow ? innerW - valueBase * 0.9 : innerW)
    const valueW = textWidth(cell.value, valueSize)
    const arrowW = hasArrow ? valueSize * 0.85 : 0
    const groupX = cx - (valueW + arrowW) / 2
    if (hasArrow) {
      parts.push(windArrow(groupX + arrowW * 0.36, midY, valueSize * 0.34, cell.arrow || 0, p.theme.sub, 1))
    }
    parts.push(text(cell.value, groupX + arrowW, midY + valueSize * 0.36, valueSize, p.theme.text, valueSize * 0.12, 'start'))
    if (i > 0) {
      const lx = left + cellW * i
      parts.push(
        '<line x1="' + lx.toFixed(2) + '" y1="' + (top + height * 0.22).toFixed(2) + '" x2="' + lx.toFixed(2) +
        '" y2="' + (top + height * 0.82).toFixed(2) + '" stroke="' + p.theme.grid + '" stroke-width="' + p.hair + '"/>'
      )
    }
  }
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Hourly forecast panel
// ---------------------------------------------------------------------------

// Where the hourly rows end: the padding, and on a round panel high enough
// that the circle is still 1.55 r wide there.
function hourlyFloor(p) {
  return p.circle ? Math.min(p.H - p.pad, p.circle.cy + p.circle.r * 0.63) : p.H - p.pad
}

function renderHourly(p) {
  // The chart's narrowest row is its last, at the floor.
  const sides = sidesBetween(p, hourlyFloor(p), hourlyFloor(p))
  const availW = sides[1] - sides[0]
  const wanted = clamp(p.hours, 2, 24)
  const horizontalFit = Math.floor(availW / 32)
  if (horizontalFit < Math.min(wanted, 5)) {
    return renderHourlyList(p, wanted)
  }
  return renderHourlyChart(p, Math.min(wanted, horizontalFit))
}

// An hour under its column, as a time ("09:00") where that fits the column,
// else its two digits ("09"): a bare 9 read as a column's number.
function hourLabel(hour, size, colW) {
  const hh = (hour < 10 ? '0' : '') + hour
  return textWidth(hh + ':00', size) <= colW * 0.92 ? hh + ':00' : hh
}

function renderHourlyChart(p, count) {
  const parts = []
  const series = hourlySeries(p.forecast, count)
  if (!series.length) {
    return renderMessage(p, label(p, 'noHourly'))
  }
  const h = headerSvg(p, label(p, 'nextHours').replace('{n}', series.length))
  parts.push(h.svg)

  const floor = hourlyFloor(p)
  const sides = sidesBetween(p, h.bottom, floor)
  const left = sides[0]
  const right = sides[1]
  const availW = right - left
  const colW = availW / series.length

  // The panel has two optional parts: the values row (icons + temperatures)
  // and the graph (temperature curve + precipitation bars).
  let showGraph = p.showGraph
  const showValues = p.showValues || !showGraph

  let iconSize = showValues ? clamp(colW * (showGraph ? 0.78 : 0.95), 15, (showGraph ? 46 : 64) * p.k) : 0
  let tempSize = showValues ? clamp(colW * (showGraph ? 0.34 : 0.4), p.minText, (showGraph ? 20 : 24) * p.k) : 0
  let rainy = false
  for (let i = 0; i < series.length; i++) {
    rainy = rainy || series[i].precip > 0.05
  }
  let rainLane = showGraph
  let precipH = rainLane ? clamp(p.H * 0.07, 8, 34 * p.k) : 0

  // Use the full vertical band instead of centering a compact block. This keeps
  // portrait layouts from looking squeezed into the middle and gives rainfall
  // labels their own lane below the temperature curve.
  const topGap = p.base * 0.55
  let valuesGraphGap = showValues && showGraph ? clamp(p.base * 0.75, 10, 24 * p.k) : 0
  let graphRainGap = rainLane ? clamp(p.base * 0.95, 12, 30 * p.k) : 0
  let valuesH = showValues ? iconSize + tempSize * 1.45 : 0
  const labelSize = clamp(colW * 0.3, p.minText, Math.max(13 * p.k, p.base * 0.8))
  const timeH = Math.max(labelSize * 1.6, clamp(p.base * 1.5, 14, 26 * p.k))
  const availBand = Math.max(60, floor - h.bottom - topGap - timeH)
  const graphRoom = () => availBand - valuesH - valuesGraphGap - precipH - graphRainGap
  // The rain lane is left out when none of these hours has rain to show. A
  // round panel, and a wide short one, has no height to spare: there the
  // icons sized by their columns shrink (to half at most) to leave the graph
  // its height, before the hours go off the bottom.
  const short = showGraph && (p.circle || graphRoom() < 44)
  if (!rainy) {
    rainLane = false
    precipH = 0
    graphRainGap = 0
  }
  const shortBy = short && showValues ? 28 - graphRoom() : 0
  if (shortBy > 0) {
    const k = Math.max(0.5, (valuesH - shortBy) / valuesH)
    iconSize *= k
    tempSize = Math.max(p.minText, tempSize * k)
    valuesH = iconSize + tempSize * 1.45
  }
  // A row too short for the curve under the icons (the full mode's middle
  // row on a 2.8" panel) shows the icons and the hours, not a curve cut off
  // under the edge.
  if (showGraph && showValues && floor - h.bottom - topGap - timeH - valuesH - valuesGraphGap - precipH - graphRainGap < 18) {
    showGraph = false
    valuesGraphGap = 0
    precipH = 0
    graphRainGap = 0
  }
  const fixedH = valuesH + valuesGraphGap + (showGraph ? precipH + graphRainGap : 0)
  // A row of the stacked mode on a portrait panel gave the curve all its
  // height, a wide empty chart under small rows: there the curve keeps to a
  // third of its width, and the hours sit in the middle of what is left. On
  // its own the panel is the chart, and it keeps the whole band.
  const chartRoom = Math.max(short ? 28 : 44, availBand - fixedH)
  const chartH = showGraph ? (p.lowerRow ? Math.min(chartRoom, Math.max(44, availW * 0.32)) : chartRoom) : 0
  const spare = showGraph ? chartRoom - chartH : 0

  const iconTop = h.bottom + topGap + spare / 2
  const tempY = iconTop + iconSize + tempSize * 1.18
  const chartTop = iconTop + valuesH + valuesGraphGap
  const chartBottom = chartTop + chartH
  const rainTop = chartBottom + graphRainGap
  const bottom = rainTop + precipH

  // Temperature curve scale.
  let tMin = series[0].temp
  let tMax = series[0].temp
  let pMax = 0.4
  for (let i = 0; i < series.length; i++) {
    tMin = Math.min(tMin, series[i].temp)
    tMax = Math.max(tMax, series[i].temp)
    pMax = Math.max(pMax, series[i].precip)
  }
  if (tMax - tMin < 2) {
    tMax += 1
    tMin -= 1
  }
  const ys = []
  const xs = []
  for (let i = 0; i < series.length; i++) {
    xs.push(left + colW * (i + 0.5))
    ys.push(chartBottom - ((series[i].temp - tMin) / (tMax - tMin)) * (chartBottom - chartTop))
  }

  // Per-column icons, temps, precipitation bars and time labels. The first
  // temperature and the first precipitation value carry the units.
  const unit = (p.forecast.hourly_units || {}).temperature_2m || '°C'
  const precipUnit = ((p.forecast.hourly_units || {}).precipitation || 'mm').toUpperCase()
  const tempLabels = []
  let fittedTempSize = tempSize
  for (let i = 0; i < series.length; i++) {
    tempLabels.push(fmtTemp(series[i].temp))
    if (showValues) {
      fittedTempSize = Math.min(fittedTempSize, fitSize(tempLabels[i], tempSize, colW * 0.96))
    }
  }
  const dividerTop = showValues ? iconTop + iconSize * 0.2 : chartTop
  let precipLabeled = false
  for (let i = 0; i < series.length; i++) {
    const cx = xs[i]
    const item = series[i]
    if (showValues) {
      parts.push(iconFragment(p.icons, item.code, item.isDay, cx - iconSize / 2, iconTop, iconSize))
      parts.push(text(tempLabels[i], cx, tempY, fittedTempSize, p.theme.text, fittedTempSize * 0.13, 'middle'))
    }
    if (showGraph && item.precip > 0.05) {
      const bh = Math.max(2.5, (Math.min(item.precip, pMax) / pMax) * precipH)
      const bw = Math.max(3, colW * 0.24)
      const barTop = Math.max(rainTop, bottom - 2 - bh)
      parts.push(
        '<rect x="' + (cx - bw / 2).toFixed(2) + '" y="' + barTop.toFixed(2) + '" width="' + bw.toFixed(2) +
        '" height="' + bh.toFixed(2) + '" fill="' + p.theme.rain + '"/>'
      )
      const precipSize = clamp(colW * 0.24, p.minText, 10 * p.k)
      let precipLabel = fmtPrecip(item.precip)
      if (!precipLabeled && textWidth(precipLabel + ' ' + precipUnit, precipSize) <= colW * 1.5) {
        precipLabel = precipLabel + ' ' + precipUnit
        precipLabeled = true
      }
      const precipY = Math.max(rainTop + precipSize, barTop - precipSize * 0.35)
      parts.push(text(precipLabel, cx, precipY, precipSize, p.theme.rain, precipSize * 0.13, 'middle'))
    }
    const isMidnight = item.hour === 0
    const label = isMidnight ? dayName(p.language, item.dow) : hourLabel(item.hour, labelSize, colW)
    parts.push(
      text(label, cx, bottom + timeH * 0.75, labelSize, isMidnight ? p.theme.text : p.theme.sub, labelSize * (isMidnight ? 0.15 : 0.12), 'middle')
    )
    if (isMidnight && i > 0) {
      const lx = left + colW * i
      parts.push(
        '<line x1="' + lx.toFixed(2) + '" y1="' + dividerTop.toFixed(2) + '" x2="' + lx.toFixed(2) +
        '" y2="' + bottom.toFixed(2) + '" stroke="' + p.theme.grid + '" stroke-width="' + p.hair + '"/>'
      )
    }
  }

  if (!showGraph) {
    return parts.join('')
  }

  // Smooth temperature curve (Catmull-Rom converted to cubic beziers).
  let d = 'M ' + xs[0].toFixed(2) + ' ' + ys[0].toFixed(2)
  for (let i = 0; i < xs.length - 1; i++) {
    const x0 = i > 0 ? xs[i - 1] : xs[i]
    const y0 = i > 0 ? ys[i - 1] : ys[i]
    const x3 = i + 2 < xs.length ? xs[i + 2] : xs[i + 1]
    const y3 = i + 2 < ys.length ? ys[i + 2] : ys[i + 1]
    const c1x = xs[i] + (xs[i + 1] - x0) / 6
    const c1y = ys[i] + (ys[i + 1] - y0) / 6
    const c2x = xs[i + 1] - (x3 - xs[i]) / 6
    const c2y = ys[i + 1] - (y3 - ys[i]) / 6
    d += ' C ' + c1x.toFixed(2) + ' ' + c1y.toFixed(2) + ' ' + c2x.toFixed(2) + ' ' + c2y.toFixed(2) +
      ' ' + xs[i + 1].toFixed(2) + ' ' + ys[i + 1].toFixed(2)
  }
  if (p.theme.areaFill !== 'none') {
    const area = d + ' L ' + xs[xs.length - 1].toFixed(2) + ' ' + chartBottom.toFixed(2) +
      ' L ' + xs[0].toFixed(2) + ' ' + chartBottom.toFixed(2) + ' Z'
    parts.push('<path d="' + area + '" fill="' + p.theme.areaFill + '"/>')
  }
  const curveColor = p.theme.flat ? p.theme.curve : tempColor((tMin + tMax) / 2, unit)
  parts.push(
    '<path d="' + d + '" fill="none" stroke="' + curveColor + '" stroke-width="' + clamp(colW * 0.06, 1.5, 3 * p.k) +
    '" stroke-linecap="round"/>'
  )
  for (let i = 0; i < xs.length; i++) {
    parts.push('<circle cx="' + xs[i].toFixed(2) + '" cy="' + ys[i].toFixed(2) + '" r="' + clamp(colW * 0.07, 1.8, 3.4 * p.k) + '" fill="' +
      (p.theme.flat ? p.theme.bgTop : curveColor) + '" stroke="' + (p.theme.flat ? p.theme.curve : p.theme.text) + '" stroke-width="' + (1.4 * Math.max(1, p.k * 0.8)).toFixed(2) + '"/>')
  }
  return parts.join('')
}

function renderHourlyList(p, wanted) {
  const parts = []
  const h = headerSvg(p, label(p, 'hourly'))
  parts.push(h.svg)
  const top = h.bottom + p.base * 0.3
  const availH = hourlyFloor(p) - top
  const sides = sidesBetween(p, top, top + availH)
  const L = sides[0]
  const listW = sides[1] - sides[0]
  const rowH = clamp(availH / wanted, Math.max(26, p.minText * 2.4), 54 * p.k)
  const count = Math.max(1, Math.floor(availH / rowH))
  const series = hourlySeries(p.forecast, count)
  if (!series.length) {
    return renderMessage(p, label(p, 'noHourly'))
  }
  const size = clamp(rowH * 0.42, p.minText, 20 * p.k)
  const unit = (p.forecast.hourly_units || {}).temperature_2m || '°C'
  const precipUnit = ((p.forecast.hourly_units || {}).precipitation || 'mm').toUpperCase()
  let precipLabeled = false
  for (let i = 0; i < series.length; i++) {
    const item = series[i]
    const midY = top + rowH * (i + 0.5)
    const baseY = midY + size * 0.36
    const label = item.hour === 0 ? dayName(p.language, item.dow) : (item.hour < 10 ? '0' : '') + item.hour + ':00'
    parts.push(text(label, L, baseY, size, p.theme.sub, size * 0.12, 'start'))
    parts.push(iconFragment(p.icons, item.code, item.isDay, L + listW * 0.33, midY - rowH * 0.42, rowH * 0.84))
    parts.push(
      text(fmtTemp(item.temp), L + listW * 0.65, baseY, size * 1.15, p.theme.text, size * 0.15, 'middle')
    )
    if (item.precip > 0.05) {
      const precipLabel = fmtPrecip(item.precip) + (precipLabeled ? '' : ' ' + precipUnit)
      precipLabeled = true
      parts.push(text(precipLabel, L + listW, baseY, size * 0.92, p.theme.rain, size * 0.11, 'end'))
    }
    if (i > 0) {
      parts.push(
        '<line x1="' + L.toFixed(2) + '" y1="' + (top + rowH * i).toFixed(2) + '" x2="' + (L + listW).toFixed(2) +
        '" y2="' + (top + rowH * i).toFixed(2) + '" stroke="' + p.theme.grid + '" stroke-width="' + p.hair + '"/>'
      )
    }
  }
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Daily forecast panel
// ---------------------------------------------------------------------------

function renderDaily(p) {
  const parts = []
  const h = headerSvg(p, label(p, 'daily'))
  parts.push(h.svg)
  const top = h.bottom + p.base * 0.3
  // On a round panel the rows keep to where the circle is 1.3 r wide or more.
  const availH = (p.circle ? Math.min(p.H - p.pad, p.circle.cy + p.circle.r * 0.75) : p.H - p.pad) - top
  const sides = sidesBetween(p, top, top + availH)
  const L = sides[0]
  const R = sides[1]
  const wanted = clamp(p.days, 1, 16)
  const rowH = clamp(availH / wanted, Math.max(26, p.minText * 2.4), 72 * p.k)
  const count = Math.max(1, Math.min(wanted, Math.floor(availH / rowH)))
  const series = dailySeries(p.forecast, count)
  if (!series.length) {
    return renderMessage(p, label(p, 'noDaily'))
  }

  let tMin = series[0].min
  let tMax = series[0].max
  for (let i = 0; i < series.length; i++) {
    tMin = Math.min(tMin, series[i].min)
    tMax = Math.max(tMax, series[i].max)
  }
  if (tMax - tMin < 1) {
    tMax += 1
  }

  const unit = (p.forecast.daily_units || {}).temperature_2m_max || '°C'
  const size = clamp(rowH * 0.34, p.minText, 21 * p.k)

  // Measured column budget: day | icon | (precip) | min | bar | max.
  const todayLabel = R - L + p.pad * 2 >= 380 ? label(p, 'today') : dayName(p.language, series[0].dow)
  const dayLabels = series.map((item, i) => (i === 0 ? todayLabel : dayName(p.language, item.dow)))
  let dayW = 0
  for (let i = 0; i < dayLabels.length; i++) {
    dayW = Math.max(dayW, textWidth(dayLabels[i], size))
  }
  dayW += size * 0.8
  const iconS = clamp(rowH * 0.78, 16, 48 * p.k)
  const tempW = textWidth('-88°', size) + size * 0.6
  let precipW = R - L + p.pad * 2 >= 430 ? textWidth('88.8', size * 0.88) + size : 0
  let barLeft = L + dayW + iconS + precipW + tempW
  let barRight = R - tempW
  if (barRight - barLeft < p.W * 0.16) {
    precipW = 0
    barLeft = L + dayW + iconS + tempW
  }
  const scaleX = (t) => barLeft + ((t - tMin) / (tMax - tMin)) * (barRight - barLeft)

  for (let i = 0; i < series.length; i++) {
    const item = series[i]
    const midY = top + rowH * (i + 0.5)
    const baseY = midY + size * 0.36
    parts.push(text(dayLabels[i], L, baseY, size, p.theme.text, size * 0.13, 'start'))
    parts.push(iconFragment(p.icons, item.code, true, L + dayW, midY - iconS / 2, iconS))
    if (precipW > 0 && item.precip > 0.05) {
      parts.push(
        text(Math.round(item.precip * 10) / 10 + '', L + dayW + iconS + precipW * 0.85, baseY, size * 0.88, p.theme.rain, size * 0.1, 'end')
      )
    }
    parts.push(text(fmtTemp(item.min), barLeft - size * 0.7, baseY, size, p.theme.sub, size * 0.12, 'end'))
    parts.push(text(fmtTemp(item.max), barRight + size * 0.7, baseY, size, p.theme.text, size * 0.13, 'start'))

    // Temperature range bar on a shared scale.
    const x1 = scaleX(item.min)
    const x2 = Math.max(scaleX(item.max), x1 + 2)
    const bw = clamp(rowH * 0.18, 4, 10 * p.k)
    if (p.theme.flat) {
      parts.push(
        '<line x1="' + x1.toFixed(2) + '" y1="' + midY.toFixed(2) + '" x2="' + x2.toFixed(2) + '" y2="' + midY.toFixed(2) +
        '" stroke="' + p.theme.barSolid + '" stroke-width="' + bw + '" stroke-linecap="round"/>'
      )
    } else {
      // Track + gradient bar built from butt-capped segments with round ends.
      parts.push(
        '<line x1="' + barLeft.toFixed(2) + '" y1="' + midY.toFixed(2) + '" x2="' + barRight.toFixed(2) + '" y2="' + midY.toFixed(2) +
        '" stroke="' + p.theme.grid + '" stroke-width="' + bw + '" stroke-linecap="round"/>'
      )
      const segments = 10
      for (let s = 0; s < segments; s++) {
        const t0 = s / segments
        const t1 = (s + 1) / segments
        const temp = item.min + (item.max - item.min) * ((t0 + t1) / 2)
        const sx1 = x1 + (x2 - x1) * t0
        const sx2 = x1 + (x2 - x1) * t1
        const isFirst = s === 0
        const isLast = s === segments - 1
        parts.push(
          '<line x1="' + (isFirst ? sx1 : sx1 - 0.4).toFixed(2) + '" y1="' + midY.toFixed(2) + '" x2="' + sx2.toFixed(2) +
          '" y2="' + midY.toFixed(2) + '" stroke="' + tempColor(temp, unit) + '" stroke-width="' + bw +
          '" stroke-linecap="' + (isFirst || isLast ? 'round' : 'butt') + '"/>'
        )
      }
    }
    if (i > 0) {
      parts.push(
        '<line x1="' + L.toFixed(2) + '" y1="' + (top + rowH * i).toFixed(2) + '" x2="' + R.toFixed(2) +
        '" y2="' + (top + rowH * i).toFixed(2) + '" stroke="' + p.theme.grid + '" stroke-width="' + p.hair + '"/>'
      )
    }
  }
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Round panel, the whole circle (the stacked mode)
// ---------------------------------------------------------------------------

// On a round panel the scene draws its stacked mode on the whole circle (its
// code node sends a round frame here instead of to the split): the current
// conditions in the middle and the forecast around the rim, an hour (or a
// day) a place, clockwise from the top, the way a clock reads.
function renderRing(p) {
  const parts = []
  const c = p.circle
  const R = c.r
  const daily = p.stackedMode === 'daily'
  const wanted = clamp(daily ? p.days : p.hours, 4, 12)
  const items = daily ? dailySeries(p.forecast, wanted) : hourlySeries(p.forecast, wanted)
  const n = Math.max(items.length, 1)
  // Each item keeps within a circle of radius q on the ring, apart from its
  // neighbours and inside the rim.
  const sn = Math.sin(Math.PI / n)
  const q = Math.min(R * 0.23, ((R * sn) / (1 + sn)) * 0.96)
  const rho = R - q
  const itemW = q * 1.35
  const labelSize = Math.max(p.minText, q * 0.3)
  const tempSize = Math.max(p.minText * 1.15, q * 0.42)
  const iconSize = Math.max(14, q * 2.05 - labelSize * 1.15 - tempSize * 1.1)
  const stackH = labelSize * 1.15 + iconSize + tempSize * 1.1
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const a = -Math.PI / 2 + (Math.PI * 2 * i) / n
    const x = c.cx + Math.cos(a) * rho
    const y = c.cy + Math.sin(a) * rho
    const topY = y - stackH / 2
    let name
    if (daily) {
      name = i === 0 ? label(p, 'today') : dayName(p.language, item.dow)
    } else {
      name = item.hour === 0 ? dayName(p.language, item.dow) : hourLabel(item.hour, labelSize, itemW)
    }
    const nameSize = Math.max(p.minText, fitSize(name, labelSize, itemW))
    const strong = i === 0 || (!daily && item.hour === 0)
    parts.push(text(name, x, topY + labelSize * 0.9, nameSize, strong ? p.theme.text : p.theme.sub, nameSize * (strong ? 0.16 : 0.12), 'middle'))
    parts.push(iconFragment(p.icons, item.code, daily ? true : item.isDay, x - iconSize / 2, topY + labelSize * 1.15, iconSize))
    const temp = daily ? fmtTemp(item.max) + ' ' + fmtTemp(item.min) : fmtTemp(item.temp)
    const tSize = Math.max(p.minText, fitSize(temp, tempSize, itemW * 1.1))
    parts.push(text(temp, x, topY + labelSize * 1.15 + iconSize + tSize * 0.95, tSize, p.theme.text, tSize * 0.14, 'middle'))
  }

  // The middle: the place and the day, the temperature, the sky, how it feels.
  const inner = rho - q * 1.02
  const cur = p.forecast.current_weather || {}
  const dailyData = p.forecast.daily || {}
  const lines = []
  const place = p.showLocation && p.locationName ? ('' + p.locationName).split(',')[0].trim() : ''
  const title = dateTitle(p, cur)
  const headSize = Math.max(p.minText, inner * 0.13)
  const subSize = Math.max(p.minText, inner * 0.11)
  const condSize = Math.max(p.minText * 1.1, inner * 0.17)
  const feelsStr = feelsLine(p, dailyData)
  const heroH = inner * 0.62
  const blockH = (place ? headSize * 1.2 : 0) + subSize * 1.25 + heroH + condSize * 1.3 + (feelsStr ? subSize * 1.35 : 0)
  let y = c.cy - blockH / 2
  // Each line no wider than the circle of the middle is where it stands.
  const widthAt = (yy) => {
    const dy = Math.abs(yy - c.cy)
    return dy >= inner ? inner * 0.5 : 2 * Math.sqrt(inner * inner - dy * dy) * 0.96
  }
  const line = (str, size, color, weight, h) => {
    const base = y + size * 0.85
    const w = Math.min(widthAt(y), widthAt(y + h))
    const fitted = Math.max(p.minText, fitSize(str, size, w))
    parts.push(text(str, c.cx, base, fitted, color, fitted * weight, 'middle'))
    y += h
  }
  if (place) {
    line(place, headSize, p.theme.text, 0.15, headSize * 1.2)
  }
  if (title) {
    line(title, subSize, p.theme.sub, 0.13, subSize * 1.25)
  }
  const tempStr = fmtTemp(cur.temperature || 0)
  let iconS = heroH * 0.92
  let tempS = heroH * 1.02
  let heroW = iconS * 1.1 + textWidth(tempStr, tempS)
  const heroRoom = Math.min(widthAt(y), widthAt(y + heroH))
  if (heroW > heroRoom) {
    const k = heroRoom / heroW
    iconS *= k
    tempS *= k
    heroW = heroRoom
  }
  const hx = c.cx - heroW / 2
  const hm = y + heroH / 2
  parts.push(iconFragment(p.icons, cur.weathercode || 0, cur.is_day === 1, hx, hm - iconS / 2, iconS))
  parts.push(text(tempStr, hx + iconS * 1.1, hm + tempS * 0.36, tempS, p.theme.text, tempS * 0.15, 'start'))
  y += heroH
  line(conditionLabel(p.icons, cur.weathercode || 0, p.language), condSize, p.theme.text, 0.13, condSize * 1.3)
  if (feelsStr) {
    line(feelsStr, subSize, p.theme.sub, 0.13, subSize * 1.35)
  }
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Fallbacks
// ---------------------------------------------------------------------------

function renderMessage(p, message) {
  return text(message, p.W / 2, p.H / 2, clamp(p.W * 0.05, p.minText, 24 * p.k), p.theme.sub, 2, 'middle')
}

function renderErrorPanel(W, H, look, message, language, scale) {
  const theme = themeFor(3, true, look)
  const panel = { W: W, H: H, theme: theme }
  const parts = [backgroundSvg(panel)]
  const size = clamp(Math.min(W, H) * 0.06, scale.minText * 1.2, 26 * scale.k)
  const labelContext = { language: language || 'en' }
  parts.push(text(label(labelContext, 'unavailable'), W / 2, H / 2 - size * 0.4, size, theme.text, size * 0.13, 'middle'))
  if (message) {
    const sub = ('' + message).substring(0, 60)
    const subSize = Math.max(scale.minText, fitSize(sub, size * 0.62, W * 0.9))
    parts.push(text(sub, W / 2, H / 2 + size * 1.4, subSize, theme.sub, subSize * 0.12, 'middle'))
  }
  return parts.join('')
}

// The type's scale comes from the frame, not from this panel: a row of the
// scene's splits is short, and sizing its words by its own height made them
// 5 to 8 px. fu is the frame's short side in this canvas's pixels (the canvas
// can be the panel's full resolution where the frame lays out at half of it);
// k is that against a 480 px panel, and nothing a person reads is smaller
// than minText.
function scaleFor(app, W, H) {
  const frame = app.frame || {}
  const fw = Number(frame.width) || W
  const fh = Number(frame.height) || H
  const s = W / fw
  // A row of the scene's splits spans the frame's width.
  const fu = s > 0.98 && s < 4.1 ? Math.min(W, fh * s) : Math.min(W, H)
  return { fu: fu, k: fu / 480, minText: Math.max(12, fu * 0.02) }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function get(app: FrameOSApp, context: FrameOSContext) {
  let W = Number(app.config.width) || 0
  let H = Number(app.config.height) || 0
  if (W <= 0) {
    W = context.imageWidth || app.frame.width
  }
  if (H <= 0) {
    H = context.imageHeight || app.frame.height
  }

  const weather = app.config.weather
  const look = lookFor(app, app.config.lowContrast === true)
  const scale = scaleFor(app, W, H)
  let body
  if (!weather || weather.error || !weather.forecast) {
    body = renderErrorPanel(W, H, look, weather ? weather.error : 'no data', app.config.language || 'en', scale)
  } else {
    const forecast = weather.forecast
    const cur = forecast.current_weather || {}
    // Kept outside the object literal: the FrameOS TS transpiler misreads
    // `key: value !== x` inside object literals as a type annotation.
    const showLocation = app.config.showLocation !== false
    const showDetails = app.config.showDetails !== false
    const showValues = app.config.showValues !== false
    const showGraph = app.config.showGraph !== false
    // A row of the scene's splits below the first says where it starts.
    const lowerRow = parseFloat('' + app.config.roundTop) > 0
    const p = {
      W: W,
      H: H,
      fu: scale.fu,
      k: scale.k,
      minText: scale.minText,
      pad: clamp(Math.min(W, H) * 0.055, 8, 30 * scale.k),
      base: clamp(Math.max(Math.min(W, H) * 0.052, scale.fu * 0.034), scale.minText * 1.1, scale.fu * 0.06),
      hair: Math.max(1, Math.round(scale.k * 0.8)),
      weather: weather,
      forecast: forecast,
      icons: app.config.icons,
      theme: themeFor(cur.weathercode || 0, cur.is_day === 1, look),
      hours: Number(app.config.hours) || 10,
      days: Number(app.config.days) || 7,
      showLocation: showLocation,
      showDetails: showDetails,
      showValues: showValues,
      showGraph: showGraph,
      locationName: weather.location && weather.location.name ? weather.location.name : '',
      language: app.config.language || 'en',
      stackedMode: app.config.stackedMode || 'hourly',
      lowerRow: lowerRow,
      circle: roundCircle(app, context, W, H),
    }
    const mode = app.config.mode || 'current'
    if (mode === 'stacked' && context.round && p.circle) {
      body = backgroundSvg(p) + renderRing(p)
    } else if (mode === 'hourly') {
      body = backgroundSvg(p) + rowRule(p) + renderHourly(p)
    } else if (mode === 'daily') {
      body = backgroundSvg(p) + rowRule(p) + renderDaily(p)
    } else {
      body = backgroundSvg(p) + rowRule(p) + renderCurrent(p)
    }
  }

  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">' + body + '</svg>'
  return frameos.svg(svg, { width: W, height: H })
}

// Panels under one another as one picture: each panel's own document in a
// viewport that is its row, so nothing of it shows outside the row. A name is
// the whole document's, so each row's background gradient gets one of its own.
export function column(panels: any[], heights: number[], W: number) {
  if (panels.length === 1) {
    return panels[0]
  }
  let top = 0
  let body = ''
  panels.forEach((drawn, i) => {
    const H = heights[i]
    body +=
      '<svg x="0" y="' + top + '" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">' +
      drawn.svg.replace('id="bg"', 'id="bg' + i + '"').replace('url(#bg)', 'url(#bg' + i + ')') +
      '</svg>'
    top += H
  })
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + top + '" viewBox="0 0 ' + W + ' ' + top + '">' + body + '</svg>'
  return frameos.svg(svg, { width: W, height: top })
}
