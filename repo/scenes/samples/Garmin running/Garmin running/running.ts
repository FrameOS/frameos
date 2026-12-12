// What the scene keeps of your runs on Garmin Connect, how it reads them, and
// the numbers and words it shows.
//
// Every run of the year (and of the last twelve weeks, in January) is kept in
// a few numbers; the last six whole, with their training effect, heart rate
// zones and running form. Garmin's answers are large (a hundred fields a
// run), so only that is kept, in the scene's private disk field.

import { call } from './garmin'
import type { Client, Reply } from './garmin'

// A run in a few numbers: its id, day, meters, seconds and the VO2 max Garmin
// gave with it (0 when it gave none).
export type Run = { i: number; d: string; m: number; s: number; v: number }

// A run whole.
export type Detail = {
  id: number
  name: string
  type: string
  day: string
  clock: string
  meters: number
  secs: number
  climb: number
  hr: number
  maxHr: number
  cadence: number
  // Stride in meters, ground contact in ms, vertical oscillation in cm.
  stride: number
  contact: number
  bounce: number
  power: number
  aerobic: number
  anaerobic: number
  label: string
  load: number
  // Seconds in heart rate zones 1 to 5.
  zones: number[]
  pr: boolean
  vo2: number
}

export type Cache = {
  at: number
  sign?: string
  units: string
  weekStart: string
  profileAt: number
  // When every run of the year was last read.
  fullAt: number
  year: number
  runs: Run[]
  recent: Detail[]
  // VO2 max for running by day, oldest first: [day, value].
  vo2: [string, number][]
  vo2At: number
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
  return saved && typeof saved === 'object' && Array.isArray(saved.runs) ? saved : null
}

// ---------------------------------------------------------------- dates

const pad = (n: number) => String(n).padStart(2, '0')
export const dayOf = (at: number) => {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const dateOf = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d, 12)
}
export const addDays = (day: string, days: number) => {
  const d = dateOf(day)
  d.setDate(d.getDate() + days)
  return dayOf(d.getTime())
}
export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const shortDate = (day: string) => {
  const d = dateOf(day)
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`
}
// The first day of the week `day` is in.
export function weekStart(day: string, first: string) {
  const named = WEEKDAYS.indexOf(first)
  const startDay = named >= 0 ? named : 1
  return addDays(day, -((dateOf(day).getDay() - startDay + 7) % 7))
}
export function whenText(day: string, today: string) {
  if (day === today) return 'Today'
  if (day === addDays(today, -1)) return 'Yesterday'
  if (day > addDays(today, -7) && day < today) {
    const name = WEEKDAYS[dateOf(day).getDay()]
    return name[0].toUpperCase() + name.slice(1)
  }
  return shortDate(day)
}
const clockOfText = (text: string) => {
  const found = /[T ](\d{2}):(\d{2})/.exec(text)
  return found ? `${Number(found[1])}:${found[2]}` : ''
}

// ---------------------------------------------------------------- numbers and words

export const grouped = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
export const miles = (units: string) => units === 'mi' || units === 'statute_us' || units === 'statute_uk'
export const UNIT = (units: string) => (miles(units) ? 1609.344 : 1000)
export function distance(meters: number, units: string) {
  const value = meters / UNIT(units)
  return { value: value >= 100 ? grouped(value) : value.toFixed(1), unit: miles(units) ? 'mi' : 'km' }
}
export const distanceText = (meters: number, units: string) => {
  const d = distance(meters, units)
  return `${d.value} ${d.unit}`
}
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
// Minutes and seconds a kilometer or mile.
export function pace(meters: number, secs: number, units: string) {
  if (!meters || !secs) return '-'
  const per = Math.round((secs / meters) * UNIT(units))
  return `${Math.floor(per / 60)}:${pad(per % 60)}`
}
export const paceUnit = (units: string) => (miles(units) ? '/mi' : '/km')

// Garmin's words for an aerobic training effect, and for the label of a run.
export function effectWord(value: number) {
  if (value >= 5) return 'Overreaching'
  if (value >= 4) return 'Highly improving'
  if (value >= 3) return 'Improving'
  if (value >= 2) return 'Maintaining'
  if (value >= 1) return 'Minor'
  return 'No benefit'
}
const LABELS: Record<string, string> = {
  RECOVERY: 'Recovery',
  AEROBIC_BASE: 'Base',
  TEMPO: 'Tempo',
  LACTATE_THRESHOLD: 'Threshold',
  VO2MAX: 'VO2 max',
  ANAEROBIC_CAPACITY: 'Anaerobic',
  SPEED: 'Sprint',
}
export function labelWord(label: string) {
  if (!label || label === 'UNKNOWN' || label === 'NO_BENEFIT') return ''
  if (LABELS[label]) return LABELS[label]
  const words = label.toLowerCase().replace(/_/g, ' ')
  return words[0].toUpperCase() + words.slice(1)
}

// The race times a VO2 max suggests, by Jack Daniels' and Jimmy Gilbert's
// formula (the oxygen a pace costs, and the share of VO2 max a runner holds
// for that long): an estimate, not Garmin's race predictor, which the API
// does not give.
const cost = (metersAMinute: number) => -4.6 + 0.182258 * metersAMinute + 0.000104 * metersAMinute * metersAMinute
const held = (minutes: number) => 0.8 + 0.1894393 * Math.exp(-0.012778 * minutes) + 0.2989558 * Math.exp(-0.1932605 * minutes)
export function raceTime(vo2max: number, meters: number) {
  if (!(vo2max > 0) || !(meters > 0)) return 0
  let fast = meters / 1000
  let slow = (meters / 1000) * 20
  for (let i = 0; i < 60; i++) {
    const minutes = (fast + slow) / 2
    if (cost(meters / minutes) > vo2max * held(minutes)) fast = minutes
    else slow = minutes
  }
  return Math.round(((fast + slow) / 2) * 60)
}
export const RACES: [string, number][] = [['5K', 5000], ['10K', 10000], ['Half', 21097.5], ['Marathon', 42195]]

// ---------------------------------------------------------------- weeks and the year

export type Week = { start: string; m: number; s: number; count: number }

export function weeksOf(runs: Run[], today: string, first: string, count: number): Week[] {
  const weeks: Week[] = []
  const thisWeek = weekStart(today, first)
  for (let i = count - 1; i >= 0; i--) weeks.push({ start: addDays(thisWeek, -7 * i), m: 0, s: 0, count: 0 })
  for (const run of runs) {
    for (let i = weeks.length - 1; i >= 0; i--) {
      if (run.d >= weeks[i].start) {
        if (run.d < addDays(weeks[i].start, 7)) {
          weeks[i].m += run.m
          weeks[i].s += run.s
          weeks[i].count++
        }
        break
      }
    }
  }
  return weeks
}

export function yearOf(runs: Run[], year: number) {
  const mine = runs.filter((run) => run.d.slice(0, 4) === String(year))
  return {
    count: mine.length,
    m: mine.reduce((sum, run) => sum + run.m, 0),
    s: mine.reduce((sum, run) => sum + run.s, 0),
    longest: mine.reduce((most, run) => Math.max(most, run.m), 0),
  }
}

// ---------------------------------------------------------------- reading Garmin's answers

const num = (value: any) => (typeof value === 'number' && isFinite(value) ? value : Number(value) || 0)

export function slimRun(raw: any): Run {
  return {
    i: num(raw?.activityId),
    d: String(raw?.startTimeLocal || '').slice(0, 10),
    m: Math.round(num(raw?.distance)),
    s: Math.round(num(raw?.duration)),
    v: Math.round(num(raw?.vO2MaxValue) * 10) / 10,
  }
}

export function slimDetail(raw: any): Detail {
  const start = String(raw?.startTimeLocal || '')
  return {
    id: num(raw?.activityId),
    name: String(raw?.activityName || ''),
    type: String(raw?.activityType?.typeKey || 'running'),
    day: start.slice(0, 10),
    clock: clockOfText(start),
    meters: Math.round(num(raw?.distance) * 10) / 10,
    secs: Math.round(num(raw?.duration) * 10) / 10,
    climb: Math.round(num(raw?.elevationGain)),
    hr: Math.round(num(raw?.averageHR)),
    maxHr: Math.round(num(raw?.maxHR)),
    cadence: Math.round(num(raw?.averageRunningCadenceInStepsPerMinute)),
    stride: Math.round(num(raw?.avgStrideLength)) / 100,
    contact: Math.round(num(raw?.avgGroundContactTime)),
    bounce: Math.round(num(raw?.avgVerticalOscillation) * 10) / 10,
    power: Math.round(num(raw?.avgPower)),
    aerobic: Math.round(num(raw?.aerobicTrainingEffect) * 10) / 10,
    anaerobic: Math.round(num(raw?.anaerobicTrainingEffect) * 10) / 10,
    label: String(raw?.trainingEffectLabel || ''),
    load: Math.round(num(raw?.activityTrainingLoad)),
    zones: [1, 2, 3, 4, 5].map((n) => Math.round(num(raw?.[`hrTimeInZone_${n}`]))),
    pr: raw?.isPR === true,
    vo2: Math.round(num(raw?.vO2MaxValue) * 10) / 10,
  }
}

// ---------------------------------------------------------------- one read

const PAGE = 25
const FULL_MS = 12 * 3600 * 1000
const VO2_MS = 12 * 3600 * 1000
export const WEEKS = 12
const RUNS = '/activitylist-service/activities/search/activities?activityType=running'

export type Read = { cache: Cache | null; problem: string; keyBad?: boolean }

// The newest first, one of each id.
function merged(runs: Run[], details: Detail[], fresh: any[], from: string) {
  const byId: Record<string, Run> = {}
  for (const run of runs) if (run.d >= from) byId[run.i] = run
  for (const raw of fresh) {
    const run = slimRun(raw)
    if (run.i && run.d >= from) byId[run.i] = run
  }
  const kept = Object.keys(byId).map((id) => byId[id]).sort((a, b) => (a.d === b.d ? b.i - a.i : a.d < b.d ? 1 : -1))
  const detailById: Record<string, Detail> = {}
  for (const detail of details) detailById[detail.id] = detail
  for (const raw of fresh) {
    const detail = slimDetail(raw)
    if (detail.id) detailById[detail.id] = detail
  }
  const recent = kept.slice(0, 6).map((run) => detailById[run.i]).filter(Boolean)
  return { runs: kept, recent }
}

export function refresh(client: Client, old: Cache | null, now: number): Read {
  const today = dayOf(now)
  const year = new Date(now).getFullYear()
  const cache: Cache = old
    ? { ...old }
    : { at: 0, units: 'metric', weekStart: 'monday', profileAt: 0, fullAt: 0, year, runs: [], recent: [], vo2: [], vo2At: 0 }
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

  // Every run since January (or twelve weeks back, whichever is earlier):
  // all of them twice a day and at a new year, the newest in between.
  const from = [`${year}-01-01`, addDays(weekStart(today, cache.weekStart), -7 * (WEEKS - 1))].sort()[0]
  const full = !old || now - cache.fullAt >= FULL_MS || cache.year !== year || old.fullAt > now
  const before = cache.runs[0]?.i || 0
  if (full) {
    const fresh: any[] = []
    for (let page = 0; page < 24; page++) {
      const reply = call(client, `${RUNS}&startDate=${from}&endDate=${today}&start=${page * PAGE}&limit=${PAGE}`)
      if (reply.status !== 200 && reply.status !== 204) return failed(reply)
      const list = Array.isArray(reply.data) ? reply.data : []
      for (const raw of list) fresh.push(raw)
      if (list.length < PAGE) break
    }
    const next = merged([], cache.recent, fresh, from)
    cache.runs = next.runs
    cache.recent = next.recent
    cache.fullAt = now
    cache.year = year
  } else {
    const since = cache.runs[0]?.d || from
    const reply = call(client, `${RUNS}&startDate=${since}&endDate=${today}&start=0&limit=20`)
    if (reply.status !== 200 && reply.status !== 204) return failed(reply)
    const next = merged(cache.runs, cache.recent, Array.isArray(reply.data) ? reply.data : [], from)
    cache.runs = next.runs
    cache.recent = next.recent
  }

  // VO2 max for running over half a year, twice a day and after a new run.
  if (!old || now - cache.vo2At >= VO2_MS || (cache.runs[0]?.i || 0) !== before || old.vo2At > now) {
    const reply = call(client, `/metrics-service/metrics/maxmet/daily/${addDays(today, -182)}/${today}`)
    if (reply.status === 200 || reply.status === 204) {
      const days: [string, number][] = []
      for (const entry of Array.isArray(reply.data) ? reply.data : []) {
        const generic = entry?.generic
        const value = num(generic?.vo2MaxPreciseValue) || num(generic?.vo2MaxValue)
        if (generic?.calendarDate && value > 0) days.push([String(generic.calendarDate), Math.round(value * 10) / 10])
      }
      days.sort((a, b) => (a[0] < b[0] ? -1 : 1))
      cache.vo2 = days
      cache.vo2At = now
    } else if (reply.status === 401 || reply.status === 429) return failed(reply)
  }

  cache.at = now
  return { cache, problem: '' }
}

// VO2 max now and a while back: Garmin's daily values, else the runs'.
export function vo2Of(cache: Cache, today: string) {
  const points: [string, number][] = cache.vo2.length
    ? cache.vo2.filter((p) => p[0] <= today)
    : cache.runs.filter((run) => run.v > 0).map((run) => [run.d, run.v] as [string, number]).reverse()
  const latest = points.length ? points[points.length - 1][1] : 0
  const monthAgo = addDays(today, -28)
  const earlier = points.filter((p) => p[0] <= monthAgo)
  return { points, latest, change: earlier.length ? Math.round((latest - earlier[earlier.length - 1][1]) * 10) / 10 : 0 }
}
