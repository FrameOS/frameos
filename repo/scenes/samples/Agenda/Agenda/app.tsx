// What is coming up, day by day: a heading for each day with events, and
// under it each event's time, title and place. As many days as fit, in one
// column on a tall screen and two on a wide one. Five looks.
import { readEvents, eventsOn, addDays, startOfDay, dayName, dateText, timeText, colorFor, WEEKDAYS, MONTHS } from './events'

type Look = {
  back: string
  ink: string
  soft: string
  line: string
  accent: string
  palette: string[]
  display: string // the face for the big date, headings and titles
  body: string // the face for times and places
  displayWeight: string
  card: string // '' for none
  blocks: boolean // events as full colored blocks
  invertHeadings: boolean
  upper: boolean
}

const LOOKS: Record<string, Look> = {
  paper: {
    back: '#fbfaf7', ink: '#22201c', soft: '#8a847b', line: '#e4dfd6', accent: '#b5492f',
    palette: ['#b5492f', '#2f7d74', '#c38a1c', '#4f58a5', '#9b3f75', '#4c7a36'],
    display: 'font-[Cormorant_Garamond] font-bold', body: 'font-[PT_Sans]', displayWeight: '', card: '', blocks: false, invertHeadings: false, upper: false,
  },
  modern: {
    back: '#f4f5f7', ink: '#111827', soft: '#6b7280', line: '#e5e7eb', accent: '#2563eb',
    palette: ['#2563eb', '#16a34a', '#d97706', '#db2777', '#7c3aed', '#0891b2'],
    display: 'font-[FiraGO] font-semibold', body: 'font-[FiraGO]', displayWeight: '', card: '#ffffff', blocks: false, invertHeadings: false, upper: true,
  },
  night: {
    back: '#0f1117', ink: '#eef0f6', soft: '#8b91a5', line: '#20242f', accent: '#7aa2ff',
    palette: ['#7aa2ff', '#5eead4', '#fbbf24', '#f472b6', '#a78bfa', '#4ade80'],
    display: 'font-[FiraGO] font-semibold', body: 'font-[FiraGO]', displayWeight: '', card: '#171a23', blocks: false, invertHeadings: false, upper: true,
  },
  bold: {
    back: '#fff8ec', ink: '#1a1a1a', soft: '#5f5a52', line: '#f0e4cf', accent: '#ff5a36',
    palette: ['#ffd23f', '#3bceac', '#ff8fab', '#7aa5ff', '#ff9f43', '#b4e061'],
    display: 'font-[FiraGO] font-semibold', body: 'font-[FiraGO]', displayWeight: '', card: '', blocks: true, invertHeadings: false, upper: false,
  },
  ink: {
    back: '#ffffff', ink: '#000000', soft: '#444444', line: '#000000', accent: '#000000',
    palette: ['#000000'],
    display: 'font-[FiraGO] font-semibold', body: 'font-[FiraGO]', displayWeight: '', card: '', blocks: false, invertHeadings: true, upper: true,
  },
}

// E-paper with the paper look: black for everything that is read (a grey
// breaks up into dots), and on a colour panel (Spectra's inks) the accent
// and the events' bars in solid inks, as the panel shows them.
const INKS: Look = {
  ...LOOKS.paper, back: '#ffffff', ink: '#000000', soft: '#000000', line: '#000000', accent: '#6b1119',
  palette: ['#18539a', '#6b1119', '#2a5531', '#c7bb00'],
}
const PAPER: Look = { ...LOOKS.ink, soft: '#000000' }

function lookFor(app: FrameOSApp): Look {
  const chosen = LOOKS[app.config.theme] ? app.config.theme : 'paper'
  const paper = app.frame.paper === true
  if (chosen === 'paper' && (paper || app.frame.color === false)) return paper && app.frame.color !== false ? INKS : PAPER
  if (chosen === 'ink' && paper) return PAPER
  return LOOKS[chosen]
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const look = lookFor(app)
  const twelve = app.config.clock === '12h'
  const sample = app.state.sampleEvents === true || app.state.sampleEvents === 'true'
  const now = new Date()
  const today = startOfDay(now)
  const events = readEvents(app.config.events).filter((e) => e.end > now)

  const wide = W > H * 1.2
  const columns = wide ? 2 : 1
  const u = Math.min(W, H) / 100
  const pad = Math.round(u * 5)
  // Sizes from the panel, never under what reads on a small one.
  const big = Math.round(Math.max(24, Math.min(H * 0.1, W * (wide ? 0.07 : 0.12))))
  const head = Math.round(Math.max(11, u * 4.2))
  const title = Math.round(Math.max(13, u * 4.6))
  const small = Math.round(Math.max(10, u * 3.3))
  const until = Math.round(Math.max(10, small * 0.85))
  const headerH = big * 1.9 + pad
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the month's row pads its ends,
  // and the days stop short of the bottom corners.
  const r = context.cornerRadius || 0
  const ends = Math.max(0, Math.ceil(r * 0.6) - pad)
  const bottom = Math.ceil(r * 0.35)
  // A round panel shows only the circle inside its square: the date goes in
  // the arc at the top and the days in a column as wide as the square inside
  // the circle, below it (docs/scene-guide.md).
  const round = context.round === true
  const side = round ? Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2) : 0
  const listTop = Math.round(H * 0.3)
  const listH = Math.round(H * 0.86) - listTop
  const columnW = round ? side : (W - pad * 2 - (columns - 1) * pad) / columns

  // Days with events, from today, as many as the columns hold. The heights
  // are the layout's own (a text line is 1.5 of its size, a tight one 1.25),
  // so a day is cut only where it would not fit.
  const ruleH = Math.max(1, Math.round(u * (look.invertHeadings ? 0.6 : 0.25)))
  // The last day's margin under it need not fit.
  const budget = (round ? listH : H - pad - Math.round(big * 1.9) - ruleH - Math.round(u * 1.4) - Math.round(u * 1.6) - bottom) + Math.round(u * 1.6)
  // A title too long for its line takes two (a narrow column's "Quarterly
  // planning"), not an ellipsis.
  const titleW = columnW - Math.round(small * (twelve ? 4.4 : 3.6)) - Math.max(3, Math.round(u * 0.9)) - Math.round(u * 2.2) -
    (look.card ? 2 * Math.round(u * 2.4) : 0)
  const titleLines = (e: any) => (!look.blocks && e.title.length * title * 0.55 > titleW ? 2 : 1)
  const rowH = (e: any) =>
    look.blocks
      ? title * 1.5 + small * 1.5 + 2 * Math.round(u * 1.4) + Math.round(u * 1.6)
      : Math.max(small * 1.5 + (e.allDay ? 0 : until * 1.5), title * 1.25 * titleLines(e) + (e.location ? small * 1.5 : 0)) +
        (look.card ? 2 * Math.round(u * 1.2) + Math.round(u * 1.4) : 2 * Math.round(u * 1))
  const dayHeadH = head * 1.5 + 2 * Math.round(u * 0.6) + Math.round(u * 0.8) + Math.round(u * 1.6)
  // A day that goes on in the next column goes on there without its heading
  // again, as a column of text goes on.
  const filled: { day: Date; events: any[]; more?: boolean }[][] = [[]]
  let used = 0
  for (let offset = 0; offset < 60; offset++) {
    const day = addDays(today, offset)
    let list = eventsOn(events, day)
    if (!list.length && offset > 0) continue
    let need = dayHeadH + (list.length ? list.reduce((sum, e) => sum + rowH(e), 0) : small * 1.5 + 2 * Math.round(u))
    if (used + need > budget) {
      // What still fits of this day, else the next column.
      const room = budget - used - dayHeadH
      const fit: any[] = []
      let take = 0
      for (const e of list) {
        if (take + rowH(e) > room) break
        fit.push(e)
        take += rowH(e)
      }
      if (fit.length) filled[filled.length - 1].push({ day, events: fit })
      if (filled.length === columns) break
      filled.push([])
      used = 0
      const more = fit.length > 0
      list = list.slice(fit.length)
      if (!list.length) continue
      need = (more ? 0 : dayHeadH) + list.reduce((sum, e) => sum + rowH(e), 0)
      if (more) {
        // What of it the new column holds (a day longer than a column ends there).
        const rest: any[] = []
        let take = 0
        for (const e of list) {
          if (take + rowH(e) > budget) break
          rest.push(e)
          take += rowH(e)
        }
        filled[filled.length - 1].push({ day, events: rest, more: true })
        used += take
        continue
      }
    }
    filled[filled.length - 1].push({ day, events: list })
    used += need
  }

  // "Tomorrow · Saturday 28 November", or "Tomorrow · Sat 28 Nov" where the
  // column is too narrow for it.
  const heading = (day: Date) => {
    const name = dayName(day, today)
    const long = name === WEEKDAYS[day.getDay()] ? `${name} · ${dateText(day)}` : `${name} · ${WEEKDAYS[day.getDay()]} ${dateText(day)}`
    const short = name === WEEKDAYS[day.getDay()]
      ? `${name} · ${day.getDate()} ${MONTHS[day.getMonth()].substring(0, 3)}`
      : `${name} · ${WEEKDAYS[day.getDay()].substring(0, 3)} ${day.getDate()} ${MONTHS[day.getMonth()].substring(0, 3)}`
    const room = columnW - (look.invertHeadings ? 2 * Math.round(u * 1.6) : 0)
    const label = long.length * head * (look.upper ? 0.62 : 0.55) <= room ? long : short
    return look.upper ? label.toUpperCase() : label
  }
  // The sample note in full where it fits beside the month, else shorter.
  const sampleNote = W < 420 ? 'Sample events' : 'Sample events: add your iCal link'

  const eventRow = (e: any) => {
    const color = colorFor(e.title, look.palette)
    const time = e.allDay ? 'All day' : timeText(e.start, twelve)
    const endTime = e.allDay ? '' : timeText(e.end, twelve)
    if (look.blocks) {
      return (
        <div className={`flex flex-col rounded-2xl bg-[${color}] px-[${Math.round(u * 3)}px] py-[${Math.round(u * 1.4)}px] mb-[${Math.round(u * 1.6)}px]`}>
          <div className={`${look.display} text-[${title}px] text-[${look.ink}] truncate`}>{e.title}</div>
          <div className={`${look.body} text-[${small}px] text-[${look.ink}] truncate`}>
            {e.allDay ? 'All day' : `${time} – ${endTime}`}{e.location ? ` · ${e.location}` : ''}
          </div>
        </div>
      )
    }
    return (
      <div className={`flex ${look.card ? `bg-[${look.card}] rounded-xl px-[${Math.round(u * 2.4)}px] py-[${Math.round(u * 1.2)}px] mb-[${Math.round(u * 1.4)}px]` : `py-[${Math.round(u * 1)}px]`}`}>
        <div className={`flex flex-col w-[${Math.round(small * (twelve ? 4.4 : 3.6))}px]`}>
          <div className={`${look.body} text-[${small}px] text-[${look.ink}]`}>{time}</div>
          {endTime ? <div className={`${look.body} text-[${until}px] text-[${look.soft}]`}>{endTime}</div> : null}
        </div>
        <div className={`w-[${Math.max(3, Math.round(u * 0.9))}px] rounded-full bg-[${color}] mr-[${Math.round(u * 2.2)}px]`} />
        <div className="flex flex-col flex-1 min-w-0">
          <div className={`${look.display} text-[${title}px] leading-tight text-[${look.ink}] ${titleLines(e) > 1 ? 'line-clamp-2' : 'truncate'}`}>{e.title}</div>
          {e.location ? <div className={`${look.body} text-[${small}px] text-[${look.soft}] truncate`}>{e.location}</div> : null}
        </div>
      </div>
    )
  }

  const dayBlock = ({ day, events: list }: { day: Date; events: any[] }) => (
    <div className={`flex flex-col mb-[${Math.round(u * 1.6)}px]`}>
      <div className={`${look.invertHeadings ? `bg-[${look.ink}] text-[${look.back}] px-[${Math.round(u * 1.6)}px]` : `text-[${dayName(day, today) === 'Today' ? look.accent : look.soft}]`} ${look.body} text-[${head}px] py-[${Math.round(u * 0.6)}px] mb-[${Math.round(u * 0.8)}px] truncate`}>
        {heading(day)}
      </div>
      {list.length ? list.map(eventRow) : (
        <div className={`${look.body} text-[${small}px] text-[${look.soft}] py-[${Math.round(u)}px]`}>Nothing planned</div>
      )}
    </div>
  )

  if (round) {
    return (
      <div className={`relative w-[${W}px] h-[${H}px] bg-[${look.back}]`}>
        <div className={`absolute left-0 top-[${Math.round(H * 0.08)}px] w-[${W}px] flex flex-col items-center`}>
          <div className={`${look.body} text-[${small}px] text-[${look.accent}] ${look.upper ? 'uppercase' : ''}`}>{`${MONTHS[now.getMonth()]} ${now.getFullYear()}`}</div>
          <div className={`${look.display} text-[${big}px] leading-none text-[${look.ink}] whitespace-nowrap mt-[${Math.round(u * 0.8)}px]`}>{`${WEEKDAYS[now.getDay()]} ${now.getDate()}`}</div>
          <div className={`h-[${Math.max(1, Math.round(u * (look.invertHeadings ? 0.6 : 0.25)))}px] w-[${side}px] bg-[${look.line}] mt-[${Math.round(u * 1.4)}px]`} />
        </div>
        <div className={`absolute left-[${(W - side) >> 1}px] top-[${listTop}px] w-[${side}px] h-[${listH}px] flex flex-col overflow-hidden`}>
          {(filled[0] || []).map(dayBlock)}
        </div>
        {sample ? (
          <div className={`absolute left-0 top-[${Math.round(H * 0.875)}px] w-[${W}px] flex justify-center`}>
            <div className={`${look.body} text-[${Math.max(12, small)}px] text-[${look.soft}] border border-[${look.soft}] rounded-full px-[${Math.round(u * 1.6)}px]`}>
              {sampleNote}
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className={`flex flex-col w-full h-full bg-[${look.back}] px-[${pad}px] pt-[${pad}px] pb-[${bottom}px]`}>
      <div className={`flex flex-col h-[${Math.round(big * 1.9)}px] justify-end`}>
        <div className={`flex items-center justify-between px-[${ends}px]`}>
          <div className={`${look.body} text-[${small}px] text-[${look.accent}] ${look.upper ? 'uppercase' : ''}`}>{`${MONTHS[now.getMonth()]} ${now.getFullYear()}`}</div>
          {sample ? (
            <div className={`${look.body} text-[${Math.max(10, Math.round(small * 0.8))}px] text-[${look.soft}] border border-[${look.soft}] rounded-full px-[${Math.round(u * 1.6)}px]`}>
              {sampleNote}
            </div>
          ) : null}
        </div>
        <div className={`${look.display} text-[${big}px] leading-none text-[${look.ink}] whitespace-nowrap mt-[${Math.round(u * 0.8)}px]`}>{`${WEEKDAYS[now.getDay()]} ${now.getDate()}`}</div>
      </div>
      <div className={`h-[${ruleH}px] bg-[${look.line}] mt-[${Math.round(u * 1.4)}px] mb-[${Math.round(u * 1.6)}px]`} />
      <div className={`flex flex-1 min-h-0 overflow-hidden gap-[${pad}px]`}>
        {filled.map((column) => (
          <div className={`flex flex-col w-[${Math.floor(columnW)}px] min-w-0`}>
            {column.map(({ day, events: list, more }) => (
              <div className={`flex flex-col mb-[${Math.round(u * 1.6)}px]`}>
                {more ? null : (
                  <div className={`${look.invertHeadings ? `bg-[${look.ink}] text-[${look.back}] px-[${Math.round(u * 1.6)}px]` : `text-[${dayName(day, today) === 'Today' ? look.accent : look.soft}]`} ${look.body} text-[${head}px] py-[${Math.round(u * 0.6)}px] mb-[${Math.round(u * 0.8)}px] truncate`}>
                    {heading(day)}
                  </div>
                )}
                {list.length ? list.map(eventRow) : (
                  <div className={`${look.body} text-[${small}px] text-[${look.soft}] py-[${Math.round(u)}px]`}>Nothing planned</div>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
