// Where each of today's doses stands, when to ring and when to wake, and the
// day's record kept on disk. Pure: every function takes the moment it is
// (milliseconds since 1970) and reads days and times in the frame's time
// zone through Date's local fields, so a day is a day across a clock change.
import { dosesOn, type Dose, type Med } from './schedule'

export const MINUTE = 60 * 1000
// A dose woken for a little early still rings: a frame's clock and its sleep
// timer are not to the second.
export const EARLY_MS = 30 * 1000
// Rung again at most this many times, "Remind again after" apart.
export const MAX_AGAIN = 3
// With no reminder again, a dose not taken is missed after this long.
export const ALONE_MINUTES = 60
// The days of the strip: today and the six before it.
export const STRIP_DAYS = 7

/** The day's record: the day it is ("2026-11-28"), when the record began
 * (doses already missed then are not counted), each dose taken (by its key,
 * when), how many times each has rung, and the days before as
 * [day, taken, of]. */
export type Log = {
  day: string
  since: number
  taken: Record<string, number>
  rang: Record<string, number>
  days: Array<[string, number, number]>
}

export type Status = 'taken' | 'upcoming' | 'due' | 'missed' | 'untracked'
export type TimedDose = Dose & { moment: number }

const pad = (n: number) => String(n).padStart(2, '0')

/** The day a moment falls on, in the frame's time zone: "2026-11-28". */
export function dayKey(when: Date): string {
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`
}

/** Midnight at the start of a day key, local. */
export function dayOf(key: string): Date {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** A day so many days from another, by the calendar (never 24 hours: a
 * clock change makes a day 23 or 25). */
export function plusDays(day: Date, days: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days)
}

/** The moment of a clock time on a day. A time a clock change skips (02:30
 * when 02:00 jumps to 03:00) is the moment after it. */
export function momentOf(day: Date, minutes: number): number {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60, 0, 0).getTime()
}

/** A day's doses with their moments. */
export function timedDoses(meds: Med[], day: Date): TimedDose[] {
  return dosesOn(meds, day).map((dose) => ({ ...dose, moment: momentOf(day, dose.at) }))
}

/** How long after its time a dose not taken is missed: after its last
 * reminder and as long again, or an hour with none. */
export const missAfterMs = (again: number) => (again > 0 ? (MAX_AGAIN + 1) * again : ALONE_MINUTES) * MINUTE

/** Where a dose stands: taken, still to come, due (rung, waiting to be
 * taken), missed, or not counted (already missed when the record began). */
export function statusOf(dose: TimedDose, now: number, log: Log, again: number): Status {
  if (log.taken[dose.key]) return 'taken'
  if (now + EARLY_MS < dose.moment) return 'upcoming'
  const missAt = dose.moment + missAfterMs(again)
  if (missAt <= log.since) return 'untracked'
  if (now >= missAt) return 'missed'
  return 'due'
}

/** How many times a dose should have rung by now: once at its time, then
 * once more every `again` minutes, MAX_AGAIN times at most. */
export function ringsDue(moment: number, now: number, again: number): number {
  if (now + EARLY_MS < moment) return 0
  if (again <= 0) return 1
  return Math.min(MAX_AGAIN + 1, Math.floor((now + EARLY_MS - moment) / (again * MINUTE)) + 1)
}

/** The doses to ring for now: due, and rung fewer times than they should
 * have been. A missed one (the frame was off for hours) never rings. */
export function toRing(doses: TimedDose[], now: number, log: Log, again: number): Record<string, number> {
  const ring: Record<string, number> = {}
  for (const dose of doses) {
    if (statusOf(dose, now, log, again) !== 'due') continue
    const count = ringsDue(dose.moment, now, again)
    if (count > (log.rang[dose.key] || 0)) ring[dose.key] = count
  }
  return ring
}

/** When the next reminder rings for a due dose (null when it has rung its
 * last). */
export function nextRingAt(dose: TimedDose, now: number, again: number): number | null {
  if (again <= 0) return null
  const count = ringsDue(dose.moment, now, again)
  return count <= MAX_AGAIN ? dose.moment + count * again * MINUTE : null
}

/** The next moment something changes: a dose comes, a reminder rings again,
 * a dose goes from due to missed, or the day ends (a new checklist). */
export function nextChange(doses: TimedDose[], now: number, log: Log, again: number): number {
  let next = plusDays(new Date(now), 1).getTime()
  for (const dose of doses) {
    const status = statusOf(dose, now, log, again)
    if (status === 'upcoming') next = Math.min(next, dose.moment)
    if (status !== 'due') continue
    const ring = nextRingAt(dose, now, again)
    if (ring !== null) next = Math.min(next, ring)
    next = Math.min(next, dose.moment + missAfterMs(again))
  }
  return next
}

/** Seconds to sleep until `next`, at least 1 and at most `cap`. */
export const secondsUntil = (next: number, now: number, cap: number) => Math.min(cap, Math.max(1, Math.ceil((next - now) / 1000)))

/** A new record, begun now. */
export const freshLog = (now: number): Log => ({ day: dayKey(new Date(now)), since: now, taken: {}, rang: {}, days: [] })

/** The record kept in state, or a new one: what is not a record is none. */
export function readLog(kept: unknown, now: number): Log {
  let value: any = kept
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch (e) {
      value = null
    }
  }
  if (!value || typeof value !== 'object' || typeof value.day !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value.day)) return freshLog(now)
  const record = (v: any) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
  return {
    day: value.day,
    since: typeof value.since === 'number' ? value.since : 0,
    taken: record(value.taken),
    rang: record(value.rang),
    days: Array.isArray(value.days) ? value.days.filter((d: any) => Array.isArray(d) && typeof d[0] === 'string') : [],
  }
}

/** How a day went: doses taken of those counted. */
export function tally(doses: TimedDose[], now: number, log: Log, again: number) {
  let taken = 0
  let of = 0
  let missed = 0
  let due = 0
  for (const dose of doses) {
    const status = statusOf(dose, now, log, again)
    if (status === 'untracked') continue
    of++
    if (status === 'taken') taken++
    if (status === 'missed') missed++
    if (status === 'due') due++
  }
  return { taken, of, missed, due }
}

/** The record for the day `now` falls on. On a new day the day before goes
 * into the history (its doses as the schedule has them now) and today's
 * checklist starts empty; the history keeps the days the strip shows. A
 * clock set back starts the day again without history. */
export function rollDay(log: Log, meds: Med[], now: number, again: number): Log {
  const today = dayKey(new Date(now))
  if (log.day === today) return log
  let days = log.days
  if (log.day < today) {
    const before = dayOf(log.day)
    // The day before as it ended: whatever was not taken then is missed.
    const { taken, of } = tally(timedDoses(meds, before), plusDays(before, 2).getTime(), log, again)
    days = [...days.filter((d) => d[0] !== log.day), [log.day, taken, of] as [string, number, number]]
  }
  const oldest = dayKey(plusDays(dayOf(today), -STRIP_DAYS))
  days = days.filter((d) => d[0] > oldest && d[0] < today).sort((a, b) => (a[0] < b[0] ? -1 : 1))
  return { day: today, since: log.since, taken: {}, rang: {}, days }
}

/** The strip's days, oldest first, ending today: each its key, its weekday
 * (0 Sunday), and taken of counted, -1 of for a day with no record. */
export function stripDays(log: Log, today: { taken: number; of: number }, now: number) {
  const day = new Date(now)
  const cells: Array<{ key: string; weekday: number; taken: number; of: number; today: boolean }> = []
  for (let back = STRIP_DAYS - 1; back >= 0; back--) {
    const d = plusDays(day, -back)
    const key = dayKey(d)
    const kept = back === 0 ? [key, today.taken, today.of] : log.days.find((entry) => entry[0] === key)
    cells.push({ key, weekday: d.getDay(), taken: kept ? Number(kept[1]) || 0 : 0, of: kept ? Number(kept[2]) || 0 : -1, today: back === 0 })
  }
  return cells
}
