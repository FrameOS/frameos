const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const THEMES = {
  custom: ['#102033', '#214A4F', '#F6EFE7', '#D69A5E', '#D8C6AD', '#5C7478'],
  ember: ['#102033', '#214A4F', '#F6EFE7', '#D69A5E', '#D8C6AD', '#5C7478'],
  classicLight: ['#F8F5EE', '#FFFFFF', '#111111', '#111111', '#111111', '#D2D2D2'],
  classicDark: ['#050607', '#171A1F', '#FFFFFF', '#FFFFFF', '#FFFFFF', '#4C5563'],
  sepia: ['#F1E3C6', '#D8B982', '#2D2115', '#8A4F23', '#6B4A2C', '#BFA77F'],
  forest: ['#0F2A22', '#23483A', '#F1F5DD', '#D8A84E', '#BDD3A6', '#587264'],
  ocean: ['#08233A', '#14556B', '#EEF8F6', '#7CC8C2', '#B8DDE0', '#486F7B'],
  plum: ['#26172F', '#56395E', '#FFF3EA', '#D8A1B8', '#D8C1D9', '#75607C'],
  terracotta: ['#3B211B', '#8E4D38', '#FFF1E4', '#E7A95E', '#E8C0A3', '#8F6B5D'],
  slate: ['#18212B', '#344155', '#F4F0E8', '#B7C4D8', '#D7DDE7', '#697789'],
  sage: ['#E6E8D8', '#C3CBB1', '#1F2A1F', '#6D7F45', '#52613C', '#A8B092'],
  sand: ['#EFE4CE', '#CBAF82', '#2A241B', '#B06A3B', '#6D5940', '#BAA783'],
  rose: ['#2B1820', '#693345', '#FFF1F4', '#E6A0A8', '#E7C3C8', '#78535D'],
  midnight: ['#07111F', '#142B46', '#EFF6FF', '#D6B15E', '#C9D8E6', '#465C78']
}

function clamp(value, min, max) { return Math.max(min, Math.min(max, value)) }
function leap(year) { return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) }
function monthDays(year, month) { return month === 2 && leap(year) ? 29 : DAYS[month - 1] }
function parseDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!match) return null
  const y = Number(match[1]), m = Number(match[2]), d = Number(match[3])
  if (m < 1 || m > 12 || d < 1 || d > monthDays(y, m)) return null
  return { y, m, d }
}
function dayOfYear(date) {
  let total = date.d
  for (let month = 1; month < date.m; month++) total += monthDays(date.y, month)
  return total
}
function utcDay(date) { return Math.floor(Date.UTC(date.y, date.m - 1, date.d) / 86400000) }
function validColor(value, fallback) { return /^#[0-9a-fA-F]{6}$/.test(String(value || '').trim()) ? String(value).trim() : fallback }
function percent(value) { return (Math.round(value * 10) / 10).toFixed(1) + '%' }
// At most `maxLines` lines of `maxChars`; what does not fit ends the last in "…".
function wrap(value, maxChars, maxLines = 3) {
  const words = String(value || '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean)
  const lines = []
  let current = []
  let i = 0
  for (; i < words.length; i++) {
    const next = current.concat(words[i]).join(' ')
    if (next.length > maxChars && current.length) {
      lines.push(current.join(' '))
      current = []
      if (lines.length === maxLines) break
    }
    current.push(words[i])
  }
  if (current.length && lines.length < maxLines) {
    lines.push(current.join(' '))
    i = words.length
  }
  if (i < words.length && lines.length) lines[lines.length - 1] = lines[lines.length - 1].replace(/[.,;:]*$/, '') + '…'
  return lines
}

function Dot({ x, y, r, state, colors }) {
  if (state === 'today') return <g><circle cx={x} cy={y} r={r * 1.85} fill="none" stroke={colors.accent} strokeWidth={Math.max(1.2, r * 0.45)} /><circle cx={x} cy={y} r={r * 0.82} fill={colors.accent} /></g>
  // In black and white a day to come is a ring, not a grey dot.
  if (state !== 'done' && colors.hollow) return <circle cx={x} cy={y} r={Math.max(0.8, r - 0.5)} fill="none" stroke={colors.remaining} strokeWidth={1} />
  return <circle cx={x} cy={y} r={r} fill={state === 'done' ? colors.completed : colors.remaining} />
}

function lightness(hex) {
  const n = parseInt(String(hex).substring(1), 16)
  return (((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) / 255
}

// High contrast where the panel shows no color: black on white, the days to
// come as rings (a grey dot vanishes when it is dithered to black and white).
// Solid inks on color e-paper, in the theme's light or dark.
function flatColors(app, colors) {
  const mode = app.state.contrast || 'auto'
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) {
    return { start: '#FFFFFF', end: '#FFFFFF', text: '#000000', accent: '#000000', completed: '#000000', remaining: '#000000', hollow: true }
  }
  if (mode === 'auto' && app.frame.paper === true) {
    return lightness(colors.start) > 0.5
      ? { start: '#FFFFFF', end: '#FFFFFF', text: '#000000', accent: '#FF0000', completed: '#000000', remaining: '#0000FF', hollow: true }
      : { start: '#000000', end: '#000000', text: '#FFFFFF', accent: '#FFFF00', completed: '#FFFFFF', remaining: '#0000FF' }
  }
  return colors
}

export function get(app, context) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const unit = Math.min(W, H) / 100
  // Today on the frame: a JavaScript app's Date is in the frame's zone.
  const now = new Date(Date.now())
  const today = { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() }
  const birth = parseDate(app.state.birthDate)
  const mode = app.state.mode === 'life' ? 'life' : 'year'
  const themeName = THEMES[app.state.theme] ? app.state.theme : 'ember'
  const palette = THEMES[themeName]
  const custom = themeName === 'custom'
  const themed = {
    start: custom ? validColor(app.state.startColor, palette[0]) : palette[0], end: custom ? validColor(app.state.endColor, palette[1]) : palette[1],
    text: custom ? validColor(app.state.textColor, palette[2]) : palette[2], accent: custom ? validColor(app.state.accentColor, palette[3]) : palette[3],
    completed: custom ? validColor(app.state.completedColor, palette[4]) : palette[4], remaining: custom ? validColor(app.state.remainingColor, palette[5]) : palette[5]
  }
  const colors = flatColors(app, themed)
  const margin = clamp(Math.min(W, H) * 0.045, 14, 56)
  if (mode === 'life' && !birth) {
    const message = 'Use the Birth date field to start the life calendar.'
    return <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}><defs><linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={W} y2={H}><stop offset="0" stopColor={colors.start} /><stop offset="1" stopColor={colors.end} /></linearGradient></defs><rect width={W} height={H} fill="url(#bg)" /><text x={W / 2} y={H / 2 - unit * 3} textAnchor="middle" fontFamily="PT Sans" fontWeight="700" fontSize={unit * 8} fill={colors.text}>Set a birth date</text><text x={W / 2} y={H / 2 + unit * 4} textAnchor="middle" fontFamily="PT Sans" fontSize={unit * 3.5} fill={colors.text}>{message}</text></svg>
  }

  if (context?.round === true) return roundPoster({ W, H, today, birth, mode, colors, app })

  // The copy above the dots on a tall or square screen, beside them on a wide one.
  const portrait = H >= W * 0.9
  // A narrow panel gives the copy a little more of its width.
  const copyShare = W < 500 ? 0.36 : 0.31
  const copyW = portrait ? W - margin * 2 : W * copyShare - margin
  const title = String(app.state.title || 'Memento mori'), subtitle = String(app.state.subtitle || '')
  const titleSize = clamp(copyW * (portrait ? 0.07 : 0.11), unit * 4.4, unit * 9.5)
  const pctSize = clamp(copyW * (portrait ? 0.17 : 0.23), unit * 8.5, unit * 22)
  // Nothing a person reads under 12 px, however small the panel.
  const bodySize = Math.max(12, clamp(copyW * 0.046, unit * 3.2, unit * 5))
  const smallSize = Math.max(12, unit * 3.2)
  const anchor = portrait ? 'middle' : 'start', copyX = portrait ? W / 2 : margin, copyY = portrait ? margin + titleSize : margin + titleSize
  const captionY = copyY + pctSize + Math.max(unit * 12, unit * 7 + smallSize * 1.3)
  const foot = mode === 'year' ? 'Each dot is one day. The ring is today.' : 'Each dot is one week. The ring is now.'
  // The foot on one line where it fits at 12 px, else its two sentences on two.
  const footOne = Math.min(clamp(unit * 3.2, 12, 22), (W - margin * 2) / (foot.length * 0.5))
  const footLines = footOne < 12 ? foot.replace('. ', '.|').split('|') : [foot]
  const footSize = footLines.length > 1 ? Math.min(12, (W - margin * 2) / (Math.max(footLines[0].length, footLines[1].length) * 0.5)) : footOne
  const gridX = portrait ? margin : W * (copyShare + 0.02)
  const gridY = portrait ? Math.max(H * 0.3, captionY + unit * 5) : margin
  const gridW = portrait ? W - margin * 2 : W - gridX - margin
  const gridH = portrait ? H - gridY - Math.max(margin * 1.7, footSize * (footLines.length + 1)) : H - margin * 2 - footSize * 1.2 * footLines.length
  const dots = []
  let stat

  if (mode === 'year') {
    const current = dayOfYear(today), total = leap(today.y) ? 366 : 365
    const stateOf = (count) => count < current ? 'done' : count === current ? 'today' : 'future'
    const gap = unit * 0.8
    // A row a month (its label left of it), or on a tall screen where that
    // gives bigger dots a column a month (its label above it). The rows or
    // columns spread apart to fill the room, up to 1.8 times the dots' pitch.
    // Month labels of 11 px at least (12 where the rows have room), the rows
    // spread apart for them where the dots alone would pack them tighter.
    const labelMax = Math.max(12, unit * 3.4)
    const labelGuess = clamp((gridH / 12) * 0.75, 11, labelMax)
    const labelW = Math.max(Math.min(gridW * 0.13, Math.max(unit * 9, 9 * 2.2)), labelGuess * 2.3)
    const rowsPitch = Math.min((gridW - labelW - gap) / 31, gridH / 12)
    const labelH = Math.max(9, unit * 2.2) * 1.6
    const colsPitch = Math.min(gridW / 12, (gridH - labelH) / 31)
    if (portrait && colsPitch > rowsPitch * 1.1) {
      const pitchY = colsPitch
      const pitchX = Math.min(gridW / 12, pitchY * 1.8)
      const r = clamp(pitchY * 0.28, 1.4, unit * 1.2)
      const x0 = gridX + (gridW - pitchX * 12) / 2 + pitchX / 2
      const y0 = gridY + labelH + (gridH - labelH - pitchY * 31) / 2 + pitchY / 2
      const labelSize = clamp(pitchX * 0.4, 11, labelMax)
      let count = 0
      for (let month = 1; month <= 12; month++) {
        const x = x0 + (month - 1) * pitchX
        dots.push(<text key={`m${month}`} x={x} y={y0 - pitchY * 0.5 - labelSize * 0.5} textAnchor="middle" fontFamily="PT Sans" fontSize={labelSize} fill={colors.text}>{MONTHS[month - 1]}</text>)
        for (let day = 1; day <= monthDays(today.y, month); day++) { count++; dots.push(<Dot key={`${month}-${day}`} x={x} y={y0 + (day - 1) * pitchY} r={r} state={stateOf(count)} colors={colors} />) }
      }
    } else {
      const pitchX = rowsPitch
      const pitchY = Math.min(gridH / 12, Math.max(pitchX * 1.8, 11 / 0.75))
      const r = clamp(pitchX * 0.28, 1.4, unit * 1.2)
      const x0 = gridX + labelW + gap + (gridW - labelW - gap - pitchX * 31) / 2 + pitchX / 2
      const y0 = gridY + (gridH - pitchY * 12) / 2 + pitchY / 2
      const labelSize = clamp(pitchY * 0.75, Math.min(11, pitchY * 0.85), labelMax)
      let count = 0
      for (let month = 1; month <= 12; month++) {
        const y = y0 + (month - 1) * pitchY
        dots.push(<text key={`m${month}`} x={gridX} y={y + labelSize * 0.36} fontFamily="PT Sans" fontSize={labelSize} fill={colors.text}>{MONTHS[month - 1]}</text>)
        for (let day = 1; day <= monthDays(today.y, month); day++) { count++; dots.push(<Dot key={`${month}-${day}`} x={x0 + (day - 1) * pitchX} y={y} r={r} state={stateOf(count)} colors={colors} />) }
      }
    }
    stat = { pct: percent(current / total * 100), caption: `Day ${current} of ${total}`, kicker: `${today.y} YEAR PROGRESS`, foot }
  } else {
    const years = clamp(Math.round(Number(app.state.lifeExpectancyYears) || 80), 1, 130)
    const total = Math.max(52, Math.round(years * 52)), lived = clamp(Math.floor((utcDay(today) - utcDay(birth)) / 7), 0, total)
    const cols = Math.ceil(Math.sqrt(total * gridW / gridH)), rows = Math.ceil(total / cols), pitch = Math.min(gridW / cols, gridH / rows), r = clamp(pitch * 0.28, 0.75, unit * 0.95)
    const x0 = gridX + (gridW - pitch * cols) / 2 + pitch / 2, y0 = gridY + (gridH - pitch * rows) / 2 + pitch / 2
    for (let i = 0; i < total; i++) dots.push(<Dot key={i} x={x0 + (i % cols) * pitch} y={y0 + Math.floor(i / cols) * pitch} r={r} state={i < lived ? 'done' : i === lived ? 'today' : 'future'} colors={colors} />)
    stat = { pct: percent(lived / total * 100), caption: `Week ${lived + 1} of ${total}`, kicker: `${years} YEAR LIFE CALENDAR`, foot }
  }

  // The subtitle in as many lines as the column has room for above the foot.
  const subtitleTop = copyY + pctSize + unit * 19
  const lineStep = Math.max(unit * 5, bodySize * 1.2)
  const subtitleLines = clamp(Math.floor((H - margin * 2.2 - footSize * footLines.length - subtitleTop) / lineStep) + 1, 1, 6)
  const lines = wrap(subtitle, Math.max(12, Math.floor(copyW / (bodySize * 0.55))), subtitleLines)
  return <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}><defs><linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={W} y2={H}><stop offset="0" stopColor={colors.start} /><stop offset="1" stopColor={colors.end} /></linearGradient></defs><rect width={W} height={H} fill="url(#bg)" />{dots}<text x={copyX} y={copyY} textAnchor={anchor} fontFamily="PT Sans" fontWeight="700" fontSize={titleSize} fill={colors.text}>{title}</text><text x={copyX} y={copyY + Math.max(unit * 5, smallSize * 1.25)} textAnchor={anchor} fontFamily="PT Sans" fontSize={smallSize} fill={colors.accent}>{stat.kicker.length * smallSize * 0.6 > copyW ? stat.kicker.replace(' YEAR ', ' ') : stat.kicker}</text><text x={copyX} y={copyY + pctSize + unit * 7} textAnchor={anchor} fontFamily="PT Sans" fontWeight="700" fontSize={pctSize} fill={colors.text}>{stat.pct}</text><text x={copyX} y={captionY} textAnchor={anchor} fontFamily="PT Sans" fontSize={smallSize} fill={colors.text}>{stat.caption}</text>{!portrait && lines.map((line, i) => <text key={i} x={copyX} y={subtitleTop + i * lineStep} textAnchor="start" fontFamily="PT Sans" fontSize={bodySize} fill={colors.text}>{line}</text>)}{footLines.map((line, i) => <text key={`f${i}`} x={W - margin} y={H - margin * 0.45 - (footLines.length - 1 - i) * footSize * 1.2} textAnchor="end" fontFamily="PT Sans" fontSize={footSize} fill={colors.text}>{line}</text>)}</svg>
}

// A round panel's whole canvas. The year is a dial: a month to each twelfth
// of the circle as on a clock, January at the top, its days in rows of a
// week from the rim inwards, and the title, the percentage and the day in
// the middle. A life is its weeks filling the circle under the copy.
function roundPoster({ W, H, today, birth, mode, colors, app }) {
  const S = Math.min(W, H)
  const cx = W / 2, cy = H / 2, k = S / 466
  const R = S / 2 - 12
  const title = String(app.state.title || 'Memento mori')
  const dots = []
  let pct, caption, kicker
  const bg = <><defs><linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={W} y2={H}><stop offset="0" stopColor={colors.start} /><stop offset="1" stopColor={colors.end} /></linearGradient></defs><rect width={W} height={H} fill="url(#bg)" /></>
  if (mode === 'year') {
    const current = dayOfYear(today), total = leap(today.y) ? 366 : 365
    const pitch = 14 * k, r = 3.4 * k
    const outer = R - r * 1.85
    let count = 0
    for (let month = 1; month <= 12; month++) {
      const start = (month - 1) * 30 + 1.5
      for (let day = 1; day <= monthDays(today.y, month); day++) {
        count++
        const ring = Math.floor((day - 1) / 7), slot = (day - 1) % 7
        const a = ((start + (slot + 0.5) * (27 / 7)) * Math.PI) / 180
        const rr = outer - ring * pitch
        dots.push(<Dot key={`${month}-${day}`} x={cx + Math.sin(a) * rr} y={cy - Math.cos(a) * rr} r={r} state={count < current ? 'done' : count === current ? 'today' : 'future'} colors={colors} />)
      }
      const mid = (((month - 1) * 30 + 15) * Math.PI) / 180
      const lr = outer - 5 * pitch - 6 * k
      const size = Math.max(14, 14 * k)
      dots.push(<text key={`m${month}`} x={cx + Math.sin(mid) * lr} y={cy - Math.cos(mid) * lr + size * 0.35} textAnchor="middle" fontFamily="PT Sans" fontSize={size} fill={colors.text} opacity={0.75}>{MONTHS[month - 1]}</text>)
    }
    pct = percent(current / total * 100)
    caption = `Day ${current} of ${total}`
    kicker = `${today.y}`
    const inner = outer - 5 * pitch - 24 * k
    const fit = (text, size, width) => Math.min(size, width / (text.length * 0.55))
    return <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>{bg}{dots}
      <text x={cx} y={cy - inner * 0.46} textAnchor="middle" fontFamily="PT Sans" fontWeight="700" fontSize={fit(title, 20 * k, inner * 1.5)} fill={colors.text}>{title}</text>
      <text x={cx} y={cy - inner * 0.27} textAnchor="middle" fontFamily="PT Sans" fontSize={Math.max(14, 14 * k)} fill={colors.accent}>{kicker}</text>
      <text x={cx} y={cy + 22 * k} textAnchor="middle" fontFamily="PT Sans" fontWeight="700" fontSize={58 * k} fill={colors.text}>{pct}</text>
      <text x={cx} y={cy + inner * 0.5} textAnchor="middle" fontFamily="PT Sans" fontSize={Math.max(14, 15 * k)} fill={colors.text}>{caption}</text>
    </svg>
  }
  const years = clamp(Math.round(Number(app.state.lifeExpectancyYears) || 80), 1, 130)
  const total = Math.max(52, Math.round(years * 52)), lived = clamp(Math.floor((utcDay(today) - utcDay(birth)) / 7), 0, total)
  pct = percent(lived / total * 100)
  caption = `Week ${lived + 1} of ${total}`
  kicker = `${years} YEAR LIFE CALENDAR`
  // The weeks on a square lattice inside the circle and below the copy, its
  // pitch the largest that holds them all.
  const top = cy - R * 0.12
  const pointsFor = (p) => {
    const out = []
    const rows = Math.floor((cy + R - p / 2 - top) / p)
    for (let row = 0; row < rows; row++) {
      const y = top + p / 2 + row * p
      const half = Math.sqrt(Math.max(0, (R - p / 2) ** 2 - (y - cy) ** 2))
      const n = Math.floor((half * 2) / p) + 1
      for (let i = 0; i < n; i++) out.push([cx - ((n - 1) * p) / 2 + i * p, y])
    }
    return out
  }
  let low = 0.5, high = R
  for (let i = 0; i < 20; i++) {
    const mid = (low + high) / 2
    if (pointsFor(mid).length >= total) low = mid
    else high = mid
  }
  const points = pointsFor(low), r = Math.max(0.75, low * 0.3)
  for (let i = 0; i < total; i++) dots.push(<Dot key={i} x={points[i][0]} y={points[i][1]} r={r} state={i < lived ? 'done' : i === lived ? 'today' : 'future'} colors={colors} />)
  return <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>{bg}{dots}
    <text x={cx} y={cy - R * 0.72} textAnchor="middle" fontFamily="PT Sans" fontWeight="700" fontSize={Math.min(22 * k, (R * 1.2) / (title.length * 0.55))} fill={colors.text}>{title}</text>
    <text x={cx} y={cy - R * 0.6} textAnchor="middle" fontFamily="PT Sans" fontSize={Math.max(14, 13 * k)} fill={colors.accent}>{kicker}</text>
    <text x={cx} y={cy - R * 0.32} textAnchor="middle" fontFamily="PT Sans" fontWeight="700" fontSize={50 * k} fill={colors.text}>{pct}</text>
    <text x={cx} y={cy - R * 0.19} textAnchor="middle" fontFamily="PT Sans" fontSize={Math.max(14, 14 * k)} fill={colors.text}>{caption}</text>
  </svg>
}
