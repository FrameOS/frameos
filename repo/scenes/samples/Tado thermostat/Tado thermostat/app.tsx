// @name Tado thermostat
// @background #0b1120
// @refresh 600
// One room's tado° thermostat as a dial: what the room is at, what it is set
// to, whether it is heating, and the schedule. Turn a rotary knob (or press
// a frame's next and previous keys, the arrow keys, a mouse wheel, the - and
// + on the screen, or tap or drag round the ring) to set it warmer or cooler;
// press the knob (the Action key) or tap the chip under the dial to go back to
// the schedule. The Room setting picks the room; left empty, the frame shows
// every room as a tile to pick from. The frame signs in to tado° itself (a
// code and a QR code to open on a phone), and keeps the sign-in in the
// scene's settings, like a password.
//
// tado° gives an account without its Auto-Assist subscription 100 requests a
// day, so the scene reads as seldom as that allows (tado.ts, readGap below),
// keeps what it read on the frame's disk, and sends a change once the knob
// has stopped turning, as one request. While a change is being made (a finger
// on the ring, a turn not sent yet) it asks tado° nothing at all: every
// render then is the dial alone, and the read waits until it is quiet. A read
// that did not go through waits RETRY_MS before it is tried again, unless
// somebody asks.
import {
  call, newRender, pollSignIn, problemOf, readHome, readKept, readRooms, readText, refreshed, resumeSchedule,
  setRoom, startSignIn, terminationOf, writeKept,
} from './tado'
import type { Api, Auth, Home, Quota, Reading } from './tado'
import {
  BigTemp, Centered, Chip, DialRing, Icon, QrCode, RoundButton, clock, degrees, insideCircle, sizesOf, tempAt,
  themeOf, tint,
} from './ui'
import type { Sizes, Theme, Units } from './ui'

// A change waits this long for the knob to stop (or the finger to lift)
// before it is sent, on a screen; on e-paper the frame already gathers the
// presses of a turn into one render, and that render sends it.
const SEND_AFTER_MS = 4000
// Requests kept back from the reads for changes made on the frame.
const RESERVE = 15
// A read that failed is not tried again by itself for this long: a render a
// finger asks for must not wait on a network that just did not answer.
const RETRY_MS = 30 * 1000
const HOME_EVERY_MS = 7 * 24 * 3600 * 1000

type Settings = {
  room: string
  home: string
  knob: boolean
  step: number
  lasts: string
  units: string
  interval: number
}
const on = (value: any) => value !== false && value !== 'false'
function settingsOf(app): Settings {
  return {
    room: String(app.state.room ?? '').trim(),
    home: String(app.state.home ?? '').trim(),
    knob: on(app.state.knob),
    step: Number(app.state.step) > 0 ? Number(app.state.step) : 0.5,
    lasts: String(app.state.lasts || 'schedule'),
    units: String(app.state.units || 'auto'),
    interval: Math.max(60, Number(app.state.readEvery) || 600),
  }
}

// How long between reads: the scene's own interval, longer where tado°'s
// daily budget is small. tado° states it in every answer (100 a day without
// its Auto-Assist subscription: one read in about 17 minutes, the reserve
// kept for changes); until it has, 100 a day is assumed. What is left of
// the day is spread over the time until it starts again, so a day of many
// changes reads less, and once only the reserve is left, an hour apart.
export function readGap(intervalMs: number, quota: Quota, now = Date.now()) {
  const q = quota.q || 100
  const w = quota.w || 86400
  let gap = Math.max(intervalMs, (w * 1000) / Math.max(1, q - RESERVE))
  if (typeof quota.r === 'number') {
    if (quota.r <= RESERVE) gap = Math.max(gap, 3600 * 1000)
    else if (quota.t && quota.at) {
      const left = quota.t * 1000 - (now - quota.at)
      if (left > 0) gap = Math.max(gap, left / (quota.r - RESERVE))
    }
  }
  return gap
}

// A reading as it stands now: a setting made by hand that has ended gives
// way to the schedule, so the dial does not wait for the next read to say so.
export function settled(r: Reading | undefined, now: number): Reading | null {
  if (!r) return null
  if (r.manual && r.manual.until && r.manual.until <= now) {
    const next = r.next && r.next.at <= now + 60000 ? r.next : null
    return { ...r, manual: null, set: next ? next.set : r.set, next: next ? null : r.next }
  }
  if (!r.manual && r.next && r.next.at <= now) return { ...r, set: r.next.set, next: null }
  return r
}

// The temperature one step warmer (by 1) or cooler (by -1). Below the lowest
// the heating is off (null); from off, one step warmer starts at what the
// room is at now, so a turn or two more is what starts the heating.
export function stepped(base: number | null, by: number, v: { lo: number; hi: number; step: number; f: boolean; t: number | null }): number | null {
  if (base === null) {
    if (by < 0) return null
    const start = Math.max(v.lo, v.t === null ? 18 : v.t)
    if (v.f) return Math.min(v.hi, Math.round(((Math.floor(start * 1.8 + 32) - 32) / 1.8) * 100) / 100)
    return Math.min(v.hi, Math.round(Math.floor(start / v.step + 1e-6) * v.step * 10) / 10)
  }
  let next: number
  if (v.f) {
    const f = base * 1.8 + 32
    next = ((by > 0 ? Math.floor(f + 0.01) + 1 : Math.ceil(f - 0.01) - 1) - 32) / 1.8
    next = Math.round(next * 100) / 100
  } else {
    next = by > 0 ? Math.floor(base / v.step + 1e-6) * v.step + v.step : Math.ceil(base / v.step - 1e-6) * v.step - v.step
    next = Math.round(next * 10) / 10
  }
  if (next < v.lo - 0.01) return null
  return Math.min(v.hi, next)
}

// What the last render showed, for onEvent and the handlers: they change
// what is pending, and the next render sends it.
type View = {
  room?: string
  set?: number | null
  t?: number | null
  lo?: number
  hi?: number
  step?: number
  f?: boolean
  manual?: boolean
  knob?: boolean
  picker?: boolean
  signIn?: boolean
}
// A change not sent yet. `failed` says why tado° did not take it: it stays on
// the dial until it is sent again (the knob pressed, Try again) or cancelled.
type Pending = { room: string; set: number | null; at: number; failed?: string }

const viewNow = (): View => (frameos.recall('view') as any) || {}
const pendingNow = (): Pending | null => (frameos.recall('pending') as any) || null
const ask = (what: string) => frameos.remember('ask', what)

function turn(by: number) {
  const view = viewNow()
  if (!view.room) return false
  const pending = pendingNow()
  const base = pending && pending.room === view.room ? pending.set : (view.set ?? null)
  const next = stepped(base, by, view as any)
  frameos.remember('pending', { room: view.room, set: next, at: Date.now() })
  return true
}
function setTo(temp: number) {
  const view = viewNow()
  if (!view.room) return
  const step = view.f ? 1 / 1.8 : view.step || 0.5
  const snapped = Math.round(Math.round(temp / step) * step * 100) / 100
  frameos.remember('pending', { room: view.room, set: Math.max(view.lo || 5, Math.min(view.hi || 25, snapped)), at: Date.now() })
}
const cancel = () => frameos.remember('pending', null)
// Which sign-in an access token came from: the end of its refresh token.
const tagOf = (token: string) => (token ? token.slice(-12) : '')
// Pressing the knob: a change waiting goes now; otherwise a setting made by
// hand ends (back to the schedule); otherwise the room is read again.
function press() {
  const view = viewNow()
  if (view.signIn) return ask('signIn')
  if (!view.room) return
  if (pendingNow()) return ask('send')
  ask(view.manual ? 'resume' : 'refresh')
}
function backToRooms() {
  frameos.remember('pending', null)
  frameos.remember('picked', '')
  frameos.setState('picked', '')
}
function pick(id: string) {
  frameos.remember('picked', id)
  frameos.setState('picked', id)
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const view = viewNow()
  const knob = !!view.room && view.knob !== false
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (knob && role === 'next') return turn(1)
    if (knob && role === 'prev') return turn(-1)
    if ((knob || view.signIn) && (role === 'primary' || role === 'refresh' || role === 'secondary')) {
      press()
      return true
    }
    return false
  }
  if (context.event === 'back') {
    if (pendingNow()) {
      cancel()
      return true
    }
    if (view.room && view.picker) {
      backToRooms()
      return true
    }
    return false
  }
  if (context.event === 'keyDown' && view.room && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    if (key === 'ArrowUp' || key === 'ArrowRight' || key === '+' || key === '=') return turn(1)
    if (key === 'ArrowDown' || key === 'ArrowLeft' || key === '-') return turn(-1)
    if (key === 'Escape' && pendingNow()) {
      cancel()
      return true
    }
    return false
  }
  if (context.event === 'wheel' && knob) {
    const delta = Number(p.deltaY) || 0
    return delta ? turn(delta < 0 ? 1 : -1) : false
  }
  return false
}

type Problem = { text: string; short: string }

export function get(app, context) {
  newRender()
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const now = Date.now()
  const t = themeOf(app, now)
  const s = settingsOf(app)
  const asked = String(frameos.recall('ask') || '')
  if (asked) frameos.remember('ask', null)
  const scale = Number(app.frame.scale) || 1
  const fast = app.frame.fast !== false

  // ------------------------------------------------ the sign-in
  // tado°'s refresh token is the scene's secret field `signIn`, shown as a
  // password in its settings and kept with them. A new one comes with every
  // refresh (each works once), and goes back into the field. Emptied, the
  // frame signs in again; one pasted in is used.
  let auth = readKept<Auth>(app, 'auth')
  let token = readText(app, 'signIn')
  if (!token && auth.refresh && !auth.of) {
    // A sign-in kept before the field: moved into it, its access token with it.
    token = auth.refresh
    const { refresh: _moved, ...rest } = auth
    auth = { ...rest, of: tagOf(token) }
    writeKept('auth', auth)
    writeKept('signIn', token)
  }
  if (auth.access && auth.of !== tagOf(token)) auth = { ...auth, access: '', expires: 0 }
  auth = token ? { ...auth, refresh: token, ended: undefined, device: undefined } : { ...auth, refresh: undefined }
  const keep = (next: Auth) => {
    auth = next
    const { refresh, ...rest } = next
    writeKept('auth', { ...rest, of: tagOf(refresh || '') })
    if ((refresh || '') !== token) {
      token = refresh || ''
      writeKept('signIn', token)
    }
  }
  let problem: Problem | null = null
  if (!auth.refresh) {
    if (asked === 'signIn' || (!auth.device && !auth.ended)) {
      const started = startSignIn(now)
      if (started.auth) {
        keep(started.auth)
        frameos.remember('polled', now)
      } else problem = { text: started.problem || '', short: 'No connection' }
    } else if (auth.device && now - Number(frameos.recall('polled') || 0) >= (auth.every || 5) * 1000 - 1000) {
      frameos.remember('polled', now)
      const polled = pollSignIn(auth, now)
      if (polled.auth) keep(polled.auth)
      else if (polled.ended) keep({ ended: polled.ended })
      if (polled.problem) problem = { text: polled.problem, short: 'No connection' }
    }
    if (!auth.refresh) {
      frameos.remember('view', { signIn: true })
      if (auth.device) frameos.setNextSleep(auth.every || 5)
      return <SignIn t={t} W={W} H={H} round={round} scale={scale} auth={auth} problem={problem} />
    }
  }

  // ------------------------------------------------ tado°, asked only as needed
  const api: Api = { token: '', quota: readKept<Quota>(app, 'quota'), now }
  const quotaBefore = JSON.stringify(api.quota)
  const blocked = !!api.quota.block && now < api.quota.block
  let signedOut = false
  const ensure = () => {
    if (api.token) return true
    if (auth.access && now < (auth.expires || 0) - 60000) {
      api.token = auth.access
      return true
    }
    const next = refreshed(auth, now)
    if (next.auth) {
      keep(next.auth)
      api.token = auth.access || ''
      return true
    }
    if (next.signedOut) {
      signedOut = true
      keep({ ended: 'signedOut' })
    } else problem = { text: next.problem || '', short: 'No connection' }
    return false
  }
  // One operation, with the sign-in renewed once if tado° no longer takes it.
  function attempt<T>(op: () => T): T | null {
    if (blocked || signedOut || !ensure()) return null
    const out = op()
    if (!api.unauthorized) return out
    api.unauthorized = false
    api.token = ''
    auth = { ...auth, access: '', expires: 0 }
    return ensure() ? op() : null
  }

  // ------------------------------------------------ the home and its rooms
  // A change being made (a finger on the ring, a turn that waits to be sent):
  // nothing is read until it has gone, so each render of a drag is the dial
  // alone. A read that failed waits a while before it is tried by itself.
  const dragging = Number(frameos.recall('dragging') || 0)
  const held = dragging > 0 && now - dragging < 30000
  const waiting = pendingNow()
  const changing = held || (!!waiting && !waiting.failed)
  const mayRead = asked === 'refresh' || now - Number(frameos.recall('readFailed') || 0) >= RETRY_MS
  const readWent = (ok: boolean) => frameos.remember('readFailed', ok ? null : now)
  let place = readKept<Home>(app, 'place')
  const rooms: Record<string, Reading> = { ...((readKept<any>(app, 'last').rooms as any) || {}) }
  let roomsChanged = false
  const lower = (text: string) => text.trim().toLowerCase()
  const findRoom = (ref: string) => (place.rooms || []).find((room) => room.id === ref || lower(room.n) === lower(ref)) || null
  const wantHome = lower(s.home)
  const homeStale =
    !place.id ||
    now - (place.at || 0) > HOME_EVERY_MS ||
    (wantHome && wantHome !== place.id && wantHome !== lower(place.name || '')) ||
    (s.room && !findRoom(s.room) && now - (place.at || 0) > 3600 * 1000) ||
    (asked === 'refresh' && now - (place.at || 0) > 600 * 1000)
  if (homeStale && mayRead && !(changing && place.id) && !blocked) {
    const read = attempt(() => readHome(api, s.home))
    if (!signedOut) readWent(!!read?.home)
    if (read?.home) {
      place = read.home
      writeKept('place', place)
      for (const id of Object.keys(read.readings || {})) rooms[id] = read.readings![id]
      roomsChanged = !!read.readings
    } else if (read?.problem) problem = { text: read.problem, short: shortOf(read.problem) }
  }
  if (signedOut) {
    frameos.remember('view', { signIn: true })
    return <SignIn t={t} W={W} H={H} round={round} scale={scale} auth={auth} problem={null} />
  }
  if (blocked && !problem) problem = limitProblem(api.quota, { f: place.unit === 'F', h12: place.unit === 'F' })
  if (!place.id) {
    frameos.remember('view', { signIn: true })
    return <Trouble t={t} W={W} H={H} round={round} problem={problem || { text: 'Could not read your tado° home.', short: '' }} />
  }

  const f = s.units === 'fahrenheit' || (s.units === 'auto' && place.unit === 'F')
  const u: Units = { f, h12: f }
  const lo = 5
  const hi = place.x ? 30 : 25
  const fixed = s.room ? findRoom(s.room) : null
  const pickedId = String(frameos.recall('picked') ?? app.state.picked ?? '')
  const room = fixed || (pickedId ? findRoom(pickedId) : null)

  // ------------------------------------------------ a change, then a read
  let pending = pendingNow()
  if (pending && (!room || pending.room !== room.id)) {
    pending = null
    frameos.remember('pending', null)
  }
  let sent = false
  let resumed = false
  if (room && asked === 'resume' && !pending) {
    const reply = attempt(() => resumeSchedule(api, place, room.id))
    if (reply && reply.status >= 200 && reply.status < 300) resumed = true
    else if (reply || blocked) problem = problemFrom(reply, api.quota, u)
  }
  // A finger still on the ring: the change goes once it lifts.
  if (room && pending && (asked === 'send' || (!pending.failed && !held && (!fast || now - pending.at >= SEND_AFTER_MS)))) {
    const target = pending.set
    const reply = attempt(() => setRoom(api, place, room.id, target, s.lasts))
    if (reply && reply.status >= 200 && reply.status < 300) {
      const before = rooms[room.id] || ({ t: null, h: null, heat: 0, win: false, away: false, offline: false, next: null, at: 0 } as any)
      const end = terminationOf(s.lasts)
      const stated = reply.data?.termination?.projectedExpiry ? Date.parse(reply.data.termination.projectedExpiry) : NaN
      const until = Number.isFinite(stated)
        ? stated
        : end.type === 'TIMER' ? now + end.seconds * 1000 : end.type === 'NEXT_TIME_BLOCK' ? (before.next ? before.next.at : null) : null
      rooms[room.id] = { ...before, set: target, away: false, manual: { kind: end.type, until } }
      roomsChanged = true
      sent = true
      pending = null
      frameos.remember('pending', null)
    } else {
      const why =
        blocked || reply?.status === 429 ? limitProblem(api.quota, u).short
          : reply ? problemOf(reply)
          : problem?.text || 'tado° could not be reached.'
      pending = { ...pending, failed: why }
      frameos.remember('pending', pending)
    }
  }

  const shownIds = room ? [room.id] : (place.rooms || []).map((each) => each.id)
  const gap = readGap(s.interval * 1000, api.quota, now)
  const oldest = shownIds.length ? Math.min(...shownIds.map((id) => rooms[id]?.at || 0)) : now
  // Not while a change is still being made (it is read with the change's
  // answer), nor right after a read that failed.
  const busy = held || (!!pending && !pending.failed)
  const due = resumed || asked === 'refresh' || (!sent && !busy && mayRead && now - oldest >= gap)
  if (due && shownIds.length && !blocked) {
    const read = attempt(() => readRooms(api, place, room ? room.id : null))
    if (!signedOut) readWent(!!read?.readings)
    if (read?.readings) {
      for (const id of Object.keys(read.readings)) rooms[id] = read.readings[id]
      roomsChanged = true
      frameos.remember('problem', null)
    } else if (read?.problem) problem = { text: read.problem, short: shortOf(read.problem) }
  }
  if (signedOut) {
    frameos.remember('view', { signIn: true })
    return <SignIn t={t} W={W} H={H} round={round} scale={scale} auth={auth} problem={null} />
  }
  if (roomsChanged) writeKept('last', { rooms })
  if (JSON.stringify(api.quota) !== quotaBefore) writeKept('quota', api.quota)
  // A problem stays up until a read goes through.
  if (problem) frameos.remember('problem', problem)
  else problem = (frameos.recall('problem') as any) || null
  if (api.quota.block && now < api.quota.block) problem = limitProblem(api.quota, u)

  // ------------------------------------------------ when to look again
  const reading = room ? settled(rooms[room.id], now) : null
  if (pending && fast && !pending.failed) {
    frameos.setNextSleep(held ? SEND_AFTER_MS / 1000 : Math.max(0.2, (SEND_AFTER_MS - (now - pending.at)) / 1000 + 0.1))
  } else {
    const newest = shownIds.length ? Math.min(...shownIds.map((id) => rooms[id]?.at || 0)) : now
    let wake = Math.max(30000, gap - (now - newest))
    const ends = reading?.manual?.until
    if (ends && ends > now) wake = Math.min(wake, Math.max(30000, ends - now + 5000))
    if (api.quota.block && api.quota.block > now) wake = Math.max(wake, api.quota.block - now + 5000)
    frameos.setNextSleep(Math.round(wake / 1000))
  }

  const footer = footerOf(rooms, shownIds, api.quota, u)
  if (!room) {
    frameos.remember('view', { picker: true })
    return (
      <Rooms t={t} W={W} H={H} round={round} home={place} rooms={rooms} now={now} u={u} problem={problem} footer={footer}
        missing={s.room && !fixed ? s.room : ''} />
    )
  }

  const set = pending ? pending.set : reading ? reading.set : null
  frameos.remember('view', {
    room: room.id, set: reading ? reading.set : null, t: reading ? reading.t : null, lo, hi, step: s.step, f,
    manual: !!reading?.manual, knob: s.knob, picker: !fixed,
  } as View)
  return (
    <RoomView t={t} W={W} H={H} round={round} fast={fast} name={room.n} home={place.name} back={fixed ? null : backToRooms}
      r={reading} set={set} pending={!!pending} failed={pending?.failed || ''} lo={lo} hi={hi} u={u} problem={problem}
      footer={footer} held={held} />
  )
}

// ---------------------------------------------------------------- words

function shortOf(text: string) {
  if (/limit/i.test(text)) return 'Daily limit reached'
  if (/reach/i.test(text)) return 'No connection'
  return 'tado° problem'
}
function limitProblem(quota: Quota, u: Units): Problem {
  const back = quota.block ? clock(quota.block, u) : ''
  return {
    text: `The ${quota.q || 100} tado° requests a day are used up${back ? `: the frame asks again at ${back}` : ''}. Changes made in the tado° app still work.`,
    short: back ? `Limit reached until ${back}` : 'Daily limit reached',
  }
}
function problemFrom(reply: any, quota: Quota, u: Units): Problem {
  if (!reply || reply.status === 429) return limitProblem(quota, u)
  const text = problemOf(reply)
  return { text: `The change was not sent: ${text}`, short: 'Not sent' }
}
function footerOf(rooms: Record<string, Reading>, ids: string[], quota: Quota, u: Units) {
  const ats = ids.map((id) => rooms[id]?.at || 0).filter((at) => at > 0)
  const parts: string[] = []
  if (ats.length) parts.push(`Read ${clock(Math.min(...ats), u)}`)
  if (quota.q && typeof quota.r === 'number' && quota.q <= 1000) parts.push(`${quota.r} of ${quota.q} tado° requests left today`)
  return parts.join(' · ')
}

type Look = { label: string; icon: string; hot: boolean }
function lookOf(r: Reading | null, set: number | null, pending: boolean, failed: string): Look {
  if (failed) return { label: 'Not sent', icon: 'offline', hot: false }
  if (pending) return { label: 'Set to', icon: 'sliders', hot: false }
  if (!r) return { label: 'Reading', icon: 'thermo', hot: false }
  if (r.offline) return { label: 'Offline', icon: 'offline', hot: false }
  if (set === null) return { label: 'Heating off', icon: 'power', hot: false }
  if (r.win) return { label: 'Window open', icon: 'window', hot: false }
  if (r.away) return { label: 'Away', icon: 'away', hot: false }
  if (r.heat > 0) return { label: 'Heating to', icon: 'flame', hot: true }
  return { label: 'Set to', icon: 'thermo', hot: false }
}
function statusLine(r: Reading | null, set: number | null): { icon: string; text: string } {
  if (!r) return { icon: 'thermo', text: 'Not read yet' }
  if (r.offline) return { icon: 'offline', text: 'The thermostat is offline' }
  if (set === null) return { icon: 'power', text: 'The heating is off' }
  if (r.win) return { icon: 'window', text: 'A window is open: heating paused' }
  if (r.away) return { icon: 'away', text: 'Everyone is away' }
  if (r.heat > 0) return { icon: 'flame', text: `Heating, ${Math.round(r.heat)}% power` }
  return { icon: 'check', text: 'Not heating right now' }
}
// What the room follows: the schedule, a setting made by hand, or a change
// on its way.
function modeOf(r: Reading | null, pending: boolean, failed: string, u: Units) {
  if (failed) return { icon: 'offline', title: 'Not sent', sub: failed, chip: 'Not sent: try again', action: 'retry' }
  if (pending) return { icon: 'sliders', title: 'Changing the temperature', sub: 'Sent by itself in a few seconds', chip: 'Cancel', action: 'cancel' }
  if (r?.manual) {
    const until = r.manual.until ? clock(r.manual.until, u) : ''
    return {
      icon: 'sliders',
      title: 'Set by hand',
      sub: until ? `Until ${until}, then the schedule` : 'Until you go back to the schedule',
      chip: until ? `Until ${until}` : 'Set by hand',
      action: 'resume',
    }
  }
  const next = r?.next
  const nextText = next ? `${next.set === null ? 'Off' : `${degrees(next.set, u)}°`} at ${clock(next.at, u)}` : ''
  return { icon: 'clock', title: 'Following the schedule', sub: nextText ? `Next: ${nextText}` : '', chip: nextText ? `Then ${nextText}` : 'Schedule', action: '' }
}

// ---------------------------------------------------------------- the room

type RoomProps = {
  t: Theme
  W: number
  H: number
  round: boolean
  fast: boolean
  name: string
  home: string
  back: (() => void) | null
  r: Reading | null
  set: number | null
  pending: boolean
  failed: string
  lo: number
  hi: number
  u: Units
  problem: Problem | null
  footer: string
  held: boolean
}

// The dial with what is set in its middle: its label, - and + either side of
// the number, the room now. `inside` puts the room's name over them and a
// chip in the dial's open bottom (a square or round panel, nothing beside it).
function Dial(v: RoomProps & { D: number; inside: boolean }) {
  const { t, D, u, r, set } = v
  const k = D / 440
  const px = (n: number) => Math.max(10, Math.round(n * k))
  // A small dial leaves out - and + (the ring takes a tap, the knob turns)
  // for bigger words.
  const small = D < 320
  const big = (n: number, m: number) => px(small ? m : n)
  const look = lookOf(r, set, v.pending, v.failed)
  const mode = modeOf(r, v.pending, v.failed, u)
  const accent = look.hot || (v.pending && !v.failed) ? tint(t, set) : ''
  // A tap on the ring sets what is there. On a fast panel a finger pressed on
  // the ring is followed round it until it lifts; e-paper takes the tap alone.
  const onRing = (e: any) => {
    const temp = tempAt(e.localX, e.localY, e.width || D, v.lo, v.hi)
    if (temp !== null) setTo(temp)
  }
  const ring = v.fast
    ? {
        onPointerDown: (e: any) => {
          const temp = tempAt(e.localX, e.localY, e.width || D, v.lo, v.hi)
          if (temp === null) return false
          frameos.remember('dragging', Date.now())
          setTo(temp)
        },
        onPointerMove: (e: any) => {
          if (!e.buttons || !frameos.recall('dragging')) return false
          const temp = tempAt(e.localX, e.localY, e.width || D, v.lo, v.hi, true)
          if (temp === null) return false
          frameos.remember('dragging', Date.now())
          setTo(temp)
        },
        onPointerUp: () => {
          if (!frameos.recall('dragging')) return false
          frameos.remember('dragging', null)
        },
      }
    : { onClick: onRing }
  const chipAction =
    mode.action === 'cancel' ? cancel
      : mode.action === 'resume' ? () => ask('resume')
      : mode.action === 'retry' ? () => ask('send')
      : undefined
  return (
    <div {...ring} className={`relative w-[${D}px] h-[${D}px]`}>
      <DialRing t={t} D={D} lo={v.lo} hi={v.hi} set={set} now={r ? r.t : null} u={u} held={v.held} />
      <div className={`absolute left-0 top-0 w-[${D}px] h-[${D}px] flex flex-col items-center justify-center gap-[${px(6)}px]`}>
        {v.inside ? (
          <div onClick={v.back || undefined} className={`flex items-center gap-[${px(4)}px] max-w-[${Math.round(D * 0.56)}px] ${t.muted}`}>
            {v.back ? <Icon name="back" size={big(18, 26)} /> : null}
            <span className={`text-[${big(19, 28)}px] font-semibold truncate`}>{v.name}</span>
          </div>
        ) : null}
        <div className={`flex items-center gap-[${px(5)}px] uppercase ${accent || t.muted}`}>
          <Icon name={look.icon} size={big(16, 24)} />
          <span className={`text-[${big(14, 22)}px] font-semibold`}>{look.label}</span>
        </div>
        <div className={`flex items-center gap-[${px(12)}px]`}>
          {small ? null : <RoundButton t={t} icon="minus" size={px(46)} onClick={() => turn(-1)} />}
          <div className={`flex justify-center w-[${big(150, 230)}px]`}>
            <BigTemp c={set} u={u} size={big(88, 130)} className={v.pending && !v.failed ? tint(t, set) : ''} />
          </div>
          {small ? null : <RoundButton t={t} icon="plus" size={px(46)} onClick={() => turn(1)} />}
        </div>
        <div className={`flex items-center gap-[${px(10)}px] text-[${big(17, 26)}px] ${t.muted}`}>
          <div className={`flex items-center gap-[${px(3)}px]`}>
            <Icon name="thermo" size={big(17, 26)} />
            <span>{r && r.t !== null ? `${degrees(r.t, u)}°` : '–'}</span>
          </div>
          {r && r.h !== null ? (
            <div className={`flex items-center gap-[${px(3)}px]`}>
              <Icon name="drop" size={big(17, 26)} />
              <span>{`${Math.round(r.h)}%`}</span>
            </div>
          ) : null}
        </div>
      </div>
      {v.inside && D >= 260 ? (
        <div className={`absolute left-0 w-[${D}px] top-[${Math.round(D * 0.83)}px] flex justify-center`}>
          <div className={`flex gap-[${big(6, 9)}px] max-w-[${Math.round(D * (mode.action === 'retry' ? 0.7 : 0.56))}px]`}>
            {mode.action === 'retry' ? <Chip t={t} icon="close" text="" size={big(14, 20)} onClick={cancel} className={t.primary} /> : null}
            {v.problem && !v.pending ? (
              <Chip t={t} icon="refresh" text={v.problem.short} size={big(14, 20)} className={t.banner} onClick={() => ask('refresh')} />
            ) : (
              <Chip t={t} icon={mode.action === 'retry' ? 'refresh' : mode.action ? 'close' : mode.icon} text={mode.chip}
                size={big(14, 20)} onClick={chipAction}
                className={mode.action === 'retry' ? t.banner : mode.action ? t.primary : t.chip} />
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function Stat({ t, z, icon, label, value }: { t: Theme; z: Sizes; icon: string; label: string; value: string }) {
  return (
    <div className={`flex flex-col gap-[${z.s(2)}px] rounded-[${z.s(16)}px] px-[${z.s(14)}px] py-[${z.s(10)}px] min-w-0 ${t.card}`}>
      <div className={`flex items-center gap-[${z.s(5)}px] ${t.muted}`}>
        <Icon name={icon} size={z.s(15)} />
        <span className={`text-[${z.s(13)}px] uppercase font-semibold truncate`}>{label}</span>
      </div>
      <span className={`text-[${z.s(26)}px] font-bold`}>{value}</span>
    </div>
  )
}

// Beside the dial (a wide panel) or under it (a tall one): the room, how it
// heats, the schedule and what to press.
// The room's details. `middle`: as tall as they are, for a column that
// centers them; otherwise they fill the space under the dial, the footer at
// its bottom.
function Details(v: RoomProps & { z: Sizes; header: boolean; compact: boolean; middle?: boolean }) {
  const { t, z, r, u } = v
  const status = statusLine(r, v.set)
  const mode = modeOf(r, v.pending, v.failed, u)
  const stats = [
    <Stat t={t} z={z} icon="thermo" label="Room" value={r && r.t !== null ? `${degrees(r.t, u)}°` : '–'} />,
    <Stat t={t} z={z} icon="drop" label="Humidity" value={r && r.h !== null ? `${Math.round(r.h)}%` : '–'} />,
  ]
  return (
    <div className={`flex flex-col min-w-0 gap-[${z.s(12)}px] ${v.middle ? '' : 'flex-1 min-h-0'}`}>
      {v.header ? <Title {...v} z={z} /> : null}
      <div className={`flex items-center gap-[${z.s(8)}px] ${r && r.heat > 0 && v.set !== null ? tint(t, v.set) : ''}`}>
        <Icon name={status.icon} size={z.s(20)} />
        <span className={`text-[${z.s(17)}px] font-semibold truncate`}>{status.text}</span>
      </div>
      {v.compact ? null : <div className={`grid grid-cols-2 gap-[${z.s(10)}px]`}>{stats}</div>}
      <div className={`flex flex-col gap-[${z.s(10)}px] rounded-[${z.s(16)}px] p-[${z.s(14)}px] ${t.card}`}>
        <div className={`flex items-center gap-[${z.s(8)}px] ${mode.action === 'retry' ? tint(t, 30) : ''}`}>
          <Icon name={mode.icon} size={z.s(20)} />
          <div className="flex flex-col flex-1 min-w-0">
            <span className={`text-[${z.s(17)}px] font-semibold ${v.compact ? 'line-clamp-2' : 'truncate'}`}>{mode.title}</span>
            {mode.sub ? <span className={`text-[${z.s(14)}px] ${v.compact || mode.action === 'retry' ? 'line-clamp-2' : 'truncate'} ${t.muted}`}>{mode.sub}</span> : null}
          </div>
        </div>
        {mode.action === 'resume' ? <Wide t={t} z={z} icon="clock" text="Back to schedule" onClick={() => ask('resume')} /> : null}
        {mode.action === 'cancel' || mode.action === 'retry' ? (
          <div className={`flex gap-[${z.s(8)}px]`}>
            <Wide t={t} z={z} icon="close" text="Cancel" onClick={cancel} plain />
            {mode.action === 'retry' ? (
              <Wide t={t} z={z} icon="refresh" text="Try again" onClick={() => ask('send')} />
            ) : (
              <Wide t={t} z={z} icon="check" text="Set now" onClick={() => ask('send')} />
            )}
          </div>
        ) : null}
      </div>
      {v.middle ? null : <div className="flex-1" />}
      {v.problem ? (
        <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] ${t.banner}`}>
          <Icon name="refresh" size={z.s(18)} />
          <span className={`flex-1 text-[${z.s(13)}px] line-clamp-3`}>{v.problem.text}</span>
        </div>
      ) : null}
      {v.footer ? <span className={`text-[${z.s(13)}px] truncate ${t.muted}`}>{v.compact ? v.footer.split(' · ')[0] : v.footer}</span> : null}
    </div>
  )
}

function Wide({ t, z, icon, text, onClick, plain }: { t: Theme; z: Sizes; icon: string; text: string; onClick: () => void; plain?: boolean }) {
  return (
    <div onClick={onClick} className={`flex flex-1 items-center justify-center gap-[${z.s(6)}px] rounded-full py-[${z.s(9)}px] px-[${z.s(12)}px] ${plain ? t.button : t.primary}`}>
      <Icon name={icon} size={z.s(18)} />
      <span className={`text-[${z.s(15)}px] font-semibold`}>{text}</span>
    </div>
  )
}

function Title(v: RoomProps & { z: Sizes }) {
  const { t, z } = v
  return (
    <div className={`flex items-center gap-[${z.s(10)}px]`}>
      {v.back ? <RoundButton t={t} icon="back" size={z.s(40)} onClick={v.back} /> : null}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.s(28)}px] font-bold truncate leading-tight`}>{v.name}</span>
        <span className={`text-[${z.s(14)}px] truncate ${t.muted}`}>{v.home}</span>
      </div>
    </div>
  )
}

function RoomView(v: RoomProps) {
  const { t, W, H } = v
  const z = sizesOf(W, H)
  if (v.round) {
    // The ring along the rim, 12 px in, everything else inside it.
    const D = Math.min(W, H) - 24
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${(W - D) >> 1}px] top-[${(H - D) >> 1}px]`}>
          <Dial {...v} D={D} inside />
        </div>
      </div>
    )
  }
  const m = z.s(20)
  if (W >= H * 1.2) {
    const D = Math.min(H - 2 * m, Math.round(W * 0.54))
    const side = W - D - 3 * m
    // The dial's open bottom holds only its end labels: what shows of it is
    // about 0.88 of its box, and that is what stands in the middle, beside
    // the details, which stand in the middle too (from the top, if they are
    // taller than the room they have).
    const top = Math.min(Math.round((H - D * 0.88) / 2), H - D)
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${m}px] top-[${top}px]`}>
          <Dial {...v} D={D} inside={false} />
        </div>
        <div className={`absolute left-[${D + 2 * m}px] top-[${m}px] w-[${side}px] h-[${H - 2 * m}px] flex flex-col`}>
          <div className="flex-1" />
          <Details {...v} z={z} header compact={side / z.k < 270} middle />
          <div className="flex-1" />
        </div>
      </div>
    )
  }
  if (H >= W * 1.2) {
    // The dial's open bottom holds only its end labels: the details start
    // there.
    const D = Math.min(W - 2 * m, Math.round(H * 0.54))
    return (
      <div className={`flex flex-col w-[${W}px] h-[${H}px] gap-[${z.s(10)}px] p-[${m}px] ${t.page}`}>
        <Title {...v} z={z} />
        <div className={`flex justify-center h-[${Math.round(D * 0.9)}px]`}>
          <Dial {...v} D={D} inside={false} />
        </div>
        <Details {...v} z={z} header={false} compact={H / z.k < 700} />
      </div>
    )
  }
  const D = Math.min(W, H) - 2 * z.s(14)
  return (
    <div className={`flex items-center justify-center w-[${W}px] h-[${H}px] ${t.page}`}>
      <Dial {...v} D={D} inside />
    </div>
  )
}

// ---------------------------------------------------------------- every room

function Tile({ t, z, id, name, r, u, big, row }: { t: Theme; z: Sizes; id: string; name: string; r: Reading | null; u: Units; big: boolean; row: boolean }) {
  const set = r ? r.set : null
  const hot = !!r && r.heat > 0 && set !== null
  if (row) {
    return (
      <div onClick={() => pick(id)} className={`flex items-center gap-[${z.s(10)}px] rounded-[${z.s(14)}px] px-[${z.s(14)}px] py-[${z.s(8)}px] ${t.card} active:opacity-80`}>
        <div className={`w-[${z.s(12)}px] h-[${z.s(12)}px] rounded-full bg-[${t.accent(set)}]`} />
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(17)}px] font-semibold truncate`}>{name}</span>
          <span className={`text-[${z.s(13)}px] truncate ${t.muted}`}>{!r ? 'Not read yet' : set === null ? 'Heating off' : `Set to ${degrees(set, u)}°`}</span>
        </div>
        {hot ? <Icon name="flame" size={z.s(18)} className={tint(t, set)} /> : r?.manual ? <Icon name="sliders" size={z.s(18)} className={t.muted} /> : null}
        <span className={`text-[${z.s(26)}px] font-bold`}>{r && r.t !== null ? `${degrees(r.t, u)}°` : '–'}</span>
      </div>
    )
  }
  return (
    <div onClick={() => pick(id)} className={`flex flex-col gap-[${z.s(6)}px] rounded-[${z.s(18)}px] p-[${z.s(14)}px] min-w-0 ${t.card} active:opacity-80`}>
      <div className={`flex items-center gap-[${z.s(6)}px]`}>
        <span className={`flex-1 text-[${z.s(17)}px] font-semibold truncate`}>{name}</span>
        {hot ? <Icon name="flame" size={z.s(18)} className={tint(t, set)} /> : r?.manual ? <Icon name="sliders" size={z.s(18)} className={t.muted} /> : null}
      </div>
      <span className={`text-[${z.s(big ? 44 : 34)}px] font-bold leading-none`}>{r && r.t !== null ? `${degrees(r.t, u)}°` : '–'}</span>
      <div className={`flex items-center gap-[${z.s(6)}px] text-[${z.s(14)}px] ${t.muted}`}>
        <div className={`w-[${z.s(10)}px] h-[${z.s(10)}px] rounded-full bg-[${t.accent(set)}]`} />
        <span className="truncate">{!r ? 'Not read yet' : set === null ? 'Heating off' : `Set to ${degrees(set, u)}°`}</span>
      </div>
    </div>
  )
}

function Rooms(v: { t: Theme; W: number; H: number; round: boolean; home: Home; rooms: Record<string, Reading>; now: number; u: Units; problem: Problem | null; footer: string; missing: string }) {
  const { t, u } = v
  const side = v.round ? insideCircle(v.W, v.H) : 0
  const W = v.round ? side : v.W
  const H = v.round ? side : v.H
  // Sized by the panel, laid out inside the circle on a round one.
  const z = sizesOf(v.W, v.H)
  const m = v.round ? 0 : z.s(18)
  const gap = z.s(v.round ? 8 : 12)
  const columns = v.round ? 1 : Math.max(1, Math.min(4, Math.floor((W - 2 * m + gap) / (z.s(200) + gap))))
  const list = v.home.rooms || []
  const ui = (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] gap-[${z.s(12)}px] p-[${m}px] ${v.round ? '' : t.page}`}>
      <div className={`flex items-end gap-[${z.s(10)}px]`}>
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(26)}px] font-bold truncate leading-tight`}>{v.home.name}</span>
          <span className={`text-[${z.s(14)}px] truncate ${t.muted}`}>{list.length ? 'Pick a room' : 'No heating in this home'}</span>
        </div>
        {v.footer && !v.round ? <span className={`text-[${z.s(13)}px] ${t.muted}`}>{v.footer.split(' · ')[0]}</span> : null}
      </div>
      {v.missing ? (
        <div className={`rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] text-[${z.s(13)}px] ${t.banner}`}>
          {`No room called “${v.missing}” in ${v.home.name}: pick one here, or change the Room setting.`}
        </div>
      ) : null}
      {v.problem ? (
        <div onClick={() => ask('refresh')} className={`rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] text-[${z.s(13)}px] line-clamp-3 ${t.banner}`}>
          {v.problem.text}
        </div>
      ) : null}
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className={`grid grid-cols-${columns} gap-[${gap}px]`}>
          {list.map((room) => (
            <Tile t={t} z={z} id={room.id} name={room.n} r={settled(v.rooms[room.id], v.now)} u={u} big={columns <= 2} row={columns === 1} />
          ))}
        </div>
      </div>
    </div>
  )
  return v.round ? <Centered t={t} W={v.W} H={v.H} side={side}>{ui}</Centered> : ui
}

// ---------------------------------------------------------------- signing in

function SignIn({ t, W, H, round, scale, auth, problem }: { t: Theme; W: number; H: number; round: boolean; scale: number; auth: Auth; problem: Problem | null }) {
  const side = round ? insideCircle(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  const z = sizesOf(W, H)
  const waiting = !!auth.device && !!auth.link
  const ended =
    auth.ended === 'denied' ? 'The sign-in was refused.'
      : auth.ended === 'signedOut' ? 'tado° signed this frame out.'
      : auth.ended === 'expired' ? 'The sign-in code ran out.'
      : ''
  const wide = w >= h * 1.2
  const qrMost = round ? Math.round(side * 0.62) : Math.round(Math.min(wide ? h * 0.62 : w * 0.5, wide ? w * 0.4 : h * 0.42))
  const words = waiting ? (
    <div className={`flex flex-col gap-[${z.s(8)}px] min-w-0 ${wide ? '' : 'items-center'}`}>
      <span className={`text-[${z.s(round ? 22 : 26)}px] font-bold ${wide ? '' : 'text-center'}`}>Sign in to tado°</span>
      {round ? null : (
        <span className={`text-[${z.s(16)}px] ${t.muted} ${wide ? '' : 'text-center'}`}>
          Scan the code with your phone, or open login.tado.com/oauth2/device and enter:
        </span>
      )}
      <a href={auth.link} className={`text-[${z.s(round ? 26 : 34)}px] font-bold ${tint(t, 21)}`}>{auth.code}</a>
      {round ? null : (
        <span className={`text-[${z.s(14)}px] ${t.muted} ${wide ? '' : 'text-center'}`}>
          Allow the frame, and this screen turns into your thermostat. The code works for 5 minutes.
        </span>
      )}
    </div>
  ) : (
    <div className={`flex flex-col gap-[${z.s(10)}px] items-center`}>
      <Icon name="thermo" size={z.s(48)} className={tint(t, 21)} />
      <span className={`text-[${z.s(24)}px] font-bold text-center`}>{ended || 'Sign in to tado°'}</span>
      <div onClick={() => ask('signIn')} className={`flex items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(20)}px] py-[${z.s(10)}px] ${t.primary}`}>
        <Icon name="refresh" size={z.s(18)} />
        <span className={`text-[${z.s(16)}px] font-semibold`}>{ended ? 'Sign in again' : 'Sign in'}</span>
      </div>
      <span className={`text-[${z.s(13)}px] text-center ${t.muted}`}>Tap, or press the knob or the Action key.</span>
    </div>
  )
  const ui = (
    <div className={`flex ${wide ? 'flex-row' : 'flex-col'} items-center justify-center w-[${w}px] h-[${h}px] gap-[${z.s(round ? 12 : 24)}px] p-[${round ? 0 : z.s(24)}px] ${round ? '' : t.page}`}>
      {waiting ? <QrCode t={t} text={auth.link || ''} most={qrMost} scale={scale} /> : null}
      <div className={`flex flex-col gap-[${z.s(10)}px] ${wide ? 'flex-1' : ''} min-w-0`}>
        {words}
        {problem ? <span className={`text-[${z.s(13)}px] rounded-[${z.s(10)}px] px-[${z.s(10)}px] py-[${z.s(6)}px] ${t.banner}`}>{problem.text}</span> : null}
      </div>
    </div>
  )
  return round ? <Centered t={t} W={W} H={H} side={side}>{ui}</Centered> : ui
}

function Trouble({ t, W, H, round, problem }: { t: Theme; W: number; H: number; round: boolean; problem: Problem }) {
  const side = round ? insideCircle(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  const z = sizesOf(w, h)
  const ui = (
    <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${z.s(14)}px] p-[${round ? 0 : z.s(24)}px] ${round ? '' : t.page}`}>
      <Icon name="offline" size={z.s(44)} />
      <span className={`text-[${z.s(18)}px] text-center`}>{problem.text}</span>
      <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(20)}px] py-[${z.s(10)}px] ${t.primary}`}>
        <Icon name="refresh" size={z.s(18)} />
        <span className={`text-[${z.s(16)}px] font-semibold`}>Try again</span>
      </div>
    </div>
  )
  return round ? <Centered t={t} W={W} H={H} side={side}>{ui}</Centered> : ui
}
