// The schedule: one medication per line, its times and then its name, as
// someone types it on the frame's keyboard:
//
//   08:00 Vitamin D
//   08:00, 20:00 Metformin 500 mg - with food
//   every 8h from 07:00 Ibuprofen 200 mg
//   Mon Wed Fri 13:00 Iron
//
// Times are 08:00, 8:00, 8.00, 8am, 8:30 pm, noon or midnight. Days are
// Mon, Monday, Mondays, Mon-Fri, weekdays, weekends or daily (every day when
// none is said). "every 8h" (or 6 hours, 90 min) repeats from a "from" time
// (08:00 when none is said) up to an "until" time (the end of the day). The
// name may come first instead ("Vitamin D at 08:00"), a note after " - ", and
// a line starting with # is a comment. A line that cannot be read is a
// problem the scene shows, never a dose.

export type Med = { name: string; note: string; times: number[]; days: number; line: number }
export type Problem = { line: number; text: string; why: string }
export type Dose = { key: string; at: number; name: string; note: string; line: number }

export const EVERY_DAY = 127
// A line's doses in one day at most: "every 30 min" would be 48.
export const MAX_DOSES = 24

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const clean = (word: string) => word.toLowerCase().replace(/[.,;:]+$/, '')

/** The weekday a word names (0 Sunday .. 6 Saturday), or -1: "mon",
 * "Monday", "mondays", "tues", "thurs", "weds", "mo". */
export function weekdayOf(word: string): number {
  const w = clean(word)
  if (w === 'weds') return 3
  if (w.length < 2) return -1
  for (let i = 0; i < 7; i++) {
    const full = DAY_NAMES[i]
    if (w === full + 's' || full.startsWith(w)) return i
  }
  return -1
}

/** The days a word names, as bits (1 << weekday), or 0: one day, a range
 * ("mon-fri", "fri-mon" goes round), "weekdays", "weekends", "daily". */
export function daysOf(word: string): number {
  const w = clean(word)
  if (w === 'daily' || w === 'everyday') return EVERY_DAY
  if (w === 'weekdays' || w === 'weekday') return 0b0111110
  if (w === 'weekends' || w === 'weekend') return 0b1000001
  const range = /^([a-z]+)[-–]([a-z]+)$/.exec(w)
  if (range) {
    const a = weekdayOf(range[1])
    const b = weekdayOf(range[2])
    if (a < 0 || b < 0) return 0
    let bits = 0
    for (let d = a; ; d = (d + 1) % 7) {
      bits |= 1 << d
      if (d === b) break
    }
    return bits
  }
  const d = weekdayOf(w)
  return d < 0 ? 0 : 1 << d
}

// A word that names days for certain, even after a time: a whole day name
// ("Sunday", "Sundays"), a range or a keyword. A short one ("Sun", "Sat")
// after a time may be the name's first word: "08:00 Sun cream".
function plainlyDays(word: string): boolean {
  const w = clean(word)
  if (/[-–]/.test(w) || ['daily', 'everyday', 'weekdays', 'weekday', 'weekends', 'weekend'].includes(w)) return true
  return DAY_NAMES.some((full) => w === full || w === full + 's')
}

// A clock time: minutes since midnight, BAD for one that cannot be a time
// ("25:00"), NONE for what is no time at all ("500").
const NONE = -1
const BAD = -2
function clockOf(word: string, meridiem: string): number {
  const w = word.toLowerCase().replace(/[,;:]+$/, '')
  if (w === 'noon' || w === 'midday') return 12 * 60
  if (w === 'midnight') return 0
  let m = /^(\d{1,2})[:.](\d{2})(am|pm|a\.m\.|p\.m\.)?$/.exec(w)
  if (!m) m = /^(\d{1,2})()(am|pm|a\.m\.|p\.m\.)$/.exec(w)
  // A bare hour is a time only with "am" or "pm" after it: "8 am".
  if (!m && meridiem) m = /^(\d{1,2})()()$/.exec(w)
  if (!m) return NONE
  let hour = Number(m[1])
  const minute = m[2] ? Number(m[2]) : 0
  const ampm = (m[3] || meridiem || '').charAt(0)
  if (minute > 59) return BAD
  if (ampm) {
    if (hour < 1 || hour > 12) return BAD
    hour = (hour % 12) + (ampm === 'p' ? 12 : 0)
  } else if (hour > 23) {
    return BAD
  }
  return hour * 60 + minute
}

const isMeridiem = (word: string | undefined) => !!word && /^(am|pm|a\.m\.|p\.m\.)[,;]?$/i.test(word)
const CONNECTORS = ['at', '@', 'and', '&', 'on', '+', '-', '–', '—', ',']

// An interval said after "every": "8h", "8 hours", "90 min", "1.5h". In
// minutes, with how many words it took; used 0 when it names none.
function intervalOf(words: string[], i: number): { minutes: number; used: number } {
  const units = 'h|hr|hrs|hour|hours|m|min|mins|minute|minutes'
  const one = new RegExp(`^(\\d+(?:[.,]\\d+)?)(${units})[,;]?$`, 'i').exec(words[i] || '')
  const two = /^(\d+(?:[.,]\d+)?)$/.exec(words[i] || '')
  const unit = two ? new RegExp(`^(${units})[,;]?$`, 'i').exec(words[i + 1] || '') : null
  if (!one && !(two && unit)) return { minutes: 0, used: 0 }
  const amount = Number((one ? one[1] : two![1]).replace(',', '.'))
  const hours = (one ? one[2] : unit![1]).toLowerCase().startsWith('h')
  return { minutes: Math.round(hours ? amount * 60 : amount), used: one ? 1 : 2 }
}

type Scan = {
  // How many words were read as the schedule, from the start.
  used: number
  times: number[]
  days: number
  every: number
  from: number
  until: number
  bad: string
}

// Reads the schedule's words from the start of `words` until a word that is
// none of them: a time (its am or pm may be the next word), days, "every
// ...", "from" or "until" a time, or a word that joins them ("at", "and", a
// comma). The words after are the name.
function scan(words: string[]): Scan {
  const out: Scan = { used: 0, times: [], days: 0, every: 0, from: NONE, until: NONE, bad: '' }
  const timeAt = (j: number): { minutes: number; used: number } => {
    if (isMeridiem(words[j + 1])) {
      const t = clockOf(words[j] || '', words[j + 1].replace(/[,;]$/, ''))
      if (t !== NONE) return { minutes: t, used: 2 }
    }
    return { minutes: clockOf(words[j] || '', ''), used: 1 }
  }
  let i = 0
  while (i < words.length) {
    const word = words[i]
    const lower = word.toLowerCase().replace(/[,;]+$/, '')
    if (lower === '' || CONNECTORS.includes(lower)) {
      i++
      continue
    }
    // Several times or days in one word, by commas: "08:00,20:00", "Mon,Wed".
    const parts = word.split(/[,;]/).filter((p) => p !== '')
    if (parts.length > 1) {
      const read = parts.map((p) => {
        const days = daysOf(p)
        return days ? { days, minutes: NONE } : { days: 0, minutes: clockOf(p, '') }
      })
      if (!read.every((p) => p.days || p.minutes !== NONE)) break
      for (const p of read) {
        if (p.minutes === BAD) out.bad = out.bad || `"${word}" is not a time`
        else if (p.days) out.days |= p.days
        else out.times.push(p.minutes)
      }
      i++
      continue
    }
    if (lower === 'every') {
      const next = clean(words[i + 1] || '')
      const days = next === 'day' ? EVERY_DAY : daysOf(next)
      if (days) {
        out.days |= days
        i += 2
        continue
      }
      const interval = intervalOf(words, i + 1)
      if (!interval.used) {
        out.bad = out.bad || '"every" needs a number of hours, like every 8h'
        i++
        continue
      }
      if (interval.minutes < 30 || interval.minutes > 24 * 60) out.bad = out.bad || 'repeat every 30 minutes to 24 hours'
      out.every = interval.minutes
      i += 1 + interval.used
      continue
    }
    if (lower === 'from' || lower === 'until' || lower === 'till' || lower === 'to') {
      const t = timeAt(i + 1)
      if (t.minutes === NONE) break
      if (t.minutes === BAD) out.bad = out.bad || `"${words[i + 1]}" is not a time`
      else if (lower === 'from') out.from = t.minutes
      else out.until = t.minutes
      i += 1 + t.used
      continue
    }
    const days = daysOf(word)
    if (days) {
      // After a time, one short day word followed by more words is the
      // name's start ("08:00 Sun cream"); two days or more are days
      // ("09:00 Mon Wed Fri Iron").
      let j = i + 1
      if (out.times.length && !plainlyDays(word)) {
        while (j < words.length && daysOf(words[j])) j++
        const after = words[j]
        const joins = after === undefined || CONNECTORS.includes(after.toLowerCase()) || timeAt(j).minutes !== NONE
        if (j - i < 2 && !joins) break
      }
      for (let d = i; d < j; d++) out.days |= daysOf(words[d])
      i = j
      continue
    }
    const t = timeAt(i)
    if (t.minutes === NONE) break
    if (t.minutes === BAD) out.bad = out.bad || `"${word}" is not a time`
    else out.times.push(t.minutes)
    i += t.used
  }
  out.used = i
  return out
}

const saysWhen = (s: Scan) => s.times.length > 0 || s.every > 0 || s.from !== NONE || s.bad !== ''

function expand(s: Scan): { times: number[]; why: string } {
  const times = s.times.slice()
  if (s.every) {
    // "every 8h 07:00 Ibuprofen": the one time said is where it starts.
    const start = s.from !== NONE ? s.from : times.length === 1 ? times.shift()! : 8 * 60
    const end = s.until !== NONE ? s.until : 24 * 60 - 1
    if (end < start) return { times: [], why: '"until" is before "from"' }
    for (let t = start; t <= end; t += s.every) {
      times.push(t)
      if (times.length > MAX_DOSES) return { times: [], why: 'too many doses in one day' }
    }
  } else if (s.from !== NONE) {
    times.push(s.from)
  }
  const unique = Array.from(new Set(times)).sort((a, b) => a - b)
  if (unique.length > MAX_DOSES) return { times: [], why: 'too many doses in one day' }
  return { times: unique, why: '' }
}

/** The medications a schedule names, and the lines it cannot read with why. */
export function parseSchedule(text: string): { meds: Med[]; problems: Problem[] } {
  const meds: Med[] = []
  const problems: Problem[] = []
  String(text || '')
    .split(/\r?\n/)
    .forEach((raw, index) => {
      const line = raw.trim()
      if (!line || line.startsWith('#') || line.startsWith('//')) return
      const words = line.split(/\s+/)
      // The times first, as the examples have it. Else the name first and the
      // times after it ("Vitamin D at 08:00", "Iron 09:00 Mon Wed Fri"): the
      // longest end of the line that is all schedule.
      let s = scan(words)
      let name = words.slice(s.used)
      if (!saysWhen(s)) {
        for (let k = 1; k < words.length; k++) {
          const back = scan(words.slice(k))
          if (back.used === words.length - k && saysWhen(back)) {
            s = back
            name = words.slice(0, k)
            break
          }
        }
      }
      const problem = (why: string) => {
        problems.push({ line: index + 1, text: line, why })
      }
      if (s.bad) return problem(s.bad)
      const { times, why } = expand(s)
      if (why) return problem(why)
      if (!times.length) return problem('no time. Write the time first, like 08:00 Vitamin D')
      // A note after " - ": "Metformin 500 mg - with food".
      const rest = name.join(' ')
      const dash = rest.search(/\s[-–—]\s/)
      const title = (dash >= 0 ? rest.slice(0, dash) : rest).replace(/^[-–—:\s]+/, '').trim()
      const note = dash >= 0 ? rest.slice(dash + 3).trim() : ''
      if (!title) return problem('no name after the time')
      meds.push({ name: title, note, times, days: s.days || EVERY_DAY, line: index + 1 })
    })
  return { meds, problems }
}

const pad = (n: number) => String(n).padStart(2, '0')

/** "08:00", or "8:00 am" on a 12-hour clock. */
export function timeLabel(minutes: number, twelve: boolean): string {
  const h = Math.floor(minutes / 60) % 24
  const m = pad(minutes % 60)
  return twelve ? `${h % 12 || 12}:${m} ${h < 12 ? 'am' : 'pm'}` : `${pad(h)}:${m}`
}

/** The doses of one day (its weekday), by time, then by line: each once,
 * keyed by its time and name, which is how a day's record knows it. */
export function dosesOn(meds: Med[], day: Date): Dose[] {
  const weekday = 1 << day.getDay()
  const seen = new Set<string>()
  const doses: Dose[] = []
  for (const med of meds) {
    if (!(med.days & weekday)) continue
    for (const at of med.times) {
      const key = `${timeLabel(at, false)} ${med.name}`
      if (seen.has(key)) continue
      seen.add(key)
      doses.push({ key, at, name: med.name, note: med.note, line: med.line })
    }
  }
  return doses.sort((a, b) => a.at - b.at || a.line - b.line)
}
