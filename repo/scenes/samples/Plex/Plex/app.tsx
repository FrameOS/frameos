// @name Plex
// @background #111318
// @refresh 300
// A Plex Media Server's library to browse on the frame, the way a living
// room app does: what is playing now, continue watching and recently added
// as shelves of posters, every library as a grid a page at a time, and a
// title's own page (its backdrop, poster, year, rating, length, genres,
// summary, cast, and a show's seasons and episodes with what was watched).
//
// Tap a poster to open it; turn a rotary knob or press the frame's next and
// previous keys to walk the titles, press the knob (the Action key) to open
// one, and Back goes up a level. A frame with no input is run from the
// scene's settings: what to show, a library or a title by name, a cycle
// through the titles, and "Do once" commands.
//
// The frame signs in to Plex itself: it shows a four letter code (and a QR
// code) to enter at plex.tv/link, and keeps the sign-in in the scene's
// settings like a password. Everything else it asks the server itself;
// posters come from the server's own image transcoder at the size drawn.
//
// On a Raspberry Pi with a screen a movie or an episode also plays on the
// frame, without sound, in a stream the server makes for the panel's size
// (watch.ts, player.tsx); the server hears where it is, so Continue watching
// and what was watched follow on every other device.
import { connect, findServer, lanBlocked, newClientId, pictureUrl, readContinue, readDetails, readLibraries, readLibrary, readPlaying, readRecent, search, checkPin, startPin } from './plex'
import type { Details, Item, Library, Page, Pin, Playing, Reply, Server } from './plex'
import { clockOf, lookOf, measures } from './ui'
import { act, askFor, back, focusTo, keepNav, navNow, topOf, turnPage } from './nav'
import type { Nav, Screen, Target } from './nav'
import { DetailsView, GridView, HomeView, LibrariesView, PlayingView, SignInView, TroubleView, gridOf } from './views'
import type { Model, Problem } from './views'
import { WATCHED_AT, endStream, episodesOf, following, markWatched, newSession, onHomeNetwork, refusal, streamOf, tell, upNext } from './watch'
import { CONTROLS_MS, GATHER_MS, PlayerView, TELL_MS, keepWatch, leave, playNext, playPause, seekBy, showControls, tryAgain, watchNow, watching, whyNoPlay } from './player'
import type { Watch } from './player'

const MINUTE = 60000
const HOUR = 60 * MINUTE
// How often each thing is read again. Plex sets no limit of its own on a
// server; these keep a frame that sleeps between pictures quick, and the
// server's log quiet.
const SHELVES_EVERY = 15 * MINUTE
const LIBRARIES_EVERY = 6 * HOUR
const SERVERS_EVERY = 24 * HOUR
const PAGES_EVERY = 15 * MINUTE
// An address that did not answer is tried again after this long.
const PROBE_EVERY = 5 * MINUTE
// After a press or a tap the frame is left where it was put this long,
// before Now playing or the cycle takes over again.
const LEFT_ALONE = 10 * MINUTE

type Settings = {
  view: string
  library: string
  title: string
  server: string
  showPlaying: boolean
  cycle: number
  interval: number
  play: string
  stop: boolean
}
function settingsOf(app): Settings {
  return {
    view: String(app.state.view || 'home'),
    library: String(app.state.library ?? '').trim(),
    title: String(app.state.title ?? '').trim(),
    server: String(app.state.server ?? '').trim(),
    showPlaying: app.state.showPlaying !== false && app.state.showPlaying !== 'false',
    cycle: Math.max(0, Number(app.state.cycle) || 0),
    interval: Math.max(30, Number(app.state.readEvery) || 300),
    play: String(app.state.play ?? '').trim(),
    stop: String(app.state.stop ?? '') === 'stop',
  }
}

// ---------------------------------------------------------------- kept values

// What this render wrote: frameos.setState shows in app.state from the next
// render on, and a render reads back what it wrote.
let written: Record<string, any> = {}
function kept<T>(app, key: string): T {
  let value = key in written ? written[key] : app.state[key]
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (e) {
      value = null
    }
  }
  return (value && typeof value === 'object' ? value : {}) as T
}
function keptText(app, key: string): string {
  const value = key in written ? written[key] : app.state[key]
  return typeof value === 'string' ? value.trim() : ''
}
function keep(key: string, value: any) {
  written[key] = value
  frameos.setState(key, value)
}

// Which sign-in something was read with, without keeping the token twice.
function tagOf(token: string) {
  let h = 2166136261
  for (let i = 0; i < token.length; i++) h = Math.imul(h ^ token.charCodeAt(i), 16777619) >>> 0
  return token ? h.toString(16) : ''
}

type Auth = { pin?: Pin; ended?: string }
type Shelf = { items: Item[]; at: number; total?: number }
type Cache = {
  of?: string
  playing?: { list: (Playing & { at: number })[]; at: number }
  cont?: Shelf
  recent?: Shelf
  libs?: { list: Library[]; at: number }
  // The newest few titles of each library, for its tile.
  peeks?: { of: Record<string, { items: Item[]; total: number }>; at: number }
}
// What the last render showed, for onEvent: how many things the keys walk,
// which one they are on, whether they wrap round, and a grid's pages.
type Shown = { v: string; depth: number; n: number; cur: number; wrap: boolean; cols: number; page: number; pages: number; rows: number[]; targets: Target[]; single: boolean }

// ---------------------------------------------------------------- the knob and the keys

// What the keys act on: the last render's screen, with where the keys are
// now: presses that came before the next render already moved them.
function walking() {
  const shown = frameos.recall('shown') as Shown | null
  const nav = navNow()
  if (!shown) return null
  if (!nav) return { shown, fresh: true, cur: -1, page: 0 }
  const top = topOf(nav)
  // A screen opened since the last render: its things are not known yet.
  const fresh = shown.depth === nav.stack.length && shown.v === top.v
  const cur = top.focus !== undefined ? top.focus : shown.wrap ? 0 : -1
  return { shown, fresh, cur, page: top.page || 0 }
}
function move(by: number) {
  const now = walking()
  if (!now || now.shown.single) return false
  const { shown, cur } = now
  if (!now.fresh) return focusTo(Math.max(0, cur + by))
  if (!shown.n) return false
  let next = cur < 0 ? (by > 0 ? 0 : shown.n - 1) : cur + by
  if (next >= shown.n) {
    if (now.page + 1 < shown.pages) return turnPage(1)
    next = shown.wrap ? 0 : shown.n - 1
  }
  if (next < 0) {
    if (now.page > 0) return turnPage(-1, true)
    next = shown.wrap ? shown.n - 1 : 0
  }
  return focusTo(next)
}
// Up and down: a row of the home screen, a row of a grid.
function moveRow(by: number) {
  const now = walking()
  if (!now || now.shown.single) return false
  const { shown, cur } = now
  if (!now.fresh || !shown.n) return move(by)
  if (shown.cols > 1) return move(by * shown.cols)
  if (!shown.rows.length) return move(by)
  const row = cur < 0 ? -1 : shown.rows[Math.min(cur, shown.rows.length - 1)]
  const first = shown.rows.indexOf(row + by)
  if (first < 0) return cur < 0 ? focusTo(by > 0 ? 0 : shown.n - 1) : true
  return focusTo(first)
}
function press() {
  const now = walking()
  if (!now) return false
  const { shown, cur } = now
  if (shown.single) return act(shown.targets[0], true)
  // A screen not drawn yet, or nothing on it: read again.
  if (!now.fresh || !shown.n) return now.fresh ? askFor('refresh') : true
  // The first press shows where the keys are; the next one opens.
  if (cur < 0) return focusTo(0)
  return act(shown.targets[Math.min(cur, shown.n - 1)], true)
}

// The player's keys: the knob or next and previous seek, a press pauses (or
// answers what the screen asks once a video ended or failed), Back stops.
function playerKey(w: Watch, what: string) {
  if (what === 'ahead') return seekBy(30)
  if (what === 'behind') return seekBy(-10)
  if (what === 'back') return leave()
  if (what === 'press') {
    if (w.ended) return w.next ? playNext() : leave()
    if (w.error) return w.retry ? tryAgain() : leave()
    return playPause()
  }
  return showControls()
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const w = watching()
  if (w) {
    if (context.event === 'button') {
      if (p.action && p.action !== 'press') return false
      const role = String(p.role || '')
      return playerKey(w, role === 'next' ? 'ahead' : role === 'prev' ? 'behind' : role === 'primary' ? 'press' : role === 'back' ? 'back' : 'show')
    }
    if (context.event === 'back') return leave()
    if (context.event === 'keyDown') {
      if (p.ctrl || p.alt || p.meta) return false
      const key = String(p.key || '')
      if (key === 'ArrowRight') return playerKey(w, 'ahead')
      if (key === 'ArrowLeft') return playerKey(w, 'behind')
      if (key === 'Enter' || key === ' ' || key === 'k') return playerKey(w, 'press')
      if (key === 'Escape' || key === 'Backspace') return leave()
      return playerKey(w, 'show')
    }
    if (context.event === 'wheel') {
      const delta = Number(p.deltaY) || 0
      return delta ? playerKey(w, delta > 0 ? 'ahead' : 'behind') : false
    }
    return false
  }
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (role === 'next') return move(1)
    if (role === 'prev') return move(-1)
    if (role === 'primary') return press()
    if (role === 'back') return back()
    return false
  }
  if (context.event === 'back') return back()
  if (context.event === 'keyDown') {
    if (p.ctrl || p.alt || p.meta) return false
    const key = String(p.key || '')
    if (key === 'ArrowRight') return move(1)
    if (key === 'ArrowLeft') return move(-1)
    if (key === 'ArrowDown') return moveRow(1)
    if (key === 'ArrowUp') return moveRow(-1)
    if (key === 'Enter' || key === ' ') return press()
    if (key === 'Escape' || key === 'Backspace') return back()
    if (key === 'PageDown') return turnPage(1)
    if (key === 'PageUp') return turnPage(-1)
    return false
  }
  if (context.event === 'wheel') {
    const delta = Number(p.deltaY) || 0
    return delta ? move(delta > 0 ? 1 : -1) : false
  }
  return false
}

// ---------------------------------------------------------------- what the settings ask for

// The first screen, as the settings say.
function baseOf(s: Settings): Screen {
  if (s.view === 'playing') return { v: 'playing' }
  if (s.view === 'continue') return { v: 'list', src: 'continue' }
  if (s.view === 'recent') return { v: 'list', src: 'recent' }
  if (s.view === 'libraries') return { v: 'libraries' }
  if (s.view === 'library' && s.library) return { v: 'list', src: 'library', name: s.library }
  if (s.view === 'title' && s.title) return { v: 'item', find: s.title }
  return { v: 'home' }
}

const DONE: Record<string, string> = {
  refresh: 'Read everything again',
  signIn: 'Signed out: enter the new code',
  findServer: 'Looked for the server again',
  reset: 'Back to what the settings say',
  next: 'The next title',
}

const lower = (text: string) => text.trim().toLowerCase()

// ---------------------------------------------------------------- the render

export function get(app, context) {
  written = {}
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const now = Date.now()
  const look = lookOf(app)
  const scale = Number(app.frame.scale) || 1
  const m = measures(W, H, scale)
  const fast = app.frame.fast !== false
  const s = settingsOf(app)
  let asked = String(frameos.recall('ask') || '')
  if (asked) frameos.remember('ask', null)

  // The frame's own name for itself at Plex, made once.
  let client = keptText(app, 'client')
  if (!client) {
    client = newClientId()
    keep('client', client)
  }

  // "Do once": done at this render, said, and the field emptied.
  const action = String(app.state.action || '')
  let note = ''
  if (action) {
    keep('action', '')
    if (DONE[action]) {
      asked = action
      note = DONE[action]
      frameos.remember('note', { text: note, until: now + 2 * MINUTE })
    }
  } else {
    const before = frameos.recall('note') as any
    if (before && before.until > now) note = before.text
  }

  const model: Model = {
    look, m, W, H, round, fast, scale, now,
    server: null, screen: { v: 'home' }, depth: 1, focus: undefined, targets: [], problem: null, note,
    play: { why: '', next: null },
  }
  const show = (ui: any, shown: Partial<Shown> & { v: string }) => {
    frameos.remember('shown', {
      depth: model.depth,
      n: model.targets.length, cur: model.focus === undefined ? -1 : model.focus, wrap: false, cols: 0, page: 0, pages: 1,
      rows: [], targets: model.targets, single: false, ...shown,
    })
    return ui
  }

  // ------------------------------------------------ the sign-in
  // The account's token is the secret field `signIn`. Emptied, the frame
  // asks for a new code; a token pasted in is used as it is.
  let token = keptText(app, 'signIn')
  let auth = kept<Auth>(app, 'auth')
  if (asked === 'signIn' && token) {
    token = ''
    keep('signIn', '')
  }
  let pinProblem = ''
  if (!token) {
    const waiting = auth.pin && now < auth.pin.until
    if (asked === 'signIn' || (!auth.pin && !auth.ended)) {
      const started = startPin(client, now)
      if (started.pin) {
        auth = { pin: started.pin }
        keep('auth', auth)
        frameos.remember('polled', now)
      } else pinProblem = started.problem || ''
    } else if (auth.pin && !waiting) {
      auth = { ended: 'expired' }
      keep('auth', auth)
    } else if (auth.pin && now - Number(frameos.recall('polled') || 0) >= (fast ? 4000 : 5000) - 500) {
      frameos.remember('polled', now)
      const checked = checkPin(client, auth.pin, now)
      if (checked.token) {
        token = checked.token
        keep('signIn', token)
        auth = {}
        keep('auth', auth)
        note = 'Signed in to Plex'
        frameos.remember('note', { text: note, until: now + 2 * MINUTE })
        model.note = note
      } else if (checked.ended) {
        auth = { ended: 'expired' }
        keep('auth', auth)
      } else {
        if (checked.problem) pinProblem = checked.problem
      }
    }
    if (!token) {
      if (auth.pin) {
        // Asked again at the pace plex.tv's own apps ask, until the code runs out.
        const left = auth.pin.until - now
        frameos.setNextSleep(Math.max(1, Math.min(fast ? 4 : 5, Math.ceil(left / 1000) + 1)))
      } else frameos.setNextSleep(pinProblem ? 60 : s.interval)
      return show(SignInView(model, { pin: auth.pin || null, ended: auth.ended || '', problem: pinProblem }), { v: 'signIn', single: true })
    }
  } else if (auth.pin || auth.ended) {
    auth = {}
    keep('auth', auth)
  }

  // ------------------------------------------------ the server
  const tag = tagOf(token)
  let place = kept<Server>(app, 'place')
  let cache = kept<Cache>(app, 'cache')
  let cacheChanged = false
  let signedOut = false
  let problem: Problem | null = null
  let trouble: { problem: Problem; icon: string } | null = null
  let blocked = !!place.blocked
  const wanted = s.server
  const named = !wanted || lower(wanted) === lower(place.name || '') || wanted === place.id
  const signOut = () => {
    signedOut = true
    keep('signIn', '')
    keep('auth', { ended: 'signedOut' })
    keep('place', {})
    keep('cache', {})
  }
  let found = false
  const find = () => {
    found = true
    const out = findServer(client, token, wanted, now)
    if (out.signedOut) {
      signOut()
      return false
    }
    if (out.server) {
      const same = out.server.id === place.id
      place = { ...out.server, of: tag, uri: same ? place.uri || '' : '' }
      keep('place', place)
      if (!same) {
        cache = { of: place.id }
        cacheChanged = true
        frameos.remember('pages', null)
      }
      return true
    }
    if (out.none) {
      trouble = {
        icon: 'server',
        problem: {
          title: 'No Plex Media Server',
          text: 'This Plex account has no server the frame can see. Install Plex Media Server on a computer or a NAS, or ask a friend to share a library with your account.',
          short: 'No server',
        },
      }
    } else if (out.problem) {
      if (place.id && place.of === tag && named) problem = { title: 'plex.tv', text: out.problem, short: 'No connection' }
      else trouble = { icon: wanted ? 'server' : 'offline', problem: { title: wanted ? 'Which server?' : 'No connection', text: out.problem, short: 'No connection' } }
    }
    return false
  }
  if (!place.id || place.of !== tag || !named || now - (place.at || 0) > SERVERS_EVERY || asked === 'findServer') find()
  if (signedOut) {
    frameos.setNextSleep(s.interval)
    return show(SignInView(model, { pin: null, ended: 'signedOut', problem: '' }), { v: 'signIn', single: true })
  }
  if (!trouble && (!place.id || place.of !== tag)) {
    trouble = trouble || { icon: 'offline', problem: { title: 'No connection', text: 'Could not read your Plex servers.', short: '' } }
  }

  // Reaching the server: the address that answered last, else each one in
  // turn (the home network first, the relay last).
  let tried = false
  const reach = (again: boolean) => {
    if (place.uri && !again) return true
    if (tried) return false
    if (!again && !asked && place.tried && now - place.tried < PROBE_EVERY) return false
    tried = true
    let out = connect(client, again ? { ...place, uri: '' } : place)
    // The addresses may have moved since the list was read.
    if (!out.uri && !found && now - (place.at || 0) > HOUR && find()) out = connect(client, place)
    blocked = out.blocked
    place = { ...place, uri: out.uri || '', tried: now, blocked } as Server
    keep('place', place)
    return !!out.uri
  }
  if (!trouble) reach(false)
  if (signedOut) return show(SignInView(model, { pin: null, ended: 'signedOut', problem: '' }), { v: 'signIn', single: true })
  const unreachable = (): Problem =>
    blocked
      ? {
          title: 'The frame may not reach the server',
          text: `Local network access is off for this frame, and ${place.name} answered on the home network only. Turn on Local network access in the frame's settings, or turn on Remote Access in Plex so the frame can reach the server from anywhere.`,
          short: 'Local network access is off',
        }
      : {
          title: `${place.name || 'The server'} does not answer`,
          text: 'The frame tried each of its addresses. The server may be off or asleep. If it is on another network, turn on Remote Access in Plex so the frame can reach it from anywhere.',
          short: 'The server does not answer',
        }

  // One read, with the server found again once if it no longer takes the
  // sign-in, and its other addresses tried once if this one went quiet.
  function attempt<T extends { reply: Reply }>(op: () => T): T | null {
    if (trouble || signedOut || !place.uri) return null
    let out = op()
    // The address went quiet, or the frame's network refused it: the others.
    if (out.reply.status === 0 && reach(true)) out = op()
    else if (out.reply.status === 401 && !found && find() && place.uri) out = op()
    if (signedOut) return null
    if (out.reply.status === 401 && found) {
      problem = {
        title: '',
        text: place.owned
          ? `${place.name} did not take the frame's sign-in. Restart Plex Media Server, or sign the frame in again (Do once in the scene's settings).`
          : `${place.name} did not take this sign-in. Ask its owner to share it with your account again.`,
        short: 'Not allowed',
      }
    } else if (out.reply.status === 0) {
      problem = place.uri && !lanBlocked(out.reply.error) ? { title: '', text: `No answer from ${place.name}: ${out.reply.error}`, short: 'No answer' } : unreachable()
    } else if (out.reply.status !== 200 && out.reply.status !== 404) {
      problem = { title: '', text: `${place.name} answered HTTP ${out.reply.status}.`, short: `HTTP ${out.reply.status}` }
    }
    return out
  }

  // ------------------------------------------------ where the browser is
  const wish = JSON.stringify([s.view, s.library, s.title])
  let nav: Nav = navNow(app) || { stack: [], seen: '', touched: 0 }
  const navBefore = JSON.stringify(nav)
  if (!nav.stack.length || nav.seen !== wish || asked === 'reset') nav = { stack: [baseOf(s)], seen: wish, touched: 0 }
  else nav = JSON.parse(navBefore)
  const idle = now - (nav.touched || 0) >= LEFT_ALONE

  // ------------------------------------------------ playing on the frame
  const noPlay = whyNoPlay(app)
  model.play = { why: noPlay, next: null }
  const say = (text: string) => {
    model.note = text
    frameos.remember('note', { text, until: now + 2 * MINUTE })
  }
  const withoutPlayer = () => {
    nav.stack = nav.stack.filter((screen) => screen.v !== 'player')
    if (!nav.stack.length) nav.stack = [baseOf(s)]
  }
  // A title from the "Play" setting: a movie or an episode by its name, a
  // show's next episode by the show's name, or "next episode of" a show.
  const toPlay = (words: string): { key: string; at: number; title: string } | null => {
    const asked = /^next episode of\s+(.+)$/i.exec(words)
    const read = attempt(() => search(client, place, asked ? asked[1] : words))
    const item = read && read.item
    if (!item) return null
    if (item.type === 'show') {
      const leaves = attempt(() => episodesOf(client, place, item.key))
      const next = leaves && leaves.episodes ? upNext(leaves.episodes) : null
      if (!next) return null
      return { key: next.key, at: next.offset > 0 && !next.watched ? next.offset : 0, title: `${item.title}, ${next.sub.split(' · ').slice(1).join(' · ')}` }
    }
    if (asked || !['movie', 'episode', 'clip'].includes(item.type)) return null
    return { key: item.key, at: item.offset > 0 && !item.watched ? item.offset : 0, title: item.title }
  }
  // "Do once": stop, or play.
  if (s.stop) {
    keep('stop', '')
    if (nav.stack.some((screen) => screen.v === 'player') || watchNow()) {
      withoutPlayer()
      say('Stopped the video')
    }
  }
  if (s.play) {
    keep('play', '')
    // The first half of the reason is the one a header has room for.
    if (noPlay) say(`${noPlay.split(';')[0].replace(/\.$/, '')}.`)
    else if (place.uri && !trouble) {
      const found = toPlay(s.play)
      if (found) {
        withoutPlayer()
        nav.stack.push({ v: 'player', key: found.key, at: found.at })
        nav.touched = now
        say(`Playing ${found.title}`)
      } else say(`Nothing called “${s.play}” to play on ${place.name}`)
    }
  }

  // A video the frame no longer shows: stopped, and the server told where.
  let w = watchNow()
  const atTop = topOf(nav)
  if (w && (atTop.v !== 'player' || atTop.key !== w.key)) {
    if (w.vid) frameos.releaseVideo({ id: w.vid } as any)
    if (place.uri && w.stream) {
      if (w.started && !w.ended) tell(client, place, w.session, w.key, 'stopped', w.pos, w.duration)
      if (!w.marked && w.duration && w.pos >= w.duration * WATCHED_AT) markWatched(client, place, w.key)
      endStream(client, place, w.stream)
    }
    keepWatch(null)
    w = null
    // Continue watching and the title's own page moved.
    frameos.remember('pages', null)
    if (cache.cont) {
      cache.cont = { ...cache.cont, at: 0 }
      cacheChanged = true
    }
  }
  if (atTop.v === 'player' && atTop.key) {
    const ui = playerTurn(atTop, w)
    if (ui) {
      frameos.remember('nav', nav)
      if (JSON.stringify(nav) !== navBefore) keepNav(nav)
      if (cacheChanged) keep('cache', cache)
      if (app.state.fullScreen !== true) keep('fullScreen', true)
      return show(ui, { v: 'player', single: true })
    }
  }

  // One turn of the player; null once it went back to the title's page.
  function playerTurn(screen: Screen, was: Watch | null): any {
    const key = String(screen.key)
    const size = { w: W * scale, h: H * scale }
    let w = was
    if (!w) {
      const read = place.uri ? attempt(() => readDetails(client, place, key, now)) : null
      const d = read && read.details
      const episode = d && d.type === 'episode'
      // Started again (a restart, a reboot): from where the server has it.
      const from = screen.played && d && d.offset > 0 && !d.watched ? d.offset : Math.max(0, screen.at || 0)
      w = {
        key,
        title: d ? (episode && d.show ? d.show : d.title) : 'This title',
        line: d ? (episode ? [d.sub.split(' · ').slice(1).join(' · '), d.title].filter(Boolean).join(' · ') : d.year ? String(d.year) : '') : '',
        type: d ? d.type : '',
        duration: d ? d.duration : 0,
        showKey: d ? d.showKey : '',
        art: d ? d.art || d.thumb : '',
        session: newSession(),
        stream: null, opened: 0, pos: from, paused: false, aim: 0, aimAt: 0,
        controlsUntil: now + CONTROLS_MS, told: 0, started: false, marked: false,
        ended: false, endedAt: 0, next: null, error: '', retry: false, state: '', vid: 0,
      }
      if (noPlay) w.error = noPlay
      else if (!place.uri) {
        w.error = unreachable().text
        w.retry = true
      } else if (!d) {
        w.error = problem ? problem.text : 'The server does not have this title any more.'
        w.retry = !!problem
      }
    }
    // A stream, when there is none: at the start, and after Try again.
    if (!w.error && !w.ended && !w.stream) {
      const asked = streamOf(client, place, key, size.w, size.h, w.pos, w.session)
      if (asked.stream) {
        w.stream = asked.stream
        w.opened = asked.stream.direct ? w.pos : 0
      } else {
        w.error = refusal(asked, onHomeNetwork(place))
        w.retry = !asked.reply.status || asked.reply.status >= 500
      }
    }
    // A seek the keys gathered: a file jumps there; a transcode is let go
    // and the server asked for one that starts there.
    let jump = -1
    if (w.aimAt && now - w.aimAt >= GATHER_MS - 50 && w.stream && !w.error && !w.ended) {
      if (w.stream.direct) jump = w.aim
      else {
        endStream(client, place, w.stream)
        const asked = streamOf(client, place, key, size.w, size.h, w.aim, w.session)
        if (asked.stream) {
          w.stream = asked.stream
          w.opened = asked.stream.direct ? w.aim : 0
        } else {
          w.error = refusal(asked, onHomeNetwork(place))
          w.retry = true
        }
      }
      w.pos = w.aim
      w.aimAt = 0
      w.told = 0
    }
    let video: any = null
    if (w.stream && !w.error && !w.ended) {
      video = frameos.video('plex', { src: w.stream.url, paused: w.paused, start: w.opened / 1000, fit: 'contain', headers: w.stream.headers })
      if (!video || !video.id) {
        // No video here at all (an ESP32, a browser's preview), or a stream
        // this frame may not open.
        const said = String((video && video.error) || '')
        if (!said || /raspberry pi/i.test(said)) {
          w.error = 'Playing needs a Raspberry Pi frame with a screen.'
          frameos.remember('videoOk', { why: w.error })
        } else {
          w.error = lanBlocked(said) ? `${said} Turn on Local network access for this frame in FrameOS Cloud.` : `The frame could not open the stream: ${said}`
          w.retry = true
        }
        endStream(client, place, w.stream)
        video = null
      } else {
        w.vid = video.id
        if (jump >= 0) frameos.seekVideo(video, jump / 1000)
        if (video.state === 'error') {
          w.error = `The stream stopped: ${video.error || 'the server sent nothing more'}`
          w.retry = true
        } else if (video.state !== 'loading' && jump < 0) w.pos = (w.stream.direct ? 0 : w.stream.from) + Number(video.time || 0) * 1000
      }
    }
    // The server hears where the frame is: at the start, at a pause or a
    // resume, and every 10 seconds; watched once 90% is behind.
    if (video && (video.state === 'playing' || video.state === 'paused') && w.stream) {
      const state = w.paused ? 'paused' : 'playing'
      if (!w.started || state !== w.state || now - w.told >= TELL_MS) {
        tell(client, place, w.session, key, state, w.pos, w.duration)
        w.told = now
        w.state = state
        if (!w.started) {
          w.started = true
          screen.played = true
        }
      }
      if (!w.marked && w.duration && w.pos >= w.duration * WATCHED_AT) {
        markWatched(client, place, key)
        w.marked = true
      }
    }
    // The end: told, marked, let go, and an episode's next one offered.
    if (video && video.state === 'ended' && !w.ended) {
      w.ended = true
      w.endedAt = now
      w.pos = w.duration || w.pos
      if (w.stream) {
        tell(client, place, w.session, key, 'stopped', w.pos, w.duration)
        endStream(client, place, w.stream)
      }
      if (!w.marked) markWatched(client, place, key)
      w.marked = true
      frameos.releaseVideo(video)
      w.vid = 0
      video = null
      if (w.type === 'episode' && w.showKey) {
        const leaves = attempt(() => episodesOf(client, place, w.showKey))
        w.next = leaves && leaves.episodes ? following(leaves.episodes, key) : null
      }
    }
    // Left on its last screen, or on what went wrong, it goes back to the
    // title's page by itself after a while.
    if ((w.ended || w.error) && now - (w.endedAt || (w.endedAt = now)) >= 2 * MINUTE) {
      keepWatch(null)
      nav.stack.pop()
      if (!nav.stack.length) nav.stack = [baseOf(s)]
      return null
    }
    keepWatch(w)
    // When to draw again: the video asks for its own frames; this is for
    // the controls going, a gathered seek, a start, and the server's 10 s.
    let wake = TELL_MS
    if (w.aimAt) wake = Math.min(wake, Math.max(100, GATHER_MS - (now - w.aimAt)))
    if (w.controlsUntil > now) wake = Math.min(wake, w.controlsUntil - now + 50)
    if (!video || video.state === 'loading') wake = Math.min(wake, 1000)
    if (w.ended || w.error) wake = 2 * MINUTE - (now - w.endedAt) + 100
    frameos.setNextSleep(Math.max(0.1, wake / 1000))
    const still = w.art && !w.error ? pictureUrl(place, w.art, size.w, size.h) : ''
    return PlayerView(w, { look, m, W, H, now, video, still, round })
  }

  // ------------------------------------------------ reading, as needed
  if (cache.of !== place.id) {
    cache = { of: place.id }
    cacheChanged = true
  }
  const refresh = asked === 'refresh'
  const playingNow = (cache.playing && cache.playing.list) || []
  const playEvery = fast && playingNow.length ? 30000 : s.interval * 1000
  const needs = (v: string) => nav.stack.some((screen) => screen.v === v)
  const wantPlaying = s.showPlaying || needs('home') || needs('playing')
  if (wantPlaying && place.uri && (refresh || !cache.playing || now - cache.playing.at >= playEvery - 1000)) {
    const read = attempt(() => readPlaying(client, place, now))
    if (read && read.playing) {
      const before = playingNow.map((p) => p.key).join()
      cache.playing = { list: read.playing.map((p) => ({ ...p, at: now })), at: now }
      cacheChanged = true
      // Something finished or started: continue watching moved.
      if (before !== read.playing.map((p) => p.key).join() && cache.cont) cache.cont = { ...cache.cont, at: 0 }
    }
  }
  const wantsShelves = needs('home') || (nav.stack[0].v === 'home' && s.cycle > 0)
  if (wantsShelves && place.uri && (refresh || !cache.cont || now - cache.cont.at >= SHELVES_EVERY)) {
    const read = attempt(() => readContinue(client, place, 10, now))
    if (read && read.page) {
      cache.cont = { items: read.page.items, at: now }
      cacheChanged = true
    }
  }
  if (wantsShelves && place.uri && (refresh || !cache.recent || now - cache.recent.at >= SHELVES_EVERY)) {
    const read = attempt(() => readRecent(client, place, 0, 12, now))
    if (read && read.page) {
      cache.recent = { items: read.page.items, at: now, total: read.page.total }
      cacheChanged = true
    }
  }
  const wantsLibraries = needs('home') || needs('libraries') || nav.stack.some((screen) => screen.src === 'library' && !screen.id)
  if (wantsLibraries && place.uri && (refresh || !cache.libs || now - cache.libs.at >= LIBRARIES_EVERY)) {
    const read = attempt(() => readLibraries(client, place))
    if (read && read.libraries) {
      cache.libs = { list: read.libraries, at: now }
      cacheChanged = true
    }
  }

  if (needs('libraries') && !round && place.uri && cache.libs && (refresh || !cache.peeks || now - cache.peeks.at >= LIBRARIES_EVERY)) {
    const of: Record<string, { items: Item[]; total: number }> = {}
    for (const lib of cache.libs.list.slice(0, 8)) {
      const read = attempt(() => readLibrary(client, place, lib.key, 0, 3, now, 'addedAt:desc'))
      if (!read || !read.page) break
      of[lib.key] = { items: read.page.items, total: read.page.total }
    }
    cache.peeks = { of, at: now }
    cacheChanged = true
  }

  // Pages and titles read for a screen, kept in memory a while.
  const pages = ((frameos.recall('pages') as any) || {}) as Record<string, any>
  let pagesChanged = false
  function fromPages<T>(key: string, read: () => T | null | undefined): T | null {
    const hit = pages[key]
    if (hit && !refresh && now - hit.at < PAGES_EVERY) return hit.value
    const value = place.uri ? read() : null
    if (value) {
      pages[key] = { value, at: now }
      const keys = Object.keys(pages)
      if (keys.length > 8) delete pages[keys.sort((a, b) => pages[a].at - pages[b].at)[0]]
      pagesChanged = true
      return value
    }
    return hit ? hit.value : null
  }
  // A page of posters keeps room for one row that can be read.
  const ofGrid = H > W * 1.2 ? m : measures(W, H, scale, [400, 340])
  const g = gridOf(W, H, ofGrid)
  const pageSize = round ? 12 : g.size
  let listTitle = ''
  // A list screen's page: continue watching, recently added, or a library.
  const listOf = (screen: Screen): Page | null => {
    const start = (screen.page || 0) * pageSize
    if (screen.src === 'continue') {
      const all = fromPages<Page>('continue', () => {
        const read = attempt(() => readContinue(client, place, 48, now))
        return read && read.page
      })
      listTitle = 'Continue watching'
      return all ? { ...all, items: all.items.slice(start, start + pageSize), start, total: all.items.length } : null
    }
    if (screen.src === 'recent') {
      listTitle = 'Recently added'
      return fromPages<Page>(`recent:${start}:${pageSize}`, () => {
        const read = attempt(() => readRecent(client, place, start, pageSize, now))
        return read && read.page
      })
    }
    let id = screen.id || ''
    let name = screen.name || ''
    if (!id && name) {
      const libs = (cache.libs && cache.libs.list) || []
      const lib = libs.find((each) => lower(each.title) === lower(name))
      if (!lib) {
        if (libs.length)
          problem = { title: '', text: `No library called “${name}” on ${place.name}. It has ${libs.map((each) => each.title).join(', ')}.`, short: 'No such library' }
        listTitle = name
        return null
      }
      id = lib.key
      name = lib.title
    }
    listTitle = name || 'Library'
    return fromPages<Page>(`lib:${id}:${start}:${pageSize}`, () => {
      const read = attempt(() => readLibrary(client, place, id, start, pageSize, now))
      return read && read.page
    })
  }
  // A title's page, found by its words first if the settings named it.
  let loading = 'Reading…'
  const detailsOf = (screen: Screen): Details | null => {
    let key = screen.key || ''
    if (!key && screen.find) {
      const words = screen.find
      const hit = fromPages<Item>(`find:${lower(words)}`, () => {
        const read = attempt(() => search(client, place, words))
        if (read && !read.item && read.reply.status === 404) loading = `Nothing called “${words}” on ${place.name}.`
        return read && read.item
      })
      if (!hit) return null
      key = hit.key
    }
    if (!key) return null
    return fromPages<Details>(`item:${key}`, () => {
      const read = attempt(() => readDetails(client, place, key, now))
      if (read && read.reply.status === 404) loading = 'The server does not have this title any more.'
      return read && read.details
    })
  }
  const titlesOf = (screen: Screen): Item[] => {
    if (screen.v === 'home') {
      const all = [...((cache.cont && cache.cont.items) || []), ...((cache.recent && cache.recent.items) || [])]
      return all.filter((item, i) => all.findIndex((other) => other.key === item.key) === i)
    }
    if (screen.v === 'list') {
      const page = listOf(screen)
      return page ? page.items : []
    }
    return []
  }

  if (signedOut) {
    frameos.setNextSleep(s.interval)
    return show(SignInView(model, { pin: null, ended: 'signedOut', problem: '' }), { v: 'signIn', single: true })
  }

  // ------------------------------------------------ what takes over by itself
  const playing = ((cache.playing && cache.playing.list) || []) as (Playing & { at: number })[]
  // Now playing comes up when something starts, and goes when it ends.
  if (playing.length && s.showPlaying && idle && topOf(nav).v !== 'playing' && !needs('playing')) {
    nav.stack = [nav.stack[0], { v: 'playing', auto: true }]
  } else if (!playing.length && nav.stack.some((screen) => screen.auto)) {
    nav.stack = nav.stack.filter((screen) => !screen.auto)
  }
  // The cycle: a title at a time, its own page, for a frame nobody touches.
  const base = nav.stack[0]
  const cycling = (s.cycle > 0 && idle && !topOf(nav).auto) || asked === 'next'
  let walkDue = false
  if (cycling && (base.v === 'home' || base.v === 'list' || base.v === 'playing')) {
    const walk = nav.walk || { i: -1, at: 0 }
    walkDue = asked === 'next' || now - walk.at >= s.cycle * MINUTE - 1000 || !topOf(nav).walk
    if (base.v === 'playing') {
      if (walkDue && playing.length) {
        base.focus = (walk.i + 1) % playing.length
        nav.walk = { i: base.focus, at: now }
        nav.stack = [base]
      }
    } else if (walkDue) {
      let titles = titlesOf(base)
      let i = walk.i + 1
      if (base.v === 'list' && i >= titles.length) {
        const page = listOf(base)
        const pagesThere = page ? Math.max(1, Math.ceil(page.total / pageSize)) : 1
        if (pagesThere > 1) {
          base.page = ((base.page || 0) + 1) % pagesThere
          titles = titlesOf(base)
        }
        i = 0
      }
      if (titles.length) {
        i %= titles.length
        nav.walk = { i, at: now, n: titles.length }
        nav.stack = [base, { v: 'item', key: titles[i].key, walk: true }]
      }
    }
  }

  // ------------------------------------------------ the screen
  const top = topOf(nav)
  model.server = place
  model.screen = top
  // The fullest pages: a title with its buttons, what plays now.
  if (!round && (top.v === 'item' || top.v === 'playing')) model.m = measures(W, H, scale, H > W * 1.2 ? [320, 520] : W < H * 1.2 ? [380, 400] : [533, 320])
  else if (!round && top.v === 'list') model.m = ofGrid
  model.depth = nav.stack.length
  model.focus = top.focus
  const serverName = place.name || 'Plex'
  // A title the cycle put up says where in the cycle it is.
  if (top.walk && nav.walk && nav.walk.n && !model.note) {
    model.note = `${nav.walk.i + 1} of ${nav.walk.n}${s.cycle > 0 ? `, the next at ${clockOf(nav.walk.at + s.cycle * MINUTE)}` : ''}`
  }
  model.problem = problem
  if (!trouble && !place.uri) {
    const known = cache.playing || cache.cont || cache.libs
    if (known) model.problem = unreachable()
    else trouble = { icon: blocked ? 'lock' : 'offline', problem: unreachable() }
  }

  let ui: any
  let shown: Partial<Shown> & { v: string } = { v: top.v }
  if (trouble) {
    ui = TroubleView(model, trouble.problem, trouble.icon)
    shown = { v: 'trouble', single: true }
  } else if (top.v === 'playing') {
    if (top.focus !== undefined && top.focus >= playing.length) top.focus = model.focus = Math.max(0, playing.length - 1)
    ui = PlayingView(model, { playing, serverName, read: cache.playing ? cache.playing.at : 0 })
    shown = { v: 'playing', wrap: true, cur: Math.max(0, model.focus || 0) }
  } else if (top.v === 'list') {
    let page = listOf(top)
    let total = page ? page.total : 0
    const pagesThere = Math.max(1, Math.ceil(total / pageSize))
    // A page past the end (the library got smaller): its last page.
    if ((top.page || 0) >= pagesThere && total) {
      top.page = pagesThere - 1
      page = listOf(top)
      total = page ? page.total : total
    }
    if (top.focus !== undefined && page && top.focus >= page.items.length) top.focus = model.focus = Math.max(0, page.items.length - 1)
    ui = GridView(model, { title: listTitle, items: page ? page.items : [], start: page ? page.start : 0, total, size: pageSize })
    shown = { v: 'list', cols: round ? 0 : g.cols, page: top.page || 0, pages: pagesThere, wrap: round, cur: round ? Math.max(0, model.focus || 0) : model.focus === undefined ? -1 : model.focus }
  } else if (top.v === 'libraries') {
    ui = LibrariesView(model, { libraries: (cache.libs && cache.libs.list) || [], serverName, peeks: (cache.peeks && cache.peeks.of) || {} })
  } else if (top.v === 'item') {
    const details = detailsOf(top)
    if (details && !noPlay && (details.type === 'show' || details.type === 'season')) {
      const showKey = details.type === 'show' ? details.key : details.showKey
      const season = details.type === 'season' ? ` · S${details.index} · E` : ''
      const next = fromPages<{ e: Item | null }>(`next:${details.key}`, () => {
        const read = showKey ? attempt(() => episodesOf(client, place, showKey)) : null
        return read && read.episodes ? { e: upNext(read.episodes.filter((e) => !season || e.sub.includes(season))) } : null
      })
      model.play.next = next ? next.e : null
    }
    ui = DetailsView(model, details, model.problem && !details ? model.problem.text : loading)
  } else {
    const shelves = [
      { id: 'cont', label: 'Continue watching', items: (cache.cont && cache.cont.items) || [], more: { a: 'list', src: 'continue' } as Target, open: { a: 'list', src: 'continue' } as Target },
      { id: 'recent', label: 'Recently added', items: (cache.recent && cache.recent.items) || [], more: { a: 'list', src: 'recent' } as Target, open: { a: 'list', src: 'recent' } as Target },
    ]
    ui = HomeView(model, { playing, shelves, libraries: (cache.libs && cache.libs.list) || [], serverName })
    shown = round ? { v: 'home', wrap: true, cur: Math.max(0, model.focus || 0) } : { v: 'home', rows: model.targets.map((target) => target.row || 0) }
  }
  // Past the last thing on the screen (a page that got shorter): its last one.
  if (model.focus !== undefined && model.focus >= model.targets.length) model.focus = top.focus = model.targets.length ? model.targets.length - 1 : undefined

  // ------------------------------------------------ kept for the next render
  if (app.state.fullScreen === true || app.state.fullScreen === 'true') keep('fullScreen', false)
  frameos.remember('nav', nav)
  if (JSON.stringify(nav) !== navBefore) keepNav(nav)
  if (cacheChanged) keep('cache', cache)
  if (pagesChanged) frameos.remember('pages', pages)

  // ------------------------------------------------ when to look again
  let wake = s.interval * 1000
  if (playing.length && fast && (top.v === 'playing' || top.v === 'home')) wake = Math.min(wake, playing.some((p) => p.type === 'track') ? 10000 : 30000)
  if (s.cycle > 0 && idle) {
    const walk = nav.walk || { i: 0, at: now }
    wake = Math.min(wake, Math.max(5000, walk.at + s.cycle * MINUTE - now))
  }
  if (!place.uri && !trouble) wake = Math.min(wake, PROBE_EVERY)
  // Left alone long enough, the cycle or Now playing takes over again.
  if (fast && !idle && (s.cycle > 0 || (s.showPlaying && playing.length))) wake = Math.min(wake, Math.max(5000, nav.touched + LEFT_ALONE - now + 1000))
  frameos.setNextSleep(Math.max(5, Math.round(wake / 1000)))
  return show(ui, shown)
}
