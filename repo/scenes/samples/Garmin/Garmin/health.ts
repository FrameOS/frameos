// What the scene keeps of Garmin Connect, how it reads it, and the words and
// numbers it shows. Only what is drawn is kept: Garmin's answers are large
// (an activity alone has a hundred fields), and the last read stays on the
// frame's disk.

import { call } from './garmin'
import type { Client, Reply } from './garmin'

// One day of the last seven (/usersummary-service/v2/dailysummaries).
export type Day = {
  date: string
  steps: number
  stepGoal: number
  meters: number
  floors: number
  kcal: number
  rhr: number
  stress: number
  // The day's stress as shares of the measured time: rest, low, medium, high.
  shares: number[]
  // Body Battery: the latest, the day's highest and lowest, charged and drained.
  bb: number
  bbHigh: number
  bbLow: number
  charged: number
  drained: number
  moderate: number
  vigorous: number
  imGoal: number
  // The newest watch data of the day, on the wall clock ("10:42"), or ''.
  until: string
}

// One night (/sleep-service/sleep/dailySleepSummariesByDate): its length and
// stages in seconds, the score and Garmin's word for it, bedtime and waking
// on the wall clock.
export type Night = {
  date: string
  secs: number
  deep: number
  light: number
  rem: number
  awake: number
  score: number
  quality: string
  from: string
  to: string
}

// Heart rate variability (/hrv-service/hrv/daily): last night's average, the
// week's, Garmin's status and the balanced range of the person's baseline.
export type Hrv = { date: string; night: number; week: number; status: string; low: number; high: number }

// A recent activity (/activitylist-service/activities/search/activities).
export type Act = { id: number; name: string; type: string; day: string; clock: string; meters: number; secs: number; hr: number; kcal: number }

export type Cache = {
  at: number
  sign?: string
  units: string
  weekStart: string
  profileAt: number
  days: Day[]
  nights: Night[]
  hrv: Hrv[]
  hrvNone?: boolean
  deepAt: number
  // Body Battery over the last day: [minutes since the epoch, level].
  curve: number[][]
  acts: Act[]
}

export function readCache(app): Cache | null {
  let saved = app.state.cache
  if (typeof saved === 'string') {
    try {
      saved = saved ? JSON.parse(saved) : null
    } catch (e) {
      saved = null
    }
  }
  return saved && typeof saved === 'object' && Array.isArray(saved.days) ? saved : null
}

// ---------------------------------------------------------------- dates

const pad = (n: number) => String(n).padStart(2, '0')
export const dayOf = (at: number) => {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
export function addDays(day: string, days: number) {
  const [y, m, d] = day.split('-').map(Number)
  return dayOf(new Date(y, m - 1, d + days, 12).getTime())
}
const dateOf = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d, 12)
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
export const weekdayOf = (day: string) => WEEKDAYS[dateOf(day).getDay()]
export const letterOf = (day: string) => weekdayOf(day)[0]
export const longDate = (day: string) => {
  const d = dateOf(day)
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`
}
export const shortDate = (day: string) => {
  const d = dateOf(day)
  return `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}`
}
export function whenText(day: string, today: string) {
  if (day === today) return 'Today'
  if (day === addDays(today, -1)) return 'Yesterday'
  if (day > addDays(today, -7) && day < today) return weekdayOf(day)
  return shortDate(day)
}

// A wall-clock time from Garmin: a "local" timestamp in milliseconds (the
// local time written as if it were UTC), or "2026-11-28T06:48:00.0".
export function wallClock(value: any) {
  if (typeof value === 'number' && value > 0) {
    const d = new Date(value)
    return `${d.getUTCHours()}:${pad(d.getUTCMinutes())}`
  }
  const found = /[T ](\d{2}):(\d{2})/.exec(String(value || ''))
  return found ? `${Number(found[1])}:${found[2]}` : ''
}

// A moment from Garmin: milliseconds, or a GMT time without its "Z".
export function momentOf(value: any) {
  if (typeof value === 'number') return value
  const text = String(value || '')
  if (/^\d{10,}$/.test(text)) return Number(text)
  const found = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(text)
  if (!found) return 0
  const [, y, mo, d, h, mi, s] = found
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s || 0))
}

// ---------------------------------------------------------------- words and numbers

export const grouped = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
export function hours(secs: number) {
  const m = Math.round(secs / 60)
  return m >= 60 ? `${Math.floor(m / 60)}h ${pad(m % 60)}m` : `${m}m`
}
export function stopwatch(secs: number) {
  const s = Math.round(secs)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`
}
export const miles = (units: string) => units === 'statute_us' || units === 'statute_uk'
export function distanceText(meters: number, units: string) {
  const value = miles(units) ? meters / 1609.344 : meters / 1000
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${miles(units) ? 'mi' : 'km'}`
}

// Garmin's own bands: Body Battery 76 and up is high, stress 0 to 25 is rest.
export const batteryWord = (level: number) => (level >= 76 ? 'High' : level >= 51 ? 'Medium' : level >= 26 ? 'Low' : 'Very low')
export const stressWord = (level: number) => (level <= 0 ? 'No data' : level <= 25 ? 'Resting' : level <= 50 ? 'Low' : level <= 75 ? 'Medium' : 'High')
const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1).toLowerCase() : '')
export const sleepWord = (quality: string) => capital(String(quality || '').replace(/_/g, ' '))
export const HRV_WORDS: Record<string, string> = { BALANCED: 'Balanced', UNBALANCED: 'Unbalanced', LOW: 'Low', POOR: 'Poor', NONE: 'No status yet', INVALID: 'No status yet' }

// The kind of an activity, for its icon.
export function kindOf(type: string) {
  const t = String(type || '')
  if (/run/.test(t)) return 'run'
  if (/cycl|bik|ride|bmx/.test(t)) return 'ride'
  if (/swim/.test(t)) return 'swim'
  if (/walk|hik|mountaineer/.test(t)) return 'walk'
  if (/strength|fitness_equipment|hiit|indoor_cardio/.test(t)) return 'strength'
  return 'pulse'
}

// Intensity minutes count as Garmin counts them: vigorous ones twice, from the
// first day of the week in the person's Garmin profile.
export function weekMinutes(days: Day[], today: string, weekStart: string) {
  const named = WEEKDAYS.findIndex((name) => name.toLowerCase() === weekStart)
  const startDay = named >= 0 ? named : 1
  const back = (dateOf(today).getDay() - startDay + 7) % 7
  const from = addDays(today, -back)
  const mine = days.filter((day) => day.date >= from && day.date <= today)
  return {
    minutes: mine.reduce((sum, day) => sum + day.moderate + 2 * day.vigorous, 0),
    goal: (days.find((day) => day.date === today) || days[days.length - 1])?.imGoal || 150,
  }
}

// ---------------------------------------------------------------- reading Garmin's answers

const num = (value: any) => (typeof value === 'number' && isFinite(value) ? value : Number(value) || 0)

export function slimDay(raw: any): Day {
  const steps = raw?.movement?.steps || {}
  const bb = raw?.bodyBattery || {}
  const im = raw?.intensityMinutes || {}
  const stress = raw?.stress || {}
  const parts = [stress.restProportion, stress.lowStressProportion, stress.mediumStressProportion, stress.highStressProportion].map(num)
  const sum = parts.reduce((a, b) => a + b, 0)
  return {
    date: String(raw?.calendarDate || ''),
    steps: num(steps.value),
    stepGoal: num(steps.goal),
    meters: num(steps.distanceInMeters),
    floors: num(raw?.movement?.floorsAscended?.value),
    kcal: num(raw?.calories?.burnedActive),
    rhr: num(raw?.heartRate?.restingValue),
    stress: num(stress.avgLevel),
    shares: sum > 0 ? parts.map((part) => Math.round((part / sum) * 1000) / 1000) : [],
    bb: num(bb.latestValue),
    bbHigh: num(bb.maxValue),
    bbLow: num(bb.minValue),
    charged: num(bb.chargedValue),
    drained: num(bb.drainedValue),
    moderate: num(im.moderate),
    vigorous: num(im.vigorous),
    imGoal: num(im.goal),
    until: wallClock(raw?.wellnessChronology?.endTimestampLocal),
  }
}

export function slimNight(raw: any): Night {
  const overall = raw?.sleepScores?.overall || {}
  return {
    date: String(raw?.calendarDate || ''),
    secs: num(raw?.sleepTimeSeconds),
    deep: num(raw?.deepSleepSeconds),
    light: num(raw?.lightSleepSeconds),
    rem: num(raw?.remSleepSeconds),
    awake: num(raw?.awakeSleepSeconds),
    score: num(overall.value),
    quality: String(overall.qualifierKey || ''),
    from: wallClock(raw?.sleepStartTimestampLocal),
    to: wallClock(raw?.sleepEndTimestampLocal),
  }
}

export function slimHrv(raw: any): Hrv {
  return {
    date: String(raw?.calendarDate || ''),
    night: num(raw?.lastNightAvg),
    week: num(raw?.weeklyAvg),
    status: String(raw?.status || 'NONE'),
    low: num(raw?.baseline?.balancedLow),
    high: num(raw?.baseline?.balancedUpper),
  }
}

export function slimAct(raw: any): Act {
  const start = String(raw?.startTimeLocal || '')
  return {
    id: num(raw?.activityId),
    name: String(raw?.activityName || ''),
    type: String(raw?.activityType?.typeKey || ''),
    day: start.slice(0, 10),
    clock: wallClock(start),
    meters: num(raw?.distance),
    secs: num(raw?.duration || raw?.movingDuration),
    hr: Math.round(num(raw?.averageHR)),
    kcal: Math.round(num(raw?.calories)),
  }
}

// The Body Battery readings of the reports, as [minute, level], the columns
// found by their descriptors (timestamp, bodyBatteryLevel), oldest first, one
// a quarter of an hour at most.
export function curveOf(reports: any, since: number) {
  const points: number[][] = []
  for (const report of Array.isArray(reports) ? reports : []) {
    const rows = Array.isArray(report?.bodyBatteryValuesArray) ? report.bodyBatteryValuesArray : []
    let at = 0
    let level = 1
    for (const d of Array.isArray(report?.bodyBatteryValueDescriptorDTOList) ? report.bodyBatteryValueDescriptorDTOList : []) {
      if (d?.bodyBatteryValueDescriptorKey === 'timestamp') at = num(d.bodyBatteryValueDescriptorIndex)
      if (d?.bodyBatteryValueDescriptorKey === 'bodyBatteryLevel') level = num(d.bodyBatteryValueDescriptorIndex)
    }
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const when = momentOf(row[at])
      const value = row[level]
      if (!when || when < since || typeof value !== 'number') continue
      points.push([Math.round(when / 60000), Math.max(0, Math.min(100, Math.round(value)))])
    }
  }
  points.sort((a, b) => a[0] - b[0])
  const kept: number[][] = []
  for (const point of points) {
    const last = kept[kept.length - 1]
    if (last && point[0] - last[0] < 15) {
      // Keep the one furthest from the last kept but one, so peaks stay.
      const before = kept[kept.length - 2]
      if (before && Math.abs(point[1] - before[1]) > Math.abs(last[1] - before[1])) kept[kept.length - 1] = point
      continue
    }
    kept.push(point)
  }
  return kept
}

// ---------------------------------------------------------------- one read

// Sleep and HRV change once a night: read on every read until last night is
// in, then every three hours (a late sync, a nap).
const DEEP_MS = 3 * 3600 * 1000

export type Read = { cache: Cache | null; problem: string; keyBad?: boolean }

export function refresh(client: Client, old: Cache | null, now: number): Read {
  const today = dayOf(now)
  const weekAgo = addDays(today, -6)
  const cache: Cache = old
    ? { ...old }
    : { at: 0, units: 'metric', weekStart: 'monday', profileAt: 0, days: [], nights: [], hrv: [], deepAt: 0, curve: [], acts: [] }
  const failed = (reply: Reply): Read => ({ cache: old, problem: reply.error || 'Garmin did not answer.', keyBad: client.keyBad })

  // The units and the first day of the week, once a day.
  if (now - cache.profileAt > 24 * 3600 * 1000) {
    const profile = call(client, '/userprofile-service/userprofile/settings')
    if (profile.status === 200 && profile.data) {
      cache.units = String(profile.data.measurementSystem || cache.units || 'metric')
      const first = profile.data.firstDayOfWeek
      cache.weekStart = String((first && typeof first === 'object' ? first.dayName : first) || 'monday').toLowerCase()
      cache.profileAt = now
    } else if (profile.status === 401 || profile.status === 429) return failed(profile)
  }

  const days = call(client, `/usersummary-service/v2/dailysummaries?startDate=${weekAgo}&endDate=${today}`)
  if (days.status !== 200 && days.status !== 204) return failed(days)
  cache.days = (Array.isArray(days.data?.data) ? days.data.data : []).map(slimDay).filter((day) => day.date).sort((a, b) => (a.date < b.date ? -1 : 1))

  // The last day of Body Battery, in quarter-hour intervals.
  const since = now - 24 * 3600 * 1000
  const battery = call(client, `/wellness-service/wellness/bodyBattery/reports/daily?startDate=${dayOf(since)}&endDate=${today}&chunks=96`)
  if (battery.status === 200 || battery.status === 204) cache.curve = curveOf(battery.data, since)
  else if (battery.status === 401 || battery.status === 429) return failed(battery)

  const lastNight = cache.nights.find((night) => night.date === today)
  if (!old || !lastNight || !lastNight.secs || now - cache.deepAt >= DEEP_MS || old.deepAt > now) {
    const sleep = call(client, `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${weekAgo}&endDate=${today}`)
    if (sleep.status === 200 || sleep.status === 204) {
      cache.nights = (Array.isArray(sleep.data) ? sleep.data : []).map(slimNight).filter((night) => night.date).sort((a, b) => (a.date < b.date ? -1 : 1))
      const hrv = call(client, `/hrv-service/hrv/daily/${weekAgo}/${today}`)
      if (hrv.status === 200 || hrv.status === 204) {
        const list = Array.isArray(hrv.data?.hrvSummaries) ? hrv.data.hrvSummaries : []
        cache.hrv = list.map(slimHrv).filter((h) => h.date).sort((a, b) => (a.date < b.date ? -1 : 1))
        // A watch that does not measure HRV: say so instead of waiting for it.
        cache.hrvNone = hrv.status === 204 || !cache.hrv.some((h) => h.night || h.week)
      } else if (hrv.status === 401 || hrv.status === 429) return failed(hrv)
      cache.deepAt = now
    } else if (sleep.status === 401 || sleep.status === 429) return failed(sleep)
  }

  const acts = call(client, '/activitylist-service/activities/search/activities?start=0&limit=5')
  if (acts.status === 200 || acts.status === 204) cache.acts = (Array.isArray(acts.data) ? acts.data : []).map(slimAct).filter((act) => act.id)
  else if (acts.status === 401 || acts.status === 429) return failed(acts)

  cache.at = now
  return { cache, problem: '' }
}
