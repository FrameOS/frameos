// @name Split agenda
// A calendar's coming days in one half of the panel and a photo from the
// FrameOS gallery in the other: side by side on a wide panel, the agenda over
// the photo on a tall one. The calendar is the scene's iCal URL, asked for
// once in fifteen minutes, and the two font sizes are the scene's fields, as
// they are on an 800x480 panel: a half of another size gets its share of them.
// On a round panel the glass makes the halves two half-discs: the photo fills
// one, and the agenda's lines follow the circle in the other.
import { get as parseCalendar } from './icalJson'

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December']

// The gallery the photos are from (gallery.frameos.net lists them), and how
// long one stays where it can be kept.
const GALLERY = 'cute'
const PHOTO_MS = 15 * 60 * 1000

const PAD = 10
const TIME = 'text-[#ff0000]'

const str = (value: any) => (typeof value === 'string' ? value : '')
const words = (text: string) => text.split(' ').filter((word) => word)

// "Tuesday, December 24" for "2024-12-24": the date as written, in no zone.
function dayTitle(day: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(day)
  if (!match) throw new Error(`Invalid date: ${day}`)
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const weekday = new Date(Date.UTC(year, month - 1, date)).getUTCDay()
  return `${WEEKDAYS[weekday]}, ${MONTHS[month - 1]} ${date}`
}

// "Friday,", "November 27": where a title breaks.
const titleParts = (text: string) => text.split(', ').map((part, i, all) => (i < all.length - 1 ? part + ',' : part))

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

// The calendar's next twenty events, each with its time zone.
function eventsOf(app: FrameOSApp, url: string): any[] {
  const kept = frameos.recall('events') as any
  if (kept && kept.asked === url && Date.now() - kept.at < 15 * 60 * 1000) return kept.events
  const events = parseCalendar({
    config: { ical: frameos.fetchText(url), exportCount: 20, addLocation: false, addUrl: false, addTimezone: true },
    frame: app.frame,
    log: (line: any) => app.log(line),
    logError: (line: any) => app.logError(line),
  })
  const list = Array.isArray(events) ? events : []
  frameos.remember('events', { asked: url, at: Date.now(), events: list })
  return list
}

// A line of the agenda: its letters' size and its parts, each the words of
// one color (a day's title, an event's time, plain text). No parts: a blank
// line. A title breaks at its comma, an event at its words, never inside
// "08:00 - 09:00".
type Part = { time?: boolean; words: string[] }
type Line = { size: number; parts: Part[]; title?: boolean; event?: boolean }

// The agenda's lines: today's title first, then each day that has events. An
// event that is on today shows under today.
export function agenda(events: any[], zone: string, titleSize: number, size: number): Line[] {
  const lines: Line[] = []
  const blank = () => lines.push({ size, parts: [] })
  const title = (text: string) => {
    lines.push({ size: titleSize, parts: [{ words: titleParts(text) }], title: true })
    blank()
  }
  const plain = (text: string) => lines.push({ size, parts: [{ words: words(text) }] })
  const entry = (when: string[], summary: string) =>
    lines.push({ size, parts: [{ time: true, words: when }, { words: words(summary) }], event: true })

  let day = today(zone)
  title(dayTitle(day))
  if (events.length === 0) {
    plain('No events found')
    return lines
  }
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
      if (!any) plain('No events today')
      blank()
      title(dayTitle(shown))
      day = shown
    }
    any = true
    const summary = str(event?.summary)
    if (start.includes('T')) {
      entry([`${start.split('T')[1].slice(0, 5)} - ${end.includes('T') ? end.split('T')[1].slice(0, 5) : ''}`], summary)
    } else if (start === day && end === day) {
      entry(['All day'], summary)
    } else {
      entry(['Until', ...titleParts(dayTitle(end))], summary)
    }
  }
  return lines
}

// A line's parts as the spans of one row. A time's own spaces do not break.
function Spans({ parts }: { parts: Part[] }) {
  return (
    <>
      {parts.map((part, i) => {
        const text = part.words.join(' ')
        const kept = part.time && part.words.length === 1 ? text.replace(/ /g, ' ') : text
        return <span className={part.time ? TIME : ''}>{(i ? '  ' : '') + kept}</span>
      })}
    </>
  )
}

// The half of a round panel left of the split: every line set against the
// split and as long as the circle is wide where the line sits, so the lines
// follow the glass: short at the top and the bottom, long in the middle, the
// block in the middle. What would go past the circle is left out, the last
// events first. The rows come back as lines of one part list each.
const LETTER = 0.56 // a letter's width as a share of its size, with room to spare
const LEAD = 1.17

export function halfDisc(w: number, h: number, lines: Line[]): Line[] {
  const r = h / 2 - 4
  const roomAt = (y0: number, y1: number) => {
    const dy = Math.max(Math.abs(y0 - h / 2), Math.abs(y1 - h / 2))
    return Math.min(w - 2 * PAD, Math.sqrt(Math.max(0, r * r - dy * dy)) - PAD - 6)
  }
  const wide = (text: string, px: number) => text.length * px * LETTER
  // The lines from `top` down, each broken into as many as the circle's width
  // there takes.
  const flow = (all: Line[], top: number) => {
    const out: Line[] = []
    let y = top
    for (const line of all) {
      const lh = line.size * LEAD
      // Each word with its part, and the whole part with a part's first word:
      // a part that does not fit whole after what is on the line (an event's
      // title after its time) starts a line of its own.
      const list: { time: boolean; word: string; part: string }[] = []
      for (const part of line.parts) {
        part.words.forEach((word, i) => list.push({ time: part.time === true, word, part: i === 0 ? part.words.join(' ') : '' }))
      }
      let row: Part[] = []
      let used = 0
      const end = () => {
        out.push({ size: line.size, parts: row })
        y += lh
        row = []
        used = 0
      }
      for (const { time, word, part } of list) {
        if (row.length && used + wide(' ' + (part || word), line.size) > roomAt(y, y + lh)) end()
        const last = row[row.length - 1]
        if (last && last.time === time) last.words.push(word)
        else row.push({ time, words: [word] })
        used += wide((used ? ' ' : '') + word, line.size)
      }
      end()
    }
    return { out, height: y - top }
  }
  const settle = (all: Line[]) => {
    let laid = flow(all, 0)
    for (let k = 0; k < 4; k++) laid = flow(all, (h - laid.height) / 2)
    return laid
  }
  let shown = lines
  let laid = settle(shown)
  // Leave out the last events (and a day's title left with none) until the
  // block fits the circle's height.
  while (laid.height > 2 * r * 0.88 && shown.some((line) => line.event)) {
    let cut = shown.length - 1
    while (cut > 0 && !shown[cut].event) cut--
    shown = shown.slice(0, cut)
    while (shown.length && (shown[shown.length - 1].title || !shown[shown.length - 1].parts.length)) shown = shown.slice(0, -1)
    laid = settle(shown)
  }
  return laid.out
}

// The agenda's half, w x h: its lines from the top left, or on a round panel
// split down the middle the half-disc's.
function Agenda({ app, w, h, disc }: { app: FrameOSApp; w: number; h: number; disc: boolean }) {
  const url = str(app.state.iCalURL).trim()
  // The sizes are for a half 400 px wide and 480 high: this one gets the same
  // share of them, and a day title's longest word ("Wednesday,") always fits
  // its width, so no word breaks in two on a narrow panel.
  const share = Math.min(w / 400, h / 480)
  const base = Math.round(Math.max(10, (Number(app.state.fontSize) || 32) * share))
  let big = Math.round(Math.max(12, Math.min((Number(app.state.titleFontSize) || 48) * share, (w - 2 * PAD) / (10 * 0.6))))
  if (disc) big = Math.round(Math.max(12, Math.min(big, ((h / 2 - 4) * 0.7) / (11 * LETTER))))

  let lines: Line[]
  if (!url) {
    // No URL yet: the agenda asks for one instead of saying "No events found".
    const size = Math.round(Math.max(14, Math.min(80, Math.min(w, h * 1.2) / 13)))
    if (!disc) {
      return (
        <div className={`w-full h-full flex items-center justify-center text-center p-[${PAD}px] text-[${size}px] leading-[${Math.round(size * 1.15)}px]`}>
          Add the calendar's iCal URL in the scene's settings
        </div>
      )
    }
    lines = [{ size, parts: [{ words: words("Add the calendar's iCal URL in the scene's settings") }] }]
  } else {
    const events = eventsOf(app, url)
    // The first event that names its zone, else the frame's.
    const zone = str(events.find((event) => str(event?.timezone))?.timezone) || app.frame.timeZone || 'UTC'
    lines = agenda(events, zone, big, base)
  }

  if (disc) {
    return (
      <div className={`w-full h-full flex flex-col justify-center items-end pr-[${PAD}px]`}>
        {halfDisc(w, h, lines).map((line) => {
          const lh = Math.round(line.size * LEAD)
          return line.parts.length ? (
            <div className={`whitespace-nowrap text-[${line.size}px] leading-[${lh}px]`}><Spans parts={line.parts} /></div>
          ) : (
            <div className={`h-[${lh}px]`} />
          )
        })}
      </div>
    )
  }
  // A title too long for one line breaks after its weekday ("Friday,",
  // "November 27"), not before the date's number.
  const oneLine = (text: string) => text.length * big * 0.58 <= w - 2 * PAD
  return (
    <div className={`w-full h-full p-[${PAD}px]`}>
      {lines.map((line) => {
        const lh = Math.round(line.size * 1.15)
        if (!line.parts.length) return <div className={`h-[${lh}px]`} />
        const size = `text-[${line.size}px] leading-[${lh}px]`
        if (!line.title) return <div className={size}><Spans parts={line.parts} /></div>
        const parts = line.parts[0].words
        return oneLine(parts.join(' ')) ? <div className={size}>{parts.join(' ')}</div> : parts.map((part) => <div className={size}>{part}</div>)
      })}
    </div>
  )
}

// The photo kept, where one can be: a picture the size of its half beside the
// canvas. Not on an ESP32, where each render decodes its own straight into
// its half of the canvas (FrameOS 2026.12.3, as frameos.measure is: an ESP32
// before it keeps one too).
let held: { image: FrameOSImageRef; at: number } | null = null

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  // Side by side on a wide panel, the agenda over the photo on a tall one. No
  // margin, on a round panel too: the split goes down the middle of the circle.
  const tall = H > W * 1.15
  const first = Math.floor((tall ? H : W) / 2)
  const [aw, ah] = tall ? [W, first] : [first, H]
  const [px, py, pw, ph] = tall ? [0, first, W, H - first] : [first, 0, W - first, H]
  const disc = app.frame.round === true && !tall && aw <= ah * 0.6

  // The gallery scales the picture to its half, in the panel's pixels.
  const scale = app.frame.scale || 1
  const url = `https://gallery.frameos.net/image?category=${GALLERY}&width=${Math.round(pw * scale)}&height=${Math.round(ph * scale)}&fit=cover&format=jpg`
  const page = (photo: FrameOSImageRef | null) => (
    <div className={`w-full h-full flex ${tall ? 'flex-col' : ''}`}>
      <div className={`w-[${aw}px] h-[${ah}px] bg-white text-black overflow-hidden`}>
        <Agenda app={app} w={aw} h={ah} disc={disc} />
      </div>
      {photo ? <img className={`w-[${pw}px] h-[${ph}px] object-cover`} src={photo} /> : null}
    </div>
  )

  if (app.frame.embedded !== true || typeof frameos.measure !== 'function') {
    if (!held || Date.now() - held.at >= PHOTO_MS - 2000) {
      const photo = frameos.fetchImage(url, { keep: true })
      if (photo.image) {
        if (held && typeof frameos.releaseImage === 'function') frameos.releaseImage(held.image)
        held = { image: photo.image, at: Date.now() }
      } else {
        app.logError(`The gallery's photo did not come. ${photo.error ?? ''}`)
      }
    }
    // Without a photo its half is the scene's background.
    return page(held ? held.image : null)
  }
  const photo = frameos.fetchImage(url, { fit: 'cover', box: [px, py, pw, ph] })
  if (!photo.image) {
    app.logError(`The gallery's photo did not come. ${photo.error ?? ''}`)
    return page(null)
  }
  frameos.draw(photo.image, page(null))
  return photo.image
}
