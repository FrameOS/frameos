// @name iCal agenda
// A calendar's coming events as a list: a day's title over its events, each
// with its time in red. The calendar is the scene's iCal URL, asked for once
// in fifteen minutes; the two font sizes and the font are the scene's fields.
import { get as parseCalendar } from './icalJson'

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December']

const str = (value: any) => (typeof value === 'string' ? value : '')

// "Tuesday, December 24" for "2024-12-24": the date as written, in no zone.
function dayTitle(day: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(day)
  if (!match) throw new Error(`Invalid date: ${day}`)
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const weekday = new Date(Date.UTC(year, month - 1, date)).getUTCDay()
  return `${WEEKDAYS[weekday]}, ${MONTHS[month - 1]} ${date}`
}

// Today as YYYY-MM-DD in `zone`. JavaScript's clock is in the frame's zone and
// knows no other, so a calendar in a third zone gets the frame's day: the two
// differ only between their midnights.
function today(zone: string) {
  const now = new Date(Date.now())
  const utc = zone === 'UTC' || zone === 'Etc/UTC' || zone === 'GMT'
  const parts = utc
    ? [now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate()]
    : [now.getFullYear(), now.getMonth() + 1, now.getDate()]
  return parts.map((part, i) => String(part).padStart(i === 0 ? 4 : 2, '0')).join('-')
}

// The calendar's next forty events, each with its time zone.
function eventsOf(app: FrameOSApp, url: string) {
  const kept = frameos.recall('events')
  if (kept && kept.asked === url && Date.now() - kept.at < 15 * 60 * 1000) return kept.events
  const events = parseCalendar({
    config: { ical: frameos.fetchText(url), exportCount: 40, addLocation: false, addUrl: false, addTimezone: true },
    frame: app.frame,
    log: (line: any) => app.log(line),
    logError: (line: any) => app.logError(line),
  })
  frameos.remember('events', { asked: url, at: Date.now(), events })
  return events
}

type Row = { title: string } | { note: string } | { time: string; summary: string }

// The agenda's rows: today's title first, then each day that has events. An
// event that is on today shows under today.
function agenda(events: any[], zone: string): Row[] {
  let day = today(zone)
  const rows: Row[] = [{ title: dayTitle(day) }]
  if (events.length === 0) return [...rows, { note: 'No events found' }]
  const sorted = [...events].sort((a, b) => {
    const x = str(a?.startTime)
    const y = str(b?.startTime)
    return x < y ? -1 : x > y ? 1 : 0
  })
  let any = false
  for (const event of sorted) {
    const start = str(event?.startTime)
    const end = str(event?.endTime)
    const startDate = start.split('T')[0]
    const endDate = end.split('T')[0]
    const shown = startDate <= day && day <= endDate ? day : startDate
    if (shown !== day) {
      if (!any) rows.push({ note: 'No events today' })
      rows.push({ title: dayTitle(shown) })
      day = shown
    }
    any = true
    const summary = str(event?.summary)
    if (start.includes('T')) {
      rows.push({ time: `${start.split('T')[1].slice(0, 5)} - ${end.includes('T') ? end.split('T')[1].slice(0, 5) : ''}`, summary })
    } else if (start === day && end === day) {
      rows.push({ time: 'All day', summary })
    } else {
      rows.push({ time: `Until ${dayTitle(end)}`, summary })
    }
  }
  return rows
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const font = str(app.state.font) ? `font-[${str(app.state.font)}]` : ''
  const url = str(app.state.iCalURL).trim()
  // No URL yet: the agenda asks for one instead of saying "No events found".
  if (!url) {
    const size = Math.round(Math.max(14, Math.min(80, Math.min(W, H * 1.2) / 13)))
    return (
      <div className={`w-full h-full flex items-center justify-center bg-white text-black p-[10px] ${font}`}>
        <span className={`text-[${size}px] text-center`}>Add the calendar's iCal URL in the scene's settings</span>
      </div>
    )
  }
  const events = eventsOf(app, url)
  const list = Array.isArray(events) ? events : []
  // The first event that names its zone, else the frame's.
  const zone = str(list.find((event) => str(event?.timezone))?.timezone) || app.frame.timeZone || 'UTC'
  const base = Number(app.state.fontSize) || 20
  const big = Number(app.state.titleFontSize) || 28
  const line = Math.round(base * 1.15)
  return (
    <div className={`w-full h-full flex flex-col bg-white text-black p-[10px] text-[${base}px] leading-[${line}px] overflow-hidden ${font}`}>
      {agenda(list, zone).map((row, i) => ('title' in row ? (
        <div className={`${i ? `mt-[${line}px]` : ''} mb-[${line}px] text-[${big}px] leading-[${Math.round(big * 1.15)}px]`}>{row.title}</div>
      ) : 'note' in row ? (
        <div>{row.note}</div>
      ) : (
        <div><span className="text-[#ff0000]">{row.time}</span>{`\u00a0\u00a0${row.summary}`}</div>
      )))}
    </div>
  )
}
