#!/usr/bin/env node
// Recording in the browser preview, end to end (docs/audio.md "Recording in
// the browser"): the real preview worker (tools/wasm/preview-worker.js) running
// the real bundle and the Voice memos sample, the page played by this script.
// The page says it has a microphone, a tap on the red button makes the runtime
// ask the page for a recording, what the page "heard" is written into a WAV in
// the preview's folder, the picture carries the recording mark while it
// records and not after (docs/audio.md "Privacy", wasm_main.nim
// `frameos_wasm_buffer`), and a tap on stop leaves a whole file.
//
//   frameos/tools/build_wasm.sh --out DIR
//   node frameos/tools/wasm_record.mjs DIR
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { readRepoScenes } from '../../frontend/scripts/repoScenes.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const wasmDir = resolve(process.argv[2] ?? join(root, 'frontend', 'public', 'frameos-wasm'))
const WIDTH = 800
const HEIGHT = 480
const WIRE_MAX = 32767
// panel_shape.recordingMarkAt(800, 480, false): a dot of 10 in a ring of 14.
const MARK = { x: 776, y: 24, ring: 12 }
// Voice memos' red button, and its stop button once it records.
const RECORD = [577, 221]
const STOP = [577, 340]

const fail = (message) => {
  console.error(`FAILED: ${message}`)
  process.exit(1)
}

const { default: createFrameOS } = await import(pathToFileURL(join(wasmDir, 'frameos.js')).href)
const wasmBinary = await readFile(join(wasmDir, 'frameos.wasm'))
const scenes = readRepoScenes(join(root, 'repo', 'scenes', 'samples', 'Voice memos', 'scenes.json'))

// The worker, as a script, with the bundle loaded from disk.
let source = await readFile(join(wasmDir, 'preview-worker.js'), 'utf8')
const load = "(await import('./frameos.js')).default"
if (!source.includes(load)) fail('the worker no longer loads frameos.js as this script expects')
source = source.replace(load, '__createFrameOS').replaceAll('import.meta.url', JSON.stringify(pathToFileURL(wasmDir + '/').href))

const posted = []
const problems = []
const context = {
  self: {
    postMessage: (message) => {
      posted.push(message)
      if (message.type === 'error' || (message.type === 'log' && /jsApp:error|scene:error/.test(message.message))) {
        problems.push(message.message)
      }
    },
  },
  // The worker's own clock: a render it schedules later never comes, so this
  // script asks for each one.
  setTimeout: (fn, ms) => (ms ? 0 : setTimeout(fn, 0)),
  clearTimeout: () => {},
  setInterval: () => 0,
  clearInterval: () => {},
  __createFrameOS: (options) => createFrameOS({ ...options, wasmBinary, print: () => {}, printErr: () => {} }),
  URL,
  console,
  ArrayBuffer,
  TextDecoder,
  TextEncoder,
  XMLHttpRequest: class {},
}
vm.runInNewContext(source, context)
const send = (data) => context.self.onmessage({ data })
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
async function until(what, check) {
  for (let i = 0; i < 200 && !check(); i++) await tick()
  if (!check()) fail(`${what}: never happened (last messages: ${posted.slice(-4).map((m) => m.type).join(', ')})`)
}
const last = (type) => posted.filter((message) => message.type === type).at(-1)
const frames = () => posted.filter((message) => message.type === 'frame').length
async function rendered() {
  const before = frames()
  send({ type: 'render' })
  await until('a render', () => frames() > before)
}
async function tap([x, y]) {
  const at = { x: Math.round((x * WIRE_MAX) / (WIDTH - 1)), y: Math.round((y * WIRE_MAX) / (HEIGHT - 1)) }
  const before = frames()
  send({ type: 'event', name: 'pointerDown', payload: { ...at, pointerId: 1, pointerType: 'touch', button: 0, buttons: 1 } })
  send({ type: 'event', name: 'pointerUp', payload: { ...at, pointerId: 1, pointerType: 'touch', button: 0, buttons: 0 } })
  await until(`the scene drawn after a tap at ${x}, ${y}`, () => frames() > before)
}
let assetRequest = 0
async function assets(op, extra = {}) {
  const requestId = ++assetRequest
  send({ type: 'assets', requestId, op, ...extra })
  await until(`assets ${op}`, () => posted.some((m) => m.type === 'assetsResult' && m.requestId === requestId))
  const answer = posted.find((m) => m.type === 'assetsResult' && m.requestId === requestId)
  if (!answer.ok) fail(`assets ${op}: ${answer.error}`)
  return answer
}
function pixel(x, y) {
  const frame = last('frame')
  const at = (y * frame.width + x) * 4
  return [...new Uint8Array(frame.buffer, at, 3)]
}
const red = ([r, g, b]) => r > 180 && g < 60 && b < 60
const white = ([r, g, b]) => r > 230 && g > 230 && b > 230
const records = () => (last('sound')?.records ?? []).map((record) => ({ ...record }))
// What the page heard: a tone of `frames` frames at the recording's rate.
function heard(record, frames) {
  const channels = record.channels === 2 ? 2 : 1
  const data = new Int16Array(frames * channels)
  for (let i = 0; i < frames; i++) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * i) / record.rate) * 12000)
    for (let c = 0; c < channels; c++) data[i * channels + c] = value
  }
  return { id: record.id, frames, data: data.buffer }
}
const microphone = { present: true, name: 'Test microphone' }

send({
  type: 'init',
  width: WIDTH,
  height: HEIGHT,
  scenesJson: JSON.stringify(scenes),
  sceneId: 'voice-memos',
  browserAssets: false,
  sound: true,
  soundRate: 48000,
  fastMode: true,
})
await until('ready', () => last('ready'))
if (last('ready').sound !== true) fail('the bundle did not take sound')
await until('the first frame', () => frames() > 0)
send({ type: 'soundReport', report: { rate: 48000, microphone, players: [], records: [] } })
await rendered()
if (red(pixel(MARK.x, MARK.y))) fail('the recording mark shows before anything records')
console.log('ok: the page has a microphone, and no mark shows')

await tap(RECORD)
await until('the runtime asks the page to record', () => records().length === 1)
const record = records()[0]
if (!(record.rate >= 8000 && record.rate <= 48000) || ![1, 2].includes(record.channels)) {
  fail(`asked to record ${JSON.stringify(record)}`)
}
console.log(`ok: a tap on the red button records, at ${record.rate} Hz in ${record.channels} channel(s)`)

// A second of sound, in the pieces a page hands over.
const opened = { rate: 48000, microphone, players: [], records: [{ id: record.id, opened: true, error: '' }] }
for (let sent = 0; sent < record.rate; sent += 4096) {
  send({ type: 'soundReport', report: opened, recorded: [heard(record, Math.min(4096, record.rate - sent))] })
}
await rendered()
if (!red(pixel(MARK.x, MARK.y)) || !white(pixel(MARK.x + MARK.ring, MARK.y))) {
  fail(`no recording mark while recording: rgb(${pixel(MARK.x, MARK.y)}) in rgb(${pixel(MARK.x + MARK.ring, MARK.y)})`)
}
console.log('ok: the picture carries the recording mark while it records')

await tap(STOP)
await until('the recording ends', () => records().length === 0)
await rendered()
if (red(pixel(MARK.x, MARK.y))) fail('the recording mark stays after the recording ended')
console.log('ok: the mark goes once the recording ends')

const wavs = (await assets('list')).entries.filter((entry) => /\.wav$/i.test(entry.path))
if (wavs.length !== 1) fail(`expected one recording in the folder, found: ${wavs.map((entry) => entry.path).join(', ') || 'none'}`)
const wav = Buffer.from((await assets('read', { path: wavs[0].path })).data)
const tag = (at) => wav.toString('latin1', at, at + 4)
if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') fail(`${wavs[0].path} is no WAV`)
let at = 12
let format = null
let dataBytes = -1
while (at + 8 <= wav.length) {
  const size = wav.readUInt32LE(at + 4)
  if (tag(at) === 'fmt ') {
    format = { pcm: wav.readUInt16LE(at + 8), channels: wav.readUInt16LE(at + 10), rate: wav.readUInt32LE(at + 12), bits: wav.readUInt16LE(at + 22) }
  } else if (tag(at) === 'data') {
    dataBytes = size
    break
  }
  at += 8 + size + (size & 1)
}
if (!format || format.pcm !== 1 || format.bits !== 16 || format.rate !== record.rate || format.channels !== record.channels) {
  fail(`${wavs[0].path} says ${JSON.stringify(format)}`)
}
const expected = record.rate * record.channels * 2
if (dataBytes !== expected || wav.length < at + 8 + dataBytes) {
  fail(`${wavs[0].path} holds ${dataBytes} bytes of sound (file ${wav.length}), not the ${expected} heard`)
}
const samples = new Int16Array(wav.buffer, wav.byteOffset + at + 8, dataBytes / 2)
if (Math.max(...samples.subarray(0, 2000).map(Math.abs)) < 10000) fail('the recording is silent: the tone heard is not in it')
console.log(`ok: ${wavs[0].path} is a whole 16-bit WAV of the second heard`)

if (problems.length > 0) fail(`the preview reported:\n${problems.slice(0, 5).join('\n')}`)
process.exit(0)
