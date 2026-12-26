## The palette dither, a row at a time: the one loop every color e-paper's
## picture goes through, whoever packs it. `packPalette` (palette_pack.nim) has
## both cores of an ESP32 take the rows; `forEachPaletteDithered` (dither.nim)
## walks them for a caller that wants the index of every pixel.
##
## The arithmetic is Floyd-Steinberg in integers: the error split with
## `div 16`, given to the right, down-left, down and down-right, clipped into
## the neighbour at every step, the first ink at the least Manhattan distance,
## and a small jitter on the pick alone. Two looks have it
## (docs/asset-color-profiles.md "The two dithers"), each a kind of row:
##
## * FrameOS Neutral, and every palette that is no body in RGB: the canvas's
##   sRGB numbers, a byte each;
## * FrameOS Warm: light, two bytes each, held to what the inks can mix
##   (ink_light.nim).

import pixie
import ink_light

when defined(frameosEmbedded):
  # The ESP32's internal SRAM, for the few KB of working rows the dither
  # touches four times per pixel: from the patched allocator they would land in
  # PSRAM, behind the same cache the canvas and the packed buffer are streaming
  # through. nil when internal RAM has no room: PSRAM then, never a failure.
  proc fosNimInternalAlloc(size: csize_t): pointer {.importc: "fos_nim_internal_alloc", cdecl.}
  proc fosNimInternalFree(p: pointer) {.importc: "fos_nim_internal_free", cdecl.}
  # The firmware is built for size; these loops run over every pixel of a frame
  # and are compiled at -O2 there.
  from ../hot_loop import hotLoopDecl
  {.pragma: hotLoop, codegenDecl: hotLoopDecl.}
else:
  {.pragma: hotLoop.}

# The rows' slots are read and written with GCC's atomic builtins, not
# std/atomics: Nim follows every call to a proc of its own with a check of its
# error flag, and in the pixel loop below those checks cost the reTerminal
# E1002's pack 44 ms, 481 -> 525 ms (the flag a word since #1397: its address
# loaded again at every check). A call to an imported C function gets none,
# and the row job raises nothing.
proc slotLoad(slot: ptr int; order: cint): int {.importc: "__atomic_load_n", nodecl.}
proc slotStore(slot: ptr int; value: int; order: cint) {.importc: "__atomic_store_n", nodecl.}
const
  slotRelaxed = 0.cint ## __ATOMIC_RELAXED
  slotAcquire = 2.cint ## __ATOMIC_ACQUIRE
  slotRelease = 3.cint ## __ATOMIC_RELEASE

template ditherJitterFor*(index, amp: int): int =
  ## Deterministic per-pixel offset in [-amp, amp], hashed from the flat
  ## pixel index (a pattern keyed on x alone would repeat row over row).
  ((((index.uint32 * 0x9E3779B1'u32) shr 24).int * (2 * amp + 1)) shr 8) - amp

# A palette of color inks dithers in light (ink_light.nim) and needs more than
# the hash: a cheek lying between two mixes settled into one uniform patch of
# red and green dots (seen on a 13.3" Spectra 6). Five times the amplitude in
# interleaved gradient noise (Jimenez) breaks it, where a hash that strong is
# grain: neighbours there differ about evenly, so the noise is all fine.
const InkJitterTimes* = 5

template inkJitterRow*(y: int): uint32 = y.uint32 * 25070368'u32 ## 0.00583715 of 2^32
template inkJitterFor*(row: uint32, x, amp: int): int =
  ## In [-amp, amp]: frac(52.9829 * frac(0.0671106 x + 0.0058372 y)).
  (((((row + x.uint32 * 288237660'u32) shr 8) * 13564'u32) shr 24).int * (2 * amp + 1) shr 8) - amp

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

# ------------------------------------------------------------- on both cores
#
# A scan-order pack (palette_pack.nim) is a job of rows both cores take (pixie's `rowsRunner`,
# fos_rows.c on an ESP32), one row at a time, handed out in order. On the
# reTerminal E1004 (1200x1600, Spectra 6) the pack was 4.1 s of every render
# on one core (the hardware bench, 2026-11-21).
#
# Floyd-Steinberg carries error down a row and into the next, so rows cannot
# simply be split. Pixel x of row y may run once the row above has finished
# pixel x + 2: by then every push into row y at x and x + 1 has landed (from
# pixels x - 1 .. x + 2 above), so each pixel's three neighbours below and
# the one to its right get their error in the order the one-core loop gives
# them. Each push clips, so the order is the arithmetic, and the bytes are
# the one-core loop's, bit for bit (test_palette_pack.nim runs both on two
# threads and compares).
#
# The adjusted rows are a ring of four (two where one core walks them,
# `ditherRows`). Rows are handed out in order and a
# worker holds one at a time, so when a worker takes row y, every row up to
# y - 2 is finished: the buffer row y + 1 goes into last held row y - 3. Row
# y loads row y + 1 before its first pixel, and row y + 1's first pixel waits
# for row y's third, so a row is never read before it is loaded.
#
# How far a row has got is `slots[y and mask]`: y * width + pixels done. It only
# grows in a slot (row y + 4 starts past where row y ended) because the store
# that says row y is done is the last thing row y stores there. Once the
# other worker sees it, that worker may take every next row by itself, around
# the ring and into row y + 4, before this one runs again. It was not always
# the last: with a width that is a multiple of 8, the loop's progress store at
# the last pixel already said "done", and the store after the loop said it
# again. A worker preempted between the two came back and wrote row y's end
# over row y + 4's progress, and the next row to wait on that slot waited for
# good: test_palette_pack.nim's timeouts on CI under load (2026-11-24). On an
# ESP32 it would leave the render task spinning until the watchdog reset the
# frame. So the loop stops a store short, and a row's end is stored once, last.

const
  paletteRing* = 4 ## rows kept where two cores take them
  palettePublishEvery = 8 ## pixels between two progress stores

when not defined(frameosEmbedded) and not defined(emscripten):
  # The wait for the row above spins. On an ESP32 the two workers are tasks
  # pinned to the two cores (fos_rows.c), so the row it waits for is always
  # running and the spin is a few cycles: that path stays a bare spin, and the
  # wasm runtime has one worker. On a host (only test_palette_pack.nim runs
  # two there) the two are threads the scheduler may put on one busy core: CI
  # runs sixteen tests at once on sixteen cores. A bare spin, or a
  # sched_yield, keeps the waiter runnable, and the row it waits for then
  # gets the core only after every busy neighbour's slice: the test hung for
  # minutes. After a short spin the waiter sleeps a moment instead, so it is
  # not runnable and the row it waits for runs next.
  import std/posix

  const paletteSpinsBeforeSleep = 256

  template paletteWaitedOnce(spins: var int) =
    inc spins
    if spins >= paletteSpinsBeforeSleep:
      spins = 0
      var nap = Timespec(tv_sec: posix.Time(0), tv_nsec: 1000)
      var left: Timespec
      discard nanosleep(nap, left)

type PaletteRows* = object
  width, height: int
  mask: int ## the ring's rows less one
  format: PixelFormat
  rgbx: ptr UncheckedArray[ColorRGBX]
  data16: ptr UncheckedArray[uint16]
  data8: ptr UncheckedArray[uint8]
  base, step: int ## dataIndex(0, y) = base + step * y
  paletteLen: int
  pal: ptr UncheckedArray[int] ## the inks' numbers: every red, every green, every blue
  inks: ptr UncheckedArray[int] ## what a picked ink is on the rows: `pal`, or its light
  light: ptr InkLight ## Warm's tables, read by both cores; nil for the numbers
  jitterAmp: int
  rows: pointer ## the ring's adjusted rows, 3 values a pixel
  buf: ptr UncheckedArray[uint8]
  rowBytes, bits: int
  slots: array[paletteRing, int] ## slotLoad / slotStore alone
  memory: pointer
  inInternal: bool

template clamped(value, lo, hi: int): int =
  ## `value` held to lo .. hi, as one MIN and one MAX instruction on an ESP32.
  ## Each is a `let` of its own on purpose. Written `max(lo, min(hi, value))`,
  ## Nim's C names the inner `min` twice and gcc keeps both as branches, as it
  ## does `if v < lo: lo elif v > hi: hi else: v`; at -O2 it then threads the
  ## paths between a pixel's clamps apart, and the row in light was 866
  ## instructions for 500 (docs/esp32-image-size.md, "A clamp in a pixel loop").
  (let v = value; let under = min(hi, v); max(lo, under))

template clip8(value: int): uint8 =
  ## A template, not an inline proc: the loops are -O2 on the ESP32 and gcc
  ## does not inline an -Os function into them, so as a proc it was fifteen
  ## calls a pixel (the hardware bench, reTerminal E1004, 2026-11-16).
  uint8(clamped(value, 0, 255))

proc loadPaletteRow[T](job: ptr PaletteRows, row: ptr UncheckedArray[T], ry: int) {.hotLoop.} =
  ## The canvas row as 8-bit RGB. Rows are contiguous within themselves for
  ## owners and views alike, so a plain walk from one base index is what
  ## `unsafe[rx, ry]` would address; 565 is `rgb565ToRgbx` written out.
  let
    rowStart = job.base + job.step * ry
    width = job.width
  case job.format
  of pfRgb565:
    let src = job.data16
    for rx in 0 ..< width:
      let
        p = src[rowStart + rx].uint32
        r5 = (p shr 11) and 31
        g6 = (p shr 5) and 63
        b5 = p and 31
      row[rx * 3 + 0] = ((r5 shl 3) or (r5 shr 2)).T
      row[rx * 3 + 1] = ((g6 shl 2) or (g6 shr 4)).T
      row[rx * 3 + 2] = ((b5 shl 3) or (b5 shr 2)).T
  of pfGray8:
    let src = job.data8
    for rx in 0 ..< width:
      let luma = src[rowStart + rx].T
      row[rx * 3 + 0] = luma
      row[rx * 3 + 1] = luma
      row[rx * 3 + 2] = luma
  of pfGray4:
    let src = job.data8
    for rx in 0 ..< width:
      let luma = T(gray4Level(src, rowStart + rx) * 17)
      row[rx * 3 + 0] = luma
      row[rx * 3 + 1] = luma
      row[rx * 3 + 2] = luma
  of pfRgbx:
    let src = job.rgbx
    for rx in 0 ..< width:
      let p = src[rowStart + rx]
      row[rx * 3 + 0] = p.r.T
      row[rx * 3 + 1] = p.g.T
      row[rx * 3 + 2] = p.b.T
  when T is int16:
    job.light.rowIntoLight(row, width)

proc ditherRowOf[T](job: ptr PaletteRows, y: int) {.hotLoop.} =
  ## One row, pixel by pixel behind the row above (see above).
  let
    width = job.width
    stride = width * 3
    rows = cast[ptr UncheckedArray[T]](job.rows)
    cur = cast[ptr UncheckedArray[T]](rows[(y and job.mask) * stride].addr)
    next = cast[ptr UncheckedArray[T]](rows[((y + 1) and job.mask) * stride].addr)
    hasNext = y + 1 < job.height
    rowIndex = y * width
    mine = job.slots[y and job.mask].addr
    above = job.slots[(y - 1) and job.mask].addr
    aboveBase = (y - 1) * width
    paletteLen = job.paletteLen
    palR = job.pal
    palG = cast[ptr UncheckedArray[int]](palR[paletteLen].addr)
    palB = cast[ptr UncheckedArray[int]](palG[paletteLen].addr)
    amp = job.jitterAmp
    buf = job.buf
    bits = job.bits
    pixelsPerByte = 8 div bits
    outRow = y * job.rowBytes
  when T is int16:
    let
      numbers = job.light.numbersOf
      inkR = job.inks
      inkG = cast[ptr UncheckedArray[int]](inkR[paletteLen].addr)
      inkB = cast[ptr UncheckedArray[int]](inkG[paletteLen].addr)
      inkRow = inkJitterRow(y)
  if y == 0:
    loadPaletteRow[T](job, cur, 0)
  if hasNext:
    loadPaletteRow[T](job, next, y + 1)
  # Pixels of the row above known done (0 for the first row: none needed).
  var ready = if y == 0: width else: 0
  when not defined(frameosEmbedded) and not defined(emscripten):
    var spins = 0
  template push(row: ptr UncheckedArray[T], rx: int, er, eg, eb: int, weight: int) =
    when T is int16:
      let first = row[rx * 3 + 0].int
      if first < SolidInk: # a solid ink takes no error
        row[rx * 3 + 0] = int16(clamped(first + (er * weight div 16), LightLow, LightHigh))
        row[rx * 3 + 1] = int16(clamped(row[rx * 3 + 1].int + (eg * weight div 16), LightLow, LightHigh))
        row[rx * 3 + 2] = int16(clamped(row[rx * 3 + 2].int + (eb * weight div 16), LightLow, LightHigh))
    else:
      row[rx * 3 + 0] = clip8(row[rx * 3 + 0].int + (er * weight div 16))
      row[rx * 3 + 1] = clip8(row[rx * 3 + 1].int + (eg * weight div 16))
      row[rx * 3 + 2] = clip8(row[rx * 3 + 2].int + (eb * weight div 16))
  for xx in 0 ..< width:
    let need = min(xx + 3, width)
    while ready < need:
      ready = slotLoad(above, slotAcquire) - aboveBase
      when not defined(frameosEmbedded) and not defined(emscripten):
        if ready < need:
          paletteWaitedOnce(spins)
    let
      imageR = cur[xx * 3 + 0].int
      imageG = cur[xx * 3 + 1].int
      imageB = cur[xx * 3 + 2].int
    # The jitter moves only which palette color is picked; the error the
    # neighbours inherit is measured against the true value, so the mean stays
    # exact (threshold modulation).
    when T is int16:
      template number(value: int): int = numbers[clamped(value, 0, LightTop)].int
      let
        solid = imageR >= SolidInk
        jitter = if amp > 0: inkJitterFor(inkRow, xx, amp) else: 0
    else:
      template number(value: int): int = value
      const solid = false
      let jitter = if amp > 0: ditherJitterFor(rowIndex + xx, amp) else: 0
    let
      pickR = clip8(number(imageR) + jitter).int
      pickG = clip8(number(imageG) + jitter).int
      pickB = clip8(number(imageB) + jitter).int
    var
      palIndex = 0
      bestDistance = high(int)
    if solid:
      palIndex = imageR - SolidInk
    else:
      for i in 0 ..< paletteLen:
        let distance = abs(pickR - palR[i]) + abs(pickG - palG[i]) + abs(pickB - palB[i])
        if distance < bestDistance:
          bestDistance = distance
          palIndex = i
    let
      outputIndex = outRow + xx div pixelsPerByte
      value =
        case bits
        of 8: palIndex.uint8
        of 4: (palIndex shl ((1 - (xx mod 2)) * 4)).uint8
        of 2: (palIndex shl ((3 - (xx mod 4)) * 2)).uint8
        else: (palIndex shl (7 - (xx mod 8))).uint8
    if xx mod pixelsPerByte == 0:
      buf[outputIndex] = value
    else:
      buf[outputIndex] = buf[outputIndex] or value
    if not solid:
      when T is int16:
        let
          errorR = imageR - inkR[palIndex]
          errorG = imageG - inkG[palIndex]
          errorB = imageB - inkB[palIndex]
      else:
        let
          errorR = imageR - palR[palIndex]
          errorG = imageG - palG[palIndex]
          errorB = imageB - palB[palIndex]
      if xx + 1 < width:
        push(cur, xx + 1, errorR, errorG, errorB, 7)
      if hasNext:
        if xx - 1 >= 0:
          push(next, xx - 1, errorR, errorG, errorB, 3)
        push(next, xx, errorR, errorG, errorB, 5)
        if xx + 1 < width:
          push(next, xx + 1, errorR, errorG, errorB, 1)
    if (xx + 1) mod palettePublishEvery == 0 and xx + 1 < width:
      slotStore(mine, rowIndex + xx + 1, slotRelease)
  # The row's end, and its last store into the slot (see above).
  slotStore(mine, rowIndex + width, slotRelease)

proc ditherRow*(job: ptr PaletteRows, y: int) {.gcsafe, raises: [].} =
  ## Row `y`, once every row above it has been handed out.
  if job.light.isNil: ditherRowOf[uint8](job, y)
  else: ditherRowOf[int16](job, y)

proc start*(job: var PaletteRows, image: Image, palette: seq[(int, int, int)], jitterAmp, ring: int,
    buf: ptr UncheckedArray[uint8] = nil, rowBytes = 0, bits = 8) =
  ## `image` ready to be walked in `ring` rows (a power of two): packed into
  ## `buf`, or without one the indices of the row walked last, `job.indexAt`.
  ## `finish` gives the rows' memory back.
  let
    width = image.width
    count = palette.len
    light = inkLightFor(palette)
    ringBytes = ring * width * 3 * (if light.isNil: 1 else: 2)
    bytes = count * 6 * sizeof(int) + ringBytes + (if buf.isNil: width else: 0)
  var memory: pointer
  when defined(frameosEmbedded):
    memory = fosNimInternalAlloc(csize_t(bytes))
  job.inInternal = not memory.isNil
  if memory.isNil: memory = alloc(bytes)
  job.memory = memory
  job.pal = cast[ptr UncheckedArray[int]](memory)
  job.inks = cast[ptr UncheckedArray[int]](job.pal[count * 3].addr)
  job.rows = job.pal[count * 6].addr
  for i in 0 ..< count:
    let color = [palette[i][0], palette[i][1], palette[i][2]]
    for c in 0 .. 2:
      job.pal[c * count + i] = color[c]
      if not light.isNil: job.inks[c * count + i] = light.levelOf(color[c])
  job.width = width
  job.height = image.height
  job.mask = ring - 1
  job.format = image.format
  let pixels = image.bufferPointer # once: it is a `case` of the format each time it is written
  job.rgbx = cast[ptr UncheckedArray[ColorRGBX]](pixels)
  job.data16 = cast[ptr UncheckedArray[uint16]](pixels)
  job.data8 = cast[ptr UncheckedArray[uint8]](pixels)
  job.base = image.dataIndex(0, 0)
  job.step = image.dataIndex(0, 1) - job.base
  job.paletteLen = count
  job.light = light
  job.jitterAmp = if light.isNil: jitterAmp else: jitterAmp * InkJitterTimes
  job.buf = if buf.isNil: cast[ptr UncheckedArray[uint8]](cast[int](job.rows) + ringBytes) else: buf
  job.rowBytes = rowBytes
  job.bits = bits
  for i in 0 ..< paletteRing:
    slotStore(job.slots[i].addr, low(int) div 2, slotRelaxed)

template indexAt*(job: PaletteRows, x: int): int = job.buf[x].int

proc finish*(job: var PaletteRows) =
  when defined(frameosEmbedded):
    if job.inInternal:
      fosNimInternalFree(job.memory)
      return
  dealloc(job.memory)

{.pop.}
