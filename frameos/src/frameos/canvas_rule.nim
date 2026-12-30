## The canvas an ESP32 draws its scenes into, and what its panel takes of the
## PSRAM (docs/esp32-memory.md "The canvas rule"). The rule is C, one file
## for every host: `canvas/fos_canvas_rule.c`, which the firmware compiles
## itself and decides its own canvas by. This module compiles the same file
## for the wasm runtime, which stands in for a board and exports the rule to
## the control planes, and for the tests. Never a port of it: a new case goes
## in the C, and docs/device-limits-fixtures.json is its test
## (tests/test_canvas_rule.nim here, frameos/tools/wasm_canvas_rule.mjs
## against the exports).
##
## Plain numbers in and out. A panel's format is its `fos_pixel_format_t`
## number, the planes' `pixelFormat`; 0 is a panel nobody named.

import std/os

const canvasDir = currentSourcePath().parentDir / "canvas"
{.passC: "-I" & canvasDir.}
{.compile: "canvas/fos_canvas_rule.c".}

const
  CanvasApart* = 0 ## FOS_CANVAS_APART
  CanvasIsPicture* = 1 ## FOS_CANVAS_IS_PICTURE
  CanvasHoldsPicture* = 2 ## FOS_CANVAS_HOLDS_PICTURE

proc panelBufferBytes*(width, height, format: cint): uint32 {.
  importc: "fos_panel_buffer_bytes", header: "fos_canvas_rule.h".}
proc canvasBits*(width, height, format: cint): cint {.
  importc: "fos_canvas_bits", header: "fos_canvas_rule.h".}
proc canvasBytes*(width, height, format: cint): uint32 {.
  importc: "fos_canvas_bytes", header: "fos_canvas_rule.h".}
proc canvasShares*(format, rotate: cint, canvasBytes, bufferBytes, psramBytes: uint32): cint {.
  importc: "fos_canvas_shares", header: "fos_canvas_rule.h".}
proc renderPsramSum*(canvasBytes, bufferBytes, frameBuffers: uint32): uint32 {.
  importc: "fos_render_psram_sum", header: "fos_canvas_rule.h".}
proc boardSharesPanel*(width, height: cint, psramBytes: uint32, format, rotate: cint): cint {.
  importc: "fos_board_shares_panel", header: "fos_canvas_rule.h".}
proc boardRenderPsramBytes*(width, height, format: cint): uint32 {.
  importc: "fos_board_render_psram_bytes", header: "fos_canvas_rule.h".}
proc canvasRotation*(format, rotate, year, month, patch: cint): cint {.
  importc: "fos_canvas_rotation", header: "fos_canvas_rule.h".}
proc boardHeapBytes*(width, height: cint, psramBytes: uint32, format, rotate: cint): uint32 {.
  importc: "fos_board_heap_bytes", header: "fos_canvas_rule.h".}
proc boardOverheadBytes*(width, height, format: cint): uint32 {.
  importc: "fos_board_overhead_bytes", header: "fos_canvas_rule.h".}
