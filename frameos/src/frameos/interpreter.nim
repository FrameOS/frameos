import frameos/utils/failing
import frameos/utils/json_fields
import frameos/types
import frameos/values
import frameos/spool
from frameos/apps as frameos_apps import spoolDir, renderWidth, renderHeight
from frameos/utils/image import renderError, renderErrorInto, scaleAndDrawImage, renderListIntoTarget,
  renderSvgIntoTarget
from frameos/utils/memory import renderMemoryInUse, availableRenderBytes,
  availableRenderHeadroomBytes, runsAsEmbedded, roomForImage, roomForImageAsIs, imageBytes
when defined(testing):
  from frameos/utils/memory import availableRenderBytesOverride
when defined(memProbe): import frameos/utils/memory
import frameos/js_runtime/app_runtime
import frameos/js_runtime/runtime
import frameos/js_runtime/burrito
import frameos/scene_app
import frameos/retired_apps
import frameos/channels
import frameos/js_runtime/run_budget
import frameos/event_log
import frameos/events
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
from frameos/panel_shape import glassCorners, panelIsRound
import frameos/cursor_shape
export cursor_shape
from frameos/ui/theme import themeSource
import frameos/utils/canvas_log
from frameos/utils/svg_frames import takePanelRegion, restorePanelRegion, forgetPanelRegions, keepPanelChrome
import frameos/events_gen
from frameos/frame_settings_hooks import framePageWithheld
import std/hashes
from frameos/utils/app_images import paintPendingBackground
from frameos/utils/place_image import placeImage
from frameos/utils/asset_colors import forgetFittedPhotos
import tables, json, os, zippy, chroma, pixie, sequtils, options, strutils, times, math
import frameos/utils/json_depth
import frameos/utils/json_text
# What a scene's dispatch node may not reach is the contract's: every event
# whose `origins` (docs/events-contract.json) does not list "scene".

var eventListenersRun* {.threadvar.}: int
  ## Counts every event listener a run has started. Nothing in the runtime
  ## reads it any more (the render rule is the dispatcher's, and looks at scene
  ## state); the event fixtures do, to say how many listeners an event reached.

when not defined(frameosEmbedded):
  var
    sceneInitDepth {.threadvar.}: int
    sceneFilesText {.threadvar.}: tuple[path, text: string]
      ## While a scene instance is made (init): the JSON file its apps read
      ## their files from, read and inflated once.

proc appSourcesInJson*(text, sceneId, keyword: string): JsonNode
proc mapSourceNodeId*(source: string): NodeId
var sceneFileReader*: proc (sceneId: SceneId): string {.nimcall, gcsafe.}
  ## The host's text of a scene (sfHost); "" for none. An ESP32's slot file
  ## (embedded_runtime.nim, from the slot cache when it has it), the browser
  ## preview's payload (wasm_main.nim).

var systemAppSources*: proc (sceneId, keyword: string): JsonNode {.nimcall.}
  ## A system app's files, from the image (system/apps.nim): its config.json
  ## and its main file, which on an ESP32 is the image's bytecode.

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
  ## One way out on a device: a `return` is every local let go again.
  if scene of InterpretedFrameScene:
    # Only for an app the scene names (a built-in one is in no file).
    let interpreted = InterpretedFrameScene(scene)
    let source = interpreted.source
    if not (source.isNil or interpreted.apps.isNil or interpreted.apps.kind != JObject or
        not interpreted.apps.hasKey(keyword)):
      let files = source.files
      try:
        case files.kind
        of sfResident:
          discard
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
            result = appSourcesInJson(sceneFileReader(scene.id), scene.id.string, keyword)
        of sfSystem:
          if not systemAppSources.isNil:
            result = systemAppSources(scene.id.string, keyword)
      except CatchableError:
        result = nil

proc appSourcesFor(scene: FrameScene, node: DiagramNode, keyword: string): JsonNode =
  ## Where an app's files are, in order: the node's own (an inline app), the
  ## scene's `apps` while it keeps them, the scene's JSON where it lives.
  result = node.data{"sources"}
  if not hasJsAppSource(result):
    result = appSourcesFromSceneApps(scene, keyword)
  if not hasJsAppSource(result):
    result = appSourcesFromSceneFiles(scene, keyword)

proc initInterpretedApp(keyword: string, node: DiagramNode, scene: FrameScene): AppRoot =
  let sources = appSourcesFor(scene, node, keyword)
  if hasJsAppSource(sources):
    # Compiled and let go: an interpreter that starts again (after a
    # teardown, or memory running short) reads its files again.
    let reload = proc (): JsonNode = appSourcesFor(scene, node, keyword)
    return initDynamicJsApp(keyword, node, scene, sources, reload)
  # No app is built into the runtime: a scene carries the source of its own.
  failValue("App '" & keyword & "' has no source in the scene")


# -------------------------
# Cache utilities
# -------------------------


# -------------------------
# Global registries/state
# -------------------------

var globalNodeCounter = 0
var nodeMappingTable = initTable[string, NodeId]()
var stateFieldTypesByScene = initTable[SceneId, Table[string, string]]()
var allScenesLoaded = false
var loadedScenes = initTable[SceneId, ExportedInterpretedScene]()
var uploadedScenes = initTable[SceneId, ExportedInterpretedScene]()
var systemScenes = initTable[SceneId, ExportedInterpretedScene]()
  ## The system apps' scenes (system/apps.nim, docs/system-apps.md): in no
  ## scene list, never replaced by a push, their JavaScript in the system
  ## runtime.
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
    result = not yieldScene.isNil and isDesktopOpen(yieldScene.wornLayout)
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
  if hole:
    # A hole whose holes moved (a window dragged) and that is not due: its
    # pixels from where the pass before showed it, not a run of its scene.
    var recordCame = false
    let moved = decision == rdRepaint and rhythmMoveHole(child, given, recordCame)
    rhythmHoleShown(child, given)
    if moved:
      if not recordCame:
        takePanelRegion(given)
      return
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

proc setAll(into, values: JsonNode) =
  ## Every key of `values` set in `into`, both objects: one loop for the
  ## places a state takes another's keys.
  for key, value in values.pairs:
    into[key] = value

proc askRender(due: FrameScene = nil, origin = eoScene) {.noinline.} =
  ## A scene asks for a render: one call where it does. `due`: the scene that
  ## is drawn anew in it, due or not (scene_rhythm.nim).
  rhythmMarkDue(due)
  sendEvent("render", newJObject(), origin)

proc logScene(scene: FrameScene, event, key, value: string) =
  scene.logger.log(objectOf({"event": event, "sceneId": scene.id.string, key: value}))

proc renderContext(scene: FrameScene, image: Image, parent: ExecutionContext): ExecutionContext =
  ExecutionContext(scene: scene, image: image, hasImage: true, event: "render",
    payload: %*{}, parent: parent, loopIndex: 0, loopKey: ".", nextSleep: -1)

proc systemSceneOf(sceneId: SceneId): ExportedInterpretedScene =
  ## A system app's scene by the id it runs under: a scene's own settings on a
  ## desktop (`system/sceneSettings#<scene>`, event_loop.settingsWindows) are
  ## instances of the settings' one scene.
  result = systemScenes.getOrDefault(sceneId, nil)
  if result.isNil and isSceneSettings(sceneId.string):
    result = systemScenes.getOrDefault(SceneSettingsId.SceneId, nil)

proc resolveSceneExport(sceneId: SceneId): ExportedScene =
  ## The scene with this id, resident or read in, nil when there is none. An
  ## uploaded one comes before a deployed one, as in scenes.nim.
  result = systemSceneOf(sceneId)
  if result.isNil:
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
  ## A system app's scene is never replaced.
  loadedScenes.getOrDefault(sceneId, nil) == exported or systemSceneOf(sceneId) == exported

proc dropLayout(layout: FrameScene) =
  ## A layout the frame stopped wearing: its interpreters go with it, its
  ## context with its JS apps in it (evaluated again if it is worn again).
  if layout of InterpretedFrameScene:
    for child in InterpretedFrameScene(layout).sceneNodes.values:
      dropLayout(child)
    releaseJsAppRuntime(InterpretedFrameScene(layout).app)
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

proc keepOpenScenes(state: JsonNode) =
  if not state.isNil and state.kind == JObject:
    let open = state{"openScenes"}
    if not open.isNil and open.kind == JArray:
      carriedOpen = newJObject()
      for key in CarriedOpenKeys:
        let value = state{key}
        if not value.isNil:
          carriedOpen[key] = copy(value)

proc keepOpenScenes(layout: FrameScene) =
  if not layout.isNil:
    keepOpenScenes(layout.state)

proc carryLayoutState*(layoutId: string, state: JsonNode, builtInsGo = false) =
  ## The state a layout's next instance starts with, as of the last one: before
  ## a host drops its scenes, or off the disk as a runtime starts (scenes.nim
  ## `keptDesktop`). `builtInsGo` as below.
  carried = (layoutId, copy(state))
  keepOpenScenes(state)
  if builtInsGo:
    let open = state{"openScenes"}
    if not open.isNil and open.kind == JArray:
      let own = newJArray()
      for id in open.elems:
        if not id.getStr().startsWith("system/"):
          own.add id
      carriedOpen["openScenes"] = own

proc carryLayoutState*(scene: FrameScene, builtInsGo = false) =
  ## Before a host drops its scenes: the state of the layout `scene` wears
  ## (or a parked layout, given as `scene`), for the next one. `builtInsGo`:
  ## the built-in scenes go too and none starts again by itself (a Pi's
  ## runner), so another layout is not handed them to open: their windows had
  ## nothing in them. The same one knows its own and closes them.
  let layout = if scene.isNil: nil elif scene.wornLayout.isNil: scene else: scene.wornLayout
  if not layout.isNil and not layout.state.isNil and layout.state.kind == JObject:
    carryLayoutState(layout.id.string, layout.state, builtInsGo)

proc wornState(layoutId, ownId: string, ownState: JsonNode): JsonNode =
  ## What a layout starts from: what the install set for it, under what was
  ## set on the frame. (A proc of its own: as a closure in startLayout it
  ## cost that proc an environment on the heap for its arguments.)
  result = if layoutId == ownId and not ownState.isNil: copy(ownState) else: newJObject()
  let kept = savedLayoutState(layoutId)
  if not kept.isNil and kept.kind == JObject:
    result.setAll(kept)

proc startLayout(owner: FrameScene, layoutId: string, ownId: string, ownState: JsonNode): FrameScene =
  ## The layout `owner` wears, made: what the install set for it, under what
  ## was set on the frame. One that is not on the frame or cannot start leaves
  ## the scene as it is, and says so.
  if layoutMissing(layoutId):
    return nil # looked for since the scenes changed, and said so
  var named = layoutId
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
      parked.state.setAll(wornState(layoutId, ownId, ownState))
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
      let state = wornState(layoutId, ownId, ownState)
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
        result.state.setAll(carriedOpen)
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
          state.setAll(kept)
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
  let ownId = own.strAt("sceneId")
  # Safe mode's settings panel (event_loop.nim): no layout, whatever is chosen.
  let wanted = if self.state.flagAt("noLayout"): "" else: layoutFor(ownId)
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
  if scene of InterpretedFrameScene and not scene.systemApp:
    discard ensureLayoutScene(InterpretedFrameScene(scene))
  elif not scene.isNil and (not scene.ownRun.isNil or scene.systemApp):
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

proc uiTakes(sceneId, event: string; x, y: float32; pid: int): bool =
  ## Something of the UI's drawn over the scene there (a menu, the window
  ## on top, a cover that brings a window forward) is what the pointer is on,
  ## and a press it took is its own to the end: its tap, double tap, long
  ## press or swipe too, which the scene under it never hears.
  let press = (sceneId, pid)
  let took = uiPresses.find(press)
  if event == "pointerDown":
    result = uiOverScene(sceneId, event, x, y, pid)
    if not result:
      if took >= 0:
        uiPresses.del(took)
    elif took < 0:
      uiPresses.add press
  else:
    result = (took >= 0 and event in ["tap", "doubleTap", "longPress", "swipe", "pinch"]) or
      uiOverScene(sceneId, event, x, y, pid)

proc routePointer(self: InterpretedFrameScene, context: ExecutionContext): bool =
  ## A pointer event over an embedded scene is that scene's, in its own
  ## coordinates; a press stays with the scene it began on until it lifts.
  if self.slots.len == 0 or context.payload.isNil or context.payload.kind != JObject:
    return false
  # The context's own, read where they are: nothing sets them once a run has
  # them, and a copy of each is let go again at every way out.
  template payload: untyped = context.payload
  template event: untyped = context.event
  let
    pid = payload.intAt("pointerId")
    # A gesture goes where it began. No position: -1 is on no slot.
    x = payload.numAt("startX", payload.numAt("x", -1))
    y = payload.numAt("startY", payload.numAt("y", -1))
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
  if slot >= 0 and not held and uiTakes(self.id.string, event, x, y, pid):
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
    askRender(self)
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
    result = newJObject()
    return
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
    # A scene's own id: a copy of it, given props, is a part of the scene drawn
    # on its own rhythm (Internet radio's levels, 30 times a second in a hole
    # while the rest of its UI runs once in ten seconds). It has the scene's
    # id, so what the frame keeps by that id is the copy's too (the scene's
    # sounds); its state, interpreter and remembered values are its own. It
    # holds no copy of itself. Without props it is the scene itself, which is
    # drawn already.
    let own = sceneId == owner.id.string
    if own:
      var quiet = false
      if owner.selfCopy or parseEmbedProps(props, quiet).len == 0:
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
      child.selfCopy = own
      parent.sceneNodes[key] = child
  if child.rhythm.isNil:
    child.rhythm = SceneRhythm()
  let r {.cursor.} = child.rhythm
  if props != r.embedProps and not asItIs:
    # Before the schedule decides: a change of state makes the scene due.
    r.embedProps = props
    let given = parseEmbedProps(props, r.quiet)
    if child.state.kind == JObject:
      child.state.setAll(given)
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
    # Refused at this size before: asked again as memory is, the caches kept.
    # Each pass let go of the glyph and coverage caches for it again, and a
    # window dragged half off an Advance 7.0"'s desk drew its text anew at
    # every move (2026-12-20).
    let room = if r.embedRefused and r.embedRefusedBytes == bytes: roomForImageAsIs(bytes)
               else: roomForImage(bytes)
    if not room:
      if not r.embedRefused:
        r.embedRefused = true
        owner.logger.log(objectOf({"event": "scene:embed:noMemory", "sceneId": owner.id.string,
          "embedded": sceneId, "bytes": bytes}))
      r.embedRefusedBytes = bytes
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
# A scene's one app
# -------------------------
#
# A scene is one app (docs/scene-apps.md): `runSceneApp` below renders it.
# A scene of nodes is one too, and its app is the graph interpreter
# (`initGraph`, docs/graph-interpreter.md).


proc appOf(scene: InterpretedFrameScene): AppRoot =
  result = scene.app
  if result.isNil:
    raise newException(Exception, "App not initialized for node id: " & $scene.appNode.int &
      ", keyword: " & scene.named[0])

proc namesOf(scene: InterpretedFrameScene, nodeId: NodeId): array[2, string] =
  ## What a profile line calls a node, its keyword and its type: the scene's
  ## app, or the place the picture of a scene that is one app is put.
  if nodeId == scene.appNode: scene.named else: ["render/image", "app"]

proc profileStart(scene: InterpretedFrameScene, nodeId: NodeId, context: ExecutionContext) =
  let names = scene.namesOf(nodeId)
  markRuntimeCheckpoint("node:start", currentSceneId = scene.id.string, contextEvent = context.event,
    nodeId = nodeId.int, nodeType = names[1], keyword = names[0])
  # A line nobody will read is not measured: an animation's quiet frames turn
  # the logger off (the ESP32's setQuiet, the Pi's fast-render pause), and
  # the profile line was built and dropped for every node of every one of
  # them: on a host, Pixel toys' pass outside its app went from ~10 to ~60 us
  # with `debug` on (the bench runs ESP32s with it on).
  if scene.logger.isNil or not scene.logger.enabled:
    return
  scene.profiles.add NodeProfile(nodeId: nodeId, startedAt: epochTime(),
    memoryBefore: renderMemoryInUse(), keyword: names[0])

proc profileEnd(scene: InterpretedFrameScene, nodeId: NodeId, context: ExecutionContext, asData = false,
    picture: Image = nil) =
  ## How long the node took, what it cost in heap and, of the app (`asData`),
  ## how big the picture it made is: where a render's peak memory goes
  ## (docs/value-pipeline.md, phase 0). What a scene's app hands the host is
  ## a picture, so that is the one kind the line names.
  if scene.profiles.len == 0 or scene.profiles[^1].nodeId != nodeId:
    return
  let entry = scene.profiles.pop()
  let nodeType = scene.namesOf(nodeId)[1]
  markRuntimeCheckpoint("node:done", currentSceneId = scene.id.string, contextEvent = context.event,
    nodeId = nodeId.int, nodeType = nodeType, keyword = entry.keyword)
  var profile = objectOf({"event": "interpreter:node:profile", "sceneId": scene.id.string,
    "nodeId": nodeId.int, "nodeType": nodeType, "keyword": entry.keyword, "dataNode": asData,
    "durationMs": (epochTime() - entry.startedAt) * 1000.0})
  if asData:
    profile.put("valueKind", "fkImage")
    profile.put("valueBytes", if picture.isNil: 0 else: picture.byteSize)
    if not picture.isNil:
      profile.put("valueWidth", picture.width)
      profile.put("valueHeight", picture.height)
  let after = renderMemoryInUse()
  if entry.memoryBefore.known and after.known:
    profile.put("heapDeltaBytes", after.bytes - entry.memoryBefore.bytes)
  scene.logger.log(profile)


proc profiled(scene: InterpretedFrameScene): bool {.inline.} =
  ## The per-node debug profile (frameConfig.debug).
  scene.frameConfig != nil and scene.frameConfig.debug

proc runSceneApp(scene: InterpretedFrameScene, context: ExecutionContext)
  ## Below, beside the listeners' error line.

const SceneAppFit = "stretch"
  ## How the picture of a scene that is one app lies over the canvas
  ## (scene_app.nim).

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
  let id = node.data.strAt("keyword").SceneId
  let exported = resolveSceneExport(id)
  if exported.isNil:
    raise newException(Exception, "Scene node references unknown scene id: " & id.string)
  # Its config is the child's initial state; the child's own init fires
  # its "init" event.
  let config = node.data{"config"}
  scene.sceneNodes[node.id] = exported.init(id, scene.frameConfig, scene.logger,
    if not config.isNil and config.kind == JObject: config else: newJObject())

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
      let keyword = own.node.data.strAt("keyword")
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
    let keyword = node.data.strAt("keyword")
    case node.nodeType
    of "app":
      let inline = hasJsAppSource(node.data{"sources"})
      if inline or (not scene.apps.isNil and scene.apps.kind == JObject and scene.apps.hasKey(keyword)) or
          hasJsAppSource(retiredAppSources(keyword)):
        # Its own folder, named for the app: an error reads `clock/app.ts:12:3`.
        var n = 1
        var same = graph.own.len
        for i in countdown(graph.own.high, 0):
          if graph.own[i].node.data.strAt("keyword") == keyword:
            inc n
            if not inline and not hasJsAppSource(graph.own[i].node.data{"sources"}): same = i
        graph.own.add GraphOwnApp(node: node, draws: isRetiredRenderApp(keyword), same: same,
          folder: keyword.replace('/', '.') & (if n > 1: "~" & $n else: ""))
    of "event":
      if keyword notin scene.listens: scene.listens.add keyword
      let wanted = if keyword == "render": 2 else: 1
      if wanted > rank:
        named = node
        rank = wanted
    of "scene": scene.startChildScene(node)
    else: discard
  # The one app there is says more.
  if graph.own.len == 1: named = graph.own[0].node
  let app = initGraphApp(scene, graph, named, proc (): JsonNode = scene.graphSources(graph))
  scene.app = app
  scene.appNode = named.id
  scene.imageNode = named.id
  scene.named = [diagnosticKeyword(named), named.nodeType]
  when defined(testing):
    # A test's question: what a node gives, and a flow run from one.
    scene.getDataNode = proc(nodeId: NodeId, context: ExecutionContext): Value =
      graphValueForTest(app, nodeId, context)
    scene.execNode = proc(nodeId: NodeId, context: ExecutionContext) =
      discard graphValueForTest(app, nodeId, context, flow = true)

proc runGraphScene(scene: InterpretedFrameScene, nodeId: NodeId, state: JsonNode,
    context: ExecutionContext) {.nimcall.} =
  ## A scene node's turn in a flow: its scene handles the event, `state` what
  ## the node's wired inputs set of it.
  let child = scene.sceneNodes[nodeId]
  if not state.isNil and state.kind == JObject:
    child.state.setAll(state)
  let exported = resolveSceneExport(child.id)
  if exported.isNil: return # its scene is gone from the frame
  if context.event == "render" and context.hasImage and not context.image.isNil:
    runSceneNodeRender(scene, child, exported.runEvent, context)
  else:
    exported.runEvent(child, context)

graphSceneRunner = runGraphScene

proc listensFor(scene: InterpretedFrameScene, event: string): bool {.inline.} =
  ## The scene's app draws at `render`, and a scene of nodes has flows for
  ## what its event nodes name. Any other event an app hears through its
  ## config.json's `events` (`appsHear`).
  event in scene.listens

proc initScene(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger,
    persistedState: JsonNode): FrameScene =
  var exportedScene = systemSceneOf(sceneId)
  if not exportedScene.isNil:
    discard
  elif uploadedScenes.hasKey(sceneId):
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
    settingGrants: exportedScene.settingGrants,
    shownName: exportedScene.name,
    refreshFollowsChildren: exportedScene.refreshFollowsChildren,
    followInterval: -1,
    layoutSceneId: exportedScene.layoutSceneId,
    layoutState: exportedScene.layoutState,
    publicStateFields: exportedScene.publicStateFields,
    source: exportedScene,
    systemApp: exportedScene.system,
  )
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
    if field.settingsKey.len > 0 and exportedScene.app.len > 0:
      scene.settingsFields.add((field.name, field.settingsKey))
  stateFieldTypesByScene[sceneId] = typeMap
  scene.syncRefreshInterval()

  if exportedScene.app.len > 0:
    # A scene that is one app (docs/scene-apps.md) stands on that app alone.
    # Of the three nodes it stands for (scene_app.nim: the `render` event,
    # the app, the place its picture is put) the host keeps two ids, which
    # its log lines carry and the editor reads: the app's and the picture's.
    scene.appNode = mapSourceNodeId(SceneAppNodeIds[1])
    scene.imageNode = mapSourceNodeId(SceneAppNodeIds[2])
    scene.named = [exportedScene.app, "app"]
    scene.app = initInterpretedApp(exportedScene.app, DiagramNode(id: scene.appNode), scene)
    scene.listens = @["render"]
  else:
    # (With no node it has nothing in it: it draws its background.)
    scene.initGraph(exportedScene)

  logger.log(objectOf({"event": "initInterpretedDone", "sceneId": sceneId.string, "nodes": exportedScene.nodes.len,
      "apps": ord(not scene.app.isNil)}))

  # "init" fires here, once per scene instance and after its apps exist.
  if scene.listensFor("init"):
    runEvent(scene, ExecutionContext(scene: scene, event: "init", payload: scene.state,
      hasImage: false, loopIndex: 0, loopKey: "."))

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
  objectOf({"event": event, "sceneId": scene.id.string, "nodeId": nodeId.int, "error": $e.msg,
    "stacktrace": e.getStackTrace()})

proc logListenerError(scene: FrameScene, event: string, nodeId: NodeId, e: ref Exception) =
  let line = scene.errorLine("runEventInterpreted:error", nodeId, e)
  line.put("contextEvent", event)
  scene.logger.log(line)

proc runSceneApp(scene: InterpretedFrameScene, context: ExecutionContext) =
  ## The render of a scene, which is one app (docs/scene-apps.md; a scene of
  ## nodes is the graph interpreter's): the canvas is offered to the app as
  ## the place to draw, its `get()` runs, an app that throws gets its error
  ## painted, the offer is withdrawn and the background still owed painted,
  ## and the picture is placed over the canvas (utils/place_image).
  if not context.hasImage or context.image.isNil:
    return # a render with no canvas has nowhere to draw
  let appId = scene.appNode
  let imageId = scene.imageNode
  let profile = scene.profiled
  let canvas = context.image
  try:
    if profile: scene.profileStart(imageId, context)
    let offered = context.decodeTargetImage.isNil
    if offered:
      context.decodeTargetImage = canvas
      context.decodeTargetScalingMode = SceneAppFit
      context.decodeTargetNodeId = appId
    var picture = canvas
    try:
      if profile: scene.profileStart(appId, context)
      let app = scene.appOf()
      forgetGraphScenes(app)
      picture = app.pictureOfDynamicJsApp(context)
      if profile: scene.profileEnd(appId, context, true, picture)
      runGraphScenes(app, context)
      fitGraphUis(app, context)
    except Exception as e:
      # An app that threw, or returned no picture: its error is the picture,
      # painted over the canvas (never a second full-frame image beside it).
      if scene.profiles.len > 0 and scene.profiles[^1].nodeId == appId:
        discard scene.profiles.pop()
      let line = scene.errorLine("interpreter:setField:error", imageId, e)
      line.put("input", "image")
      line.put("producer", appId.int)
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
    if profile: scene.profileEnd(imageId, context)
  except Exception as e:
    if scene.profiles.len > 0 and scene.profiles[^1].nodeId == imageId:
      discard scene.profiles.pop()
    scene.logListenerError(context.event, imageId, e)

proc appsHear(scene: InterpretedFrameScene, event: string): bool =
  ## The scene's app subscribed to `event` (`events` in its config.json) by
  ## name, or through "*".
  scene.app.dynamicJsAppSubscribes() and scene.app.dynamicJsAppHears(event)

proc listensThrough(scene: FrameScene, event: string, wearer: FrameScene): bool =
  ## `wearer`: the scene this one is the layout of, asked already. It is also
  ## this layout's content slot, and asking it again never ends.
  if scene.isNil or not (scene of InterpretedFrameScene):
    return true
  let interpreted = InterpretedFrameScene(scene)
  if interpreted.listensFor(event) or uiListens(scene.id.string, event) or interpreted.appsHear(event):
    return true
  # The frame's own screen is run for every key, as it was while it was no
  # app: its Back key closes it before its UI was ever laid out.
  if interpreted.systemApp and event in ["keyDown", "button"]:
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
  ## A listener of its own for what a press becomes: the whole of it is one
  ## target. Not the frame's own screens: the settings and the scene list hear
  ## every press only to know somebody is there, and one beside their buttons
  ## does nothing.
  if scene.systemApp:
    return false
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

proc ownPressBoxes(scene: FrameScene; dx, dy: float32; clip: array[4, float32]; into: var seq[PressRect]) =
  ## The elements of the scene's own UI that do something with a press, each
  ## its own box.
  var regions: seq[array[4, float32]]
  uiPressRects(scene.id.string, regions)
  for region in regions:
    let box = clipped([dx + region[0], dy + region[1], dx + region[2], dy + region[3]], clip)
    if box.nonEmpty:
      into.add PressRect(box: box, taken: true, element: true)

proc pressMapIn(scene: FrameScene; dx, dy: float32; clip: array[4, float32]; wearer: FrameScene;
                depth: int; elements: bool; into: var seq[PressRect]) =
  ## pressTakenIn as a list: the layout first, a slot answering alone for its
  ## part (its child's entries, then the slot itself as untaken), then the
  ## scene's own UI.
  if scene.isNil or depth > 8 or not clip.nonEmpty:
    return
  if scene != wearer and not scene.wornLayout.isNil:
    pressMapIn(scene.wornLayout, dx, dy, clip, scene, depth + 1, elements, into)
    return
  if scene of InterpretedFrameScene and InterpretedFrameScene(scene).takesPresses():
    # A press anywhere is the scene's to hear, and one on an element of its
    # UI is that element's too: its box first, where the map is for a panel
    # that lights it.
    if elements:
      ownPressBoxes(scene, dx, dy, clip, into)
    into.add PressRect(box: clip, taken: true)
    return
  for i in countdown(scene.slots.high, 0):
    template s: untyped = scene.slots[i]
    let zone = clipped([dx + s.visible[0], dy + s.visible[1], dx + s.visible[2], dy + s.visible[3]], clip)
    if zone.nonEmpty:
      pressMapIn(s.child, dx + s.x.float32, dy + s.y.float32, zone, wearer, depth + 1, elements, into)
      into.add PressRect(box: zone, taken: false)
  ownPressBoxes(scene, dx, dy, clip, into)

proc pressMap*(scene: FrameScene; width, height: int; elements = false): seq[PressRect] =
  ## pressTakenAt for the whole canvas at once, of what the last render drew:
  ## where a press does something, as a control plane hands it to a board
  ## with the picture (docs/server-rendering.md "The click"). An entry inside
  ## a taken one before it, or after one that covers the canvas, says nothing
  ## and is left out. With `elements`, a scene that hears every press says
  ## its UI's elements before itself: what a board that runs its own scene
  ## lights at a press. The map a plane sends has no word for an element, so
  ## it is asked without.
  var all: seq[PressRect]
  for box in keysShown:
    if box[2] > 0:
      all.add PressRect(box: [box[0], box[1], box[0] + box[2], box[1] + box[3]], taken: true, keys: true)
  pressMapIn(scene, 0, 0, [0'f32, 0, width.float32, height.float32], nil, 0, elements, all)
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
                    maxEntries: int; elements = false): seq[PanelPressRect] =
  ## pressMap on the panel's pixels, the canvas turned back by the frame's
  ## rotation and flip (utils/image panelToScenePoint the other way round),
  ## cut at `maxEntries`: a press past the cut is not clicked at, nothing
  ## worse, and the cut leaves out elements' own boxes first, so a scene that
  ## hears every press (pressMap's `elements`) still answers behind them.
  ## What a plane sends a board with its picture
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
  let entries = pressMap(scene, canvasW, canvasH, elements)
  var boxes = maxEntries # how many elements' own boxes there is room for
  for entry in entries:
    if not entry.element:
      dec boxes
  for entry in entries:
    if result.len == maxEntries:
      break
    if entry.element:
      if boxes <= 0:
        continue
      dec boxes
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
  ## The onEvent of the scene's app, if it subscribed to this event. One that
  ## returns true is drawn again, as a run of a JSX handler is.
  if not scene.appsHear(context.event):
    return
  try:
    inc eventListenersRun
    if onEventDynamicJsApp(scene.app, context):
      if context.event in ["keyDown", "button", evBack, evForward]:
        # Its own: no Tab, Enter or Escape of the UI's (keysPlanned), and no
        # way back for a list a layout stands in for (runEvent).
        keysClaimed = true
      askRender(scene)
  except Exception as e:
    scene.logListenerError(context.event, scene.appNode, e)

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

proc pageWithheld(self: FrameScene): bool =
  ## Input that came through the HTTP write door (the frame access key,
  ## frame_settings_hooks.nim) or that a scene made up, on the scene
  ## settings: that page is the frame's own, and neither presses anything on
  ## it. The host's own events (the switch, open, close, the render) are
  ## never sent under that flag.
  framePageWithheld and self.systemApp and isSceneSettings(self.id.string)

proc runEventInner(self: FrameScene, context: ExecutionContext) =
  if pageWithheld(self):
    return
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
      askRender(origin = eoSystem)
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
    # What the scene's app draws is the whole frame.
    context.wholeFrame = scene.listensFor("render")
  of "tap", "doubleTap", "longPress", "swipe", "pinch", "pointerDown", "pointerUp", "pointerMove", "pointerCancel",
     "uiTimer":
    # A JSX UI's handlers and hover:/active: classes, its fields and the
    # boxes that scroll (ui/events.nim). A run of a handler, a change in
    # what the pointer is over, a field's text or a scroll is a new picture.
    if not routePointer(scene, context) and dispatchUiEvent(self.id.string, context.event, context.payload):
      askRender(self)
  of "uiAction":
    # An element pressed, typed into or scrolled by its key (voice, the
    # preview, the API): no position to route, the target names its UI.
    # On the settings' UI while the page is withheld: nobody (`pageWithheld`,
    # for a scene that names it from outside).
    if not (framePageWithheld and SceneSettingsId in context.payload.strAt("target")) and
        dispatchUiEvent(self.id.string, context.event, context.payload):
      askRender(self)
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
          askRender(self)
      elif context.event in ["keyDown", "textInput"]:
        # Due, as for a tap: the scene's own `render` asks for no fresh pass,
        # so a scene drawn into a layout's <yield />, a window or a split
        # would otherwise put back its last picture until its interval ran
        # out (the Terminal's typed line showed only after a click). A Tab,
        # Enter or Escape the keys took (keysPlanned) is no field's.
        if not (uiKeyTaken and context.event == "keyDown") and
            dispatchUiEvent(self.id.string, context.event, context.payload):
          askRender(self)
      else:
        uiSceneEvent(self.id.string)

  if scene.listensFor(context.event):
    # The scene's app draws. It catches its own error; what reaches here is
    # what nothing in it can stop, the run's deadline.
    try:
      if context.event == "render":
        scene.runSceneApp(context)
        inc eventListenersRun
      else:
        eventListenersRun += flowDynamicJsApp(scene.appOf(), context)
    except Exception as e:
      self.logListenerError(context.event, 0.NodeId, e)
  scene.runEventApps(context)
  if scene.systemApp and context.event in ["open", "close"]:
    # Left open in a desktop's window, or not (docs/scene-layouts.md
    # "Windows"): what the app says in its `away`, for the layouts'
    # `keptOpen`.
    builtInAway(self.id.string, scene.state.flagAt("away"))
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
    else:
      keepPanelChrome(context.image)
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
    # What the UI asked is the chrome's own wait; the frame comes back for
    # the first of its holes due before that (every host takes a nextSleep
    # over the interval its holes set: Internet radio's levels waited ten
    # seconds for the UI around them on an ESP32).
    if context.nextSleep >= 0:
      context.nextSleep = min(context.nextSleep, rhythmHolesWait(host))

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
    k.keys = nil
    keysPointer = 0 # a press on it that outlived it is nobody's
    gripPointer = 0
  else:
    let
      w = canvas.width.float32
      h = canvas.height.float32
      opening = k.sceneId != owner or (k.grip > 0) != floating
    if opening:
      k.keys = nil
    k.sceneId = owner
    k.frameW = w
    k.frameH = h
    k.round = not floating and panelIsRound(self.frameConfig.device)
    # Docked on glass with rounded corners: its last row clear of them.
    k.corners = if floating: 0'f32 else: glassCorners(self.frameConfig.device, canvas.width, canvas.height).float32
    if floating:
      let rows = keyboardHeight(int(w / scale), int(h / scale)).float32 * scale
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
  if k.sceneId.len > 0 and not k.keys.isNil and not canvas.isNil:
    keysShown[0] = [k.x, k.y, k.w, k.h]
    keysShown[1] = k.accents
    discard renderListIntoTarget(k.keys, canvas)

proc keysTake(self, layout: FrameScene, context: ExecutionContext): bool =
  ## A pointer event on the frame's keyboard is the keyboard's: a window of it
  ## is dragged by its bar, and anything else goes to the field's UI in its
  ## scene's pixels, past the layout, so the focus, the order of the windows
  ## and the field stay as they are. A press that went down on it keeps it to
  ## the end.
  template k: untyped = frameKeyboard
  # The context's own, read where they are (as routePointer's).
  template payload: untyped = context.payload
  template event: untyped = context.event
  let owner = if k.sceneId == self.id.string: self elif k.sceneId == layout.id.string: layout else: nil
  if owner.isNil or payload.isNil or payload.kind != JObject:
    return false
  let
    pid = payload.intAt("pointerId") + 1
    # A gesture goes where it began.
    x = payload.numAt("startX", payload.numAt("x", -1)).float32
    y = payload.numAt("startY", payload.numAt("y", -1)).float32
    follows = event in ["pointerMove", "pointerUp", "pointerCancel"]
    lifted = event in ["pointerUp", "pointerCancel"]
    onBar = k.grip > 0 and y < k.y + k.grip and onKeys(x, y)
  if (if follows: keysPointer != pid else: not onKeys(x, y)):
    return false
  if pageWithheld(owner):
    return true # the settings' keyboard, and nobody at it
  if event == "pointerDown":
    keysPointer = pid
    if onBar:
      gripPointer = pid
      gripFrom = [x - k.x, y - k.y]
  if lifted:
    keysPointer = 0
  if gripPointer == pid:
    if event == "pointerMove":
      keysAt = [payload.numAt("x").float32 - gripFrom[0], payload.numAt("y").float32 - gripFrom[1]]
      keysMoved = true
      askRender()
    elif lifted:
      gripPointer = 0
    return true
  if onBar or event == "wheel":
    return true # its bar is for dragging alone
  let inner = translatedPayload(payload, k.sceneX, k.sceneY)
  if owner.ownRun.isNil:
    if dispatchUiEvent(owner.id.string, event, inner, keysOnly = true):
      askRender(owner)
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
  ## layout's own code has heard it, unless that code took it (`keysClaimed`:
  ## an onEvent that returned true).
  for scene in [self, layout]:
    if not scene.isNil and scene of InterpretedFrameScene and
        InterpretedFrameScene(scene).listensFor(context.event):
      return false
  uiKeysFor(keyIds(self, layout), context.event, context.payload, dry = true)

proc keysTo(self, layout: FrameScene, context: ExecutionContext) =
  ## The keys' walk, applied: a new picture when it moved anything.
  if uiKeysFor(keyIds(self, layout), context.event, context.payload):
    rhythmMarkDue(self)
    askRender(layout)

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
  if passStarted: forgetFittedPhotos()
  if passStarted:
    frameKeyboard.desktop = false # until a desktop's pass says so (placeKeys)
    frameKeyboard.front = ""
    frameKeyboard.around = ""
  let outerYield = yieldScene
  try:
    # The layout wraps the frame's own scene and nothing else, so it comes to
    # life on the pass that starts here and is looked at no other time.
    let layout =
      if self == yieldScene: nil
      elif self of InterpretedFrameScene and not self.systemApp:
        (if passStarted: ensureLayoutScene(InterpretedFrameScene(self)) else: self.wornLayout)
      elif self.ownRun.isNil and not self.systemApp: nil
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
      askRender(layout)
      return
    # The frame's scene, before any UI hears a key or a button: is it the
    # keys'? A built-in scene walks its own (its highlight, its form).
    let keys = yieldScene.isNil and context.event in ["keyDown", "button"]
    # A system app that hears the keys walks its own (the switcher's
    # highlight): its onEvent hears every key, and its UI the rest. One that
    # does not (the scene settings) has the keys' ring, its own alone: no key
    # at the frame's page walks into the layout around it.
    let paged = keys and self.systemApp and not pageWithheld(self) and
      not InterpretedFrameScene(self).appsHear(context.event)
    let ring = if self.systemApp: nil else: layout
    if not layout.isNil and layout.standsIn and self.id.string == SceneSwitcherId and yieldScene.isNil and
        (keys or context.event in [evBack, evForward]):
      # A layout that drew a home of its own over the scene list: nobody sees
      # the list, so its highlight is not walked. The layout hears the key,
      # and the ring is its UI's alone; Action with nothing ringed presses the
      # first element, as a form's Enter does its button. The way back is the
      # list's when the layout did not take it (a page of its own to leave).
      uiKeyTaken = keys and uiKeysFor([layout.id.string], context.event, context.payload, dry = true)
      keysClaimed = false
      yieldScene = self
      runEvent(layout, context)
      yieldScene = outerYield
      if keysClaimed:
        discard
      elif keys:
        let press = uiKeyOf(context.event, context.payload).key == "Enter"
        if uiKeysFor([layout.id.string], context.event, context.payload) or
            press and uiKeys([layout.id.string], "Tab") and uiKeys([layout.id.string], "Enter"):
          askRender(layout)
      elif context.event == evBack and not context.payload.flagAt("stay"):
        # (`stay`, a Home key: with nothing to leave it does nothing.)
        runEventInner(self, context)
      return
    if keys:
      uiKeyTaken = self of InterpretedFrameScene and self.ownRun.isNil and (paged or not self.systemApp) and
        keysPlanned(self, ring, context)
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
        # Twice when a field came up with the keyboard in this pass
        # (`autoFocus`): it is the frame's to place, before anything is shown.
        for again in [false, true]:
          # The scene's keyboard on the screen came or went: the layout draws
          # again, and may give the scene the whole panel to type on.
          let typing = ui_events.keyboardShown(self.id.string)
          if typing != layout.typing:
            layout.typing = typing
            rhythmMarkDue(layout)
          let
            canvas = context.image
            top = placeKeys(self, layout, canvas)
            placed = frameKeyboard.sceneId.len > 0
          if top > 0:
            context.image = canvas.view(0, 0, canvas.width, top)
          let view = context.image
          let saved = rhythmEnterHole()
          context.nextSleep = -1
          runEvent(layout, context)
          rhythmLeaveChild(saved)
          layout.standsIn = not layout.slots.anyIt(it.child == self)
          layout.standsInWait = if context.nextSleep >= 0: context.nextSleep else: layout.refreshInterval
          context.nextSleep = parentSleep
          if top > 0:
            if context.image != view:
              canvas.draw(context.image) # an image of its own, nothing written through
            context.image = canvas
          if placed or again or not (ui_events.keyboardShown(self.id.string) or
              ui_events.keyboardShown(layout.id.string)):
            break
        drawKeys(context.image)
      elif context.event in PointerEvents:
        # Over the chrome it is the layout's; over the content it comes
        # back here through the layout's slots. On the frame's keyboard, the
        # keyboard's.
        if not keysTake(self, layout, context):
          runEvent(layout, context)
      else:
        # An element pressed or typed into by its key is in one UI: the
        # layout's when the target names it, else the scene's. Run on both,
        # words were typed twice and a toggle came back to where it was.
        let element = context.event == evUiAction
        let layouts = element and context.payload.strAt("target").endsWith(":" & layout.id.string)
        if not layouts:
          runEventInner(self, context)
        # What is said to the scene's state is the scene's alone.
        if layouts or not element and context.event != "setCurrentScene" and context.event != "setSceneState" and
            context.event != "uiTimer":
          runEvent(layout, context)
    if keys and uiKeyTaken and not keysClaimed:
      keysTo(self, ring, context)
    elif paged and context.event == "button" and uiKeyOf(context.event, context.payload) == ("Escape", false, 1):
      # A frame's Back key with nothing of the keys' to let go of (no list
      # open, no keyboard up, no ring): the frame's back, which such an app
      # hears as any scene does.
      runEventInner(self, ExecutionContext(scene: self, event: evBack, payload: context.payload, parent: context,
        loopIndex: 0, loopKey: ".", nextSleep: -1))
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
  if self == yieldScene or self.state.flagAt("noLayout") or layoutFor(self.state{"layout", "sceneId"}.getStr()).len == 0:
    return false
  runEvent(self, context)
  true

builtInRunner = runBuiltIn

proc render*(self: FrameScene, context: ExecutionContext): Image =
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
  interpreted.profiles.setLen(0)
  yieldScene = nil # the same abort skipped the layout's `finally`
  clearRunNodeStacks(scene.wornLayout)
  for _, child in interpreted.sceneNodes:
    clearRunNodeStacks(child)

proc forgetSceneGraph*(scene: InterpretedFrameScene) =
  ## A scene that goes lets go of its apps (the hosts' teardown, scenes.nim
  ## and single_scene_host.nim, after its child scenes).
  # Before the apps are dropped: each JS app node owns a QuickJS runtime
  # with no destructor, so losing the last reference would leak it outright.
  releaseJsAppRuntime(scene.app)
  scene.app = nil
  scene.sceneNodes.clear()
  cleanupSceneJs(scene)

# -------------------------
# Reading scenes.json
# -------------------------
#
# A loop per type over the keys, on the pieces of utils/json_text.nim (a
# string, a number, a flag, a scalar). jsony read this JSON straight into the
# types until 2026-11-14, and its generic typed parse was 27 KB of the ESP32
# firmware, all for this one call; a tree from std/json walked afterwards was
# a third the size and three times slower, which a deep sleeper pays on every
# wake. The pieces were jsony's own for a month more (5.7 KB, with its checks
# off). The loops read the JSON as jsony did: a key names a field by its name
# or its snake_case form ("type" is the node's, the edge's and the field's
# kind), the last of a repeated key wins, an absent key leaves the default, a
# JSON field keeps the value it was given (null included), unknown keys are
# skipped without being built, and node ids are numbered in the order the
# document names them. Where jsony refused a value of the wrong type (a number
# for a name, null for a list) the loops take the default instead: a scene
# that fails to parse takes the whole frame down. tests/test_scene_reader.nim
# reads every repo and e2e scene both ways and compares.
#
# Two things were never taken from jsony, because a scene's JSON is anyone's
# and jsony calls itself once for every `[` or `{` it meets: a value passed over is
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
      discard readSymbol(s, i)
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
  eatSpace(s, i)
  if i < s.len and s[i] == c:
    inc i
  else:
    raise newException(JsonTextError, "Expected " & c & " at offset " & $i)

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
  result = readString(s, i)
  expectChar(s, i, ':')

proc readText(s: string, i: var int): string =
  ## A string; null and anything else are "" (anything else is skipped).
  eatSpace(s, i)
  if i < s.len and s[i] in {'"', 'n'}:
    result = readString(s, i)
  elif i < s.len and s[i] in {'-', '+', '0'..'9', 't', 'f'}:
    result = readSymbol(s, i) # a number or a boolean, as written
  else:
    skipJson(s, i)

proc text(into: var string, s: string, i: var int) =
  ## `into = readText(s, i)` as one call: the readers below have a branch a
  ## key, and the assignment written out was a temporary, an error check and
  ## a sink in each.
  into = readText(s, i)

proc readNumber(s: string, i: var int): float =
  eatSpace(s, i)
  if i < s.len and s[i] in {'-', '+', '0'..'9'}:
    result = readFloat(s, i)
  else:
    skipJson(s, i)

proc readFlag(s: string, i: var int): bool =
  eatSpace(s, i)
  if i < s.len and s[i] in {'t', 'f'}:
    result = readBool(s, i)
  else:
    skipJson(s, i)

proc readJson(s: string, i: var int, depth = 0): JsonNode =
  ## A value kept as JSON (a node's data, a field's value, an app's files),
  ## to MaxJsonDepth levels (utils/json_depth.nim): what nests deeper is
  ## null, and the scene around it loads.
  eatSpace(s, i)
  if i >= s.len or s[i] notin {'{', '['}:
    return readScalar(s, i)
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
    # `type` and no other name for it: it is the one every reader on a plane
    # knows (what a scene's apps may do is read there, off its app nodes), so
    # a node that said it was an app under another name was run here and
    # seen by nobody.
    of "type": text(result.nodeType, s, i)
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
    of "sourceHandle", "source_handle": text(result.sourceHandle, s, i)
    of "targetHandle", "target_handle": text(result.targetHandle, s, i)
    else: skipJson(s, i) # its type and its data are the editor's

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
      of "value": text(result.value, s, i)
      of "label": text(result.label, s, i)
      else: skipJson(s, i)
  else:
    text(result.value, s, i) # a list is nothing usable, and skipped
  if result.label == "":
    result.label = result.value

proc readField(s: string, i: var int): StateField =
  result = StateField()
  while moreItems(s, i, '}'):
    case readKey(s, i)
    of "name": text(result.name, s, i)
    of "label": text(result.label, s, i)
    of "type", "fieldType", "field_type": text(result.fieldType, s, i)
    of "value": result.value = readJson(s, i)
    of "options":
      result.options = @[]
      if openValue(s, i, '['):
        while moreItems(s, i, ']'):
          result.options.add(readOption(s, i))
    of "placeholder": text(result.placeholder, s, i)
    of "required": result.required = readFlag(s, i)
    of "secret": result.secret = readFlag(s, i)
    of "persist": text(result.persist, s, i)
    of "access": text(result.access, s, i)
    of "showIf", "show_if": result.showIf = readJson(s, i)
    of "role": text(result.role, s, i)
    of "settingsKey": text(result.settingsKey, s, i)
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
    of "windowSize", "window_size": text(result.windowSize, s, i)
    # One path, checked once here: what is not an icon is none.
    of "icon": result.icon = sceneIconPath(readText(s, i))
    # Its name ("Photos"), handed to a desktop as is, like the window size.
    of "category": text(result.category, s, i)
    # The file types it opens ("pdf"), listed as they are, like its category.
    of "opens": text(result.opens, s, i)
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
    elif key == keyword:
      result = nil # the last of a repeated key wins, with files or without
      if openValue(s, i, '{'):
        while moreItems(s, i, '}'):
          if readKey(s, i) == "sources": result = readJson(s, i)
          else: skipJson(s, i)
    else:
      skipJson(s, i)

proc sceneAppNames(scene: FrameSceneInput) =
  ## A scene that is one app (`"app": "<key>"`, no nodes; scene_app.nim): no
  ## node of the three it stands for is made. Their names and their two
  ## edges' are numbered here, in the order the editor numbers them
  ## (frameRuntimeErrors.ts: a scene's nodes, then its edges), so that an id
  ## in a log line is the node the editor takes it for. An `app` that names
  ## no entry of the scene's `apps` is no app: a built-in's keyword never
  ## gets in this way.
  if scene.apps.isNil or scene.apps.kind != JObject or not scene.apps.hasKey(scene.app) or
      scene.apps[scene.app].kind != JObject:
    scene.app = ""
    return
  for name in SceneAppNodeIds: discard mapSourceNodeId(name)
  for name in SceneAppEdgeIds: discard mapSourceNodeId(name)

proc readScene(s: string, i: var int, withFiles: bool): FrameSceneInput =
  ## `withFiles`: the apps' files stay in `apps` (sfResident).
  result = FrameSceneInput()
  var listed = false
  while moreItems(s, i, '}'):
    case readKey(s, i)
    of "id": result.id = readText(s, i).SceneId
    of "name": text(result.name, s, i)
    of "nodes":
      # `listed`: the list has something in it, a node or not. Such a scene
      # is its nodes for every reader (scene_app.nim `sceneAppKey`), and one
      # whose list held only what is no node was its `app` here alone.
      listed = false
      result.nodes.setLen(0)
      if openValue(s, i, '['):
        while moreItems(s, i, ']'):
          listed = true
          if openValue(s, i, '{'): result.nodes.add(readNode(s, i))
    of "edges": result.edges = readList(s, i, readEdge)
    of "apps": result.apps = if withFiles: readJson(s, i) else: readApps(s, i, "")
    of "fields": result.fields = readList(s, i, readField)
    of "settings": result.settings = if openValue(s, i, '{'): readSettings(s, i) else: nil
    of "origin": result.origin = readJson(s, i)
    of "customEvents", "custom_events": result.customEvents = readJson(s, i)
    of "eventMap", "event_map": result.eventMap = readJson(s, i)
    of "layout": result.layout = readJson(s, i)
    of "app": text(result.app, s, i)
    else: skipJson(s, i)
  if result.app.len > 0:
    # A scene with nodes is its nodes, whatever its `app` says.
    if not listed: sceneAppNames(result)
    else: result.app = ""

proc appSourcesInObject(s: string, i: var int, sceneId, keyword: string, found: var JsonNode, top = false) =
  ## Inside an object of a scene JSON: `found` is app `keyword`'s `sources`
  ## when this object is scene `sceneId` (nil when it has none), and nothing
  ## else is built. `top`: the text's one object, which may be an upload
  ## (`{"scenes": [...]}`). In a scene that key is nothing: files read from
  ## there ran with what no plane had shown of them.
  var id = ""
  var sources: JsonNode = nil
  while moreItems(s, i, '}'):
    let key = readKey(s, i)
    if key == "id":
      id = readText(s, i)
    elif not defined(frameosEmbedded) and top and key == "scenes" and openValue(s, i, '['):
      # An upload, state/uploaded.json: a Pi's. A board's slot is one scene.
      while moreItems(s, i, ']'):
        if openValue(s, i, '{'): appSourcesInObject(s, i, sceneId, keyword, found)
    elif key == "apps":
      sources = readApps(s, i, keyword)
    else:
      skipJson(s, i)
  if id == sceneId:
    found = sources

proc appSourcesInJson*(text, sceneId, keyword: string): JsonNode =
  ## One app's files out of a scene JSON: a list of scenes, one scene, or an
  ## upload (`{"scenes": [...]}`). nil when it has none. Of two scenes of one
  ## id the last is the scene (buildInterpretedScenes), so its files are the
  ## ones run: the first one's ran with permissions the last never showed.
  var i = 0
  eatSpace(text, i)
  if i >= text.len:
    return nil
  if text[i] == '[':
    inc i
    while moreItems(text, i, ']'):
      if openValue(text, i, '{'): appSourcesInObject(text, i, sceneId, keyword, result)
  elif text[i] == '{':
    inc i
    appSourcesInObject(text, i, sceneId, keyword, result, top = true)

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
    app: scene.app,
    files: scene.files,
    stateFields: refresh.fields,
    customEventOrigins: declaredCustomEventOrigins(scene.customEvents),
    # The installed copy's rules as they came; nil when there are none, so
    # the dispatcher's check per event is one nil test (event_map.nim).
    eventMap: if scene.eventMap.isNil or scene.eventMap.kind != JArray or
      scene.eventMap.len == 0: nil else: scene.eventMap,
    settingGrants: scene.origin{"settings"},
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
    layoutSceneId: scene.layout.strAt("sceneId").SceneId,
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
    raise newException(JsonTextError, "Unexpected text after the scene at offset " & $i)

proc buildInterpretedScenes*(scenes: seq[FrameSceneInput]): Table[SceneId, ExportedInterpretedScene] =
  result = initTable[SceneId, ExportedInterpretedScene]()
  for scene in scenes:
    result[scene.id] = buildInterpretedSceneExport(scene)

proc addSystemScene*(data: string): ExportedInterpretedScene =
  ## A system app's scene (system/apps.nim), from its scene.json: kept apart
  ## from every scene list, its apps' files read from the image (sfSystem),
  ## its JavaScript in the system runtime (docs/system-apps.md).
  let input = parseInterpretedSceneInput(data, SceneFiles(kind: sfSystem))[0]
  result = buildInterpretedSceneExport(input)
  result.system = true
  systemScenes[input.id] = result

proc systemScene*(sceneId: string): ExportedInterpretedScene =
  ## A registered system app's scene, nil for none.
  systemSceneOf(sceneId.SceneId)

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

proc secretSceneFieldNames*(): seq[string] =
  ## The names of the `secret` fields of the scenes held, deployed and
  ## uploaded: what the log leaves the values of out (event_log.nim).
  for scenes in [addr loadedScenes, addr uploadedScenes]:
    for scene in scenes[].values:
      if scene.isNil: continue
      for field in scene.publicStateFields:
        if not field.isNil and field.secret and field.name notin result:
          result.add field.name

proc loadedScene*(sceneId: SceneId): ExportedInterpretedScene =
  ## One of the scenes `getInterpretedScenes()` holds, nil for none, asked of
  ## the table where it is: that call hands out a copy of the whole table,
  ## which a host made to ask it for one scene.
  if allScenesLoaded: loadedScenes.getOrDefault(sceneId, nil)
  else: getInterpretedScenes().getOrDefault(sceneId, nil)
