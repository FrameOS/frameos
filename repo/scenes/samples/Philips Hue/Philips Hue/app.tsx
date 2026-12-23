// @name Philips Hue
// @background #0d0c12
// @refresh 60
// The lights of a Philips Hue Bridge: every room and zone as a tile with its
// lights' own colors, and a room as a lighting app shows it: a big
// brightness bar, on and off, its scenes in their colors, whites and colors
// to pick, and each of its lights. Turn a rotary knob (or press the frame's
// next and previous keys, the arrow keys, a mouse wheel) to dim the room
// shown, press it (the Action key) to turn the room on or off, Back to go
// home. A frame with no touch and no keys does the same from the scene's
// settings: which room to show, and lights, a scene or a brightness to set
// once.
//
// The frame finds the bridge by itself (Philips' bridge finder, asked once)
// and pairs with it the bridge's own way: someone presses the round button
// on it. The key the bridge gives is the scene's secret field `pairing`.
import {
  addressOf, askForKey, beginRender, bridgeInfo, discover, keep, keptJson, keptText, readHome, readSceneLights, readScenes,
  setGroup, setLight,
} from './hue'
import type { Api, Found, Light, Problem, Reading, Scene } from './hue'
import { blendOf, colorOf, paletteOf } from './color'
import type { Look } from './color'
import {
  BridgePicture, Icon, InCircle, LevelBar, LevelRing, Swatch, Switch, deepened, fillOf, shown, sizing, squareIn, themeOf, wordsOn,
} from './ui'
import type { Sizing, Theme } from './ui'

// A brightness turned on a screen is sent once the knob has been still this
// long (or the finger lifts); on e-paper the frame gathers a turn into one
// render, and that render sends it.
const SEND_AFTER_MS = 900
// Pairing: the bridge is asked every 2 seconds for a minute on a screen.
const PAIR_EVERY_MS = 2000
const PAIR_FOR_MS = 60000
// Philips' bridge finder answers a dozen requests in some minutes.
const FIND_AGAIN_MS = 15 * 60 * 1000
// Scenes change seldom: the list is read again after half an hour.
const SCENES_EVERY_MS = 30 * 60 * 1000
const TOAST_MS = 5000

// The whites and colors a room can be set to, as the bridge takes them.
const WHITES = [
  { name: 'Warm', ct: 454 },
  { name: 'Soft', ct: 370 },
  { name: 'Neutral', ct: 250 },
  { name: 'Daylight', ct: 153 },
]
const COLORS = [
  { name: 'Red', xy: [0.675, 0.322] },
  { name: 'Orange', xy: [0.5614, 0.4156] },
  { name: 'Pink', xy: [0.4338, 0.2185] },
  { name: 'Purple', xy: [0.2725, 0.1096] },
  { name: 'Blue', xy: [0.1564, 0.0812] },
  { name: 'Green', xy: [0.2151, 0.7106] },
]

type Settings = { bridge: string; room: string; knob: boolean; step: number; cycle: number; interval: number }
const yes = (value: any) => value !== false && value !== 'false'
function settingsOf(app): Settings {
  return {
    bridge: String(app.state.bridge ?? '').trim(),
    room: String(app.state.room ?? '').trim(),
    knob: yes(app.state.knob),
    step: Math.max(1, Math.min(25, Number(app.state.step) || 5)),
    cycle: Math.max(0, Number(app.state.cycle) || 0),
    interval: Math.max(10, Number(app.state.readEvery) || 60),
  }
}

// Hue's brightness (1 to 254) as a percent, and back.
export const percentOf = (bri: number) => Math.max(1, Math.round((bri / 254) * 100))
export const briOf = (percent: number) => Math.max(1, Math.min(254, Math.round(percent * 2.54)))

// ---------------------------------------------------------------- what was asked

// What handlers and keys ask of the next render: it does it, against the
// bridge, and draws what came of it.
type Ask = { do: string; g?: string; id?: string; on?: boolean; v?: number; ct?: number; xy?: number[]; ip?: string }
const ask = (what: Ask) => {
  const queue = ((frameos.recall('ask') as any) || []) as Ask[]
  frameos.remember('ask', queue.concat([what]).slice(-8))
}
// What the last render showed, for onEvent and the handlers.
type View = { kind?: string; g?: string; level?: number; on?: boolean; knob?: boolean; step?: number; back?: boolean }
const viewNow = (): View => (frameos.recall('view') as any) || {}
// A brightness turned or dragged and not sent yet; `failed` says why the
// bridge did not take it (it stays until sent again or cancelled).
type Pending = { g: string; v: number; at: number; failed?: string }
const pendingNow = (): Pending | null => (frameos.recall('pending') as any) || null
const cancel = () => frameos.remember('pending', null)

// One step brighter (1) or dimmer (-1), from what is turned already. Below
// the first step the room is off; from off, one step up turns it on dim.
export function nudged(base: number, by: number, step: number) {
  const next = by > 0 ? Math.floor(base / step + 1e-6) * step + step : Math.ceil(base / step - 1e-6) * step - step
  return Math.max(0, Math.min(100, next))
}
function nudge(by: number) {
  const view = viewNow()
  if (view.kind !== 'room' || !view.g) return false
  const pending = pendingNow()
  const base = pending && pending.g === view.g ? pending.v : view.on ? view.level || 0 : 0
  frameos.remember('pending', { g: view.g, v: nudged(base, by, view.step || 5), at: Date.now() })
  return true
}
function setLevel(g: string, v: number) {
  frameos.remember('pending', { g, v: Math.max(0, Math.min(100, Math.round(v))), at: Date.now() })
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const view = viewNow()
  const knob = view.kind === 'room' && view.knob !== false
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (view.kind === 'setup' && (role === 'primary' || role === 'refresh')) {
      ask({ do: view.g ? 'pair' : 'find' })
      return true
    }
    if (knob && role === 'next') return nudge(1)
    if (knob && role === 'prev') return nudge(-1)
    if (knob && (role === 'primary' || role === 'refresh')) {
      ask(pendingNow() ? { do: 'send' } : { do: 'toggle', g: view.g })
      return true
    }
    return false
  }
  if (context.event === 'back') {
    if (pendingNow()) {
      cancel()
      return true
    }
    if (view.kind === 'room' && view.back) {
      ask({ do: 'home' })
      return true
    }
    return false
  }
  if (context.event === 'keyDown' && knob && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    if (key === 'ArrowUp' || key === 'ArrowRight' || key === '+' || key === '=') return nudge(1)
    if (key === 'ArrowDown' || key === 'ArrowLeft' || key === '-') return nudge(-1)
    if (key === 'Escape' && pendingNow()) {
      cancel()
      return true
    }
    return false
  }
  if (context.event === 'wheel' && knob) {
    const delta = Number(p.deltaY) || 0
    return delta ? nudge(delta < 0 ? 1 : -1) : false
  }
  return false
}

// ---------------------------------------------------------------- a room's lights

type RoomLook = {
  ids: string[]
  on: number
  total: number
  reach: number
  level: number
  colors: string[]
  full: string[]
  glow: string | null
  white: boolean
  color: boolean
}
const lookOf = (light: Light, full = false): Look => ({ m: light.m, x: light.x, y: light.y, ct: light.ct, b: full ? 254 : light.b })
export function roomLook(last: Reading, g: string): RoomLook {
  const ids = g === '0' ? Object.keys(last.lights || {}) : (last.groups[g]?.l || []).filter((id) => last.lights[id])
  const lit = ids.map((id) => last.lights[id]).filter((light) => light.on && light.r)
  const dims = lit.filter((light) => light.k !== 'p')
  const level = dims.length ? Math.round(dims.reduce((sum, light) => sum + percentOf(light.b), 0) / dims.length) : lit.length ? 100 : 0
  const kinds = ids.map((id) => last.lights[id].k)
  return {
    ids,
    on: lit.length,
    total: ids.length,
    reach: ids.filter((id) => last.lights[id].r).length,
    level,
    colors: paletteOf(lit.map((light) => colorOf(lookOf(light))), 3),
    full: paletteOf(lit.map((light) => colorOf(lookOf(light, true))), 3),
    glow: blendOf(lit.map((light) => lookOf(light, true))),
    white: kinds.some((k) => k === 'c' || k === 't'),
    color: kinds.includes('c'),
  }
}

// The scene the room's lights are in now, if one is: each light as the
// scene sets it, near enough.
export function activeScene(last: Reading, scenes: Record<string, Scene>, g: string): string {
  for (const id of Object.keys(scenes)) {
    const scene = scenes[id]
    if (scene.g !== g || !scene.s || !scene.s.length) continue
    const same = scene.s.every(([lid, on, bri, mode, a, b]) => {
      const light = last.lights[lid]
      if (!light) return true
      if (!on) return !light.on
      if (!light.on || (light.k !== 'p' && Math.abs(light.b - bri) > 3)) return false
      if (mode === 'xy' && light.m === 'xy') return Math.abs((light.x || 0) - a) < 0.015 && Math.abs((light.y || 0) - b) < 0.015
      if (mode === 'ct' && light.m === 'ct') return Math.abs((light.ct || 0) - a) <= 6
      return mode === '' || light.m === mode
    })
    if (same) return id
  }
  return ''
}

const lower = (text: string) => text.trim().toLowerCase()
function groupNamed(last: Reading, ref: string): string | null {
  if (!ref) return null
  const order = last.order || []
  return order.find((id) => id === ref) || order.find((id) => lower(last.groups[id].n) === lower(ref)) || null
}
// A scene by its name: in `g` first, then in any room or zone. "Kitchen:
// Relax" names the room too.
function sceneNamed(last: Reading, scenes: Record<string, Scene>, text: string, g: string | null): string | null {
  let name = lower(text)
  let room = g
  const colon = text.indexOf(':')
  if (colon > 0) {
    const named = groupNamed(last, text.slice(0, colon))
    if (named) {
      room = named
      name = lower(text.slice(colon + 1))
    }
  }
  const ids = Object.keys(scenes).filter((id) => lower(scenes[id].n) === name)
  return ids.find((id) => scenes[id].g === room) || (colon > 0 && room !== g ? null : ids.find((id) => last.groups[scenes[id].g]?.t === 'Room')) || ids[0] || null
}

// ---------------------------------------------------------------- words

const clock = (ms: number) => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
function problemWords(problem: Problem, where: string): string {
  if (problem.kind === 'lan')
    return `Local network access is off for this frame, so it cannot reach your Hue Bridge at ${where}. Turn on Local network access in the frame's settings.`
  if (problem.kind === 'blocked')
    return `The Hue Bridge at ${where} no longer answers over plain HTTP: its newer software asks for HTTPS with a certificate of Philips' own, which this frame cannot check.`
  if (problem.kind === 'unreachable') return `Could not reach the Hue Bridge at ${where}. Is it on, and is that still its address?`
  return `The Hue Bridge said: ${problem.detail}.`
}
// The same in a line over the lights, which stay as last read.
function briefWords(problem: Problem, where: string): string {
  if (problem.kind === 'lan') return "Local network access is off for this frame: turn it on in the frame's settings."
  if (problem.kind === 'blocked') return "The bridge's newer software refuses plain HTTP, and its HTTPS is not one this frame can check."
  if (problem.kind === 'unreachable') return `Could not reach the bridge at ${where}: the lights as they were last read.`
  return `The Hue Bridge said: ${problem.detail}.`
}
const shortWords = (problem: Problem) =>
  problem.kind === 'lan' ? 'Local network access is off' : problem.kind === 'blocked' ? 'The bridge refuses HTTP' : problem.kind === 'unreachable' ? 'Bridge not reachable' : 'The bridge said no'
function countWords(look: RoomLook) {
  if (!look.total) return 'No lights'
  const away = look.total - look.reach
  if (away === look.total) return look.total === 1 ? 'Not reachable' : `All ${look.total} not reachable`
  const lost = away ? ` · ${away} not reachable` : ''
  if (!look.on) return look.reach === 1 ? `Off${lost}` : `${away ? `${look.reach}` : `All ${look.total}`} off${lost}`
  if (look.on === look.total) return look.total === 1 ? 'On' : `All ${look.total} on`
  return `${look.on} of ${look.total} on${lost}`
}

type Toast = { text: string; at: number; bad?: boolean }
const toast = (text: string, now: number, bad = false) => frameos.remember('toast', { text, at: now, bad })

// ---------------------------------------------------------------- the render

export function get(app, context) {
  beginRender()
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const fast = app.frame.fast !== false
  const now = Date.now()
  const t = themeOf(app)
  // Clear of the glass's rounded corners (docs/scene-guide.md "Rounded
  // corners"): each screen keeps its page 0.35 of their radius from the top
  // and bottom edges and its header that far from the sides, and a row along
  // the bottom pads its ends by 0.6 of it.
  const z = sizing(W, H, context.cornerRadius || 0)
  const s = settingsOf(app)
  const asks = ((frameos.recall('ask') as any) || []) as Ask[]
  if (asks.length) frameos.remember('ask', null)
  const asked = (what: string) => asks.find((each) => each.do === what) || null

  // ------------------------------------------------ the bridge's address
  // The Bridge address setting, else what Philips' bridge finder said.
  const typed = addressOf(s.bridge)
  let found = keptJson<Found & { use?: string; name?: string; of?: string }>(app, 'found')
  const lookAgain = () => {
    found = { ...discover(now), use: found.use }
    keep('found', found)
  }
  const chosen = asked('use')
  if (!typed && chosen?.ip) {
    found = { ...found, use: chosen.ip, name: '', of: '' }
    keep('found', found)
  }
  if (!typed && (!found.at || (asked('find') && now - found.at > 60000) || (!found.bridges && now - found.at >= FIND_AGAIN_MS))) lookAgain()
  const listed = found.bridges || []
  const ip = listed.length ? (listed.some((each) => each.ip === found.use) ? found.use! : listed[0].ip) : ''
  const address = typed || (ip ? { base: `http://${ip}`, label: ip } : null)
  // A bridge the finder named that stops answering has likely moved: the
  // finder is asked again, a quarter of an hour after it last was.
  const moved = () => {
    if (!typed && found.bridges && now - found.at >= FIND_AGAIN_MS) lookAgain()
  }
  const others = typed ? [] : listed.filter((each) => each.ip !== ip).map((each) => each.ip)
  const setup = (props: Partial<SetupProps>) => {
    // `g` says there is a bridge to pair with: the Action key tries.
    frameos.remember('view', { kind: 'setup', g: address ? 'bridge' : '' })
    return <Setup t={t} z={z} W={W} H={H} round={round} fast={fast} now={now} address={address} found={found} others={others} {...props} />
  }
  if (!address) return setup({})

  // ------------------------------------------------ pairing
  let key = keptText(app, 'pairing')
  if (!key) {
    let pair = ((frameos.recall('pair') as any) || {}) as { from?: number; last?: number; why?: string }
    let problem: Problem | null = null
    // A press of the Action key, a tap, or another bridge picked: ask now,
    // and listen for another minute.
    const start = !!asked('pair') || !!chosen || !pair.from
    if (start) pair = { from: now, last: 0, why: asked('pair') || chosen ? '' : pair.why }
    const listening = now - (pair.from || 0) < PAIR_FOR_MS
    // The bridge's name, read once from its open config: it also says
    // whether the bridge answers at all.
    if (found.of !== address.base || (start && !found.name)) {
      const info = bridgeInfo(address.base)
      if (info.problem) problem = info.problem
      else {
        found = { ...found, name: info.name, of: address.base }
        keep('found', found)
      }
    }
    const due = !problem && (start || (fast && listening && now - (pair.last || 0) >= PAIR_EVERY_MS - 300))
    if (due) {
      pair.last = now
      const got = askForKey(address.base)
      if (got.key) {
        key = got.key
        keep('pairing', key)
        frameos.remember('pair', null)
        toast(`Paired with ${found.name || 'the Hue Bridge'}`, now)
      } else if (got.problem) problem = got.problem
    }
    if (!key) {
      if (problem?.kind === 'unreachable') moved()
      frameos.remember('pair', pair)
      if (fast && listening && !problem) frameos.setNextSleep(PAIR_EVERY_MS / 1000)
      return setup({ pair, problem })
    }
  }

  // ------------------------------------------------ the lights
  const api: Api = { base: address.base, key }
  let last = keptJson<Reading>(app, 'last')
  if (!last.groups) last = { at: 0, groups: {}, order: [], lights: {} }
  let problem: Problem | null = null
  let unpaired = false
  let readNow = false
  const failed = (p: Problem | undefined) => {
    if (!p) return
    if (p.kind === 'unpaired') unpaired = true
    else problem = p
    if (p.kind === 'unreachable') moved()
  }
  // When the lights were last asked for, read or not: a bridge that does not
  // answer is asked again on the interval, not at every render.
  const tried = Math.max(Number(frameos.recall('tried') || 0), last.at || 0)
  const read = () => {
    readNow = true
    frameos.remember('tried', now)
    const got = readHome(api, now)
    if (got.reading) {
      last = got.reading
      keep('last', last)
    } else failed(got.problem)
  }
  if (!last.at) read()

  // The key no longer works: the app was removed in the Hue app, or the
  // bridge was reset. Back to pairing, saying why.
  const forget = () => {
    keep('pairing', '')
    frameos.remember('pair', { from: now, last: 0, why: 'forgotten' })
    frameos.remember('pending', null)
    if (fast) frameos.setNextSleep(PAIR_EVERY_MS / 1000)
    return setup({ pair: { from: now, last: 0, why: 'forgotten' }, problem: null })
  }
  if (unpaired) return forget()

  // ------------------------------------------------ which room
  // The Room or zone setting picks one; a pick on the frame (a tile, Back)
  // stands until the setting changes. With Show each room in turn, the frame
  // shows home and each room in turn, and a pick lasts until the next turn.
  if (keptText(app, 'seen') !== s.room) {
    keep('seen', s.room)
    keep('picked', '')
  }
  if (asked('home')) {
    keep('picked', 'home')
    frameos.remember('pickedAt', now)
  }
  const tapped = asked('pick')
  if (tapped?.g) {
    keep('picked', tapped.g)
    frameos.remember('pickedAt', now)
  }
  const stopMs = s.cycle * 60000
  let picked = keptText(app, 'picked')
  if (picked && stopMs && now - Number(frameos.recall('pickedAt') || 0) >= stopMs) {
    picked = ''
    keep('picked', '')
  }
  const fixed = groupNamed(last, s.room)
  let shownId: string | null = null
  let cycled = false
  if (picked === 'home') shownId = null
  else if (picked && last.groups[picked]) shownId = picked
  else if (fixed) shownId = fixed
  else if (stopMs && last.order.length) {
    const stops = [null as string | null].concat(last.order)
    shownId = stops[Math.floor(now / stopMs) % stops.length]
    cycled = true
  }
  // Settings act on the Room setting's room, or on every light (group 0).
  const target = fixed || '0'

  // ------------------------------------------------ scenes
  let sceneBook = keptJson<{ at?: number; list?: Record<string, Scene> }>(app, 'scenes')
  let scenes = sceneBook.list || {}
  let scenesChanged = false
  const readSceneList = () => {
    const got = readScenes(api, last.groups, scenes)
    if (got.scenes) {
      scenes = got.scenes
      sceneBook = { at: now, list: scenes }
      scenesChanged = true
    } else failed(got.problem)
  }

  // ------------------------------------------------ changes
  const said: string[] = []
  let bad = false
  let changed = false
  const nameOf = (g: string) => (g === '0' ? 'All lights' : last.groups[g]?.n || 'The room')
  const result = (done: { ok: boolean; problem?: Problem }, words: string) => {
    if (done.ok) {
      changed = true
      said.push(words)
    } else if (done.problem?.kind === 'unpaired') unpaired = true
    else {
      bad = true
      said.push(`Not done: ${done.problem ? shortWords(done.problem) : words}`)
      failed(done.problem)
    }
    return done.ok
  }
  const onOf = (g: string) => (g === '0' ? Object.keys(last.lights).some((id) => last.lights[id].on) : !!last.groups[g]?.on)

  // The settings' do-it-once fields: done at this render, then emptied.
  const turn = lower(keptText(app, 'turnLights'))
  if (turn) {
    keep('turnLights', '')
    if (turn === 'on' || turn === 'off' || turn === 'toggle') {
      const on = turn === 'toggle' ? !onOf(target) : turn === 'on'
      result(setGroup(api, target, { on }), `${nameOf(target)}: ${on ? 'on' : 'off'}`)
    }
  }
  const wantLevel = keptText(app, 'setBrightness').replace('%', '').trim()
  if (wantLevel) {
    keep('setBrightness', '')
    const percent = Number(wantLevel)
    if (Number.isFinite(percent)) {
      const v = Math.max(0, Math.min(100, Math.round(percent)))
      result(setGroup(api, target, v ? { on: true, bri: briOf(v) } : { on: false }), `${nameOf(target)}: ${v ? `${v}%` : 'off'}`)
    } else {
      bad = true
      said.push(`Set brightness takes a percent, not “${wantLevel}”`)
    }
  }
  const wantScene = keptText(app, 'applyScene')
  if (wantScene) {
    keep('applyScene', '')
    if (!sceneBook.at || now - sceneBook.at > 60000) readSceneList()
    const id = sceneNamed(last, scenes, wantScene, fixed)
    if (id) result(setGroup(api, scenes[id].g, { scene: id }), `${nameOf(scenes[id].g)}: ${scenes[id].n}`)
    else if (sceneBook.at) {
      bad = true
      said.push(`No scene called “${wantScene}”`)
    }
  }

  // The knob's or the finger's brightness, once it is still.
  let pending = pendingNow()
  if (pending && pending.g !== shownId) {
    pending = null
    frameos.remember('pending', null)
  }
  const dragging = Number(frameos.recall('dragging') || 0)
  const held = dragging > 0 && now - dragging < 30000
  if (pending && (asked('send') || (!pending.failed && !held && (!fast || now - pending.at >= SEND_AFTER_MS)))) {
    const v = pending.v
    const done = setGroup(api, pending.g, v > 0 ? { on: true, bri: briOf(v) } : { on: false })
    if (done.ok) {
      changed = true
      pending = null
      frameos.remember('pending', null)
    } else if (done.problem?.kind === 'unpaired') unpaired = true
    else {
      pending = { ...pending, failed: done.problem ? shortWords(done.problem) : 'Not sent' }
      frameos.remember('pending', pending)
    }
  }

  // Taps.
  for (const each of asks) {
    const g = each.g || ''
    if (each.do === 'toggle' && g) {
      const on = !onOf(g)
      result(setGroup(api, g, { on }), `${nameOf(g)}: ${on ? 'on' : 'off'}`)
    } else if (each.do === 'level' && g && typeof each.v === 'number') {
      result(setGroup(api, g, each.v > 0 ? { on: true, bri: briOf(each.v) } : { on: false }), `${nameOf(g)}: ${each.v > 0 ? `${each.v}%` : 'off'}`)
    } else if (each.do === 'scene' && g && each.id) {
      result(setGroup(api, g, { scene: each.id }), scenes[each.id]?.n || 'Scene')
    } else if (each.do === 'ct' && g && each.ct) {
      result(setGroup(api, g, { on: true, ct: each.ct }), WHITES.find((w) => w.ct === each.ct)?.name || 'White')
    } else if (each.do === 'xy' && g && each.xy) {
      result(setGroup(api, g, { on: true, xy: each.xy }), COLORS.find((c) => c.xy[0] === each.xy![0])?.name || 'Color')
    } else if (each.do === 'light' && each.id) {
      result(setLight(api, each.id, { on: !!each.on }), `${last.lights[each.id]?.n || 'Light'}: ${each.on ? 'on' : 'off'}`)
    } else if (each.do === 'lightLevel' && each.id && typeof each.v === 'number') {
      result(setLight(api, each.id, each.v > 0 ? { on: true, bri: briOf(each.v) } : { on: false }), `${last.lights[each.id]?.n || 'Light'}: ${each.v > 0 ? `${each.v}%` : 'off'}`)
    }
  }
  if (unpaired) return forget()

  // What the bridge says now: after a change, when asked, and on the
  // scene's interval.
  const due = changed || !!asked('refresh') || now - tried >= s.interval * 1000
  if (due && !(readNow && !changed)) read()
  if (unpaired) return forget()
  if (said.length) toast(said.join(' · '), now, bad)

  // A room's scenes, and how each looks (one request a scene, read when it
  // changed): a few a render, so a room with many fills in over a few.
  let moreScenes = false
  if (shownId !== null && !problem) {
    if (!sceneBook.at || now - sceneBook.at >= SCENES_EVERY_MS || (asked('refresh') && now - sceneBook.at > 60000)) readSceneList()
    const unread = Object.keys(scenes).filter((id) => scenes[id].g === shownId && !scenes[id].c)
    const most = fast ? 6 : 16
    for (const id of unread.slice(0, most)) {
      const got = readSceneLights(api, id)
      if (!got.lights) {
        failed(got.problem)
        break
      }
      const on = got.lights.filter((light) => light[1])
      scenes = {
        ...scenes,
        [id]: {
          ...scenes[id],
          s: got.lights,
          c: paletteOf(on.map(([, , bri, mode, a, b]) => colorOf(mode === 'xy' ? { m: 'xy', x: a, y: b, b: bri } : { m: mode, ct: a, b: bri })), 3),
        },
      }
      scenesChanged = true
    }
    moreScenes = unread.length > most
    if (scenesChanged) sceneBook = { at: sceneBook.at || now, list: scenes }
  }
  if (scenesChanged) keep('scenes', sceneBook)
  if (unpaired) return forget()

  // A problem stays up until a read goes through.
  if (problem) frameos.remember('problem', problem)
  else if (readNow) frameos.remember('problem', null)
  const standing: Problem | null = problem || ((frameos.recall('problem') as any) || null)
  const kept = frameos.recall('toast') as Toast | null
  // On e-paper the note is on the picture the change made, and gone at the next.
  const note = kept && now - kept.at < (fast ? TOAST_MS : 30000) ? kept : null

  // ------------------------------------------------ when to look again
  let wake = s.interval
  if (pending && fast && !pending.failed) wake = held ? 1 : Math.max(0.2, (SEND_AFTER_MS - (now - pending.at)) / 1000 + 0.05)
  else if (moreScenes) wake = fast ? 0.3 : 1
  else {
    wake = Math.max(1, s.interval - (now - Math.max(tried, readNow ? now : 0)) / 1000)
    if (note && fast) wake = Math.min(wake, Math.max(0.5, (TOAST_MS - (now - note.at)) / 1000 + 0.1))
    if (stopMs && !picked) wake = Math.min(wake, Math.max(1, (stopMs - (now % stopMs)) / 1000 + 0.5))
  }
  frameos.setNextSleep(Math.round(wake * 10) / 10)

  if (!last.at) {
    frameos.remember('view', { kind: 'trouble' })
    return <Trouble t={t} z={z} W={W} H={H} round={round} text={standing ? problemWords(standing, address.label) : 'Could not read the lights.'} />
  }
  const bridgeName = found.name && found.of === address.base ? found.name : 'Hue Bridge'
  const banner = standing ? { short: shortWords(standing), text: briefWords(standing, address.label) } : null
  if (shownId === null) {
    frameos.remember('view', { kind: 'home' })
    return (
      <Home t={t} z={z} W={W} H={H} round={round} fast={fast} last={last} title={bridgeName} banner={banner} note={note}
        missing={s.room && !fixed ? s.room : ''} />
    )
  }
  const look = roomLook(last, shownId)
  frameos.remember('view', { kind: 'room', g: shownId, level: look.level, on: look.on > 0, knob: s.knob, step: s.step, back: !cycled || !!picked })
  return (
    <RoomView t={t} z={z} W={W} H={H} round={round} fast={fast} last={last} g={shownId} look={look} scenes={scenes}
      active={activeScene(last, scenes, shownId)} pending={pending} banner={banner} note={note} canBack={!cycled || !!picked} cycled={cycled && !picked} />
  )
}

// ---------------------------------------------------------------- pieces

type Banner = { short: string; text: string } | null

function Note({ t, z, note }: { t: Theme; z: Sizing; note: Toast | null }) {
  if (!note) return null
  return (
    <div className={`flex items-center gap-[${z.px(8)}px] rounded-full px-[${z.px(14)}px] py-[${z.px(8)}px] max-w-full ${note.bad ? t.banner : t.primary}`}>
      <Icon name={note.bad ? 'alert' : 'check'} size={z.px(17)} />
      <span className={`text-[${z.px(14)}px] font-semibold truncate`}>{note.text}</span>
    </div>
  )
}
function BannerLine({ t, z, banner, lines }: { t: Theme; z: Sizing; banner: Banner; lines: number }) {
  if (!banner) return null
  return (
    <div onClick={() => ask({ do: 'refresh' })} className={`flex items-center gap-[${z.px(8)}px] rounded-[${z.px(12)}px] px-[${z.px(12)}px] py-[${z.px(8)}px] ${t.banner}`}>
      <Icon name={/Local network/.test(banner.short) ? 'network' : 'alert'} size={z.px(18)} />
      <span className={`flex-1 text-[${z.px(13)}px] line-clamp-${lines}`}>{banner.text}</span>
      <Icon name="refresh" size={z.px(16)} />
    </div>
  )
}
function Floating({ W, H, z, children }: { W: number; H: number; z: Sizing; children: any }) {
  return <div className={`absolute left-0 w-[${W}px] top-[${H - z.px(58)}px] flex justify-center px-[${Math.max(z.px(16), Math.ceil(z.corners * 0.6))}px]`}>{children}</div>
}

// ---------------------------------------------------------------- home

function Tile({ t, z, g, name, look, kind, small }: { t: Theme; z: Sizing; g: string; name: string; look: RoomLook; kind: string; small: boolean }) {
  const lit = look.on > 0
  const colors = lit ? deepened(t, look.colors.map((c) => shown(t, c))) : []
  const ground = lit ? colors[Math.floor(colors.length / 2)] : t.ground
  const words = lit ? (t.look === 'mono' ? '#ffffff' : wordsOn(ground)) : ''
  // Color e-paper: words on white, and the lights' colors as a band, big
  // enough for its inks to read as them.
  const band = lit && t.look === 'ink'
  const face = lit && !band ? `${t.look === 'mono' ? 'bg-black' : fillOf(colors, 'r')} ${t.cardEdge} text-[${words}]` : t.card
  const sub = lit ? `${look.level}% · ${countWords(look)}` : countWords(look)
  return (
    <div onClick={() => ask({ do: 'pick', g })} className={`flex flex-col justify-between gap-[${z.px(6)}px] rounded-[${z.px(20)}px] p-[${z.px(small ? 11 : 14)}px] min-w-0 h-[${z.px(small ? 92 : 112)}px] ${face}`}>
      <div className={`flex items-center gap-[${z.px(8)}px]`}>
        <span className={`flex-1 text-[${z.px(small ? 16 : 18)}px] font-semibold truncate leading-tight`}>{name}</span>
        {kind === 'Zone' ? <span className={`text-[${z.px(11)}px] uppercase font-semibold ${lit ? '' : t.muted}`}>Zone</span> : null}
      </div>
      {band ? <div className={`h-[${z.px(small ? 12 : 16)}px] rounded-full ${fillOf(colors, 'r')}`} /> : null}
      <div className={`flex items-center gap-[${z.px(8)}px]`}>
        <span className={`flex-1 text-[${z.px(13)}px] truncate ${lit ? '' : t.muted}`}>{sub}</span>
        {look.total ? <Switch t={t} on={lit} size={z.px(small ? 24 : 28)} color={t.look === 'screen' && lit ? words : undefined} inverse={t.look === 'mono'} onClick={() => ask({ do: 'toggle', g })} /> : null}
      </div>
    </div>
  )
}

function Row({ t, z, g, name, look }: { t: Theme; z: Sizing; g: string; name: string; look: RoomLook }) {
  const lit = look.on > 0
  return (
    <div onClick={() => ask({ do: 'pick', g })} className={`flex items-center gap-[${z.px(10)}px] rounded-[${z.px(16)}px] px-[${z.px(12)}px] py-[${z.px(8)}px] ${t.card}`}>
      <Swatch t={t} colors={lit ? look.colors : []} size={z.px(26)} />
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.px(16)}px] font-semibold truncate`}>{name}</span>
        <span className={`text-[${z.px(12)}px] truncate ${t.muted}`}>{lit ? `${look.level}%` : countWords(look)}</span>
      </div>
      {look.total ? <Switch t={t} on={lit} size={z.px(24)} color={look.glow || undefined} onClick={() => ask({ do: 'toggle', g })} /> : null}
    </div>
  )
}

function Home(v: { t: Theme; z: Sizing; W: number; H: number; round: boolean; fast: boolean; last: Reading; title: string; banner: Banner; note: Toast | null; missing: string }) {
  const { t, z, last } = v
  const all = roomLook(last, '0')
  const order = last.order || []
  const rooms = order.filter((id) => last.groups[id].t === 'Room')
  const zones = order.filter((id) => last.groups[id].t === 'Zone')
  const subtitle = all.total ? (all.on ? `${all.on} of ${all.total} lights on` : `All ${all.total} lights off`) : 'No lights on this bridge'
  if (v.round) {
    const side = squareIn(v.W, v.H)
    return (
      <InCircle t={t} W={v.W} H={v.H}>
        <div className={`flex flex-col w-[${side}px] h-[${side}px] gap-[${z.px(8)}px]`}>
          <div className="flex flex-col items-center">
            <span className={`text-[${z.px(20)}px] font-bold`}>Lights</span>
            <span className={`text-[${z.px(12)}px] ${t.muted}`}>{subtitle}</span>
          </div>
          {v.banner ? <BannerLine t={t} z={z} banner={v.banner} lines={2} /> : null}
          <div className={`flex-1 min-h-0 overflow-y-auto flex flex-col gap-[${z.px(6)}px]`}>
            {order.map((id) => <Row t={t} z={z} g={id} name={last.groups[id].n} look={roomLook(last, id)} />)}
          </div>
        </div>
      </InCircle>
    )
  }
  const m = z.px(18)
  const gap = z.px(12)
  // Room for the scroll bar beside the tiles.
  const bar = z.px(12)
  const columns = Math.max(1, Math.min(4, Math.floor((v.W - 2 * m - bar + gap) / (z.px(180) + gap))))
  const small = v.H / z.k < 400
  const grid = (ids: string[]) =>
    columns === 1 ? (
      <div className={`flex flex-col gap-[${z.px(8)}px]`}>{ids.map((id) => <Row t={t} z={z} g={id} name={last.groups[id].n} look={roomLook(last, id)} />)}</div>
    ) : (
      <div className={`grid grid-cols-${columns} gap-[${gap}px]`}>
        {ids.map((id) => <Tile t={t} z={z} g={id} name={last.groups[id].n} look={roomLook(last, id)} kind={last.groups[id].t} small={small} />)}
      </div>
    )
  const heading = (text: string) => <span className={`text-[${z.px(13)}px] uppercase font-semibold ${t.muted}`}>{text}</span>
  const e = Math.max(m, Math.ceil(z.corners * 0.35))
  return (
    <div className={`relative flex flex-col w-[${v.W}px] h-[${v.H}px] gap-[${z.px(12)}px] px-[${m}px] py-[${e}px] ${t.page}`}>
      <div className={`flex items-center gap-[${z.px(12)}px] ${e > m ? `pl-[${e - m}px] ` : ''}pr-[${bar + e - m}px]`}>
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.px(28)}px] font-bold truncate leading-tight`}>{v.title}</span>
          <span className={`text-[${z.px(14)}px] truncate ${t.muted}`}>{`${subtitle} · Read ${clock(last.at)}`}</span>
        </div>
        {all.total ? (
          <div onClick={() => ask({ do: 'toggle', g: '0' })} className={`flex items-center gap-[${z.px(6)}px] rounded-full px-[${z.px(14)}px] py-[${z.px(8)}px] ${all.on ? t.primary : t.button}`}>
            <Icon name="power" size={z.px(18)} />
            <span className={`text-[${z.px(14)}px] font-semibold`}>{all.on ? 'All off' : 'All on'}</span>
          </div>
        ) : null}
      </div>
      {v.missing ? (
        <div className={`rounded-[${z.px(12)}px] px-[${z.px(12)}px] py-[${z.px(8)}px] text-[${z.px(13)}px] ${t.banner}`}>
          {`No room or zone called “${v.missing}”: pick one here, or change the Room setting.`}
        </div>
      ) : null}
      <BannerLine t={t} z={z} banner={v.banner} lines={2} />
      <div className={`flex-1 min-h-0 overflow-y-auto flex flex-col gap-[${z.px(10)}px] pr-[${bar}px]`}>
        {zones.length && rooms.length ? heading('Rooms') : null}
        {rooms.length ? grid(rooms) : null}
        {zones.length ? heading('Zones') : null}
        {zones.length ? grid(zones) : null}
        {order.length ? null : <span className={`text-[${z.px(16)}px] ${t.muted}`}>No rooms yet: make one in the Hue app, and it shows here.</span>}
      </div>
      {v.note ? <Floating W={v.W} H={v.H} z={z}><Note t={t} z={z} note={v.note} /></Floating> : null}
    </div>
  )
}

// ---------------------------------------------------------------- a room

type RoomProps = {
  t: Theme
  z: Sizing
  W: number
  H: number
  round: boolean
  fast: boolean
  last: Reading
  g: string
  look: RoomLook
  scenes: Record<string, Scene>
  active: string
  pending: Pending | null
  banner: Banner
  note: Toast | null
  canBack: boolean
  cycled: boolean
}

// The level the room shows: what is being turned, else what it is.
const levelShown = (v: RoomProps) => (v.pending ? v.pending.v : v.look.on ? v.look.level : 0)

// The big brightness bar. On a screen a finger is followed along it until it
// lifts; e-paper takes the tap alone and sends it.
function Level({ v, w, h, vertical }: { v: RoomProps; w: number; h: number; vertical: boolean }) {
  const { t, z } = v
  const level = levelShown(v)
  const r = z.px(26)
  const at = (e: any) => {
    const f = vertical ? 1 - e.localY / (e.height || h) : e.localX / (e.width || w)
    return Math.max(0, Math.min(100, Math.round(f * 100)))
  }
  const handlers = v.fast
    ? {
        onPointerDown: (e: any) => {
          frameos.remember('dragging', Date.now())
          setLevel(v.g, at(e))
        },
        onPointerMove: (e: any) => {
          if (!e.buttons || !frameos.recall('dragging')) return false
          frameos.remember('dragging', Date.now())
          setLevel(v.g, at(e))
        },
        onPointerUp: () => {
          if (!frameos.recall('dragging')) return false
          frameos.remember('dragging', null)
          ask({ do: 'send' })
        },
      }
    : { onClick: (e: any) => ask({ do: 'level', g: v.g, v: at(e) }) }
  const colors = v.look.full.length ? v.look.full : [t.accent]
  const fill = t.look === 'mono' ? '#000000' : colors[0]
  // The words sit at the bar's start, on the fill once it reaches them.
  const covered = level >= (vertical ? (z.px(62) / h) * 100 : (z.px(110) / w) * 100)
  // On color e-paper the words sit on white: dots of ink under them would
  // break them up.
  const pill = t.look === 'ink'
  const words = pill ? '#000000' : covered ? wordsOn(fill) : t.ink
  const label = v.pending?.failed ? v.pending.failed : level ? `${level}%` : 'Off'
  return (
    <div {...handlers} className={`relative w-[${w}px] h-[${h}px]`}>
      <LevelBar t={t} id="hueRoomLevel" w={w} h={h} level={level} colors={colors} vertical={vertical} radius={r} />
      <div className={`absolute left-0 ${vertical ? `w-[${w}px] top-[${h - z.px(pill ? 78 : 70)}px]` : `h-[${h}px] top-0 px-[${z.px(14)}px]`} flex items-center justify-${vertical ? 'center' : 'start'}`}>
        <div className={`flex ${vertical ? 'flex-col' : ''} items-center gap-[${z.px(6)}px] text-[${words}] ${pill ? `bg-white border-2 border-black rounded-[${z.px(14)}px] px-[${z.px(10)}px] py-[${z.px(4)}px]` : ''}`}>
          <Icon name="sun" size={z.px(vertical ? 20 : 24)} />
          <span className={`text-[${z.px(v.pending?.failed ? 14 : 22)}px] font-bold`}>{label}</span>
        </div>
      </div>
    </div>
  )
}

function Header({ v, h, inset = 0 }: { v: RoomProps; h: number; inset?: number }) {
  const { t, z, look } = v
  const group = v.last.groups[v.g]
  const lit = v.pending ? v.pending.v > 0 : look.on > 0
  const sub = v.cycled ? `${countWords(look)} · Showing each room in turn` : `${group?.t === 'Zone' ? 'Zone · ' : ''}${countWords(look)}`
  return (
    <div className={`flex items-center gap-[${z.px(10)}px] h-[${h}px]${inset > 0 ? ` px-[${inset}px]` : ''}`}>
      {v.canBack ? (
        <div onClick={() => ask({ do: 'home' })} className={`flex items-center justify-center rounded-full w-[${z.px(40)}px] h-[${z.px(40)}px] ${t.button}`}>
          <Icon name="back" size={z.px(20)} />
        </div>
      ) : null}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.px(26)}px] font-bold truncate leading-tight`}>{group?.n || 'Room'}</span>
        <span className={`text-[${z.px(13)}px] truncate ${t.muted}`}>{sub}</span>
      </div>
      {look.total ? <Switch t={t} on={lit} size={z.px(34)} color={look.glow || undefined} onClick={() => ask({ do: 'toggle', g: v.g })} /> : null}
    </div>
  )
}

function SceneCard({ t, z, g, id, scene, active, w }: { t: Theme; z: Sizing; g: string; id: string; scene: Scene; active: boolean; w: number }) {
  const colors = scene.c ? (t.look === 'mono' ? [] : deepened(t, scene.c)) : []
  const ground = colors.length ? colors[Math.floor(colors.length / 2)] : t.ground
  const words = colors.length ? wordsOn(ground) : ''
  const band = colors.length > 0 && t.look === 'ink'
  const face = colors.length && !band ? `${fillOf(colors)} ${t.cardEdge} text-[${words}]` : t.card
  return (
    <div onClick={() => ask({ do: 'scene', g, id })} className={`relative flex flex-col justify-end gap-[${z.px(6)}px] rounded-[${z.px(16)}px] p-[${z.px(10)}px] w-[${w}px] h-[${z.px(70)}px] ${face}`}>
      {band ? <div className={`h-[${z.px(14)}px] w-[${w - z.px(60)}px] rounded-full ${fillOf(colors, 'r')}`} /> : null}
      {active ? (
        <div className={`absolute top-[${z.px(8)}px] right-[${z.px(8)}px] flex items-center justify-center rounded-full w-[${z.px(22)}px] h-[${z.px(22)}px] ${t.look === 'screen' ? 'bg-white text-[#121017]' : t.primary}`}>
          <Icon name="check" size={z.px(14)} />
        </div>
      ) : null}
      <span className={`text-[${z.px(14)}px] font-semibold line-clamp-2 leading-tight`}>{scene.n}</span>
    </div>
  )
}

function Presets({ v, width }: { v: RoomProps; width: number }) {
  const { t, z, look } = v
  const size = Math.max(z.px(30), Math.min(z.px(44), Math.floor((width - 5 * z.px(10)) / 6)))
  // Black and white: the presets by their names, as no swatch tells them apart.
  const dot = (colors: string[], label: string, onClick: () => void) => t.look === 'mono' ? (
    <div onClick={onClick} className={`rounded-full border-2 border-black px-[${z.px(10)}px] py-[${z.px(5)}px] text-[${z.px(13)}px] font-semibold`}>{label}</div>
  ) : (
    <div onClick={onClick} className={`flex flex-col items-center gap-[${z.px(4)}px] w-[${size + z.px(10)}px]`}>
      <Swatch t={t} colors={colors} size={size} edge={t.look !== 'screen'} />
      <span className={`text-[${z.px(11)}px] truncate ${t.muted}`}>{label}</span>
    </div>
  )
  const heading = (text: string) => <span className={`text-[${z.px(13)}px] uppercase font-semibold ${t.muted}`}>{text}</span>
  const group = (title: string, dots: any[]) => (
    <div className={`flex flex-col gap-[${z.px(8)}px]`}>
      {heading(title)}
      <div className={`flex flex-wrap gap-[${z.px(6)}px]`}>{dots}</div>
    </div>
  )
  // Side by side where both rows fit, else one under the other.
  return (
    <div className={`flex flex-wrap gap-x-[${z.px(22)}px] gap-y-[${z.px(14)}px]`}>
      {look.white ? group('Whites', WHITES.map((w) => dot([shown(t, colorOf({ m: 'ct', ct: w.ct }))], w.name, () => ask({ do: 'ct', g: v.g, ct: w.ct })))) : null}
      {look.color
        ? group('Colors', COLORS.map((c) => dot([shown(t, colorOf({ m: 'xy', x: c.xy[0], y: c.xy[1] }))], c.name, () => ask({ do: 'xy', g: v.g, xy: c.xy }))))
        : null}
    </div>
  )
}

function LightRow({ t, z, id, light, w }: { t: Theme; z: Sizing; id: string; light: Light; w: number }) {
  const dims = light.k !== 'p'
  const barW = Math.max(z.px(60), w - z.px(130))
  if (!light.r) {
    return (
      <div className={`flex items-center gap-[${z.px(10)}px] rounded-[${z.px(14)}px] px-[${z.px(12)}px] py-[${z.px(9)}px] ${t.card}`}>
        <div className={`flex items-center justify-center w-[${z.px(26)}px] h-[${z.px(26)}px] ${t.muted}`}>
          <Icon name="cut" size={z.px(22)} />
        </div>
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.px(15)}px] font-semibold truncate ${t.muted}`}>{light.n}</span>
          <span className={`text-[${z.px(12)}px] truncate ${t.muted}`}>Not reachable: is it switched off at the wall?</span>
        </div>
      </div>
    )
  }
  const level = light.on ? (dims ? percentOf(light.b) : 100) : 0
  const color = colorOf(lookOf(light, true))
  return (
    <div className={`flex items-center gap-[${z.px(10)}px] rounded-[${z.px(14)}px] px-[${z.px(12)}px] py-[${z.px(9)}px] ${t.card}`}>
      <Swatch t={t} colors={light.on ? [colorOf(lookOf(light))] : []} size={z.px(26)} />
      <div className={`flex flex-col flex-1 min-w-0 gap-[${z.px(5)}px]`}>
        <div className={`flex items-center gap-[${z.px(6)}px]`}>
          <span className={`flex-1 text-[${z.px(15)}px] font-semibold truncate`}>{light.n}</span>
          <span className={`text-[${z.px(12)}px] ${t.muted}`}>{light.on ? (dims ? `${level}%` : 'On') : 'Off'}</span>
        </div>
        {dims ? (
          <div onClick={(e: any) => ask({ do: 'lightLevel', id, v: Math.max(1, Math.min(100, Math.round((e.localX / (e.width || barW)) * 100))) })}
            className={`py-[${z.px(3)}px]`}>
            <LevelBar t={t} id={`hueLight${id}`} w={barW} h={z.px(8)} level={level} colors={[color]} vertical={false} radius={z.px(4)} />
          </div>
        ) : null}
      </div>
      <Switch t={t} on={light.on} size={z.px(24)} color={light.on ? color : undefined} onClick={() => ask({ do: 'light', id, on: !light.on })} />
    </div>
  )
}

// The room's scenes, whites and colors and lights, one under the other.
function Sections({ v, width }: { v: RoomProps; width: number }) {
  const { t, z, last } = v
  const sceneIds = Object.keys(v.scenes)
    .filter((id) => v.scenes[id].g === v.g)
    .sort((a, b) => (v.scenes[a].n < v.scenes[b].n ? -1 : v.scenes[a].n > v.scenes[b].n ? 1 : 0))
  const gap = z.px(8)
  const columns = Math.max(2, Math.min(5, Math.floor((width + gap) / (z.px(118) + gap))))
  const cardW = Math.floor((width - gap * (columns - 1)) / columns)
  const heading = (text: string) => <span className={`text-[${z.px(13)}px] uppercase font-semibold ${t.muted}`}>{text}</span>
  return (
    <div className={`flex flex-col gap-[${z.px(14)}px] w-[${width}px]`}>
      {heading('Scenes')}
      {sceneIds.length ? (
        <div className={`flex flex-wrap gap-[${gap}px]`}>
          {sceneIds.map((id) => <SceneCard t={t} z={z} g={v.g} id={id} scene={v.scenes[id]} active={id === v.active} w={cardW} />)}
        </div>
      ) : (
        <span className={`text-[${z.px(14)}px] ${t.muted}`}>No scenes for this room yet: make one in the Hue app.</span>
      )}
      <Presets v={v} width={width} />
      {v.look.ids.length ? heading('Lights') : null}
      <div className={`flex flex-col gap-[${z.px(6)}px]`}>
        {v.look.ids.map((id) => <LightRow t={t} z={z} id={id} light={last.lights[id]} w={width} />)}
      </div>
    </div>
  )
}

function RoomView(v: RoomProps) {
  const { t, z, W, H } = v
  if (v.round) return <RoundRoom {...v} />
  const m = z.px(18)
  const gap = z.px(14)
  const head = z.px(50)
  // Room for the scroll bar beside what scrolls.
  const bar = z.px(12)
  const e = Math.max(m, Math.ceil(z.corners * 0.35))
  if (W >= H * 1.15) {
    const barW = Math.max(z.px(96), Math.min(z.px(168), Math.round(W * 0.22)))
    const barH = H - 2 * e - head - gap
    const side = W - 2 * m - barW - gap
    return (
      <div className={`relative flex flex-col w-[${W}px] h-[${H}px] gap-[${gap}px] px-[${m}px] py-[${e}px] ${t.page}`}>
        <Header v={v} h={head} inset={e - m} />
        <div className={`flex gap-[${gap}px] h-[${barH}px]`}>
          <Level v={v} w={barW} h={barH} vertical />
          <div className={`flex flex-col gap-[${z.px(10)}px] w-[${side}px] h-[${barH}px]`}>
            <BannerLine t={t} z={z} banner={v.banner} lines={2} />
            <div className="flex-1 min-h-0 overflow-y-auto">
              <Sections v={v} width={side - bar} />
            </div>
          </div>
        </div>
        {v.note ? <Floating W={W} H={H} z={z}><Note t={t} z={z} note={v.note} /></Floating> : null}
      </div>
    )
  }
  const inner = W - 2 * m
  return (
    <div className={`relative flex flex-col w-[${W}px] h-[${H}px] gap-[${gap}px] px-[${m}px] py-[${e}px] ${t.page}`}>
      <Header v={v} h={head} inset={e - m} />
      <Level v={v} w={inner} h={z.px(H >= W * 1.3 ? 84 : 68)} vertical={false} />
      <BannerLine t={t} z={z} banner={v.banner} lines={2} />
      <div className="flex-1 min-h-0 overflow-y-auto">
        <Sections v={v} width={inner - bar} />
      </div>
      {v.note ? <Floating W={W} H={H} z={z}><Note t={t} z={z} note={v.note} /></Floating> : null}
    </div>
  )
}

// A round panel: the ring is the brightness (a tap on it sets it, a finger
// follows it on a screen), the room in its middle, its first scenes under.
function RoundRoom(v: RoomProps) {
  const { t, z, W, H, look } = v
  const D = Math.min(W, H)
  const width = Math.max(10, Math.round(D * 0.06))
  const level = levelShown(v)
  const glow = look.glow || t.accent
  const at = (e: any) => {
    const c = D / 2
    const dx = e.localX - c
    const dy = e.localY - c
    if (Math.sqrt(dx * dx + dy * dy) < c - width * 2.6) return null
    const turn = ((Math.atan2(dx, -dy) / (2 * Math.PI)) + 1) % 1
    return Math.max(1, Math.min(100, Math.round(turn * 100)))
  }
  const ring = v.fast
    ? {
        onPointerDown: (e: any) => {
          const level = at(e)
          if (level === null) return false
          frameos.remember('dragging', Date.now())
          setLevel(v.g, level)
        },
        onPointerMove: (e: any) => {
          if (!e.buttons || !frameos.recall('dragging')) return false
          const level = at(e)
          if (level === null) return false
          frameos.remember('dragging', Date.now())
          setLevel(v.g, level)
        },
        onPointerUp: () => {
          if (!frameos.recall('dragging')) return false
          frameos.remember('dragging', null)
          ask({ do: 'send' })
        },
      }
    : {
        onClick: (e: any) => {
          const level = at(e)
          if (level !== null) ask({ do: 'level', g: v.g, v: level })
        },
      }
  const sceneIds = Object.keys(v.scenes).filter((id) => v.scenes[id].g === v.g && v.scenes[id].c).slice(0, 3)
  const group = v.last.groups[v.g]
  const lit = level > 0
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div {...ring} className={`absolute left-[${(W - D) >> 1}px] top-[${(H - D) >> 1}px] w-[${D}px] h-[${D}px]`}>
        <LevelRing t={t} D={D} level={level} color={glow} width={width} />
        <div className={`absolute left-0 top-0 w-[${D}px] h-[${D}px] flex flex-col items-center justify-center gap-[${z.px(8)}px]`}>
          <div onClick={v.canBack ? () => ask({ do: 'home' }) : undefined} className={`flex items-center gap-[${z.px(4)}px] max-w-[${Math.round(D * 0.6)}px] ${t.muted}`}>
            {v.canBack ? <Icon name="back" size={z.px(18)} /> : null}
            <span className={`text-[${z.px(19)}px] font-semibold truncate`}>{group?.n || 'Room'}</span>
          </div>
          <span className={`text-[${z.px(64)}px] font-bold leading-none`}>{v.pending?.failed ? '!' : lit ? `${level}%` : 'Off'}</span>
          <span className={`text-[${z.px(14)}px] ${t.muted} max-w-[${Math.round(D * 0.6)}px] truncate`}>{v.pending?.failed || countWords(look)}</span>
          <div onClick={() => ask({ do: 'toggle', g: v.g })}
            className={`flex items-center justify-center rounded-full w-[${z.px(54)}px] h-[${z.px(54)}px] ${lit ? (t.look === 'screen' ? `bg-[${glow}] text-[${wordsOn(glow)}]` : t.primary) : t.button}`}>
            <Icon name="power" size={z.px(26)} />
          </div>
          {sceneIds.length ? (
            <div className={`flex gap-[${z.px(10)}px] pt-[${z.px(4)}px]`}>
              {sceneIds.map((id) => (
                <div onClick={() => ask({ do: 'scene', g: v.g, id })} className={`flex flex-col items-center gap-[${z.px(3)}px] w-[${z.px(80)}px]`}>
                  <Swatch t={t} colors={v.scenes[id].c || []} size={z.px(30)} edge={id === v.active} />
                  <span className={`text-[${z.px(11)}px] truncate max-w-[${z.px(80)}px] ${t.muted}`}>{v.scenes[id].n}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {v.note ? <Floating W={W} H={H - z.px(30)} z={z}><Note t={t} z={z} note={v.note} /></Floating> : null}
    </div>
  )
}

// ---------------------------------------------------------------- setting up

type SetupProps = {
  t: Theme
  z: Sizing
  W: number
  H: number
  round: boolean
  fast: boolean
  now: number
  address: { base: string; label: string } | null
  found: Found & { use?: string; name?: string; of?: string }
  others: string[]
  pair: { from?: number; last?: number; why?: string }
  problem: Problem | null
}

function Step({ t, z, n, state, title, text, onClick }: { t: Theme; z: Sizing; n: number; state: 'done' | 'now' | 'later'; title: string; text: string; onClick?: () => void }) {
  const mark = state === 'done' ? t.primary : state === 'now' ? (t.look === 'screen' ? `bg-[${t.accent}] text-[#121017]` : t.primary) : t.button
  return (
    <div onClick={onClick} className={`flex items-start gap-[${z.px(12)}px] ${state === 'later' && t.look === 'screen' ? 'opacity-70' : ''}`}>
      <div className={`flex items-center justify-center rounded-full w-[${z.px(30)}px] h-[${z.px(30)}px] ${mark}`}>
        {state === 'done' ? <Icon name="check" size={z.px(17)} /> : <span className={`text-[${z.px(15)}px] font-bold`}>{String(n)}</span>}
      </div>
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.px(17)}px] font-semibold leading-tight`}>{title}</span>
        {text ? <span className={`text-[${z.px(13)}px] ${t.muted}`}>{text}</span> : null}
      </div>
    </div>
  )
}

function Setup(v: SetupProps) {
  const { t, z, W, H, address, found } = v
  const pair = v.pair || {}
  const left = Math.max(0, Math.ceil((PAIR_FOR_MS - (v.now - (pair.from || 0))) / 1000))
  const listening = v.fast && !!address && !v.problem && left > 0 && !!pair.from
  const where = address ? address.label : ''
  let title = 'Connect your Hue Bridge'
  let lead = ''
  if (pair.why === 'forgotten') lead = 'The bridge no longer knows this frame (it was removed in the Hue app, or the bridge was reset). Pair it again:'
  const findText = found.problem
    ? `${found.problem} Or type the bridge's address in the scene's Bridge address setting.`
    : found.none
      ? "No Hue Bridge was found on this frame's network. Type its address in the scene's Bridge address setting (Hue app: Settings, Bridges, the i beside it)."
      : 'Looking for it on your network.'
  const problemText = v.problem ? problemWords(v.problem, where) : ''
  // The bridge answered (its open config): the first step is done.
  const reached = !!address && found.of === address.base && !v.problem
  const steps = [
    reached
      ? { state: 'done' as const, title: `Found ${found.name || 'your bridge'}`, text: `At ${where}` }
      : address
        ? { state: 'now' as const, title: 'Your Hue Bridge', text: `At ${where}` }
        : { state: 'now' as const, title: 'Find your Hue Bridge', text: findText },
    {
      state: address ? ('now' as const) : ('later' as const),
      title: 'Press the round button on your Hue Bridge',
      text: 'The big button on top of it. The bridge then lets this frame in for 30 seconds.',
    },
    {
      state: 'later' as const,
      title: listening ? `Listening for ${left} s` : 'Then tap here, or press the Action key',
      text: listening
        ? 'The frame asks the bridge every 2 seconds, and shows your lights once it says yes.'
        : address && v.fast
          ? 'The frame then listens for another minute.'
          : 'Within 30 seconds of pressing the button.',
      onClick: address ? () => ask({ do: 'pair' }) : undefined,
    },
  ]
  const button = address
    ? { text: listening ? 'I pressed it' : 'Try now', icon: 'refresh', onClick: () => ask({ do: 'pair' }) }
    : { text: 'Look again', icon: 'search', onClick: () => ask({ do: 'find' }) }
  // The buttons end the page: a row along its bottom edge, whose ends keep
  // clear of the glass's rounded corners.
  const ends = v.round ? 0 : Math.max(0, Math.ceil(z.corners * 0.6) - z.px(24))
  const extra = (
    <div className={`flex flex-col gap-[${z.px(10)}px]`}>
      {problemText ? (
        <div className={`flex items-start gap-[${z.px(8)}px] rounded-[${z.px(12)}px] px-[${z.px(12)}px] py-[${z.px(9)}px] ${t.banner}`}>
          <Icon name={v.problem!.kind === 'lan' ? 'network' : v.problem!.kind === 'blocked' ? 'lock' : 'alert'} size={z.px(18)} />
          <span className={`flex-1 text-[${z.px(13)}px] line-clamp-4`}>{problemText}</span>
        </div>
      ) : null}
      <div className={`flex flex-wrap items-center gap-[${z.px(8)}px]${ends > 0 ? ` px-[${ends}px]` : ''}`}>
        <div onClick={button.onClick} className={`flex items-center gap-[${z.px(8)}px] rounded-full px-[${z.px(18)}px] py-[${z.px(9)}px] ${t.primary}`}>
          <Icon name={button.icon} size={z.px(17)} />
          <span className={`text-[${z.px(15)}px] font-semibold`}>{button.text}</span>
        </div>
        {(v.others || []).map((ip) => (
          <div onClick={() => ask({ do: 'use', ip })} className={`flex items-center gap-[${z.px(6)}px] rounded-full px-[${z.px(14)}px] py-[${z.px(8)}px] ${t.button}`}>
            <span className={`text-[${z.px(13)}px] font-semibold`}>{`Use ${ip}`}</span>
          </div>
        ))}
      </div>
    </div>
  )
  const lanNote = v.problem?.kind === 'lan' ? '' : "On a frame managed by FrameOS Cloud, turn on Local network access in the frame's settings."
  if (v.round) {
    const side = squareIn(W, H)
    return (
      <InCircle t={t} W={W} H={H}>
        <div className={`flex flex-col items-center justify-center w-[${side}px] h-[${side}px] gap-[${z.px(8)}px]`}>
          <BridgePicture t={t} size={Math.round(side * 0.42)} calling={!!address} />
          <span className={`text-[${z.px(18)}px] font-bold text-center leading-tight`}>{address ? 'Press the round button on your Hue Bridge' : title}</span>
          <span className={`text-[${z.px(13)}px] text-center ${t.muted} line-clamp-3`}>
            {problemText || (address ? (listening ? `Listening for ${left} s` : 'Then tap here, or press the Action key') : findText)}
          </span>
          <div onClick={button.onClick} className={`flex items-center gap-[${z.px(6)}px] rounded-full px-[${z.px(16)}px] py-[${z.px(7)}px] ${t.primary}`}>
            <Icon name={button.icon} size={z.px(15)} />
            <span className={`text-[${z.px(14)}px] font-semibold`}>{button.text}</span>
          </div>
        </div>
      </InCircle>
    )
  }
  const m = z.px(24)
  const wide = W >= H * 1.2
  const stepsUi = (
    <div className={`flex flex-col gap-[${z.px(14)}px]`}>
      {steps.map((step, i) => <Step t={t} z={z} n={i + 1} state={step.state} title={step.title} text={step.text} onClick={step.onClick} />)}
    </div>
  )
  const heading = (
    <div className={`flex flex-col gap-[${z.px(4)}px]`}>
      <span className={`text-[${z.px(28)}px] font-bold leading-tight`}>{title}</span>
      <span className={`text-[${z.px(14)}px] ${t.muted}`}>{lead || 'Your lights on this frame, paired with a press of a button: no account, no password.'}</span>
    </div>
  )
  const picture = Math.round(wide ? Math.min(H * 0.62, W * 0.34) : Math.min(W * 0.5, H * 0.26))
  if (wide) {
    return (
      <div className={`flex items-center w-[${W}px] h-[${H}px] gap-[${z.px(28)}px] p-[${m}px] ${t.page}`}>
        <div className={`flex flex-col items-center gap-[${z.px(10)}px] w-[${picture}px]`}>
          <BridgePicture t={t} size={picture} calling={!!address} />
        </div>
        <div className={`flex flex-col flex-1 min-w-0 gap-[${z.px(16)}px]`}>
          {heading}
          {stepsUi}
          {extra}
          {lanNote && H / z.k >= 420 ? <span className={`text-[${z.px(12)}px] ${t.muted}`}>{lanNote}</span> : null}
        </div>
      </div>
    )
  }
  return (
    <div className={`flex flex-col items-center w-[${W}px] h-[${H}px] gap-[${z.px(14)}px] p-[${m}px] ${t.page}`}>
      <BridgePicture t={t} size={picture} calling={!!address} />
      <div className={`flex flex-col w-full gap-[${z.px(14)}px]`}>
        {heading}
        {stepsUi}
        {extra}
        {lanNote && H >= W * 1.3 ? <span className={`text-[${z.px(12)}px] ${t.muted}`}>{lanNote}</span> : null}
      </div>
    </div>
  )
}

function Trouble({ t, z, W, H, round, text }: { t: Theme; z: Sizing; W: number; H: number; round: boolean; text: string }) {
  const side = round ? squareIn(W, H) : 0
  const ui = (
    <div className={`flex flex-col items-center justify-center w-[${round ? side : W}px] h-[${round ? side : H}px] gap-[${z.px(14)}px] p-[${round ? 0 : z.px(28)}px] ${round ? '' : t.page}`}>
      <Icon name="alert" size={z.px(44)} />
      <span className={`text-[${z.px(18)}px] text-center`}>{text}</span>
      <div onClick={() => ask({ do: 'refresh' })} className={`flex items-center gap-[${z.px(8)}px] rounded-full px-[${z.px(20)}px] py-[${z.px(10)}px] ${t.primary}`}>
        <Icon name="refresh" size={z.px(18)} />
        <span className={`text-[${z.px(16)}px] font-semibold`}>Try again</span>
      </div>
    </div>
  )
  return round ? <InCircle t={t} W={W} H={H}>{ui}</InCircle> : ui
}
