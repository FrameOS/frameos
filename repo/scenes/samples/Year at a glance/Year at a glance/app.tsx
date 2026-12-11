// Twelve months on one page from this month on: each day with an event has
// a dot in the event's color (an all-day event that runs for days tints the
// days it covers), today is circled, the days gone by are faded, and the next
// few events are listed beside the months.
import { readEvents, eventsOn, addDays, startOfDay, dayKey, colorFor, WEEKDAYS, MONTHS } from './events'
import { calendarEvents } from './calendarFeed'

type Look = { back: string; ink: string; soft: string; faint: string; weekend: string; accent: string; onAccent: string; palette: string[]; tint: number; paper?: boolean }

const LOOKS: Record<string, Look> = {
  linen: { back: '#f6f3ec', ink: '#2b2722', soft: '#8b8378', faint: '#c9c1b4', weekend: '#b5492f', accent: '#b5492f', onAccent: '#ffffff', palette: ['#2f7d74', '#c38a1c', '#4f58a5', '#9b3f75', '#4c7a36', '#b5492f'], tint: 0.22 },
  slate: { back: '#1b2129', ink: '#e8ebf0', soft: '#8a94a6', faint: '#444d5c', weekend: '#f2b45a', accent: '#f2b45a', onAccent: '#1b2129', palette: ['#5ec4b6', '#f2b45a', '#9aa3ff', '#ef8fc4', '#9ed36a', '#7fb7ff'], tint: 0.28 },
  ink: { back: '#ffffff', ink: '#000000', soft: '#555555', faint: '#bbbbbb', weekend: '#000000', accent: '#000000', onAccent: '#ffffff', palette: ['#000000'], tint: 0.18 },
}

// E-paper with the linen look: black on white, every digit and label black
// (a grey one breaks up into dots), a run of days underlined instead of
// tinted, and on a colour panel (Spectra's inks) the accent, the weekends and
// the events in solid inks, as the panel shows them.
const PAPER: Look = { ...LOOKS.ink, soft: '#000000', faint: '#000000', paper: true }
const INKS: Look = { ...PAPER, weekend: '#6b1119', accent: '#6b1119', palette: ['#18539a', '#6b1119', '#2a5531', '#c7bb00'] }

function lookFor(app: FrameOSApp): Look {
  const chosen = LOOKS[app.state.theme] ? app.state.theme : 'linen'
  const paper = app.frame.paper === true
  if (chosen === 'linen' && (paper || app.frame.color === false)) return paper && app.frame.color !== false ? INKS : PAPER
  if (chosen === 'ink' && paper) return PAPER
  return LOOKS[chosen]
}

const COUNTS = ['', 'This month', 'Two months ahead', 'Three months ahead', 'Four months ahead', '', 'Six months ahead']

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

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const look = lookFor(app)
  const monday = String(app.state.startWeekOnMonday) !== 'false'
  const feed = calendarEvents(app, 200)
  const sample = app.state.sampleEvents === true || app.state.sampleEvents === 'true'
  const now = new Date()
  const today = startOfDay(now)
  const events = readEvents(feed)

  // What each day has: its dot colors, and a tint for a multi-day event.
  const dots: Record<string, string[]> = {}
  const tints: Record<string, string> = {}
  for (const e of events) {
    const color = colorFor(e.title, look.palette)
    if (e.allDay && e.endDay > e.startDay) {
      for (let d = new Date(+e.startDay.slice(0, 4), +e.startDay.slice(5, 7) - 1, +e.startDay.slice(8, 10)); dayKey(d) <= e.endDay; d = addDays(d, 1)) {
        tints[dayKey(d)] = color
      }
    } else {
      const key = e.allDay ? e.startDay : dayKey(e.start)
      ;(dots[key] = dots[key] || []).push(color)
    }
  }

  if (context.round === true) return roundYear(W, H, look, now, today, events, dots, tints, sample)

  const portrait = H > W * 1.1
  const u = Math.min(W, H) / 100
  const pad = Math.max(8, u * 4.5)
  const titleSize = Math.max(16, u * 5)
  const noteSize = Math.max(10, u * 2.6)
  // On a narrow screen the sample note goes under the title.
  const noteBelow = sample && W < 560
  const titleH = titleSize * 1.5 + (noteBelow ? noteSize * 1.4 : 0)
  const gapX = Math.max(6, u * 2.2)
  const gapY = Math.max(4, u * 1.6)
  const labelMax = Math.max(11, u * 3)
  const labelRow = labelMax * 1.45
  const listSideW = Math.max(150, W * 0.23)
  const listBelowH = Math.max(60, H * 0.2)

  // How many months, in how many columns, and where the list of what is
  // coming goes: the most months whose day numbers come out at 10 px or more
  // (a year where it fits, else half a year, a season, ...), the list beside
  // them, under them or, where it would cost the year, left out. On e-paper
  // 400 px or more across, 12 px: its ink makes small digits smaller still
  // (a smaller one keeps its season).
  const shapeFor = (n: number, list: string) => {
    const areaW = W - pad * 2 - (list === 'side' ? listSideW + pad : 0)
    const areaH = H - pad * 2 - titleH - (list === 'below' ? listBelowH : 0)
    let best = null
    for (let cols = 1; cols <= n; cols++) {
      if (n % cols) continue
      const rows = n / cols
      const monthW = (areaW - gapX * (cols - 1)) / cols
      const monthH = (areaH - gapY * (rows - 1)) / rows
      const cell = Math.min(monthW / 7, (monthH - labelRow) / 7)
      if (!best || cell > best.cell) best = { n, list, cols, rows, areaW, areaH, monthW, monthH, cell }
    }
    return best
  }
  const sides = portrait ? ['below'] : W > H * 2.2 ? ['side'] : ['side', 'below']
  const order: [number, string][] = []
  for (const n of [12, 6]) for (const list of sides) order.push([n, list])
  order.push([12, 'none'], [6, 'none'])
  for (const n of [4, 3]) for (const list of sides) order.push([n, list])
  order.push([4, 'none'], [3, 'none'])
  for (const n of [2, 1]) {
    for (const list of sides) order.push([n, list])
    order.push([n, 'none'])
  }
  const digit = 0.6
  const shapes = order.map(([n, list]) => shapeFor(n, list))
  const leastDigit = app.frame.paper === true && Math.min(W, H) >= 400 ? 12 : 10
  const shape = shapes.find((s) => s.cell * digit >= leastDigit) || shapes.reduce((a, b) => (b.cell > a.cell ? b : a))
  const { cols, monthW, monthH, cell } = shape
  const months = shape.n
  const listMode = shape.list
  const daySize = cell * digit
  const letterSize = Math.max(Math.min(9, daySize), daySize * 0.8)
  const areaX = pad
  const areaY = pad + titleH
  // The months sit at the top of their room, the spare height under them.
  const blockH = labelRow + cell * 7

  // Each month's name over its grid, as far as the next one: "Nov 2026" where
  // the grids are too narrow for "November 2026" (a square panel's, with the
  // list beside them), and smaller still if that does not fit either.
  const labelOf = (m: number, short: boolean) => {
    const first = new Date(now.getFullYear(), now.getMonth() + m, 1)
    const name = MONTHS[first.getMonth()]
    return (short ? name.substring(0, 3) : name) + (first.getMonth() === 0 || m === 0 ? ` ${first.getFullYear()}` : '')
  }
  const longest = (short: boolean) => Math.max(...Array.from({ length: months }, (_, m) => labelOf(m, short).length))
  const labelRoom = monthW + gapX * 0.5 - cell * 0.15
  const labelWanted = Math.max(11, Math.min(labelMax, cell * 0.8))
  const shortNames = longest(false) * labelWanted * 0.58 > labelRoom
  const labelSize = Math.max(Math.min(11, labelWanted), Math.min(labelWanted, labelRoom / (longest(shortNames) * 0.58)))

  const parts = []
  for (let m = 0; m < months; m++) {
    const first = new Date(now.getFullYear(), now.getMonth() + m, 1)
    const mx = areaX + (m % cols) * (monthW + gapX)
    const my = areaY + Math.floor(m / cols) * (monthH + gapY) + Math.max(0, (monthH - blockH) * 0.25)
    const gridX = mx + (monthW - cell * 7) / 2
    const gridY = my + labelRow
    parts.push(
      <text x={gridX + cell * 0.15} y={my + labelSize * 1.05} fontFamily="FiraGO" fontWeight={600} fontSize={labelSize} fill={m === 0 ? look.accent : look.ink}>
        {labelOf(m, shortNames)}
      </text>,
    )
    for (let i = 0; i < 7; i++) {
      const wd = monday ? (i + 1) % 7 : i
      parts.push(
        <text x={gridX + (i + 0.5) * cell} y={gridY + cell * 0.5 + letterSize * 0.36} fontFamily="FiraGO" fontSize={letterSize} fill={look.soft} textAnchor="middle">
          {WEEKDAYS[wd].charAt(0)}
        </text>,
      )
    }
    const offset = monday ? (first.getDay() + 6) % 7 : first.getDay()
    const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()
    for (let d = 1; d <= days; d++) {
      const day = new Date(first.getFullYear(), first.getMonth(), d)
      const key = dayKey(day)
      const index = offset + d - 1
      const cx = gridX + ((index % 7) + 0.5) * cell
      const rowTop = gridY + cell * (Math.floor(index / 7) + 1)
      const cy = rowTop + cell * 0.5 + daySize * 0.3
      const isToday = key === dayKey(today)
      const past = day < today
      const weekend = day.getDay() === 0 || day.getDay() === 6
      if (tints[key]) {
        parts.push(
          look.paper ? (
            <rect x={cx - cell * 0.5} y={rowTop + cell * 0.86} width={cell} height={Math.max(2, cell * 0.1)} fill={tints[key]} />
          ) : (
            <rect x={cx - cell * 0.5} y={rowTop + cell * 0.06} width={cell} height={cell * 0.88} fill={mix(look.back, tints[key], look.tint)} />
          ),
        )
      }
      if (isToday) parts.push(<circle cx={cx} cy={rowTop + cell * 0.5} r={cell * 0.47} fill={look.accent} />)
      parts.push(
        <text x={cx} y={cy} fontFamily="FiraGO" fontWeight={isToday ? 600 : 400} fontSize={daySize} fill={isToday ? look.onAccent : past ? look.faint : weekend ? look.weekend : look.ink} textAnchor="middle" opacity={weekend && !isToday && !past && !look.paper ? 0.85 : 1}>
          {String(d)}
        </text>,
      )
      const list = dots[key]
      if (list && !past) {
        const shown = list.slice(0, 3)
        shown.forEach((color, k) => {
          parts.push(<circle cx={cx + (k - (shown.length - 1) / 2) * cell * 0.2} cy={rowTop + cell * 0.89} r={Math.max(1.5, cell * 0.07)} fill={color} />)
        })
      }
    }
  }

  // The next few events: beside the months, or under them, in two columns
  // where the panel is wide enough. A row is never shorter than its title and
  // date, and a narrow list takes a smaller type (10 px at least) so its
  // longest title shows whole (up to 22 letters; a longer one is cut).
  const list = []
  let header = null
  if (listMode !== 'none') {
    const below = listMode === 'below'
    const headSize = Math.max(10, u * 2.8)
    const lx = below ? pad : W - pad - listSideW
    const ly = below ? H - pad - listBelowH + headSize * 1.6 : areaY + headSize
    const listWidth = below ? W - pad * 2 : listSideW
    const listCols = below && listWidth / 2 >= 150 ? 2 : 1
    const colGap = Math.max(8, u * 3)
    const lw = (listWidth - colGap * (listCols - 1)) / listCols
    const dotX = Math.max(4, u * 1)
    const textX = Math.max(12, u * 3.2)
    const longestTitle = events.filter((e) => e.end > now).sort((a, b) => a.start.getTime() - b.start.getTime())
      .slice(0, below ? 4 : 7).reduce((most, e) => Math.max(most, e.title.length), 14)
    const size = Math.max(10, Math.min(Math.max(12, u * 3.1), (lw - textX) / (Math.min(22, longestTitle) * 0.53)))
    const minRowH = size * 2.3
    const listRoom = below ? H - pad - ly : H - ly - pad
    const perCol = Math.max(1, Math.floor(listRoom / minRowH))
    const upcoming = events.filter((e) => e.end > now).sort((a, b) => a.start.getTime() - b.start.getTime())
      .slice(0, Math.min(below ? 4 : 7, perCol * listCols))
    const listRows = Math.max(1, Math.ceil(upcoming.length / listCols))
    const rowH = Math.max(minRowH, Math.min(u * 9.5, listRoom / listRows))
    header = (
      <text x={lx} y={ly} fontFamily="FiraGO" fontWeight={600} fontSize={headSize} fill={look.accent}>COMING UP</text>
    )
    upcoming.forEach((e, i) => {
      const y = ly + size * 1.6 + (i % listRows) * rowH
      const x = lx + Math.floor(i / listRows) * (lw + colGap)
      const color = colorFor(e.title, look.palette)
      const date = `${WEEKDAYS[e.start.getDay()].substring(0, 3)} ${e.start.getDate()} ${MONTHS[e.start.getMonth()].substring(0, 3)}`
      const chars = Math.floor((lw - textX) / (size * 0.53))
      const title = e.title.length > chars ? e.title.slice(0, chars - 1) + '…' : e.title
      list.push(
        <g>
          <circle cx={x + dotX} cy={y - size * 0.35} r={Math.max(3, u * 0.9)} fill={color} />
          <text x={x + textX} y={y} fontFamily="FiraGO" fontWeight={600} fontSize={size} fill={look.ink}>{title}</text>
          <text x={x + textX} y={y + size * 1.15} fontFamily="FiraGO" fontSize={Math.max(10, size * 0.82)} fill={look.soft}>{date}</text>
        </g>,
      )
    })
  }

  const name = months === 12 ? 'The year ahead' : COUNTS[months] || `${months} months ahead`
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill={look.back} />
      <text x={pad} y={pad + titleSize * 1.05} fontFamily="FiraGO" fontWeight={600} fontSize={titleSize} fill={look.ink}>
        {name}
      </text>
      {sample ? (
        <text x={noteBelow ? pad : W - pad} y={noteBelow ? pad + titleSize * 1.05 + noteSize * 1.4 : pad + titleSize * 1.05} fontFamily="FiraGO" fontSize={noteSize} fill={look.soft} textAnchor={noteBelow ? 'start' : 'end'}>
          {W < 300 ? 'Sample events' : 'Sample events: add your iCal link'}
        </text>
      ) : null}
      {parts}
      {header}
      {list}
    </svg>
  )
}

// A round panel shows only the circle inside its square, where twelve month
// grids would be too small to read: the year goes round the rim instead, a
// tick a day from the first of this month at the top, clockwise, with the
// events' dots and tints beside it, today marked, and the next events in the
// middle (docs/scene-guide.md).
function roundYear(W: number, H: number, look: Look, now: Date, today: Date, events: any[], dots: Record<string, string[]>, tints: Record<string, string>, sample: boolean) {
  const cx = W / 2
  const cy = H / 2
  const r = Math.min(W, H) / 2
  const u = r / 50
  const at = (radius: number, turns: number) => [cx + Math.sin(turns * Math.PI * 2) * radius, cy - Math.cos(turns * Math.PI * 2) * radius]
  const f1 = (n: number) => n.toFixed(1)
  const start = new Date(now.getFullYear(), now.getMonth(), 1)
  const end = new Date(now.getFullYear(), now.getMonth() + 12, 1)
  const count = Math.round((end.getTime() - start.getTime()) / 86400000)
  const turn = (i: number) => i / count
  const tickIn = r * 0.66
  const tickOut = r * 0.74
  const parts = []
  for (let i = 0; i < count; i++) {
    const day = addDays(start, i)
    const key = dayKey(day)
    const past = day < today
    const weekend = day.getDay() === 0 || day.getDay() === 6
    if (tints[key]) {
      const [a1, b1] = at(tickIn - u * 0.6, turn(i))
      const [a2, b2] = at(tickOut + u * 0.6, turn(i))
      const [a3, b3] = at(tickOut + u * 0.6, turn(i + 1))
      const [a4, b4] = at(tickIn - u * 0.6, turn(i + 1))
      parts.push(<path d={`M${f1(a1)} ${f1(b1)} L${f1(a2)} ${f1(b2)} L${f1(a3)} ${f1(b3)} L${f1(a4)} ${f1(b4)} Z`} fill={mix(look.back, tints[key], look.tint * 2)} />)
    }
    const first = day.getDate() === 1
    const [x1, y1] = at(first ? tickIn - u * 2 : tickIn, turn(i + 0.5))
    const [x2, y2] = at(first ? tickOut + u * 1 : tickOut, turn(i + 0.5))
    parts.push(
      <line x1={f1(x1)} y1={f1(y1)} x2={f1(x2)} y2={f1(y2)} stroke={first ? look.ink : past ? look.faint : weekend ? look.weekend : look.soft} strokeWidth={first ? u * 0.45 : u * 0.3} opacity={weekend && !past && !first ? 0.7 : 1} />,
    )
    const list = dots[key]
    if (list && !past) {
      list.slice(0, 2).forEach((color, k) => {
        const [dx, dy] = at(r * 0.775 + k * u * 2.2, turn(i + 0.5))
        parts.push(<circle cx={f1(dx)} cy={f1(dy)} r={u * 0.85} fill={color} />)
      })
    }
    if (first) {
      const [lx, ly] = at(r * 0.88, turn(i + 15))
      parts.push(
        <text x={f1(lx)} y={f1(ly + u * 1.4)} fontFamily="FiraGO" fontWeight={600} fontSize={Math.max(14, u * 3.2)} fill={i === 0 ? look.accent : look.ink} textAnchor="middle">
          {MONTHS[day.getMonth()].substring(0, 3).toUpperCase()}
        </text>,
      )
    }
  }
  // Today: a mark across the ring.
  const todayAt = Math.round((today.getTime() - start.getTime()) / 86400000) + 0.5
  const [t1, s1] = at(tickIn - u * 3, turn(todayAt))
  const [t2, s2] = at(tickOut + u * 0.5, turn(todayAt))
  parts.push(<line x1={f1(t1)} y1={f1(s1)} x2={f1(t2)} y2={f1(s2)} stroke={look.accent} strokeWidth={u * 0.8} strokeLinecap="round" />)
  parts.push(<circle cx={f1(t1)} cy={f1(s1)} r={u * 1.1} fill={look.accent} />)

  // The next few events in the middle.
  const size = Math.max(14, Math.round(u * 3.2))
  const upcoming = events.filter((e) => e.end > now).sort((a, b) => a.start.getTime() - b.start.getTime()).slice(0, 4)
  const rowH = size * 1.5
  const top = cy - (upcoming.length * rowH) / 2 + size * 0.8
  const width = r * 1.05
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill={look.back} />
      {parts}
      <text x={cx} y={top - rowH * 1.1} fontFamily="FiraGO" fontWeight={600} fontSize={size * 1.2} fill={look.ink} textAnchor="middle">
        The year ahead
      </text>
      {sample ? (
        <text x={cx} y={top - rowH * 0.3} fontFamily="FiraGO" fontSize={size * 0.85} fill={look.soft} textAnchor="middle">
          Sample events
        </text>
      ) : null}
      {upcoming.map((e, k) => {
        const y = top + rowH * (k + 0.75)
        const x = cx - width / 2
        const date = `${WEEKDAYS[e.start.getDay()].substring(0, 3)} ${e.start.getDate()}`
        const chars = Math.floor((width - size * 4.2) / (size * 0.55))
        const title = e.title.length > chars ? e.title.slice(0, chars - 1) + '…' : e.title
        return (
          <g>
            <circle cx={x + u * 1} cy={y - size * 0.35} r={u * 0.9} fill={colorFor(e.title, look.palette)} />
            <text x={x + u * 3} y={y} fontFamily="FiraGO" fontSize={size * 0.9} fill={look.soft}>{date}</text>
            <text x={x + u * 3 + size * 3.4} y={y} fontFamily="FiraGO" fontWeight={600} fontSize={size} fill={look.ink}>{title}</text>
          </g>
        )
      })}
    </svg>
  )
}
