// Jellyfin on a frame: what to watch next, the libraries, a title's page with
// its seasons and episodes, a remote for the players on the server, and on a
// Raspberry Pi with a screen the movie itself, without sound.
//
// Signs in with Jellyfin's Quick Connect: the frame shows a code, someone
// enters it in a Jellyfin app, and the frame keeps the access token it gets in
// the "Access token or API key" field. A password typed on the frame, or an
// API key pasted into that field, works too.

import * as jf from './jellyfin'
import type { Conn, Details, Item, Library, Page, Player, Reply } from './jellyfin'
import type { Nav, Screen, Shown, Tab } from './focus'
import { TABS, back, go, keepNav, navOf, press, step, stepRow, takeAsks, topOf } from './focus'
import { clock, hms, insideCircle, lookOf, sizeOf } from './ui'
import type { Action, Model, Problem, Row } from './screens'
import {
  GridScreen,
  HomeScreen,
  ItemScreen,
  LibrariesScreen,
  PasswordScreen,
  RemoteScreen,
  RoundHome,
  RoundTabs,
  SetupScreen,
  SignInScreen,
  Tabs,
  TroubleScreen,
  gridFit,
  tabSize,
} from './screens'
import type { Play } from './player'
import { CONTROLS_FOR, DONE_AT, GATHER, PlayerScreen, TELL_EVERY, aimAt, aimBy, keepPlay, playNow, positionOf, report, videoHere } from './player'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
// A frame nobody touched for this long goes back to following its settings.
const LEFT_ALONE = 2 * MINUTE
const ROW = 12
const VIDEO_KEY = 'jellyfin'

// ---------------------------------------------------------------- fields

// What this render wrote with setState, which app.state shows only next time.
let written: Record<string, any> = {}

function field(app: any, key: string) {
  return key in written ? written[key] : app?.state?.[key]
}
function keep(key: string, value: any) {
  written[key] = value
  frameos.setState(key, value)
}
function textOf(app: any, key: string): string {
  const v = field(app, key)
  return v === undefined || v === null ? '' : String(v)
}
function jsonOf(app: any, key: string): any {
  const v = field(app, key)
  if (!v) return null
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch (e) {
    return null
  }
}
const yes = (v: any) => v === true || v === 'true'

type Settings = {
  server: string
  token: string
  user: string
  view: string
  library: string
  title: string
  player: string
  cycle: number
  contrast: string
  remote: string
  action: string
  play: string
  stop: boolean
}

function settingsOf(app: any): Settings {
  return {
    server: textOf(app, 'server').trim(),
    token: textOf(app, 'signIn').trim(),
    user: textOf(app, 'user').trim(),
    view: textOf(app, 'view') || 'home',
    library: textOf(app, 'library').trim(),
    title: textOf(app, 'title').trim(),
    player: textOf(app, 'player').trim(),
    cycle: Math.max(0, Number(field(app, 'cycle')) || 0),
    contrast: textOf(app, 'contrast') || 'auto',
    remote: textOf(app, 'remote'),
    action: textOf(app, 'action'),
    play: textOf(app, 'play').trim(),
    stop: textOf(app, 'stop') === 'stop',
  }
}

const lower = (t: string) => String(t || '').trim().toLowerCase()
const hostOf = (base: string) => base.replace(/^https?:\/\//, '')

// A short mark of the token, so a new one pasted in is noticed. Not the token.
function markOf(token: string) {
  let h = 5381
  for (let i = 0; i < token.length; i++) h = ((h * 33) ^ token.charCodeAt(i)) >>> 0
  return h.toString(36)
}

// ---------------------------------------------------------------- what was read

type Got<T> = { v: T; at: number }
type Entry = { d: Details; kids: Item[] | null; next: Item | null }
type Data = {
  for: string
  views?: Got<Library[]>
  resume?: Got<Item[]>
  nextup?: Got<Item[]>
  latest?: Record<string, Got<Item[]>>
  players?: Got<Player[]>
  items?: Record<string, Got<Entry>>
  pages?: Record<string, Got<Page>>
  lists?: Record<string, Got<Item[]>>
  found?: Record<string, string>
}

function dataOf(app: any, key: string): Data {
  const kept = frameos.recall('data') as Data | undefined
  if (kept && kept.for === key) return kept
  // After a restart, the home screen's rows from disk.
  const disk = jsonOf(app, 'cache')
  if (disk && disk.for === key) return { ...disk }
  return { for: key }
}

// Keeps a few of a kind, the newest.
function trim<T>(map: Record<string, Got<T>> | undefined, most: number) {
  if (!map) return
  const keys = Object.keys(map).sort((a, b) => map[b].at - map[a].at)
  for (const k of keys.slice(most)) delete map[k]
}

// ---------------------------------------------------------------- the keys

function playingNow(app: any) {
  const nav = navOf(app)
  return nav && topOf(nav).v === 'play' ? playNow() : null
}

function videoKeys(p: Play, what: string): boolean {
  const now = Date.now()
  if (what === 'pause') {
    p.paused = !p.paused
    p.told = 0
    p.controls = now + CONTROLS_FOR
  } else if (what === 'show') p.controls = p.controls > now ? 0 : now + CONTROLS_FOR
  else if (what === 'ahead') aimBy(p, 30, now)
  else if (what === 'behind') aimBy(p, -10, now)
  keepPlay(p)
  return true
}

export function onEvent(app: any, context: any) {
  const p = context.payload || {}
  const e = context.event
  const playing = playingNow(app)
  if (e === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (playing && role !== 'back') return videoKeys(playing, role === 'next' ? 'ahead' : role === 'prev' ? 'behind' : role === 'primary' ? 'pause' : 'show')
    if (role === 'next') return step(app, 1)
    if (role === 'prev') return step(app, -1)
    if (role === 'primary') return press(app)
    if (role === 'back') return back(app)
    return false
  }
  if (e === 'back') return back(app)
  if (e === 'keyDown') {
    if (p.ctrl || p.alt || p.meta) return false
    const key = String(p.key || '')
    if (playing) {
      if (key === 'ArrowRight' || key === 'l') return videoKeys(playing, 'ahead')
      if (key === 'ArrowLeft' || key === 'j') return videoKeys(playing, 'behind')
      if (key === ' ' || key === 'Enter' || key === 'k') return videoKeys(playing, 'pause')
      if (key === 'Escape' || key === 'Backspace') return back(app)
      return videoKeys(playing, 'show')
    }
    if (key === 'ArrowRight') return step(app, 1)
    if (key === 'ArrowLeft') return step(app, -1)
    if (key === 'ArrowDown') return stepRow(app, 1)
    if (key === 'ArrowUp') return stepRow(app, -1)
    if (key === 'Enter' || key === ' ') return press(app)
    if (key === 'Escape' || key === 'Backspace') return back(app)
    if (key === 'PageDown') return go(app, { a: 'page', by: 1 }, true)
    if (key === 'PageUp') return go(app, { a: 'page', by: -1 }, true)
    return false
  }
  if (e === 'wheel') {
    const d = Number(p.deltaY) || 0
    if (!d) return false
    if (playing) return videoKeys(playing, d > 0 ? 'ahead' : 'behind')
    return step(app, d > 0 ? 1 : -1)
  }
  return false
}

// ---------------------------------------------------------------- the settings' screens

function baseOf(s: Settings): { tab: Tab; screen: Screen } {
  if (s.view === 'remote') return { tab: 'remote', screen: { v: 'remote' } }
  if (s.view === 'resume' || s.view === 'nextup' || s.view === 'latest') return { tab: 'home', screen: { v: 'list', list: s.view } }
  if (s.view === 'libraries') return { tab: 'libraries', screen: { v: 'libraries' } }
  if (s.view === 'library' && s.library) return { tab: 'libraries', screen: { v: 'library', name: s.library } }
  if (s.view === 'title' && s.title) return { tab: 'home', screen: { v: 'item', name: s.title } }
  return { tab: 'home', screen: { v: 'home' } }
}

const DONE: Record<string, string> = {
  refresh: 'Read everything again',
  next: 'The next title',
  reset: 'Back to what the settings say',
  signOut: 'Signed out: a new code is on the screen',
}

const REMOTE: Record<string, [string, string]> = {
  playpause: ['PlayPause', 'Play or pause'],
  pause: ['Pause', 'Paused'],
  play: ['Unpause', 'Playing again'],
  next: ['NextTrack', 'The next one'],
  previous: ['PreviousTrack', 'The one before'],
  stop: ['Stop', 'Stopped'],
  back30: ['back30', 'Back 30 seconds'],
  ahead30: ['ahead30', 'On 30 seconds'],
  volumeUp: ['VolumeUp', 'Louder'],
  volumeDown: ['VolumeDown', 'Quieter'],
  mute: ['ToggleMute', 'Sound on or off'],
}

// ---------------------------------------------------------------- troubles

function problemOf(r: Reply, base: string): Problem {
  const host = hostOf(base)
  if (jf.lanOff(r.error))
    return { title: 'Local network access is off', text: `${r.error}. A Jellyfin server at home is on the local network: turn on Local network access for this frame in FrameOS Cloud.`, icon: 'lock', short: 'Local network access is off' }
  if (r.status === 0) return { title: `Cannot reach ${host}`, text: `${r.error || 'No answer'}. Check the address under Server address in this scene's settings, and that the server is on.`, icon: 'offline', short: `Cannot reach ${host}` }
  if (r.status === 403) return { title: 'Jellyfin said no', text: 'The user may be turned off on the server, or not allowed in from this network. An administrator can check under Dashboard, Users.', icon: 'lock', short: 'Jellyfin said no' }
  if (r.status === 404) return { title: 'Is this Jellyfin?', text: `${host} answered, but not as a Jellyfin server does. Check the address: it is the one you open Jellyfin with in a browser, without /web.`, icon: 'server', short: 'Not found on the server' }
  if (r.status === 503) return { title: 'Jellyfin is starting', text: 'The server is still starting up. The frame tries again in a minute.', icon: 'server', short: 'Jellyfin is starting' }
  if (r.status === 429) return { title: 'Too many requests', text: 'Something between the frame and the server is holding requests back. The frame tries again later.', icon: 'server', short: 'Too many requests' }
  return { title: 'The server had a problem', text: `${host} answered ${r.status}${r.error ? `: ${r.error}` : ''}. Try again in a minute.`, icon: 'server', short: `The server answered ${r.status}` }
}

// ---------------------------------------------------------------- the render

export function get(app: any, context: any) {
  written = {}
  const frame = app.frame || {}
  const W = Math.round(Number(context.imageWidth ?? frame.width) || 800)
  const H = Math.round(Number(context.imageHeight ?? frame.height) || 480)
  const round = context.round === true
  const now = Date.now()
  const fast = frame.fast !== undefined ? frame.fast !== false : frame.paper !== true
  const scale = Number(frame.scale) || 1
  const asks = takeAsks()
  const has = (d: string) => asks.some((a) => a.do === d)
  const askOf = (d: string) => asks.find((a) => a.do === d)

  // A server typed on the frame goes into the field.
  if (has('server')) {
    const typed = jf.serverOf(String(frameos.recall('typedServer') || ''))
    if (typed) keep('server', typed)
  }
  const s = settingsOf(app)
  const look = lookOf(s.contrast, frame)
  const m = sizeOf(W, H, round)

  // The frame's own name at Jellyfin, made once.
  let device = textOf(app, 'client')
  if (!device) {
    device = jf.newDeviceId()
    keep('client', device)
  }

  // A note that stays on the screen a while.
  const kept = frameos.recall('note') as { t: string; until: number } | undefined
  let note = kept && kept.until > now ? kept.t : ''
  // The screen being made, once there is one: a note said later shows on it.
  const making: { model?: Model } = {}
  const say = (t: string) => {
    note = t
    if (making.model) making.model.note = t
    frameos.remember('note', { t, until: now + (fast ? 1 : 6) * MINUTE })
  }

  // Do once: done at this render, said, and the field emptied.
  let refresh = has('retry')
  let reset = false
  let nextOne = false
  if (s.action) {
    keep('action', '')
    if (DONE[s.action]) say(DONE[s.action])
    if (s.action === 'refresh') refresh = true
    if (s.action === 'reset') reset = true
    if (s.action === 'next') nextOne = true
  }

  const base = jf.serverOf(s.server)
  const model: Model = {
    app,
    m,
    look,
    now,
    base,
    server: hostOf(base),
    user: '',
    at: '',
    stops: [],
    main: -1,
    note,
    banner: '',
    canPlay: false,
    noPlay: '',
    players: [],
    tabs: TABS,
    rail: false,
    tab: 'home',
  }
  making.model = model
  const done = (el: any, sleep?: number) => {
    remember(model, null, 1)
    if (sleep) frameos.setNextSleep(sleep / 1000)
    setFull(app, false)
    return el
  }

  if (!base) {
    model.banner = ''
    return done(<SetupScreen model={model} W={W} H={H} typed={String(frameos.recall('typedServer') || '')} onType={(v: string) => frameos.remember('typedServer', v)} touch={!m.round && !m.small} />)
  }

  let token = s.token
  let place = jsonOf(app, 'place')
  const pending0 = jsonOf(app, 'pending')
  if (place && (place.base !== base || place.mark !== markOf(token))) place = null
  if (place && place.how === 'key' && lower(place.want) !== lower(s.user)) place = null

  const signOutNow = s.action === 'signOut'
  if (signOutNow && token) {
    stopPlaying(app, null, device, token)
    token = ''
    keep('signIn', '')
    place = null
    keep('place', null)
    keep('pending', null)
    keep('cache', null)
    frameos.remember('data', null)
  }

  // ------------------------------------------------ signing in
  if (!token) {
    const conn: Conn = { base, device, token: '', user: '' }
    const shown = signIn(app, model, conn, asks, now, fast, signOutNow || has('newCode') || has('retry'), W, H, pending0)
    if (shown.token) {
      token = shown.token
      place = shown.place
    } else return shown.el
  }

  const conn: Conn = { base, device, token, user: place?.userId || '', old: !!place?.old }

  // Whose token it is: once, and again when it changes.
  if (!place) {
    const who = jf.whoIs(conn, s.user)
    if ('refused' in who) return refused(app, model, base, W, H, pending0?.how || 'key')
    if ('problem' in who) {
      const pr = problemOf(who.problem, base)
      return done(<TroubleScreen model={model} problem={pr} W={W} H={H} />, MINUTE)
    }
    if (!who.id) {
      const pr: Problem = {
        title: 'Which user?',
        text: !who.others.length
          ? "This API key is the server's, and the server has no user to show."
          : s.user
            ? `There is no user called "${s.user}" on the server. Type one of these under User in this scene's settings: ${who.others.slice(0, 6).join(', ')}.`
            : `This API key is the server's, not a user's. Type the user to show under User in this scene's settings: ${who.others.slice(0, 6).join(', ')}.`,
        icon: 'person',
        short: 'Which user?',
      }
      return done(<TroubleScreen model={model} problem={pr} W={W} H={H} />, 10 * MINUTE)
    }
    const facts = jf.serverFacts(conn).facts
    place = { base, mark: markOf(token), userId: who.id, userName: who.name, name: facts?.name || hostOf(base), version: facts?.version || '', how: who.key ? 'key' : 'token', want: s.user, at: now }
    keep('place', place)
    conn.user = who.id
  }
  model.server = place.name || hostOf(base)
  model.user = place.userName || ''

  // ------------------------------------------------ what was read, and reading
  const data = dataOf(app, `${base}|${conn.user}`)
  let trouble: Reply | null = null
  let refusedNow = false
  let homeChanged = false
  const stale = (g: Got<any> | undefined, age: number) => !g || refresh || now - g.at >= age
  const failed = (r: Reply) => {
    if (r.status === 401) refusedNow = true
    else if (!trouble) trouble = r
  }

  const vh = videoHere(fast, frame.embedded === true)
  model.canPlay = vh.can
  model.noPlay = vh.can ? 'Plays on this frame without sound.' : vh.why

  const views = () => {
    if (stale(data.views, 6 * HOUR)) {
      const r = jf.libraries(conn)
      if (r.list) {
        data.views = { v: r.list, at: now }
        homeChanged = true
      } else failed(r.reply)
      if (conn.old) place.old = true
    }
    return data.views?.v || []
  }
  const playersEvery = (onRemote: boolean) => (!fast ? 4 * MINUTE : onRemote ? 10 * SECOND : 30 * SECOND)
  const players = (onRemote: boolean) => {
    if (stale(data.players, playersEvery(onRemote))) {
      const r = jf.players(conn, now)
      if (r.list) data.players = { v: r.list, at: now }
      else failed(r.reply)
    }
    return data.players?.v || []
  }
  const homeRows = (): Row[] => {
    const rows: Row[] = []
    const age = fast ? 15 * MINUTE : 30 * MINUTE
    if (stale(data.resume, age)) {
      const r = jf.resume(conn, ROW)
      if (r.list) {
        data.resume = { v: r.list, at: now }
        homeChanged = true
      } else failed(r.reply)
    }
    if (stale(data.nextup, age)) {
      const r = jf.nextUp(conn, ROW)
      if (r.list) {
        data.nextup = { v: r.list, at: now }
        homeChanged = true
      } else failed(r.reply)
    }
    if (data.resume?.v.length) rows.push({ key: 'resume', title: 'Continue watching', items: data.resume.v, wide: true, list: 'resume' })
    if (data.nextup?.v.length) rows.push({ key: 'nextup', title: 'Next up', items: data.nextup.v, wide: true, list: 'nextup' })
    const libs = views().filter((l) => l.kind === 'movies' || l.kind === 'tvshows' || l.kind === 'music' || l.kind === 'homevideos').slice(0, 4)
    data.latest = data.latest || {}
    for (const l of libs) {
      if (stale(data.latest[l.id], age)) {
        const r = jf.latest(conn, l.id, ROW)
        if (r.list) {
          data.latest[l.id] = { v: r.list, at: now }
          homeChanged = true
        } else failed(r.reply)
      }
      const got = data.latest[l.id]
      if (got?.v.length) rows.push({ key: `latest-${l.id}`, title: `Recently added in ${l.name}`, items: got.v, wide: false, square: l.kind === 'music', list: 'latest', lib: l.id })
    }
    return rows
  }
  const entryOf = (id: string): Entry | null => {
    data.items = data.items || {}
    const got = data.items[id]
    if (stale(got, 10 * MINUTE)) {
      const r = jf.details(conn, id)
      if (r.item) {
        const kids = jf.inside(conn, r.item)
        let next: Item | null = null
        if (r.item.type === 'Series') {
          const n = jf.nextUp(conn, 1, id)
          next = n.list?.[0] || null
        }
        if (kids && !kids.list) failed(kids.reply)
        data.items[id] = { v: { d: r.item, kids: kids ? kids.list || got?.v.kids || null : null, next }, at: now }
        trim(data.items, 6)
      } else failed(r.reply)
    }
    return data.items[id]?.v || null
  }
  const findId = (name: string): string => {
    data.found = data.found || {}
    if (data.found[lower(name)]) return data.found[lower(name)]
    const r = jf.search(conn, name)
    if (!r.list) {
      failed(r.reply)
      return ''
    }
    const exact = r.list.find((x) => lower(x.name) === lower(name)) || r.list[0]
    if (exact) data.found[lower(name)] = exact.id
    return exact?.id || ''
  }

  // ------------------------------------------------ where the frame is
  const wish = JSON.stringify([s.view, s.library, s.title])
  const start = baseOf(s)
  let nav: Nav = navOf(app) || { tab: start.tab, stack: [start.screen], rail: false, seen: wish, touched: 0 }
  if (nav.seen !== wish || reset) nav = { tab: start.tab, stack: [start.screen], rail: false, seen: wish, touched: 0 }
  const idle = now - (nav.touched || 0) >= LEFT_ALONE

  // ------------------------------------------------ do once: stop, play, the remote
  if (s.stop) {
    keep('stop', '')
    const p = playNow()
    if (p) {
      stopPlaying(app, conn, device, token)
      nav.stack = nav.stack.filter((x) => x.v !== 'play')
      if (!nav.stack.length) nav.stack = [start.screen]
      say(`Stopped ${p.item.name}`)
    } else say('Nothing was playing on the frame')
  }
  if (askOf('stop')) stopPlaying(app, conn, device, token)
  if (s.play) {
    keep('play', '')
    if (!vh.can) say(`Not played: ${vh.why}`)
    else {
      const found = playable(conn, s.play, failed)
      if (found) {
        stopPlaying(app, conn, device, token)
        nav.stack = nav.stack.filter((x) => x.v !== 'play')
        nav.stack.push({ v: 'play', id: found.id, from: found.played ? 0 : found.at || 0 })
        say(`Playing ${found.type === 'Episode' ? `${found.series} S${found.season} E${found.episode}` : found.name}`)
      } else if (!trouble && !refusedNow) say(`Found nothing called "${s.play}" to play`)
    }
  }
  const remoteAsk = askOf('remote')
  const playerAsk = askOf('player')
  if (playerAsk) frameos.remember('playerAt', playerAsk.n || 0)
  if (s.remote || remoteAsk) {
    if (s.remote) keep('remote', '')
    const list = players(true)
    const target = remoteAsk?.id ? list.find((p) => p.id === remoteAsk.id) : pickPlayer(list, s.player, true)
    const what = remoteAsk?.text || REMOTE[s.remote]?.[0] || ''
    if (!target) say(s.remote ? 'Nothing is playing to control' : '')
    else if (what) {
      const r = remoteDo(conn, target, what)
      if (r.status >= 200 && r.status < 300) {
        const word = Object.keys(REMOTE).find((k) => REMOTE[k][0] === what)
        say(`${word ? REMOTE[word][1] : what} on ${target.device}`)
        if (data.players) data.players.at = now - playersEvery(true) + 2 * SECOND
      } else if (r.status === 404) {
        say(`${target.device} is gone`)
        if (data.players) data.players.at = 0
      } else failed(r)
    }
  }
  const playOnAsk = askOf('playOn')
  if (playOnAsk?.id) {
    const list = players(false)
    const target = pickPlayer(list, s.player, false)
    if (!target) say('No player is ready: open a Jellyfin app on a TV or phone first')
    else {
      const r = jf.playOn(conn, target.id, playOnAsk.id, playOnAsk.n || 0)
      if (r.status >= 200 && r.status < 300) {
        say(`Playing on ${target.device}`)
        nav.tab = 'remote'
        nav.stack = [{ v: 'remote' }]
        nav.touched = now
        if (data.players) data.players.at = now - playersEvery(true) + 3 * SECOND
      } else failed(r)
    }
  }

  // "What is playing" when the view says so and nobody is at the frame.
  if (s.view === 'auto' && idle && nav.stack.length === 1) {
    const going = players(false).some((p) => p.item && !p.paused)
    if (going && nav.tab !== 'remote') nav = { ...nav, tab: 'remote', stack: [{ v: 'remote', auto: true }] }
    if (!going && nav.tab === 'remote' && nav.stack[0].auto) nav = { ...nav, tab: 'home', stack: [{ v: 'home' }] }
  }

  // ------------------------------------------------ the cycle
  if ((s.cycle > 0 && idle) || nextOne) {
    const root = nav.stack[0]
    const due = nextOne || !nav.walk || now - nav.walk.at >= s.cycle * MINUTE
    const onWalk = nav.stack.length === 1 || (nav.stack.length === 2 && nav.stack[1].walk)
    if (due && onWalk) {
      const pool = poolOf(root, data)
      if (pool.length) {
        const i = ((nav.walk?.i ?? -1) + 1) % pool.length
        nav.walk = { i, at: now, n: pool.length }
        nav.stack = [root, { v: 'item', id: pool[i], walk: true }]
      }
    }
  }

  let top = topOf(nav)
  model.tab = nav.tab
  model.rail = nav.rail && !m.round
  model.at = nav.rail ? '' : top.at || ''

  // ------------------------------------------------ a video on the frame
  if (top.v === 'play' && top.id) {
    keepNav(nav)
    const el = player(app, model, conn, device, token, top, data, vh, W, H, scale, now, has('again'))
    remember(model, nav, 1)
    setFull(app, true)
    frameos.remember('data', data)
    return el
  }
  if (playNow()) stopPlaying(app, conn, device, token)
  setFull(app, false)

  // ------------------------------------------------ the screen
  const content = (Wc: number, Hc: number): any => {
    const v = top.v
    if (v === 'home') {
      model.players = players(false)
      const rows = homeRows()
      return m.round ? <RoundHome model={model} rows={rows} W={Wc} H={Hc} /> : <HomeScreen model={model} rows={rows} W={Wc} H={Hc} />
    }
    if (v === 'remote') {
      model.players = players(true)
      const playing = model.players.filter((p) => p.item)
      const chosen = frameos.recall('playerAt')
      const named = s.player ? playing.findIndex((p) => lower(p.device) === lower(s.player) || lower(p.client) === lower(s.player)) : -1
      const at = chosen !== undefined && chosen !== null ? Number(chosen) : named >= 0 ? named : 0
      return <RemoteScreen model={model} at={at} W={Wc} H={Hc} />
    }
    if (v === 'libraries') return <LibrariesScreen model={model} libraries={views()} W={Wc} H={Hc} />
    if (v === 'library') {
      const libs = views()
      const lib = libs.find((l) => l.id === top.id) || libs.find((l) => lower(l.name) === lower(top.name || ''))
      if (!lib) {
        if (!libs.length) return null
        return <GridScreen model={model} title={top.name || 'Library'} page={{ items: [], total: 0, start: 0 }} W={Wc} H={Hc} square={false} chips={[]} />
      }
      top.id = lib.id
      const music = lib.kind === 'music'
      const fit = gridFit(model.m, Wc, Hc, music, true)
      const sort = top.sort || 'name'
      const at = Math.max(0, top.page || 0)
      const key = `${lib.id}|${sort}|${top.artists ? 'a' : ''}|${at * fit.size}|${fit.size}`
      data.pages = data.pages || {}
      if (stale(data.pages[key], 10 * MINUTE)) {
        const r = jf.browse(conn, lib, sort, at * fit.size, fit.size, !!top.artists)
        if (r.page) {
          data.pages[key] = { v: r.page, at: now }
          trim(data.pages, 4)
        } else failed(r.reply)
      }
      const page = data.pages[key]?.v || null
      if (page) top.from = page.total
      const chips = [
        { label: 'A to Z', on: sort === 'name', go: { a: 'sort' as const, sort: 'name' } },
        { label: 'Newest', on: sort === 'new', go: { a: 'sort' as const, sort: 'new' } },
      ]
      if (music) chips.push({ label: top.artists ? 'Albums' : 'Artists', on: false, go: { a: 'artists', on: !top.artists } as any })
      shownGrid = { page: at, pages: page ? Math.max(1, Math.ceil(page.total / fit.size)) : 1 }
      return <GridScreen model={model} title={lib.name} page={page} W={Wc} H={Hc} square={music} chips={chips} />
    }
    if (v === 'list') {
      const name = top.list || 'resume'
      const key = `${name}|${top.id || ''}`
      data.lists = data.lists || {}
      if (stale(data.lists[key], 10 * MINUTE)) {
        const r = name === 'nextup' ? jf.nextUp(conn, 36) : name === 'latest' ? jf.latest(conn, top.id || '', 36) : jf.resume(conn, 36)
        if (r.list) {
          data.lists[key] = { v: r.list, at: now }
          trim(data.lists, 3)
        } else failed(r.reply)
      }
      const all = data.lists[key]?.v || null
      const lib = top.id ? views().find((l) => l.id === top.id) : null
      const square = lib?.kind === 'music'
      const fit = gridFit(model.m, Wc, Hc, square, false)
      const at = Math.max(0, Math.min(top.page || 0, all ? Math.max(0, Math.ceil(all.length / fit.size) - 1) : 0))
      const page: Page | null = all ? { items: all.slice(at * fit.size, at * fit.size + fit.size), total: all.length, start: at * fit.size } : null
      const title = name === 'nextup' ? 'Next up' : name === 'latest' ? (lib ? `Recently added in ${lib.name}` : 'Recently added') : 'Continue watching'
      shownGrid = { page: at, pages: all ? Math.max(1, Math.ceil(all.length / fit.size)) : 1 }
      return <GridScreen model={model} title={title} page={page} W={Wc} H={Hc} square={square} chips={[]} />
    }
    if (v === 'item') {
      if (!top.id && top.name) top.id = findId(top.name)
      if (!top.id) {
        if (!trouble && !refusedNow && top.name) model.banner = `Nothing called "${top.name}" on ${model.server}`
        return <ItemScreen model={model} item={null} children={null} actions={[]} W={Wc} H={Hc} />
      }
      const entry = entryOf(top.id)
      const actions = entry ? actionsOf(entry, model, players(false), s.player) : []
      return <ItemScreen model={model} item={entry?.d || null} children={entry?.kids || null} actions={actions} W={Wc} H={Hc} />
    }
    return null
  }

  let shownGrid = { page: 0, pages: 1 }
  const full = top.v === 'item'
  const side = !full && !m.round && m.wide
  const size = tabSize(m)
  const Wc = full || m.round || !side ? W : W - size
  const Hc = full || m.round || side ? H : H - size
  // A round panel: home has its own; the rest in the square inside the circle.
  const inner = m.round && top.v !== 'home' ? insideCircle(W, H) : 0
  if (inner) model.m = sizeOf(inner, inner, false)
  const draw = () => {
    if (nav.rail && m.round) return <RoundTabs model={model} W={W} H={H} />
    if (!inner) return content(Wc, Hc)
    return (
      <div className={`flex items-center justify-center w-[${W}px] h-[${H}px] bg-[${look.page}]`}>
        {content(inner, inner)}
      </div>
    )
  }
  let el = draw()

  if (refusedNow) return refused(app, model, base, W, H, place.how)
  // Nothing to show and the server would not say: the trouble, whole.
  if (trouble) {
    const pr = problemOf(trouble as Reply, base)
    const v = top.v
    const empty =
      !el ||
      (v === 'item' && !data.items?.[top.id || '']) ||
      ((v === 'home' || v === 'libraries' || v === 'library' || v === 'list') && !data.views && !data.resume && !data.nextup) ||
      (v === 'remote' && !data.players)
    if (empty) {
      model.stops = []
      model.main = -1
      el = <TroubleScreen model={model} problem={pr} W={W} H={H} />
      remember(model, nav, 1)
      keepNav(nav)
      frameos.remember('data', data)
      frameos.setNextSleep(pr.title.indexOf('starting') >= 0 ? 60 : fast ? 60 : 300)
      return el
    }
    const at = data.resume?.at || data.views?.at || data.players?.at || 0
    model.banner = `${pr.short}. ${at ? `Showing what it said at ${clock(at)}.` : ''}`
    model.note = ''
    // Drawn again with the trouble on it, from what was read: no new reads.
    model.stops = []
    model.main = -1
    refresh = false
    el = draw()
  }

  // Keep what was read: in memory, and the home screen's rows on disk.
  frameos.remember('data', data)
  if (homeChanged) keep('cache', { for: data.for, views: data.views, resume: data.resume, nextup: data.nextup, latest: data.latest })
  if (conn.old && !place.old) keep('place', { ...place, old: true })
  keepNav(nav)
  remember(model, nav, shownGrid.pages, shownGrid.page)

  // When to look again.
  let wake = 0
  const watching = model.players.some((p) => p.item && !p.paused)
  if (fast && top.v === 'remote' && watching) wake = 5 * SECOND
  else if (fast && (top.v === 'home' || top.v === 'remote')) wake = 30 * SECOND
  if (note && kept && fast) wake = Math.min(wake || Infinity, Math.max(2 * SECOND, kept.until - now + 500))
  if (s.cycle > 0) {
    const next = nav.walk ? nav.walk.at + s.cycle * MINUTE - now : s.cycle * MINUTE
    const left = idle ? next : nav.touched + LEFT_ALONE - now
    wake = Math.min(wake || Infinity, Math.max(5 * SECOND, left + 500))
  }
  if (s.view === 'auto' && fast) wake = Math.min(wake || Infinity, 30 * SECOND)
  if (wake && wake !== Infinity) frameos.setNextSleep(wake / 1000)

  if (full || m.round) return el
  const playing = model.players.some((p) => !!p.item)
  return (
    <div className={`flex ${side ? 'flex-row' : 'flex-col'} w-[${W}px] h-[${H}px] bg-[${look.page}]`}>
      {side ? <Tabs model={model} playing={playing} /> : null}
      {el}
      {side ? null : <Tabs model={model} playing={playing} />}
    </div>
  )
}

// What the keys walk, for the next key.
function remember(model: Model, nav: Nav | null, pages: number, page = 0) {
  const shown: Shown = {
    v: nav ? topOf(nav).v : '',
    depth: nav ? nav.stack.length : 0,
    ids: model.stops.map((x) => x.id),
    gos: model.stops.map((x) => x.go),
    rows: model.stops.map((x) => x.row),
    cols: 1,
    page,
    pages,
    tabs: model.tabs,
    main: model.main,
  }
  frameos.remember('shown', shown)
}

function setFull(app: any, on: boolean) {
  if (yes(field(app, 'fullScreen')) !== on) keep('fullScreen', on)
}

// The titles the cycle walks through: what the first screen lists.
function poolOf(root: Screen, data: Data): string[] {
  let items: Item[] = []
  if (root.v === 'home') {
    items = [...(data.resume?.v || []), ...(data.nextup?.v || [])]
    for (const k of Object.keys(data.latest || {})) items = items.concat(data.latest![k].v)
  } else if (root.v === 'list') items = data.lists?.[`${root.list}|${root.id || ''}`]?.v || []
  else if (root.v === 'library' && data.pages) {
    const key = Object.keys(data.pages).find((k) => k.indexOf(`${root.id}|`) === 0)
    items = key ? data.pages[key].v.items : []
  }
  const seen: Record<string, boolean> = {}
  return items.filter((x) => (seen[x.id] ? false : (seen[x.id] = true))).map((x) => x.id)
}

// The player the remote and "Play on" are for: the one named in the settings,
// else one playing, else the first that takes commands.
function pickPlayer(list: Player[], name: string, playing: boolean): Player | null {
  const able = list.filter((p) => p.control)
  const want = lower(name)
  const named = want ? able.find((p) => lower(p.device) === want || lower(p.client) === want) : null
  if (named) return named
  const at = Number(frameos.recall('playerAt') || 0)
  const going = able.filter((p) => p.item)
  if (going.length) return going[Math.min(at, going.length - 1)]
  return playing ? null : able[0] || null
}

function remoteDo(conn: Conn, p: Player, what: string): Reply {
  if (what === 'back30' || what === 'ahead30') return jf.command(conn, p.id, 'Seek', Math.max(0, p.pos + (what === 'back30' ? -30 : 30)))
  if (what === 'VolumeUp' || what === 'VolumeDown' || what === 'ToggleMute') return jf.general(conn, p.id, what)
  const r = jf.command(conn, p.id, what)
  if (r.status < 300) {
    if (what === 'PlayPause') p.paused = !p.paused
    if (what === 'Pause') p.paused = true
    if (what === 'Unpause') p.paused = false
    if (what === 'Stop') p.item = null
  }
  return r
}

// A title to play from the "Play" field: a movie or an episode by its name,
// or "next episode of" a show, or a show's next episode by the show's name.
function playable(conn: Conn, text: string, failed: (r: Reply) => void): Item | null {
  const next = /^next episode of\s+(.+)$/i.exec(text.trim())
  const name = next ? next[1] : text
  const r = jf.search(conn, name.trim())
  if (!r.list) {
    failed(r.reply)
    return null
  }
  const want = lower(name)
  const pick = (types: string[]) => r.list!.find((x) => types.indexOf(x.type) >= 0 && lower(x.name) === want) || r.list!.find((x) => types.indexOf(x.type) >= 0)
  const show = pick(['Series'])
  if (next || (show && lower(show.name) === want)) {
    if (!show) return null
    const n = jf.nextUp(conn, 1, show.id)
    if (n.list?.[0]) return n.list[0]
    const first = jf.inside(conn, show)
    const season = first?.list?.[0]
    if (!season) return null
    const eps = jf.inside(conn, season)
    return eps?.list?.[0] || null
  }
  return pick(['Movie', 'Episode', 'Video', 'MusicVideo']) || null
}

// The buttons on a title's page.
function actionsOf(entry: Entry, model: Model, list: Player[], name: string): Action[] {
  const d = entry.d
  const out: Action[] = []
  const video = d.type === 'Movie' || d.type === 'Episode' || d.type === 'Video' || d.type === 'MusicVideo'
  const target = pickPlayer(list, name, false)
  const ep = d.type === 'Series' ? entry.next : null
  if (model.canPlay && video) {
    if (d.at && d.at > 30 && !d.played) {
      out.push({ id: 'a:resume', icon: 'play', label: `Resume from ${hms(d.at)}`, go: { a: 'play', id: d.id, from: d.at }, strong: true })
      out.push({ id: 'a:start', icon: 'refresh', label: 'Start over', go: { a: 'play', id: d.id, from: 0 } })
    } else out.push({ id: 'a:play', icon: 'play', label: 'Play', go: { a: 'play', id: d.id, from: 0 }, strong: true })
  }
  if (model.canPlay && ep) out.push({ id: 'a:next', icon: 'play', label: `Play S${ep.season ?? '?'} E${ep.episode ?? '?'}`, go: { a: 'play', id: ep.id, from: ep.at || 0 }, strong: true })
  const sendable = video || d.type === 'MusicAlbum' || d.type === 'Audio' || (ep && d.type === 'Series')
  if (target && sendable) {
    const id = ep ? ep.id : d.id
    const from = ep ? ep.at || 0 : d.played ? 0 : d.at || 0
    out.push({ id: 'a:on', icon: 'cast', label: model.m.small ? target.device : `Play on ${target.device}`, go: { a: 'ask', ask: { do: 'playOn', id, n: from } } })
  }
  return model.look.slow ? out.slice(0, 2) : out
}

// ---------------------------------------------------------------- signing in

function signIn(app: any, model: Model, conn: Conn, asks: any[], now: number, fast: boolean, fresh: boolean, W: number, H: number, kept: any): { el?: any; token?: string; place?: any } {
  const has = (d: string) => asks.some((a: any) => a.do === d)
  const every = fast ? 5 * SECOND : 10 * SECOND
  let p = kept && kept.base === conn.base ? { ...kept } : null
  if (p?.name) model.server = p.name
  const show = (el: any, sleep: number) => {
    remember(model, null, 1)
    setFull(app, false)
    frameos.setNextSleep(sleep / 1000)
    return { el }
  }
  const trouble = (r: Reply) => show(<TroubleScreen model={model} problem={problemOf(r, conn.base)} W={W} H={H} />, MINUTE)

  // A password typed on the frame: only the token it gets is kept.
  if (has('password')) frameos.remember('password', true)
  if (has('code')) frameos.remember('password', null)
  if (frameos.recall('password')) {
    if (has('signInWithPassword')) {
      const name = String(frameos.recall('pwName') || '')
      const word = String(frameos.recall('pwWord') || '')
      frameos.remember('pwWord', '')
      const got = jf.withPassword(conn, name, word)
      if (got.account) {
        frameos.remember('password', null)
        return finished(conn, got.account, 'password', p?.name)
      }
      model.banner = got.reply.status === 401 ? 'That user name and password did not work' : problemOf(got.reply, conn.base).short
    }
    {
      return show(
        <PasswordScreen
          model={model}
          W={W}
          H={H}
          name={String(frameos.recall('pwName') || '')}
          word={String(frameos.recall('pwWord') || '')}
          onName={(v: string) => frameos.remember('pwName', v)}
          onWord={(v: string) => frameos.remember('pwWord', v)}
        />,
        10 * MINUTE
      )
    }
  }

  if (!p || (fresh && (p.ended || p.off || !p.code))) {
    const facts = jf.serverFacts(conn)
    if (!facts.facts) return facts.reply.status === 200 ? trouble({ status: 404, data: null, error: '' }) : trouble(facts.reply)
    const name = facts.facts.name
    const on = jf.quickConnectOn(conn)
    if (on === false) p = { base: conn.base, name, off: true, at: now }
    else {
      const got = jf.startCode(conn, now)
      if (got.code) p = { base: conn.base, name, secret: got.code.secret, code: got.code.code, until: got.code.until, at: now }
      else if (got.reply.status === 401) p = { base: conn.base, name, off: true, at: now }
      else return trouble(got.reply)
    }
    keep('pending', p)
  }
  model.server = p.name || model.server

  if (p.code && !p.ended) {
    if (now >= p.until) p.ended = 'expired'
    else if (now - (p.at || 0) >= every - 500) {
      const c = jf.checkCode(conn, p.secret)
      p.at = now
      if (c.state === 'yes') {
        const done = jf.finishCode(conn, p.secret)
        if (done.account) return finished(conn, done.account, 'qc', p.name)
        model.banner = problemOf(done.reply, conn.base).short
      } else if (c.state === 'gone') p.ended = 'expired'
      else if (c.state === 'trouble') model.banner = problemOf(c.reply, conn.base).short
    }
    keep('pending', p)
  }
  const minutes = p.until ? Math.max(1, Math.ceil((p.until - now) / MINUTE)) : 0
  const waiting = p.code && !p.ended
  const el = <SignInScreen model={model} W={W} H={H} code={p.code || ''} ended={p.ended || ''} off={!!p.off} touch={fast} minutes={minutes} />
  return show(el, waiting ? Math.min(every, p.until - now + 500) : 6 * HOUR)
}

function finished(conn: Conn, a: jf.Account, how: string, name?: string) {
  const place = { base: conn.base, mark: markOf(a.token), userId: a.userId, userName: a.userName, name: name || hostOf(conn.base), version: '', how, want: '', at: Date.now() }
  keep('signIn', a.token)
  keep('place', place)
  keep('pending', null)
  frameos.remember('note', { t: `Signed in as ${a.userName}`, until: Date.now() + MINUTE })
  return { token: a.token, place }
}

// The server would not take the token. One the frame got by signing in is
// let go, and a new code shows; one pasted into the settings stays, and the
// frame says so.
function refused(app: any, model: Model, base: string, W: number, H: number, how: string) {
  stopPlaying(app, null, '', '')
  frameos.remember('data', null)
  model.stops = []
  model.main = -1
  if (how === 'qc' || how === 'password') {
    keep('signIn', '')
    keep('place', null)
    keep('cache', null)
    const pending = { base, name: model.server, ended: 'signedOut', at: Date.now() }
    keep('pending', pending)
    const el = <SignInScreen model={model} W={W} H={H} code="" ended="signedOut" off={false} touch={false} minutes={0} />
    remember(model, null, 1)
    setFull(app, false)
    return el
  }
  const pr: Problem = {
    title: 'The access token was refused',
    text: `${hostOf(base)} did not take the access token or API key in this scene's settings. Check it there, or empty it to sign in with a code.`,
    icon: 'key',
    short: 'The access token was refused',
  }
  const el = <TroubleScreen model={model} problem={pr} W={W} H={H} />
  remember(model, null, 1)
  setFull(app, false)
  return el
}

// ---------------------------------------------------------------- playing on the frame

function stopPlaying(app: any, conn: Conn | null, device: string, token: string) {
  const p = playNow()
  if (!p) return
  const id = Number(frameos.recall('videoId') || 0)
  if (id && typeof (frameos as any).releaseVideo === 'function') frameos.releaseVideo({ id } as any)
  if (conn && p.started && !p.ended) {
    const r = report(p, p.pos)
    if (r) jf.reportStopped(conn, r)
  }
  keepPlay(null)
  frameos.remember('videoId', 0)
}

// The words for a stream the server would not make, or the frame not play.
function whyNot(r: Reply, base: string): string {
  if (r.status === 401) return 'The server did not take the sign-in.'
  if (r.status === 403 || /NotAllowed/i.test(r.error)) return 'This user may not play media from here. An administrator can allow it under Dashboard, Users, Media playback.'
  if (/NoCompatibleStream/i.test(r.error)) return 'The server could not make a stream this frame plays.'
  if (/RateLimitExceeded/i.test(r.error)) return 'The server is busy with other streams. Try again in a while.'
  return problemOf(r, base).text
}

function player(app: any, model: Model, conn: Conn, device: string, token: string, top: Screen, data: Data, vh: { can: boolean; why: string }, W: number, H: number, scale: number, now: number, again: boolean) {
  let p = playNow()
  const want = top.id as string
  if (!p || p.id !== want || again) {
    if (p) stopPlaying(app, conn, device, token)
    const from = Math.max(0, top.from || 0)
    const entry = data.items?.[want]?.v
    let item: Item | null = entry ? entry.d : null
    if (!item) {
      const r = jf.details(conn, want)
      item = r.item
    }
    p = { id: want, item: item || { id: want, type: 'Movie', name: 'This title' }, stream: null, src: '', start: from, paused: false, pos: from, told: 0, started: false, controls: now + CONTROLS_FOR, aim: 0, aimAt: 0, error: '', ended: false, after: null, afterRead: false }
    if (!vh.can) p.error = vh.why
    else {
      const got = jf.stream(conn, want, jf.videoBox(W * scale, H * scale), from)
      if (got.stream) {
        p.stream = got.stream
        p.src = got.stream.url
        p.start = got.stream.direct ? 0 : from
      } else p.error = whyNot(got.reply, conn.base)
    }
    keepPlay(p)
  }
  const play = p
  // A seek the knob gathered: a file jumps there; a transcode is stopped and
  // the server asked for one that starts there.
  let jump = -1
  if (play.aimAt && now - play.aimAt >= GATHER && play.stream) {
    if (play.stream.direct) jump = play.aim
    else {
      jf.stopEncoding(conn, play.stream)
      const got = jf.stream(conn, play.id, jf.videoBox(W * scale, H * scale), play.aim)
      if (got.stream) {
        play.stream = got.stream
        play.src = got.stream.url
        play.start = got.stream.direct ? 0 : play.aim
        if (got.stream.direct) jump = play.aim
      } else play.error = whyNot(got.reply, conn.base)
    }
    play.pos = play.aim
    play.aimAt = 0
    play.told = 0
  }
  const video =
    play.stream && !play.error && !play.ended
      ? frameos.video(VIDEO_KEY, { src: play.src, paused: play.paused, start: play.stream.direct ? Math.max(0, top.from || 0) : 0, fit: 'contain', headers: { Authorization: jf.authHeader(device, token) } })
      : null
  if (video) {
    if (!video.id) {
      // No video here at all (an ESP32, a preview), or a Pi that would not
      // open this address (its network rules).
      const why = String(video.error || '')
      if (!why || /raspberry pi/i.test(why)) {
        frameos.remember('videoHere', { can: false, why: 'Playing needs a Raspberry Pi frame with a screen.' })
        play.error = 'Playing needs a Raspberry Pi frame with a screen.'
      } else play.error = jf.lanOff(why) ? `${why}. Turn on Local network access for this frame in FrameOS Cloud.` : `The frame could not open the stream: ${why}`
    } else {
      frameos.remember('videoId', video.id)
      if (jump >= 0) frameos.seekVideo(video, jump)
      if (video.state === 'error') play.error = String(video.error || 'The stream stopped.')
      else if (video.state !== 'loading' && jump < 0) play.pos = positionOf(play, video)
    }
  }
  // Tell the server where the frame is, every ten seconds or so.
  const live = video && video.id && (video.state === 'playing' || video.state === 'paused')
  const r = report(play, play.pos)
  if (live && r) {
    if (!play.started) {
      jf.reportStart(conn, r)
      play.started = true
      play.told = now
    } else if (now - play.told >= TELL_EVERY) {
      jf.reportProgress(conn, r)
      play.told = now
    }
  }
  if (video && video.id && video.state === 'ended' && !play.ended) {
    play.ended = true
    const run = play.item.run || play.pos
    if (r && play.started) jf.reportStopped(conn, { ...r, position: Math.max(play.pos, run * DONE_AT) >= run * DONE_AT ? run : play.pos })
    frameos.releaseVideo(video)
    frameos.remember('videoId', 0)
  }
  if (play.ended && !play.afterRead) {
    play.afterRead = true
    play.after = play.item.type === 'Episode' ? jf.episodeAfter(conn, play.item) : null
    // What the home screen says has moved on.
    if (data.resume) data.resume.at = 0
    if (data.nextup) data.nextup.at = 0
    if (data.items) delete data.items[play.id]
  }
  keepPlay(play)

  model.stops = []
  model.main = -1
  const onBack = () => back(app)
  const onPause = () => videoKeys(play, 'pause')
  const onTap = () => videoKeys(play, 'show')
  const onBy = (sec: number) => {
    aimBy(play, sec, Date.now())
    if (play.stream?.direct) play.aimAt = Date.now() - GATHER
    keepPlay(play)
  }
  const onBar = (frac: number) => {
    const run = play.item.run || 0
    if (!run) return
    aimAt(play, Math.max(0, Math.min(run - 5, frac * run)), Date.now())
    keepPlay(play)
  }
  const onNext = () => {
    if (play.after) go(app, { a: 'play', id: play.after.id, from: 0 })
  }
  const onAgain = () => go(app, { a: 'ask', ask: { do: 'again' } })
  // Keys: one thing at a time on a screen with nothing to walk.
  if (play.ended && play.after) {
    model.stops.push({ id: 'p:next', go: { a: 'play', id: play.after.id, from: 0 }, row: 0 })
    model.main = 0
  }
  // Sleep: the video asks for its own frames; a seek waits a moment.
  if (play.aimAt) frameos.setNextSleep(Math.max(0.2, (GATHER - (now - play.aimAt)) / 1000 + 0.05))
  else if (!video || !video.id || play.paused || play.ended) frameos.setNextSleep(play.controls > now ? (play.controls - now) / 1000 + 0.1 : 60)
  return <PlayerScreen look={model.look} m={model.m} W={W} H={H} p={play} video={video} now={now} onTap={onTap} onBack={onBack} onPause={onPause} onBy={onBy} onBar={onBar} onNext={onNext} onAgain={onAgain} />
}
