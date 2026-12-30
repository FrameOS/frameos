#!/usr/bin/env node
// The canvas rule, asked of the wasm runtime: what an ESP32's scene canvas is
// and what its panel leaves its scenes. The rule is one C file
// (frameos/src/frameos/canvas/fos_canvas_rule.c, docs/esp32-memory.md "The
// canvas rule") that the firmware decides by and the runtime exports; the
// backend has no copy of it. app/utils/canvas_rule.py runs this and keeps
// the answers.
//
//   node wasm_canvas_rule.mjs <wasm dir> < '[["frameos_wasm_canvas_bits",800,480,8388608,7]]'
//   -> [16]
//
// Whole numbers in, one whole number out per call, in order. Only the
// exports that need no frameos_wasm_init are answered: nothing here runs a
// scene. Anything else is an error on stderr and exit code 2, never a guess.
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Each export and how many numbers it takes (src/wasm/wasm_main.nim).
const EXPORTS = {
  frameos_wasm_canvas_bits: 4,
  frameos_wasm_canvas_bytes: 4,
  frameos_wasm_render_psram_bytes: 4,
  frameos_wasm_canvas_rotation: 5,
  frameos_wasm_board_heap_bytes: 5,
  frameos_wasm_board_overhead_bytes: 4,
}

function refuse(message) {
  process.stderr.write(`wasm_canvas_rule: ${message}\n`)
  process.exit(2)
}

const wasmDir = process.argv[2] ? resolve(process.argv[2]) : null
if (!wasmDir) refuse('usage: wasm_canvas_rule.mjs <wasm dir> < calls.json')

let text = ''
for await (const chunk of process.stdin) text += chunk
let calls
try {
  calls = JSON.parse(text)
} catch (error) {
  refuse(`the calls are not JSON (${error.message})`)
}
if (!Array.isArray(calls)) refuse('the calls are not a list')
for (const entry of calls) {
  if (!Array.isArray(entry) || typeof entry[0] !== 'string') refuse('a call is [export, number, ...]')
  const [name, ...numbers] = entry
  if (!Object.hasOwn(EXPORTS, name)) refuse(`${name} is no export of the canvas rule`)
  if (numbers.length !== EXPORTS[name]) refuse(`${name} takes ${EXPORTS[name]} numbers, not ${numbers.length}`)
  if (!numbers.every((value) => Number.isInteger(value) && Math.abs(value) < 2 ** 31)) {
    refuse(`${name} takes whole numbers of 32 bits`)
  }
}

let Module
try {
  const { default: createFrameOS } = await import(pathToFileURL(join(wasmDir, 'frameos.js')).href)
  Module = await createFrameOS({
    wasmBinary: await readFile(join(wasmDir, 'frameos.wasm')),
    print: () => {},
    printErr: () => {},
  })
} catch (error) {
  refuse(`the wasm runtime in ${wasmDir} did not start (${error.message})`)
}

const answers = []
for (const [name, ...numbers] of calls) {
  // A runtime from before the exports has the rule only in the planes' old
  // copies, which are gone: say so.
  if (typeof Module[`_${name}`] !== 'function') {
    refuse(`the wasm runtime in ${wasmDir} has no ${name}: it is older than the canvas rule's exports`)
  }
  answers.push(Module.ccall(name, 'number', numbers.map(() => 'number'), numbers))
}
process.stdout.write(JSON.stringify(answers), () => process.exit(0))
