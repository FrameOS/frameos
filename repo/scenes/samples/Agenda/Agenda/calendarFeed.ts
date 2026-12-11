// A calendar feed: the iCal file at the URL, or, while no URL is set, a week
// of sample events around today so the scene shows what it does. The samples
// carry X-FRAMEOS-SAMPLE, and the views say "Sample events" while they show.
import { get as eventsOf } from './icalJson'

const pad = (n: number) => String(n).padStart(2, '0')

function stamp(day: Date, hours: number, minutes: number) {
  return `${day.getFullYear()}${pad(day.getMonth() + 1)}${pad(day.getDate())}T${pad(hours)}${pad(minutes)}00`
}

function dateStamp(day: Date) {
  return `${day.getFullYear()}${pad(day.getMonth() + 1)}${pad(day.getDate())}`
}

// [day from today, start "HH:MM" or "" for all day, length in minutes (or days
// for all day), title, location]
const SAMPLES: [number, string, number, string, string][] = [
  [0, '09:30', 15, 'Team standup', ''],
  [0, '12:30', 60, 'Lunch with Sam', 'Café Lou'],
  [0, '15:00', 60, 'Design review', 'Room 2'],
  [0, '18:30', 60, 'Yoga', 'Studio 4'],
  [1, '08:00', 60, 'Dentist', 'Dr. Peeters'],
  [1, '09:30', 15, 'Team standup', ''],
  [1, '14:00', 90, 'Quarterly planning', ''],
  [1, '19:00', 180, "Dinner at Marta's", ''],
  [2, '', 1, "Ana's birthday", ''],
  [2, '09:30', 15, 'Team standup', ''],
  [2, '10:00', 60, '1:1 with Jo', ''],
  [2, '17:30', 45, 'Pick up the bike', 'Velo Repair'],
  [3, '09:30', 15, 'Team standup', ''],
  [3, '16:00', 60, 'Piano lesson', ''],
  [4, '', 3, 'Weekend in Ghent', 'Ghent'],
  [5, '11:00', 90, 'Farmers market', 'Flagey'],
  [6, '10:30', 120, 'Brunch with the family', ''],
  [8, '20:00', 150, 'Concert', 'Ancienne Belgique'],
  [12, '07:15', 165, 'Flight to Lisbon', 'BRU'],
  [19, '19:00', 60, "Parents' evening", 'School'],
  [32, '', 1, 'Christmas', ''],
  [45, '', 7, 'Ski trip', 'Chamonix'],
  [74, '18:00', 120, 'Book club', ''],
  [103, '', 1, "Mum's birthday", ''],
  [150, '', 14, 'Summer holiday', ''],
  [210, '', 1, 'Anniversary', ''],
]

function sampleCalendar() {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FrameOS//Sample events//EN', 'X-FRAMEOS-SAMPLE:1']
  SAMPLES.forEach(([offset, time, length, title, location], i) => {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset)
    lines.push('BEGIN:VEVENT', `UID:sample-${i}@frameos`, `SUMMARY:${title}`)
    if (time) {
      const [h, m] = time.split(':').map(Number)
      const end = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m + length)
      lines.push(`DTSTART:${stamp(day, h, m)}`, `DTEND:${stamp(end, end.getHours(), end.getMinutes())}`)
    } else {
      const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + length)
      lines.push(`DTSTART;VALUE=DATE:${dateStamp(day)}`, `DTEND;VALUE=DATE:${dateStamp(end)}`)
    }
    if (location) lines.push(`LOCATION:${location}`)
    lines.push('END:VEVENT')
  })
  lines.push('END:VCALENDAR')
  return lines.join('\r\n')
}

// The scene's calendar (its `url` field) as the events from today on, `count`
// of them at most, read once in a quarter of an hour: the views draw more
// often than a calendar changes. The scene's `sampleEvents` says whether
// they are the samples.
export function calendarEvents(app: FrameOSApp, count: number) {
  const url = String(app.state.url || '').trim()
  frameos.setState('sampleEvents', !url)
  const now = new Date(Date.now())
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const asked = [url, today, count].join('|')
  const kept = frameos.recall('events')
  if (kept && kept.asked === asked && Date.now() - kept.at < 15 * 60 * 1000) {
    return kept.events
  }
  const ical = url ? frameos.fetchText(url) : sampleCalendar()
  const events = eventsOf({
    config: { ical, exportFrom: today, exportCount: count, addLocation: true, addUrl: false },
    frame: app.frame,
    log: (line: any) => app.log(line),
    logError: (line: any) => app.logError(line),
  })
  // A feed that did not answer is asked again at the next render.
  if (ical) {
    frameos.remember('events', { asked, at: Date.now(), events })
  }
  return events
}
