// @name Formula 1
// @background #0b0b10
// @refresh 3600
// The Formula 1 season on the frame, from open data (Jolpica-F1, the Ergast
// API's successor: no key, no sign-in): the next race weekend with a
// countdown to its next session in the frame's time zone, the drivers' and
// the teams' standings, a race's results, the calendar with its winners, and
// a driver's or a team's season round by round.
//
// Five screens along the bottom (Next, Drivers, Teams, Race, Calendar) and
// three that open from them (a driver, a team, a round). A tap opens a row.
// A knob or the frame's keys: next and previous walk the screens (a driver's
// or a round's neighbors on an opened one); the Action key goes into the
// list, where they walk its rows and the Action key opens one; Back goes one
// step up. The arrow keys, Enter and Escape do the same on a keyboard.
//
// A frame with no input at all is set from the scene's settings: which
// screen, which race, a favorite driver or team (highlighted everywhere), a
// past season to explore, and a cycle through the screens.
//
// The data is read only as the screen shown needs it, and kept on the frame's
// disk (the private fields): a past race's results never change and are
// never read again, the standings again after a race or a sprint, the
// calendar once a day (f1.ts).
import { BUDGET, lastPointsEnd, lastRaced, load, runOf, sessionOf, startRender, weekendOf } from './f1'
import type { Cal, Data, Driver, Need, Race, Result, Row, Season, Table, Team, Top } from './f1'
import { Button, Digits, Header, Icon, PointsBar, Pos, SeasonChart, Stripe, Tabs, clockOf, dateOf, dayOf, inCircle, sameDay, themeOf, unitOf } from './ui'
import type { Bar, Theme, U } from './ui'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// ---------------------------------------------------------------- settings

const SCREENS = [
  { id: 'next', label: 'Next' },
  { id: 'drivers', label: 'Drivers' },
  { id: 'teams', label: 'Teams' },
  { id: 'race', label: 'Race' },
  { id: 'calendar', label: 'Calendar' },
]
const TOP = SCREENS.map((each) => each.id)

type Settings = {
  view: string
  favorite: string
  round: number
  key: string
  cycle: number
  twelve: boolean
  every: number
}
export function settingsOf(app, now: number): Settings {
  const year = String(app.state.season ?? '').trim()
  const thisYear = new Date(now).getFullYear()
  const valid = /^\d{4}$/.test(year) && Number(year) >= 1950 && Number(year) <= thisYear + 1
  return {
    view: String(app.state.view || 'next'),
    favorite: String(app.state.favorite ?? '').trim(),
    round: Math.max(0, Math.floor(Number(app.state.round) || 0)),
    key: valid ? year : 'current',
    cycle: Math.max(0, Number(app.state.cycle) || 0) * MINUTE,
    twelve: String(app.state.clock || '24') === '12',
    every: Math.max(600, Number(app.state.readEvery) || 3600) * 1000,
  }
}

// ---------------------------------------------------------------- where the frame is

// The screen shown: one of the five, or one opened from them (`driver`,
// `team`, `round`) with the way back. `sel` is the row the keys are on (-1:
// none, the keys walk the screens), `page` the page of a long list.
export type Nav = { scr: string; r?: number; id?: string; sel: number; page: number; back: Nav[]; at: number }

function homeOf(s: Settings, now: number): Nav {
  if (s.view === 'driver') return { scr: 'driver', id: '', sel: -1, page: 0, back: [], at: now }
  if (s.view === 'race' && s.round) return { scr: 'race', r: s.round, sel: -1, page: 0, back: [], at: now }
  return { scr: TOP.includes(s.view) ? s.view : 'next', sel: -1, page: 0, back: [], at: now }
}
const navNow = (): Nav | null => (frameos.recall('nav') as any) || null
function go(nav: Nav) {
  frameos.remember('nav', { ...nav, at: Date.now() })
  return true
}
// What the last render showed, for onEvent and the handlers.
type Shown = { scr: string; ids: string[]; per: number; home: string; drivers: string[]; teams: string[]; rounds: number[]; round: number }
const shownNow = (): Shown => (frameos.recall('shown') as any) || { scr: 'next', ids: [], per: 0, home: 'next', drivers: [], teams: [], rounds: [], round: 0 }

// The screen of the five an opened one belongs to: where it was opened
// from, else the list it is a row of.
const OWNERS: Record<string, string> = { driver: 'drivers', team: 'teams', round: 'calendar' }
const rootOf = (nav: Nav): string => (TOP.includes(nav.scr) ? nav.scr : nav.back.length ? rootOf(nav.back[0]) : OWNERS[nav.scr] || 'next')
function open(nav: Nav, next: Partial<Nav>) {
  const here = { ...nav, back: [] }
  return go({ scr: 'next', sel: -1, page: 0, ...next, back: [...nav.back, here].slice(-4), at: Date.now() } as Nav)
}
function toScreen(id: string) {
  return go({ scr: id, sel: -1, page: 0, back: [], at: Date.now() })
}
// Next and previous: a row in a list, a neighbor on an opened screen, else
// the next screen along.
function move(by: number) {
  const nav = navNow() || homeOf({ view: 'next' } as Settings, Date.now())
  const shown = shownNow()
  if (nav.sel >= 0 && shown.ids.length) {
    const sel = Math.max(0, Math.min(shown.ids.length - 1, nav.sel + by))
    return go({ ...nav, sel, page: shown.per ? Math.floor(sel / shown.per) : 0 })
  }
  if (nav.scr === 'driver' && shown.drivers.length) {
    const at = shown.drivers.indexOf(nav.id || '')
    return go({ ...nav, id: shown.drivers[(at + by + shown.drivers.length) % shown.drivers.length], page: 0 })
  }
  if (nav.scr === 'team' && shown.teams.length) {
    const at = shown.teams.indexOf(nav.id || '')
    return go({ ...nav, id: shown.teams[(at + by + shown.teams.length) % shown.teams.length], page: 0 })
  }
  if ((nav.scr === 'round' || (nav.scr === 'race' && nav.r)) && shown.rounds.length) {
    const at = shown.rounds.indexOf(shown.round)
    const r = shown.rounds[Math.max(0, Math.min(shown.rounds.length - 1, at + by))]
    return go({ ...nav, r, page: 0 })
  }
  const at = TOP.indexOf(rootOf(nav))
  return toScreen(TOP[(at + by + TOP.length) % TOP.length])
}
// The Action key: into the list, or open the row the keys are on.
function press() {
  const nav = navNow()
  const shown = shownNow()
  if (!nav) return false
  if (nav.sel >= 0 && shown.ids[nav.sel]) return openId(nav, shown.ids[nav.sel])
  if (shown.ids.length) {
    const sel = Math.max(0, shown.ids.indexOf((frameos.recall('favRow') as string) || ''))
    return go({ ...nav, sel, page: shown.per ? Math.floor(sel / shown.per) : 0 })
  }
  return false
}
// "driver:<id>", "team:<id>", "round:<n>": what a row opens.
function openId(nav: Nav, id: string) {
  const [kind, value] = id.split(':')
  if (kind === 'driver') return open(nav, { scr: 'driver', id: value })
  if (kind === 'team') return open(nav, { scr: 'team', id: value })
  if (kind === 'round') return open(nav, { scr: 'round', r: Number(value) })
  return false
}
const tapOpen = (id: string) => {
  const nav = navNow()
  if (nav) openId({ ...nav, sel: -1 }, id)
}
// Back: out of the list, then out of an opened screen, then home.
function up() {
  const nav = navNow()
  if (!nav) return false
  if (nav.sel >= 0) return go({ ...nav, sel: -1 })
  if (nav.back.length) {
    const back = nav.back[nav.back.length - 1]
    return go({ ...back, back: nav.back.slice(0, -1) })
  }
  const home = shownNow().home
  if (nav.scr !== home) return toScreen(home)
  return false
}
function turnTo(n: number) {
  const nav = navNow()
  if (nav) go({ ...nav, page: Math.max(0, n), sel: -1 })
}
const retry = () => frameos.remember('tries', null)

export function onEvent(app, context) {
  const p = context.payload || {}
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (role === 'next') return move(1)
    if (role === 'prev') return move(-1)
    if (role === 'primary' || role === 'refresh') return press()
    if (role === 'back') return up()
    return false
  }
  if (context.event === 'back') return up()
  if (context.event === 'forward') return move(1)
  if (context.event === 'swipe') {
    const d = String(p.direction || '')
    if (d === 'left') return move(1)
    if (d === 'right') return move(-1)
    if (d === 'up' || d === 'down') {
      // A swipe up shows the rows further down; the page is clamped when drawn.
      const nav = navNow()
      if (nav) turnTo(nav.page + (d === 'up' ? 1 : -1))
      return true
    }
    return false
  }
  if (context.event === 'wheel') {
    // A knob's turn or a mouse wheel: as next and previous.
    const delta = Number(p.deltaY) || Number(p.deltaX) || 0
    if (!delta) return false
    return move(delta > 0 ? 1 : -1)
  }
  if (context.event === 'keyDown' && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    const nav = navNow()
    if (key === 'ArrowRight' || key === 'ArrowLeft') {
      // Out of the list first: left and right walk the screens.
      if (nav && nav.sel >= 0) frameos.remember('nav', { ...nav, sel: -1 })
      return move(key === 'ArrowRight' ? 1 : -1)
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (nav && nav.sel < 0) return press()
      return move(key === 'ArrowDown' ? 1 : -1)
    }
    if (key === 'Enter' || key === ' ') return press()
    if (key === 'Escape' || key === 'Backspace') return up()
    const n = Number(key)
    if (n >= 1 && n <= TOP.length) return toScreen(TOP[n - 1])
  }
  return false
}

// ---------------------------------------------------------------- the favorite

const fold = (text: string) =>
  String(text || '')
    .normalize('NFD')
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .trim()
    .toLowerCase()
type Fav = { driver: string; team: string; text: string }
// A driver by code, number, id or name; else a team by id or name.
export function favoriteOf(text: string, table: Table | null): Fav {
  const want = fold(text)
  const out = { driver: '', team: '', text: want }
  if (!want || !table) return out
  const driver = table.d.find(
    (d) => fold(d.c) === want || d.n === want || fold(d.id) === want.replace(/ /g, '') || fold(d.l) === want || fold(`${d.f} ${d.l}`) === want,
  )
  if (driver) return { ...out, driver: driver.id }
  const team = table.t.find((t) => fold(t.id.replace(/_/g, ' ')) === want || fold(t.n) === want || fold(t.n).startsWith(want) || fold(t.id) === want.replace(/ /g, ''))
  if (team) return { ...out, team: team.id }
  return out
}
const isFav = (fav: Fav, id: string, team: string) => (!!fav.driver && fav.driver === id) || (!!fav.team && fav.team === team && !fav.driver)

// ---------------------------------------------------------------- the render

type V = {
  t: Theme
  u: U
  W: number
  H: number
  round: boolean
  // How round the glass's corners are (context.cornerRadius), 0 on square glass.
  corners: number
  fast: boolean
  twelve: boolean
  now: number
  d: Data
  nav: Nav
  fav: Fav
  s: Settings
  color: (team: string, code?: string) => string
}

export function get(app, context) {
  startRender()
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const now = Date.now()
  const s = settingsOf(app, now)
  const fast = app.frame.fast !== false

  // A setting changed since the last render: it wins over a pick on the frame.
  const signature = JSON.stringify([s.view, s.favorite, s.round, s.key])
  let nav = navNow()
  if (!nav || String(app.state.seen || '') !== signature) {
    nav = homeOf(s, now)
    frameos.remember('nav', nav)
    if (String(app.state.seen || '') !== signature) frameos.setState('seen', signature)
  }
  // The cycle walks the screens by itself once nobody has moved for a while.
  if (s.cycle && now - (nav.at || 0) >= s.cycle) {
    const order = cycleOf(s)
    const at = order.indexOf(nav.back.length ? rootOf(nav) : nav.scr === 'driver' ? 'driver' : rootOf(nav))
    const next = order[(at + 1) % order.length]
    nav = next === 'driver' ? { scr: 'driver', id: '', sel: -1, page: 0, back: [], at: now } : { scr: next, sel: -1, page: 0, back: [], at: now }
    frameos.remember('nav', nav)
  }

  // What this screen needs, read now if due.
  const before = favoriteOf(s.favorite, (app.state.table && typeof app.state.table === 'object' ? app.state.table : null) as any)
  const leader = (app.state.table as any)?.d?.[0]?.id || ''
  const driverId = nav.scr === 'driver' ? nav.id || before.driver || topDriverOf(app.state.table as any, before.team) || leader : ''
  const need: Need = { cal: true, colors: true }
  if (nav.scr === 'next') Object.assign(need, { tops: true, after: true, table: true, winners: true })
  if (nav.scr === 'drivers' || nav.scr === 'teams') need.table = true
  if (nav.scr === 'race' || nav.scr === 'round') need.result = nav.r || 0
  if (nav.scr === 'calendar') need.winners = true
  if (nav.scr === 'driver') Object.assign(need, { table: true, driver: driverId || undefined })
  if (nav.scr === 'team') Object.assign(need, { table: true, winners: true })
  const d = loadFor(app, s, need, now)
  const fav = favoriteOf(s.favorite, d.table)

  // OpenF1's colors are this season's: by team, through this season's drivers.
  const byTeam: Record<string, string> = {}
  if (s.key === 'current' && d.table && !d.table.prev && d.colors) {
    for (const dr of d.table.d) {
      const hex = d.colors.byCode[dr.c]
      if (hex && !byTeam[dr.tm]) byTeam[dr.tm] = hex
    }
  }
  const theme = themeOf(app, byTeam)
  const v: V = {
    t: theme,
    u: unitOf(W, H, Number(app.frame.scale) || 1),
    W,
    H,
    round: context.round === true || app.frame.round === true,
    corners: context.cornerRadius || 0,
    fast,
    twelve: s.twelve,
    now,
    d,
    nav: { ...nav, id: nav.scr === 'driver' ? driverId : nav.id },
    fav,
    s,
    color: (team, code) => theme.team(team, code),
  }
  frameos.remember('favRow', fav.driver ? `driver:${fav.driver}` : fav.team ? `team:${fav.team}` : '')

  const screen = screenOf(v)
  frameos.remember('shown', { ...screen.shown, home: homeOf(s, now).scr })
  frameos.setNextSleep(sleepOf(v, screen.wake))
  return <Shell v={v} title={screen.title} right={screen.right} body={screen.body} />
}

// The screens the cycle walks: the five, and the favorite's season.
function cycleOf(s: Settings) {
  return s.favorite || s.view === 'driver' ? [...TOP, 'driver'] : TOP
}
function topDriverOf(table: Table | null, team: string) {
  if (!table || !team) return ''
  return table.d.find((each) => each.tm === team)?.id || ''
}

// Reads with the round asked for made a number: 0 is the last race run.
function loadFor(app, s: Settings, need: Need, now: number): Data {
  if (need.result === 0) {
    const cal = app.state.cal && typeof app.state.cal === 'object' ? (app.state.cal as Cal) : null
    const last = cal && cal.key === s.key ? lastRaced(cal, now) : null
    need.result = last ? last.r : undefined
    const d = load(app, s.key, need, now, s.every)
    if (!last && d.cal) {
      // The calendar came in this render: the last race is known now.
      const known = lastRaced(d.cal, now)
      if (known && d.reads < BUDGET) return load(app, s.key, { result: known.r }, now, s.every)
      if (known) d.more = true
    }
    return d
  }
  return load(app, s.key, need, now, s.every)
}

// When to render next: soon when a read was left for later, else when what
// is shown changes (a countdown's next digit, a session starting or ending,
// results due, the cycle), else the Read every setting.
function sleepOf(v: V, wake: number) {
  const { d, now, s } = v
  if (d.more) return 2
  let next = now + s.every
  if (wake) next = Math.min(next, wake)
  if (s.cycle) next = Math.min(next, (v.nav.at || now) + s.cycle)
  const race = weekendOf(d.cal, now)
  if (race) {
    for (const each of race.s) {
      if (each.at > now) next = Math.min(next, each.at)
      else if (each.at + runOf(each.k) > now) next = Math.min(next, each.at + runOf(each.k))
    }
  }
  const end = lastPointsEnd(d.cal, now)
  if (d.table?.wait && d.table.wait === end && now - end < DAY) next = Math.min(next, d.table.at + 15 * MINUTE)
  // A read that failed is tried again; not before the service said.
  if (d.blockedUntil) next = Math.min(next, d.blockedUntil + 1000)
  else if (d.retryAt) next = Math.min(next, d.retryAt + 1000)
  return Math.max(1, Math.round((next - now) / 1000))
}

// ---------------------------------------------------------------- the frame

type Screen = { title: string; right: string; body: (w: number, h: number) => any; shown: Partial<Shown>; wake: number }

function Shell({ v, title, right, body }: { v: V; title: string; right: string; body: (w: number, h: number) => any }) {
  const { t, u, W, H, nav } = v
  const back = nav.back.length || (!TOP.includes(nav.scr) && nav.scr !== shownNow().home) ? up : undefined
  const problem = problemText(v)
  if (v.round) {
    const side = inCircle(W, H)
    const head = u(34)
    const dots = u(14)
    const bodyH = side - head - dots - u(6)
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px] flex flex-col gap-[${u(3)}px]`}>
          <div className={`flex items-center justify-center gap-[${u(6)}px] h-[${head}px]`}>
            {back ? <div onClick={back}><Icon name="left" size={u(20)} /></div> : null}
            <span className={`truncate text-[${u(19)}px] font-black uppercase`}>{title}</span>
          </div>
          <div className={`w-[${side}px] h-[${bodyH}px] overflow-hidden`}>{problem && !v.d.cal ? <Trouble v={v} w={side} h={bodyH} text={problem} /> : body(side, bodyH)}</div>
          <Dots v={v} />
        </div>
      </div>
    )
  }
  const m = u(10)
  const gap = u(8)
  const headH = u(42)
  const tabsH = H >= 260 ? u(36) : 0
  const bannerH = problem && v.d.cal ? u(30) : 0
  // Clear of the glass's rounded corners (docs/scene-guide.md "Rounded
  // corners"): the header's band is a row along the top edge, its ends 0.6 of
  // their radius in. Five tabs along the bottom have no width to spare on a
  // watch, so they keep it and stand as high as the arc is the page's margin
  // in from the side.
  const r = v.corners
  const ends = Math.max(0, Math.ceil(r * 0.6) - m)
  const e = r > m ? Math.max(m, Math.ceil(r - Math.sqrt(r * r - (r - m) * (r - m)))) : m
  const w = W - 2 * m
  const h = H - m - e - headH - gap - (tabsH ? tabsH + gap : 0) - (bannerH ? bannerH + gap : 0)
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] ${e > m ? `px-[${m}px] pt-[${m}px] pb-[${e}px]` : `p-[${m}px]`} gap-[${gap}px] ${t.page}`}>
      <Header t={t} u={u} title={title} right={W >= 560 ? right : ''} onBack={back} ends={ends} />
      <div className={`w-[${w}px] h-[${h}px] overflow-hidden`}>{problem && !v.d.cal ? <Trouble v={v} w={w} h={h} text={problem} /> : body(w, h)}</div>
      {bannerH ? (
        <div onClick={retry} className={`flex items-center shrink-0 gap-[${u(8)}px] h-[${bannerH}px] px-[${u(10)}px] rounded-[${u(4)}px] ${t.look === 'color' ? 'bg-[#3b1418] text-[#ffd0d0]' : 'bg-black text-white'}`}>
          <Icon name="offline" size={u(16)} />
          <span className={`flex-1 min-w-0 truncate text-[${u(13)}px]`}>{problem}</span>
        </div>
      ) : null}
      {tabsH ? <Tabs t={t} u={u} tabs={W < 520 ? SCREENS.map((each) => ({ ...each, label: each.label.slice(0, 4) === 'Cale' ? 'Cal' : each.label })) : SCREENS} on={rootOf(nav)} pick={toScreen} /> : null}
    </div>
  )
}

// Where the frame is among the five screens, on a round panel.
function Dots({ v }: { v: V }) {
  const { t, u } = v
  const on = rootOf(v.nav)
  return (
    <div className={`flex items-center justify-center gap-[${u(7)}px] h-[${u(14)}px]`}>
      {TOP.map((id) => (
        <div onClick={() => toScreen(id)} className={`rounded-full w-[${u(id === on ? 12 : 8)}px] h-[${u(id === on ? 12 : 8)}px] ${id === on ? (t.look === 'color' ? 'bg-white' : 'bg-black') : t.look === 'color' ? 'bg-[#3a3a48]' : 'border-2 border-black'}`} />
      ))}
    </div>
  )
}

function problemText(v: V) {
  const { d } = v
  if (d.blockedUntil) return `api.jolpi.ca asked the frame to slow down: it reads again at ${clockOf(d.blockedUntil, v.twelve)}.`
  return d.problem
}

function Trouble({ v, w, h, text }: { v: V; w: number; h: number; text: string }) {
  const { t, u } = v
  return (
    <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${u(14)}px] px-[${u(16)}px]`}>
      <Icon name="offline" size={u(44)} />
      <span className={`text-[${u(17)}px] text-center`}>{text}</span>
      {v.d.blockedUntil ? null : <span className={`text-[${u(13)}px] text-center ${t.muted}`}>The frame tries again by itself in a few minutes.</span>}
      <Button t={t} u={u} icon="refresh" text="Try again" onClick={retry} />
    </div>
  )
}

function screenOf(v: V): Screen {
  const { nav } = v
  if (nav.scr === 'drivers') return driversScreen(v)
  if (nav.scr === 'teams') return teamsScreen(v)
  if (nav.scr === 'race') return raceScreen(v, nav.r || 0)
  if (nav.scr === 'round') {
    const race = v.d.cal?.races.find((each) => each.r === nav.r)
    if (race && race.at + runOf('R') > v.now) return weekendScreen(v, race, false)
    return raceScreen(v, nav.r || 0)
  }
  if (nav.scr === 'calendar') return calendarScreen(v)
  if (nav.scr === 'driver') return driverScreen(v)
  if (nav.scr === 'team') return teamScreen(v)
  return nextScreen(v)
}

const Waiting = ({ v, w, h, text }: { v: V; w: number; h: number; text: string }) => (
  <div className={`flex items-center justify-center w-[${w}px] h-[${h}px]`}>
    <span className={`text-[${v.u(17)}px] ${v.t.muted}`}>{text}</span>
  </div>
)

// ---------------------------------------------------------------- rows

// How a list of `n` rows fits a box: columns of rows of one height, and the
// page it is on when they do not all fit (a strip under the rows then says
// which, with its arrows).
type Fit = { cols: number; per: number; rowsPerCol: number; rh: number; pages: number; page: number; cw: number; gap: number; strip: number }
function fitRows(n: number, w: number, h: number, u: U, o: { minW: number; minH: number; maxH: number; gap: number; page: number; most?: number }): Fit {
  const cols = Math.max(1, Math.min(o.most || 3, Math.floor((w + o.gap) / (o.minW + o.gap))))
  const cw = Math.floor((w - (cols - 1) * o.gap) / cols)
  let rowsPerCol = Math.ceil(n / cols)
  let pages = 1
  let strip = 0
  let room = h
  if (rowsPerCol > Math.floor(h / o.minH)) {
    strip = u(34)
    room = h - strip
    rowsPerCol = Math.max(1, Math.floor(room / o.minH))
    pages = Math.ceil(n / (rowsPerCol * cols))
  }
  const rh = Math.max(o.minH, Math.min(o.maxH, Math.floor(room / Math.max(1, rowsPerCol))))
  const per = rowsPerCol * cols
  return { cols, per, rowsPerCol, rh, pages, page: Math.max(0, Math.min(pages - 1, o.page)), cw, gap: o.gap, strip }
}

// The rows of a page, in columns, and the page strip when there are pages.
function Columns({ v, fit, w, h, rows }: { v: V; fit: Fit; w: number; h: number; rows: any[] }) {
  const { u, t } = v
  const gap = fit.gap
  const start = fit.page * fit.per
  // A swipe past the last page lands on it.
  const kept = navNow()
  if (kept && kept.sel < 0 && kept.page !== fit.page) frameos.remember('nav', { ...kept, page: fit.page })
  const cols: any[] = []
  for (let c = 0; c < fit.cols; c++) {
    const from = start + c * fit.rowsPerCol
    cols.push(<div className={`flex flex-col w-[${fit.cw}px]`}>{rows.slice(from, from + fit.rowsPerCol)}</div>)
  }
  return (
    <div className={`flex flex-col w-[${w}px] h-[${h}px]`}>
      <div className={`flex gap-[${gap}px] h-[${h - fit.strip}px] overflow-hidden`}>{cols}</div>
      {fit.strip ? (
        <div className={`flex items-center justify-end h-[${fit.strip}px] gap-[${u(8)}px]`}>
          <span className={`text-[${u(13)}px] ${t.muted}`}>{`${start + 1}-${Math.min(rows.length, start + fit.per)} of ${rows.length}`}</span>
          <Button t={t} u={u} icon="up" onClick={() => turnTo(fit.page ? fit.page - 1 : fit.pages - 1)} size={u(30)} />
          <Button t={t} u={u} icon="down" onClick={() => turnTo(fit.page < fit.pages - 1 ? fit.page + 1 : 0)} size={u(30)} />
        </div>
      ) : null}
    </div>
  )
}

// A row's look: zebra, the favorite lit, the row the keys are on ringed.
function rowLook(v: V, i: number, fav: boolean, sel: boolean) {
  const { t } = v
  const base = fav ? t.fav : i % 2 ? t.alt : t.row
  const ring = sel ? (t.look === 'color' ? 'border-2 border-white' : 'border-[3px] border-black') : t.look === 'color' ? '' : 'border-b border-black'
  return `${base} ${ring}`
}
const selOf = (v: V, i: number) => v.nav.sel === i

// The text of a gap to the leader: "-12" points.
const gapOf = (lead: number, pts: number) => (lead - pts > 0 ? `-${trim(lead - pts)}` : '')
const trim = (n: number) => (Math.round(n * 10) / 10).toString()

// ---------------------------------------------------------------- drivers

function driversScreen(v: V): Screen {
  const { d, u, t } = v
  const table = d.table
  const ids = table ? table.d.map((each) => `driver:${each.id}`) : []
  const shown = { scr: 'drivers', ids, per: 0, drivers: table ? table.d.map((each) => each.id) : [], teams: [], rounds: [], round: 0 }
  const body = (w: number, h: number) => {
    if (!table) return <Waiting v={v} w={w} h={h} text="Reading the standings" />
    if (!table.d.length) return <Waiting v={v} w={w} h={h} text="No standings for this season" />
    const fit = fitRows(table.d.length, w, h, u, { minW: u(300), minH: u(24), maxH: u(40), gap: u(10), page: pageFor(v) })
    shown.per = fit.per
    const lead = table.d[0].pts
    const fs = Math.max(u(13), Math.min(u(19), Math.round(fit.rh * 0.52)))
    const rows = table.d.map((dr, i) => {
      const fav = isFav(v.fav, dr.id, dr.tm)
      const color = v.color(dr.tm, dr.c)
      const wide = fit.cw >= u(380)
      const wider = fit.cw >= u(440)
      return (
        <div onClick={() => tapOpen(`driver:${dr.id}`)} className={`flex items-center h-[${fit.rh}px] gap-[${u(6)}px] pr-[${u(8)}px] ${rowLook(v, i, fav, selOf(v, i))}`}>
          <Pos t={t} u={u} text={dr.x} size={fs} lead={dr.p === 1} />
          <Stripe color={color} w={u(5)} h={Math.round(fit.rh * 0.7)} />
          <span className={`w-[${Math.round(fs * 2.7)}px] shrink-0 text-[${fs}px] font-black`}>{dr.c}</span>
          <span className={`flex-1 min-w-0 truncate text-[${Math.round(fs * 0.86)}px] ${fav ? '' : t.muted}`}>{wider ? `${dr.f} ${dr.l}` : dr.l}</span>
          {wide ? <span className={`shrink-0 w-[${u(96)}px] truncate text-[${Math.round(fs * 0.78)}px] ${fav ? '' : t.muted}`}>{dr.tn}</span> : null}
          {wide ? <div className={`shrink-0 w-[${u(30)}px] text-right text-[${Math.round(fs * 0.78)}px] font-bold`}>{dr.w ? `${dr.w}W` : ''}</div> : null}
          <div className={`shrink-0 w-[${Math.round(fs * 2.9)}px] text-right text-[${fs}px] font-black`}>{trim(dr.pts)}</div>
        </div>
      )
    })
    return <Columns v={v} fit={fit} w={w} h={h} rows={rows} />
  }
  return { title: table?.prev ? `${table.season} final standings` : "Drivers' standings", right: standingsNote(v), body, shown, wake: 0 }
}
// The page a list opens on: the one with the row the keys are on, else the
// one asked for.
function pageFor(v: V) {
  const per = shownNow().per
  if (v.nav.sel >= 0 && per) return Math.floor(v.nav.sel / per)
  return v.nav.page
}
function standingsNote(v: V) {
  const { d } = v
  const table = d.table
  if (!table) return ''
  if (table.prev) return 'final'
  const total = d.cal && d.cal.season === table.season ? d.cal.races.length : 0
  const over = total && table.r >= total
  return `${table.season} · ${over ? 'final' : `after round ${table.r}${total ? ` of ${total}` : ''}`}`
}

// ---------------------------------------------------------------- teams

function teamsScreen(v: V): Screen {
  const { d, u, t } = v
  const table = d.table
  const ids = table ? table.t.map((each) => `team:${each.id}`) : []
  const shown = { scr: 'teams', ids, per: 0, drivers: [], teams: table ? table.t.map((each) => each.id) : [], rounds: [], round: 0 }
  const body = (w: number, h: number) => {
    if (!table) return <Waiting v={v} w={w} h={h} text="Reading the standings" />
    if (!table.t.length) return <Waiting v={v} w={w} h={h} text="No standings for this season" />
    const fit = fitRows(table.t.length, w, h, u, { minW: Math.max(w / 2 + 1, u(300)), minH: u(26), maxH: u(46), gap: u(10), page: pageFor(v), most: 1 })
    shown.per = fit.per
    const lead = table.t[0].pts || 1
    const fs = Math.max(u(13), Math.min(u(20), Math.round(fit.rh * 0.46)))
    const rows = table.t.map((tm, i) => {
      const fav = (!!v.fav.team && v.fav.team === tm.id) || (!!v.fav.driver && table.d.some((dr) => dr.id === v.fav.driver && dr.tm === tm.id))
      const color = v.color(tm.id, table.d.find((dr) => dr.tm === tm.id)?.c)
      const codes = table.d.filter((dr) => dr.tm === tm.id).slice(0, 2).map((dr) => dr.c).join(' · ')
      const barW = fit.cw >= u(600) ? u(150) : fit.cw >= u(520) ? u(90) : 0
      const small = Math.round(fs * 0.75)
      const muted = fav ? '' : t.muted
      return (
        <div onClick={() => tapOpen(`team:${tm.id}`)} className={`flex items-center h-[${fit.rh}px] gap-[${u(8)}px] pr-[${u(10)}px] ${rowLook(v, i, fav, selOf(v, i))}`}>
          <Pos t={t} u={u} text={tm.x} size={fs} lead={tm.p === 1} />
          <Stripe color={color} w={u(8)} h={Math.round(fit.rh * 0.72)} />
          <span className={`min-w-0 truncate text-[${fs}px] font-black uppercase`}>{tm.n}</span>
          <span className={`flex-1 min-w-0 truncate text-[${small}px] font-semibold ${muted}`}>{fit.cw >= u(380) ? codes : ''}</span>
          {barW ? <PointsBar t={t} color={color} share={tm.pts / lead} w={barW} h={Math.max(4, Math.round(fit.rh * 0.22))} /> : null}
          {fit.cw >= u(360) ? <div className={`shrink-0 w-[${u(44)}px] text-right text-[${small}px] ${muted}`}>{gapOf(table.t[0].pts, tm.pts)}</div> : null}
          {fit.cw >= u(300) ? <div className={`shrink-0 w-[${u(34)}px] text-right text-[${small}px] font-bold`}>{tm.w ? `${tm.w}W` : ''}</div> : null}
          <div className={`shrink-0 w-[${Math.round(fs * 2.9)}px] text-right text-[${fs}px] font-black`}>{trim(tm.pts)}</div>
        </div>
      )
    })
    return <Columns v={v} fit={fit} w={w} h={h} rows={rows} />
  }
  return { title: table?.prev ? `${table.season} final standings` : "Teams' standings", right: standingsNote(v), body, shown, wake: 0 }
}

// ---------------------------------------------------------------- a race

// What a classified driver's line says after the winner: the gap, or laps down.
export function gapText(row: Row, winner: Row | undefined) {
  if (!/^\d+$/.test(row.x)) {
    const word: Record<string, string> = { R: 'DNF', D: 'DSQ', N: 'NC', W: 'DNS', F: 'DNQ', E: 'EXC' }
    return word[row.x] || row.x
  }
  if (row.p === 1) return row.tt || 'Winner'
  const down = winner ? winner.lp - row.lp : 0
  if (down > 0) return `+${down} lap${down === 1 ? '' : 's'}`
  return row.tt || row.st
}

function raceScreen(v: V, asked: number): Screen {
  const { d, u, t } = v
  const cal = d.cal
  const result = d.result
  const raced = cal ? cal.races.filter((each) => each.at <= v.now).map((each) => each.r) : []
  const r = asked || result?.r || 0
  const race = cal?.races.find((each) => each.r === r) || null
  const ids = result ? result.rows.map((row) => `driver:${row.id}`) : []
  const shown = { scr: 'race', ids, per: 0, drivers: [], teams: [], rounds: raced, round: r }
  const name = result?.n || race?.n || 'Race result'
  const total = cal ? cal.races.length : 0
  const right = r ? `Round ${r}${total ? ` of ${total}` : ''}${race ? ` · ${dateOf(race.at)}` : ''}` : ''
  const body = (w: number, h: number) => {
    if (!cal && !result) return <Waiting v={v} w={w} h={h} text="Reading the calendar" />
    if (!r) return <Waiting v={v} w={w} h={h} text="No race has been run this season yet" />
    if (!result) return <Waiting v={v} w={w} h={h} text="Reading the results" />
    if (!result.rows.length) {
      return (
        <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${u(12)}px] px-[${u(16)}px]`}>
          <Icon name="flag" size={u(40)} />
          <span className={`text-[${u(19)}px] font-bold text-center`}>{`The results of the ${name} are not in yet`}</span>
          <span className={`text-[${u(14)}px] text-center ${t.muted}`}>The frame asks again every 15 minutes.</span>
          {r > 1 ? <Button t={t} u={u} icon="left" text="The race before" onClick={() => tapOpen(`round:${r - 1}`)} /> : null}
        </div>
      )
    }
    return <RaceBody v={v} w={w} h={h} result={result} shown={shown} />
  }
  return { title: v.W >= 560 ? name : name.replace(/ Grand Prix$/, ' GP'), right, body, shown, wake: 0 }
}

function RaceBody({ v, w, h, result, shown }: { v: V; w: number; h: number; result: Result; shown: any }) {
  const { u, t } = v
  const rows = result.rows
  const winner = rows[0]
  const fastest = rows.find((row) => row.fl === 1)
  const out = rows.filter((row) => !/^\d+$/.test(row.x))
  const wide = w >= h * 1.25
  // A podium where there is room for one; on a round or a small panel the
  // first three are rows like the rest.
  const podium = !v.round && h >= u(wide ? 240 : 340) && rows.length >= 3
  const skip = podium ? 3 : 0
  const podiumW = !podium ? 0 : wide ? Math.round(w * 0.42) : w
  const podiumH = !podium ? 0 : wide ? Math.min(h, u(360)) : Math.round(Math.min(h * 0.42, u(210)))
  const listW = wide && podium ? w - podiumW - u(12) : w
  const listH = wide || !podium ? h : h - podiumH - u(10)
  const rest = rows.slice(skip)
  const per = shownNow().per
  const fit = fitRows(rest.length, listW, listH, u, { minW: u(200), minH: u(22), maxH: u(34), gap: u(10), page: v.nav.sel >= skip && per ? Math.floor((v.nav.sel - skip) / per) : v.nav.page })
  shown.per = fit.per
  const fs = Math.max(u(12), Math.min(u(17), Math.round(fit.rh * 0.5)))
  const list = rest.map((row, i) => {
    const at = i + skip
    const fav = isFav(v.fav, row.id, row.tm)
    const moved = row.g > 0 && /^\d+$/.test(row.x) ? row.g - row.p : 0
    return (
      <div onClick={() => tapOpen(`driver:${row.id}`)} className={`flex items-center h-[${fit.rh}px] gap-[${u(5)}px] pr-[${u(6)}px] ${rowLook(v, at, fav, selOf(v, at))}`}>
        <Pos t={t} u={u} text={/^\d+$/.test(row.x) ? row.x : '-'} size={fs} lead={row.p === 1} />
        <Stripe color={v.color(row.tm, row.c)} w={u(4)} h={Math.round(fit.rh * 0.68)} />
        <span className={`w-[${Math.round(fs * 2.7)}px] shrink-0 text-[${fs}px] font-black`}>{row.c}</span>
        {row.fl === 1 ? <Icon name="bolt" size={fs} className={`text-[${t.purple}]`} /> : null}
        <span className={`flex-1 min-w-0 truncate text-[${Math.round(fs * 0.85)}px] ${/^\d+$/.test(row.x) ? (fav ? '' : t.muted) : `font-bold ${t.accent}`}`}>{row.p === 1 ? 'Winner' : gapText(row, winner)}</span>
        {fit.cw >= u(250) ? (
          <div className={`shrink-0 flex items-center justify-end w-[${Math.round(fs * 1.9)}px] text-[${moved > 0 ? t.good : t.bad}]`}>
            {moved ? <Icon name={moved > 0 ? 'up' : 'down'} size={Math.round(fs * 0.7)} /> : null}
            {moved ? <span className={`text-[${Math.round(fs * 0.75)}px] font-bold`}>{String(Math.abs(moved))}</span> : null}
          </div>
        ) : null}
        <div className={`shrink-0 w-[${Math.round(fs * 2.6)}px] text-right text-[${Math.round(fs * 0.8)}px] font-bold`}>{row.pts ? `${trim(row.pts)} ${row.pts === 1 ? 'pt' : 'pts'}` : ''}</div>
      </div>
    )
  })
  const notes: string[] = []
  if (fastest) notes.push(`Fastest lap ${fastest.c} ${fastest.ft}${fastest.fn ? ` (lap ${fastest.fn})` : ''}`)
  if (out.length) notes.push(`Out: ${out.map((row) => row.c).join(', ')}`)
  if (!podium) return <Columns v={v} fit={fit} w={w} h={h} rows={list} />
  return (
    <div className={`flex ${wide ? 'flex-row' : 'flex-col'} w-[${w}px] h-[${h}px] gap-[${u(10)}px]`}>
      <div className={`flex flex-col w-[${podiumW}px] h-[${podiumH}px] gap-[${u(8)}px]`}>
        <Podium v={v} w={podiumW} h={podiumH - (notes.length ? (wide ? u(54) : u(24)) : 0)} rows={rows.slice(0, 3)} />
        {notes.length ? (
          <div className={`flex ${wide ? 'flex-col' : 'flex-row'} gap-[${u(wide ? 4 : 12)}px]`}>
            {notes.map((text, i) => (
              <div className={`flex items-center gap-[${u(5)}px] min-w-0`}>
                <Icon name={i === 0 && fastest ? 'bolt' : 'out'} size={u(14)} className={i === 0 && fastest ? `text-[${t.purple}]` : ''} />
                <span className={`truncate text-[${u(13)}px] font-semibold`}>{text}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <Columns v={v} fit={fit} w={listW} h={listH} rows={list} />
    </div>
  )
}

// The first three: P1 in the middle and highest, P2 left, P3 right.
function Podium({ v, w, h, rows }: { v: V; w: number; h: number; rows: Row[] }) {
  const { u, t } = v
  const order = [rows[1], rows[0], rows[2]]
  const gap = u(6)
  const bw = Math.floor((w - 2 * gap) / 3)
  const heights = [0.78, 1, 0.64]
  const winner = rows[0]
  return (
    <div className={`flex items-end w-[${w}px] h-[${h}px] gap-[${gap}px]`}>
      {order.map((row, i) => {
        if (!row) return <div className={`w-[${bw}px]`} />
        const bh = Math.round(h * heights[i])
        const color = v.color(row.tm, row.c)
        const fav = isFav(v.fav, row.id, row.tm)
        const at = row.p - 1
        const sel = selOf(v, at)
        const fs = Math.max(u(14), Math.min(u(28), Math.round(bw * 0.2)))
        const onColor = t.on(color)
        const block = t.look === 'high' ? 'bg-black text-white' : `bg-[${color}] text-[${onColor}]`
        return (
          <div onClick={() => tapOpen(`driver:${row.id}`)} className={`flex flex-col w-[${bw}px] h-[${bh}px] ${sel ? (t.look === 'color' ? 'border-2 border-white' : 'border-[3px] border-black') : ''}`}>
            <div className={`flex flex-col items-center justify-center gap-[${u(1)}px] px-[${u(4)}px] py-[${u(6)}px] ${fav ? t.fav : t.look === 'color' ? 'bg-[#1d1d27]' : 'bg-white border-2 border-black'}`}>
              <span className={`text-[${fs}px] font-black leading-none`}>{row.c}</span>
              <span className={`w-full text-center truncate text-[${Math.round(fs * 0.5)}px] ${fav ? '' : t.muted}`}>{row.l}</span>
              <span className={`text-[${Math.round(fs * 0.5)}px] font-semibold`}>{row === winner ? row.tt || 'Winner' : gapText(row, winner)}</span>
            </div>
            <div className={`flex flex-1 items-start justify-center pt-[${u(4)}px] ${block}`}>
              <span className={`text-[${Math.round(fs * 1.5)}px] font-black leading-none`}>{String(row.p)}</span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

// ---------------------------------------------------------------- the calendar

function calendarScreen(v: V): Screen {
  const { d, u, t, now } = v
  const cal = d.cal
  const ids = cal ? cal.races.map((race) => `round:${race.r}`) : []
  const shown = { scr: 'calendar', ids, per: 0, drivers: [], teams: [], rounds: [], round: 0 }
  const coming = weekendOf(cal, now)
  const body = (w: number, h: number) => {
    if (!cal) return <Waiting v={v} w={w} h={h} text="Reading the calendar" />
    if (!cal.races.length) return <Waiting v={v} w={w} h={h} text={`No races in the ${cal.season} calendar yet`} />
    const n = cal.races.length
    const gap = u(6)
    const colsWanted = v.round ? 2 : Math.max(2, Math.min(6, Math.round(Math.sqrt((n * w) / (h * 2.6)))))
    const fit = fitRows(n, w, h, u, { minW: Math.floor((w - (colsWanted - 1) * gap) / colsWanted), minH: u(40), maxH: u(76), gap, page: pageFor(v), most: colsWanted })
    shown.per = fit.per
    const inner = fit.rh - gap - u(8)
    const fs = Math.max(u(12), Math.min(u(18), Math.round(inner / 2.6)))
    const small = Math.max(u(11), Math.round(fs * 0.78))
    const cells = cal.races.map((race, i) => {
      const won = d.winners?.w[String(race.r)]
      const done = race.at + runOf('R') <= now
      const next = coming?.r === race.r
      const fav = !!won && isFav(v.fav, won[1], won[2])
      const sel = selOf(v, i)
      const look = fav ? t.fav : t.look === 'color' ? (done ? 'bg-[#121218]' : 'bg-[#1a1a24]') : 'bg-white'
      const edge = sel
        ? t.look === 'color' ? 'border-2 border-white' : 'border-[3px] border-black'
        : next ? (t.look === 'color' ? 'border-2 border-[#e10600]' : t.look === 'ink' ? 'border-[3px] border-[#ff0000]' : 'border-[3px] border-black') : t.look === 'color' ? '' : 'border border-black'
      const left = (race.s[0]?.at || race.at) - now
      const status = next ? (left <= 0 ? 'Now' : left < DAY ? 'Next' : `${Math.ceil(left / DAY)} d`) : done ? '' : ''
      return (
        <div onClick={() => tapOpen(`round:${race.r}`)} className={`flex flex-col justify-center h-[${fit.rh - gap}px] mb-[${gap}px] px-[${u(7)}px] gap-[${u(2)}px] rounded-[${u(4)}px] ${look} ${edge}`}>
          <div className={`flex items-center gap-[${u(5)}px] h-[${Math.round(fs * 1.15)}px]`}>
            <span className={`text-[${small}px] font-black leading-none ${next ? t.accent : fav ? '' : t.muted}`}>{`R${race.r}`}</span>
            <span className={`flex-1 min-w-0 truncate text-[${small}px] font-semibold leading-none ${fav ? '' : t.muted}`}>{dateOf(race.at)}</span>
            {won ? (
              <div className={`flex items-center gap-[${u(4)}px]`}>
                <Stripe color={v.color(won[2], won[0])} w={u(4)} h={Math.round(fs * 0.95)} />
                <span className={`text-[${small}px] font-black leading-none`}>{won[0]}</span>
              </div>
            ) : status ? (
              <span className={`text-[${small}px] font-black leading-none uppercase ${t.accent}`}>{status}</span>
            ) : null}
          </div>
          <span className={`truncate text-[${fs}px] font-black uppercase leading-tight`}>{race.l || race.k || race.n}</span>
        </div>
      )
    })
    return <Columns v={v} fit={fit} w={w} h={h} rows={cells} />
  }
  const doneCount = cal ? cal.races.filter((race) => race.at + runOf('R') <= now).length : 0
  return { title: cal ? `${cal.season} calendar` : 'Calendar', right: cal ? `${doneCount} of ${cal.races.length} raced` : '', body, shown, wake: 0 }
}

// ---------------------------------------------------------------- the next race

const SESSION_NAMES: Record<string, string> = { FP1: 'Practice 1', FP2: 'Practice 2', FP3: 'Practice 3', SQ: 'Sprint qualifying', SPR: 'Sprint', Q: 'Qualifying', R: 'Race' }

function nextScreen(v: V): Screen {
  const race = weekendOf(v.d.cal, v.now)
  if (!v.d.cal) {
    return { title: 'Next race', right: '', body: (w, h) => <Waiting v={v} w={w} h={h} text="Reading the calendar" />, shown: { scr: 'next', ids: [] }, wake: 0 }
  }
  if (!race) return overScreen(v)
  return weekendScreen(v, race, true)
}

// A countdown: days, hours and minutes on a screen, seconds in its last
// hour, rendered when the shown number changes. E-paper shows only what
// stays true until its next refresh (whole hours, then minutes by five), and
// the session's own time is written under it.
function countdown(v: V, at: number) {
  const left = Math.max(0, at - v.now)
  const days = Math.floor(left / DAY)
  const hours = Math.floor((left % DAY) / HOUR)
  const minutes = Math.floor((left % HOUR) / MINUTE)
  const seconds = Math.floor((left % MINUTE) / 1000)
  const parts: [number, string][] = []
  const step = (unit: number) => at - Math.floor(left / unit) * unit
  let wake: number
  if (!v.fast) {
    if (days >= 1) {
      parts.push([days, days === 1 ? 'day' : 'days'], [hours, 'hrs'])
      wake = step(HOUR)
    } else if (left >= 2 * HOUR) {
      parts.push([Math.floor(left / HOUR), 'hrs'])
      wake = step(HOUR)
    } else {
      const five = 5 * MINUTE
      parts.push([Math.ceil(left / five) * 5, 'min'])
      wake = at - (Math.ceil(left / five) - 1) * five
    }
  } else if (days >= 1) {
    parts.push([days, days === 1 ? 'day' : 'days'], [hours, 'hrs'], [minutes, 'min'])
    wake = step(MINUTE)
  } else if (left >= HOUR) {
    parts.push([hours, 'hrs'], [minutes, 'min'])
    wake = step(MINUTE)
  } else {
    parts.push([minutes, 'min'], [seconds, 'sec'])
    wake = v.now + 1000
  }
  if (wake <= v.now) wake = v.now + 1000
  return { parts, wake }
}

function weekendScreen(v: V, race: Race, isNext: boolean): Screen {
  const { d, u, t, now } = v
  const cal = d.cal as Cal
  const on = sessionOf(race, now)
  const tops = d.tops.filter((top) => top.r === race.r)
  const shown = { scr: isNext ? 'next' : 'round', ids: [], per: 0, drivers: [], teams: [], rounds: cal.races.map((each) => each.r), round: race.r }
  const target = on ? (on.live ? on.s.at + runOf(on.s.k) : on.s.at) : race.at
  const count = countdown(v, on && !on.live ? on.s.at : target)
  const lastRace = lastRaced(cal, now)
  const lastWin = lastRace ? d.winners?.w[String(lastRace.r)] : null
  const leader = d.table && !d.table.prev ? d.table.d[0] : null
  const body = (w: number, h: number) => {
    const wide = w >= h * 1.3
    const big = Math.max(u(26), Math.min(u(44), Math.round(Math.min(w * (wide ? 0.55 : 1), h) * 0.1)))
    const title = (
      <div className={`flex flex-col gap-[${u(4)}px] min-w-0`}>
        <span className={`text-[${big}px] font-black uppercase leading-tight ${v.round ? 'text-center' : ''}`}>{race.n}</span>
        <div className={`flex items-center gap-[${u(5)}px] ${v.round ? 'justify-center' : ''} ${t.muted}`}>
          <Icon name="pin" size={u(15)} />
          <span className={`truncate text-[${u(15)}px]`}>{[race.c, [race.l, race.k].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}</span>
        </div>
      </div>
    )
    const digit = Math.max(u(30), Math.min(u(v.round ? 60 : 84), Math.round((wide ? w * 0.6 : w) / (count.parts.length * 1.7 + 0.5)), Math.round(h * (wide ? 0.2 : 0.14))))
    const clock = (
      <div className={`flex flex-col gap-[${u(6)}px] ${v.round ? 'items-center' : ''}`}>
        {on && on.live ? (
          <div className={`flex items-center gap-[${u(8)}px]`}>
            <div className={`flex items-center gap-[${u(5)}px] px-[${u(10)}px] py-[${u(3)}px] rounded-[${u(4)}px] ${t.look === 'high' ? 'bg-black text-white' : 'bg-[#e10600] text-white'}`}>
              <Icon name="live" size={u(16)} />
              <span className={`text-[${u(15)}px] font-black uppercase`}>Live</span>
            </div>
            <span className={`text-[${u(18)}px] font-black uppercase`}>{`${SESSION_NAMES[on.s.k]} underway`}</span>
          </div>
        ) : (
          <span className={`text-[${u(15)}px] font-black uppercase ${t.accent}`}>{on ? `${SESSION_NAMES[on.s.k]} in` : 'Race in'}</span>
        )}
        {on && on.live ? (
          <span className={`text-[${u(14)}px] ${t.muted}`}>{`Started ${clockOf(on.s.at, v.twelve)} · ends about ${clockOf(on.s.at + runOf(on.s.k), v.twelve)}`}</span>
        ) : (
          <div className={`flex gap-[${u(6)}px]`}>
            {count.parts.map(([value, unit]) => <Digits t={t} value={value} unit={unit} size={digit} />)}
          </div>
        )}
        {on && !on.live ? (
          <span className={`text-[${u(15)}px] font-semibold`}>{`${dayOf(on.s.at)} ${dateOf(on.s.at)} · ${race.t ? clockOf(on.s.at, v.twelve) : 'time to come'}`}</span>
        ) : null}
      </div>
    )
    const sessions = (room: number) => <Sessions v={v} race={race} on={on ? on.s.k : ''} room={room} />
    const facts: { icon: string; text: string }[] = []
    for (const top of tops) {
      const first = top.rows[0]
      if (first) facts.push({ icon: top.k === 'Q' ? 'clock' : 'flag', text: top.k === 'Q' ? `Pole: ${first.c}${first.tt ? ` ${first.tt}` : ''}` : `Sprint: ${top.rows.map((row) => row.c).join(', ')}` })
    }
    if (lastRace && lastWin && lastRace.r !== race.r && isNext) facts.push({ icon: 'trophy', text: `Last race: ${lastWin[0]} won in ${lastRace.l || lastRace.n}` })
    if (leader && isNext) facts.push({ icon: 'star', text: `Leader: ${leader.c} ${trim(leader.pts)} pts` })
    // What stands around the facts, measured, so only as many facts show as fit.
    const sessionsW = wide ? Math.round(w * 0.36) : 0
    const colW = wide ? w - sessionsW - u(16) : w
    const nameLines = Math.ceil((race.n.length * big * 0.62) / colW)
    const titleH = Math.round(nameLines * big * 1.3 + u(15) * 1.5 + u(4))
    const clockH = on && on.live ? Math.round(u(26) + u(14) * 1.3 + u(6)) : Math.round(u(15) * 1.5 * 2 + digit * 1.3 + Math.max(10, digit * 0.24) * 1.5 + 6 + 3 * u(6))
    const perLine = colW >= u(560) ? 2 : 1
    const factRoom = wide ? h - titleH - clockH - 2 * u(10) : u(24) * 3
    const factCount = v.round ? 1 : Math.max(0, Math.min(3, facts.length, Math.floor(factRoom / Math.max(20, u(24))) * perLine))
    const factRow = facts.length && factCount ? (
      <div className={`flex flex-wrap ${v.round ? 'justify-center' : ''} gap-x-[${u(16)}px] gap-y-[${u(4)}px]`}>
        {facts.slice(0, factCount).map((fact) => (
          <div className={`flex items-center gap-[${u(5)}px]`}>
            <Icon name={fact.icon} size={u(15)} className={t.accent} />
            <span className={`text-[${u(14)}px] font-semibold`}>{fact.text}</span>
          </div>
        ))}
      </div>
    ) : null
    if (v.round) {
      return (
        <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${u(10)}px]`}>
          {title}
          {clock}
          {factRow}
        </div>
      )
    }
    if (wide) {
      return (
        <div className={`flex w-[${w}px] h-[${h}px] gap-[${u(16)}px]`}>
          <div className={`flex flex-col flex-1 min-w-0 justify-between gap-[${u(10)}px]`}>
            {title}
            {clock}
            {factRow || <div />}
          </div>
          <div className={`w-[${sessionsW}px] h-[${h}px]`}>{sessions(h)}</div>
        </div>
      )
    }
    // Above and under the sessions, measured, so they take what is left.
    const factsH = factRow ? Math.ceil(factCount / perLine) * Math.max(20, u(24)) : 0
    const left = h - titleH - clockH - factsH - 3 * u(14)
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${u(14)}px]`}>
        {title}
        {clock}
        <div className="flex-1 min-h-0 overflow-hidden">{left >= u(24) ? sessions(left) : null}</div>
        {factRow}
      </div>
    )
  }
  const total = cal.races.length
  return {
    title: isNext ? (race.r === 1 ? 'Season opener' : 'Next race') : `Round ${race.r}`,
    right: `Round ${race.r} of ${total} · ${cal.season}`,
    body,
    shown,
    wake: on && !on.live ? count.wake : 0,
  }
}

// The weekend's sessions by day, in the frame's time zone: what is over
// dimmed, what is on or next lit. Where all of them do not fit in `room`,
// the ones still to come, one line each.
function Sessions({ v, race, on, room }: { v: V; race: Race; on: string; room: number }) {
  const { u, t, now } = v
  const days: { at: number; list: { k: string; at: number }[] }[] = []
  for (const s of race.s) {
    const day = days.find((each) => sameDay(each.at, s.at))
    if (day) day.list.push(s)
    else days.push({ at: s.at, list: [s] })
  }
  const rowH = u(28)
  const dayH = Math.round(u(13) * 1.3) + u(3)
  const whole = days.length * dayH + race.s.length * rowH + (days.length - 1) * u(8)
  const row = (s: { k: string; at: number }, day: boolean) => {
    const over = s.at + runOf(s.k) <= now
    const lit = s.k === on
    const look = lit ? (t.look === 'color' ? 'bg-[#e10600] text-white' : t.look === 'ink' ? 'bg-[#ff0000] text-white' : 'bg-black text-white') : ''
    return (
      <div className={`flex items-center h-[${rowH}px] px-[${u(8)}px] gap-[${u(8)}px] rounded-[${u(3)}px] ${look} ${over && !lit && t.look === 'color' ? 'opacity-50' : ''}`}>
        <span className={`flex-1 min-w-0 truncate text-[${u(15)}px] ${s.k === 'R' || lit ? 'font-black' : 'font-semibold'} ${over && !lit ? 'line-through' : ''}`}>{SESSION_NAMES[s.k] || s.k}</span>
        {day ? <span className={`shrink-0 text-[${u(14)}px] font-semibold ${lit ? '' : t.muted}`}>{dayOf(s.at)}</span> : null}
        <span className={`shrink-0 text-[${u(15)}px] font-bold`}>{race.t ? clockOf(s.at, v.twelve) : ''}</span>
      </div>
    )
  }
  if (whole > room) {
    const coming = race.s.filter((s) => s.at + runOf(s.k) > now)
    return <div className="flex flex-col">{coming.slice(0, Math.max(1, Math.floor(room / rowH))).map((s) => row(s, true))}</div>
  }
  return (
    <div className={`flex flex-col gap-[${u(8)}px]`}>
      {days.map((day) => (
        <div className="flex flex-col">
          <span className={`h-[${dayH}px] text-[${u(13)}px] font-black uppercase ${t.muted}`}>{`${dayOf(day.at)} ${dateOf(day.at)}`}</span>
          {day.list.map((s) => row(s, false))}
        </div>
      ))}
    </div>
  )
}

// The season is over: the champions, the final order, and when the next
// season starts.
function overScreen(v: V): Screen {
  const { d, u, t, now } = v
  const cal = d.cal as Cal
  const table = d.table && d.table.season === cal.season && !d.table.prev ? d.table : null
  const champ = table?.d[0]
  const teamChamp = table?.t[0]
  const after = cal.after
  const first = after?.first
  const ids = table ? table.d.slice(0, 8).map((each) => `driver:${each.id}`) : []
  const shown = { scr: 'next', ids, per: 0, drivers: [], teams: [], rounds: [], round: 0 }
  const body = (w: number, h: number) => {
    if (!table || !champ) return <Waiting v={v} w={w} h={h} text="Reading the final standings" />
    const color = v.color(champ.tm, champ.c)
    const wide = w >= h * 1.3
    const name = Math.max(u(30), Math.min(u(64), Math.round((wide ? w * 0.58 : w) / Math.max(6, champ.l.length) * 1.35)))
    const starts = first ? first.s[0]?.at || first.at : 0
    const days = starts ? Math.ceil((starts - now) / DAY) : 0
    const nextText = first
      ? `${after?.season} starts ${dayOf(starts)} ${dateOf(starts)}: ${first.n}`
      : after
        ? `The ${after.season} calendar is not out yet`
        : ''
    const hero = (
      <div className={`flex flex-col ${v.round ? 'items-center' : ''} gap-[${u(8)}px] min-w-0`}>
        <div className={`flex items-center gap-[${u(6)}px] ${t.accent}`}>
          <Icon name="trophy" size={u(22)} />
          <span className={`text-[${u(18)}px] font-black uppercase`}>{`${cal.season} world champion`}</span>
        </div>
        <div onClick={() => tapOpen(`driver:${champ.id}`)} className={`flex items-stretch gap-[${u(12)}px] ${selOf(v, 0) ? 'border-2 border-white' : ''}`}>
          {v.round ? null : <div className={`shrink-0 w-[${u(10)}px] ${t.look === 'high' ? 'bg-black' : `bg-[${color}]`}`} />}
          <div className={`flex flex-col min-w-0 ${v.round ? 'items-center' : ''}`}>
            <span className={`text-[${Math.round(name * 0.42)}px] font-semibold ${t.muted}`}>{champ.f}</span>
            <span className={`text-[${name}px] font-black uppercase leading-none ${isFav(v.fav, champ.id, champ.tm) && t.look !== 'high' ? `text-[${t.favHex}]` : ''}`}>{champ.l}</span>
            <span className={`text-[${u(17)}px] font-semibold pt-[${u(6)}px]`}>{`${champ.tn} · ${trim(champ.pts)} points · ${champ.w} ${champ.w === 1 ? 'win' : 'wins'}`}</span>
          </div>
        </div>
        {teamChamp && !v.round ? (
          <div className={`flex items-center gap-[${u(8)}px] pt-[${u(4)}px]`}>
            <Stripe color={v.color(teamChamp.id, table.d.find((dr) => dr.tm === teamChamp.id)?.c)} w={u(6)} h={u(20)} />
            <span className={`text-[${u(16)}px]`}>{`Teams' champion: ${teamChamp.n}, ${trim(teamChamp.pts)} points, ${teamChamp.w} wins`}</span>
          </div>
        ) : null}
      </div>
    )
    const next = nextText ? (
      <div className={`flex items-center gap-[${u(8)}px] ${v.round ? 'justify-center' : ''} rounded-[${u(4)}px] ${v.round ? '' : `px-[${u(10)}px] py-[${u(8)}px] ${t.card}`}`}>
        <Icon name="flag" size={u(18)} className={t.accent} />
        <span className={`flex-1 min-w-0 text-[${u(15)}px] font-semibold ${v.round ? 'text-center' : ''}`}>{nextText}</span>
        {first && days > 0 && !v.round ? <span className={`shrink-0 text-[${u(16)}px] font-black ${t.accent}`}>{`in ${days} ${days === 1 ? 'day' : 'days'}`}</span> : null}
      </div>
    ) : null
    if (v.round) {
      return (
        <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${u(12)}px]`}>
          {hero}
          {next}
        </div>
      )
    }
    // The final order beside (or under) the champion, as many as fit.
    const towerW = wide ? Math.round(w * 0.34) : w
    const rows = wide ? Math.min(10, Math.floor((h - u(24)) / u(30))) : Math.max(0, Math.min(6, Math.floor((h - u(250)) / u(28))))
    const tower = rows >= 3 ? (
      <div className={`flex flex-col w-[${towerW}px] gap-[${u(2)}px]`}>
        <span className={`text-[${u(13)}px] font-black uppercase ${t.muted} pb-[${u(2)}px]`}>Final standings</span>
        {table.d.slice(0, rows).map((dr, i) => (
          <div onClick={() => tapOpen(`driver:${dr.id}`)} className={`flex items-center h-[${u(28)}px] gap-[${u(6)}px] pr-[${u(8)}px] ${rowLook(v, i, isFav(v.fav, dr.id, dr.tm), selOf(v, i))}`}>
            <Pos t={t} u={u} text={dr.x} size={u(15)} lead={dr.p === 1} />
            <Stripe color={v.color(dr.tm, dr.c)} w={u(4)} h={u(18)} />
            <span className={`w-[${u(40)}px] text-[${u(15)}px] font-black`}>{dr.c}</span>
            <span className={`flex-1 min-w-0 truncate text-[${u(13)}px] ${t.muted}`}>{dr.l}</span>
            <span className={`text-[${u(15)}px] font-black`}>{trim(dr.pts)}</span>
          </div>
        ))}
      </div>
    ) : null
    if (wide) {
      return (
        <div className={`flex w-[${w}px] h-[${h}px] gap-[${u(20)}px]`}>
          <div className={`flex flex-col flex-1 min-w-0 justify-between gap-[${u(10)}px] py-[${u(6)}px]`}>
            <div />
            {hero}
            {next || <div />}
          </div>
          {tower}
        </div>
      )
    }
    return (
      <div className={`flex flex-col justify-between w-[${w}px] h-[${h}px] gap-[${u(12)}px]`}>
        {hero}
        {tower}
        {next}
      </div>
    )
  }
  return { title: `Season ${cal.season}`, right: `Complete · ${cal.races.length} rounds`, body, shown, wake: 0 }
}

// ---------------------------------------------------------------- a driver

function driverScreen(v: V): Screen {
  const { d, u, t } = v
  const table = d.table
  const id = v.nav.id || ''
  const dr = table?.d.find((each) => each.id === id) || null
  const season = d.season
  const cal = d.cal
  const ids = season ? season.rows.map((row) => `round:${row.r}`) : []
  const shown = { scr: 'driver', ids, per: 0, drivers: table ? table.d.map((each) => each.id) : [], teams: [], rounds: [], round: 0 }
  const body = (w: number, h: number) => {
    if (!dr) return <Waiting v={v} w={w} h={h} text={table ? 'No such driver this season' : 'Reading the standings'} />
    const color = v.color(dr.tm, dr.c)
    const lines = season?.rows || []
    const podiums = lines.filter((row) => row.p >= 1 && row.p <= 3 && /^\d+$/.test(row.x)).length
    const poles = lines.filter((row) => row.g === 1).length
    const outs = lines.filter((row) => !/^\d+$/.test(row.x)).length
    const best = lines.reduce((most, row) => (/^\d+$/.test(row.x) && row.p && (!most || row.p < most) ? row.p : most), 0)
    const stats: [string, string][] = [
      ['Points', trim(dr.pts)],
      ['Wins', String(dr.w)],
      ['Podiums', season ? String(podiums) : '–'],
      ['Poles', season ? String(poles) : '–'],
      ['Best', best ? `P${best}` : '–'],
      ['Out', season ? String(outs) : '–'],
    ]
    const fav = isFav(v.fav, dr.id, dr.tm)
    const big = Math.max(u(28), Math.min(u(46), Math.round(Math.min(w, h * 1.7) * 0.07)))
    // What stands above the chart, measured, so the chart takes the rest.
    const statSize = v.round ? u(15) : u(20)
    const headH = Math.max(Math.round(big * 1.6), Math.round(big * 0.62 + big * 1.05 + u(20)))
    const statsH = Math.round(statSize * 1.35 + u(11) * 1.45 + u(14))
    const labelH = Math.round(u(12) * 1.35)
    const chartH = h - headH - statsH - labelH - 3 * u(10)
    const head = (
      <div className={`flex items-center h-[${headH}px] gap-[${u(12)}px] ${v.round ? 'justify-center' : ''}`}>
        <div className={`flex items-center justify-center shrink-0 w-[${Math.round(big * 1.9)}px] h-[${Math.round(big * 1.6)}px] rounded-[${u(6)}px] ${t.look === 'high' ? 'bg-black text-white' : `bg-[${color}] text-[${t.on(color)}]`}`}>
          <span className={`text-[${Math.round(big * 1.05)}px] font-black`}>{dr.n || dr.c}</span>
        </div>
        <div className="flex flex-col min-w-0">
          <span className={`text-[${Math.round(big * 0.5)}px] font-semibold ${t.muted} truncate`}>{dr.f}</span>
          <div className={`flex items-center gap-[${u(6)}px]`}>
            <span className={`text-[${big}px] font-black uppercase leading-none truncate`}>{dr.l}</span>
            {fav ? <Icon name="star" size={Math.round(big * 0.6)} className={t.look === 'color' ? `text-[${t.favHex}]` : ''} /> : null}
          </div>
          <span className={`text-[${u(15)}px] font-semibold truncate`}>{`P${dr.p} · ${dr.tn}`}</span>
        </div>
      </div>
    )
    const statRow = (
      <div className={`flex h-[${statsH}px] ${v.round ? 'justify-center' : ''} gap-[${u(v.round ? 6 : 8)}px]`}>
        {stats.slice(0, v.round ? 3 : w >= u(520) ? 6 : 4).map(([label, value]) => (
          <div className={`flex flex-col items-center px-[${u(8)}px] py-[${u(4)}px] rounded-[${u(4)}px] ${v.round ? '' : 'flex-1'} ${t.card}`}>
            <span className={`text-[${statSize}px] font-black`}>{value}</span>
            <span className={`text-[${u(11)}px] font-bold uppercase ${t.muted}`}>{label}</span>
          </div>
        ))}
      </div>
    )
    const field = Math.max(20, ...(table ? [table.d.length] : []))
    const bars: Bar[] = lines.map((row) => ({ r: row.r, p: row.p, x: row.x, pts: row.pts, color: v.color(row.tm || dr.tm, dr.c) }))
    const chart = season ? (
      <SeasonChart
        t={t}
        u={u}
        w={w}
        h={Math.max(u(60), chartH)}
        bars={bars}
        rounds={cal && cal.season === season.season ? cal.races.length : bars.length}
        field={field}
        sel={v.nav.sel >= 0 ? lines[v.nav.sel]?.r : undefined}
        pick={(r) => tapOpen(`round:${r}`)}
      />
    ) : (
      <Waiting v={v} w={w} h={Math.max(u(60), chartH)} text="Reading the season" />
    )
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${u(10)}px]`}>
        {head}
        {statRow}
        <div className="flex flex-col">
          <span className={`h-[${labelH}px] text-[${u(12)}px] font-black uppercase ${t.muted}`}>Finish, race by race</span>
          {chart}
        </div>
      </div>
    )
  }
  return { title: dr ? `${dr.c} · ${dr.tn}` : 'Driver', right: d.cal ? `${d.cal.season} season` : '', body, shown, wake: 0 }
}

// ---------------------------------------------------------------- a team

function teamScreen(v: V): Screen {
  const { d, u, t } = v
  const table = d.table
  const id = v.nav.id || ''
  const team = table?.t.find((each) => each.id === id) || null
  const drivers = table ? table.d.filter((each) => each.tm === id) : []
  const shown = { scr: 'team', ids: drivers.map((each) => `driver:${each.id}`), per: 0, drivers: [], teams: table ? table.t.map((each) => each.id) : [], rounds: [], round: 0 }
  const body = (w: number, h: number) => {
    if (!team || !table) return <Waiting v={v} w={w} h={h} text={table ? 'No such team this season' : 'Reading the standings'} />
    const color = v.color(team.id, drivers[0]?.c)
    const lead = table.t[0].pts
    const won = Object.keys(d.winners?.w || {})
      .filter((r) => (d.winners as any).w[r][2] === team.id)
      .map((r) => ({ r: Number(r), c: (d.winners as any).w[r][0] }))
    const big = Math.max(u(26), Math.min(u(44), Math.round(Math.min(w, h * 1.7) * 0.065)))
    const most = Math.max(1, ...drivers.map((each) => each.pts))
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${u(12)}px]`}>
        <div className={`flex items-center gap-[${u(12)}px]`}>
          <div className={`shrink-0 w-[${u(14)}px] h-[${Math.round(big * 1.5)}px] ${t.look === 'high' ? 'bg-black' : `bg-[${color}]`}`} />
          <div className="flex flex-col min-w-0">
            <span className={`text-[${big}px] font-black uppercase leading-none truncate`}>{team.n}</span>
            <span className={`text-[${u(16)}px] font-semibold`}>{`P${team.p} · ${trim(team.pts)} points · ${team.w} ${team.w === 1 ? 'win' : 'wins'}${lead > team.pts ? ` · ${trim(lead - team.pts)} behind` : ''}`}</span>
          </div>
        </div>
        <div className="flex flex-col">
          {drivers.map((dr, i) => (
            <div onClick={() => tapOpen(`driver:${dr.id}`)} className={`flex items-center h-[${u(36)}px] gap-[${u(8)}px] pr-[${u(8)}px] ${rowLook(v, i, isFav(v.fav, dr.id, dr.tm), selOf(v, i))}`}>
              <Pos t={t} u={u} text={dr.x} size={u(16)} />
              <span className={`w-[${u(44)}px] text-[${u(16)}px] font-black`}>{dr.c}</span>
              <span className={`flex-1 min-w-0 truncate text-[${u(15)}px]`}>{`${dr.f} ${dr.l}`}</span>
              {w >= u(420) ? <PointsBar t={t} color={color} share={dr.pts / most} w={u(120)} h={u(8)} /> : null}
              <span className={`w-[${u(48)}px] text-right text-[${u(16)}px] font-black`}>{trim(dr.pts)}</span>
            </div>
          ))}
        </div>
        <div className={`flex gap-[${u(8)}px]`}>
          {[table.t[team.p - 2], table.t[team.p]].map((other, i) =>
            other ? (
              <div onClick={() => tapOpen(`team:${other.id}`)} className={`flex flex-1 min-w-0 items-center gap-[${u(8)}px] px-[${u(10)}px] py-[${u(6)}px] rounded-[${u(4)}px] ${t.card}`}>
                <Icon name={i === 0 ? 'up' : 'down'} size={u(16)} />
                <Stripe color={v.color(other.id)} w={u(5)} h={u(20)} />
                <span className={`flex-1 min-w-0 truncate text-[${u(15)}px] font-bold uppercase`}>{other.n}</span>
                <span className={`shrink-0 text-[${u(15)}px] font-black`}>{`${i === 0 ? '+' : '-'}${trim(Math.abs(other.pts - team.pts))}`}</span>
              </div>
            ) : null,
          )}
        </div>
        {won.length ? (
          <div className="flex flex-col gap-[4px]">
            <span className={`text-[${u(12)}px] font-black uppercase ${t.muted}`}>{`${won.length} ${won.length === 1 ? 'win' : 'wins'}`}</span>
            <div className={`flex flex-wrap gap-[${u(5)}px]`}>
              {won.map((each) => {
                const race = d.cal?.races.find((r) => r.r === each.r)
                return (
                  <div onClick={() => tapOpen(`round:${each.r}`)} className={`flex items-center gap-[${u(5)}px] px-[${u(8)}px] py-[${u(3)}px] rounded-[${u(4)}px] ${t.card}`}>
                    <span className={`text-[${u(12)}px] font-black ${t.muted}`}>{`R${each.r}`}</span>
                    <span className={`text-[${u(13)}px] font-bold`}>{`${race?.l || ''} ${each.c}`.trim()}</span>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}
      </div>
    )
  }
  return { title: team ? team.n : 'Team', right: d.cal ? `${d.cal.season} season` : '', body, shown, wake: 0 }
}
