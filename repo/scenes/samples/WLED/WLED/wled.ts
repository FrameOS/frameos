// Talking to WLED: the open JSON API every WLED controller serves on the
// local network (kno.wled.ge, "JSON API"). No account and no key: the frame
// asks the controller itself, at the address in the scene's settings.
//
// What the scene asks, and how often:
// - GET /json/si: the state and the info in one answer (about 2 KB), each
//   time the lights are read. A WLED older than /json/si gets GET /json.
// - GET /json/live: the colors the LEDs show now, at most 256 of them
//   ("leds", every `n`th LED). WLED 0.14 serves it; from 0.15 only a build
//   without websockets does, so a 501 here is normal, and the strip is then
//   drawn from the colors as set.
// - GET /json/eff, /json/pal, /json/fxdata: the effects' and palettes' names
//   and what each effect uses (its sliders, colors, palette), once per
//   firmware build, kept on the frame's disk. /json/fxdata is 0.14 and newer.
// - GET /json/palx?page=N: palettes' color stops, 8 a page (5 on an
//   ESP8266), only the pages a screen needs, kept on disk. 0.14 and newer.
// - GET /presets.json: the presets and playlists, read again only when the
//   file changed (info.fs.pmt says when), because reading a file makes a
//   single-core controller's LEDs stutter.
// - POST /json/state with "v": true: a change, answered with the new state.

export const TIMEOUT_MS = 4000

// ---------------------------------------------------------------- addresses

// "192.168.1.40, wled-kitchen.local" as a list, each as typed (trimmed).
export function addressesOf(text: any): string[] {
  const out: string[] = []
  for (const part of String(text || '').split(/[,;\n]+/)) {
    const address = part.trim().replace(/\/+$/, '')
    if (address && !out.includes(address) && out.length < 8) out.push(address)
  }
  return out
}

// The base URL of a controller: http:// unless the address says otherwise.
export function baseOf(address: string) {
  return /^https?:\/\//i.test(address) ? address : `http://${address}`
}

// The address without its scheme, to show.
export const hostOf = (address: string) => address.replace(/^https?:\/\//i, '')

// ---------------------------------------------------------------- requests

export type Reply = { status: number; data?: any; body?: string; error?: string }

export function call(address: string, method: string, path: string, body?: any, raw?: boolean): Reply {
  const reply = frameos.httpRequest(baseOf(address) + path, {
    method,
    headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs: TIMEOUT_MS,
  })
  if (!reply || !reply.status) return { status: 0, error: (reply && reply.error) || 'no answer' }
  if (raw) return { status: reply.status, body: reply.body || '' }
  let data: any = null
  try {
    data = reply.body ? JSON.parse(reply.body) : null
  } catch (e) {
    data = undefined
  }
  return { status: reply.status, data }
}

// What a failed request means, in plain words.
export function problemOf(reply: Reply, address: string, name?: string) {
  const host = hostOf(address)
  const who = name || host
  const error = String(reply.error || '')
  // The runtime's own words for a frame whose plane keeps scenes off the
  // home network say what to do.
  if (/^local network access is off/i.test(error)) return error
  if (!reply.status)
    return name
      ? `${name} did not answer at ${host}. Is it on, and on the same network as the frame?`
      : `Nothing answered at ${host}. Is the address right, and the controller on and on the same network as the frame?`
  if (reply.status === 401 || reply.status === 403) return `${who} refused the frame (HTTP ${reply.status}).`
  if (reply.status === 503) return `${who} is busy. The frame asks again in a moment.`
  if (reply.data === undefined) return `${hostOf(address)} answered, but not as WLED does (HTTP ${reply.status}).`
  return `${who} answered HTTP ${reply.status}.`
}

// ---------------------------------------------------------------- the lights

// What the scene keeps of a controller: its main segment's settings and what
// the controller is. Colors are "rrggbb".
export type Light = {
  at: number
  name: string
  ver: string
  vid: number
  mac: string
  arch: string
  count: number
  mw: number
  mh: number
  on: boolean
  bri: number
  ps: number
  pl: number
  segs: number
  fx: number
  pal: number
  sx: number
  ix: number
  cols: string[]
  fxc: number
  palc: number
  cpal: number
  um: string[]
  pmt: number
  pwr: number
  nl: number
  rt: string
  // Set when this WLED answered without /json/si (true), or without
  // /json/live (when that was found out).
  noSi?: boolean
  noLive?: number
}

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
// A WLED color ([r, g, b], [r, g, b, w] or "RRGGBB") as "rrggbb"; the white
// channel shown as white added to the color, as /json/live does.
export function colorOf(c: any) {
  if (typeof c === 'string' && /^[0-9a-f]{6}/i.test(c)) return c.slice(0, 6).toLowerCase()
  if (!Array.isArray(c)) return '000000'
  const w = Number(c[3]) || 0
  return hex2((Number(c[0]) || 0) + w) + hex2((Number(c[1]) || 0) + w) + hex2((Number(c[2]) || 0) + w)
}

function mainSegment(state: any) {
  const segs = Array.isArray(state?.seg) ? state.seg : state?.seg ? [state.seg] : []
  return segs.find((seg: any) => seg && seg.id === state.mainseg) || segs.find((seg: any) => seg && seg.sel) || segs[0] || {}
}

// The state's part of a Light (what a POST with "v": true answers too).
export function withState(light: Light, state: any, now: number): Light {
  if (!state || typeof state !== 'object') return light
  const seg = mainSegment(state)
  const segs = Array.isArray(state.seg) ? state.seg.length : light.segs
  const cols = Array.isArray(seg.col) ? [0, 1, 2].map((i) => colorOf(seg.col[i])) : light.cols
  const num = (v: any, old: number) => (typeof v === 'number' && Number.isFinite(v) ? v : old)
  return {
    ...light,
    at: now,
    on: typeof state.on === 'boolean' ? state.on : light.on,
    bri: num(state.bri, light.bri),
    ps: num(state.ps, light.ps),
    pl: num(state.pl, light.pl),
    segs,
    fx: num(seg.fx, light.fx),
    pal: num(seg.pal, light.pal),
    sx: num(seg.sx, light.sx),
    ix: num(seg.ix, light.ix),
    cols,
    nl: state.nl && state.nl.on ? num(state.nl.rem, -1) : -1,
  }
}

export function lightFrom(state: any, info: any, now: number, old?: Light | null): Light {
  const leds = info?.leds || {}
  const blank: Light = {
    at: now, name: '', ver: '', vid: 0, mac: '', arch: '', count: 0, mw: 0, mh: 0, on: false, bri: 128, ps: -1, pl: -1, segs: 1,
    fx: 0, pal: 0, sx: 128, ix: 128, cols: ['ffa000', '000000', '000000'], fxc: 0, palc: 0, cpal: 0, um: [], pmt: 0, pwr: 0, nl: -1, rt: '',
  }
  const base: Light = {
    ...blank,
    ...(old || {}),
    name: String(info?.name || old?.name || 'WLED'),
    ver: String(info?.ver || ''),
    vid: Number(info?.vid) || 0,
    mac: String(info?.mac || ''),
    arch: String(info?.arch || ''),
    count: Number(leds.count) || 0,
    mw: Number(leds.matrix?.w) || 0,
    mh: Number(leds.matrix?.h) || 0,
    fxc: Number(info?.fxcount) || 0,
    palc: Number(info?.palcount) || 0,
    cpal: Number(info?.cpalcount) || 0,
    um: Array.isArray(info?.umpalnames) ? info.umpalnames.map(String).slice(0, 55) : [],
    pmt: Number(info?.fs?.pmt) || 0,
    pwr: Number(leds.pwr) || 0,
    rt: info?.live ? String(info.lm || 'another source') : '',
  }
  // A new firmware build may serve what the old one did not.
  if (old && old.vid !== base.vid) {
    base.noLive = undefined
    base.noSi = undefined
  }
  return withState(base, state, now)
}

// The lights read again: state and info.
export function readLight(address: string, old: Light | null, now: number): { light?: Light; names?: Catalog; problem?: string; reply?: Reply } {
  if (!old?.noSi) {
    const reply = call(address, 'GET', '/json/si')
    if (reply.status === 200 && reply.data && reply.data.state && reply.data.info)
      return { light: lightFrom(reply.data.state, reply.data.info, now, old) }
    if (reply.status !== 404 && reply.status !== 501) return { problem: problemOf(reply, address, old?.name), reply }
  }
  // An older WLED: everything in one answer, the names included.
  const reply = call(address, 'GET', '/json')
  if (reply.status === 200 && reply.data && reply.data.state && reply.data.info) {
    const light = { ...lightFrom(reply.data.state, reply.data.info, now, old), noSi: true }
    const names = catalogFrom(reply.data.effects, reply.data.palettes, null)
    return { light, names: names || undefined }
  }
  return { problem: problemOf(reply, address, old?.name), reply }
}

// The LEDs now. `none` when this WLED does not serve them.
export type Live = { at: number; hex: string; n: number; w: number; h: number }
export function readLive(address: string, now: number): { live?: Live; none?: boolean; problem?: string } {
  const reply = call(address, 'GET', '/json/live')
  const leds = reply.data?.leds
  if (reply.status === 200 && Array.isArray(leds)) {
    let hex = ''
    for (const led of leds.slice(0, 1024)) hex += colorOf(String(led).padStart(6, '0'))
    return { live: { at: now, hex, n: Number(reply.data.n) || 1, w: Number(reply.data.w) || 0, h: Number(reply.data.h) || 0 } }
  }
  if (reply.status === 404 || reply.status === 501 || reply.status === 400) return { none: true }
  return { problem: problemOf(reply, address) }
}

// A change: the parts of the state to set. Answered with the new state.
export function send(address: string, change: any, light: Light, now: number): { light?: Light; problem?: string } {
  const reply = call(address, 'POST', '/json/state', { ...change, v: true })
  if (reply.status === 200 && reply.data && typeof reply.data === 'object') {
    // {"success": true} from a WLED that ignored "v": the change went in,
    // and the next read shows it.
    if (reply.data.success === true && reply.data.seg === undefined) return { light: { ...light, at: 0 } }
    return { light: withState(light, reply.data, now) }
  }
  return { problem: problemOf(reply, address, light.name) }
}

// ---------------------------------------------------------------- names

// The effects' and palettes' names and the effects' metadata of one firmware
// build, each one string with a name a line: strings cost a phone's memory
// once, a list of them many times over on an ESP32. `meta` is "" before
// WLED 0.14, which has no /json/fxdata.
export type Catalog = { fx: string; meta: string; pal: string; at?: number }

const nameLines = (list: any) => (Array.isArray(list) ? list.map((name) => String(name).replace(/\n/g, ' ')).join('\n') : '')
// An effect's metadata without the defaults the scene has no use for (all
// but its palette): a third of the bytes kept.
export function shortMeta(text: string) {
  const parts = String(text).split(';')
  if (parts.length < 5) return text
  const pal = /(?:^|,)(pal=\d+)/.exec(parts[4])
  return parts.slice(0, 4).join(';') + (pal ? `;${pal[1]}` : '')
}
export function catalogFrom(effects: any, palettes: any, meta: any): Catalog | null {
  if (!Array.isArray(effects) || !effects.length) return null
  return { fx: nameLines(effects), pal: nameLines(palettes), meta: Array.isArray(meta) ? nameLines(meta.map(shortMeta)) : '' }
}

export const catalogKey = (light: Light) => `${light.vid}/${light.fxc}/${light.palc}`

export function readCatalog(address: string, light: Light): { catalog?: Catalog; problem?: string } {
  const effects = call(address, 'GET', '/json/eff')
  if (effects.status !== 200 || !Array.isArray(effects.data)) return { problem: problemOf(effects, address, light.name) }
  const palettes = call(address, 'GET', '/json/pal')
  const meta = call(address, 'GET', '/json/fxdata')
  const catalog = catalogFrom(effects.data, palettes.data, meta.status === 200 ? meta.data : null)
  return catalog ? { catalog } : { problem: `${light.name} sent no effects.` }
}

// ---------------------------------------------------------------- effects

// What an effect uses, from its metadata ("<sliders>;<colors>;<palette>;
// <flags>;<defaults>", e.g. Aurora's "!,!;1,2,3;!;;sx=24,pal=50"): the
// labels of its two main sliders (null where it has none), which of the
// three color slots it uses, whether it uses a palette, whether it needs a
// 2D matrix, and the palette it picks by itself.
export type Uses = { sx: string | null; ix: string | null; slots: number[]; pal: boolean; d2: boolean; sound: boolean; defPal: number | null }

export function usesOf(meta: string | null | undefined, id: number): Uses {
  // Without metadata (before 0.14), as WLED's own page then showed it.
  if (meta === null || meta === undefined) return { sx: 'Speed', ix: 'Intensity', slots: [0, 1, 2], pal: true, d2: false, sound: false, defPal: null }
  // As WLED's page reads it: Solid is one color, an effect without
  // metadata a palette alone.
  const text = id === 0 ? ';!;' : meta === '' ? ';;!;1' : meta
  const parts = text.split(';')
  const sliders = parts[0].split(',')
  const label = (value: string | undefined, fallback: string) => (value === undefined || value === '' ? null : value === '!' ? fallback : value)
  const slots: number[] = []
  if (parts.length < 2) slots.push(0, 1, 2)
  else parts[1].split(',').forEach((name, i) => name !== '' && i < 3 && slots.push(i))
  const pal = parts.length < 3 || (parts[2] !== '' && !/^\d+$/.test(parts[2]))
  const flags = parts.length < 4 || parts[3] === '' ? '1' : parts[3]
  const defaults = parts[4] || ''
  const found = /(?:^|,)pal=(\d+)/.exec(defaults)
  return {
    sx: label(sliders[0], 'Speed'),
    ix: label(sliders[1], 'Intensity'),
    slots,
    pal,
    d2: flags.includes('2') && !flags.includes('1'),
    sound: /[vf]/.test(flags),
    defPal: found ? Number(found[1]) : null,
  }
}

// ---------------------------------------------------------------- palettes

// A palette's color stops as /json/palx gives them: [index, r, g, b] each,
// or "c1" / "c2" / "c3" (the segment's colors) and "r" (random). Kept as
// one string: "IIRRGGBB" a stop, or the word, comma between.
export function stopsText(list: any[]): string {
  return list
    .slice(0, 32)
    .map((stop) => (Array.isArray(stop) ? stop.slice(0, 4).map((n) => hex2(Number(n) || 0)).join('') : String(stop)))
    .join(',')
}

export type Swatches = { tag: string; per: number; m: number; got: number[]; p: Record<string, string>; none?: boolean }

// The palx pages asked for, added to what was kept. `none` when this WLED
// has no /json/palx (before 0.14 the path answers the palettes' names).
export function readSwatchPages(address: string, kept: Swatches, pages: number[]): { swatches: Swatches; problem?: string } {
  let swatches = { ...kept, got: [...kept.got], p: { ...kept.p } }
  for (const page of pages) {
    if (swatches.got.includes(page) || page > swatches.m) continue
    const reply = call(address, 'GET', `/json/palx?page=${page}`)
    const data = reply.data
    if (reply.status === 200 && data && typeof data === 'object' && !Array.isArray(data) && data.p && typeof data.p === 'object') {
      for (const id of Object.keys(data.p)) if (Array.isArray(data.p[id])) swatches.p[id] = stopsText(data.p[id])
      swatches.m = Number(data.m) || 0
      swatches.got.push(page)
    } else if (reply.status === 200 || reply.status === 404 || reply.status === 501) {
      swatches = { ...swatches, none: true }
      break
    } else return { swatches, problem: problemOf(reply, address) }
  }
  return { swatches }
}

const majorOf = (light: Light) => Number(String(light.ver).split('.')[0]) || 0

// How many built-in palettes there are: WLED 16 counts the custom and the
// usermods' palettes in palcount too, earlier versions do not.
export function fixedPalettes(light: Light) {
  return majorOf(light) >= 16 ? Math.max(0, light.palc - light.cpal - light.um.length) : light.palc
}

// Every palette as [id, name]: the built-in ones by their names, then the
// usermods' (WLED 16, IDs 255 down) and the custom ones (IDs 200 down from
// WLED 16, 255 down before), which have no names of their own.
export function paletteIds(light: Light, names: string[]): [number, string][] {
  const fixed = fixedPalettes(light)
  const out: [number, string][] = []
  for (let id = 0; id < Math.min(fixed, names.length); id++) out.push([id, names[id].replace(/^\*\s*/, '')])
  const sixteen = majorOf(light) >= 16
  if (sixteen) light.um.forEach((name, i) => out.push([255 - i, name || `Usermod ${i + 1}`]))
  for (let i = 0; i < light.cpal; i++) out.push([(sixteen ? 200 : 255) - i, `Custom ${i + 1}`])
  return out
}

// Which palx page holds a palette: the pages list the palettes in the order
// paletteIds gives.
export function pageOf(id: number, light: Light, per: number) {
  const fixed = fixedPalettes(light)
  if (id < fixed) return Math.floor(id / per)
  let index = fixed + (255 - id)
  if (majorOf(light) >= 16) index = id > 200 ? fixed + (255 - id) : fixed + light.um.length + (200 - id)
  return Math.floor(Math.max(0, index) / per)
}
export const perPage = (light: Light) => (light.arch === 'esp8266' ? 5 : 8)

// ---------------------------------------------------------------- presets

// A preset or a playlist: its number, name, quick-load label and kind.
export type Preset = [number, string, string, number]

// The entries of presets.json read one at a time: the file holds each
// preset's whole state and can be tens of KB, parsed whole many times that.
export function presetsFrom(body: string): Preset[] {
  const out: Preset[] = []
  let depth = 0
  let inString = false
  let stringStart = 0
  let key = ''
  let start = -1
  for (let i = 0; i < body.length && out.length < 250; i++) {
    const c = body.charCodeAt(i)
    if (inString) {
      if (c === 92) i++
      else if (c === 34) {
        inString = false
        if (depth === 1) key = body.slice(stringStart, i)
      }
      continue
    }
    if (c === 34) {
      inString = true
      stringStart = i + 1
    } else if (c === 123 || c === 91) {
      depth++
      if (depth === 2 && c === 123) start = i
    } else if (c === 125 || c === 93) {
      depth--
      if (depth === 1 && start >= 0) {
        const id = Number(key)
        if (id > 0 && Number.isInteger(id)) {
          try {
            const entry = JSON.parse(body.slice(start, i + 1))
            if (entry && Object.keys(entry).length) {
              const ql = String(entry.ql || '')
              out.push([id, String(entry.n || `Preset ${id}`), /^[\x20-\x7e]{1,3}$/.test(ql) ? ql : '', entry.playlist && entry.playlist.ps ? 1 : 0])
            }
          } catch (e) {
            // A broken entry is left out.
          }
        }
        start = -1
      }
    }
  }
  return out.sort((a, b) => a[1].localeCompare(b[1]) || a[0] - b[0])
}

export function readPresets(address: string, light: Light): { list?: Preset[]; problem?: string } {
  const reply = call(address, 'GET', '/presets.json', undefined, true)
  if (reply.status === 404) return { list: [] }
  if (reply.status !== 200) return { problem: problemOf(reply, address, light.name) }
  const body = reply.body || ''
  if (body.length > 512 * 1024) return { problem: `${light.name} has more presets than the frame can read.` }
  return { list: presetsFrom(body) }
}
