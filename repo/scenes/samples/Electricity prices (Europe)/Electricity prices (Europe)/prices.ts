// The arithmetic of prices: what a slot costs in the unit shown, the bars of
// a chart, each bar's rank in its day, and the cheapest time to run something
// for a few hours. No requests and no drawing here.

import type { Prices } from './energycharts'

export type PriceSettings = { unit: string; addOn: number; vat: number }

// What one kWh (or MWh) costs, from the market's EUR/MWh: the add-on (cents
// a kWh: grid fees, taxes, the supplier's margin) and the VAT on top, as a
// dynamic tariff charges it. With neither, the market price itself.
export function shownPrice(eurMwh: number, s: PriceSettings) {
  const cents = (eurMwh / 10 + (s.addOn || 0)) * (1 + (s.vat || 0) / 100)
  return s.unit === 'mwh' ? cents * 10 : cents
}
export const estimated = (s: PriceSettings) => !!(s.addOn || s.vat)

// A price as text: cents with one decimal, EUR/MWh whole above 100.
export function priceText(value: number | null, unit: string) {
  if (value === null || !Number.isFinite(value)) return '–'
  const digits = unit === 'mwh' && Math.abs(value) >= 100 ? 0 : 1
  const text = Math.abs(value).toFixed(digits)
  return value < 0 && Number(text) !== 0 ? `−${text}` : text
}
export const unitText = (unit: string) => (unit === 'mwh' ? '€/MWh' : 'ct/kWh')

// ---------------------------------------------------------------- time

export function dayStart(ms: number, days = 0) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  if (days) d.setDate(d.getDate() + days)
  return d.getTime()
}
const two = (n: number) => String(n).padStart(2, '0')
export function clock(ms: number) {
  const d = new Date(ms)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export function dayName(ms: number, now: number, short = false) {
  const day = dayStart(ms)
  if (day === dayStart(now)) return 'Today'
  if (day === dayStart(now, 1)) return 'Tomorrow'
  if (day === dayStart(now, -1)) return 'Yesterday'
  const name = DAYS[new Date(ms).getDay()]
  return short ? name.slice(0, 3) : name
}
// How long until `ms`: "in 3 h 20 min", "in 45 min", "now".
export function untilText(ms: number, now: number) {
  const minutes = Math.round((ms - now) / 60000)
  if (minutes <= 0) return 'now'
  if (minutes < 60) return `in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `in ${hours} h ${rest} min` : `in ${hours} h`
}
// The hours given as a length: "2 hours", "90 minutes", "1 hour".
export function lengthText(hours: number) {
  if (hours < 1) return `${Math.round(hours * 60)} minutes`
  if (hours === 1) return '1 hour'
  return `${Math.round(hours * 10) / 10} hours`
}

// A time as people write it into a setting: "18:30", "7", "7:15 pm",
// "tomorrow 07:00", "now". The next such time from `now`, today's even if it
// has passed unless "tomorrow" says so; null for text that is no time.
export function parseTime(text: string, now: number): number | null {
  const words = String(text || '').trim().toLowerCase()
  if (!words) return null
  if (words === 'now') return now
  const tomorrow = /\btomorrow\b/.test(words)
  const found = /(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm)?/.exec(words.replace(/\btomorrow\b/, ''))
  if (!found) return null
  let hours = Number(found[1])
  const minutes = Number(found[2] || 0)
  if (found[3] === 'pm' && hours < 12) hours += 12
  if (found[3] === 'am' && hours === 12) hours = 0
  if (hours > 23 || minutes > 59) return null
  const d = new Date(dayStart(now, tomorrow ? 1 : 0))
  d.setHours(hours, minutes, 0, 0)
  return d.getTime()
}
// The next time of day `text` names after `after` ("07:00": the next 7 in the
// morning), for a "done by".
export function nextTimeOfDay(text: string, after: number): number | null {
  const at = parseTime(String(text || '').replace(/tomorrow/i, ''), after)
  if (at === null) return null
  return at > after ? at : new Date(at).setDate(new Date(at).getDate() + 1)
}

// ---------------------------------------------------------------- slots and bars

// One bar of a chart: from `t` to `end` (ms), its price in the unit shown (the
// average of the slots it holds), the slots' own prices, and its rank among
// the bars of its day (1 the cheapest) of how many.
export type Bar = { t: number; end: number; v: number | null; parts: number[]; day: number; rank: number; of: number; market: number | null }

// How long a slot of the data is, in seconds: 900 for the 15-minute market,
// 3600 for a zone that still trades by the hour.
export function slotSeconds(p: Prices | null) {
  if (!p || p.s.length < 2) return 900
  let step = Infinity
  for (let i = 1; i < p.s.length; i++) step = Math.min(step, p.s[i] - p.s[i - 1])
  return Number.isFinite(step) && step > 0 ? step : 900
}

// The bars of the two days from `day0` (a local midnight): one a slot
// (`step` the data's own) or one an hour. Days are 0 (today) and 1 (tomorrow).
export function barsOf(p: Prices | null, s: PriceSettings, day0: number, hourly: boolean): Bar[] {
  if (!p) return []
  const slot = slotSeconds(p)
  const width = hourly ? Math.max(3600, slot) : slot
  const day1 = dayStart(day0, 1)
  const day2 = dayStart(day0, 2)
  const bars: Bar[] = []
  let open: Bar | null = null
  let sum = 0
  let count = 0
  let marketSum = 0
  const close = () => {
    if (!open) return
    open.v = count ? sum / count : null
    open.market = count ? marketSum / count : null
    bars.push(open)
    open = null
  }
  for (let i = 0; i < p.s.length; i++) {
    const t = p.s[i] * 1000
    if (t < day0 || t >= day2) continue
    const start = t - (((p.s[i] % width) + width) % width) * 1000
    if (!open || open.t !== start) {
      close()
      open = { t: start, end: start + width * 1000, v: null, parts: [], day: start >= day1 ? 1 : 0, rank: 0, of: 0, market: null }
      sum = 0
      count = 0
      marketSum = 0
    }
    const market = p.p[i]
    if (market !== null) {
      const value = shownPrice(market, s)
      open.parts.push(value)
      sum += value
      marketSum += market
      count++
    }
  }
  close()
  for (const day of [0, 1]) {
    const mine = bars.filter((bar) => bar.day === day && bar.v !== null)
    const sorted = mine.map((bar) => bar.v as number).sort((a, b) => a - b)
    for (const bar of mine) {
      bar.rank = sorted.indexOf(bar.v as number) + 1
      bar.of = sorted.length
    }
  }
  return bars
}

// The bar holding `ms`, or -1.
export const barAt = (bars: Bar[], ms: number) => bars.findIndex((bar) => bar.t <= ms && ms < bar.end)

// The lowest, the average and the highest of some bars.
export function statsOf(bars: Bar[]) {
  const values = bars.map((bar) => bar.v).filter((v) => v !== null) as number[]
  if (!values.length) return null
  let lo = values[0]
  let hi = values[0]
  let sum = 0
  for (const v of values) {
    lo = Math.min(lo, v)
    hi = Math.max(hi, v)
    sum += v
  }
  return { lo, hi, avg: sum / values.length, n: values.length }
}

// How cheap a bar is in its day, in words.
export function levelOf(bar: Bar): { word: string; level: number } {
  // The market below zero: what is shown may still be above it, with an
  // add-on and VAT.
  if (bar.market !== null && bar.market < 0) return { word: bar.v !== null && bar.v >= 0 ? 'Market below zero' : 'Below zero', level: -1 }
  if (!bar.of) return { word: '', level: 1 }
  const f = (bar.rank - 1) / Math.max(1, bar.of - 1)
  if (f < 1 / 3) return { word: 'Cheap', level: 0 }
  if (f < 2 / 3) return { word: 'Average', level: 1 }
  return { word: 'Dear', level: 2 }
}
export const ordinal = (n: number) => {
  const tens = n % 100
  const end = tens >= 11 && tens <= 13 ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th'
  return `${n}${end}`
}

// ---------------------------------------------------------------- the best time

// A time to run something: it starts at `t` (now, for one that starts in
// the slot now) and ends at `end`, and its slots cost `avg` on average.
export type Window = { t: number; end: number; avg: number; lo: number; hi: number }

// The cheapest times to run something for `hours`, from now to the end of
// the prices known (or `doneBy`, the latest it may end): the best first,
// then the next best that do not overlap one before, `most` in all.
// The slots from the one now on, in order, as far as they run unbroken, in
// the unit shown.
function ahead(p: Prices, s: PriceSettings, now: number) {
  const slot = slotSeconds(p) * 1000
  const times: number[] = []
  const values: number[] = []
  for (let i = 0; i < p.s.length; i++) {
    const t = p.s[i] * 1000
    if (t + slot <= now) continue
    if (times.length && t !== times[times.length - 1] + slot) break
    const market = p.p[i]
    if (market === null) break
    times.push(t)
    values.push(shownPrice(market, s))
  }
  return { slot, times, values }
}

export function bestWindows(p: Prices | null, s: PriceSettings, now: number, hours: number, doneBy: number | null, most = 4): Window[] {
  if (!p || !p.s.length) return []
  const { slot, times, values } = ahead(p, s, now)
  const need = Math.max(1, Math.round((hours * 3600 * 1000) / slot))
  const found: Window[] = []
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= need) sum -= values[i - need]
    if (i < need - 1) continue
    const first = i - need + 1
    const start = Math.max(now, times[first])
    const end = start === now ? now + need * slot : times[first] + need * slot
    if (doneBy !== null && end > doneBy) continue
    let lo = Infinity
    let hi = -Infinity
    for (let k = first; k <= i; k++) {
      lo = Math.min(lo, values[k])
      hi = Math.max(hi, values[k])
    }
    found.push({ t: start, end, avg: sum / need, lo, hi })
  }
  found.sort((a, b) => a.avg - b.avg || a.t - b.t)
  const picked: Window[] = []
  for (const each of found) {
    if (picked.some((other) => each.t < other.end && other.t < each.end)) continue
    picked.push(each)
    if (picked.length >= most) break
  }
  return picked
}

// What starting now would cost on average for the same length, to compare.
export function startingNow(p: Prices | null, s: PriceSettings, now: number, hours: number): number | null {
  if (!p || !p.s.length) return null
  const { slot, times, values } = ahead(p, s, now)
  const need = Math.max(1, Math.round((hours * 3600 * 1000) / slot))
  if (values.length < need || times[0] > now) return null
  let sum = 0
  for (let k = 0; k < need; k++) sum += values[k]
  return sum / need
}
