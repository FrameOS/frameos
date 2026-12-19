// @name Home Assistant thermostat
// @background #0b1222
// @refresh 120
// Any thermostat Home Assistant knows (Nest, ecobee, Netatmo, Z-Wave, a
// generic_thermostat, tado through Home Assistant...) on the frame. The panel
// is the thermometer: filled up to where the room is, warm while it heats and
// cool while it cools, with a line for what it is set to. Turn a rotary knob,
// press the frame's next and previous keys or the arrow keys, tap or drag on
// the scale to set it; with a range (heat/cool) the knob's press, or a tap
// near a line, picks which end turns. Modes, presets and fan speeds are a tap
// away, and every one of them can also be set from the scene's settings, for
// a frame with nothing to press.
//
// The address and the access token are the FrameOS account's Home Assistant
// settings (ha.ts). Home Assistant is usually on the home network and has no
// request limit, so the scene reads the thermostat it shows every couple of
// minutes, one small request, and keeps it on the frame's disk.
import { callClimate, listClimates, originOf, readClimate, readUnit, serverOf } from './ha'
import type { Climate, Problem, Server, Tile } from './ha'
import { Field, Icon, Pill, Qr, clockAt, decimalsFor, roomText, scaleFor, shown, sizesFor, squareIn, themeFor, valueAt } from './ui'
import type { Mark, Scale, Sizes, Theme } from './ui'

// A change waits this long for the knob to stop (or the finger to lift) on a
// screen. On e-paper the frame gathers a turn into one render, which sends it.
const SEND_AFTER_MS = 2500
// A change Home Assistant took without saying the thermostat moved is read
// again this soon, and shown as sent for this long at most.
const CHECK_AFTER_MS = 5000
const SENT_HOLD_MS = 90000
const NOTE_MS = 120000
// The list of thermostats, kept for the area names while one is shown.
const LIST_KEEP_MS = 6 * 3600 * 1000
const UNIT_KEEP_MS = 7 * 24 * 3600 * 1000

// ---------------------------------------------------------------- kept values

// What this render wrote: frameos.setState shows in app.state at the next
// render, so within one the newest value is read from here.
let wrote: Record<string, any> = {}
function stateOf(app, key: string) {
  return key in wrote ? wrote[key] : app.state[key]
}
function textOf(app, key: string) {
  const value = stateOf(app, key)
  return value === null || value === undefined ? '' : String(value).trim()
}
function jsonOf<T>(app, key: string): T | null {
  let value = stateOf(app, key)
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (e) {
      value = null
    }
  }
  return value && typeof value === 'object' ? (value as T) : null
}
function save(key: string, value: any) {
  wrote[key] = value
  frameos.setState(key, value)
}

type Settings = { entity: string; cycle: number; knob: boolean; gapMs: number }
function settingsOf(app): Settings {
  const knob = app.state.knob
  return {
    entity: String(app.state.entity ?? '').trim(),
    cycle: Math.max(0, Number(app.state.cycle) || 0),
    knob: knob !== false && knob !== 'false',
    gapMs: Math.max(30, Number(app.state.readEvery) || 120) * 1000,
  }
}

// ---------------------------------------------------------------- words

const MODES: Record<string, string> = {
  off: 'Off', heat: 'Heat', cool: 'Cool', heat_cool: 'Heat/Cool', auto: 'Auto', dry: 'Dry', fan_only: 'Fan only',
}
const ACTIONS: Record<string, string> = {
  heating: 'Heating', preheating: 'Preheating', defrosting: 'Defrosting', cooling: 'Cooling', drying: 'Drying',
  fan: 'Fan running', idle: 'Idle', off: 'Off',
}
// "on_low" as "On low".
export function wordsOf(value: string) {
  const text = String(value || '').replace(/[_-]+/g, ' ').trim()
  return text ? text[0].toUpperCase() + text.slice(1) : ''
}
export const modeWord = (mode: string) => MODES[mode] || wordsOf(mode)
const modeIcon = (mode: string) => (MODES[mode] ? mode : mode === 'unavailable' || mode === 'unknown' ? 'offline' : 'auto')

// What the fill shows: the work being done, else the kind of mode, calm.
export function familyOf(mode: string, action: string): { family: string; busy: boolean } {
  if (action === 'heating' || action === 'preheating' || action === 'defrosting') return { family: 'heat', busy: true }
  if (action === 'cooling') return { family: 'cool', busy: true }
  if (action === 'drying') return { family: 'dry', busy: true }
  if (action === 'fan') return { family: 'fan', busy: true }
  const calm: Record<string, string> = { heat: 'heat', cool: 'cool', heat_cool: 'range', auto: 'auto', dry: 'dry', fan_only: 'fan' }
  return { family: calm[mode] || 'off', busy: false }
}

// ---------------------------------------------------------------- set points

// What the knob sets: one temperature, a range (heat to, cool to), or
// nothing (off, unavailable, a fan with no set point).
export function kindOf(c: Climate): 'one' | 'range' | 'none' {
  if (c.mode === 'off' || c.mode === 'unavailable' || c.mode === 'unknown') return 'none'
  if (c.lo !== null && c.hi !== null) return 'range'
  return c.one !== null ? 'one' : 'none'
}
// Home Assistant's own default when a thermostat states no step.
export const stepOf = (c: Climate, unit: string) => (c.step > 0 ? c.step : unit === '°F' ? 1 : 0.5)
// The least room kept between the ends of a range.
const gapOf = (unit: string) => (unit === '°F' ? 2 : 1)
const hundredths = (n: number) => Math.round(n * 100) / 100
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n))

// One step warmer (by > 0) or cooler, onto the step's grid first.
export function stepped(value: number, by: number, step: number, min: number, max: number) {
  const grid = value / step
  const k = by > 0 ? Math.floor(grid + 1e-6) + by : Math.ceil(grid - 1e-6) + by
  return clamp(hundredths(k * step), min, max)
}
// A range with one end moved: the other end is pushed along to keep the gap.
export function movedRange(lo: number, hi: number, end: string, by: number, v: { step: number; min: number; max: number; gap: number }) {
  if (end === 'hi') {
    const next = stepped(hi, by, v.step, v.min + v.gap, v.max)
    return { lo: next - lo < v.gap ? Math.max(v.min, hundredths(next - v.gap)) : lo, hi: next }
  }
  const next = stepped(lo, by, v.step, v.min, v.max - v.gap)
  return { lo: next, hi: hi - next < v.gap ? Math.min(v.max, hundredths(next + v.gap)) : hi }
}
const snapped = (value: number, step: number, min: number, max: number) => clamp(hundredths(Math.round(value / step) * step), min, max)

// "21.5", "21,5°", "19-24", "19 to 24": one temperature or a range.
export function parseTarget(text: string): { one?: number; lo?: number; hi?: number } | null {
  const numbers = String(text || '').replace(/,(\d)/g, '.$1').match(/-?\d+(?:\.\d+)?/g)
  if (!numbers) return null
  const values = numbers.map(Number)
  if (values.length === 1) return { one: values[0] }
  // "19-24": the dash is a separator, not a minus.
  const two = String(text).match(/(\d+(?:[.,]\d+)?)\s*(?:-|–|to|\.\.)\s*(\d+(?:[.,]\d+)?)/)
  if (two) {
    const a = Number(two[1].replace(',', '.'))
    const b = Number(two[2].replace(',', '.'))
    return { lo: Math.min(a, b), hi: Math.max(a, b) }
  }
  return null
}

// A choice named in the settings, matched to one Home Assistant offers:
// "eco", "Eco", "on low" for "on_low".
export function matchChoice(wanted: string, offered: string[]) {
  const plain = (text: string) => String(text).toLowerCase().replace(/[\s_-]+/g, ' ').trim()
  const want = plain(wanted)
  return offered.find((each) => plain(each) === want) || ''
}

// ---------------------------------------------------------------- what the knob and taps change

// What the last render showed, for onEvent and the handlers.
type View = {
  page?: 'setup' | 'trouble' | 'list' | 'sheet' | 'thermostat'
  id?: string
  kind?: 'one' | 'range' | 'none'
  one?: number | null
  lo?: number | null
  hi?: number | null
  step?: number
  min?: number
  max?: number
  gap?: number
  knob?: boolean
  back?: boolean
}
// A change not sent yet. `failed` says why Home Assistant did not take it: it
// stays on the screen until it is sent again or cancelled.
type Pending = { id: string; one?: number; lo?: number; hi?: number; at: number; failed?: string }
// A change Home Assistant took, shown until the thermostat says so.
type Sent = { id: string; v: Record<string, any>; at: number; next: number }

const viewNow = (): View => (frameos.recall('view') as any) || {}
const pendingNow = (): Pending | null => (frameos.recall('pending') as any) || null
const ask = (what: string) => frameos.remember('ask', what)
function endNow(view: View) {
  const end = String(frameos.recall('end') || '')
  return end === 'lo' || end === 'hi' ? end : 'lo'
}
const limitsOf = (view: View) => ({ step: view.step || 0.5, min: view.min ?? 7, max: view.max ?? 35, gap: view.gap || 1 })

function turn(by: number) {
  const view = viewNow()
  if (view.page !== 'thermostat' || !view.id || !view.kind || view.kind === 'none') return false
  const old = pendingNow()
  const base = old && old.id === view.id ? old : null
  const v = limitsOf(view)
  if (view.kind === 'one') {
    const from = base?.one ?? view.one
    if (typeof from !== 'number') return false
    frameos.remember('pending', { id: view.id, one: stepped(from, by, v.step, v.min, v.max), at: Date.now() })
    return true
  }
  const lo = base?.lo ?? view.lo
  const hi = base?.hi ?? view.hi
  if (typeof lo !== 'number' || typeof hi !== 'number') return false
  frameos.remember('pending', { id: view.id, ...movedRange(lo, hi, endNow(view), by, v), at: Date.now() })
  return true
}

// A tap or a finger on the scale: the line goes where it is.
function setAt(value: number, end: string, phase: string) {
  const view = viewNow()
  if (view.page !== 'thermostat' || !view.id || !view.kind || view.kind === 'none') return false
  if (phase === 'up') {
    frameos.remember('dragging', null)
    return
  }
  if (phase === 'move' && !frameos.recall('dragging')) return false
  if (phase === 'down') frameos.remember('dragging', Date.now())
  if (phase === 'move') frameos.remember('dragging', Date.now())
  const v = limitsOf(view)
  if (view.kind === 'one') {
    frameos.remember('pending', { id: view.id, one: snapped(value, v.step, v.min, v.max), at: Date.now() })
    return
  }
  const which = end === 'lo' || end === 'hi' ? end : endNow(view)
  frameos.remember('end', which)
  const old = pendingNow()
  const base = old && old.id === view.id ? old : view
  let lo = Number(base.lo)
  let hi = Number(base.hi)
  if (which === 'lo') {
    lo = snapped(value, v.step, v.min, v.max - v.gap)
    if (hi - lo < v.gap) hi = Math.min(v.max, hundredths(lo + v.gap))
  } else {
    hi = snapped(value, v.step, v.min + v.gap, v.max)
    if (hi - lo < v.gap) lo = Math.max(v.min, hundredths(hi - v.gap))
  }
  frameos.remember('pending', { id: view.id, lo, hi, at: Date.now() })
}

const cancel = () => frameos.remember('pending', null)
function pick(id: string) {
  frameos.remember('picked', id)
  frameos.setState('picked', id)
  frameos.remember('pending', null)
  frameos.remember('sheet', null)
}
// Back to every thermostat, chosen on the frame.
const toList = () => pick('*')
const openSheet = (which: string) => frameos.remember('sheet', which)
const closeSheet = () => frameos.remember('sheet', null)

function goBack(view: View) {
  if (frameos.recall('sheet')) {
    closeSheet()
    return true
  }
  if (pendingNow()) {
    cancel()
    return true
  }
  if (view.back) {
    // From a thermostat to the list; from the list to what the settings say.
    pick(view.page === 'list' ? '' : '*')
    return true
  }
  return false
}

// Pressing the knob: a refused change is tried again; on a range the other
// end turns; a change waiting goes now; otherwise the thermostat is read
// again.
function press(view: View) {
  const pending = pendingNow()
  const mine = !!pending && pending.id === view.id
  if (mine && pending!.failed) ask('send')
  else if (view.kind === 'range') frameos.remember('end', endNow(view) === 'lo' ? 'hi' : 'lo')
  else if (mine) ask('send')
  else ask('refresh')
  return true
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const view = viewNow()
  const knob = view.page === 'thermostat' && view.knob !== false
  const turns = knob && !!view.kind && view.kind !== 'none'
  if (context.event === 'button') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (role === 'next' || role === 'prev') return turns ? turn(role === 'next' ? 1 : -1) : false
    if (role === 'primary' || role === 'secondary' || role === 'refresh') {
      if (view.page === 'setup' || view.page === 'trouble') {
        ask('refresh')
        return true
      }
      return knob ? press(view) : false
    }
    return false
  }
  if (context.event === 'back') return goBack(view)
  if (context.event === 'keyDown' && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    if (key === 'Escape') return goBack(view)
    if (!turns) return false
    if (key === 'ArrowUp' || key === 'ArrowRight' || key === '+' || key === '=') return turn(1)
    if (key === 'ArrowDown' || key === 'ArrowLeft' || key === '-') return turn(-1)
    return false
  }
  if (context.event === 'wheel' && turns) {
    const delta = Number(p.deltaY) || 0
    return delta ? turn(delta < 0 ? 1 : -1) : false
  }
  return false
}

// ---------------------------------------------------------------- the render

type Note = { text: string; at: number; bad?: boolean }
// `corners`: how round the glass's corners are (context.cornerRadius), 0 on
// square glass. What is at a corner keeps clear of them (docs/scene-guide.md
// "Rounded corners"): a row along the top or bottom edge pads its ends by 0.6
// of it, anything else sits 0.35 of it in from both edges.
type Look = { t: Theme; W: number; H: number; round: boolean; corners: number; scale: number; fast: boolean }

// An entity id, or the name of one in the list.
function findEntity(wanted: string, tiles: Tile[]) {
  const want = wanted.trim().toLowerCase()
  const found = tiles.find((tile) => tile.id === want || tile.id === `climate.${want}` || tile.name.trim().toLowerCase() === want)
  if (found) return found.id
  if (/^[a-z0-9_]+\.[a-z0-9_]+$/.test(want)) return want
  if (/^[a-z0-9_]+$/.test(want) && !tiles.length) return `climate.${want}`
  return ''
}

function matches(c: Climate | null, values: Record<string, any>) {
  if (!c) return false
  for (const key of Object.keys(values)) {
    const want = values[key]
    const have = (c as any)[key]
    if (typeof want === 'number' ? typeof have !== 'number' || Math.abs(have - want) > 0.01 : have !== want) return false
  }
  return true
}

export function get(app, context) {
  wrote = {}
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const now = Date.now()
  const look: Look = {
    t: themeFor(app), W, H, round: context.round === true, corners: context.cornerRadius || 0, scale: Number(app.frame.scale) || 1, fast: app.frame.fast !== false,
  }
  const s = settingsOf(app)
  const asked = String(frameos.recall('ask') || '')
  if (asked) frameos.remember('ask', null)

  const server = serverOf()
  if (!server) {
    frameos.remember('view', { page: 'setup' })
    return <Setup look={look} />
  }

  // ------------------------------------------------ which thermostat
  // The Thermostat setting picks it. A pick made on the frame wins until the
  // setting changes again: '*' is the list, chosen on the frame.
  if (s.entity !== textOf(app, 'seenEntity')) {
    save('seenEntity', s.entity)
    save('picked', '')
    frameos.remember('picked', null)
  }
  const picked = String(frameos.recall('picked') ?? textOf(app, 'picked'))
  let note = jsonOf<Note>(app, 'note')
  const say = (text: string, bad = false) => {
    note = { text, at: now, bad }
    save('note', note)
  }

  let list = jsonOf<{ at: number; tiles: Tile[] }>(app, 'list')
  let problem: Problem | null = null
  // The list is shown (and read every interval), or needed to find a
  // thermostat by its name (read again only when the name is not in it), or
  // only for the area of one named by its id (read every few hours).
  const showsList = picked === '*' || (!picked && !s.entity)
  const byName = !picked && !!s.entity && !/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(s.entity)
  const listAge = list ? now - list.at : Infinity
  const unknownName = byName && !(list && findEntity(s.entity, list.tiles))
  const due = showsList ? listAge >= s.gapMs || asked === 'refresh' : unknownName ? listAge >= Math.min(s.gapMs, 30000) || asked === 'refresh' : listAge >= LIST_KEEP_MS
  if (due) {
    const got = listClimates(server)
    if (got.tiles) {
      list = { at: now, tiles: got.tiles }
      save('list', list)
    } else if (!showsList && !byName) {
      // Only for the area's name here: not asked again for a while.
      list = { at: now, tiles: list ? list.tiles : [] }
      save('list', list)
    } else if (got.problem) problem = got.problem
  }
  const tiles = list ? list.tiles : []

  let id = ''
  let missing = ''
  let cycling: { index: number; count: number; next: number } | null = null
  if (picked && picked !== '*') id = picked
  else if (!picked && s.entity) {
    id = findEntity(s.entity, tiles)
    if (!id && !problem) missing = s.entity
  } else if (!picked && s.cycle > 0 && tiles.length > 1) {
    const every = s.cycle * 60000
    const index = Math.floor(now / every) % tiles.length
    id = tiles[index].id
    cycling = { index, count: tiles.length, next: (Math.floor(now / every) + 1) * every }
  }
  const solo = !id && !missing && !problem && picked !== '*' && tiles.length === 1
  if (solo) id = tiles[0].id

  // Settings that do something once, read now and emptied once done.
  const commands = { mode: textOf(app, 'mode').toLowerCase(), setTo: textOf(app, 'setTo'), preset: textOf(app, 'preset'), fan: textOf(app, 'fan') }
  const anyCommand = !!(commands.mode || commands.setTo || commands.preset || commands.fan)
  const emptyCommands = () => {
    for (const key of ['mode', 'setTo', 'preset', 'fan']) if ((commands as any)[key]) save(key, '')
  }

  // ------------------------------------------------ the thermostat, read when due
  const kept = jsonOf<{ id: string; c: Climate }>(app, 'last')
  let c: Climate | null = kept && kept.id === id && kept.c ? kept.c : null
  let changed = false
  let sent = (frameos.recall('sent') as Sent | null) || null
  if (sent && sent.id !== id) sent = null
  if (id) {
    const checkDue = !!sent && !matches(c, sent.v) && now >= sent.next
    if (!c || now - c.at >= s.gapMs || asked === 'refresh' || checkDue) {
      const got = readClimate(server, id, now)
      if (got.climate) {
        c = got.climate
        changed = true
        if (sent) sent = { ...sent, next: now + Math.min(15000, 2 * (now - sent.at) + CHECK_AFTER_MS) }
      } else if (got.problem && got.problem.kind === 'gone') {
        // Gone from Home Assistant (renamed, removed): the list, saying so.
        missing = c ? c.name : id
        if (picked && picked !== '*') {
          save('picked', '')
          frameos.remember('picked', null)
        }
        id = ''
        c = null
        save('last', null)
      } else if (got.problem) problem = got.problem
    }
  }

  if (!id) {
    if (anyCommand) {
      say('No thermostat is showing, so the change in the settings was not made. Pick one in the Thermostat setting first.', true)
      emptyCommands()
    }
    frameos.remember('view', { page: 'list', back: picked === '*' && !!(s.entity || s.cycle > 0) })
    frameos.setNextSleep(Math.max(10, Math.round((s.gapMs - (list ? now - list.at : 0)) / 1000)))
    if (!list && problem) return <Trouble look={look} problem={problem} server={server} />
    return <ListView look={look} tiles={tiles} missing={missing} problem={problem} note={note && now - note.at < NOTE_MS ? note : null} back={picked === '*' && !!(s.entity || s.cycle > 0)} />
  }
  if (!c) {
    frameos.remember('view', { page: 'trouble' })
    return <Trouble look={look} problem={problem || { kind: 'other', text: 'Could not read the thermostat.', short: '' }} server={server} />
  }

  // The unit: the thermostat says it; an older Home Assistant says it in its
  // configuration, read once a week.
  let unit = c.unit || tiles.find((tile) => tile.unit)?.unit || ''
  if (!unit) {
    const keptUnit = jsonOf<{ u: string; at: number }>(app, 'unit')
    if (keptUnit && now - keptUnit.at < UNIT_KEEP_MS) unit = keptUnit.u
    else {
      const got = readUnit(server)
      if (got.unit) {
        unit = got.unit
        save('unit', { u: unit, at: now })
      }
    }
  }
  unit = unit === '°F' ? '°F' : '°C'

  // ------------------------------------------------ changes
  const climateId = id
  // One service call. Home Assistant's answer is the thermostat as the call
  // left it; without it (the device answers later) the change shows as sent
  // and the thermostat is read again in a few seconds.
  const change = (service: string, data: Record<string, any>, values: Record<string, any>): Problem | null => {
    const got = callClimate(server, service, { entity_id: climateId, ...data }, now)
    if (!got.ok) return got.problem || null
    if (got.climate) {
      c = got.climate
      changed = true
    }
    if (!matches(c, values)) {
      sent = { id: climateId, v: { ...(sent ? sent.v : {}), ...values }, at: now, next: now + CHECK_AFTER_MS }
      frameos.remember('sent', sent)
    }
    return null
  }
  const area = tiles.find((tile) => tile.id === id)?.area || ''

  if (anyCommand) {
    const done: string[] = []
    const failed: string[] = []
    const shownNow = { ...c, ...(sent ? sent.v : {}) } as Climate
    let mode = ''
    if (commands.mode) {
      mode = matchChoice(commands.mode, c.modes) || (commands.mode === 'heat/cool' ? matchChoice('heat_cool', c.modes) : '')
      if (!mode) failed.push(`${c.name} has no mode "${commands.mode}" (it has ${c.modes.map(modeWord).join(', ')})`)
    }
    if (commands.setTo) {
      const target = parseTarget(commands.setTo)
      const v = { step: stepOf(c, unit), min: c.min, max: c.max }
      const kind = mode ? (mode === 'heat_cool' ? 'range' : mode === 'off' ? 'none' : target && target.lo !== undefined ? 'range' : 'one') : kindOf(shownNow)
      if (!target) failed.push(`"${commands.setTo}" is not a temperature`)
      else if (kind === 'none') failed.push(`${c.name} is ${modeWord(mode || c.mode)}: set a mode first`)
      else if (target.one !== undefined && kind === 'range') failed.push(`give a range for ${modeWord(mode || c.mode)}, like 19-24`)
      else if (target.lo !== undefined && kind === 'one') failed.push(`${c.name} takes one temperature in ${modeWord(mode || c.mode)}`)
      else {
        const data: Record<string, any> = {}
        const values: Record<string, any> = {}
        if (target.one !== undefined) data.temperature = values.one = snapped(target.one, v.step, v.min, v.max)
        else {
          data.target_temp_low = values.lo = snapped(target.lo!, v.step, v.min, v.max)
          data.target_temp_high = values.hi = snapped(target.hi!, v.step, v.min, v.max)
        }
        // A mode named with it goes in the same call.
        if (mode) {
          data.hvac_mode = values.mode = mode
          mode = ''
        }
        const refused = change('set_temperature', data, values)
        if (refused) failed.push(refused.text)
        else done.push(`set to ${target.one !== undefined ? `${shown(values.one, decimalsFor(v.step))}°` : `${shown(values.lo, decimalsFor(v.step))}-${shown(values.hi, decimalsFor(v.step))}°`}${values.mode ? `, ${modeWord(values.mode)}` : ''}`)
      }
    }
    if (mode) {
      const refused = change('set_hvac_mode', { hvac_mode: mode }, { mode })
      if (refused) failed.push(refused.text)
      else done.push(`mode ${modeWord(mode)}`)
    }
    if (commands.preset) {
      const preset = matchChoice(commands.preset, c.presets)
      if (!preset) failed.push(c.presets.length ? `no preset "${commands.preset}" (there are ${c.presets.map(wordsOf).join(', ')})` : `${c.name} has no presets`)
      else {
        const refused = change('set_preset_mode', { preset_mode: preset }, { preset })
        if (refused) failed.push(refused.text)
        else done.push(`preset ${wordsOf(preset)}`)
      }
    }
    if (commands.fan) {
      const fan = matchChoice(commands.fan, c.fans)
      if (!fan) failed.push(c.fans.length ? `no fan mode "${commands.fan}" (there are ${c.fans.map(wordsOf).join(', ')})` : `${c.name} has no fan modes`)
      else {
        const refused = change('set_fan_mode', { fan_mode: fan }, { fan })
        if (refused) failed.push(refused.text)
        else done.push(`fan ${wordsOf(fan)}`)
      }
    }
    const said = done.length ? `From the settings: ${done.join(', ')}.` : ''
    if (failed.length) say(`${said ? `${said} ` : ''}Not done: ${failed.join('; ')}.`, true)
    else say(said)
    emptyCommands()
  }

  // A tap on a mode, a preset or a fan speed: sent at once.
  const choice = /^(mode|preset|fan):(.+)$/.exec(asked)
  if (choice) {
    closeSheet()
    const [, what, value] = choice
    const refused =
      what === 'mode' ? change('set_hvac_mode', { hvac_mode: value }, { mode: value })
        : what === 'preset' ? change('set_preset_mode', { preset_mode: value }, { preset: value })
        : change('set_fan_mode', { fan_mode: value }, { fan: value })
    if (refused) say(`Not changed: ${refused.text}`, true)
  }

  // The temperature turned on the frame: once the knob stops (or the finger
  // lifts) on a screen, at once on e-paper, at once when asked.
  let pending = pendingNow()
  if (pending && pending.id !== id) {
    pending = null
    cancel()
  }
  const dragging = Number(frameos.recall('dragging') || 0)
  const held = dragging > 0 && now - dragging < 20000
  if (pending && (asked === 'send' || (!pending.failed && !held && (!look.fast || now - pending.at >= SEND_AFTER_MS)))) {
    const data = pending.one !== undefined ? { temperature: pending.one } : { target_temp_low: pending.lo, target_temp_high: pending.hi }
    const values = pending.one !== undefined ? { one: pending.one } : { lo: pending.lo, hi: pending.hi }
    const refused = change('set_temperature', data, values)
    if (refused) {
      pending = { ...pending, failed: refused.text }
      frameos.remember('pending', pending)
    } else {
      pending = null
      cancel()
    }
  }

  // A change sent: shown until the thermostat says it, 90 seconds at most.
  if (sent && matches(c, sent.v)) sent = null
  else if (sent && now - sent.at > SENT_HOLD_MS) {
    say(`Home Assistant took the change, but ${c.name} still says otherwise.`, true)
    sent = null
  }
  frameos.remember('sent', sent)
  if (changed) save('last', { id, c })

  // ------------------------------------------------ what to show
  const d = { ...c, ...(sent ? sent.v : {}) } as Climate
  const kind = kindOf(d)
  const step = stepOf(d, unit)
  const sheet = String(frameos.recall('sheet') || '')
  const back = !solo
  frameos.remember('view', {
    page: sheet ? 'sheet' : 'thermostat', id, kind, one: d.one, lo: d.lo, hi: d.hi, step, min: d.min, max: d.max, gap: gapOf(unit), knob: s.knob, back,
  } as View)

  // When to look again.
  let wake = s.gapMs - (now - c.at)
  if (pending && look.fast && !pending.failed) wake = held ? SEND_AFTER_MS : SEND_AFTER_MS - (now - pending.at) + 100
  if (sent) wake = Math.min(wake, sent.next - now)
  if (cycling) wake = Math.min(wake, cycling.next - now + 500)
  if (note && look.fast && now - note.at < NOTE_MS) wake = Math.min(wake, note.at + NOTE_MS - now + 500)
  frameos.setNextSleep(Math.max(0.3, Math.round(wake / 100) / 10))

  const v: ThermostatProps = {
    look, c: d, area, unit, step, kind, pending, sent: !!sent, problem,
    note: note && now - note.at < NOTE_MS ? note : null,
    end: endNow(viewNow()), back, cycling, sheet,
  }
  return <Thermostat {...v} />
}

// ---------------------------------------------------------------- the thermostat

type ThermostatProps = {
  look: Look
  c: Climate
  area: string
  unit: string
  step: number
  kind: 'one' | 'range' | 'none'
  pending: Pending | null
  sent: boolean
  problem: Problem | null
  note: Note | null
  end: string
  back: boolean
  cycling: { index: number; count: number } | null
  sheet: string
}

// The lines on the scale, with what each says over its number.
function marksOf(v: ThermostatProps): Mark[] {
  const { c, pending } = v
  const waiting = !!pending && !pending.failed
  const failed = !!pending?.failed
  const label = (end: string) => {
    if (failed) return { caption: 'Not sent', icon: 'alert' }
    if (end === 'lo') return { caption: waiting ? 'Heat to' : c.action === 'heating' ? 'Heating to' : 'Heat to', icon: waiting ? 'waiting' : 'heat' }
    if (end === 'hi') return { caption: waiting ? 'Cool to' : c.action === 'cooling' ? 'Cooling to' : 'Cool to', icon: waiting ? 'waiting' : 'cool' }
    if (waiting) return { caption: 'Set to', icon: 'waiting' }
    if (c.action === 'heating' || c.action === 'preheating') return { caption: 'Heating to', icon: 'heat' }
    if (c.action === 'cooling') return { caption: 'Cooling to', icon: 'cool' }
    if (c.mode === 'heat') return { caption: 'Heat to', icon: 'heat' }
    if (c.mode === 'cool') return { caption: 'Cool to', icon: 'cool' }
    return { caption: 'Set to', icon: modeIcon(c.mode) }
  }
  if (v.kind === 'one') return [{ end: 'one', value: pending?.one ?? (c.one as number), chosen: true, below: false, ...label('one') }]
  if (v.kind === 'range') {
    const lo = pending?.lo ?? (c.lo as number)
    const hi = pending?.hi ?? (c.hi as number)
    return [
      { end: 'hi', value: hi, chosen: v.end === 'hi', below: false, ...label('hi') },
      { end: 'lo', value: lo, chosen: v.end === 'lo', below: true, ...label('lo') },
    ]
  }
  return []
}

// What the thermostat is doing, in words.
function doingOf(c: Climate) {
  if (c.mode === 'unavailable') return 'Unavailable'
  if (c.mode === 'unknown') return 'Not known yet'
  if (c.action && ACTIONS[c.action] && c.action !== 'off') return ACTIONS[c.action]
  return modeWord(c.mode)
}
function quietWord(c: Climate) {
  if (c.mode === 'unavailable') return 'Unavailable'
  if (c.mode === 'unknown') return 'Not known yet'
  return modeWord(c.mode)
}

// The field, sized to the box it gets, with its numbers kept between `top`
// and `bottom`.
function ThermoField(v: ThermostatProps & { z: Sizes; w: number; h: number; top: number; bottom: number; corner: number; round: boolean }) {
  const { look, c, z } = v
  const marks = marksOf(v)
  const decimals = decimalsFor(v.step)
  const longest = Math.max(3, ...marks.map((mark) => shown(mark.value, decimals).length)) + 1
  const room = v.w - (v.round ? z.s(40) : z.s(70))
  const big = Math.max(26, Math.min(z.s(v.kind === 'range' ? 58 : 92), Math.floor(room / (longest * 0.62))))
  const blockH = Math.round(big * 0.95 + z.s(16) * 1.35 + z.s(14)) + z.s(10)
  const values = [c.t, ...marks.map((mark) => mark.value)].filter((value) => value !== null) as number[]
  const below = v.kind === 'range' ? blockH : z.s(24)
  const fresh = scaleFor(values, v.top, v.bottom, blockH, below, v.unit === '°F' ? 10 : 6)
  // The scale stays where it was while what it shows still fits it, so a
  // turn moves the line, not the scale; and always under a finger.
  const key = `${c.id}:${v.w}x${v.h}:${v.top}:${v.bottom}:${v.kind}`
  const kept = frameos.recall('scale') as { key: string; sc: Scale } | null
  let sc = fresh
  if (kept && kept.key === key) {
    const held = kept.sc
    const low = valueAt(held, v.bottom - below)
    const high = valueAt(held, v.top + blockH)
    const fits = values.every((value) => value >= low && value <= high) && held.hi - held.lo <= (fresh.hi - fresh.lo) * 1.6
    if (fits || frameos.recall('dragging')) sc = held
  }
  frameos.remember('scale', { key, sc })
  const { family, busy } = familyOf(c.mode, c.action)
  return (
    <Field t={look.t} z={z} w={v.w} h={v.h} round={v.round} corner={v.corner} sc={sc} room={c.t} marks={marks}
      family={family} busy={busy} unit={v.unit} decimals={decimals} top={v.top} bottom={v.bottom} big={big}
      quiet={marks.length ? '' : quietWord(c)} fast={look.fast} onSet={v.kind === 'none' ? undefined : setAt} />
  )
}

// The thermostat's name, where it is and what it is doing.
function Facts({ v, z, size }: { v: ThermostatProps; z: Sizes; size: number }) {
  const { c } = v
  return (
    <div className={`flex items-center gap-[${z.s(12)}px] min-w-0 text-[${size}px] ${v.look.t.muted}`}>
      <div className="flex items-center gap-[4px] min-w-0">
        <Icon name={c.action === 'cooling' ? 'cool' : c.action === 'heating' || c.action === 'preheating' ? 'heat' : modeIcon(c.mode)} size={Math.round(size * 1.15)} />
        <span className="truncate font-semibold">{doingOf(c)}</span>
      </div>
      {c.h !== null ? (
        <div className="flex items-center gap-[4px]">
          <Icon name="humidity" size={Math.round(size * 1.15)} />
          <span>{`${Math.round(c.h)}%`}</span>
        </div>
      ) : null}
    </div>
  )
}

function Title({ v, z, size, inset = 0 }: { v: ThermostatProps; z: Sizes; size: number; inset?: number }) {
  const { t } = v.look
  const under = [v.area, v.cycling ? `${v.cycling.index + 1} of ${v.cycling.count}` : ''].filter(Boolean).join(' · ')
  return (
    <div className={`flex items-center gap-[${z.s(10)}px] min-w-0${inset > 0 ? ` px-[${inset}px]` : ''}`}>
      {v.back ? (
        <div onClick={toList} className={`flex items-center justify-center rounded-full w-[${z.s(40)}px] h-[${z.s(40)}px] ${t.button}`}>
          <Icon name="back" size={z.s(22)} />
        </div>
      ) : null}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${size}px] font-bold leading-tight truncate`}>{v.c.name}</span>
        {under ? <span className={`text-[${z.f(14)}px] truncate ${t.muted}`}>{under}</span> : null}
      </div>
    </div>
  )
}

// The thermostat's modes, one button each.
function Modes({ v, z, columns, width }: { v: ThermostatProps; z: Sizes; columns: number; width: number }) {
  const { t } = v.look
  const modes = v.c.modes.length ? v.c.modes : [v.c.mode]
  // Narrow buttons take smaller words.
  const narrow = (width - (columns - 1) * z.s(8)) / columns < z.s(112)
  return (
    <div className={`grid grid-cols-${columns} gap-[${z.s(8)}px]`}>
      {modes.map((mode) => (
        <div onClick={() => ask(`mode:${mode}`)}
          className={`flex items-center justify-center gap-[${z.s(narrow ? 4 : 6)}px] rounded-[${z.s(12)}px] py-[${z.s(9)}px] px-[${z.s(4)}px] min-w-0 ${mode === v.c.mode ? t.chosen : t.button}`}>
          <Icon name={modeIcon(mode)} size={z.s(narrow ? 16 : 18)} />
          <span className={`text-[${z.f(narrow ? 13 : 15)}px] font-semibold truncate`}>{modeWord(mode)}</span>
        </div>
      ))}
    </div>
  )
}

// A preset or a fan speed: what it is now, a tap to choose another.
function ChoiceRow({ v, z, which }: { v: ThermostatProps; z: Sizes; which: 'preset' | 'fan' }) {
  const { t } = v.look
  const value = which === 'preset' ? v.c.preset : v.c.fan
  return (
    <div onClick={() => openSheet(which)} className={`flex items-center gap-[${z.s(8)}px] rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(9)}px] ${t.card}`}>
      <Icon name={which === 'preset' ? 'preset' : 'fan_only'} size={z.s(18)} />
      <span className={`text-[${z.f(15)}px] ${t.muted}`}>{which === 'preset' ? 'Preset' : 'Fan'}</span>
      <span className={`flex-1 text-[${z.f(15)}px] font-semibold text-right truncate`}>{value ? wordsOf(value) : 'None'}</span>
      <Icon name="more" size={z.s(16)} />
    </div>
  )
}

// A change waiting, refused, or sent and not yet confirmed.
function Waiting({ v, z, tight }: { v: ThermostatProps; z: Sizes; tight?: boolean }) {
  const { t } = v.look
  const p = v.pending
  if (!p && !v.sent) return null
  if (!p) {
    return (
      <div className={`flex items-center gap-[${z.s(8)}px] ${t.muted}`}>
        <Icon name="waiting" size={z.s(16)} />
        <span className={`text-[${z.f(14)}px] truncate`}>Sent. Waiting for the thermostat to say so.</span>
      </div>
    )
  }
  return (
    <div className={`flex flex-col gap-[${z.s(8)}px] rounded-[${z.s(14)}px] p-[${z.s(10)}px] ${p.failed ? t.banner : t.card}`}>
      {tight ? null : (
        <div className={`flex items-center gap-[${z.s(8)}px]`}>
          <Icon name={p.failed ? 'alert' : 'waiting'} size={z.s(18)} />
          <span className={`flex-1 text-[${z.f(14)}px] line-clamp-2`}>
            {p.failed ? `Not sent: ${p.failed}` : v.look.fast ? 'Sends by itself in a moment.' : 'Sending.'}
          </span>
        </div>
      )}
      <div className={`flex gap-[${z.s(8)}px]`}>
        <Pill t={t} z={z} icon="close" text="Cancel" onClick={cancel} className={`flex-1 ${t.button}`} />
        <Pill t={t} z={z} icon={p.failed ? 'refresh' : 'check'} text={p.failed ? 'Try again' : 'Set now'} onClick={() => ask('send')} className={`flex-1 ${t.strong}`} />
      </div>
    </div>
  )
}

function Banner({ v, z }: { v: ThermostatProps; z: Sizes }) {
  const { t } = v.look
  const text = v.problem ? v.problem.text : v.note ? v.note.text : ''
  if (!text) return null
  const bad = !!v.problem || !!v.note?.bad
  return (
    <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] ${bad ? t.banner : t.good}`}>
      <Icon name={v.problem ? 'offline' : bad ? 'alert' : 'check'} size={z.s(18)} />
      <span className={`flex-1 text-[${z.f(13)}px] line-clamp-3`}>{text}</span>
    </div>
  )
}

function Footer({ v, z, inset = 0 }: { v: ThermostatProps; z: Sizes; inset?: number }) {
  return <span className={`text-[${z.f(13)}px] truncate ${v.look.t.muted}${inset > 0 ? ` px-[${inset}px]` : ''}`}>{`Read ${clockAt(v.c.at, v.unit)} from Home Assistant`}</span>
}

// What fits in a column of `room` px, most needed first: the name, the
// modes, a change waiting, a problem; then the room's own card (wide), the
// preset and fan rows, the time of the reading. `spare` is what is left
// (a tall panel's field grows into it).
function fitting(v: ThermostatProps, z: Sizes, room: number, columns: number, wide: boolean) {
  const gap = z.s(12)
  const line = (px: number) => Math.ceil(z.f(px) * 1.35)
  // E-paper's buttons have edges; and a little to spare, as this guesses.
  const button = line(15) + z.s(18) + (v.look.t.look === 'color' ? 0 : 4)
  room -= z.s(10)
  const rows = v.c.mode === 'unavailable' ? 0 : Math.ceil(Math.max(1, v.c.modes.length) / columns)
  const title = Math.max(z.s(40), Math.ceil(z.s(26) * 1.25) + (v.area || v.cycling ? line(14) : 0))
  // The name and what it is doing, and the gap the spacer before the bottom
  // rows adds; on a tall panel the field's least height and its gap too.
  let used = title + gap + line(16) + gap + (wide ? 0 : Math.round(v.look.H * 0.36) + gap)
  if (rows) used += gap + rows * button + (rows - 1) * z.s(8)
  if (v.pending) used += gap + line(14) * (v.pending.failed ? 2 : 1) + line(15) + z.s(54)
  else if (v.sent) used += gap + line(14)
  if (v.problem || v.note) used += gap + line(13) * 3 + z.s(16)
  // The room's card in place of the line of facts.
  const cardMore = line(13) + z.s(40) + z.s(20) + (v.look.t.look === 'color' ? 0 : 4) - line(16)
  let card = false
  if (wide && used + cardMore <= room) {
    card = true
    used += cardMore
  }
  let extras = 0
  const extraCount = (v.c.presets.length ? 1 : 0) + (v.c.fans.length ? 1 : 0)
  while (extras < extraCount && used + gap + button <= room) {
    extras += 1
    used += gap + button
  }
  const footer = used + gap + line(13) <= room
  if (footer) used += gap + line(13)
  return { room: card, extras, footer, spare: room + z.s(10) - used }
}

// Wide panels: the room as a number, with what the thermostat is doing.
function RoomCard({ v, z }: { v: ThermostatProps; z: Sizes }) {
  const { t } = v.look
  const { c } = v
  return (
    <div className={`flex items-center gap-[${z.s(14)}px] rounded-[${z.s(16)}px] px-[${z.s(14)}px] py-[${z.s(10)}px] ${t.card}`}>
      <div className="flex flex-col">
        <span className={`text-[${z.f(13)}px] ${t.muted}`}>In the room</span>
        <div className="flex items-start">
          <span className={`text-[${z.s(40)}px] font-bold leading-none`}>{c.t === null ? '–' : roomText(c.t)}</span>
          <span className={`text-[${z.f(17)}px] font-semibold leading-none pt-[${z.s(2)}px]`}>{c.t === null ? '' : v.unit}</span>
        </div>
      </div>
      <div className="flex-1" />
      <div className={`flex flex-col items-end gap-[${z.s(4)}px] min-w-0`}>
        <div className={`flex items-center gap-[${z.s(5)}px] min-w-0`}>
          <Icon name={c.action === 'cooling' ? 'cool' : c.action === 'heating' || c.action === 'preheating' ? 'heat' : modeIcon(c.mode)} size={z.s(17)} />
          <span className={`text-[${z.f(16)}px] font-semibold truncate`}>{doingOf(c)}</span>
        </div>
        {c.h !== null ? (
          <div className={`flex items-center gap-[${z.s(5)}px] ${t.muted}`}>
            <Icon name="humidity" size={z.s(15)} />
            <span className={`text-[${z.f(14)}px]`}>{c.ht !== null ? `${Math.round(c.h)}%, to ${Math.round(c.ht)}%` : `${Math.round(c.h)}%`}</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function Thermostat(v: ThermostatProps) {
  const { look } = v
  const { t, W, H } = look
  const z = sizesFor(W, H)
  if (v.sheet) return <Sheet v={v} z={z} />
  const extras = [v.c.presets.length ? <ChoiceRow v={v} z={z} which="preset" /> : null, v.c.fans.length ? <ChoiceRow v={v} z={z} which="fan" /> : null]
  const m = z.s(18)

  if (look.round) return <RoundThermostat v={v} z={z} />

  if (W >= H * 1.25) {
    // Wide: the details on the left, the field on the right.
    const left = Math.round(Math.min(W * 0.42, Math.max(W * 0.36, z.s(300))))
    const fieldW = W - left - 3 * m
    const modes = v.c.modes.length
    const columns = modes <= 3 ? modes || 1 : modes === 4 ? 2 : 3
    // The column of details keeps clear of the glass's rounded corners.
    const e = Math.max(m, Math.ceil(look.corners * 0.35))
    const fit = fitting(v, z, H - 2 * e, columns, true)
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${m}px] top-[${e}px] w-[${left}px] h-[${H - 2 * e}px] flex flex-col gap-[${z.s(12)}px]`}>
          <Title v={v} z={z} size={z.s(26)} inset={e - m} />
          {fit.room ? <RoomCard v={v} z={z} /> : <Facts v={v} z={z} size={z.f(16)} />}
          {v.c.mode === 'unavailable' ? null : <Modes v={v} z={z} columns={columns} width={left} />}
          {extras.filter(Boolean).slice(0, fit.extras)}
          <Waiting v={v} z={z} />
          <div className="flex-1" />
          <Banner v={v} z={z} />
          {fit.footer ? <Footer v={v} z={z} inset={e - m} /> : null}
        </div>
        <div className={`absolute left-[${left + 2 * m}px] top-[${m}px]`}>
          <ThermoField {...v} z={z} w={fieldW} h={H - 2 * m} top={z.s(10)} bottom={H - 2 * m - z.s(10)} corner={z.s(22)} round={false} />
        </div>
      </div>
    )
  }

  if (H >= W * 1.25) {
    // Tall: the name, the field, then the buttons. The field takes what the
    // rest leaves, within bounds.
    const modes = v.c.modes.length
    const columns = modes <= 4 ? Math.max(1, modes) : 4
    // The name at the top and the time at the bottom keep clear of the
    // glass's rounded corners.
    const e = Math.max(m, Math.ceil(look.corners * 0.35))
    const fit = fitting(v, z, H - 2 * e, columns, false)
    const fieldH = Math.round(Math.min(H * 0.6, H * 0.36 + Math.max(0, fit.spare)))
    return (
      <div className={`flex flex-col w-[${W}px] h-[${H}px] gap-[${z.s(12)}px] px-[${m}px] py-[${e}px] ${t.page}`}>
        <Title v={v} z={z} size={z.s(26)} inset={e - m} />
        <Facts v={v} z={z} size={z.f(16)} />
        <ThermoField {...v} z={z} w={W - 2 * m} h={fieldH} top={z.s(10)} bottom={fieldH - z.s(10)} corner={z.s(22)} round={false} />
        {v.c.mode === 'unavailable' ? null : <Modes v={v} z={z} columns={columns} width={W - 2 * m} />}
        {extras.filter(Boolean).slice(0, fit.extras)}
        <Waiting v={v} z={z} />
        <div className="flex-1" />
        <Banner v={v} z={z} />
        {fit.footer ? <Footer v={v} z={z} inset={e - m} /> : null}
      </div>
    )
  }

  // Square: the field is the whole panel, the name over its top and the
  // choices in a bar along its bottom.
  const head = z.s(72)
  const dock = z.s(v.pending ? 72 : 62)
  // The name and the bar along the bottom are rows along the edges: their
  // ends keep clear of the glass's rounded corners.
  const ends = Math.max(m, Math.ceil(look.corners * 0.6))
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <ThermoField {...v} z={z} w={W} h={H} top={head} bottom={H - dock} corner={0} round={false} />
      <div className={`absolute left-[${ends}px] top-[${z.s(12)}px] w-[${W - ends - m - z.s(60)}px] flex flex-col gap-[${z.s(2)}px]`}>
        <Title v={v} z={z} size={z.s(22)} />
      </div>
      <div className={`absolute left-[${ends}px] top-[${H - dock}px] w-[${W - 2 * ends}px] h-[${dock}px] flex flex-col justify-center gap-[${z.s(6)}px]`}>
        {v.pending ? <Waiting v={v} z={z} tight /> : <Dock v={v} z={z} />}
      </div>
      {v.problem || v.note ? (
        <div className={`absolute left-[${m}px] top-[${head}px] w-[${W - 2 * m - z.s(56)}px]`}>
          <Banner v={v} z={z} />
        </div>
      ) : null}
    </div>
  )
}

// The bar along the bottom of a square or round panel: the mode, the preset
// and the fan speed, each a tap away from its choices.
function Dock({ v, z, narrow }: { v: ThermostatProps; z: Sizes; narrow?: boolean }) {
  const { t } = v.look
  const chips = [<Pill t={t} z={z} icon={modeIcon(v.c.mode)} text={modeWord(v.c.mode)} onClick={() => openSheet('mode')} className={t.strong} />]
  if (!narrow && v.c.presets.length) chips.push(<Pill t={t} z={z} icon="preset" text={wordsOf(v.c.preset) || 'Preset'} onClick={() => openSheet('preset')} />)
  if (!narrow && v.c.fans.length) chips.push(<Pill t={t} z={z} icon="fan_only" text={wordsOf(v.c.fan) || 'Fan'} onClick={() => openSheet('fan')} />)
  if (v.sent) chips.push(<Pill t={t} z={z} icon="waiting" text="Sent" />)
  return <div className={`flex items-center justify-center gap-[${z.s(8)}px] min-w-0`}>{chips}</div>
}

function RoundThermostat({ v, z }: { v: ThermostatProps; z: Sizes }) {
  const { t, W, H } = v.look
  const D = Math.min(W, H)
  const r = D / 2
  const head = Math.round(H / 2 - r * 0.58)
  const foot = Math.round(H / 2 + r * 0.6)
  const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, (r - 14) ** 2 - dy * dy)))
  const titleW = chord(r * 0.72)
  const dockW = chord(r * 0.78)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - D) >> 1}px] top-[${(H - D) >> 1}px]`}>
        <ThermoField {...v} z={z} w={D} h={D} top={head} bottom={foot} corner={0} round />
      </div>
      <div className={`absolute left-[${(W - titleW) >> 1}px] top-[${Math.round(H / 2 - r * 0.84)}px] w-[${titleW}px] flex flex-col items-center`}>
        <div onClick={v.back ? toList : undefined} className={`flex items-center gap-[${z.s(4)}px] max-w-[${titleW}px]`}>
          {v.back ? <Icon name="back" size={z.s(20)} /> : null}
          <span className={`text-[${z.s(20)}px] font-bold truncate`}>{v.c.name}</span>
        </div>
        <span className={`text-[${z.f(13)}px] ${t.muted} truncate`}>{doingOf(v.c) + (v.c.h !== null ? ` · ${Math.round(v.c.h)}%` : '')}</span>
      </div>
      <div className={`absolute left-[${(W - dockW) >> 1}px] top-[${foot + z.s(6)}px] w-[${dockW}px] flex justify-center`}>
        {v.pending ? (
          <div className={`flex gap-[${z.s(6)}px]`}>
            <Pill t={t} z={z} icon="close" text="" onClick={cancel} />
            <Pill t={t} z={z} icon={v.pending.failed ? 'refresh' : 'check'} text={v.pending.failed ? 'Try again' : 'Set now'} onClick={() => ask('send')} className={v.pending.failed ? t.banner : t.strong} />
          </div>
        ) : (
          <Dock v={v} z={z} narrow />
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- choices

function Sheet({ v, z }: { v: ThermostatProps; z: Sizes }) {
  const { t, W, H, round } = v.look
  const which = v.sheet
  const options = which === 'mode' ? v.c.modes : which === 'preset' ? v.c.presets : v.c.fans
  const current = which === 'mode' ? v.c.mode : which === 'preset' ? v.c.preset : v.c.fan
  const title = which === 'mode' ? 'Mode' : which === 'preset' ? 'Preset' : 'Fan speed'
  const side = round ? squareIn(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  const columns = round || w < z.s(420) ? 1 : options.length <= 4 || w < z.s(700) ? 2 : 3
  // Few choices stand in the middle, big; many scroll.
  const rows = Math.ceil(options.length / columns)
  // Clear of the glass's rounded corners: the choices that far from the top
  // and bottom edges, the title row from the sides.
  const m = round ? 0 : z.s(18)
  const e = Math.max(m, Math.ceil(v.look.corners * 0.35))
  const roomy = rows * z.s(76) + (rows - 1) * z.s(10) <= h - z.s(round ? 60 : 96) - 2 * (e - m)
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${z.s(12)}px] px-[${m}px] py-[${e}px] ${round ? '' : t.page}`}>
      <div className={`flex items-center gap-[${z.s(10)}px]${e > m ? ` px-[${e - m}px]` : ''}`}>
        <Icon name={which === 'mode' ? modeIcon(current) : which === 'preset' ? 'preset' : 'fan_only'} size={z.s(round ? 20 : 24)} />
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(round ? 20 : 24)}px] font-bold leading-tight truncate`}>{title}</span>
          <span className={`text-[${z.f(13)}px] truncate ${t.muted}`}>{v.c.name}</span>
        </div>
        <Pill t={t} z={z} icon="close" text={round ? '' : 'Close'} onClick={closeSheet} />
      </div>
      <div className={`flex-1 min-h-0 ${roomy ? 'flex flex-col justify-center' : 'overflow-y-auto'}`}>
        <div className={`grid grid-cols-${columns} gap-[${z.s(10)}px]`}>
          {options.map((option) => (
            <div onClick={() => ask(`${which}:${option}`)}
              className={`flex items-center gap-[${z.s(12)}px] rounded-[${z.s(16)}px] px-[${z.s(16)}px] py-[${z.s(roomy ? 18 : 12)}px] ${option === current ? t.chosen : t.button}`}>
              <Icon name={which === 'mode' ? modeIcon(option) : which === 'preset' ? 'preset' : 'fan_only'} size={z.s(roomy ? 24 : 20)} />
              <span className={`flex-1 text-[${z.s(roomy ? 20 : 17)}px] font-semibold truncate`}>{which === 'mode' ? modeWord(option) : wordsOf(option)}</span>
              {option === current ? <Icon name="check" size={z.s(20)} /> : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
  if (!round) return ui
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px]`}>{ui}</div>
    </div>
  )
}

// ---------------------------------------------------------------- every thermostat

function TileCard({ t, z, tile }: { t: Theme; z: Sizes; tile: Tile }) {
  const { family, busy } = familyOf(tile.mode, tile.action)
  const decimals = tile.unit === '°F' ? 0 : 1
  const set =
    tile.mode === 'unavailable' ? 'Unavailable'
      : tile.mode === 'off' ? 'Off'
      : tile.lo !== null && tile.hi !== null ? `${modeWord(tile.mode)} ${shown(tile.lo, decimals)}-${shown(tile.hi, decimals)}°`
      : tile.one !== null ? `${busy ? ACTIONS[tile.action] || modeWord(tile.mode) : modeWord(tile.mode)} to ${shown(tile.one, decimals)}°`
      : modeWord(tile.mode)
  return (
    <div onClick={() => pick(tile.id)} className={`flex rounded-[${z.s(16)}px] min-w-0 ${t.card} active:opacity-80`}>
      <div className={`w-[${z.s(8)}px] rounded-l-[${z.s(16)}px] bg-[${t.swatch(family)}] ${busy || t.look !== 'color' ? '' : 'opacity-50'}`} />
      <div className={`flex flex-col flex-1 min-w-0 gap-[${z.s(3)}px] px-[${z.s(12)}px] py-[${z.s(8)}px]`}>
        <span className={`text-[${z.f(15)}px] font-semibold truncate`}>{tile.name}</span>
        <span className={`text-[${z.s(30)}px] font-bold leading-none`}>{tile.t === null ? '–' : `${roomText(tile.t)}°`}</span>
        <div className={`flex items-center gap-[${z.s(5)}px] ${t.muted}`}>
          <Icon name={busy ? (family === 'cool' ? 'cool' : family === 'heat' ? 'heat' : modeIcon(tile.mode)) : modeIcon(tile.mode)} size={z.s(14)} />
          <span className={`text-[${z.f(13)}px] truncate`}>{set}</span>
        </div>
      </div>
    </div>
  )
}

function ListView({ look, tiles, missing, problem, note, back }: { look: Look; tiles: Tile[]; missing: string; problem: Problem | null; note: Note | null; back: boolean }) {
  const { t, W, H, round } = look
  const z = sizesFor(W, H)
  const side = round ? squareIn(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  const m = round ? 0 : z.s(18)
  const gap = z.s(10)
  const columns = round ? 1 : Math.max(1, Math.min(4, Math.floor((w - 2 * m + gap) / (z.s(180) + gap))))
  // Room for the scroll bar on the right.
  const tileW = Math.floor((w - 2 * m - z.s(round ? 6 : 10) - (columns - 1) * gap) / columns)
  // Grouped by area, the areas by name and the thermostats with none last.
  const areas: string[] = []
  for (const tile of tiles) if (!areas.includes(tile.area)) areas.push(tile.area)
  areas.sort((a, b) => (!a ? 1 : !b ? -1 : a.localeCompare(b)))
  const grouped = areas.length > 1 || (areas.length === 1 && areas[0] !== '')
  const banner = (text: string, bad: boolean) => (
    <div onClick={() => ask('refresh')} className={`rounded-[${z.s(12)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] text-[${z.f(13)}px] line-clamp-3 ${bad ? t.banner : t.good}`}>{text}</div>
  )
  // Clear of the glass's rounded corners: the tiles that far from the top
  // and bottom edges, the title row from the sides.
  const e = Math.max(m, Math.ceil(look.corners * 0.35))
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${z.s(10)}px] px-[${m}px] py-[${e}px] ${round ? '' : t.page}`}>
      <div className={`flex items-center gap-[${z.s(10)}px]${e > m ? ` px-[${e - m}px]` : ''}`}>
        {back ? (
          <div onClick={() => pick('')} className={`flex items-center justify-center rounded-full w-[${z.s(40)}px] h-[${z.s(40)}px] ${t.button}`}>
            <Icon name="back" size={z.s(22)} />
          </div>
        ) : null}
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(26)}px] font-bold leading-tight truncate`}>Thermostats</span>
          <span className={`text-[${z.f(14)}px] truncate ${t.muted}`}>{tiles.length ? 'Pick one to set it' : 'Home Assistant has no thermostats'}</span>
        </div>
      </div>
      {missing ? banner(`Home Assistant has no thermostat called "${missing}": pick one here, or change the Thermostat setting.`, true) : null}
      {problem ? banner(problem.text, true) : null}
      {note ? banner(note.text, !!note.bad) : null}
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className={`flex flex-wrap gap-[${gap}px]`}>
          {areas.map((area) => {
            // An area as wide as its tiles, so small ones stand side by side.
            const mine = tiles.filter((tile) => tile.area === area)
            const across = Math.min(columns, mine.length)
            return (
              <div className={`flex flex-col gap-[${z.s(6)}px] w-[${across * tileW + (across - 1) * gap}px]`}>
                {grouped ? <span className={`text-[${z.f(13)}px] uppercase font-semibold tracking-wide truncate ${t.muted}`}>{area || 'Other'}</span> : null}
                <div className={`grid grid-cols-${across} gap-[${gap}px]`}>
                  {mine.map((tile) => <TileCard t={t} z={z} tile={tile} />)}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
  if (!round) return ui
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px]`}>{ui}</div>
    </div>
  )
}

// ---------------------------------------------------------------- setting up and trouble

// Home Assistant's own link to the page where a token is made, opened in the
// person's Home Assistant by My Home Assistant.
const TOKEN_PAGE = 'https://my.home-assistant.io/redirect/profile_security/'

function Setup({ look }: { look: Look }) {
  const { t, W, H, round } = look
  const z = sizesFor(W, H)
  const side = round ? squareIn(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  // The code beside the steps, but on a tall panel under the heading.
  const wide = w >= h * 0.95
  // A small or square panel gets the short words.
  const small = Math.min(w, h) < 400 || (w < h * 1.25 && h < 600)
  const steps = [
    {
      head: 'Make an access token',
      text: small
        ? 'Home Assistant: your profile, Security, Long-lived access tokens. The code opens it.'
        : 'In Home Assistant: your profile, Security, Long-lived access tokens, Create token. The code opens that page.',
    },
    {
      head: 'Give it to FrameOS',
      text: small
        ? 'FrameOS: Settings, Home Assistant. The address and the token.'
        : 'In FrameOS: Settings, Home Assistant. Its address (like http://homeassistant.local:8123) and the token. Every frame of the account uses them.',
    },
    { head: 'Pick a thermostat', text: small ? 'Here, or in the Thermostat setting.' : "Here on the frame, or by its entity id in this scene's Thermostat setting." },
  ]
  const qr = <Qr t={t} text={TOKEN_PAGE} side={round ? Math.round(side * 0.42) : Math.round(Math.min(wide ? Math.min(h * 0.42, w * 0.3) : w * 0.38, z.s(170)))} scale={look.scale} />
  const list = round ? null : (
    <div className={`flex flex-col gap-[${z.s(8)}px] min-w-0`}>
      {steps.map((step, index) => (
        <div className={`flex gap-[${z.s(10)}px] rounded-[${z.s(14)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] ${t.card}`}>
          <span className={`text-[${z.s(22)}px] font-bold leading-none`}>{String(index + 1)}</span>
          <div className="flex flex-col flex-1 min-w-0">
            <span className={`text-[${z.f(16)}px] font-semibold`}>{step.head}</span>
            <span className={`text-[${z.f(13)}px] ${t.muted}`}>{step.text}</span>
          </div>
        </div>
      ))}
    </div>
  )
  // Clear of the glass's rounded corners: with the steps beside the code, the
  // heading at the top and the note at the bottom sit 0.35 of their radius in
  // from both edges. With the code over the steps (a watch) the page is
  // taller than the panel and cut at both ends whatever its margins.
  const m = z.s(20)
  const e = round || !wide ? m : Math.max(m, Math.ceil(look.corners * 0.35))
  const inset = e > m ? ` px-[${e - m}px]` : ''
  const head = (
    <div className={`flex flex-col gap-[${z.s(4)}px] ${round ? 'items-center' : ''}${inset}`}>
      <div className={`flex items-center gap-[${z.s(10)}px]`}>
        <Icon name="home" size={z.s(round ? 24 : 30)} />
        <span className={`text-[${z.s(round ? 20 : 26)}px] font-bold`}>Connect Home Assistant</span>
      </div>
      <span className={`text-[${z.f(14)}px] ${t.muted} ${round ? 'text-center' : ''}`}>
        {round ? 'Scan for the token page, then add the address and token in FrameOS: Settings, Home Assistant.' : small ? '' : "This thermostat needs your Home Assistant's address and an access token."}
      </span>
    </div>
  )
  const lan = (
    <span className={`text-[${z.f(12)}px] ${t.muted}${inset}`}>
      {small
        ? 'A FrameOS Cloud frame needs Local network access on to reach it at home.'
        : "On a frame managed by FrameOS Cloud, turn on Local network access in the frame's settings to reach a Home Assistant at home."}
    </span>
  )
  const ui = round ? (
    <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${z.s(10)}px]`}>
      {head}
      {qr}
    </div>
  ) : wide ? (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${z.s(12)}px] px-[${m}px] py-[${e}px] ${t.page}`}>
      {head}
      <div className={`flex flex-1 min-h-0 gap-[${z.s(16)}px] items-center`}>
        <div className="flex-1 min-w-0">{list}</div>
        {qr}
      </div>
      {lan}
    </div>
  ) : (
    <div className={`flex flex-col justify-center w-[${w}px] h-[${h}px] gap-[${z.s(12)}px] p-[${m}px] ${t.page}`}>
      {head}
      <div className="flex justify-center">{qr}</div>
      {list}
      {lan}
    </div>
  )
  if (!round) return ui
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px]`}>{ui}</div>
    </div>
  )
}

function Trouble({ look, problem, server }: { look: Look; problem: Problem; server: Server }) {
  const { t, W, H, round } = look
  const z = sizesFor(W, H)
  const side = round ? squareIn(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  const title =
    problem.kind === 'token' ? 'Home Assistant refused the token'
      : problem.kind === 'lan' ? 'Local network access is off'
      : problem.kind === 'admin' ? 'Name a thermostat'
      : problem.kind === 'network' ? 'Home Assistant is out of reach'
      : 'Home Assistant had a problem'
  const ui = (
    <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${z.s(12)}px] p-[${round ? 0 : z.s(28)}px] ${round ? '' : t.page}`}>
      <Icon name={problem.kind === 'token' || problem.kind === 'admin' ? 'key' : problem.kind === 'lan' || problem.kind === 'network' ? 'offline' : 'alert'} size={z.s(44)} />
      <span className={`text-[${z.s(22)}px] font-bold text-center`}>{title}</span>
      <span className={`text-[${z.f(15)}px] text-center ${t.muted} ${round ? 'line-clamp-5' : ''}`}>{problem.text}</span>
      <Pill t={t} z={z} icon="refresh" text="Try again" onClick={() => ask('refresh')} className={t.strong} />
      {round ? null : <span className={`text-[${z.f(12)}px] ${t.muted}`}>{originOf(server.url)}</span>}
    </div>
  )
  if (!round) return ui
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px]`}>{ui}</div>
    </div>
  )
}
