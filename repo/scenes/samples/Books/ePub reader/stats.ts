// Reading, counted: the time between page turns (a page left open longer
// than PAGE_MAX counts as PAGE_MAX, one shorter than a second as a flip), per
// book and per day, the pages turned, and how fast you read, in characters a
// second, which is what "time left" is worked out from.

import { isoDate } from './marks'

export const PAGE_MAX = 4 * 60
const DAYS_KEPT = 120
const DEFAULT_SPEED = 17 // characters a second: about 200 words a minute

export function readingSpeed(spot) {
  const v = Number(spot.speed)
  return v > 2 && v < 200 ? v : DEFAULT_SPEED
}

// A page turn (or leaving the book) at `now`, after `chars` characters read
// forward since the last one.
export function countTurn(spot, key, chars, now, forward) {
  const last = spot.last && typeof spot.last === 'object' ? spot.last : null
  spot.last = { key, t: now }
  if (!last || last.key !== key) return 0
  const dt = (now - last.t) / 1000
  if (!(dt >= 1)) return 0
  const secs = Math.min(dt, PAGE_MAX)
  const books = spot.books && typeof spot.books === 'object' ? spot.books : (spot.books = {})
  const place = books[key] || (books[key] = {})
  place.secs = (place.secs || 0) + secs
  if (forward) place.pages = (place.pages || 0) + 1
  if (!place.first) place.first = now
  const days = spot.days && typeof spot.days === 'object' ? spot.days : (spot.days = {})
  const day = isoDate(now)
  days[day] = (days[day] || 0) + secs
  const totals = spot.totals && typeof spot.totals === 'object' ? spot.totals : (spot.totals = {})
  totals.secs = (totals.secs || 0) + secs
  if (forward) totals.pages = (totals.pages || 0) + 1
  // Only a page read at a reading pace says how fast: not a flip, not one
  // left open over lunch.
  if (forward && chars > 200 && dt > 4 && dt < PAGE_MAX) {
    const pace = chars / dt
    spot.speed = Math.round((spot.speed > 0 ? spot.speed * 0.85 + pace * 0.15 : pace) * 100) / 100
  }
  const keys = Object.keys(days).sort()
  for (const old of keys.slice(0, Math.max(0, keys.length - DAYS_KEPT))) delete days[old]
  return secs
}

// Days in a row with reading, up to today (or yesterday, when today has none yet).
export function streak(days, now) {
  let n = 0
  let t = now
  if (!(days[isoDate(t)] > 0)) t -= 86400000
  while (days[isoDate(t)] > 0) {
    n++
    t -= 86400000
  }
  return n
}

// The last `n` days, oldest first: { day, secs, label }.
export function lastDays(days, now, n) {
  const out = []
  for (let i = n - 1; i >= 0; i--) {
    const t = now - i * 86400000
    const d = new Date(t)
    out.push({ day: isoDate(t), secs: days[isoDate(t)] || 0, label: 'SMTWTFS'[d.getDay()] })
  }
  return out
}

export function summary(spot, now) {
  const days = spot.days && typeof spot.days === 'object' ? spot.days : {}
  const books = spot.books && typeof spot.books === 'object' ? spot.books : {}
  const week = lastDays(days, now, 7)
  const keys = Object.keys(books)
  return {
    today: days[isoDate(now)] || 0,
    week,
    weekSecs: week.reduce((a, d) => a + d.secs, 0),
    streak: streak(days, now),
    total: (spot.totals && spot.totals.secs) || 0,
    pages: (spot.totals && spot.totals.pages) || 0,
    finished: keys.filter((k) => books[k].done).length,
    reading: keys.filter((k) => !books[k].done && books[k].f > 0).length,
    wpm: Math.round((readingSpeed(spot) * 60) / 5.7),
    measured: Number(spot.speed) > 0,
  }
}
