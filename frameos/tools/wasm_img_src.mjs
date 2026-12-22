#!/usr/bin/env node
// `<img src="https://…">` in the wasm runtime, where nothing pumps, so the
// render fetches the pictures. A plane's render (a board's picture, a render
// check) gets every one in that render. The browser preview, which shows each
// frame as it comes (frameos_wasm_set_pictures_one_a_render), has its worker
// fetch them all at once, ahead, and renders as they come in
// (frameos_library.js `fos_wasm_picture`, Module.onFrameosPictures); one it
// cannot fetch ahead (no browser here, the page's own origin) comes one a
// render, the worker told to render again soon, and no more renders once
// they are in. Until 2026-11-25 every one came one a render, at the
// preview's one render a second. Until
// 2026-11-16 the runtime fetched in the render only on e-paper, so an LCD's
// preview never drew a picture (the playground's Scene store showed no
// covers), and the preview took a new render's context for the last one and
// stopped after a few pictures, asking for a render every 50 ms. Until
// 2026-12-19 a page in a window of a desktop (the playground's Scene store on
// Windows 98) drew none of what came in: the worker's render ran the desktop,
// whose window was not due, and only a tap or a scroll in it drew them.
//
//   frameos/tools/build_wasm.sh --out DIR
//   node frameos/tools/wasm_img_src.mjs DIR
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const wasmDir = resolve(process.argv[2] ?? join(root, 'frontend', 'public', 'frameos-wasm'))

const CELL = 20
const COLORS = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]]
const WIDTH = CELL * COLORS.length
const HEIGHT = CELL

const fail = (message) => {
  console.error(`FAILED: ${message}`)
  process.exit(1)
}

// A solid 8x8 PNG of one color.
function png([r, g, b]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(8, 0)
  header.writeUInt32BE(8, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.from([0, ...Array(8).fill([r, g, b]).flat()])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(8).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// The network the runtime's HTTP hook (tools/wasm/frameos_library.js) sees:
// https://img.test/<n>.png is picture n, and any https://img.test/list/… the
// first.
let asked = []
globalThis.XMLHttpRequest = class {
  open(method, url) {
    this.url = url
  }
  setRequestHeader() {}
  send() {
    asked.push(this.url)
    const match = /^https:\/\/img\.test\/(\d+)\.png$/.exec(this.url.replace(/\/list\/\d+\.png$/, '/0.png'))
    const bytes = match && COLORS[Number(match[1])] ? png(COLORS[Number(match[1])]) : null
    this.status = bytes ? 200 : 404
    this.response = bytes ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) : new ArrayBuffer(0)
  }
}

const source = `export function get() {
  return (
    <div className="flex w-[${WIDTH}px] h-[${HEIGHT}px] bg-black">
${COLORS.map((_, i) => `      <img src="https://img.test/${i}.png" className="w-[${CELL}px] h-[${CELL}px]" />`).join('\n')}
    </div>
  )
}
`
const config = { name: 'Pictures', category: 'data', version: '1.0.0', fields: [], output: [{ name: 'image', type: 'image' }] }
const scene = {
  id: 'img-src',
  name: 'img src',
  settings: { execution: 'interpreted', backgroundColor: '#000000' },
  fields: [],
  apps: { pictures: { ...config, sources: { 'config.json': JSON.stringify(config), 'app.tsx': source } } },
  nodes: [
    { id: 'render', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } },
    { id: 'app', type: 'app', position: { x: 300, y: -190 }, data: { keyword: 'pictures', config: {} } },
    { id: 'draw', type: 'app', position: { x: 300, y: 0 }, data: { keyword: 'render/image', config: { placement: 'stretch' } } },
  ],
  edges: [
    { id: 'render-draw', type: 'appNodeEdge', source: 'render', target: 'draw', sourceHandle: 'next', targetHandle: 'prev' },
    { id: 'app-draw', type: 'codeNodeEdge', source: 'app', target: 'draw', sourceHandle: 'fieldOutput', targetHandle: 'fieldInput/image' },
  ],
}

// A desktop with the scene in a window: in front, in the <yield />, as the
// Windows 98 desktop shows the scene with the focus, or behind, as a
// `<Scene id>`, another scene in front; the frame the window's size and a
// margin around it. The scene is due once a day, as the Scene store is.
const MARGIN = 10
const deskOf = (window, front) => `export function get() {
  return (
    <div className="relative w-[${WIDTH + 2 * MARGIN}px] h-[${HEIGHT + 2 * MARGIN}px] bg-white">
      <div className="absolute left-[${MARGIN}px] top-[${MARGIN}px] w-[${WIDTH}px] h-[${HEIGHT}px] flex">${window}</div>
      ${front ? `<div className="absolute left-0 top-0 w-[${MARGIN}px] h-[${MARGIN}px] flex">${front}</div>` : ''}
    </div>
  )
}
`
const deskConfig = { name: 'Desk', category: 'data', version: '1.0.0', fields: [], output: [{ name: 'image', type: 'image' }] }
const layoutOf = (source) => ({
  id: 'desk',
  name: 'Desk',
  settings: { execution: 'interpreted', backgroundColor: '#ffffff', isLayout: true },
  fields: [],
  app: 'desk',
  apps: { desk: { ...deskConfig, sources: { 'config.json': JSON.stringify(deskConfig), 'app.tsx': source } } },
})
const DESKS = {
  'in front': { layout: layoutOf(deskOf('<yield />')), shown: scene.id },
  behind: { layout: layoutOf(deskOf(`<Scene id="${scene.id}" />`, '<yield />')), shown: 'other' },
}
const daily = (settings) => ({ ...settings, refreshInterval: 86400 })
const other = { id: 'other', name: 'other', settings: daily(scene.settings), fields: [], nodes: [scene.nodes[0]], edges: [] }

const { default: createFrameOS } = await import(pathToFileURL(join(wasmDir, 'frameos.js')).href)
const wasmBinary = await readFile(join(wasmDir, 'frameos.wasm'))
const wanted = COLORS.map((_, i) => `https://img.test/${i}.png`)

// Rendered as the preview worker renders: again as soon as the scene asks,
// or the worker says pictures came. With `ahead`, as in a browser page: the
// worker's fetch() answers, after the render that asked. With `inWindow`
// ('in front' or 'behind', DESKS), on a desktop (frameos_wasm_set_windowed), the
// scene in its window. Answers how many renders it took.
async function play(label, oneARender, ahead = false, inWindow = false) {
  asked = []
  const fetched = []
  const problems = []
  let pictures = false
  const Module = await createFrameOS({
    wasmBinary,
    print: () => {},
    printErr: (line) => console.error(`[frameos] ${line}`),
    onFrameosLog: (line) => {
      if (/<img>|jsApp:error|scene:error|failed/.test(line)) problems.push(line)
    },
    onFrameosPictures: () => {
      pictures = true
    },
  })
  const realFetch = globalThis.fetch
  if (ahead) {
    // A page on the internet, whose worker may fetch the pictures itself.
    globalThis.self = { location: new URL('https://preview.test/s/scene') }
    globalThis.fetch = async (url) => {
      fetched.push(String(url))
      const match = /^https:\/\/img\.test\/(\d+)\.png$/.exec(String(url))
      const bytes = match && COLORS[Number(match[1])] ? png(COLORS[Number(match[1])]) : Buffer.alloc(0)
      return new Response(bytes, { status: bytes.length ? 200 : 404, headers: { 'content-type': 'image/png' } })
    }
  }
  const call = (name, ret, types, args) => Module.ccall(name, ret, types, args)
  const lastError = () => call('frameos_wasm_last_error', 'string', [], [])
  const margin = inWindow ? MARGIN : 0
  const frameWidth = WIDTH + 2 * margin
  if (!call('frameos_wasm_init', 'boolean', ['number', 'number', 'string', 'string', 'string'],
    [frameWidth, HEIGHT + 2 * margin, 'img src check', 'UTC', '{}'])) {
    fail(`${label}: init: ${lastError()}`)
  }
  call('frameos_wasm_set_pictures_one_a_render', null, ['boolean'], [oneARender])
  const desk = inWindow ? DESKS[inWindow] : null
  if (desk) call('frameos_wasm_set_windowed', null, ['boolean'], [true])
  const scenes = desk ? [{ ...scene, settings: daily(scene.settings) }, other, desk.layout] : [scene]
  if (call('frameos_wasm_load_scenes', 'number', ['string'], [JSON.stringify(scenes)]) < 1) {
    fail(`${label}: load scenes: ${lastError()}`)
  }
  if (desk && !call('frameos_wasm_choose_layout', 'boolean', ['string'], [desk.layout.id])) fail(`${label}: choose layout`)
  if (!call('frameos_wasm_select_scene', 'boolean', ['string'], [desk ? desk.shown : scene.id])) fail(`${label}: select scene`)

  let renders = 0
  let soon = true
  while (soon && renders < 20) {
    pictures = false
    const rc = call('frameos_wasm_render', 'number', [], [])
    renders += 1
    if (rc !== 0) fail(`${label}: render ${renders} returned ${rc}: ${lastError()}`)
    const nextSleep = call('frameos_wasm_next_sleep', 'number', [], [])
    if (nextSleep >= 0 && nextSleep < 1) fail(`${label}: render ${renders} asked for a render in ${nextSleep} s`)
    // What the worker fetches ahead comes in between renders.
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
    soon = pictures || call('frameos_wasm_render_requested', 'boolean', [], [])
  }
  if (ahead) {
    delete globalThis.self
    globalThis.fetch = realFetch
  }
  if (soon) fail(`${label}: still asking for renders after ${renders} (asked for ${asked.length} pictures)`)
  if (problems.length > 0) fail(`${label}: the scene reported:\n${problems.slice(0, 5).join('\n')}`)

  // Each picture once, by the runtime's own request or fetched ahead.
  const got = ahead ? fetched : asked
  const missing = wanted.filter((url) => !got.includes(url))
  if (missing.length > 0) fail(`${label}: never asked for ${missing.join(', ')} (asked: ${got.join(', ') || 'nothing'})`)
  if (got.length !== wanted.length) fail(`${label}: asked ${got.length} times for ${wanted.length} pictures`)
  if (ahead && asked.length > 0) fail(`${label}: the runtime fetched ${asked.join(', ')} itself`)

  const start = call('frameos_wasm_buffer', 'number', [], [])
  const pixels = Module.HEAPU8.slice(start, start + frameWidth * (HEIGHT + 2 * margin) * 4)
  COLORS.forEach(([r, g, b], i) => {
    const at = ((margin + (CELL >> 1)) * frameWidth + margin + i * CELL + (CELL >> 1)) * 4
    const got = [pixels[at], pixels[at + 1], pixels[at + 2]]
    if (got.some((value, c) => Math.abs(value - [r, g, b][c]) > 8)) {
      fail(`${label}: picture ${i} is not drawn: rgb(${got.join(', ')}) where rgb(${r}, ${g}, ${b}) belongs`)
    }
  })
  console.log(`ok: ${label}: ${wanted.length} pictures fetched and drawn in ${renders} render(s)`)
  return renders
}

if ((await play("a plane's render", false)) !== 1) fail("a plane's render took more than one render")
if ((await play('pictures the preview cannot fetch ahead', true)) !== wanted.length) {
  fail('the preview did not take one picture a render')
}
// Asked for in the first render, all in by the second.
if ((await play('the browser preview', true, true)) !== 2) fail('the preview did not take every picture at once')
// In a window that is not due, in front or behind, the same: the render after
// they came runs its scene.
for (const where of Object.keys(DESKS)) {
  if ((await play(`the browser preview, in a window ${where}`, true, true, where)) !== 2) {
    fail(`the preview in a window ${where} did not draw the pictures in the render after they came`)
  }
}

// A list scrolled on and on as an 8 MB ESP32 (Bluesky, 2026-12-22): another
// picture at each render, the ones before kept while there is room. What is
// kept stops short of the render's reserve, as on the board: filled to the
// last byte, the next small allocation of the scene's ended the preview
// ("asked for 112 bytes more").
{
  const label = 'pictures kept on a simulated board'
  const [W, H, LIMIT, RESERVE, RENDERS] = [480, 480, 4 * 1024 * 1024, 1536 * 1024, 24]
  const long = `export function get() {
  const n = Number(frameos.recall('n') ?? 0)
  frameos.remember('n', n + 1)
  return <div className="flex w-full h-full bg-black"><img src={\`https://img.test/list/\${n}.png\`} className="w-[480px] h-[480px]" /></div>
}
`
  const Module = await createFrameOS({ wasmBinary, print: () => {}, printErr: () => {}, onFrameosLog: () => {} })
  const call = (name, ret, types, args) => Module.ccall(name, ret, types, args)
  const lastError = () => call('frameos_wasm_last_error', 'string', [], [])
  if (!call('frameos_wasm_init', 'boolean', ['number', 'number', 'string', 'string', 'string'], [W, H, 'kept check', 'UTC', '{}'])) {
    fail(`${label}: init: ${lastError()}`)
  }
  call('frameos_wasm_set_embedded', null, ['boolean'], [true])
  call('frameos_wasm_set_canvas_bits_per_pixel', null, ['number'], [16])
  const apps = { pictures: { ...config, sources: { 'config.json': JSON.stringify(config), 'app.tsx': long } } }
  if (call('frameos_wasm_load_scenes', 'number', ['string'], [JSON.stringify([{ ...scene, apps }])]) < 1) {
    fail(`${label}: load scenes: ${lastError()}`)
  }
  call('frameos_wasm_set_memory_limit', null, ['number', 'number'], [LIMIT, 0])
  asked = []
  let most = 0
  for (let i = 0; i < RENDERS; i += 1) {
    const rc = call('frameos_wasm_render', 'number', [], [])
    if (rc !== 0) fail(`${label}: render ${i + 1} returned ${rc}: ${lastError()}`)
    most = Math.max(most, call('frameos_wasm_memory_used', 'number', [], []))
  }
  if (new Set(asked).size !== RENDERS) fail(`${label}: asked for ${new Set(asked).size} pictures in ${RENDERS} renders`)
  // (A tenth of the reserve for what a render leaves beside its pictures.)
  if (most > LIMIT - RESERVE * 0.9) fail(`${label}: ${LIMIT - most} bytes left of the ${RESERVE} a board keeps`)
  console.log(`ok: ${label}: ${RENDERS} pictures, ${Math.round((LIMIT - most) / 1024)} KB left at the least`)
}
