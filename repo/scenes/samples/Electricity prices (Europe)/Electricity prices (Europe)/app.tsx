// @name Electricity prices (Europe)
// @background #0b1020
// @refresh 900
// Today's and tomorrow's day-ahead electricity prices of a European bidding
// zone, the cheapest time to run an appliance, and where the country's power
// comes from now, from Energy-Charts (Fraunhofer ISE): open data, no account.
//
// Three views: Prices (the two days as bars, slot by slot, cheap to dear, the
// slot now marked; tap a bar, or turn a knob, to read one), Best time (the
// cheapest hours to run something from now, with a countdown and the next
// best ones), and Grid now: the power by source as a ring and over the last
// day, the renewable share and its traffic light ahead. A knob's turns and
// the next and previous keys move along the view; pressing the knob (the
// Action key) goes to the next view. Every one of those is a setting too, for
// a frame nobody touches: the view, the run length, a time to point at, and
// a cycle that walks the views by itself.
import { COUNTRIES, readMix, readPrices, readSignal, zoneOf } from './energycharts'
import type { Mix, Prices, Problem, Signal } from './energycharts'
import {
  barAt, barsOf, bestWindows, clock, dayName, dayStart, estimated, lengthText, levelOf, nextTimeOfDay, ordinal, parseTime,
  priceText, slotSeconds, startingNow, statsOf, unitText, untilText,
} from './prices'
import type { Bar, PriceSettings, Window } from './prices'
import {
  Chip, Icon, MixArea, MixRing, PriceChart, PriceClock, SOURCE_NAMES, ShareAhead, Tabs, aheadHours, barAtAngle, barAtX,
  gw, kindsOf, partsAt, squareIn, themeOf, unitsOf, windowLine,
} from './ui'
import type { Theme, U } from './ui'

const VIEWS = ['prices', 'best', 'grid']
const MINUTE = 60000
// A slot picked on the frame stays picked this long without a touch.
const PICK_LASTS = 15 * MINUTE
// How often the mix and the traffic light are read while the Grid view shows.
const MIX_EVERY = 15 * MINUTE
const SIGNAL_EVERY = 30 * MINUTE
// Tomorrow's prices are asked for from this time of day, this often.
const TOMORROW_FROM = 12 * 60 + 45
const TOMORROW_EVERY = 20 * MINUTE
// After a failed read, the next waits this long (unless asked).
const RETRY_AFTER = 5 * MINUTE

type Settings = PriceSettings & {
  zone: string
  country: string
  view: string
  hours: number
  doneBy: string
  cycle: number
  interval: number
}
function settingsOf(app): Settings {
  const zone = String(app.state.zone || 'DE-LU')
  const own = String(app.state.country || 'auto')
  return {
    zone,
    country: own !== 'auto' && COUNTRIES[own] ? own : zoneOf(zone).country || 'de',
    unit: app.state.unit === 'mwh' ? 'mwh' : 'ct',
    addOn: Number(app.state.addOn) || 0,
    vat: Math.max(0, Number(app.state.vat) || 0),
    view: VIEWS.indexOf(String(app.state.view)) >= 0 ? String(app.state.view) : 'prices',
    hours: Math.max(0.25, Math.min(12, Number(app.state.hours) || 2)),
    doneBy: String(app.state.doneBy || '').trim(),
    cycle: Math.max(0, Number(app.state.cycle) || 0),
    interval: Math.max(60, Number(app.state.readEvery) || 900),
  }
}

// The private fields as this render leaves them: frameos.setState shows in
// app.state by the next render, so within one the newest is read here.
function keeper(app) {
  const changed: Record<string, any> = {}
  return {
    get<T>(key: string): T | null {
      let value = key in changed ? changed[key] : app.state[key]
      if (typeof value === 'string') {
        try {
          value = value ? JSON.parse(value) : null
        } catch (e) {
          value = null
        }
      }
      return value && typeof value === 'object' ? (value as T) : null
    },
    put(key: string, value: any) {
      changed[key] = value
      frameos.setState(key, value)
    },
  }
}

// ---------------------------------------------------------------- what the keys and taps change

// What the last render showed, for onEvent and the handlers: the view, the
// starts of what the keys step along (bars, windows, hours of the mix) and
// where "now" is among them.
type Shown = { view: string; steps: number[]; now: number; trouble?: boolean }
// A slot, window or hour picked on the frame, until `until`.
type Cursor = { view: string; t?: number; i?: number; until: number }

const shownNow = (): Shown => (frameos.recall('shown') as any) || { view: 'prices', steps: [], now: -1 }
const cursorNow = (): Cursor | null => (frameos.recall('cursor') as any) || null
const ask = (what: string) => frameos.remember('ask', what)
const touched = () => frameos.remember('touched', Date.now())

function pickView(view: string) {
  touched()
  frameos.remember('cursor', null)
  frameos.remember('pickedView', view)
}
function stepView(by: number) {
  const shown = shownNow()
  const i = VIEWS.indexOf(shown.view)
  pickView(VIEWS[(i + by + VIEWS.length * 2) % VIEWS.length])
}
function pickHours(hours: number) {
  touched()
  frameos.remember('cursor', null)
  frameos.remember('pickedHours', hours)
}
// Picks the step `i` of the view showing (a bar, a window, an hour).
function pickStep(i: number) {
  const shown = shownNow()
  if (!shown.steps.length) return
  const at = Math.max(0, Math.min(shown.steps.length - 1, i))
  touched()
  frameos.remember('cursor', { view: shown.view, t: shown.steps[at] * 1000, i: at, until: Date.now() + PICK_LASTS } as Cursor)
}
// One step along the view showing, from what is picked or from now.
function move(by: number) {
  const shown = shownNow()
  if (!shown.steps.length) return false
  const cursor = cursorNow()
  const from = cursor && cursor.view === shown.view && cursor.until > Date.now() ? indexOf(shown, cursor) : Math.max(0, shown.now)
  pickStep(from + by)
  return true
}
function indexOf(shown: Shown, cursor: Cursor) {
  if (shown.view === 'best') return cursor.i || 0
  const t = (cursor.t || 0) / 1000
  let found = 0
  for (let i = 0; i < shown.steps.length; i++) if (shown.steps[i] <= t) found = i
  return found
}
function clearPick() {
  if (!cursorNow()) return false
  frameos.remember('cursor', null)
  return true
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const shown = shownNow()
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (shown.trouble && (role === 'primary' || role === 'refresh')) {
      ask('refresh')
      return true
    }
    if (role === 'next') return move(1)
    if (role === 'prev') return move(-1)
    if (role === 'primary' || role === 'refresh' || role === 'secondary') {
      stepView(1)
      return true
    }
    return false
  }
  if (context.event === 'back') {
    if (clearPick()) return true
    // A view picked on the frame: back to the one the settings name.
    const asked = String(frameos.recall('pickedView') || '')
    const picked = keeper(app).get<any>('picked')
    if ((asked && asked !== '__field') || (!asked && picked && picked.view)) {
      frameos.remember('pickedView', '__field')
      touched()
      return true
    }
    return false
  }
  if (context.event === 'forward') {
    stepView(1)
    return true
  }
  if (context.event === 'keyDown' && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    if (key === 'ArrowRight') return move(1)
    if (key === 'ArrowLeft') return move(-1)
    if (key === 'ArrowDown' || key === 'PageDown') {
      stepView(1)
      return true
    }
    if (key === 'ArrowUp' || key === 'PageUp') {
      stepView(-1)
      return true
    }
    if (key === '1' || key === '2' || key === '3') {
      pickView(VIEWS[Number(key) - 1])
      return true
    }
    if (key === 'Escape') return clearPick()
    return false
  }
  if (context.event === 'wheel') {
    const delta = Number(p.deltaY) || Number(p.deltaX) || 0
    return delta ? move(delta > 0 ? 1 : -1) : false
  }
  return false
}

// ---------------------------------------------------------------- reading

type Reads = Record<string, { at?: number; failed?: boolean; wait?: number }>

// Whether the prices kept are due to be read again: none for this zone,
// none for the slot now, or tomorrow's not in yet in the afternoon.
export function pricesDue(kept: Prices | null, zone: string, now: number, asked: boolean) {
  if (!kept || kept.z !== zone || !kept.s.length) return true
  const last = (kept.s[kept.s.length - 1] + slotSeconds(kept)) * 1000
  if (last <= now) return true
  if (asked && now - kept.at >= MINUTE) return true
  const d = new Date(now)
  const late = d.getHours() * 60 + d.getMinutes() >= TOMORROW_FROM
  return late && last < dayStart(now, 2) && now - kept.at >= TOMORROW_EVERY
}

// One read, kept to Energy-Charts' asking to wait and to a pause after a
// failure.
function mayRead(reads: Reads, key: string, now: number, asked: boolean) {
  const last = reads[key] || {}
  if (last.wait && now < last.wait) return false
  if (last.failed && !asked && last.at && now - last.at < RETRY_AFTER) return false
  return true
}
function noted(reads: Reads, key: string, now: number, problem?: Problem) {
  reads[key] = { at: now, failed: !!problem && !problem.none && !problem.wait, wait: problem?.wait }
}

// ---------------------------------------------------------------- the render

export function get(app, context) {
  const keep = keeper(app)
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const fast = app.frame.fast !== false
  const now = Date.now()
  const t = themeOf(app)
  const u = unitsOf(W, H, Number(app.frame.scale) || 1)
  const s = settingsOf(app)
  const asked = String(frameos.recall('ask') || '')
  if (asked) frameos.remember('ask', null)

  // ------------------------------------------------ which view, how many hours
  // A view or a length picked on the frame stands until the setting changes;
  // the private `seen` keeps what the settings said last time to tell.
  const seen = keep.get<any>('seen') || {}
  const picked = { view: '', hours: 0, ...(keep.get<any>('picked') || {}) }
  const pickedView = String(frameos.recall('pickedView') || '')
  const pickedHours = Number(frameos.recall('pickedHours') || 0)
  if (pickedView) {
    picked.view = pickedView === '__field' ? '' : pickedView
    frameos.remember('pickedView', null)
  }
  if (pickedHours) {
    picked.hours = pickedHours
    frameos.remember('pickedHours', null)
  }
  if (seen.view !== s.view) picked.view = ''
  if (seen.hours !== s.hours) picked.hours = 0
  // The cycle: a view at a time, as long as nobody touches the frame.
  const cycleMs = s.cycle * MINUTE
  const cycle = keep.get<any>('turn') || {}
  let cycled = false
  if (cycleMs > 0) {
    const last = Number(frameos.recall('touched') || 0)
    const since = Math.max(Number(cycle.at) || 0, last)
    if (!cycle.at) keep.put('turn', { at: now })
    else if (now - since >= cycleMs) {
      const from = VIEWS.indexOf(picked.view || s.view)
      picked.view = VIEWS[(from + 1) % VIEWS.length]
      keep.put('turn', { at: now })
      frameos.remember('cursor', null)
      cycled = true
    }
  }
  if (seen.view !== s.view || seen.hours !== s.hours) keep.put('seen', { view: s.view, hours: s.hours })
  const before = keep.get<any>('picked') || {}
  if ((before.view || '') !== picked.view || (before.hours || 0) !== picked.hours) keep.put('picked', picked)

  // ------------------------------------------------ done once: a time to point at
  let note = ''
  const pointAt = String(app.state.slot ?? '').trim()
  if (pointAt) {
    const at = parseTime(pointAt, now)
    if (at === null) note = `“${pointAt}” is no time the frame can read: write 18:30, or tomorrow 07:00.`
    else {
      frameos.remember('cursor', { view: 'prices', t: at, until: Math.max(at + 15 * MINUTE, now + 60 * MINUTE) } as Cursor)
      picked.view = 'prices'
      keep.put('picked', picked)
      note = `${dayName(at, now)} ${clock(at)}, as the settings asked.`
    }
    keep.put('slot', '')
  }
  const view = picked.view || s.view
  const hours = picked.hours || s.hours

  // ------------------------------------------------ Energy-Charts, as seldom as it can be
  const reads: Reads = { ...(keep.get<Reads>('reads') || {}) }
  const readsBefore = JSON.stringify(reads)
  let problem: Problem | null = null
  const zone = zoneOf(s.zone)
  const refresh = asked === 'refresh'
  let prices = keep.get<Prices>('prices')
  if (prices && prices.z !== s.zone) prices = null
  if (pricesDue(prices, s.zone, now, refresh) && mayRead(reads, 'price', now, refresh)) {
    const got = readPrices(s.zone, dayStart(now), dayStart(now, 2), now)
    noted(reads, 'price', now, got.problem)
    if (got.data) {
      prices = got.data
      keep.put('prices', prices)
    } else if (got.problem && !(got.problem.none && prices)) {
      problem = got.problem.none ? { ...got.problem, text: `Energy-Charts has no prices for ${zone.name} (${zone.code}) for today yet. The frame asks again later.` } : got.problem
    }
  }
  let mix = keep.get<Mix>('mix')
  let signal = keep.get<Signal>('signal')
  if (mix && mix.c !== s.country) mix = null
  if (signal && signal.c !== s.country) signal = null
  if (view === 'grid') {
    if ((!mix || refresh || now - mix.at >= MIX_EVERY) && mayRead(reads, 'mix', now, refresh)) {
      const got = readMix(s.country, now)
      noted(reads, 'mix', now, got.problem)
      if (got.data) {
        mix = got.data
        keep.put('mix', mix)
      } else if (got.problem && !mix) problem = got.problem.none ? { ...got.problem, text: `Energy-Charts has no numbers for the power made in ${COUNTRIES[s.country] || s.country} in the last day.` } : got.problem
      else if (got.problem && !got.problem.none) problem = got.problem
    }
    const signalEnds = signal && signal.s.length ? signal.s[signal.s.length - 1] * 1000 : 0
    if ((!signal || refresh || now - signal.at >= SIGNAL_EVERY || signalEnds < now) && mayRead(reads, 'signal', now, refresh)) {
      const got = readSignal(s.country, now)
      noted(reads, 'signal', now, got.problem)
      if (got.data) {
        signal = got.data
        keep.put('signal', signal)
      } else if (got.problem?.none) {
        signal = { c: s.country, at: now, s: [], share: [], light: [], sub: false }
        keep.put('signal', signal)
      } else if (got.problem && !problem) problem = got.problem
    }
  }
  if (JSON.stringify(reads) !== readsBefore) keep.put('reads', reads)
  // A problem stays up until a read goes through.
  if (problem) frameos.remember('problem', problem)
  else if (Object.keys(reads).some((key) => reads[key].at === now)) frameos.remember('problem', null)
  else problem = (frameos.recall('problem') as any) || null

  // ------------------------------------------------ what is shown
  const hourly = !fast || (!round && barWidth(W, prices) < 3)
  const bars = barsOf(prices, s, dayStart(now), hourly)
  const nowBar = barAt(bars, now)
  const cursor = cursorNow()
  const live = cursor && cursor.view === view && cursor.until > now ? cursor : null
  const doneBy = s.doneBy ? nextTimeOfDay(s.doneBy, now) : null
  if (s.doneBy && doneBy === null && view === 'best' && !note) note = `Done by “${s.doneBy}” is no time the frame can read: write 07:00.`
  const windows = bestWindows(prices, s, now, hours, doneBy, 4)

  // ------------------------------------------------ when to look again
  const slotEnd = nowBar >= 0 ? bars[nowBar].end : now + 15 * MINUTE
  let sleep = Math.min(s.interval * 1000, slotEnd - now + 3000)
  if (fast && view === 'best') sleep = Math.min(sleep, MINUTE - (now % MINUTE) + 1000)
  if (cycleMs > 0) sleep = Math.min(sleep, Math.max(5000, cycleMs - (now - (keep.get<any>('turn')?.at || now))))
  // The next read of the prices that may go through: tomorrow's in the
  // afternoon, or again after a failure or a wait.
  const last = reads.price || {}
  const nextRead = Math.max(last.wait || 0, last.failed ? (last.at || 0) + RETRY_AFTER : 0)
  if (prices && pricesDue({ ...prices, at: now - TOMORROW_EVERY }, s.zone, now, false)) sleep = Math.min(sleep, Math.max(nextRead, prices.at + TOMORROW_EVERY) - now + 1000)
  else if (!prices && problem && !problem.none) sleep = Math.min(sleep, Math.max(nextRead, now + MINUTE) - now + 1000)
  if (live && fast) sleep = Math.min(sleep, live.until - now + 1000)
  frameos.setNextSleep(Math.max(20, Math.round(sleep / 1000)))

  const credit = creditOf(view, prices)
  const tomorrowSoon = !!prices && bars.length > 0 && !bars.some((bar) => bar.day === 1)
  const page: PageProps = { t, u, W, H, round, view, problem, note, credit, title: view === 'grid' ? capital(COUNTRIES[s.country] || s.country.toUpperCase()) : zone.name, small: Math.min(W, H) < 360, corner: context.cornerRadius || 0 }

  if (view === 'grid') {
    if (!mix) {
      frameos.remember('shown', { view, steps: [], now: -1, trouble: true } as Shown)
      return <Trouble {...page} text={problem ? problem.text : 'Reading the power mix…'} />
    }
    const steps = hourSteps(mix)
    const at = live ? indexOf({ view, steps, now: steps.length - 1 }, live) : steps.length - 1
    frameos.remember('shown', { view, steps, now: steps.length - 1 } as Shown)
    const slot = slotOfHour(mix, steps[at])
    const price = nowBar >= 0 ? bars[nowBar] : null
    return <GridView {...page} mix={mix} signal={signal} slot={slot} picked={!!live} price={price} unit={s.unit} country={s.country} />
  }
  if (!prices || !bars.length) {
    frameos.remember('shown', { view, steps: [], now: -1, trouble: true } as Shown)
    return <Trouble {...page} text={problem ? problem.text : `Reading the prices for ${zone.name}…`} />
  }
  if (view === 'best') {
    const pick = live ? Math.min(windows.length - 1, Math.max(0, live.i || 0)) : 0
    frameos.remember('shown', { view, steps: windows.map((w) => Math.floor(w.t / 1000)), now: 0 } as Shown)
    const versus = startingNow(prices, s, now, hours)
    return (
      <BestView {...page} bars={bars} now={now} windows={windows} pick={pick} hours={hours} doneBy={doneBy} versus={versus}
        unit={s.unit} estimate={estimated(s)} tomorrowSoon={tomorrowSoon} />
    )
  }
  const sel = live ? barAt(bars, live.t || 0) : -1
  frameos.remember('shown', { view, steps: bars.map((bar) => Math.floor(bar.t / 1000)), now: nowBar } as Shown)
  return <PricesView {...page} bars={bars} now={now} sel={sel} nowBar={nowBar} unit={s.unit} estimate={estimated(s)} tomorrowSoon={tomorrowSoon} hourly={hourly} fast={fast} />
}

// How wide one slot's bar would be on this panel's chart.
function barWidth(W: number, prices: Prices | null) {
  const slots = prices ? Math.min(192, Math.max(96, prices.s.length)) : 192
  return (W - 60) / slots
}

// The mix's slots an hour apart (unix seconds), the newest last.
function hourSteps(mix: Mix) {
  const steps: number[] = []
  for (let i = 0; i < mix.s.length; i++) if (mix.s[i] % 3600 === 0 || i === mix.s.length - 1) steps.push(mix.s[i])
  return steps
}
function slotOfHour(mix: Mix, start: number) {
  const i = mix.s.indexOf(start)
  return i >= 0 ? i : mix.s.length - 1
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

function creditOf(view: string, prices: Prices | null) {
  if (view === 'grid') return 'Energy-Charts.info, CC BY 4.0'
  if (!prices) return 'Energy-Charts.info'
  if (prices && prices.cc) return 'Energy-Charts.info · prices Bundesnetzagentur | SMARD.de, CC BY 4.0'
  return 'Energy-Charts.info · prices for private use'
}

// ---------------------------------------------------------------- words

const LIGHT_WORDS: Record<string, string> = {
  '2': 'Green: a high renewable share',
  '1': 'Yellow: an average renewable share',
  '0': 'Red: a low renewable share',
  '-1': 'Red: the grid is congested',
}
const LIGHT_SHORT: Record<string, string> = { '2': 'Green', '1': 'Yellow', '0': 'Red', '-1': 'Congested' }

// ---------------------------------------------------------------- the page around a view

type PageProps = {
  t: Theme
  u: U
  W: number
  H: number
  round: boolean
  view: string
  problem: Problem | null
  note: string
  credit: string
  title: string
  small: boolean
  corner: number // the glass's rounded corners (context.cornerRadius)
}

// Clear of the glass's rounded corners (docs/scene-guide.md "Rounded
// corners"): the tabs sit in from the top corners (on a watch what is under
// them would be in the corners too), and the credit's line pads its ends,
// over two lines where it then needs them.
function cornersOf(v: PageProps) {
  const { u } = v
  const m = u(v.small ? 10 : 16)
  const top = Math.max(m, Math.ceil(v.corner * 0.35))
  const ends = Math.max(0, Math.ceil(v.corner * 0.6) - m)
  const wraps = ends > 0 && typeof frameos.measureText === 'function'
    ? frameos.measureText([v.credit], { className: `text-[${u(12)}px]`, width: v.W - 2 * (m + ends) })[0] : 0
  const footH = wraps > u(12) * 2 ? Math.max(u(16), Math.ceil(wraps)) : u(16)
  return { m, top, ends, footH }
}

// The tabs and the zone over the view, the credit under it, and a line for
// a problem or something the settings asked.
function Page(v: PageProps & { children: any; aside?: string; bodyH: number }) {
  const { t, u } = v
  const { m, top, ends, footH } = cornersOf(v)
  const banner = v.problem ? v.problem.text : v.note
  return (
    <div className={`flex flex-col w-[${v.W}px] h-[${v.H}px] p-[${m}px] pt-[${top}px] gap-[${u(8)}px] ${t.page}`}>
      <div className={`flex items-center gap-[${u(10)}px] h-[${u(30)}px] px-[${top - m}px]`}>
        <Tabs t={t} u={u} view={v.view} onPick={pickView} small={v.small || v.W < 560} />
        <div className="flex-1" />
        {v.W >= 560 ? <span className={`text-[${u(15)}px] font-semibold truncate ${t.muted}`}>{v.title}</span> : null}
      </div>
      {banner ? (
        <div onClick={() => ask('refresh')} className={`flex items-center gap-[${u(8)}px] rounded-[${u(10)}px] px-[${u(10)}px] py-[${u(4)}px] h-[${u(26)}px] ${v.problem ? t.banner : t.chip}`}>
          <Icon name={!v.problem ? 'clock' : v.problem.none ? 'chart' : 'offline'} size={u(15)} />
          <span className={`flex-1 text-[${u(13)}px] truncate`}>{banner}</span>
        </div>
      ) : null}
      <div className={`flex flex-col h-[${v.bodyH}px] min-h-0`}>{v.children}</div>
      <div className={`flex items-center gap-[${u(10)}px] h-[${footH}px] px-[${ends}px] text-[${u(12)}px] ${t.muted}`}>
        <span className={`flex-1 ${footH > u(16) ? 'line-clamp-2' : 'truncate'}`}>{v.credit}</span>
        {v.aside ? <span className="truncate">{v.aside}</span> : null}
      </div>
    </div>
  )
}
// The height a view's own part gets inside Page.
function bodyHeight(v: PageProps) {
  const { u } = v
  const { m, top, footH } = cornersOf(v)
  const banner = v.problem || v.note ? u(26) + u(8) : 0
  return v.H - top - m - u(30) - footH - 2 * u(8) - banner
}

// A round panel: the dial fills it, the words go in its middle.
function RoundPage(v: PageProps & { children: any; middle: any; onMiddle?: () => void }) {
  const { t, u, W, H } = v
  const D = Math.min(W, H)
  const inner = Math.round(D * 0.5)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - D) >> 1}px] top-[${(H - D) >> 1}px] w-[${D}px] h-[${D}px]`}>{v.children}</div>
      <div onClick={v.onMiddle || (() => stepView(1))}
        className={`absolute left-[${(W - inner) >> 1}px] top-[${(H - inner) >> 1}px] w-[${inner}px] h-[${inner}px] flex flex-col items-center justify-center gap-[${u(2)}px]`}>
        {v.middle}
      </div>
    </div>
  )
}

function Trouble(v: PageProps & { text: string }) {
  const { t, u } = v
  const side = v.round ? squareIn(v.W, v.H) : 0
  const body = (
    <div className={`flex flex-col items-center justify-center gap-[${u(14)}px] w-full h-full`}>
      <Icon name={!v.problem ? 'bolt' : v.problem.none ? 'chart' : 'offline'} size={u(44)} />
      <span className={`text-[${u(18)}px] text-center max-w-[${Math.round((side || v.W) * 0.85)}px]`}>{v.text}</span>
      {v.problem ? (
        <div onClick={() => ask('refresh')} className={`flex items-center gap-[${u(8)}px] rounded-full px-[${u(20)}px] py-[${u(10)}px] ${t.tabOn}`}>
          <Icon name="refresh" size={u(18)} />
          <span className={`text-[${u(16)}px] font-semibold`}>Try again</span>
        </div>
      ) : null}
    </div>
  )
  if (v.round) {
    return (
      <div className={`relative w-[${v.W}px] h-[${v.H}px] ${t.page}`}>
        <div className={`absolute left-[${(v.W - side) >> 1}px] top-[${(v.H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>{body}</div>
      </div>
    )
  }
  return (
    <Page {...v} problem={null} bodyH={bodyHeight({ ...v, problem: null })}>
      {body}
    </Page>
  )
}

// ---------------------------------------------------------------- prices

type PricesProps = PageProps & {
  bars: Bar[]
  now: number
  sel: number
  nowBar: number
  unit: string
  estimate: boolean
  tomorrowSoon: boolean
  hourly: boolean
  fast: boolean
}

// The bar a price block speaks of, and how it is labeled.
function focusOf(v: { bars: Bar[]; sel: number; nowBar: number; now: number }) {
  const i = v.sel >= 0 ? v.sel : v.nowBar >= 0 ? v.nowBar : 0
  const bar = v.bars[i]
  const label = v.sel >= 0 ? `${dayName(bar.t, v.now)} · ${clock(bar.t)}–${clock(bar.end)}` : `Now · ${clock(bar.t)}–${clock(bar.end)}`
  return { i, bar, label }
}
function rankText(bar: Bar, now: number) {
  if (!bar.of) return ''
  const day = bar.day === 0 ? 'today' : 'tomorrow'
  if (bar.rank === 1) return `the cheapest ${bar.end - bar.t > 900000 ? 'hour' : 'slot'} ${day}`
  if (bar.rank === bar.of) return `the dearest ${day}`
  return `${ordinal(bar.rank)} cheapest of ${bar.of} ${day}`
}
const tintOf = (t: Theme, bar: Bar, bars: Bar[]) => {
  if (t.look === 'high' || bar.v === null) return ''
  const values = bars.map((each) => each.v).filter((v) => v !== null) as number[]
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const color = t.price(hi > lo ? (bar.v - lo) / (hi - lo) : 0.5, bar.market !== null && bar.market < 0)
  return t.look === 'ink' && color === '#ffff00' ? '' : `text-[${color}]`
}

function BigPrice({ t, u, bar, bars, unit, size }: { t: Theme; u: U; bar: Bar; bars: Bar[]; unit: string; size: number }) {
  return (
    <div className={`flex items-end gap-[${u(6)}px]`}>
      <span className={`text-[${size}px] font-bold leading-none ${tintOf(t, bar, bars)}`}>{priceText(bar.v, unit)}</span>
      <span className={`text-[${Math.round(size * 0.32)}px] font-semibold pb-[${Math.round(size * 0.06)}px] ${t.muted}`}>{unitText(unit)}</span>
    </div>
  )
}

function Stat({ t, u, label, value, sub }: { t: Theme; u: U; label: string; value: string; sub: string }) {
  return (
    <div className={`flex flex-col flex-1 min-w-0 rounded-[${u(12)}px] px-[${u(10)}px] py-[${u(6)}px] ${t.card}`}>
      <span className={`text-[${u(12)}px] uppercase font-semibold truncate ${t.muted}`}>{label}</span>
      <span className={`text-[${u(22)}px] font-bold leading-tight`}>{value}</span>
      <span className={`text-[${u(12)}px] truncate ${t.muted}`}>{sub}</span>
    </div>
  )
}

function DayStats({ t, u, bars, day, unit, now }: { t: Theme; u: U; bars: Bar[]; day: number; unit: string; now: number }) {
  const mine = bars.filter((bar) => bar.day === day)
  const stats = statsOf(mine)
  if (!stats) return null
  const lowest = mine.find((bar) => bar.v === stats.lo)
  const highest = mine.find((bar) => bar.v === stats.hi)
  const name = day === 0 ? 'today' : 'tomorrow'
  return (
    <div className={`flex gap-[${u(8)}px] min-w-0`}>
      <Stat t={t} u={u} label="Low" value={priceText(stats.lo, unit)} sub={lowest ? `at ${clock(lowest.t)}` : ''} />
      <Stat t={t} u={u} label="Average" value={priceText(stats.avg, unit)} sub={name} />
      <Stat t={t} u={u} label="High" value={priceText(stats.hi, unit)} sub={highest ? `at ${clock(highest.t)}` : ''} />
    </div>
  )
}

function PriceWords(v: PricesProps & { size: number; compact?: boolean }) {
  const { t, u } = v
  const { bar, label } = focusOf(v)
  const level = levelOf(bar)
  const values = v.bars.map((each) => each.v).filter((x) => x !== null) as number[]
  const f = bar.v === null || values.length < 2 ? 0.5 : (bar.v - Math.min(...values)) / Math.max(1e-6, Math.max(...values) - Math.min(...values))
  const dot = t.look === 'high' ? '' : t.price(f, level.level < 0)
  const when = v.sel >= 0 && bar.t > v.now ? ` · ${untilText(bar.t, v.now)}` : ''
  return (
    <div className={`flex flex-col gap-[${u(4)}px] min-w-0`}>
      <span className={`text-[${u(13)}px] uppercase font-semibold truncate ${t.muted}`}>{`${label}${when}`}</span>
      <BigPrice t={t} u={u} bar={bar} bars={v.bars} unit={v.unit} size={v.size} />
      <div className={`flex items-center gap-[${u(6)}px] min-w-0`}>
        {level.word ? <Chip t={t} u={u} text={level.word} color={dot || undefined} /> : null}
        {v.compact ? null : <span className={`text-[${u(13)}px] truncate ${t.muted}`}>{rankText(bar, v.now)}</span>}
      </div>
    </div>
  )
}

function chartTap(v: { bars: Bar[]; u: U }, W: number) {
  return (e: any) => {
    const i = barAtX(e.localX, e.width || W, v.bars.length, v.u)
    if (i >= 0) pickStep(i)
  }
}

function PricesView(v: PricesProps) {
  const { t, u, W, H } = v
  const focus = focusOf(v)
  const aside = v.tomorrowSoon ? "Tomorrow's prices come in the early afternoon" : v.estimate ? 'With your add-on and VAT' : ''
  if (v.round) return <PricesRound {...v} />
  const bodyH = bodyHeight(v)
  const innerW = W - 2 * u(v.small ? 10 : 16)
  const wide = W >= H * 1.2
  const tall = H >= W * 1.2
  let head: any
  let headH: number
  if (v.small) {
    headH = u(90)
    head = <PriceWords {...v} size={u(40)} compact />
  } else if (wide) {
    headH = u(96)
    head = (
      <div className={`flex items-center gap-[${u(16)}px] h-[${headH}px]`}>
        <div className="flex-1 min-w-0">
          <PriceWords {...v} size={u(52)} />
        </div>
        <div className={`w-[${Math.round(innerW * 0.46)}px]`}>
          <DayStats t={t} u={u} bars={v.bars} day={focus.bar.day} unit={v.unit} now={v.now} />
        </div>
      </div>
    )
  } else if (tall) {
    headH = u(96) + u(76) + u(10)
    head = (
      <div className={`flex flex-col gap-[${u(10)}px] h-[${headH}px]`}>
        <PriceWords {...v} size={u(56)} />
        <DayStats t={t} u={u} bars={v.bars} day={focus.bar.day} unit={v.unit} now={v.now} />
      </div>
    )
  } else {
    headH = u(92)
    head = <PriceWords {...v} size={u(48)} />
  }
  const chartH = Math.max(u(80), bodyH - headH - u(8))
  return (
    <Page {...v} aside={aside} bodyH={bodyH}>
      <div className={`flex flex-col gap-[${u(8)}px]`}>
        <div className={`h-[${headH}px] min-w-0`}>{head}</div>
        <div onClick={chartTap(v, innerW)}
          onPointerMove={(e: any) => {
            if (!e.buttons || !v.fast) return false
            chartTap(v, innerW)(e)
          }}
          className={`w-[${innerW}px] h-[${chartH}px]`}>
          <PriceChart t={t} W={innerW} H={chartH} u={u} bars={v.bars} now={v.now} sel={v.sel} />
        </div>
      </div>
    </Page>
  )
}
function PricesRound(v: PricesProps) {
  const { t, u, W, H } = v
  const D = Math.min(W, H)
  const ring = clockBars(v.bars, v.now)
  const focus = focusOf(v)
  const sel = v.sel >= 0 ? ring.indexOf(v.bars[v.sel]) : -1
  const level = levelOf(focus.bar)
  return (
    <RoundPage {...v} middle={
      <>
        <span className={`text-[${u(14)}px] uppercase font-semibold ${t.muted}`}>{v.sel >= 0 ? `${dayName(focus.bar.t, v.now, true)} ${clock(focus.bar.t)}` : `Now ${clock(focus.bar.t)}`}</span>
        <span className={`text-[${u(54)}px] font-bold leading-none ${tintOf(t, focus.bar, v.bars)}`}>{priceText(focus.bar.v, v.unit)}</span>
        <span className={`text-[${u(15)}px] font-semibold ${t.muted}`}>{unitText(v.unit)}</span>
        {level.word ? <span className={`text-[${u(14)}px] font-semibold`}>{level.word}</span> : null}
      </>
    }>
      <div onClick={(e: any) => {
        const i = barAtAngle(e.localX, e.localY, e.width || D, ring)
        if (i >= 0) pickStep(v.bars.indexOf(ring[i]))
        else stepView(1)
      }} className={`relative w-[${D}px] h-[${D}px]`}>
        <PriceClock t={t} D={D} bars={ring} now={v.now} sel={sel} />
      </div>
    </RoundPage>
  )
}

// The bars of the next 24 hours from the hour now, for the dial: where
// tomorrow's are not out yet, today's of that hour, which are past.
function clockBars(bars: Bar[], now: number) {
  const from = now - (now % 3600000)
  const ahead = bars.filter((bar) => bar.t >= from && bar.t < from + 86400000)
  const covered = (t: number) => ahead.some((bar) => bar.t === t + 86400000)
  const before = bars.filter((bar) => bar.t < from && bar.t >= from - 86400000 && !covered(bar.t))
  const current = bars.filter((bar) => bar.t < from && bar.end > from)
  return [...before, ...current, ...ahead].filter((bar, i, all) => all.indexOf(bar) === i)
}

// ---------------------------------------------------------------- the best time

type BestProps = PageProps & {
  bars: Bar[]
  now: number
  windows: Window[]
  pick: number
  hours: number
  doneBy: number | null
  versus: number | null
  unit: string
  estimate: boolean
  tomorrowSoon: boolean
}

const HOUR_CHOICES = [1, 2, 3, 4]

function litRange(bars: Bar[], w: Window | undefined): [number, number] | null {
  if (!w) return null
  let a = -1
  let b = -1
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].end > w.t && bars[i].t < w.end) {
      if (a < 0) a = i
      b = i
    }
  }
  return a < 0 ? null : [a, b]
}
function savingText(w: Window, versus: number | null, unit: string, short: boolean) {
  if (versus === null || Math.abs(versus) < 1e-6) return ''
  if (w.t <= Date.now() + 60000) return 'Now is the best time'
  const nowText = short ? 'now' : `starting now at ${priceText(versus, unit)}`
  if (versus <= w.avg) return short ? `Now: ${priceText(versus, unit)}` : `Starting now costs ${priceText(versus, unit)}`
  // A share where both are prices paid; the difference where one is not.
  if (w.avg > 0) return `${Math.round(((versus - w.avg) / versus) * 100)}% less than ${nowText}`
  return `${priceText(versus - w.avg, unit)}${short ? '' : ` ${unitText(unit)}`} less than ${nowText}`
}

function BestView(v: BestProps) {
  const { t, u, W, H } = v
  const w = v.windows[v.pick]
  const aside = v.tomorrowSoon ? "Tomorrow's prices come in the early afternoon" : v.estimate ? 'With your add-on and VAT' : ''
  if (v.round) return <BestRound {...v} />
  const bodyH = bodyHeight(v)
  const innerW = W - 2 * u(v.small ? 10 : 16)
  // The start and its price side by side, but on a tall panel.
  const wide = W >= H * 0.9
  const titleH = u(32)
  const title = (
    <div className={`flex items-center gap-[${u(8)}px] h-[${titleH}px] min-w-0`}>
      <span className={`flex-1 text-[${u(v.small ? 15 : 19)}px] font-bold truncate`}>
        {`Best time to run for ${lengthText(v.hours)}${v.doneBy ? `, done by ${clock(v.doneBy)}` : ''}`}
      </span>
      {v.small ? null : HOUR_CHOICES.map((h) => (
        <div onClick={() => pickHours(h)} className={`rounded-full px-[${u(10)}px] py-[${u(3)}px] ${h === v.hours ? t.tabOn : t.tab}`}>
          <span className={`text-[${u(13)}px] font-semibold`}>{`${h} h`}</span>
        </div>
      ))}
    </div>
  )
  if (!w) {
    return (
      <Page {...v} aside={aside} bodyH={bodyH}>
        {title}
        <div className="flex-1 flex flex-col items-center justify-center">
          <span className={`text-[${u(18)}px] text-center`}>
            {v.doneBy ? `No ${lengthText(v.hours)} fit between now and ${clock(v.doneBy)}.` : `The prices known ahead do not reach ${lengthText(v.hours)} yet.`}
          </span>
          <span className={`text-[${u(14)}px] text-center ${t.muted}`}>{v.tomorrowSoon ? "Tomorrow's prices come in the early afternoon." : ''}</span>
        </div>
      </Page>
    )
  }
  const startsNow = w.t <= v.now + 60000
  const hero = (
    <div className={`flex ${wide ? 'flex-row items-center' : 'flex-col'} gap-[${u(wide ? 18 : 8)}px] min-w-0`}>
      <div className={`flex flex-col gap-[${u(2)}px] min-w-0 ${wide ? 'flex-1' : ''}`}>
        <span className={`text-[${u(13)}px] uppercase font-semibold ${t.muted}`}>{v.pick ? `${ordinal(v.pick + 1)} best` : 'Start'}</span>
        <span className={`text-[${u(v.small ? 40 : 54)}px] font-bold leading-none`}>{startsNow ? 'Now' : clock(w.t)}</span>
        <span className={`text-[${u(14)}px] truncate ${t.muted}`}>
          {startsNow ? `Until ${clock(w.end)}` : `${dayName(w.t, v.now)} · ${untilText(w.t, v.now)} · until ${clock(w.end)}`}
        </span>
      </div>
      <div className={`flex flex-col gap-[${u(2)}px] rounded-[${u(14)}px] px-[${u(14)}px] py-[${u(8)}px] min-w-0 ${t.card} ${wide ? `w-[${Math.round(innerW * 0.44)}px]` : ''}`}>
        <span className={`text-[${u(12)}px] uppercase font-semibold ${t.muted}`}>Average then</span>
        <div className={`flex items-end gap-[${u(6)}px]`}>
          <span className={`text-[${u(30)}px] font-bold leading-none`}>{priceText(w.avg, v.unit)}</span>
          <span className={`text-[${u(13)}px] font-semibold ${t.muted}`}>{unitText(v.unit)}</span>
        </div>
        <span className={`text-[${u(13)}px] truncate ${t.muted}`}>{savingText(w, v.versus, v.unit, innerW < 600) || `From ${priceText(w.lo, v.unit)} to ${priceText(w.hi, v.unit)}`}</span>
      </div>
    </div>
  )
  const heroH = wide ? u(90) : u(196)
  const others = v.windows.map((each, i) => ({ each, i })).filter((x) => x.i !== v.pick).slice(0, v.small ? 0 : 3)
  const listH = others.length ? u(48) : 0
  const chartH = Math.max(u(70), bodyH - titleH - heroH - listH - u(8) * 3)
  const range = litRange(v.bars, w)
  return (
    <Page {...v} aside={aside} bodyH={bodyH}>
      <div className={`flex flex-col gap-[${u(8)}px]`}>
        {title}
        <div className={`h-[${heroH}px]`}>{hero}</div>
        <div className={`w-[${innerW}px] h-[${chartH}px]`}>
          <PriceChart t={t} W={innerW} H={chartH} u={u} bars={v.bars} now={v.now} sel={-1} lit={range} />
        </div>
        {others.length ? (
          <div className={`flex gap-[${u(8)}px] h-[${listH}px]`}>
            {others.map(({ each, i }) => (
              <div onClick={() => pickStep(i)} className={`flex flex-col flex-1 min-w-0 rounded-[${u(12)}px] px-[${u(10)}px] py-[${u(4)}px] ${t.card}`}>
                <span className={`text-[${u(14)}px] font-semibold truncate`}>{`${ordinal(i + 1)} · ${windowLine(each)}`}</span>
                <span className={`text-[${u(12)}px] truncate ${t.muted}`}>{`${priceText(each.avg, v.unit)} ${unitText(v.unit)} · ${each.t <= v.now + 60000 ? 'now' : untilText(each.t, v.now)}`}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </Page>
  )
}

function BestRound(v: BestProps) {
  const { t, u } = v
  const ring = clockBars(v.bars, v.now)
  const w = v.windows[v.pick]
  const lit = litRange(ring, w)
  const startsNow = !!w && w.t <= v.now + 60000
  return (
    <RoundPage {...v} middle={
      w ? (
        <>
          <span className={`text-[${u(13)}px] uppercase font-semibold ${t.muted}`}>{`${lengthText(v.hours)} · ${v.pick ? `${ordinal(v.pick + 1)} best` : 'best start'}`}</span>
          <span className={`text-[${u(52)}px] font-bold leading-none`}>{startsNow ? 'Now' : clock(w.t)}</span>
          <span className={`text-[${u(15)}px] font-semibold`}>{startsNow ? `until ${clock(w.end)}` : untilText(w.t, v.now)}</span>
          <span className={`text-[${u(14)}px] ${t.muted}`}>{`${priceText(w.avg, v.unit)} ${unitText(v.unit)}`}</span>
        </>
      ) : (
        <span className={`text-[${u(15)}px] text-center`}>{`No ${lengthText(v.hours)} known ahead yet`}</span>
      )
    }>
      <PriceClock t={t} D={Math.min(v.W, v.H)} bars={ring} now={v.now} sel={-1} lit={lit} />
    </RoundPage>
  )
}

// ---------------------------------------------------------------- the grid

type GridProps = PageProps & { mix: Mix; signal: Signal | null; slot: number; picked: boolean; price: Bar | null; unit: string; country: string }

// The renewable share at a slot: the signal's (it has the forecast too),
// else what the mix says of it.
function shareAt(mix: Mix, signal: Signal | null, slot: number, now: number) {
  const at = mix.s[slot]
  if (signal) {
    for (let i = signal.s.length - 1; i >= 0; i--) {
      if (signal.s[i] <= at && signal.share[i] !== null) return { share: signal.share[i] as number, light: signal.light[i] }
    }
  }
  return { share: mix.ren[slot] ?? null, light: null }
}
function lightNow(signal: Signal | null, now: number) {
  if (!signal) return null
  let found: number | null = null
  for (let i = 0; i < signal.s.length; i++) if (signal.s[i] * 1000 <= now) found = signal.light[i]
  return found
}

function Legend({ t, u, parts, rows, total }: { t: Theme; u: U; parts: { key: string; mw: number }[]; rows: number; total: number }) {
  // The biggest sources, then one row for the rest ("Other" among it, so
  // there are never two rows of leftovers).
  const sorted = parts.filter((part) => part.mw > 0).sort((a, b) => b.mw - a.mw)
  const named = sorted.filter((part) => part.key !== 'other')
  const other = sorted.find((part) => part.key === 'other')
  const shown = named.slice(0, rows)
  const rest = named.slice(rows).reduce((sum, part) => sum + part.mw, 0)
  const items = rest > 0 ? [...shown, { key: 'more', mw: rest + (other ? other.mw : 0) }] : other ? [...shown, other] : shown
  return (
    <div className={`flex flex-col gap-[${u(3)}px] min-w-0 flex-1`}>
      {items.map((part) => {
        const exact = total > 0 ? (part.mw / total) * 100 : 0
        const share = exact > 0 && exact < 0.5 ? '<1' : String(Math.round(exact))
        const color = part.key === 'more' ? (t.look === 'color' ? '#475569' : '#ffffff') : t.source(part.key)
        return (
          <div className={`flex items-center gap-[${u(8)}px] min-w-0`}>
            {t.look === 'high' ? (
              <div className={`w-[${u(46)}px] h-[${u(10)}px] border border-black`}>
                <div className={`h-[${u(10)}px] w-[${Math.max(1, Math.round((u(46) - 2) * (part.mw / Math.max(1, total))))}px] bg-black`} />
              </div>
            ) : (
              <div className={`w-[${u(12)}px] h-[${u(12)}px] rounded-[${u(3)}px] bg-[${color}] ${color === '#ffffff' || t.look === 'ink' ? 'border border-black' : ''}`} />
            )}
            <span className={`flex-1 text-[${u(14)}px] truncate`}>{part.key === 'more' ? 'The rest' : SOURCE_NAMES[part.key] || part.key}</span>
            <span className={`text-[${u(14)}px] font-semibold`}>{`${gw(part.mw)} GW`}</span>
            <span className={`w-[${u(38)}px] text-right text-[${u(13)}px] ${t.muted}`}>{`${share}%`}</span>
          </div>
        )
      })}
    </div>
  )
}

function GridView(v: GridProps) {
  const { t, u, W, H, mix, signal } = v
  const at = mix.s[v.slot] * 1000
  const now = Date.now()
  // A panel without color shows renewable or not in its ring and chart, and
  // each source in its list.
  const ringParts = partsAt(t, mix, v.slot)
  const listParts = t.look === 'high' ? partsAt({ ...t, look: 'color' } as Theme, mix, v.slot) : ringParts
  const total = ringParts.reduce((sum, part) => sum + part.mw, 0)
  const { share, light } = shareAt(mix, signal, v.slot, now)
  const lightShown = v.picked ? light : lightNow(signal, now) ?? light
  const atText = v.picked ? `${dayName(at, now)} ${clock(at)}` : `Newest: ${clock(at)}`
  const hasAhead = !!signal && aheadHours(signal, now).length > 1
  if (v.round) return <GridRound {...v} parts={ringParts} share={share} light={lightShown} atText={atText} />
  const bodyH = bodyHeight(v)
  const innerW = W - 2 * u(v.small ? 10 : 16)
  const wide = W >= H * 1.2
  const tall = H >= W * 1.2
  const titleH = u(32)
  const priceChip = v.price && v.price.v !== null ? `${priceText(v.price.v, v.unit)} ${unitText(v.unit)} now` : ''
  const title = (
    <div className={`flex items-center gap-[${u(8)}px] h-[${titleH}px] min-w-0`}>
      <span className={`text-[${u(v.small ? 15 : 19)}px] font-bold truncate`}>{`Power in ${COUNTRIES[v.country] || v.title}`}</span>
      {lightShown !== null && lightShown !== undefined && !v.small ? <Chip t={t} u={u} text={wide ? LIGHT_WORDS[String(lightShown)] : LIGHT_SHORT[String(lightShown)]} color={t.look === 'high' ? undefined : t.light(lightShown)} /> : null}
      <div className="flex-1" />
      {priceChip && W >= 480 ? <span className={`text-[${u(13)}px] font-semibold ${t.muted}`}>{priceChip}</span> : null}
    </div>
  )
  const ringD = v.small ? Math.min(Math.round(innerW * 0.4), bodyH - titleH - u(16)) : wide ? Math.min(u(190), Math.round((bodyH - titleH) * 0.56)) : tall ? Math.min(u(200), Math.round(innerW * 0.5)) : Math.min(u(170), Math.round((bodyH - titleH) * 0.62))
  const ring = (
    <div className={`relative w-[${ringD}px] h-[${ringD}px]`}>
      <MixRing t={t} D={ringD} parts={ringParts} />
      <div className={`absolute left-0 top-0 w-[${ringD}px] h-[${ringD}px] flex flex-col items-center justify-center`}>
        <span className={`text-[${Math.round(ringD * 0.24)}px] font-bold leading-none`}>{share === null ? '–' : `${Math.round(share)}%`}</span>
        <span className={`text-[${Math.max(u(11), Math.round(ringD * 0.075))}px] ${t.muted}`}>renewable</span>
        {ringD >= u(140) ? <span className={`text-[${Math.max(u(10), Math.round(ringD * 0.06))}px] ${t.muted}`}>of what is used</span> : null}
      </div>
    </div>
  )
  const legendRows = v.small ? 4 : tall ? 7 : wide ? 6 : 5
  // A label line, then a row a source and one for the rest.
  const legendH = u(20) + (legendRows + 1) * u(23)
  const legend = (
    <div className={`flex flex-col gap-[${u(4)}px] flex-1 min-w-0`}>
      <span className={`text-[${u(12)}px] uppercase font-semibold ${t.muted}`}>{`${atText} · ${gw(total)} GW in all`}</span>
      <Legend t={t} u={u} parts={listParts} rows={legendRows} total={total} />
    </div>
  )
  const topH = v.small ? bodyH - titleH - u(8) : tall ? ringD + u(12) + legendH : ringD
  const chartsH = bodyH - titleH - topH - u(8) * 2 - (tall ? u(6) : 0)
  // One over the other, the second only where both can be read.
  const both = hasAhead && chartsH >= u(140)
  const charts = chartsH >= u(70) ? (
    tall ? (
      <div className={`flex flex-col gap-[${u(6)}px]`}>
        <ChartBox t={t} u={u} label="The last 24 hours, GW" W={innerW} H={both ? Math.round((chartsH - u(6)) * 0.55) : chartsH}
          draw={(w, h) => <MixArea t={t} W={w} H={h} u={u} mix={mix} cursor={v.picked ? v.slot : -1} />} />
        {both ? (
          <ChartBox t={t} u={u} label={t.look === 'high' ? 'Renewable share ahead (filled: high)' : 'Renewable share ahead'} W={innerW} H={chartsH - u(6) - Math.round((chartsH - u(6)) * 0.55)}
            draw={(w, h) => <ShareAhead t={t} W={w} H={h} u={u} signal={signal as Signal} now={now} cursor={-1} />} />
        ) : null}
      </div>
    ) : (
      <div className={`flex gap-[${u(12)}px]`}>
        <ChartBox t={t} u={u} label="The last 24 hours, GW" W={hasAhead ? Math.round((innerW - u(12)) * 0.6) : innerW} H={chartsH}
          draw={(w, h) => <MixArea t={t} W={w} H={h} u={u} mix={mix} cursor={v.picked ? v.slot : -1} />} />
        {hasAhead ? (
          <ChartBox t={t} u={u} label={t.look === 'high' ? 'Renewable share ahead (filled: high)' : 'Renewable share ahead'} W={innerW - u(12) - Math.round((innerW - u(12)) * 0.6)} H={chartsH}
            draw={(w, h) => <ShareAhead t={t} W={w} H={h} u={u} signal={signal as Signal} now={now} cursor={-1} />} />
        ) : null}
      </div>
    )
  ) : null
  return (
    <Page {...v} aside={signal && !signal.s.length ? 'No traffic light for this country' : signal?.sub ? 'Traffic light estimated' : ''} bodyH={bodyH}>
      <div className={`flex flex-col gap-[${u(8)}px]`}>
        {title}
        <div className={`flex ${tall ? 'flex-col items-center' : 'flex-row items-center'} gap-[${u(tall ? 12 : 16)}px] h-[${topH}px]`}>
          {ring}
          {tall ? <div className={`w-[${innerW}px]`}>{legend}</div> : legend}
        </div>
        {charts}
      </div>
    </Page>
  )
}

function ChartBox({ t, u, label, W, H, draw }: { t: Theme; u: U; label: string; W: number; H: number; draw: (w: number, h: number) => any }) {
  const labelH = u(16)
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px]`}>
      <span className={`text-[${u(12)}px] uppercase font-semibold h-[${labelH}px] truncate ${t.muted}`}>{label}</span>
      {draw(W, H - labelH)}
    </div>
  )
}

function GridRound(v: GridProps & { parts: { key: string; mw: number }[]; share: number | null; light: number | null; atText: string }) {
  const { t, u } = v
  const D = Math.min(v.W, v.H)
  const top = v.parts.filter((part) => part.mw > 0).sort((a, b) => b.mw - a.mw)[0]
  return (
    <RoundPage {...v} middle={
      <>
        <span className={`text-[${u(13)}px] uppercase font-semibold ${t.muted}`}>{v.title}</span>
        <span className={`text-[${u(56)}px] font-bold leading-none`}>{v.share === null ? '–' : `${Math.round(v.share)}%`}</span>
        <span className={`text-[${u(14)}px] ${t.muted}`}>renewable, of what is used</span>
        {v.light !== null && v.light !== undefined ? <Chip t={t} u={u} text={LIGHT_SHORT[String(v.light)]} color={t.look === 'high' ? undefined : t.light(v.light)} /> : null}
        {top ? <span className={`text-[${u(13)}px] ${t.muted}`}>{`Most: ${SOURCE_NAMES[top.key] || top.key}`}</span> : null}
      </>
    }>
      <div className={`absolute left-[${u(8)}px] top-[${u(8)}px]`}>
        <MixRing t={t} D={D - 2 * u(8)} parts={v.parts} width={Math.round(D * 0.1)} />
      </div>
    </RoundPage>
  )
}
