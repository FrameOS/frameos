// A day agenda from a calendar feed: the day on the left, its events on the
// right. The events are the iCal reader's list in the frame's time zone, each
// { summary, startTime, endTime, location }: a time "YYYY-MM-DDTHH:MM:SS", an
// all-day event's date alone ("YYYY-MM-DD", its end the last day it covers).
import { get as eventsOf } from './icalJson'

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December']
const BARS = ['border-sky-400', 'border-violet-400', 'border-amber-400', 'border-rose-400',
  'border-emerald-400', 'border-teal-400', 'border-orange-400', 'border-indigo-400']

const pad = (n) => String(n).padStart(2, '0')
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const stampOf = (d) => `${dayOf(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
const dateOf = (s) => new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10),
  +s.slice(11, 13) || 0, +s.slice(14, 16) || 0)
const allDay = (e) => e.startTime.length <= 10

// The scene's calendar (its `iCalURL` field) as the events from today on,
// read once in a quarter of an hour; none while no URL is set.
function calendarEvents(app) {
  const url = String(app.state.iCalURL || '').trim()
  if (!url) return []
  const today = dayOf(new Date(Date.now()))
  const asked = url + '|' + today
  const kept = frameos.recall('events')
  if (kept && kept.asked === asked && Date.now() - kept.at < 15 * 60 * 1000) {
    return kept.events
  }
  const ical = frameos.fetchText(url)
  const events = eventsOf({
    config: { ical, exportFrom: today, exportCount: 40, addLocation: true, addUrl: false },
    frame: app.frame,
    log: (line) => app.log(line),
    logError: (line) => app.logError(line),
  })
  // A feed that did not answer is asked again at the next render.
  if (ical) {
    frameos.remember('events', { asked, at: Date.now(), events })
  }
  return events
}
const covers = (e, day) => e.startTime.slice(0, 10) <= day && e.endTime.slice(0, 10) >= day
// The bar's color follows the title, so an event keeps it from day to day.
const bar = (title) => {
  let h = 0
  for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) | 0
  return BARS[Math.abs(h) % BARS.length]
}
const inMinutes = (m) => m < 60 ? `${m} min`
  : m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`

// The size the UI is laid out at: the image it draws into, else the frame
// as the scene sees it (app.frame is the panel's, before the turn).
const uiSize = (app, context) => {
  const turned = [90, 270].includes(app.frame.rotate)
  return [context?.imageWidth ?? (turned ? app.frame.height : app.frame.width),
    context?.imageHeight ?? (turned ? app.frame.width : app.frame.height)]
}

export function get(app, context) {
  const [width, height] = uiSize(app, context)
  // A round panel shows only the circle inside its square: the day goes in
  // the arc at the top, its events in a column as wide as the square inside
  // the circle, and what is on now or next in the arc at the bottom.
  const round = context != null && context.round === true
  const inset = round ? Math.floor((Math.min(width, height) / 2 - 12) * Math.SQRT2) : 0
  // Narrow and taller than wide (a watch): the day in a band at the top.
  // Narrow and wider than tall (a 2.8" screen): a slimmer column on the left.
  const top = !round && width < 400 && height >= width
  const slim = !round && !top && width < 400
  const small = top || slim
  // E-paper (Spectra's colors too) wants contrast: its greys are dark ones,
  // and its page and date block are white and black, which its inks show
  // solid (a near-black or near-white dithers to a speckle). A panel with no
  // color (1-bit, 16 greys) is black on white throughout: the bars, the
  // label and the "Now" pill too, and a past event is not faded.
  const paper = app.frame.paper === true
  const mono = app.frame.color === false
  const soft = mono ? 'text-black' : paper ? 'text-stone-900' : 'text-stone-500'
  const faint = mono ? 'text-black' : paper ? 'text-stone-900' : 'text-stone-400'
  const page = paper || mono ? 'bg-white text-black' : 'bg-stone-50 text-stone-900'
  const block = paper || mono ? 'bg-black text-white' : 'bg-stone-900 text-stone-50'
  const accent = mono ? 'text-white' : 'text-amber-300'
  const barOf = (title) => (mono ? 'border-black' : bar(title))
  const card = mono ? 'bg-white border-y border-r border-black' : 'bg-white'
  const faded = (e) => (past(e) && !mono ? ' opacity-50' : '')
  const nowPill = mono ? 'border border-black text-black' : 'bg-emerald-100 text-emerald-700'
  const listTop = Math.round(height * 0.35)
  const listHeight = Math.round(height * 0.83) - listTop
  const now = new Date()
  const nowStamp = stampOf(now)
  const today = dayOf(now)
  const tomorrow = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))
  const events = calendarEvents(app).filter((e) =>
    e && typeof e.startTime === 'string' && typeof e.endTime === 'string')
  const past = (e) => !allDay(e) && e.endTime <= nowStamp
  const ongoing = (e) => !allDay(e) && e.startTime <= nowStamp && e.endTime > nowStamp

  // Today while something on it is still to come, else the next day that has
  // anything on it.
  let day = today
  if (!events.some((e) => covers(e, today) && !past(e))) {
    const ahead = events.filter((e) => !past(e) && e.endTime.slice(0, 10) >= today)
      .map((e) => (e.startTime.slice(0, 10) > today ? e.startTime.slice(0, 10) : tomorrow))
      .sort()
    if (ahead.length) day = ahead[0]
  }
  const list = events.filter((e) => covers(e, day)).sort((a, b) =>
    allDay(a) !== allDay(b) ? (allDay(a) ? -1 : 1) : a.startTime < b.startTime ? -1 : 1)

  // As many rows as fit: the ones that are over go first, then a "more" row.
  const fit = round ? Math.max(1, Math.floor((listHeight + 8) / 64))
    : small ? Math.max(1, Math.floor((height - (top ? 104 : 24)) / 64))
    : Math.max(1, Math.floor((height - 36) / 76))
  let rows = list.length > fit ? list.filter((e) => !past(e)) : list
  const more = rows.length > fit ? rows.length - fit + 1 : 0
  if (more) rows = rows.slice(0, fit - 1)

  const date = dateOf(day)
  const label = day === today ? DAYS[date.getDay()] : day === tomorrow ? 'Tomorrow' : DAYS[date.getDay()]
  const current = list.find(ongoing)
  const next = list.find((e) => !allDay(e) && e.startTime > nowStamp)
  const status = current ? `Now: ${current.summary}`
    : next && day === today ? `Next: ${next.summary} in ${inMinutes(Math.max(1,
      Math.round((dateOf(next.startTime) - now) / 60000)))}`
    : next ? `First: ${next.summary} at ${next.startTime.slice(11, 16)}`
    : list.length || !app.state.iCalURL ? '' : 'Nothing coming up'

  if (round) {
    return (
      <div className={`relative w-[${width}px] h-[${height}px] ${page}`}>
        <div className={`absolute left-0 top-0 w-[${width}px] h-[${Math.round(height * 0.3)}px] ${block} flex flex-col items-center justify-end pb-[${Math.round(height * 0.025)}px]`}>
          <span className={`text-base uppercase ${accent}`}>{label}</span>
          <div className="flex items-end gap-2">
            <span className="text-5xl font-bold leading-none">{date.getDate()}</span>
            <span className="text-2xl">{MONTHS[date.getMonth()]}</span>
          </div>
        </div>
        <div className={`absolute left-[${(width - inset) >> 1}px] top-[${listTop}px] w-[${inset}px] h-[${listHeight}px] flex flex-col gap-2 overflow-hidden`}>
          {rows.length ? null : (
            <div className={`flex-1 flex items-center justify-center text-center text-lg ${soft} px-4`}>
              {app.state.iCalURL ? 'No events in the calendar' : "Add the calendar's iCal URL in the scene's settings"}
            </div>
          )}
          {rows.map((e) => (
            <div className={`flex gap-3 items-center border-l-4 ${barOf(e.summary || '')} ${card} rounded-r-lg px-3 py-2${faded(e)}`}>
              <span className="w-12 text-base font-semibold">
                {allDay(e) ? 'All day' : e.startTime.slice(0, 10) < day ? 'Until' : e.startTime.slice(11, 16)}
              </span>
              <div className="flex-1 min-w-0 flex flex-col">
                <span className="text-base font-medium truncate">{e.summary || 'Untitled'}</span>
                {e.location ? <span className={`text-sm ${soft} truncate`}>{e.location}</span> : null}
              </div>
              {ongoing(e) ? (
                <span className={`text-xs uppercase rounded-full ${nowPill} px-2 py-1`}>Now</span>
              ) : null}
            </div>
          ))}
        </div>
        {more || status ? (
          <div className={`absolute left-[${Math.round(width * 0.2)}px] top-[${Math.round(height * 0.845)}px] w-[${Math.round(width * 0.6)}px] text-center text-sm ${soft} truncate`}>
            {status || `${more} more`}
          </div>
        ) : null}
      </div>
    )
  }

  // An event's time: in a column of its own from 640 px (sm:), beside its
  // title below that, as on a round panel.
  const when = (e) => allDay(e) ? 'All day' : e.startTime.slice(0, 10) < day ? 'Until' : e.startTime.slice(11, 16)
  const agenda = (
    <div className={`flex-1 min-w-0 min-h-0 flex flex-col ${small ? 'gap-2 p-3' : 'gap-3 p-4 sm:p-6'}`}>
      {rows.length ? null : (
        <div className={`flex-1 flex items-center justify-center text-center ${small ? 'text-base px-1' : 'text-xl px-8'} ${soft}`}>
          {app.state.iCalURL ? 'No events in the calendar' : "Add the calendar's iCal URL in the scene's settings"}
        </div>
      )}
      {rows.map((e) => (
        <div className={`flex gap-2 sm:gap-4 items-center border-l-4 ${barOf(e.summary || '')} ${card} rounded-r-lg px-3 sm:px-4 py-2${faded(e)}`}>
          <div className="hidden sm:flex flex-col w-14">
            {allDay(e)
              ? <span className="text-sm font-semibold">All day</span>
              : <span className="text-lg font-semibold">{when(e)}</span>}
            {allDay(e) ? null : (
              <span className={`text-sm ${faint}`}>{e.endTime.slice(0, 10) > day ? 'later' : e.endTime.slice(11, 16)}</span>
            )}
          </div>
          <span className="sm:hidden w-12 shrink-0 text-sm font-semibold">{when(e)}</span>
          <div className="flex-1 min-w-0 flex flex-col">
            <span className="text-base sm:text-lg font-medium truncate">{e.summary || 'Untitled'}</span>
            {e.location ? <span className={`text-sm ${soft} truncate`}>{e.location}</span> : null}
          </div>
          {ongoing(e) ? (
            <span className={`text-xs uppercase rounded-full ${nowPill} px-2 py-1`}>Now</span>
          ) : null}
        </div>
      ))}
      {more ? <span className={`text-sm ${soft} ${small ? 'px-1' : 'px-4'}`}>{`${more} more`}</span> : null}
    </div>
  )

  if (top) {
    return (
      <div className={`flex flex-col ${page}`}>
        <div className={`flex flex-col px-3 pt-2 pb-3 ${block}`}>
          <span className={`text-sm uppercase ${accent}`}>{label}</span>
          <div className="flex items-end gap-2">
            <span className="text-5xl font-bold leading-none">{date.getDate()}</span>
            <span className="text-xl">{MONTHS[date.getMonth()]}</span>
          </div>
        </div>
        {agenda}
      </div>
    )
  }

  return (
    <div className={`flex ${page}`}>
      <div className={`flex flex-col justify-between ${slim ? 'w-28 p-3' : 'w-40 sm:w-64 p-4 sm:p-8'} ${block}`}>
        <div className="flex flex-col">
          <span className={`${slim ? 'text-sm' : 'text-lg sm:text-2xl'} uppercase ${accent}`}>{label}</span>
          <span className={`${slim ? 'text-6xl' : 'text-7xl sm:text-9xl'} font-bold leading-none`}>{date.getDate()}</span>
          <span className={slim ? 'text-lg' : 'text-xl sm:text-3xl'}>{MONTHS[date.getMonth()]}</span>
        </div>
        <div className={`hidden sm:flex flex-col gap-1 ${paper || mono ? 'text-white' : 'text-stone-400'}`}>
          {list.length ? <span>{list.length === 1 ? '1 event' : `${list.length} events`}</span> : null}
          {status ? <span className="line-clamp-2">{status}</span> : null}
        </div>
      </div>
      {agenda}
    </div>
  )
}
