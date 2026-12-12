// Quotes for the watchlist, from one of two sources, read into one shape:
//
// - Yahoo Finance's chart data (query1.finance.yahoo.com/v8/finance/chart),
//   what the yahoo.com pages draw from: no account and no key. One request a
//   symbol, about 2 KB: the price, the change since the previous close, when
//   the market opens and closes, and the closes for the chart.
// - Twelve Data (api.twelvedata.com), with a free API key: a quote a symbol
//   at every update, and its closes for the chart now and then.
//
// The last good data of every symbol is kept in the scene's private `quotes`
// field (on disk): an update that fails keeps what was there and says why.

import { tidyName } from './format'

export type Item = {
  /** As the symbols field names it. */
  symbol: string
  name: string
  currency: string
  exchange: string
  price: number
  /** Since the previous close. */
  change: number
  pct: number
  decimals: number
  /** When the price is from (ms). */
  time: number
  /** The chart, oldest first, ending at the price. */
  closes: number[]
  /** When the chart starts and ends (ms). */
  from: number
  to: number
  /** Yahoo: the trading day it knows, [pre-market, open, close, after hours end] (ms). */
  session?: number[]
  /** Trades around the clock (crypto). */
  always?: boolean
  /** Twelve Data: whether the market was open when it answered. */
  open?: boolean
  dayLow?: number
  dayHigh?: number
  yearLow?: number
  yearHigh?: number
  /** When it was fetched (ms). */
  at: number
}

export type Cache = {
  v: number
  source: string
  range: string
  /** The last update tried, and the last that brought anything (ms). */
  at: number
  ok: number
  items: Record<string, Item>
  /** Why a symbol did not update the last time it was tried. */
  errors: Record<string, string>
  /** Why the last update brought nothing at all (no network, rate limited), else "". */
  problem: string
}

export type Wanted = { symbol: string; name: string }

export const MAX_SYMBOLS = 12

/** "AAPL, MSFT | Microsoft, ^GSPC": the symbols, each with the name it is
 * given after a "|", if any. Commas, semicolons or new lines between them. */
export function parseSymbols(text: string): Wanted[] {
  const seen: Record<string, boolean> = {}
  const out: Wanted[] = []
  for (const part of String(text ?? '').split(/[,;\n]+/)) {
    const bar = part.indexOf('|')
    const symbol = (bar < 0 ? part : part.slice(0, bar)).replace(/\s+/g, '').toUpperCase()
    if (!symbol || seen[symbol]) continue
    seen[symbol] = true
    out.push({ symbol, name: bar < 0 ? '' : part.slice(bar + 1).trim() })
    if (out.length >= MAX_SYMBOLS) break
  }
  return out
}

/** The chart's span, as each source asks for it. */
export const RANGES: Record<string, { yahoo: string; twelve: string; label: string; intraday?: boolean; weekly?: boolean }> = {
  '1d': { yahoo: 'range=1d&interval=5m', twelve: 'interval=5min&outputsize=78', label: 'Today', intraday: true },
  '5d': { yahoo: 'range=5d&interval=60m', twelve: 'interval=1h&outputsize=40', label: '5 days', intraday: true },
  '1mo': { yahoo: 'range=1mo&interval=1d', twelve: 'interval=1day&outputsize=22', label: '1 month' },
  '3mo': { yahoo: 'range=3mo&interval=1d', twelve: 'interval=1day&outputsize=64', label: '3 months' },
  '1y': { yahoo: 'range=1y&interval=1wk', twelve: 'interval=1week&outputsize=53', label: '1 year', weekly: true },
}
export const rangeOf = (key: string) => (RANGES[key] ? key : '1mo')

const num = (v: any): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}
const roundTo = (v: number, decimals: number) => {
  const f = Math.pow(10, Math.max(2, decimals))
  return Math.round(v * f) / f
}

/** A failed fetch: what to show, and what kind of failure it was. */
export class QuoteError extends Error {
  kind: string
  constructor(message: string, kind: string) {
    super(message)
    this.kind = kind
  }
}

type Reply = { status: number; body?: string; error?: string }

function request(url: string): Reply {
  try {
    return frameos.httpRequest(url, { timeoutMs: 15000 }) as Reply
  } catch (e) {
    return { status: 0, error: String((e as any)?.message ?? e) }
  }
}

function readJson(reply: Reply): any {
  try {
    return JSON.parse(reply.body || '')
  } catch (e) {
    return null
  }
}

// ------------------------------------------------------------ Yahoo Finance

const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart/'

/** One symbol's chart and quote: only the closes (no open, high, low,
 * volume), about 2 KB. A frame's own User-Agent is answered; curl's is not. */
export const yahooUrl = (symbol: string, range: string) =>
  `${YAHOO}${encodeURIComponent(symbol)}?${RANGES[rangeOf(range)].yahoo}&indicators=close&includeAdjustedClose=false`

/** Yahoo's answer for one symbol as an Item; throws a QuoteError. */
export function parseYahoo(symbol: string, reply: Reply, now: number): Item {
  if (!reply.status) throw new QuoteError('No connection', 'network')
  if (reply.status === 429) throw new QuoteError('Yahoo Finance is limiting requests', 'limit')
  const json = readJson(reply)
  const result = json?.chart?.result?.[0]
  if (!result) {
    const said = String(json?.chart?.error?.description || json?.chart?.error?.code || '')
    if (reply.status === 404 || /no data|not found|delisted/i.test(said)) throw new QuoteError('Unknown symbol', 'symbol')
    if (reply.status >= 500) throw new QuoteError(`Yahoo Finance error ${reply.status}`, 'other')
    throw new QuoteError(said ? `Yahoo Finance: ${said}` : `Yahoo Finance answered ${reply.status}`, 'other')
  }
  const meta = result.meta || {}
  const price = num(meta.regularMarketPrice)
  if (price === null) throw new QuoteError('No price for it', 'other')
  const decimals = Math.min(6, Math.max(0, Math.round(num(meta.priceHint) ?? (price < 10 ? 4 : 2))))
  const offset = num(meta.gmtoffset) ?? 0
  const day = (ms: number) => Math.floor((ms / 1000 + offset) / 86400)
  const time = (num(meta.regularMarketTime) ?? now / 1000) * 1000

  // The closes, without the gaps a bar with no trade leaves.
  const stamps: any[] = result.timestamp || []
  const raw: any[] = result.indicators?.quote?.[0]?.close || []
  const points: number[][] = []
  for (let i = 0; i < raw.length; i++) {
    const v = num(raw[i])
    const t = num(stamps[i])
    if (v !== null && t !== null) points.push([t * 1000, v])
  }

  // The previous close: Yahoo's (for a day or five), else from its change
  // in percent, else the last close of a day before the price's.
  const said = num(meta.regularMarketChangePercent)
  let previous = num(meta.previousClose)
  let pct: number | null = null
  if (previous === null && said !== null && said > -100) {
    previous = price / (1 + said / 100)
    pct = said
  }
  if (previous === null) {
    for (let i = points.length - 1; i >= 0; i--) {
      if (day(points[i][0]) < day(time)) {
        previous = points[i][1]
        break
      }
    }
  }
  if (previous === null) previous = num(meta.chartPreviousClose) ?? price
  if (pct === null) pct = previous ? ((price - previous) / previous) * 100 : 0

  // The chart ends at the price: the bar of its day (or week, or minutes)
  // takes it, or it comes after the last bar.
  const granularity = String(meta.dataGranularity || '')
  const last = points.length - 1
  if (last >= 0 && (/[mh]$/.test(granularity) || /wk|mo/.test(granularity) || day(points[last][0]) === day(time))) {
    points[last][1] = price
  } else {
    points.push([time, price])
  }

  const period = meta.currentTradingPeriod || {}
  const session = [period.pre?.start, period.regular?.start, period.regular?.end, period.post?.end].map((v) => num(v))
  const item: Item = {
    symbol,
    name: tidyName(meta.longName || meta.shortName || symbol, meta.instrumentType, meta.currency),
    currency: String(meta.currency || ''),
    exchange: String(meta.fullExchangeName || meta.exchangeName || ''),
    price,
    change: roundTo(price - previous, decimals + 2),
    pct: Math.round(pct * 1000) / 1000,
    decimals,
    time,
    closes: points.map((p) => roundTo(p[1], decimals)),
    from: points[0][0],
    to: points[points.length - 1][0],
    at: now,
  }
  if (session[1] !== null && session[2] !== null) {
    item.session = [session[0] ?? session[1], session[1], session[2], session[3] ?? session[2]].map((v) => (v as number) * 1000)
  }
  if (meta.instrumentType === 'CRYPTOCURRENCY') item.always = true
  const extras: [keyof Item, any][] = [
    ['dayLow', meta.regularMarketDayLow],
    ['dayHigh', meta.regularMarketDayHigh],
    ['yearLow', meta.fiftyTwoWeekLow],
    ['yearHigh', meta.fiftyTwoWeekHigh],
  ]
  for (const [key, value] of extras) {
    const n = num(value)
    if (n !== null) (item as any)[key] = n
  }
  return item
}

// ------------------------------------------------------------ Twelve Data

const TWELVE = 'https://api.twelvedata.com/'

export const twelveQuoteUrl = (symbol: string, key: string) =>
  `${TWELVE}quote?symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(key)}`
export const twelveSeriesUrl = (symbol: string, range: string, key: string) =>
  `${TWELVE}time_series?symbol=${encodeURIComponent(symbol)}&${RANGES[rangeOf(range)].twelve}&timezone=UTC&apikey=${encodeURIComponent(key)}`

function twelveJson(reply: Reply): any {
  if (!reply.status) throw new QuoteError('No connection', 'network')
  const json = readJson(reply)
  if (!json) throw new QuoteError(`Twelve Data answered ${reply.status}`, reply.status === 429 ? 'limit' : 'other')
  if (json.status === 'error' || (reply.status >= 400 && !json.symbol && !json.values)) {
    const code = num(json.code) ?? reply.status
    const message = String(json.message || '')
    if (code === 429) throw new QuoteError('Over the Twelve Data plan\'s limit', 'limit')
    if (code === 401 || code === 403) {
      if (/symbol|plan|grow|pro|upgrade/i.test(message) && !/apikey/i.test(message)) {
        throw new QuoteError('Not in your Twelve Data plan', 'symbol')
      }
      throw new QuoteError('Twelve Data refused the API key', 'key')
    }
    if (code === 404 || code === 400) throw new QuoteError('Unknown symbol', 'symbol')
    throw new QuoteError(`Twelve Data error ${code}`, 'other')
  }
  return json
}

/** "2026-11-27" or "2026-11-27 17:55:00", in UTC (the series is asked in UTC). */
function utcMs(text: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(text || ''))
  if (!m) return NaN
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0))
}

/** A series' closes, oldest first, with their times. */
export function parseTwelveSeries(reply: Reply): number[][] {
  const json = twelveJson(reply)
  const values: any[] = Array.isArray(json.values) ? json.values : []
  const points: number[][] = []
  for (let i = values.length - 1; i >= 0; i--) {
    const v = num(values[i]?.close)
    const t = utcMs(values[i]?.datetime)
    if (v !== null && Number.isFinite(t)) points.push([t, v])
  }
  return points
}

/** Twelve Data's quote and series for one symbol as an Item; `points` from
 * the series fetched now, or the last one's kept in `kept`. */
export function parseTwelveQuote(symbol: string, reply: Reply, points: number[][] | null, kept: Item | null, range: string, now: number): Item {
  const q = twelveJson(reply)
  const price = num(q.close)
  if (price === null) throw new QuoteError('No price for it', 'other')
  const decimals = price < 10 ? 4 : 2
  const previous = num(q.previous_close) ?? price
  const change = num(q.change) ?? price - previous
  const pct = num(q.percent_change) ?? (previous ? (change / previous) * 100 : 0)
  const time = ((num(q.last_quote_at) ?? num(q.timestamp)) ?? now / 1000) * 1000

  let series: number[][]
  if (points && points.length) {
    series = points.slice()
  } else if (kept && kept.closes.length > 1) {
    const step = (kept.to - kept.from) / (kept.closes.length - 1)
    series = kept.closes.map((v, i) => [kept.from + i * step, v])
  } else {
    series = []
  }
  // The chart ends at the price, as Yahoo's does.
  const r = RANGES[rangeOf(range)]
  const last = series.length - 1
  const sameDay = last >= 0 && Math.floor(series[last][0] / 86400000) === Math.floor(time / 86400000)
  if (last >= 0 && (r.intraday || r.weekly || sameDay)) series[last][1] = price
  else series.push([time, price])

  const item: Item = {
    symbol,
    name: tidyName(q.name || symbol, '', ''),
    currency: String(q.currency || ''),
    exchange: String(q.exchange || ''),
    price,
    change: roundTo(change, decimals + 2),
    pct: Math.round(pct * 1000) / 1000,
    decimals,
    time,
    closes: series.map((p) => roundTo(p[1], decimals)),
    from: series[0][0],
    to: series[series.length - 1][0],
    open: q.is_market_open === true,
    at: now,
  }
  const year = q.fifty_two_week || {}
  const extras: [string, any][] = [['dayLow', q.low], ['dayHigh', q.high], ['yearLow', year.low], ['yearHigh', year.high]]
  for (const [key, value] of extras) {
    const n = num(value)
    if (n !== null) (item as any)[key] = n
  }
  return item
}

// ------------------------------------------------------------ the market

/** Where a symbol's market is now: "open", "pre" (pre-market), "post"
 * (after hours) or "closed". */
export function marketState(item: Item, now: number): string {
  if (item.always) return 'open'
  const s = item.session
  if (s && s.length === 4) {
    if (now >= s[1] && now < s[2]) return 'open'
    if (now >= s[0] && now < s[1]) return 'pre'
    if (now >= s[2] && now < s[3]) return 'post'
    return 'closed'
  }
  // Twelve Data says only whether it was open when it answered.
  return item.open && now - item.at < 2 * 3600 * 1000 ? 'open' : 'closed'
}

export type Every = { open: number; closed: number }

/** How often to update, in seconds: every 15 minutes while a market is open
 * (or the scene's own interval, if shorter), the scene's interval (an hour)
 * otherwise. */
export function everyFor(refreshInterval: any): Every {
  const closed = Math.max(60, Number(refreshInterval) || 3600)
  return { open: Math.min(900, closed), closed }
}

const itemsOf = (cache: Cache) => Object.keys(cache.items).map((k) => cache.items[k])

export const anyOpen = (cache: Cache, now: number) => itemsOf(cache).some((i) => marketState(i, now) === 'open')

/** Whether the data is old enough to update: its interval has passed (a
 * minute early, as a frame's sleep is not to the second), or a market
 * opened or closed since the last update (the first trade, the closing price). */
export function isDue(cache: Cache, now: number, every: Every): boolean {
  if (!cache.at || now < cache.at) return true
  const interval = anyOpen(cache, now) ? every.open : every.closed
  if (now - cache.at >= interval * 1000 - 60000) return true
  return itemsOf(cache).some((i) => {
    const s = i.session
    return !!s && !i.always && ((s[1] > cache.at && s[1] <= now) || (s[2] > cache.at && s[2] <= now))
  })
}

/** Seconds until the next render: the interval, or a minute after the next
 * open or close the data knows of, whichever comes first. */
export function secondsToNext(cache: Cache, now: number, every: Every): number {
  let wait = anyOpen(cache, now) ? every.open : every.closed
  for (const i of itemsOf(cache)) {
    const s = i.session
    if (!s || i.always) continue
    for (const edge of [s[1], s[2]]) {
      if (edge > now) wait = Math.min(wait, Math.ceil((edge - now) / 1000) + 60)
    }
  }
  return Math.max(60, wait)
}

// ------------------------------------------------------------ updating

export type Options = {
  source: string
  range: string
  key: string
  now: number
  force: boolean
  every: Every
}

export const emptyCache = (source: string, range: string): Cache => ({
  v: 1, source, range, at: 0, ok: 0, items: {}, errors: {}, problem: '',
})

/** Reads a `quotes` field as it is kept (an object, or its JSON). */
export function readCache(value: any): Cache | null {
  let v = value
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch (e) {
      return null
    }
  }
  if (!v || typeof v !== 'object' || v.v !== 1 || !v.items || typeof v.items !== 'object') return null
  return { ...emptyCache(String(v.source), String(v.range)), ...v, items: { ...v.items }, errors: { ...(v.errors || {}) } }
}

// A series from Twelve Data is fetched again only this often (its closes
// change once a day); the price comes with every quote.
const SERIES_AGE: Record<string, number> = { '1d': 0, '5d': 3600, '1mo': 6 * 3600, '3mo': 6 * 3600, '1y': 6 * 3600 }

function fetchOne(w: Wanted, o: Options, kept: Item | null): Item {
  if (o.source === 'twelvedata') {
    let points: number[][] | null = null
    const age = kept ? o.now - kept.at : Infinity
    if (!kept || kept.closes.length < 2 || age >= (SERIES_AGE[rangeOf(o.range)] ?? 0) * 1000) {
      points = parseTwelveSeries(request(twelveSeriesUrl(w.symbol, o.range, o.key)))
    }
    return parseTwelveQuote(w.symbol, request(twelveQuoteUrl(w.symbol, o.key)), points, kept, o.range, o.now)
  }
  return parseYahoo(w.symbol, request(yahooUrl(w.symbol, o.range)), o.now)
}

/** The cache after this render: as it was when nothing is due, else with
 * every wanted symbol fetched again (or only the new ones). `fetched` says
 * whether anything was asked, so the scene saves it only then. */
export function update(previous: Cache | null, wanted: Wanted[], o: Options): { cache: Cache; fetched: boolean } {
  const range = rangeOf(o.range)
  const same = previous && previous.source === o.source && previous.range === range
  const cache: Cache = same ? { ...previous, items: { ...previous.items }, errors: { ...previous.errors } } : emptyCache(o.source, range)
  // Forget the symbols that left the list.
  const names: Record<string, boolean> = {}
  for (const w of wanted) names[w.symbol] = true
  for (const k of Object.keys(cache.items)) if (!names[k]) delete cache.items[k]
  for (const k of Object.keys(cache.errors)) if (!names[k]) delete cache.errors[k]

  const due = !same || o.force || isDue(cache, o.now, o.every)
  const todo = due ? wanted : wanted.filter((w) => !cache.items[w.symbol] && !cache.errors[w.symbol])
  if (!todo.length) return { cache, fetched: !same }

  // Only a whole update starts the interval again: a symbol added to the
  // list is fetched alone and leaves the others' time as it was.
  if (due) cache.at = o.now
  if (o.source === 'twelvedata' && !o.key) {
    cache.problem = 'Add your Twelve Data API key in the settings'
    return { cache, fetched: true }
  }
  let good = 0
  let networkFailures = 0
  let stop = ''
  let lastProblem = ''
  for (const w of todo) {
    if (stop) {
      cache.errors[w.symbol] = stop
      continue
    }
    try {
      cache.items[w.symbol] = fetchOne(w, o, cache.items[w.symbol] || null)
      delete cache.errors[w.symbol]
      good++
      networkFailures = 0
    } catch (e) {
      const kind = e instanceof QuoteError ? e.kind : 'other'
      const message = String((e as any)?.message || e)
      cache.errors[w.symbol] = message
      if (kind !== 'symbol') lastProblem = message
      frameos.log(`${w.symbol}: ${message}`)
      // Rate limited or a key refused: the others would be too. With no
      // network, two in a row say enough.
      if (kind === 'limit' || kind === 'key') stop = message
      if (kind === 'network' && ++networkFailures >= 2 && good === 0) stop = message
    }
  }
  if (good > 0) {
    cache.ok = o.now
    cache.problem = ''
  } else {
    cache.problem = lastProblem
  }
  return { cache, fetched: true }
}
