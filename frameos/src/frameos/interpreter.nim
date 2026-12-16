import frameos/types
import frameos/values
import frameos/spool
from frameos/apps as frameos_apps import spoolDir, renderWidth, renderHeight
from frameos/utils/image import renderError, renderErrorInto, spillImageToSpool, materializeImageSpool, scaleAndDrawImage,
  renderSvgIntoTarget
from frameos/utils/memory import renderMemoryInUse, availableRenderBytes,
  availableRenderHeadroomBytes, runsAsEmbedded, roomForImage, imageBytes
when defined(testing):
  from frameos/utils/memory import availableRenderBytesOverride
when defined(memProbe): import frameos/utils/memory
import frameos/js_runtime/app_runtime
import frameos/js_runtime/runtime
import frameos/js_runtime/burrito
import frameos/scene_compiler
import frameos/scene_app
import frameos/cache_key
import frameos/retired_apps
import frameos/channels
import frameos/js_runtime/run_budget
import frameos/node_config
import frameos/event_log
import frameos/events
import frameos/planner
import frameos/refresh_interval
import frameos/render_scale
import frameos/full_screen
import frameos/scene_background
import frameos/runtime_diagnostics
import frameos/render_probe
import std/monotimes
import frameos/scene_rhythm
import frameos/layout_choice
import frameos/scene_icon
import frameos/ui/events as ui_events
from frameos/ui/layout import frameKeyboard, KeyboardDock
from frameos/ui/keyboard import keyboardHeight, keyboardBox
from frameos/panel_shape import panelIsRound
import frameos/cursor_shape
export cursor_shape
from frameos/ui/theme import themeSource
import frameos/utils/canvas_log
from frameos/utils/svg_frames import takePanelRegion, restorePanelRegion, forgetPanelRegions
import frameos/events_gen
import std/hashes
from frameos/utils/app_images import paintPendingBackground
from frameos/utils/place_image import placeImage
import tables, json, os, zippy, chroma, pixie, jsony, sequtils, options, strutils, times, math
import frameos/utils/json_depth
when not defined(frameosNoGraph):
  import apps/apps # the built-in Nim apps: a graph's alone (GraphRuntime, below)

# What a scene's dispatch node may not reach is the contract's: every event
# whose `origins` (docs/events-contract.json) does not list "scene".

const GraphRuntime* = not defined(frameosNoGraph)
  ## Whether this build runs scenes of nodes. Without it (`-d:frameosNoGraph`,
  ## docs/greenfield.md step 1.7) a scene is an app (`"app": "<key>"`,
  ## docs/scene-apps.md) or it does not start: the compiler, the program and
  ## its natives, the node cache, the image planner and every built-in Nim
  ## app are in no such build, because nothing in it calls them. The few
  ## calls into the graph below are the only places that say so; no
  ## definition is fenced, so the two builds cannot drift apart in a proc.

when GraphRuntime:
  var graphInterpreter* = not defined(frameosEmbedded) and getEnv("FRAMEOS_GRAPH_JS") == "1"
    ## Scenes of nodes run on the graph interpreter (docs/graph-interpreter.md),
    ## not as a compiled program on the Nim apps. Both are in the runtime while
    ## one is held to the other: read when a scene starts.
else:
  const graphInterpreter* = true

const NoGraphError = "this FrameOS runs only scenes that are one app (no node graph)"

var eventListenersRun* {.threadvar.}: int
  ## Counts every event listener a run has started. Nothing in the runtime
  ## reads it any more (the render rule is the dispatcher's, and looks at scene
  ## state); the event fixtures do, to say how many listeners an event reached.

const TRACING = false
const EmbeddedMaxCachedImageBytes = 1024 * 1024

when defined(testing):
  var cachedImageMemoryLimitOverride* = 0
    ## Lets host tests exercise the embedded cache-image tiers (the disk spill
    ## and the live-canvas upgrade) without an embedded build.

proc cachedImageMemoryLimit(): int =
  ## Above this many bytes the node cache does not hold an image in memory: it
  ## goes to the disk tier instead, or is not stored at all when there is no
  ## disk to take it. 0 means no limit, which is the host behavior — a host
  ## can afford to keep what it cached.
  ##
  ## The editor's preview running as an ESP32 takes the device's limit too.
  ## It used to keep a host's, so a cached producer on a 1600x1200 frame was
  ## always handed a canvas-sized scratch: 7.68 MB the device never allocates
  ## (past this limit with no room for one it decodes into the live canvas),
  ## and the preview ran out of memory where the frame renders.
  when defined(testing):
    if cachedImageMemoryLimitOverride > 0:
      return cachedImageMemoryLimitOverride
  if runsAsEmbedded():
    EmbeddedMaxCachedImageBytes
  else:
    0

const FlowAppsSettlingBackground = ["render/svg", "render/split"]
  ## Flow apps that settle the scene background still owed themselves (paint
  ## it before their first paint, or waive it when that paint covers the
  ## canvas), so it is not painted ahead of them. render/svg: a full-canvas
  ## background rect is how most SVG scenes begin, and the canvas was filled
  ## twice per render; on an LCD it also repaints only what changed
  ## (utils/svg_frames.nim), which a fill ahead of it would have wiped.

proc aliasesCanvas(image: Image, context: ExecutionContext): bool =
  ## Whether `image` addresses the live canvas's pixels (the canvas or a view
  ## of it, in any format): never a value the node cache may keep, whatever
  ## its size. A hit would hand the next pass its own canvas as the "photo",
  ## since overwritten: a localImage error frame drawn into the canvas was
  ## kept under the 1 MB limit, and render/zoomPan zoomed the canvas into
  ## itself, then (refusing that, #797) left the frame black (2026-11-15).
  not image.isNil and image.width > 0 and image.height > 0 and
    context != nil and context.hasImage and not context.image.isNil and
    image.bufferPointer == context.image.bufferPointer

proc affordsKeeping(image: Image, memoryLimit: int, context: ExecutionContext): bool =
  ## An image over the memory cache's limit is still kept while the frame
  ## affords it easily: with it held (it is allocated already), render
  ## headroom stays at or above that limit, room for as much again as the
  ## memory tier holds of its own accord. A slideshow's photo under an
  ## animation (render/zoomPan at 24 fps) is a cached producer's output every
  ## frame, and refused here every frame decoded it again: 6 s a frame on the
  ## SenseCAP Indicator (2026-10-25). The bar was 2 MB of headroom at first,
  ## and that board's 1 MB photo left 2.03 MB: for the first minute after a
  ## boot a few KB of TLS buffers put it under, and the slideshow decoded at
  ## 0.2 fps until they went (2026-10-26). The live canvas is never kept
  ## (aliasesCanvas, cacheStore).
  when defined(testing):
    # A host's headroom is its own RAM; a test says what the frame has.
    availableRenderBytesOverride >= memoryLimit
  else:
    availableRenderHeadroomBytes() >= memoryLimit

const KeptBoundedImageFloorBytes = 512 * 1024
  ## Render headroom a bounded image (keepsBoundedImage) must leave, held.

proc keepsBoundedImage(image: Image, nodeId: NodeId, context: ExecutionContext): bool =
  ## An image its producer decoded to the consumer's bounds this pass
  ## (`takeDecodeBounds`, the requestedBounds protocol) is kept whatever the
  ## memory cache's limit. It is the useful resolution and no more (a
  ## render/zoomPan at 1.45x on a 480x480 panel: 696 px on the short side),
  ## and a miss would only allocate the same pixels again, with the decode's
  ## intermediates on top: holding it never raises the render's peak. Not
  ## keeping it is what ran "Slideshow with motion" at 0.5 fps on the SenseCAP
  ## Indicator: every 42 ms frame decoded the photo again, 2.2 s each
  ## (2026-11-15). The floor leaves the frame's other tasks some room; the
  ## stale photo goes before the next one is decoded (cacheLookup).
  if context.isNil or nodeId == 0.NodeId or context.decodeBoundsClaimedBy != nodeId:
    return false
  let (boundWidth, boundHeight) = (context.decodeBoundsClaimedWidth,
    context.decodeBoundsClaimedHeight)
  if boundWidth <= 0 or boundHeight <= 0:
    return false
  # Cover-sized at most: one axis within the box (boundedDecodeDims).
  if image.width > boundWidth and image.height > boundHeight:
    return false
  if aliasesCanvas(image, context):
    return false
  when defined(testing):
    availableRenderBytesOverride >= KeptBoundedImageFloorBytes
  else:
    availableRenderHeadroomBytes() >= KeptBoundedImageFloorBytes

when defined(testing):
  proc keepsBoundedImageForTest*(image: Image, nodeId: NodeId, context: ExecutionContext): bool =
    keepsBoundedImage(image, nodeId, context)

var imageSpillDisabled = false
  ## Latched on the first failed spill write, so a full or vanished card is
  ## probed once instead of on every render. Reset when scenes reload.

proc imageSpillRefusalReason(frameConfig: FrameConfig, scratchBytes: int): string =
  ## Whether an over-limit cached producer should still get an owned scratch,
  ## because the disk tier can store what the memory cache would refuse — and
  ## when not, *why* not, because "why is this scene re-downloading every
  ## render" must be a log line, not an archaeology project (the same rule
  ## the planner's refusals follow). Two conditions: somewhere to write, and
  ## room to live — the scratch is PSRAM held for the whole render next to
  ## the canvas and the producer's decode intermediates, so demand an equal
  ## share of headroom beyond the scratch itself. Returns "" when the disk
  ## tier can take the value.
  if imageSpillDisabled:
    return "spill disabled after an earlier storage failure"
  let contiguous = availableRenderBytes()
  if contiguous <= 0:
    return "available render memory unknown"
  if contiguous < scratchBytes:
    # The scratch is one allocation; it needs one block.
    return "largest free block " & $(contiguous div 1024) &
      "K cannot hold the " & $(scratchBytes div 1024) & "K scratch"
  let headroom = availableRenderHeadroomBytes()
  if headroom < 2 * scratchBytes:
    # The scratch lives next to the canvas and the producer's decode
    # intermediates for the whole render; those pieces need not be
    # contiguous, so this is a total-free question, not a block question —
    # the bench frame keeps ~1.7MB blocks inside 5MB free, and asking the
    # block answer here refused every spill the board could afford.
    return "headroom " & $(headroom div 1024) & "K is under 2x the " &
      $(scratchBytes div 1024) & "K scratch"
  if spoolScratchDir(spoolDir(frameConfig)).len == 0:
    return "no writable spill storage"
  ""

proc trySpillCachedImage(scene: InterpretedFrameScene, nodeId: NodeId,
    image: Image, context: ExecutionContext): ImageSpool =
  ## The store side of the cache's disk tier. Returns nil whenever spilling
  ## would be unsafe or storage will not take it — every nil means "store
  ## nothing", which is yesterday's behavior.
  ##
  ## The safety rule: only pixels the producer alone wrote may be snapshotted.
  ## An owned scratch or a self-allocated image is exactly the value a memory
  ## cache would have held, so the file is pixel-exact by construction. The
  ## live canvas is not: a contain fit leaves the margins holding whatever
  ## rendered before the producer this pass, and a compositing producer (JS,
  ## SVG) blends over the same — baking either into the cache would replay a
  ## stale background over later renders.
  ## "skipped", not an error: nothing failed, the cache simply holds nothing
  ## for this value. Logged only when the reason is worth a look; the canvas
  ## alias below is the by-design case for every scene that draws one image
  ## straight onto the canvas, so it fires on nearly every render and used to
  ## read like a failure in the logs ("imageSpill:refused", 2026-10-12).
  ## One way out: a refusal names its `reason` and leaves `spill`, and the
  ## strings live out here, so leaving destroys nothing (a `return` per
  ## refusal destroyed all of them again, docs/esp32-image-size.md).
  var
    reason, dir, shortfall: string
    debugOnly = false
    bytes = 0
  block spill:
    if imageSpillDisabled:
      reason = "spill disabled after an earlier storage failure"
      break spill
    if aliasesCanvas(image, context):
      reason = "value aliases the live canvas"
      debugOnly = true
      break spill
    # The disk tier exists for canvas-shaped values. A native-resolution decode
    # that some unfused shape materialized (tens of MB) would cost a huge write
    # on every miss and could never be read back under the render budget anyway.
    bytes = image.byteSize
    var cap = 4 * cachedImageMemoryLimit()
    if context != nil and context.hasImage and not context.image.isNil:
      # The disk tier stores RGBX rows whatever the canvas format, so the cap
      # is the canvas's pixel count at 4 bytes, not its own byte size.
      cap = max(cap, context.image.width * context.image.height * 4)
    if bytes > cap:
      reason = $(bytes div 1024) & "K is over the " & $(cap div 1024) & "K spill cap"
      break spill
    # Room on the storage, with its own reason: this is the everyday answer on
    # the ESP32's generic 8 MB layout (a 1 MB state partition, no SD card) and
    # it must neither disable the tier — free space comes and goes — nor read
    # as a storage failure.
    dir = spoolScratchDir(spoolDir(scene.frameConfig))
    if dir.len == 0:
      reason = "no writable spill storage"
      break spill
    shortfall = spoolHeadroomShortfall(dir, image.width * image.height * 4)
    if shortfall.len > 0:
      reason = shortfall
      break spill
    result = spillImageToSpool(image, "node" & $nodeId.int & "-cache.rgbx",
      spoolDir(scene.frameConfig))
    if result.isNil:
      imageSpillDisabled = true
      reason = "storage write failed; disk tier disabled until scenes reload"
  if reason.len > 0:
    if not debugOnly or scene.frameConfig.debug:
      scene.logger.log(%*{
        "event": "interpreter:cache:imageSpill:skipped",
        "sceneId": scene.id.string,
        "nodeId": nodeId.int,
        "reason": reason
      })
    return nil
  scene.logger.log(%*{
    "event": "interpreter:cache:imageSpill",
    "sceneId": scene.id.string,
    "nodeId": nodeId.int,
    "bytes": bytes,
    "path": result.path()
  })

when not defined(frameosEmbedded):
  var
    sceneInitDepth {.threadvar.}: int
    sceneFilesText {.threadvar.}: tuple[path, text: string]
      ## While a scene instance is made (init): the JSON file its apps read
      ## their files from, read and inflated once.

proc appSourcesInJson*(text, sceneId, keyword: string): JsonNode
var sceneFileReader*: proc (sceneId: SceneId): string {.nimcall, gcsafe.}
  ## The host's text of a scene (sfHost); "" for none. An ESP32's slot file
  ## (embedded_runtime.nim, from the slot cache when it has it), the browser
  ## preview's payload (wasm_main.nim).

proc appSourcesFromSceneApps(scene: FrameScene, keyword: string): JsonNode =
  if scene of InterpretedFrameScene:
    let apps = InterpretedFrameScene(scene).apps
    if not apps.isNil and apps.kind == JObject and apps.hasKey(keyword):
      let app = apps[keyword]
      if not app.isNil and app.kind == JObject and app.hasKey("sources") and app["sources"].kind == JObject:
        return app["sources"]
  nil

proc appSourcesFromSceneFiles(scene: FrameScene, keyword: string): JsonNode =
  ## The app's files ({file: text}) read now from where its scene's JSON
  ## lives; nil when they are not there. Nothing of them stays: an
  ## interpreter compiles them and lets them go (app_runtime.ensureReady).
  if not (scene of InterpretedFrameScene):
    return nil
  # Only for an app the scene names (a built-in one is in no file).
  let interpreted = InterpretedFrameScene(scene)
  let source = interpreted.source
  if source.isNil or interpreted.apps.isNil or interpreted.apps.kind != JObject or
      not interpreted.apps.hasKey(keyword):
    return nil
  let files = source.files
  try:
    case files.kind
    of sfResident:
      return nil
    of sfJson:
      when not defined(frameosEmbedded):
        if sceneFilesText.path != files.path:
          let raw = readFile(files.path)
          let text = if files.path.endsWith(".gz"): uncompress(raw) else: raw
          if sceneInitDepth == 0:
            return appSourcesInJson(text, scene.id.string, keyword)
          sceneFilesText = (files.path, text)
        return appSourcesInJson(sceneFilesText.text, scene.id.string, keyword)
    of sfHost:
      if not sceneFileReader.isNil:
        return appSourcesInJson(sceneFileReader(scene.id), scene.id.string, keyword)
  except CatchableError:
    return nil

proc appSourcesFor(scene: FrameScene, node: DiagramNode, keyword: string): JsonNode =
  ## Where an app's files are, in order: the node's own (an inline app), the
  ## scene's `apps` while it keeps them, the scene's JSON where it lives.
  result = node.data{"sources"}
  if not hasJsAppSource(result):
    result = appSourcesFromSceneApps(scene, keyword)
  if not hasJsAppSource(result):
    result = appSourcesFromSceneFiles(scene, keyword)

proc initInterpretedApp(keyword: string, node: DiagramNode, scene: FrameScene): AppRoot =
  var sources = appSourcesFor(scene, node, keyword)
  if not hasJsAppSource(sources):
    # A scene still on disk from before this runtime dropped a built-in app
    # (data/immich): run the JavaScript app that replaced it. Linux only —
    # see frameos/retired_apps.nim.
    sources = retiredAppSources(keyword)
    if hasJsAppSource(sources):
      return initDynamicJsApp(keyword, node, scene, sources)
  if hasJsAppSource(sources):
    # Compiled and let go: an interpreter that starts again (after a
    # teardown, or memory running short) reads its files again.
    let reload = proc (): JsonNode = appSourcesFor(scene, node, keyword)
    return initDynamicJsApp(keyword, node, scene, sources, reload)
  when GraphRuntime:
    initApp(keyword, node, scene)
  else:
    raise newException(ValueError, "App '" & keyword & "' has no source in the scene: " & NoGraphError)

proc setInterpretedAppField(keyword: string, app: AppRoot, field: string, value: Value) =
  if app.isDynamicJsApp():
    app.setDynamicJsAppField(field, value)
  else:
    when GraphRuntime: apps.setAppField(keyword, app, field, value)

proc getInterpretedApp(keyword: string, app: AppRoot, context: ExecutionContext): Value =
  if app.isDynamicJsApp():
    return app.getDynamicJsApp(context)
  when GraphRuntime: result = apps.getApp(keyword, app, context)

proc runInterpretedApp(keyword: string, app: AppRoot, context: ExecutionContext) =
  if app.isDynamicJsApp():
    if isRetiredRenderApp(keyword) and context.hasImage and not context.image.isNil:
      # A render/chart or render/calendar node still on a Pi's disk runs its JavaScript port,
      # which returns its image instead of drawing it (frameos/retired_apps.nim).
      let value = app.getDynamicJsApp(context)
      if value.kind == fkImage and not value.asImage().isNil:
        scaleAndDrawImage(context.image, value.asImage(), "stretch")
      return
    app.runDynamicJsApp(context)
  else:
    when GraphRuntime: apps.runApp(keyword, app, context)

# -------------------------
# Cache utilities
# -------------------------

proc cacheLookup(scene: InterpretedFrameScene, nodeId: NodeId, cache: NodeCacheConfig,
    inputKey, expr: CacheKey, allowStore: bool): tuple[hit: bool, value: Value, remake: bool] =
  ## The node cache's answer for a node about to compute: the value it holds,
  ## if it is still good (its duration, its cache expression's value and its
  ## inputs, each when the node keys on it). `inputKey` is NoCacheKey when no
  ## input was set, `expr` when the node has no expression (or it failed).
  ##
  ## `allowStore = false` (the inputs were degraded: a producer failed and was
  ## zero-filled) still serves an entry; it only keeps the entry from going
  ## before the replacement is made, which that pass will not store.
  # Whether what was made last for these keys is still good, held or not:
  # cacheTimes is written on every make, kept or declined (cacheStore).
  var current = scene.cacheTimes.hasKey(nodeId)
  if current and cache.durationEnabled:
    current = epochTime() <= scene.cacheTimes[nodeId] + cache.durationSec
  if current and expr != NoCacheKey:
    # Recompute when the cache expression's value changes.
    current = scene.cacheExprs.getOrDefault(nodeId, NoCacheKey) == expr
  if current and cache.inputEnabled and inputKey != NoCacheKey:
    current = scene.cacheKeys.getOrDefault(nodeId, NoCacheKey) == inputKey
  if current and scene.cacheValues.hasKey(nodeId):
    var served = scene.cacheValues[nodeId]
    if served.kind == fkImageSpool:
      # The disk tier: read the pixels back, whole, byte for byte the image a
      # memory cache would have held. An entry that cannot be served (the
      # file swept, the card pulled, no memory to read it into) IS a miss.
      let img = materializeImageSpool(served.imgSp)
      if img.isNil:
        scene.cacheValues.del(nodeId)
      else:
        return (true, VImage(img), false)
    else:
      return (true, served, false)
  # Still good but not held (the cache declined it): this run makes the same
  # value again (remakingCachedValue), it does not step on.
  result.remake = current and not scene.cacheValues.hasKey(nodeId)
  # A stale image goes before its replacement is made, not after: a
  # slideshow's last photo held through the next one's decode was the
  # difference between a photo and an error frame on the SenseCAP Indicator
  # (2026-10-25). Not on degraded inputs, whose pass leaves the entry for a
  # healthy one to hit.
  if allowStore and scene.cacheValues.hasKey(nodeId) and
      scene.cacheValues[nodeId].kind == fkImage:
    scene.cacheValues.del(nodeId)

proc cacheStore(scene: InterpretedFrameScene, nodeId: NodeId, context: ExecutionContext,
    cache: NodeCacheConfig, inputKey, expr: CacheKey, fresh: Value) =
  ## A freshly computed value into the node cache. `context` is read by the
  ## image disk tier only: to refuse snapshotting the live canvas, and to
  ## size the spill cap.
  var toStore = fresh
  var held = true
  let memoryLimit = cachedImageMemoryLimit()
  if fresh.kind == fkImage and aliasesCanvas(fresh.img, context):
    # The live canvas, at any size: in no tier (aliasesCanvas).
    held = false
  elif memoryLimit > 0 and fresh.kind == fkImage and not fresh.img.isNil and
      fresh.img.byteSize > memoryLimit and not affordsKeeping(fresh.img, memoryLimit, context) and
      not keepsBoundedImage(fresh.img, nodeId, context):
    # Never retain a frame-sized image in memory on embedded: the next render
    # needs a second canvas and runs the module out of memory. The disk tier
    # takes what memory refuses; with nothing to spill to, nothing is stored
    # and the producer runs again next time.
    let spool = trySpillCachedImage(scene, nodeId, fresh.img, context)
    if spool.isNil:
      held = false
    else:
      toStore = VImageSpool(spool)
  if not held and context.remakingCachedValue:
    # Nothing held, but the keys are, so the next miss knows it repeats this
    # value (cacheLookup's remake). A remade value keeps the time the first
    # one was made: the interval still ends when it would.
    return
  if held:
    scene.cacheValues[nodeId] = toStore
  else:
    scene.cacheValues.del(nodeId) # an older disk-tier entry must not pass for this one
  scene.cacheTimes[nodeId] = epochTime()
  if expr != NoCacheKey:
    scene.cacheExprs[nodeId] = expr
  if cache.inputEnabled and inputKey != NoCacheKey:
    scene.cacheKeys[nodeId] = inputKey

# -------------------------
# Global registries/state
# -------------------------

var globalNodeCounter = 0
var nodeMappingTable = initTable[string, NodeId]()
var stateFieldTypesByScene = initTable[SceneId, Table[string, string]]()
var allScenesLoaded = false
var loadedScenes = initTable[SceneId, ExportedInterpretedScene]()
var uploadedScenes = initTable[SceneId, ExportedInterpretedScene]()
var lastInterpretedScenesLoadError = ""
# The deployed scenes' content, as last read off the disk: what an uploaded
# scene set records it was made over (scenes.nim, dropUploadsTheDeployReplaced).
# Linux only; the ESP32 and the preview hold one scene set, no uploads beside it.
when compileOption("threads"):
  import checksums/md5
var deployedScenesDigest = ""

proc deployedScenesFingerprint*(): string =
  deployedScenesDigest

when defined(testing):
  proc setDeployedScenesFingerprintForTest*(fingerprint: string) =
    deployedScenesDigest = fingerprint
var sceneLoader*: proc (sceneId: SceneId): bool {.nimcall.}
  ## Set on the ESP32, which keeps one scene resident (embedded_runtime.nim):
  ## a scene node naming one that is not resident yet (a split's panel) asks
  ## the firmware to read it off flash before the node's scene starts.

proc interpretedScenesLoadError*(): string =
  ## Why the last attempt to read scenes.json(.gz) off the disk failed, or ""
  ## when the scenes on hand came from a read that worked. `startFrameOS`
  ## consults this: the read itself happens too early to raise (see
  ## `loadInterpretedScenesForStartup`).
  lastInterpretedScenesLoadError

proc resetInterpretedScenes*() =
  forgetMissingLayouts()
  allScenesLoaded = false
  # A card that was full or missing may have been swapped along with the
  # scenes; give the disk tier another chance.
  imageSpillDisabled = false
  lastInterpretedScenesLoadError = ""
  loadedScenes = initTable[SceneId, ExportedInterpretedScene]()
# The scenes written in Nim and built into the binary (system/*): a scene
# node may name one.
var nativeSceneExports = initTable[SceneId, ExportedScene]()

proc registerNativeScene*(sceneId: SceneId, exported: ExportedScene) =
  nativeSceneExports[sceneId] = exported

proc setUploadedInterpretedScenes*(scenes: Table[SceneId, ExportedInterpretedScene]) =
  forgetMissingLayouts()
  uploadedScenes = scenes

proc getUploadedInterpretedScenes*(): Table[SceneId, ExportedInterpretedScene] =
  uploadedScenes

# The scene list's ORDER, which the tables above lose: what `setCurrentScene
# {direction}` walks (docs/events.md, "Event map"). The deployed order is the
# scenes.json array as last read; the uploaded order the pushed payload's.
var deployedSceneOrder: seq[SceneId]
var uploadedSceneOrder: seq[SceneId]

proc setUploadedSceneOrder*(order: seq[SceneId]) =
  uploadedSceneOrder = order

when not defined(frameosEmbedded):
  # An ESP32 holds one scene at a time, and lists its layouts off flash.
  proc interpreterLayouts(): seq[LayoutEntry] {.nimcall, gcsafe.} =
    ## The layouts the frame holds as scenes.
    {.cast(gcsafe).}:
      for sceneId, scene in uploadedScenes.pairs:
        if scene.isLayout:
          result.add LayoutEntry(id: sceneId.string, name: scene.name, desktop: scene.isDesktop,
            category: scene.category)
      for sceneId, scene in loadedScenes.pairs:
        if scene.isLayout and not uploadedScenes.hasKey(sceneId):
          result.add LayoutEntry(id: sceneId.string, name: scene.name, desktop: scene.isDesktop,
            category: scene.category)

  layoutListing = interpreterLayouts

proc isLayoutOrNil(scene: ExportedInterpretedScene): bool =
  scene.isNil or scene.isLayout

proc sceneOrderSnapshot*(): seq[SceneId] =
  ## The frame's scene list in the control plane's order: a pushed set first,
  ## then the deployed scenes it does not name (the same two tables
  ## scenes.nim merges, in order).
  result = uploadedSceneOrder
  for sceneId in deployedSceneOrder:
    if sceneId notin result:
      result.add(sceneId)
  # A layout is no scene to page to (docs/scene-layouts.md).
  result.keepItIf(not (uploadedScenes.getOrDefault(it, nil).isLayoutOrNil and
    loadedScenes.getOrDefault(it, nil).isLayoutOrNil))

# -------------------------
# Forward decl
# -------------------------

proc runEvent*(self: FrameScene, context: ExecutionContext)

proc diagnosticKeyword(node: DiagramNode): string =
  if node.data.isNil or node.data.kind != JObject:
    return ""
  if node.data.hasKey("keyword") and node.data["keyword"].kind == JString:
    return node.data["keyword"].getStr()
  if node.data.hasKey("name") and node.data["name"].kind == JString:
    return node.data["name"].getStr()
  ""

# -------------------------
# Scene nodes on their own schedule
# -------------------------

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

var yieldScene {.threadvar.}: FrameScene
  ## The scene the layout on the way here wraps; nil outside a layout.

var
  uiKeyTaken {.threadvar.}: bool
    ## The key or button the frame is handling is the keys' (keysPlanned): no
    ## UI it reaches does anything more with it (runEventInner).
  keysClaimed {.threadvar.}: bool
    ## A JS app's onEvent took that key or button (returned true): the keys'
    ## walk is not applied.

var
  keysShown {.threadvar.}: array[2, array[4, float32]]
    ## The frame's keyboard (ui/layout.nim KeyboardDock) as the last pass drew
    ## it on the frame's canvas: its keys, and a held key's row (x, y, w, h).
  keysSeen {.threadvar.}: array[5, float32] ## what the canvas holds of it: its box and the held key
  keysPointer {.threadvar.}: int            ## the press that went down on it, + 1; 0 for none ...
  gripPointer {.threadvar.}: int            ## ... dragging a window of it by its bar, + 1 ...
  gripFrom {.threadvar.}: array[2, float32] ## ... holding it this far from its corner
  keysAt {.threadvar.}: array[2, float32]   ## where a window of it was dragged to, once one was
  keysMoved {.threadvar.}: bool

proc onKeys(x, y: float32): bool =
  ## Whether (x, y), the frame canvas's pixels, is on the frame's keyboard.
  for box in keysShown:
    if box[2] > 0 and x >= box[0] and y >= box[1] and x < box[0] + box[2] and y < box[1] + box[3]:
      return true

proc layoutTheme(): JsonNode {.nimcall, gcsafe, raises: [].} =
  ## The `theme` of the layout around the frame's scene, during its pass:
  ## what the UIs built in Nim are drawn in (ui/theme.nim).
  {.cast(gcsafe).}:
    let shown = yieldScene
    if not shown.isNil and not shown.wornLayout.isNil and not shown.wornLayout.state.isNil and
        shown.wornLayout.state.kind == JObject:
      result = shown.wornLayout.state.getOrDefault("theme")
themeSource = layoutTheme

proc desktopShown(): bool {.nimcall, gcsafe.} =
  ## The frame's scene, during its layout's pass, wears a desktop: a layout
  ## with scenes open in windows (types.onDesktop).
  {.cast(gcsafe).}:
    let shown = yieldScene
    if shown.isNil or shown.wornLayout.isNil or shown.wornLayout.state.isNil:
      return false
    let open = shown.wornLayout.state{"openScenes"}
    result = not open.isNil and open.kind == JArray and open.len > 0
onDesktop = desktopShown

proc layoutShown(): FrameScene {.nimcall, gcsafe.} =
  ## The layout around the frame's scene during its run (types.frameLayoutShown).
  {.cast(gcsafe).}:
    if not yieldScene.isNil:
      result = yieldScene.wornLayout
frameLayoutShown = layoutShown

proc runSceneNodeRender(parent: FrameScene, child: FrameScene,
    runChild: proc (self: FrameScene, context: ExecutionContext), context: ExecutionContext,
    addSlot = true, hole = false) {.noinline.} =
  ## A scene node handling `render` (frameos/scene_rhythm.nim): the scene it
  ## draws runs only when it is due, and otherwise its last picture stays or
  ## goes back. Its `nextSleep` is its own: inside a split,
  ## `logic/nextSleepDuration` means "this panel next renders in N seconds"
  ## and never reaches the frame.
  ##
  ## No `finally`: a scene's runEvent catches every node's exception itself
  ## (runEventInner), so nothing raises past it.
  let given = context.image
  let stride = max(given.stride, 1)
  child.canvasX = int32(given.origin mod stride)
  child.canvasY = int32(given.origin div stride)
  if addSlot:
    let
      x = float32(child.canvasX - parent.canvasX)
      y = float32(child.canvasY - parent.canvasY)
    parent.slots.add(SceneSlot(child: child, x: x, y: y,
      visible: [x, y, x + given.width.float32, y + given.height.float32], hole: hole))
  let decision = rhythmVisit(child, given)
  if decision == rdKeep:
    return
  if decision == rdRestore:
    # Out of the frame buffer that holds it: by the two buffers' records only
    # what differs between them, and the record comes along. Else the whole
    # rectangle, which then has no record to go by.
    let other = rhythmRestoreSource(child, given)
    if other.isNil or not restorePanelRegion(given, other.bufferPointer):
      takePanelRegion(given)
      rhythmRestore(child, given)
    return
  takePanelRegion(given)
  let parentSleep = context.nextSleep
  context.nextSleep = -1
  child.repainting = decision == rdRepaint
  let saved = rhythmEnterChild(child)
  runChild(child, context)
  rhythmLeaveChild(saved)
  child.repainting = false
  rhythmAfterRun(child, decision, given, context.image, context.nextSleep)
  context.nextSleep = parentSleep

proc logScene(scene: FrameScene, event, key, value: string) =
  scene.logger.log(%*{"event": event, "sceneId": scene.id.string, key: value})

proc renderContext(scene: FrameScene, image: Image, parent: ExecutionContext): ExecutionContext =
  ExecutionContext(scene: scene, image: image, hasImage: true, event: "render",
    payload: %*{}, parent: parent, loopIndex: 0, loopKey: ".", nextSleep: -1)

proc resolveSceneExport(sceneId: SceneId): ExportedScene =
  ## The scene with this id, resident or read in, nil when there is none. An
  ## uploaded one comes before a deployed one, as in scenes.nim.
  result = uploadedScenes.getOrDefault(sceneId, nil)
  if result.isNil:
    result = loadedScenes.getOrDefault(sceneId, nil)
  when not defined(frameosEmbedded):
    if result.isNil:
      result = nativeSceneExports.getOrDefault(sceneId, nil)
  if result.isNil and not sceneLoader.isNil and sceneLoader(sceneId):
    result = loadedScenes.getOrDefault(sceneId, nil)

proc heldDefinition*(sceneId: SceneId, exported: ExportedInterpretedScene): bool =
  ## Whether the scene table (an ESP32's, the preview's) still holds
  ## `exported` for `sceneId`: one replaced since is not. No copy of the table.
  loadedScenes.getOrDefault(sceneId, nil) == exported

proc dropLayout(layout: FrameScene) =
  ## A layout the frame stopped wearing: its interpreters go with it, its
  ## context with its JS apps in it (evaluated again if it is worn again).
  if layout of InterpretedFrameScene:
    for child in InterpretedFrameScene(layout).sceneNodes.values:
      dropLayout(child)
    for app in InterpretedFrameScene(layout).appsByNodeId.values:
      releaseJsAppRuntime(app)
    if not sceneJsRunning(InterpretedFrameScene(layout)):
      cleanupSceneJs(InterpretedFrameScene(layout))

var takeParkedLayout*: proc(layoutId: string): FrameScene {.nimcall.}
  ## A host that drops one scene for the next (single_scene_host.nim) keeps the
  ## layout the dropped one wore and hands it back here: the next scene wearing
  ## it skips reading, parsing and starting it again, and keeps its warm caches
  ## (1.2 s of each scene switch on a reTerminal E1003, 2026-11-10).

var releaseParkedLayout*: proc(layoutId: string, before: proc(layout: FrameScene) {.nimcall.}) {.nimcall.}
  ## The same host's: the layout it keeps parked when it is NOT `layoutId`,
  ## let go (after `before` has seen it). A scene that starts another layout
  ## leaves the parked one to nobody, and it held its interpreters until the
  ## next switch: NeXTSTEP's still ran beside OS/2 Warp on a reTerminal E1004
  ## when an allocation of OS/2 Warp's failed (2026-11-19).

var carried {.threadvar.}: tuple[layoutId: string, state: JsonNode]
  ## What a desktop kept (its windows, where they are) when its scenes were
  ## replaced (a push, a deploy, a reload): handed to the next instance of
  ## that layout, under what the install and the frame set (`startLayout`).
var carriedOpen {.threadvar.}: JsonNode
  ## The scenes a desktop had open (its `openScenes`, docs/scene-layouts.md
  ## "Windows") and where they were (its `openPlaces`) when another layout
  ## took its place: the frame's layout chosen anew, or scenes replaced by
  ## ones that wear another. The next layout started afresh is handed them,
  ## whichever it is, and opens them.

const CarriedOpenKeys = ["openScenes", "openPlaces"]

proc keepOpenScenes(layout: FrameScene) =
  if not layout.isNil and not layout.state.isNil and layout.state.kind == JObject:
    let open = layout.state{"openScenes"}
    if not open.isNil and open.kind == JArray:
      carriedOpen = newJObject()
      for key in CarriedOpenKeys:
        let value = layout.state{key}
        if not value.isNil:
          carriedOpen[key] = copy(value)

proc carryLayoutState*(scene: FrameScene, builtInsGo = false) =
  ## Before a host drops its scenes: the state of the layout `scene` wears
  ## (or a parked layout, given as `scene`), for the next one. `builtInsGo`:
  ## the built-in scenes go too and none starts again by itself (a Pi's
  ## runner), so another layout is not handed them to open: their windows had
  ## nothing in them. The same one knows its own and closes them.
  let layout = if scene.isNil: nil elif scene.wornLayout.isNil: scene else: scene.wornLayout
  if not layout.isNil and not layout.state.isNil and layout.state.kind == JObject:
    carried = (layout.id.string, copy(layout.state))
    keepOpenScenes(layout)
    if builtInsGo:
      let open = layout.state{"openScenes"}
      if not open.isNil and open.kind == JArray:
        let own = newJArray()
        for id in open.elems:
          if not id.getStr().startsWith("system/"):
            own.add id
        carriedOpen["openScenes"] = own

proc startLayout(owner: FrameScene, layoutId: string, ownId: string, ownState: JsonNode): FrameScene =
  ## The layout `owner` wears, made: what the install set for it, under what
  ## was set on the frame. One that is not on the frame or cannot start leaves
  ## the scene as it is, and says so.
  if layoutMissing(layoutId):
    return nil # looked for since the scenes changed, and said so
  var named = layoutId
  proc wornState(): JsonNode =
    result = if layoutId == ownId and not ownState.isNil: copy(ownState) else: newJObject()
    let kept = savedLayoutState(layoutId)
    if not kept.isNil and kept.kind == JObject:
      for key, value in kept.pairs:
        result[key] = value
  if layoutId != owner.id.string and not takeParkedLayout.isNil:
    let parked = takeParkedLayout(layoutId)
    if not parked.isNil:
      if carried.layoutId == layoutId:
        carried = ("", nil) # the instance itself came along
      carriedOpen = nil
      # The scene a built-in scene wearing it opened over (event_loop
      # layoutAround): named again by the next built-in scene, never left on
      # a scene's own.
      if not parked.state.isNil and parked.state.kind == JObject and parked.state.hasKey("openedOver"):
        parked.state.delete("openedOver")
      for key, value in wornState().pairs:
        parked.state[key] = value
      parked.shownName = owner.shownName
      parked.systemScene = false
      return parked
  if layoutId != owner.id.string and not releaseParkedLayout.isNil:
    # Another layout is parked: nobody will wear it now. What it had open goes
    # to this one (as a layout chosen in its place does), and its memory comes
    # back before this one starts.
    releaseParkedLayout(layoutId, proc(layout: FrameScene) {.nimcall.} =
      if carriedOpen.isNil:
        keepOpenScenes(layout))
  let exported = if layoutId != owner.id.string: resolveSceneExport(layoutId.SceneId) else: nil
  if exported of ExportedInterpretedScene:
    try:
      let state = wornState()
      result = exported.init(layoutId.SceneId, owner.frameConfig, owner.logger, state)
      result.shownName = owner.shownName
      if carried.layoutId == layoutId and not carried.state.isNil:
        for key, value in carried.state.pairs:
          if not state.hasKey(key):
            result.state[key] = value
        carried = ("", nil)
      # Another layout's scenes, for this one to open: its own kept state, a
      # same layout's carried above, goes first.
      if not carriedOpen.isNil and result.state.kind == JObject and not result.state.hasKey("openScenes"):
        for key, value in carriedOpen.pairs:
          result.state[key] = value
      carriedOpen = nil
      return
    except Exception as error:
      named.add ": "
      named.add error.msg
  if noteLayoutMissing(layoutId):
    owner.logScene("layout:missing", "layoutSceneId", named)

proc unwornLayout(id: string): FrameScene {.nimcall, gcsafe.} =
  ## types.layoutToWear. On an ESP32 its definition is read off flash and
  ## stays, for a Save to put it on with.
  {.cast(gcsafe).}:
    try:
      let exported = resolveSceneExport(id.SceneId)
      if exported of ExportedInterpretedScene:
        let state = newJObject()
        for field in ExportedInterpretedScene(exported).publicStateFields:
          let seed = stateFieldSeed(field)
          if not seed.isNil:
            state[field.name] = seed
        let kept = savedLayoutState(id)
        if not kept.isNil and kept.kind == JObject:
          for key, value in kept.pairs:
            state[key] = value
        result = InterpretedFrameScene(id: id.SceneId, state: state,
          publicStateFields: ExportedInterpretedScene(exported).publicStateFields)
    except CatchableError:
      discard # its select stands alone, as for a layout without settings
layoutToWear = unwornLayout

proc ensureLayoutScene(self: InterpretedFrameScene): FrameScene =
  ## The layout this scene is wrapped in, made on the first pass that shows
  ## the scene as the frame's (a scene in a panel has no layout of its own).
  let wanted = layoutFor(self.layoutSceneId.string)
  result = self.wornLayout
  if not result.isNil and result.id.string != wanted:
    keepOpenScenes(result)
    dropLayout(result)
    self.wornLayout = nil
    result = nil
  if not result.isNil or wanted.len == 0 or self.layoutFailedFor == wanted:
    return
  result = startLayout(self, wanted, self.layoutSceneId.string, self.layoutState)
  if result.isNil:
    self.layoutFailedFor = wanted
  else:
    self.wornLayout = result

proc ensureBuiltInLayout(self: FrameScene): FrameScene =
  ## A built-in scene wears the layout of the scene it was opened from
  ## (event_loop.nim hands it over in `state.layout`), or the frame's choice.
  let own = self.state{"layout"}
  let ownId = own{"sceneId"}.getStr()
  # Safe mode's settings panel (event_loop.nim): no layout, whatever is chosen.
  let wanted = if self.state{"noLayout"}.getBool(): "" else: layoutFor(ownId)
  if not self.wornLayout.isNil and self.wornLayout.id.string != wanted:
    keepOpenScenes(self.wornLayout)
    dropLayout(self.wornLayout)
    self.wornLayout = nil
  if self.wornLayout.isNil and wanted.len > 0 and self.wornLayoutFailedFor != wanted:
    self.wornLayout = startLayout(self, wanted, ownId, own{"state"})
    if self.wornLayout.isNil:
      self.wornLayoutFailedFor = wanted
    else:
      self.wornLayout.systemScene = true
  self.wornLayout

proc wearLayout*(scene: FrameScene) =
  ## The frame's new scene puts its layout on at the switch, not at its next
  ## render pass, on a host that runs scenes side by side (runner.nim,
  ## single_scene_host.nim): what comes before that pass (the release of the
  ## press that switched, a second Alt+Tab) reaches it through the layout,
  ## in the layout's place, as everything after does.
  if scene of InterpretedFrameScene:
    discard ensureLayoutScene(InterpretedFrameScene(scene))
  elif not scene.isNil and not scene.ownRun.isNil:
    discard ensureBuiltInLayout(scene)

proc translatedPayload(payload: JsonNode, dx, dy: float32): JsonNode =
  result = copy(payload)
  for i, key in ["x", "y", "startX", "startY"]:
    if result.hasKey(key):
      result[key] = %(result[key].getFloat() - (if (i and 1) == 0: dx else: dy))
  # A coalesced move's `points` (x, y, ...) move with it.
  let points = result{"points"}
  if not points.isNil and points.kind == JArray:
    for i in 0 ..< points.len:
      if points[i].kind in {JInt, JFloat}:
        points.elems[i] = %(points[i].getFloat() - (if (i and 1) == 0: dx else: dy))

var uiPresses {.threadvar.}: seq[(string, int)]
  ## (layout, pointer) for each press a layout's UI took over a scene it
  ## embeds, until that pointer presses again.

proc routePointer(self: InterpretedFrameScene, context: ExecutionContext): bool =
  ## A pointer event over an embedded scene is that scene's, in its own
  ## coordinates; a press stays with the scene it began on until it lifts.
  if self.slots.len == 0 or context.payload.isNil or context.payload.kind != JObject:
    return false
  let
    payload = context.payload
    event = context.event
    pid = payload{"pointerId"}.getInt(0)
    # A gesture goes where it began. No position: -1 is on no slot.
    x = payload{"startX"}.getFloat(payload{"x"}.getFloat(-1))
    y = payload{"startY"}.getFloat(payload{"y"}.getFloat(-1))
    lifted = event == "pointerUp" or event == "pointerCancel"
    held = not self.capturedChild.isNil and self.capturedPointer == pid and (lifted or event == "pointerMove")
  # A press the layout's own UI holds (a bar or a title bar dragged over the
  # scenes) is its own to the end: the moves and the release over a scene are
  # never that scene's, even one an earlier press left captured here.
  if event != "pointerDown" and uiHoldsPointer(self.id.string, pid):
    if lifted and self.capturedPointer == pid:
      self.capturedChild = nil
    return false
  var slot = -1
  for i in countdown(self.slots.high, 0):
    template s: untyped = self.slots[i]
    if held:
      if s.child == self.capturedChild:
        slot = i
        break
    elif x >= s.visible[0] and y >= s.visible[1] and x < s.visible[2] and y < s.visible[3]:
      slot = i
      break
  # Something of the UI's drawn over the scene there (a menu, the window
  # on top, a cover that brings a window forward) is what the pointer is on,
  # and a press it took is its own to the end: its tap, double tap, long
  # press or swipe too, which the scene under it never hears.
  if slot >= 0 and not held:
    let press = (self.id.string, pid)
    let took = uiPresses.find(press)
    if event == "pointerDown":
      if uiOverScene(self.id.string, event, x, y, pid):
        if took < 0:
          uiPresses.add press
        return false
      if took >= 0:
        uiPresses.del(took)
    elif took >= 0 and event in ["tap", "doubleTap", "longPress", "swipe", "pinch"]:
      return false
    elif uiOverScene(self.id.string, event, x, y, pid):
      return false
  if event == "pointerDown" and slot >= 0:
    self.capturedChild = self.slots[slot].child
    self.capturedPointer = pid
  elif held and lifted:
    self.capturedChild = nil
  if slot < 0 or not (self.slots[slot].child of InterpretedFrameScene or not self.slots[slot].child.ownRun.isNil):
    return false
  let child = self.slots[slot].child
  let inner = ExecutionContext(scene: child, event: event,
    payload: translatedPayload(payload, self.slots[slot].x, self.slots[slot].y), parent: context,
    loopIndex: context.loopIndex, loopKey: context.loopKey, nextSleep: -1)
  runEvent(child, inner)
  # The layout's own handler on that <Scene> (`onPointerDown`) hears that the
  # event went in there, as it starts: a tiling layout gives the scene the
  # focus on the press its button has.
  if not held and uiSceneHandler(self.id.string, event, payload):
    rhythmMarkDue(self)
    sendEvent("render", %*{}, eoScene)
  if event == "wheel" and wheelScrolled:
    # Scrolled in a window behind, or a built-in scene's: drawn anew, due or
    # not (a window behind waits for nobody otherwise).
    rhythmMarkDue(child)
  true

const PointerEvents = ["tap", "doubleTap", "longPress", "swipe", "pinch", "pointerDown", "pointerUp",
  "pointerMove", "pointerCancel", "wheel"]
  ## And the wheel: over a scene in a layout's window it is that scene's, a
  ## window behind's included (routePointer).

proc drawIntoHole(host, child: FrameScene, canvas: Image, x, y, w, h: int, context: ExecutionContext, addSlot: bool) =
  ## `child`, on its own schedule, straight into a hole in `host`'s canvas.
  if child == yieldScene and frameKeyboard.sceneId == child.id.string:
    # Where the frame's keyboard finds the scene's canvas.
    frameKeyboard.sceneX = x.float32
    frameKeyboard.sceneY = y.float32
    frameKeyboard.placed = true
  let view = canvas.view(x, y, w, h)
  let inner = renderContext(child, view, context)
  let saved = rhythmEnterHole()
  runSceneNodeRender(host, child, runEvent, inner, addSlot, hole = true)
  rhythmLeaveChild(saved)
  if inner.image != view:
    # It swapped its canvas for an image of its own: nothing wrote through, so
    # it is composited into place (as a split does for a cell).
    canvas.draw(inner.image, translate(vec2(x.float32, y.float32)))

proc dropEmbedImage(r: SceneRhythm) =
  noteEmbedImage(-r.embedImage.byteSize)
  unregisterCanvas(r.embedImage)
  r.embedImage = nil

proc parseEmbedProps(props: string, quiet: var bool): JsonNode =
  ## What the walker stringified, less the tag's own names. An exception here
  ## is the node's, like any failure of the UI that holds the tag. `quiet`:
  ## the tag says `wakes={false}` (SceneRhythm.quiet). `wakes` is the tag's
  ## while it is a boolean: any other value is a field of the scene's.
  result = parseJsonBounded(if props.len > 0: props else: "{}")
  if result.kind != JObject:
    return newJObject()
  let wakes = result{"wakes"}
  quiet = false
  if not wakes.isNil and wakes.kind == JBool:
    quiet = not wakes.bval
    result.delete("wakes")
  for key in ["id", "key", "ref", "children"]:
    if result.hasKey(key):
      result.delete(key)

var hostSceneFor* {.threadvar.}: proc(sceneId: SceneId): FrameScene {.closure, gcsafe.}
  ## A host that runs a frame's scenes side by side (runner.nim,
  ## single_scene_host.nim): its instance of a scene, started if need be,
  ## and a built-in scene's only while it is open (it has nothing to show
  ## until the dispatcher opens it from a scene). With it, a `<Scene id>` in
  ## the layout around the frame's scene is that scene itself, not a copy of
  ## its own, so the scenes of a frame run side by side in its windows and
  ## each is the same one when it comes forward as the frame's scene
  ## (docs/scene-layouts.md "Windows").

proc windowedBy(owner: FrameScene, sceneId, props: string, child: var FrameScene): bool =
  ## Whether `<Scene id>` in `owner` is the host's own scene (`hostSceneFor`):
  ## then `child` is that, or nil when it cannot show there (the scene the
  ## layout wraps, which is its `<yield />`, one drawn already this pass, or
  ## a built-in scene that is not open). One given props is a copy those
  ## props set, as anywhere (`<Scene id="clock" city="Oslo" />` twice).
  if hostSceneFor.isNil or yieldScene.isNil or owner != yieldScene.wornLayout:
    return false
  try:
    var quiet = false
    if parseEmbedProps(props, quiet).len > 0:
      return false
  except CatchableError:
    return false
  result = true
  child = nil
  if sceneId == yieldScene.id.string or sceneId == owner.id.string:
    return
  let found = hostSceneFor(SceneId(sceneId))
  if found.isNil:
    if not sceneId.startsWith("system/"): # a built-in scene that is not open
      owner.logScene("scene:embed:unknown", "embedded", sceneId)
    return
  for slot in owner.slots:
    if slot.child == found:
      return
  if not found.wornLayout.isNil:
    # A scene in a window wears no layout of its own; the one it wore as
    # the frame's scene may be this very one, moved on (runner.nim).
    if found.wornLayout != owner:
      dropLayout(found.wornLayout)
    found.wornLayout = nil
  child = found

proc renderEmbeddedScene(owner: FrameScene, nodeId: NodeId, index: int, sceneId, props: string,
    x, y: float32, visible: array[4, float32], width, height: int, asHole: bool, context: ExecutionContext): Image =
  ## A `<Scene id>` or `<yield />` in a UI. `asHole`: drawn straight into the
  ## canvas at (`x`, `y`), and non-nil when it was. Otherwise its picture at
  ## this size, what the walker draws as a raster image: it runs when it is due,
  ## like any embedded scene, and keeps its picture while the memory allows; a
  ## device that cannot afford to keep one renders it again each pass.
  if owner.isNil or not (owner of InterpretedFrameScene) or width <= 0 or height <= 0 or rhythmDepth() > 8:
    return nil
  let parent {.cursor.} = InterpretedFrameScene(owner)
  let yielded = sceneId == SceneYieldId
  var
    child: FrameScene
    asItIs = yielded # the scene itself, not a copy: props do not set its state
    hostWindow = false # one of the frame's own scenes, in a window
  if yielded:
    child = yieldScene
    if child.isNil or child == owner:
      return nil
  elif windowedBy(owner, sceneId, props, child):
    if child.isNil:
      return nil
    asItIs = true
    hostWindow = true
  else:
    if sceneId == owner.id.string:
      return nil
    let key = NodeId(-((hash(sceneId) !& nodeId.int !& index) and 0x3fff_ffff) - 2)
    child = parent.sceneNodes.getOrDefault(key, nil)
    if child.isNil:
      let exported = resolveSceneExport(SceneId(sceneId))
      if exported.isNil:
        owner.logScene("scene:embed:unknown", "embedded", sceneId)
        return nil
      var quiet = false
      child = exported.init(SceneId(sceneId), owner.frameConfig, owner.logger, parseEmbedProps(props, quiet))
      parent.sceneNodes[key] = child
      parent.sceneExportByNodeId[key] = exported
  if child.rhythm.isNil:
    child.rhythm = SceneRhythm()
  let r {.cursor.} = child.rhythm
  if props != r.embedProps and not asItIs:
    # Before the schedule decides: a change of state makes the scene due.
    r.embedProps = props
    let given = parseEmbedProps(props, r.quiet)
    if child.state.kind == JObject:
      for key, value in given.pairs:
        child.state[key] = value
  if asHole:
    if not r.embedImage.isNil:
      dropEmbedImage(r)
    if owner.holesMoved:
      # The chrome has just painted where it was: drawn again, but due only
      # at a new size.
      rhythmHoleMoved(child, width, height)
    drawIntoHole(owner, child, context.image, x.int, y.int, width, height, context, addSlot = true)
    return context.image
  owner.slots.add(SceneSlot(child: child, x: x, y: y, visible: visible))
  if yielded and frameKeyboard.sceneId == child.id.string:
    frameKeyboard.sceneX = x
    frameKeyboard.sceneY = y
    frameKeyboard.placed = true
  var due = rhythmEmbedDue(child)
  let like {.cursor.} = if context.hasImage: context.image else: nil
  let format = if like.isNil: pfRgbx else: like.format
  var image = r.embedImage
  let fits = not image.isNil and image.width == width and image.height == height and image.format == format
  # A new size (a window sized or snapped): what its apps made last is the
  # wrong shape, and a repaint would stretch it. It runs.
  if not fits and not image.isNil:
    due = true
  if fits and not due:
    return image
  if not fits:
    if not image.isNil:
      dropEmbedImage(r)
    # A picture is one buffer the size of its window: on an ESP32 a window
    # behind another on an 800x480 RGBX canvas asked for 1-1.5 MB, and one
    # that does not fit is an out-of-memory abort, not an exception (the
    # reTerminal E1002's macOS and BeOS desktops, 2026-11-15). Asked first;
    # without the room the window shows nothing this pass, and the scene in
    # front, the chrome and the frame go on.
    let bytes = imageBytes(format, width, height)
    if not roomForImage(bytes):
      if not r.embedRefused:
        r.embedRefused = true
        owner.logger.log(%*{"event": "scene:embed:noMemory", "sceneId": owner.id.string,
          "embedded": sceneId, "bytes": bytes})
      return nil
    r.embedRefused = false
    try:
      image = if like.isNil: newImage(width, height) else: newImageLike(like, width, height)
    except CatchableError:
      owner.logScene("scene:embed:noMemory", "embedded", sceneId)
      return nil
    if format == pfRgb565:
      image.ditherStores = true
  let inner = renderContext(child, image, context)
  child.canvasX = 0
  child.canvasY = 0
  child.repainting = not due
  let saved = rhythmEnterEmbed()
  runEvent(child, inner)
  rhythmLeaveChild(saved)
  child.repainting = false
  if due:
    # A window behind another: each of its runs draws the whole desktop
    # again, so not as often as it asks (rhythmWindowBehindFloor).
    rhythmAfterRun(child, rdRun, nil, nil, inner.nextSleep,
      floor = if hostWindow: rhythmWindowBehindFloor(windowLimit() > 0) else: 0.0)
  if not r.embedImage.isNil or embedBytesAllowed(image.byteSize):
    if r.embedImage.isNil:
      r.embedImage = image
      noteEmbedImage(image.byteSize)
      discard registerCanvas(image)
    let log = canvasLogOf(image)
    if not log.isNil:
      log.drew(rect(0, 0, width.float32, height.float32))
  image

embeddedSceneRenderer = renderEmbeddedScene

proc yieldReady(owner: FrameScene): bool =
  not yieldScene.isNil and yieldScene != owner

embeddedYieldReady = yieldReady

proc wrappedSceneId(owner: FrameScene): string =
  if not yieldScene.isNil and owner == yieldScene.wornLayout: yieldScene.id.string
  else: owner.id.string

layoutWrappedSceneId = wrappedSceneId

{.pop.}

# -------------------------
# The scene's program
# -------------------------
#
# A scene runs as the program scene_compiler.nim wrote for its diagram: a
# function per node, calling the functions of the nodes that feed it. What the
# program cannot do in JavaScript it asks of the natives below: run and read
# the apps and set their fields, the node cache, the image hints, the state,
# the scene nodes, the logs. They take node ids and handles (indexes into
# `scene.values`), so a value goes from one app to the next as it is.

type ProgramOp = enum
  opGet, opRun, opSet, opInputImage, opPre, opPost, opState, opToJs, opFromJs, opZero,
  opDispatch, opChildState, opScene, opCacheKey, opCacheLookup, opCacheStore, opMatch,
  opBackground, opProfileStart, opProfileEnd, opLog, opLogOutput, opStateRead, opContextRead,
  opStateWrite, opNextSleep, opRendering

const ProgramNativeNames: array[ProgramOp, cstring] = ["g", "r", "s", "ei", "p", "q",
  "t", "j", "v", "zv", "d", "ss", "sc", "ka", "cq", "cs", "m", "bg", "n0", "n1",
  "L", "lo", "st", "cx", "sw", "ns", "ir"]

const ProgramFile = "<frameos:scene>"

proc sourceNodeIdForLog(scene: InterpretedFrameScene, nodeId: NodeId): string =
  let node = scene.nodes.getOrDefault(nodeId, nil)
  if node.isNil or node.data.isNil or node.data.kind != JObject:
    return ""
  node.data{"__frameosSourceNodeId"}.getStr()

proc logNodeErrorPayload(scene: InterpretedFrameScene, nodeId: NodeId, payload: JsonNode) =
  ## An error about a node, with the id the scene JSON gave it: what the
  ## editor puts the error on.
  let sourceNodeId = sourceNodeIdForLog(scene, nodeId)
  if sourceNodeId.len > 0:
    payload["sourceNodeId"] = %sourceNodeId
  scene.logger.log(payload)

proc hold(scene: InterpretedFrameScene, ctx: ptr JSContext, v: Value): JSValue =
  ## A value for the program: its handle.
  if v.kind == fkNone:
    return JS_NewInt32(ctx, 0)
  scene.values.add v
  JS_NewInt32(ctx, scene.values.len.int32)

proc held(scene: InterpretedFrameScene, ctx: ptr JSContext, h: JSValueConst): Value =
  var i: int32
  if JS_ToInt32(ctx, addr i, h) != 0 or i <= 0 or i > scene.values.len:
    return VNone()
  scene.values[i - 1]

var passingError: ref Exception
var passingErrorId: int32
  ## The last Nim exception a native threw into a program, and its number on
  ## the JavaScript error: one that no JavaScript caught leaves the program as
  ## itself (a JsAppError stays one), not as a JSException carrying its text.

proc throwNimError(ctx: ptr JSContext, e: ref Exception): JSValue =
  ## A Nim exception as a JavaScript error: its message as it was, its stack
  ## kept for the log line that will name it.
  discard JS_ThrowInternalError(ctx, "%s", e.msg.cstring)
  let error = JS_GetException(ctx)
  inc passingErrorId
  passingError = e
  discard JS_SetPropertyStr(ctx, error, "nimStack", nimStringToJS(ctx, e.getStackTrace()))
  discard JS_SetPropertyStr(ctx, error, "nimError", JS_NewInt32(ctx, passingErrorId))
  JS_Throw(ctx, error)

proc raiseProgramError(scene: InterpretedFrameScene, ctx: ptr JSContext) =
  ## What a run of the program threw, as a Nim exception: the native's own
  ## when it came through untouched, else the JavaScript error (a blown
  ## budget named as one).
  let error = JS_GetException(ctx)
  var id: int32 = 0
  if jsIsObject(error):
    let tag = JS_GetPropertyStr(ctx, error, "nimError")
    discard JS_ToInt32(ctx, addr id, tag)
    JS_FreeValue(ctx, tag)
  if id != 0 and id == passingErrorId and not passingError.isNil:
    JS_FreeValue(ctx, error)
    let original = passingError
    passingError = nil
    raise original
  discard JS_Throw(ctx, error)
  raise newException(JSException, jsExceptionDetails(ctx).message)

proc appOf(scene: InterpretedFrameScene, nodeId: NodeId): AppRoot =
  result = scene.appsByNodeId.getOrDefault(nodeId, nil)
  if result.isNil:
    let node = scene.nodes.getOrDefault(nodeId, nil)
    raise newException(Exception, "App not initialized for node id: " & $nodeId.int &
      ", keyword: " & (if node.isNil: "" else: diagnosticKeyword(node)))

proc stateFieldType(scene: InterpretedFrameScene, key: string): string =
  result = "string"
  if stateFieldTypesByScene.hasKey(scene.id):
    result = stateFieldTypesByScene[scene.id].getOrDefault(key, "string")

proc stateValue(scene: InterpretedFrameScene, key: string): Value =
  ## A state node's value: the state, read as its field's type.
  valueFromJsonByType(if scene.state.hasKey(key): scene.state[key] else: %"",
    scene.stateFieldType(key))

proc paintInputError(scene: InterpretedFrameScene, app: AppRoot, field, message: string,
    context: ExecutionContext) =
  ## A producer failed: if its field takes an image, the consumer gets an
  ## image with the producer's error on it ("response too large", an HTTP
  ## error …), not a nil one that would only say "No image provided". A field
  ## that takes no image rejects it and keeps its default.
  let keyword = app.appKeyword
  try:
    if runsAsEmbedded():
      # The live canvas takes the error frame: a second full-frame image next
      # to it is what runs a memory-tight board (and the preview running as
      # one) out of memory. Painted only once the field took the image.
      if context.hasImage and not context.image.isNil:
        setInterpretedAppField(keyword, app, field, Value(kind: fkImage, img: context.image))
        paintPendingBackground(context)
        renderErrorInto(context.image, context.image.width, context.image.height, message)
      else:
        setInterpretedAppField(keyword, app, field, Value(kind: fkImage,
          img: renderError(scene.frameConfig.width, scene.frameConfig.height, message)))
    else:
      let width = if context.hasImage and not context.image.isNil: context.image.width
                  else: scene.frameConfig.width
      let height = if context.hasImage and not context.image.isNil: context.image.height
                   else: scene.frameConfig.height
      setInterpretedAppField(keyword, app, field, Value(kind: fkImage,
        img: renderError(width, height, message)))
  except Exception:
    discard

proc offerImageHints(scene: InterpretedFrameScene, nodeId: NodeId, keyword: string,
    context: ExecutionContext): int =
  ## Before a flow app's inputs: the background it does not settle itself,
  ## then what its image input may skip materializing (decided at load by
  ## frameos/planner.nim; what is left here are the facts that are not
  ## static: is there a canvas, is another hint in flight, what does a
  ## placement wired from a state field say). Bit 1: a decode target was
  ## offered; bit 2: bounds were.
  let plan = scene.imageFusionPlans.getOrDefault(nodeId, nil)
  if context.backgroundPending and plan.isNil and keyword notin FlowAppsSettlingBackground:
    paintPendingBackground(context)
  let profiled = scene.profiles.len > 0 and scene.profiles[^1].nodeId == nodeId
  if not plan.isNil and context.hasImage and not context.image.isNil and
      context.decodeTargetImage.isNil and context.decodeTargetWidth == 0:
    var fit = plan.fit
    if plan.fitFromNodeId != NoNodeId:
      try:
        let state = scene.nodes.getOrDefault(plan.fitFromNodeId, nil)
        fit = scene.stateValue(state.data{"keyword"}.getStr()).asString()
      except CatchableError:
        fit = ""
      if fit.len == 0:
        # Scene JSON only stores explicitly set values; an empty state field
        # means the app's config.json default.
        fit = plan.defaultFit
    if fit in plan.fits:
      var tier = plan.tier
      if tier == iftOwnedScratch and plan.ownedForCache:
        # The scratch exists so a cached producer never owns the live canvas.
        # Past the in-memory limit the cache cannot hold the value, so the
        # scratch is only worth its PSRAM if the disk tier will take the
        # pixels; when it will not, nothing is stored and nothing aliases the
        # canvas across renders, so the producer decodes into the canvas.
        let memoryLimit = cachedImageMemoryLimit()
        let scratchBytes = context.image.width * context.image.height * 4
        if memoryLimit > 0 and scratchBytes > memoryLimit:
          let refusal = imageSpillRefusalReason(scene.frameConfig, scratchBytes)
          if refusal.len > 0:
            tier = iftLiveCanvas
            scene.logger.log(%*{"event": "interpreter:cache:imageTier", "sceneId": scene.id.string,
              "nodeId": plan.producerNodeId.int, "tier": "liveCanvas", "reason": refusal})
      var offered = false
      if tier == iftLiveCanvas:
        context.decodeTargetImage = context.image
        context.decodeTargetScalingMode = fit
        offered = true
      elif fit notin plan.excludedFits:
        # Canvas-sized, allocated by the producer: the consumer then draws a
        # same-size source, a plain draw.
        context.decodeTargetWidth = context.image.width
        context.decodeTargetHeight = context.image.height
        context.decodeTargetScalingMode = fit
        context.decodeTargetOwned = true
        offered = true
      if offered:
        result = 1
        context.decodeTargetNodeId = plan.producerNodeId
        context.decodeTargetClaimedBy = 0.NodeId
        if plan.inPlaceNodeIds.len > 0:
          context.inPlaceImageNodes = plan.inPlaceNodeIds
        if profiled:
          scene.profiles[^1].fit = fit
          scene.profiles[^1].tier = tier
  # The consumer's useful resolution for an edge that could not fuse (a
  # 90/270 rotation or a resize mid-chain): the producer decodes bounded
  # instead of at native resolution.
  if result == 0 and imageBoundsEnabled and context.hasImage and not context.image.isNil and
      context.decodeBoundsNodeId == 0.NodeId:
    let bounds = scene.imageBoundsPlans.getOrDefault(nodeId, nil)
    if not bounds.isNil:
      var width = if bounds.fromCanvas: context.image.width else: bounds.fixedWidth
      var height = if bounds.fromCanvas: context.image.height else: bounds.fixedHeight
      if bounds.swapped:
        swap(width, height)
      if bounds.scale > 1.0:
        # A static zoom: the largest crop the consumer will show needs scale
        # times its own resolution, rounded up.
        width = int(ceil(width.float * bounds.scale))
        height = int(ceil(height.float * bounds.scale))
      if width > 0 and height > 0:
        context.decodeBoundsWidth = width
        context.decodeBoundsHeight = height
        context.decodeBoundsNodeId = bounds.producerNodeId
        context.decodeBoundsClaimedBy = 0.NodeId
        context.decodeBoundsClaimedWidth = 0
        context.decodeBoundsClaimedHeight = 0
        result = 2
        if profiled:
          scene.profiles[^1].boundsWidth = width
          scene.profiles[^1].boundsHeight = height

proc withdrawImageHints(keyword: string, offered: int, context: ExecutionContext) =
  ## After a flow app's inputs: the hints go, and whatever the producer did
  ## not settle, the node draws over, unless it settles the background itself.
  if (offered and 1) != 0:
    context.decodeTargetImage = nil
    context.decodeTargetScalingMode = ""
    context.decodeTargetWidth = 0
    context.decodeTargetHeight = 0
    context.decodeTargetNodeId = 0.NodeId
    context.decodeTargetOwned = false
    context.inPlaceImageNodes = @[]
  if keyword notin FlowAppsSettlingBackground:
    paintPendingBackground(context)
  if (offered and 2) != 0:
    context.decodeBoundsWidth = 0
    context.decodeBoundsHeight = 0
    context.decodeBoundsNodeId = 0.NodeId

proc cacheExpressionKey(scene: InterpretedFrameScene, ctx: ptr JSContext, x: JSValueConst): CacheKey =
  ## A cache expression's value as the program hands it (`[value]`), as a
  ## key; NoCacheKey when the node has none or it did not compile.
  if JS_IsArray(ctx, x) == 0:
    return NoCacheKey
  let value = JS_GetPropertyUint32(ctx, x, 0)
  result = valueKey(jsValueToValue(ctx, value))
  JS_FreeValue(ctx, value)

proc takeCacheInputKey(scene: InterpretedFrameScene, nodeId: NodeId): CacheKey =
  var keys: seq[(uint64, CacheKey)]
  if scene.cacheInputKeys.pop(nodeId, keys):
    result = inputsKey(keys)

proc ensureChildScene(scene: InterpretedFrameScene, nodeId: NodeId): tuple[child: FrameScene, exported: ExportedScene] =
  ## A scene node's scene, started on first use.
  result.exported = scene.sceneExportByNodeId.getOrDefault(nodeId, nil)
  let node = scene.nodes.getOrDefault(nodeId, nil)
  let childSceneId = (if node.isNil: "" else: node.data{"keyword"}.getStr()).SceneId
  if result.exported.isNil:
    result.exported = resolveSceneExport(childSceneId)
    if result.exported.isNil:
      raise newException(Exception, "Scene node references unknown scene id: " & childSceneId.string)
    scene.sceneExportByNodeId[nodeId] = result.exported
  result.child = scene.sceneNodes.getOrDefault(nodeId, nil)
  if result.child.isNil:
    let config = node.data{"config"}
    result.child = result.exported.init(childSceneId, scene.frameConfig, scene.logger,
      if not config.isNil and config.kind == JObject: config else: %*{})
    scene.sceneNodes[nodeId] = result.child

proc runChildScene(scene: InterpretedFrameScene, nodeId: NodeId, context: ExecutionContext) =
  ## A scene node handling the current event: its scene's turn.
  let (child, exported) = ensureChildScene(scene, nodeId)
  if scene.frameConfig.debug:
    markRuntimeCheckpoint("scene:delegate", currentSceneId = scene.id.string, contextEvent = context.event,
      nodeId = nodeId.int, nodeType = "scene", keyword = child.id.string, childSceneId = child.id.string)
  if context.event == "render" and context.hasImage and not context.image.isNil:
    runSceneNodeRender(scene, child, exported.runEvent, context)
  else:
    exported.runEvent(child, context)

proc dispatchNode(scene: InterpretedFrameScene, nodeId: NodeId, payload: JsonNode,
    context: ExecutionContext): Value =
  ## A dispatch node: the payload the program made of its config and its
  ## inputs, the event sent from the scene; the payload is its value.
  let node = scene.nodes.getOrDefault(nodeId, nil)
  let eventName = node.data{"keyword"}.getStr()
  var payload = if payload.kind == JObject: payload else: newJObject()
  if eventName == "setSceneState":
    # Typed as the scene's fields are; `render` is the one key that is not
    # state.
    var state = newJObject()
    var root = newJObject()
    for key, value in payload.pairs:
      if stateFieldTypesByScene.hasKey(scene.id) and stateFieldTypesByScene[scene.id].hasKey(key):
        state[key] = valueToJson(valueFromJsonByType(value, stateFieldTypesByScene[scene.id][key]))
      elif key == "render":
        root[key] = valueToJson(valueFromJsonByType(value, "boolean"))
      else:
        state[key] = copy(value)
    if state.len > 0:
      root["state"] = state
    payload = root
  dispatchFromScene(scene, eventName, payload, nodeId.int, context.event)
  VJson(copy(payload))

proc profileStart(scene: InterpretedFrameScene, nodeId: NodeId, asData: bool, context: ExecutionContext) =
  let node = scene.nodes.getOrDefault(nodeId, nil)
  let keyword = if node.isNil: "" else: diagnosticKeyword(node)
  markRuntimeCheckpoint("node:start", currentSceneId = scene.id.string, contextEvent = context.event,
    nodeId = nodeId.int, nodeType = (if node.isNil: "" else: node.nodeType), keyword = keyword)
  # A line nobody will read is not measured: an animation's quiet frames turn
  # the logger off (the ESP32's setQuiet, the Pi's fast-render pause), and
  # the profile line was built and dropped for every node of every one of
  # them: on a host, Pixel toys' pass outside its app went from ~10 to ~60 us
  # with `debug` on (the bench runs ESP32s with it on).
  if scene.logger.isNil or not scene.logger.enabled:
    return
  scene.profiles.add NodeProfile(nodeId: nodeId, startedAt: epochTime(),
    memoryBefore: renderMemoryInUse(), keyword: keyword)

proc profileEnd(scene: InterpretedFrameScene, nodeId: NodeId, asData: bool, value: Value,
    context: ExecutionContext) =
  ## How long the node took, what it cost in heap and how big the value on
  ## its edge is: where a render's peak memory goes, per node and per edge
  ## (docs/value-pipeline.md, phase 0).
  if scene.profiles.len == 0 or scene.profiles[^1].nodeId != nodeId:
    return
  let entry = scene.profiles.pop()
  let node = scene.nodes.getOrDefault(nodeId, nil)
  let nodeType = if node.isNil: "" else: node.nodeType
  markRuntimeCheckpoint("node:done", currentSceneId = scene.id.string, contextEvent = context.event,
    nodeId = nodeId.int, nodeType = nodeType, keyword = entry.keyword)
  var profile = %*{"event": "interpreter:node:profile", "sceneId": scene.id.string,
    "nodeId": nodeId.int, "nodeType": nodeType, "keyword": entry.keyword, "dataNode": asData,
    "durationMs": (epochTime() - entry.startedAt) * 1000.0}
  if asData:
    profile["valueKind"] = %($value.kind)
    profile["valueBytes"] = %value.approxByteSize()
    if value.kind == fkImage and not value.img.isNil:
      profile["valueWidth"] = %value.img.width
      profile["valueHeight"] = %value.img.height
    when GraphRuntime:
      if value.kind == fkSpool:
        profile["valueTier"] = %(if value.sp.isFileBacked(): "storage" else: "memory")
        profile["valueTotalBytes"] = %value.sp.len
  let after = renderMemoryInUse()
  if entry.memoryBefore.known and after.known:
    profile["heapDeltaBytes"] = %(after.bytes - entry.memoryBefore.bytes)
  when GraphRuntime:
    let plan = scene.imageFusionPlans.getOrDefault(nodeId, nil)
    if not plan.isNil:
      # Applied: the offer was made. Claimed: the planned producer took it. A
      # persistent applied-but-unclaimed edge is a producer allocating its own
      # value while the plan says fused.
      profile["fusion"] = %*{"input": plan.inputName, "applied": entry.fit.len > 0,
        "claimed": entry.fit.len > 0 and context.decodeTargetClaimedBy == plan.producerNodeId,
        "tier": (if entry.tier == iftLiveCanvas: "liveCanvas" else: "ownedScratch"),
        "plannedTier": (if plan.tier == iftLiveCanvas: "liveCanvas" else: "ownedScratch"),
        "producerNodeId": plan.producerNodeId.int, "forwardedThrough": plan.inPlaceNodeIds.len,
        "fit": entry.fit}
    let bounds = scene.imageBoundsPlans.getOrDefault(nodeId, nil)
    if not bounds.isNil:
      profile["bounds"] = %*{"input": bounds.inputName, "applied": entry.boundsWidth > 0,
        "claimed": entry.boundsWidth > 0 and context.decodeBoundsClaimedBy == bounds.producerNodeId,
        "producerNodeId": bounds.producerNodeId.int, "width": entry.boundsWidth,
        "height": entry.boundsHeight}
  scene.logger.log(profile)

proc contextValue(ctx: ptr JSContext, context: ExecutionContext, key: string): JSValue =
  ## `context.<key>` in a snippet. The canvas size is this run's (a cell's
  ## inside render/split); undefined without a canvas.
  case key
  of "loopIndex": nimIntToJS(ctx, context.loopIndex.int32)
  of "loopKey": nimStringToJS(ctx, context.loopKey)
  of "event": nimStringToJS(ctx, context.event)
  of "payload": jsonToJS(ctx, context.payload)
  of "hasImage": nimBoolToJS(ctx, context.hasImage)
  of "imageWidth", "imageHeight":
    if context.hasImage and not context.image.isNil:
      nimIntToJS(ctx, (if key == "imageWidth": context.image.width else: context.image.height).int32)
    else:
      jsUndefined(ctx)
  of "round":
    # The run draws a round panel's whole canvas (app_runtime's context.round):
    # a scene's graph can split another way there.
    let config = if context.scene.isNil: nil else: context.scene.frameConfig
    nimBoolToJS(ctx, not config.isNil and panelIsRound(config.device) and context.hasImage and
      not context.image.isNil and context.image.width == config.renderWidth() and
      context.image.height == config.renderHeight())
  else: jsUndefined(ctx)

proc programOp(scene: InterpretedFrameScene, ctx: ptr JSContext, op: ProgramOp, argc: int,
    argv: ptr UncheckedArray[JSValueConst]): JSValue =
  ## The natives. Most take a node id first; the log lines are written by the
  ## program itself (`L`), which costs the program's memory and not flash.
  let context = scene.programCtx
  # Outside a run there is no context to work in. Only what the kit hands a
  # snippet is answered then (its console, `state` and `context`, which a
  # scene's code can keep and call from a timer): any other native has
  # nothing to do, and reading the context it was not given was a crash.
  if context.isNil and op notin {opLog, opStateRead, opContextRead}:
    return JS_ThrowInternalError(ctx, "no run in progress")
  template a(i: int): JSValueConst = (if i < argc: argv[i] else: jsUndefined(ctx))
  proc num(ctx: ptr JSContext, v: JSValueConst): int {.inline.} =
    var n: int32
    discard JS_ToInt32(ctx, addr n, v)
    n.int
  let id = num(ctx, a(0)).NodeId
  result = jsUndefined(ctx)
  case op
  of opGet:
    let app = scene.appOf(id)
    let cache = scene.cacheConfigs.getOrDefault(id)
    if not cache.enabled:
      return scene.hold(ctx, getInterpretedApp(app.appKeyword, app, context))
    let key = scene.takeCacheInputKey(id)
    let expr = scene.cacheExpressionKey(ctx, a(1))
    let found = scene.cacheLookup(id, cache, key, expr, true)
    if found.hit:
      return scene.hold(ctx, found.value)
    let wasRemaking = context.remakingCachedValue
    context.remakingCachedValue = found.remake
    var fresh: Value
    try:
      fresh = getInterpretedApp(app.appKeyword, app, context)
      scene.cacheStore(id, context, cache, key, expr, fresh)
    finally:
      context.remakingCachedValue = wasRemaking
    result = scene.hold(ctx, fresh)
  of opRun:
    let app = scene.appOf(id)
    scene.cacheInputKeys.del(id)
    runInterpretedApp(app.appKeyword, app, context)
  of opSet:
    let app = scene.appOf(id)
    let field = toNimString(ctx, a(1))
    let value = scene.held(ctx, a(2))
    setInterpretedAppField(app.appKeyword, app, field, value)
    let cache = scene.cacheConfigs.getOrDefault(id)
    if cache.enabled and cache.inputEnabled:
      scene.cacheInputKeys.mgetOrPut(id, @[]).setInputKey(field, value)
  of opInputImage:
    # A producer failed. It may have taken the decode target first, the state
    # mayMutateImageInPlace reads as "the chain fused", and the error image
    # can be the live canvas: the clearance goes, then the error is painted.
    context.inPlaceImageNodes = @[]
    let app = scene.appsByNodeId.getOrDefault(id, nil)
    if not app.isNil:
      scene.paintInputError(app, toNimString(ctx, a(1)), toNimString(ctx, a(2)), context)
  of opPre:
    result = JS_NewInt32(ctx, scene.offerImageHints(id, scene.appOf(id).appKeyword, context).int32)
  of opPost:
    withdrawImageHints(scene.appOf(id).appKeyword, num(ctx, a(1)), context)
  of opState:
    result = scene.hold(ctx, scene.stateValue(toNimString(ctx, a(0))))
  of opToJs:
    result = valueToJS(ctx, scene.held(ctx, a(0)))
  of opFromJs:
    result = scene.hold(ctx, jsValueToValue(ctx, a(0), toNimString(ctx, a(1))))
  of opZero:
    # The zero a value of this type gets when it failed: a code node's
    # argument (spread-safe: "" or [] rather than null), or its result.
    let kind = toNimString(ctx, a(0))
    result = scene.hold(ctx, if num(ctx, a(1)) == 0: zeroValueForCodeArgType(kind)
      elif kind.len == 0: VNone()
      elif kind == "string": VString("")
      else: valueFromJsonByType(newJNull(), kind))
  of opDispatch:
    result = scene.hold(ctx, scene.dispatchNode(id, jsValueToJson(ctx, a(1)), context))
  of opChildState:
    scene.ensureChildScene(id).child.state[toNimString(ctx, a(1))] = valueToJson(scene.held(ctx, a(2)))
  of opScene:
    scene.runChildScene(id, context)
  of opCacheKey:
    scene.cacheInputKeys.mgetOrPut(id, @[]).setInputKey(toNimString(ctx, a(1)), scene.held(ctx, a(2)))
  of opCacheLookup:
    let key = scene.takeCacheInputKey(id)
    let expr = scene.cacheExpressionKey(ctx, a(2))
    let found = scene.cacheLookup(id, scene.cacheConfigs.getOrDefault(id), key, expr, num(ctx, a(1)) != 0)
    if found.hit:
      return scene.hold(ctx, found.value)
    scene.cachePending[id] = (key, expr)
    result = JS_NewInt32(ctx, -1)
  of opCacheStore:
    let pending = scene.cachePending.getOrDefault(id)
    scene.cachePending.del(id)
    # Computed on degraded inputs (a producer failed and was zero-filled): the
    # value is this pass's only, never pinned in the cache as real data.
    if num(ctx, a(2)) != 0:
      scene.cacheStore(id, context, scene.cacheConfigs.getOrDefault(id), pending.key, pending.expr,
        scene.held(ctx, a(1)))
  of opMatch:
    var i = 0
    while i + 1 < argc:
      if not eventPayloadValueMatches(context.payload, toNimString(ctx, a(i)), toNimString(ctx, a(i + 1))):
        return jsFalse(ctx)
      i += 2
    result = jsTrue(ctx)
  of opBackground:
    paintPendingBackground(context)
  of opProfileStart:
    scene.profileStart(id, num(ctx, a(1)) != 0, context)
  of opProfileEnd:
    scene.profileEnd(id, num(ctx, a(1)) != 0, scene.held(ctx, a(2)), context)
  of opLog:
    # A line the program wrote: whose scene it is, what `out of memory`
    # means here, and (second argument) the event's payload where the
    # event's may be logged.
    var entry = jsValueToJson(ctx, a(0))
    if entry.kind == JObject:
      entry[if entry.hasKey("parentSceneId"): "parentSceneId" else: "sceneId"] = %scene.id.string
      let message = entry{"message"}
      if not message.isNil and message.kind == JString:
        entry["message"] = %describeJsError(message.getStr())
      if argc > 1 and not context.isNil:
        entry = withEventPayload(entry, context.event, context.payload)
      scene.logger.log(entry)
  of opLogOutput:
    logCodeNodeOutput(FrameScene(scene), id, scene.held(ctx, a(1)))
  of opStateRead:
    let key = toNimString(ctx, a(0))
    if scene.state.hasKey(key):
      result = jsonToJS(ctx, scene.state[key])
  of opContextRead:
    if not context.isNil:
      result = contextValue(ctx, context, toNimString(ctx, a(0)))
  # What the program apps (scene_compiler.ProgramApps) do that JavaScript
  # cannot: logic/setAsState's write, logic/nextSleepDuration's sleep,
  # logic/breakIfRendering's question.
  of opStateWrite:
    scene.state[toNimString(ctx, a(0))] = jsValueToJson(ctx, a(1))
  of opNextSleep:
    var seconds: float64
    discard JS_ToFloat64(ctx, addr seconds, a(0))
    context.nextSleep = seconds
  of opRendering:
    result = nimBoolToJS(ctx, scene.isRendering)

proc programNative(ctx: ptr JSContext, thisVal: JSValueConst, argc: cint, argv: ptr JSValueConst,
    magic: cint, data: ptr JSValue): JSValue {.cdecl.} =
  ## Every native the program calls. The interpreter clock stops while one
  ## runs (an app may wait on the network), as for any binding; the run's
  ## wall-clock deadline does not.
  # A handle (runtime.programHandle), never the address itself: the value
  # crosses JavaScript, where a number is a double and a pointer is not a number.
  var handle: int32
  discard JS_ToInt32(ctx, addr handle, data[])
  let scene {.cursor.} = cast[InterpretedFrameScene](programScene(handle))
  if scene.isNil:
    # A native outlived its scene: say so as a JavaScript error instead of
    # running programOp against nil.
    return JS_ThrowInternalError(ctx, "program native without a scene (handle %s)",
      $handle)
  let guard = guardForContext(ctx)
  enterNativeCall(guard)
  # An app's get is its own phase (`app`, and inside it `get`); timing it here
  # too would count it twice.
  let timed = probeOn and ProgramOp(magic) != opGet
  let started = if timed: getMonoTime() else: MonoTime()
  try:
    result = programOp(scene, ctx, ProgramOp(magic), argc.int, cast[ptr UncheckedArray[JSValueConst]](argv))
  except Exception as e:
    result = throwNimError(ctx, e)
  if timed:
    probeAdd(phNative, (getMonoTime() - started).inNanoseconds)
  leaveNativeCall(guard)
  if guard != nil and guard.wallTripped:
    JS_FreeValue(ctx, result)
    result = JS_ThrowInternalError(ctx, "%s",
      deadlineTripMessage(max(1, renderDeadlineBudgetMs()), true).cstring)
    JS_SetUncatchableException(ctx, 1)

proc graphOf(source: ExportedInterpretedScene): SceneGraph =
  ## The scene's edges, read by its first instance and shared by the rest.
  if source.graph.isNil:
    source.graph = sceneGraph(source.nodes, source.edges)
  source.graph

proc programProfile(scene: InterpretedFrameScene): bool {.inline.} =
  scene.frameConfig != nil and scene.frameConfig.debug

proc programFor(scene: InterpretedFrameScene): CompiledScene =
  ## The scene's program: made by the first instance of the scene and shared
  ## (a split may draw one scene many times), and made again when the debug
  ## profile is switched on or off.
  let profile = scene.programProfile
  if not scene.program.isNil and scene.program.profile == profile:
    return scene.program
  if scene.graphApp.int != 0:
    # A scene of nodes on the graph interpreter: one app, which listens for
    # what its event nodes name.
    result = CompiledScene(profile: profile, wholeFrame: true, sceneApp: scene.graphApp, sceneImage: scene.graphApp)
    for node in scene.source.nodes:
      if node.nodeType == "event":
        let event = node.data{"keyword"}.getStr()
        if event notin result.listens: result.listens.add event
    return
  let source = scene.source
  if source.isNil:
    return scene.program
  if source.compiled.isNil or source.compiled.profile != profile:
    source.compiled =
      if source.oneApp:
        # A scene that says it is one app has no program: runSceneApp renders
        # it. Its nodes are the reader's (sceneAppGraph): the event, the app,
        # the render/image that draws it.
        CompiledScene(profile: profile, listens: @["render"], wholeFrame: true,
          sceneApp: source.nodes[1].id, sceneImage: source.nodes[2].id)
      else:
        when GraphRuntime: compileScene(graphOf(source), profile)
        else: CompiledScene(profile: profile) # no nodes: its background
  source.compiled

proc programFailure(scene: InterpretedFrameScene, message: string): ref Exception =
  scene.logger.log(%*{"event": "interpreter:programError", "sceneId": scene.id.string, "error": message})
  newException(JSException, "Evaluation failed: " & message)

proc snippetFailure(scene: InterpretedFrameScene, k: int, message: string, line: int): ref Exception =
  ## Snippet `k` of the program does not compile, at `line` of its own.
  let snippet = scene.program.snippets[k]
  let error = message & " (line " & $line & ")"
  if snippet.kind == psCache:
    if scene.source.isNil:
      return scene.programFailure(message)
    let program = compileScene(graphOf(scene.source), scene.program.profile,
      scene.program.brokenCache & @[(snippet.nodeId, error)])
    scene.program = program
    scene.source.compiled = program
    return nil
  scene.logNodeErrorPayload(snippet.nodeId, %*{"event": "interpreter:jsCompileError",
    "sceneId": scene.id.string, "nodeId": snippet.nodeId.int,
    "sourceKind": (if snippet.kind == psCode: "code" else: "inline"),
    "sourceName": snippet.name, "error": error, "snippet": snippet.snippet})
  newException(JSException, "Evaluation failed: " & error)

const SnippetCheckFile = "<frameos:snippet>"

proc snippetStaysInside(ctx: ptr JSContext, snippet: string, message: var string, line: var int): bool =
  ## Whether `snippet` is text the program can put between its parentheses
  ## (scene_compiler.snippetFunction) without the text closing them.
  ##
  ## The program holds every snippet as it was written, and a scene's code
  ## is anyone's: `1);…;(2` ends the wrapper early and runs what is between
  ## when the program loads, before any budget is counting, and with a `}`
  ## or two more it is out of the function that hides the kit and the
  ## natives from it. So each snippet is compiled alone first, in square
  ## brackets. What compiles there leaves every string, template and
  ## comment it opened closed, so the next snippet starts as it would alone;
  ## and the one bracket it can close without one of its own is a `]`, which
  ## the `(` in the program refuses. Whatever passes here is therefore an
  ## expression in the program, or a syntax error there (compileFailure).
  ## Every expression a pair of parentheses takes, a pair of brackets takes
  ## too, so nothing that ran before is refused.
  var plain = true
  for c in snippet:
    if c notin {'a'..'z', 'A'..'Z', '0'..'9', '_', '$', '.', ' '}:
      plain = false
      break
  if plain:
    return true # `state.title`: no bracket, quote or comment to ask about
  let text = "\"use strict\";[\n" & snippet & "\n]"
  let compiled = compileStack(ctx, JS_Eval(ctx, text.cstring, text.len.csize_t, SnippetCheckFile,
    (JS_EVAL_TYPE_GLOBAL or JS_EVAL_FLAG_COMPILE_ONLY or snippetEvalFlags).cint))
  if JS_IsException(compiled) == 0:
    JS_FreeValue(ctx, compiled)
    return true
  let details = jsExceptionDetails(ctx)
  message = details.message
  line = 1
  const at = SnippetCheckFile & ":"
  let found = details.stack.find(at)
  if found >= 0:
    var k = found + at.len
    var n = 0
    while k < details.stack.len and details.stack[k] in {'0'..'9'}:
      n = n * 10 + ord(details.stack[k]) - ord('0')
      inc k
    line = clamp(n - 1, 1, snippet.count('\n') + 1)
  false

proc compileFailure(scene: InterpretedFrameScene, message, stack: string): ref Exception =
  ## The program did not compile: the snippet the error is in (or that left
  ## something open the line after it) is named. A code node or an inline
  ## input that does not compile fails the scene, as it always did; a cache
  ## expression only loses its cache (nil: the program is made again with it
  ## left out).
  const at = ProgramFile & ":"
  var line = 0
  let found = stack.find(at)
  if found >= 0:
    var k = found + at.len
    while k < stack.len and stack[k] in {'0'..'9'}:
      line = line * 10 + ord(stack[k]) - ord('0')
      inc k
  var culprit = -1
  for k, snippet in scene.program.snippets:
    if snippet.firstLine > 0 and snippet.firstLine <= line and line <= snippet.lastLine + 1:
      culprit = k
  if culprit >= 0:
    let snippet = scene.program.snippets[culprit]
    return scene.snippetFailure(culprit, message, min(line, snippet.lastLine) - snippet.firstLine + 1)
  # Nothing of the scene's own: the program around it.
  scene.programFailure(message)

proc ensureProgram(scene: InterpretedFrameScene) =
  ## The scene's program evaluated into the programs' context, and its ways
  ## in kept.
  ensureSceneJs(scene)
  if scene.programReady and not scene.program.isNil and scene.program.profile == scene.programProfile:
    return
  # The debug profile was switched: the same context, another program.
  dropProgram(scene)
  scene.program = programFor(scene)
  let ctx = scene.js.context
  var attempts = 0
  while true:
    inc attempts
    if not scene.program.confined:
      var refused = false
      for k, snippet in scene.program.snippets:
        var message = ""
        var line = 1
        # firstLine 0: a cache expression already left out of the program.
        if snippet.firstLine > 0 and not snippetStaysInside(ctx, snippet.snippet, message, line):
          let failure = scene.snippetFailure(k, message, line)
          if not failure.isNil or attempts > 4:
            raise (if failure.isNil: newException(JSException, "Evaluation failed: " & message) else: failure)
          refused = true
          break
      if refused:
        continue # the program was made again without that cache expression
      scene.program.confined = true
    let source = scene.program.source
    # A function made and nothing called: a compile (compileStack).
    let fn = compileStack(ctx, JS_Eval(ctx, source.cstring, source.len.csize_t, ProgramFile,
      (JS_EVAL_TYPE_GLOBAL or snippetEvalFlags).cint))
    if JS_IsException(fn) == 0:
      # The context's kit, given the natives, is what the program is called
      # with (scene_compiler.ProgramKit).
      # The natives find their scene by a handle (programNative), not by the
      # address that handle stands for.
      var address = JS_NewInt32(ctx, programHandle(scene))
      let natives = JS_NewObject(ctx)
      for op in ProgramOp:
        discard JS_SetPropertyStr(ctx, natives, ProgramNativeNames[op],
          JS_NewCFunctionData(ctx, programNative, 2, op.ord.cint, 1, addr address))
      var argv = [natives]
      let kit = JS_Call(ctx, programKit(scene.js), jsUndefined(ctx), 1, addr argv[0])
      JS_FreeValue(ctx, natives)
      if JS_IsException(kit) != 0:
        JS_FreeValue(ctx, fn)
        raise newException(JSException, "Evaluation failed: " & jsExceptionDetails(ctx).message)
      argv[0] = kit
      let entries = JS_Call(ctx, fn, jsUndefined(ctx), 1, addr argv[0])
      JS_FreeValue(ctx, kit)
      JS_FreeValue(ctx, fn)
      if JS_IsException(entries) != 0:
        raise newException(JSException, "Evaluation failed: " & jsExceptionDetails(ctx).message)
      scene.programEntries[0] = JS_GetPropertyStr(ctx, entries, "ev")
      scene.programEntries[1] = JS_GetPropertyStr(ctx, entries, "flow")
      scene.programEntries[2] = JS_GetPropertyStr(ctx, entries, "data")
      JS_FreeValue(ctx, entries)
      scene.programReady = true
      return
    let details = jsExceptionDetails(ctx)
    let failure = scene.compileFailure(details.message, details.stack)
    if not failure.isNil or attempts > 4:
      raise (if failure.isNil: newException(JSException, "Evaluation failed: " & details.message) else: failure)

template programRun(scene: InterpretedFrameScene, context: ExecutionContext, entry: int,
    argument: JSValue, onResult: untyped) =
  ## One entry into the program: the context its natives work in, the
  ## interpreter-time budget (re-entrant: a flow inside a flow rides on its
  ## caller's), and the values its run made, dropped when the outermost run
  ## ends.
  ensureProgram(scene)
  let ctx {.inject.} = scene.js.context
  let savedContext = scene.programCtx
  scene.programCtx = context
  inc scene.programDepth
  var argv = [argument]
  scene.onSceneJsStack:
    try:
      withContextDeadline(ctx):
        let value {.inject.} = JS_Call(ctx, scene.programEntries[entry], jsUndefined(ctx), 1, addr argv[0])
        if JS_IsException(value) != 0:
          scene.raiseProgramError(ctx)
        try:
          onResult
        finally:
          JS_FreeValue(ctx, value)
    finally:
      JS_FreeValue(ctx, argv[0])
      scene.programCtx = savedContext
      dec scene.programDepth
      if scene.programDepth == 0:
        scene.values.setLen(0)

proc runSceneApp(scene: InterpretedFrameScene, context: ExecutionContext)
  ## Below, beside the listeners' error line.

const SceneAppFit = "stretch"
  ## How the picture of a scene that is one app lies over the canvas: as the
  ## render/image of the graph it stands for places it (scene_app.nim).

proc programEvent(scene: InterpretedFrameScene, context: ExecutionContext): int =
  ## The event's listeners; how many ran.
  if scene.program.sceneApp.int != 0:
    # A scene that is one app: it listens for `render` alone, or for what a
    # graph's event nodes name.
    if context.event != "render":
      return flowDynamicJsApp(scene.appOf(scene.program.sceneApp), context)
    scene.runSceneApp(context)
    return 1
  when GraphRuntime:
    programRun(scene, context, 0, nimStringToJS(scene.js.context, context.event)):
      var count: int32
      discard JS_ToInt32(ctx, addr count, value)
      result = count.int

proc programFlow(scene: InterpretedFrameScene, nodeId: NodeId, context: ExecutionContext) =
  ## The flow from a node: what an app's `execNode` runs. A scene that is one
  ## app has no node to run from.
  when defined(testing):
    if scene.graphApp.int != 0:
      discard graphValueForTest(scene.appOf(scene.graphApp), nodeId, context, flow = true)
  if scene.program.sceneApp.int != 0: return
  when GraphRuntime:
    programRun(scene, context, 1, JS_NewInt32(scene.js.context, nodeId.int32)):
      discard

proc programData(scene: InterpretedFrameScene, nodeId: NodeId, context: ExecutionContext): Value =
  ## A node's value: what an app's `getDataNode` reads. A scene that is one
  ## app has no node to read.
  when defined(testing):
    if scene.graphApp.int != 0: return graphValueForTest(scene.appOf(scene.graphApp), nodeId, context)
  if scene.program.sceneApp.int != 0: return VNone()
  when GraphRuntime:
    programRun(scene, context, 2, JS_NewInt32(scene.js.context, nodeId.int32)):
      result = scene.held(ctx, value)

# -------------------------
# Scene wiring helpers
# -------------------------

# -------------------------
# Scene lifecycle
# -------------------------


proc anInterval(scene: FrameScene, key: string, value: JsonNode): JsonNode {.noinline.} =
  ## What goes into the scene's state under `key`. The refresh interval's field
  ## holds a positive number of seconds; anything else said to it from outside
  ## (a 0 typed into a schedule entry or a control form to "turn it off", an
  ## emptied box, one a runtime before 2026.11.12 saved) is the scene's own
  ## default. The interval read it so already, but the state kept the 0, and a
  ## logic/nextSleepDuration fed from the same field (every photo sample)
  ## slept the shortest there is: a frame drew again a second after it had
  ## drawn. One proc for what a payload says and what a saved state holds: in
  ## each of the two places it was 273 bytes of an ESP32's flash.
  if key == scene.refreshIntervalKey and parseRefreshSeconds(value) <= 0:
    %scene.refreshIntervalDefault
  else:
    value

proc startChildScene(scene: InterpretedFrameScene, node: DiagramNode) =
  ## A scene node's scene, made when the scene that holds it starts.
  let childSceneId = node.data{"keyword"}.getStr().SceneId
  let exportedChild = resolveSceneExport(childSceneId)
  if exportedChild.isNil:
    raise newException(Exception,
      "Scene node references unknown scene id: " & childSceneId.string)
  # Its config is the child's initial state; the child's own init fires
  # its "init" event.
  let config = node.data{"config"}
  let child = exportedChild.init(childSceneId, scene.frameConfig, scene.logger,
    if not config.isNil and config.kind == JObject: config else: %*{})
  scene.sceneNodes[node.id] = child
  scene.sceneExportByNodeId[node.id] = exportedChild
  scene.logger.log(%*{
    "event": "initChildScene",
    "parentSceneId": scene.id.string,
    "nodeId": node.id.int,
    "childSceneId": childSceneId.string,
    "execution": if exportedChild of ExportedInterpretedScene: "interpreted" else: "native"
  })

proc graphSources(scene: InterpretedFrameScene, graph: GraphApp): JsonNode =
  ## The files of a graph's own apps, each node's under its folder: read from
  ## where the scene's JSON lives, an app several nodes run once. The main
  ## file is the interpreter itself (js_graph.nim), in the panel's pixels or
  ## in the app's as its apps' are.
  result = newJObject()
  var read = newSeq[JsonNode](graph.own.len)
  var main = "app.js"
  for i, own in graph.own:
    if own.same < i: read[i] = read[own.same]
    else:
      let keyword = own.node.data{"keyword"}.getStr()
      read[i] = appSourcesFor(scene, own.node, keyword)
      if not hasJsAppSource(read[i]): read[i] = retiredAppSources(keyword)
      if read[i].isNil: read[i] = newJObject()
    for name, text in read[i]:
      if name in ["app.tsx", "app.jsx"]: main = "app.jsx"
      result[own.folder & "/" & name] = text
  result[main] = %"graph"

proc initGraph(scene: InterpretedFrameScene, exported: ExportedInterpretedScene) =
  ## A scene of nodes on the graph interpreter (docs/graph-interpreter.md): it
  ## is one app, the interpreter, whose files are the scene's own apps.
  if exported.nodes.len == 0: return
  let graph = GraphApp(nodes: exported.nodes, edges: exported.edges,
    fields: if exported.stateFields.len > 0: exported.stateFields else: exported.publicStateFields)
  # Whose id its log lines carry: the event that draws the scene, else the
  # first event, else the first node.
  var named = exported.nodes[0]
  var rank = 0
  for node in exported.nodes:
    scene.nodes[node.id] = node
    let keyword = node.data{"keyword"}.getStr()
    case node.nodeType
    of "app":
      let inline = hasJsAppSource(node.data{"sources"})
      if inline or (not scene.apps.isNil and scene.apps.kind == JObject and scene.apps.hasKey(keyword)) or
          hasJsAppSource(retiredAppSources(keyword)):
        # Its own folder, named for the app: an error reads `clock/app.ts:12:3`.
        var n = 1
        var same = graph.own.len
        for i in countdown(graph.own.high, 0):
          if graph.own[i].node.data{"keyword"}.getStr() == keyword:
            inc n
            if not inline and not hasJsAppSource(graph.own[i].node.data{"sources"}): same = i
        graph.own.add GraphOwnApp(node: node, draws: isRetiredRenderApp(keyword), same: same,
          folder: keyword.replace('/', '.') & (if n > 1: "~" & $n else: ""))
    of "event":
      let wanted = if keyword == "render": 2 else: 1
      if wanted > rank:
        named = node
        rank = wanted
    of "scene": scene.startChildScene(node)
    else: discard
  # The one app there is says more.
  if graph.own.len == 1: named = graph.own[0].node
  let app = initGraphApp(scene, graph, named, proc (): JsonNode = scene.graphSources(graph))
  scene.graphApp = named.id
  scene.appsByNodeId[named.id] = app
  if app.dynamicJsAppSubscribes():
    scene.eventApps.add(named.id)

proc runGraphScene(scene: InterpretedFrameScene, nodeId: NodeId, state: JsonNode,
    context: ExecutionContext) {.nimcall.} =
  ## A scene node's turn in a flow of the graph interpreter's.
  if not state.isNil and state.kind == JObject:
    for key, value in state:
      scene.ensureChildScene(nodeId).child.state[key] = value
  scene.runChildScene(nodeId, context)

graphSceneRunner = runGraphScene

proc initScene(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger,
    persistedState: JsonNode): FrameScene =
  var exportedScene: ExportedInterpretedScene
  if uploadedScenes.hasKey(sceneId):
    exportedScene = uploadedScenes[sceneId]
  elif loadedScenes.hasKey(sceneId):
    exportedScene = loadedScenes[sceneId]
  else:
    raise newException(Exception, "Scene not found: " & sceneId.string)

  let scene = InterpretedFrameScene(
    id: sceneId,
    isRendering: false,
    frameConfig: frameConfig,
    logger: logger,
    refreshInterval: exportedScene.refreshInterval,
    refreshIntervalKey: exportedScene.refreshIntervalKey,
    refreshIntervalDefault: exportedScene.refreshIntervalDefault,
    renderScaleKey: exportedScene.renderScaleKey,
    renderScaleSetting: exportedScene.renderScaleSetting,
    fullScreenKey: exportedScene.fullScreenKey,
    fullScreenSetting: exportedScene.fullScreenSetting,
    backgroundColor: exportedScene.backgroundColor,
    backgroundColorKey: exportedScene.backgroundColorKey,
    state: %*{},
    apps: exportedScene.apps,
    customEventOrigins: exportedScene.customEventOrigins,
    eventMap: exportedScene.eventMap,
    shownName: exportedScene.name,
    refreshFollowsChildren: exportedScene.refreshFollowsChildren,
    followInterval: -1,
    layoutSceneId: exportedScene.layoutSceneId,
    layoutState: exportedScene.layoutState,
    publicStateFields: exportedScene.publicStateFields,
    source: exportedScene,
  )
  scene.execNode = proc(nodeId: NodeId, context: ExecutionContext) =
    programFlow(scene, nodeId, context)
  scene.getDataNode = proc(nodeId: NodeId, context: ExecutionContext): Value =
    programData(scene, nodeId, context)
  if persistedState.kind == JObject:
    for key in persistedState.keys:
      scene.state[key] = scene.anInterval(key, persistedState[key])

  # stateFields carries every field (including private ones); older callers
  # that only set publicStateFields still get their state seeded.
  let allStateFields =
    if exportedScene.stateFields.len > 0: exportedScene.stateFields
    else: exportedScene.publicStateFields
  var typeMap = initTable[string, string]()
  for field in allStateFields:
    typeMap[field.name] = field.fieldType
    if not scene.state.hasKey(field.name):
      let seed = stateFieldSeed(field)
      if not seed.isNil:
        scene.state[field.name] = seed
  stateFieldTypesByScene[sceneId] = typeMap
  scene.syncRefreshInterval()

  if exportedScene.oneApp:
    # A scene that is one app (docs/scene-apps.md) stands on that app alone:
    # no edge is read, nothing is planned, and no render/image app is made
    # to draw it (runSceneApp places its picture itself). The three nodes it
    # stands for stay as names, for the log lines and the editor.
    for node in exportedScene.nodes:
      scene.nodes[node.id] = node
    let node = exportedScene.nodes[1]
    let app = initInterpretedApp(node.data{"keyword"}.getStr(), node, scene)
    scene.appsByNodeId[node.id] = app
    if app.dynamicJsAppSubscribes():
      scene.eventApps.add(node.id)
    # What the planner gives that graph, for the debug profile's line: the
    # app is offered the canvas to draw into.
    scene.imageFusionPlans[exportedScene.nodes[2].id] = ImageFusionPlan(inputName: "image",
      tier: iftLiveCanvas, fit: SceneAppFit, producerNodeId: node.id)
  elif graphInterpreter:
    scene.initGraph(exportedScene)
  else:
    when GraphRuntime:
      # A scene of nodes: its edges read, its apps and child scenes made, its
      # image edges planned. First the nodes, and the edges as read once for
      # every instance of the scene
      # (scene_compiler.sceneGraph): which node feeds an app's field, for the
      # planner, and the node a `field/<name>` edge names, already in the app's
      # config (logic/ifElse's thenNode). The flow itself is the program's.
      scene.graph = graphOf(exportedScene)
      for node in exportedScene.nodes:
        scene.nodes[node.id] = node
        if node.nodeType in ["app", "code"]:
          let cache = readCacheConfig(node.data)
          if cache.enabled:
            scene.cacheConfigs[node.id] = cache
      for edge in scene.graph.ignored:
        logger.log(%*{"event": "initInterpretedEdge:ignored", "sceneId": scene.id.string, "edgeId": edge.id.int,
            "source": edge.source.int, "target": edge.target.int, "sourceHandle": edge.sourceHandle,
            "targetHandle": edge.targetHandle})

      # The apps, whose config holds what their `field/` edges name.
      for node in exportedScene.nodes:
        if node.nodeType == "app":
          let keyword = node.data{"keyword"}.getStr()
          if isProgramApp(keyword):
            # The program runs it (scene_compiler.ProgramApps): no app instance.
            continue
          let app = initInterpretedApp(keyword, node, scene)
          scene.appsByNodeId[node.id] = app
          if app.dynamicJsAppSubscribes():
            scene.eventApps.add(node.id)
        elif node.nodeType == "scene":
          scene.startChildScene(node)

      # What each image edge may skip materializing, after the apps exist: a
      # node whose behaviour comes from scene JSON (a dynamic JS app) is opaque
      # whatever its keyword declares. Then the edges the fusion planner left
      # materialized get the consumer's useful resolution passed upstream.
      let opaqueCheck: OpaqueCheck = proc (nodeId: NodeId): bool {.closure, gcsafe, raises: [].} =
        scene.appsByNodeId.getOrDefault(nodeId, nil).isDynamicJsApp()
      scene.planImageFusion(opaqueCheck)
      scene.planImageBounds(opaqueCheck)
    else:
      raise newException(ValueError, "Scene " & sceneId.string & " is a node graph: " & NoGraphError)

  # The program, made once per scene. A scene with code of its own compiles
  # it now, so a snippet that does not parse fails the scene here, naming
  # its node; one without needs no JavaScript until it runs.
  scene.program = programFor(scene)
  when GraphRuntime:
    if scene.program.snippets.len > 0:
      ensureProgram(scene)

  logger.log(%*{"event": "initInterpretedDone", "sceneId": sceneId.string, "nodes": scene.nodes.len,
      "edges": exportedScene.edges.len, "eventListeners": scene.program.listens.len,
      "apps": scene.appsByNodeId.len, "imageFusionPlans": scene.imageFusionPlans.len,
      "imageBoundsPlans": scene.imageBoundsPlans.len})

  # "init" fires here, once per scene instance and after its apps exist.
  if "init" in scene.program.listens:
    var initContext = ExecutionContext(scene: scene, event: "init", payload: scene.state,
      hasImage: false, loopIndex: 0, loopKey: ".")
    runEvent(scene, initContext)

  return scene

# -------------------------
# Events / rendering
# -------------------------


proc init*(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger,
    persistedState: JsonNode): FrameScene =
  ## A scene instance. Its apps read their files as they start; a JSON file
  ## on disk they share (a Pi's scenes.json.gz) is read once for all of them
  ## and let go after (sceneFilesText).
  when not defined(frameosEmbedded):
    inc sceneInitDepth
    try:
      result = initScene(sceneId, frameConfig, logger, persistedState)
    finally:
      dec sceneInitDepth
      if sceneInitDepth == 0:
        sceneFilesText = ("", "")
  else:
    result = initScene(sceneId, frameConfig, logger, persistedState)

proc applyPublicStateFromPayload(scene: InterpretedFrameScene, payload: JsonNode) =
  if payload.isNil or payload.kind != JObject: return
  for field in scene.publicStateFields:
    let key = field.name
    if payload.hasKey(key):
      var value = copy(payload[key])
      # Control forms deliver json fields as strings; parse them so state
      # nodes hand consumers real objects, like seeded defaults do
      if field.fieldType == "json" and value.kind == JString:
        try:
          value = parseJsonBounded(value.getStr())
        except CatchableError:
          discard
      value = scene.anInterval(key, value)
      if value != scene.state{key}:
        scene.state[key] = value

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc errorLine(scene: FrameScene, event: string, nodeId: NodeId, e: ref Exception): JsonNode =
  ## An error's log line: `nodeId` is how the editor puts it on its node
  ## (frameRuntimeErrors.ts).
  %*{"event": event, "sceneId": scene.id, "nodeId": nodeId.int, "error": $e.msg,
    "stacktrace": e.getStackTrace()}

proc logListenerError(scene: FrameScene, event: string, nodeId: NodeId, e: ref Exception) =
  let line = scene.errorLine("runEventInterpreted:error", nodeId, e)
  line["contextEvent"] = %event
  scene.logger.log(line)

proc runSceneApp(scene: InterpretedFrameScene, context: ExecutionContext) =
  ## The render of a scene that says it is one app (docs/scene-apps.md). It
  ## stands on that app alone: no program, and none of the graph it stands
  ## for either (no render/image app, no plan, no value handed between
  ## nodes). What that graph did is done here, in its order: the canvas is
  ## offered to the app as the place to draw (the planner's live-canvas
  ## fusion of a stretched image), its `get()` runs, an app that throws gets
  ## its error painted, the offer is withdrawn and the background still owed
  ## painted, and the picture is placed over the canvas (utils/place_image,
  ## render/image's own draw). The log lines, the node ids in them and the
  ## debug profile are those of the same scene written as its graph
  ## (test_scene_app.nim holds the two together). No node cache.
  if not context.hasImage or context.image.isNil:
    return # a render with no canvas has nowhere to draw
  let appId = scene.program.sceneApp
  let imageId = scene.program.sceneImage
  let profile = scene.program.profile
  let canvas = context.image
  try:
    if profile: scene.profileStart(imageId, false, context)
    let offered = context.decodeTargetImage.isNil and context.decodeTargetWidth == 0
    if offered:
      context.decodeTargetImage = canvas
      context.decodeTargetScalingMode = SceneAppFit
      context.decodeTargetNodeId = appId
      context.decodeTargetClaimedBy = 0.NodeId
      if scene.profiles.len > 0 and scene.profiles[^1].nodeId == imageId:
        scene.profiles[^1].fit = SceneAppFit
        scene.profiles[^1].tier = iftLiveCanvas
    var picture = canvas
    try:
      if profile: scene.profileStart(appId, true, context)
      if scene.graphApp.int != 0: forgetGraphScenes(scene.appOf(appId))
      let value = scene.appOf(appId).getDynamicJsApp(context)
      if profile: scene.profileEnd(appId, true, value, context)
      picture = value.asImage()
      if scene.graphApp.int != 0:
        runGraphScenes(scene.appOf(appId), context)
        fitGraphUis(scene.appOf(appId), context)
    except Exception as e:
      # An app that threw, or returned no picture: its error is the picture,
      # painted over the canvas (never a second full-frame image beside it).
      if scene.profiles.len > 0 and scene.profiles[^1].nodeId == appId:
        discard scene.profiles.pop()
      let line = scene.errorLine("interpreter:setField:error", imageId, e)
      line["input"] = %"image"
      line["producer"] = %appId.int
      scene.logger.log(line)
      paintPendingBackground(context)
      renderErrorInto(canvas, canvas.width, canvas.height, e.msg)
    if offered:
      context.decodeTargetImage = nil
      context.decodeTargetScalingMode = ""
      context.decodeTargetNodeId = 0.NodeId
    paintPendingBackground(context)
    # A picture that cannot be placed is the listener's error line below (the
    # graph's render/image painted it too: 520 B of the ESP32 image for a
    # draw that fails only when memory does).
    # `fitByApp`: the app took the canvas to paint itself (frameos.canvas())
    # and fitted its pictures where it placed them.
    placeImage(canvas, picture, scene, SceneAppFit, fitted = context.fitByApp)
    if profile: scene.profileEnd(imageId, false, VNone(), context)
  except Exception as e:
    if scene.profiles.len > 0 and scene.profiles[^1].nodeId == imageId:
      discard scene.profiles.pop()
    scene.logListenerError(context.event, imageId, e)

proc listensFor(scene: InterpretedFrameScene, event: string): bool {.inline.} =
  ## An event node of its own listens for `event`.
  not scene.program.isNil and event in scene.program.listens

proc appsHear(scene: InterpretedFrameScene, event: string): bool =
  ## A JS app subscribed to `event` by name, or through "*".
  for nodeId in scene.eventApps:
    if scene.appsByNodeId[nodeId].dynamicJsAppHears(event):
      return true

proc listensThrough(scene: FrameScene, event: string, wearer: FrameScene): bool =
  ## `wearer`: the scene this one is the layout of, asked already. It is also
  ## this layout's content slot, and asking it again never ends.
  if scene.isNil or not (scene of InterpretedFrameScene):
    return true
  let interpreted = InterpretedFrameScene(scene)
  if interpreted.listensFor(event) or uiListens(scene.id.string, event) or interpreted.appsHear(event):
    return true
  # A pointer event is built for a scene that listens, and what it embeds
  # hears it through that scene: its layout, the panels, its `<Scene>`s.
  let layout = scene.wornLayout
  if not layout.isNil and listensThrough(layout, event, scene):
    return true
  for slot in scene.slots:
    if slot.child != scene and slot.child != wearer and listensThrough(slot.child, event, nil):
      return true

proc sceneListensTo*(scene: FrameScene, event: string): bool =
  ## Whether the scene has an event node for `event`. The dispatcher builds an
  ## input event's payload only when this is true; a scene that is not
  ## interpreted keeps every event, because nothing here can tell. A press on
  ## the frame's keyboard hears its pointer to the end (a window of it dragged).
  (keysPointer > 0 and event in ["pointerMove", "pointerUp", "pointerCancel"]) or listensThrough(scene, event, nil)

proc sceneKeyboardAt*(sceneId: SceneId, x, y: int): bool =
  ## Whether the scene's keyboard on the screen (a JSX field's) is under
  ## (x, y), scene pixels: the hosts' `EventHost.keyboardAt`. The frame's
  ## keyboard while it is up, in the frame's.
  if frameKeyboard.sceneId.len > 0 and keysShown[0][2] > 0:
    return onKeys(x.float32, y.float32)
  ui_events.keyboardAt(sceneId.string, x.float32, y.float32)

proc takesPresses(scene: InterpretedFrameScene): bool =
  ## A listener of its own for what a press becomes.
  for event in ["pointerDown", "pointerUp", "tap", "doubleTap", "longPress"]:
    if scene.listensFor(event) or scene.appsHear(event):
      return true

proc pressTakenIn(scene: FrameScene; x, y: float32; wearer: FrameScene; depth: int): bool =
  ## The way a pointer event goes (routePointer): into the scene's layout, to
  ## the panel under it in that panel's coordinates, else the scene's own UI.
  if scene.isNil or depth > 8:
    return false
  if scene != wearer and not scene.wornLayout.isNil:
    return pressTakenIn(scene.wornLayout, x, y, scene, depth + 1)
  if scene of InterpretedFrameScene and InterpretedFrameScene(scene).takesPresses():
    return true
  for i in countdown(scene.slots.high, 0):
    template s: untyped = scene.slots[i]
    if x >= s.visible[0] and y >= s.visible[1] and x < s.visible[2] and y < s.visible[3]:
      if uiOverScene(scene.id.string, "pointerDown", x, y, -1):
        break
      return pressTakenIn(s.child, x - s.x.float32, y - s.y.float32, wearer, depth + 1)
  uiTakesPressAt(scene.id.string, x, y)

proc cursorIn(scene: FrameScene; x, y: float32; wearer: FrameScene; depth: int): CursorShape =
  ## The way a pointer goes (pressTakenIn): into the scene's layout, the
  ## layout's own UI where it draws over the scenes, else the panel under it
  ## in that panel's coordinates, else the scene's own UI.
  if scene.isNil or depth > 8:
    return csArrow
  if scene != wearer and not scene.wornLayout.isNil:
    return cursorIn(scene.wornLayout, x, y, scene, depth + 1)
  let own = uiCursorAt(scene.id.string, x, y)
  if own >= 0:
    return CursorShape(own)
  for i in countdown(scene.slots.high, 0):
    template s: untyped = scene.slots[i]
    if x >= s.visible[0] and y >= s.visible[1] and x < s.visible[2] and y < s.visible[3]:
      return cursorIn(s.child, x - s.x.float32, y - s.y.float32, wearer, depth + 1)
  csArrow

proc cursorShapeAt*(scene: FrameScene; x, y: int): CursorShape =
  ## The mouse cursor's shape at (x, y), the scene's pixels: what the JSX
  ## UI under it asks for (`cursor-*` classes, ui/events.uiCursorAt), through
  ## the layout and the scenes it shows, as the last render drew them; the
  ## arrow where nothing asks. What the Linux runner draws
  ## (frameos/cursor_panel.nim) and the browser preview shows.
  if onKeys(x.float32, y.float32): csArrow
  else: cursorIn(scene, x.float32, y.float32, nil, 0)

proc pressTakenAt*(scene: FrameScene; x, y: int): bool =
  ## Whether something on the frame does something with a press at (x, y), the
  ## scene's pixels. Asked at the moment of the press, of what the last render
  ## drew: an element with only an onClick hears no pointerDown, and a press
  ## near the edge of a touch panel is not delivered until it is known not to
  ## be a swipe. The frame's keyboard takes every press on it.
  onKeys(x.float32, y.float32) or pressTakenIn(scene, x.float32, y.float32, nil, 0)

type PressRect* = object
  ## One entry of a press map: x0, y0, x1, y1 in the scene's pixels, and
  ## whether a press there is taken. The first entry a press lands in answers.
  box*: array[4, float32]
  taken*: bool
  keys*: bool ## the frame's keyboard: a press there is a key, never an edge swipe
  element*: bool ## an element of a UI with a handler: its own box, which a
                 ## panel may light at the press before any render (fos_touch.c)

proc clipped(box, clip: array[4, float32]): array[4, float32] =
  [max(box[0], clip[0]), max(box[1], clip[1]), min(box[2], clip[2]), min(box[3], clip[3])]

proc nonEmpty(box: array[4, float32]): bool = box[2] > box[0] and box[3] > box[1]

proc pressMapIn(scene: FrameScene; dx, dy: float32; clip: array[4, float32]; wearer: FrameScene;
                depth: int; into: var seq[PressRect]) =
  ## pressTakenIn as a list: the layout first, a slot answering alone for its
  ## part (its child's entries, then the slot itself as untaken), then the
  ## scene's own UI.
  if scene.isNil or depth > 8 or not clip.nonEmpty:
    return
  if scene != wearer and not scene.wornLayout.isNil:
    pressMapIn(scene.wornLayout, dx, dy, clip, scene, depth + 1, into)
    return
  if scene of InterpretedFrameScene and InterpretedFrameScene(scene).takesPresses():
    into.add PressRect(box: clip, taken: true)
    return
  for i in countdown(scene.slots.high, 0):
    template s: untyped = scene.slots[i]
    let zone = clipped([dx + s.visible[0], dy + s.visible[1], dx + s.visible[2], dy + s.visible[3]], clip)
    if zone.nonEmpty:
      pressMapIn(s.child, dx + s.x.float32, dy + s.y.float32, zone, wearer, depth + 1, into)
      into.add PressRect(box: zone, taken: false)
  var regions: seq[array[4, float32]]
  uiPressRects(scene.id.string, regions)
  for region in regions:
    let box = clipped([dx + region[0], dy + region[1], dx + region[2], dy + region[3]], clip)
    if box.nonEmpty:
      into.add PressRect(box: box, taken: true, element: true)

proc pressMap*(scene: FrameScene; width, height: int): seq[PressRect] =
  ## pressTakenAt for the whole canvas at once, of what the last render drew:
  ## where a press does something, as a control plane hands it to a board
  ## with the picture (docs/server-rendering.md "The click"). An entry inside
  ## a taken one before it, or after one that covers the canvas, says nothing
  ## and is left out.
  var all: seq[PressRect]
  for box in keysShown:
    if box[2] > 0:
      all.add PressRect(box: [box[0], box[1], box[0] + box[2], box[1] + box[3]], taken: true, keys: true)
  pressMapIn(scene, 0, 0, [0'f32, 0, width.float32, height.float32], nil, 0, all)
  for entry in all:
    var said = true
    for earlier in result:
      if earlier.box[0] <= entry.box[0] and earlier.box[1] <= entry.box[1] and
          earlier.box[2] >= entry.box[2] and earlier.box[3] >= entry.box[3]:
        said = false
        break
    if said:
      result.add entry
  # A press that lands in nothing is not taken: untaken entries at the end say nothing.
  while result.len > 0 and not result[^1].taken:
    result.setLen(result.len - 1)

type PanelPressRect* = object
  ## A press map entry on the panel: whole pixels, x1 and y1 past the last.
  x0*, y0*, x1*, y1*: int
  taken*: bool
  keys*: bool ## the frame's keyboard (PressRect.keys)
  element*: bool ## one element's box (PressRect.element)

proc panelPressMap*(scene: FrameScene; canvasW, canvasH, rotate: int; flip: string;
                    maxEntries: int): seq[PanelPressRect] =
  ## pressMap on the panel's pixels, the canvas turned back by the frame's
  ## rotation and flip (utils/image panelToScenePoint the other way round),
  ## cut at `maxEntries`: a press past the cut is not clicked at, nothing
  ## worse. What a plane sends a board with its picture
  ## (wasm_main frameos_wasm_press_map) and what an ESP32 that runs its scene
  ## keeps after every render for its touch task (embedded_main
  ## fos_nim_press_map_impl): both click at a press without asking anyone.
  let
    turn = ((rotate mod 360) + 360) mod 360
    turned = turn in [90, 270]
    panelW = if turned: canvasH else: canvasW
    panelH = if turned: canvasW else: canvasH
  proc down(v: float32): int = int(v)
  proc up(v: float32): int =
    result = int(v)
    if result.float32 < v: result += 1
  for entry in pressMap(scene, canvasW, canvasH):
    if result.len == maxEntries:
      break
    var
      x0 = clamp(down(entry.box[0]), 0, canvasW)
      y0 = clamp(down(entry.box[1]), 0, canvasH)
      x1 = clamp(up(entry.box[2]), 0, canvasW)
      y1 = clamp(up(entry.box[3]), 0, canvasH)
    if x1 <= x0 or y1 <= y0:
      continue
    if flip in ["horizontal", "both"]:
      (x0, x1) = (canvasW - x1, canvasW - x0)
    if flip in ["vertical", "both"]:
      (y0, y1) = (canvasH - y1, canvasH - y0)
    let (px0, py0, px1, py1) = case turn
      of 90: (panelW - y1, x0, panelW - y0, x1)
      of 180: (panelW - x1, panelH - y1, panelW - x0, panelH - y0)
      of 270: (y0, panelH - x1, y1, panelH - x0)
      else: (x0, y0, x1, y1)
    result.add PanelPressRect(x0: px0, y0: py0, x1: px1, y1: py1, taken: entry.taken, keys: entry.keys,
                             element: entry.element)

proc runEventApps(scene: InterpretedFrameScene, context: ExecutionContext) =
  ## The onEvent of the JS apps that subscribed to this event. One that returns
  ## true is drawn again, as a run of a JSX handler is.
  var wantsRender = false
  for nodeId in scene.eventApps:
    let app = scene.appsByNodeId[nodeId]
    if app.dynamicJsAppHears(context.event):
      try:
        inc eventListenersRun
        if onEventDynamicJsApp(app, context):
          wantsRender = true
          if context.event in ["keyDown", "button"]:
            keysClaimed = true # its own: no Tab, Enter or Escape of the UI's (keysPlanned)
      except Exception as e:
        scene.logListenerError(context.event, nodeId, e)
  if wantsRender:
    rhythmMarkDue(scene)
    sendEvent("render", %*{}, eoScene)

{.pop.}

proc ensureCanvas(self: FrameScene, context: ExecutionContext) =
  ## A render a host started without a canvas (the browser's preview, a
  ## plane's render) gets a fresh one, as a Pi's runner hands in. Same
  ## rotation contract as runner.renderSceneImage: scenes render at the
  ## rotated dimensions; the output is rotated back to panel space afterwards
  ## (Pi: rotateDegrees; embedded: rotation-aware packers).
  if not context.hasImage or context.image.isNil:
    context.image = case self.frameConfig.rotate:
      of 90, 270: newImage(self.frameConfig.height, self.frameConfig.width)
      else: newImage(self.frameConfig.width, self.frameConfig.height)
    context.hasImage = true

proc runEventInner(self: FrameScene, context: ExecutionContext) =
  if not self.ownRun.isNil:
    # A built-in scene. What happens to it is what it draws next.
    if context.event != "render":
      rhythmMarkDue(self)
    self.ownRun(self, context)
    return
  var scene: InterpretedFrameScene = InterpretedFrameScene(self)
  markRuntimeCheckpoint("event:start", currentSceneId = self.id.string, contextEvent = context.event,
    clearNode = true)

  case context.event:
  of "setSceneState":
    if context.payload.hasKey("state") and context.payload["state"].kind == JObject:
      applyPublicStateFromPayload(scene, context.payload["state"])
    if context.payload.hasKey("render"):
      sendEvent("render", %*{}, eoSystem)
  of "setCurrentScene":
    if context.payload.hasKey("state") and context.payload["state"].kind == JObject:
      applyPublicStateFromPayload(scene, context.payload["state"])
  of "render":
    ensureCanvas(self, context)
    # Owed, not painted: whatever draws first pays it, and a first paint
    # that covers the canvas opaquely waives it (ExecutionContext's
    # backgroundPending). Paid below when nothing draws.
    context.backgroundColor = sceneBackgroundColor(scene)
    context.backgroundPending = true
    scene.slots.setLen(0)
    # One render listener whose flow is one node: what that node draws is the
    # whole frame.
    context.wholeFrame = not scene.program.isNil and scene.program.wholeFrame
  of "tap", "doubleTap", "longPress", "swipe", "pinch", "pointerDown", "pointerUp", "pointerMove", "pointerCancel",
     "uiTimer":
    # A JSX UI's handlers and hover:/active: classes, its fields and the
    # boxes that scroll (ui/events.nim). A run of a handler, a change in
    # what the pointer is over, a field's text or a scroll is a new picture.
    if not routePointer(scene, context) and dispatchUiEvent(self.id.string, context.event, context.payload):
      rhythmMarkDue(self)
      sendEvent("render", %*{}, eoScene)
  else:
    block:
      # Keys for a field and the wheel.
      if context.event == "wheel":
        # The box that scrolls under the pointer: in the scene there (a window,
        # a panel), in its own coordinates; this UI's own when that scene's
        # did not move, as a browser hands a wheel to the box around.
        wheelScrolled = false
        if (not routePointer(scene, context) or not wheelScrolled) and
            dispatchUiEvent(self.id.string, context.event, context.payload):
          rhythmMarkDue(self)
          sendEvent("render", %*{}, eoScene)
      elif context.event in ["keyDown", "textInput"]:
        # Due, as for a tap: the scene's own `render` asks for no fresh pass,
        # so a scene drawn into a layout's <yield />, a window or a split
        # would otherwise put back its last picture until its interval ran
        # out (the Terminal's typed line showed only after a click). A Tab,
        # Enter or Escape the keys took (keysPlanned) is no field's.
        if not (uiKeyTaken and context.event == "keyDown") and
            dispatchUiEvent(self.id.string, context.event, context.payload):
          rhythmMarkDue(self)
          sendEvent("render", %*{}, eoScene)
      else:
        uiSceneEvent(self.id.string)

  if scene.listensFor(context.event):
    # The listeners are the program's (a listener filtered out that leaves
    # none matched says so there). Each catches its own error; what reaches
    # here is what no JavaScript catch can stop, the run's deadline.
    try:
      eventListenersRun += programEvent(scene, context)
    except Exception as e:
      self.logListenerError(context.event, 0.NodeId, e)
  scene.runEventApps(context)
  # A render in which nothing drew still shows the background.
  paintPendingBackground(context)

proc resolvedRenderDeadlineMs(frameConfig: FrameConfig): int =
  if frameConfig != nil and frameConfig.js != nil and frameConfig.js.renderDeadlineMs >= 0:
    return frameConfig.js.renderDeadlineMs
  DefaultRenderDeadlineMs

proc resolvedDispatchBudget(frameConfig: FrameConfig): int =
  if frameConfig != nil and frameConfig.js != nil and frameConfig.js.dispatchBudget >= 0:
    return frameConfig.js.dispatchBudget
  DefaultDispatchBudget

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc renderChrome(host: FrameScene, context: ExecutionContext) =
  ## A render of a scene whose UI may have holes (a layout around its
  ## `<yield />`, a UI with `<Scene>`s). A pass the UI has nothing to do in
  ## never enters it: its picture is on the canvas already, or comes out of
  ## another frame buffer around the holes, and what is in the holes gets its turn.
  let decision = rhythmVisitChrome(host)
  if decision == rdKeep or decision == rdRestore:
    if decision == rdRestore:
      rhythmRestoreChrome(host, context.image)
    for i in 0 ..< host.slots.len:
      template s: untyped = host.slots[i]
      # A picture (not due, or the chrome would have run) is in the chrome's pixels.
      if s.hole:
        drawIntoHole(host, s.child, context.image, s.x.int, s.y.int, int(s.visible[2] - s.x), int(s.visible[3] - s.y),
          context, addSlot = false)
    return
  runEventInner(host, context)
  if rhythmChromeHasHoles(host):
    rhythmChromeRan(host, decision, context.nextSleep)

{.pop.}

# -------------------------
# The frame's keyboard
# -------------------------

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc placeKeys(self, layout: FrameScene, canvas: Image): int =
  ## Before the pass of the layout `self` wears: the frame's keyboard
  ## (ui/layout.nim KeyboardDock) while a field of `self`, or of the layout,
  ## has the keyboard on the screen up, docked at the bottom of the panel or,
  ## on a desktop, a window over every other, at the bottom of the desktop
  ## unless that covers the field, and where it was dragged to once it was.
  ## The docked one's top is returned, where the layout's canvas ends; -1 for
  ## none.
  result = -1
  template k: untyped = frameKeyboard
  var
    scale = 1'f32
    accents = 0
    field: array[4, float32]
    seen: array[5, float32]
  let floating = desktopShown()
  k.front = self.id.string
  k.around = layout.id.string
  k.desktop = floating
  # The scene's field, else the layout's own (a launcher's search), whose
  # canvas is the frame's.
  let owner =
    if canvas.isNil: ""
    elif keyboardState(self.id.string, scale, accents, field): self.id.string
    elif keyboardState(layout.id.string, scale, accents, field): layout.id.string
    else: ""
  if owner.len == 0:
    k.sceneId = ""
    k.svg = nil
    keysPointer = 0 # a press on it that outlived it is nobody's
    gripPointer = 0
  else:
    let
      w = canvas.width.float32
      h = canvas.height.float32
      opening = k.sceneId != owner or (k.grip > 0) != floating
    if opening:
      k.svg = nil
    k.sceneId = owner
    k.frameW = w
    k.frameH = h
    k.round = not floating and panelIsRound(self.frameConfig.device)
    if floating:
      let rows = keyboardHeight(int(h / scale)).float32 * scale
      k.grip = round(clamp(rows / scale / 10, 12, 24)) * scale
      k.w = round(min(w - 16 * scale, rows * 5 / 2))
      k.h = rows + k.grip
      if keysMoved:
        k.x = keysAt[0]
        k.y = keysAt[1]
      elif opening:
        k.x = round((w - k.w) / 2)
        k.y = h - k.h - 8 * scale
        var fieldY = field[1] + field[3]
        if owner == self.id.string:
          for slot in layout.slots:
            if slot.child == self:
              fieldY += slot.y
        if field[2] > 0 and fieldY > k.y:
          k.y = 8 * scale # the field is under it there
      k.x = clamp(k.x, 0, max(w - k.w, 0))
      k.y = clamp(k.y, 0, max(h - k.h, 0))
    else:
      let (top, tall) = keyboardBox(int(w / scale), int(h / scale), k.round)
      k.grip = 0
      k.x = 0
      k.y = round(top.float32 * scale)
      k.w = w
      k.h = if k.round: tall.float32 * scale else: h - k.y
      result = int(k.y)
    seen = [k.x, k.y, k.w, k.h, accents.float32]
  # The layout's canvas is the frame's; the scene's is placed as it is drawn.
  k.placed = owner.len > 0 and owner != self.id.string
  if k.placed:
    k.sceneX = 0
    k.sceneY = 0
  if seen != keysSeen:
    # It came, went or moved, or a key's row did: what the canvas holds where
    # it was is no scene's, and everything there draws again; the field's UI
    # lays it out where it is now.
    keysSeen = seen
    rhythmForgetCanvases()
    rhythmMarkDue(self)
    rhythmMarkDue(layout)

proc drawKeys(canvas: Image) =
  ## After the layout's pass: the frame's keyboard over all of it, as the
  ## field's UI laid it out.
  template k: untyped = frameKeyboard
  keysShown = default(array[2, array[4, float32]])
  if k.sceneId.len > 0 and not k.svg.isNil and not canvas.isNil:
    keysShown[0] = [k.x, k.y, k.w, k.h]
    keysShown[1] = k.accents
    discard renderSvgIntoTarget(k.svg, canvas)

proc keysTake(self, layout: FrameScene, context: ExecutionContext): bool =
  ## A pointer event on the frame's keyboard is the keyboard's: a window of it
  ## is dragged by its bar, and anything else goes to the field's UI in its
  ## scene's pixels, past the layout, so the focus, the order of the windows
  ## and the field stay as they are. A press that went down on it keeps it to
  ## the end.
  template k: untyped = frameKeyboard
  let payload = context.payload
  let owner = if k.sceneId == self.id.string: self elif k.sceneId == layout.id.string: layout else: nil
  if owner.isNil or payload.isNil or payload.kind != JObject:
    return false
  let
    event = context.event
    pid = payload{"pointerId"}.getInt(0) + 1
    # A gesture goes where it began.
    x = payload{"startX"}.getFloat(payload{"x"}.getFloat(-1)).float32
    y = payload{"startY"}.getFloat(payload{"y"}.getFloat(-1)).float32
    follows = event in ["pointerMove", "pointerUp", "pointerCancel"]
    lifted = event in ["pointerUp", "pointerCancel"]
    onBar = k.grip > 0 and y < k.y + k.grip and onKeys(x, y)
  if (if follows: keysPointer != pid else: not onKeys(x, y)):
    return false
  if event == "pointerDown":
    keysPointer = pid
    if onBar:
      gripPointer = pid
      gripFrom = [x - k.x, y - k.y]
  if lifted:
    keysPointer = 0
  if gripPointer == pid:
    if event == "pointerMove":
      keysAt = [payload{"x"}.getFloat().float32 - gripFrom[0], payload{"y"}.getFloat().float32 - gripFrom[1]]
      keysMoved = true
      sendEvent("render", %*{}, eoScene)
    elif lifted:
      gripPointer = 0
    return true
  if onBar or event == "wheel":
    return true # its bar is for dragging alone
  let inner = translatedPayload(payload, k.sceneX, k.sceneY)
  if owner.ownRun.isNil:
    if dispatchUiEvent(owner.id.string, event, inner, keysOnly = true):
      rhythmMarkDue(owner)
      sendEvent("render", %*{}, eoScene)
  else:
    # A built-in scene's form: its own run hit-tests it.
    rhythmMarkDue(owner)
    # The context first: built in the call, its `scene: owner` was the last
    # use of `owner`, which ORC moved into it before `owner.ownRun` was read
    # through the emptied variable (a nil load: every key on the scene
    # settings' keyboard rebooted an ESP32, 2026-11-23).
    let run = ExecutionContext(scene: owner, event: event, payload: inner, parent: context,
      loopIndex: context.loopIndex, loopKey: context.loopKey, nextSleep: -1)
    owner.ownRun(owner, run)
  true

{.pop.}

proc builtInLayout(self: FrameScene, inWindow: bool): FrameScene =
  ## The layout a built-in scene wears on this run. In a window (a run
  ## inside the layout of the frame's scene, drawn or clicked), none, as no
  ## scene in a window wears one: made there, it would be a second desktop
  ## inside the window.
  if inWindow: self.wornLayout else: ensureBuiltInLayout(self)

proc keyIds(self, layout: FrameScene): seq[string] =
  ## The UIs the keys walk as one: the scene's, then its layout's.
  result = @[self.id.string]
  if not layout.isNil:
    result.add layout.id.string

proc keysPlanned(self, layout: FrameScene, context: ExecutionContext): bool =
  ## Before anything hears it: whether this key or button is the keys' (Tab,
  ## Enter, Escape; ui/events.nim "keys", docs/jsx-ui.md "Keys"), for the
  ## scene's UIs and its layout's as one walk with one ring. A scene or a
  ## layout with an event node for it keeps it. The UIs then do nothing more
  ## with it (`uiKeyTaken`), and it is applied once the scene's and the
  ## layout's own code has heard it, unless that code took it (`keysClaimed`).
  for scene in [self, layout]:
    if not scene.isNil and scene of InterpretedFrameScene and
        InterpretedFrameScene(scene).listensFor(context.event):
      return false
  uiKeysFor(keyIds(self, layout), context.event, context.payload, dry = true)

proc keysTo(self, layout: FrameScene, context: ExecutionContext) =
  ## The keys' walk, applied: a new picture when it moved anything.
  if uiKeysFor(keyIds(self, layout), context.event, context.payload):
    rhythmMarkDue(self)
    if not layout.isNil:
      rhythmMarkDue(layout)
    sendEvent("render", %*{}, eoScene)

proc runEvent*(self: FrameScene, context: ExecutionContext) =
  ## Every run of a scene — a render, an event, a child scene's init — enters
  ## here on every host (runner.nim, embedded_runtime.nim, wasm_main.nim), so
  ## this is where the run's budgets are armed: the wall-clock deadline that
  ## counts native calls too, and the dispatch budget. Re-entrant: a nested run
  ## rides on the outer one's budgets (run_budget.nim).
  let armedHere = armRenderDeadline(resolvedRenderDeadlineMs(self.frameConfig))
  if armedHere:
    setDispatchBudget(resolvedDispatchBudget(self.frameConfig))
  # The outermost render is a pass: embedded scenes decide against its start
  # whether they are due (scene_rhythm.nim).
  let rendering = context.event == "render"
  let passStarted = rendering and rhythmEnterRender(self, if context.hasImage: context.image else: nil)
  if passStarted:
    frameKeyboard.desktop = false # until a desktop's pass says so (placeKeys)
  let outerYield = yieldScene
  try:
    # The layout wraps the frame's own scene and nothing else, so it comes to
    # life on the pass that starts here and is looked at no other time.
    let layout =
      if self == yieldScene: nil
      elif self of InterpretedFrameScene:
        (if passStarted: ensureLayoutScene(InterpretedFrameScene(self)) else: self.wornLayout)
      elif self.ownRun.isNil: nil
      # The switch that opens a built-in scene says which layout it wears and
      # what it opened over (`state.layout`): it goes on once the scene has
      # read that, not before. Made here, a layout chosen on the frame came
      # up without it, and a taskbar lost the scene's button (2026-11-25).
      elif context.event == "setCurrentScene": self.wornLayout
      else: builtInLayout(self, not yieldScene.isNil)
    # The frame's `back` while the scene's UI or its layout's has a field with
    # the keyboard (a <select>'s list, a link's code) up: that goes away, as
    # on a phone, and the scene, the layout and their apps hear nothing of
    # it. A built-in scene puts its own away (dismissKeyboard).
    if yieldScene.isNil and context.event == evBack and self.ownRun.isNil and
        uiBack(keyIds(self, layout)):
      rhythmMarkDue(self)
      if not layout.isNil:
        rhythmMarkDue(layout)
      sendEvent("render", %*{}, eoScene)
      return
    # The frame's scene, before any UI hears a key or a button: is it the
    # keys'? A built-in scene walks its own (its highlight, its form).
    let keys = yieldScene.isNil and context.event in ["keyDown", "button"]
    if keys:
      uiKeyTaken = self of InterpretedFrameScene and self.ownRun.isNil and keysPlanned(self, layout, context)
      keysClaimed = false
    if layout.isNil:
      if rendering:
        renderChrome(self, context)
      else:
        runEventInner(self, context)
    else:
      yieldScene = self
      if rendering:
        # A layout's nextSleep is the layout's: it never reaches the frame.
        let parentSleep = context.nextSleep
        # The scene's keyboard on the screen came or went: the layout draws
        # again, and may give the scene the whole panel to type on.
        let typing = ui_events.keyboardShown(self.id.string)
        if typing != layout.typing:
          layout.typing = typing
          rhythmMarkDue(layout)
        # The scene asks for the whole panel, or no longer does (its settings
        # on the frame changed it): the layout draws again, and may give it.
        let full = sceneWantsFullScreen(self)
        if full != layout.wrapsFullScreen:
          layout.wrapsFullScreen = full
          rhythmMarkDue(layout)
        # The keyboard is the frame's then (KeyboardDock): docked, the layout
        # is laid out in what it leaves above it. It is placed in the frame's
        # canvas, so a host that handed none (the browser's preview) has it
        # made now and not in the layout's run: placed in nothing, a field
        # drew a keyboard of its own inside its window (2026-11-26).
        ensureCanvas(self, context)
        let
          canvas = context.image
          top = placeKeys(self, layout, canvas)
        if top > 0:
          context.image = canvas.view(0, 0, canvas.width, top)
        let view = context.image
        let saved = rhythmEnterHole()
        context.nextSleep = -1
        runEvent(layout, context)
        rhythmLeaveChild(saved)
        context.nextSleep = parentSleep
        if top > 0:
          if context.image != view:
            canvas.draw(context.image) # an image of its own, nothing written through
          context.image = canvas
        drawKeys(context.image)
      elif context.event in PointerEvents:
        # Over the chrome it is the layout's; over the content it comes
        # back here through the layout's slots. On the frame's keyboard, the
        # keyboard's.
        if not keysTake(self, layout, context):
          runEvent(layout, context)
      else:
        runEventInner(self, context)
        # What is said to the scene's state is the scene's alone.
        if context.event != "setCurrentScene" and context.event != "setSceneState" and context.event != "uiTimer":
          runEvent(layout, context)
    if keys and uiKeyTaken and not keysClaimed:
      keysTo(self, layout, context)
  finally:
    yieldScene = outerYield
    if rendering:
      rhythmLeaveRender(self, passStarted)
    # The run may have moved the interval: a setSceneState from a control
    # panel, the scene's own code assigning `state.refreshInterval`, or (a
    # generated split) the time until its first panel is due.
    self.syncRefreshInterval()
    if armedHere:
      disarmRenderDeadline()
      setDispatchBudget(0)

proc runBuiltIn(self: FrameScene, context: ExecutionContext): bool =
  if self == yieldScene or self.state{"noLayout"}.getBool() or layoutFor(self.state{"layout", "sceneId"}.getStr()).len == 0:
    return false
  runEvent(self, context)
  true

builtInRunner = runBuiltIn

proc render*(self: FrameScene, context: ExecutionContext): Image =
  if TRACING:
    self.logger.log(%*{
      "event": "renderInterpreted",
      "sceneId": self.id,
      "width": self.frameConfig.width,
      "height": self.frameConfig.height
    })
  runEvent(self, context)
  result = context.image

proc clearRunNodeStacks*(scene: FrameScene) =
  ## After an out-of-memory abort (single_scene_host.recoverAbortedRun), for
  ## the scene and every child scene it holds: the runs of its program that
  ## the longjmp skipped never counted themselves out, and their values and
  ## profiles were left behind.
  if scene.isNil or not (scene of InterpretedFrameScene):
    return
  let interpreted = InterpretedFrameScene(scene)
  interpreted.programDepth = 0
  interpreted.programCtx = nil
  interpreted.values.setLen(0)
  interpreted.profiles.setLen(0)
  interpreted.cacheInputKeys.clear()
  yieldScene = nil # the same abort skipped the layout's `finally`
  clearRunNodeStacks(scene.wornLayout)
  for _, child in interpreted.sceneNodes:
    clearRunNodeStacks(child)

proc forgetSceneGraph*(scene: InterpretedFrameScene) =
  ## A scene that goes lets go of its apps, its values and its program (the
  ## hosts' teardown, scenes.nim and single_scene_host.nim, after its child
  ## scenes). Closures go first: they hold the scene, an ORC cycle otherwise.
  ## Its program's handle goes with the program, in cleanupSceneJs.
  scene.execNode = nil
  scene.getDataNode = nil
  # Before the apps are dropped: each JS app node owns a QuickJS runtime
  # with no destructor, so losing the last reference would leak it outright.
  for _, app in scene.appsByNodeId:
    releaseJsAppRuntime(app)
  scene.appsByNodeId.clear()
  scene.graph = nil
  scene.sceneNodes.clear()
  scene.sceneExportByNodeId.clear()
  scene.eventApps = @[]
  scene.nodes.clear()
  scene.values = @[]
  scene.cacheValues.clear()
  scene.cacheTimes.clear()
  scene.cacheKeys.clear()
  scene.cacheExprs.clear()
  scene.cacheInputKeys.clear()
  cleanupSceneJs(scene)

proc dumpHook*(s: var string, v: StateFieldOption) =
  ## Round-trips back to the shape it came in as: a bare string unless it
  ## carries a label of its own.
  if v.label == "" or v.label == v.value:
    dumpHook(s, v.value)
  else:
    s.add("{\"value\":")
    dumpHook(s, v.value)
    s.add(",\"label\":")
    dumpHook(s, v.label)
    s.add('}')

proc dumpHook*(s: var string, v: SplitLayoutMarker) =
  s.add(if v.present: "{}" else: "null")

proc dumpHook*(s: var string, v: Color) =
  s.add('"')
  s.add(toHtmlHex(v))
  s.add('"')

# -------------------------
# Reading scenes.json
# -------------------------
#
# jsony's untyped pieces (strings, numbers, JsonNode, skipping a value) and a
# loop per type over the keys. jsony read this JSON straight into the types
# until 2026-11-14, and its generic typed parse was 27 KB of the ESP32
# firmware, all for this one call; a tree from std/json walked afterwards was
# a third the size and three times slower, which a deep sleeper pays on every
# wake. The loops read the JSON as jsony did: a key names a field by its name
# or its snake_case form ("type" is the node's, the edge's and the field's
# kind), the last of a repeated key wins, an absent key leaves the default, a
# JSON field keeps the value it was given (null included), unknown keys are
# skipped without being built, and node ids are numbered in the order the
# document names them. Where jsony refused a value of the wrong type (a number
# for a name, null for a list) the loops take the default instead: a scene
# that fails to parse takes the whole frame down. tests/test_scene_reader.nim
# reads every repo and e2e scene both ways and compares.
#
# Two things are not jsony's any more, because a scene's JSON is anyone's and
# jsony calls itself once for every `[` or `{` it meets: a value passed over is
# counted through (skipJson), and a value kept as JSON is read to MaxJsonDepth
# levels and no deeper (readJson). A few thousand brackets in a node's data
# were the end of an ESP32's 40 KB render stack, and of any thread's on a Pi
# with a few hundred thousand.

proc mapSourceNodeId*(source: string): NodeId =
  ## The runtime's id for a node id as the scene JSON wrote it: one table for
  ## every scene loaded, so the same name is the same node across reloads.
  if nodeMappingTable.hasKey(source):
    return nodeMappingTable[source]
  globalNodeCounter += 1
  result = NodeId(globalNodeCounter)
  nodeMappingTable[source] = result

proc skipJson(s: string, i: var int) =
  ## The value at `i` passed over without being built, its brackets counted
  ## and never recursed into, strings jumped as they are (jsony's skipValue
  ## built each one to drop it, an app's whole source among them). As lenient
  ## as that was about what is between the brackets; where there is no value
  ## (a `,` or the caller's own closing bracket) nothing is consumed. Text
  ## that ends early leaves `i` at its end, where the caller's loop raises.
  var depth = 0
  while true:
    eatSpace(s, i)
    if i >= s.len:
      return
    case s[i]
    of '{', '[':
      inc depth
      inc i
    of '}', ']':
      if depth == 0:
        return
      dec depth
      inc i
    of '"':
      inc i
      while i < s.len and s[i] != '"':
        if s[i] == '\\': inc i
        inc i
      i = min(i + 1, s.len)
    of ',', ':':
      if depth == 0:
        return
      inc i
    else:
      discard parseSymbol(s, i)
    if depth == 0:
      return

proc openValue(s: string, i: var int, open: char): bool =
  ## At `open` ('{' or '['): consumes it. At anything else (null, a number, the
  ## other bracket): skips that value, and the field keeps its default.
  eatSpace(s, i)
  if i < s.len and s[i] == open:
    inc i
    return true
  skipJson(s, i)

proc expectChar(s: string, i: var int, c: char) =
  ## jsony's eatChar, which is a template: its message is built once here.
  eatSpace(s, i)
  if i < s.len and s[i] == c:
    inc i
  else:
    raise newException(jsony.JsonError, "Expected " & c & " at offset " & $i)

proc moreItems(s: string, i: var int, close: char): bool =
  ## Before the next key or item of the object or list `openValue` opened:
  ## false at its end, `close` consumed. The end of the text or the other
  ## bracket raises, so a broken scene can never loop here.
  eatSpace(s, i)
  if i < s.len and s[i] == ',':
    inc i
    eatSpace(s, i)
  if i >= s.len or s[i] in {'}', ']'}:
    expectChar(s, i, close)
    return false
  true

proc readKey(s: string, i: var int): string =
  parseHook(s, i, result)
  expectChar(s, i, ':')

proc readText(s: string, i: var int): string =
  ## A string; null and anything else are "" (anything else is skipped).
  eatSpace(s, i)
  if i < s.len and s[i] in {'"', 'n'}:
    parseHook(s, i, result)
  elif i < s.len and s[i] in {'-', '+', '0'..'9', 't', 'f'}:
    result = parseSymbol(s, i) # a number or a boolean, as written
  else:
    skipJson(s, i)

proc readNumber(s: string, i: var int): float =
  eatSpace(s, i)
  if i < s.len and s[i] in {'-', '+', '0'..'9'}:
    parseHook(s, i, result)
  else:
    skipJson(s, i)

proc readFlag(s: string, i: var int): bool =
  eatSpace(s, i)
  if i < s.len and s[i] in {'t', 'f'}:
    parseHook(s, i, result)
  else:
    skipJson(s, i)

proc readJson(s: string, i: var int, depth = 0): JsonNode =
  ## A value kept as JSON (a node's data, a field's value, an app's files),
  ## as jsony's parseHook reads one (which still reads the strings, the
  ## numbers and the rest), to MaxJsonDepth levels (utils/json_depth.nim):
  ## what nests deeper is null, and the scene around it loads.
  eatSpace(s, i)
  if i >= s.len or s[i] notin {'{', '['}:
    parseHook(s, i, result)
    return
  if depth >= MaxJsonDepth:
    skipJson(s, i)
    return newJNull()
  let isObject = s[i] == '{'
  inc i
  result = if isObject: newJObject() else: newJArray()
  while moreItems(s, i, if isObject: '}' else: ']'):
    if isObject:
      let key = readKey(s, i)
      result[key] = readJson(s, i, depth + 1)
    else:
      result.add readJson(s, i, depth + 1)

proc readNode(s: string, i: var int): DiagramNode =
  result = DiagramNode()
  var source = ""
  while moreItems(s, i, '}'):
    case readKey(s, i)
    of "id":
      source = readText(s, i)
      result.id = mapSourceNodeId(source)
    of "data": result.data = readJson(s, i)
    of "type", "nodeType", "node_type": result.nodeType = readText(s, i)
    else: skipJson(s, i)
  # The id as the scene wrote it goes on the node's data, as
  # `__frameosSourceNodeId`: the name an error line gives the editor.
  if source.len > 0:
    if result.data.isNil or result.data.kind != JObject:
      result.data = newJObject()
    if not result.data.hasKey("__frameosSourceNodeId"):
      result.data["__frameosSourceNodeId"] = newJString(source)

proc readEdge(s: string, i: var int): DiagramEdge =
  result = DiagramEdge()
  while moreItems(s, i, '}'):
    case readKey(s, i)
    of "id": result.id = mapSourceNodeId(readText(s, i))
    of "source": result.source = mapSourceNodeId(readText(s, i))
    of "target": result.target = mapSourceNodeId(readText(s, i))
    of "sourceHandle", "source_handle": result.sourceHandle = readText(s, i)
    of "targetHandle", "target_handle": result.targetHandle = readText(s, i)
    of "data": result.data = readJson(s, i)
    of "type", "edgeType", "edge_type": result.edgeType = readText(s, i)
    else: skipJson(s, i)

proc readOption(s: string, i: var int): StateFieldOption =
  ## A select option is stored either as "value" (the value doubles as the
  ## label) or as {"value": .., "label": ..}. Editors have also shipped numbers
  ## and half-filled objects, and a scene that fails to parse takes the whole
  ## frame down, so take whatever is there.
  eatSpace(s, i)
  if i < s.len and s[i] == '{':
    inc i
    while moreItems(s, i, '}'):
      case readKey(s, i)
      of "value": result.value = readText(s, i)
      of "label": result.label = readText(s, i)
      else: skipJson(s, i)
  else:
    result.value = readText(s, i) # a list is nothing usable, and skipped
  if result.label == "":
    result.label = result.value

proc readField(s: string, i: var int): StateField =
  result = StateField()
  while moreItems(s, i, '}'):
    case readKey(s, i)
    of "name": result.name = readText(s, i)
    of "label": result.label = readText(s, i)
    of "type", "fieldType", "field_type": result.fieldType = readText(s, i)
    of "value": result.value = readJson(s, i)
    of "options":
      result.options = @[]
      if openValue(s, i, '['):
        while moreItems(s, i, ']'):
          result.options.add(readOption(s, i))
    of "placeholder": result.placeholder = readText(s, i)
    of "required": result.required = readFlag(s, i)
    of "secret": result.secret = readFlag(s, i)
    of "persist": result.persist = readText(s, i)
    of "access": result.access = readText(s, i)
    of "showIf", "show_if": result.showIf = readJson(s, i)
    of "role": result.role = readText(s, i)
    else: skipJson(s, i)

proc readSettings(s: string, i: var int): FrameSceneSettings =
  result = FrameSceneSettings()
  while moreItems(s, i, '}'):
    case readKey(s, i)
    # A color that does not parse refuses the scene, as it always has.
    of "backgroundColor", "background_color": result.backgroundColor = parseHtmlColor(readText(s, i))
    of "refreshInterval", "refresh_interval": result.refreshInterval = readNumber(s, i)
    of "renderScale", "render_scale": result.renderScale = readNumber(s, i)
    of "fullScreen", "full_screen": result.fullScreen = readFlag(s, i)
    # The split drawer's layout is the editor's; the runtime only asks
    # whether it is there.
    of "splitScreenLayout", "split_screen_layout":
      eatSpace(s, i)
      result.splitScreenLayout.present = i < s.len and s[i] == '{'
      skipJson(s, i)
    of "isLayout", "is_layout": result.isLayout = readFlag(s, i)
    of "desktop": result.desktop = readFlag(s, i)
    # "WxH", handed to a desktop as is: the layout reads it (app.frame.scenes).
    of "windowSize", "window_size": result.windowSize = readText(s, i)
    # One path, checked once here: what is not an icon is none.
    of "icon": result.icon = sceneIconPath(readText(s, i))
    # Its name ("Photos"), handed to a desktop as is, like the window size.
    of "category": result.category = readText(s, i)
    # The file types it opens ("pdf"), listed as they are, like its category.
    of "opens": result.opens = readText(s, i)
    else: skipJson(s, i)

proc readList[T](s: string, i: var int, read: proc(s: string, i: var int): T {.nimcall.}): seq[T] =
  ## A list of objects; an item that is not one (null) is skipped.
  if openValue(s, i, '['):
    while moreItems(s, i, ']'):
      if openValue(s, i, '{'):
        result.add(read(s, i))

proc readApps(s: string, i: var int, keyword: string): JsonNode =
  ## A scene's `apps`, two ways, nothing else of them built:
  ## - `keyword` "": the keywords the scene carries the source of, each an
  ##   empty object. The runtime asks nothing else of a scene's apps (their
  ##   config, fields and defaults are each app's config.json), and their
  ##   files are read again from where the scene's JSON lives when an
  ##   interpreter starts.
  ## - a keyword: that app's `sources`, nil without them.
  if not openValue(s, i, '{'):
    return nil
  if keyword.len == 0:
    result = newJObject()
  while moreItems(s, i, '}'):
    let key = readKey(s, i)
    if keyword.len == 0:
      skipJson(s, i)
      result[key] = newJObject()
    elif key == keyword and openValue(s, i, '{'):
      while moreItems(s, i, '}'):
        if readKey(s, i) == "sources": result = readJson(s, i)
        else: skipJson(s, i)
    else:
      skipJson(s, i)

proc sceneAppGraph(scene: FrameSceneInput) =
  ## A scene that is one app (`"app": "<key>"`, no nodes; scene_app.nim) as
  ## its three nodes, in this order: the `render` event, the app, and the
  ## render/image that draws the app's picture over the canvas. The scene has
  ## no program (`programFor`): `runSceneApp` renders it. An `app` that names
  ## no entry of the scene's `apps` is no app: a built-in's keyword never
  ## gets in this way.
  if scene.apps.isNil or scene.apps.kind != JObject or not scene.apps.hasKey(scene.app) or
      scene.apps[scene.app].kind != JObject:
    scene.app = ""
    return
  var i = 0
  scene.nodes = readList(sceneAppNodesText(scene.app), i, readNode)
  i = 0
  scene.edges = readList(SceneAppEdgesText, i, readEdge)

proc readScene(s: string, i: var int, withFiles: bool): FrameSceneInput =
  ## `withFiles`: the apps' files stay in `apps` (sfResident).
  result = FrameSceneInput()
  while moreItems(s, i, '}'):
    case readKey(s, i)
    of "id": result.id = readText(s, i).SceneId
    of "name": result.name = readText(s, i)
    of "nodes": result.nodes = readList(s, i, readNode)
    of "edges": result.edges = readList(s, i, readEdge)
    of "apps": result.apps = if withFiles: readJson(s, i) else: readApps(s, i, "")
    of "fields": result.fields = readList(s, i, readField)
    of "settings": result.settings = if openValue(s, i, '{'): readSettings(s, i) else: nil
    of "origin": result.origin = readJson(s, i)
    of "customEvents", "custom_events": result.customEvents = readJson(s, i)
    of "eventMap", "event_map": result.eventMap = readJson(s, i)
    of "layout": result.layout = readJson(s, i)
    of "app": result.app = readText(s, i)
    else: skipJson(s, i)
  if result.app.len > 0:
    # A scene with nodes is its nodes, whatever its `app` says.
    if result.nodes.len == 0: sceneAppGraph(result)
    else: result.app = ""

proc appSourcesInObject(s: string, i: var int, sceneId, keyword: string, found: var JsonNode): bool =
  ## Inside an object of a scene JSON (one scene, or an upload's
  ## `{"scenes": [...]}`): the `sources` of app `keyword` when this object is
  ## scene `sceneId`, read and nothing else built. True once found.
  var id = ""
  var sources: JsonNode = nil
  while moreItems(s, i, '}'):
    let key = readKey(s, i)
    if key == "id":
      id = readText(s, i)
    elif not defined(frameosEmbedded) and key == "scenes" and openValue(s, i, '['):
      # An upload, state/uploaded.json: a Pi's. A board's slot is one scene.
      while moreItems(s, i, ']'):
        if openValue(s, i, '{') and appSourcesInObject(s, i, sceneId, keyword, found):
          return true
    elif key == "apps":
      sources = readApps(s, i, keyword)
    else:
      skipJson(s, i)
  if id == sceneId and not sources.isNil:
    found = sources
    return true

proc appSourcesInJson*(text, sceneId, keyword: string): JsonNode =
  ## One app's files out of a scene JSON: a list of scenes, one scene, or an
  ## upload (`{"scenes": [...]}`). nil when it has none.
  var i = 0
  eatSpace(text, i)
  if i >= text.len:
    return nil
  if text[i] == '[':
    inc i
    while moreItems(text, i, ']'):
      if openValue(text, i, '{') and appSourcesInObject(text, i, sceneId, keyword, result):
        return
  elif text[i] == '{':
    inc i
    discard appSourcesInObject(text, i, sceneId, keyword, result)

# -------------------------
# Scene registry (loader)
# -------------------------

proc buildInterpretedSceneExport(scene: FrameSceneInput): ExportedInterpretedScene =
  # A scene without settings has their defaults, on black.
  let settings = if scene.settings != nil: scene.settings else: FrameSceneSettings(backgroundColor: color(0, 0, 0))
  # The refresh interval is a state field: the scene's own (by role or by
  # name), where the scene put it, or an implicit public one added last.
  let refresh = resolveRefreshInterval(scene.fields, settings.refreshInterval)
  ExportedInterpretedScene(
    name: scene.name,
    nodes: scene.nodes,
    edges: scene.edges,
    apps: if scene.apps.isNil: %*{} else: scene.apps,
    oneApp: scene.app.len > 0,
    files: scene.files,
    stateFields: refresh.fields,
    customEventOrigins: declaredCustomEventOrigins(scene.customEvents),
    # The installed copy's rules as they came; nil when there are none, so
    # the dispatcher's check per event is one nil test (event_map.nim).
    eventMap: if scene.eventMap.isNil or scene.eventMap.kind != JArray or
      scene.eventMap.len == 0: nil else: scene.eventMap,
    # A scene the split drawer generated draws nothing of its own that
    # changes: it waits for its panels, but never renders more often than
    # its own interval (scene_rhythm.nim).
    refreshFollowsChildren: settings.splitScreenLayout.present,
    # The install's layout, read here so that nothing else knows its shape.
    isLayout: settings.isLayout,
    isDesktop: settings.isLayout and settings.desktop,
    windowSize: settings.windowSize,
    icon: settings.icon,
    category: settings.category,
    opens: settings.opens,
    layoutSceneId: scene.layout{"sceneId"}.getStr().SceneId,
    layoutState: scene.layout{"state"},
    # Fields without an explicit access default to public for interpreted
    # scenes to keep older scenes.json exports controllable.
    publicStateFields: refresh.fields.filterIt(it.access != "private"),
    persistedStateKeys: refresh.fields.filterIt(it.persist == "disk").mapIt(it.name),
    refreshIntervalKey: refresh.key,
    refreshIntervalDefault: refresh.defaultSeconds,
    refreshIntervalImplicit: refresh.implicit,
    # Its own render scale, over the frame's: a role field, else the setting.
    renderScaleKey: renderScaleFieldKey(scene.fields),
    # Out of range is ignored where it is read (sceneRenderScale).
    renderScaleSetting: settings.renderScale,
    # Whether it asks its layout for the whole panel: a role field, else the
    # setting (full_screen.nim).
    fullScreenKey: fullScreenFieldKey(scene.fields),
    fullScreenSetting: settings.fullScreen,
    # Its background from a role field, over the setting (scene_background).
    backgroundColorKey: backgroundColorFieldKey(scene.fields),
    init: init,
    render: render,
    runEvent: runEvent,
    refreshInterval: refresh.defaultSeconds,
    backgroundColor: settings.backgroundColor
  )

proc parseInterpretedSceneInputs*(data: string, files = SceneFiles()): seq[FrameSceneInput] =
  ## scenes.json, an array of scenes ("Reading scenes.json" above). `files`:
  ## where the apps' files are read again; anything but sfResident leaves
  ## them out of the scenes.
  if data == "":
    return @[]
  var i = 0
  expectChar(data, i, '[') # anything but a list refuses the payload
  while moreItems(data, i, ']'):
    if openValue(data, i, '{'):
      let scene = readScene(data, i, files.kind == sfResident)
      scene.files = files
      result.add(scene)

proc parseInterpretedSceneInput*(data: string, files = SceneFiles()): seq[FrameSceneInput] =
  ## ONE scene object, as an ESP32 keeps each scene in a file of its own:
  ## read in place, where wrapping it in brackets for the list reader was a
  ## second copy of the whole scene in one block, at the moment a scene
  ## switch has the least room (the reTerminal E1003's switch storm,
  ## 2026-11-15). Anything but an object is no scene.
  var i = 0
  if openValue(data, i, '{'):
    let scene = readScene(data, i, files.kind == sfResident)
    scene.files = files
    result.add(scene)
  eatSpace(data, i)
  if i < data.len:
    raise newException(jsony.JsonError, "Unexpected text after the scene at offset " & $i)

proc buildInterpretedScenes*(scenes: seq[FrameSceneInput]): Table[SceneId, ExportedInterpretedScene] =
  result = initTable[SceneId, ExportedInterpretedScene]()
  for scene in scenes:
    result[scene.id] = buildInterpretedSceneExport(scene)

proc parseInterpretedScenes*(data: string, files = SceneFiles()): Table[SceneId, ExportedInterpretedScene] =
  ## The deployed scenes (scenes.json), and their order (sceneOrderSnapshot).
  result = initTable[SceneId, ExportedInterpretedScene]()
  let scenes = parseInterpretedSceneInputs(data, files)
  deployedSceneOrder = @[]
  if scenes.len == 0:
    return
  for scene in scenes:
    try:
      result[scene.id] = buildInterpretedSceneExport(scene)
      deployedSceneOrder.add(scene.id)
    except Exception as e:
      echo "Warning: Failed to load interpreted scene: ", e.msg

type InterpretedScenesLoadError* = object of CatchableError
  ## The scene payload on disk could not be read. Named so the fatal-startup
  ## path can say which file and why: "Unable to detect compressed data
  ## format" on its own tells nobody that a deploy landed a corrupt
  ## scenes.json.gz and that a redeploy is the fix.

proc loadInterpretedScenesFromDisk*(): Table[SceneId, ExportedInterpretedScene] =
  when defined(frameosEmbedded):
    # The firmware's scenes come from its scene store (embedded_runtime's
    # setSceneCatalog fills the cache); there is no environment and no
    # working directory to find a scenes.json in, so this always came back
    # empty there. Not compiling the reader is 2.2 KB of flash.
    return initTable[SceneId, ExportedInterpretedScene]()
  let configuredFile = getEnv("FRAMEOS_SCENES_JSON")
  var sourcePath = ""
  var compressed = false

  if configuredFile.len > 0:
    if configuredFile.endsWith(".gz") and fileExists(configuredFile):
      sourcePath = configuredFile
      compressed = true
    elif fileExists(configuredFile):
      sourcePath = configuredFile
  elif fileExists("./scenes.json.gz"):
    sourcePath = "./scenes.json.gz"
    compressed = true
  elif fileExists("./scenes.json"):
    sourcePath = "./scenes.json"

  if sourcePath.len == 0:
    when compileOption("threads"):
      deployedScenesDigest = ""
    return initTable[SceneId, ExportedInterpretedScene]()

  let encoded =
    try:
      readFile(sourcePath)
    except CatchableError as e:
      raise newException(InterpretedScenesLoadError,
        "Could not read the scenes from " & sourcePath & ": " & e.msg)

  let decoded =
    if compressed:
      try:
        uncompress(encoded)
      except CatchableError as e:
        raise newException(InterpretedScenesLoadError,
          "The scenes on this frame are corrupt: " & sourcePath & " (" & $encoded.len &
          " bytes) could not be decompressed: " & e.msg & ". Deploy the frame again.")
    else:
      encoded

  try:
    # Each app's files are read again from this file when its interpreter
    # starts (appSourcesFromFiles): the parsed scenes keep none of them.
    result = parseInterpretedScenes(decoded, SceneFiles(kind: sfJson, path: sourcePath))
  except CatchableError as e:
    raise newException(InterpretedScenesLoadError,
      "The scenes on this frame are corrupt: " & sourcePath & " could not be parsed: " &
      e.msg & ". Deploy the frame again.")
  when compileOption("threads"):
    # By content, not by file time: an upgrade copies scenes.json.gz into the
    # new release unchanged.
    deployedScenesDigest = getMD5(decoded)

proc replaceInterpretedScenesCache*(scenes: Table[SceneId, ExportedInterpretedScene], newSet = true) =
  ## `newSet`: false for an ESP32 making another scene of the same set
  ## resident; a layout missing from the set stays missing then.
  if newSet:
    forgetMissingLayouts()
  loadedScenes = scenes
  allScenesLoaded = true
  lastInterpretedScenesLoadError = ""

proc addInterpretedSceneToCache*(scene: FrameSceneInput) =
  ## Alongside what is already resident: how the ESP32's one-scene-at-a-time
  ## loader brings in the scenes a resident scene embeds (a split's panels),
  ## through `sceneLoader`.
  loadedScenes[scene.id] = buildInterpretedSceneExport(scene)

proc removeInterpretedSceneFromCache*(sceneId: SceneId) =
  ## A scene added beside the others going again: the browser preview's store
  ## preview, discarded (scene_store_preview.nim).
  loadedScenes.del(sceneId)

proc loadInterpretedScenesForStartup*(): Table[SceneId, ExportedInterpretedScene] =
  ## `loadInterpretedScenesFromDisk` for callers that cannot afford to raise.
  ##
  ## scenes.nim reads the scene table into a module-level `var`, which Nim
  ## runs before `main` — so an exception there escapes the fatal-startup
  ## handler in frameos.nim entirely and kills the process before the logger,
  ## the boot guard, the error screen or the retry timer exist. A deploy that
  ## loses its writes does exactly that: ext4 holds a just-written
  ## scenes.json.gz in delayed allocation, and a frame that resets inside that
  ## window comes back with a file that has a size and no blocks — 21 KB of
  ## NULs that zippy cannot inflate. The frame then restarted every five
  ## seconds forever with nothing on the panel and nothing in the log but the
  ## traceback (ukseraamike, 2026-09-14: 2893 restarts in one boot).
  ##
  ## So: record the failure and hand back an empty table. The result is
  ## deliberately *not* cached, so the next read tries the disk again and a
  ## redeploy heals the frame without a restart.
  try:
    result = loadInterpretedScenesFromDisk()
    lastInterpretedScenesLoadError = ""
  except CatchableError as e:
    lastInterpretedScenesLoadError = e.msg
    result = initTable[SceneId, ExportedInterpretedScene]()

proc getInterpretedScenes*(): Table[SceneId, ExportedInterpretedScene] =
  if allScenesLoaded:
    return loadedScenes

  let scenes = loadInterpretedScenesForStartup()
  if lastInterpretedScenesLoadError.len > 0:
    return scenes
  replaceInterpretedScenesCache(scenes)

  return loadedScenes
