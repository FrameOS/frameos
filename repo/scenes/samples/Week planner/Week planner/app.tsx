// The next seven days side by side: a column a day, each timed event a block
// at its hours (events at the same time share the width), all-day events as
// bars across the days they cover, and a line at the time it is now. Where
// the hours would be too short to read (a small or a short screen), each day
// lists its events instead, in order, as many as fit.
import { readEvents, addDays, startOfDay, dayKey, colorFor, timeText, WEEKDAYS, MONTHS } from './events'

type Look = {
  back: string; column: string; today: string; ink: string; soft: string; grid: string; accent: string; onAccent: string
  fills: string[]; text: string; border: string; stripes?: string[]
}

const LOOKS: Record<string, Look> = {
  light: {
    back: '#f7f5f0', column: '#ffffff', today: '#fff8ec', ink: '#1f2328', soft: '#8a8f98', grid: '#eceae4', accent: '#e8553e', onAccent: '#ffffff',
    fills: ['#cfe3ff', '#d4f2e1', '#ffe6bf', '#ffd6dc', '#e6dcff', '#cdeff2'], text: '#1f2328', border: '',
  },
  dark: {
    back: '#101318', column: '#171b22', today: '#1d222b', ink: '#eef1f6', soft: '#7d8594', grid: '#232833', accent: '#ff7a59', onAccent: '#101318',
    fills: ['#2d4a7a', '#1f5a45', '#6b4d1f', '#6b2e3c', '#4a3a7a', '#1f5a63'], text: '#eef1f6', border: '',
  },
  ink: {
    back: '#ffffff', column: '#ffffff', today: '#ffffff', ink: '#000000', soft: '#444444', grid: '#bbbbbb', accent: '#000000', onAccent: '#ffffff',
    fills: ['#ffffff'], text: '#000000', border: '#000000',
  },
}

// E-paper with the light look: black on white, every line and label black (a
// grey one breaks up into dots), and on a colour panel (Spectra's inks) the
// accent and a stripe on each event in solid inks, as the panel shows them.
const PAPER: Look = { ...LOOKS.ink, soft: '#000000', grid: '#000000' }
const INKS: Look = { ...PAPER, accent: '#6b1119', stripes: ['#18539a', '#6b1119', '#2a5531', '#c7bb00'] }

function lookFor(app: FrameOSApp): Look {
  const chosen = LOOKS[app.config.theme] ? app.config.theme : 'light'
  const paper = app.frame.paper === true
  if (chosen === 'light' && (paper || app.frame.color === false)) return paper && app.frame.color !== false ? INKS : PAPER
  if (chosen === 'ink' && paper) return PAPER
  return LOOKS[chosen]
}

const fit = (text: string, size: number, width: number) => {
  const chars = Math.max(1, Math.floor(width / (size * 0.55)))
  return text.length <= chars ? text : text.slice(0, Math.max(1, chars - 1)) + '…'
}

// A one-line text's size, made smaller (to 10 px, or two thirds of what it
// was) where that makes it fit its room: Ubuntu's letters are about half
// their size wide.
const WIDTH = 0.56 // a semibold letter, as a share of its size, with room to spare
const shrunk = (text: string, size: number, room: number) => Math.min(size, Math.max(Math.min(size, Math.max(10, size * 0.65)), room / (text.length * WIDTH)))

// How many lines a text takes wrapped at spaces into lines of `chars`
// letters (a word longer than a line counts as not fitting).
function linesFor(text: string, chars: number) {
  let lines = 1
  let used = 0
  for (const word of text.split(' ')) {
    if (word.length > chars) return 99
    if (!used) used = word.length
    else if (used + 1 + word.length <= chars) used += 1 + word.length
    else {
      lines++
      used = word.length
    }
  }
  return lines
}

// A title's size and lines in a block `room` wide and `height` tall: the
// largest size from `size` down to 10 px (or two thirds of it) at which it
// fits whole, else the smallest of those and as many lines as the block
// holds (more of the title shows).
function fitTitle(text: string, size: number, room: number, height: number, lineH: number) {
  const least = Math.min(size, Math.max(10, size * 0.65))
  for (let s = size; s >= least - 0.01; s -= 0.5) {
    const lines = Math.max(1, Math.floor(height / (s * lineH) + 0.05))
    if (linesFor(text, Math.floor(room / (s * WIDTH))) <= lines) return { size: s, lines }
  }
  return { size: least, lines: Math.max(1, Math.floor(height / (least * lineH) + 0.05)) }
}

const NUMBERS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven']
const r0 = (n: number) => Math.round(n)

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const look = lookFor(app)
  const twelve = app.config.clock === '12h'
  const sample = app.state.sampleEvents === true || app.state.sampleEvents === 'true'
  const now = new Date()
  const today = startOfDay(now)

  if (context.round === true) return roundWeek(W, H, look, now, today, readEvents(app.config.events).filter((e) => e.end > today), twelve, sample)

  // Sizes from the panel, with floors so nothing is too small to read: an
  // event's text, the hour labels, the day heads.
  const u = Math.min(W, H) / 100
  const fs = Math.max(10, u * 2.6)
  const labelSize = Math.max(10, u * 2.5)
  const titleSize = Math.max(13, u * 4)
  const pad = Math.max(6, u * 3.5)
  const colGap = Math.max(2, u * 0.6)
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the title sits in from its
  // corner (its row's ends padded more would cut it short on a watch), and
  // the days' cards stop short of the bottom corners.
  const cr = context.cornerRadius || 0
  const edge = Math.max(pad, Math.ceil(cr * 0.35))
  const labelW = Math.max(u * (twelve ? 8 : 7), labelSize * (twelve ? 2.6 : 2) + u * 1.2)
  // Seven days on a wide screen, four at most on a tall one, and fewer where
  // the columns would be too narrow for a title.
  const maxDays = W < H * 0.85 ? 4 : 7
  const daysFor = (room: number, colMin: number) => Math.max(1, Math.min(maxDays, Math.floor((room + colGap) / (colMin + colGap))))

  // The title, and the sample note beside it or under it.
  const noteBelow = sample && (W < H * 1.25 || W < 560)
  const titleY = edge + titleSize * 1.1
  const noteSize = Math.max(10, u * 2.6)
  const headTop = titleY + (noteBelow ? noteSize * 1.5 : 0) + Math.max(6, u * 3)
  const daySize = Math.max(10, u * 2.8)
  const dateSize = Math.max(12, u * 3.6)
  const headH = Math.max(u * 10, daySize * 1.2 + dateSize * 1.6 + 6)

  const allEvents = readEvents(app.config.events)
  const plan = (count: number) => {
    const days = Array.from({ length: count }, (_, i) => addDays(today, i))
    const weekEnd = addDays(today, count)
    const events = allEvents.filter((e) => e.end > today && e.start < weekEnd)
    return { days, events, timed: events.filter((e) => !e.allDay), allDay: events.filter((e) => e.allDay) }
  }

  // The hours grid first; if its hours come out too short for a line of
  // text, the list.
  let count = daysFor(W - 2 * pad - labelW, Math.max(u * 16, fs * 6))
  let { days, timed, allDay } = plan(count)

  // All-day bars, each on the first free row of the days it covers.
  const placeBars = () => {
    const rows: boolean[][] = []
    const bars = allDay.map((e) => {
      const from = Math.max(0, days.findIndex((d) => dayKey(d) >= e.startDay))
      let to = days.findIndex((d) => dayKey(d) > e.endDay) - 1
      if (to < 0) to = count - 1
      let row = 0
      while (rows[row] && rows[row].slice(from, to + 1).some(Boolean)) row++
      rows[row] = rows[row] || []
      for (let i = from; i <= to; i++) rows[row][i] = true
      return { e, from, to, row }
    })
    return { bars, rowCount: rows.length }
  }
  let { bars, rowCount } = placeBars()
  const barGap = u * 0.8
  const barRows = Math.min(3, rowCount)
  // A bar is a line of text; two where a title would otherwise be set much
  // smaller or cut (a bar one narrow day wide: "Weekend in Ghent").
  const barPadX = Math.max(4, u * 1.2)
  const gridColW = (W - 2 * pad - labelW - colGap * (count - 1)) / count
  const barRoom = (b: any) => (b.to - b.from + 1) * (gridColW + colGap) - colGap - u * 0.8 - 2 * barPadX
  const twoLineBars = bars.some((b) => b.row < barRows && b.e.title.indexOf(' ') > 0 && shrunk(b.e.title, fs, barRoom(b)) < fs * 0.85)
  const barH = twoLineBars ? fs * 1.15 * 2 + 2 * Math.max(2, u * 0.5) : Math.max(u * 4.4, fs * 1.6)
  const barsTop = headTop + headH + u * 1
  const gridTop = barsTop + barRows * (barH + barGap) + u * 1.2
  const gridBottom = H - pad

  // The hours worth showing: 8 to 20 at least, more if the week needs them.
  let firstHour = 8
  let lastHour = 20
  for (const e of timed) {
    firstHour = Math.min(firstHour, e.start.getHours())
    lastHour = Math.max(lastHour, e.end.getHours() + (e.end.getMinutes() ? 1 : 0))
  }
  firstHour = Math.max(0, firstHour)
  lastHour = Math.min(24, Math.max(lastHour, firstHour + 4))
  const hourH = (gridBottom - gridTop) / (lastHour - firstHour)
  const listed = hourH < fs * 1.6
  if (listed) {
    count = daysFor(W - 2 * pad, fs * 8)
    ;({ days, timed, allDay } = plan(count))
  }

  const left = pad + (listed ? 0 : labelW)
  const right = W - pad
  const colW = (right - left - colGap * (count - 1)) / count
  const colX = (i: number) => left + i * (colW + colGap)
  const radius = Math.max(3, u * 1.2)

  const last = days[count - 1]
  const short = W < 480
  const month = (d: Date) => (short ? MONTHS[d.getMonth()].substring(0, 3) : MONTHS[d.getMonth()])
  const range = count === 1
    ? `${days[0].getDate()} ${month(days[0])}`
    : days[0].getMonth() === last.getMonth()
      ? `${days[0].getDate()} – ${last.getDate()} ${month(last)}`
      : `${days[0].getDate()} ${MONTHS[days[0].getMonth()].substring(0, 3)} – ${last.getDate()} ${MONTHS[last.getMonth()].substring(0, 3)}`
  const name = count === 7 ? 'The week' : count === 1 ? 'Today' : `Next ${NUMBERS[count]} days`

  // The picture under the text: the page, the columns and their heads, the
  // hours.
  const parts = []
  parts.push(<rect width={W} height={H} fill={look.back} />)
  days.forEach((day, i) => {
    const isToday = i === 0
    parts.push(
      <rect x={colX(i)} y={headTop} width={colW} height={gridBottom - headTop} rx={radius} fill={isToday ? look.today : look.column}
        stroke={look.border || 'none'} strokeWidth={look.border ? Math.max(1, u * (isToday ? 0.5 : 0.25)) : 0} />,
    )
    const cx = colX(i) + colW / 2
    parts.push(
      <text x={cx} y={headTop + daySize * 1.25} fontFamily="FiraGO" fontSize={daySize} fill={look.soft} textAnchor="middle">
        {WEEKDAYS[day.getDay()].substring(0, 3).toUpperCase()}
      </text>,
    )
    const dateY = headTop + daySize * 1.2 + dateSize * 1.2 + 2
    if (isToday) parts.push(<circle cx={cx} cy={dateY - dateSize * 0.36} r={dateSize * 0.75} fill={look.accent} />)
    parts.push(
      <text x={cx} y={dateY} fontFamily="FiraGO" fontWeight={600} fontSize={dateSize} fill={isToday ? look.onAccent : look.ink} textAnchor="middle">
        {String(day.getDate())}
      </text>,
    )
  })

  const ui = []
  const fade = !look.border
  const chipClass = (e: any, past: boolean) =>
    look.border
      ? `bg-white border-[${past ? 1 : 2}px] border-[${look.border}]`
      : `bg-[${colorFor(e.title, look.fills)}] ${past ? 'opacity-50' : ''}`
  const stripe = (e: any, h: number) =>
    look.stripes ? <div className={`absolute left-0 top-0 w-[${r0(Math.max(4, u * 0.9))}px] h-[${r0(h)}px] bg-[${colorFor(e.title, look.stripes)}]`} /> : null
  const inset = look.stripes ? Math.max(4, u * 0.9) : 0
  const textColor = `text-[${look.text}]`

  if (!listed) {
    // Hour lines and labels.
    const labelEvery = hourH < labelSize * 1.4 ? 2 : 1
    for (let h = firstHour; h <= lastHour; h++) {
      const y = gridTop + (h - firstHour) * hourH
      parts.push(<rect x={left} y={y} width={right - left} height={look.border ? 1 : Math.max(1, u * 0.15)} fill={look.grid} />)
      if ((h - firstHour) % labelEvery === 0 && h < lastHour) {
        parts.push(
          <text x={left - u * 1.2} y={y + labelSize * 0.4} fontFamily="FiraGO" fontSize={labelSize} fill={look.soft} textAnchor="end">
            {twelve ? `${h % 12 || 12}${h < 12 || h === 24 ? 'a' : 'p'}` : String(h).padStart(2, '0')}
          </text>,
        )
      }
    }
    const yAt = (d: Date, day: Date) => {
      const minutes = (d.getTime() - day.getTime()) / 60000
      return gridTop + (Math.max(firstHour * 60, Math.min(lastHour * 60, minutes)) / 60 - firstHour) * hourH
    }
    // All-day bars.
    bars.filter((b) => b.row < barRows).forEach(({ e, from, to, row }) => {
      const x = colX(from) + u * 0.4
      const w = colX(to) + colW - u * 0.4 - x
      const y = barsTop + row * (barH + barGap)
      const solid = look.border ? (look.stripes ? colorFor(e.title, look.stripes) : '#000000') : colorFor(e.title, look.fills)
      const ink = look.border ? (solid === '#c7bb00' ? '#000000' : '#ffffff') : look.text
      const room = w - 2 * barPadX
      const one = shrunk(e.title, fs, room)
      const wrapped = twoLineBars && one < fs * 0.85 ? fitTitle(e.title, fs, room, barH - 2 * Math.max(2, u * 0.5), 1.15) : null
      ui.push(
        <div className={`absolute left-[${r0(x)}px] top-[${r0(y)}px] w-[${r0(w)}px] h-[${r0(barH)}px] rounded-[${r0(radius * 0.8)}px] bg-[${solid}] px-[${r0(barPadX)}px] flex items-center overflow-hidden`}>
          {wrapped ? (
            <span className={`text-[${r0(wrapped.size)}px] leading-[1.15] font-semibold text-[${ink}] line-clamp-${Math.min(2, wrapped.lines)}`}>{e.title}</span>
          ) : (
            <span className={`text-[${r0(one)}px] font-semibold text-[${ink}] truncate`}>{e.title}</span>
          )}
        </div>,
      )
    })
    // Timed events, with lanes where they overlap. Every title is set at the
    // events' one size, wrapped over as many lines as it needs (three at
    // most): a block whose hours are shorter grows to hold them, into the
    // free time under it, and to one line at least, and a block its lane's
    // last one would cover starts under it instead (a 10:00 standup drawn a
    // line tall, a 10:30 meeting under it), so no block is drawn over
    // another.
    const lineH = 1.15
    const border = look.border ? 2 : 0
    const gapY = Math.max(1, u * 0.3)
    days.forEach((day, i) => {
      const list = timed.filter((e) => dayKey(e.start) === dayKey(day)).sort((a, b) => a.start.getTime() - b.start.getTime())
      const laneEnds: number[] = []
      const placed = list.map((e) => {
        let lane = laneEnds.findIndex((end) => end <= e.start.getTime())
        if (lane < 0) {
          lane = laneEnds.length
          laneEnds.push(0)
        }
        laneEnds[lane] = e.end.getTime()
        return { e, lane }
      })
      const lanes = Math.max(1, laneEnds.length)
      const laneBottoms: number[] = []
      placed.forEach(({ e, lane }, k) => {
        const padX = Math.max(3, u * 0.9)
        const padY = Math.max(1, u * 0.3)
        const laneW = (colW - u * 0.8) / lanes
        const x = colX(i) + u * 0.4 + lane * laneW
        const w = laneW - u * 0.4
        const room = w - padX * 1.6 - inset - 2 * border
        const top = Math.max(yAt(e.start, day) + u * 0.2, laneBottoms[lane] === undefined ? -1 : laneBottoms[lane] + gapY)
        const slot = yAt(e.end, day) - u * 0.2 - top
        const next = placed.slice(k + 1).find((p) => p.lane === lane)
        const free = (next ? yAt(next.e.start, day) + u * 0.2 - gapY : gridBottom) - top
        const pads = 2 * padY + 2 * border
        // The size that sets the title whole in its hours (a line at least),
        // down to seven tenths of the events' size; else the events' size
        // over more lines, in the free time under it.
        const holds = (size: number, height: number) =>
          linesFor(e.title, Math.floor(room / (size * WIDTH))) <= Math.max(1, Math.floor((height - pads) / (size * lineH) + 0.05))
        const firm = Math.max(10, fs * 0.7)
        let s = fs
        while (!holds(s, Math.max(slot, s * lineH + pads)) && s > firm) s = Math.max(firm, s - 0.5)
        const whole = holds(s, Math.max(slot, s * lineH + pads))
        const want = Math.min(3, linesFor(e.title, Math.floor(room / (fs * WIDTH)))) * fs * lineH + pads
        const h = whole ? Math.max(slot, s * lineH + pads) : Math.max(slot, fs * lineH + pads, Math.min(want, free))
        laneBottoms[lane] = top + h
        const past = e.end <= now
        // The title as large as fits whole (down to 10 px), over as many
        // lines as the block holds; the time under it where a line is left.
        const inner = h - 2 * padY - 2 * border
        const fitted = fitTitle(e.title, fs, room, inner, lineH)
        const size = fitted.size
        const lines = fitted.lines
        const need = Math.min(lines, linesFor(e.title, Math.floor(room / (size * WIDTH))))
        const showTime = lines >= 2 && lines - need >= 1 && inner >= size * lineH * need + size * 0.85 * lineH
        const titleLines = Math.min(3, showTime ? need : lines)
        ui.push(
          <div className={`absolute left-[${r0(x)}px] top-[${r0(top)}px] w-[${r0(w)}px] h-[${r0(h)}px] rounded-[${r0(radius * 0.75)}px] overflow-hidden ${chipClass(e, past)}`}>
            {stripe(e, h)}
            <div className={`flex flex-col pl-[${r0(padX + inset)}px] pr-[${r0(padX * 0.6)}px] pt-[${r0(padY)}px] ${textColor}`}>
              <span className={`text-[${r0(size)}px] leading-[${lineH}] ${past && look.border ? '' : 'font-semibold'} line-clamp-${titleLines}`}>{e.title}</span>
              {showTime ? <span className={`text-[${r0(Math.max(10, size * 0.85))}px] leading-[${lineH}] truncate`}>{timeText(e.start, twelve)}</span> : null}
            </div>
          </div>,
        )
      })
    })
    // Now: on a whole pixel and a whole minute, so two renders in the same
    // minute draw the same picture.
    const nowY = Math.round(yAt(new Date(Math.floor(now.getTime() / 60000) * 60000), today))
    const nowH = Math.max(2, Math.round(u * 0.5))
    if (now.getHours() >= firstHour && now.getHours() < lastHour) {
      parts.push(<rect x={r0(colX(0) - u * 0.4)} y={nowY - Math.floor(nowH / 2)} width={r0(colW + u * 0.8)} height={nowH} fill={look.accent} />)
      parts.push(<circle cx={r0(colX(0))} cy={nowY} r={Math.max(3, r0(u))} fill={look.accent} />)
    }
  } else {
    // Each day's events in order, all-day ones first, as many whole cards as
    // the column holds and a count of the rest.
    const gap = Math.max(3, u * 0.8)
    const padX = Math.max(4, u * 1)
    const padY = Math.max(2, u * 0.6)
    const cardW = colW - 2 * gap
    const titleClass = `text-[${r0(fs)}px] leading-[1.2] font-semibold`
    const timeSize = r0(Math.max(10, fs * 0.9))
    const top0 = headTop + headH
    const bottom = H - edge - gap
    const moreH = r0(timeSize * 1.3)
    const measure = (texts: string[]) =>
      typeof frameos.measureText === 'function'
        ? frameos.measureText(texts, { className: titleClass, width: Math.max(10, r0(cardW - 2 * padX - inset - 2 * (look.border ? 2 : 0))) })
        : texts.map(() => fs * 1.2)
    days.forEach((day, i) => {
      const key = dayKey(day)
      const list = [
        ...allDay.filter((e) => e.startDay <= key && e.endDay >= key),
        ...timed.filter((e) => dayKey(e.start) === key).sort((a, b) => a.start.getTime() - b.start.getTime()),
      ]
      const border = look.border ? 2 : 0
      const heights = measure(list.map((e) => e.title)).map((h) => Math.ceil(Math.min(h, fs * 1.2 * 2) + 2 * padY + timeSize * 1.2 + 2 * border + 1))
      let y = top0
      let shown = 0
      for (let k = 0; k < list.length; k++) {
        const room = bottom - y - (k < list.length - 1 ? moreH + gap : 0)
        if (heights[k] > room) break
        const e = list[k]
        const h = heights[k]
        const past = !e.allDay && e.end <= now
        ui.push(
          <div className={`absolute left-[${r0(colX(i) + gap)}px] top-[${r0(y)}px] w-[${r0(cardW)}px] h-[${r0(h)}px] rounded-[${r0(radius * 0.75)}px] overflow-hidden ${chipClass(e, past)}`}>
            {stripe(e, h)}
            <div className={`flex flex-col pl-[${r0(padX + inset)}px] pr-[${r0(padX)}px] pt-[${r0(padY)}px] ${textColor}`}>
              <span className={`text-[${timeSize}px] leading-[1.2] truncate`}>{e.allDay ? 'All day' : timeText(e.start, twelve)}</span>
              <span className={`${titleClass} line-clamp-2`}>{e.title}</span>
            </div>
          </div>,
        )
        y += h + gap
        shown++
      }
      if (shown < list.length) {
        ui.push(
          <div className={`absolute left-[${r0(colX(i) + gap)}px] top-[${r0(y)}px] w-[${r0(cardW)}px] h-[${moreH}px] flex items-center`}>
            <span className={`text-[${timeSize}px] text-[${look.ink}] font-semibold truncate`}>{`+${list.length - shown} more`}</span>
          </div>,
        )
      }
      if (!list.length) {
        ui.push(
          <div className={`absolute left-[${r0(colX(i) + gap)}px] top-[${r0(top0)}px] w-[${r0(cardW)}px] flex`}>
            <span className={`text-[${timeSize}px] text-[${look.soft}] truncate`}>Free</span>
          </div>,
        )
      }
    })
  }

  return (
    <div className={`relative w-[${W}px] h-[${H}px] bg-[${look.back}]`}>
      <svg className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`} viewBox={`0 0 ${W} ${H}`}>
        {parts}
      </svg>
      <div className={`absolute left-[${r0(edge)}px] top-[${r0(edge)}px] w-[${r0(W - 2 * edge)}px] flex ${noteBelow ? 'flex-col' : 'items-baseline gap-[12px]'}`}>
        <span className={`${noteBelow ? '' : 'flex-1 min-w-0'} text-[${r0(titleSize)}px] leading-[1.2] font-semibold text-[${look.ink}] truncate`}>{`${name} · ${range}`}</span>
        {sample ? (
          <span className={`shrink-0 text-[${r0(noteSize)}px] leading-[1.4] text-[${look.soft}] truncate`}>Sample events: add your iCal link</span>
        ) : null}
      </div>
      {ui}
    </div>
  )
}

// A round panel shows only the circle inside its square, where seven columns
// would be too narrow to read: the week goes round the rim instead, a sector a
// day with today at the top and a dot for each thing on it, and today's
// events are listed in the middle (docs/scene-guide.md).
function roundWeek(W: number, H: number, look: Look, now: Date, today: Date, events: any[], twelve: boolean, sample: boolean) {
  const cx = W / 2
  const cy = H / 2
  const r = Math.min(W, H) / 2
  const u = r / 50
  const at = (radius: number, turns: number) => [cx + Math.sin(turns * Math.PI * 2) * radius, cy - Math.cos(turns * Math.PI * 2) * radius]
  const f1 = (n: number) => n.toFixed(1)
  const inner = r * 0.62
  const parts = []
  for (let i = 0; i < 7; i++) {
    const day = addDays(today, i)
    const key = dayKey(day)
    const from = (i - 0.5) / 7 + 0.004
    const to = (i + 0.5) / 7 - 0.004
    const [x1, y1] = at(r, from)
    const [x2, y2] = at(r, to)
    const [x3, y3] = at(inner, to)
    const [x4, y4] = at(inner, from)
    parts.push(
      <path
        d={`M${f1(x1)} ${f1(y1)} A${r} ${r} 0 0 1 ${f1(x2)} ${f1(y2)} L${f1(x3)} ${f1(y3)} A${f1(inner)} ${f1(inner)} 0 0 0 ${f1(x4)} ${f1(y4)} Z`}
        fill={i === 0 ? look.today : look.column}
        stroke={look.border || 'none'}
        strokeWidth={look.border ? u * 0.3 : 0}
      />,
    )
    // The day's name, its date and a dot for each of its events, up to
    // five, stacked upright in the middle of its sector.
    const [px, py] = at(r * 0.78, i / 7)
    parts.push(
      <text x={f1(px)} y={f1(py - u * 4.6)} fontFamily="FiraGO" fontSize={Math.max(14, u * 3)} fill={look.soft} textAnchor="middle">
        {WEEKDAYS[day.getDay()].substring(0, 3).toUpperCase()}
      </text>,
    )
    if (i === 0) parts.push(<circle cx={f1(px)} cy={f1(py)} r={u * 4.2} fill={look.accent} />)
    parts.push(
      <text x={f1(px)} y={f1(py + u * 1.7)} fontFamily="FiraGO" fontWeight={600} fontSize={u * 4.8} fill={i === 0 ? look.onAccent : look.ink} textAnchor="middle">
        {String(day.getDate())}
      </text>,
    )
    const list = events.filter((e) => (e.allDay ? e.startDay <= key && e.endDay >= key : dayKey(e.start) === key))
    const shown = list.slice(0, 5)
    shown.forEach((e, k) => {
      const ex = px + (k - (shown.length - 1) / 2) * u * 3
      parts.push(<circle cx={f1(ex)} cy={f1(py + u * 6.4)} r={u * 1.1} fill={colorFor(e.title, look.fills)} stroke={look.ink} strokeOpacity={0.45} strokeWidth={u * 0.25} />)
    })
  }

  // Today in the middle: what is left of it.
  const left = events
    .filter((e) => (e.allDay ? e.startDay <= dayKey(today) && e.endDay >= dayKey(today) : dayKey(e.start) === dayKey(today) && e.end > now))
    .slice(0, 4)
  const size = Math.max(14, Math.round(u * 3.4))
  const rowH = size * 1.45
  const top = cy - ((left.length || 1) * rowH) / 2 + u * 3
  const width = inner * 1.6
  const timeW = size * (twelve ? 3.6 : 3)
  const last = addDays(today, 6)
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect width={W} height={H} fill={look.back} />
      {parts}
      <text x={cx} y={top - rowH * 0.75} fontFamily="FiraGO" fontWeight={600} fontSize={size} fill={look.accent} textAnchor="middle">
        {`${today.getDate()} – ${last.getDate()} ${MONTHS[last.getMonth()].substring(0, 3)}${sample ? ' · sample' : ''}`}
      </text>
      {left.length ? (
        left.map((e, k) => {
          const y = top + rowH * (k + 0.7)
          const x = cx - width / 2
          return (
            <g>
              <rect x={x} y={y - size * 0.85} width={u * 0.9} height={size * 1.05} rx={u * 0.4} fill={look.border ? look.ink : colorFor(e.title, look.fills)} />
              <text x={x + u * 2} y={y} fontFamily="FiraGO" fontSize={size * 0.9} fill={look.soft}>
                {e.allDay ? 'All day' : timeText(e.start, twelve)}
              </text>
              <text x={x + u * 2 + timeW} y={y} fontFamily="FiraGO" fontWeight={600} fontSize={size} fill={look.ink}>
                {fit(e.title, size, width - u * 2 - timeW)}
              </text>
            </g>
          )
        })
      ) : (
        <text x={cx} y={top + rowH * 0.7} fontFamily="FiraGO" fontSize={size} fill={look.soft} textAnchor="middle">
          Nothing more today
        </text>
      )}
    </svg>
  )
}
