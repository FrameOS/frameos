## Runtime memory awareness for the render pipeline.
##
## `availableRenderBytes` estimates how much memory a render-path allocation
## can still take (live PSRAM headroom on embedded, MemAvailable on Linux),
## and `refreshDecodeBudget` feeds a share of that into pixie's per-decode
## budget so oversized decodes fail with catchable errors instead of
## exhausting the device.

import pixie/decodebudget
from pixie/common import PixelFormat
from pixie/paths import clearCoverageCache, clearGlyphCache
from pixie/fontformats/filefont import clearFontPages
from pixie/fonts import clearColorGlyphCache

var waitingTextDrops* {.threadvar.}: int
  ## Counted up wherever pixie's kept masks and glyphs are let go (memory is
  ## short, a scene went): every UI's waiting texts (ui/layout.nim's
  ## UiMemo.older) go too, at its next layout.

export decodebudget

when defined(frameosEmbedded):
  proc fos_psram_free_bytes(): csize_t {.importc, cdecl.}
  proc fos_psram_largest_free_block(): csize_t {.importc, cdecl.}
  proc fos_psram_total_bytes(): csize_t {.importc, cdecl.}

  const
    # Keep headroom for the packed framebuffer, preview snapshot and the
    # C-side HTTP/TLS buffers that also live in PSRAM. The same 1.5 MiB as
    # FOS_RENDER_PSRAM_RESERVE (canvas/fos_canvas_rule.h): it was 1_536_000
    # here, a decimal-MB slip 36 KB short of that one and of the copy the
    # backend had.
    EmbeddedReserveBytes = 1536 * 1024
elif defined(frameosWasm):
  # The preview's simulated device ceiling (tools/wasm/fos_wasm_mem.c). With
  # no limit set these report 0 and the host defaults below apply, so an
  # ordinary browser preview behaves exactly as it always did.
  proc fosWasmMemoryLimit(): cuint {.
    importc: "frameos_wasm_memory_limit", header: "<fos_wasm_mem.h>", cdecl.}
  proc fosWasmMemoryUsed(): cuint {.
    importc: "frameos_wasm_memory_used", header: "<fos_wasm_mem.h>", cdecl.}
  proc fosWasmRenderHeadroom(): cuint {.
    importc: "frameos_wasm_memory_render_headroom", header: "<fos_wasm_mem.h>",
    cdecl.}

  proc simulatedRenderBytes(): int =
    ## Bytes the render pipeline may still plan for; 0 = no ceiling set.
    if fosWasmMemoryLimit().int <= 0:
      return 0
    max(0, fosWasmRenderHeadroom().int)

elif defined(linux) and not defined(frameosWasm):
  import std/[strutils, os]

  const
    # Leave room for the OS page cache and the non-render parts of frameos.
    LinuxReserveBytes = 48 * 1024 * 1024

  proc memAvailableBytes(): int =
    try:
      for line in lines("/proc/meminfo"):
        if line.startsWith("MemAvailable:"):
          let parts = line.splitWhitespace()
          if parts.len >= 2:
            return parseInt(parts[1]) * 1024
    except CatchableError:
      discard
    0

when defined(testing):
  # Lets tests simulate a memory-constrained device (e.g. ESP32 PSRAM
  # headroom) on a development host. 0 disables the override; negative is a
  # device with nothing left under its reserve.
  var availableRenderBytesOverride* = 0
  var contiguousBudgetOverride* = 0
    ## The largest free block a test's device has: what an ESP32's budget
    ## measures. 0 is a host's, unlimited.

when defined(frameosWasm) or defined(testing):
  var simulatingEmbedded = false

  proc setSimulatedEmbedded*(enabled: bool) =
    ## The preview runs as an ESP32 (frameos_wasm_set_embedded: the device
    ## picker's ESP32 presets, or a preview of an ESP32 frame); tests use it
    ## to check both behaviours on one host.
    simulatingEmbedded = enabled

proc runsAsEmbedded*(): bool {.inline.} =
  ## An ESP32-class runtime: the firmware always, the editor's preview while
  ## it simulates one. What changes with it: a JS app's interpreter lasts one
  ## render (single_scene_host.renderScene), `app.frame.embedded` is true,
  ## and a download decodes into the canvas the way the device's does
  ## (utils/image.nim). Everything else keeps an interpreter for the
  ## scene's life, as a Pi does.
  when defined(frameosEmbedded):
    true
  elif defined(frameosWasm) or defined(testing):
    simulatingEmbedded
  else:
    false

when defined(testing):
  var deviceMemoryBytesOverride* = 0
    ## A test's device: its PSRAM, as `deviceMemoryBytes` reports it.

proc deviceMemoryBytes*(): int =
  ## The memory an ESP32-class device has in all (its PSRAM heap), or 0 for
  ## a host that has plenty: a Pi, an ordinary browser preview. The preview
  ## simulating a device answers with its simulated ceiling.
  when defined(testing):
    if deviceMemoryBytesOverride != 0:
      return deviceMemoryBytesOverride
  when defined(frameosEmbedded):
    fos_psram_total_bytes().int
  elif defined(frameosWasm):
    if runsAsEmbedded(): fosWasmMemoryLimit().int else: 0
  else:
    0

var panelMemoryBytes*: proc(): int {.nimcall, gcsafe, raises: [].}
  ## Set by a host whose memory is a device's: what the panel takes of
  ## `deviceMemoryBytes` before any scene runs. On an ESP32 the scene canvas,
  ## the packed panel buffer, an RGB LCD's frame buffers and the emergency
  ## reserve (embedded_runtime.nim, from fos_display_render_psram_bytes); in
  ## the preview running as one, its RGBX canvas (wasm_main.nim): the
  ## simulated ceiling is the device's heap plus what the canvas costs extra
  ## there (the canvas rule's fos_board_heap_bytes and
  ## fos_board_overhead_bytes), so both leave about the same.

proc sceneMemoryBytes*(): int =
  ## What a device leaves its scenes once the panel has what it needs
  ## (`panelMemoryBytes`), or 0 for a host that has plenty. A 13.3" colour
  ## e-paper on 8 MB of PSRAM has 8 MB in all and about 2.5 MB of it for
  ## scenes, beside a 3.84 MB canvas.
  let memory = deviceMemoryBytes()
  if memory <= 0 or panelMemoryBytes.isNil:
    return memory
  max(1, memory - panelMemoryBytes())

const
  LargeDeviceBytes = 12 * 1024 * 1024
    ## A device with more PSRAM than this is a 16 MB board (the heap reports
    ## a little under 16 MiB: what the firmware placed there is not in it).
  HugeDeviceBytes = 24 * 1024 * 1024 ## and past this, a 32 MB one

proc glyphCacheBudgetBytes*(): int =
  ## The ESP32's glyph cache budget (pixie's `glyphCacheBudget`, docs/jsx-ui.md
  ## "The glyph cache"): a 32nd of what the panel leaves the scenes
  ## (`sceneMemoryBytes`), at least 64 KB, and at most 128 KB on an 8 MB
  ## board, 512 KB on a 16 MB one and 1 MB on 32 MB, where many faces from
  ## the SD card are what fills it (docs/esp32-fonts.md). The budget is a
  ## ceiling the cache fills and keeps, so it is what a board can spare.
  ## 0 for a host with plenty, which sets its own.
  let scene = sceneMemoryBytes()
  if scene <= 0:
    return 0
  let device = deviceMemoryBytes()
  let ceiling =
    if device > HugeDeviceBytes: 1024 * 1024
    elif device > LargeDeviceBytes: 512 * 1024
    else: 128 * 1024
  clamp(scene div 32, 64 * 1024, ceiling)

proc fontPageSlots*(): int =
  ## Page slots of the render thread's cache for fonts read where they lie
  ## (pixie/fontformats/filefont.nim, 1 KB each: on an SD card a read costs
  ## its latency, about 12 ms on SPI, whatever its size): 16 (16 KB) on an
  ## 8 MB board, 64 (64 KB) from 16 MB, where the bigger glyph cache invites
  ## more faces at once. Made when a font from the card first draws.
  if deviceMemoryBytes() > LargeDeviceBytes: 64 else: 16

proc fontMemoEntries*(): int =
  ## Entries of each of the tables beside those pages that remember a rune's
  ## glyph, a glyph's advance and box (and twice that, a pair's kerning), two
  ## ways each: 256 (14 KB) on an 8 MB board, 1024 (56 KB) from 16 MB.
  if deviceMemoryBytes() > LargeDeviceBytes: 1024 else: 256

when defined(memProbe):
  proc c_printf(fmt: cstring) {.importc: "printf", varargs, cdecl.}
  when defined(frameosEmbedded):
    proc esp_timer_get_time(): int64 {.importc, cdecl.}
  proc memProbe*(where: string) =
    when defined(frameosEmbedded):
      let free = fos_psram_free_bytes().int
      let largest = fos_psram_largest_free_block().int
      # Timestamped: the same trace then answers "where did the memory go" and
      # "where did the seconds go", which are usually the same question.
      c_printf("MEMPROBE %8dms %s psramFree=%d largest=%d\n",
        (esp_timer_get_time() div 1000).cint, where.cstring, free.cint, largest.cint)

proc renderMemoryInUse*(): tuple[known: bool, bytes: int] =
  ## A number that goes UP as memory is consumed, for the per-node memory
  ## profile the interpreter logs in debug mode. **Only differences between two
  ## samples are meaningful**: on embedded there is no total-PSRAM figure to
  ## subtract from, so this is free space negated; on Linux it is the process
  ## RSS. Hosts without a cheap probe report `known = false`.
  when defined(frameosEmbedded):
    (true, -fos_psram_free_bytes().int)
  elif defined(frameosWasm):
    (fosWasmMemoryLimit().int > 0, fosWasmMemoryUsed().int)
  elif defined(linux) and not defined(frameosWasm):
    try:
      # /proc/self/statm: "size resident shared ..." in pages.
      let fields = readFile("/proc/self/statm").splitWhitespace()
      if fields.len >= 2:
        # 4K pages on every Linux frame target we ship (armv6/armhf/arm64/amd64).
        return (true, parseInt(fields[1]) * 4096)
    except CatchableError:
      discard
    (false, 0)
  else:
    (false, 0)

proc availableRenderBytes*(): int =
  ## Best-effort estimate of memory currently available for image-sized
  ## render allocations. 0 means "unknown"; callers treat that as unlimited.
  when defined(testing):
    if availableRenderBytesOverride != 0:
      return max(0, availableRenderBytesOverride)
  when defined(frameosEmbedded):
    let largest = fos_psram_largest_free_block().int
    let free = fos_psram_free_bytes().int
    # Image buffers need one contiguous block; fragmented PSRAM can have
    # plenty free but no block large enough.
    max(0, min(largest, free - EmbeddedReserveBytes))
  elif defined(frameosWasm):
    let simulated = simulatedRenderBytes()
    if simulated > 0: simulated else: 1024 * 1024 * 1024
  elif defined(linux) and not defined(frameosWasm):
    let available = memAvailableBytes()
    if available <= 0:
      0
    else:
      max(0, available - LinuxReserveBytes)
  else:
    # Development hosts: plenty of memory, keep decodes bounded anyway.
    1024 * 1024 * 1024

when defined(frameosEmbedded):
  proc fos_nim_emergency_reserve_bytes(): csize_t {.importc, cdecl.}

const BlockSlackBytes = 4096
  ## What a block of a download's size is asked to leave: the heap's own
  ## bookkeeping, and the small allocations made beside it.

proc blockFits*(bytes, largestBlock, reserveBytes: int): bool =
  ## `roomForBlock`'s rule: the largest free block holds it, or the reserve a
  ## failed allocation is handed (frameos_nim_glue.c, one megabyte in one
  ## block) would.
  let need = bytes + BlockSlackBytes
  need <= reserveBytes or need <= largestBlock

proc roomForBlock*(bytes: int): bool =
  ## Whether one block of `bytes` can be had now. Asked before an allocation
  ## the size of a download, which Nim's allocator cannot refuse: on an ESP32
  ## a failed one ends the whole render (embedded/patched_malloc.nim: a
  ## longjmp, and what the render held is leaked, a scene's JS interpreters
  ## included). A 341 KB map that came into a heap with 1.7 MB free in blocks
  ## of 278 KB aborted three renders of a reTerminal E1004 that way, about
  ## 300 KB lost at each, and the frame restarted (the hardware bench,
  ## 2026-11-18). The caller raises an error its node can show instead.
  when defined(testing):
    if contiguousBudgetOverride != 0:
      return blockFits(bytes, contiguousBudgetOverride, 0)
  when defined(frameosEmbedded):
    if fos_psram_total_bytes() == 0:
      return true # no PSRAM: the internal heap's call, as it always was
    let reserve = fos_nim_emergency_reserve_bytes().int
    # The reserve first: it answers without walking the heap for its largest
    # block (half a millisecond and more on a fragmented one).
    blockFits(bytes, 0, reserve) or blockFits(bytes, fos_psram_largest_free_block().int, reserve)
  else:
    true

proc availableRenderHeadroomBytes*(): int =
  ## Total free render memory minus the reserve, ignoring fragmentation —
  ## the answer to "can these allocations coexist", where the pieces need
  ## not be contiguous. `availableRenderBytes` stays the answer for a single
  ## image-sized allocation; measured on the 7.3" bench frame, the largest
  ## contiguous block sits near 1.7MB while over 5MB is free, and a headroom
  ## question asked against the block answer refuses everything.
  when defined(testing):
    if availableRenderBytesOverride != 0:
      return max(0, availableRenderBytesOverride)
  when defined(frameosEmbedded):
    max(0, fos_psram_free_bytes().int - EmbeddedReserveBytes)
  elif defined(frameosWasm):
    let simulated = simulatedRenderBytes()
    if simulated > 0: simulated else: 1024 * 1024 * 1024
  elif defined(linux) and not defined(frameosWasm):
    let available = memAvailableBytes()
    if available <= 0:
      0
    else:
      max(0, available - LinuxReserveBytes)
  else:
    # Development hosts: plenty of memory, keep decodes bounded anyway.
    1024 * 1024 * 1024

proc decodeHeadroomBytes*(): int =
  ## The headroom a decoder may plan for. On the device that is free PSRAM
  ## less EmbeddedReserveBytes, which also covers what a decode allocates
  ## outside its plan. The preview's ESP32 presets leave that reserve out of
  ## the ceiling, because a decode then declined a panel the
  ## device fuses (frameos/wasm/src/devices.ts), so it is kept here, for the
  ## decoders alone. Without it a 1920 px photo on a 13.3" panel planned
  ## right up to the ceiling and the next allocation was refused, where the
  ## device plans 1.5 MB smaller and renders it.
  result = availableRenderHeadroomBytes()
  when defined(frameosWasm):
    const SimulatedDecodeReserveBytes = 1536 * 1024
    if runsAsEmbedded() and simulatedRenderBytes() > 0:
      result = max(0, result - SimulatedDecodeReserveBytes)

const
  RenderMemoryShortBytes* = 2 * 1024 * 1024
    ## Render memory under which a decode lets go of what a render can
    ## rebuild (renderMemoryReleaseHook), and under which another JS node
    ## about to be built evicts the idle ones (js_runtime/app_runtime.nim).
  KeepInterpretersBytes* = 1024 * 1024
    ## The headroom a frame keeps its idle JS interpreters down to between
    ## renders that decode nothing (keepIdleInterpreters). Such a render
    ## allocates a few hundred KB at most (a UI's layout, its parse, pixie's
    ## paint strips), on top of the reserve that headroom already leaves.

var
  renderMemoryReleaseHook*: proc(refused: bool): bool {.nimcall, raises: [].}
    ## Lets go of what a render can rebuild: the idle JS interpreters an ESP32
    ## that does not deep-sleep keeps between renders (js_runtime/app_runtime.nim).
    ## Whether anything went. Called for a decode when render memory is short,
    ## so that a kept interpreter never costs a photo its resolution: when free
    ## memory is (refreshDecodeBudget) and when the largest free block is (the
    ## first time a decode asks for it); and by a fill pixie refused
    ## (releaseRenderMemory). Not before every render: a JSX UI just over the
    ## line lost its interpreter, its memo and its laid-out tree every frame.
    ## `refused`: an allocation actually failed. Only then may an interpreter
    ## holding a UI's handlers go (keepIdleInterpreters).
  decodedSinceSettle: bool
    ## A decode ran since the interpreters were last settled.

proc releaseRenderMemoryIfShort() =
  if not renderMemoryReleaseHook.isNil:
    let headroom = availableRenderHeadroomBytes()
    # 0 on an ESP32 is under the reserve: as short as it gets.
    if (headroom > 0 or runsAsEmbedded()) and headroom < RenderMemoryShortBytes:
      clearCoverageCache() # pixie's kept masks: rebuilt by the fills that need them
      clearGlyphCache()
      clearFontPages() # fonts read in place: their pages and tables
      clearColorGlyphCache() # and their emoji, kept at the size drawn
      inc waitingTextDrops
      discard renderMemoryReleaseHook(false)

proc releaseRenderMemory*(): bool =
  ## Lets go of what a render can rebuild, whatever the headroom: a fill or a
  ## decode was just refused. Whether anything went (then try it again).
  clearCoverageCache()
  clearGlyphCache()
  clearFontPages() # fonts read in place: their pages and tables
  clearColorGlyphCache() # and their emoji, kept at the size drawn
  inc waitingTextDrops
  not renderMemoryReleaseHook.isNil and renderMemoryReleaseHook(true)

proc makeRoomForBlock*(bytes: int): bool =
  ## `roomForBlock`, after letting go of what a render can rebuild when there
  ## is none: a download is not refused for an idle interpreter's sake.
  roomForBlock(bytes) or (releaseRenderMemory() and roomForBlock(bytes))

var givingWayBytesHook*: proc(): int {.nimcall, raises: [].}
  ## What caches that give way first hold (utils/svg_frames.nim's scroll
  ## layers: the release hook takes them before anything else).

proc headroomBesideCaches*(): int =
  ## The headroom, counting as free what the caches that give way first hold:
  ## for a decision to keep what costs more to make again (an interpreter, a
  ## covered scene), which a ring made under a finger must not push out (a
  ## SenseCAP Indicator's scene list gave up the scene under it and ran a 58
  ## ms collection in the first frame of a drag).
  result = availableRenderHeadroomBytes()
  if result > 0 and not givingWayBytesHook.isNil:
    result += givingWayBytesHook()

proc keepIdleInterpreters*(holdingPictures = false, answeringPointer = false): bool =
  ## Whether the idle JS interpreters may stay for the next render: while the
  ## headroom holds RenderMemoryShortBytes after a render that decoded
  ## something (the next may decode again, at full resolution), and
  ## KeepInterpretersBytes after one that decoded nothing. A decode releases
  ## them first when it is short either way. Settles the decode flag.
  ##
  ## `holdingPictures`: one of them keeps pictures (fetchImage's `keep`, a
  ## JSX gallery's photo), which go with it. Letting it go would not spare
  ## the next decode, it would cause one, so it stays down to
  ## KeepInterpretersBytes after a decode too.
  ##
  ## `answeringPointer`: one of them holds a UI's handlers. Those live nowhere
  ## else, so letting it go here leaves a picture nobody can press, and the
  ## next render builds it again only to lose it again (the SenseCAP Indicator's
  ## Kitchen sink at 1.0 MB of headroom, 2026-11-08). It stays whatever the
  ## headroom, until an allocation that did not fit asks for the room
  ## (releaseRenderMemory).
  let headroom = headroomBesideCaches()
  let floor = if decodedSinceSettle and not holdingPictures: RenderMemoryShortBytes
              else: KeepInterpretersBytes
  decodedSinceSettle = false
  answeringPointer or headroom <= 0 or headroom >= floor

proc decodeWantsRoom*(largestBlock: int): bool =
  ## Whether a kept interpreter should go for this largest free block: a
  ## decode ran or is about to, and the block is short. The same question is
  ## asked by every paint-server fill sizing its strips (pixie's
  ## paintStripRows), and a fill decodes nothing: a gradient title bar cost a
  ## 10.3" panel an interpreter every other render, 1.4 s to build again.
  decodedSinceSettle and largestBlock < RenderMemoryShortBytes

when defined(frameosEmbedded):
  proc largestDecodeBlock(): int {.nimcall, raises: [].} =
    ## The contiguous decode budget, measured when something first asks for it.
    result = fos_psram_largest_free_block().int
    if decodeWantsRoom(result) and not renderMemoryReleaseHook.isNil and
        renderMemoryReleaseHook(false):
      result = fos_psram_largest_free_block().int

proc refreshDecodeContiguousBudget() =
  ## The headroom budget answers whether a decode's buffers can coexist;
  ## this one bounds the largest SINGLE buffer by the largest free block.
  ## Both are needed: the 13.3E6 passed a 5.8MB streamed-JPEG plan with
  ## 8.6MB free, then died allocating its 3.75MB luma channel in a heap
  ## whose largest block had fragmented below that (2026-08-23). With the
  ## limit set, pixie clamps the sampling resolution to what fits instead.
  ## On the device the block is measured when a decode first asks: finding
  ## it walks the whole PSRAM heap, half a millisecond, and an animation
  ## refreshes the budget several times a frame to decode nothing. Hosts
  ## report "plenty" and effectively leave it unlimited.
  when defined(frameosEmbedded):
    setDecodeContiguousBudgetProvider(largestDecodeBlock)
  elif defined(testing):
    setDecodeContiguousBudgetBytes(contiguousBudgetOverride)
  else:
    setDecodeContiguousBudgetBytes(0)

proc refreshDecodeBudget*(forDecode = true) =
  ## Updates pixie's per-decode budget from live memory. Decode
  ## intermediates may take roughly half of what is available, leaving the
  ## other half for the decoded output and the canvas. The intermediates are
  ## many separate buffers (channel bands, accumulator rows, block streams),
  ## so this is the headroom question — can the allocations coexist — not
  ## the contiguous-block one: with the render canvas allocated the 13.3E6
  ## sits at ~5.2MB free with a ~2.7MB largest block, and halving the block
  ## answer refused a 1.4MB streamed-JPEG working set the heap held with
  ## room to spare (spill bench, 2026-08). Single image-sized buffers keep
  ## checking availableRenderBytes at their own call sites.
  ##
  ## `forDecode`: an image is about to be decoded, so kept interpreters go
  ## first when memory is short. A render's start and an SVG frame pass
  ## false: they decode nothing of their own.
  if forDecode:
    decodedSinceSettle = true
    releaseRenderMemoryIfShort()
  let available = decodeHeadroomBytes()
  if available > 0:
    setDecodeBudgetBytes(available div 2)
  refreshDecodeContiguousBudget()

proc refreshDecodeBudgetInto*(forDecode = true) =
  ## refreshDecodeBudget for decodes that stream into an existing target
  ## (readImageIntoTarget, the spilled/chunked download paths): the decoded
  ## output already exists as the canvas, so no second half needs reserving
  ## and the whole headroom may hold the decode plan. The emergency reserve
  ## sits outside the headroom either way. On the 13.3E6 the halved budget
  ## refused a spilled 4.4MB JPEG whose ~1.8MB plan fit the heap twice over.
  if forDecode:
    decodedSinceSettle = true
    releaseRenderMemoryIfShort()
  let available = decodeHeadroomBytes()
  if available > 0:
    setDecodeBudgetBytes(available)
  refreshDecodeContiguousBudget()

proc imageBytes*(format: PixelFormat, width, height: int): int =
  ## What an image of `format` and this size holds (pixie's `byteSize`
  ## before it exists): what `roomForImage` is asked about.
  case format
  of pfRgbx: width * height * 4
  of pfRgb565: width * height * 2
  of pfGray8: width * height
  of pfGray4: ((width + 1) div 2) * height

proc roomForImageAsIs*(bytes: int): bool =
  ## `roomForImage` without letting go of anything: asked again for a picture
  ## refused before, whose refusal already let go of what a render rebuilds.
  let room = availableRenderBytes()
  (room <= 0 and not runsAsEmbedded()) or bytes <= room

proc roomForImage*(bytes: int): bool =
  ## Whether one image-sized buffer of `bytes` fits now, before it is asked
  ## for: on an ESP32 an allocation that does not fit is no exception but an
  ## out-of-memory abort, and a frame restart once the aborts add up. The
  ## answer is the largest free block under the reserve (availableRenderBytes),
  ## so this is for the one big allocation that needs it, never a per-frame
  ## question. When it does not fit, what a render can rebuild without costing
  ## a tap goes first (pixie's kept masks, the idle interpreters that hold no
  ## UI's handlers) and it is asked again. On an ESP32-class runtime 0 is no
  ## room at all; on a host it is "unknown", which fits.
  var room = availableRenderBytes()
  if room <= 0 and not runsAsEmbedded():
    return true
  if bytes <= room:
    return true
  clearCoverageCache()
  clearGlyphCache()
  clearFontPages() # fonts read in place: their pages and tables
  clearColorGlyphCache() # and their emoji, kept at the size drawn
  inc waitingTextDrops
  if not renderMemoryReleaseHook.isNil and renderMemoryReleaseHook(false):
    room = availableRenderBytes()
  bytes <= room

proc ensureRenderAllocation*(bytes: int64, what: string) =
  ## Raises a catchable error when an allocation plan clearly exceeds the
  ## memory that is still available for rendering, kept interpreters let go
  ## first (an image's allocation comes before them, as a decode's does).
  var available = availableRenderBytes()
  if available > 0 and bytes > available.int64 and releaseRenderMemory():
    available = availableRenderBytes()
  if available > 0 and bytes > available.int64:
    raise newException(CatchableError,
      what & " needs " & $(bytes div 1024) & "K but only " &
      $(available div 1024) & "K is available for rendering")

proc setupRenderMemory*() =
  ## Configure the allocator once at startup so image-sized buffers return
  ## to the OS when freed. glibc's dynamic mmap threshold grows to 32MB
  ## after the first large frees, after which multi-MB decode buffers come
  ## from the sbrk arena and stay resident forever; pinning the threshold
  ## keeps them mmap'd (munmap on free) at negligible syscall cost.
  # Android is glibc-free: bionic (API 25, jemalloc) has neither glibc's tunable
  # mallopt nor its thread arenas, so there is nothing to pin here.
  when defined(linux) and not defined(android) and not defined(frameosEmbedded) and
      not defined(frameosWasm):
    proc mallopt(param: cint, value: cint): cint {.importc, header: "<malloc.h>".}
    const M_TRIM_THRESHOLD = cint(-1)
    const M_MMAP_THRESHOLD = cint(-3)
    const M_ARENA_MAX = cint(-8)
    discard mallopt(M_MMAP_THRESHOLD, cint(512 * 1024))
    discard mallopt(M_TRIM_THRESHOLD, cint(1024 * 1024))
    # Each glibc thread arena can retain up to 64MB of churn; the render,
    # server and logger threads each got one. Two arenas keep contention
    # low while capping retention on 512MB-class frames.
    discard mallopt(M_ARENA_MAX, cint(2))

proc reclaimRenderMemory*() =
  ## Large image decodes can leave sizeable temporary allocations behind.
  ## Collect unreachable Nim objects first, then ask glibc malloc to return
  ## free heap pages to the OS on Linux frame targets.
  GC_fullCollect()

  when defined(linux) and not defined(android) and not defined(frameosEmbedded) and
      not defined(frameosWasm):
    proc malloc_trim(pad: csize_t): cint {.importc: "malloc_trim", header: "<malloc.h>".}
    discard malloc_trim(0.csize_t)
