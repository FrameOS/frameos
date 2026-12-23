// @name WLED
// @background #0b0d17
// @refresh 300
// A remote for WLED LED controllers on the home network: the strip as it
// shows now, its brightness on a dial of beads, on and off, and the effect,
// palette, preset, colors, speed and intensity it plays. Tap a card to pick
// another effect, palette or preset from a grid; turn a knob (or press the
// frame's next and previous keys, the arrow keys, a mouse wheel) to set the
// brightness, and press it to switch the lights on and off. Several
// controllers (addresses separated by commas) are a list of tiles to pick
// from. A frame without a touch screen or keys is run from the settings:
// what to show, and commands done once.
//
// WLED's JSON API is open on the local network: no account and no key. The
// frame asks the controller itself (wled.ts), keeps what does not change
// (the effects' names, the palettes' colors, the presets) on its disk, and
// on a screen reads the LEDs every few seconds while the strip shows.
import {
  addressesOf, catalogKey, hostOf, pageOf, paletteIds, perPage, readCatalog, readLight, readLive, readPresets, readSwatchPages,
  send, usesOf,
} from './wled'
import type { Catalog, Light, Live, Preset, Swatches, Uses } from './wled'
import {
  BeadDial, Icon, LedRing, Level, PaletteBar, Qr, Strip, Swatch, bucket, hexOf, insideCircle, levelAt, lit, rgbOf, sizer, themeOf,
} from './ui'
import type { Sizes, Stop, Theme } from './ui'

// A turn of the knob waits this long for the next before it is sent, on a
// screen; e-paper already gathers a turn's presses into one render.
const SEND_AFTER_MS = 350
const SAID_FOR_MS = 60 * 1000
const LIVE_AGAIN_MS = 24 * 3600 * 1000
const PRESETS_AGAIN_MS = 3600 * 1000
const VIEWS = ['main', 'effects', 'palettes', 'presets']
const COMMANDS = ['turn', 'preset', 'effect', 'palette', 'brightness', 'color']
const SET_UP_URL = 'https://kno.wled.ge/basics/getting-started/'

// ---------------------------------------------------------------- settings

const isOn = (value: any) => value !== false && value !== 'false'
function settingsOf(app) {
  const live = app.state.liveEvery
  return {
    addresses: addressesOf(app.state.address),
    controller: String(app.state.controller ?? '').trim(),
    view: VIEWS.includes(String(app.state.view)) ? String(app.state.view) : 'main',
    cycle: Math.max(0, Number(app.state.cycle) || 0),
    liveEvery: live === '' || live === null || live === undefined ? 2 : Math.max(0, Number(live) || 0),
    knob: isOn(app.state.knob),
  }
}
type Settings = ReturnType<typeof settingsOf>

// What a render writes into the scene's state it reads back in the same
// render (the runtime hands app.state over again at the next).
let written: Record<string, any> = {}
const kept = (app, name: string) => (name in written ? written[name] : app.state[name])
function keep(name: string, value: any) {
  written[name] = value
  frameos.setState(name, value)
}
function jsonOf(value: any): any {
  if (value && typeof value === 'object') return value
  if (typeof value === 'string' && value) {
    try {
      return JSON.parse(value)
    } catch (e) {
      return null
    }
  }
  return null
}
const recall = (key: string): any => frameos.recall(key) ?? null
const remember = (key: string, value: any) => frameos.remember(key, value)

// ---------------------------------------------------------------- where we are

// `who` is the controller shown (its address as typed) or '' for the list
// of them; `focus` the item the keys are on, -1 before a key was pressed.
type Nav = { who: string; view: string; page: number; focus: number; keyed: boolean; at: number }

// The controller a setting names: its number in the list, its address, or
// (once read) its name. '?<text>' while a name waits for the names.
function whoOf(s: Settings, text: string) {
  if (s.addresses.length === 1) return s.addresses[0]
  if (!text) return ''
  if (/^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= s.addresses.length) return s.addresses[Number(text) - 1]
  const host = hostOf(text).toLowerCase()
  const found = s.addresses.find((a) => hostOf(a).toLowerCase() === host)
  return found || `?${text}`
}

// What the settings say to show, unless something was picked on the frame
// since they last changed.
function navOf(app, s: Settings, now: number): Nav {
  const fields = { c: s.controller, v: s.view, a: s.addresses.join(',') }
  const seen = jsonOf(kept(app, 'seen'))
  let nav: Nav | null = recall('nav')
  const fresh = (who: string, view: string): Nav => ({ who, view, page: -1, focus: -1, keyed: false, at: 0 })
  if (!seen || seen.c !== fields.c || seen.v !== fields.v || seen.a !== fields.a) {
    keep('seen', fields)
    if (kept(app, 'picked')) keep('picked', '')
    nav = fresh(whoOf(s, s.controller), s.view)
  } else if (!nav) {
    const picked = jsonOf(kept(app, 'picked'))
    nav = picked && (picked.who === '' || s.addresses.includes(picked.who)) ? fresh(picked.who, picked.view || 'main') : fresh(whoOf(s, s.controller), s.view)
  }
  if (nav.who && !nav.who.startsWith('?') && !s.addresses.includes(nav.who)) nav = fresh(whoOf(s, s.controller), s.view)
  if (s.addresses.length === 1 && nav.who !== s.addresses[0]) nav = { ...nav, who: s.addresses[0] }
  // Walking the controllers: when several and none is named, each in turn,
  // unless somebody used the frame within the cycle.
  if (s.cycle > 0 && s.addresses.length > 1 && !s.controller && now - nav.at > s.cycle * 60000) {
    const turn = Math.floor(now / (s.cycle * 60000)) % s.addresses.length
    nav = { ...nav, who: s.addresses[turn], view: s.view === 'main' ? 'main' : s.view }
  }
  return nav
}

// Somebody picked a controller or a view on the frame: kept on its disk.
function go(nav: Nav, who: string, view: string) {
  const next: Nav = { who, view, page: -1, focus: -1, keyed: nav.keyed, at: Date.now() }
  remember('nav', next)
  frameos.setState('picked', JSON.stringify({ who, view }))
  return next
}

// ---------------------------------------------------------------- readings

type Fail = { n: number; at: number; text: string }
const failOf = (address: string): Fail | null => recall(`fail:${address}`)
function failed(address: string, text: string, now: number) {
  const fail = failOf(address)
  remember(`fail:${address}`, { n: (fail?.n || 0) + 1, at: now, text })
}
const waitOf = (fail: Fail) => Math.min(60000, 5000 * 2 ** Math.min(4, fail.n - 1))

function lightOf(app, address: string): Light | null {
  return recall(`light:${address}`) || (jsonOf(kept(app, 'lights')) || {})[address] || null
}
function setLight(address: string, light: Light) {
  remember(`light:${address}`, light)
}

// The controller's state, read again when it is older than `gap`, and kept
// with its last problem.
function fresh(app, address: string, now: number, gap: number): { light: Light | null; problem: string } {
  const light = lightOf(app, address)
  const fail = failOf(address)
  if (light && light.at && now - light.at < gap && !fail) return { light, problem: '' }
  if (fail && now - fail.at < waitOf(fail)) return { light, problem: fail.text }
  const got = readLight(address, light, now)
  if (got.light) {
    setLight(address, got.light)
    remember(`fail:${address}`, null)
    if (got.names) storeCatalog(app, got.light, got.names, now)
    return { light: got.light, problem: '' }
  }
  failed(address, got.problem || 'No answer.', now)
  return { light, problem: got.problem || '' }
}

// The LEDs now, at most every `every` ms; null where this WLED does not
// serve them (checked again after a day, or on new firmware).
function liveOf(address: string, light: Light, now: number, every: number): Live | null {
  if (light.noLive && now - light.noLive < LIVE_AGAIN_MS) return null
  const held: Live | null = recall(`live:${address}`)
  if (held && now - held.at < every - 300) return held
  const got = readLive(address, now)
  if (got.live) {
    remember(`live:${address}`, got.live)
    return got.live
  }
  if (got.none) {
    setLight(address, { ...light, noLive: now })
    remember(`live:${address}`, null)
    return null
  }
  return held && now - held.at < every * 3 ? held : null
}

function storeCatalog(app, light: Light, catalog: Catalog, now: number) {
  const all = { ...(jsonOf(kept(app, 'catalogs')) || {}) }
  all[catalogKey(light)] = { ...catalog, at: now }
  const keys = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0))
  for (const key of keys.slice(3)) delete all[key]
  keep('catalogs', all)
}

// The effects' and palettes' names of this controller's firmware.
function catalogOf(app, address: string, light: Light, now: number): Catalog | null {
  const key = catalogKey(light)
  const all = jsonOf(kept(app, 'catalogs')) || {}
  if (all[key]) return all[key]
  const tried = Number(recall(`catalog:${key}`) || 0)
  if (now - tried < 60000) return null
  remember(`catalog:${key}`, now)
  const got = readCatalog(address, light)
  if (!got.catalog) return null
  storeCatalog(app, light, got.catalog, now)
  return got.catalog
}

// The palettes' colors this controller sent, with the pages asked for.
function swatchesOf(app, address: string, light: Light, ids: number[], now: number): Swatches {
  const all = jsonOf(kept(app, 'swatches')) || {}
  const tag = `${light.vid}/${light.palc}/${light.cpal}`
  let sw: Swatches = all[address] && all[address].tag === tag ? all[address] : { tag, per: perPage(light), m: 99, got: [], p: {} }
  if (sw.none) return sw
  const pages = [...new Set(ids.map((id) => pageOf(id, light, sw.per)))].filter((p) => !sw.got.includes(p) && p <= sw.m)
  if (!pages.length) return sw
  const tried = Number(recall(`palx:${address}`) || 0)
  if (now - tried < 30000) return sw
  const got = readSwatchPages(address, sw, pages.slice(0, 4))
  if (got.problem) remember(`palx:${address}`, now)
  sw = got.swatches
  keep('swatches', { ...all, [address]: sw })
  return sw
}

// The presets and playlists, read again when the file changed.
function presetsOf(app, address: string, light: Light, now: number, need: boolean): Preset[] | null {
  const all = jsonOf(kept(app, 'presets')) || {}
  const had = all[address]
  if (had && (had.pmt === light.pmt || !need) && now - had.at < PRESETS_AGAIN_MS) return had.list
  if (had && !need) return had.list
  const tried = Number(recall(`presets:${address}`) || 0)
  if (now - tried < 30000) return had ? had.list : null
  remember(`presets:${address}`, now)
  const got = readPresets(address, light)
  if (!got.list) return had ? had.list : null
  keep('presets', { ...all, [address]: { pmt: light.pmt, at: now, list: got.list } })
  return got.list
}

// What the scene keeps on the disk of the lights: their last state, so a
// frame that wakes shows them before it reads them again.
function saveLights(app, s: Settings) {
  const disk = jsonOf(kept(app, 'lights')) || {}
  const next: Record<string, Light> = {}
  let changed = false
  for (const address of s.addresses) {
    const light: Light | null = recall(`light:${address}`) || disk[address] || null
    if (!light) continue
    next[address] = light
    const old = disk[address]
    if (!old || JSON.stringify({ ...old, at: 0 }) !== JSON.stringify({ ...light, at: 0 }) || light.at - old.at > 1800000) changed = true
  }
  if (Object.keys(disk).length !== Object.keys(next).length) changed = true
  if (changed) keep('lights', next)
}

// ---------------------------------------------------------------- what the lights show

const names = (text: string) => (text ? text.split('\n') : [])
function usesFor(catalog: Catalog | null, fx: number): Uses {
  if (!catalog || !catalog.meta) return usesOf(null, fx)
  return usesOf(names(catalog.meta)[fx] ?? '', fx)
}
function effectName(catalog: Catalog | null, fx: number) {
  return (catalog && names(catalog.fx)[fx]) || `Effect ${fx}`
}
function paletteName(catalog: Catalog | null, light: Light, id: number) {
  if (!catalog) return `Palette ${id}`
  const found = paletteIds(light, names(catalog.pal)).find(([pid]) => pid === id)
  return found ? found[1] : `Palette ${id}`
}

// A palette's stops as colors: "IIRRGGBB" each, or the segment's colors
// ("c1".."c3") and random ones ("r"), spread evenly.
const RANDOM = ['ff3d6e', 'ffd23f', '3ddc97', '4d7cff', 'b44dff']
export function stopsOf(text: string | undefined, light: Light): Stop[] {
  if (!text) return []
  const parts = text.split(',')
  const out: Stop[] = []
  parts.forEach((part, i) => {
    const even = parts.length > 1 ? i / (parts.length - 1) : 0
    if (/^[0-9a-f]{8}$/i.test(part)) out.push({ at: parseInt(part.slice(0, 2), 16) / 255, hex: part.slice(2).toLowerCase() })
    else if (/^c[123]$/.test(part)) out.push({ at: even, hex: light.cols[Number(part[1]) - 1] || '000000' })
    else out.push({ at: even, hex: RANDOM[i % RANDOM.length] })
  })
  if (out.length === 1) out.push({ at: 1, hex: out[0].hex })
  return out
}
function colorAt(stops: Stop[], at: number) {
  if (!stops.length) return '000000'
  if (at <= stops[0].at) return stops[0].hex
  for (let i = 1; i < stops.length; i++) {
    if (at <= stops[i].at) {
      const a = stops[i - 1]
      const b = stops[i]
      const f = b.at > a.at ? (at - a.at) / (b.at - a.at) : 0
      const ca = rgbOf(a.hex)
      const cb = rgbOf(b.hex)
      return hexOf([0, 1, 2].map((k) => ca[k] + (cb[k] - ca[k]) * f))
    }
  }
  return stops[stops.length - 1].hex
}

// The strip as set, where the LEDs themselves cannot be read: the palette
// across it when the effect uses one, else the effect's colors.
export function asSet(light: Light, uses: Uses, stops: Stop[], n: number): string[] {
  const out: string[] = []
  if (!light.on) return new Array(n).fill('000000')
  if (light.fx !== 0 && uses.pal && stops.length) {
    for (let i = 0; i < n; i++) out.push(colorAt(stops, n > 1 ? i / (n - 1) : 0))
    return out
  }
  let slots = uses.slots.map((i) => light.cols[i]).filter((hex) => hex && lit(hex))
  if (!slots.length) slots = [light.cols[0] && lit(light.cols[0]) ? light.cols[0] : 'ffa000']
  if (light.fx === 0) slots = slots.slice(0, 1)
  for (let i = 0; i < n; i++) out.push(slots[Math.floor(i / 3) % slots.length])
  return out
}

// Colors made bright enough to see on a screen, the LEDs' differences kept:
// the LEDs' own brightness shown as a little less light, not as black.
function shown(colors: string[], bri: number, measured: boolean) {
  const b = 0.55 + 0.45 * Math.max(0, Math.min(1, bri / 255))
  let top = 0
  for (const hex of colors) top = Math.max(top, ...rgbOf(hex))
  if (top < 8) return colors.map(() => '000000')
  const k = measured ? (255 * b) / top : b
  return colors.map((hex) => hexOf(rgbOf(hex).map((v) => v * k)))
}

type Strand = { colors: string[]; live: boolean; mw: number; mh: number }
function strandOf(light: Light, live: Live | null, uses: Uses, stops: Stop[], now: number): Strand {
  if (live && light.on && live.hex.length >= 6) {
    const colors: string[] = []
    for (let i = 0; i + 6 <= live.hex.length; i += 6) colors.push(live.hex.slice(i, i + 6))
    const mw = live.w || (light.mw && colors.length === light.mw * light.mh ? light.mw : 0)
    const mh = live.h || (light.mh && colors.length === light.mw * light.mh ? light.mh : 0)
    return { colors: shown(colors, light.bri, true), live: true, mw, mh }
  }
  // A matrix as a grid of at most 256 cells, every second or fourth LED
  // each way as WLED's own live view does.
  const matrix = light.mw > 0 && light.mh > 0 && light.mw * light.mh <= 4096
  const step = !matrix ? 1 : light.mw * light.mh > 1024 ? 4 : light.mw * light.mh > 256 ? 2 : 1
  const mw = matrix ? Math.ceil(light.mw / step) : 0
  const mh = matrix ? Math.ceil(light.mh / step) : 0
  const count = matrix ? mw * mh : Math.max(1, Math.min(light.count || 30, 150))
  const colors = shown(asSet(light, uses, stops, count), light.bri, false)
  return { colors, live: false, mw, mh }
}

// ---------------------------------------------------------------- commands from the settings

const norm = (text: string) => text.toLowerCase().replace(/^[*~\s]+|[~\s]+$/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
// The item a name or a number means: the same name, else one that starts
// with it, else one that has it.
export function findByName(items: [number, string, ...any[]][], wanted: string): [number, string] | null {
  const w = norm(wanted)
  if (!w) return null
  if (/^\d+$/.test(w)) {
    const found = items.find(([id]) => id === Number(w))
    return found ? [found[0], found[1]] : null
  }
  for (const test of [(n: string) => n === w, (n: string) => n.startsWith(w), (n: string) => n.includes(w)]) {
    const found = items.find(([, name]) => test(norm(name)))
    if (found) return [found[0], found[1]]
  }
  return null
}

function effectItems(catalog: Catalog, light: Light): [number, string, Uses][] {
  const metas = catalog.meta ? names(catalog.meta) : null
  const matrix = light.mw > 0 && light.mh > 0
  const out: [number, string, Uses][] = []
  names(catalog.fx).forEach((name, id) => {
    if (!name || name === 'RSVD' || name === '-') return
    const uses = metas ? usesOf(metas[id] ?? '', id) : usesOf(null, id)
    if (uses.d2 && !matrix) return
    out.push([id, name, uses])
  })
  return out.sort((a, b) => (a[0] === 0 ? -1 : b[0] === 0 ? 1 : a[1].localeCompare(b[1])))
}

// The "do it once" settings, done at this render for the controller shown
// (every controller when the list shows) and emptied, whatever came of them.
function runCommands(app, s: Settings, nav: Nav, now: number) {
  const asked: Record<string, string> = {}
  for (const name of COMMANDS) {
    const value = String(app.state[name] ?? '').trim()
    if (value) asked[name] = value
  }
  if (!Object.keys(asked).length) return
  for (const name of Object.keys(asked)) keep(name, '')
  // A render that came before the emptied fields did: done already.
  const sig = JSON.stringify(asked)
  const did = recall('did')
  if (did && did.sig === sig && now - did.at < 15000) return
  remember('did', { sig, at: now })
  const targets = nav.who && !nav.who.startsWith('?') ? [nav.who] : s.addresses
  const lines: string[] = []
  let bad = false
  for (const address of targets) {
    const { light, problem } = fresh(app, address, now, 0)
    if (!light || problem) {
      lines.push(problem || `${hostOf(address)} did not answer.`)
      bad = true
      continue
    }
    const who = light.name
    const done: string[] = []
    const change: any = {}
    const seg: any = {}
    if (asked.turn) {
      const turn = asked.turn.toLowerCase()
      if (turn === 'on' || turn === 'off') change.on = turn === 'on'
      else if (turn === 'toggle') change.on = 't'
    }
    if (asked.brightness !== undefined) {
      const pct = Number(asked.brightness.replace('%', ''))
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        lines.push(`Brightness "${asked.brightness}" is not a number from 0 to 100.`)
        bad = true
      } else if (pct === 0) change.on = false
      else {
        change.bri = Math.max(1, Math.round(pct * 2.55))
        if (change.on === undefined) change.on = true
        done.push(`${Math.round(pct)}%`)
      }
    }
    if (asked.color !== undefined) {
      const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(asked.color)
      if (!m) {
        lines.push(`"${asked.color}" is not a color like #ff8800.`)
        bad = true
      } else {
        const hex = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1]
        seg.col = [rgbOf(hex.toLowerCase())]
        done.push(`color #${hex.toLowerCase()}`)
      }
    }
    const catalog = asked.effect || asked.palette ? catalogOf(app, address, light, now) : null
    if (asked.effect) {
      const found = catalog ? findByName(effectItems(catalog, light), asked.effect) : null
      if (found) {
        seg.fx = found[0]
        seg.fxdef = true
        done.push(`effect ${found[1]}`)
      } else {
        lines.push(catalog ? `${who} has no effect called "${asked.effect}".` : `${who} did not send its effects' names.`)
        bad = true
      }
    }
    if (asked.palette) {
      const found = catalog ? findByName(paletteIds(light, names(catalog.pal)), asked.palette) : null
      if (found) {
        seg.pal = found[0]
        done.push(`palette ${found[1]}`)
      } else {
        lines.push(catalog ? `${who} has no palette called "${asked.palette}".` : `${who} did not send its palettes' names.`)
        bad = true
      }
    }
    let base = light
    if (asked.preset) {
      const list = presetsOf(app, address, light, now, true)
      const found = list ? findByName(list, asked.preset) : null
      if (found) {
        // A preset is applied on its own, before the rest: WLED loads it
        // after it answers, and the rest goes on top of it.
        const sent = send(address, { ps: found[0] }, light, now)
        if (sent.light) {
          base = { ...sent.light, ps: found[0] }
          setLight(address, base)
          remember(`live:${address}`, null)
          done.unshift(`preset ${found[1]}`)
        } else {
          lines.push(sent.problem || `${who} did not take the preset.`)
          bad = true
        }
      } else {
        lines.push(list ? `${who} has no preset called "${asked.preset}".` : `${who} did not send its presets.`)
        bad = true
      }
    }
    if (Object.keys(seg).length) change.seg = seg
    if (Object.keys(change).length) {
      const sent = send(address, change, base, now)
      if (sent.light) {
        setLight(address, sent.light)
        remember(`live:${address}`, null)
        if (change.on !== undefined && change.bri === undefined) done.unshift(sent.light.on ? 'turned on' : 'turned off')
        else if (change.on === false) done.unshift('turned off')
        if (seg.fx !== undefined && !sent.light.on) done.push('the lights are off')
      } else {
        lines.push(sent.problem || `${who} did not take the change.`)
        bad = true
        continue
      }
    } else if (asked.preset && done.length) {
      // Read again once the preset is in.
      setLight(address, { ...base, at: 0 })
    }
    if (done.length) lines.unshift(`${who}: ${done.join(', ')}.`)
  }
  if (lines.length) remember('said', { text: lines.join(' '), at: now, bad })
}

// ---------------------------------------------------------------- input

const ask = (what: any) => remember('ask', what)
const pendingOf = (): { who: string; on: boolean; bri: number; at: number } | null => recall('pending')

// A turn of the knob or a press of next and previous: 10% a step (5% a
// wheel notch); down past the lowest turns the lights off, up from off
// turns them on as they were.
export function stepped(on: boolean, bri: number, dir: number, step = 10) {
  if (!on) return dir > 0 ? { on: true, bri } : { on: false, bri }
  const pct = Math.round(bri / 2.55)
  const next = dir > 0 ? Math.min(100, Math.floor(pct / step) * step + step) : Math.ceil(pct / step) * step - step
  if (next <= 0) return { on: false, bri }
  return { on: true, bri: Math.max(1, Math.round(next * 2.55)) }
}

function turnKnob(who: string, dir: number, step: number) {
  const pending = pendingOf()
  const view = recall('view') || {}
  const base = pending && pending.who === who ? pending : { on: !!view.on, bri: Number(view.bri) || 128 }
  const next = stepped(base.on, base.bri, dir, step)
  remember('pending', { who, on: next.on, bri: next.bri, at: Date.now() })
}

function walk(by: number) {
  const view = recall('view') || {}
  const nav: Nav | null = recall('nav')
  if (!nav || !view.count) return false
  let focus = nav.focus
  if (!nav.keyed || focus < 0) focus = Math.max(0, Math.min(view.count - 1, view.first ?? 0))
  else focus = (focus + by + view.count) % view.count
  remember('nav', { ...nav, focus, keyed: true, page: Math.floor(focus / Math.max(1, view.per)), at: Date.now() })
  return true
}
function turnPage(by: number) {
  const view = recall('view') || {}
  const nav: Nav | null = recall('nav')
  if (!nav || !view.pages) return false
  const page = Math.max(0, Math.min(view.pages - 1, (nav.page < 0 ? view.page : nav.page) + by))
  remember('nav', { ...nav, page, focus: nav.keyed ? page * view.per : nav.focus, at: Date.now() })
  return true
}

const KEYS: Record<string, string> = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'primary', ' ': 'primary', Escape: 'back',
  Backspace: 'back', PageDown: 'forward', PageUp: 'pageBack',
}

export function onEvent(app, context) {
  const p = context.payload || {}
  const event = context.event
  let key = ''
  if (event === 'button') {
    if ((p.action || 'press') !== 'press') return false
    key = p.role === 'menu' ? '' : String(p.role || '')
  } else if (event === 'back' || event === 'forward') key = event
  else if (event === 'keyDown') {
    if (p.ctrl || p.alt || p.meta) return false
    key = KEYS[String(p.key)] || ''
  } else if (event === 'wheel') key = Number(p.deltaY) > 0 ? 'wheelDown' : Number(p.deltaY) < 0 ? 'wheelUp' : ''
  else if (event === 'swipe') key = p.direction === 'left' ? 'forward' : p.direction === 'right' ? 'pageBack' : ''
  if (!key) return false
  const view = recall('view') || {}
  const nav: Nav | null = recall('nav')
  if (!nav || !view.kind || view.kind === 'setup') return false
  const knob = isOn(app.state.knob)

  if (view.kind === 'main') {
    if (key === 'back') {
      if (!view.toList) return false
      go(nav, '', 'main')
      return true
    }
    if (!knob && key !== 'wheelUp' && key !== 'wheelDown') return false
    if (key === 'primary') {
      remember('pending', null)
      ask({ who: nav.who, change: { on: 't' } })
      return true
    }
    const dir = ['next', 'up', 'right', 'wheelUp'].includes(key) ? 1 : ['prev', 'down', 'left', 'wheelDown'].includes(key) ? -1 : 0
    if (!dir) return false
    turnKnob(nav.who, dir, key.startsWith('wheel') ? 5 : 10)
    return true
  }

  // A list of effects, palettes, presets or controllers.
  if (key === 'back') {
    if (view.kind === 'picker') return false
    go(nav, nav.who, 'main')
    return true
  }
  if (key === 'forward') return turnPage(1)
  if (key === 'pageBack') return turnPage(-1)
  if (key === 'next' || key === 'right' || key === 'wheelDown') return walk(1)
  if (key === 'prev' || key === 'left' || key === 'wheelUp') return walk(-1)
  if (key === 'down') return walk(view.cols || 1)
  if (key === 'up') return walk(-(view.cols || 1))
  if (key === 'primary') {
    if (!nav.keyed || nav.focus < 0) return walk(0)
    const item = (view.ids || [])[nav.focus % Math.max(1, view.per)]
    if (item === undefined) return false
    pick(nav, view.kind, item)
    return true
  }
  return false
}

// An item of a list picked by a tap or the Action key.
function pick(nav: Nav, kind: string, item: any) {
  if (kind === 'picker') go(nav, String(item), 'main')
  else if (kind === 'effects') ask({ who: nav.who, change: { seg: { fx: item, fxdef: true } } })
  else if (kind === 'palettes') ask({ who: nav.who, change: { seg: { pal: item } } })
  else if (kind === 'presets') ask({ who: nav.who, change: { ps: item }, preset: true })
}

// ---------------------------------------------------------------- the render

export function get(app, context) {
  written = {}
  const now = Date.now()
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const fast = app.frame.fast !== false
  const t = themeOf(app)
  const scale = Number(app.frame.scale) || 1
  const z = sizer(W, H, scale)
  const s = settingsOf(app)

  if (!s.addresses.length) {
    remember('view', { kind: 'setup' })
    return <Setup t={t} z={round ? z : sizer(W, H, scale, H >= W * 1.2 ? [330, 560] : Math.min(W, H) < 360 ? [600, 360] : [600, 400])} W={W} H={H} round={round} scale={scale} />
  }

  let nav = navOf(app, s, now)
  const gap = fast ? 10000 : 4000
  // A controller named in the settings: found by its name once the names
  // are in.
  let notFound = ''
  if (nav.who.startsWith('?')) {
    const wanted = nav.who.slice(1)
    const items: [number, string][] = []
    s.addresses.forEach((address, i) => {
      const { light } = fresh(app, address, now, gap)
      if (light) items.push([i, light.name])
    })
    const found = findByName(items, wanted)
    if (found) nav = { ...nav, who: s.addresses[found[0]] }
    else {
      nav = { ...nav, who: '' }
      notFound = `No controller is called "${wanted}". Showing them all.`
    }
  }
  runCommands(app, s, nav, now)

  // What was asked by a tap or a key.
  const asked = recall('ask')
  if (asked) remember('ask', null)
  if (asked && asked.again) for (const address of s.addresses) remember(`fail:${address}`, null)
  if (asked && asked.change && asked.who) {
    const { light } = fresh(app, asked.who, now, 60000)
    if (light) {
      const sent = send(asked.who, asked.change, light, now)
      if (sent.light) {
        setLight(asked.who, asked.preset ? { ...sent.light, at: 0, ps: asked.change.ps } : sent.light)
        remember(`live:${asked.who}`, null)
      } else remember('said', { text: sent.problem, at: now, bad: true })
    }
  }
  const pending = pendingOf()
  let waiting = false
  if (pending) {
    if (!fast || now - pending.at >= SEND_AFTER_MS) {
      remember('pending', null)
      const light = lightOf(app, pending.who)
      if (light) {
        const sent = send(pending.who, pending.on ? { on: true, bri: pending.bri } : { on: false }, light, now)
        if (sent.light) {
          setLight(pending.who, sent.light)
          remember(`live:${pending.who}`, null)
        } else remember('said', { text: sent.problem, at: now, bad: true })
      }
    } else waiting = true
  }

  const said = recall('said')
  const message = notFound || (said && now - said.at < (fast ? SAID_FOR_MS : 24 * 3600000) ? said.text : '')
  const messageBad = !!notFound || !!(said && said.bad)
  if (said && !fast) remember('said', null)
  const toList = s.addresses.length > 1
  let sleep = 0
  const wake = (seconds: number) => {
    if (seconds > 0 && (!sleep || seconds < sleep)) sleep = seconds
  }
  if (waiting && pending) wake(Math.max(0.1, (SEND_AFTER_MS - (now - pending.at)) / 1000))
  if (said && fast && now - said.at < SAID_FOR_MS) wake((SAID_FOR_MS - (now - said.at)) / 1000 + 0.2)
  if (s.cycle > 0 && s.addresses.length > 1 && !s.controller) wake(Math.max(1, (s.cycle * 60000 - (now % (s.cycle * 60000))) / 1000))
  const liveMs = s.liveEvery > 0 ? Math.max(500, s.liveEvery * 1000) : 0

  let out
  if (!nav.who) {
    // ------------------------------------------------ the list of controllers
    const tiles: Tile[] = s.addresses.map((address) => {
      const { light, problem } = fresh(app, address, now, gap)
      if (!light) return { address, light: null, problem, strand: null }
      const catalog = catalogOf(app, address, light, now)
      const uses = usesFor(catalog, light.fx)
      const sw = swatchesOf(app, address, light, [light.pal], now)
      const live = !problem && light.on && (!fast || liveMs) ? liveOf(address, light, now, fast ? Math.max(liveMs, 4000) : 0) : null
      return { address, light, problem, strand: strandOf(light, live, uses, stopsOf(sw.p[String(light.pal)], light), now) }
    })
    if (fast && liveMs && tiles.some((tile) => tile.strand && tile.strand.live)) wake(Math.max(4, s.liveEvery))
    const grid = gridOf(z, W, H, round, 'picker', fast, message ? 1 : 0)
    if (tiles.length <= 2 && !round) grid.cols = Math.min(grid.cols, tiles.length)
    grid.per = grid.cols * grid.rows
    const pages = Math.max(1, Math.ceil(tiles.length / grid.per))
    let page = nav.page >= 0 ? nav.page : 0
    if (nav.keyed && nav.focus >= 0) page = Math.floor(nav.focus / grid.per)
    page = Math.max(0, Math.min(pages - 1, page))
    if (nav.page !== page) nav = { ...nav, page }
    const shownTiles = tiles.slice(page * grid.per, page * grid.per + grid.per)
    remember('view', {
      kind: 'picker', count: tiles.length, per: grid.per, cols: grid.cols, pages, page, ids: shownTiles.map((tile) => tile.address), first: page * grid.per,
    })
    out = (
      <Picker t={t} z={z} W={W} H={H} nav={nav} tiles={shownTiles} all={tiles} grid={grid} page={page} pages={pages} message={message} bad={messageBad} />
    )
  } else {
    const address = nav.who
    const { light, problem } = fresh(app, address, now, gap)
    if (!light) {
      remember('view', { kind: 'main', toList })
      wake(fast ? 15 : 0)
      out = <Trouble t={t} z={z} W={W} H={H} round={round} address={address} problem={problem} toList={toList} nav={nav} />
    } else if (nav.view === 'main') {
      // ------------------------------------------------ one controller
      const catalog = catalogOf(app, address, light, now)
      const uses = usesFor(catalog, light.fx)
      const sw = swatchesOf(app, address, light, [light.pal], now)
      const stops = stopsOf(sw.p[String(light.pal)], light)
      const live = !problem && light.on && (!fast || liveMs) ? liveOf(address, light, now, fast ? liveMs : 0) : null
      const strand = strandOf(light, live, uses, stops, now)
      const list = light.ps > 0 || light.pl > 0 ? presetsOf(app, address, light, now, false) : null
      const preset = (list || []).find(([id]) => id === light.pl) || (list || []).find(([id]) => id === light.ps) || null
      const p = pending && pending.who === address ? pending : null
      const level = { on: p ? p.on : light.on, bri: p ? p.bri : light.bri }
      remember('view', { kind: 'main', toList, on: level.on, bri: level.bri })
      const noLive = (lightOf(app, address) || light).noLive
      if (fast && liveMs && light.on && !problem && !(noLive && now - noLive < LIVE_AGAIN_MS)) wake(s.liveEvery)
      if (fast && problem) wake(waitOf(failOf(address) || { n: 1, at: now, text: '' }) / 1000)
      const card: Card = {
        light, level, strand, uses, stops, problem, message, bad: messageBad, toList,
        effect: effectName(catalog, light.fx), palette: paletteName(catalog, light, light.pal), preset,
      }
      out = round ? <RoundMain t={t} z={z} D={Math.min(W, H)} nav={nav} c={card} /> : <Main t={t} z={sizer(W, H, scale, H >= W * 1.25 ? [320, 520] : [360, Math.min(W, H) < 360 ? 370 : 440])} W={W} H={H} nav={nav} c={card} />
    } else {
      // ------------------------------------------------ a list to pick from
      const catalog = nav.view === 'presets' ? null : catalogOf(app, address, light, now)
      let items: Item[] = []
      let active = -1
      let note = ''
      if (nav.view === 'effects') {
        items = catalog
          ? effectItems(catalog, light).map(([id, name, uses]) => ({ id, name, tags: [uses.d2 ? '2D' : '', uses.sound ? 'Sound' : ''].filter(Boolean), detail: usesText(uses) }))
          : []
        active = light.fx
        if (!catalog) note = `${light.name} did not send its effects.`
      } else if (nav.view === 'palettes') {
        items = catalog ? paletteIds(light, names(catalog.pal)).map(([id, name]) => ({ id, name, tags: [] })) : []
        active = light.pal
        if (!catalog) note = `${light.name} did not send its palettes.`
      } else {
        const list = presetsOf(app, address, light, now, true)
        items = (list || []).map(([id, name, ql, playlist]) => ({ id, name, tags: [playlist ? 'Playlist' : '', ql].filter(Boolean) }))
        active = light.pl > 0 ? light.pl : light.ps
        if (!list) note = `${light.name} did not send its presets.`
        else if (!list.length) note = `${light.name} has no presets yet. Save one in the WLED app and it shows here.`
      }
      const oldPalettes = `WLED ${light.ver} does not send its palettes' colors (WLED 0.14 and newer do).`
      const keptSw = (jsonOf(kept(app, 'swatches')) || {})[address]
      if (nav.view === 'palettes' && keptSw && keptSw.none && keptSw.tag === `${light.vid}/${light.palc}/${light.cpal}`) note = oldPalettes
      const activeAt = items.findIndex((item) => item.id === active)
      // The tiles of the page shown, below the lines of news there are.
      const lay = (lines: number) => {
        const grid = gridOf(z, W, H, round, nav.view, fast, lines)
        const pages = Math.max(1, Math.ceil(items.length / grid.per))
        let page = nav.page >= 0 ? nav.page : Math.max(0, Math.floor(Math.max(0, activeAt) / grid.per))
        if (nav.keyed && nav.focus >= 0) page = Math.floor(Math.min(nav.focus, items.length - 1) / grid.per)
        page = Math.max(0, Math.min(pages - 1, page))
        return { grid, pages, page, shownItems: items.slice(page * grid.per, page * grid.per + grid.per) }
      }
      const lines = () => (message ? 1 : 0) + (note || (problem && items.length) ? 1 : 0)
      let { grid, pages, page, shownItems } = lay(lines())
      if (nav.view === 'palettes' && catalog) {
        const sw = swatchesOf(app, address, light, shownItems.map((item) => item.id), now)
        if (sw.none && !note) {
          note = oldPalettes
          ;({ grid, pages, page, shownItems } = lay(lines()))
        }
        for (const item of shownItems) item.stops = stopsOf(sw.p[String(item.id)], light)
        if (!sw.none && shownItems.some((item) => !sw.p[String(item.id)]) && fast) wake(0.2)
      }
      if (nav.page !== page) nav = { ...nav, page }
      remember('view', {
        kind: nav.view, count: items.length, per: grid.per, cols: grid.cols, pages, page, ids: shownItems.map((item) => item.id),
        first: activeAt >= page * grid.per && activeAt < (page + 1) * grid.per ? activeAt : page * grid.per,
      })
      out = (
        <List t={t} z={z} W={W} H={H} round={round} nav={nav} light={light} kind={nav.view} items={shownItems} active={active}
          page={page} pages={pages} grid={grid} note={note || problem} problem={problem} message={message} bad={messageBad} />
      )
    }
  }
  remember('nav', nav)
  saveLights(app, s)
  if (sleep) frameos.setNextSleep(Math.round(sleep * 100) / 100)
  return out
}

// ---------------------------------------------------------------- pieces

type Card = {
  light: Light
  level: { on: boolean; bri: number }
  strand: Strand
  uses: Uses
  stops: Stop[]
  problem: string
  message: string
  bad: boolean
  toList: boolean
  effect: string
  palette: string
  preset: Preset | null
}
type Tile = { address: string; light: Light | null; problem: string; strand: Strand | null }
type Item = { id: number; name: string; tags: string[]; stops?: Stop[]; detail?: string }

// What an effect plays with, in a few words.
function usesText(uses: Uses) {
  const parts: string[] = []
  if (uses.pal) parts.push('palette')
  if (uses.slots.length) parts.push(uses.slots.length === 1 ? '1 color' : `${uses.slots.length} colors`)
  if (!parts.length) return ''
  const text = parts.join(', ')
  return text[0].toUpperCase() + text.slice(1)
}

const pct = (bri: number) => Math.max(1, Math.round(bri / 2.55))
const ampsOf = (mA: number) => (mA >= 100 ? `${(mA / 1000).toFixed(mA >= 10000 ? 0 : 1)} A` : '')

function Pill({ t, z, text, tone, icon }: { t: Theme; z: Sizes; text: string; tone?: string; icon?: string }) {
  return (
    <div className={`flex items-center gap-[${z.s(5)}px] rounded-full px-[${z.s(10)}px] py-[${z.s(4)}px] ${tone || t.pill}`}>
      {icon ? <Icon name={icon} size={z.f(14)} /> : null}
      <span className={`text-[${z.f(13)}px] font-semibold`}>{text}</span>
    </div>
  )
}

function LivePill({ t, z, c }: { t: Theme; z: Sizes; c: Card }) {
  if (c.problem) return <Pill t={t} z={z} text="Not reachable" tone={t.banner} icon="offline" />
  if (c.light.rt) return <Pill t={t} z={z} text={`Lit from ${c.light.rt}`} tone={t.good} />
  if (!c.level.on) return <Pill t={t} z={z} text="Off" />
  return c.strand.live ? <Pill t={t} z={z} text="Live" tone={t.good} /> : <Pill t={t} z={z} text="As set" />
}

function Header({ t, z, title, sub, back, right }: { t: Theme; z: Sizes; title: string; sub: string; back?: any; right?: any }) {
  return (
    <div className={`flex items-center gap-[${z.s(12)}px] h-[${z.s(48)}px]`}>
      {back ? (
        <div onClick={back} className={`flex items-center justify-center w-[${z.s(44)}px] h-[${z.s(44)}px] rounded-full ${t.button}`}>
          <Icon name="back" size={z.s(24)} />
        </div>
      ) : null}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.f(24)}px] font-bold leading-tight truncate`}>{title}</span>
        {sub ? <span className={`text-[${z.f(14)}px] leading-tight truncate ${t.muted}`}>{sub}</span> : null}
      </div>
      {right || null}
    </div>
  )
}

// How tall a Toast of this text is, up to three lines.
function toastHeight(z: Sizes, text: string, w: number) {
  if (!text) return 0
  const perLine = Math.max(10, Math.floor((w - z.s(28) - z.f(18) - z.s(10)) / (z.f(15) * 0.5)))
  const lines = Math.min(3, Math.ceil(text.length / perLine))
  return Math.ceil(z.s(20) + lines * z.f(15) * 1.25) + 2
}

// A line of news: what a command did (good), what went wrong (bad, with
// Try again when `again`), or a note.
function Toast({ t, z, text, bad, again, note }: { t: Theme; z: Sizes; text: string; bad: boolean; again?: boolean; note?: boolean }) {
  if (!text) return null
  return (
    <div onClick={again ? () => ask({ again: true }) : undefined}
      className={`flex items-center gap-[${z.s(10)}px] rounded-[${z.s(14)}px] px-[${z.s(14)}px] py-[${z.s(10)}px] ${note ? t.pill : bad ? t.banner : t.good}`}>
      <Icon name={note ? 'lights' : bad ? (again ? 'refresh' : 'offline') : 'check'} size={z.f(18)} />
      <span className={`flex-1 text-[${z.f(15)}px] leading-tight line-clamp-3`}>{text}</span>
    </div>
  )
}

// The brightness dial with the power button in its middle. A tap on the ring
// sets the brightness there.
function Dial({ t, z, D, c, nav }: { t: Theme; z: Sizes; D: number; c: Card; nav: Nav }) {
  const B = Math.round(D * 0.46)
  const onRing = (e: any) => {
    const f = levelAt(e.localX ?? 0, e.localY ?? 0, D)
    if (f === null) return
    remember('pending', { who: nav.who, on: true, bri: Math.max(1, Math.round(f * 255)), at: 0 })
  }
  return (
    <div onClick={onRing} className={`relative w-[${D}px] h-[${D}px]`}>
      <BeadDial t={t} D={D} level={c.level.bri / 255} on={c.level.on} colors={c.strand.colors} />
      <div onClick={() => ask({ who: nav.who, change: { on: 't' } })}
        className={`absolute left-[${Math.round((D - B) / 2)}px] top-[${Math.round((D - B) / 2)}px] w-[${B}px] h-[${B}px] rounded-full flex flex-col items-center justify-center gap-[${z.s(2)}px] ${c.level.on ? t.primary : t.button}`}>
        <Icon name="power" size={Math.round(B * 0.3)} />
        <span className={`text-[${Math.max(12, Math.round(B * 0.2))}px] font-bold leading-none`}>{c.level.on ? `${pct(c.level.bri)}%` : 'Off'}</span>
      </div>
      <div className={`absolute left-0 top-[${Math.round(D * 0.86)}px] w-[${D}px] flex justify-center`}>
        <span className={`text-[${z.f(13)}px] ${t.muted}`}>Brightness</span>
      </div>
    </div>
  )
}

function CardBox({ t, z, icon, label, onClick, children, grow, dim }: { t: Theme; z: Sizes; icon: string; label: string; onClick?: any; children?: any; grow?: boolean; dim?: boolean }) {
  return (
    <div onClick={onClick}
      className={`flex flex-col justify-center gap-[${z.s(4)}px] min-w-0 ${grow ? 'flex-1' : ''} rounded-[${z.s(16)}px] px-[${z.s(14)}px] py-[${z.s(8)}px] ${t.card}`}>
      <div className={`flex items-center gap-[${z.s(6)}px] ${t.muted}`}>
        <Icon name={icon} size={z.f(15)} />
        <span className={`flex-1 text-[${z.f(13)}px] uppercase truncate`}>{label}</span>
        {onClick ? <Icon name="next" size={z.f(15)} /> : null}
      </div>
      <div className={`flex flex-col gap-[${z.s(5)}px] ${dim ? 'opacity-60' : ''}`}>{children}</div>
    </div>
  )
}

function EffectCard({ t, z, c, nav, grow }: { t: Theme; z: Sizes; c: Card; nav: Nav; grow?: boolean }) {
  const slots = c.uses.slots.filter((i, n) => c.light.cols[i] && (n === 0 || lit(c.light.cols[i])))
  return (
    <CardBox t={t} z={z} icon="effects" label="Effect" grow={grow} onClick={() => go(nav, nav.who, 'effects')}>
      <div className={`flex items-center gap-[${z.s(8)}px]`}>
        <span className={`flex-1 text-[${z.f(21)}px] font-bold leading-tight truncate`}>{c.effect}</span>
        {slots.map((i) => <Swatch t={t} hex={c.light.cols[i]} size={z.s(22)} />)}
      </div>
      {t.look === 'high' && slots.length ? (
        <span className={`text-[${z.f(12)}px] truncate`}>{slots.map((i) => `#${c.light.cols[i]}`).join('  ')}</span>
      ) : null}
    </CardBox>
  )
}

function PaletteCard({ t, z, c, nav, w, grow }: { t: Theme; z: Sizes; c: Card; nav: Nav; w: number; grow?: boolean }) {
  return (
    <CardBox t={t} z={z} icon="palette" label={c.uses.pal ? 'Palette' : 'Palette (not used here)'} grow={grow} dim={!c.uses.pal}
      onClick={() => go(nav, nav.who, 'palettes')}>
      <span className={`text-[${z.f(19)}px] font-semibold leading-tight truncate`}>{c.palette}</span>
      {c.stops.length ? <PaletteBar t={t} id={`main${c.light.pal}`} stops={c.stops} w={w} h={z.s(12)} /> : null}
    </CardBox>
  )
}

function PresetCard({ t, z, c, nav, grow }: { t: Theme; z: Sizes; c: Card; nav: Nav; grow?: boolean }) {
  const name = c.preset ? c.preset[1] : c.light.ps > 0 ? `Preset ${c.light.ps}` : 'None'
  return (
    <CardBox t={t} z={z} icon={c.preset && c.preset[3] ? 'playlist' : 'presets'} label={c.light.pl > 0 ? 'Playlist' : 'Preset'} grow={grow}
      onClick={() => go(nav, nav.who, 'presets')}>
      <span className={`text-[${z.f(19)}px] font-semibold leading-tight truncate`}>{name}</span>
    </CardBox>
  )
}

function Levels({ t, z, c, nav }: { t: Theme; z: Sizes; c: Card; nav: Nav }) {
  const set = (key: string) => (f: number) => ask({ who: nav.who, change: { seg: { [key]: Math.round(f * 255) } } })
  if (!c.uses.sx && !c.uses.ix) return null
  return (
    <div className={`flex gap-[${z.s(10)}px]`}>
      {c.uses.sx ? <Level t={t} z={z} icon="speed" label={c.uses.sx} value={c.light.sx} onTap={set('sx')} /> : null}
      {c.uses.ix ? <Level t={t} z={z} icon="intensity" label={c.uses.ix} value={c.light.ix} onTap={set('ix')} /> : null}
    </div>
  )
}

function subOf(light: Light) {
  const parts = [light.mw && light.mh ? `${light.mw} x ${light.mh} LEDs` : `${light.count} LEDs`]
  if (light.segs > 1) parts.push(`${light.segs} segments`)
  if (light.nl >= 0) parts.push(`nightlight, ${Math.max(1, Math.round(light.nl / 60))} min left`)
  const amps = ampsOf(light.pwr)
  if (amps && light.on) parts.push(amps)
  if (light.ver) parts.push(`WLED ${light.ver}`)
  return parts.join(' · ')
}

// One controller on a rectangle: the strip on top, the dial, the cards.
function Main({ t, z, W, H, nav, c }: { t: Theme; z: Sizes; W: number; H: number; nav: Nav; c: Card }) {
  const pad = z.s(18)
  const gap = z.s(12)
  const matrix = c.strand.mw > 0 && c.strand.mh > 0
  const stripH = matrix ? z.s(H > 600 ? 150 : 104) : z.s(40)
  const toast = c.message || c.problem
  const toastH = toastHeight(z, toast, W - 2 * pad)
  const bodyH = H - 2 * pad - z.s(48) - stripH - 2 * gap - (toast ? toastH + gap : 0)
  const inner = W - 2 * pad
  const wide = W >= H * 1.25
  const tall = H >= W * 1.25
  const small = H < 360 || W < 360
  const header = (
    <Header t={t} z={z} title={c.light.name} sub={subOf(c.light)} back={c.toList ? () => go(nav, '', 'main') : undefined}
      right={<LivePill t={t} z={z} c={c} />} />
  )
  const strip = (
    <div className={`flex justify-center ${c.problem ? 'opacity-60' : ''}`}>
      <Strip t={t} colors={c.strand.colors} w={matrix ? Math.min(inner, stripH * Math.max(1, c.strand.mw / c.strand.mh)) : inner} h={stripH} mw={c.strand.mw} mh={c.strand.mh} />
    </div>
  )
  let body
  if (tall) {
    const D = Math.min(inner, Math.round(bodyH * 0.56))
    const half = Math.floor((inner - gap) / 2)
    body = (
      <div className={`flex flex-col flex-1 gap-[${gap}px]`}>
        <div className="flex justify-center"><Dial t={t} z={z} D={D} c={c} nav={nav} /></div>
        <EffectCard t={t} z={z} c={c} nav={nav} grow />
        <div className={`flex gap-[${gap}px] flex-1`}>
          <PaletteCard t={t} z={z} c={c} nav={nav} w={half - z.s(28)} grow />
          <PresetCard t={t} z={z} c={c} nav={nav} grow />
        </div>
        {small ? null : <Levels t={t} z={z} c={c} nav={nav} />}
      </div>
    )
  } else {
    // Wide: the speed and intensity under the cards; square: under both.
    const under = !wide && !small && !!(c.uses.sx || c.uses.ix)
    const topH = under ? bodyH - z.s(64) - gap : bodyH
    const D = Math.round(Math.min(topH, wide ? inner * 0.42 : inner * 0.48))
    const side = inner - D - z.s(18)
    body = (
      <div className={`flex flex-col flex-1 gap-[${gap}px]`}>
        <div className={`flex flex-1 gap-[${z.s(18)}px]`}>
          <div className={`flex items-center justify-center w-[${D}px]`}>
            <Dial t={t} z={z} D={D} c={c} nav={nav} />
          </div>
          <div className={`flex flex-col flex-1 min-w-0 gap-[${z.s(10)}px]`}>
            <EffectCard t={t} z={z} c={c} nav={nav} grow />
            <PaletteCard t={t} z={z} c={c} nav={nav} w={side - z.s(28)} grow />
            {small && toast ? null : <PresetCard t={t} z={z} c={c} nav={nav} grow />}
            {wide && !small ? <Levels t={t} z={z} c={c} nav={nav} /> : null}
          </div>
        </div>
        {under ? <Levels t={t} z={z} c={c} nav={nav} /> : null}
      </div>
    )
  }
  return (
    <div className={`relative flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${gap}px] ${t.page}`}>
      {header}
      {strip}
      {body}
      {toast ? (
        <div className={`flex flex-col justify-end h-[${toastH}px]`}>
          <Toast t={t} z={z} text={c.message || c.problem} bad={!c.message ? true : c.bad} again={!c.message && !!c.problem} />
        </div>
      ) : null}
    </div>
  )
}

// One controller on a round panel: the strip is the rim, the brightness the
// arc inside it, the power button in the middle.
function RoundMain({ t, z, D, nav, c }: { t: Theme; z: Sizes; D: number; nav: Nav; c: Card }) {
  const B = Math.round(D * 0.26)
  const R2 = D / 2 - 18 - 30
  const onRing = (e: any) => {
    const f = levelAt(e.localX ?? 0, e.localY ?? 0, D, (R2 - 24) / D, (R2 + 24) / D)
    if (f === null) return
    remember('pending', { who: nav.who, on: true, bri: Math.max(1, Math.round(f * 255)), at: 0 })
  }
  const button = (icon: string, view: string) => (
    <div onClick={() => go(nav, nav.who, view)} className={`flex items-center justify-center w-[${z.s(46)}px] h-[${z.s(46)}px] rounded-full ${t.button}`}>
      <Icon name={icon} size={z.s(22)} />
    </div>
  )
  const box = Math.round(R2 * 1.3)
  return (
    <div onClick={onRing} className={`relative w-[${D}px] h-[${D}px] ${t.page}`}>
      <LedRing t={t} D={D} colors={c.strand.colors} level={c.level.bri / 255} on={c.level.on} />
      <div className={`absolute left-[${Math.round((D - box) / 2)}px] top-[${Math.round(D / 2 - R2 * 0.78)}px] w-[${box}px] flex flex-col items-center gap-[${z.s(6)}px]`}>
        <div onClick={c.toList ? () => go(nav, '', 'main') : undefined} className={`flex items-center gap-[${z.s(4)}px] max-w-[${box}px]`}>
          {c.toList ? <Icon name="back" size={z.f(16)} className={t.muted} /> : null}
          <span className={`text-[${z.f(18)}px] font-bold truncate`}>{c.light.name}</span>
        </div>
        <div onClick={() => ask({ who: nav.who, change: { on: 't' } })}
          className={`w-[${B}px] h-[${B}px] rounded-full flex flex-col items-center justify-center ${c.level.on ? t.primary : t.button}`}>
          <Icon name="power" size={Math.round(B * 0.34)} />
          <span className={`text-[${Math.max(12, Math.round(B * 0.2))}px] font-bold leading-none`}>{c.level.on ? `${pct(c.level.bri)}%` : 'Off'}</span>
        </div>
        <span className={`text-[${z.f(16)}px] font-semibold truncate max-w-[${box}px]`}>{c.effect}</span>
        <span className={`text-[${z.f(13)}px] truncate max-w-[${box}px] ${t.muted}`}>
          {c.problem ? 'Not reachable' : c.strand.live ? `Live · ${c.palette}` : c.palette}
        </span>
        <div className={`flex gap-[${z.s(12)}px] pt-[${z.s(4)}px]`}>
          {button('effects', 'effects')}
          {button('palette', 'palettes')}
          {button('presets', 'presets')}
        </div>
      </div>
      {c.message ? (
        <div className={`absolute left-[${Math.round(D * 0.18)}px] top-[${Math.round(D * 0.7)}px] w-[${Math.round(D * 0.64)}px]`}>
          <Toast t={t} z={z} text={c.message} bad={c.bad} />
        </div>
      ) : null}
    </div>
  )
}

// How many tiles a page of a list holds.
function gridOf(z: Sizes, W: number, H: number, round: boolean, kind: string, fast: boolean, lines = 0) {
  const box = round ? insideCircle(W, H) : 0
  const w = round ? box : W - 2 * z.s(18)
  const h = round ? box : H - 2 * z.s(18)
  const cols = round ? (kind === 'picker' ? 1 : 2) : w >= 1000 ? 4 : w >= 680 ? 3 : w >= 330 ? 2 : 1
  const tileH = Math.round(z.s(kind === 'palettes' ? 72 : kind === 'picker' ? (round ? 84 : 112) : kind === 'effects' ? 66 : 60) * (fast ? 1 : 1.12))
  const gap = z.s(10)
  const room = h - z.s(48) - z.s(52) - 2 * gap - lines * (z.s(48) + gap)
  const rows = Math.max(1, Math.floor((room + gap) / (tileH + gap)))
  // The rows share what is left, up to a third more each.
  const fill = Math.min(Math.round(tileH * 1.34), Math.floor((room - gap * (rows - 1)) / rows))
  return { cols, rows, per: cols * rows, tileH: Math.max(tileH, fill), gap, w, h, box }
}

function Pager({ t, z, page, pages, kind }: { t: Theme; z: Sizes; page: number; pages: number; kind: string }) {
  const nav = () => recall('nav') as Nav
  const flip = (by: number) => () => {
    const n = nav()
    if (!n) return
    remember('nav', { ...n, page: Math.max(0, Math.min(pages - 1, page + by)), focus: -1, keyed: false, at: Date.now() })
  }
  const arrow = (icon: string, by: number, on: boolean) => (
    <div onClick={on ? flip(by) : undefined}
      className={`flex items-center justify-center w-[${z.s(76)}px] h-[${z.s(44)}px] rounded-full ${t.button} ${on ? '' : 'opacity-40'}`}>
      <Icon name={icon} size={z.s(24)} />
    </div>
  )
  return (
    <div className={`flex items-center justify-between h-[${z.s(52)}px]`}>
      {arrow('back', -1, page > 0)}
      <span className={`text-[${z.f(15)}px] ${t.muted}`}>{pages > 1 ? (z.W / z.k < 280 ? `${page + 1} / ${pages}` : `Page ${page + 1} of ${pages}`) : kind}</span>
      {arrow('next', 1, page < pages - 1)}
    </div>
  )
}

const TITLES: Record<string, string> = { effects: 'Effects', palettes: 'Palettes', presets: 'Presets' }

// Effects, palettes or presets as a page of tiles; the one playing marked.
function List({ t, z, W, H, round, nav, light, kind, items, active, page, pages, grid, note, problem, message, bad }: {
  t: Theme; z: Sizes; W: number; H: number; round: boolean; nav: Nav; light: Light; kind: string; items: Item[]; active: number
  page: number; pages: number; grid: ReturnType<typeof gridOf>; note: string; problem: string; message: string; bad: boolean
}) {
  const tileW = Math.floor((grid.w - grid.gap * (grid.cols - 1)) / grid.cols)
  const focus = nav.keyed ? nav.focus - page * grid.per : -1
  const tiles = items.map((item, i) => {
    const on = item.id === active
    return (
      <div onClick={() => pick(nav, kind, item.id)}
        className={`flex flex-col justify-center gap-[${z.s(5)}px] w-[${tileW}px] h-[${grid.tileH}px] rounded-[${z.s(14)}px] px-[${z.s(12)}px] ${on ? t.cardLit : t.card} ${i === focus ? t.ring : ''}`}>
        <div className={`flex items-center gap-[${z.s(6)}px]`}>
          {on ? <Icon name="check" size={z.f(16)} /> : null}
          <span className={`flex-1 text-[${z.f(16)}px] font-semibold leading-tight truncate`}>{item.name}</span>
          {item.tags.map((tag) => (
            <span className={`text-[${z.f(11)}px] rounded-full px-[${z.s(6)}px] ${on ? '' : t.pill}`}>{tag}</span>
          ))}
        </div>
        {kind === 'palettes' ? <PaletteBar t={t} id={`l${item.id}`} stops={item.stops || []} w={tileW - z.s(24)} h={z.s(16)} /> : null}
        {item.detail ? <span className={`text-[${z.f(13)}px] leading-tight truncate ${on ? '' : t.muted}`}>{item.detail}</span> : null}
      </div>
    )
  })
  const content = (
    <div className={`relative flex flex-col w-[${grid.w}px] h-[${grid.h}px] gap-[${grid.gap}px]`}>
      <Header t={t} z={z} title={TITLES[kind] || ''} sub={light.name} back={() => go(nav, nav.who, 'main')} />
      <div className={`flex flex-wrap gap-[${grid.gap}px]`}>
        {tiles.length ? tiles : <span className={`text-[${z.f(16)}px] ${t.muted}`}>{note || 'Nothing here.'}</span>}
      </div>
      <div className="flex-1" />
      {note && tiles.length ? <Toast t={t} z={z} text={note} bad={!!problem} again={!!problem} note={!problem} /> : null}
      {message ? <Toast t={t} z={z} text={message} bad={bad} /> : null}
      <Pager t={t} z={z} page={page} pages={pages} kind={`${items.length} ${(TITLES[kind] || '').toLowerCase()}`} />
    </div>
  )
  return (
    <div className={`flex items-center justify-center w-[${W}px] h-[${H}px] ${t.page}`}>{content}</div>
  )
}

// Every controller as a tile: its name, its strip, on or off.
function Picker({ t, z, W, H, nav, tiles, all, grid, page, pages, message, bad }: {
  t: Theme; z: Sizes; W: number; H: number; nav: Nav; tiles: Tile[]; all: Tile[]; grid: ReturnType<typeof gridOf>; page: number
  pages: number; message: string; bad: boolean
}) {
  const tileW = Math.floor((grid.w - grid.gap * (grid.cols - 1)) / grid.cols)
  const focus = nav.keyed ? nav.focus - page * grid.per : -1
  const on = all.filter((tile) => tile.light && tile.light.on && !tile.problem).length
  return (
    <div className={`flex items-center justify-center w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`flex flex-col w-[${grid.w}px] h-[${grid.h}px] gap-[${grid.gap}px]`}>
        <Header t={t} z={z} title="WLED" sub={`${all.length} controllers, ${on ? `${on} on` : 'all off'}`} right={<Icon name="lights" size={z.s(28)} className={t.muted} />} />
        <div className={`flex flex-wrap gap-[${grid.gap}px]`}>
          {tiles.map((tile, i) => {
            const light = tile.light
            return (
              <div onClick={() => go(nav, tile.address, 'main')}
                className={`flex flex-col justify-center gap-[${z.s(6)}px] w-[${tileW}px] h-[${grid.tileH}px] rounded-[${z.s(16)}px] px-[${z.s(14)}px] ${t.card} ${i === focus ? t.ring : ''}`}>
                <div className={`flex items-center gap-[${z.s(8)}px]`}>
                  <span className={`flex-1 text-[${z.f(18)}px] font-bold truncate`}>{light ? light.name : hostOf(tile.address)}</span>
                  <span className={`text-[${z.f(14)}px] font-semibold`}>{!light || tile.problem ? '' : light.on ? `${pct(light.bri)}%` : 'Off'}</span>
                </div>
                {tile.strand ? (
                  <div className={tile.problem ? 'opacity-50' : ''}>
                    <Strip t={t} colors={tile.strand.mw ? bucket(tile.strand.colors, 48) : tile.strand.colors} w={tileW - z.s(28)} h={z.s(30)} />
                  </div>
                ) : null}
                <span className={`text-[${z.f(13)}px] truncate ${t.muted}`}>{tile.problem ? 'Not reachable' : light ? hostOf(tile.address) : 'Not read yet'}</span>
              </div>
            )
          })}
        </div>
        <div className="flex-1" />
        {message ? <Toast t={t} z={z} text={message} bad={bad} /> : null}
        {pages > 1 ? <Pager t={t} z={z} page={page} pages={pages} kind="" /> : null}
      </div>
    </div>
  )
}

// A controller never read: why, and what to do.
function Trouble({ t, z, W, H, round, address, problem, toList, nav }: {
  t: Theme; z: Sizes; W: number; H: number; round: boolean; address: string; problem: string; toList: boolean; nav: Nav
}) {
  const w = round ? insideCircle(W, H) : Math.min(W - 2 * z.s(24), z.s(620))
  return (
    <div className={`flex items-center justify-center w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`flex flex-col items-center gap-[${z.s(14)}px] w-[${w}px]`}>
        <Icon name="offline" size={z.s(56)} className={t.muted} />
        <span className={`text-[${z.f(24)}px] font-bold text-center`}>{`Can't reach ${hostOf(address)}`}</span>
        <span className={`text-[${z.f(16)}px] leading-tight text-center ${t.muted}`}>{problem || 'Reading the lights...'}</span>
        <div className={`flex gap-[${z.s(12)}px]`}>
          {toList ? (
            <div onClick={() => go(nav, '', 'main')} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(18)}px] py-[${z.s(10)}px] ${t.button}`}>
              <Icon name="back" size={z.f(18)} />
              <span className={`text-[${z.f(16)}px] font-semibold`}>All controllers</span>
            </div>
          ) : null}
          <div onClick={() => ask({ again: true })} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(18)}px] py-[${z.s(10)}px] ${t.primary}`}>
            <Icon name="refresh" size={z.f(18)} />
            <span className={`text-[${z.f(16)}px] font-semibold`}>Try again</span>
          </div>
        </div>
      </div>
    </div>
  )
}

// Nothing set up: what WLED is to this scene and how to connect it. This is
// also what the store's preview shows, which cannot reach a home network.
const RAINBOW = ['ff3b30', 'ff9500', 'ffcc00', '34c759', '00c7be', '30b0ff', '5856d6', 'af52de', 'ff2d92']
function Setup({ t, z, W, H, round, scale }: { t: Theme; z: Sizes; W: number; H: number; round: boolean; scale: number }) {
  const colors: string[] = []
  for (let i = 0; i < 40; i++) {
    const at = (i / 39) * (RAINBOW.length - 1)
    const a = rgbOf(RAINBOW[Math.floor(at)])
    const b = rgbOf(RAINBOW[Math.min(RAINBOW.length - 1, Math.floor(at) + 1)])
    const f = at - Math.floor(at)
    colors.push(hexOf([0, 1, 2].map((k) => a[k] + (b[k] - a[k]) * f)))
  }
  const steps = [
    "Find the controller's address in the WLED app or on your router, like 192.168.1.40 or wled-shelf.local.",
    "Put it in this scene's WLED address setting. Several controllers: separate them with commas.",
    "On a FrameOS Cloud frame, turn on Local network access in the frame's settings.",
  ]
  const wide = W >= H * 1.2 && !round
  const small = Math.min(W, H) < 360
  const D = round ? Math.min(W, H) : Math.round(Math.min(wide ? H * 0.62 : W * 0.5, wide ? W * 0.36 : H * 0.3))
  const text = (w: number) => (
    <div className={`flex flex-col gap-[${z.s(12)}px] w-[${w}px]`}>
      <span className={`text-[${z.f(round ? 22 : 28)}px] font-bold leading-tight`}>Connect your WLED lights</span>
      {round ? (
        <span className={`text-[${z.f(15)}px] leading-tight ${t.muted}`}>Put your controller's address in this scene's WLED address setting.</span>
      ) : (
        steps.map((step, i) => (
          <div className={`flex gap-[${z.s(10)}px] items-start`}>
            <div className={`flex items-center justify-center w-[${z.s(26)}px] h-[${z.s(26)}px] rounded-full ${t.primary}`}>
              <span className={`text-[${z.f(14)}px] font-bold`}>{`${i + 1}`}</span>
            </div>
            <span className={`flex-1 text-[${z.f(16)}px] leading-tight`}>{step}</span>
          </div>
        ))
      )}
      {round || small ? null : (
        <div className={`flex items-center gap-[${z.s(12)}px]`}>
          <Qr t={t} text={SET_UP_URL} most={z.s(84)} scale={scale} />
          <span className={`flex-1 text-[${z.f(14)}px] leading-tight ${t.muted}`}>New to WLED? Scan for its getting started guide.</span>
        </div>
      )}
    </div>
  )
  if (round) {
    const box = insideCircle(W, H)
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <LedRing t={t} D={D} colors={colors} level={null} on={true} />
        <div className={`absolute left-[${Math.round((W - box) / 2)}px] top-[${Math.round((H - box) / 2)}px] w-[${box}px] h-[${box}px] flex flex-col items-center justify-center text-center`}>
          <Icon name="lights" size={z.s(40)} className={t.muted} />
          {text(box)}
        </div>
      </div>
    )
  }
  const pad = z.s(28)
  const art = (
    <div className={`relative w-[${D}px] h-[${D}px]`}>
      <BeadDial t={t} D={D} level={1} on={true} colors={colors} />
      <div className={`absolute left-0 top-0 w-[${D}px] h-[${D}px] flex flex-col items-center justify-center`}>
        <Icon name="lights" size={Math.round(D * 0.24)} />
        <span className={`text-[${z.f(18)}px] font-bold`}>WLED</span>
      </div>
    </div>
  )
  return wide ? (
    <div className={`flex items-center gap-[${z.s(32)}px] w-[${W}px] h-[${H}px] p-[${pad}px] ${t.page}`}>
      {art}
      {text(W - 2 * pad - D - z.s(32))}
    </div>
  ) : (
    <div className={`flex flex-col items-center justify-center gap-[${z.s(24)}px] w-[${W}px] h-[${H}px] p-[${pad}px] ${t.page}`}>
      {art}
      {text(W - 2 * pad)}
    </div>
  )
}
