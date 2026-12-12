// The training on the frame: what is kept of it, how it is read from Strava,
// and the weeks, totals and words worked out from it.
//
// The last good read is scene state, kept on the frame's disk (the private
// `cache` field), so a frame that restarts without a network, or whose
// sign-in ran out, still shows it under the problem. Only what is drawn is
// kept: each activity of the last eight weeks as a few numbers and its name,
// and the year's totals per sport.
import { call } from './strava'
import type { Athlete, Client } from './strava'

// One activity: its id, name, sport (Strava's sport_type), when it started
// (`u` seconds since 1970; `day` the date where it was done), distance in
// meters, moving time in seconds, climb in meters.
export type Activity = { id: number; name: string; sport: string; u: number; day: string; d: number; t: number; e: number }
export type Total = { count: number; d: number; t: number; e: number }
export type Cache = {
  at: number
  // When every activity of the window was last read, and the stats.
  full: number
  statsAt: number
  athlete: Athlete
  year: number
  ytd: Record<string, Total>
  acts: Activity[]
  // The sign-in it was read with.
  sign?: string
}

export const WEEKS = 8
const FULL_EVERY_MS = 6 * 3600 * 1000
const STATS_EVERY_MS = 6 * 3600 * 1000
const KEEP = 200
const NAME_MAX = 80

export function readCache(app): Cache | null {
  let kept = app.state.cache
  if (typeof kept === 'string') {
    try {
      kept = kept ? JSON.parse(kept) : null
    } catch (e) {
      kept = null
    }
  }
  return kept && typeof kept === 'object' && Array.isArray(kept.acts) ? kept : null
}

// ---------------------------------------------------------------- sports

export type Sport = 'run' | 'ride' | 'swim'
// Strava's sport types, by the sport the scene shows.
const SPORTS: Record<Sport, string[]> = {
  run: ['Run', 'TrailRun', 'VirtualRun'],
  ride: ['Ride', 'MountainBikeRide', 'GravelRide', 'EBikeRide', 'EMountainBikeRide', 'VirtualRide', 'Velomobile', 'Handcycle'],
  swim: ['Swim'],
}
export const sportOf = (value: any): Sport => (value === 'ride' || value === 'swim' ? value : 'run')
export const isSport = (activity: Activity, sport: Sport) => SPORTS[sport].includes(activity.sport)
export const NOUNS: Record<Sport, [string, string]> = { run: ['run', 'runs'], ride: ['ride', 'rides'], swim: ['swim', 'swims'] }
export const TITLES: Record<Sport, string> = { run: 'Running', ride: 'Cycling', swim: 'Swimming' }

// ---------------------------------------------------------------- reading

// "2026-11-27T07:15:09Z" (Strava's start_date_local: the local time, though
// it says Z): the date as it was where the activity was done.
const dayOf = (text: any) => (typeof text === 'string' && /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : '')

export function slimActivities(data: any): Activity[] {
  const items = Array.isArray(data) ? data : []
  return items
    .filter((item) => item && item.id && item.start_date)
    .map((item) => ({
      id: Number(item.id),
      name: String(item.name || '').slice(0, NAME_MAX),
      sport: String(item.sport_type || item.type || ''),
      u: Math.round(Date.parse(String(item.start_date)) / 1000) || 0,
      day: dayOf(item.start_date_local) || dayOf(item.start_date),
      d: Math.round(Number(item.distance) || 0),
      t: Math.round(Number(item.moving_time) || 0),
      e: Math.round(Number(item.total_elevation_gain) || 0),
    }))
}

const total = (stats: any): Total => ({
  count: Number(stats?.count) || 0,
  d: Number(stats?.distance) || 0,
  t: Number(stats?.moving_time) || 0,
  e: Number(stats?.elevation_gain) || 0,
})
export const slimStats = (data: any): Record<string, Total> => ({
  run: total(data?.ytd_run_totals),
  ride: total(data?.ytd_ride_totals),
  swim: total(data?.ytd_swim_totals),
})

// The first day of the week holding `day`, and of the window of weeks.
export const dayNumber = (day: string) => Math.round(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) / 86400000)
export const dayText = (n: number) => new Date(n * 86400000).toISOString().slice(0, 10)
export function weekStart(day: string, sunday: boolean) {
  const n = dayNumber(day)
  const weekday = (n + 4) % 7 // 0 Sunday
  return n - (sunday ? weekday : (weekday + 6) % 7)
}
export function todayOf(now: number) {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
// Local midnight of the window's first day, in seconds since 1970: Strava's `after`.
function windowAfter(now: number, sunday: boolean) {
  const first = weekStart(todayOf(now), sunday) - 7 * (WEEKS - 1) - 1
  const day = dayText(first)
  return Math.floor(new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))).getTime() / 1000)
}

export type Read = { cache: Cache | null; problem: string }

// Reads what changed since the last read: every activity of the window now
// and then (an edit or a delete shows then), else only the ones after the
// newest kept, and the year's totals when there is something new. A failure
// keeps what was kept and says why.
export function refresh(client: Client, kept: Cache | null, athlete: Athlete | undefined, sunday: boolean): Read {
  const now = Date.now()
  let who = athlete
  if (!who || !who.id) {
    const me = call(client, '/athlete')
    if (me.status !== 200) return { cache: kept, problem: me.error || `HTTP ${me.status}` }
    who = { id: Number(me.data?.id), name: String(me.data?.firstname || ''), units: me.data?.measurement_preference }
  }
  // A day more than the window, so a change of the first day of the week needs no new read.
  const after = windowAfter(now, sunday)
  const full = !kept || now - kept.full > FULL_EVERY_MS || kept.athlete?.id !== who.id
  const newest = !full && kept!.acts.length ? kept!.acts[0].u : 0
  const from = full ? after : Math.max(after, newest - 1)
  const perPage = client.app.frame?.embedded ? 30 : 100
  const pages = Math.ceil(KEEP / perPage)
  let found: Activity[] = []
  for (let page = 1; page <= pages; page++) {
    const reply = call(client, `/athlete/activities?after=${from}&per_page=${perPage}&page=${page}`)
    if (reply.status !== 200) return { cache: kept, problem: reply.error || `HTTP ${reply.status}` }
    const slim = slimActivities(reply.data)
    found = found.concat(slim)
    if (slim.length < perPage) break
  }
  const known: Record<string, boolean> = {}
  const acts = (full ? found : found.concat(kept!.acts))
    .filter((act) => (known[act.id] ? false : (known[act.id] = true)))
    .filter((act) => act.u >= after)
    .sort((a, b) => b.u - a.u)
    .slice(0, KEEP)
  const added = full || acts.some((act) => act.u > newest)
  const year = new Date(now).getFullYear()
  let ytd = kept?.ytd || null
  let statsAt = kept?.statsAt || 0
  if (!ytd || added || now - statsAt > STATS_EVERY_MS || kept?.year !== year) {
    const stats = call(client, `/athletes/${who.id}/stats`)
    if (stats.status === 200) {
      ytd = slimStats(stats.data)
      statsAt = now
    } else if (!ytd) {
      return { cache: kept, problem: stats.error || `HTTP ${stats.status}` }
    }
  }
  return {
    cache: { at: now, full: full ? now : kept!.full, statsAt, athlete: who, year, ytd: ytd!, acts },
    problem: '',
  }
}

// ---------------------------------------------------------------- the weeks

export type Week = { start: number; d: number; t: number; e: number; count: number }

// The last eight weeks of the sport, oldest first; the last is this week.
export function weeksOf(acts: Activity[], sport: Sport, today: string, sunday: boolean): Week[] {
  const thisWeek = weekStart(today, sunday)
  const weeks: Week[] = []
  for (let i = WEEKS - 1; i >= 0; i--) weeks.push({ start: thisWeek - 7 * i, d: 0, t: 0, e: 0, count: 0 })
  for (const act of acts) {
    if (!isSport(act, sport) || !act.day) continue
    const at = Math.floor((weekStart(act.day, sunday) - weeks[0].start) / 7)
    if (at < 0 || at >= WEEKS) continue
    weeks[at].d += act.d
    weeks[at].t += act.t
    weeks[at].e += act.e
    weeks[at].count++
  }
  return weeks
}

// ---------------------------------------------------------------- words

export type Units = 'km' | 'mi'
export const METERS: Record<Units, number> = { km: 1000, mi: 1609.344 }

// A distance: kilometers or miles with a decimal; a swim in meters or yards.
export function distance(meters: number, units: Units, swim = false): { value: string; unit: string } {
  if (swim) {
    const yards = units === 'mi'
    return { value: grouped(Math.round(yards ? meters / 0.9144 : meters)), unit: yards ? 'yd' : 'm' }
  }
  const n = meters / METERS[units]
  const value = n >= 1000 ? grouped(Math.round(n)) : n >= 100 ? String(Math.round(n)) : n > 0 ? n.toFixed(1) : '0'
  return { value, unit: units }
}
// `round`: a goal, whose 30.0 km is 30 km.
export const distanceText = (meters: number, units: Units, swim = false, round = false) => {
  const { value, unit } = distance(meters, units, swim)
  return `${round ? value.replace(/\.0$/, '') : value} ${unit}`
}
export const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

// 42:10, 1:42:10.
export function clock(seconds: number) {
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rest = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`
}
// 71h 20m, 45m.
export function hours(seconds: number) {
  const m = Math.round(Math.max(0, seconds) / 60)
  const h = Math.floor(m / 60)
  return h ? (m % 60 ? `${grouped(h)}h ${m % 60}m` : `${grouped(h)}h`) : `${m}m`
}

// How fast, as a runner, a rider or a swimmer says it: 5:01 /km, 27.4 km/h,
// 1:52 /100m.
export function pace(act: Activity, units: Units): string {
  if (!act.d || !act.t) return ''
  if (SPORTS.ride.includes(act.sport)) {
    const speed = act.d / METERS[units] / (act.t / 3600)
    return `${speed.toFixed(1)} ${units === 'mi' ? 'mph' : 'km/h'}`
  }
  if (act.sport === 'Swim') {
    const per = units === 'mi' ? 91.44 : 100
    return `${clock(act.t / (act.d / per))} /100${units === 'mi' ? 'yd' : 'm'}`
  }
  return `${clock(act.t / (act.d / METERS[units]))} /${units}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// Nov 23 for a day number.
export const shortDate = (n: number) => {
  const day = dayText(n)
  return `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`
}
// Today, Yesterday, a weekday within the week, else Nov 21.
export function whenText(day: string, today: string) {
  if (!day) return ''
  const ago = dayNumber(today) - dayNumber(day)
  if (ago === 0) return 'Today'
  if (ago === 1) return 'Yesterday'
  if (ago > 1 && ago < 7) return DAYS[(dayNumber(day) + 4) % 7]
  return shortDate(dayNumber(day))
}
