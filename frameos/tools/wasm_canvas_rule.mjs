#!/usr/bin/env node
// The canvas rule as the wasm runtime exports it, held to its corpus,
// docs/device-limits-fixtures.json: what an ESP32's canvas is, the heap its
// panel leaves and what this runtime's canvas costs beside the board's. The
// rule is one C file (src/frameos/canvas/fos_canvas_rule.c) that the firmware
// decides by; a control plane reads it here and has no copy. The corpus is
// replayed three ways: each export asked directly, the board set on a runtime
// (frameos_wasm_set_board, what a render does), and through the tool a
// backend asks with (backend/tools/wasm_canvas_rule.mjs). Then a backend's
// render as a board (backend/tools/embedded_wasm_render.mjs): one that fits,
// and one that runs out of memory and reports the runtime's own ceiling.
//
//   frameos/tools/build_wasm.sh --out DIR
//   node frameos/tools/wasm_canvas_rule.mjs DIR
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const wasmDir = resolve(process.argv[2] ?? join(root, 'frontend', 'public', 'frameos-wasm'))
const fixtures = JSON.parse(await readFile(join(root, 'docs', 'device-limits-fixtures.json'), 'utf8'))
const backendTool = join(root, 'backend', 'tools', 'wasm_canvas_rule.mjs')
const backendRender = join(root, 'backend', 'tools', 'embedded_wasm_render.mjs')

let failures = 0
function same(what, got, expected) {
  if (got === expected) return
  failures += 1
  console.error(`FAILED: ${what}: ${got}, expected ${expected}`)
}

const { default: createFrameOS } = await import(pathToFileURL(join(wasmDir, 'frameos.js')).href)
const Module = await createFrameOS({
  wasmBinary: await readFile(join(wasmDir, 'frameos.wasm')),
  print: () => {},
  printErr: (line) => console.error(`[frameos] ${line}`),
})
const ask = (name, ...numbers) => Module.ccall(name, 'number', numbers.map(() => 'number'), numbers)

// A FrameOS version as its three numbers, 0.0.0 for what is no version: what
// a plane hands the rule ("v2026.11.6+sha" is 2026, 11, 6).
function versionNumbers(text) {
  if (typeof text !== 'string') return [0, 0, 0]
  const parts = text.trim().replace(/^v/, '').split('+')[0].split('.')
  if (!parts.every((part) => /^\d+$/.test(part))) return [0, 0, 0]
  return [0, 1, 2].map((index) => Number(parts[index] ?? 0))
}

// What a case asks: the corpus's `rotate` is the canvas's rotation already
// (frameos_wasm_canvas_rotation's answer), absent where it is not known.
const calls = []
for (const fixture of fixtures.cases) {
  const { width, height, psramBytes } = fixture
  const format = fixture.pixelFormat ?? 0
  const rotate = Number.isInteger(fixture.rotate) ? fixture.rotate : -1
  calls.push({
    what: `${fixture.name}: the ceiling`,
    call: null,
    got: () =>
      ask('frameos_wasm_board_heap_bytes', width, height, psramBytes, format, rotate) +
      ask('frameos_wasm_board_overhead_bytes', width, height, psramBytes, format),
    expected: fixture.memoryBytes,
  })
  calls.push({
    what: `${fixture.name}: the canvas's cost here`,
    call: ['frameos_wasm_board_overhead_bytes', width, height, psramBytes, format],
    expected: fixture.previewOverheadBytes,
  })
  calls.push({
    what: `${fixture.name}: the canvas's bits`,
    call: ['frameos_wasm_canvas_bits', width, height, psramBytes, format],
    expected: fixture.canvasBytesPerPixel * 8,
  })
  calls.push({
    what: `${fixture.name}: the heap`,
    call: ['frameos_wasm_board_heap_bytes', width, height, psramBytes, format, rotate],
    expected: fixture.memoryBytes - fixture.previewOverheadBytes,
  })
}
for (const fixture of fixtures.canvasRotation.cases) {
  const rotate = Number.isInteger(fixture.rotate) ? fixture.rotate : -1
  calls.push({
    what: `the canvas's rotation at ${JSON.stringify(fixture)}`,
    call: ['frameos_wasm_canvas_rotation', fixture.pixelFormat ?? 0, rotate, ...versionNumbers(fixture.firmwareVersion)],
    expected: Number.isInteger(fixture.expected) ? fixture.expected : -1,
  })
}
// What the corpus has no column for: the canvas in bytes and the PSRAM the
// firmware wants before it renders for a panel (test_canvas_rule.nim has the
// sums; these are the same answers through the exports).
const MB = 1024 * 1024
calls.push(
  { what: 'a sixteen-grey canvas in bytes', call: ['frameos_wasm_canvas_bytes', 1872, 1404, 8 * MB, 8], expected: 936 * 1404 },
  { what: 'a 565 canvas in bytes', call: ['frameos_wasm_canvas_bytes', 800, 480, 8 * MB, 7], expected: 800 * 480 * 2 },
  {
    what: 'the PSRAM a 7.3" colour panel needs',
    call: ['frameos_wasm_render_psram_bytes', 800, 480, 8 * MB, 7],
    expected: 800 * 480 * 2 + 400 * 480 + 1536 * 1024,
  },
  {
    what: 'the PSRAM an RGB LCD needs',
    call: ['frameos_wasm_render_psram_bytes', 480, 480, 8 * MB, 9],
    expected: 5 * 480 * 480 * 2 + 1536 * 1024,
  },
  { what: 'the reserve, with no size', call: ['frameos_wasm_render_psram_bytes', 0, 0, 8 * MB, 7], expected: 1536 * 1024 }
)

// Each export, asked directly.
for (const entry of calls) same(entry.what, entry.call ? ask(...entry.call) : entry.got(), entry.expected)

// The same through the backend's tool, in one process, as it asks.
const viaTool = calls.filter((entry) => entry.call)
const tool = spawnSync(process.execPath, [backendTool, wasmDir], {
  input: JSON.stringify(viaTool.map((entry) => entry.call)),
  encoding: 'utf8',
})
if (tool.status !== 0) {
  failures += 1
  console.error(`FAILED: ${backendTool} exited ${tool.status}: ${tool.stderr}`)
} else {
  const answers = JSON.parse(tool.stdout)
  same('the answers from the backend tool', answers.length, viaTool.length)
  viaTool.forEach((entry, index) => same(`${entry.what}, through the backend's tool`, answers[index], entry.expected))
}
// It refuses what is no export of the rule, and a call of the wrong shape.
for (const bad of [[['frameos_wasm_render']], [['frameos_wasm_canvas_bits', 800, 480]], [['frameos_wasm_canvas_bits', 800.5, 480, 0, 7]]]) {
  const refused = spawnSync(process.execPath, [backendTool, wasmDir], { input: JSON.stringify(bad), encoding: 'utf8' })
  same(`the backend's tool refuses ${JSON.stringify(bad)}`, refused.status, 2)
}

// A runtime told its board: the ceiling and the canvas it sets itself.
const call = (name, ret, types, args) => Module.ccall(name, ret, types, args)
same('set_board before init', call('frameos_wasm_set_board', 'boolean', Array(6).fill('number'), [8 * MB, 7, 0, 0, 0, 0]), false)
for (const fixture of fixtures.cases) {
  const format = fixture.pixelFormat ?? 0
  const rotate = Number.isInteger(fixture.rotate) ? fixture.rotate : -1
  if (!call('frameos_wasm_init', 'boolean', ['number', 'number', 'string', 'string', 'string'],
    [fixture.width, fixture.height, 'canvas rule', 'UTC', '{}'])) {
    failures += 1
    console.error(`FAILED: init at ${fixture.width}x${fixture.height}`)
    continue
  }
  same(`${fixture.name}: no board set, no overhead`, call('frameos_wasm_board_overhead', 'number', [], []), 0)
  // A firmware from the far future shares wherever the rule lets any.
  same(`${fixture.name}: set_board`,
    call('frameos_wasm_set_board', 'boolean', Array(6).fill('number'), [fixture.psramBytes, format, rotate, 9999, 0, 0]), true)
  same(`${fixture.name}: the ceiling a runtime sets itself`,
    call('frameos_wasm_memory_limit', 'number', [], []), fixture.memoryBytes)
  same(`${fixture.name}: the overhead a runtime reports`,
    call('frameos_wasm_board_overhead', 'number', [], []), fixture.previewOverheadBytes)
}
// A frame whose firmware is not known keeps its two buffers: the E1004's
// ceiling without the 960 KB a newer firmware gives back.
const e1004 = fixtures.cases.find((entry) => entry.width === 1200 && entry.height === 1600 && entry.pixelFormat === 7 && entry.rotate === 0)
const e1004Apart = fixtures.cases.find((entry) => entry.width === 1200 && entry.height === 1600 && entry.psramBytes === e1004?.psramBytes && !Number.isInteger(entry.rotate))
if (e1004 && e1004Apart) {
  call('frameos_wasm_init', 'boolean', ['number', 'number', 'string', 'string', 'string'], [1200, 1600, 'canvas rule', 'UTC', '{}'])
  call('frameos_wasm_set_board', 'boolean', Array(6).fill('number'), [e1004.psramBytes, 7, 0, 2026, 11, 9])
  same('the E1004 on firmware from before the pack in the canvas', call('frameos_wasm_memory_limit', 'number', [], []), e1004Apart.memoryBytes)
  call('frameos_wasm_set_board', 'boolean', Array(6).fill('number'), [e1004.psramBytes, 7, 0, 2026, 11, 10])
  same('the E1004 on the first firmware that packs in the canvas', call('frameos_wasm_memory_limit', 'number', [], []), e1004.memoryBytes)
} else {
  failures += 1
  console.error('FAILED: the corpus has no E1004 with and without a canvas rotation')
}

// A backend's render as a board: the request names the board and no number of
// the rule. The E1004 holds an empty scene; the same panel on a module with a
// quarter of its PSRAM does not, and the report is the runtime's own ceiling
// and what of it the board does not have.
function renderAsBoard(psramBytes) {
  const scene = { id: 's', name: 'S', nodes: [{ id: 'render', type: 'event', data: { keyword: 'render' } }], edges: [] }
  const done = spawnSync(process.execPath, [backendRender], {
    input: JSON.stringify({
      assetsDir: wasmDir, width: 1200, height: 1600, name: 'canvas rule', scenesJson: JSON.stringify([scene]),
      sceneId: 's', board: { psramBytes, pixelFormat: 7, rotate: 0, firmware: [2026, 12, 6] },
    }),
    maxBuffer: 64 * MB,
  })
  const report = done.stderr.toString().split('\n').find((line) => line.startsWith('__FRAMEOS_OUT_OF_MEMORY__'))
  return { status: done.status, bytes: done.stdout.length, report: report ? JSON.parse(report.slice(25)) : null, stderr: done.stderr.toString() }
}
const fits = renderAsBoard(8 * MB)
same(`a backend's render as an E1004 (${fits.stderr.trim().split('\n').pop()})`, fits.status, 0)
same("a backend's render as an E1004: its picture", fits.bytes, 1200 * 1600 * 4)
const small = renderAsBoard(2 * MB)
same("a backend's render as an E1004 with 2 MB: refused", small.status === 0, false)
same("a backend's render as an E1004 with 2 MB: the ceiling it reports", small.report?.limitBytes,
  ask('frameos_wasm_board_heap_bytes', 1200, 1600, 2 * MB, 7, 0) + ask('frameos_wasm_board_overhead_bytes', 1200, 1600, 2 * MB, 7))
same("a backend's render as an E1004 with 2 MB: the overhead it reports", small.report?.overheadBytes,
  ask('frameos_wasm_board_overhead_bytes', 1200, 1600, 2 * MB, 7))

if (failures) {
  console.error(`${failures} of the canvas rule's answers differ from docs/device-limits-fixtures.json`)
  process.exit(1)
}
console.log(`the canvas rule: ${calls.length} answers, ${fixtures.cases.length} boards set, as docs/device-limits-fixtures.json has them`)
process.exit(0)
