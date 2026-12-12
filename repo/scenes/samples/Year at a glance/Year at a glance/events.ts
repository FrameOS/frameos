// The calendar views' shared reading of icalJson's events: each
// { summary, startTime, endTime, location }, times "YYYY-MM-DDTHH:MM:SS" in the
// frame's time zone, an all-day event's dates alone ("YYYY-MM-DD", its end the
// last day it covers).

export type CalEvent = {
  title: string
  location: string
  allDay: boolean
  start: Date
  end: Date
  startDay: string
  endDay: string
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

export const pad = (n: number) => String(n).padStart(2, '0')
export const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())

function parseStamp(s: string) {
  return new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13) || 0, +s.slice(14, 16) || 0)
}

export function readEvents(list: any): CalEvent[] {
  const events: CalEvent[] = []
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e.startTime !== 'string' || e.startTime.length < 10) continue
    const startTime = e.startTime
    const endTime = typeof e.endTime === 'string' && e.endTime.length >= 10 ? e.endTime : startTime
    const allDay = startTime.length <= 10
    events.push({
      title: String(e.summary || 'Untitled'),
      location: typeof e.location === 'string' ? e.location : '',
      allDay,
      start: parseStamp(startTime),
      end: allDay ? addDays(parseStamp(endTime), 1) : parseStamp(endTime),
      startDay: startTime.slice(0, 10),
      endDay: endTime.slice(0, 10),
    })
  }
  return events.sort((a, b) => (a.allDay === b.allDay ? a.start.getTime() - b.start.getTime() : a.allDay ? -1 : 1))
}

// Does the event fall on the day (an all-day one on any day it covers)?
export function onDay(e: CalEvent, day: Date) {
  const key = dayKey(day)
  if (e.allDay) return e.startDay <= key && e.endDay >= key
  return dayKey(e.start) === key || (e.start < day && e.end > day)
}

export function eventsOn(events: CalEvent[], day: Date) {
  return events.filter((e) => onDay(e, day))
}

// A color from a palette by the title, so an event keeps its color.
export function colorFor(title: string, palette: string[]) {
  let h = 0
  for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) | 0
  return palette[Math.abs(h) % palette.length]
}

export function timeText(d: Date, twelve: boolean) {
  const h = d.getHours()
  if (twelve) return `${h % 12 || 12}${d.getMinutes() ? ':' + pad(d.getMinutes()) : ''}${h < 12 ? 'am' : 'pm'}`
  return `${pad(h)}:${pad(d.getMinutes())}`
}

export function spanText(e: CalEvent, twelve: boolean) {
  if (e.allDay) return 'All day'
  return `${timeText(e.start, twelve)} – ${timeText(e.end, twelve)}`
}

// "Today", "Tomorrow", or the weekday and date.
export function dayName(day: Date, today: Date) {
  const diff = Math.round((startOfDay(day).getTime() - startOfDay(today).getTime()) / 86400000)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Tomorrow'
  return WEEKDAYS[day.getDay()]
}

export function dateText(day: Date) {
  return `${day.getDate()} ${MONTHS[day.getMonth()]}`
}

// "in 25 min", "in 3 h 10 min", "in 2 days".
export function untilText(from: Date, to: Date) {
  const minutes = Math.max(0, Math.round((to.getTime() - from.getTime()) / 60000))
  if (minutes < 60) return `in ${minutes} min`
  if (minutes < 24 * 60) return `in ${Math.floor(minutes / 60)} h${minutes % 60 ? ' ' + (minutes % 60) + ' min' : ''}`
  const days = Math.round((startOfDay(to).getTime() - startOfDay(from).getTime()) / 86400000)
  return days === 1 ? 'tomorrow' : `in ${days} days`
}
