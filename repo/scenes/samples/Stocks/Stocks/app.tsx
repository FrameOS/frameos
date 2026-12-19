// @name Stocks
// @background #0f172a
// @refresh 3600
// A watchlist: each symbol's price, its change since the previous close (an
// arrow and a sign, and green or red where the panel has color), a chart of
// the last month and when the price is from. One symbol, or a row tapped,
// is the big view with a larger chart; Back or a tap goes back.
//
// Quotes come from Yahoo Finance's chart data, which needs no key, or from
// Twelve Data with a free key (quotes.ts). The frame asks every 15 minutes
// while a market is open and every hour otherwise, and a minute after a
// market it shows opens or closes; "Updated" in the corner asks now.
import type { Item, Wanted } from './quotes'
import { RANGES, everyFor, marketState, parseSymbols, rangeOf, readCache, secondsToNext, update } from './quotes'
import { changeText, dateText, direction, percentText, priceText, whenText, clockText } from './format'

export const DEFAULT_SYMBOLS = 'AAPL, MSFT, ^GSPC, BTC-USD, EURUSD=X'

// High contrast where the panel shows no color (black and white, greys), or
// when the Contrast setting asks for it.
const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

type Theme = {
  name: string
  page: string
  muted: string
  rule: string
  chip: string
  row: string
  warn: string
  pill: string[]
  ink: string[]
  grid: string
  base: string
  label: string
  area: number
}

// pill and ink: down, unchanged, up. Up and down read without color too:
// an arrow and a sign, and where there is no color a black pill for up and
// an outlined one for down.
const THEMES: Record<string, Theme> = {
  color: {
    name: 'color',
    page: 'bg-[#0f172a] text-[#f1f5f9]',
    muted: 'text-[#94a3b8]',
    rule: 'border-[#1e293b]',
    chip: 'bg-[#1e293b] text-[#cbd5e1] active:bg-[#334155]',
    row: 'active:bg-[#1e293b]',
    warn: 'text-[#fbbf24]',
    pill: ['bg-[#e11d48] text-white', 'bg-[#334155] text-[#e2e8f0]', 'bg-[#059669] text-white'],
    ink: ['#fb7185', '#94a3b8', '#34d399'],
    grid: '#1e293b',
    base: '#64748b',
    label: '#94a3b8',
    area: 0.16,
  },
  high: {
    name: 'high',
    page: 'bg-white text-black',
    muted: 'text-black',
    rule: 'border-black',
    chip: 'bg-white text-black border-2 border-black',
    row: '',
    warn: 'text-black',
    pill: ['bg-white text-black border-2 border-black', 'bg-white text-black border-2 border-black', 'bg-black text-white'],
    ink: ['#000000', '#000000', '#000000'],
    grid: '#000000',
    base: '#000000',
    label: '#000000',
    area: 0,
  },
}
// Color e-paper (Spectra's six inks): the high-contrast page with up and down
// in the panel's own green and red, as it shows them (dither.nim's measured
// table), so nothing is dithered into confetti.
THEMES.inks = {
  ...THEMES.high,
  name: 'inks',
  warn: 'text-[#6b1119]',
  pill: ['bg-[#6b1119] text-white', 'bg-white text-black border-2 border-black', 'bg-[#2a5531] text-white'],
  ink: ['#6b1119', '#000000', '#2a5531'],
}

function themeOf(app): Theme {
  if (highContrast(app)) return THEMES.high
  if ((app.state.contrast || 'auto') === 'auto' && app.frame.paper === true) return THEMES.inks
  return THEMES.color
}

// ------------------------------------------------------------ pieces

const Arrow = ({ dir, size }) =>
  dir === 0 ? null : (
    <svg className={`w-[${size}px] h-[${size}px]`} viewBox="0 0 24 24">
      <path d={dir > 0 ? 'M12 4L22 19H2Z' : 'M12 20L2 5H22Z'} fill="currentColor" />
    </svg>
  )

const RefreshIcon = ({ size }) => (
  <svg className={`w-[${size}px] h-[${size}px]`} viewBox="0 0 24 24">
    <path d="M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" fill="currentColor" />
  </svg>
)

const Warning = ({ size }) => (
  <svg className={`w-[${size}px] h-[${size}px]`} viewBox="0 0 24 24">
    <path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z" fill="currentColor" />
  </svg>
)

/** The change as a pill: an arrow and the percent with its sign. */
const Pill = ({ t, pct, size, k, wide = false, change = '' }) => {
  const dir = direction(pct)
  return (
    <div className={`flex items-center justify-center shrink-0 gap-[${k(4)}px] px-[${Math.round(size * 0.5)}px] h-[${Math.round(size * 1.7)}px] rounded-[${Math.round(size * 0.45)}px] ${t.pill[dir + 1]}`}>
      <Arrow dir={dir} size={Math.round(size * 0.75)} />
      <span className={`text-[${size}px] font-bold whitespace-nowrap`}>{wide && change ? `${change}  ${percentText(pct)}` : percentText(pct)}</span>
    </div>
  )
}

/** A chart line of `values` in a w x h box: the line, a faint area under it
 * where the panel has color, and a dotted line at `base` (where it started,
 * or the previous close). */
function Spark({ values, w, h, color, area, width, base, grid }) {
  if (!values || values.length < 2 || w < 12 || h < 8) return <div className={`w-[${Math.max(0, w)}px] h-[${h}px]`} />
  let min = Infinity
  let max = -Infinity
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
  }
  if (typeof base === 'number') {
    min = Math.min(min, base)
    max = Math.max(max, base)
  }
  const span = max - min || Math.abs(max) * 0.01 || 1
  const m = width
  const n = values.length - 1
  const x = (i: number) => Math.round((m + (i * (w - 2 * m)) / n) * 10) / 10
  const y = (v: number) => Math.round((m + (1 - (v - min) / span) * (h - 2 * m)) * 10) / 10
  const points = values.map((v, i) => `${x(i)},${y(v)}`).join(' ')
  return (
    <svg className={`w-[${w}px] h-[${h}px]`} viewBox={`0 0 ${w} ${h}`}>
      {area > 0 ? <polygon points={`${x(0)},${h} ${points} ${x(n)},${h}`} fill={color} fillOpacity={area} /> : null}
      {typeof base === 'number' ? (
        <line x1={0} y1={Math.round(y(base)) + 0.5} x2={w} y2={Math.round(y(base)) + 0.5} stroke={grid} strokeWidth={1} strokeDasharray="2 4" />
      ) : null}
      <polyline points={points} fill="none" stroke={color} strokeWidth={width} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

// ------------------------------------------------------------ what a row says

type Row = { w: Wanted; item: Item | null; error: string; state: string }

const STATE_WORDS: Record<string, string> = { open: 'As of', pre: 'Pre-market', post: 'After hours', closed: 'Closed' }

/** When the price is from and where its market is: "Closed Fri 22:00". */
function statusOf(r: Row, now: number, twelve: boolean): string {
  if (!r.item) return ''
  const when = whenText(r.item.time, now, twelve)
  return `${STATE_WORDS[r.state] || 'As of'} ${when}`
}

/** Which way the chart went: from where it started (the previous close, for
 * Today) to the price. Its line takes that color; the pill is the day's. */
const baseOf = (item: Item, range: string) => (RANGES[range].intraday && range === '1d' ? item.price - item.change : item.closes[0])
const trendOf = (item: Item, range: string) => {
  const base = baseOf(item, range)
  return base ? direction(((item.price - base) / base) * 100) : 0
}

const nameOf = (r: Row) => r.w.name || (r.item ? r.item.name : '') || r.w.symbol

/** "Markets closed", "Markets open" or "Some markets open", leaving out what
 * trades around the clock. */
function summaryOf(rows: Row[]): string {
  const markets = rows.filter((r) => r.item && !r.item.always)
  if (!markets.length) return ''
  const open = markets.filter((r) => r.state === 'open').length
  if (open === 0) return 'Markets closed'
  return open === markets.length ? 'Markets open' : 'Some markets open'
}

const SOURCES: Record<string, string[]> = {
  yahoo: ['Yahoo Finance, US stocks live, most other markets 15 to 20 min late', 'Yahoo Finance, some 20 min late'],
  twelvedata: ['Twelve Data', 'Twelve Data'],
}

// ------------------------------------------------------------ tapping

const refresh = () => {
  frameos.remember('force', true)
}
const focus = (symbol: string) => {
  frameos.remember('focus', symbol)
}

// The frame's Back (a swipe in from the left, a key) leaves the big view.
export function onEvent(app, context) {
  if (context.event !== 'back' || !frameos.recall('focus')) return false
  frameos.remember('focus', null)
  return true
}

// ------------------------------------------------------------ the views

type View = {
  t: Theme
  W: number
  H: number
  k: (n: number) => number
  small: boolean
  rows: Row[]
  now: number
  twelve: boolean
  title: string
  updated: string
  problem: string
  source: string
  range: string
  corner: number // the glass's rounded corners (context.cornerRadius)
}

function Header({ v, left, size, ends }) {
  const { t, k, small } = v
  const summary = summaryOf(v.rows)
  const chip = Math.round(size * 0.55)
  return (
    <div className={`flex items-center justify-between gap-[${k(8)}px] h-[${Math.round(size * 1.4)}px] px-[${ends}px]`}>
      {left}
      <div className={`flex items-center shrink-0 gap-[${k(small ? 6 : 12)}px]`}>
        {summary && !small ? <span className={`text-[${chip}px] ${t.muted} whitespace-nowrap`}>{summary}</span> : null}
        <div className={`flex items-center gap-[${k(4)}px] px-[${k(small ? 6 : 10)}px] h-[${Math.round(chip * 1.9)}px] rounded-full ${t.chip}`}
          title="Update now"
          onClick={refresh}>
          <RefreshIcon size={Math.round(chip * 1.05)} />
          <span className={`text-[${chip}px] whitespace-nowrap`}>{v.updated}</span>
        </div>
      </div>
    </div>
  )
}

function Footer({ v, size, ends }) {
  const { t, k } = v
  return v.problem ? (
    <div className={`flex items-center gap-[${k(4)}px] h-[${Math.round(size * 1.5)}px] px-[${ends}px] ${t.warn}`}>
      <Warning size={size} />
      <span className={`flex-1 min-w-0 text-[${size}px] truncate`}>{v.problem}</span>
    </div>
  ) : (
    <div className={`flex items-center h-[${Math.round(size * 1.5)}px] px-[${ends}px] text-[${size}px] ${t.muted}`}>
      <span className="flex-1 min-w-0 truncate">{SOURCES[v.source][v.small || v.W < 560 ? 1 : 0]}</span>
    </div>
  )
}

/** The second line of a row: the symbol and when its price is from, or why
 * it did not update. */
function SubLine({ v, r, size, short = false }) {
  const { t, k } = v
  const stale = !!r.error
  const status = short ? (r.state === 'open' ? clockText(r.item?.time ?? v.now, v.twelve) : STATE_WORDS[r.state]) : statusOf(r, v.now, v.twelve)
  const text = !r.item ? r.error : stale ? (short ? r.error : `Not updated: ${r.error}`) : `${r.w.symbol} · ${status}`
  return (
    <div className={`flex items-center gap-[${k(3)}px] min-w-0 ${stale ? t.warn : t.muted}`}>
      {stale ? <Warning size={Math.round(size * 0.95)} /> : null}
      <span className={`flex-1 min-w-0 text-[${size}px] truncate`}>{text}</span>
    </div>
  )
}

function listView(v: View) {
  const { t, W, H, k, small, rows } = v
  const pad = k(small ? 8 : 18)
  // Clear of the glass's rounded corners (docs/scene-guide.md "Rounded
  // corners"): the header and the source's line pad their ends.
  const ends = Math.max(0, Math.ceil(v.corner * 0.6) - pad)
  const titleSize = k(small ? 18 : 26)
  const headH = Math.round(titleSize * 1.4)
  const footSize = k(small ? 10 : 13)
  const footH = Math.round(footSize * 1.5)
  const gap = k(small ? 4 : 8)
  const innerW = W - 2 * pad
  const listH = H - 2 * pad - headH - footH - 2 * gap
  const n = Math.max(1, rows.length)
  const rowH = Math.max(k(small ? 44 : 56), Math.min(k(small ? 120 : 220), Math.floor(listH / n)))
  const mode = innerW >= k(560) ? 'wide' : rowH >= k(small ? 80 : 104) ? 'stack' : 'compact'
  const clamp = (x: number, lo: number, hi: number) => Math.round(Math.max(k(lo), Math.min(k(hi), x)))
  const unit = mode === 'stack' ? rowH * 0.62 : rowH
  const nameSize = clamp(unit * 0.27, small ? 13 : 16, 26)
  const subSize = clamp(unit * 0.18, small ? 10 : 12, 16)
  const priceSize = clamp(unit * 0.33, small ? 15 : 18, 36)
  const pillSize = clamp(unit * 0.2, small ? 11 : 13, 20)
  const colGap = k(small ? 6 : 16)
  const line = Math.max(2, Math.round(k(t.name === 'color' ? 2 : 2.5)))

  const rowOf = (r: Row, i: number) => {
    const item = r.item
    const color = item ? t.ink[trendOf(item, v.range) + 1] : t.ink[1]
    const last = i === rows.length - 1
    const left = (
      <div className={`flex flex-col justify-center min-w-0 ${mode === 'stack' ? 'flex-1' : `w-[${mode === 'wide' ? Math.round(innerW * 0.3) : Math.round(innerW * 0.38)}px]`}`}>
        <span className={`text-[${nameSize}px] font-semibold truncate`}>{nameOf(r)}</span>
        <SubLine v={v} r={r} size={subSize} short={mode === 'compact'} />
      </div>
    )
    const price = item ? priceText(item.price, item.decimals) : '-'
    const change = item ? changeText(item.change, item.price, item.decimals) : ''
    const right = (
      <div className={`flex flex-col items-end justify-center shrink-0 gap-[${k(3)}px]`}>
        <span className={`text-[${priceSize}px] font-semibold whitespace-nowrap`}>{price}</span>
        {item ? (
          <div className={`flex items-center gap-[${k(6)}px]`}>
            {mode !== 'compact' ? <span className={`text-[${subSize}px] whitespace-nowrap ${t.muted}`}>{change}</span> : null}
            <Pill t={t} pct={item.pct} size={pillSize} k={k} />
          </div>
        ) : null}
      </div>
    )
    const rightW = mode === 'wide' ? k(190) : Math.round(innerW * 0.34)
    const sparkW = mode === 'stack' ? innerW : innerW - (mode === 'wide' ? Math.round(innerW * 0.3) : Math.round(innerW * 0.38)) - rightW - 2 * colGap
    const top = Math.round(priceSize * 1.25 + pillSize * 1.7 + k(6))
    const sparkH = mode === 'stack' ? rowH - top - k(14) : Math.round(rowH * (mode === 'wide' ? 0.6 : 0.5))
    const base = item ? baseOf(item, v.range) : undefined
    const spark = item && sparkW >= k(36) ? (
      <Spark values={item.closes} w={sparkW} h={sparkH} color={color} area={t.area} width={line} base={base} grid={t.base} />
    ) : null
    const border = last ? '' : `border-b ${t.rule}`
    return mode === 'stack' ? (
      <div className={`flex flex-col justify-center h-[${rowH}px] gap-[${k(4)}px] ${border} ${t.row}`} onClick={() => focus(r.w.symbol)}>
        <div className={`flex items-center gap-[${colGap}px]`}>
          {left}
          {right}
        </div>
        {spark}
      </div>
    ) : (
      <div className={`flex items-center h-[${rowH}px] gap-[${colGap}px] ${border} ${t.row}`} onClick={() => focus(r.w.symbol)}>
        {left}
        <div className="flex-1 min-w-0 flex items-center justify-center">{spark}</div>
        <div className={`w-[${rightW}px] flex justify-end`}>{right}</div>
      </div>
    )
  }

  return (
    <div className={`flex flex-col w-full h-full p-[${pad}px] gap-[${gap}px] ${t.page}`}>
      <Header v={v} size={titleSize} ends={ends} left={<span className={`flex-1 min-w-0 text-[${titleSize}px] font-bold truncate`}>{v.title}</span>} />
      <div className="flex-1 min-h-0 overflow-y-auto">
        {rows.length ? rows.map(rowOf) : <Empty v={v} size={nameSize} />}
      </div>
      <Footer v={v} size={footSize} ends={ends} />
    </div>
  )
}

const Empty = ({ v, size }) => (
  <div className={`flex items-center justify-center h-full text-[${size}px] text-center ${v.t.muted}`}>
    Add symbols in the scene's settings: AAPL, ^GSPC, BTC-USD, EURUSD=X
  </div>
)

/** The labels of a chart's price axis: three or four round values. */
function ticks(min: number, max: number, count: number): number[] {
  const span = max - min || Math.abs(max) * 0.02 || 1
  const raw = span / count
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw) || 10 * mag
  const out: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) out.push(Math.round(v / step) * step)
  return out
}

/** The big view's chart: the line over its range, the price axis on the
 * right, the first and last day (or time) under it. */
function Chart({ v, item, w, h, size }) {
  const { t, k } = v
  if (!item || item.closes.length < 2 || w < 40 || h < 40) return <div className={`w-[${Math.max(0, w)}px] h-[${Math.max(0, h)}px]`} />
  const values = item.closes
  const r = RANGES[v.range]
  const base = baseOf(item, v.range)
  const color = t.ink[trendOf(item, v.range) + 1]
  let min = Math.min(base, ...values)
  let max = Math.max(base, ...values)
  const room = (max - min) * 0.08 || Math.abs(max) * 0.01 || 1
  min -= room
  max += room
  const marks = ticks(min, max, h > size * 16 ? 4 : 3)
  const decimals = item.decimals
  const labels = marks.map((m) => priceText(m, decimals))
  const labelW = Math.round(Math.max(...labels.map((l) => l.length)) * size * 0.58 + k(10))
  const top = Math.round(size * 0.7)
  const bottom = h - Math.round(size * 1.8)
  const right = w - labelW
  const line = Math.max(2, Math.round(k(t.name === 'color' ? 2.5 : 3)))
  const n = values.length - 1
  const x = (i: number) => Math.round((line + (i * (right - 2 * line)) / n) * 10) / 10
  const y = (p: number) => Math.round((top + (1 - (p - min) / (max - min)) * (bottom - top)) * 10) / 10
  const points = values.map((p, i) => `${x(i)},${y(p)}`).join(' ')
  const intraday = r.intraday && v.range === '1d'
  const first = intraday ? clockText(item.from, v.twelve) : dateText(item.from, v.now)
  const lastLabel = intraday ? clockText(item.to, v.twelve) : dateText(item.to, v.now)
  const dashed = t.name === 'color' ? undefined : `${k(2)} ${k(5)}`
  return (
    <svg className={`w-[${w}px] h-[${h}px]`} viewBox={`0 0 ${w} ${h}`}>
      {marks.map((m, i) => (
        <g>
          <line x1={0} y1={Math.round(y(m)) + 0.5} x2={right} y2={Math.round(y(m)) + 0.5} stroke={t.grid} strokeWidth={1} strokeDasharray={dashed} />
          <text x={w} y={y(m) + size * 0.35} fontSize={size} fill={t.label} textAnchor="end">{labels[i]}</text>
        </g>
      ))}
      {t.area > 0 ? <polygon points={`${x(0)},${bottom} ${points} ${x(n)},${bottom}`} fill={color} fillOpacity={t.area} /> : null}
      <line x1={0} y1={Math.round(y(base)) + 0.5} x2={right} y2={Math.round(y(base)) + 0.5} stroke={t.label} strokeWidth={Math.max(1, k(1))} strokeDasharray={`${k(4)} ${k(4)}`} />
      <polyline points={points} fill="none" stroke={color} strokeWidth={line} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(n)} cy={y(values[n])} r={line * 2} fill={color} />
      <text x={0} y={h - size * 0.35} fontSize={size} fill={t.label}>{first}</text>
      <text x={right} y={h - size * 0.35} fontSize={size} fill={t.label} textAnchor="end">{lastLabel}</text>
    </svg>
  )
}

/** One symbol, large: its name, price and change, when it is from, the big
 * chart and its day's and year's range. Side by side on a wide panel, one
 * above the other on a tall one. Every block has its height, so the chart
 * gets exactly the rest. */
function bigView(v: View, r: Row, back: boolean) {
  const { t, W, H, k, small } = v
  const item = r.item
  const pad = k(small ? 10 : 22)
  // Clear of the glass's rounded corners, as the list is.
  const ends = Math.max(0, Math.ceil(v.corner * 0.6) - pad)
  const gap = k(small ? 6 : 12)
  const wide = !small && W >= H * 1.25
  const titleSize = k(small ? 16 : 20)
  const headH = Math.round(titleSize * 1.4)
  const footSize = k(small ? 10 : 13)
  const footH = Math.round(footSize * 1.5)
  const innerW = W - 2 * pad
  const nameSize = k(small ? 20 : 30)
  const subSize = k(small ? 12 : 16)
  const priceSize = k(small ? 34 : wide ? 56 : 60)
  const pillSize = k(small ? 13 : 19)
  const statSize = k(small ? 11 : 14)
  const line = (size: number, height: number, cls = '') => `text-[${size}px] leading-[${height}px] h-[${height}px] ${cls}`
  const nameH = Math.round(nameSize * 1.3)
  const subH = Math.round(subSize * 1.5)
  const priceH = Math.round(priceSize * 1.2)
  const pillH = Math.round(pillSize * 1.7)
  const statLabelH = Math.round(statSize * 1.5)
  const statValueH = Math.round(statSize * 1.25 * 1.4)

  const head = (
    <div className={`flex-1 min-w-0 flex items-center gap-[${k(6)}px] ${t.muted}`} onClick={back ? () => focus('') : undefined}>
      {back ? (
        <svg className={`w-[${titleSize}px] h-[${titleSize}px]`} viewBox="0 0 24 24">
          <path d="M15.4 7.4L14 6l-6 6 6 6 1.4-1.4L10.8 12z" fill="currentColor" />
        </svg>
      ) : null}
      <span className={`text-[${titleSize}px] truncate`}>{back || v.title !== 'Watchlist' ? v.title : ''}</span>
    </div>
  )
  const sub = item ? [r.w.symbol, item.exchange, item.currency].filter((s) => s).join(' · ') : r.w.symbol
  const status = item ? (r.error ? `Not updated: ${r.error}` : statusOf(r, v.now, v.twelve)) : r.error || 'Waiting for the first update'
  const price = item ? priceText(item.price, item.decimals) : '-'
  const change = item ? changeText(item.change, item.price, item.decimals) : ''

  // Where the price went over the chart, the day's range and the year's.
  const stats: [string, string][] = []
  if (item && item.closes.length > 1 && v.range !== '1d') {
    const first = item.closes[0]
    stats.push([RANGES[v.range].label, percentText(first ? ((item.price - first) / first) * 100 : 0)])
  }
  if (item && item.dayLow !== undefined && item.dayHigh !== undefined) {
    stats.push(['Day', `${priceText(item.dayLow, item.decimals)} to ${priceText(item.dayHigh, item.decimals)}`])
  }
  if (item && item.yearLow !== undefined && item.yearHigh !== undefined) {
    stats.push(['52 weeks', `${priceText(item.yearLow, item.decimals)} to ${priceText(item.yearHigh, item.decimals)}`])
  }
  const textW = (text: string, size: number) => text.length * size * 0.56
  const Stat = ({ label, value }) => (
    <div className="flex flex-col min-w-0">
      <span className={line(statSize, statLabelH, t.muted)}>{label}</span>
      <span className={line(Math.round(statSize * 1.25), statValueH, 'font-semibold whitespace-nowrap')}>{value}</span>
    </div>
  )
  const statusLine = (
    <div className={`flex items-center gap-[${k(4)}px] h-[${subH}px] ${r.error ? t.warn : t.muted}`}>
      {r.error ? <Warning size={subSize} /> : null}
      <span className={line(subSize, subH, 'flex-1 min-w-0 truncate')}>{status}</span>
    </div>
  )
  const pill = item ? <Pill t={t} pct={item.pct} size={pillSize} k={k} wide change={change} /> : null
  const chartSize = k(small ? 10 : 13)

  if (wide) {
    // The name, the price and the numbers on the left, the chart on the right.
    const bodyH = H - 2 * pad - headH - footH - 2 * gap
    const leftW = Math.round(innerW * 0.36)
    const chartW = innerW - leftW - k(20)
    const fitPrice = Math.min(priceSize, Math.floor(leftW / Math.max(4, price.length * 0.56)))
    return (
      <div className={`flex flex-col w-full h-full p-[${pad}px] gap-[${gap}px] ${t.page}`}>
        <Header v={v} size={titleSize} ends={ends} left={head} />
        <div className={`flex h-[${bodyH}px] gap-[${k(20)}px]`}>
          <div className={`flex flex-col w-[${leftW}px] min-w-0 overflow-hidden`}>
            <span className={line(nameSize, nameH, 'font-bold truncate')}>{nameOf(r)}</span>
            <span className={line(subSize, subH, `truncate ${t.muted}`)}>{sub}</span>
            <span className={line(fitPrice, Math.round(fitPrice * 1.2), `font-bold whitespace-nowrap mt-[${k(6)}px]`)}>{price}</span>
            <div className={`flex h-[${pillH}px] mb-[${k(4)}px]`}>{pill}</div>
            {statusLine}
            <div className={`flex flex-col gap-[${k(8)}px] mt-[${k(14)}px]`}>
              {stats.map(([label, value]) => <Stat label={label} value={value} />)}
            </div>
          </div>
          <div onClick={back ? () => focus('') : undefined}>
            <Chart v={v} item={item} w={chartW} h={bodyH} size={chartSize} />
          </div>
        </div>
        <Footer v={v} size={footSize} ends={ends} />
      </div>
    )
  }

  // One above the other: the price and its pill side by side where they fit,
  // and only the numbers that fit across.
  const inline = textW(price, priceSize) + textW(`${change}  ${percentText(item ? item.pct : 0)}`, pillSize) + pillSize * 2.2 + k(14) <= innerW
  const priceRowH = inline ? priceH : priceH + pillH + k(4)
  const shown: [string, string][] = []
  let used = 0
  for (const s of stats) {
    const width = Math.max(textW(s[0], statSize), textW(s[1], statSize * 1.25)) + k(small ? 10 : 24)
    if (used + width > innerW) break
    shown.push(s)
    used += width
  }
  const statsH = shown.length ? statLabelH + statValueH : 0
  const blocks = 5 + (shown.length ? 1 : 0)
  const chartH = H - 2 * pad - headH - (nameH + subH) - priceRowH - subH - statsH - footH - (blocks - 1) * gap
  return (
    <div className={`flex flex-col w-full h-full p-[${pad}px] gap-[${gap}px] ${t.page}`}>
      <Header v={v} size={titleSize} ends={ends} left={head} />
      <div className="flex flex-col">
        <span className={line(nameSize, nameH, 'font-bold truncate')}>{nameOf(r)}</span>
        <span className={line(subSize, subH, `truncate ${t.muted}`)}>{sub}</span>
      </div>
      {inline ? (
        <div className={`flex items-center gap-[${k(14)}px] h-[${priceRowH}px]`}>
          <span className={line(priceSize, priceH, 'font-bold whitespace-nowrap')}>{price}</span>
          {pill}
        </div>
      ) : (
        <div className={`flex flex-col gap-[${k(4)}px] h-[${priceRowH}px]`}>
          <span className={line(priceSize, priceH, 'font-bold whitespace-nowrap')}>{price}</span>
          <div className={`flex h-[${pillH}px]`}>{pill}</div>
        </div>
      )}
      {statusLine}
      <div className={`h-[${Math.max(0, chartH)}px]`} onClick={back ? () => focus('') : undefined}>
        <Chart v={v} item={item} w={innerW} h={Math.max(0, chartH)} size={chartSize} />
      </div>
      {shown.length ? (
        <div className={`flex gap-[${k(small ? 10 : 24)}px] h-[${statsH}px]`}>
          {shown.map(([label, value]) => <Stat label={label} value={value} />)}
        </div>
      ) : null}
      <Footer v={v} size={footSize} ends={ends} />
    </div>
  )
}

// ------------------------------------------------------------ round panels

/** A round panel: the title in the arc at the top, the rows as wide as the
 * circle lets them be, the time of the update in the arc at the bottom. */
function roundList(v: View) {
  const { t, W, H, k, rows } = v
  const cx = W / 2
  const cy = H / 2
  const R = Math.min(W, H) / 2 - 12
  const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, R * R - dy * dy)))
  const small = R < 200
  const titleSize = small ? 20 : 24
  const headTop = Math.round(R * 0.9)
  const listTop = Math.round(R * 0.6)
  const listBottom = Math.round(R * 0.62)
  const listW = Math.min(chord(listTop), chord(listBottom))
  const listH = listTop + listBottom
  const n = Math.max(1, rows.length)
  const rowH = Math.max(small ? 42 : 48, Math.floor(listH / Math.min(n, small ? 4 : 5)))
  const nameSize = small ? 14 : 16
  const subSize = small ? 11 : 12
  const priceSize = small ? 16 : 18
  const pillSize = small ? 11 : 12
  const leftW = Math.round(listW * 0.36)
  const rightW = Math.round(listW * 0.34)
  const sparkW = listW - leftW - rightW - 12
  const footTop = Math.round(R * 0.66)
  const footW = chord(footTop + 30)
  const summary = summaryOf(rows)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${Math.round(cx - chord(headTop - 24) / 2)}px] top-[${Math.round(cy - headTop)}px] w-[${chord(headTop - 24)}px] flex flex-col items-center`}>
        <span className={`text-[${titleSize}px] font-bold truncate`}>{v.title}</span>
        {summary ? <span className={`text-[${subSize}px] ${t.muted}`}>{summary}</span> : null}
      </div>
      <div className={`absolute left-[${Math.round(cx - listW / 2)}px] top-[${Math.round(cy - listTop)}px] w-[${listW}px] h-[${listH}px] overflow-y-auto`}>
        {rows.length ? rows.map((r, i) => {
          const item = r.item
          const dir = item ? direction(item.pct) : 0
          return (
            <div className={`flex items-center gap-[6px] h-[${rowH}px] ${i === rows.length - 1 ? '' : `border-b ${t.rule}`}`} onClick={() => focus(r.w.symbol)}>
              <div className={`flex flex-col justify-center w-[${leftW}px] min-w-0`}>
                <span className={`text-[${nameSize}px] font-semibold truncate`}>{nameOf(r)}</span>
                <span className={`text-[${subSize}px] truncate ${r.error ? t.warn : t.muted}`}>{r.error ? r.error : !item ? r.w.symbol : `${r.w.symbol} · ${r.state === 'open' ? clockText(item.time, v.twelve) : STATE_WORDS[r.state]}`}</span>
              </div>
              {item && sparkW >= 30 ? (
                <Spark values={item.closes} w={sparkW} h={Math.round(rowH * 0.5)} color={t.ink[trendOf(item, v.range) + 1]} area={t.area} width={2} base={baseOf(item, v.range)} grid={t.base} />
              ) : (
                <div className="flex-1" />
              )}
              <div className={`flex flex-col items-end justify-center w-[${rightW}px] gap-[2px]`}>
                <span className={`text-[${priceSize}px] font-semibold whitespace-nowrap`}>{item ? priceText(item.price, item.decimals) : '-'}</span>
                {item ? <Pill t={t} pct={item.pct} size={pillSize} k={k} /> : null}
              </div>
            </div>
          )
        }) : <Empty v={v} size={nameSize} />}
      </div>
      <div className={`absolute left-[${Math.round(cx - footW / 2)}px] top-[${Math.round(cy + footTop)}px] w-[${footW}px] flex flex-col items-center gap-[2px]`}>
        <div className={`flex items-center gap-[4px] px-[10px] h-[26px] rounded-full ${t.chip}`} onClick={refresh}>
          <RefreshIcon size={14} />
          <span className="text-[13px] whitespace-nowrap">{v.updated}</span>
        </div>
        {v.problem ? <span className={`text-[11px] text-center truncate w-full ${t.warn}`}>{v.problem}</span> : null}
      </div>
    </div>
  )
}

/** One symbol on a round panel: the price in the middle, the chart across
 * the circle under it. */
function roundBig(v: View, r: Row, back: boolean) {
  const { t, W, H, k } = v
  const item = r.item
  const cx = W / 2
  const cy = H / 2
  const R = Math.min(W, H) / 2 - 12
  const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, R * R - dy * dy)))
  const small = R < 200
  const priceSize = small ? 40 : 52
  const dir = item ? direction(item.pct) : 0
  const chartTop = Math.round(R * 0.2)
  const chartBottom = Math.round(R * 0.62)
  const chartW = chord(chartBottom)
  const nameTop = Math.round(R * 0.78)
  const status = item ? (r.error ? `Not updated: ${r.error}` : statusOf(r, v.now, v.twelve)) : r.error || 'Waiting for the first update'
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`} onClick={back ? () => focus('') : undefined}>
      <div className={`absolute left-[${Math.round(cx - chord(nameTop) / 2)}px] top-[${Math.round(cy - nameTop)}px] w-[${chord(nameTop)}px] flex flex-col items-center`}>
        <span className={`text-[${small ? 18 : 22}px] font-bold truncate`}>{nameOf(r)}</span>
        <span className={`text-[${small ? 11 : 13}px] ${t.muted}`}>{r.w.symbol}</span>
        <span className={`text-[${priceSize}px] font-bold whitespace-nowrap`}>{item ? priceText(item.price, item.decimals) : '-'}</span>
        {item ? <Pill t={t} pct={item.pct} size={small ? 13 : 16} k={k} wide change={changeText(item.change, item.price, item.decimals)} /> : null}
      </div>
      {item ? (
        <div className={`absolute left-[${Math.round(cx - chartW / 2)}px] top-[${Math.round(cy + chartTop)}px] w-[${chartW}px] h-[${chartBottom - chartTop}px]`}>
          <Spark values={item.closes} w={chartW} h={chartBottom - chartTop} color={t.ink[trendOf(item, v.range) + 1]} area={t.area} width={3} base={baseOf(item, v.range)} grid={t.base} />
        </div>
      ) : null}
      <div className={`absolute left-[${Math.round(cx - chord(R * 0.8) / 2)}px] top-[${Math.round(cy + R * 0.68)}px] w-[${chord(R * 0.8)}px] flex flex-col items-center`}>
        <span className={`text-[${small ? 11 : 13}px] text-center truncate w-full ${r.error ? t.warn : t.muted}`}>{status}</span>
        <span className={`text-[${small ? 11 : 12}px] ${t.muted}`} onClick={refresh}>{v.updated}</span>
      </div>
    </div>
  )
}

// ------------------------------------------------------------ get

export function get(app, context) {
  const now = Date.now()
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const theme = themeOf(app)
  // A pressed row or button lights only where a change shows at once (an
  // LCD): on e-paper it would cost a refresh of its own.
  const fast = app.frame.fast ?? !app.frame.paper
  const t = fast ? theme : { ...theme, row: '', chip: theme.chip.replace(/\s*active:\S+/g, '') }
  const twelve = app.state.clock === '12'
  const source = app.state.source === 'twelvedata' ? 'twelvedata' : 'yahoo'
  const range = rangeOf(String(app.state.range || '1mo'))
  const wanted = parseSymbols(app.state.symbols ?? DEFAULT_SYMBOLS)
  const every = everyFor(app.state.refreshInterval)
  const kept = readCache(app.state.quotes)
  // A tap on "Updated" asks now, but not twice within 15 seconds.
  const asked = frameos.recall('force') === true
  if (asked) frameos.remember('force', null)
  const force = asked && (!kept || now - kept.at > 15000)
  const { cache, fetched } = update(kept, wanted, {
    source, range, key: String(app.state.twelveDataKey || '').trim(), now, force, every,
  })
  if (fetched) frameos.setState('quotes', cache)
  frameos.setNextSleep(secondsToNext(cache, now, every))

  const rows: Row[] = wanted.map((w) => {
    const item = cache.items[w.symbol] || null
    return { w, item, error: cache.errors[w.symbol] || '', state: item ? marketState(item, now) : '' }
  })
  const round = context?.round === true
  const short = Math.min(W, H)
  // A panel of 900 px or more on its shorter side at render scale 1 (a 13.3"
  // color e-paper) draws everything that much larger (K), by halves.
  const K = !round && short >= 900 ? Math.min(3, Math.floor((short / 480) * 2) / 2) : 1
  const small = short < 320
  const updatedAt = cache.ok ? whenText(cache.ok, now, twelve) : ''
  const v: View = {
    t, W, H, k: (n: number) => Math.round(n * K), small, rows, now, twelve,
    title: String(app.state.title ?? 'Watchlist').trim() || 'Watchlist',
    updated: !updatedAt ? 'Update' : small || round ? updatedAt : `Updated ${updatedAt}`,
    problem: cache.problem ? (cache.ok ? `${cache.problem}. Showing ${whenText(cache.ok, now, twelve)}.` : cache.problem) : '',
    source, range, corner: context?.cornerRadius || 0,
  }
  // One symbol, or the row tapped: the big view.
  const focused = String(frameos.recall('focus') || '')
  const one = rows.length === 1 ? rows[0] : rows.find((r) => r.w.symbol === focused)
  if (one) return round ? roundBig(v, one, rows.length > 1) : bigView(v, one, rows.length > 1)
  return round ? roundList(v) : listView(v)
}
