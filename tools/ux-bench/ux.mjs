#!/usr/bin/env node
// UX bench: every repo sample scene on every virtual panel, in the wasm
// runtime, run as the board's own runtime would (its size, rotation, panel
// format, round glass, keys, event map, touch). For each scene:
//   render cold + warm, screenshot; keys pressed and held; edge swipes; taps on
//   every pressable region the press map names; a scroll drag. Every step is
//   timed and screenshotted, and what came up (scene switches, built-in scenes,
//   errors in the log) is recorded.
//
//   node tools/ux-bench/ux.mjs --wasm <dir> --panel <key> --out <dir> [--scenes regex] [--steps render,keys,focus,swipes,taps,scroll]
//
// One process per panel: a wasm abort takes the module with it, and the
// harness starts a new one and goes on with the next scene.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { readRepoScenes } from '../../frontend/scripts/repoScenes.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = process.env.UX_REPO || resolve(here, '../..') // UX_REPO: another checkout's samples

// ------------------------------------------------------------------ args
const args = {}
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a.startsWith('--')) {
    const k = a.slice(2)
    const v = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : 'true'
    args[k] = v
  }
}
const WASM = args.wasm
const OUT = args.out
const PANEL_KEY = args.panel
const STEPS = new Set((args.steps || 'render,keys,focus,swipes,taps,scroll,scrollall,back').split(','))
const SCENE_RE = args.scenes ? new RegExp(args.scenes, 'i') : null
const MAX_TAPS = Number(args.taps || 16)
const MIN_TEXT_PX = Number(args.minText || 9) // what a person must read, in canvas pixels
const LAYOUT = args.layout || '' // a layout sample's folder: every scene wears it
const BUILTINS = !!args.builtins // the scene list, settings and frame page instead of the scenes
// How many scenes the frame holds in --builtins (`--sceneCount`): a third of
// the samples, 45, without it; past the samples, light copies of them under
// ids and names of their own (an ESP32 holds 256 from 2026.11.17).
const SCENE_COUNT = args.sceneCount ? Math.max(2, Number(args.sceneCount)) : null
const CACHE_DIR = args.cache || join(process.env.HOME, '.frameos-bench/ux/http-cache')
mkdirSync(CACHE_DIR, { recursive: true })
const FORECAST_HOSTS = /^https?:\/\/(api\.open-meteo\.com|api\.met\.no|wttr\.in)\//

const panels = JSON.parse(readFileSync(join(here, 'panels.json'), 'utf-8'))
const panel = panels[PANEL_KEY]
if (!panel) throw new Error(`no panel ${PANEL_KEY}`)

// ------------------------------------------------------------- scenes
function loadSamples() {
  // Every scene of the repo: the samples, then the galleries (their folder
  // names prefixed, as a store lists them apart).
  const all = []
  for (const [sub, prefix] of [['samples', ''], ['gallery', 'gallery/']]) {
    const root = join(repoRoot, 'repo/scenes', sub)
    if (!existsSync(root)) continue
    for (const dir of readdirSync(root).sort()) {
      const file = join(root, dir, 'scenes.json')
      if (!existsSync(file)) continue
      let scenes
      try {
        scenes = readRepoScenes(file)
      } catch {
        continue
      }
      for (const s of scenes) all.push({ ...s, __folder: prefix + dir })
    }
  }
  return all
}
const allScenes = loadSamples()
const ids = new Set()
const scenes = allScenes.filter((s) => {
  if (ids.has(s.id)) return false
  ids.add(s.id)
  return true
})
const sceneList = scenes.filter((s) => !s.settings?.isLayout)
const tested = sceneList.filter((s) => !SCENE_RE || SCENE_RE.test(s.__folder) || SCENE_RE.test(s.name || ''))

// ------------------------------------------------------------- network
const rendererSource = readFileSync(join(repoRoot, 'backend/tools/embedded_wasm_render.mjs'), 'utf-8')
const FETCH_CHILD_SCRIPT = rendererSource.split('const FETCH_CHILD_SCRIPT = `')[1].split('\n`\n')[0]
  .replace(/\\\\/g, '\\')
let fetchCount = 0
let fetchMs = 0
class SyncXMLHttpRequest {
  open(method, url) {
    this._method = method
    this._url = url
    this._headers = {}
    this.status = 0
    this.response = null
    this.responseText = ''
  }
  setRequestHeader(n, v) {
    this._headers[n] = v
  }
  getAllResponseHeaders() {
    return this._responseHeaders || ''
  }
  send(body) {
    const key = createHash('sha1').update(`${this._method} ${this._url} ${body ? Buffer.from(body).toString('base64') : ''}`).digest('hex')
    const cacheFile = join(CACHE_DIR, key + '.json')
    let result
    const started = Date.now()
    // A forecast is of its day: one kept for weeks has no hour left in it, and
    // the scenes that draw it failed for that alone (2026-12-17). Asked for
    // again after a day; an old one is still better than none.
    const kept = existsSync(cacheFile)
    const stale = kept && FORECAST_HOSTS.test(this._url) && started - statSync(cacheFile).mtimeMs > 24 * 3600 * 1000
    if (kept && !stale) {
      result = JSON.parse(readFileSync(cacheFile, 'utf-8'))
    } else {
      const request = {
        method: this._method, url: this._url, headers: this._headers, timeoutMs: this.timeout || 15000,
        bodyBase64: body ? Buffer.from(body).toString('base64') : '', networkPolicy: 'public',
        maxBodyBytes: 23 * 1024 * 1024,
      }
      const child = spawnSync(process.execPath, ['-e', FETCH_CHILD_SCRIPT], {
        input: JSON.stringify(request), maxBuffer: 32 * 1024 * 1024, timeout: (this.timeout || 15000) + 5000,
      })
      if (child.status !== 0 || !child.stdout?.length) {
        result = { status: 0, error: `fetch child failed: ${child.stderr || child.status}` }
      } else {
        result = JSON.parse(child.stdout.toString('utf-8'))
      }
      // Only what worked is kept: a refusal (403, 429) may be the harness's
      // own doing or the API's mood that day, and a run that kept one would
      // show it for good (a 403 kept from before the User-Agent fix).
      if (stale && !(result.status && result.status < 400)) {
        result = JSON.parse(readFileSync(cacheFile, 'utf-8'))
      } else if (result.status && result.status < 400) {
        const tmp = `${cacheFile}.${process.pid}`
        writeFileSync(tmp, JSON.stringify(result))
        renameSync(tmp, cacheFile)
      }
    }
    fetchCount++
    fetchMs += Date.now() - started
    if (result.status === 0) throw new Error(result.error || 'request failed')
    this.status = result.status
    this._responseHeaders = result.headers || ''
    const bytes = Buffer.from(result.bodyBase64 || '', 'base64')
    if (this.responseType === 'arraybuffer') {
      this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    } else {
      this.responseText = bytes.toString('utf-8')
      this.response = this.responseText
    }
  }
}
globalThis.XMLHttpRequest = SyncXMLHttpRequest

// ------------------------------------------------------------------ png
const crcTable = new Int32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c
})
function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function writePng(file, rgba, w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4
      const d = y * (w * 3 + 1) + 1 + x * 3
      raw[d] = rgba[s]
      raw[d + 1] = rgba[s + 1]
      raw[d + 2] = rgba[s + 2]
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 1 })), pngChunk('IEND', Buffer.alloc(0)),
  ]))
}

// ------------------------------------------------------------- module
const wasmBinary = readFileSync(join(WASM, 'frameos.wasm'))
const { default: createFrameOS } = await import(pathToFileURL(join(WASM, 'frameos.js')).href)
let Module = null
let logs = []
let events = []
async function newModule() {
  Module = await createFrameOS({
    wasmBinary,
    arguments: [],
    thisProgram: 'frameos',
    print: (l) => { logs.push(String(l)); if (process.env.UXDEBUG) console.error('P', l) },
    printErr: (l) => { logs.push(String(l)); if (process.env.UXDEBUG) console.error('E', l) },
    onFrameosLog: (l) => { logs.push(String(l)); if (process.env.UXDEBUG) console.error('L', String(l).slice(0, 300)) },
    onFrameosEvent: (name, payload) => events.push({ name, payload }),
  })
}
const call = (name, ret, types, a) => Module.ccall(name, ret, types, a)
const lastError = () => {
  try {
    return call('frameos_wasm_last_error', 'string', [], [])
  } catch (e) {
    return String(e)
  }
}

// The scene's canvas (what the board's runtime draws: turned by its rotation).
const turned = panel.rotate === 90 || panel.rotate === 270
const W = turned ? panel.height : panel.width
const H = turned ? panel.width : panel.height

// What a frame has installed besides the scene under test: a dozen common
// scenes, so the scene list, next/previous and Home have something to show.
const COMPANIONS = ['Clock', 'Calculator', 'Weather', 'XKCD', 'Snake', 'Counter', 'To-do', 'Word clock', 'Sudoku',
  'Gallery', 'Countdown', 'Sun and moon']
const layoutScene = LAYOUT ? scenes.find((s) => s.__folder === LAYOUT && s.settings?.isLayout) : null
if (LAYOUT && !layoutScene) throw new Error(`no layout ${LAYOUT}`)
function frameScenes(under) {
  const list = [under]
  if (layoutScene) list.push(layoutScene)
  // The scenes it came with: a split's panels are scenes of its own folder.
  for (const s of scenes) {
    if (s.__folder === under.__folder && s.id !== under.id && !s.settings?.isLayout) list.push(s)
  }
  for (const name of COMPANIONS) {
    const s = sceneList.find((x) => x.__folder === name)
    if (s && !list.includes(s)) list.push(s)
  }
  return list
}

async function boot(under) {
  await newModule()
  if (!call('frameos_wasm_init', 'boolean', ['number', 'number', 'string', 'string', 'string'],
    [W, H, `ux ${PANEL_KEY}`, 'Europe/Brussels', '{}'])) throw new Error('init: ' + lastError())
  if (panel.embedded !== false) call('frameos_wasm_set_embedded', null, ['boolean'], [true])
  if (panel.canvasBits) call('frameos_wasm_set_canvas_bits_per_pixel', null, ['number'], [panel.canvasBits])
  call('frameos_wasm_set_frame_page', null, ['boolean'], [true])
  // As a board's host does: a layout is told the frame's scenes and may draw a home of its own.
  if (LAYOUT) call('frameos_wasm_set_windowed', null, ['boolean'], [true])
  if (typeof Module._frameos_wasm_note_texts === 'function') call('frameos_wasm_note_texts', null, ['boolean'], [true])
  const frame = {
    eventMap: panel.eventMap && panel.eventMap.length ? panel.eventMap : null,
    pixelFormat: panel.pixelFormat,
    gpioButtons: panel.gpioButtons || [],
    rotate: panel.rotate || 0,
    round: !!panel.round,
    corners: panel.corners || 0,
    panel: panel.panel,
  }
  if (!call('frameos_wasm_set_frame', 'boolean', ['string'], [JSON.stringify(frame)])) {
    throw new Error('set_frame: ' + lastError())
  }
  const payload = JSON.stringify(frameScenes(under).map(({ __folder, ...s }) => s))
  const loaded = call('frameos_wasm_load_scenes', 'number', ['string'], [payload])
  if (!loaded) throw new Error('load: ' + lastError())
  if (layoutScene) {
    if (!call('frameos_wasm_choose_layout', 'boolean', ['string'], [layoutScene.id])) throw new Error('layout: ' + lastError())
  }
  // The device's ceiling, from here on: its scenes live in flash, not in
  // what it renders with (the limit's baseline is what is live now).
  if (panel.memoryBytes) {
    call('frameos_wasm_set_memory_limit', null, ['number', 'number'], [panel.memoryBytes, 0])
  }
  return loaded
}

function info() {
  return JSON.parse(call('frameos_wasm_scene_info', 'string', [], []))
}
function currentScene() {
  return info().currentSceneId
}

let lastPixels = null
function render() {
  const t0 = performance.now()
  let code
  try {
    code = call('frameos_wasm_render', 'number', [], [])
  } catch (e) {
    return { code: -1, ms: performance.now() - t0, error: String(e), aborted: true }
  }
  const ms = performance.now() - t0
  const ptr = call('frameos_wasm_buffer', 'number', [], [])
  const len = call('frameos_wasm_buffer_len', 'number', [], [])
  const w = call('frameos_wasm_width', 'number', [], [])
  const h = call('frameos_wasm_height', 'number', [], [])
  const pixels = ptr && len ? Buffer.from(new Uint8Array(Module.HEAPU8.buffer, ptr, len)) : null
  return { code, ms, w, h, pixels, error: code !== 0 ? lastError() : '' }
}

// ------------------------------------------------------------ analysis
function analyze(px, w, h) {
  if (!px) return { blank: true }
  // Background: the most common colour of the border.
  const counts = new Map()
  const at = (x, y) => {
    const i = (y * w + x) * 4
    return (px[i] << 16) | (px[i + 1] << 8) | px[i + 2]
  }
  for (let x = 0; x < w; x += 2) {
    for (const y of [0, h - 1]) counts.set(at(x, y), (counts.get(at(x, y)) || 0) + 1)
  }
  for (let y = 0; y < h; y += 2) {
    for (const x of [0, w - 1]) counts.set(at(x, y), (counts.get(at(x, y)) || 0) + 1)
  }
  let bg = 0
  let best = -1
  for (const [c, n] of counts) if (n > best) [bg, best] = [c, n]
  let distinct = new Set()
  let nonBg = 0
  let outsideCircle = 0
  let outsideCircleTotal = 0
  let ringContent = 0
  let ringTotal = 0
  const cx = w / 2
  const cy = h / 2
  const r = Math.min(w, h) / 2
  let minX = w
  let minY = h
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = at(x, y)
      if (distinct.size < 4096) distinct.add(c)
      const isContent = c !== bg
      if (isContent) {
        nonBg++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      if (panel.round) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy)
        if (d > r - 1) {
          outsideCircleTotal++
          if (isContent) outsideCircle++
        } else if (Math.abs(x + 0.5 - cx) > r * Math.SQRT1_2 || Math.abs(y + 0.5 - cy) > r * Math.SQRT1_2) {
          // The ring between the inscribed square and the glass's edge.
          ringTotal++
          if (isContent) ringContent++
        }
      }
    }
  }
  const total = w * h
  // Content touching an edge: rows/columns of the outer 2 px where many pixels are not background.
  const edgeContent = {}
  for (const [name, xs, ys] of [
    ['left', [0, 1], null], ['right', [w - 1, w - 2], null], ['top', null, [0, 1]], ['bottom', null, [h - 1, h - 2]],
  ]) {
    let hit = 0
    let all = 0
    if (xs) for (const x of xs) for (let y = 0; y < h; y++) { all++; if (at(x, y) !== bg) hit++ }
    if (ys) for (const y of ys) for (let x = 0; x < w; x++) { all++; if (at(x, y) !== bg) hit++ }
    edgeContent[name] = Math.round((hit / all) * 1000) / 1000
  }
  return {
    bg: '#' + bg.toString(16).padStart(6, '0'),
    colors: distinct.size,
    content: Math.round((nonBg / total) * 1000) / 1000,
    blank: distinct.size <= 1,
    bbox: maxX >= 0 ? [minX, minY, maxX, maxY] : null,
    edgeContent,
    ...(panel.round ? {
      outsideCircle: outsideCircleTotal ? Math.round((outsideCircle / outsideCircleTotal) * 1000) / 1000 : 0,
      ring: ringTotal ? Math.round((ringContent / ringTotal) * 1000) / 1000 : 0,
    } : {}),
  }
}
function diffFraction(a, b) {
  if (!a || !b || a.length !== b.length) return 1
  let d = 0
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) d++
  }
  return Math.round((d / (a.length / 4)) * 10000) / 10000
}

// --------------------------------------------------------------- input
const WIRE = 32767
// The glass reports where it was touched on the PANEL (unturned); a scene
// point (x, y) on a frame turned by `rotate` is this panel point.
function sceneToPanel(x, y) {
  const r = panel.rotate || 0
  // input_state turns a panel point into a scene point; this is its inverse.
  // panelToScenePoint (utils/image.nim): 90: (py, W-1-px); 270: (H-1-py, px).
  if (r === 90) return [panel.width - 1 - y, x]
  if (r === 180) return [panel.width - 1 - x, panel.height - 1 - y]
  if (r === 270) return [y, panel.height - 1 - x]
  return [x, y]
}
function wire(x, y) {
  const [px, py] = sceneToPanel(x, y)
  return [Math.round((px / Math.max(1, panel.width - 1)) * WIRE), Math.round((py / Math.max(1, panel.height - 1)) * WIRE)]
}
let clock = 1_000_000
function deviceInput(evs, edges) {
  const nowMs = clock
  try {
    return call('frameos_wasm_device_input', 'number', ['string'], [JSON.stringify({ nowMs, ...(edges ? { edges } : {}), ...(evs ? { events: evs } : {}) })])
  } catch (e) {
    return -2
  }
}
function pointer(name, x, y, atMs, id = 0) {
  const [wx, wy] = wire(x, y)
  const down = name !== 'pointerUp'
  return { origin: 'driver', name, payload: { x: wx, y: wy, pointerId: id, pointerType: 'touch', button: 0, buttons: down ? 1 : 0, atMs } }
}
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
// A gesture whose events are all in the past (relayed input times them by
// atMs), then time passing for the dispatcher's tick.
function tap(x, y) {
  clock += 1000
  return deviceInput([pointer('pointerDown', x, y, clock - 120), pointer('pointerUp', x, y, clock - 40)])
}
function drag(points, durationMs) {
  clock += durationMs + 1000
  const start = clock - durationMs - 50
  const evs = [pointer('pointerDown', points[0][0], points[0][1], start)]
  for (let i = 1; i < points.length; i++) {
    evs.push(pointer('pointerMove', points[i][0], points[i][1], start + Math.round((durationMs * i) / (points.length - 1))))
  }
  const last = points[points.length - 1]
  evs.push(pointer('pointerUp', last[0], last[1], clock - 40))
  return deviceInput(evs)
}
function key(label, pin, holdMs) {
  clock += holdMs + 1000
  const down = clock - holdMs - 60
  const r1 = deviceInput(null, [{ label, pin, action: 'down', atMs: down }])
  // Let time pass while it is held (the dispatcher's tick makes a long press at the threshold).
  try {
    call('frameos_wasm_tick', 'boolean', [], [])
  } catch {}
  const r2 = deviceInput(null, [{ label, pin, action: 'up', atMs: clock - 60 }])
  return [r1, r2]
}
function pressMap() {
  try {
    const s = call('frameos_wasm_press_map', 'string', [], [])
    if (!s) return []
    return s.split(';').map((e) => {
      const taken = !e.startsWith('!')
      const [x0, y0, x1, y1] = e.replace('!', '').split(',').map(Number)
      return { taken, x0, y0, x1, y1 }
    })
  } catch {
    return []
  }
}
function keptScrolls(sceneId) {
  try {
    const kept = JSON.parse(call('frameos_wasm_kept_state', 'string', [], []))
    return (kept.targets || []).filter((t) => t.scrolls && (!sceneId || t.sceneId === sceneId)).map((t) => t.scrolls)
  } catch {
    return []
  }
}

// Where the keys' ring is after the last render: [{scene, node, key}], the
// ring (or the field with the keyboard) of each UI that has one, its element
// named as frameos_wasm_ui_elements names it.
function keptRings() {
  try {
    const kept = JSON.parse(call('frameos_wasm_kept_state', 'string', [], []))
    return (kept.targets || []).filter((t) => t.ring > 0 || t.focus > 0)
      .map((t) => ({ scene: t.sceneId, node: t.nodeId, key: (t.ring || t.focus) - 1 }))
  } catch {
    return []
  }
}
// A key's role as the scene hears it (docs/buttons.md): a key that points
// somewhere is next towards the right or the bottom of the picture as the
// frame hangs (report.py resolve_role, panelToScenePoint applied to a direction).
function resolveRole(role) {
  if (!['left', 'right', 'up', 'down'].includes(role)) return role
  let [x, y] = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }[role]
  const r = (((panel.rotate || 0) % 360) + 360) % 360
  if (r === 90) [x, y] = [y, -x]
  else if (r === 180) [x, y] = [-x, -y]
  else if (r === 270) [x, y] = [-y, x]
  return x > 0 || y > 0 ? 'next' : 'prev'
}
const elementId = (e) => `${e.scene}#${e.node}:${e.key}`

// Glass with its corners rounded off `panel.corners` round (the ESP-Mosaico,
// the CrowPanel watch): how far past the arc a point of the canvas is, 0 on
// the glass.
function pastCorner(x, y) {
  const r = panel.corners || 0
  const dx = Math.min(x, W - x)
  const dy = Math.min(y, H - y)
  if (r <= 0 || dx >= r || dy >= r) return 0
  return Math.max(Math.hypot(r - dx, r - dy) - r, 0)
}
// The most any corner of box [x0, y0, x1, y1] is past the arc.
const boxPastCorner = (b) => Math.max(pastCorner(b[0], b[1]), pastCorner(b[2], b[1]), pastCorner(b[0], b[3]), pastCorner(b[2], b[3]))

// Every UI element of the last render, whole (frameos_wasm_ui_elements):
// one that reaches past the canvas and sits in no box that scrolls is out of
// reach (the press map is cut at the canvas, so it cannot say); on a round
// glass, one whose box the circle cuts; two elements that take presses and
// overlap without one holding the other.
function uiElements() {
  if (typeof Module._frameos_wasm_ui_elements !== 'function') return null
  try {
    return JSON.parse(call('frameos_wasm_ui_elements', 'string', [], []))
  } catch {
    return null
  }
}
function elementProblems(sceneId) {
  const els = uiElements()
  if (!els) return []
  const out = []
  const r = Math.min(W, H) / 2
  const round2 = (b) => b.map((v) => Math.round(v))
  const mine = els.filter((e) => e.scene === sceneId || e.scene.startsWith(sceneId))
  for (const e of mine) {
    const [x0, y0, x1, y1] = e.box
    if (x1 - x0 < 1 || y1 - y0 < 1) continue
    if (e.scroller === 0) {
      const past = Math.max(-x0, -y0, x1 - W, y1 - H)
      if (past > 2) {
        const offAll = x1 <= 0 || y1 <= 0 || x0 >= W || y0 >= H
        out.push({ kind: offAll ? 'elementOffCanvas' : 'elementPastCanvas', past: Math.round(past), box: round2(e.box), takes: e.takes })
      }
    }
    if (panel.corners && e.takes) {
      // A button's corner off glass with rounded corners (past what a pill's
      // own round end leaves empty). A row or a page that spans the panel
      // shows its corner cut, which hides nothing: its text is the texts' check.
      const [v0, v1, v2, v3] = e.visible
      const past = boxPastCorner(e.visible)
      if (v2 - v0 <= W / 2 && v3 - v1 <= H / 2 && past > 6) {
        out.push({ kind: 'elementCutByCorner', past: Math.round(past), box: round2(e.visible) })
      }
    }
    if (panel.round && e.takes) {
      // The part of the element the glass shows: sample a grid over its visible box.
      const [v0, v1, v2, v3] = e.visible
      if (v2 > v0 && v3 > v1) {
        let inside = 0
        let n = 0
        for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
          const x = v0 + ((v2 - v0) * (i + 0.5)) / 5
          const y = v1 + ((v3 - v1) * (j + 0.5)) / 5
          n++
          if (Math.hypot(x - W / 2, y - H / 2) <= r) inside++
        }
        if (inside / n < 0.6) out.push({ kind: 'elementCutByCircle', shown: Math.round((inside / n) * 100) / 100, box: round2(e.visible) })
      }
    }
  }
  // What of each shows on the panel: a toolbar reaching past the edge over a
  // canvas that fills it is still on the canvas (the reach is its own problem).
  const onPanel = (q) => [Math.max(q[0], 0), Math.max(q[1], 0), Math.min(q[2], W), Math.min(q[3], H)]
  const takers = mine.filter((e) => e.takes && e.scroller === 0)
  for (let i = 0; i < takers.length; i++) {
    for (let j = i + 1; j < takers.length; j++) {
      const a = onPanel(takers[i].visible)
      const b = onPanel(takers[j].visible)
      const ix = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
      const iy = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
      if (ix <= 2 || iy <= 2) continue
      const holds = (p, q) => p[0] <= q[0] + 1 && p[1] <= q[1] + 1 && p[2] >= q[2] - 1 && p[3] >= q[3] - 1
      if (holds(a, b) || holds(b, a)) continue
      const area = (q) => (q[2] - q[0]) * (q[3] - q[1])
      const share = (ix * iy) / Math.min(area(a), area(b))
      if (share > 0.2) out.push({ kind: 'elementsOverlap', share: Math.round(share * 100) / 100, a: round2(a), b: round2(b) })
    }
  }
  return out.slice(0, 12)
}

// Every text of the last layout (frameos_wasm_ui_texts, the wasm runtime of
// this branch on): too small to read, cut by the panel's edge or by a box that
// clips it (not an ellipsis, not a box that scrolls), broken inside a word,
// over another text, cut by a round glass; and how many an ellipsis cut.
function uiTexts() {
  if (typeof Module._frameos_wasm_ui_texts !== 'function') return null
  try {
    return JSON.parse(call('frameos_wasm_ui_texts', 'string', [], []))
  } catch {
    return null
  }
}
function textProblems(sceneId) {
  const all = uiTexts()
  if (!all) return null
  const mine = all.filter((t) => t.scene === sceneId || t.scene.startsWith(sceneId + '#') || (layoutScene && t.scene === layoutScene.id))
  const out = []
  const round2 = (b) => b.map((v) => Math.round(v))
  const area = (q) => Math.max(0, q[2] - q[0]) * Math.max(0, q[3] - q[1])
  const onPanel = (q) => [Math.max(q[0], 0), Math.max(q[1], 0), Math.min(q[2], W), Math.min(q[3], H)]
  const shown = mine.filter((t) => area(onPanel(t.visible)) > 0 && t.text.trim().length > 0)
  const r = Math.min(W, H) / 2
  let cut = 0
  const tiny = []
  for (const t of shown) {
    const label = t.text.slice(0, 24)
    if (t.cut) cut++
    if (t.size < MIN_TEXT_PX) tiny.push({ text: label, size: Math.round(t.size * 10) / 10, box: round2(t.ink) })
    if (t.broken) out.push({ kind: 'textBrokenWord', text: label, box: round2(t.ink) })
    if (t.scroller === 0) {
      // Past the panel's edge.
      const past = Math.max(-t.visible[0], -t.visible[1], t.visible[2] - W, t.visible[3] - H)
      if (past > 2) out.push({ kind: 'textPastCanvas', text: label, past: Math.round(past), box: round2(t.ink) })
      // Cut by a box that clips (overflow-hidden), not by an ellipsis: what shows of its glyphs.
      const iw = t.ink[2] - t.ink[0]
      const ih = t.ink[3] - t.ink[1]
      const vw = Math.min(t.visible[2], W) - Math.max(t.visible[0], 0)
      const vh = Math.min(t.visible[3], H) - Math.max(t.visible[1], 0)
      if (past <= 2 && ((iw > 4 && vw < iw - 3) || (ih > 4 && vh < ih - 3))) {
        out.push({ kind: 'textClipped', text: label, shown: Math.round((Math.max(vw, 0) * Math.max(vh, 0)) / Math.max(iw * ih, 1) * 100) / 100, box: round2(t.ink) })
      }
    }
    if (panel.corners) {
      // A corner of its letters off glass with rounded corners.
      const v = onPanel(t.visible)
      const ink = [Math.max(t.ink[0], v[0]), Math.max(t.ink[1], v[1]), Math.min(t.ink[2], v[2]), Math.min(t.ink[3], v[3])]
      const past = ink[2] > ink[0] && ink[3] > ink[1] ? boxPastCorner(ink) : 0
      if (past > 3) out.push({ kind: 'textCutByCorner', text: label, past: Math.round(past), box: round2(ink) })
    }
    if (panel.round) {
      const [v0, v1, v2, v3] = onPanel(t.visible)
      let inside = 0
      let n = 0
      for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) {
        n++
        if (Math.hypot(v0 + ((v2 - v0) * (i + 0.5)) / 6 - W / 2, v1 + ((v3 - v1) * (j + 0.5)) / 3 - H / 2) <= r - 2) inside++
      }
      if (inside / n < 0.85) out.push({ kind: 'textCutByCircle', text: label, shown: Math.round((inside / n) * 100) / 100, box: round2(t.visible) })
    }
  }
  // Two texts over each other (overprint): the parts of their glyphs that show.
  for (let i = 0; i < shown.length; i++) {
    for (let j = i + 1; j < shown.length; j++) {
      const a = onPanel(shown[i].visible)
      const b = onPanel(shown[j].visible)
      const ix = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
      const iy = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
      if (ix <= 1 || iy <= 1) continue
      if (shown[i].text === shown[j].text) continue // a shadow, an outline drawn twice
      const share = (ix * iy) / Math.max(1, Math.min(area(a), area(b)))
      if (share > 0.25) out.push({ kind: 'textsOverlap', share: Math.round(share * 100) / 100, a: shown[i].text.slice(0, 20), b: shown[j].text.slice(0, 20), boxes: [round2(a), round2(b)] })
    }
  }
  if (tiny.length) {
    tiny.sort((x, y) => x.size - y.size)
    out.push({ kind: 'textTiny', count: tiny.length, of: shown.length, smallest: tiny[0].size, examples: tiny.slice(0, 3) })
  }
  return { texts: shown.length, cut, minSize: shown.length ? Math.round(Math.min(...shown.map((t) => t.size)) * 10) / 10 : null, problems: out.slice(0, 16) }
}
// The elements of a scene's own UIs (and its layout's), by key, for "did the
// page change" and "did Back bring it back".
function elementKeys(sceneId) {
  const els = uiElements() || []
  return new Set(els.filter((e) => (e.scene === sceneId || e.scene.startsWith(sceneId + '#')) && e.box[2] - e.box[0] >= 1)
    .map((e) => `${e.node}:${e.key}`))
}
function jaccard(a, b) {
  if (!a.size && !b.size) return 1
  let both = 0
  for (const k of a) if (b.has(k)) both++
  return both / (a.size + b.size - both)
}
// The frame's Back, as this board gives it: a Back key, two keys together, or
// the swipe in from the left (docs/buttons.md).
function backGesture() {
  const keys = panel.keys || []
  const backKey = keys.find((k) => k.role === 'back')
  if (backKey) return { how: `key ${backKey.label}`, fn: () => key(backKey.label, backKey.pin ?? -1, 90) }
  const em = panel.eventMap || []
  if (panel.touch && em.some((r) => r.event === 'edgeSwipe' && r.match?.edge === 'left' && r.emit === 'back')) {
    const m = Math.round(Math.min(W, H) * 0.35)
    const x0 = panel.round ? Math.round(W / 2 - Math.min(W, H) / 2 + 3) : 2
    const pts = [0, 0.25, 0.5, 0.75, 1].map((t) => [Math.round(x0 + m * t), Math.round(H / 2)])
    return { how: 'swipe from the left', fn: () => drag(pts, 220) }
  }
  const held = keys.filter((k) => k.hold !== false)
  if (held.length >= 2 && em.some((r) => r.event === 'button' && r.match?.role === 'back')) {
    const [a, b] = held
    return {
      how: `${a.label}+${b.label}`, fn: () => {
        clock += 1200
        return deviceInput(null, [
          { label: a.label, pin: a.pin ?? -1, action: 'down', atMs: clock - 300 },
          { label: b.label, pin: b.pin ?? -1, action: 'down', atMs: clock - 280 },
          { label: a.label, pin: a.pin ?? -1, action: 'up', atMs: clock - 150 },
          { label: b.label, pin: b.pin ?? -1, action: 'up', atMs: clock - 140 },
        ])
      },
    }
  }
  return null
}

// --------------------------------------------------------------- run
const outDir = join(OUT, PANEL_KEY + (LAYOUT ? '@' + LAYOUT.replace(/[^a-zA-Z0-9]+/g, '-') : '') +
  (BUILTINS ? '@builtins' + (SCENE_COUNT ? `-${SCENE_COUNT}` : '') : ''))
mkdirSync(outDir, { recursive: true })
const results = []
const safe = (s) => s.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60)
const ERROR_RE = /error|exception|failed|not a function|undefined is not|cannot read|out of memory|abort/i
function takeLogs() {
  const l = logs
  logs = []
  return l
}
function takeEvents() {
  const e = events
  events = []
  return e
}
function errorsIn(lines) {
  return lines.filter((l) => ERROR_RE.test(l) && !/"event":"render:/.test(l)).slice(0, 12).map((l) => l.slice(0, 400))
}

console.error(`[${PANEL_KEY}] ${W}x${H} rot ${panel.rotate || 0} fmt ${panel.pixelFormat} round=${!!panel.round} touch=${!!panel.touch}: testing ${tested.length}`)


// ------------------------------------------------------------ built-ins
// The scene list with a frame's worth of scenes, walked by touch and by keys;
// the settings of a scene with many fields; the frame page.
async function runBuiltins() {
  const many = sceneList.filter((_, i) => i % 3 === 0).slice(0, 44)
  const home = sceneList.find((s) => s.__folder === 'Clock')
  const set = [home, ...many.filter((s) => s.id !== home.id)].slice(0, SCENE_COUNT ?? undefined)
  // More than that: light copies of the samples, each its own id and name with
  // the sample's icon and category and no nodes. The list reads a scene's
  // name, icon and category and nothing else, and a board holds one scene
  // and its index, never all of them parsed as this runtime would.
  for (let k = 0; SCENE_COUNT !== null && set.length < SCENE_COUNT; k++) {
    const s = sceneList[k % sceneList.length]
    const copy = Math.floor(k / sceneList.length) + 2
    set.push({ id: `${s.id}~${copy}`, name: `${s.name || s.id} ${copy}`, settings: { icon: s.settings?.icon,
      category: s.settings?.category }, nodes: [], edges: [], fields: [], __folder: s.__folder })
  }
  const results = []
  const shots = []
  let prev = null
  const save = (tag, r) => {
    if (!r.pixels) return null
    const f = `builtin.${tag}.png`
    writePng(join(outDir, f), r.pixels, r.w, r.h)
    return f
  }
  const step = (tag, fn) => {
    const before = currentScene()
    // The step's own peak over what was live before it (the model's ceiling's
    // accounting: what a board's PSRAM would have to hold for it).
    let memBefore = null
    try {
      call('frameos_wasm_memory_reset_peak', null, [], [])
      memBefore = call('frameos_wasm_memory_used', 'number', [], [])
    } catch {}
    const t0 = performance.now()
    const delivered = fn()
    const inputMs = performance.now() - t0
    const r = render()
    const l = takeLogs()
    let memPeak = null
    // What a render that ran out asked for and how much was held then: the
    // step explains itself (a second canvas-sized picture, or a slow fill).
    let memFailed = null
    let memUsed = null
    try {
      memPeak = memBefore === null ? null : call('frameos_wasm_memory_peak', 'number', [], []) - memBefore
      memUsed = call('frameos_wasm_memory_used', 'number', [], [])
      if (r.code === 3) memFailed = call('frameos_wasm_memory_failed', 'number', [], [])
    } catch {}
    const placed = uiElements()
    const s = { tag, before, after: currentScene(), delivered, inputMs: Math.round(inputMs), renderMs: Math.round(r.ms), code: r.code,
      changed: diffFraction(prev, r.pixels), logErrors: errorsIn(l), error: r.error, shot: save(tag, r), memPeak, memUsed, memFailed,
      uiElements: placed ? placed.filter((e) => e.scene === currentScene()).length : null,
      press: pressMap().filter((p) => p.taken).length, texts: textProblems(currentScene()), elements: elementProblems(currentScene()) }
    prev = r.pixels
    results.push(s)
    console.error(`[${PANEL_KEY}] ${tag}: ${s.after} ${s.renderMs} ms changed ${s.changed}` +
      (memPeak === null ? '' : ` peak +${Math.round(memPeak / 1024)} KB`) + (s.uiElements === null ? '' : ` ${s.uiElements} elements`) +
      (memFailed === null ? '' : ` OUT OF MEMORY: ${memFailed} bytes asked with ${memUsed} of ${panel.memoryBytes} held`))
    return s
  }
  const ev = (name, payload = {}) => () => call('frameos_wasm_event', 'boolean', ['string', 'string'], [name, JSON.stringify(payload)])
  // The runtime with the big set, home on its home scene. Again after a
  // section the runtime quit in (the wasm model's memory ceiling: a switch
  // the board makes, the E1004 held sideways from Clock's settings to 2048,
  // 2026-11-28), so the sections after it still run.
  const bootBig = async () => {
    await newModule()
    call('frameos_wasm_init', 'boolean', ['number', 'number', 'string', 'string', 'string'], [W, H, `ux ${PANEL_KEY}`, 'Europe/Brussels', '{}'])
    if (panel.embedded !== false) call('frameos_wasm_set_embedded', null, ['boolean'], [true])
    if (panel.canvasBits) call('frameos_wasm_set_canvas_bits_per_pixel', null, ['number'], [panel.canvasBits])
    call('frameos_wasm_set_frame_page', null, ['boolean'], [true])
    if (LAYOUT) call('frameos_wasm_set_windowed', null, ['boolean'], [true])
    if (typeof Module._frameos_wasm_note_texts === 'function') call('frameos_wasm_note_texts', null, ['boolean'], [true])
    call('frameos_wasm_set_frame', 'boolean', ['string'], [JSON.stringify({ eventMap: panel.eventMap?.length ? panel.eventMap : null,
      pixelFormat: panel.pixelFormat, gpioButtons: panel.gpioButtons || [], rotate: panel.rotate || 0, round: !!panel.round, panel: panel.panel })])
    const payload = [...set, ...(layoutScene ? [layoutScene] : [])].map(({ __folder, ...x }) => x)
    call('frameos_wasm_load_scenes', 'number', ['string'], [JSON.stringify(payload)])
    if (layoutScene) call('frameos_wasm_choose_layout', 'boolean', ['string'], [layoutScene.id])
    if (panel.memoryBytes) call('frameos_wasm_set_memory_limit', null, ['number', 'number'], [panel.memoryBytes, 0])
    call('frameos_wasm_select_scene', 'boolean', ['string'], [home.id])
  }
  // Each section: an exit of the runtime in it is recorded, and the next
  // starts in a fresh one. builtins.json is written after every step.
  const section = async (name, fn) => {
    try {
      fn()
    } catch (e) {
      const why = e && e.name === 'ExitStatus' ? `the runtime quit (${e.message})` : String((e && e.message) || e)
      results.push({ tag: `${name}-runtime-exit`, error: why, logs: takeLogs().slice(-6) })
      console.error(`[${PANEL_KEY}] ${name}: ${why}`)
      saveResults()
      await bootBig()
    }
  }
  const saveResults = () =>
    writeFileSync(join(outDir, 'builtins.json'), JSON.stringify({ panel: PANEL_KEY, layout: LAYOUT, W, H, scenes: set.length, results }, null, 1))
  await bootBig()
  step('00-home-scene', () => 0)
  const keys = panel.keys || []
  // By the role the scene hears, as the frame hangs (a key that points
  // somewhere is next or prev by its direction turned with the frame).
  const byRole = (role) => keys.find((k) => resolveRole(k.role) === role)
  const walk = (prefix) => {
    if (panel.touch) {
      const x = Math.round(W / 2)
      for (let i = 1; i <= 3; i++) {
        step(`${prefix}-drag${i}`, () => drag([0.8, 0.65, 0.5, 0.35, 0.2].map((f) => [x, Math.round(H * f)]), 500))
      }
      // A flick back to the top.
      step(`${prefix}-drag-back`, () => drag([0.2, 0.5, 0.8].map((f) => [x, Math.round(H * f)]), 200))
    }
    const next = byRole('next')
    const prevKey = byRole('prev')
    const primary = byRole('primary') || byRole('refresh')
    if (next) {
      for (let i = 1; i <= 3; i++) step(`${prefix}-next${i}`, () => key(next.label, next.pin, 90))
      if (next.hold !== false) step(`${prefix}-next-hold`, () => key(next.label, next.pin, 1400))
    }
    if (prevKey) step(`${prefix}-prev`, () => key(prevKey.label, prevKey.pin, 90))
    return primary
  }
  // The scene list.
  await section('switcher', () => {
    step('10-switcher-open', ev('sceneSwitcher'))
    const primary = walk('11-switcher')
    if (primary && currentScene() === SWITCHER_ID) step('12-switcher-primary-press', () => key(primary.label, primary.pin, 90))
    call('frameos_wasm_select_scene', 'boolean', ['string'], [home.id])
    step('19-back-home', () => 0)
  })
  // Settings of scenes with many fields.
  for (const folder of ['Clock', 'Weather', 'Form showcase', 'Kitchen sink', 'Browser']) {
    const sc = set.find((x) => x.__folder === folder) || sceneList.find((x) => x.__folder === folder)
    if (!set.includes(sc)) continue
    const tag = folder.replace(/[^a-zA-Z0-9]+/g, '-')
    await section(`settings-${tag}`, () => {
      call('frameos_wasm_select_scene', 'boolean', ['string'], [sc.id])
      render()
      takeLogs()
      step(`20-settings-${tag}`, ev('sceneSettings'))
      walk(`21-settings-${tag}`)
      step(`22-settings-${tag}-close`, ev('sceneSettings'))
    })
  }
  // The frame page.
  await section('frame-page', () => {
    call('frameos_wasm_select_scene', 'boolean', ['string'], [home.id])
    render()
    step('30-frame-page', ev('sceneSettings', { page: 'frame' }))
    walk('31-frame-page')
  })
  saveResults()
}
const SWITCHER_ID = 'system/sceneSwitcher'
if (BUILTINS) {
  mkdirSync(outDir, { recursive: true })
  await runBuiltins()
  process.exit(0)
}

for (const scene of tested) {
  const rec = { scene: scene.id, folder: scene.__folder, name: scene.name, order: frameScenes(scene).filter((s) => !s.settings?.isLayout).map((s) => s.id), steps: [] }
  // A folder of several scenes (Split screen and its panels): each its own pictures.
  const base = safe(scene.__folder + (tested.filter((x) => x.__folder === scene.__folder).length > 1 ? '-' + (scene.name || scene.id) : ''))
  const shot = (tag, r) => {
    if (!r.pixels) return null
    const f = `${base}.${tag}.png`
    writePng(join(outDir, f), r.pixels, r.w, r.h)
    return f
  }
  try {
    await boot(scene)
    takeLogs()
    takeEvents()
    fetchCount = 0
    fetchMs = 0
    if (!call('frameos_wasm_select_scene', 'boolean', ['string'], [scene.id])) {
      rec.error = 'select failed: ' + lastError()
      results.push(rec)
      continue
    }
    const cold = render()
    if (cold.aborted) throw new Error('abort in render: ' + cold.error)
    if (cold.code === 3) {
      let failed = 0
      try { failed = call('frameos_wasm_memory_failed', 'number', [], []) } catch {}
      throw new Error(`out of memory in the first render (refused ${failed} bytes)`)
    }
    const warm = render()
    const coldLogs = takeLogs()
    rec.render = {
      code: cold.code, coldMs: Math.round(cold.ms), warmMs: Math.round(warm.ms), fetches: fetchCount, fetchMs,
      error: cold.error || warm.error, size: [cold.w, cold.h],
      shot: shot('0-render', warm.pixels ? warm : cold),
      analysis: analyze((warm.pixels ? warm : cold).pixels, cold.w, cold.h),
      logErrors: errorsIn(coldLogs),
      nextSleep: call('frameos_wasm_next_sleep', 'number', [], []),
      interval: call('frameos_wasm_scene_interval', 'number', [], []),
    }
    try {
      rec.render.memPeak = call('frameos_wasm_memory_peak', 'number', [], [])
      rec.render.memFailed = call('frameos_wasm_memory_failed', 'number', [], [])
    } catch {}
    const press = pressMap()
    rec.pressMap = press
    // Pressable regions off the panel, or outside the round glass.
    const pw = panel.width
    const ph = panel.height
    rec.pressProblems = press.filter((p) => p.taken).flatMap((p) => {
      const out = []
      if (p.x0 < 0 || p.y0 < 0 || p.x1 > pw || p.y1 > ph) out.push({ kind: 'offPanel', ...p })
      if (p.x1 - p.x0 < 1 || p.y1 - p.y0 < 1) out.push({ kind: 'empty', ...p })
      if (panel.round) {
        const cx = (p.x0 + p.x1) / 2
        const cy = (p.y0 + p.y1) / 2
        if (Math.hypot(cx - pw / 2, cy - ph / 2) > Math.min(pw, ph) / 2 - 4) out.push({ kind: 'centreOutsideCircle', ...p })
      }
      return out
    })
    rec.elementProblems = elementProblems(scene.id)
    rec.texts = textProblems(scene.id)
    let prev = warm.pixels || cold.pixels
    takeEvents()

    const restore = () => {
      if (currentScene() !== scene.id) call('frameos_wasm_select_scene', 'boolean', ['string'], [scene.id])
      const r = render()
      prev = r.pixels
      takeLogs()
      takeEvents()
    }

    const ours = (e) => e.scene === scene.id || e.scene.startsWith(scene.id + '#')
    const onPanelBox = (q) => [Math.max(q[0], 0), Math.max(q[1], 0), Math.min(q[2], W), Math.min(q[3], H)]
    const boxArea = (q) => Math.max(0, q[2] - q[0]) * Math.max(0, q[3] - q[1])
    const scrollOf = (boxKey) => {
      for (const t of keptScrolls(scene.id)) for (const v of t) if (v[0] === boxKey) return [v[1], v[2]]
      return [0, 0]
    }
    // The scene as it first came up again, in a new runtime: after a tap
    // that went somewhere Back did not come back from.
    const fresh = async () => {
      await boot(scene)
      call('frameos_wasm_select_scene', 'boolean', ['string'], [scene.id])
      render()
      prev = render().pixels
      takeLogs()
      takeEvents()
    }
    const step = (kind, label, fn, shoot = true) => {
      const before = currentScene()
      const fetchesBefore = fetchMs
      const t0 = performance.now()
      const delivered = fn()
      const inputMs = performance.now() - t0
      const ev = takeEvents()
      const wanted = Module && call('frameos_wasm_render_requested', 'boolean', [], [])
      const r = render()
      const after = currentScene()
      const l = takeLogs()
      const s = {
        kind, label, delivered, before, after, renderRequested: wanted,
        inputMs: Math.round(inputMs), renderMs: Math.round(r.ms), code: r.code,
        changed: diffFraction(prev, r.pixels), events: ev.map((e) => e.name).filter((n) => !/^render/.test(n)).slice(0, 10),
        logErrors: errorsIn(l), error: r.error,
      }
      if (fetchMs > fetchesBefore) s.fetchMs = fetchMs - fetchesBefore
      if (r.aborted) s.aborted = true
      if (shoot && (s.changed > 0 || after !== before)) s.shot = shot(`${kind}-${safe(label)}`, r)
      prev = r.pixels
      rec.steps.push(s)
      if (r.aborted) throw new Error(`abort after ${kind} ${label}: ${r.error}`)
      return s
    }

    if (STEPS.has('keys')) {
      for (const k of panel.keys || []) {
        for (const [action, ms] of (k.hold === false ? [['press', 90]] : [['press', 90], ['hold', 1400]])) {
          step('key', `${k.label}-${action}`, () => key(k.label, k.pin ?? -1, ms))
          // The Screen key's press turned the screen off: on again, or the
          // next tap only wakes it (and reads as an element that does nothing).
          const em = panel.eventMap || []
          const screenRule = em.find((r) => r.event === 'button' && r.emit === 'toggleScreen' && r.match &&
            (!r.match.label || r.match.label === k.label) && (r.match.action || 'press') === (action === 'press' ? 'press' : 'longPress'))
          if (screenRule && action === 'press') {
            // The same key again, as a person would: a command from outside
            // (frameos_wasm_event turnOn) did not wake it.
            key(k.label, k.pin ?? -1, ms)
            render()
          }
          restore()
        }
      }
      // Two keys together (Back on a board without a Back key).
      const held = (panel.keys || []).filter((k) => k.hold !== false)
      if (held.length >= 2 && !(panel.keys || []).some((k) => k.role === 'back')) {
        const [a, b] = held
        step('key', `${a.label}+${b.label}-press`, () => {
          clock += 1200
          return deviceInput(null, [
            { label: a.label, pin: a.pin ?? -1, action: 'down', atMs: clock - 300 },
            { label: b.label, pin: b.pin ?? -1, action: 'down', atMs: clock - 280 },
            { label: a.label, pin: a.pin ?? -1, action: 'up', atMs: clock - 150 },
            { label: b.label, pin: b.pin ?? -1, action: 'up', atMs: clock - 140 },
          ])
        })
        restore()
      }
    }
    // The keys' walk (docs/jsx-ui.md "Keys"): Next is Tab, so it should ring
    // every element there is to press, one after the other and each where it
    // can be seen, without leaving the scene; then Action presses the ringed
    // one as a tap would. On a board without touch this is the only way in.
    const nextKey = (panel.keys || []).find((k) => resolveRole(k.role) === 'next')
    const primaryKey = (panel.keys || []).find((k) => k.role === 'primary')
    if (STEPS.has('focus') && nextKey) {
      restore()
      // The scene's own UIs and its layout's: the scene list's (left from a
      // held key in the keys step) are not on the glass any more.
      const ours = (e) => e.scene === scene.id || e.scene.startsWith(scene.id + '#') || (layoutScene && e.scene === layoutScene.id)
      const els = (uiElements() || []).filter((e) => ours(e) && e.box[2] - e.box[0] >= 1 && e.box[3] - e.box[1] >= 1)
      // What the keys stop at: what takes a press, and a box that scrolls
      // (with nothing to press showing in it, it is a stop of its own and
      // pages: docs/jsx-ui.md "Keys").
      const takers = els.filter((e) => (e.stop ?? e.takes) || e.scrolls)
      // What takes a press but no key ever stops at (a board game's cells
      // with an onPointerDown, a canvas to draw on): a tap's alone.
      const tapOnly = els.filter((e) => e.takes && e.stop === false)
      if (tapOnly.length) rec.tapOnly = { count: tapOnly.length, stops: takers.length, boxes: tapOnly.slice(0, 4).map((e) => e.box.map(Math.round)) }
      if (takers.length) {
        const walk = { takers: takers.length, stops: [], seen: [], offscreen: [], left: null, wrapped: false, tookKeys: false, presses: 0 }
        const seen = new Set()
        let first = null
        let last = null
        let quiet = 0
        // Until the ring comes round to where it started (a long list pages
        // on the way, and has more rows than the panel showed at first).
        const maxPresses = Math.min(Math.max(takers.length * 2 + 12, 60), 200)
        const press = (label, k) => step('focus', label, () => key(k.label, k.pin ?? -1, 90), false)
        const ringNow = () => {
          const rings = keptRings()
          const ring = rings.find((r) => r.scene === scene.id || r.scene.startsWith(scene.id + '#')) || rings[0]
          return ring ? elementId(ring) : null
        }
        for (let i = 0; i < maxPresses; i++) {
          const s = step('focus', `next-${i + 1}`, () => key(nextKey.label, nextKey.pin ?? -1, 90), i < 2)
          walk.presses++
          if (s.after !== scene.id) {
            walk.left = s.after
            break
          }
          const id = ringNow()
          if (!id) {
            // A scene that keeps the keys (a game's own controls) changes its
            // picture; one that does nothing does not.
            if (s.changed > 0) walk.tookKeys = true
            if (++quiet >= 3) break
            continue
          }
          s.ring = id
          if (process.env.UXWALKDEBUG) s.els = (uiElements() || []).filter((e) => e.stop).map((e) => [e.key, ...e.box.map(Math.round), e.scroller])
          const el = (uiElements() || []).find((e) => elementId(e) === id)
          if (el) {
            const v = [Math.max(el.visible[0], 0), Math.max(el.visible[1], 0), Math.min(el.visible[2], W), Math.min(el.visible[3], H)]
            const shown = Math.max(0, v[2] - v[0]) * Math.max(0, v[3] - v[1])
            const whole = Math.min((el.box[2] - el.box[0]) * (el.box[3] - el.box[1]), W * H)
            if (whole > 0 && shown / whole < 0.3) walk.offscreen.push({ id, box: el.box.map(Math.round), shown: Math.round((shown / whole) * 100) / 100 })
          }
          // Round: back on the first stop, after others (or again, when it is the only one).
          if (first && id === first && (last !== first || seen.size === 1)) {
            walk.wrapped = true
            break
          }
          if (!first) first = id
          if (id !== last) walk.stops.push(id)
          seen.add(id)
          last = id
        }
        walk.seen = [...seen]
        walk.unreached = walk.wrapped && !walk.left
          ? takers.filter((e) => !seen.has(elementId(e))).map((e) => ({ id: elementId(e), box: e.box.map(Math.round), scroller: e.scroller }))
          : []
        // Action on three stops spread over the walk (the first is often a
        // Clear or a Back that does nothing yet): does any of them do anything?
        if (primaryKey && walk.stops.length && !walk.left) {
          walk.actions = []
          const n = walk.stops.length
          const picks = [...new Set([0, Math.floor(n / 2), n - 1].map((i) => Math.min(i, n - 1)))]
          for (const want of picks) {
            // Next until the ring is on that stop (a page turn can keep it where it is).
            let guard = walk.presses + 4
            while (ringNow() !== walk.stops[want] && guard-- > 0) {
              if (press(`to-${want}`, nextKey).after !== scene.id) break
            }
            if (currentScene() !== scene.id) break
            const ring = ringNow()
            const keysBefore = elementKeys(scene.id)
            const pxBefore = prev
            const s = step('focus', `primary-${want}`, () => key(primaryKey.label, primaryKey.pin ?? -1, 90))
            const act = { stop: want, ring, changed: s.changed, after: s.after }
            walk.actions.push(act)
            if (s.after !== scene.id) break
            const back = STEPS.has('back') ? backGesture() : null
            if (back && s.changed >= 0.2 && jaccard(keysBefore, elementKeys(scene.id)) < 0.6 && !(uiElements() || []).some((e) => elementId(e) === ring)) {
              act.page = true
              const b = step('back', back.how, back.fn)
              act.back = {
                how: back.how, after: b.after, changed: b.changed,
                returned: b.after === scene.id && (jaccard(keysBefore, elementKeys(scene.id)) >= 0.8 || diffFraction(pxBefore, prev) < 0.05),
              }
              if (b.after !== scene.id) break
            }
          }
          walk.primary = walk.actions.find((a) => a.changed > 0 || a.after !== scene.id) || walk.actions[walk.actions.length - 1]
        }
        rec.focusWalk = walk
      }
      restore()
    }
    if (STEPS.has('swipes') && panel.touch) {
      const m = Math.round(Math.min(W, H) * 0.35)
      const swipes = {
        left: [[2, H / 2], [m, H / 2]], right: [[W - 3, H / 2], [W - 1 - m, H / 2]],
        top: [[W / 2, 2], [W / 2, m]], bottom: [[W / 2, H - 3], [W / 2, H - 1 - m]],
      }
      if (panel.round) {
        // From the rim: the circle's edge at each side.
        const r = Math.min(W, H) / 2
        swipes.left = [[W / 2 - r + 3, H / 2], [W / 2 - r + 3 + m, H / 2]]
        swipes.right = [[W / 2 + r - 4, H / 2], [W / 2 + r - 4 - m, H / 2]]
        swipes.top = [[W / 2, H / 2 - r + 3], [W / 2, H / 2 - r + 3 + m]]
        swipes.bottom = [[W / 2, H / 2 + r - 4], [W / 2, H / 2 + r - 4 - m]]
      }
      for (const [edge, [a, b]] of Object.entries(swipes)) {
        const pts = [0, 0.25, 0.5, 0.75, 1].map((t) => [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t)])
        step('swipe', edge, () => drag(pts, 220))
        restore()
      }
    }
    if (STEPS.has('taps') && panel.touch) {
      restore()
      // Every element there is to press, each once (MAX_TAPS spread over
      // them): did it do anything, how long did it take; and after one that
      // went to another page of the scene, does the frame's Back come back?
      const seenEl = new Set()
      const els0 = (uiElements() || []).filter((e) => {
        const id = `${e.scene}#${e.node}:${e.key}`
        if (!ours(e) || !e.takes || e.scrolls || seenEl.has(id) || boxArea(onPanelBox(e.visible)) < 9) return false
        seenEl.add(id)
        return true
      })
      const back = STEPS.has('back') ? backGesture() : null
      if (els0.length) {
        const n = Math.min(MAX_TAPS, els0.length)
        const picks = []
        for (let i = 0; i < n; i++) picks.push(els0[Math.floor((i * els0.length) / n)])
        rec.taps = []
        let reboots = 0
        for (const e of picks) {
          const id = `${e.scene}#${e.node}:${e.key}`
          const find = () => (uiElements() || []).find((x) => `${x.scene}#${x.node}:${x.key}` === id && boxArea(onPanelBox(x.visible)) >= 9)
          let now = find()
          if (!now) {
            if (reboots >= 3) break
            reboots++
            await fresh()
            now = find()
            if (!now) continue
          }
          const v = onPanelBox(now.visible)
          const cx = Math.round((v[0] + v[2]) / 2)
          const cy = Math.round((v[1] + v[3]) / 2)
          const keysBefore = elementKeys(scene.id)
          const pxBefore = prev
          const s = step('tap', `${cx},${cy}`, () => tap(cx, cy))
          const t = { el: id, at: [cx, cy], changed: s.changed, after: s.after, ms: s.renderMs + s.inputMs - (s.fetchMs || 0) }
          if (s.after !== scene.id) {
            restore()
          } else if (back && s.changed >= 0.2 && jaccard(keysBefore, elementKeys(scene.id)) < 0.6 && !find()) {
            // Another page (what was pressed went with it: a tab that stays is no page).
            // Another page: Back should bring the one before.
            t.page = true
            const b = step('back', back.how, back.fn)
            t.back = {
              how: back.how, after: b.after, changed: b.changed,
              returned: b.after === scene.id && (jaccard(keysBefore, elementKeys(scene.id)) >= 0.8 || diffFraction(pxBefore, prev) < 0.05),
            }
            if (b.after !== scene.id) restore()
          }
          rec.taps.push(t)
        }
      } else {
        // No UI elements (an SVG scene, event nodes): the press map's regions.
        const taken = press.filter((p) => p.taken && p.x1 > p.x0 && p.y1 > p.y0)
        const picks = []
        const n = Math.min(6, taken.length)
        for (let i = 0; i < n; i++) picks.push(taken[Math.floor((i * taken.length) / n)])
        for (const p of picks) {
          // Panel point -> scene point.
          const px = (p.x0 + p.x1) / 2
          const py = (p.y0 + p.y1) / 2
          const r = panel.rotate || 0
          let sx = px
          let sy = py
          if (r === 90) [sx, sy] = [py, panel.width - 1 - px]
          else if (r === 180) [sx, sy] = [panel.width - 1 - px, panel.height - 1 - py]
          else if (r === 270) [sx, sy] = [panel.height - 1 - py, px]
          const s = step('tap', `${Math.round(sx)},${Math.round(sy)}`, () => tap(Math.round(sx), Math.round(sy)))
          if (s.after !== scene.id) restore()
        }
      }
    }
    if (STEPS.has('scrollall') && panel.touch) {
      // Every box that scrolls, dragged until it goes no further: does it
      // move under a finger, and is what it ends with then shown whole?
      restore()
      const boxes = []
      const seenBox = new Set()
      for (const e of uiElements() || []) {
        if (!ours(e) || !e.scrolls || seenBox.has(e.key)) continue
        const v = onPanelBox(e.visible)
        if (boxArea(v) < 900 || v[3] - v[1] < 30) continue
        seenBox.add(e.key)
        boxes.push(e)
      }
      boxes.sort((a, b) => boxArea(onPanelBox(b.visible)) - boxArea(onPanelBox(a.visible)))
      rec.scrollers = []
      for (const b of boxes.slice(0, 3)) {
        const v = onPanelBox(b.visible)
        const x = Math.round((v[0] + v[2]) / 2)
        const top = Math.round(v[1] + (v[3] - v[1]) * 0.15)
        const bot = Math.round(v[1] + (v[3] - v[1]) * 0.85)
        const pts = [0, 0.25, 0.5, 0.75, 1].map((t) => [x, Math.round(bot + (top - bot) * t)])
        const sc = { box: v.map(Math.round), drags: 0, scrolled: 0, left: null }
        // From its top: what came before may have left it scrolled.
        for (let i = 0; i < 6 && scrollOf(b.key)[1] > 0.5; i++) {
          if (step('scrollall', `${b.key}-up${i}`, () => drag([...pts].reverse(), 150), false).after !== scene.id) break
        }
        if (currentScene() !== scene.id) restore()
        sc.from = Math.round(scrollOf(b.key)[1])
        let last = scrollOf(b.key)[1]
        for (let i = 0; i < 25; i++) {
          const s = step('scrollall', `${b.key}-${i}`, () => drag(pts, 400), i === 0)
          if (s.after !== scene.id) {
            sc.left = s.after
            break
          }
          const y = scrollOf(b.key)[1]
          if (Math.abs(y - last) < 0.5) break
          sc.drags++
          last = y
        }
        sc.scrolled = Math.round(last)
        if (!sc.left) {
          // What the box ends with: its lowest text and element, shown whole?
          const inBox = (uiTexts() || []).filter((t) => t.scene === b.scene && t.node === b.node && t.scroller === b.key + 1 && t.text.trim())
          const lowest = inBox.sort((p, q) => q.ink[3] - p.ink[3])[0]
          if (lowest) {
            sc.lastText = lowest.text.slice(0, 24)
            sc.endShown = lowest.visible[3] >= lowest.ink[3] - 1 && lowest.visible[1] <= lowest.ink[1] + 1 && lowest.visible[3] <= H + 1
          }
          const elsIn = (uiElements() || []).filter((e) => e.scene === b.scene && e.node === b.node && e.scroller === b.key + 1 && e.takes)
          const lowEl = elsIn.sort((p, q) => q.box[3] - p.box[3])[0]
          if (lowEl) sc.lastElementShown = lowEl.visible[3] >= lowEl.box[3] - 1 && lowEl.visible[3] <= H + 1
          sc.texts = textProblems(scene.id)?.problems?.filter((p) => p.kind !== 'textTiny').slice(0, 4)
          // And back up with a flick.
          step('scrollall', `${b.key}-top`, () => drag([...pts].reverse(), 150), false)
        } else {
          restore()
        }
        rec.scrollers.push(sc)
      }
    }
    if (STEPS.has('scroll') && panel.touch) {
      const x = Math.round(W / 2)
      const pts = [0.7, 0.6, 0.5, 0.4, 0.3].map((f) => [x, Math.round(H * f)])
      const s = step('scroll', 'up', () => drag(pts, 400))
      s.scrolls = keptScrolls(scene.id)
      if (s.after !== scene.id) restore()
    }
  } catch (e) {
    rec.error = e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : typeof e === 'object' ? JSON.stringify(e).slice(0, 300) : String(e)
    rec.logs = takeLogs().slice(-20)
  }
  results.push(rec)
  writeFileSync(join(outDir, 'results.json'), JSON.stringify({ ...panel, panelKey: PANEL_KEY, layout: LAYOUT, W, H, eventMap: undefined, results }, null, 1))
  const r = rec.render || {}
  console.error(`[${PANEL_KEY}] ${scene.__folder}: ${rec.error ? 'ERROR ' + rec.error.slice(0, 120) : `cold ${r.coldMs}ms warm ${r.warmMs}ms ${r.analysis?.blank ? 'BLANK ' : ''}${rec.steps.length} steps`}`)
}
console.error(`[${PANEL_KEY}] done`)
