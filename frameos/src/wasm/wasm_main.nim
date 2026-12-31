# FrameOS wasm runtime: interpreted scenes rendered in the browser.
#
# Compiled with emscripten (tools/build_wasm.sh, -d:frameosWasm) into an ES
# module the frontend loads inside a Web Worker for the "live preview" modal.
# Scenes arrive as the same JSON the backend ships to frames
# (seq[FrameSceneInput]); rendering happens through frameos/interpreter with
# pixie, code nodes run on QuickJS. The C API below mirrors the ESP32
# embedded runtime (src/embedded), swapping the firmware hooks for
# emscripten JS-library hooks (log + event notifications go out through
# postMessage, HTTP comes in through synchronous XHR).

import std/[json, locks, math, monotimes, options, sequtils, strformat, strutils, tables, times]
import pixie

import frameos/types
from frameos/render_scale import panelInches
import frameos/channels
import frameos/single_scene_host
import frameos/scene_listing
import frameos/frame_settings_hooks
import frameos/frame_service_keys
import frameos/relayed_input
from frameos/input_state import initInputState, CursorHideMs
import frameos/cursor_sprite
from frameos/loading_mark import MarkView
from frameos/ui/events as uiEvents import uiTimersPending, lastingUiInput, restoreLastingUiInput, uiOpenLink,
  uiElementsReport, uiTextsReport
from frameos/ui/layout import uiClipboard, setUiClipboard, uiClipboardChanges, textsSeenOn
from frameos/js_runtime/app_runtime import keepAppMemoryAcrossProcesses, keptAppMemory, restoreKeptAppMemory,
  urlImagesOneARender, wasmPicturesCame, stopAllSceneSounds, stopSceneSoundsUnless, browserSoundRefusal,
  motionFramesAsked, MotionFrameSeconds
import frameos/interpreter
from frameos/layout_choice import chooseLayout
import frameos/utils/image as frameos_image
import frameos/utils/memory
import frameos/canvas_rule
import frameos/utils/dither
from frameos/utils/ink_light import ditherIsWarm
from frameos/utils/palette_pack import packPalette, paletteRowBytes
import frameos/utils/asset_colors
from frameos/panel_shape import boardPanelCorners, boardPanelFast, boardPanelFormat, boardPanelPaper, boardPanelRound,
  panelNameCorners, panelNameIsFast, panelNameIsPaper, panelIsRound
import frameos/recording_mark
from frameos/scene_rhythm import rhythmForgetCanvases
from frameos/utils/svg_frames import forgetPanelFrames
import frameos/js_runtime/runtime as jsRuntime
import frameos/js_runtime/app_tests
import lib/tz
import frameos/version
import frameos/scene_store_preview
import frameos/scene_code_preview
import frameos/preview_scenes
import frameos/file_transfer_preview
import frameos/tones
import frameos/sound
import frameos/sound_remote
from frameos/utils/http_client import boundedRequestWithHeaders

# ------------------------------------------------------------------ JS hooks
# Implemented in tools/wasm/frameos_library.js and linked by emcc.

proc jsLogHook(msg: cstring) {.importc: "frameos_wasm_js_log", cdecl.}
proc jsEventHook(event: cstring, payload: cstring) {.importc: "frameos_wasm_js_event", cdecl.}
proc jsOpenLinkHook(url: cstring): cint {.importc: "frameos_wasm_js_open_link", cdecl.}
proc jsFileRequestHook(request: cstring) {.importc: "frameos_wasm_js_file_request", cdecl.}
proc jsMediaRefusal(url: cstring, output: cstring, cap: cint): cint {.importc: "frameos_wasm_js_media_refusal", cdecl.}

proc openLinkInPage(url: string): bool {.nimcall, raises: [].} =
  ## A tapped link, to the embedding page: the browser preview opens it in a
  ## tab; a page without the hook leaves it to the QR code (ui/events.nim).
  jsOpenLinkHook(url.cstring) != 0

proc log(msg: string) =
  jsLogHook(msg.cstring)

# ------------------------------------------------------------------- state

var
  frameConfig: FrameConfig
  logger: Logger
  defaultSceneId: Option[SceneId] = none(SceneId)
  scenesLoadedCount = 0
  # The loaded payload's scene order, for `setCurrentScene {direction}`.
  loadedSceneOrder: seq[SceneId] = @[]
  # The scene's lifetime, its lifecycle events and the dispatcher's EventHost:
  # shared with the ESP32 runtime (frameos/single_scene_host).
  host = SingleSceneHost()
  lastImage: Image
  lastNextSleep: float = -1
  sceneInfoBuffer: string
  sceneStateBuffer: string
  lastErrorBuffer: string
  versionBuffer: string
  appTestsBuffer: string
  clipboardBuffer: string
  # Backend-persisted scene state, seeded via frameos_wasm_set_scene_state
  # before the scene's first render and merged into scene.state at init.
  pendingSceneStates = initTable[string, JsonNode]()
  # A built-in scene (the switcher, the settings) a control plane selected
  # for a frame it renders for: opened again as it was left, from its
  # seeded state, before anything uses it (restoreBuiltIn).
  builtInToRestore = ""
  # What the UIs on the glass kept when the plane's last process drew them
  # (frameos_wasm_set_kept_state): put back once the scene is open, before
  # anything lays them out or takes a tap (restoreAsLeft).
  uiStateToRestore: JsonNode
  keptStateBuffer: string
  renderPaletteBuffer: string
  pressMapBuffer: string
  cursorBuffer: string
  cursorSpriteBuffer: string
  # The board's rotation (frameos_wasm_set_frame): what turns the scene's
  # canvas back into its panel for the press map.
  boardRotate = 0
  # Running as an ESP32, every render draws into one canvas kept for the
  # runtime's life, in the format that frame keeps it in (embedded_runtime
  # `renderCanvas`): RGB565 on a colour panel or an LCD, luma or sixteen
  # greys on a grey one. Before this the preview made a
  # fresh RGBX canvas every render while the page still held the last one, so
  # at 1200x1600 under 8 MB even a blank scene's second render was refused
  # 7.3 MB: an out-of-memory the frame never has.
  deviceCanvas: Image
  deviceCanvasBitsPerPixel = 32
  # Running as a board (frameos_wasm_set_board): the bytes of the ceiling the
  # board does not have, which this runtime spends on keeping pictures in
  # RGBX (the canvas rule's fos_board_overhead_bytes). 0 with no board.
  boardOverhead = 0
  # The board's panel as `frameos_wasm_set_frame` named it (`pixelFormat`), 0
  # when it did not: panel_shape.boardPanelFormat is this, or what the
  # canvas of the board the preview runs as says (syncBoardPanel).
  namedPanelFormat = 0
  # A 565 or luma canvas expanded to RGBA for the page (frameos_wasm_buffer).
  # It stands in for the panel buffer, which the device's heap leaves out, so
  # it comes from plain malloc, outside the simulated ceiling.
  rgbaOut: ptr UncheckedArray[ColorRGBX]
  rgbaOutPixels = 0
  # The palette panel `frameos_wasm_set_frame` named: its table with the
  # frame's own colors on it, empty for any other panel. And the last picture
  # packed for it (frameos_wasm_pack_panel).
  panelInks: seq[(int, int, int)] = @[]
  packedOut: ptr UncheckedArray[uint8]
  # The frame page (frameos_wasm_set_frame_page) and what its last Save could
  # not do here.
  framePage = false
  framePageNote = ""

proc fosWasmMemorySetHeld(bytes: csize_t) {.
  importc: "fos_wasm_memory_set_held", header: "<fos_wasm_mem.h>", cdecl.}
proc fosWasmSetMemoryLimit(bytes, reserve: cuint) {.
  importc: "frameos_wasm_set_memory_limit", header: "<fos_wasm_mem.h>", cdecl.}
proc cMalloc(size: csize_t): pointer {.importc: "malloc", header: "<stdlib.h>", cdecl.}
proc cFree(p: pointer) {.importc: "free", header: "<stdlib.h>", cdecl.}

proc currentSceneName(): string =
  host.sceneName

proc setLastError(msg: string) =
  lastErrorBuffer = msg
  if msg.len > 0:
    log("error: " & msg)

# ------------------------------------------------------------------- scenes

proc switcherListing(): seq[SwitcherEntry] {.nimcall, gcsafe.} =
  ## The scene switcher's tiles: the loaded payload, in its order.
  {.cast(gcsafe).}:
    loadedSceneListing(loadedSceneOrder)

sceneSwitcherListing = switcherListing

# ------------------------------------------------------------------- canvas

proc dropDeviceCanvas() =
  if not deviceCanvas.isNil and lastImage == deviceCanvas:
    lastImage = nil
  deviceCanvas = nil
  fosWasmMemorySetHeld(0)

# What the panel takes of the simulated ceiling before any scene runs, for
# the window limit (memory.sceneMemoryBytes): the RGBX canvas the ceiling
# was worked out for (frameos_wasm_set_board: the board's heap plus what its
# canvas costs extra here), so the preview leaves its scenes about what the
# device does (embedded_runtime.nim sets the device's).
panelMemoryBytes = proc(): int {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    if frameConfig.isNil: 0 else: max(0, frameConfig.width) * max(0, frameConfig.height) * 4

# A scene's tones (docs/tones.md): kept for whoever runs this runtime, the
# browser preview's worker (which plays them with Web Audio) or a plane
# rendering for a board (which hands them on as X-FrameOS-Tone). The last
# call wins, as a call while notes sound replaces them on the board.
var pendingTones = ""
var tonesBuffer = ""
toneSink = proc(notes: string): bool {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    if notes.len > 0:
      pendingTones = notes
  true

proc previewCanvas(): Image =
  ## The canvas the next render draws into, or nil for a fresh RGBX one per
  ## render, which is what a Pi's runner does. Made on first use, reused
  ## after, like the device's. The bytes a 565 or luma canvas saves against
  ## the RGBX one the simulated ceiling was worked out for
  ## (frameos_wasm_board_overhead) stay charged, so the ceiling and every
  ## reading of it mean the same as with a bundle that drew RGBX.
  if not runsAsEmbedded() or frameConfig.isNil:
    if not deviceCanvas.isNil:
      dropDeviceCanvas()
    return nil
  let
    width = if frameConfig.rotate in [90, 270]: frameConfig.height else: frameConfig.width
    height = if frameConfig.rotate in [90, 270]: frameConfig.width else: frameConfig.height
    format =
      case deviceCanvasBitsPerPixel
      of 16: pfRgb565
      of 8: pfGray8
      of 4: pfGray4
      else: pfRgbx
  if not deviceCanvas.isNil and deviceCanvas.width == width and
      deviceCanvas.height == height and deviceCanvas.format == format:
    return deviceCanvas
  dropDeviceCanvas()
  deviceCanvas =
    case format
    of pfRgb565: newImage565(width, height)
    of pfGray8: newImageGray8(width, height)
    of pfGray4: newImageGray4(width, height)
    of pfRgbx: newImage(width, height)
  if format == pfRgb565:
    # The rounding the device's 565 stores do, so a gradient does not step.
    deviceCanvas.ditherStores = true
  fosWasmMemorySetHeld(csize_t(width * height * 4 - deviceCanvas.byteSize))
  let described =
    case format
    of pfRgb565: "rgb565 (dithered stores)"
    of pfGray8: "gray8"
    of pfGray4: "gray4 (dithered stores)"
    of pfRgbx: "rgbx"
  log(&"canvas: {width}x{height} {described}")
  deviceCanvas

proc syncBoardPanel() =
  ## The board's panel for `app.frame.paper` and `color` and the built-in
  ## scenes' look (panel_shape.boardPanelFormat): the one set_frame named,
  ## else, running as an ESP32, a grey panel where its canvas is 4 or 8 bits
  ## (the canvas rule's `fos_canvas_bits`). A 16 or 32 bit
  ## canvas could be an LCD's or a color e-paper's: the device "wasm" answers.
  boardPanelFormat =
    if namedPanelFormat > 0: namedPanelFormat
    elif not runsAsEmbedded(): 0
    elif deviceCanvasBitsPerPixel == 4: 8 # FOS_PIXEL_4BPP_GRAY
    elif deviceCanvasBitsPerPixel == 8: 4 # FOS_PIXEL_2BPP_GRAY, a grey like any
    else: 0

proc selectSceneById(sceneIdText: string): bool =
  let sceneId = SceneId(sceneIdText)
  if not getInterpretedScenes().hasKey(sceneId) and not isBuiltInScene(sceneIdText):
    setLastError("scene not found: " & sceneIdText)
    return false
  # A switch the scene made (or the dispatcher) is a fresh opening.
  builtInToRestore = ""
  # What a frame keeps on disk for the scene being left (its persist:"disk"
  # fields), kept here for the preview's life: the next opening starts from
  # it, as on a frame (the Scene store back on the scene it previewed).
  if host.sceneId.isSome and host.sceneId.get() != sceneId and not host.scene.isNil and
      not host.exported.isNil and not host.scene.state.isNil and host.scene.state.kind == JObject:
    let leaving = host.sceneId.get().string
    var kept = pendingSceneStates.getOrDefault(leaving)
    if kept.isNil or kept.kind != JObject:
      kept = newJObject()
    for key in host.exported.persistedStateKeys:
      if host.scene.state.hasKey(key):
        kept[key] = host.scene.state[key]
    if kept.len > 0:
      pendingSceneStates[leaving] = kept
  host.makeCurrent(sceneId)
  true

# The scene store's preview host (frameos/scene_store_preview.nim): the
# browser's preview worker turns it on, and a store scene previewed is loaded
# beside the scenes the page loaded and shown, at the start of the next pass.

proc storeFetch(url: string): tuple[code: int, body: string] {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    try:
      let response = boundedRequestWithHeaders(url, timeoutMs = 15_000, maxBytes = 4 * 1024 * 1024)
      (response.code, response.body)
    except Exception:
      (0, "")

proc applyStorePreviewChange() =
  let change = takeStorePreviewChange()
  if change.kind == spcNone:
    return
  for id in change.dropIds:
    removeInterpretedSceneFromCache(SceneId(id))
    loadedSceneOrder.keepItIf(it.string != id)
  if change.kind == spcShow:
    for scene in change.scenes:
      addInterpretedSceneToCache(scene)
      if scene.settings.isNil or not scene.settings.isLayout:
        loadedSceneOrder.add(scene.id)
    if change.show:
      discard selectSceneById(change.scenes[0].id.string)
  elif change.back.len > 0:
    discard selectSceneById(change.back)
  host.renderRequested = true

proc frameos_wasm_set_store_preview(storeUrl: cstring): bool {.exportc, cdecl.} =
  ## The Scene store app may browse and preview the store at `storeUrl` in
  ## this preview. Only the browser's preview worker calls this.
  try:
    enableStorePreview($storeUrl, publishedFrameOSVersion(compiledFrameOSVersion()), storeFetch)
    # The code editor reads the page's scenes there too (docs/code-editor.md).
    enableCodePreview(previewSceneText)
    result = true
  except Exception as e:
    setLastError("store preview failed: " & e.msg)
    result = false

# Upload and Download in the Files scene (frameos/file_transfer_preview.nim):
# a request goes out to the page through the worker, and the page's answer
# comes back here once the files are in (or saved, or it was cancelled).

proc sendFileRequest(request: string) {.nimcall, gcsafe, raises: [].} =
  jsFileRequestHook(request.cstring)

proc frameos_wasm_set_file_transfer(enabled: bool) {.exportc, cdecl.} =
  ## The page can pick files and save them: `frameos.transfer` answers. Only
  ## the browser's preview worker calls this, for a page that handles its
  ## `fileRequest` messages.
  if enabled: enableFileTransferPreview(sendFileRequest)
  else: disableFileTransferPreview()

proc frameos_wasm_file_transfer_done(id: cint, ok: bool, count: cint, error: cstring): bool {.exportc, cdecl.} =
  ## The page's answer to request `id`: the scene that asked is drawn again
  ## (a `render` from outside, which reaches it in a window too). False for
  ## an answer nobody waits for any more.
  try:
    let asker = fileTransferDone(id.int, ok, count.int, $error)
    if asker.len == 0:
      return false
    discard host.send(eoSystem, "render", newJObject())
    result = true
  except Exception as e:
    setLastError("file transfer failed: " & e.msg)
    result = false

proc restoreBuiltIn() =
  ## A built-in scene the plane kept for a frame it renders for
  ## (docs/server-rendering.md, "Keys, touch and the schedule"): opened again
  ## with the state it had, once that state is seeded, before the first event
  ## or render uses it. Without a seeded state it opens as one opened by name.
  if builtInToRestore.len == 0:
    return
  let sceneId = builtInToRestore
  builtInToRestore = ""
  let stored = pendingSceneStates.getOrDefault(sceneId)
  if stored.isNil or stored.kind != JObject or stored.len == 0:
    return
  if not host.reopenBuiltIn(stored):
    log("built-in scene " & sceneId & " could not be opened again as it was left")

proc restoreAsLeft() =
  ## Everything a plane hands back of the last process before the first event
  ## or render uses it: the built-in scene showing (restoreBuiltIn), then the
  ## UIs' input (frameos_wasm_set_kept_state). After the built-in scene: opening
  ## the settings starts its form afresh (forgetUiTarget), which would throw
  ## away the field the keyboard was typing into.
  restoreBuiltIn()
  if not uiStateToRestore.isNil:
    let state = uiStateToRestore
    uiStateToRestore = nil
    discard restoreLastingUiInput(state)

# ------------------------------------------------------------------- setup

proc JS_SetTimezoneOffsetFunc(fn: proc (time: int64): cint {.cdecl.}) {.importc, header: "quickjs/quickjs.h".}

proc frameZoneOffset(time: int64): cint {.cdecl.} =
  ## What JS `Date` takes for the local zone at `time` (milliseconds since
  ## the epoch): minutes west of UTC in the frame's configured zone, not the
  ## browser's. QuickJS asks it (JS_SetTimezoneOffsetFunc, quickts) for every
  ## getTimezoneOffset() and local date field.
  try:
    let zone = if frameConfig.isNil: "UTC" else: frameConfig.timeZone
    cint(-(utcOffsetSeconds(zone, float(time div 1000)).int64 div 60))
  except CatchableError:
    0

proc frameos_wasm_init(width, height: cint, name: cstring,
    timeZone: cstring, settingsJson: cstring): bool {.exportc, cdecl.} =
  coverageCacheBudget = 2 * 1024 * 1024 # pixie keeps shared paths' coverage, as the devices do
  glyphCacheBudget = 512 * 1024 # and glyphs' (paths.nim, the glyph cache)
  colorGlyphCacheBudget = 256 * 1024 # and emoji, kept at their drawn size (fonts.nim)
  ## Build the minimal FrameConfig + Logger the interpreter and apps expect.
  ## Safe to call repeatedly; every call resets scenes and state.
  ##
  ## settingsJson carries the frame's assembled settings (app API keys etc.),
  ## the same object the device receives in frame.json; apps read secrets from
  ## frameConfig.settings{"openAI"}{"apiKey"} and the like.
  try:
    host.dropScene()
    # Nothing a scene played before plays on (docs/audio.md "The browser").
    stopAllSceneSounds()
    # One scene at a time, no frame page and every picture in the render,
    # until the page asks again.
    host.setWindowed(false)
    framePage = false
    holdServiceKeys(false)
    urlImagesOneARender = false
    resetInterpretedScenes()
    keepAppMemoryAcrossProcesses()
    setSimulatedEmbedded(false)
    host.sceneId = none(SceneId)
    defaultSceneId = none(SceneId)
    scenesLoadedCount = 0
    host.renderRequested = false
    lastImage = nil
    dropDeviceCanvas()
    deviceCanvasBitsPerPixel = 32
    boardOverhead = 0
    namedPanelFormat = 0
    boardPanelFormat = 0
    boardPanelFast = false
    boardPanelPaper = false
    boardPanelRound = false
    boardPanelCorners = 0
    boardRotate = 0
    app_runtime.boardRotation = -1
    pendingSceneStates = initTable[string, JsonNode]()
    builtInToRestore = ""
    clearRenderPaletteOverride()

    var settings = %*{}
    let settingsText = $settingsJson
    if settingsText.len > 0:
      try:
        let parsed = parseJson(settingsText)
        if parsed.kind == JObject:
          settings = parsed
      except CatchableError:
        setLastError("init: could not parse settings JSON; running without secrets")

    let tz = ($timeZone).strip()
    frameConfig = FrameConfig(
      name: $name,
      mode: "wasm",
      width: width.int,
      height: height.int,
      device: "wasm",
      deviceConfig: DeviceConfig(
        partial: false,
        partialMaxAreaPercent: 0.0,
        partialMaxRefreshesBeforeFull: 0,
        pins: PinOverrides(rst: -1, dc: -1, cs: -1, busy: -1, sclk: -1, mosi: -1, pwr: -1),
        # The page's level (docs/audio.md "The browser"): the frame's volume
        # stays as loud as it can, and the page's own is what one hears.
        volume: 100,
      ),
      maxHttpResponseBytes: DefaultMaxHttpResponseBytes,
      rotate: 0,
      flip: "",
      scalingMode: "cover",
      settings: settings,
      assetsPath: "/srv/assets",
      saveAssets: %*false,
      logToFile: "",
      debug: false,
      timeZone: if tz.len > 0: tz else: "UTC",
      schedule: FrameSchedule(events: @[]),
      gpioButtons: @[],
      controlCode: ControlCode(enabled: false),
      network: NetworkConfig(),
      agent: AgentConfig(),
      mountpoints: MountpointsConfig(items: @[]),
      errorBehavior: ErrorBehaviorConfig(mode: "continue"),
      palette: PaletteConfig(colors: @[]),
      httpsProxy: HttpsProxyConfig(),
      timeZoneUpdates: TimeZoneUpdatesConfig(),
      frameAdminAuth: %*{},
    )
    logger = Logger(
      frameConfig: frameConfig,
      enabled: true,
      log: proc(payload: JsonNode) =
        jsLogHook(($payload).cstring)
    )
    # Load the baked tz data (a device does this from detectSystemTimeZone;
    # there is no /etc/localtime here) so chrono knows the configured zone.
    # JS-side time: `frameos.format` (chrono) and `new Date()` (QuickJS via
    # frameZoneOffset) both follow it.
    initTimeZone()
    jsRuntime.setJsTimeZone(frameConfig.timeZone)
    JS_SetTimezoneOffsetFunc(frameZoneOffset)
    initLock(logger.lock)
    channels.embeddedLogHook = proc(payload: JsonNode) {.gcsafe.} =
      jsLogHook(($payload).cstring)
    uiOpenLink = openLinkInPage
    channels.embeddedEventHook = proc(sceneId: Option[SceneId], event: string,
        payload: JsonNode, origin: EventOrigin) {.gcsafe.} =
      {.cast(gcsafe).}:
        # Pointer and keyboard input comes from the page in the first place
        # and arrives many times a second: like runner.nim, which keeps it out
        # of the frame log, it is not echoed back.
        if eventPolicy(event).device notin {edPointer, edKeyboard}:
          jsEventHook(event.cstring, (if payload.isNil: "{}" else: $payload).cstring)
        # Queued, never run from inside the run that dispatched it — the rule
        # every host has (docs/events.md). frameos_wasm_event and the render
        # pass drain.
        host.queue(origin, event, payload, sceneId)
    host.frameConfig = frameConfig
    host.logger = logger
    host.note = proc (message: string) = log(message)
    host.logEntry = proc (entry: JsonNode) = jsLogHook(($entry).cstring)
    # Nobody else owns a switch here: the preview just does it.
    host.requestSelect = proc (sceneId: string): bool = selectSceneById(sceneId)
    # The loaded payload's order, for `setCurrentScene {direction}`; a preview
    # of one scene switches nowhere.
    host.sceneOrder = proc (): seq[SceneId] = loadedSceneOrder
    host.sceneCategory = proc (sceneId: SceneId, at: int): string = loadedSceneCategory(sceneId, at)
    host.runtimeCommand = proc (command: RuntimeCommand, payload: JsonNode) =
      log("runtime command ignored in the preview: " & $command)
    # Backend-persisted state, seeded by frameos_wasm_set_scene_state.
    host.initialState = proc (sceneId: SceneId): JsonNode =
      pendingSceneStates.getOrDefault(sceneId.string)
    host.start()
    result = true
  except Exception as e:
    setLastError("init failed: " & e.msg)
    result = false

# ------------------------------------------------------------------ loading

# The page's scenes as it sent them are this runtime's flash
# (frameos/preview_scenes.nim): an app that starts reads its own scene's text
# from there, as a board reads one slot file, and none of it is counted
# against a simulated board's memory.
sceneFileReader = proc (sceneId: SceneId): string {.nimcall, gcsafe.} =
  {.cast(gcsafe).}: previewSceneText(sceneId.string)

proc frameos_wasm_load_scenes(payload: cstring): cint {.exportc, cdecl.} =
  ## Parse and install interpreted scenes from the backend's JSON format
  ## (array of scenes). Returns the number of scenes loaded.
  try:
    # The page's scenes as it sent them: what an interpreter reads its app's
    # files from when it starts (sfHost), the parsed scenes keeping none.
    let inputs = previewScenesKeep(payload)
    if inputs.len == 0:
      setLastError("loadScenes: no scenes in payload")
      return 0
    let firstId = some(inputs[0].id)
    let newScenes = buildInterpretedScenes(inputs)
    if newScenes.len == 0:
      setLastError("loadScenes: no scenes survived parsing")
      return 0

    host.carryDesktop()
    host.dropScene()
    host.dropWindows()
    dropParkedLayout()
    # A scene sent again plays on (an edit in the editor), one gone stops:
    # what a push does on a frame (runner.nim).
    stopSceneSoundsUnless(proc (sceneId: string): bool = newScenes.hasKey(sceneId.SceneId))
    replaceInterpretedScenesCache(newScenes)
    scenesLoadedCount = newScenes.len
    # A layout is in no scene list (docs/scene-layouts.md).
    loadedSceneOrder = inputs.mapIt(it.id).filterIt(newScenes.hasKey(it) and not newScenes[it].isLayout)

    if host.sceneId.isSome and not newScenes.hasKey(host.sceneId.get()):
      host.sceneId = none(SceneId)
    defaultSceneId = firstId
    if host.sceneId.isNone:
      host.sceneId = firstId
    host.renderRequested = true
    log(&"loadScenes: {scenesLoadedCount} scene(s) ready, default \"{firstId.get().string}\"")
    scenesLoadedCount.cint
  except Exception as e:
    setLastError("loadScenes failed: " & e.msg)
    0

proc frameos_wasm_set_save_assets(payloadJson: cstring): bool {.exportc, cdecl.} =
  ## The frame's saveAssets config (bool, or {nodeName: bool}), so apps'
  ## "auto" save mode behaves like on a device. Call after init; without it
  ## the runtime keeps the historical default of false.
  try:
    if frameConfig.isNil:
      setLastError("setSaveAssets: init not called")
      return false
    frameConfig.saveAssets = parseJson($payloadJson)
    true
  except Exception as e:
    setLastError("setSaveAssets failed: " & e.msg)
    false

proc frameos_wasm_set_scene_state(sceneId: cstring, stateJson: cstring): bool {.exportc, cdecl.} =
  ## Seed persisted state for a scene before it initializes — how the backend
  ## restores stored state for virtual frames, where every render is a fresh
  ## wasm process. Merged into scene.state (over field defaults) when the
  ## scene inits, so it must be called before the first render.
  try:
    let parsed = parseJson($stateJson)
    if parsed.kind != JObject:
      setLastError("setSceneState: state must be a JSON object")
      return false
    pendingSceneStates[$sceneId] = parsed
    true
  except Exception as e:
    setLastError("setSceneState failed: " & e.msg)
    false

proc frameos_wasm_set_embedded(enabled: bool) {.exportc, cdecl.} =
  ## Run as an ESP32 (memory.runsAsEmbedded): `app.frame.embedded` is true,
  ## downloads decode into the canvas, and a JS app's interpreter is kept
  ## between renders while the simulated memory has room, as on an ESP32 that
  ## stays awake (fos_client.c `frameos_nim_set_keep_js`), which is every
  ## frame anybody taps. Releasing them after each render, as a deep-sleeping
  ## frame does, lost an interactive scene's module state and the handlers
  ## of the picture on screen with every render: clicks did nothing and
  ## `active:` never held (jsx-now-playing, 2026-11-08). Off by default, as
  ## a Pi; every frameos_wasm_init turns it off.
  setSimulatedEmbedded(enabled)
  host.keepJsRuntimes = enabled
  syncBoardPanel()

# ------------------------------------------------------------- frame page
# The frame's own page in the scene settings (docs/scene-settings.md "The frame
# page") in the browser: the playground's frame and every scene preview, so a
# layout's Control Panel and its settings are what a frame shows. No Wi-Fi, a
# rotation it cannot take (the browser window is the panel), the scale live,
# and Restart and Reboot, which the page carries out when it hears them (they
# reach it as any event the runtime sends out).

proc wasmFrameSettingsRead(): JsonNode {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    try:
      if not framePage or frameConfig.isNil:
        return nil
      result = %*{"rotate": frameConfig.rotate, "renderScale": frameConfig.renderScale,
        "version": publishedFrameOSVersion(compiledFrameOSVersion()), "actions": ["restart"],
        # What the frame is: the page's tab, the panel the frame's config says.
        "about": {"chip": "wasm"}}
      # What the page plays (docs/audio.md "The browser"): each source at its
      # own level, no frame volume (the page's own is what one hears).
      if remoteSoundOn():
        result["soundSources"] = soundSourcesJson()
      if framePageNote.len > 0:
        result["note"] = %framePageNote
    except Exception:
      result = nil

proc wasmFrameSettingsApply(changes: JsonNode) {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    try:
      if frameConfig.isNil:
        return
      framePageNote = ""
      let rotate = changes{"rotate"}
      if not rotate.isNil and rotate.kind == JInt and rotate.getInt() != frameConfig.rotate:
        framePageNote = "A browser frame does not turn: the window is its panel."
      let scale = changes{"renderScale"}
      if not scale.isNil and scale.kind in {JInt, JFloat} and scale.getFloat() >= 0 and scale.getFloat() <= 4 and
          scale.getFloat() != frameConfig.renderScale:
        frameConfig.renderScale = scale.getFloat()
        # For the page's own control, which shows the same scale.
        jsEventHook("frameSettings", ($(%*{"renderScale": frameConfig.renderScale})).cstring)
      # One source's level (the mixer's bar and mute) and its Stop, as on a
      # Pi (frame_settings_linux.nim).
      let level = changes{"sourceLevel"}
      if not level.isNil and level.kind == JObject and level{"source"}.getStr().len > 0:
        let source = level{"source"}.getStr()
        let now = sourceLevel(source)
        let to = if level{"volume"}.kind in {JInt, JFloat}: clamp(int(level{"volume"}.getFloat()), 0, 100)
                 else: now.level
        let mute = if level{"muted"}.kind == JBool: level{"muted"}.getBool() else: now.muted
        setSourceLevel(source, to, mute, "panel", save = not level{"live"}.getBool())
      let stop = changes{"stopSource"}
      if not stop.isNil and stop.kind == JString:
        discard stopSource(stop.getStr(), "panel")
      # Drawn at once, this page included, every window anew.
      sendEvent("render", newJObject(), eoSystem)
    except Exception as error:
      log("frame page: " & error.msg)

proc wasmFrameSettingsAction(action: string) {.nimcall, gcsafe, raises: [].} =
  ## Nothing to scan for or to watch here.
  discard

proc wasmServiceKeysChanged() {.nimcall, gcsafe, raises: [].} =
  ## A key typed on the page: the scenes on screen are drawn with it at once,
  ## every window (`eoSystem` is for the scene in focus, the page itself).
  {.cast(gcsafe).}:
    try:
      sendEvent("render", newJObject(), eoPanel)
    except Exception as error:
      log("service keys: " & error.msg)

proc frameos_wasm_set_frame_page(enabled: bool) {.exportc, cdecl.} =
  ## Offer the frame page (the gear in the scene settings, a layout's Control
  ## Panel), as on a frame: the playground and the scene workspace's preview
  ## (SceneLivePreview) turn it on. Off by default, as for a plane's render;
  ## every frameos_wasm_init turns it off.
  framePage = enabled
  framePageNote = ""
  frameSettingsRead = wasmFrameSettingsRead
  frameSettingsApply = wasmFrameSettingsApply
  frameSettingsAction = wasmFrameSettingsAction
  holdServiceKeys(enabled, wasmServiceKeysChanged)

proc frameos_wasm_resize(width, height: cint): bool {.exportc, cdecl.} =
  ## A new size for the frame, kept running: what every scene and window holds
  ## stays (a desktop's windows, a form's edits), and the next render draws all
  ## of it again at the new size. The pointer's wire positions are read against
  ## it from now on. A page that resizes its frame calls this instead of
  ## frameos_wasm_init, which starts everything again. False before init.
  if frameConfig.isNil or width <= 0 or height <= 0:
    return false
  frameConfig.width = width.int
  frameConfig.height = height.int
  if not host.events.isNil:
    # As frameos_wasm_set_frame does: what is held lets go, the keyboard stays.
    let keyboardAt = host.events.inputState.keyboardAt
    let bound = host.events.inputState.bound
    host.events.inputState = initInputState(frameConfig)
    host.events.inputState.keyboardAt = keyboardAt
    host.events.inputState.bound = bound
  # Nothing drawn at the old size can be put back.
  rhythmForgetCanvases()
  forgetPanelFrames()
  discard host.send(eoSystem, "render", newJObject())
  host.renderRequested = true
  true

proc frameos_wasm_set_windowed(enabled: bool) {.exportc, cdecl.} =
  ## Run the frame's scenes side by side, as a Pi does (docs/scene-layouts.md
  ## "Windows"): a layout's `app.frame.scenes` lists the loaded scenes, its
  ## `<Scene id>` is the runtime's own instance of that scene, running in its
  ## window, and a scene switched away from keeps running there. Off by
  ## default, as the preview of one scene; every frameos_wasm_init turns it off.
  host.setWindowed(enabled)
  host.renderRequested = true

proc frameos_wasm_set_pictures_one_a_render(enabled: bool) {.exportc, cdecl.} =
  ## For a page that shows every frame as it comes (the preview worker): an
  ## `<img src>` page's pictures come as they come, not all before a first
  ## frame: the worker fetches them ahead, all at once, and renders again as
  ## each lands (js_async.nim `urlImage`, frameos_library.js
  ## `fos_wasm_picture`); one it cannot fetch ahead comes one a render. Off
  ## by default (a plane's render is the one picture a board gets); every
  ## frameos_wasm_init turns it off.
  urlImagesOneARender = enabled

proc frameos_wasm_choose_layout(layoutId: cstring): bool {.exportc, cdecl.} =
  ## The layout every scene wears, chosen as the frame's settings page chooses
  ## it (layout_choice.nim): a layout's id, "none" for none, "" for each
  ## scene's own. On a desktop the layout chosen opens what the one before it
  ## had open (docs/scene-layouts.md "Windows").
  chooseLayout($layoutId)
  host.renderRequested = true
  true

proc frameos_wasm_set_canvas_bits_per_pixel(bitsPerPixel: cint) {.exportc, cdecl.} =
  ## The canvas the device keeps, while running as an ESP32: 16 RGB565, 8
  ## luma, 4 sixteen greys, 32 RGBX, the default every frameos_wasm_init
  ## restores. Anything else is RGBX. A 4 or 8 bit one is a grey panel's,
  ## which scenes hear (syncBoardPanel). For a caller that worked the canvas
  ## out itself, as every plane did before frameos_wasm_set_board.
  deviceCanvasBitsPerPixel = if bitsPerPixel in [4.cint, 8.cint, 16.cint]: bitsPerPixel.int else: 32
  syncBoardPanel()

# ---------------------------------------------------------- the canvas rule
#
# What an ESP32's canvas is and what its panel leaves its scenes
# (docs/esp32-memory.md "The canvas rule"): frameos/canvas_rule.nim, the C the
# firmware decides its own canvas by. A control plane reads the rule here and
# has no copy of it. Numbers in, a number out; none of the six that follow
# needs frameos_wasm_init or changes anything (the tool a backend asks them
# through, backend/tools/wasm_canvas_rule.mjs, never calls init). `pixelFormat` is the panel's
# fos_pixel_format_t (0: not known), a size past 8192 a side or a PSRAM past
# 1 GiB is no board and is held to that.

proc ruleSide(value: cint): cint = max(0.cint, min(value, 8192.cint))
proc rulePsram(value: cint): uint32 = uint32(max(0.cint, min(value, cint(1 shl 30))))

proc frameos_wasm_canvas_bits(width, height, psramBytes, pixelFormat: cint): cint {.exportc, cdecl.} =
  ## Bits per pixel of the scene canvas (fos_canvas_bits): 4, 8 or 16, and 0
  ## with no size. The PSRAM does not decide today; a caller passes it all the
  ## same, so the day it does again changes no caller.
  canvasBits(ruleSide(width), ruleSide(height), pixelFormat)

proc frameos_wasm_canvas_bytes(width, height, psramBytes, pixelFormat: cint): cint {.exportc, cdecl.} =
  ## Bytes of that canvas, rows of whole bytes (fos_canvas_bytes).
  cint(canvasBytes(ruleSide(width), ruleSide(height), pixelFormat))

proc frameos_wasm_render_psram_bytes(width, height, psramBytes, pixelFormat: cint): cint {.exportc, cdecl.} =
  ## PSRAM the on-device renderer needs for the panel
  ## (fos_board_render_psram_bytes, an RGB565 panel taken for an RGB LCD): more than the module has, and the
  ## firmware renders nothing itself. With no size it is the reserve alone,
  ## what the renderer needs beside any panel.
  cint(boardRenderPsramBytes(ruleSide(width), ruleSide(height), pixelFormat))

proc frameos_wasm_canvas_rotation(pixelFormat, rotate, year, month, patch: cint): cint {.exportc, cdecl.} =
  ## The rotation frameos_wasm_board_heap_bytes takes for a frame at `rotate`
  ## running FrameOS `year.month.patch` (fos_canvas_rotation): -1 where that
  ## firmware keeps its canvas and its panel buffer apart, or is not known
  ## (0.0.0).
  canvasRotation(pixelFormat, rotate, year, month, patch)

proc frameos_wasm_board_heap_bytes(width, height, psramBytes, pixelFormat, rotate: cint): cint {.exportc, cdecl.} =
  ## The heap the board has for rendering (fos_board_heap_bytes), in its own
  ## bytes: what its logs report. `rotate` is frameos_wasm_canvas_rotation's
  ## answer, -1 for a frame whose rotation or firmware is not known.
  cint(boardHeapBytes(ruleSide(width), ruleSide(height), rulePsram(psramBytes), pixelFormat, rotate))

proc frameos_wasm_board_overhead_bytes(width, height, psramBytes, pixelFormat: cint): cint {.exportc, cdecl.} =
  ## What this runtime spends on the canvas that the board does not
  ## (fos_board_overhead_bytes): the heap above plus this is its ceiling.
  cint(boardOverheadBytes(ruleSide(width), ruleSide(height), pixelFormat))

proc frameos_wasm_set_board(psramBytes, pixelFormat, rotate, year, month, patch: cint): bool {.exportc, cdecl.} =
  ## Run as an ESP32 with `psramBytes` of PSRAM and a panel of `pixelFormat`,
  ## at the size the runtime has: the canvas that board keeps, its heap as
  ## the ceiling (plus what the canvas costs extra here), and all that
  ## frameos_wasm_set_embedded turns on. `rotate` and the FrameOS the frame
  ## runs say whether its canvas holds the panel's picture too (-1 and 0.0.0:
  ## not known, so they are apart). It stands for frameos_wasm_set_memory_limit,
  ## _set_embedded and _set_canvas_bits_per_pixel with numbers a plane worked
  ## out, and is called where they were: after init, since what is live then
  ## is outside the ceiling. A page that resizes its frame calls it again.
  ## False before init.
  if frameConfig.isNil:
    return false
  let
    width = ruleSide(frameConfig.width.cint)
    height = ruleSide(frameConfig.height.cint)
    psram = rulePsram(psramBytes)
    overhead = boardOverheadBytes(width, height, pixelFormat)
    heap = boardHeapBytes(width, height, psram, pixelFormat,
      canvasRotation(pixelFormat, rotate, year, month, patch))
    bits = canvasBits(width, height, pixelFormat)
  boardOverhead = overhead.int
  fosWasmSetMemoryLimit(cuint(heap + overhead), 0)
  setSimulatedEmbedded(true)
  host.keepJsRuntimes = true
  deviceCanvasBitsPerPixel = if bits > 0: bits.int else: 32
  syncBoardPanel()
  true

proc frameos_wasm_board_overhead(): cint {.exportc, cdecl.} =
  ## The bytes of the ceiling the board set does not have (0 with none): off
  ## frameos_wasm_memory_limit, _used and _peak they read in the board's own
  ## bytes.
  boardOverhead.cint

proc frameos_wasm_set_render_scale(scale: cdouble) {.exportc, cdecl.} =
  ## The frame's render scale (frame.json renderScale, render_scale.nim): what
  ## a .tsx app's JSX is laid out for. 0, the default every frameos_wasm_init
  ## restores, is automatic from the preview's size, as on the frame.
  if not frameConfig.isNil:
    frameConfig.renderScale = if scale > 0.0 and scale <= 4.0: scale.float else: 0.0

proc panelTable(pixelFormat: int): seq[(int, int, int)] =
  ## The stock table of a palette panel, by the firmware's
  ## `fos_pixel_format_t` (embedded_main.nim `panelPaletteForFormat`); empty
  ## for the grey, two-colour and RGB formats.
  case pixelFormat
  of 5: saturated4ColorPalette
  of 6: saturated7ColorPalette
  of 7: spectra6ColorPalette
  else: @[]

proc frameos_wasm_set_frame(frameJson: cstring): bool {.exportc, cdecl.} =
  ## What else of frame.json the frame's own runtime keeps, for a control
  ## plane rendering for a frame (docs/server-rendering.md):
  ## `{"eventMap": [rules] | null, "palette": ["#rrggbb", …] | {"colors":
  ## […]}, "colors": {autoFit, global}, "pixelFormat": n, "inks":
  ## "spectra6" (a USB disk's picture for a display of those inks, which the
  ## plane dithers it to: docs/usb-disk.md "Colors"), "gpioButtons":
  ## [{pin, label, role?}], "rotate": 0 | 90 | 180 | 270, "round": bool, "corners": int}`, every key
  ## optional; call it before the scenes are loaded. The event map is the
  ## frame's (docs/events.md "Event map"), read by the dispatcher off this
  ## config; `palette` and `colors` are what the ESP32's settings hand its
  ## runtime (fos_nim_set_palette_impl / _colors_impl), and `pixelFormat` the
  ## panel, so the automatic fit of drawn images aims at the colours the
  ## panel shows, as embedded_main's render does, and a scene hears what the
  ## board's runtime says of it (`app.frame.color` and `paper`, the switcher's
  ## and the settings' look: panel_shape.boardPanelFormat); `rotate` is the frame's,
  ## for the relayed pointers' panel positions; `round` a panel that shows
  ## only the circle inside it (panel_shape.boardPanelRound); `corners` the
  ## radius, in panel pixels, of the corners its glass cuts off
  ## (panel_shape.boardPanelCorners: the ESP-Mosaico's, a watch's; else the
  ## panel's by its name, panelNameCorners); `panel` the
  ## frame's panel by its driver's name ("waveshare.EPD_10in3", "EPD_10in3")
  ## or `panelInches` its diagonal, so the automatic render scale is the
  ## board's (render_scale.nim: by the panel's density), whether a paper
  ## panel is fast (the RLCD: panel_shape.panelNameIsFast) and whether a
  ## panel drawn in RGB565 is paper (a USB disk: panel_shape.panelNameIsPaper).
  try:
    if frameConfig.isNil:
      setLastError("setFrame: init not called")
      return false
    let node = parseJson($frameJson)
    if node.kind != JObject:
      setLastError("setFrame: expected an object")
      return false
    if node.hasKey("eventMap"):
      let rules = node["eventMap"]
      frameConfig.eventMap = if rules.kind == JArray: rules else: nil
    if node.hasKey("palette"):
      var list = node["palette"]
      if list.kind == JObject:
        list = list{"colors"}
      var colors: seq[(int, int, int)] = @[]
      if not list.isNil and list.kind == JArray:
        try:
          for entry in list.items:
            let color = parseHtmlColor(entry.getStr())
            colors.add((int(color.r * 255 + 0.5), int(color.g * 255 + 0.5), int(color.b * 255 + 0.5)))
        except CatchableError:
          # One unreadable colour empties the list, as on the device.
          colors = @[]
      frameConfig.palette.colors = colors
    if node.hasKey("colors"):
      let colors = if node["colors"].kind == JObject: node["colors"] else: newJObject()
      frameConfig.colors = colors
      setFrameColorSettings(parseFrameColorSettings(colors))
    let inches = node{"panelInches"}
    if not inches.isNil and inches.kind in {JInt, JFloat} and inches.getFloat() >= 0.0:
      frameConfig.panelInches = inches.getFloat()
    elif not node{"panel"}.isNil and node["panel"].kind == JString:
      frameConfig.panelInches = panelInches(node["panel"].getStr())
    let panelNode = node{"panel"}
    if not panelNode.isNil and panelNode.kind == JString:
      # A panel fast in a paper's format (the RLCD's 1-bit reflective LCD):
      # `app.frame.fast` and the built-in scenes' pace are the board's.
      boardPanelFast = panelNameIsFast(panelNode.getStr())
      # A display behind a USB stick (USB_DISK, a Samsung EMDX): an RGB565
      # picture shown on paper.
      boardPanelPaper = panelNameIsPaper(panelNode.getStr())
      # Glass with rounded corners (the ESP-Mosaico, the CrowPanel watch), by
      # the name a plane knows the board's panel by.
      boardPanelCorners = panelNameCorners(panelNode.getStr())
    var rebuildInput = false
    if node.hasKey("gpioButtons") and node["gpioButtons"].kind == JArray:
      var buttons: seq[GPIOButton] = @[]
      for entry in node["gpioButtons"].items:
        if entry.kind != JObject or entry{"pin"}.isNil or entry{"pin"}.kind != JInt:
          continue
        buttons.add GPIOButton(pin: entry["pin"].getInt(), label: entry{"label"}.getStr(),
          role: entry{"role"}.getStr())
      frameConfig.gpioButtons = buttons
      rebuildInput = true
    let roundNode = node{"round"}
    if not roundNode.isNil and roundNode.kind == JBool and roundNode.getBool() != boardPanelRound:
      # A round board (its panel shows only the circle inside its square):
      # `app.frame.round`, the built-in scenes inside the circle and an edge
      # swipe from its rim, as the board's own runtime has them.
      boardPanelRound = roundNode.getBool()
      rebuildInput = true
    let cornersNode = node{"corners"}
    if not cornersNode.isNil and cornersNode.kind == JInt:
      # Glass with its corners rounded off: `app.frame.cornerRadius`, and the
      # built-in scenes, the keyboard and a list's scroll bar clear of them.
      boardPanelCorners = clamp(cornersNode.getInt(), 0, 4096)
    var rotate = 0
    let rotateNode = node{"rotate"}
    if not rotateNode.isNil and rotateNode.kind == JInt and rotateNode.getInt() in [0, 90, 180, 270]:
      rotate = rotateNode.getInt()
      boardRotate = rotate
      app_runtime.boardRotation = rotate
      rebuildInput = true
    if rebuildInput:
      # The dispatcher's input state copies the buttons' roles when it is
      # made. And a touch frame's glass reports where it was touched on the
      # panel (fos_touch.c, the wire position), which input_state turns into
      # the scene's point by the frame's rotation: this runtime draws the
      # scene's canvas, already turned (width x height here), so the input
      # state is given the panel the frame has.
      host.start()
      let geometry = FrameConfig(
        width: if rotate in [90, 270]: frameConfig.height else: frameConfig.width,
        height: if rotate in [90, 270]: frameConfig.width else: frameConfig.height,
        rotate: rotate, flip: "", device: frameConfig.device,
        gpioButtons: frameConfig.gpioButtons, inputSettings: frameConfig.inputSettings)
      # What the loop gave its input state goes on: the keyboard on the
      # screen, and the question the maps answer (`bound`: whether two keys
      # held together are Back, whether a key waits for a second press).
      # Without it every pull of a board its plane draws, which sets the
      # frame first, made two keys two presses (the UX bench, 2026-11-27).
      let keyboardAt = host.events.inputState.keyboardAt
      let bound = host.events.inputState.bound
      host.events.inputState = initInputState(geometry)
      host.events.inputState.keyboardAt = keyboardAt
      host.events.inputState.bound = bound
    let format = node{"pixelFormat"}
    if not format.isNil and format.kind == JInt:
      # What the board's own runtime says of its panel: `app.frame.color` and
      # `paper`, the switcher's and the settings' look (panel_shape.nim).
      namedPanelFormat = max(format.getInt(), 0)
      syncBoardPanel()
      let stock =
        if node{"inks"}.getStr("") == "spectra6": spectra6ColorPalette
        else: panelTable(format.getInt())
      panelInks = if stock.len == 0: stock else: fitPaletteOverride(frameConfig.palette.colors, stock)
      setAssetColorsPanelPalette(panelInks)
    true
  except Exception as e:
    setLastError("setFrame failed: " & e.msg)
    false

proc frameos_wasm_render_palette(): cstring {.exportc, cdecl.} =
  ## A photo's own dither palette in effect after the last render (its
  ## colour profile's `palette`, utils/dither `renderPaletteOverride`), as
  ## `["#rrggbb", …]`; `[]` when none. A plane packing the picture for a
  ## panel dithers to it before the frame's own palette, as the device's
  ## packer does (`activePalette(framePalette(stock))`).
  let colors = newJArray()
  for (r, g, b) in renderPaletteOverride:
    colors.add(%(&"#{clamp(r, 0, 255):02x}{clamp(g, 0, 255):02x}{clamp(b, 0, 255):02x}"))
  renderPaletteBuffer = $colors
  renderPaletteBuffer.cstring

proc frameos_wasm_set_kept_state(stateJson: cstring): bool {.exportc, cdecl.} =
  ## What the frame's last render process kept for the next one
  ## (frameos_wasm_kept_state, from the plane's previous process;
  ## docs/server-rendering.md, "Kept between pulls"). `targets`: the UIs on
  ## the glass, a field's keyboard, its text and caret, an open <select>, how
  ## far a list scrolled, put back before the next event or render, after the
  ## scene is open (restoreAsLeft). Without it a tap on the keyboard lands on
  ## the form under it: the pull carrying the tap draws the UI first, in a
  ## process that never saw the keyboard come up. `apps`: what each app kept
  ## with `frameos.remember`, put back on that app now or when it is built
  ## (app_runtime `restoreKeptAppMemory`).
  try:
    let state = parseJson($stateJson)
    if state.kind != JObject:
      setLastError("kept state is not an object")
      return false
    uiStateToRestore = state
    discard restoreKeptAppMemory(state{"apps"})
    true
  except Exception as e:
    setLastError("setKeptState failed: " & e.msg)
    false

proc frameos_wasm_kept_state(): cstring {.exportc, cdecl.} =
  ## What this process keeps for the next picture, after the last render:
  ## `{"targets": [{sceneId, nodeId, focus?, caret?, text?, keyboard?, page?,
  ## shift?, open?, scrolls?}], "apps": [{sceneId, nodeId, memory: {key:
  ## <JSON text>}}]}`, the UIs' lasting input (ui/events.nim
  ## `lastingUiInput`) and the apps' remembered values (app_runtime
  ## `keptAppMemory`), each key left out when empty: `{}` when nothing is
  ## kept. A plane hands it to the next process (frameos_wasm_set_kept_state).
  try:
    var kept = lastingUiInput()
    let apps = keptAppMemory()
    if apps.len > 0:
      kept["apps"] = apps
    keptStateBuffer = $kept
  except Exception:
    keptStateBuffer = "{}"
  keptStateBuffer.cstring

const
  PressMapMaxEntries = 64
    ## A press map past this is cut short: a press beyond it is not clicked
    ## at, nothing worse (docs/server-rendering.md "The click").

proc frameos_wasm_press_map(): cstring {.exportc, cdecl.} =
  ## Where a press on the board's glass does something, after the last render
  ## (interpreter.pressMap): `x0,y0,x1,y1` in the board's panel pixels (the
  ## picture turned by the frame's rotation, as the board's glass is), `;`
  ## between entries, a leading `!` on one where a press is not taken. The
  ## first entry a press lands in answers and a press in none is not taken:
  ## `""` when nothing takes one. A plane hands it to the board as
  ## `X-FrameOS-Press`, and the board clicks at a press it takes before it
  ## asks the plane anything (docs/server-rendering.md "The click").
  pressMapBuffer = ""
  try:
    if host.scene.isNil or frameConfig.isNil:
      return pressMapBuffer.cstring
    # The board's flip is not the plane's to undo: as before, rotation alone.
    for entry in panelPressMap(host.scene, frameConfig.width, frameConfig.height, boardRotate, "",
        PressMapMaxEntries):
      if pressMapBuffer.len > 0:
        pressMapBuffer.add ';'
      if not entry.taken:
        pressMapBuffer.add '!'
      pressMapBuffer.add &"{entry.x0},{entry.y0},{entry.x1},{entry.y1}"
  except Exception:
    pressMapBuffer = ""
  pressMapBuffer.cstring

proc frameos_wasm_tones(): cstring {.exportc, cdecl.} =
  ## The notes a scene asked `frameos.tone()` for since the last call,
  ## "hz:ms,..." with 0 Hz a rest (tones.normalizeTones), and "" when none:
  ## read once after every render or event, they are forgotten here. A plane
  ## sends them as `X-FrameOS-Tone` and the board plays them; the browser
  ## preview plays them itself (docs/tones.md).
  tonesBuffer = pendingTones
  pendingTones = ""
  tonesBuffer.cstring

# ------------------------------------------------------------- the sound

# The page plays what `frameos.audio` plays (docs/audio.md "The browser";
# sound_remote.nim): the runtime keeps the sources, their keys, levels, stop
# times and what each says, and hands the page each one as plain values;
# the page says how each goes and what it heard. Off until the page says
# it plays: a plane's render, the AI's render check and a test never turn
# it on, and there `frameos.audio` answers "No sound here".

var
  soundSent: string
  soundBuffer: string
  soundRate: int

proc mediaRefusal(url: string): string {.nimcall, gcsafe.} =
  ## Why the page may not play `url`, in words a scene can show; "" it may
  ## (frameos_library.js: the rules its requests keep, with no proxy).
  {.cast(gcsafe).}:
    var words = newString(400)
    discard jsMediaRefusal(url.cstring, words.cstring, words.len.cint)
    words.setLen(words.cstring.len)
    words

proc frameos_wasm_set_sound(rate: cint) {.exportc, cdecl.} =
  ## The page plays sound, mixing at `rate` frames a second (its
  ## AudioContext's, or 48000 until it has one); 0: it does not (any more),
  ## and every sound fails.
  if rate > 0:
    browserSoundRefusal = mediaRefusal
    remoteSoundStart(rate.int)
  else:
    remoteSoundStop()
  soundRate = max(rate.int, 0)
  soundSent = ""

proc frameos_wasm_sound(): cstring {.exportc, cdecl.} =
  ## What the page plays now and what it listens for, as JSON `{plays,
  ## records}` (sound_remote.remotePlays: `[{id, key, src, start, loop,
  ## paused, analyse, gain, preamp, bands, left, right}]`;
  ## sound_remote.remoteRecords: `[{id, rate, channels, paused}]`), when it
  ## is not what the last call said; "" when it is. A `src` that does not
  ## start with a scheme is a file of the runtime's: the worker hands the
  ## page its bytes. Ask after every render and event, and at every report
  ## of the page's.
  soundBuffer = ""
  try:
    let plays = $(%*{"plays": remotePlays(int64(epochTime() * 1000)), "records": remoteRecords()})
    if plays != soundSent:
      soundSent = plays
      soundBuffer = plays
  except Exception:
    discard
  soundBuffer.cstring

proc frameos_wasm_sound_report(report: cstring): bool {.exportc, cdecl.} =
  ## How each source goes, as the page says it (sound_remote.remoteHeard:
  ## `{rate, waiting, microphone: {present, name}, players: [{id, state,
  ## time, duration, error, note, meta}], records: [{id, opened, error}]}`).
  ## True when the frame's inputs moved: the page reports its microphone
  ## after the first render, and a scene that read none renders again.
  try:
    let parsed = parseJson($report)
    let rate = parsed{"rate"}
    if remoteSoundOn() and not rate.isNil and rate.kind == JInt and rate.getInt() > 0 and
        rate.getInt() != soundRate:
      soundRate = rate.getInt()
      remoteSoundStart(soundRate)
    result = remoteHeard(parsed)
  except Exception:
    discard

proc frameos_wasm_sound_samples(id: cuint, frames: ptr int16, count: cint) {.exportc, cdecl.} =
  ## What the page heard of one source lately, `count` stereo frames of s16
  ## at its rate: what its bars, wave and peaks are worked out from here.
  remoteSamples(id.uint32, frames, count.int)

proc frameos_wasm_record_samples(id: cuint, frames: ptr int16, count: cint) {.exportc, cdecl.} =
  ## What the page's microphone heard for a recording, `count` frames of s16
  ## at the recording's rate and channels: into its file.
  remoteRecorded(id.uint32, frames, count.int)

# ------------------------------------------------------------- the cursor

proc frameos_wasm_cursor(): cstring {.exportc, cdecl.} =
  ## The mouse cursor's shape where the page's pointer last was, as CSS names
  ## it ("default", "pointer", "nwse-resize", ...): what the UI there asks for
  ## with its `cursor-*` classes as the last render drew it, through the
  ## layout and its windows (interpreter.cursorShapeAt, docs/jsx-ui.md "The
  ## mouse cursor"). The page shows it as its own cursor, or draws the frame's
  ## picture of it (frameos_wasm_cursor_sprite) while the frame's cursor is on.
  cursorBuffer = $csArrow
  try:
    if not host.scene.isNil and not host.events.isNil:
      let state = host.events.inputState
      cursorBuffer = $cursorShapeAt(host.scene, state.cursorX, state.cursorY)
  except Exception:
    cursorBuffer = $csArrow
  cursorBuffer.cstring

proc frameos_wasm_cursor_sprite(shape: cstring): cstring {.exportc, cdecl.} =
  ## The frame's picture of the cursor `shape` (a CSS name, as
  ## frameos_wasm_cursor says it), as a Linux frame of this size draws it on
  ## its panel (frameos/cursor_sprite.nim): `{width, height, hotX, hotY,
  ## pixels, scale, hideMs}`, `pixels` a row after the other ('.' clear, 'X'
  ## black, 'o' white) and `scale` the panel pixels a sprite pixel takes; the
  ## cursor hides `hideMs` after the mouse last moved, as on the frame. "" for
  ## a shape with no picture ("none") or a name it does not know.
  cursorSpriteBuffer = ""
  try:
    var found = false
    var picked = csArrow
    for candidate in CursorShape:
      if $candidate == $shape:
        picked = candidate
        found = true
    if found and picked != csNone:
      let picture = cursorPicture(picked)
      let (width, height) = if not lastImage.isNil: (lastImage.width, lastImage.height)
        elif not frameConfig.isNil: (frameConfig.width, frameConfig.height)
        else: (0, 0)
      let scale = cursorScale(MarkView(panelWidth: int32(width), panelHeight: int32(height)))
      cursorSpriteBuffer = $(%*{"width": picture.width, "height": picture.height, "hotX": picture.hotX,
        "hotY": picture.hotY, "pixels": picture.pixels, "scale": scale, "hideMs": CursorHideMs})
  except Exception:
    cursorSpriteBuffer = ""
  cursorSpriteBuffer.cstring

proc frameos_wasm_select_scene(sceneId: cstring): bool {.exportc, cdecl.} =
  try:
    result = selectSceneById($sceneId)
    # Selected by name from outside: a built-in one is where the plane left
    # it (frameos_wasm_set_scene_state may come before or after this).
    if result and isBuiltInScene($sceneId):
      builtInToRestore = $sceneId
  except Exception as e:
    setLastError("selectScene failed: " & e.msg)
    result = false

# ---------------------------------------------------------------- rendering

var renderedThisProcess = false

proc frameos_wasm_render_guarded(): cint {.importc: "frameos_wasm_render", cdecl.}
  ## The render behind tools/wasm/fos_wasm_mem.c's out-of-memory guard.

proc frameos_wasm_recover_impl() {.exportc, cdecl.} =
  ## After a simulated out-of-memory abort of the render below
  ## (tools/wasm/fos_wasm_mem.c), as embedded_runtime does after a real one.
  discard host.recoverAbortedRun()

proc frameos_wasm_render_impl(): cint {.exportc, cdecl.} =
  ## Render the current scene into an RGBA buffer owned by Nim; read it via
  ## frameos_wasm_buffer/_buffer_len/_width/_height. Returns 0 on success,
  ## 1 when the render produced an error frame, 2 when nothing could render.
  ##
  ## Called through `frameos_wasm_render` in tools/wasm/fos_wasm_mem.c, which
  ## wraps it in the setjmp guard that catches a simulated out-of-memory and
  ## returns 3. Without a simulated memory limit the guard is a direct call.
  host.renderRequested = false
  renderedThisProcess = true
  try:
    applyStorePreviewChange()
    refreshDecodeBudget()
    restoreAsLeft()
    if not host.lockedOnOwnScene() and not host.ensureScene():
      setLastError("no scene selected")
      return 2
    # Log like the device's runner does, so the preview's runtime log shows
    # each render happening even when cached apps return an identical image.
    log($(%*{"event": "render:scene", "width": frameConfig.width, "height": frameConfig.height}))
    let renderStarted = epochTime()
    # Running as an ESP32: the persistent canvas goes in with the event, as on
    # the device; the interpreter's "render" handler owes it the background.
    let canvas = previewCanvas()
    let context = ExecutionContext(
      scene: host.scene,
      event: "render",
      payload: %*{},
      image: canvas,
      hasImage: not canvas.isNil,
      loopIndex: 0,
      loopKey: ".",
      nextSleep: -1
    )
    # Renders, then delivers what the render (and an `init` or `open` before
    # it) dispatched. A `render` dispatched from inside a render is dropped by
    # the interpreter, so this does not loop the preview; one that a handler
    # dispatched is one more pass, as on a frame. A scene whose `<img>`
    # pictures came since the render that left them runs again, in a window
    # of a desktop too (js_async.nim `wasmPicturesCame`).
    wasmPicturesCame()
    motionFramesAsked = false
    let image = host.renderScene(context)
    if image.isNil:
      setLastError("render returned no image")
      return 2
    lastImage = image
    lastNextSleep = context.nextSleep
    log($(%*{
      "event": "render:done",
      "sceneId": if host.sceneId.isSome: host.sceneId.get().string else: "",
      "ms": round((epochTime() - renderStarted) * 1000, 3)
    }))
    0
  except Exception as e:
    setLastError("render failed: " & e.msg)
    try:
      # Into the persistent canvas, as the device does: a fresh full-frame
      # image is the allocation a frame with its canvas held cannot afford.
      # Made here when the failure came before it (a scene that cannot be
      # built fails in `ensureScene`): the device holds its canvas from boot,
      # and a 1872x1404 RGBX error frame (10.5 MB) left the next scene no
      # room under the reTerminal E1003's ceiling (the UX bench, 2026-11-27).
      let canvas = previewCanvas()
      if not canvas.isNil:
        canvas.renderErrorInto(canvas.width, canvas.height, "Render failed: " & e.msg)
        lastImage = canvas
      else:
        lastImage = renderError(frameConfig.width, frameConfig.height, "Render failed: " & e.msg)
      1
    except CatchableError:
      lastImage = nil
      2

proc markedPicture(): bool =
  ## While anything hears (a recording), the page's picture carries the
  ## recording mark (docs/audio.md "Privacy"): drawn on the copy the page
  ## gets, never into the canvas, which a board keeps between renders.
  not lastImage.isNil and recording()

proc frameos_wasm_buffer(): pointer {.exportc, cdecl.} =
  ## The last frame as RGBA, width * height * 4 bytes: an RGBX image's own
  ## pixels, a 565 or luma canvas expanded into `rgbaOut` (opaque), and a
  ## picture with the recording mark copied there first.
  if lastImage.isNil or lastImage.width <= 0 or lastImage.height <= 0:
    return nil
  let marked = markedPicture()
  if lastImage.format == pfRgbx and not marked:
    if lastImage.dataLen == 0 or not lastImage.isContiguous:
      return nil
    return addr lastImage.data[0]
  let pixels = lastImage.width * lastImage.height
  if rgbaOut.isNil or rgbaOutPixels != pixels:
    if not rgbaOut.isNil:
      cFree(rgbaOut)
    rgbaOut = cast[ptr UncheckedArray[ColorRGBX]](cMalloc(csize_t(pixels * 4)))
    rgbaOutPixels = if rgbaOut.isNil: 0 else: pixels
    if rgbaOut.isNil:
      return nil
  for y in 0 ..< lastImage.height:
    let row = y * lastImage.width
    for x in 0 ..< lastImage.width:
      rgbaOut[row + x] = lastImage.unsafe[x, y]
  if marked:
    try:
      newImageOver(lastImage.width, lastImage.height, rgbaOut).paintRecordingMark(
        panelIsRound(if frameConfig.isNil: "" else: frameConfig.device))
    except CatchableError:
      discard
  rgbaOut

proc frameos_wasm_buffer_len(): cint {.exportc, cdecl.} =
  if lastImage.isNil: 0.cint
  elif lastImage.format == pfRgbx and not markedPicture(): (lastImage.dataLen * 4).cint
  else: (lastImage.width * lastImage.height * 4).cint

proc frameos_wasm_pack_panel(rotate: cint): cint {.exportc, cdecl.} =
  ## The last frame as the panel's own bytes, by the packer a frame runs
  ## (palette_pack.nim), turned clockwise by `rotate`: how many bytes there are
  ## at `frameos_wasm_packed`. 0 where the plane packs it itself: FrameOS
  ## Neutral (every plane has it), and a panel that is not of color inks. So
  ## FrameOS Warm is in no plane's code (docs/asset-color-profiles.md).
  if not ditherIsWarm() or panelInks.len == 0 or lastImage.isNil or rotate notin [0.cint, 90, 180, 270]:
    return 0
  try:
    var picture = lastImage
    if markedPicture():
      if frameos_wasm_buffer().isNil: return 0
      picture = newImageOver(lastImage.width, lastImage.height, rgbaOut)
    let
      turned = rotate in [90.cint, 270]
      width = if turned: picture.height else: picture.width
      height = if turned: picture.width else: picture.height
      bytes = paletteRowBytes(width, panelInks.len) * height
    if not packedOut.isNil: cFree(packedOut)
    packedOut = cast[ptr UncheckedArray[uint8]](cMalloc(csize_t(bytes)))
    if not packedOut.isNil and picture.packPalette(packedOut, bytes, activePalette(panelInks), width, height, rotate.int):
      return bytes.cint
  except CatchableError as e:
    setLastError("packPanel failed: " & e.msg)
  0

proc frameos_wasm_packed(): pointer {.exportc, cdecl.} = packedOut

proc frameos_wasm_width(): cint {.exportc, cdecl.} =
  if lastImage.isNil: 0.cint else: lastImage.width.cint

proc frameos_wasm_height(): cint {.exportc, cdecl.} =
  if lastImage.isNil: 0.cint else: lastImage.height.cint

# ------------------------------------------------------------------- events

proc frameos_wasm_event(eventName: cstring, payloadJson: cstring): bool {.exportc, cdecl.} =
  ## Dispatch an event ("setSceneState", "button", custom events, ...) into
  ## the current scene, exactly like the backend does over the frame API.
  try:
    let payload =
      if payloadJson == nil or ($payloadJson).len == 0:
        %*{}
      else:
        parseJson($payloadJson)
    # Everything the page sends is the `preview` origin; what that may say is
    # the contract's (docs/events-contract.json).
    if eventPolicy($eventName).device notin {edPointer, edKeyboard}:
      jsEventHook(eventName, ($payload).cstring)
    restoreAsLeft()
    host.send(eoPreview, $eventName, payload)
  except Exception as e:
    setLastError("event " & $eventName & " failed: " & e.msg)
    false

proc frameos_wasm_device_input(inputJson: cstring): cint {.exportc, cdecl.} =
  ## What a thin client's scene would have heard since its last pull, relayed
  ## with the render pull it asked for (frameos/relayed_input.nim): the
  ## Pico's button edges, as its own driver's `gpio`, then an ESP32's events
  ## (`gpio` and pointer events from its driver, its schedule's entries, its
  ## HTTP API's), each from the origin it came from, so the dispatcher's
  ## origin rules and event maps decide as on the board
  ## (docs/server-rendering.md, "Keys, touch and the schedule"). Then time
  ## passes to now, so a tap whose double-press window closed on the board
  ## is a `press` before the render. Returns how many were delivered, -1 when
  ## the input was unreadable.
  try:
    let events = relayedEvents(parseJson($inputJson), getMonoTime().ticks div 1_000_000)
    restoreAsLeft()
    # A tap lands on what the glass shows: a UI's clickable regions and its
    # handlers are the last render's (ui/events.nim), and a plane renders in
    # a fresh process that has drawn nothing yet. So a pull carrying pointer
    # events draws the scene once first and throws that picture away (found
    # on the bench: a tap on the scene switcher's tile did nothing). Keys and
    # the frame's buttons reach the UI the same way, through its ring of
    # elements (docs/jsx-ui.md "Keys"): a Next or an Action press relayed into
    # a fresh process found no ring and did nothing.
    if not renderedThisProcess:
      for event in events:
        if eventPolicy(event.name).device in {edPointer, edKeyboard, edButton}:
          discard frameos_wasm_render_guarded()
          break
    for event in events:
      discard host.send(event.origin, event.name, event.payload)
    discard host.tick()
    events.len.cint
  except Exception as e:
    setLastError("device input failed: " & e.msg)
    -1

proc frameos_wasm_control_event(origin: cstring, eventName: cstring, payloadJson: cstring): bool {.exportc, cdecl.} =
  ## An event a control plane sent a thin client (a custom event from the
  ## workspace), held for its render pull and delivered here before the
  ## render, as the frame's own HTTP API or hub would have. From `http:admin`
  ## or `cloud` only, so the contract's origin rules still decide (the cloud
  ## may fire a custom event only where the scene declared it). False when it
  ## came to nothing.
  try:
    let source =
      case $origin
      of $eoHttpAdmin: eoHttpAdmin
      of $eoCloud: eoCloud
      else:
        setLastError("control event from " & $origin & ", which is not a control plane")
        return false
    let payload =
      if payloadJson == nil or ($payloadJson).len == 0:
        %*{}
      else:
        parseJson($payloadJson)
    restoreAsLeft()
    host.send(source, $eventName, payload)
  except Exception as e:
    setLastError("control event " & $eventName & " failed: " & e.msg)
    false

proc frameos_wasm_tick(): bool {.exportc, cdecl.} =
  ## Time passing with nothing sent — the worker calls this while a pointer or
  ## a button is held or a button press waits for a possible second one, so a
  ## long press is delivered while the finger is still down, as on a frame. True when it made an event; ask frameos_wasm_render_requested.
  try:
    applyStorePreviewChange()
    restoreAsLeft()
    host.tick()
  except Exception as e:
    setLastError("tick failed: " & e.msg)
    false

proc frameos_wasm_pointers_down(): cint {.exportc, cdecl.} =
  ## How much input the runtime is still timing: pointers held, GPIO buttons
  ## held, button presses waiting out their double-press window, and a UI's
  ## timer (a key's light, a held key: ui/events.nim). The
  ## worker ticks while any is, so a long press lands while the finger is
  ## down and a `press` once its window closes.
  if host.events.isNil: 0.cint
  else: (host.events.inputState.pointersDown + host.events.inputState.buttonsBusy +
    (if uiTimersPending(): 1 else: 0)).cint

proc frameos_wasm_render_requested(): bool {.exportc, cdecl.} =
  host.renderRequested

# ------------------------------------------------------------------- status

proc frameos_wasm_next_sleep(): cdouble {.exportc, cdecl.} =
  ## Seconds the scene asked to sleep before the next render
  ## (logic/nextSleepDuration); -1 when the scene didn't override it.
  lastNextSleep.cdouble

proc frameos_wasm_scene_interval(): cdouble {.exportc, cdecl.} =
  ## A UI with motion under way asks for a frame's interval while it lasts
  ## (docs/jsx-ui.md "Motion"), as on an ESP32 (embedded_runtime.nim).
  var interval = 0.0
  if not host.scene.isNil and host.scene.refreshInterval > 0:
    interval = host.scene.refreshInterval
  elif not host.exported.isNil and host.exported.refreshInterval > 0:
    interval = host.exported.refreshInterval
  if motionFramesAsked and (interval <= 0 or interval > MotionFrameSeconds):
    interval = MotionFrameSeconds
  interval.cdouble

var uiElementsBuffer: string

proc frameos_wasm_ui_elements(): cstring {.exportc, cdecl.} =
  ## Every UI element of the last render, whole and as it shows
  ## (ui/events.uiElementsReport), as JSON: for tools/ux-bench to ask whether
  ## every element is on the screen.
  try:
    uiElementsBuffer = $uiElementsReport()
  except Exception:
    uiElementsBuffer = "[]"
  uiElementsBuffer.cstring

var uiTextsBuffer: string

proc frameos_wasm_note_texts(on: bool) {.exportc, cdecl.} =
  ## Record every text each layout sets from now on (layout.textsSeenOn), for
  ## frameos_wasm_ui_texts. Off by default: the preview never pays for it.
  textsSeenOn = on

proc frameos_wasm_ui_texts(): cstring {.exportc, cdecl.} =
  ## Every text of every UI's last layout (ui/events.uiTextsReport) as JSON,
  ## while frameos_wasm_note_texts is on: for tools/ux-bench to ask whether
  ## each text is whole, on the screen, big enough and clear of the others.
  try:
    uiTextsBuffer = $uiTextsReport()
  except Exception:
    uiTextsBuffer = "[]"
  uiTextsBuffer.cstring

proc frameos_wasm_scene_info(): cstring {.exportc, cdecl.} =
  let scenes = getInterpretedScenes()
  var sceneItems = newJArray()
  for sceneId, exported in scenes:
    sceneItems.add(%*{
      "id": sceneId.string,
      "name": if exported.name.len > 0: exported.name else: sceneId.string,
      "refreshInterval": exported.refreshInterval,
    })
  sceneInfoBuffer = $(%*{
    "loaded": scenesLoadedCount,
    "currentSceneId": if host.sceneId.isSome: host.sceneId.get().string else: "",
    "currentSceneName": currentSceneName(),
    "defaultSceneId": if defaultSceneId.isSome: defaultSceneId.get().string else: "",
    "renderRequested": host.renderRequested,
    "scenes": sceneItems,
  })
  sceneInfoBuffer.cstring

proc frameos_wasm_scene_state(): cstring {.exportc, cdecl.} =
  if host.scene.isNil or host.scene.state.isNil or host.scene.state.kind != JObject:
    sceneStateBuffer = "{}"
  else:
    sceneStateBuffer = $host.scene.state
  sceneStateBuffer.cstring

proc frameos_wasm_last_error(): cstring {.exportc, cdecl.} =
  lastErrorBuffer.cstring

proc frameos_wasm_run_app_tests(appJson: cstring, testFile: cstring): cstring {.exportc, cdecl.} =
  ## Run one test file of a JavaScript app (`appJson`: the app as a scene
  ## carries it, or just `{"sources": {...}}`) in this runtime's interpreter
  ## and return the report (js_runtime/app_tests.nim) as JSON. Needs
  ## frameos_wasm_init first, for the frame the tests see.
  try:
    let app = parseJson($appJson)
    let sources = if app.kind == JObject and app.hasKey("sources"): app["sources"] else: app
    appTestsBuffer = $runJsAppTests(sources, $testFile, frameConfig)
  except Exception as e:
    appTestsBuffer = $(%*{"ok": false, "error": "could not run the tests: " & e.msg,
      "counts": {"passed": 0, "failed": 0, "skipped": 0, "total": 0}, "durationMs": 0, "children": [], "logs": []})
  appTestsBuffer.cstring

# The frame's clipboard (docs/jsx-ui.md "Selecting, copying and pasting"),
# for a page with a real one: the preview worker hands a Copy or a Cut on to
# the browser when the count of changes moves, and the browser's text to the
# frame before a paste.
proc frameos_wasm_clipboard(): cstring {.exportc, cdecl.} =
  clipboardBuffer = uiClipboard()
  clipboardBuffer.cstring

proc frameos_wasm_clipboard_changes(): cint {.exportc, cdecl.} =
  cint(uiClipboardChanges() and 0x3fffffff)

proc frameos_wasm_set_clipboard(text: cstring) {.exportc, cdecl.} =
  setUiClipboard($text)

# The FrameOS version this runtime was built from, in the same published form
# a frame reports ("2026.9.0", no build hash) — so a preview can say which
# interpreter it renders with, and whether that is the firmware the frame
# actually runs. Baked at build time (-d:frameosVersion, from versions.json).
proc frameos_wasm_version(): cstring {.exportc, cdecl.} =
  versionBuffer = publishedFrameOSVersion(compiledFrameOSVersion())
  versionBuffer.cstring

# ---------------------------------------------------------------- keep alive
# Nim/ARC emits destructor calls for every module-level global at the end of
# the main module's top-level code — the moment main() returns, all global
# tables (scene registries, asset tables, ...) are freed, while MODULARIZE
# keeps the wasm instance callable. Exiting through emscripten's live-runtime
# unwind skips that epilogue entirely and keeps the runtime alive for the
# exported frameos_wasm_* calls.
proc emscripten_exit_with_live_runtime() {.importc, header: "<emscripten.h>", noreturn.}
emscripten_exit_with_live_runtime()
