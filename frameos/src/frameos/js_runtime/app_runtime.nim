import frameos/utils/failing
import std/[algorithm, base64, json, monotimes, options, os, sequtils, streams, strformat, strutils, tables, times]
from std/posix import Stat, stat, errno, ENOENT, ENOTDIR
import frameos/utils/memory
import frameos/hal/clock
import frameos/utils/json_depth
import frameos/utils/json_fields
import pixie
import pixie/fileformats/svg

import frameos/apps as frameos_apps
import frameos/js_runtime/runtime
import frameos/js_runtime/run_budget
import frameos/types
import frameos/scene_listing
from frameos/scene_rhythm import batteryCharging
from frameos/frame_keys import frameHasNoArrows
import frameos/values
import frameos/utils/http_client
import frameos/utils/line_reader
import frameos/utils/zip_entry
import frameos/utils/file_slice
import frameos/utils/base64_field
import frameos/utils/strict_json
import frameos/spool
import frameos/layout_choice
import frameos/frame_service_keys
import lib/tz
from chrono import findTimeZone, findDstChanges, valid
import frameos/utils/app_images
import frameos/utils/asset_colors
import frameos/utils/dither
import frameos/utils/exif
import frameos/utils/image
import frameos/utils/place_image
import frameos/utils/resample
import frameos/utils/svg_frames
import frameos/utils/qr
import frameos/utils/url
import frameos/utils/text
import frameos/utils/split_cells
import frameos/utils/canvas_log
import frameos/utils/paths
import frameos/utils/system
import frameos/js_runtime/burrito
import frameos/js_runtime/pixel_ops
import frameos/js_runtime/typed_ops
import frameos/js_runtime/jsx_native
import frameos/render_probe
when not defined(frameosEmbedded):
  from frameos/utils/frame_time import frameEpochPinned
when not defined(frameosEmbedded) and not defined(frameosWasm):
  from std/httpcore import pairs # a Pi's response headers
  import frameos/video/player # docs/video.md: ffmpeg on a Linux frame
  import frameos/video/soundtrack # docs/audio.md: its sound
  import frameos/sound
  import frameos/panel_canvas # isPanelCanvas: a video may be a display plane there
  import frameos/spawn_guard
  from frameos/utils/process import runProcessPiped
  when defined(android):
    import frameos/sound_remote # docs/audio.md "The Android frame": the app plays
when defined(frameosWasm):
  import frameos/sound # docs/audio.md "The browser": the page plays
  import frameos/sound_remote
  import frameos/video_remote # docs/video.md "The browser": the page decodes
  from frameos/utils/redacted_url import shownName
when defined(frameosEmbedded):
  import frameos/sound_embedded # docs/audio.md "ESP32": the firmware's player and recorder
import frameos/js_runtime/jsx
import frameos/ui/layout
import std/hashes
import frameos/events_gen
import frameos/events
import frameos/channels
import frameos/scene_rhythm
from frameos/refresh_interval import ownRefreshInterval
import frameos/ui/events
import frameos/render_scale
import frameos/panel_shape
import frameos/panel_gravity
import frameos/scene_store_hooks
import frameos/scene_code_hooks
import frameos/frame_settings_hooks
import frameos/frame_page
import frameos/tones
when not defined(frameosEmbedded):
  import frameos/file_transfer_hooks
from frameos/ui/theme import themeSource

type
  JsAssetGrant* = enum
    ## What the app's config.json `permissions` let its asset calls do. An app
    ## asks, and asking for nothing gets nothing; the scene's tags are the
    ## union of its apps' (docs/scene-guide.md "Assets"). Scenes stored before
    ## the lists existed got them written in by the control planes (backend
    ## migration 5e2a9c71d4b8, the cloud's read-time stamp). "files" is Local
    ## Image's (a Nim app): for a JS app, which has no absolute paths, it reads
    ## like "assets".
    agOwnFolder  ## none of assets/files/assets-write, or no list: the scene's own <assets>/scenes/<sceneId>/
    agRead       ## "assets" or "files": read the frame's folder, never change it
    agReadWrite  ## "assets-write": read and write the frame's folder

  UrlImageState = enum uiLoading, uiReady, uiFailed
  UrlImage = object
    ## An `<img src="https://…">`'s picture at one size (js_async.nim):
    ## loading, kept (`id`, a kept picture of the app's), or failed (asked
    ## again after a while).
    url: string
    width, height: int
    fit: ScaledDecodeFit
    state: UrlImageState
    at: MonoTime
    id: int
    drawn: int ## the pass (`urlPass`) it was last drawn in

  JsVideo = object
    ## `frameos.video(key, {src})` (js_video.nim): the app's video called
    ## `key`, its image ref `id` (0: it failed, `error` says why).
    key, src, storage, headers: string
    id: int
    fit: string ## the app's `fit`, else the `<img>`'s object-* class decides
    error: string
    when not defined(frameosEmbedded) and not defined(frameosWasm):
      player: VideoPlayer
      toldFallbacks: int ## the player's fallbacks to ffmpeg's own already logged
      playbackLogged: float ## when its last `video:playback` line was (js_video.nim logPlayback)
      spotAt: tuple[x, y, w, h: int] ## where its <img> was on the panel the last render (a plane's)
      source: VideoSource ## where it plays from, for its sound
      sound: Soundtrack ## its sound (docs/audio.md "A video's soundtrack")
      share: float ## the app's `volume`, 0 to 1 of the frame's
      muted: bool ## the app's `muted`: no sound at all
      toldSound: bool ## its `video:sound` line said
    when defined(frameosWasm):
      player: RemoteVideo ## the page's (video_remote.nim)

  JsStill = object
    ## The preview's `frameos.videoFrame` and `videoInfo` (js_video.nim): what
    ## was asked (`key`), and the page's player that brings it.
    key, error: string
    when defined(frameosWasm):
      player: RemoteVideo
      image: Image ## the last one that came
      told: bool ## the app was given what the player brought

  JsAudio = object
    ## `frameos.audio(key, {src})` (js_video.nim, docs/audio.md): a scene's
    ## sound called `key`, a player with no picture, the host's (it outlives
    ## the interpreter that started it). `id` 0: it failed.
    key, src, storage, headers: string
    id: int
    error: string
    when not defined(frameosEmbedded):
      sceneId: string ## the scene it is of
      mixKey: string ## its source in the frame's mixer, "<scene id>/<key>"
      player: SoundPlayer
      when defined(frameosWasm):
        source: string ## what the page plays: a URL, or a path in the runtime's files
      else:
        source: VideoSource
      startAt: float ## the source's time its ffmpeg started at
      loop, loopFile: bool
      paused: bool ## the app's
      away: bool ## its scene is not shown (runner.nim: closed, opened again)
      background: bool ## plays on without its scene (the default)
      stopped: bool ## stopped by its stop time or on the frame page: not again for the same src
      stopAtMs: int64 ## it ends then (epoch ms), 0 never
      share: float
      muted: bool
      preamp, balance: float
      bands: array[10, float] ## its equalizer, dB

  JsonView = object
    ## What a plain object an app reads (`app.config`, `app.state`) was built
    ## from: the object and each of its values by identity. A scene's state
    ## and an app's config change by a value replaced (`node[key] = value`,
    ## every value a node of its own), never in place, so a view is stale
    ## exactly when one of them is not the one it was built from. The values
    ## are held, so no new value can be given the address of one replaced
    ## since. `built`: the app's hidden slot holds the view made from them.
    node: JsonNode
    values: seq[JsonNode]
    built: bool


  FrameView = object
    ## What `app.frame`'s plain values were (its live ones are getters):
    ## rebuilt when one of them moves. `flags` are the booleans in
    ## FrameViewFlags' order, `present` those of them that are not undefined.
    width, height, rotate, windows, corners: int
    scale: float
    assetsPath, timeZone, sceneName, sceneId: string
    flags, present: set[FrameViewFlag]
    built: bool

  FrameViewFlag = enum
    fvDebug, fvEmbedded, fvFast, fvPaper, fvRound, fvColor, fvSystemScene, fvTyping, fvFullScreen,
    fvWentBack, fvTone, fvVideo, fvListing

  GraphOwnApp* = object
    ## One of a scene's own apps in its graph: its node, the folder its files
    ## are modules under, its config.json, and whether it is a built-in app
    ## that was retired for one that returns the picture it drew.
    node*: DiagramNode
    folder*: string
    same*: int ## the first of the apps whose files are this one's
    config*: JsonNode
    draws*: bool

  GraphApp* = ref object
    ## What the graph interpreter runs (js_graph.nim): a scene's nodes, its
    ## edges, its fields with their types, its own apps.
    nodes*: seq[DiagramNode]
    edges*: seq[DiagramEdge]
    fields*: seq[StateField]
    own*: seq[GraphOwnApp]
    saved: string ## what its nodes keep, of an interpreter let go for its memory (saveGraph)
    held: seq[tuple[id: int, image: Image]] ## and the pictures among it
    scenes: seq[tuple[id: NodeId, state: JsonNode, cell: ExecutionContext, room: Image]]
      ## scene nodes of this render, drawn once the interpreter is done (runGraphScenes)
    fits: seq[array[4, int]] ## rooms whose UI waits for the app's picture (fitGraphUis)

  JsAppRuntime* = ref object
    graph*: GraphApp
      ## The app is the graph interpreter, for a scene of nodes: its files are
      ## those of the scene's own apps (docs/graph-interpreter.md).
    category*: string
    outputType*: string
    source*: string
    ## The main module's file name (app.ts, app.tsx, ...). Imports resolve
    ## relative to it, and error locations name it.
    sourceName*: string
    ## Every file of the app by name — the pool `import './x'` draws from.
    ## Held only until the module is compiled when `reload` can read them
    ## again: QuickJS keeps no source, and nor does the runtime.
    sources*: JsonNode
    ## The app's files read again (from where its scene's JSON lives, or the
    ## node's own) for an interpreter that starts again; nil keeps `source`
    ## and `sources` for good (a test harness's app).
    reload*: proc (): JsonNode
    settingsKeys*: seq[string]
    settingsFields: seq[tuple[name, key: string]]
      ## The config.json fields with a `settingsKey`: empty, such a field reads
      ## as that service key (settingsLinks).
    assetGrant*: JsAssetGrant
    when not defined(frameosEmbedded):
      filesGrant*: bool      ## "files": lists, sizes and loads pictures of any folder (anyFolderPath)
    frameGrant*: bool
      ## config.json `permissions` asks for "frame": `frameos.frame`, the frame
      ## page's facts and powers (docs/terminal.md). Installing the scene is
      ## the owner's yes to it, as to the asset permissions.
    codeGrant*: bool
      ## config.json `permissions` asks for "code": `frameos.code`, the
      ## frame's scenes' sources and the plane's scene AI (docs/code-editor.md).
    storeGrant*: bool
      ## config.json `permissions` asks for "store": `frameos.storeAction`,
      ## installing, updating and removing the frame's scenes and choosing its
      ## layout (docs/scene-store.md).
    microphoneGrant*: bool
      ## config.json `permissions` asks for "microphone": `frameos.record`,
      ## recordings of what the frame hears (docs/audio.md "Privacy").
    js*: QuickJS
    ready*: bool
    initialized*: bool
    nextImageId*: int
    images*: Table[int, Image]
    jsxMemo*: JsxMemo ## what its tree read (js_runtime/jsx.nim)
    layerRefused: bool ## a scroll layer had no room: said once until one has (render:layer:refused)
    sceneId: string ## the scene it draws for, to say so when it is discarded
    appKey: int ## its entry in the prelude's `__frameosApps`
    modulePrefix: string
      ## "#<appKey>/" before its files' module names in its scene's context,
      ## where other apps' `app.ts` are too; "" in a QuickJS of its own
    host: InterpretedFrameScene
      ## The scene whose context it runs in, beside the scene's program and
      ## its other JS apps (runtime.ensureSceneJs); nil: a QuickJS of its own
      ## (no interpreted scene: the app tests, a test's bare runtime).
    # The last tree get() returned, for a render only the pointer asked for
    # (hover:, active:): laid out again with the new pointer, get() not run,
    # as a browser restyles :hover without React rendering again.
    lastJsx: SvgNode
    lastDrawing: SvgNode
      ## The drawing (`<svg>`) get() returned last, while a kept frame holds
      ## it (svg_frames.drawingHeld): the next is read against it (jsx.nim
      ## jsxDrawing's `old`), and parsed from its kept parse.
    lastJsxConfig: JsonNode
    lastJsxAt: MonoTime
    lastJsxTyping: bool
    motionDue: bool ## the render under way drew motion under way: it asks for the next frame
      ## Whether a field of the UI had the keyboard up at the render before: a
      ## system app lays its page out around the keys (a round panel's
      ## settings), and so does a layout around the frame's, so their coming
      ## or going asks its get() again.
    ownSleep: float
      ## The `frameos.setNextSleep` the last whole get() asked for (-1: none),
      ## and when: a render that only runs the components a handler's signals
      ## dirtied, or lays the last tree out again for the pointer, runs no
      ## get(), so it carries what is left of that wish (`keepOwnSleep`), or a
      ## reminder a tap came before would wait out the scene's interval.
    ownSleepAt: MonoTime
    transientImageIds: seq[int]
    boxCanvas: Image
      ## The canvas a picture with a `box` took this call (`offerBox`): the
      ## next box of the call is a view of the same one.
    textLayouts: TextLayouts
      ## What `frameos.text` set last (utils/text.nim layoutIn).
    keptImageIds: seq[int]
    keptPixelBudget: int
      ## What the app's kept pictures past the eighth may hold together
      ## (ensureReady, keptHasRoom).
    canvases: seq[tuple[key: string, id: int]]
      ## `frameos.canvas(key, ...)`: the pictures the app draws into, kept
      ## like the ones above until the interpreter goes (MaxCanvases at most).
    when defined(frameosWasm):
      stills: seq[JsStill]
    videos: seq[JsVideo]
      ## `frameos.video(key, ...)`: its videos, playing until the interpreter
      ## goes, the key plays something else or `frameos.releaseVideo`
      ## (MaxVideos at most; js_video.nim).
      ## `fetchImage(url, {keep: true})`'s pictures, oldest first: they stay
      ## for later renders until `frameos.releaseImage` or the interpreter
      ## goes (MaxKeptImages at most).
    ## `frameos.remember` / `recall`: values the app keeps between renders, as
    ## JSON text. Held here and not in the interpreter because an ESP32 tears
    ## every idle interpreter down after a render (releaseIdleJsAppRuntimes),
    ## and module state goes with it; this survives until the scene does.
    memory*: Table[string, string]
    memoryBytes*: int
    ## A script evaluated after the prelude and before the main module: the
    ## test harness (app_tests.nim). Empty for an app on a frame.
    extraPrelude*: string
    ## A field that declares `byteIter` and got a spooled value: the bytes
    ## stay here and the app gets a reference to open (frameos.openLines).
    spoolFields: Table[string, Spool]
    ## The line readers of the call in progress, closed when it returns.
    lineStreamIds: seq[int]
    ## The streams `frameos.fetchStream` gave this app and it has not closed:
    ## they outlive the call (a body read again the next render), and go
    ## with the interpreter that held their refs.
    fetchedStreamIds: seq[int]
    ## `<img src="https://…">`'s pictures by url and size (js_async.nim).
    urlImages: seq[UrlImage]
    urlPass: int ## fillUrlImages's passes, one a render of the app's UI
    ## The config of the newest call into the app (its node's fields, public
    ## state included): what `app.config` reads in async code, which runs
    ## after the call that started it (js_async.nim asyncEnv).
    liveConfig: JsonNode
    ## What its `app.config`, `app.state` and `app.frame` were built from
    ## (syncAppViews): plain objects set on its app before each call into it,
    ## rebuilt only when what they show moved (docs/greenfield.md step 2.1).
    configView: JsonView
    stateView: JsonView
    frameView: FrameView

  JsAppEvalEnvObj = object
    ctx: ptr JSContext ## where the call runs
    runtime: JsAppRuntime
    owner: AppRoot
    configJson: JsonNode
    context: ExecutionContext
    contextImageJson: JsonNode

  JsAppEvalEnvRef = ref JsAppEvalEnvObj
    ## One entry into an app, held by the call that made it (withAppEnv) for
    ## as long as it runs.

  JsAppEvalEnv = ptr JsAppEvalEnvObj
    ## The same as a native and its helpers read it: borrowed, never held.
    ## The entry outlives every native called in it (`currentEnv` holds it,
    ## or the `previousEnv` of an app this one ran), so none of them counts a
    ## reference: as a ref, each native let it go again at every one of its
    ## exits, 154 calls and their checks (docs/esp32-image-size.md).

const AppStringify: cstring = "__frameosAppStringify"
  ## What an app's values are read through (runtime.jsValueToJson): the
  ## scene's own keeps no undefined.

var currentEnv: JsAppEvalEnvRef
  ## The app call in progress, the innermost: whose bridge the natives are.
  ## Every interpreter is entered from one thread, and a scene's apps share
  ## its context, so the call says which app is talking, never the context.
var nextJsAppKey = 0
var accelerometerReader*: proc (x, y, z: var float): bool {.nimcall, gcsafe.}
  ## Which way gravity pulls, in g along the picture's axes as it shows now
  ## (x to its right, y to its bottom, z out of the glass), where the frame
  ## has an accelerometer (docs/accelerometer.md): the ESP32's `fos_imu_gravity`
  ## (embedded_runtime.nim), a test's stub. nil, or false, where there is none;
  ## a panel driver that reads one outside the runtime (the Android app,
  ## panel_gravity.nim) is the fallback.
var climateReader*: proc (celsius, humidity: var float): int {.nimcall, gcsafe.}
  ## The air at the frame, in degrees Celsius and percent of relative humidity
  ## (docs/climate.md): 1 with a reading, 0 where the sensor there is did not
  ## answer, -1 without one. The ESP32's `fos_climate_latest`
  ## (embedded_runtime.nim), a test's stub, nil everywhere else.
var boardRotation* = -1
  ## The board's rotation where the runtime draws for one that turns the
  ## picture itself (the wasm runtime's `set_frame`), else -1: what
  ## `app.frame.rotate` says, as it does on the board.
var appContexts: seq[tuple[runtime: ptr JSRuntime, context: ptr JSContext]]
  ## The scenes' contexts the app prelude and natives are in.

const
  ViewConfig = 0'i32
  ViewState = 1'i32
  ViewFrame = 2'i32
    ## Which of an app's views a getter reads (jsGetAppView).

proc syncAppViews(e: JsAppEvalEnv)
proc buildValuesView(e: JsAppEvalEnv, view: var JsonView, node: JsonNode, slot: cstring, which: int32)
proc buildFrameView(e: JsAppEvalEnv)
proc setAppView(runtime: JsAppRuntime, ctx: ptr JSContext, name: cstring, view: JSValue): bool

template borrowed(e: JsAppEvalEnvRef): JsAppEvalEnv = cast[JsAppEvalEnv](e)

proc enterApp(jsCtx: ptr JSContext, runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode,
    context: ExecutionContext): JsAppEvalEnvRef {.noinline.} =
  ## An entry into an app begins: the bridge's env for it is made and is the
  ## current one. The env it takes the place of comes back, for `leaveApp`.
  result = currentEnv
  currentEnv = JsAppEvalEnvRef(ctx: jsCtx, runtime: runtime, owner: owner, configJson: configJson,
    context: context)

proc leaveApp(previousEnv: JsAppEvalEnvRef) {.noinline.} =
  currentEnv = previousEnv
  if not previousEnv.isNil:
    # The call this one ran inside may read what this one changed.
    try: syncAppViews(borrowed(previousEnv))
    except CatchableError: discard

template withAppEnv(jsCtx: ptr JSContext, runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode,
    context: ExecutionContext, body: untyped) =
  ## The bridge's env for one entry into an app. One app can run another
  ## (a node's get() runs a node), so the caller's env comes back after.
  ## The app's `app.config`, `app.state` and `app.frame` are brought up to
  ## date on the way in (syncAppViews). The two ends are procs: written out
  ## at each entry they were the env made and two references moved, six
  ## times over (docs/esp32-image-size.md).
  let previousEnv = enterApp(jsCtx, runtime, owner, configJson, context)
  try:
    syncAppViews(borrowed(currentEnv))
    body
  finally:
    leaveApp(previousEnv)

const MotionFrameSeconds* = 1.0 / 30
  ## How soon a UI with motion under way asks to be drawn again (docs/jsx-ui.md
  ## "Motion"): its next frame, the last tree laid out again, no get().

proc monoSeconds(): float64 {.nimcall, raises: [].} = getMonoTime().ticks.float64 / 1e9

var motionClock*: proc(): float64 {.nimcall, raises: [].} = monoSeconds
  ## The clock a UI's motion is drawn at; a test sets its own.

var motionFramesAsked* = false
  ## The scene's last render drew motion under way (an ESP32 reports a frame's
  ## interval for it, embedded_runtime.sceneRefreshSeconds, so its animation
  ## mode paces the frames). The render's to set; the host's to clear first.

var scrollLayersOn* = true
when defined(testing):
  var scrollLayersAtRest* = false ## the layer tests: a box is a layer at rest too
  template moving(t: UiTarget): bool = scrollLayersAtRest or t.inMotion
else:
  template moving(t: UiTarget): bool = t.inMotion
  ## Boxes that scroll drawn as layers (utils/svg_frames.nim drawScrollLayer);
  ## a test turns them off for the picture to compare with.
var handlerRunning = false
  ## A UI's handler is running: the render that follows it comes anyway.

proc treeKept(): cint {.cdecl.} =
  ## For the JSX factory and the hooks (jsx_native.nim frameos_tree_hook):
  ## every app keeps the tree it rendered (docs/jsx-ui.md "The retained
  ## tree"). Not under an app's own tests (app_tests.nim), which call get()
  ## and look at what it returns: there a component runs where it is
  ## written, with its first state.
  if not currentEnv.isNil and currentEnv.runtime.extraPrelude.len == 0: 1 else: 0

proc treeWake() {.cdecl.}

setTreeHooks(treeKept, treeWake)

proc appEntry(runtime: JsAppRuntime): JSValue =
  ## The app's entry in the prelude's `__frameosApps` (undefined when gone).
  let ctx = runtime.js.context
  let global = JS_GetGlobalObject(ctx)
  let apps = JS_GetPropertyStr(ctx, global, "__frameosApps")
  JS_FreeValue(ctx, global)
  result = if jsIsObject(apps): JS_GetPropertyUint32(ctx, apps, runtime.appKey.uint32) else: jsUndefined(ctx)
  JS_FreeValue(ctx, apps)

proc appText(runtime: JsAppRuntime, text: string): string =
  ## An error's text with the app's own file names (`app.ts:12:3`), not the
  ## module names of its scene's context.
  if runtime.modulePrefix.len == 0: text else: text.replace(runtime.modulePrefix, "")
## The runtimes with a call in progress, outermost first: a JS app can run
## another node, which can be another JS app. A call lasts until the caller
## has freed the last value it got back (`get` reads its payload after JS
## returns). Eviction must never pull one out from under its call, and after
## an out-of-memory abort what is still here is what the abort jumped out of
## (abandonMidCallJsAppRuntimes).
var jsRuntimeStack: seq[JsAppRuntime] = @[]

template midCall(runtime: JsAppRuntime, body: untyped) =
  jsRuntimeStack.add(runtime)
  try:
    body
  finally:
    if jsRuntimeStack.len > 0 and jsRuntimeStack[^1] == runtime:
      discard jsRuntimeStack.pop()

type InterpreterDiscard* = object
  ## The interpreters that went while their scene stayed, since the host last
  ## asked (the last one's scene and reason).
  sceneId*, reason*: string
  heldHandlers*: bool ## a UI's onClick and friends went with one
  count*: int

var pendingDiscard {.threadvar.}: InterpreterDiscard

proc takeInterpreterDiscards*(): InterpreterDiscard =
  ## For the host to report once the render is over: the moment of a discard
  ## is a moment short of memory.
  result = move(pendingDiscard)

proc noteInterpreterDiscard(runtime: JsAppRuntime, reason: string) =
  inc pendingDiscard.count
  pendingDiscard.sceneId = runtime.sceneId
  pendingDiscard.reason = reason
  if runtime.jsxMemo.handlers > 0:
    pendingDiscard.heldHandlers = true

proc closeVideos(runtime: JsAppRuntime) {.raises: [].}

proc closeFetchedStreams(runtime: JsAppRuntime) {.raises: [].}

proc forgetJsApp(runtime: JsAppRuntime) =
  ## What an app held for its interpreter, let go on the Nim side: the
  ## interpreter is gone (closed already), going, or not its own.
  runtime.closeVideos()
  # (What a graph's nodes keep names its streams: they stay for its next interpreter.)
  if runtime.graph.isNil or runtime.graph.saved.len == 0: runtime.closeFetchedStreams()
  runtime.js = QuickJS()
  runtime.host = nil
  runtime.modulePrefix = ""
  runtime.ready = false
  runtime.initialized = false
  runtime.urlImages.setLen(0)
  for canvas in runtime.canvases:
    unregisterCanvas(runtime.images.getOrDefault(canvas.id, nil))
  runtime.images.clear()
  runtime.transientImageIds.setLen(0)
  runtime.keptImageIds.setLen(0)
  runtime.canvases.setLen(0)

proc teardownJsRuntime(runtime: JsAppRuntime) =
  ## Close one JS app node's interpreter. Not embedded-only: JsAppRuntime has
  ## no destructor, so a runtime that merely goes out of scope leaks its whole
  ## QuickJS on every platform. One in its scene's context only takes its
  ## entry out of it: the context stays with the scene (and the app's
  ## modules in it, which QuickJS keeps until the context goes).
  if runtime.isNil or not runtime.ready:
    return
  if runtime.host.isNil:
    runtime.js.close()
    forgetJsApp(runtime)
  else:
    let ctx = runtime.js.context
    let key = JS_NewInt32(ctx, runtime.appKey.int32)
    JS_FreeValue(ctx, callGlobalFunction(ctx, "__frameosDropApp", [key]))
    JS_FreeValue(ctx, key)
    forgetJsApp(runtime)

var liveJsRuntimes: seq[JsAppRuntime] = @[]
  ## Every JS app made ready and not yet released, on every platform: the
  ## single-scene host (an ESP32, the editor's preview) drops the idle ones
  ## after each render unless the frame keeps them (settleIdleJsAppRuntimes),
  ## and an ESP32 also evicts them under memory pressure.

proc jsAppsClosing(rt: ptr JSRuntime, ctx: ptr JSContext) {.nimcall, raises: [].} =
  ## runtime.sceneJsClosing: a scene's context (or a whole runtime) goes, and
  ## the apps in it with it.
  try:
    for runtime in liveJsRuntimes:
      if runtime.ready and not runtime.host.isNil and
          (runtime.js.context == ctx or (ctx.isNil and runtime.js.runtime == rt)):
        forgetJsApp(runtime)
    for i in countdown(appContexts.high, 0):
      if appContexts[i].context == ctx or (ctx.isNil and appContexts[i].runtime == rt):
        appContexts.del(i)
  except CatchableError:
    discard

sceneJsClosing = jsAppsClosing

when defined(frameosEmbedded):
  # Every JS app node builds its own QuickJS runtime, and each one costs about
  # 580 KB of PSRAM: ~151 KB for the runtime itself, the rest for the prelude
  # and the compiled app source. A scene with four JS nodes — the bundled
  # Weather scene has three weatherPanels and a weatherIcons — therefore holds
  # ~2.3 MB of interpreter that only one node is ever using, on a board whose
  # whole render budget is 3.4 MB. Measured with -d:memProbe; it was the
  # single largest term in the Weather OOM, larger than the canvas.
  #
  # Nodes run one at a time, so under memory pressure we keep one live runtime
  # and rebuild the others on demand. Rebuilding re-runs the app's init(), so
  # this only happens when headroom is actually short: a Pi, the backend and a
  # roomy frame never evict and keep today's behaviour exactly.
  proc evictIdleJsRuntimes(keep: JsAppRuntime) =
    let headroom = availableRenderBytes()
    # 0 on an ESP32 is nothing left under the reserve: as short as it gets,
    # not "unknown" (a host's), so the idle ones go then too.
    if (headroom <= 0 and not runsAsEmbedded()) or headroom >= RenderMemoryShortBytes:
      return
    for other in liveJsRuntimes:
      # Not one holding a UI's handlers: they live nowhere else, and the
      # picture on the screen would stop answering (keepIdleInterpreters).
      if other != keep and other.ready and other.host.isNil and
          not jsRuntimeStack.contains(other) and other.jsxMemo.handlers == 0:
        noteInterpreterDiscard(other, "other app")
        teardownJsRuntime(other)

proc spared(runtime: JsAppRuntime, spare: openArray[FrameScene]): bool =
  ## Whether `runtime` belongs to one of `spare`: its context's scene, or for
  ## an app with an interpreter of its own, the scene it was built for.
  for scene in spare:
    if scene.isNil:
      continue
    if not runtime.host.isNil:
      if FrameScene(runtime.host) == scene:
        return true
    elif runtime.sceneId.len > 0 and runtime.sceneId == scene.id.string:
      return true
  false

proc inSystemArena(runtime: JsAppRuntime): bool =
  ## A system app's interpreter all of whose memory is the arena reserved for
  ## it (docs/system-apps.md): no scene, picture or reserve gets a byte of it,
  ## so memory running short is no reason to let it go. It was one: on the
  ## Advance 7.0" under a desktop the scene list and the settings lost theirs
  ## at every open and started again at the next key (2026-12-17).
  not runtime.host.isNil and runtime.host.jsKind == sjSystem and
    runtime.keptImageIds.len == 0 and runtime.canvases.len == 0 and not systemJsSpilled()

proc saveGraph(runtime: JsAppRuntime) {.raises: [].}
  ## js_graph.nim, below.

proc releaseIdleJsAppRuntimes*(reason = "", keepAnswering = false,
    spare: openArray[FrameScene] = []): bool {.discardable.} =
  ## Drop every JS app interpreter that is not mid-call. The single-scene host
  ## calls it after every render (single_scene_host.renderScene) on an ESP32
  ## that deep-sleeps, and on one that stays awake (the editor's preview
  ## running as one included) when memory is short: there an app's module
  ## variables last one render and its init() runs on every one, and what
  ## must last longer goes through `frameos.remember`. A Pi keeps its
  ## interpreters for the scene's life and never calls this.
  ##
  ## Eviction otherwise only ever runs from ensureReady — that is, when ANOTHER
  ## JS node is about to be built. Nothing on the image path triggers it, so a
  ## decode could be refused for want of memory that was sitting in idle
  ## interpreters the whole time, and a frame that sleeps for five minutes
  ## between renders sleeps holding all of them.
  ##
  ## Cheap to undo: rebuilding re-parses and re-evaluates the module, which
  ## is a few milliseconds even for the bundled 36 KB Weather app now that
  ## QuickJS parses the TypeScript itself.
  ##
  ## `reason`: why, on a frame that would rather have kept them; the host
  ## reports it. Empty for a release nobody loses by (a frame about to sleep).
  ## `keepAnswering`: not the ones holding a UI's handlers. Whether any went.
  ##
  ## Apps in their scene's context go with the whole of it, and only when
  ## none of them is held.
  ##
  ## `spare`: scenes whose interpreters stay whatever the reason
  ## (settleIdleJsAppRuntimes: the scene showing and the layout it wears).
  ## A system app's stays whenever there is a reason (inSystemArena).
  for runtime in liveJsRuntimes:
    if not runtime.ready or runtime.spared(spare):
      continue
    if reason.len > 0 and runtime.inSystemArena():
      continue
    let scene = runtime.host
    var held = jsRuntimeStack.contains(runtime) or (keepAnswering and runtime.jsxMemo.handlers > 0)
    if not scene.isNil and not held:
      for other in liveJsRuntimes:
        if other.host == scene and (jsRuntimeStack.contains(other) or
            (keepAnswering and other.jsxMemo.handlers > 0)):
          held = true
    if held:
      continue
    if reason.len > 0:
      noteInterpreterDiscard(runtime, reason)
      # (Not when an allocation just failed: saving takes memory itself.)
      if not runtime.graph.isNil and reason != "alloc failed": runtime.saveGraph()
    if scene.isNil:
      teardownJsRuntime(runtime)
      result = true
    elif tryCleanupSceneJs(scene): # its other apps with it: one interpreter
      result = true

proc hasIdleJsAppRuntimes(): bool =
  for runtime in liveJsRuntimes:
    if runtime.ready and not jsRuntimeStack.contains(runtime):
      return true
  false

proc idleJsAppRuntimesHoldPictures(): bool =
  ## Whether an idle interpreter keeps pictures (fetchImage's `keep`).
  for runtime in liveJsRuntimes:
    if runtime.ready and not jsRuntimeStack.contains(runtime) and
        (runtime.keptImageIds.len > 0 or runtime.canvases.len > 0):
      return true
  false

proc idleJsAppRuntimesAnswerPointer(): bool =
  ## Whether an idle interpreter holds the handlers of a UI on the screen.
  for runtime in liveJsRuntimes:
    if runtime.ready and not jsRuntimeStack.contains(runtime) and runtime.jsxMemo.handlers > 0:
      return true
  false

proc settleIdleJsAppRuntimes*(keep: bool, resident: openArray[FrameScene] = []): bool =
  ## After a render on the single-scene host. `keep` (an ESP32 that does not
  ## deep-sleep): the idle interpreters stay for the next render while there
  ## is room, and it calls into them instead of building QuickJS and compiling
  ## the prelude and the app again — ~170 ms of a SenseCAP Indicator frame,
  ## a Pi's behaviour, down to the headroom keepIdleInterpreters asks for.
  ## Released otherwise (a deep-sleeping frame wakes to a fresh boot anyway),
  ## and released later when a decode is short of memory
  ## (utils/memory.renderMemoryReleaseHook). Apps still must not count on
  ## module variables outliving a render: `frameos.remember` is the way.
  ## An interpreter that keeps pictures stays down to the lower floor after
  ## a decode too: they would only be decoded again. Whether they were kept.
  if keep and hasIdleJsAppRuntimes() and
      keepIdleInterpreters(holdingPictures = idleJsAppRuntimesHoldPictures(),
        answeringPointer = idleJsAppRuntimesAnswerPointer()):
    return true
  #
  # `resident`: the scene showing and the layout it wears, on a host that
  # keeps one scene. What runs next is the next pass of that scene, which
  # builds these same interpreters again before anything it decodes or draws
  # (an app's get() runs in them), or a switch, which drops them with the
  # scene (single_scene_host.dropScene). Letting them go now lowers no
  # render's low point: it frees memory only between renders, where the
  # reserve under the headroom is what the firmware's own buffers draw on,
  # and it costs the next render the build. A reTerminal E1004, whose
  # headroom never reaches the floors (1.66 MB at best beside its 3.84 MB
  # canvas), gave up interpreters of 157-366 KB after every render of every
  # scene with code (docs/esp32-memory.md, 2026-11-23). They stay while the
  # headroom is above that reserve. The rest (another window's, a covered
  # scene's) go by the floors as before, and a decode, a fill or a block
  # that finds memory short still releases every idle one
  # (renderMemoryReleaseHook).
  if keep and resident.len > 0 and availableRenderHeadroomBytes() > 0:
    releaseIdleJsAppRuntimes("low memory", spare = resident)
    return hasIdleJsAppRuntimes()
  releaseIdleJsAppRuntimes(if keep: "low memory" else: "")
  false

proc liveJsAppRuntimeBytes*(): int =
  ## What the live JS app interpreters hold, for the memory a kept scene
  ## costs (the ESP32's `render:animation` line). Walks every interpreter's
  ## heap: for a once-in-a-while log line, not per frame.
  ## A runtime the apps of a scene share (and its program) counts once.
  var counted: seq[ptr JSRuntime]
  for runtime in liveJsRuntimes:
    if runtime.ready and runtime.js.runtime notin counted:
      counted.add runtime.js.runtime
      result += runtime.js.heapBytes()

when defined(frameosEmbedded) or defined(frameosWasm) or defined(testing):
  proc releaseKeptJsAppRuntimes(refused: bool): bool {.nimcall, raises: [].} =
    ## utils/memory's release hook: render memory is short, so the
    ## interpreters a frame kept between renders go, as releasing them after
    ## every render used to guarantee. The preview's too, while it runs as an
    ## ESP32 under a simulated limit and keeps them as an awake one does.
    ## One holding a UI's handlers goes only for an allocation that failed.
    ## The scroll layers (utils/svg_frames.nim) go first, and always: drawn
    ## again where there is room.
    if scrollLayerBytes() > 0:
      forgetScrollLayers()
      result = true
    if not runsAsEmbedded() or not hasIdleJsAppRuntimes():
      return result
    try:
      result = releaseIdleJsAppRuntimes(
        if refused: "alloc failed" else: "picture", keepAnswering = not refused) or result
    except CatchableError:
      discard

  renderMemoryReleaseHook = releaseKeptJsAppRuntimes

proc abandonMidCallJsAppRuntimes*(): tuple[count, bytes: int] =
  ## After an out-of-memory abort (single_scene_host.recoverAbortedRun): drop
  ## the interpreters the abort jumped out of (QuickJS.abandon says why they
  ## can be neither run nor freed). The `finally` in `invoke` that pops them
  ## never ran, so left alone they stayed "mid-call" for good and were never
  ## released. The next render builds the app a new one and runs its init()
  ## again; `frameos.remember` values are Nim data and carry over.
  currentEnv = nil # the abort skipped the `finally` that puts the caller's back
  memoAbandon()
  for runtime in jsRuntimeStack:
    if runtime.isNil or not runtime.ready:
      continue  # already dropped: a runtime re-entered further up the chain
    noteInterpreterDiscard(runtime, "out of memory")
    if not runtime.host.isNil:
      # Its scene's context goes as the scene's program's would
      # (runtime.abandonMidCallSceneJs, right after), and the app with it.
      noteSceneJsMidCall(runtime.host)
      continue
    result.bytes += runtime.js.abandon()
    inc result.count
    runtime.ready = false
    runtime.initialized = false
    runtime.images.clear()
    runtime.transientImageIds.setLen(0)
    runtime.closeFetchedStreams()
  jsRuntimeStack.setLen(0)

proc jsFetchMaxBytes(e: JsAppEvalEnv): int =
  if e != nil:
    frameos_apps.maxHttpResponseBytes(e.owner)
  else:
    DefaultMaxHttpResponseBytes

proc env(ctx: ptr JSContext): JsAppEvalEnv =
  ## The call in progress, when it is in `ctx` (a promise job of another
  ## scene's realm, run at this call's checkpoint, gets nothing).
  if not currentEnv.isNil and currentEnv.ctx == ctx: borrowed(currentEnv) else: nil

proc callTimeZone(ctx: ptr JSContext): string {.nimcall, raises: [].} =
  ## The zone `format()` and the other time helpers answer in while an app
  ## runs: its frame's (runtime.jsTimeZone).
  let e = env(ctx)
  if e != nil and e.owner != nil and e.owner.frameConfig != nil:
    result = e.owner.frameConfig.timeZone

jsCallTimeZone = callTimeZone

proc appValueToJson(ctx: ptr JSContext, v: JSValueConst): JsonNode =
  ## A value an app hands over, as the runtime keeps it: read off its
  ## objects (runtime.jsPlainToJson), or through the apps' stringify where it
  ## holds something stringify treats in a way of its own (a Date's toJSON).
  result = jsPlainToJson(ctx, v)
  if result.isNil:
    result = jsValueToJson(ctx, v, AppStringify)

proc optionsArg(ctx: ptr JSContext, options: JSValue): JsonNode =
  ## A bridge call's options: the object the app passed, read off it
  ## (appValueToJson), or an empty one when it passed none.
  try:
    if jsIsObject(options):
      result = appValueToJson(ctx, options)
    elif jsIsString(options):
      result = parseJsonBounded(toNimString(ctx, options))
  except CatchableError:
    discard
  if result.isNil or result.kind != JObject:
    result = newJObject()

proc logFailed(owner: AppRoot, what: string, op = "", redact = false) {.noinline.} =
  ## "<what><op> failed: " and the error being handled, in the log: what a
  ## native's `except` says, in one proc. It reads the error itself: an
  ## `except ... as err` at each of them was a reference taken and let go at
  ## every exit of the handler, around the same concatenation
  ## (docs/esp32-image-size.md). `redact`: no URL past its origin
  ## (redactedUrlsIn).
  let msg = getCurrentExceptionMsg()
  frameos_apps.logError(owner, what & op & " failed: " & (if redact: redactedUrlsIn(msg) else: msg))

proc intoId(options: JsonNode): int {.noinline.} =
  ## `into`: a picture of the app's own to decode into (offerBox), by its id.
  options{"into", "id"}.getInt(0)

proc jsOptionInt(ctx: ptr JSContext, options: JSValueConst, name: cstring, default: int): int =
  ## A whole number off an options object; `default` for anything else.
  let value = JS_GetPropertyStr(ctx, options, name)
  defer: JS_FreeValue(ctx, value)
  if JS_IsException(value) != 0:
    JS_FreeValue(ctx, JS_GetException(ctx))
    return default
  if not jsIsNumber(value):
    return default
  let number = toNimFloat(ctx, value)
  if number != number or abs(number) > 1e9: default else: number.int

proc jsOptionString(ctx: ptr JSContext, options: JSValueConst, name: cstring): string =
  ## A string off an options object; "" for anything else.
  if jsIsObject(options):
    let value = JS_GetPropertyStr(ctx, options, name)
    if jsIsString(value):
      result = toNimString(ctx, value)
    JS_FreeValue(ctx, value)

proc jsUndefSentinel(ctx: ptr JSContext): JSValue {.inline.} =
  let obj = JS_NewObject(ctx)
  discard JS_SetPropertyStr(ctx, obj, "__frameosUndef", nimBoolToJS(ctx, true))
  return obj

proc jsAppLogMessage(payload: JsonNode): string =
  ## `frameos.log(...args)` / `app.log(...args)` arrive as the JSON array of
  ## their arguments. Join them the way console.log does: strings as they are,
  ## anything else as compact JSON. The array itself used to be the message,
  ## so every line read `["Showing Immich asset ..."]`.
  if payload.kind != JArray:
    return $payload
  var parts: seq[string] = @[]
  for arg in payload:
    parts.add(if arg.kind == JString: arg.getStr() else: $arg)
  parts.join(" ")

proc jsAppLog(ctx: ptr JSContext, level: JSValue, args: JSValue): JSValue {.nimcall.} =
  ## `frameos.log(...args)` and friends: the arguments, as an array.
  let e = env(ctx)
  if e == nil:
    return jsUndefSentinel(ctx)

  let lvl = toNimString(ctx, level)
  try:
    let payload = appValueToJson(ctx, args)
    if payload.kind == JObject:
      var logPayload = payload
      logPayload.put("event", "jsApp:" & lvl)
      if not logPayload.hasKey("nodeId"):
        logPayload.put("nodeId", e.owner.nodeId.int)
      if not logPayload.hasKey("nodeName"):
        logPayload.put("nodeName", e.owner.nodeName)
      e.owner.scene.logger.log(logPayload)
    else:
      # console.warn: a log line that says so, since the logger has no level of its own for it.
      let prefix = if lvl == "warn": "warning: " else: ""
      if lvl == "error":
        frameos_apps.logError(e.owner, jsAppLogMessage(payload))
      else:
        frameos_apps.log(e.owner, prefix & jsAppLogMessage(payload))
  except CatchableError:
    if lvl == "error":
      frameos_apps.logError(e.owner, toNimString(ctx, args))
    else:
      frameos_apps.log(e.owner, toNimString(ctx, args))
  return jsUndefSentinel(ctx)

proc dispatchFromScene*(scene: FrameScene, eventName: string, payload: JsonNode, nodeId: int, during: string) =
  ## An event sent by a scene's code: a dispatch node's, or an app's
  ## `frameos.dispatch`. Scene code is untrusted (it may be anyone's store
  ## scene): it may drive scenes and state, and may not replace the installed
  ## scene set (skipping every guard the push path applies) or take the runtime
  ## down on each render. One run may fire only so many events (run_budget.nim):
  ## a handler that dispatches its own event is an unbounded chain that starves
  ## rendering on the Pi and recurses on the ESP32. Logged once per run.
  var reason = ""
  if eventName == "render" and during == "render":
    reason = "renderSelfDispatch"
  elif not originMayEmit(eoScene, eventName):
    reason = "runtimeVerb"
  else:
    case takeDispatchBudget()
    of dvAllowed:
      if eventName == "render":
        # A scene asking to be drawn again means this one, also when it sits
        # in a split and is not due (scene_rhythm.nim).
        rhythmMarkDue(scene)
      sendEvent(eventName, payload, eoScene)
    of dvRefusedFirst:
      reason = "dispatchBudget"
    of dvRefused:
      discard
  if reason.len > 0:
    scene.logger.log(objectOf({"event": "interpreter:dispatch:ignored", "sceneId": scene.id.string, "nodeId": nodeId,
      "eventName": eventName, "reason": reason, "budget": dispatchBudgetTotalNow()}))

proc treeWake() {.cdecl.} =
  ## A component's state, or a signal it read, was set outside a render
  ## (jsx_native.nim fos_mark). In a UI's handler the render that follows
  ## comes anyway. Anywhere else (a timer, a fetch's answer, onEvent) the app
  ## asks for one here, as `setState` does in React, and that render runs the
  ## marked components alone.
  let e = borrowed(currentEnv)
  if handlerRunning or e.isNil or e.owner.scene.isNil:
    return
  let target = uiTarget(e.owner.scene.id.string, e.owner.nodeId.int, create = false)
  if target.isNil or target.partial:
    return # never drawn, or asked already: one render for all that was set
  target.partial = true
  if e.context.event == "render":
    return # the door below takes no render asked for by a render
  try:
    dispatchFromScene(e.owner.scene, "render", newJObject(), e.owner.nodeId.int, e.context.event)
  except CatchableError:
    discard

proc jsDispatch(ctx: ptr JSContext, event: JSValue, payload: JSValue): JSValue {.nimcall.} =
  let e = env(ctx)
  if e != nil and not e.owner.scene.isNil:
    try:
      dispatchFromScene(e.owner.scene, toNimString(ctx, event), appValueToJson(ctx, payload),
        e.owner.nodeId.int, e.context.event)
    except CatchableError:
      logFailed(e.owner, "frameos.dispatch")
  return jsUndefSentinel(ctx)

proc storeAsker(e: JsAppEvalEnv): string =
  if e == nil or e.owner.scene.isNil: "" else: e.owner.scene.id.string

proc storeFacts(asker: string): string =
  ## The host's facts, with the layout chosen on the frame (`layout`: "" for
  ## each scene's own, "none", or a layout's id; layout_choice.nim) put in
  ## front: the host's text is handed on as it is, never parsed here.
  let read = sceneStoreRead
  if read.isNil:
    return ""
  result = read(asker)
  if result.len > 1 and result[0] == '{':
    let rest = if result[1] == '}': "}" else: "," & result[1 .. ^1]
    result = "{\"layout\":" & escapeJson(chosenLayout()) & rest

when defined(testing):
  proc sceneStoreFactsForTests*(asker: string): string = storeFacts(asker)

proc readAccelerometer*(x, y, z: var float): bool =
  let reader = accelerometerReader
  if not reader.isNil:
    return reader(x, y, z)
  panelGravity(x, y, z)

proc jsAccelerometer(ctx: ptr JSContext): JSValue {.nimcall.} =
  ## `frameos.accelerometer()` (docs/accelerometer.md): "x y z" in g, or "" (null
  ## in JS) where the frame has no accelerometer. A string, not an object: one
  ## allocation a frame, read 30 times a second by an animation.
  var x, y, z: float
  if not readAccelerometer(x, y, z):
    return nimStringToJS(ctx, "")
  var answer = ""
  for i, v in [x, y, z]:
    if i > 0: answer.add ' '
    answer.addInt int(v * 1000.0)
  nimStringToJS(ctx, answer)

proc readClimate(celsius, humidity: var float): int =
  let reader = climateReader
  if reader.isNil: -1 else: reader(celsius, humidity)

proc jsClimate(ctx: ptr JSContext): JSValue {.nimcall.} =
  ## `frameos.climate()` (docs/climate.md): "temperature humidity" in
  ## hundredths, or "" (null in JS) without a reading.
  var celsius, humidity: float
  var answer = ""
  if readClimate(celsius, humidity) > 0:
    answer.addInt int(round(celsius * 100.0))
    answer.add ' '
    answer.addInt int(round(humidity * 100.0))
  nimStringToJS(ctx, answer)

proc jsTone(ctx: ptr JSContext, notes: JSValue): JSValue {.nimcall.} =
  ## `frameos.tone(...)` (docs/tones.md): the notes as the prelude writes them
  ## ("hz:ms,...", "" the chime), true when something plays them.
  nimBoolToJS(ctx, playTones(toNimString(ctx, notes)))

proc jsStore(ctx: ptr JSContext): JSValue {.nimcall.} =
  ## `frameos.store()`: the scene store's facts as the host knows them now
  ## (scene_store_hooks.nim), as JSON text; "" (null in JS) with no host.
  let e = env(ctx)
  nimStringToJS(ctx, if e == nil: "" else: storeFacts(storeAsker(e)))

proc storeChooseLayout(asker, argsJson: string) =
  ## The store's `layout {id}` (docs/scene-store.md "Trying a layout"): the
  ## layout the frame's scenes wear, chosen on the frame as its settings page
  ## chooses it ("" each scene's own). The frame's own to keep, so no host is
  ## asked; the scene asking is shown again, wearing it, the way the page's
  ## Back shows the scene it came from. A layout goes on at the start of a
  ## pass, and the store asks from inside one: a switch to the scene already
  ## showing switches nothing, so a pass is asked for too, or the store wore
  ## it only once something else drew (the browser preview's Try, 2026-11-25).
  var id = ""
  try:
    id = parseJsonBounded(argsJson).strAt("id")
  except CatchableError:
    return
  if id == chosenLayout():
    return
  chooseLayout(id)
  if asker.len > 0:
    sendEvent("setCurrentScene", objectOf({"sceneId": asker}), eoScene)
  sendEvent("render", newJObject(), eoScene)

proc jsStoreAction(ctx: ptr JSContext, action: JSValue, argsJson: JSValue): JSValue {.nimcall.} =
  ## `frameos.storeAction(action, args)`: the host starts it and redraws the
  ## scene when it is done; false with no host to ask. For an app whose
  ## permissions ask for "store" (the scenes on the frame and its layout are
  ## not any scene's to change), and only while the store is offered at all
  ## (the host's facts are "" when the settings on the frame's screen are
  ## off). `layout` is no host's: it is the frame's choice, made here.
  let e = env(ctx)
  let act = sceneStoreAction
  var started = false
  if act.isNil or e == nil:
    discard
  elif not e.runtime.storeGrant:
    frameos_apps.logError(e.owner, "frameos.storeAction: this app's permissions do not include store")
  elif storeFacts(storeAsker(e)).len > 0:
    let what = toNimString(ctx, action)
    if what == "layout":
      storeChooseLayout(storeAsker(e), toNimString(ctx, argsJson))
    else:
      act(storeAsker(e), what, toNimString(ctx, argsJson))
    started = true
  nimBoolToJS(ctx, started)

proc jsFrame(ctx: ptr JSContext, op: JSValue, arg: JSValue): JSValue {.nimcall.} =
  ## `frameos.frame(op, arg)` (docs/terminal.md): the frame page's facts and
  ## powers, for an app whose permissions ask for "frame", and only while the
  ## frame offers its page (the control plane's `frame_settings_on_screen`).
  ## `arg` is JSON text for "apply", the plain string otherwise. JSON text
  ## back: "" is null, "!" and a reason is what the prelude throws. "action"
  ## sends what the page's buttons send, from the origin `panel`.
  ##
  ## The frame page itself (system/apps/sceneSettings) comes through here too,
  ## a system app: it alone reads the link code it draws, links (and says
  ## where a link goes), unlinks, and has the runtime's own side of the page
  ## (frame_page.nim), the frame's page being offered or not.
  ##
  ## `frameos.favourites(ids)` is an operation here too, a layout's without
  ## any permission: which scenes are favourites, and nothing else of the page.
  let e = env(ctx)
  var answer = "!this app's permissions do not include frame"
  let what = toNimString(ctx, op)
  if what == "favourites" and e != nil and not e.owner.scene.systemApp:
    let scene = e.owner.scene
    answer = ""
    if scene of InterpretedFrameScene and not InterpretedFrameScene(scene).source.isNil and
        InterpretedFrameScene(scene).source.isLayout:
      try:
        answer = favouriteScenes(toNimString(ctx, arg))
      except CatchableError:
        discard
  elif e != nil and e.runtime.frameGrant:
    let
      text = toNimString(ctx, arg)
      page = e.owner.scene.systemApp
    answer = "true"
    if page and framePage(e.owner.scene, e.owner.nodeId.int, what, text, answer):
      return nimStringToJS(ctx, answer)
    let facts = if frameSettingsRead.isNil: nil else: frameSettingsRead()
    if facts.isNil:
      answer = if what == "read": "" else: SettingsOffCode
    elif what == "read":
      # A link code is a presence code (docs/scene-settings.md "Connecting
      # the frame"): read off the panel, never by an app that could send it on.
      # Nor the frame's HTTP access key (docs/local-api.md).
      if not page:
        facts.fields.del("link")
        facts.fields.del("localApi")
      answer = $facts
    elif what == "action":
      if text in [evRender, evRestart, evReboot]:
        sendEvent(text, newJObject(), eoPanel)
      elif text in ["unlink", "linkCloud", "adopt", "cancelLink", "showAccessKey", "newAccessKey", "hotspotOn",
          "hotspotOff"] and not page:
        # Leaving the plane is decided at the panel, twice (docs/scene-settings.md
        # "Unlinking"), and so is joining one ("Connecting the frame"): no app
        # takes a frame out of its owner's hands or puts it in somebody's, puts
        # its access key on the screen or makes another, nor takes it off its
        # network for the setup hotspot.
        answer = "!" & text & " is the frame page's alone"
      elif not frameSettingsAction.isNil:
        frameSettingsAction(text)
    elif what == "apply":
      if not frameSettingsApply.isNil:
        try:
          let changes = parseJsonBounded(text)
          if not page and changes.kind == JObject:
            # Where a link goes is the page's too: an app that could set it
            # could send the frame to a server that approves its own code.
            changes.fields.del("cloudUrl")
          frameSettingsApply(changes)
        except CatchableError:
          discard
    else:
      answer = "!no such operation: " & what
  nimStringToJS(ctx, answer)

proc jsCode(ctx: ptr JSContext, op: JSValue, arg: JSValue): JSValue {.nimcall.} =
  ## `frameos.code(op, arg)` (docs/code-editor.md): the frame's scenes as it
  ## holds them and the plane's scene AI, for an app whose permissions ask
  ## for "code". The host answers everything (scene_code_hooks.nim), the
  ## page being off its screen included; null without a host.
  let e = env(ctx)
  var answer = "!this app's permissions do not include code"
  if e != nil and e.runtime.codeGrant:
    let host = sceneCode
    answer = if host.isNil: "" else: host(storeAsker(e), toNimString(ctx, op), toNimString(ctx, arg))
  nimStringToJS(ctx, answer)

proc jsMeasureText(ctx: ptr JSContext, texts: JSValue, classes: JSValue, width: JSValue): JSValue {.nimcall.} =
  ## `frameos.measureText(texts, {className, width})` (docs/jsx-ui.md): each
  ## text's height as a field would set it. The texts come joined by newlines
  ## (a line holds none) and the heights go back as whole pixels between
  ## spaces: no JSON either way.
  var answer = ""
  for h in measureText(toNimString(ctx, texts).split('\n'), toNimString(ctx, classes), toNimFloat(ctx, width).float32):
    if answer.len > 0: answer.add ' '
    answer.addInt int(h + 0.5)
  nimStringToJS(ctx, answer)

proc jsMeasure(ctx: ptr JSContext, content: JSValue, width: JSValue): JSValue {.nimcall.} =
  ## `frameos.measure(<div>...</div>, { width })` (docs/jsx-ui.md): the size
  ## the block comes to in that width, as "w h" in whole pixels. Read as
  ## `frameos.draw` reads its JSX: its handlers nothing, nothing of it kept.
  let e = env(ctx)
  var answer = "0 0"
  if e != nil and jsIsObject(content):
    let size = measureUi(jsxDrawing(ctx, content, addr e.runtime.images), toNimFloat(ctx, width).float32)
    answer = $int(size.x + 0.5) & " " & $int(size.y + 0.5)
  nimStringToJS(ctx, answer)

proc jsQr(ctx: ptr JSContext, text: JSValue): JSValue {.nimcall.} =
  ## `frameos.qr(text)` (docs/scene-guide.md): a text's QR code as one SVG
  ## path in a box of `size` modules a side, a run of dark modules a
  ## rectangle, written "<size> <path>"; "" for a text too long for a code.
  ## No picture and no JSON: the app draws the path with the rest of its SVG,
  ## at whatever size, in its own colors.
  var answer = ""
  try:
    let qr = qrEncode(toNimString(ctx, text))
    answer.addInt qr.size
    answer.add ' '
    for y in 0 ..< qr.size:
      var x = 0
      while x < qr.size:
        let start = x
        while x < qr.size and qr[x, y]: inc x
        if x > start:
          answer.add 'M'
          answer.addInt start
          answer.add ' '
          answer.addInt y
          answer.add 'h'
          answer.addInt x - start
          answer.add "v1h-"
          answer.addInt x - start
          answer.add 'z'
        else:
          inc x
  except ValueError:
    answer = ""
  nimStringToJS(ctx, answer)

proc jsSetNextSleep(ctx: ptr JSContext, seconds: JSValue): JSValue {.nimcall.} =
  let e = env(ctx)
  if e != nil:
    e.context.nextSleep = toNimFloat(ctx, seconds)
  return jsUndefSentinel(ctx)

var stateSets {.threadvar.}: uint32
  ## frameos.setState calls so far: a UI's handler that made one asks for a
  ## whole get(), whatever signals it set too (callJsxHandler).

proc jsSetState(ctx: ptr JSContext, key: JSValue, value: JSValue): JSValue {.nimcall.} =
  let e = env(ctx)
  if e == nil:
    return jsUndefSentinel(ctx)
  inc stateSets

  let stateKey = toNimString(ctx, key)
  if stateKey.len == 0:
    return jsUndefSentinel(ctx)

  if e.owner.scene.state.isNil:
    e.owner.scene.state = %*{}
  try:
    e.owner.scene.state[stateKey] = appValueToJson(ctx, value)
  except CatchableError:
    e.owner.scene.state[stateKey] = %*toNimString(ctx, value)
  # app.state is made again when it is next read (the prelude's getter),
  # not at every write.
  if e.runtime.stateView.built:
    e.runtime.stateView.built = false
    discard e.runtime.setAppView(ctx, "__s", jsUndefined(ctx))

  return jsUndefSentinel(ctx)

const JsAppMemoryMaxBytes* = when defined(frameosEmbedded): 512 * 1024 else: 16 * 1024 * 1024
  ## What one node may keep with `frameos.remember`, all keys together.

proc jsRemember(ctx: ptr JSContext, key: JSValue, valueJson: JSValue): JSValue {.nimcall.} =
  ## Keep a JSON value for this node across renders and interpreter restarts.
  ## null or undefined forgets the key. False when it would not fit.
  let e = env(ctx)
  var kept = false
  if e != nil and not e.runtime.isNil:
    let memoryKey = toNimString(ctx, key)
    if memoryKey.len > 0:
      let valueStr = toNimString(ctx, valueJson)
      let runtime = e.runtime
      let previous = runtime.memory.getOrDefault(memoryKey, "")
      if valueStr.len == 0 or valueStr == "null":
        if runtime.memory.hasKey(memoryKey):
          runtime.memoryBytes -= memoryKey.len + previous.len
          runtime.memory.del(memoryKey)
        kept = true
      else:
        let replaced = if runtime.memory.hasKey(memoryKey): memoryKey.len + previous.len else: 0
        let after = runtime.memoryBytes - replaced + memoryKey.len + valueStr.len
        if after > JsAppMemoryMaxBytes:
          frameos_apps.logError(e.owner, "frameos.remember(\"" & memoryKey & "\") refused: " & $after &
            " bytes would exceed this node's " & $JsAppMemoryMaxBytes & " byte limit")
        else:
          runtime.memory[memoryKey] = valueStr
          runtime.memoryBytes = after
          kept = true
  nimBoolToJS(ctx, kept)

proc jsRecall(ctx: ptr JSContext, key: JSValue): JSValue {.nimcall.} =
  ## The JSON text `jsRemember` kept under the key, "" when there is none.
  let e = env(ctx)
  if e == nil or e.runtime.isNil:
    return nimStringToJS(ctx, "")
  nimStringToJS(ctx, e.runtime.memory.getOrDefault(toNimString(ctx, key), ""))

when defined(testing):
  type JsHttpRequestHook* = proc(url, httpMethod, body: string,
    headers: seq[SimpleHttpHeader]): tuple[code: int, body: string]
  var jsHttpRequestHook*: JsHttpRequestHook = nil
    ## Test seam for `frameos.httpRequest`, `frameos.fetchJson` and
    ## `frameos.fetchText`: when set, every request a JS app makes through
    ## them is answered here instead of on the network, so an app whose API
    ## host is fixed (OpenAI, Unsplash, Commons, …) runs against canned
    ## replies. Images have their own seam (app_images.contextDownloadHook).
    ## Compiled out of real builds.

proc jsFetchText(ctx: ptr JSContext, url: JSValue): JSValue {.nimcall.} =
  let e = env(ctx)
  let urlStr = toNimString(ctx, url)
  if urlStr.len == 0:
    return nimStringToJS(ctx, "")

  try:
    when defined(testing):
      if jsHttpRequestHook != nil:
        let (code, body) = jsHttpRequestHook(urlStr, "GET", "", @[])
        if code >= 400:
          failIo("HTTP " & $code)
        return nimStringToJS(ctx, body)
    return nimStringToJS(ctx, boundedGetContent(urlStr, maxBytes = jsFetchMaxBytes(e)))
  except CatchableError:
    if e != nil:
      logFailed(e.owner, "JS app fetchText", redact = true)
    return nimStringToJS(ctx, "")

proc jsFetchJson(ctx: ptr JSContext, url: JSValue): JSValue {.nimcall.} =
  ## `frameos.fetchJson`: the answer parsed straight from the bytes that came
  ## (http_client.boundedGetWhole says what the text's three copies cost).
  ## `null` for an empty answer and for a request that failed, which is
  ## logged, as `fetchText` answers ""; text that is not JSON throws, as
  ## JSON.parse did.
  let e = env(ctx)
  let urlStr = toNimString(ctx, url)
  var parsed = jsNull(ctx)
  if urlStr.len == 0:
    return parsed
  proc parse(text: cstring, len: int) =
    if len > 0:
      when defined(memProbe): memProbe("      fetchJson body=" & $len & "B BEFORE parse")
      parsed = JS_ParseJSON(ctx, text, len.csize_t, "<fetchJson>")
      when defined(memProbe): memProbe("      fetchJson AFTER parse")
  try:
    when defined(testing):
      if jsHttpRequestHook != nil:
        let (code, body) = jsHttpRequestHook(urlStr, "GET", "", @[])
        if code >= 400:
          failIo("HTTP " & $code)
        parse(body.cstring, body.len)
        return parsed
    boundedGetWhole(urlStr, parse, maxBytes = jsFetchMaxBytes(e))
  except CatchableError:
    if e != nil:
      logFailed(e.owner, "JS app fetchJson", redact = true)
  parsed

proc storeTransientImageJson(runtime: JsAppRuntime, image: Image): JsonNode
proc storeKeptImageJson(runtime: JsAppRuntime, owner: AppRoot, image: Image): JsonNode
proc jsxScale(runtime: JsAppRuntime, owner: AppRoot): float

const JsHttpMaxTimeoutMs = 600_000

proc resolveAssetPath(e: JsAppEvalEnv, relPath: string, write = false, storage = ""): string
proc assetWriteTarget(e: JsAppEvalEnv, opName: string, pathStr: string, bytes: int): string
proc jsAssetReadMaxBytes(e: JsAppEvalEnv): int

when defined(testing):
  var jsHttpHookHeaders*: string
    ## The response headers the hook's answers carry, as the ESP32 glue and
    ## the wasm library hand them over: "Name: value\n" lines.

const
  JsHttpFindDefaultLength = 512
  JsHttpFindMaxLength = 16_384
  JsHttpFindDefaultLimit = 1000
  JsHttpFindMaxLimit = 10_000
  JsHttpFindErrorBodyBytes = 1024

proc utf8Boundary(s: string, index: int): int =
  ## `index` moved back to the start of the UTF-8 sequence it falls in, so a
  ## slice ending there never splits a character.
  result = min(index, s.len)
  while result > 0 and result < s.len and (s[result].uint8 and 0xC0) == 0x80:
    dec result

proc utf8Whole*(s: string, cutStart: bool): string =
  ## A slice of text without the halves of characters at its ends: a
  ## `readAsset(..., {text: true})` slice read at an offset may start inside
  ## one (cutStart), and any slice may end inside another.
  var first = 0
  if cutStart:
    while first < s.len and first < 3 and (s[first].uint8 and 0xC0) == 0x80:
      inc first
  var last = s.len
  # The lead byte of the last character, and whether its sequence fits.
  var i = s.len - 1
  while i > first and s.len - i < 4 and (s[i].uint8 and 0xC0) == 0x80:
    dec i
  if i >= first and s.len > first:
    let lead = s[i].uint8
    let need = if lead >= 0xF0: 4 elif lead >= 0xE0: 3 elif lead >= 0xC0: 2 else: 1
    if s.len - i < need:
      last = i
  if first == 0 and last == s.len: s else: s[first ..< last]

proc findSnippets*(body, needle: string, length, limit: int): JsonNode =
  ## The text at each occurrence of `needle` (needle included), `length`
  ## bytes at most, for `httpRequest`'s `find`. Lets a JS app scrape a page
  ## bigger than its heap: a Google Photos share page is 1.2 MB, which as a
  ## JS string (and the JSON it rides in) is over an ESP32 runtime's 4 MB,
  ## while the photo links in it are a few KB.
  result = newJArray()
  if needle.len == 0:
    return
  var i = body.find(needle)
  while i >= 0 and result.len < limit:
    result.add(%*body[i ..< utf8Boundary(body, i + max(length, needle.len))])
    i = body.find(needle, i + needle.len)

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}
proc jsText(ctx: ptr JSContext, op: JSValue, value: JSValue): JSValue {.nimcall.} =
  ## The prelude's btoa (0), atob (1), TextEncoder.encode (2) and
  ## TextDecoder.decode (3). A JS string reaches Nim as UTF-8, so a binary
  ## string's chars 0x80-0xFF are two bytes each, both ways. A ValueError is
  ## the TypeError the call throws.
  var kind: int32
  discard JS_ToInt32(ctx, addr kind, op)
  if kind == 3:
    # QuickJS decodes UTF-8, an invalid sequence as U+FFFD; a BOM is dropped.
    var (data, len) = jsBytes(ctx, value)
    if len >= 3 and data[0] == 0xEF and data[1] == 0xBB and data[2] == 0xBF:
      data = cast[ptr UncheckedArray[uint8]](addr data[3])
      len -= 3
    return JS_NewStringLen(ctx, if len > 0: cast[cstring](data) else: "", len.csize_t)
  var s = toNimStringLen(ctx, value)
  var bytes = newStringOfCap(s.len)
  var i = 0
  case kind
  of 0:
    while i < s.len:
      let c = s[i].uint8
      if c < 0x80:
        bytes.add s[i]
      elif (c == 0xC2 or c == 0xC3) and i + 1 < s.len:
        inc i
        bytes.add char(((c and 0x1F) shl 6) or (s[i].uint8 and 0x3F))
      else:
        failValue("btoa: a char above 255")
      inc i
    return nimStringToJS(ctx, encode(bytes))
  of 1:
    # The web's forgiving base64: ASCII whitespace dropped, the padding
    # optional, anything else outside the alphabet refused.
    var pad = 0
    var bad = false
    for ch in s:
      case ch
      of 'A'..'Z', 'a'..'z', '0'..'9', '+', '/':
        bad = bad or pad > 0
        bytes.add ch
      of '=': inc pad
      of '\t', '\n', '\f', '\r', ' ': discard
      else: bad = true
    if bad or pad > 2 or bytes.len mod 4 == 1 or (pad > 0 and (bytes.len + pad) mod 4 != 0):
      failValue("atob: not base64")
    s.setLen(0)
    for ch in decode(bytes):
      if ch.uint8 < 0x80:
        s.add ch
      else:
        s.add char(0xC0 or (ch.uint8 shr 6))
        s.add char(0x80 or (ch.uint8 and 0x3F))
    return nimStringToJS(ctx, s)
  else:
    # A lone surrogate comes out of QuickJS as its own 3 bytes (ED A0-BF ..);
    # the web encodes it as U+FFFD.
    while i + 2 < s.len:
      if s[i] == '\xED' and s[i + 1].uint8 >= 0xA0:
        s[i] = '\xEF'
        s[i + 1] = '\xBF'
        s[i + 2] = '\xBD'
      inc i
    return JS_NewArrayBufferCopy(ctx, s.cstring, s.len.csize_t)
{.pop.}

proc answerToJS(ctx: ptr JSContext, head: string, body: var string, hasBody: bool): JSValue =
  ## An HTTP answer for the prelude: `head`, its JSON without the body, as an
  ## object, and the body set on it as a JS string made from the bytes, which
  ## go once it is made. Escaped into the JSON text and parsed back out, a
  ## body was four copies at once, the two in JS two bytes a character once
  ## one is past Latin-1: 3.5 MB for a 512 KB piece of GitHub's front page,
  ## more than a reTerminal Sticky had (2026-11-24). A body with no room is
  ## the answer's error (status 0), never an exception that leaves its
  ## promise waiting.
  result = JS_ParseJSON(ctx, head.cstring, head.len.csize_t, "<answer>")
  if not hasBody or JS_IsException(result) != 0:
    return
  let text = nimStringToJS(ctx, body)
  body = ""
  if JS_IsException(text) != 0:
    JS_FreeValue(ctx, JS_GetException(ctx))
    discard JS_SetPropertyStr(ctx, result, "status", nimIntToJS(ctx, 0))
    discard JS_SetPropertyStr(ctx, result, "error", nimStringToJS(ctx, describeJsError("out of memory")))
  else:
    discard JS_SetPropertyStr(ctx, result, "body", text)

proc requestHeaders(options: JsonNode): seq[SimpleHttpHeader] {.noinline.} =
  ## The `headers` of an app's request options, each value as text: one
  ## reader for every call that takes them (the request, a picture, a stream,
  ## the async fetch of js_async.nim).
  let given = options{"headers"}
  if not given.isNil and given.kind == JObject:
    for name, value in given.pairs:
      result.add((name, value.getStr($value)))

proc jsHttpRequest(ctx: ptr JSContext, url: JSValue, optionsJson: JSValue): JSValue {.nimcall.} =
  ## Bounded HTTP request with method/headers/body. Options JSON:
  ## {method, headers: {name: value}, body, bodyBase64, base64 (return body
  ## base64-encoded, required for binary responses), timeoutMs, find,
  ## findLength, findLimit}.
  ## Returns an object (answerToJS): {status, headers, body | bodyBase64} or
  ## {status: 0, error}; headers as "name: value" lines, which the prelude
  ## turns into an object (__frameosAnswer). With
  ## `find` the body stays native: the response carries `found` (the text
  ## at each occurrence, findLimit of them, findLength bytes each) and, for a
  ## non-2xx status, the first KB of the body so the error stays readable.
  let e = env(ctx)
  var response = objectOf({"status": 0})
  var resBody = ""
  var hasBody = false

  let urlStr = toNimString(ctx, url)
  var options = optionsArg(ctx, optionsJson)

  try:
    var body = options.strAt("body")
    if options.strAt("bodyBase64").len > 0:
      body = decode(options["bodyBase64"].getStr())
    let bodyAsset = options{"bodyAsset"}
    if not bodyAsset.isNil and bodyAsset.kind == JObject:
      # An asset's bytes, base64, where the marker is: a picture uploaded
      # without ever being a JS string.
      let marker = bodyAsset.strAt("marker")
      let at = if marker.len > 0: body.find(marker) else: -1
      let full = if e != nil: resolveAssetPath(e, bodyAsset.strAt("path")) else: ""
      if at < 0 or full.len == 0 or not fileExists(full) or getFileSize(full) > jsAssetReadMaxBytes(e):
        failValue("bodyAsset: no such asset, or no marker in the body")
      body.delete(at ..< at + marker.len)
      body.insert(encode(readFile(full)), at)
    let headers = requestHeaders(options)
    # The scene's own ceiling for this request, then the run's wall-clock
    # deadline (run_budget.nim): a 600 s tarpit used to hold the render
    # thread until the systemd watchdog fired.
    let timeoutMs = capToRenderDeadline(clamp(options.intAt("timeoutMs", DefaultFetchTimeoutMs), 1000, JsHttpMaxTimeoutMs))
    let maxSeconds = capToRenderDeadline(int(max(DefaultFetchMaxSeconds, timeoutMs.float / 1000.0 + 30.0) * 1000)).float / 1000.0
    let httpMethod = options.strAt("method", "GET").toUpperAscii()
    var code = 0
    var answered = false
    var resHeaders = ""
    when defined(testing):
      if jsHttpRequestHook != nil:
        (code, resBody) = jsHttpRequestHook(urlStr, httpMethod, body, headers)
        resHeaders = jsHttpHookHeaders
        answered = true
    if not answered:
      var res = boundedRequestWithHeaders(
        urlStr,
        httpMethod = httpMethod,
        body = body,
        headers = headers,
        timeoutMs = timeoutMs,
        maxBytes = jsFetchMaxBytes(e),
        maxSeconds = maxSeconds,
        wantHeaders = true
      )
      code = res.code
      resBody = move(res.body)
      when defined(frameosEmbedded) or defined(frameosWasm):
        resHeaders = res.headers
      else:
        if not res.headers.isNil:
          for name, value in res.headers.pairs:
            resHeaders.add(name & ": " & value & "\n")
    response.put("status", code)
    response.put("headers", resHeaders)
    let saveField = options{"saveBase64Field"}
    if code >= 200 and code < 300 and not saveField.isNil and saveField.kind == JObject and e != nil:
      # The base64 text of one JSON string field, decoded into an asset, and
      # that field left empty in the body the app gets.
      let span = jsonStringFieldSpan(resBody, saveField.strAt("field"))
      let path = saveField.strAt("path")
      let full = if span.start >= 0: assetWriteTarget(e, "httpRequest", path, (span.stop - span.start) * 3 div 4) else: ""
      let written = if full.len > 0: writeBase64Span(resBody, span.start, span.stop, full) else: -1
      if written > 0:
        resBody.delete(span.start ..< span.stop)
        response.put("saved", objectOf({"path": path, "bytes": written}))
      else:
        response.put("saveError", if span.start < 0: "no such field in the reply" else: "could not write the asset")
    let find = options.strAt("find")
    if find.len > 0:
      let length = clamp(options.intAt("findLength", JsHttpFindDefaultLength), 1, JsHttpFindMaxLength)
      let limit = clamp(options.intAt("findLimit", JsHttpFindDefaultLimit), 1, JsHttpFindMaxLimit)
      response.put("found", findSnippets(resBody, find, length, limit))
      if code < 200 or code >= 300:
        response.put("body", resBody[0 ..< utf8Boundary(resBody, JsHttpFindErrorBodyBytes)])
    elif options.flagAt("base64"):
      response.put("bodyBase64", encode(resBody))
    else:
      hasBody = true
  except CatchableError as err:
    # The request's URL is the scene's and may carry a key or a share token;
    # the client's own errors name its origin only (utils/redacted_url.nim),
    # and anything else that quotes one is cut down here, before the text
    # reaches the log or an app that draws it.
    let message = redactedUrlsIn(err.msg)
    response.put("error", message)
    hasBody = false
    if e != nil:
      frameos_apps.logError(e.owner, "JS app httpRequest failed: " & message)
  answerToJS(ctx, $response, resBody, hasBody)

const DecoderFits = ["cover", "contain", "stretch"]
  ## The placements a decode can honour while it streams into a target. The
  ## scene offers its app the consumer's target under EVERY placement
  ## (`NaturalFit`: a generator's output is target-sized whatever the
  ## placement says), and that promise does not hold for a photo.

const OwnFits = ["cover", "contain", "stretch", "center"]
  ## What an app may place a picture it does not keep by (`fit`). Center is
  ## no decoder's fit for a download: decoded at the target's bounds and
  ## drawn into it, as an image node centers one.

proc sanitizedAssetExtension(extension: string): string =
  ## `saveAsset` appends the extension verbatim to a path under the assets
  ## folder, and here it comes from scene JS. Accept only a short alphanumeric
  ## suffix: no separators, no dots.
  var ext = extension.strip().toLowerAscii()
  if ext.startsWith("."):
    ext = ext[1..^1]
  if ext.len == 0 or ext.len > 5 or not ext.allCharsInSet({'a'..'z', '0'..'9'}):
    return ".jpg"
  "." & ext

proc fetchImageColorProfile(node: JsonNode): Option[AssetColorProfile] =
  ## `fetchImage`'s `colors` option: a sidecar's inner `colors` object (what
  ## the Photos share routes send) or a whole sidecar. Never raises: anything
  ## that does not parse is no profile, like a broken sidecar.
  try:
    if node.isNil or node.kind != JObject:
      return none(AssetColorProfile)
    let inner = node{"colors"}
    if not inner.isNil and inner.kind == JObject:
      return parseAssetColorProfile(node)
    some(parseAssetColorAdjustments(node))
  except CatchableError:
    none(AssetColorProfile)

proc keptDecodeSize*(wantWidth, wantHeight, sourceWidth, sourceHeight: int,
    fit: ScaledDecodeFit): tuple[width, height: int] =
  ## The shape an app asked for at the source's own resolution, when that is
  ## less than the size asked: a kept picture's first step down when there
  ## is no room for the size asked (keptPictureTarget). It loses nothing of
  ## the photo, only the enlargement, which the draw then does on every
  ## render instead (a gallery's 1024x653 photo in a reTerminal E1003's
  ## 1848x1179 window: 334 KB instead of 1.09 MB). An unknown source size
  ## (0) keeps the request.
  result = (wantWidth, wantHeight)
  if sourceWidth <= 0 or sourceHeight <= 0 or wantWidth <= 0 or wantHeight <= 0:
    return
  case fit
  of fitCover, fitContain:
    # The source's scale into the box: the larger of the two axis ratios for
    # cover, the smaller for contain; past 1 it is an enlargement.
    let widthBinds = (wantWidth.int64 * sourceHeight.int64 >=
      wantHeight.int64 * sourceWidth.int64) == (fit == fitCover)
    if widthBinds:
      if wantWidth > sourceWidth:
        result = (sourceWidth,
          max(1, (wantHeight.int64 * sourceWidth.int64 div wantWidth.int64).int))
    elif wantHeight > sourceHeight:
      result = (max(1, (wantWidth.int64 * sourceHeight.int64 div wantHeight.int64).int),
        sourceHeight)
  of fitStretch:
    result = (min(wantWidth, sourceWidth), min(wantHeight, sourceHeight))
  else:
    discard # center and the anchored fits place the source 1:1

proc keptPictureBytes(like: Image, width, height: int): int =
  let pixels = width.int64 * height.int64
  int(
    if like.isNil: pixels * 4
    else:
      case like.format
      of pfRgbx: pixels * 4
      of pfRgb565: pixels * 2
      of pfGray8: pixels
      of pfGray4: ((width.int64 + 1) div 2) * height.int64)

proc keptSpareBytes(width, height: int): int =
  ## Render headroom a picture kept for a graph node's cache leaves beside it
  ## on a device (`spare`), for the next decode and the rest: 1 MiB for a
  ## picture of over 1 MiB in full color, as the cache of a graph asked
  ## (affordsKeeping), half of it for a smaller one.
  if width * height * 4 > 1024 * 1024: 1024 * 1024 else: 512 * 1024

const KeptDecodeBytes* = 128 * 1024
  ## Headroom a kept picture leaves for the decode that fills it, which plans
  ## with what is left once the target is made, or half of it (utils/memory
  ## refreshDecodeBudget): a 1920x1080 JPEG decoded to a thumbnail takes 47 KB.
  ## A target that took the last of the room had its own decode refused, and
  ## the picture never showed.

proc keptPictureTarget(runtime: JsAppRuntime, owner: AppRoot, like: Image,
    width, height: int, atSource: tuple[width, height: int], spare = false): Image =
  ## A kept picture's image, in the canvas's format, when there is room for
  ## it beside the render's reserve (utils/memory): at the size asked, which
  ## the draw copies (scaling it on every render took the E1003 40 s); short
  ## of room the app's older kept pictures go first (a ref to one then draws
  ## nothing, and an app fetches it again), then the photo's own resolution
  ## (`atSource`) is tried when that is more than half the size asked; nil
  ## when nothing fits, and the app is told. Not smaller: blown up more than
  ## twice it is soft, and pixie's general draw (a turned picture; an `<img>`
  ## goes through drawResampled, which copies nothing) doubles it first in a
  ## full-colour copy of its own (a 511x326 photo in the E1003's window asked
  ## for 2.67 MB). The allocation itself must not fail: on an
  ## ESP32 a failed one aborts the render and leaks what it held, and two in
  ## a row restart the firmware (Gallery on a reTerminal E1003, two kept
  ## 1.09 MB photos and a third on its way, 2026-11-10). The room is
  ## decodeHeadroomBytes, the render's reserve left out in the preview too:
  ## kept pictures filled its simulated board to the last byte, and the next
  ## 112 the scene asked for ended it (Bluesky, scrolled, 2026-12-22).
  ## `spare`: only into
  ## memory to spare, with no older one let go for it: a scene of nodes keeps
  ## a picture a node, and each dropping the last kept none (four photos on a
  ## reTerminal E1004).
  var sizes = @[(width, height)]
  if atSource.width * atSource.height < width * height and
      atSource.width * 2 > width and atSource.height * 2 > height:
    sizes.add atSource
  var dropped = 0
  for step, (w, h) in sizes:
    while true:
      let
        bytes = keptPictureBytes(like, w, h)
        contiguous = availableRenderBytes()
      # 0: unknown, as on a host without the numbers. On an ESP32-class
      # runtime it is nothing left under the reserve, and an allocation there
      # is an out-of-memory abort (decodeIntoTargetWithDegrade, 2026-11-16).
      if (contiguous <= 0 and not runsAsEmbedded()) or
          (bytes <= contiguous and
            bytes + (if spare: keptSpareBytes(w, h) else: KeptDecodeBytes) <= decodeHeadroomBytes()):
        if dropped > 0 or step > 0:
          frameos_apps.log(owner, objectOf({"event": "js:keptImages", "dropped": dropped,
            "reason": "no room", "width": w, "height": h, "askedWidth": width,
            "askedHeight": height}))
        result = if like.isNil: newImage(w, h) else: newImageLike(like, w, h)
        if not like.isNil:
          result.ditherStores = like.ditherStores # as a decode into the canvas
        return
      if spare or runtime.keptImageIds.len == 0:
        break
      runtime.images.del(runtime.keptImageIds[0])
      runtime.keptImageIds.delete(0)
      inc dropped
  # (A node's cache asks at every render, and draws the photo either way.)
  if not spare:
    frameos_apps.log(owner, objectOf({"event": "js:keptImages", "refused": "no room",
      "width": width, "height": height, "dropped": dropped,
      "contiguousBytes": availableRenderBytes(), "headroomBytes": decodeHeadroomBytes()}))
  nil

proc keptTargetFor*(runtime: JsAppRuntime, owner: AppRoot, like: Image,
    width, height: int, fit: ScaledDecodeFit, spare = false): DecodeTargetProc =
  ## What a kept picture of `width` x `height` decodes into, once the start
  ## of the download says the photo's own size (utils/image.nim
  ## downloadImageWithDataSizedBy): keptPictureTarget at the size asked, or
  ## at the photo's own resolution when there is no room for that.
  result = proc(sourceWidth, sourceHeight: int): Image =
    runtime.keptPictureTarget(owner, like, width, height,
      keptDecodeSize(width, height, sourceWidth, sourceHeight, fit), spare)

proc fetchImageJson(e: JsAppEvalEnv, urlStr: string, options: JsonNode, forceKeep = false): JsonNode

proc jsFetchImage(ctx: ptr JSContext, url: JSValue, optionsJson: JSValue): JSValue {.nimcall.} =
  ## Downloads and decodes an image natively, so the bytes never enter the JS
  ## heap: a JS app gets back an image reference it returns as its output,
  ## never the pixels. Options JSON: {headers: {name: value},
  ## saveAsset: {name, extension, mode: "auto" | "always"}, exif: bool,
  ## colors}. Returns JSON {image: imageRef | null, width, height, savedAs?,
  ## exif?, exifSummary?} or {image: null, error}. A `data:` URL decodes the
  ## same way, which is how an app shows an image an API returned as base64.
  ##
  ## This is the producer's half of the `intoTarget` handshake for a JS app
  ## (docs/value-pipeline.md). The scene offers a JS node the consumer's
  ## target with a natural fit — every placement, since a natural-size
  ## producer draws 1:1 — but a decode fits, so the target is claimed only
  ## under a fit a decoder honours (cover/contain/stretch). Under any other
  ## placement the download decodes bounded by the target's size and the
  ## offer stays unclaimed for the interpreter to discard; the consumer then
  ## places the natural-size result itself. On the ESP32 the claimed path is
  ## the socket-streaming decode straight into the canvas, the same one the
  ## built-in Nim photo apps use; hosts decode at native resolution and let
  ## the consumer scale.
  ##
  ## `saveAsset` keeps the downloaded bytes as a frame asset the way the Nim
  ## photo apps do (`saved/<app>/<name>.<md5><ext>`; "auto" honours the
  ## frame's own save-assets setting). `exif` reads the EXIF block of those
  ## bytes (exiftool where the host has it, then the built-in parser). The
  ## bytes exist only on hosts: the embedded streaming path keeps no copy, and
  ## reports no `savedAs` and no `exif`.
  ##
  ## `colors` is the image's own color profile (docs/asset-color-profiles.md),
  ## applied the way `loadAssetImage` applies a sidecar: palette override,
  ## adjustments, the graded mark. `null` says the image has none, so an
  ## earlier photo's palette override is cleared; without the key nothing
  ## about colors changes. With adjustments, `contain` does not claim the
  ## target: they must not touch the canvas around the photo.
  ##
  ## `keep: true` makes a picture the app holds: the ref stays valid for
  ## later renders (a JSX gallery's photo, drawn again after a tap without a
  ## download) until `frameos.releaseImage(ref)` or the interpreter goes,
  ## MaxKeptImages at most. A kept picture is the app's own image, never the
  ## consumer's target: `width` / `height` (and `fit`, cover or contain) say
  ## the size to decode it at, in the canvas's pixel format, so an ESP32
  ## holds a 480x480 photo in 450 KB of RGB565. Short of memory the app's
  ## older kept pictures go, then the picture is decoded smaller (first at
  ## the photo's own resolution, if that is less), and with no room at all
  ## the call answers an error (keptPictureTarget). Without them it decodes
  ## at its own size.
  let e = env(ctx)
  if e == nil:
    return nimStringToJS(ctx, """{"image":null,"error":"no app context"}""")
  jsonToJS(ctx, fetchImageJson(e, toNimString(ctx, url), optionsArg(ctx, optionsJson)))

# How a picture is drawn into its target by the app's own `fit`: as the image
# node places one. Blended where a host scales smoothly: a contained picture's
# edge shares a pixel with what is beside it, and overwritten that pixel was
# the picture's share of itself and nothing of the background (a dark line
# along a comic on a white page), as a picture's clear parts were holes in the
# canvas. An ESP32 places a picture by whole pixels, and overwrites.
const PlacedBlend = when defined(frameosEmbedded): OverwriteBlend else: NormalBlend

type PictureBox = array[4, float32]
  ## A picture's `box` option: x, y, width, height in the app's pixels; no
  ## width, no box.

proc boxOf(options: JsonNode): PictureBox {.noinline.} =
  let box = options{"box"}
  if not box.isNil and box.kind == JArray and box.len == 4:
    for i in 0 .. 3:
      result[i] = box[i].getFloat().float32

when defined(frameosEmbedded):
  template unofferedCanvas(e: JsAppEvalEnv): Image = Image(nil)
else:
  proc unofferedCanvas(e: JsAppEvalEnv): Image =
    ## What an app's picture is placed in when the scene offered no canvas
    ## (it is off, or the edge cannot fuse): on a host a picture of the size
    ## the app's is drawn at, clear, which the consumer draws over the
    ## canvas. The materialized floor of docs/value-pipeline.md (principles 3
    ## and 4): the app's placement stands either way. A device has no room
    ## for a second picture of its panel's size, and there the offer is all
    ## there is: nil, and no code for it in the image.
    if not e.context.isNil and e.context.event == "render":
      result = newImage(e.owner.contextImageWidth(e.context), e.owner.contextImageHeight(e.context))

proc drawingFailed(e: JsAppEvalEnv, call: string) {.noinline.} =
  ## What a drawing call of `frameos` could not do, in the log: one proc for
  ## them all (each site was the same two concatenations and a call).
  logFailed(e.owner, "frameos.", call)

proc roomSize(e: JsAppEvalEnv, width, height: float32): tuple[w, h: int] {.noinline.} =
  ## A size an app asked for, in the panel's pixels; what it left out is the
  ## canvas of this render's (the frame's where there is none).
  result.w = if width >= 1: width.int else: e.owner.contextImageWidth(e.context)
  result.h = if height >= 1: height.int else: e.owner.contextImageHeight(e.context)

proc appCanvas(e: JsAppEvalEnv): Image {.noinline.} =
  ## The canvas of this render, taken for the app to put pictures in (which
  ## paints the background it is owed) and kept for the next one that asks
  ## this render; nil where there is none (an event, init(); on a device, a
  ## render that offers none).
  let context = e.context
  if context.isNil:
    return nil
  result = e.runtime.boxCanvas
  if result.isNil:
    result =
      if e.owner.offeredDecodeTargetSize(context).width == 0: e.unofferedCanvas()
      else: e.owner.takeDecodeTarget(context).image
    e.runtime.boxCanvas = result

proc viewAt(canvas: Image, box: openArray[float32], scale: float): tuple[image: Image, x, y: int] {.noinline.} =
  ## The rectangle `box` (x, y, width, height) of a picture, given `scale`
  ## times smaller than its pixels: in its pixels, and inside it (a view of
  ## nothing is none).
  let
    x = clamp(int(box[0] * scale + 0.5), 0, canvas.width - 1)
    y = clamp(int(box[1] * scale + 0.5), 0, canvas.height - 1)
    w = clamp(int(box[2] * scale + 0.5), 1, canvas.width - x)
    h = clamp(int(box[3] * scale + 0.5), 1, canvas.height - y)
  (canvas.view(x, y, w, h), x, y)

proc boxView(e: JsAppEvalEnv, canvas: Image, box: PictureBox): Image {.noinline.} =
  ## The rectangle `box` of the canvas, given in the app's pixels: in the
  ## panel's.
  viewAt(canvas, box, e.runtime.jsxScale(e.owner)).image

type DrawnRect = tuple[x, y, width, height: int]

proc fitPlaced(e: JsAppEvalEnv, placed: Image, drawn: DrawnRect = (0, 0, 0, 0), source: Image = nil) =
  ## A picture is in `placed`, a rectangle of the canvas an app paints itself
  ## (`frameos.canvas()`, ExecutionContext.fitByApp): the frame's automatic
  ## fit into the panel's range, on that rectangle and now, as the image node
  ## of a graph fitted what it drew. What the app draws beside it or over it
  ## (text, a fill) is left as drawn. `drawn`: where in `placed` a picture
  ## decoded apart was put (drawnImageRect: under contain, center, a host's
  ## every photo), which is the rectangle the image node fitted; without
  ## one, all of `placed` (a decode straight into it covers it).
  if not e.context.isNil and e.context.fitByApp and not placed.isNil and not isImageGraded(placed):
    if drawn.width > 0: applyAutoFitToDrawn(placed, drawn.x, drawn.y, drawn.width, drawn.height, source)
    else: applyAutoFitToDrawn(placed, 0, 0, placed.width, placed.height, source)

proc fitInOffer(e: JsAppEvalEnv, placed: Image, drawn: DrawnRect) {.noinline.} =
  ## A picture decoded apart was put in the canvas the consumer offered,
  ## under a fit of the app's own (center, contain, a host's every photo):
  ## fitted now, on the rectangle it landed on, as the image node of a graph
  ## fitted what it placed. The consumer, handed its own canvas back, then
  ## leaves it as it is (ExecutionContext.fitByApp): fitting the whole of it
  ## took the ground around a centered photo into the photo's histogram and
  ## changed the ground.
  if not e.context.isNil and drawn.width > 0:
    applyAutoFitToDrawn(placed, drawn.x, drawn.y, drawn.width, drawn.height)
    e.context.fitByApp = true

proc offerBox(e: JsAppEvalEnv, box: PictureBox, into = 0): Image {.noinline.} =
  ## `box` on a picture with a `fit` (docs/jsx-ui.md "A picture in a box"):
  ## the rectangle of the canvas it is placed in. The canvas is taken here,
  ## which paints the background it is owed, and a view of it is offered in
  ## its stead: what follows decodes into that as it would into the canvas,
  ## on an ESP32 with no second picture. The canvas, which is what the app
  ## gets back as its picture; nil with no box or no canvas offered, where
  ## the picture is fitted as without one.
  ## `into`: a picture of the app's own (frameos.picture) in the canvas's
  ## stead, all of it or its `box`: the photo is decoded into that under the
  ## fit, and what the fit leaves of it stays as it was (clear, in a clear
  ## picture). The room-sized picture a graph's cache held of a contained
  ## photo, which its image node then drew with a plain draw. The canvas's
  ## own offer is taken first, as a box of it takes it, so it is there for
  ## what the app draws next. That picture; nil when it is none of the app's.
  let context = e.context
  if context.isNil:
    return nil
  if into != 0:
    if into notin e.runtime.transientImageIds and into notin e.runtime.keptImageIds:
      return nil
    result = e.runtime.images.getOrDefault(into, nil)
    if result.isNil:
      return nil
    discard e.appCanvas()
    context.decodeTargetImage =
      if box[2] > 0 and box[3] > 0: viewAt(result, box, e.runtime.jsxScale(e.owner)).image
      else: result
    context.decodeTargetNodeId = e.owner.nodeId
    return
  if box[2] <= 0 or box[3] <= 0:
    return nil
  result = e.appCanvas()
  if result.isNil:
    return nil
  context.decodeTargetImage = e.boxView(result, box)
  context.decodeTargetNodeId = e.owner.nodeId

when defined(testing):
  var fetchRedirectHook*: proc(url: string): string
    ## Where a fetch was redirected to, "" for nowhere: what only the
    ## device's client says.

proc fetchImageJson(e: JsAppEvalEnv, urlStr: string, options: JsonNode, forceKeep = false): JsonNode =
  ## fetchImage's work (jsFetchImage above), also for an `<img src>` fetched
  ## in the render (js_async.nim urlImage): `keep` as the
  ## option (`forceKeep`). The answer as JSON.
  var response = objectOf({"image": newJNull()})
  # The canvas, when the picture goes in a box of it (`offerBox`).
  var boxed: Image
  # `redirect` (a graph's, core.js `bring`): the answer says where the
  # address led, as `url`, when it was redirected.
  when defined(frameosEmbedded): streamedFrom = ""
  when defined(testing):
    if fetchRedirectHook != nil and options.hasKey("redirect"):
      let url = fetchRedirectHook(urlStr)
      if url.len > 0: response.put("url", url)
  try:
    let headers = requestHeaders(options)

    let owner = e.owner
    let context = e.context
    let maxBytes = frameos_apps.maxImageResponseBytes(owner)
    let keep = forceKeep or options.flagAt("keep")
    let spare = options.flagAt("spare")
    # `into`: a picture of the app's own to decode into (offerBox).
    var into = if keep: 0 else: intoId(options)
    if not keep and options.strAt("fit") in OwnFits:
      boxed = e.offerBox(boxOf(options), into)
      if boxed.isNil and into != 0:
        # No picture of the app's own: as without `into`.
        into = 0
        boxed = e.offerBox(boxOf(options))
    else:
      into = 0
    let (offeredWidth, offeredHeight) = owner.offeredDecodeTargetSize(context)
    # `fit` of a picture that is not kept: the app places it in what it is
    # drawn on (the target offered) itself, in the consumer's stead. A scene
    # that is one app has no image node to say cover or contain.
    let ownFit = options.strAt("fit")
    let fitted = not keep and offeredWidth > 0 and ownFit in OwnFits
    if fitted: context.decodeTargetScalingMode = ownFit
    # The canvas offered, which the download takes whether it decodes into
    # it or not.
    let offeredCanvas = if fitted: context.decodeTargetImage else: nil
    let offeredFit = if context.isNil: "" else: context.decodeTargetScalingMode
    let colorsGiven = options.hasKey("colors")
    let colorProfile =
      if colorsGiven: fetchImageColorProfile(options["colors"])
      else: none(AssetColorProfile)
    let adjustColors = colorProfile.isSome and colorProfile.get().hasAdjustments()
    if colorsGiven:
      # The panel dither reads it after the render: sticky until the next
      # image or scene, as in data/localImage.
      if colorProfile.isSome and colorProfile.get().hasPaletteOverride():
        setRenderPaletteOverride(colorProfile.get().palette)
      else:
        clearRenderPaletteOverride()
    var downloaded: tuple[image: Image, data: string]
    var drawn: DrawnRect # where a picture decoded apart was put in its box
    let
      keepWidth = options.intAt("width")
      keepHeight = options.intAt("height")
    # `whole` with a size: the picture in its own shape, decoded no larger
    # than still covers that size, as loadAssetImage's: what a view that
    # moves over a photo is cut from (the bounds render/zoomPan asked its
    # producer for), kept or not. It is the bounded download below.
    let whole = options.flagAt("whole") and keepWidth > 0 and keepHeight > 0
    if keep and not whole:
      if keepWidth > 0 and keepHeight > 0:
        # The canvas's format where one is about (RGB565 on an LCD), so
        # drawing the picture later is a copy; only when there is room, and
        # smaller when there is not (keptPictureTarget).
        let
          like =
            if not context.isNil and not context.decodeTargetImage.isNil: context.decodeTargetImage
            else: context.contextImage()
          fit = scaledDecodeFit(options.strAt("fit", "cover"))
        block sized:
          when defined(testing):
            # The download seam for a picture kept at a size, as below. As a
            # device it is decoded into the kept picture, and with no room
            # for one the app is told, as downloadImageWithDataSizedBy tells it.
            if contextDownloadHook != nil and not urlStr.startsWith("data:"):
              var into: Image
              if contextDownloadIntoKept:
                into = e.runtime.keptTargetFor(owner, like, keepWidth, keepHeight, fit, spare)(0, 0)
                if into.isNil:
                  failPixie(NoRoomForPicture)
              downloaded = contextDownloadHook(urlStr, maxBytes, into, fit, keepWidth, keepHeight)
              break sized
          downloaded = downloadImageWithDataSizedBy(urlStr,
            e.runtime.keptTargetFor(owner, like, keepWidth, keepHeight, fit, spare), keepWidth, keepHeight,
            maxBytes = maxBytes, headers = headers, fit = fit)
      else:
        block plain:
          when defined(testing):
            # The download seam (app_images.nim) for a kept picture too: it
            # has no target.
            if contextDownloadHook != nil and not urlStr.startsWith("data:"):
              downloaded = contextDownloadHook(urlStr, maxBytes, nil, fitCover, 0, 0)
              break plain
          downloaded = downloadImageWithData(urlStr, maxBytes = maxBytes, headers = headers)
    elif whole or (offeredWidth > 0 and offeredHeight > 0 and
        (offeredFit notin DecoderFits or (adjustColors and offeredFit == "contain"))):
      let (boundWidth, boundHeight) =
        if whole: (keepWidth, keepHeight) else: (offeredWidth, offeredHeight)
      block bounded:
        when defined(testing):
          if whole and contextDownloadHook != nil and not urlStr.startsWith("data:"):
            downloaded = contextDownloadHook(urlStr, maxBytes, nil, fitCover, boundWidth, boundHeight)
            break bounded
        downloaded = downloadImageWithDataBounded(urlStr, boundWidth, boundHeight,
          maxBytes = maxBytes, headers = headers)
    else:
      downloaded = owner.downloadImageWithDataForContext(context, urlStr,
        maxBytes = maxBytes, headers = headers)
    if downloaded.image.isNil:
      if not boxed.isNil: context.decodeTargetImage = nil
      response.put("error", "the response was not an image this frame can decode")
      return response

    # A claimed target is the canvas on the ESP32: a mark an earlier image
    # left on it must not outlive that image.
    unmarkImageGraded(downloaded.image)
    if adjustColors:
      applyAssetColors(downloaded.image, colorProfile.get())
    if fitted and (downloaded.image.width != offeredWidth or downloaded.image.height != offeredHeight or
        (not boxed.isNil and downloaded.image != offeredCanvas)):
      # Not decoded into the target (a host decodes at the picture's own
      # size; center and a profile's contain are decoded apart): placed in
      # it here, as that decode would have. The target, taken now or by the
      # download; with no canvas offered, on a host, a picture of its size
      # (a device has no room for one: there the consumer places what it
      # gets, as before).
      var placed = owner.takeDecodeTarget(context).image
      if placed.isNil: placed = offeredCanvas
      when not defined(frameosEmbedded):
        if placed.isNil: placed = newImage(offeredWidth, offeredHeight)
      if into != 0:
        # Not into a picture of the app's own: the photo is the answer as it
        # was decoded, for the app to place (assetFileImage says why).
        boxed = nil
      elif not placed.isNil:
        scaleAndDrawImage(placed, downloaded.image, ownFit, blendMode = PlacedBlend)
        drawn = drawnImageRect(placed.width, placed.height, downloaded.image.width, downloaded.image.height, ownFit)
        if boxed.isNil and not adjustColors and placed == offeredCanvas: e.fitInOffer(placed, drawn)
        downloaded.image = placed
    when not defined(frameosEmbedded):
      if not keep and offeredWidth == 0 and ownFit in OwnFits:
        # Its own fit, and no canvas was offered at all: placed in a picture
        # of the canvas's size (unofferedCanvas).
        let placed = e.unofferedCanvas()
        if not placed.isNil:
          scaleAndDrawImage(placed, downloaded.image, ownFit, blendMode = PlacedBlend)
          downloaded.image = placed
    if not boxed.isNil:
      # In its box of the canvas: the canvas is the app's picture. In a
      # picture of the app's own (`into`) nothing is fitted: that is done
      # where the picture is placed.
      if not adjustColors and into == 0: e.fitPlaced(e.boxView(boxed, boxOf(options)), drawn)
      downloaded.image = boxed
    if adjustColors:
      # Explicit sliders stand; the consumer's automatic fit skips this one.
      markImageGraded(downloaded.image)

    response.put("image",
      if keep: e.runtime.storeKeptImageJson(owner, downloaded.image)
      elif into != 0 and not boxed.isNil: options["into"] # the app's own picture, by the ref it gave
      else: e.runtime.storeTransientImageJson(downloaded.image))
    response.put("width", downloaded.image.width)
    response.put("height", downloaded.image.height)

    let save = options{"saveAsset"}
    if not save.isNil and save.kind == JObject and downloaded.data.len > 0:
      let mode = save.strAt("mode", "auto")
      if mode == "auto" or mode == "always":
        let saved = owner.saveAsset(save.strAt("name", "image"),
          sanitizedAssetExtension(save.strAt("extension")), downloaded.data, mode == "auto")
        if saved.len > 0:
          response.put("savedAs", saved)

    if options.flagAt("exif") and downloaded.data.len > 0:
      var metadata = %*{}
      let exifTool = getExifMetadataFromData(downloaded.data)
      if exifTool.isSome:
        metadata.put("exif", exifTool.get())
      mergeParsedExif(metadata, downloaded.data)
      for key in ["exif", "exifSummary"]:
        if metadata.hasKey(key):
          response.put(key, metadata[key])
  except CatchableError as err:
    # As in httpRequest: no URL past its origin in the text an app may draw.
    let message = redactedUrlsIn(err.msg)
    response.put("error", message)
    # No room for a picture to keep is no error of the fetch: the app asked
    # whether there was, is told, and goes on without (the refusal is logged
    # where it was made, js:keptImages).
    if err.msg != NoRoomForPicture:
      frameos_apps.logError(e.owner, "JS app fetchImage failed: " & message)
    if not boxed.isNil: e.context.decodeTargetImage = nil
  when defined(frameosEmbedded):
    if streamedFrom.len > 0 and options.hasKey("redirect"): response.put("url", streamedFrom)
  response

proc attrFloat(node: SvgNode, name: string): float32 =
  parseFloat(node.attr(name)).float32

proc closeLineStreams(runtime: JsAppRuntime)
include frameos/js_runtime/js_async

var
  storageInternalPath* = ""
    ## The frame's internal storage beside its assets folder, where it has one
    ## (an ESP32's state partition at /srv/internal, fos_assets_flash.c; set
    ## once at boot by the firmware, embedded_runtime's
    ## fos_nim_set_storages_impl). "" on a Pi and in the browser.
  storageCardMounted* = false
    ## Whether the assets folder is a card that mounted (an ESP32's TF slot).

proc frameStorages*(): JsonNode =
  ## `app.frame.storages`: the places a JS app's asset calls reach, each with
  ## the name to show it by, the assets folder (`storage` "assets", the
  ## default) first. The internal storage is listed only where it is not the
  ## assets folder itself: an ESP32 with no card uses it for both.
  result = newJArray()
  let internal = storageInternalPath.len > 0
  if storageCardMounted or not internal:
    result.add objectOf({"id": "assets", "name": (if storageCardMounted: "TF card" else: "Internal storage")})
  if internal:
    result.add objectOf({"id": "internal", "name": "Internal storage"})

proc assetsRoot(e: JsAppEvalEnv, storage = ""): string =
  ## The sandbox root for this app's asset calls: the frame-wide assets
  ## folder, or the scene's own subtree for an app that asks for no assets
  ## permission (agOwnFolder) and for every app on a frame whose
  ## `js.assetSandbox` is "scene". `storage` "internal" is the frame's
  ## internal storage (frameStorages), for an app with the assets permission
  ## on a frame that has one; "" where it has none.
  let frameConfig = e.owner.frameConfig
  if storage == "internal":
    if storageInternalPath.len == 0 or e.runtime.assetGrant == agOwnFolder or
        (frameConfig != nil and frameConfig.js != nil and frameConfig.js.assetSandbox == "scene"):
      return ""
    return storageInternalPath
  elif storage.len > 0 and storage != "assets":
    return ""
  result = if frameConfig == nil or frameConfig.assetsPath == "": "/srv/assets"
           else: frameConfig.assetsPath
  result.removeSuffix('/')
  if e.runtime.assetGrant == agOwnFolder or
      (frameConfig != nil and frameConfig.js != nil and frameConfig.js.assetSandbox == "scene"):
    let sceneId = if e.owner.scene == nil: "" else: e.owner.scene.id.string
    if sceneId.len > 0:
      # Scene ids come from the diagram and can carry slashes ("tests/js").
      # Flatten them so one scene cannot address another's subtree.
      var safeId = ""
      for ch in sceneId:
        safeId.add(if ch in {'a'..'z', 'A'..'Z', '0'..'9', '-', '_'}: ch else: '_')
      result = result / "scenes" / safeId

proc containsPathTraversal(relPath: string): bool =
  ## True when any path *segment* is "..". A substring test would also reject
  ## innocent names like "backup..old.json".
  for segment in relPath.split({'/', '\\'}):
    if segment == "..":
      return true
  return false

proc resolveAssetPath(e: JsAppEvalEnv, relPath: string, write = false, storage = ""): string =
  ## Absolute path inside the assets folder, or "" when the path is empty,
  ## absolute, or escapes the folder, or is a `write` from an app that asks
  ## only to read the folder (agRead). One check here rather than one per
  ## write call: every caller already handles "", and every extra exit in
  ## jsAssets repeats the cleanup of all its live strings (ESP32 flash).
  ##
  ## The containment check runs against the *real* path, not the lexical one:
  ## normalizedPath does not follow symlinks, so a link planted inside the
  ## assets folder used to be a legal way out of it.
  if relPath.len == 0 or relPath.startsWith("/") or relPath.isAbsolute() or
      containsPathTraversal(relPath) or (write and e.runtime.assetGrant == agRead):
    return ""
  let root = assetsRoot(e, storage)
  if root.len == 0:
    return ""
  let full = normalizedPath(root / relPath)
  if not (full == root or full.startsWith(root & "/")):
    return ""

  when not defined(frameosEmbedded):
    # Resolve the deepest ancestor that actually exists: the target itself may
    # legitimately not exist yet (a write), but everything leading to it must
    # still be inside the sandbox once symlinks are followed. Nothing exists
    # to be a symlink until the root does, so an absent root skips the check.
    if dirExists(root):
      try:
        let realRoot = expandFilename(root)
        var probe = full
        while not fileExists(probe) and not dirExists(probe):
          let parent = probe.parentDir()
          if parent == probe or parent.len < root.len:
            break
          probe = parent
        if fileExists(probe) or dirExists(probe):
          let realProbe = expandFilename(probe)
          if not (realProbe == realRoot or realProbe.startsWith(realRoot & "/")):
            return ""
      except CatchableError:
        return ""

  return full

when not defined(frameosEmbedded):
  proc anyFolderPath(e: JsAppEvalEnv, path, storage: string): string =
    ## `path` as it is, for the three calls that were Local Image's reach:
    ## listing a folder, a file's size (it left out a file with nothing in
    ## it) and loading a picture, anywhere on the frame (a disk
    ## mounted beside the assets folder, a share). The call says so with
    ## `storage: "files"`, which is what a plane reads the permission off
    ## (utils/sceneAccess.ts: an app's list follows its code). Only an
    ## absolute path, from an app whose permissions have "files", on a frame
    ## that does not hold every app to its scene's folder; "" for any other,
    ## which then goes through resolveAssetPath as before (where "files" is
    ## no storage: nothing). No other call takes one: an app still reads no
    ## file's bytes outside the assets folder. Not on an ESP32, where every
    ## file is in one of the frame's storages.
    if storage == "files" and e.runtime.filesGrant and path.len > 1 and path[0] == '/' and
        not containsPathTraversal(path):
      let frameConfig = e.owner.frameConfig
      if frameConfig == nil or frameConfig.js == nil or frameConfig.js.assetSandbox != "scene":
        return normalizedPath(path)

const
  EmbeddedAssetReadMaxBytes = 2 * 1024 * 1024
  AssetPathRefused = ": invalid asset path, or a write the app's permissions do not include: "

proc assetFolderPathOk(relPath: string): bool =
  ## Every segment a folder the listing shows: no dot names, no OS junk
  ## (paths.isJunkDirName), no control characters or backslashes.
  var start = 0
  for i in 0 .. relPath.len:
    if i == relPath.len or relPath[i] == '/':
      if isJunkDirName(relPath.substr(start, i - 1)):
        return false
      start = i + 1
    elif relPath[i] < ' ' or relPath[i] in {'\127', '\\'}:
      return false
  true

proc jsAssetReadMaxBytes(e: JsAppEvalEnv): int =
  ## Full-buffer asset reads triple in RAM (bytes + base64 + JS string), so
  ## embedded targets get a small cap; larger files must use ranged reads.
  when defined(frameosEmbedded):
    min(jsFetchMaxBytes(e), EmbeddedAssetReadMaxBytes)
  else:
    jsFetchMaxBytes(e)

proc c_rmdir(path: cstring): cint {.importc: "rmdir", header: "<unistd.h>".}

proc assetsMount(e: JsAppEvalEnv): string =
  ## The frame's assets folder itself, whatever sandbox the app has in it.
  let frameConfig = e.owner.frameConfig
  if frameConfig == nil or frameConfig.assetsPath == "": "/srv/assets" else: frameConfig.assetsPath

proc makeAssetDirs(dir, mount: string) =
  ## The folders from the assets folder down to `dir`, one at a time.
  ## createDir makes every prefix from "/", and on an ESP32 "/srv" above
  ## the assets mount is no folder: a write into a new folder failed there
  ## ("No such file or directory: /srv/"), every time.
  if dirExists(dir):
    return
  if dir.len <= mount.len:
    when not defined(frameosEmbedded):
      createDir(dir) # a Pi's assets folder before anything was put in it
    return
  makeAssetDirs(dir.parentDir(), mount)
  discard existsOrCreateDir(dir)

proc assetWriteTarget(e: JsAppEvalEnv, opName: string, pathStr: string, bytes: int): string =
  ## The absolute path a write of `bytes` to `pathStr` goes to, its folder
  ## made, or "" (logged) when the app may not write there or the disk is
  ## nearly full: under 100 MB left on a Pi's card, too little for the write
  ## on an ESP32, whose flash storage is 1 or 24 MB all told and whose card
  ## is the assets folder itself.
  let full = resolveAssetPath(e, pathStr, write = true)
  if full.len == 0:
    frameos_apps.logError(e.owner, "JS app " & opName & AssetPathRefused & pathStr)
    return ""
  makeAssetDirs(full.parentDir(), assetsMount(e))
  let freeDiskSpace = getAvailableDiskSpace(full.parentDir())
  let floor = when defined(frameosEmbedded): bytes.int64 + 64 * 1024 else: 100'i64 * 1024 * 1024
  if freeDiskSpace != -1 and freeDiskSpace < floor:
    frameos_apps.logError(e.owner, "JS app " & opName & ": low disk space, asset not saved: " & pathStr)
    return ""
  full

proc writeAssetFile(e: JsAppEvalEnv, opName: string, pathStr: string,
    contents: string, append: bool): bool =
  let full = assetWriteTarget(e, opName, pathStr, contents.len)
  if full.len == 0:
    return false
  if append:
    var file: File
    if not file.open(full, fmAppend):
      frameos_apps.logError(e.owner, "JS app " & opName & ": cannot open asset: " & pathStr)
      return false
    defer: file.close()
    file.write(contents)
  else:
    writeFile(full, contents)
  return true

type AssetOptions = object
  ## An assets call's options JSON read once into plain values. Looked up
  ## where they were used, each `options{…}` was a JsonNode alive across
  ## every exit of one proc, and every exit destroyed them all: 625 cleanup
  ## calls, 14.8 KB of the ESP32 image for this one bridge.
  storage, entry, background: string
  fit: string ## a placement the picture is decoded under (image.isDecodeFit), else ""
  shallow, strict, text, keep, spare, whole, exif, hasLength, inflate, bytes, hasPixels, hasMask, maskInflate: bool
  offset, length, width, height, maskOffset, maskLength: int
  into: int ## a picture of the app's own to decode into (offerBox), by its id
  box: PictureBox
  pixels, mask: RawPixels

proc rawPixelsOf(pixels: JsonNode): RawPixels =
  result = RawPixels(width: pixels.intAt("width"), height: pixels.intAt("height"),
    colors: pixels.intAt("colors", 1), bits: pixels.intAt("bits", 8),
    predictor: pixels.intAt("predictor", 1), invert: pixels.flagAt("invert"))
  # The palette as RGB bytes, written in hex (six digits an entry).
  let hex = pixels.strAt("palette")
  for i in countup(0, hex.len - 2, 2):
    try: result.palette.add char(parseHexInt(hex[i .. i + 1]))
    except ValueError: break

proc assetOptions(ctx: ptr JSContext, data: JSValue): AssetOptions {.noinline.} =
  let options = optionsArg(ctx, data)
  result.storage = options.strAt("storage")
  result.entry = options.strAt("entry")
  result.background = options.strAt("background")
  result.shallow = options.flagAt("shallow")
  result.strict = options.flagAt("strict")
  result.text = options.flagAt("text")
  result.keep = options.flagAt("keep")
  result.spare = options.flagAt("spare")
  result.whole = options.flagAt("whole")
  let fit = options.strAt("fit")
  if isDecodeFit(fit): result.fit = fit
  result.exif = options.flagAt("exif")
  result.offset = options.intAt("offset")
  let length = options{"length"}
  if not length.isNil and length.kind == JInt:
    result.hasLength = true
    result.length = length.getInt()
  result.width = options.intAt("width")
  result.height = options.intAt("height")
  result.box = boxOf(options)
  result.into = intoId(options)
  result.inflate = options.flagAt("inflate")
  result.bytes = options.flagAt("bytes")
  let pixels = options{"pixels"}
  if not pixels.isNil and pixels.kind == JObject:
    result.hasPixels = true
    result.pixels = rawPixelsOf(pixels)
  # mask: another slice of samples, grey, the picture's opacity (a PDF's SMask).
  let mask = options{"mask"}
  if not mask.isNil and mask.kind == JObject and mask{"pixels"}.kind == JObject:
    result.hasMask = true
    result.maskOffset = mask.intAt("offset")
    result.maskLength = mask.intAt("length", high(int32).int)
    result.maskInflate = mask.flagAt("inflate")
    result.mask = rawPixelsOf(mask{"pixels"})

proc assetStorage(ctx: ptr JSContext, data: JSValue): string {.noinline.} =
  jsOptionString(ctx, data, "storage")

proc logAssetSliceTooBig(e: JsAppEvalEnv, what: string, size: int64, readMax: int) {.noinline.} =
  frameos_apps.logError(e.owner,
    "JS app readAsset: " & what & " slice is " & $size &
    " bytes, over the " & $readMax & " byte limit; read it in chunks" &
    " with {offset, length}")

proc storageGone(e: JsAppEvalEnv, storage: string): bool =
  ## A storage the frame lists (`app.frame.storages`) whose folder is not
  ## there: a card that is not mounted any more, an internal storage that is not.
  if storage == "internal":
    return storageInternalPath.len > 0 and not dirExists(storageInternalPath)
  if storage.len == 0 or storage == "assets":
    let config = e.owner.frameConfig
    return storageCardMounted and not dirExists(
      if config == nil or config.assetsPath == "": "/srv/assets" else: config.assetsPath)

proc unreadable(path: string): bool =
  ## A folder whose stat failed for another reason than not being there: a
  ## card that answered a read with an error.
  var st: Stat
  stat(path.cstring, st) != 0 and errno != ENOENT and errno != ENOTDIR

proc assetsList(ctx: ptr JSContext, e: JsAppEvalEnv, pathStr: string, data: JSValue): JSValue =
  let options = assetOptions(ctx, data)
  let root = assetsRoot(e, options.storage)
  when defined(frameosEmbedded):
    let dir = if root.len == 0: "" elif pathStr.len == 0: root else: resolveAssetPath(e, pathStr, storage = options.storage)
    template cut: int = root.len + 1
  else:
    # A folder anywhere on the frame (`storage: "files"`) lists whole paths,
    # which loadAssetImage takes back.
    let
      anywhere = anyFolderPath(e, pathStr, options.storage)
      dir =
        if anywhere.len > 0: anywhere elif root.len == 0: "" elif pathStr.len == 0: root
        else: resolveAssetPath(e, pathStr, storage = options.storage)
      cut = if anywhere.len > 0: 0 else: root.len + 1
  var files: seq[string] = @[]
  # `strict`: null when the storage cannot be read (a card that is not
  # mounted, a read that failed), which an app can tell from an empty
  # folder. A folder that is not there is still [].
  if options.strict and (storageGone(e, options.storage) or
      (dir.len > 0 and not dirExists(dir) and unreadable(dir))):
    return jsNull(ctx)
  if dir.len > 0 and dirExists(dir):
    # Hidden/OS-junk entries (`.thumbs`, `.frameos`, `._IMG.jpg`,
    # `Thumbs.db`, `@eaDir`, …) never show up in an app's asset listing.
    if options.shallow:
      # One folder's entries, as a browser walks a card a folder at a
      # time (a recursive walk of a large SD card takes seconds). A read
      # that fails raises under `strict` (jsAssets answers null).
      for kind, entry in walkDir(dir, relative = false, checkDir = options.strict):
        let name = entry.extractFilename
        if kind in {pcDir, pcLinkToDir} and not isJunkDirName(name):
          files.add(entry[cut..^1] & "/")
        elif kind in {pcFile, pcLinkToFile} and not isHiddenOrJunkFile(name):
          files.add(entry[cut..^1])
    else:
      for filePath in walkDirRecNoJunk(dir, relative = false):
        files.add(filePath[cut..^1])
  files.sort()
  let arr = newJArray()
  for file in files:
    arr.add(newJString(file))
  jsonToJS(ctx, arr)

type SliceRead = enum
  srNone ## nothing to answer with: null
  srEmpty ## a slice past the end of the file: ""
  srRead

proc assetSlice(e: JsAppEvalEnv, pathStr, full: string, options: AssetOptions, offset: int,
    contents: var string): SliceRead =
  ## The bytes readAsset asked for, into `contents`. A proc of its own with
  ## one way out: in assetsRead each of its nine was the options, the path
  ## and the bytes let go again (docs/esp32-image-size.md).
  let readMax = jsAssetReadMaxBytes(e)
  if options.entry.len > 0:
    # One member of a ZIP (an EPUB's chapter), inflated a window at a
    # time: only the slice asked for is ever held.
    try:
      contents = readZipEntry(full, options.entry, offset,
        if options.hasLength: options.length else: -1, readMax)
      result = srRead
    except ZipEntryTooBig as error:
      logAssetSliceTooBig(e, pathStr & " entry " & options.entry, error.size, readMax)
    except ZipEntryError:
      # Not a ZIP, no such member, a damaged one: null, as for a file
      # that is not there. What the file is is the app's to say (a
      # library shows "not an EPUB" on the book), not the frame's log.
      discard
  elif options.inflate:
    # A compressed stream inside the file (a PDF's FlateDecode): the
    # slice inflated, never more than the read limit of it held.
    let length = if options.hasLength: options.length else: int(getFileSize(full)) - offset
    try:
      contents = readFileSlice(full, offset, length, true, readMax)
      result = srRead
    except FileSliceTooBig:
      logAssetSliceTooBig(e, pathStr & " inflated", readMax + 1, readMax)
    except FileSliceError:
      discard
  else:
    let fileSize = int(getFileSize(full))
    var length = if options.hasLength: options.length else: fileSize - offset
    length = min(length, fileSize - offset)
    var file: File
    if length <= 0:
      result = srEmpty
    elif length > readMax:
      logAssetSliceTooBig(e, pathStr, length, readMax)
    elif file.open(full):
      try:
        file.setFilePos(offset)
        contents = newString(length)
        let bytesRead = file.readBuffer(addr contents[0], length)
        contents.setLen(bytesRead)
        result = srRead
      finally:
        file.close()

proc assetsRead(ctx: ptr JSContext, e: JsAppEvalEnv, pathStr: string, data: JSValue): JSValue =
  let options = assetOptions(ctx, data)
  let full = resolveAssetPath(e, pathStr, storage = options.storage)
  let offset = max(0, options.offset)
  # text: the bytes as a string (UTF-8, without the halves of characters
  # a slice cuts at its ends) instead of base64.
  var contents: string
  let got =
    if full.len == 0 or not fileExists(full): srNone
    else: assetSlice(e, pathStr, full, options, offset, contents)
  if got == srNone:
    result = jsNull(ctx)
  elif got == srEmpty:
    result = nimStringToJS(ctx, "")
  elif options.bytes:
    # bytes: a Uint8Array of them, for a parser that reads binary.
    var args = [JS_NewArrayBufferCopy(ctx, contents.cstring, contents.len.csize_t),
      JS_NewInt32(ctx, 0), JS_NewInt32(ctx, contents.len.int32)]
    result = JS_NewTypedArray(ctx, 3, addr args[0], 2) # JS_TYPED_ARRAY_UINT8
    JS_FreeValue(ctx, args[0])
  else:
    result = nimStringToJS(ctx, if options.text: utf8Whole(contents, offset > 0) else: encode(contents))

proc assetPicture(e: JsAppEvalEnv, options: AssetOptions): Image =
  ## A picture of that size in the canvas's format, as fetchImage's kept
  ## pictures are; a kept one in the app's own slot.
  let
    context = e.context
    (width, height) = (options.width, options.height)
    like =
      if not context.isNil and not context.decodeTargetImage.isNil: context.decodeTargetImage
      elif context.isNil: nil
      else: context.contextImage()
  if options.keep: e.runtime.keptPictureTarget(e.owner, like, width, height, (0, 0), options.spare)
  elif like.isNil: newImage(width, height)
  else: newImageLike(like, width, height)

proc assetPartImage(e: JsAppEvalEnv, full: string, options: AssetOptions): Image =
  ## A picture inside a ZIP (an EPUB's illustration) or at a slice of a file
  ## (a PDF's JPEG, or with `pixels` its raw samples): the member or slice
  ## whole, under the read limit, decoded at the size asked (a JPEG scaled
  ## as it decodes, a PNG a row at a time, samples scaled as they come) into
  ## a picture of its own, then put over `background` where it is
  ## transparent: a canvas without alpha (an ESP32's) would otherwise show
  ## those parts black.
  var decoded: Image
  if options.hasPixels:
    if options.width <= 0 or options.height <= 0:
      return nil
    try:
      decoded = decodeRawPixels(full, options.offset,
        if options.hasLength: options.length else: high(int32).int,
        options.inflate, options.pixels, options.width, options.height)
    except FileSliceError, PixieError:
      return nil
  else:
    var member: string
    try:
      member =
        if options.entry.len > 0: readZipEntry(full, options.entry, 0, -1, jsAssetReadMaxBytes(e))
        elif options.hasLength and options.length <= jsAssetReadMaxBytes(e):
          readFileSlice(full, options.offset, options.length, options.inflate, jsAssetReadMaxBytes(e))
        else: ""
    except ZipEntryError, FileSliceError:
      return nil
    if member.len == 0:
      return nil
    if options.width <= 0 or options.height <= 0:
      return decodeImageWithDisplayBounds(member)
    decoded = newImage(options.width, options.height)
    discard decodeImageWithFallback(member, decoded,
      if options.fit == "contain": fitContain else: fitCover)
    member = ""
  if options.hasMask and decoded.width == options.width and decoded.height == options.height:
    # Its opacity from the mask's samples, scaled to the same size: the
    # picture premultiplied by it, to go over the background below.
    try:
      let alpha = decodeRawPixels(full, options.maskOffset, options.maskLength,
        options.maskInflate, options.mask, options.width, options.height)
      for i in 0 ..< options.width * options.height:
        let a = alpha.data[i].r.uint32
        let c = decoded.data[i]
        decoded.data[i] = rgbx(uint8(c.r.uint32 * a div 255), uint8(c.g.uint32 * a div 255),
          uint8(c.b.uint32 * a div 255), uint8(c.a.uint32 * a div 255))
    except FileSliceError, PixieError:
      discard # no mask: the picture opaque
  result = assetPicture(e, options)
  if result.isNil:
    return nil
  if options.background.len > 0:
    result.fill(parseHtmlColor(options.background).rgbx)
    result.draw(decoded, blendMode = NormalBlend)
  else:
    result.draw(decoded, blendMode = OverwriteBlend)

proc assetFileImage(e: JsAppEvalEnv, full: string, options: AssetOptions): Image =
  if options.whole and options.width > 0 and options.height > 0:
    # The picture whole, in its own shape, as small as still covers the size
    # (a JPEG scaled as it decodes, never enlarged): what a view that moves
    # over a photo is cut from, as render/zoomPan asked data/localImage for.
    result = readImageWithDisplayBounds(full, boundWidth = options.width, boundHeight = options.height)
  elif options.width > 0 and options.height > 0:
    # At the size asked, in the canvas's format: a browser's thumbnail of
    # a 12-megapixel photo is a scaled JPEG decode, never the photo.
    let fit = if options.fit == "contain": "contain" else: "cover"
    result = assetPicture(e, options)
    if result.isNil:
      return nil
    if not readImageIntoTarget(full, result, fit):
      scaleAndDrawImage(result, readImageWithDisplayBounds(full), fit)
  # The photo's own colour profile, if the Assets panel wrote one
  # (utils/asset_colors) — the same treatment data/localImage gives it.
  # A kept picture shares its render with others (a grid of them), so it
  # never sets the frame's dither palette.
  let colorProfile = loadAssetColorProfile(full)
  var place: Image
  var placeMode = ""
  var offeredHere = false # `place` is the canvas the consumer offered
  var boxed: Image
  var into = options.into # a picture of the app's own to decode into (offerBox)
  if result.isNil and not options.keep:
    # The picture the app returns, as data/localImage and fetchImage give
    # it: decoded straight into the consumer's target where the interpreter
    # offers one (on an ESP32 the canvas itself), else at the consumer's
    # bounds. A second picture of a 13.3" panel's size is 3.8 MB that an
    # 8 MB board beside its canvas does not have. A profile that adjusts
    # colors goes into the canvas only under a fit that covers it all.
    # `fit` without a size is the app's own placement in that target, as
    # fetchImage's is, in the consumer's stead.
    let context = e.context
    # A box of the canvas for a picture with a fit of its own (`offerBox`).
    if options.fit.len > 0:
      boxed = e.offerBox(options.box, into)
      if boxed.isNil and into != 0:
        # No picture of the app's own: as without `into`.
        into = 0
        boxed = e.offerBox(options.box)
    else:
      into = 0
    let (target, offered) =
      if context.isNil: (Image(nil), "") else: e.owner.takeDecodeTarget(context)
    let mode = if options.fit.len > 0: options.fit else: offered
    let adjusts = colorProfile.isSome and colorProfile.get().hasAdjustments()
    if not target.isNil and not (adjusts and mode notin ["cover", "stretch"]) and
        readImageIntoTarget(full, target, mode):
      result = target
    else:
      result = readImageWithDisplayBounds(full)
      # Its own fit, and the decode did not go into the target: placed there
      # below, once the profile has had the photo alone. With no target
      # offered at all, in a picture of the canvas's size (unofferedCanvas).
      # Not into a picture of the app's own (`into`): a photo no decoder
      # scales into a target as it reads it (a PNG on a host, one with clear
      # pixels, a profile's contain) is the answer as it was decoded, for the
      # app to place, as a graph's node handed its image node that photo.
      if into != 0:
        reset(boxed) # `= nil` is taken for its first write, and kept the picture
      elif mode != offered or not boxed.isNil:
        place = if target.isNil: e.unofferedCanvas() else: target
        offeredHere = not target.isNil
        placeMode = mode
  elif result.isNil:
    result = readImageWithDisplayBounds(full)
  if result.isNil:
    return nil
  var graded = false
  if colorProfile.isSome:
    if not options.keep:
      if colorProfile.get().hasPaletteOverride():
        setRenderPaletteOverride(colorProfile.get().palette)
      else:
        clearRenderPaletteOverride()
    if colorProfile.get().hasAdjustments():
      applyAssetColors(result, colorProfile.get())
      graded = true
  var drawn: DrawnRect # where a picture decoded apart was put in its box
  if not place.isNil:
    scaleAndDrawImage(place, result, placeMode, blendMode = PlacedBlend)
    drawn = drawnImageRect(place.width, place.height, result.width, result.height, placeMode)
    if boxed.isNil and not graded and offeredHere: e.fitInOffer(place, drawn)
    result = place
  if not boxed.isNil:
    # In its box of the canvas: the canvas is the app's picture. In a picture
    # of the app's own (`into`) nothing is fitted: that is done where the
    # picture is placed.
    if not graded and into == 0: e.fitPlaced(e.boxView(boxed, options.box), drawn)
    result = boxed
  if graded:
    markImageGraded(result)

proc assetsImage(ctx: ptr JSContext, e: JsAppEvalEnv, pathStr: string, data: JSValue): JSValue =
  let options = assetOptions(ctx, data)
  when defined(frameosEmbedded):
    let full = resolveAssetPath(e, pathStr, storage = options.storage)
  else:
    let
      anywhere = anyFolderPath(e, pathStr, options.storage)
      full = if anywhere.len > 0: anywhere else: resolveAssetPath(e, pathStr, storage = options.storage)
  if full.len == 0 or not fileExists(full):
    return jsNull(ctx)
  let image =
    if options.entry.len > 0 or options.hasLength or options.hasPixels: assetPartImage(e, full, options)
    else: assetFileImage(e, full, options)
  if image.isNil:
    return jsNull(ctx)
  let answer =
    if options.keep: e.runtime.storeKeptImageJson(e.owner, image)
    elif options.into != 0 and image == e.runtime.images.getOrDefault(options.into, nil):
      # The app's own picture (`into`), by the ref it holds it by.
      objectOf({"__frameosType": "imageRef", "id": options.into, "width": image.width, "height": image.height})
    else: e.runtime.storeTransientImageJson(image)
  # `exif`: the photo's EXIF beside the picture, as fetchImage's.
  if options.exif and answer.kind == JObject:
    addFileExif(answer, full)
  jsonToJS(ctx, answer)

proc jsAssets(ctx: ptr JSContext, op: JSValue, path: JSValue, data: JSValue): JSValue {.nimcall.} =
  ## Asset management scoped to the frame's assets folder. Ops:
  ## list (dir, options JSON {shallow} -> JSON array of relative paths: every
  ## file below, or with shallow the folder's own entries, a folder's with a
  ## trailing "/"), exists, size, read (options JSON {offset, length, text,
  ## entry} -> base64, or a string with text; entry reads that member of a
  ## ZIP file, utils/zip_entry.nim), write/append (path, base64), delete, image (options JSON {keep,
  ## width, height, fit} -> imageRef decoded within display bounds, or at that
  ## size, as fetchImage's are). Each op is a proc of its own: one proc's
  ## locals are destroyed at every one of its exits.
  let e = env(ctx)
  if e == nil:
    return jsUndefSentinel(ctx)

  let opStr = toNimString(ctx, op)
  let pathStr = toNimString(ctx, path)

  # One way out of each op, and of the proc: a `return` in here let go of
  # every text above it again.
  try:
    case opStr
    of "list":
      result = assetsList(ctx, e, pathStr, data)
    of "exists":
      let full = resolveAssetPath(e, pathStr, storage = assetStorage(ctx, data))
      result = nimBoolToJS(ctx, full.len > 0 and fileExists(full))
    of "size":
      let storage = assetStorage(ctx, data)
      when defined(frameosEmbedded):
        let full = resolveAssetPath(e, pathStr, storage = storage)
      else:
        # A file anywhere on the frame too (`storage: "files"`), as
        # listAssets lists it and loadAssetImage loads it.
        let
          anywhere = anyFolderPath(e, pathStr, storage)
          full = if anywhere.len > 0: anywhere else: resolveAssetPath(e, pathStr, storage = storage)
      result =
        if full.len == 0 or not fileExists(full): nimIntToJS(ctx, -1)
        else: nimFloatToJS(ctx, getFileSize(full).float)
    of "read":
      result = assetsRead(ctx, e, pathStr, data)
    of "write", "append", "writeText", "appendText":
      # writeText / appendText: the string itself as UTF-8 ({text: true}),
      # else the bytes the base64 says.
      let raw = toNimStringLen(ctx, data)
      let append = opStr[0] == 'a'
      result = nimBoolToJS(ctx, writeAssetFile(e, (if append: "appendAsset" else: "writeAsset"), pathStr,
        (if opStr.endsWith("Text"): raw else: decode(raw)), append))
    of "delete":
      let storage = assetStorage(ctx, data)
      let full = resolveAssetPath(e, pathStr, write = true, storage = storage)
      var gone = false
      if full.len == 0:
        discard
      elif fileExists(full):
        removeFile(full)
        gone = true
      else:
        # A folder, when it is empty: rmdir refuses one with anything in it
        # (an ESP32's flash storage, whose folders are name prefixes, too:
        # fos_assets_flash.c fv_rmdir). Never the root, never recursive.
        gone = dirExists(full) and full != assetsRoot(e, storage) and c_rmdir(full.cstring) == 0
      result = nimBoolToJS(ctx, gone)
    of "mkdir":
      # One folder in a folder that is there: an ESP32's mkdir of a parent
      # above its assets mount fails, so there is no `-p`. A name the listing
      # would hide (".cache", "@eaDir") is refused, as the device's own write
      # paths refuse dot names. False when it was there already.
      let full = resolveAssetPath(e, pathStr, write = true, storage = assetStorage(ctx, data))
      var made = false
      if full.len == 0 or not assetFolderPathOk(pathStr):
        frameos_apps.logError(e.owner, "JS app makeAssetFolder" & AssetPathRefused & pathStr)
      else:
        made = not existsOrCreateDir(full)
      result = nimBoolToJS(ctx, made)
    of "image":
      result = assetsImage(ctx, e, pathStr, data)
    else:
      frameos_apps.logError(e.owner, "JS app assets: unknown operation: " & opStr)
      result = jsUndefSentinel(ctx)
  except CatchableError:
    logFailed(e.owner, "JS app assets ", opStr)
    result = if opStr in ["list", "size", "read", "image"]: jsNull(ctx) else: nimBoolToJS(ctx, false)

when not defined(frameosEmbedded):
  proc jsTransfer(ctx: ptr JSContext, op: JSValue, argsJson: JSValue): JSValue {.nimcall.} =
    ## `frameos.transfer(op, args)` (file_transfer_hooks.nim): files between
    ## the assets and the computer showing the frame, the browser preview's
    ## alone. JSON text back: "" is null (no host: every frame), "!" and a
    ## reason is what the prelude throws. The path is resolved against the
    ## app's own sandbox here, as its asset calls are: "upload" {dir, storage}
    ## is a write into that folder ("" its top), "download" {path, storage} a
    ## read of that file. Not in the ESP32's image: no page there to ask.
    let e = env(ctx)
    let host = fileTransfer
    var answer = ""
    if e != nil and not host.isNil:
      let what = toNimString(ctx, op)
      case what
      of "read":
        answer = host(storeAsker(e), what, "")
      of "upload", "download":
        let upload = what == "upload"
        var given = newJObject()
        try:
          given = parseJsonBounded(toNimString(ctx, argsJson))
        except CatchableError:
          discard
        let
          rel = given{if upload: "dir" else: "path"}.getStr().strip(chars = {'/'})
          storage = given.strAt("storage")
        if upload and e.runtime.assetGrant == agRead:
          answer = "!this app's permissions do not include assets-write"
        else:
          let full =
            if upload and rel.len == 0: assetsRoot(e, storage)
            elif upload and not assetFolderPathOk(rel): ""
            else: resolveAssetPath(e, rel, write = upload, storage = storage)
          answer = if full.len == 0 or (if upload: fileExists(full) else: not fileExists(full)): "false"
                   else: host(storeAsker(e), what, full)
      else:
        answer = "!no such operation: " & what
    nimStringToJS(ctx, answer)

## Streams let apps pass around and process data bigger than memory allows in
## one piece: a data app can return a streamRef (it travels between nodes as
## plain JSON), and the consumer reads it chunk by chunk. Backed by simple
## string streams or files inside the assets folder. The registry is one for
## every app runtime, so a ref resolves in any app of the scene that opened
## it, and in no other scene: the ids count up, and a scene that guessed one
## read, wrote or closed a file another scene had open. It is capped, evicting
## (and closing) the oldest stream, the opener's own first, so forgotten
## handles cannot pile up and one scene's cannot push out another's.
const MaxOpenJsStreams = 64
const DefaultJsStreamChunkBytes = 65536
const MaxStringStreamBytes = when defined(frameosEmbedded): 512 * 1024 else: 16 * 1024 * 1024
  ## What a scene's string streams hold together: they are memory of the
  ## runtime's own, outside the JS heap's ceiling, and `streamWrite` grew one
  ## without end.

type JsStream = object
  stream: Stream
  lines: LineReader ## set by openLines: what nextLine reads
  spool: Spool ## the bytes a line reader reads, kept as long as it is open
  scene: string ## the scene whose app opened it
  kept: bool ## fetchStream's: a line reader over it goes with its call, the stream stays

var jsStreamsGlobal = initOrderedTable[int, JsStream]()
var jsNextStreamId = 0

proc registerJsStream(scene: string, stream: Stream, lines: LineReader = nil, spool: Spool = nil): JsonNode =
  while jsStreamsGlobal.len >= MaxOpenJsStreams:
    var oldest = 0
    for id, held in jsStreamsGlobal.pairs:
      if oldest == 0:
        oldest = id
      if held.scene == scene:
        oldest = id
        break
    try:
      jsStreamsGlobal[oldest].stream.close()
    except CatchableError:
      discard
    jsStreamsGlobal.del(oldest)
  inc jsNextStreamId
  jsStreamsGlobal[jsNextStreamId] = JsStream(stream: stream, lines: lines, spool: spool, scene: scene)
  return objectOf({"__frameosType": "streamRef", "id": jsNextStreamId})

proc jsStreamOf(scene: string, id: int): bool =
  ## Whether `id` is a stream an app of `scene` opened.
  id != 0 and jsStreamsGlobal.hasKey(id) and jsStreamsGlobal[id].scene == scene

proc jsStreamById(scene: string, options: JsonNode): Stream =
  let id = options.intAt("id")
  if jsStreamOf(scene, id):
    return jsStreamsGlobal[id].stream
  return nil

proc stringStreamBytes(scene: string): int =
  ## What the scene's string streams hold now.
  for held in jsStreamsGlobal.values:
    if held.scene == scene and held.stream of StringStream:
      result += StringStream(held.stream).data.len

proc closeJsStream(scene: string, id: int): bool =
  if not jsStreamOf(scene, id):
    return false
  try:
    jsStreamsGlobal[id].stream.close()
  finally:
    jsStreamsGlobal.del(id)
  true

proc closeLineStreams(runtime: JsAppRuntime) =
  ## What a call left open goes when it returns: a spool's file stays on the
  ## card for as long as a reader holds it. A stream `frameos.fetchStream`
  ## gave loses its reader and is at its start again: the body is the app's
  ## to read the next render.
  for id in runtime.lineStreamIds:
    try:
      if jsStreamOf(runtime.sceneId, id) and jsStreamsGlobal[id].kept:
        jsStreamsGlobal[id].lines = nil
        jsStreamsGlobal[id].stream.setPosition(0)
      else:
        discard closeJsStream(runtime.sceneId, id)
    except CatchableError:
      discard
  runtime.lineStreamIds.setLen(0)

const MaxFetchedStreams = 8
  ## The bodies an app holds through `frameos.fetchStream` at once: each is
  ## memory or a file on the card until it is closed, and one fetched every
  ## render and never closed must not pile up.

proc closeFetchedStreams(runtime: JsAppRuntime) {.raises: [].} =
  for id in runtime.fetchedStreamIds:
    try:
      {.cast(gcsafe).}:
        discard closeJsStream(runtime.sceneId, id)
    except Exception:
      discard
  runtime.fetchedStreamIds.setLen(0)

proc lineOptions(options: JsonNode): LineOptions =
  result.unfold = options.flagAt("unfold")
  result.trim = options.flagAt("trim")
  result.maxLength = max(0, options.intAt("maxLength"))
  let only = options{"only"}
  if not only.isNil and only.kind == JArray:
    for item in only.elems:
      if item.kind == JString and item.getStr().len > 0:
        result.only.add(item.getStr())

proc jsOpenLines(ctx: ptr JSContext, text: JSValue, optionsJson: JSValue): JSValue {.nimcall.} =
  ## A line reader over a string or a stream (docs/js-apps-and-code-nodes.md).
  ## Options JSON: {source, unfold, trim, only, maxLength}, where `source`
  ## (null for the string) is a streamRef, a byteIter field's among them.
  let e = env(ctx)
  if e == nil:
    return jsUndefSentinel(ctx)
  var options = optionsArg(ctx, optionsJson)
  let scene = e.runtime.sceneId
  try:
    let source = options{"source"}
    var reference: JsonNode = nil
    if source.isNil or source.kind == JNull:
      reference = registerJsStream(scene, newStringStream(toNimString(ctx, text)))
    elif source.strAt("spool").len > 0:
      let field = source.strAt("spool")
      if e.runtime.spoolFields.hasKey(field):
        let spool = e.runtime.spoolFields[field]
        reference = registerJsStream(scene, newStream(spool), spool = spool)
    else:
      let id = source.intAt("id")
      if jsStreamOf(scene, id):
        reference = objectOf({"__frameosType": "streamRef", "id": id})
    if reference.isNil:
      # No such field, no such stream of this scene's.
      result = jsNull(ctx)
    else:
      let id = reference.intAt("id")
      jsStreamsGlobal[id].lines = newLineReader(jsStreamsGlobal[id].stream, lineOptions(options))
      e.runtime.lineStreamIds.add(id)
      result = jsonToJS(ctx, reference)
  except CatchableError:
    logFailed(e.owner, "JS app openLines")
    result = jsNull(ctx)

proc jsNextLine(ctx: ptr JSContext, id: JSValue): JSValue {.nimcall.} =
  ## The next line, or null at the end. Called once per line of a feed.
  let e = env(ctx)
  let streamId = toNimFloat(ctx, id).int
  if e == nil or not jsStreamOf(e.runtime.sceneId, streamId) or jsStreamsGlobal[streamId].lines.isNil:
    return jsNull(ctx)
  var line = ""
  var got = false
  try:
    got = jsStreamsGlobal[streamId].lines.nextLine(line)
  except CatchableError:
    logFailed(e.owner, "JS app nextLine")
  if got: nimStringToJS(ctx, line) else: jsNull(ctx)

proc jsNextBlock(ctx: ptr JSContext, id: JSValue, stop: JSValue): JSValue {.nimcall.} =
  ## The lines up to the next one starting with `stop`, or null at the end.
  let e = env(ctx)
  let streamId = toNimFloat(ctx, id).int
  # `stop` as text before the stream is looked up: the conversion can run
  # the app's code, which can close it.
  let stopAt = toNimString(ctx, stop)
  if e == nil or not jsStreamOf(e.runtime.sceneId, streamId) or jsStreamsGlobal[streamId].lines.isNil:
    return jsNull(ctx)
  var text = ""
  var got = false
  try:
    got = jsStreamsGlobal[streamId].lines.nextBlock(stopAt, text)
  except CatchableError:
    logFailed(e.owner, "JS app nextBlock")
  if got: nimStringToJS(ctx, text) else: jsNull(ctx)

proc jsTimeZoneInfo(ctx: ptr JSContext, name: JSValue): JSValue {.nimcall.} =
  ## {name, changes: [start, offset, ...]}: the zone's canonical name and its
  ## UTC offsets as chrono holds them, for an app working in wall-clock time
  ## of zones other than the frame's. Empty on a frame without that zone's
  ## data, which is UTC, as it is for the Nim side.
  let canonical = canonicalTimeZone(toNimString(ctx, name))
  var changes = newJArray()
  if canonical.len > 0:
    initTimeZone()
    let zone = findTimeZone(canonical)
    if zone.valid:
      for change in findDstChanges(zone):
        changes.add(%change.start.float)
        changes.add(%change.offset.int)
  return jsonToJS(ctx, objectOf({"name": canonical, "changes": changes}))

proc streamOpenAsset(ctx: ptr JSContext, e: JsAppEvalEnv, options: JsonNode): JSValue =
  let pathStr = options.strAt("path")
  let mode = options.strAt("mode", "r")
  let full = resolveAssetPath(e, pathStr, write = mode != "r")
  # No stream, for whatever reason, is null: one way out.
  var stream: Stream
  if full.len == 0:
    frameos_apps.logError(e.owner, "JS app openAssetStream" & AssetPathRefused & pathStr)
  elif mode == "r":
    if fileExists(full):
      stream = newFileStream(full, fmRead)
  elif mode in ["w", "a"]:
    createDir(full.parentDir())
    let freeDiskSpace = getAvailableDiskSpace(full.parentDir())
    if freeDiskSpace != -1 and freeDiskSpace < 100 * 1024 * 1024:
      frameos_apps.logError(e.owner, "JS app openAssetStream: low disk space: " & pathStr)
    else:
      stream = newFileStream(full, if mode == "a": fmAppend else: fmWrite)
  else:
    frameos_apps.logError(e.owner, "JS app openAssetStream: unknown mode: " & mode)
  if stream.isNil: jsNull(ctx)
  else: jsonToJS(ctx, registerJsStream(e.runtime.sceneId, stream))

proc streamCreate(ctx: ptr JSContext, e: JsAppEvalEnv, options: JsonNode): JSValue =
  let bytes = decode(options.strAt("base64"))
  if stringStreamBytes(e.runtime.sceneId) + bytes.len > MaxStringStreamBytes:
    frameos_apps.logError(e.owner, "JS app createStream: this scene's streams hold too much already")
    return jsNull(ctx)
  jsonToJS(ctx, registerJsStream(e.runtime.sceneId, newStringStream(bytes)))

const
  EmbeddedDefaultResponseBytes = 4 * 1024 * 1024
    ## An ESP32's max_http_response_bytes while nobody chose one
    ## (FRAMEOS_DEFAULT_MAX_HTTP_RESPONSE_BYTES, fos_defaults.h).
  CardStreamBytes = 16 * 1024 * 1024
    ## What a body read as a stream may be instead where a card takes it:
    ## about what comes down in the 90 s a render has (4.4 MB took 24 s).

proc streamMaxBytes(e: JsAppEvalEnv): int =
  ## The most a fetchStream body may be. With a card it never has to fit in
  ## memory, so the default is the card's; a limit the owner set is kept.
  ## Never for the internal storage, which takes ~50 KB a second.
  result = e.owner.maxHttpResponseBytes()
  if storageCardMounted and result == EmbeddedDefaultResponseBytes:
    result = CardStreamBytes

proc streamFetch(ctx: ptr JSContext, e: JsAppEvalEnv, options: JsonNode): JSValue =
  ## `frameos.fetchStream(url, {headers})`: a GET whose body is never a
  ## string of the app's. It lands in a spool as the Download URL app's did
  ## (a small body in memory, a large one in a file on the card: apps.nim
  ## spoolThreshold) and the app reads it through a stream: `openLines` for a
  ## feed longer than memory, `streamRead` for its bytes. The stream is the
  ## scene's until it is closed, so a body can be read again
  ## (`streamRewind`) the next render. null for a request that failed,
  ## logged as fetchText's is. A body in a file, or one over the threshold
  ## that found no storage, is said in the log (`spool`).
  let url = options.strAt("url")
  if url.len == 0:
    return jsNull(ctx)
  let headers = requestHeaders(options)
  let threshold = spoolThreshold()
  try:
    var body: Spool
    when defined(testing):
      if jsHttpRequestHook != nil:
        let (code, text) = jsHttpRequestHook(url, "GET", "", headers)
        if code >= 400:
          failIo("HTTP " & $code)
        body = newMemorySpool(text)
    if body.isNil:
      body = boundedGetSpool(url,
        maxBytes = e.streamMaxBytes(),
        headers = headers,
        spoolThresholdBytes = threshold,
        spoolDir = e.owner.spoolDir(),
        spoolName = "fetchStream-" & $(jsNextStreamId + 1) & ".tmp")
    if body.isFileBacked() or (threshold > 0 and body.len > threshold):
      e.owner.log(objectOf({"event": "spool", "bytes": body.len, "tier": (if body.isFileBacked(): "storage" else: "memory")}))
    # The oldest goes for the newest: closed already or not, it is this app's no more.
    while e.runtime.fetchedStreamIds.len >= MaxFetchedStreams:
      discard closeJsStream(e.runtime.sceneId, e.runtime.fetchedStreamIds[0])
      e.runtime.fetchedStreamIds.delete(0)
    let reference = registerJsStream(e.runtime.sceneId, newStream(body), spool = body)
    let id = reference["id"].getInt()
    jsStreamsGlobal[id].kept = true
    e.runtime.fetchedStreamIds.add(id)
    result = jsonToJS(ctx, reference)
  except CatchableError:
    logFailed(e.owner, "JS app fetchStream", redact = true)
    result = jsNull(ctx)

proc streamRead(ctx: ptr JSContext, e: JsAppEvalEnv, options: JsonNode): JSValue =
  let stream = jsStreamById(e.runtime.sceneId, options)
  if stream.isNil:
    return jsNull(ctx)
  let length = clamp(options.intAt("length", DefaultJsStreamChunkBytes), 1, jsAssetReadMaxBytes(e))
  nimStringToJS(ctx, encode(stream.readStr(length)))

proc streamWrite(e: JsAppEvalEnv, options: JsonNode): bool =
  let stream = jsStreamById(e.runtime.sceneId, options)
  if stream.isNil:
    return false
  let bytes = decode(options.strAt("base64"))
  if stream of StringStream and stringStreamBytes(e.runtime.sceneId) + bytes.len > MaxStringStreamBytes:
    frameos_apps.logError(e.owner, "JS app streamWrite: this scene's streams hold too much already")
    return false
  stream.write(bytes)
  true

proc streamRewind(scene: string, options: JsonNode): bool =
  let id = options.intAt("id")
  if not jsStreamOf(scene, id):
    return false
  if jsStreamsGlobal[id].lines.isNil:
    jsStreamsGlobal[id].stream.setPosition(0)
  else:
    jsStreamsGlobal[id].lines.rewind()
  true

proc jsStreams(ctx: ptr JSContext, op: JSValue, optionsJson: JSValue): JSValue {.nimcall.} =
  ## Ops: openAsset {path, mode: r|w|a} -> streamRef, create {base64} -> streamRef,
  ## fetch {url, headers} -> streamRef,
  ## read {id, length} -> base64 ("" at end), write {id, base64}, atEnd {id},
  ## close {id}. Read sizes are capped like readAsset; loop for more. Each op
  ## with locals of its own is a proc of its own, as in jsAssets: a proc's
  ## locals are destroyed at every one of its exits.
  let e = env(ctx)
  if e == nil:
    return jsUndefSentinel(ctx)

  let opStr = toNimString(ctx, op)
  let options = optionsArg(ctx, optionsJson)

  try:
    case opStr
    of "openAsset":
      result = streamOpenAsset(ctx, e, options)
    of "create":
      result = streamCreate(ctx, e, options)
    of "fetch":
      result = streamFetch(ctx, e, options)
    of "read":
      result = streamRead(ctx, e, options)
    of "write":
      result = nimBoolToJS(ctx, streamWrite(e, options))
    of "atEnd":
      let stream = jsStreamById(e.runtime.sceneId, options)
      result = nimBoolToJS(ctx, stream.isNil or stream.atEnd())
    of "rewind":
      result = nimBoolToJS(ctx, streamRewind(e.runtime.sceneId, options))
    of "close":
      result = nimBoolToJS(ctx, closeJsStream(e.runtime.sceneId, options.intAt("id")))
    else:
      frameos_apps.logError(e.owner, "JS app streams: unknown operation: " & opStr)
      result = jsUndefSentinel(ctx)
  except CatchableError:
    logFailed(e.owner, "JS app streams ", opStr)
    result = if opStr in ["write", "close", "rewind", "atEnd"]: nimBoolToJS(ctx, false) else: jsNull(ctx)

proc settingAt(e: JsAppEvalEnv, path: openArray[string]): JsonNode =
  ## The service setting at `path`, its namespace first; nil for none, and for
  ## a namespace the app does not declare in its config.json "settings" list:
  ## the declaration travels with the scene, so access is auditable.
  let namespace = path[0]
  if namespace.len == 0 or namespace notin e.runtime.settingsKeys:
    frameos_apps.logError(e.owner,
      "JS app getSetting: settings namespace \"" & namespace &
      "\" is not declared in the app config's \"settings\" list")
    return nil
  # What a plane sent is every scene's groups together: this one gets those
  # it was granted. A key typed on the frame wins over the one a plane sent,
  # and is every scene's (frame_service_keys.nim).
  let grants = if e.owner.scene.isNil: nil else: e.owner.scene.settingGrants
  let granted = grants.isNil or (grants.kind == JArray and newJString(namespace) in grants.elems)
  let sent = if granted: e.owner.frameConfig.settings else: newJObject()
  result = withServiceKeys(sent, namespace)
  for part in path:
    if result.isNil: break
    result = result{part}
  if result.isNil and not granted:
    frameos_apps.logError(e.owner, "JS app getSetting: this scene was not given the \"" & namespace & "\" keys")

proc settingsLinks(e: JsAppEvalEnv, view: int32): seq[tuple[name, key: string]] =
  ## The fields with a `settingsKey` of `app.config`, or of `app.state` in a
  ## scene that is one app (whose fields are the scene's).
  if view == ViewConfig: e.runtime.settingsFields
  elif e.owner.isNil or e.owner.scene.isNil: @[]
  else: e.owner.scene.settingsFields

proc isUnset(value: JsonNode): bool =
  value.isNil or value.kind == JNull or (value.kind == JString and value.str.len == 0)

proc jsGetSetting(ctx: ptr JSContext, pathArg: JSValue): JSValue {.nimcall.} =
  ## Read a value from frameConfig.settings, e.g. getSetting("openAI", "apiKey"),
  ## with the keys typed on the frame over it.
  ## Only what the app declares (settingAt).
  let e = env(ctx)
  var node: JsonNode
  if e != nil:
    var path: JsonNode
    try:
      path = appValueToJson(ctx, pathArg)
    except CatchableError:
      path = nil
    if not path.isNil and path.kind == JArray and path.len > 0:
      var parts: seq[string]
      for part in path.items: parts.add part.getStr()
      node = e.settingAt(parts)
  if node.isNil: jsUndefSentinel(ctx) else: jsonToJS(ctx, node)

proc jsGetAppMeta(ctx: ptr JSContext, key: JSValue): JSValue {.nimcall.} =
  let e = env(ctx)
  if e == nil:
    return jsUndefSentinel(ctx)

  case toNimString(ctx, key)
  of "nodeId":
    return nimIntToJS(ctx, e.owner.nodeId.int32)
  of "nodeName":
    return nimStringToJS(ctx, e.owner.nodeName)
  of "category":
    return nimStringToJS(ctx, e.runtime.category)
  of "config":
    # The prelude's getters: a view made as it is first read.
    buildValuesView(e, e.runtime.configView, e.configJson, "__c", ViewConfig)
    return jsUndefSentinel(ctx)
  of "state":
    buildValuesView(e, e.runtime.stateView, if e.owner.scene.isNil: nil else: e.owner.scene.state, "__s", ViewState)
    return jsUndefSentinel(ctx)
  of "frame":
    buildFrameView(e)
    return jsUndefSentinel(ctx)
  else:
    return jsUndefSentinel(ctx)

proc jsxScale(runtime: JsAppRuntime, owner: AppRoot): float =
  ## The render scale a .tsx or .jsx app lays out for: the scene's or the
  ## frame's (render_scale.nim). 1 for any other app, which keeps the panel's
  ## pixels (a photo fetched for its size wants every one).
  # The main module is app.ts, app.js, app.tsx or app.jsx (JsAppSourceNames):
  # the last two, and only they, end in "x".
  if runtime.isNil or owner.isNil or not runtime.sourceName.endsWith('x'):
    return 1.0
  effectiveRenderScale(owner.scene, owner.frameConfig)

proc appLength(ctx: ptr JSContext, e: JsAppEvalEnv, length: int): JSValue =
  ## A canvas or panel length as the app sees it: divided by the render
  ## scale for a .tsx or .jsx app (render_scale.nim).
  nimIntToJS(ctx, scaledLength(length, e.runtime.jsxScale(e.owner)).int32)

proc pictureFormatLike(context: ExecutionContext): Image =
  ## An image in the canvas's pixel format, if one is about: what an app's
  ## own picture is made like, so drawing it later is a copy.
  if context.isNil: nil
  elif not context.decodeTargetImage.isNil: context.decodeTargetImage
  else: context.contextImage()

when defined(freertos):
  # What only the firmware knows (fos_client.c).
  proc fos_client_battery_percent(): cint {.importc, cdecl.}
  proc fos_client_wifi_rssi(): cint {.importc, cdecl.}
  proc fos_client_dimmed(): cint {.importc, cdecl.}
else:
  var hostWifiRssi* = 0
    ## What a host says as the firmware does (`fos_client_wifi_rssi`): 0, the
    ## default, for nothing to tell. The tests set it.
  var hostBatteryPercent* = -1
    ## And of the battery (`fos_client_battery_percent`): -1 for none.
  var hostDimmed* = -1
    ## And of the glass's dim after idle (`fos_client_dimmed`): -1 where
    ## nothing dims it.

var
  layoutWrappedSceneId*: proc(owner: FrameScene): string {.nimcall.}
    ## Set by the interpreter: the id of the scene a layout wraps, else the
    ## scene's own (`app.frame.sceneId`).
  windowSceneListing* {.threadvar.}: proc(): JsonNode {.closure, gcsafe.}
    ## Set by a host that runs a frame's scenes side by side (runner.nim,
    ## single_scene_host.nim): the scenes a layout can open in windows,
    ## `[{id, name}]` in the frame's order (`app.frame.scenes`). Unset, a
    ## layout shows one scene.
  frameStatus*: proc (): JsonNode {.nimcall.}
    ## Set by a host that draws the status screen (system/apps/statusScreen;
    ## an ESP32, embedded_scene.nim): what the frame says of itself there,
    ## `app.frame.status`, for a system app alone. Unset, no app has the key.

proc windowLimit*(): int =
  ## How many of the frame's scenes may run as windows at once, the one in
  ## front included (`app.frame.windows`, docs/scene-layouts.md "Windows"): 0
  ## where there is no limit (a Pi, the browser preview), else by the memory
  ## the device leaves its scenes once the panel has its canvas and buffers
  ## (memory.sceneMemoryBytes; the preview simulating one counts the same):
  ## 4 from 8.75 MB, 2 from 3.75 MB (an 8 MB board with a panel up to 10.3"),
  ## 1 below (the 13.3" colour E1004 on 8 MB, whose 3.84 MB canvas leaves about
  ## 2.3 MB: a second scene beside the one in front ran it out of memory,
  ## the hardware bench, 2026-11-17). Each one is a scene running: its
  ## program, its JS apps' interpreters and its UI, beside the layout and
  ## what the scene in front draws.
  let memory = sceneMemoryBytes()
  when not defined(frameosEmbedded):
    if memory <= 0:
      return 0
  if memory >= 35 * 256 * 1024: 4
  elif memory >= 15 * 256 * 1024: 2
  else: 1

proc jsGetAppView(ctx: ptr JSContext, which: JSValue, key: JSValue): JSValue {.nimcall.} =
  ## What the getters of an app's views read (`show` binds them to a view
  ## and a key). Of `app.config` and `app.state`, the object or array under
  ## `key` as the runtime holds it now, a new copy each read: an app may
  ## change what it read and save it (the Files sample's spot), and an empty
  ## field's service key (`settingsKey`), "" for none. Of
  ## `app.frame`, the values that move by themselves. One way out: a
  ## `return` per key repeated the clean-up of the key's text
  ## (docs/esp32-image-size.md). `undef`: the key has no value here.
  let e = env(ctx)
  var undef = e == nil
  var view: int32
  if not undef and JS_ToInt32(ctx, addr view, which) == 0 and view != ViewFrame:
    let node = if view == ViewConfig: e.configJson elif e.owner.isNil or e.owner.scene.isNil: nil
      else: e.owner.scene.state
    let name = toNimString(ctx, key)
    var value = if node.isNil: nil else: node{name}
    if value.isUnset:
      for link in e.settingsLinks(view):
        if link.name == name:
          value = e.settingAt(link.key.split('.', 1))
          if value.isNil or value.kind != JString: value = newJString("")
          break
    if value.isNil:
      undef = true
    else:
      result = jsonToJS(ctx, value)
  elif not undef:
    case toNimString(ctx, key)
    of "storages":
      result = jsonToJS(ctx, frameStorages())
    of "batteryPercent":
      # An ESP32 with a battery. A Pi and the preview have nothing to say.
      let percent = when defined(freertos): fos_client_battery_percent().int32 else: hostBatteryPercent.int32
      if percent >= 0:
        result = nimIntToJS(ctx, percent)
      else:
        undef = true
    of "batteryCharging":
      # Whether the cell takes charge, undefined where the frame cannot tell.
      # A scene that asks is drawn again when the answer changes.
      let charging = batteryCharging()
      if not e.owner.scene.isNil:
        e.owner.scene.tellsCharge = true
      if charging >= 0:
        result = nimBoolToJS(ctx, charging == 1)
      else:
        undef = true
    of "dimmed":
      # The glass at its dim level after idle (dim_after_seconds), on an ESP32
      # that sets its level; undefined elsewhere. The firmware draws a scene
      # that read it again when the dim comes or goes.
      let dimmed = when defined(freertos): fos_client_dimmed().int else: hostDimmed
      if dimmed >= 0:
        result = nimBoolToJS(ctx, dimmed == 1)
      else:
        undef = true
    of "accelerometer":
      # The frame has one (docs/accelerometer.md): frameos.accelerometer()
      # reads it. Undefined where it has none.
      var x, y, z: float
      if readAccelerometer(x, y, z):
        result = nimBoolToJS(ctx, true)
      else:
        undef = true
    of "climate":
      # The frame has a climate sensor (docs/climate.md), whether or not it
      # answers now. Undefined where it has none.
      var celsius, humidity: float
      if readClimate(celsius, humidity) >= 0:
        result = nimBoolToJS(ctx, true)
      else:
        undef = true
    of "wifiRssi":
      # The signal in dBm, null on a frame with Wi-Fi that is on no network
      # (the firmware's 1), undefined where the frame cannot tell.
      let rssi = when defined(freertos): fos_client_wifi_rssi().int32 else: hostWifiRssi.int32
      if rssi < 0:
        result = nimIntToJS(ctx, rssi)
      elif rssi > 0:
        result = jsNull(ctx)
      else:
        undef = true
    of "scenes":
      # The scenes a layout can open side by side: not on every host. A
      # system app (the scene switcher) lists them wherever there are any.
      if not windowSceneListing.isNil:
        result = jsonToJS(ctx, windowSceneListing())
      elif not e.owner.scene.isNil and e.owner.scene.systemApp:
        result = jsonToJS(ctx, listing())
      else:
        undef = true
    of "sound":
      # `{volume, muted, feedback, media}` (docs/audio.md "A scene's API"):
      # the frame's level, and the kind of output each kind of sound goes to.
      when defined(frameosWasm):
        # The page plays (docs/audio.md "The browser"); a runtime nobody
        # plays for (a plane's render) says nothing of it.
        if remoteSoundOn():
          result = jsonToJS(ctx, soundView(e.owner.frameConfig))
        else:
          undef = true
      elif not defined(frameosEmbedded):
        result = jsonToJS(ctx, soundView(e.owner.frameConfig))
      elif defined(frameosEmbedded):
        let view = embeddedSoundView()
        if view.len == 0: undef = true
        else: result = JS_ParseJSON(ctx, view.cstring, view.len.csize_t, "<sound>")
      else:
        undef = true
    of "status":
      # What the frame says of itself where it has no scene to show: a
      # system app's alone (the status screen), its setup hotspot's
      # passphrase among it.
      if not frameStatus.isNil and not e.owner.scene.isNil and e.owner.scene.systemApp:
        result = jsonToJS(ctx, frameStatus())
      else:
        undef = true
    of "arrowless":
      # Its keys are listed and none moves anything (frame_keys.frameHasNoArrows):
      # a list there walks on a press and opens on the hold.
      if frameHasNoArrows(e.owner.frameConfig):
        result = nimBoolToJS(ctx, true)
      else:
        undef = true
    of "framePage":
      # The frame offers its own page here (frame_settings_hooks): not where
      # no host has one, nor while its plane turned it off. The scene list's
      # gear opens it.
      if not frameSettingsRead.isNil and not frameSettingsRead().isNil:
        result = nimBoolToJS(ctx, true)
      else:
        undef = true
    of "inWindow":
      # Drawn in a desktop's window (types.onDesktop): sized like the
      # desktop's apps, not like the whole panel.
      if not onDesktop.isNil and onDesktop():
        result = nimBoolToJS(ctx, true)
      else:
        undef = true
    of "keptOpen":
      # The built-in scenes open beside the scene showing (`builtInsAway`).
      if not windowSceneListing.isNil:
        result = jsonToJS(ctx, %builtInsAway)
      else:
        undef = true
    of "eventMap":
      # The frame's event map (frame.json `eventMap`, docs/events.md "Event
      # map"): what its keys and swipes do whatever scene shows, for a layout
      # that labels the keys beside the glass. Undefined with none (the
      # preview of a scene, a frame never given one).
      let rules = e.owner.frameConfig.eventMap
      if not rules.isNil and rules.kind == JArray:
        result = jsonToJS(ctx, rules)
      else:
        undef = true
    of "theme":
      # The theme of the desktop around the frame's scene (ui/theme.nim), for
      # what an element's `look` cannot reach: an SVG's fill, a mask in the
      # page's color. None, or an empty one, is the app's own look.
      let theme = if themeSource.isNil: nil else: themeSource()
      if not theme.isNil and theme.kind == JObject and theme.len > 0:
        result = jsonToJS(ctx, theme)
      else:
        undef = true
    else:
      undef = true

  if undef:
    result = jsUndefined(ctx)

proc cornerRadiusAt(radius: int, scale: float): int =
  ## A corner radius in panel pixels as an app laid out at `scale` sees it:
  ## none stays none.
  if radius <= 0: 0 else: scaledLength(radius, scale)

when defined(frameosEmbedded):
  template videoPlaysHere(): bool = false
elif defined(frameosWasm):
  proc videoPlaysHere(): bool = remoteVideoOn() and not runsAsEmbedded()
else:
  var videoLooked {.threadvar.}: bool
  var videoFound {.threadvar.}: bool

  proc videoPlaysHere(): bool =
    ## `app.frame.video`: an ffmpeg to play with, looked for once a thread
    ## (a deploy that installs it restarts the runtime).
    if not videoLooked:
      videoLooked = true
      videoFound = videoAvailable()
    videoFound

proc frameShown(e: JsAppEvalEnv): FrameView =
  ## `app.frame`'s plain values for the app in `e` (FrameView).
  let config = e.owner.frameConfig
  let scene = e.owner.scene
  result.built = true
  # A .tsx app at render scale 2 is on a panel half the size (render_scale.nim).
  let scale = e.runtime.jsxScale(e.owner)
  result.width = scaledLength(config.width, scale)
  result.height = scaledLength(config.height, scale)
  # The render scale in effect for the scene, whatever kind of app asks.
  result.scale = effectiveRenderScale(scene, config)
  # A board rendered on its plane is turned by the board: the runtime draws
  # its canvas already turned and keeps 0 itself, and says the board's.
  result.rotate = if boardRotation >= 0: boardRotation else: config.rotate
  result.assetsPath = config.assetsPath
  result.timeZone = config.timeZone
  template flag(f: FrameViewFlag, on: bool, always = true) =
    if on: result.flags.incl f
    if on or always: result.present.incl f
  flag(fvDebug, config.debug)
  # An ESP32-class runtime, or the preview running as one: no storage for
  # assets, a few MB of PSRAM. The OpenAI image app asks for a lighter
  # picture there.
  flag(fvEmbedded, runsAsEmbedded())
  # Whether a change shows as soon as it is drawn (panel_shape.panelIsFast):
  # an app that follows a finger waits for it to lift where it does not.
  # `paper`: whether the panel draws in inks (panel_shape.panelIsPaper), how a
  # scene looks there. `round`: only the circle inside the panel's square
  # shows and takes touches (panel_shape.panelIsRound). `color`: whether it
  # shows colors (utils/asset_colors.panelShowsColor). The frame's panel,
  # never the context's canvas, which onEvent, init() and an async
  # continuation do not have: on an ESP32 they read e-paper on an LCD.
  flag(fvFast, panelIsFast(config.device))
  flag(fvPaper, panelIsPaper(config.device))
  flag(fvRound, panelIsRound(config.device))
  flag(fvColor, panelShowsColor(config.device))
  # `cornerRadius`: how round the glass's corners are, in the app's pixels (0
  # square, and round, which is `round`): what a scene keeps its text and
  # buttons clear of (docs/scene-guide.md "Rounded corners").
  result.corners = cornerRadiusAt(glassCorners(config.device, config.width, config.height), scale)
  if not scene.isNil:
    # A layout's name is the name of the scene it wraps
    # (interpreter.ensureLayoutScene). `systemScene`: a layout around the
    # scene list or the settings, which it may give the whole panel by
    # returning a bare <yield />; `typing`: around a scene with the
    # keyboard on the screen up; `fullScreen`: around a scene that asks for
    # the whole panel (full_screen.nim).
    if scene.shownName.len > 0:
      result.sceneName = scene.shownName
    flag(fvSystemScene, scene.systemScene, false)
    flag(fvTyping, scene.typing, false)
    flag(fvFullScreen, scene.wrapsFullScreen, false)
    if not layoutWrappedSceneId.isNil:
      # A layout's id is the id of the scene it wraps, the one its <yield />
      # shows. `wentBack`: true while that scene is showing because a
      # built-in scene went back to it by itself (its Close, its Cancel, its
      # timeout), not because anyone picked it: a desktop opens no window
      # again for it.
      result.sceneId = layoutWrappedSceneId(scene)
      flag(fvWentBack, sceneWentBackTo.len > 0 and result.sceneId == sceneWentBackTo, false)
  # Something plays frameos.tone() (docs/tones.md): a buzzer, a speaker or
  # the status LED, the browser preview, a board rendered on its plane.
  flag(fvTone, canPlayTones(), false)
  # Whether frameos.video plays here (docs/video.md): a Linux frame with
  # ffmpeg; never an ESP32, the preview or an Android frame without it.
  flag(fvVideo, videoPlaysHere())
  # The scenes a layout can open side by side, and how many of them may run
  # at once where there is a limit (windowLimit): not on every host.
  flag(fvListing, not windowSceneListing.isNil, false)
  if fvListing in result.flags:
    result.windows = windowLimit()

const
  FrameKeys = "width height rotate assetsPath storages timeZone debug embedded scale fast paper color round " &
    "cornerRadius sceneName systemScene typing fullScreen wentBack batteryPercent batteryCharging wifiRssi " &
    "dimmed accelerometer climate tone theme eventMap arrowless inWindow framePage sceneId scenes keptOpen windows status sound video"
    ## Every key `app.frame` can have, in its order, as one text: a string
    ## each was 0.4 KB more of an ESP32's image. test_frameos_api_table.nim
    ## holds docs/frameos-api.json's `frame` to what a view made of it has.
  FrameKeyCount = 38

static: doAssert FrameKeys.count(' ') + 1 == FrameKeyCount

type FrameSlots = set[0 .. FrameKeyCount - 1]

proc slot(key: string): int {.compileTime.} =
  ## A key's place in FrameKeys, found as this compiles: a number written
  ## down was another key's once a key went in before it.
  result = FrameKeys.split(' ').find(key)
  doAssert result >= 0, "no such key of app.frame: " & key

proc slots(keys: string): FrameSlots {.compileTime.} =
  for key in keys.split(' '):
    result.incl slot(key)

const
  FrameAlways = slot("scenes")
    ## The keys before this one are on every frame, undefined where it has
    ## no value for them; the rest only where they have one.
  FrameFlagSlots: array[FrameViewFlag, int] = [slot("debug"), slot("embedded"), slot("fast"), slot("paper"),
    slot("round"), slot("color"), slot("systemScene"), slot("typing"), slot("fullScreen"), slot("wentBack"),
    slot("tone"), slot("video"), slot("scenes")]
    ## Each flag's place in FrameKeys (fvListing: `scenes`).
  FrameLiveSlots = slots("storages batteryPercent batteryCharging wifiRssi dimmed accelerometer climate theme eventMap " &
    "arrowless inWindow framePage")
    ## Read when read (jsGetAppView; `framePage` is the host's every fact,
    ## asked for one yes), and so are `scenes` and `keptOpen` where the frame
    ## lists its scenes, and a system app's `scenes` everywhere.

proc `==`(a, b: FrameView): bool =
  a.built == b.built and a.width == b.width and a.height == b.height and a.rotate == b.rotate and
    a.windows == b.windows and a.corners == b.corners and a.scale == b.scale and a.flags == b.flags and
    a.present == b.present and
    a.assetsPath == b.assetsPath and a.timeZone == b.timeZone and a.sceneName == b.sceneName and
    a.sceneId == b.sceneId

proc same(a, b: JsonNode): bool {.inline.} =
  ## The same node, not an equal one (json's `==` compares contents).
  cast[pointer](a) == cast[pointer](b)

proc moved(view: JsonView, node: JsonNode): bool =
  ## Whether `node` is not what `view` was built from.
  if same(view.node, node):
    if node.isNil or node.kind != JObject:
      return false
    if node.len == view.values.len:
      var i = 0
      for _, value in node.fields:
        if not same(value, view.values[i]):
          break
        inc i
      if i == view.values.len:
        return false
  true

proc show(ctx: ptr JSContext, view: JSValue, key: openArray[char], value: JSValue, live = -1'i32) =
  ## `key` of a view being made is `value` (taken), which no app can
  ## change. With `live` (a View*), it is read when read instead: a getter
  ## that is jsGetAppView(live, key), a function of the runtime's and no
  ## closure of the prelude's.
  let atom = JS_NewAtomLen(ctx, (if key.len > 0: cast[cstring](unsafeAddr key[0]) else: ""), key.len.csize_t)
  if live < 0:
    discard JS_DefinePropertyValue(ctx, view, atom, value, JS_PROP_ENUMERABLE)
  else:
    let name = JS_AtomToString(ctx, atom)
    discard JS_DefinePropertyGetSet(ctx, view, atom, newBoundFunction(ctx, nimIntToJS(ctx, live), name),
      jsUndefined(ctx), JS_PROP_ENUMERABLE)
    JS_FreeValue(ctx, name)
  JS_FreeAtom(ctx, atom)

proc setAppView(runtime: JsAppRuntime, ctx: ptr JSContext, name: cstring, view: JSValue): bool =
  ## `app.<name>` of the app's entry in the prelude's `__frameosApps` set to
  ## `view` (taken). False when the app has no entry (yet), or the view
  ## could not be made (out of memory: the next call tries again).
  if JS_IsException(view) != 0:
    JS_FreeValue(ctx, JS_GetException(ctx))
    return false
  let entry = runtime.appEntry()
  let app = if jsIsObject(entry): JS_GetPropertyStr(ctx, entry, "app") else: jsUndefined(ctx)
  JS_FreeValue(ctx, entry)
  if jsIsObject(app):
    result = JS_SetPropertyStr(ctx, app, name, view) >= 0
  else:
    JS_FreeValue(ctx, view)
  JS_FreeValue(ctx, app)

proc syncAppViews(e: JsAppEvalEnv) =
  ## Before a call into the app in `e`: its `app.config`, `app.state` and
  ## `app.frame` are plain frozen objects (docs/greenfield.md step 2.1), made
  ## when first read (the prelude's getters, jsGetAppMeta) and kept while
  ## what they show stays, so a read in the app is a property read and not
  ## a call into the runtime (~0.12 ms on an ESP32-S3, 0.3 through the Proxy
  ## they were). Here a view made from what moved is let go; one nobody read
  ## costs nothing, which an app's first call (its scene's start) is.
  let runtime = e.runtime
  if runtime.isNil or not runtime.ready or e.owner.isNil or e.ctx.isNil:
    return
  let ctx = e.ctx
  if runtime.configView.built and runtime.configView.moved(e.configJson):
    runtime.configView.built = false
    discard runtime.setAppView(ctx, "__c", jsUndefined(ctx))
  if runtime.stateView.built and runtime.stateView.moved(if e.owner.scene.isNil: nil else: e.owner.scene.state):
    runtime.stateView.built = false
    discard runtime.setAppView(ctx, "__s", jsUndefined(ctx))
  if runtime.frameView.built and not e.owner.frameConfig.isNil and frameShown(e) != runtime.frameView:
    runtime.frameView.built = false
    discard runtime.setAppView(ctx, "__f", jsUndefined(ctx))

proc setBuiltView(e: JsAppEvalEnv, slot: cstring, view: JSValue): bool =
  ## The view just made (taken) is frozen and goes into the app's hidden
  ## `slot`. False when it could not be made whole (out of memory: the next
  ## read tries again).
  let ctx = e.ctx
  if JS_HasException(ctx) != 0 or JS_PreventExtensions(ctx, view) <= 0:
    JS_FreeValue(ctx, view)
    JS_FreeValue(ctx, JS_GetException(ctx))
    return false
  e.runtime.setAppView(ctx, slot, view)

proc buildValuesView(e: JsAppEvalEnv, view: var JsonView, node: JsonNode, slot: cstring, which: int32) =
  ## `app.config` or `app.state` made from `node` into the app's hidden
  ## `slot`, as it is read: a plain value is the property, an object or an
  ## array is converted when it is read and not before (a desktop's windows
  ## and icons were converted, and walked again for the getters, at every
  ## change of its state: 3.5 ms a time on an ESP32-S3).
  let ctx = e.ctx
  let made = JS_NewObject(ctx)
  # What it is made from is kept as it is made (`moved` asks a built view).
  view.node = node
  view.values.setLen(0)
  let links = e.settingsLinks(which)
  if not node.isNil and node.kind == JObject:
    for key, value in node.fields:
      view.values.add value
      if value.isUnset and links.anyIt(it.name == key): continue
      let whole = value.isNil or value.kind notin {JObject, JArray}
      show(ctx, made, key, (if whole: jsonToJS(ctx, value) else: jsUndefined(ctx)), if whole: -1'i32 else: which)
  # An empty field with a `settingsKey` is read when read too: the service key
  # is in no view, and a new one is there at the next read.
  for link in links:
    if node{link.name}.isUnset:
      show(ctx, made, link.name, jsUndefined(ctx), which)
  view.built = setBuiltView(e, slot, made)

proc buildFrameView(e: JsAppEvalEnv) =
  ## `app.frame` made into the app's hidden `__f`, as it is read.
  let ctx = e.ctx
  if e.owner.frameConfig.isNil:
    return
  let shown = frameShown(e)
  # Each key's value by its place in FrameKeys: `has` the keys that are
  # there, `live` those read when read.
  var values: array[FrameKeyCount, JSValue]
  var has: FrameSlots = {0 .. FrameAlways - 1}
  var live = FrameLiveSlots
  for value in values.mitems:
    value = jsUndefined(ctx)
  template put(i: int, value: JSValue) =
    values[i] = value
    has.incl i
  put(slot("width"), nimIntToJS(ctx, shown.width.int32))
  put(slot("height"), nimIntToJS(ctx, shown.height.int32))
  put(slot("rotate"), nimIntToJS(ctx, shown.rotate.int32))
  put(slot("assetsPath"), nimStringToJS(ctx, shown.assetsPath))
  put(slot("timeZone"), nimStringToJS(ctx, shown.timeZone))
  put(slot("scale"), nimFloatToJS(ctx, shown.scale))
  put(slot("cornerRadius"), nimIntToJS(ctx, shown.corners.int32))
  if shown.sceneName.len > 0: put(slot("sceneName"), nimStringToJS(ctx, shown.sceneName))
  if shown.sceneId.len > 0: put(slot("sceneId"), nimStringToJS(ctx, shown.sceneId))
  for f in FrameViewFlag:
    if f in shown.present and f != fvListing:
      put(FrameFlagSlots[f], nimBoolToJS(ctx, f in shown.flags))
  if fvListing in shown.flags:
    live.incl slots("scenes keptOpen")
    if shown.windows > 0: put(slot("windows"), nimIntToJS(ctx, shown.windows.int32))
  elif not e.owner.scene.isNil and e.owner.scene.systemApp:
    live.incl slot("scenes")
  if not frameStatus.isNil and not e.owner.scene.isNil and e.owner.scene.systemApp:
    live.incl slot("status")
  # The frame's sound (docs/audio.md), read when read: a volume key moves it,
  # and in the preview the page's players come and go. Every host has the
  # slot (an ESP32's is `embeddedSoundView`); one with nothing to say answers
  # undefined (`of "sound"`).
  live.incl slot("sound")
  let made = JS_NewObject(ctx)
  var at = 0
  for i in 0 ..< FrameKeyCount:
    var stop = at
    while stop < FrameKeys.len and FrameKeys[stop] != ' ':
      inc stop
    if i in live or i in has:
      show(ctx, made, FrameKeys.toOpenArray(at, stop - 1), values[i], if i in live: ViewFrame else: -1)
    at = stop + 1
  if setBuiltView(e, "__f", made):
    e.runtime.frameView = shown

proc jsGetAppContext(ctx: ptr JSContext, key: JSValue): JSValue {.nimcall.} =
  ## The context values read when read (the prelude's context getters):
  ## its payload (a new copy at each read), `nextSleep` (frameos.setNextSleep moves
  ## it) and the canvas as an image (made only for an app that asks).
  let e = env(ctx)
  if e == nil:
    return jsUndefSentinel(ctx)
  case toNimString(ctx, key)
  of "payload":
    if e.context.payload.isNil:
      return jsNull(ctx)
    return jsonToJS(ctx, e.context.payload)
  of "nextSleep":
    return nimFloatToJS(ctx, e.context.nextSleep)
  of "image":
    if e.context.hasImage and not e.context.image.isNil:
      if e.contextImageJson.isNil:
        # The app may read or draw on the canvas: it holds the background.
        paintPendingBackground(e.context)
        e.contextImageJson = e.runtime.storeTransientImageJson(e.context.image)
      return jsonToJS(ctx, e.contextImageJson)
    return jsUndefSentinel(ctx)
  else:
    return jsUndefSentinel(ctx)

proc contextArgs(ctx: ptr JSContext, e: JsAppEvalEnv, args: var array[17, JSValue]) =
  ## The values of the call in progress for the `context` an app's init /
  ## get / run / onEvent is handed, in the prelude's __frameosContextKeys
  ## order after the key and the name (the payload and nextSleep are its
  ## getters: undefined here). The context is one object the app keeps, and
  ## the prelude sets only what changed: a new object a call was 0.65 ms on
  ## an ESP32-S3.
  let context = e.context
  let hasCanvas = context.hasImage and not context.image.isNil
  # This app draws a round panel's whole canvas: only the circle inside it
  # shows, so the app keeps what matters there (docs/scene-guide.md "Round
  # panels"). False in a window, a split's panel or a layout's hole, which
  # are rooms of their own, and on every other panel.
  let config = e.owner.frameConfig
  let whole = not config.isNil and hasCanvas and
    context.image.width == frameos_apps.renderWidth(config) and
    context.image.height == frameos_apps.renderHeight(config)
  let round = whole and panelIsRound(config.device)
  let target = e.owner.addressedTarget(context)
  let scale = e.runtime.jsxScale(e.owner)
  let aimed = target.width > 0
  args[2] = nimStringToJS(ctx, context.event)
  args[3] = nimBoolToJS(ctx, context.hasImage)
  args[5] = nimIntToJS(ctx, context.loopIndex.int32)
  args[6] = nimStringToJS(ctx, context.loopKey)
  args[8] = nimBoolToJS(ctx, round)
  args[9] = nimBoolToJS(ctx, hasCanvas)
  args[10] = nimIntToJS(ctx, (if hasCanvas: scaledLength(context.image.width, scale) else: 0).int32)
  args[11] = nimIntToJS(ctx, (if hasCanvas: scaledLength(context.image.height, scale) else: 0).int32)
  args[12] = nimIntToJS(ctx, (if aimed: scaledLength(target.width, scale) else: 0).int32)
  args[13] = nimIntToJS(ctx, (if aimed: scaledLength(target.height, scale) else: 0).int32)
  args[14] = nimStringToJS(ctx, if aimed: target.fit else: "")
  # Its scene is drawn again before it is due (scene_rhythm.nim): what a
  # photo app reads to show the photo it showed.
  args[15] = nimBoolToJS(ctx, not e.owner.scene.isNil and e.owner.scene.repainting)
  # The glass's corners, in the app's pixels, where this app draws the panel's
  # whole canvas or a room of it that reaches one of them (a layout's hole, a
  # window: docs/scene-guide.md "Rounded corners"); 0 in a room that reaches
  # none.
  args[16] = nimIntToJS(ctx, (if hasCanvas and not config.isNil:
    cornerRadiusAt(frameos_apps.canvasCorners(config, context.image), scale) else: 0).int32)

proc newJsAppRuntime*(category: string, outputType: string, source: string,
    settingsKeys: seq[string] = @[], sourceName: string = "",
    sources: JsonNode = nil, assetGrant = agOwnFolder): JsAppRuntime =
  ## `sources` is the app's file map (name → contents) that `source` may
  ## import from; `sourceName` names the main module among them.
  when defined(memProbe): memProbe("  NEW JsAppRuntime " & category & " src=" & $source.len & "B")
  let mainName = if sourceName.len > 0: sourceName else: "app.ts"
  return JsAppRuntime(
    category: category,
    outputType: outputType,
    source: source,
    sourceName: mainName,
    sources: sources,
    settingsKeys: settingsKeys,
    assetGrant: assetGrant,
    nextImageId: 0,
    images: initTable[int, Image](),
    transientImageIds: @[],
    ownSleep: -1
  )

type
  DynamicJsApp* = ref object of AppRoot
    configJson*: JsonNode
    runtime*: JsAppRuntime
    events*: JsonNode ## config.json `events`: what its onEvent hears ("*": all of it)
    byteIterFields: seq[string] ## config.json fields with the `byteIter` capability

when not defined(frameosEmbedded):
  # What a control plane carries from one render process to the next
  # (docs/server-rendering.md, "Kept between pulls"): each live app's
  # `frameos.remember` values. A board keeps them until the scene unloads or
  # the chip sleeps; a plane draws every pull in a new process and hands them
  # over (wasm_main's frameos_wasm_kept_state). Off until that runtime turns
  # it on (`keepAppMemoryAcrossProcesses`): a Pi keeps its apps in one
  # process and needs no list of them. Not in the firmware.
  type ParkedAppMemory = tuple[sceneId: string, nodeId: int, memory: JsonNode]
  var
    appMemoryTracked {.threadvar.}: bool
    liveDynamicJsApps {.threadvar.}: seq[DynamicJsApp]
    parkedAppMemory {.threadvar.}: seq[ParkedAppMemory]

  proc keepAppMemoryAcrossProcesses*() =
    ## Track the live apps from now on, so their remembered values can be
    ## handed out (`keptAppMemory`) and put back (`restoreKeptAppMemory`).
    appMemoryTracked = true

  proc appSceneId(app: DynamicJsApp): string =
    if app.scene.isNil: "" else: app.scene.id.string

  proc applyKeptMemory(app: DynamicJsApp, memory: JsonNode) =
    ## Put back what an app of the last process remembered: its whole memory,
    ## as `remember` would have left it. Skipped when it is over the node's
    ## limit; a malformed key or value is left out.
    if app.runtime.isNil or memory.isNil or memory.kind != JObject:
      return
    var kept = initTable[string, string]()
    var bytes = 0
    for key, value in memory:
      if key.len == 0 or value.kind != JString:
        continue
      let text = value.getStr()
      if text.len == 0 or text == "null":
        continue
      kept[key] = text
      bytes += key.len + text.len
    if bytes > JsAppMemoryMaxBytes:
      return
    app.runtime.memory = kept
    app.runtime.memoryBytes = bytes

  proc takeParkedMemory(app: DynamicJsApp) =
    ## A parked entry for this app is applied and gone: each is used once, so
    ## a scene left and entered again in one process starts empty, as on a
    ## board.
    let sceneId = app.appSceneId()
    for i in 0 ..< parkedAppMemory.len:
      if parkedAppMemory[i].sceneId == sceneId and parkedAppMemory[i].nodeId == app.nodeId.int:
        let memory = parkedAppMemory[i].memory
        parkedAppMemory.delete(i)
        app.applyKeptMemory(memory)
        return

  proc trackDynamicJsApp(app: DynamicJsApp) =
    if not appMemoryTracked:
      return
    liveDynamicJsApps.add app
    app.takeParkedMemory()

  proc untrackDynamicJsApp(app: DynamicJsApp) =
    let i = liveDynamicJsApps.find(app)
    if i >= 0:
      liveDynamicJsApps.delete(i)

  proc keptAppMemory*(): JsonNode =
    ## Every live app's remembered values, for the next process:
    ## `[{sceneId, nodeId, memory: {key: <the JSON text remember kept>}}]`,
    ## an app with nothing remembered left out. A layout's apps and a
    ## `<Scene>`'s are live apps too.
    result = newJArray()
    for app in liveDynamicJsApps:
      if app.runtime.isNil or app.runtime.memory.len == 0:
        continue
      var memory = newJObject()
      for key, value in app.runtime.memory:
        memory.put(key, value)
      result.add objectOf({"sceneId": app.appSceneId(), "nodeId": app.nodeId.int, "memory": memory})

  proc restoreKeptAppMemory*(entries: JsonNode): int =
    ## What `keptAppMemory` handed out in the last process: applied to a live
    ## app it names at once, else parked until that app is built
    ## (initDynamicJsApp). How many entries it took; malformed ones are
    ## skipped, and so is an entry over the node's `remember` limit.
    parkedAppMemory.setLen(0)
    if entries.isNil or entries.kind != JArray:
      return 0
    for entry in entries:
      if entry.kind != JObject:
        continue
      let
        sceneId = entry.strAt("sceneId")
        nodeId = entry{"nodeId"}
        memory = entry{"memory"}
      if sceneId.len == 0 or nodeId.isNil or nodeId.kind != JInt or memory.isNil or memory.kind != JObject:
        continue
      parkedAppMemory.add (sceneId: sceneId, nodeId: nodeId.getInt(), memory: memory)
      inc result
    for app in liveDynamicJsApps:
      app.takeParkedMemory()

proc haveSources(runtime: JsAppRuntime) =
  ## The app's files in hand again (a module imported after the app was
  ## compiled): read once more, kept until the next compile lets them go.
  if runtime.sources.isNil and not runtime.reload.isNil:
    runtime.sources = runtime.reload()

proc appFile(runtime: JsAppRuntime, name: string): string =
  ## Contents of one of the app's files, "" when absent.
  runtime.haveSources()
  if runtime.sources.isNil or runtime.sources.kind != JObject:
    return ""
  runtime.sources{name}.getStr("")

proc hasAppFile(sources: JsonNode, name: string): bool =
  not sources.isNil and sources.kind == JObject and sources.hasKey(name) and
    sources[name].kind == JString

const JsAppModuleExtensions = [".ts", ".tsx", ".js", ".jsx", ".json"]

proc resolveAppModule*(sources: JsonNode, name: string): string =
  ## The file an import specifier names, or "" when the app has no such file.
  ## `name` is already joined against the importer (`./util` from app.ts is
  ## `util`; from lib/a.ts it is `lib/util`). Tries the name as written, then
  ## the usual extensions, then the TypeScript convention of spelling
  ## `./util.js` for a file that is really `util.ts`.
  if name.len == 0:
    return ""
  if sources.hasAppFile(name):
    return name
  for ext in JsAppModuleExtensions:
    if sources.hasAppFile(name & ext):
      return name & ext
  if name.endsWith(".js"):
    let stem = name[0 ..< name.len - 3]
    for ext in [".ts", ".tsx"]:
      if sources.hasAppFile(stem & ext):
        return stem & ext
  elif name.endsWith(".jsx"):
    let stem = name[0 ..< name.len - 4]
    if sources.hasAppFile(stem & ".tsx"):
      return stem & ".tsx"
  ""

proc resolveModuleName(runtime: JsAppRuntime, name: string): string =
  ## `resolveAppModule` over this app's files, where the main module counts
  ## as a file too (a helper may import `./app` back; QuickJS then finds the
  ## already-loaded module under that name instead of asking for it again).
  if name == runtime.sourceName:
    return name
  for ext in JsAppModuleExtensions:
    if name & ext == runtime.sourceName:
      return runtime.sourceName
  runtime.haveSources()
  resolveAppModule(runtime.sources, name)

proc joinModulePath*(baseName, name: string): string =
  ## QuickJS's own rule, in Nim: a specifier starting with `.` is taken relative
  ## to the importing module's folder (`./util` in lib/a.ts is lib/util), and
  ## anything else is left as written. A `..` that climbs above the app stays
  ## in the result, so the error can show what was asked for.
  if name.len == 0 or name[0] != '.':
    return name
  var parts: seq[string] = @[]
  let slash = baseName.rfind('/')
  if slash > 0:
    for part in baseName[0 ..< slash].split('/'):
      if part.len > 0:
        parts.add(part)
  for segment in name.split('/'):
    if segment.len == 0 or segment == ".":
      continue
    if segment == ".." and parts.len > 0 and parts[^1] != "..":
      discard parts.pop()
    else:
      parts.add(segment)
  parts.join("/")

proc moduleOwner(ctx: ptr JSContext, moduleName: string): tuple[runtime: JsAppRuntime, file: string] =
  ## The app a module name belongs to, and its file: `#<appKey>/lib/a.ts` in
  ## a scene's context (each app's files apart from the others'), the bare
  ## file name in an interpreter of the app's own (prefix "").
  for runtime in liveJsRuntimes:
    if runtime.js.context == ctx and moduleName.startsWith(runtime.modulePrefix):
      return (runtime, moduleName.substr(runtime.modulePrefix.len))
  (nil, moduleName)

proc jsAppModuleNormalize(ctx: ptr JSContext, baseName: cstring, name: cstring,
                          opaque: pointer): cstring {.cdecl.} =
  ## Canonicalise every specifier to the file it names, so `./counter` and
  ## `./counter.ts` from two importers are one module, evaluated once.
  var canonical = ""
  try:
    let (runtime, base) = moduleOwner(ctx, $baseName)
    canonical = joinModulePath(base, $name)
    if not runtime.isNil:
      let resolved = runtime.resolveModuleName(canonical)
      if resolved.len > 0:
        canonical = resolved
      canonical = runtime.modulePrefix & canonical
  except CatchableError:
    canonical = $name
  js_strdup(ctx, canonical.cstring)

proc rethrowNamingModule(ctx: ptr JSContext, name: string) =
  ## QuickJS's compile and JSON errors carry the location only in `stack`;
  ## the message alone ("expecting '}'") would leave the author guessing
  ## which of the app's files it means. Re-throw with the file and position
  ## in the message, where the app's error log will show it.
  let exception = JS_GetException(ctx)
  defer: JS_FreeValue(ctx, exception)
  var text = toNimString(ctx, exception)
  var location = ""
  if jsIsObject(exception):
    let stackVal = JS_GetPropertyStr(ctx, exception, "stack")
    defer: JS_FreeValue(ctx, stackVal)
    location = toNimString(ctx, stackVal).strip()
    if location.contains('\n'):
      location = location.split('\n')[0].strip()
    if location.startsWith("at "):
      location = location[3 .. ^1]
    if location == "undefined":
      location = ""
  if not text.contains(name):
    text = name & ": " & text
  if location.len > 0 and not text.contains(location):
    text.add(" (" & location & ")")
  discard JS_ThrowSyntaxError(ctx, "%s", text.cstring)

proc jsAppJsonModuleInit(ctx: ptr JSContext, m: ptr JSModuleDef): cint {.cdecl.} =
  ## `import data from './x.json'`: the parsed value is the default export.
  discard JS_SetModuleExport(ctx, m, "default", JS_GetModulePrivateValue(ctx, m))
  0

proc loadAppJsonModule(ctx: ptr JSContext, name: string, text: string): ptr JSModuleDef =
  let parsed = JS_ParseJSON(ctx, text.cstring, text.len.csize_t, name.cstring)
  if JS_IsException(parsed) != 0:
    rethrowNamingModule(ctx, name)
    return nil
  result = JS_NewCModule(ctx, name.cstring, jsAppJsonModuleInit)
  if result == nil:
    JS_FreeValue(ctx, parsed)
    return nil
  discard JS_AddModuleExport(ctx, result, "default")
  discard JS_SetModulePrivateValue(ctx, result, parsed)

proc ownFrameos(runtime: JsAppRuntime, name: string): string
proc graphNamespace(runtime: JsAppRuntime): JSValue
proc jsGraph(ctx: ptr JSContext, args: seq[JSValue]): JSValue {.nimcall.}
  ## js_graph.nim, below.

proc loadAppScriptModule(ctx: ptr JSContext, runtime: JsAppRuntime, name: string): ptr JSModuleDef =
  # Straight from the scene JSON: no transpile, no copy, no source map. Error
  # locations are already in this file's own lines. QuickJS keeps the compiled
  # module in its loaded-modules list, so nothing is tracked here either.
  let moduleName = runtime.modulePrefix & name
  let text = runtime.appFile(name)
  if not runtime.graph.isNil:
    result = compileModule(ctx, runtime.ownFrameos(name) & text, moduleName, quicktsFlagsFor(name))
    if result != nil: return
    JS_FreeValue(ctx, JS_GetException(ctx))
  result = compileModule(ctx, text, moduleName, quicktsFlagsFor(name))
  if result == nil:
    rethrowNamingModule(ctx, moduleName)

proc jsAppModuleLoader(ctx: ptr JSContext, moduleName: cstring, opaque: pointer): ptr JSModuleDef {.cdecl.} =
  ## QuickJS calls this for every `import` the app's modules make. Modules are
  ## the app's own files and nothing else: there is no package registry on a
  ## frame, so a bare specifier fails the same way a missing file does.
  ## nil with an error thrown for what cannot be loaded: one way out.
  var name = $moduleName
  try:
    let (runtime, file) = moduleOwner(ctx, name)
    if runtime.isNil:
      discard JS_ThrowReferenceError(ctx, "could not load module '%s'", name.cstring)
    else:
      name = file
      runtime.haveSources()
      let resolved = resolveAppModule(runtime.sources, name)
      if resolved.len == 0:
        discard JS_ThrowReferenceError(ctx, "%s",
          ("Cannot import '" & name & "': it is not one of this app's files. Import the app's own " &
           "files with a relative path (./helper, ./data.json); npm packages are not available.").cstring)
      elif resolved.endsWith(".json"):
        result = loadAppJsonModule(ctx, runtime.modulePrefix & resolved, runtime.appFile(resolved))
      else:
        result = loadAppScriptModule(ctx, runtime, resolved)
  except CatchableError as error:
    discard JS_ThrowInternalError(ctx, "%s", ("Could not load module '" & name & "': " & error.msg).cstring)

proc storeImageJson(runtime: JsAppRuntime, image: Image): JsonNode =
  if image.isNil:
    return newJNull()
  inc runtime.nextImageId
  runtime.images[runtime.nextImageId] = image
  return objectOf({
    "__frameosType": "imageRef",
    "id": runtime.nextImageId,
    "width": image.width,
    "height": image.height
  })

proc storeTransientImageJson(runtime: JsAppRuntime, image: Image): JsonNode =
  result = runtime.storeImageJson(image)
  if result.kind == JObject:
    runtime.transientImageIds.add(result["id"].getInt())

const
  MaxKeptImages = 8
    ## Pictures an app may keep whatever their size; the oldest goes for a ninth,
  MaxKeptThumbnails = 48
    ## unless they are small: past eight, an app keeps pictures while they hold
  KeptThumbnailPixels = 8 * 480 * 480
    ## no more pixels than eight 480x480 photos, up to 48 of them (a store's or
    ## the Files sample's thumbnails). Memory still decides first
    ## (keptPictureTarget). Off a board the pixels are eight panels' when
    ## that is more (keptPixelBudget): eight pictures of any size are an
    ## app's already, so twelve that are one panel together cost no more (a
    ## split of twelve cached photos, which a graph's cache held).

proc keptPixels(runtime: JsAppRuntime): int =
  for id in runtime.keptImageIds:
    let image = runtime.images.getOrDefault(id)
    if not image.isNil:
      result += image.width * image.height

proc keptHasRoom(runtime: JsAppRuntime, pixels: int): bool =
  let count = runtime.keptImageIds.len + 1
  count <= MaxKeptImages or
    (count <= MaxKeptThumbnails and
      runtime.keptPixels() + pixels <= max(KeptThumbnailPixels, runtime.keptPixelBudget))

proc noteKept(runtime: JsAppRuntime, owner: AppRoot, id: int) =
  ## One more picture the app keeps: the oldest go past what it may keep.
  runtime.keptImageIds.add(id)
  var dropped = 0
  while runtime.keptImageIds.len > MaxKeptImages and
      (runtime.keptImageIds.len > MaxKeptThumbnails or
        runtime.keptPixels() > max(KeptThumbnailPixels, runtime.keptPixelBudget)):
    runtime.images.del(runtime.keptImageIds[0])
    runtime.keptImageIds.delete(0)
    inc dropped
  if dropped > 0:
    frameos_apps.log(owner, objectOf({"event": "js:keptImages", "dropped": dropped,
      "limit": runtime.keptImageIds.len}))

proc storeKeptImageJson(runtime: JsAppRuntime, owner: AppRoot, image: Image): JsonNode =
  result = runtime.storeImageJson(image)
  if result.kind == JObject:
    runtime.noteKept(owner, result["id"].getInt())

const KeptAsMadeBytes = 1024 * 1024
  ## A picture a render made that a device keeps as it is whatever is free
  ## (keepMadeImage); a larger one only while the frame affords as much again.

proc keepMadeImage(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, id: int): bool =
  ## `frameos.keepImage(picture)`: a picture this render made (one a fetch
  ## decoded apart, frameos.picture's, a resize's) becomes one the app keeps,
  ## as a fetch with `keep` makes one, and nothing is copied. What a graph's
  ## node cache held of a node's picture, and by its rules: never the canvas
  ## of the render or a view of it (the next render draws over it), and on a
  ## device one over 1 MiB only while render headroom stays at or above that
  ## with it held (it is allocated already; a canvas-sized picture kept on a
  ## board with no room ran the next render out of memory). True for one
  ## that is kept already.
  if id in runtime.keptImageIds:
    return true
  let at = runtime.transientImageIds.find(id)
  let image = runtime.images.getOrDefault(id, nil)
  if at < 0 or image.isNil or image.width <= 0 or image.height <= 0:
    return false
  # (boxCanvas: the canvas the app took this render, offered or its own.)
  var canvases = @[runtime.boxCanvas]
  if not context.isNil:
    canvases.add [context.image, context.decodeTargetImage]
  for canvas in canvases:
    if not canvas.isNil and image.bufferPointer == canvas.bufferPointer:
      return false
  if runsAsEmbedded() and image.byteSize > KeptAsMadeBytes and
      availableRenderHeadroomBytes() < KeptAsMadeBytes:
    frameos_apps.log(owner, objectOf({"event": "js:keptImages", "refused": "no room",
      "width": image.width, "height": image.height, "headroomBytes": availableRenderHeadroomBytes()}))
    return false
  runtime.transientImageIds.delete(at)
  runtime.noteKept(owner, id)
  true

proc releaseKeptImage(runtime: JsAppRuntime, id: int): bool =
  let at = runtime.keptImageIds.find(id)
  if at < 0:
    return false
  runtime.keptImageIds.delete(at)
  runtime.images.del(id)
  true

proc jsReleaseImage(ctx: ptr JSContext, id: JSValue): JSValue {.nimcall.} =
  ## `frameos.releaseImage(ref)`: a kept picture goes; false for any other.
  ## And `frameos.hasImage(ref)`, which asks with the id negative: whether
  ## that picture is still kept (the oldest go when an app keeps many or
  ## memory is short, keptPictureTarget), and nothing goes. And
  ## `frameos.keepImage(ref)`, which asks with half added to the id: a
  ## picture of this render is kept (keepMadeImage).
  let e = env(ctx)
  if e == nil:
    return nimBoolToJS(ctx, false)
  let asked = toNimFloat(ctx, id)
  let n = asked.int
  if asked != n.float:
    return nimBoolToJS(ctx, n > 0 and e.runtime.keepMadeImage(e.owner, e.context, n))
  if n < 0:
    return nimBoolToJS(ctx, -n in e.runtime.keptImageIds)
  nimBoolToJS(ctx, e.runtime.releaseKeptImage(n))

const MaxCanvases = 4
  ## Canvases an app may draw into at once; a fifth key lets the oldest go.

proc canvasImage(runtime: JsAppRuntime, id: int): Image =
  for canvas in runtime.canvases:
    if canvas.id == id:
      return runtime.images.getOrDefault(id, nil)

proc jsCanvas(ctx: ptr JSContext, key: JSValue, optionsJson: JSValue): JSValue {.nimcall.} =
  ## `frameos.canvas(key, width, height, color)`: the app's canvas called
  ## `key`, made and filled with `color` (white by default) the first time,
  ## or again when the size changed. The same picture every render while
  ## the interpreter lives; `fresh` says it was just made, so the app draws
  ## its record into it again.
  ## One way out (every return is every live local's cleanup written out
  ## again): `made` is what the app gets, null without one.
  let e = env(ctx)
  var made: JsonNode
  if e != nil:
    let name = toNimString(ctx, key)
    let keyed = name.len > 0
    let
      width = if keyed: jsOptionInt(ctx, optionsJson, "width", 0) else: 0
      height = if keyed: jsOptionInt(ctx, optionsJson, "height", 0) else: 0
    if not keyed:
      # No key: the canvas of this render, which the app paints itself and
      # hands back (or leaves under the UI it returns). The background it is
      # owed is painted now; a picture the app places in it is fitted into the
      # panel's range where it is placed, and nothing after (fitPlaced).
      let canvas = e.appCanvas()
      if not canvas.isNil:
        e.context.fitByApp = true
        made = e.runtime.storeTransientImageJson(canvas)
    elif width <= 0 or height <= 0 or width * height > 4096 * 4096:
      frameos_apps.logError(e.owner, "frameos.canvas needs a width and a height")
    else:
      let runtime = e.runtime
      var
        id = 0
        fresh = false
      for canvas in runtime.canvases:
        if canvas.key == name:
          let image = runtime.images.getOrDefault(canvas.id, nil)
          if not image.isNil and image.width == width and image.height == height:
            id = canvas.id
      if id == 0:
        try:
          for i in countdown(runtime.canvases.high, 0):
            if runtime.canvases[i].key == name or
                (runtime.canvases.len >= MaxCanvases and i == 0):
              unregisterCanvas(runtime.images.getOrDefault(runtime.canvases[i].id, nil))
              runtime.images.del(runtime.canvases[i].id)
              runtime.canvases.delete(i)
          let like = pictureFormatLike(e.context)
          # One buffer the size of the canvas, asked for first: on an ESP32 one
          # that does not fit is an out-of-memory abort, not an exception, and
          # four in a row restart the frame. A panel-sized canvas on the
          # reTerminal E1004 (1200x1600 RGB565, 3.84 MB) is more than the board
          # has beside its own (Sketchbook, Touch test, Handwriting notes: the UX
          # bench, 2026-11-27). Without the room the app gets null, which it
          # already draws without (docs/scene-guide.md).
          let bytes = imageBytes(if like.isNil: pfRgbx else: like.format, width, height)
          if not roomForImage(bytes):
            frameos_apps.logError(e.owner, "frameos.canvas: no room for a " & $width & "x" & $height &
              " canvas (" & $bytes & " bytes)")
          else:
            let image = if like.isNil: newImage(width, height) else: newImageLike(like, width, height)
            if not like.isNil:
              image.ditherStores = like.ditherStores
            let color = jsOptionString(ctx, optionsJson, "color")
            image.fill(parseHtmlColor(if color.len > 0: color else: "#ffffff").rgbx)
            inc runtime.nextImageId
            id = runtime.nextImageId
            runtime.images[id] = image
            runtime.canvases.add((name, id))
            discard registerCanvas(image)
            fresh = true
        except CatchableError:
          e.drawingFailed("canvas")
          id = 0
      # No room, or the canvas failed: null for both.
      if id != 0:
        let log = canvasLogOf(runtime.images[id])
        made = objectOf({"__frameosType": "imageRef", "id": id, "width": width, "height": height,
          "canvas": name, "version": (if log.isNil: 0 else: log.version), "fresh": fresh})
  if made.isNil: jsNull(ctx) else: jsonToJS(ctx, made)

type DrawTarget = tuple[base, image: Image, own: bool, x, y: int]

proc drawTarget(e: JsAppEvalEnv, id: int, box: openArray[float32]): DrawTarget {.noinline.} =
  ## What `frameos.draw`, `frameos.clear` and `frameos.text` draw into: a
  ## canvas the app made, or a picture it got this render (fetchImage's,
  ## loadAssetImage's, the canvas of this render) or keeps, `own`: what is
  ## drawn into a kept picture stays in it, as it stayed in the picture a
  ## graph's cache held when a node drew into it.
  ## With a box, that rectangle of it (`image`, at `x`, `y` in `base`): in
  ## the app's pixels for a picture of this render, which is in the panel's,
  ## and in the canvas's own for one the app made.
  result.base = e.runtime.canvasImage(id)
  result.own = result.base.isNil and
    (id in e.runtime.transientImageIds or id in e.runtime.keptImageIds)
  if result.own:
    result.base = e.runtime.images.getOrDefault(id, nil)
  result.image = result.base
  if not result.base.isNil and box[2] > 0 and box[3] > 0:
    (result.image, result.x, result.y) =
      viewAt(result.base, box, if result.own: e.runtime.jsxScale(e.owner) else: 1.0)

proc drewIn(target: DrawTarget; x, y, w, h: int) =
  ## A canvas of the app's own was drawn in: noted for the frames that show it.
  if not target.own:
    registerCanvas(target.base).drew(
      rect((target.x + x).float32, (target.y + y).float32, w.float32, h.float32))

const MaxTextLayouts = 16
  ## Texts an app's `frameos.text` keeps set between renders (utils/text.nim
  ## layoutIn): a screen of labels. One that changes every render takes the
  ## place of the one set longest ago.

# The options of the calls that draw into a picture or make one
# (`frameos.draw`, `clear`, `fade`, `text`, `splitBox`, `picture`,
# `copyImage`, `placeImage`, `qrImage`), read off the object the app wrote,
# by one set of readers: no JavaScript between the app and the native, and
# one word for one thing in every call (`box`, `fit`, `autoFit`, `color`,
# `opacity`).

proc optValue(ctx: ptr JSContext, o: JSValueConst, name: cstring): JSValue {.noinline.} =
  ## `o[name]`; undefined where `o` is no object or reading it threw.
  if not jsIsObject(o):
    return jsUndefined(ctx)
  result = JS_GetPropertyStr(ctx, o, name)
  if JS_IsException(result) != 0:
    JS_FreeValue(ctx, JS_GetException(ctx))
    result = jsUndefined(ctx)

proc jsNumber(ctx: ptr JSContext, v: JSValueConst, default: float32): float32 {.noinline.} =
  ## A number an app worked out: `default` where it said none (undefined,
  ## null), 0 for what is no number, and none so far off that a pixel's
  ## index would not hold it.
  if jsIsUndefined(v) or jsIsNull(v):
    return default
  var f: float64
  if JS_ToFloat64(ctx, addr f, v) != 0:
    JS_FreeValue(ctx, JS_GetException(ctx))
    return 0
  if f == f: clamp(f, -1e6, 1e6).float32 else: 0

proc optNum(ctx: ptr JSContext, o: JSValueConst, name: cstring, default: float32 = 0): float32 {.noinline.} =
  let v = optValue(ctx, o, name)
  result = jsNumber(ctx, v, default)
  JS_FreeValue(ctx, v)

proc valueText(ctx: ptr JSContext, v: JSValueConst): string {.noinline.} =
  ## A value as String() writes it; "" for undefined and null.
  if not (jsIsUndefined(v) or jsIsNull(v)):
    result = toNimString(ctx, v)

proc optStr(ctx: ptr JSContext, o: JSValueConst, name: cstring, default = ""): string {.noinline.} =
  ## `o[name]` as text; `default` where it is none or "".
  let v = optValue(ctx, o, name)
  result = valueText(ctx, v)
  JS_FreeValue(ctx, v)
  if result.len == 0:
    result = default

proc optFlag(ctx: ptr JSContext, o: JSValueConst, name: cstring, default: bool): bool {.noinline.} =
  ## `o[name]` as JavaScript reads a condition; `default` where it is none.
  let v = optValue(ctx, o, name)
  result = if jsIsUndefined(v) or jsIsNull(v): default else: toNimBool(ctx, v)
  JS_FreeValue(ctx, v)

proc optRect(ctx: ptr JSContext, o: JSValueConst, name: cstring, into: var openArray[float32]) {.noinline.} =
  ## `o[name]`, `[x, y, width, height]`, into the first four of `into`:
  ## zeros where it is none.
  let v = optValue(ctx, o, name)
  if jsIsObject(v):
    for i in 0 .. 3:
      let item = JS_GetPropertyUint32(ctx, v, i.uint32)
      into[i] = jsNumber(ctx, item, 0)
      JS_FreeValue(ctx, item)
  JS_FreeValue(ctx, v)

proc refId(ctx: ptr JSContext, v: JSValueConst): int {.noinline.} =
  ## A picture the app holds, by its ref, or by an answer that has it as
  ## `image` (fetchImage's, screenshot's): 0 for none.
  let inner = optValue(ctx, v, "image")
  result = (if jsIsObject(inner): optNum(ctx, inner, "id") else: optNum(ctx, v, "id")).int
  JS_FreeValue(ctx, inner)

type
  NumOption = tuple[name: cstring, default: float32]
  WordOption = tuple[name, default: cstring]

proc readNums(ctx: ptr JSContext, o: JSValueConst, fields: openArray[NumOption], into: var openArray[float32]) {.noinline.} =
  ## The numbers `fields` names off `o`, in their order, each its default
  ## where it is none: one loop for every call, not a reader a field.
  for i, f in fields:
    into[i] = optNum(ctx, o, f.name, f.default)

proc readWords(ctx: ptr JSContext, o: JSValueConst, fields: openArray[WordOption], into: var openArray[string]) {.noinline.} =
  ## The same for text.
  for i, f in fields:
    into[i] = optStr(ctx, o, f.name, $f.default)

type PaintCall = enum
  ## `jsPaint`'s first argument, which the prelude binds: the call.
  pcDraw, pcClear, pcFade, pcText, pcSplitBox, pcPicture, pcCopyImage, pcPlaceImage, pcQrImage

proc paintDraw(e: JsAppEvalEnv, ctx: ptr JSContext, a1, content, o: JSValueConst): JSValue =
  ## `frameos.draw(target, content, {box, autoFit})`: SVG drawn into the
  ## target's pixels, over what is there. `content` is JSX (`<line .../>`,
  ## `<g>`, `<path>`, an `<svg viewBox>`) or SVG markup, in the target's
  ## pixels unless an `<svg>` says otherwise. Only the box it touches is
  ## drawn, and noted for the frames that show a canvas. The target is a
  ## canvas the app made or a picture it got this render or keeps
  ## (fetchImage's, loadAssetImage's, the canvas of this render): a caption
  ## over the photo it returns, drawn where the photo is, which on an ESP32
  ## is the canvas itself. JSX in a `<div>` is a UI, laid out over the whole
  ## picture (ui/layout.nim): what it draws and no more, its handlers
  ## nothing. With a box the content is drawn in that rectangle as it would
  ## be in a picture of its size, and `autoFit` (false by default: what is
  ## drawn is left as drawn) fits what was drawn into the panel's range
  ## (fitPlaced).
  var r: array[4, float32]
  optRect(ctx, o, "box", r)
  let target = e.drawTarget(refId(ctx, a1), r)
  let image = target.image
  if image.isNil:
    return nimBoolToJS(ctx, false)
  try:
    let size = [("width", $image.width), ("height", $image.height)]
    var node: SvgNode
    var asUi = false # a UI, drawn as its display list
    if not jsIsObject(content):
      let markup = valueText(ctx, content)
      node = svgRoot(if markup.strip().startsWith("<svg"): markup
        else: "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" & $image.width &
          "\" height=\"" & $image.height & "\">" & markup & "</svg>")
    else:
      node = jsxDrawing(ctx, content, addr e.runtime.images)
      if node.tag == "div":
        # A UI (a photo's caption): laid out over the whole picture as the
        # app's own UI is over the canvas, in the app's pixels (the render
        # scale's share of a picture of its own, which is in the panel's),
        # and drawn as the display list that makes, where it paints.
        let
          scale = if target.own: e.runtime.jsxScale(e.owner) else: 1.0
          list = layoutUi(node, scaledLength(image.width, scale), scaledLength(image.height, scale))
          painted = list.paintedBounds(image.width, image.height)
          x0 = clamp(floor(painted.x).int, 0, image.width)
          y0 = clamp(floor(painted.y).int, 0, image.height)
          x1 = clamp(ceil(painted.x + painted.w).int, 0, image.width)
          y1 = clamp(ceil(painted.y + painted.h).int, 0, image.height)
        asUi = true
        if x1 > x0 and y1 > y0:
          var placed: Placed
          list.renderInto(image.view(x0, y0, x1 - x0, y1 - y0), x0, y0, placed, image.width, image.height)
          target.drewIn(x0, y0, x1 - x0, y1 - y0)
          if target.own and optFlag(ctx, o, "autoFit", false):
            e.fitPlaced(image)
      elif node.tag != "svg":
        node = SvgNode(tag: "svg", attrs: @size, children: @[node])
    if not asUi:
      if node.attr("viewBox").len == 0 and node.attr("width").len == 0:
        for (name, value) in size:
          node.setAttr(name, value)
      let
        drawn = parseSvg(node, image.width, image.height, lateData = true) # drawn once, below
        nothing = parseSvg(SvgNode(tag: "svg", attrs: @size), image.width, image.height)
        box = damage(nothing, drawn, image.width, image.height)
      if box.w > 0 and box.h > 0:
        if box.full or (box.w == image.width and box.h == image.height):
          drawn.renderInto(image)
        else:
          drawn.renderInto(image.view(box.x, box.y, box.w, box.h), box.x, box.y)
        target.drewIn(box.x, box.y, box.w, box.h)
        if target.own and optFlag(ctx, o, "autoFit", false):
          e.fitPlaced(image)
    # Drawn, or nothing of it to draw: true, and one way out for both.
    result = nimBoolToJS(ctx, true)
  except CatchableError:
    e.drawingFailed("draw")
    result = nimBoolToJS(ctx, false)

proc paintText(e: JsAppEvalEnv, ctx: ptr JSContext, a1, a2: JSValueConst): JSValue =
  ## `frameos.text(target, {text, box, ...})`: text drawn into a target (the
  ## canvas of this render, a canvas or picture the app made) or a box of it,
  ## as the Text app draws it (utils/text.nim drawTextIn, which is the app's
  ## run): set into the box by its position, padding and overflow, with the
  ## line around its letters, its sizes larger by the render scale. No UI is
  ## laid out and nothing is rasterized from SVG, which is what a line of
  ## text costs on an ESP32 otherwise. With the options alone
  ## (`frameos.text({...})`), the text as a picture of this render of its
  ## own, cropped to its letters, set as it would be in a room as large as
  ## the box (the canvas of this render without one): what the Text app
  ## answers as a value (utils/text.nim textPicture).
  let made = jsIsUndefined(a2)
  let o = if made: a1 else: a2
  var b: array[4, float32]
  optRect(ctx, o, "box", b)
  var target: DrawTarget
  if made:
    target.own = true
  else:
    target = e.drawTarget(refId(ctx, a1), b)
    if target.image.isNil:
      return nimBoolToJS(ctx, false)
  let image = target.image
  try:
    let config = e.owner.frameConfig
    const
      Words: array[8, WordOption] = [("text".cstring, "".cstring), ("richText", "disabled"), ("position", "center"),
        ("vAlign", "middle"), ("font", ""), ("fontColor", "#ffffff"), ("borderColor", "#000000"),
        ("overflow", "fit-bounds")]
      Nums: array[5, NumOption] = [("offsetX".cstring, 0'f32), ("offsetY", 0), ("padding", 10), ("fontSize", 32),
        ("borderWidth", 2)]
    var
      w: array[8, string]
      n: array[5, float32]
    readWords(ctx, o, Words, w)
    readNums(ctx, o, Nums, n)
    let opts = TextRenderOptions(
      text: w[0], richTextMode: w[1], position: w[2], vAlign: w[3], padding: n[2], font: w[4],
      fontColor: parseHtmlColor(w[5]), fontSize: n[3], borderColor: parseHtmlColor(w[6]), borderWidth: n[4].int,
      overflow: w[7], assetsPath: config.assetsPath,
      # A canvas the app made is in its own pixels, as its boxes are.
      scale: if target.own: nodeRenderScale(e.owner.scene, config) else: 1.0)
    let
      offsetX = n[0]
      offsetY = n[1]
    if image.isNil:
      let scale = e.runtime.jsxScale(e.owner)
      let size = e.roomSize(b[2] * scale + 0.5, b[3] * scale + 0.5)
      result = jsonToJS(ctx, e.runtime.storeTransientImageJson(e.runtime.textLayouts.textPicture(opts,
        size.w, size.h, offsetX, offsetY, MaxTextLayouts)))
    else:
      # A round panel's whole canvas: the text keeps inside the circle, as the
      # Text app's does (not in a box, which is a room of its own); on glass
      # with rounded corners, clear of them, on the canvas or a room of it that
      # reaches them (apps.canvasCorners, as the Text app).
      let whole = target.own and image.width == config.renderWidth() and image.height == config.renderHeight()
      let round = whole and panelIsRound(config.device)
      let corners = if target.own: frameos_apps.canvasCorners(config, image) else: 0
      if not e.runtime.textLayouts.drawTextIn(image, opts, offsetX, offsetY, round, MaxTextLayouts, corners).isNil:
        target.drewIn(0, 0, image.width, image.height)
      result = nimBoolToJS(ctx, true)
  except CatchableError:
    e.drawingFailed("text")
    result = nimBoolToJS(ctx, false)

proc paintSplitBox(e: JsAppEvalEnv, ctx: ptr JSContext, o: JSValueConst): JSValue =
  ## `frameos.splitBox({box, rows, columns, gap, margin, widthRatios,
  ## heightRatios})`: the cells of a grid over the canvas of this render, or
  ## over a box of it, as the Split app cuts them (utils/split_cells.nim,
  ## which is the app's): `[x, y, width, height]` each, row by row, in the
  ## app's pixels, each a whole number of the panel's. null for a grid that
  ## is none.
  var b: array[4, float32]
  optRect(ctx, o, "box", b)
  let
    scale = e.runtime.jsxScale(e.owner)
    grid = block:
      const Words: array[4, WordOption] = [("gap".cstring, "".cstring), ("margin", ""), ("widthRatios", ""),
        ("heightRatios", "")]
      var w: array[4, string]
      readWords(ctx, o, Words, w)
      SplitGrid(rows: optNum(ctx, o, "rows", 1).int, columns: optNum(ctx, o, "columns", 1).int,
        gap: w[0], margin: w[1], widthRatios: w[2], heightRatios: w[3])
    boxed = b[2] > 0 and b[3] > 0
    left = if boxed: int(b[0] * scale + 0.5) else: 0
    top = if boxed: int(b[1] * scale + 0.5) else: 0
    width = if boxed: int(b[2] * scale + 0.5) else: e.owner.contextImageWidth(e.context)
    height = if boxed: int(b[3] * scale + 0.5) else: e.owner.contextImageHeight(e.context)
  if grid.rows <= 0 or grid.columns <= 0 or grid.rows * grid.columns > 1024 or width <= 0 or height <= 0:
    return jsNull(ctx)
  try:
    var cells = newJArray()
    for cell in splitCells(width, height, grid, nodeRenderScale(e.owner.scene, e.owner.frameConfig)):
      cells.add %*[(left + cell.x).float / scale, (top + cell.y).float / scale, cell.w.float / scale,
        cell.h.float / scale]
    result = jsonToJS(ctx, cells)
  except CatchableError:
    e.drawingFailed("splitBox")
    result = jsNull(ctx)

proc paintPlaceImage(e: JsAppEvalEnv, ctx: ptr JSContext, a1, picture, o: JSValueConst): JSValue =
  ## `frameos.placeImage(target, picture, {part, box, fit, offsetX, offsetY,
  ## blend, autoFit})`: a picture the app holds drawn into `target` (a
  ## picture of the app's own, a canvas it made), or into the canvas of this
  ## render where the target is null. Without a `fit`, its rectangle `part`
  ## (the picture's pixels; the whole picture without one) stretched over the
  ## rectangle `box` of the target (the app's pixels; all of it without one):
  ## what render/zoomPan did with a picture a node kept, a view that moves
  ## over a photo frame after frame, nothing decoded, no second picture, the
  ## rows resampled on both cores of an ESP32 (utils/resample.nim). With one,
  ## it is placed in the box as the Render Image app places it
  ## (utils/place_image.nim, which is the app's): cover, contain, stretch,
  ## center, a corner or a side, tiled, moved by the offsets, under a blend
  ## mode. Either way it is fitted into the panel's range where it landed
  ## (`autoFit: false` leaves it as drawn: a picture made to be placed
  ## again, which is fitted there, and the view the Zoom & Pan app drew).
  ## `pixelated` (without a fit) takes each pixel of the box from the one
  ## pixel of the part under its centre, unmixed: pixel art and a skin's
  ## sprites enlarged by a whole number stay sharp blocks.
  ## The target comes back (the canvas of this render as the app's picture,
  ## as a boxed fetch gives it); null with no such picture, no target, or the
  ## target itself for a picture.
  let source = e.runtime.images.getOrDefault(refId(ctx, picture), nil)
  if source.isNil:
    return jsNull(ctx)
  var r: array[8, float32] # part, box
  optRect(ctx, o, "part", r)
  optRect(ctx, o, "box", r.toOpenArray(4, 7))
  let given = not (jsIsUndefined(a1) or jsIsNull(a1))
  var target: DrawTarget
  if given:
    target = e.drawTarget(refId(ctx, a1), r.toOpenArray(4, 7))
  else:
    target.base = e.appCanvas()
    target.image =
      if not target.base.isNil and r[6] > 0 and r[7] > 0: e.boxView(target.base, [r[4], r[5], r[6], r[7]])
      else: target.base
  let into = target.image
  if into.isNil or target.base.bufferPointer == source.bufferPointer:
    return jsNull(ctx)
  const
    Words: array[2, WordOption] = [("fit".cstring, "".cstring), ("blend", "")]
    Nums: array[2, NumOption] = [("offsetX".cstring, 0'f32), ("offsetY", 0)]
  var
    w: array[2, string]
    n: array[2, float32]
  readWords(ctx, o, Words, w)
  readNums(ctx, o, Nums, n)
  let autoFit = optFlag(ctx, o, "autoFit", true)
  let pixelated = optFlag(ctx, o, "pixelated", false)
  var failed = false
  if w[0].len > 0:
    try:
      if not given:
        e.context.fitByApp = true
      let blend = blendOf(w[1])
      if not autoFit: scaleAndDrawImage(into, source, w[0], n[0].int, n[1].int, blend)
      else: placeImage(into, source, e.owner.scene, w[0], n[0].int, n[1].int, blend)
    except CatchableError:
      e.drawingFailed("placeImage")
      failed = true
  else:
    if r[2] <= 0 or r[3] <= 0:
      r[0] = 0
      r[1] = 0
      r[2] = source.width.float32
      r[3] = source.height.float32
    drawRectBilinear(into, source, r[0].float, r[1].float, r[2].float, r[3].float, pixelated)
    if not given and autoFit and not isImageGraded(source): e.fitPlaced(into, source = source)
  if failed:
    jsNull(ctx)
  elif given:
    target.drewIn(0, 0, into.width, into.height)
    JS_DupValue(ctx, a1)
  else:
    jsonToJS(ctx, e.runtime.storeTransientImageJson(target.base))

proc paintPicture(e: JsAppEvalEnv, ctx: ptr JSContext, call: PaintCall, a1, a2: JSValueConst): JSValue =
  ## `frameos.picture({width, height, color, opacity})`: a picture of this
  ## render for the app to draw into (frameos.text, clear, fade, draw,
  ## placeImage) and place or return, as the New image app makes it
  ## (utils/image.nim filledImage, which is the app's): clear without a
  ## color, as large as the canvas of this render without a size, gone with
  ## the render unless it is what the app returns. And
  ## `frameos.copyImage(picture, {rotate, opacity})`: a copy of a picture the
  ## app holds, turned about its middle (the Rotate image app's
  ## rotatedImage) and made clearer (the Opacity app's).
  try:
    var image: Image
    var none = false # no such picture to copy
    if call == pcCopyImage:
      let source = e.runtime.images.getOrDefault(refId(ctx, a1), nil)
      if source.isNil:
        none = true
      else:
        const Nums: array[2, NumOption] = [("rotate".cstring, 0'f32), ("opacity", 1)]
        var n: array[2, float32]
        readNums(ctx, a2, Nums, n)
        image = if n[0] != 0: rotatedImage(source, n[0]) else: source.copy()
        if n[1] != 1:
          applyOpacity(image, n[1])
    else:
      # No color is one at no opacity: a clear picture.
      const Nums: array[3, NumOption] = [("width".cstring, 0'f32), ("height", 0), ("opacity", 1)]
      var n: array[3, float32]
      readNums(ctx, a1, Nums, n)
      let
        color = optStr(ctx, a1, "color")
        size = e.roomSize(n[0], n[1])
      image = filledImage(size.w, size.h, parseHtmlColor(if color.len > 0: color else: "#000"),
        if color.len > 0: n[2] else: 0)
    result = if none: jsNull(ctx) else: jsonToJS(ctx, e.runtime.storeTransientImageJson(image))
  except CatchableError:
    e.drawingFailed(if call == pcCopyImage: "copyImage" else: "picture")
    result = jsNull(ctx)

proc paintQrImage(e: JsAppEvalEnv, ctx: ptr JSContext, text, o: JSValueConst): JSValue =
  ## `frameos.qrImage(text, {size, module, padding, color, background,
  ## finderRadius, moduleRadius, moduleGap, link, keep})`: a QR code as a
  ## picture of this render, as the QR Code app makes it (utils/image.nim
  ## qrPicture, which is the app's): whole pixels a module, a quiet zone, two
  ## colors, the finder patterns and the modules rounded and spaced. `size`
  ## is its side in the panel's pixels as the app worked it out (truncated
  ## here, as the app truncated its own), else `module` the pixels of one
  ## module (4 without either). `link` "control" or "image", in place of the
  ## text: the frame's own control page or picture, its address with the
  ## access key it takes (utils/url.nim frameLink), drawn and never handed
  ## to the app as text. `keep`: kept for later renders, as a photo is.
  try:
    const
      Words: array[3, WordOption] = [("link".cstring, "".cstring), ("color", "#000000"), ("background", "#ffffff")]
      Nums: array[6, NumOption] = [("size".cstring, 0'f32), ("module", 0), ("padding", 1), ("finderRadius", 0),
        ("moduleRadius", 0), ("moduleGap", 0)]
    var
      w: array[3, string]
      n: array[6, float32]
    readWords(ctx, o, Words, w)
    readNums(ctx, o, Nums, n)
    let
      code =
        if w[0] == "control" or w[0] == "image": frameLink(e.owner.frameConfig, w[0] == "control", primaryIpAddress())
        else: valueText(ctx, text)
      image = qrPicture(code, if n[0] != 0: n[0] elif n[1] != 0: n[1] else: 4, n[0] == 0, n[2].int,
        parseHtmlColor(w[1]), parseHtmlColor(w[2]), n[3], n[4], n[5])
    result = jsonToJS(ctx,
      if optFlag(ctx, o, "keep", false): e.runtime.storeKeptImageJson(e.owner, image)
      else: e.runtime.storeTransientImageJson(image))
  except CatchableError:
    e.drawingFailed("qrImage")
    result = jsNull(ctx)

{.push boundChecks: off, rangeChecks: off.} # each index read after its length; `n` checked by hand
proc jsPaint(ctx: ptr JSContext, args: seq[JSValue]): JSValue {.nimcall.} =
  ## Every call that draws into a picture or makes one, as one native: the
  ## prelude binds the call (PaintCall) and the app's arguments follow as it
  ## wrote them, the options object read here (optNum, optStr, optRect).
  ## A target comes first wherever there is one: `draw(target, content,
  ## options)`, `clear(target, options or a color)`, `fade(target, options)`,
  ## `text(target, options)` (or `text(options)`, a picture of its own),
  ## `placeImage(target or null, picture, options)`; then the makers,
  ## `splitBox(options)`, `picture(options)`, `copyImage(picture, options)`,
  ## `qrImage(text, options)`.
  let
    e = env(ctx)
    undefinedValue = jsUndefined(ctx)
    a1 = if args.len > 1: args[1] else: undefinedValue
    a2 = if args.len > 2: args[2] else: undefinedValue
    a3 = if args.len > 3: args[3] else: undefinedValue
    n = if args.len > 0: jsNumber(ctx, args[0], -1).int else: -1
  if n < 0 or n > PaintCall.high.int:
    return jsNull(ctx)
  let call = PaintCall(n)
  if e == nil:
    return if call in {pcDraw, pcClear, pcFade, pcText}: nimBoolToJS(ctx, false) else: jsNull(ctx)
  case call
  of pcDraw: e.paintDraw(ctx, a1, a2, a3)
  of pcClear, pcFade:
    # `clear(target, color)` as it was released, or `clear(target, {color,
    # box})`; `fade(target, {opacity, box})`: what is there made that much
    # clearer, as the Opacity app does to the picture it runs on.
    var b: array[4, float32]
    optRect(ctx, a2, "box", b)
    let target = e.drawTarget(refId(ctx, a1), b)
    if target.image.isNil:
      return nimBoolToJS(ctx, false)
    try:
      if call == pcFade:
        applyOpacity(target.image, optNum(ctx, a2, "opacity", 1))
      else:
        let color = if jsIsObject(a2): optStr(ctx, a2, "color") else: valueText(ctx, a2)
        target.image.fill(parseHtmlColor(if color.len > 0: color else: "#ffffff").rgbx)
      target.drewIn(0, 0, target.image.width, target.image.height)
      nimBoolToJS(ctx, true)
    except CatchableError:
      e.drawingFailed(if call == pcFade: "fade" else: "clear")
      nimBoolToJS(ctx, false)
  of pcText: e.paintText(ctx, a1, a2)
  of pcSplitBox: e.paintSplitBox(ctx, a1)
  of pcPicture, pcCopyImage: e.paintPicture(ctx, call, a1, a2)
  of pcPlaceImage: e.paintPlaceImage(ctx, a1, a2, a3)
  of pcQrImage: e.paintQrImage(ctx, a1, a2)
{.pop.}

include frameos/js_runtime/js_video

var typedArrayFirstClass = 0'u32
  ## The class id of a Uint8ClampedArray, the first typed array class: one
  ## less it is an ArrayKind (QuickJS keeps them in JSTypedArrayEnum's order).

proc jsElements(ctx: ptr JSContext, value: JSValueConst, elements: var Elements): bool =
  ## A typed array in place, by kind.
  if typedArrayFirstClass == 0:
    var zero = JS_NewInt32(ctx, 0)
    let probe = JS_NewTypedArray(ctx, 1, addr zero, 0)
    typedArrayFirstClass = JS_GetClassID(probe)
    JS_FreeValue(ctx, probe)
  let (bytes, byteLen) = jsBytes(ctx, value)
  if bytes.isNil:
    return false
  let offset = JS_GetClassID(value).int - typedArrayFirstClass.int
  let kind = if offset >= 0 and offset <= ord(high(ArrayKind)): ArrayKind(offset) else: akUint8
  if not kind.supported:
    return false
  let size = case kind
    of akInt16, akUint16: 2
    of akInt32, akUint32, akFloat32: 4
    else: 1
  elements = Elements(data: bytes, length: byteLen div size, kind: kind)
  true

proc jsArgInt(ctx: ptr JSContext, value: JSValueConst, default: int): int =
  ## A whole number argument; `default` for anything else (NaN, a string).
  if not jsIsNumber(value):
    return default
  let number = toNimFloat(ctx, value)
  if number != number or abs(number) > 1e9: default else: number.int

proc jsTypedOps(ctx: ptr JSContext, args: seq[JSValue]): JSValue {.nimcall.} =
  ## `frameos.ops`: map, add, sub, mul and convolve over whole typed arrays
  ## (typed_ops.nim). False, logged, for arrays it cannot take or a range
  ## past their ends.
  let e = env(ctx)
  template refuse(): untyped =
    if e != nil:
      frameos_apps.logError(e.owner, "frameos.ops: arrays it cannot take (BigInt, Float16, Float64) or a range past their end")
    return nimBoolToJS(ctx, false)
  if args.len < 6:
    refuse()
  let op = jsArgInt(ctx, args[0], -1)
  # An array's bytes are a pointer into the JS heap, good only until the
  # scene's code runs again: it can detach the buffer or resize it. So what
  # can run it is read first (a kernel's elements may be getters, or a
  # proxy's), the arrays are taken after, and from there to the loops nothing
  # calls into JavaScript (a number is read as one, never converted).
  var kernel: array[9, int32]
  if op == 4:
    for k in 0 ..< 9:
      let v = JS_GetPropertyUint32(ctx, args[4], k.uint32)
      kernel[k] = int32(clamp(jsArgInt(ctx, v, 0), -65536, 65536))
      JS_FreeValue(ctx, v)
  var dst, a: Elements
  if not jsElements(ctx, args[1], dst) or not jsElements(ctx, args[2], a):
    refuse()
  if op == 4:
    let width = jsArgInt(ctx, args[3], 0)
    let shift = clamp(jsArgInt(ctx, args[5], 0), 0, 31)
    if width < 3 or a.length < width * 3 or dst.length < a.length:
      refuse()
    convolve3x3(dst, a, width, a.length div width, kernel, shift)
    return nimBoolToJS(ctx, true)
  let start = max(0, jsArgInt(ctx, args[4], 0))
  let requested = jsArgInt(ctx, args[5], -1)
  var finish = if requested < 0: min(dst.length, a.length) else: requested
  if op == 0:
    var table: Elements
    if not jsElements(ctx, args[3], table) or finish > dst.length or finish > a.length:
      refuse()
    mapTable(dst, a, table, start, finish)
    return nimBoolToJS(ctx, true)
  var b: Operand
  if jsIsNumber(args[3]):
    b = Operand(isArray: false, value: float32(toNimFloat(ctx, args[3])))
  else:
    b.isArray = true
    if not jsElements(ctx, args[3], b.elements):
      refuse()
    if requested < 0:
      finish = min(finish, b.elements.length)
    if finish > b.elements.length:
      refuse()
  if finish > dst.length or finish > a.length or op < 1 or op > 3:
    refuse()
  arith(Arith(op - 1), dst, a, b, start, finish)
  nimBoolToJS(ctx, true)

proc clearTransientImages(runtime: JsAppRuntime) =
  for id in runtime.transientImageIds:
    if runtime.images.hasKey(id):
      runtime.images.del(id)
  runtime.transientImageIds.setLen(0)
  runtime.boxCanvas = nil

proc imageRefId(node: JsonNode): Option[int] =
  if node.isNil or node.kind != JObject:
    return none(int)
  if node.strAt("__frameosType") != "imageRef":
    return none(int)
  if not node.hasKey("id") or node["id"].kind != JInt:
    return none(int)
  return some(node["id"].getInt())

proc releaseReplacedImageRef(runtime: JsAppRuntime, oldNode: JsonNode, newNode: JsonNode) =
  let oldId = imageRefId(oldNode)
  if oldId.isNone:
    return
  let newId = imageRefId(newNode)
  if newId.isSome and newId.get() == oldId.get():
    return
  if runtime.images.hasKey(oldId.get()):
    runtime.images.del(oldId.get())

proc jsAppValueToJson(runtime: JsAppRuntime, value: Value): JsonNode =
  case value.kind
  of fkString, fkText:
    return %* value.s
  of fkSpool:
    # Same as valueToJS: a JS app is opaque, so the bytes materialize on the
    # way in.
    return %* value.sp.materialize()
  of fkFloat:
    return %* value.f
  of fkInteger:
    return %* value.i
  of fkBoolean:
    return %* value.b
  of fkColor:
    return %* value.col.toHtmlHex
  of fkJson:
    return value.j
  of fkImage:
    return runtime.storeImageJson(value.img)
  of fkNode:
    return %* value.nId.int
  of fkScene:
    return %* value.sId.string
  of fkNone:
    # A spooled image is a cache-internal tier; the interpreter materializes
    # it to fkImage before any app — JS included — can see the value.
    return newJNull()

const JsAppSourceNames = ["app.ts", "app.js", "app.tsx", "app.jsx"]

proc jsAppSourceNameFromSources*(sources: JsonNode): string =
  ## Which of the candidate files the source came from. The extension decides
  ## whether the JSX pass runs at all: TypeScript itself only treats `<x>` as
  ## JSX in .tsx/.jsx — in a .ts file it is a type assertion. Running the JSX
  ## walk there is both wasted work (about half of a transform: 12 ms of the
  ## 24 ms a 36 KB app takes on a host, and it is the slowest stage on an
  ## ESP32) and the wrong reading of the syntax.
  if sources.isNil or sources.kind != JObject:
    return ""
  for filename in JsAppSourceNames:
    if sources.hasKey(filename) and sources[filename].kind == JString:
      return filename
  return ""

proc jsAppSourceFromSources*(sources: JsonNode): string =
  let name = jsAppSourceNameFromSources(sources)
  if name.len > 0: sources[name].getStr() else: ""

proc hasJsAppSource*(sources: JsonNode): bool =
  ## Whether the app has a main module, its text not copied to find out.
  let name = jsAppSourceNameFromSources(sources)
  name.len > 0 and sources[name].str.len > 0

proc outputTypeFromConfig(config: JsonNode): string =
  if config.isNil or config.kind != JObject:
    return ""
  if config.strAt("category").toLowerAscii() == "render":
    return "image"
  let output = config{"output"}
  if not output.isNil and output.kind == JArray and output.len > 0:
    return output[0].strAt("type")
  return ""

proc runtimeConfigFromNode(config: JsonNode, nodeConfig: JsonNode): JsonNode =
  result = %*{}
  var fieldTypes = initTable[string, string]()
  let fields = config{"fields"}
  if not fields.isNil and fields.kind == JArray:
    for field in fields.items:
      if field.kind != JObject:
        continue
      let name = field.strAt("name")
      let fieldType = field.strAt("type")
      if name.len == 0:
        continue
      # One name may be declared more than once, each behind its own showIf
      # (openaiImage's `size` per model). The first declaration supplies the
      # default, as it does for a Nim app's loader and the editor's typings.
      if fieldTypes.hasKey(name) or result.hasKey(name):
        continue
      if fieldType.len > 0:
        fieldTypes[name] = fieldType
      if field.hasKey("value"):
        result.put(name, if fieldType.len > 0: typedJson(field["value"], fieldType) else: field["value"])

  if not nodeConfig.isNil and nodeConfig.kind == JObject:
    for key, value in nodeConfig.pairs:
      result.put(key, if fieldTypes.hasKey(key): typedJson(value, fieldTypes[key]) else: value)

proc configFromSources*(sources: JsonNode): JsonNode =
  ## The app's config.json, when it is one: strict JSON and an object
  ## (utils/strict_json.nim). Anything else is no config, so it asks for
  ## nothing: what this reads is what a control plane's `JSON.parse` read
  ## when it showed the owner what the app asks for.
  if not sources.isNil and sources.kind == JObject and sources.hasKey("config.json"):
    result = strictJsonObject(sources["config.json"].getStr())
  if result.isNil:
    result = newJObject()

proc settingsKeysFromConfig*(config: JsonNode): seq[string] =
  ## config.json `settings`: the settings namespaces the app reads.
  let settingsNode = config{"settings"}
  if not settingsNode.isNil and settingsNode.kind == JArray:
    for key in settingsNode.items:
      if key.kind == JString and key.getStr().len > 0:
        result.add(key.getStr())

proc grantsFromConfig*(config: JsonNode): tuple[assets: JsAssetGrant, frame, code, store, microphone: bool] =
  ## config.json `permissions`: exactly what the app asks for. No list, or a
  ## value that is not one, asks for nothing. "frame" is `frameos.frame`,
  ## "code" `frameos.code`, "store" `frameos.storeAction`, "microphone"
  ## `frameos.record`.
  ## One pass for them all: a second walk of the list cost 0.5 KB of ESP32 flash.
  result.assets = agOwnFolder
  let declared = config{"permissions"}
  if not declared.isNil and declared.kind == JArray:
    for item in declared.elems:
      case item.getStr()
      of "assets-write": result.assets = agReadWrite
      of "assets", "files": result.assets = max(result.assets, agRead)
      of "frame": result.frame = true
      of "code": result.code = true
      of "store": result.store = true
      of "microphone": result.microphone = true
      else: discard

template assetGrantFromConfig*(config: JsonNode): JsAssetGrant = grantsFromConfig(config).assets
when not defined(frameosEmbedded):
  proc filesGrantFromConfig*(config: JsonNode): bool =
    ## config.json `permissions` has "files": a folder anywhere on the frame
    ## listed, its pictures loaded (anyFolderPath). Never read on an ESP32.
    let declared = config{"permissions"}
    if not declared.isNil and declared.kind == JArray:
      for item in declared.elems:
        if item.getStr() == "files":
          return true
template frameGrantFromConfig*(config: JsonNode): bool = grantsFromConfig(config).frame
template codeGrantFromConfig*(config: JsonNode): bool = grantsFromConfig(config).code
template storeGrantFromConfig*(config: JsonNode): bool = grantsFromConfig(config).store
template microphoneGrantFromConfig*(config: JsonNode): bool = grantsFromConfig(config).microphone

proc initDynamicJsApp*(keyword: string, node: DiagramNode, scene: FrameScene, sources: JsonNode,
    reload: proc (): JsonNode = nil, config: JsonNode = nil): AppRoot =
  ## `reload`: the app's files read again, so that its interpreter keeps none
  ## of them once compiled (JsAppRuntime.reload). `config`: its config.json,
  ## where that is none of its files (the graph interpreter's).
  let source = jsAppSourceFromSources(sources)
  if source.len == 0:
    failValue("Missing JavaScript app source for keyword: " & keyword)
  let config = if config.isNil: configFromSources(sources) else: config
  let category = config.strAt("category").toLowerAscii()
  let outputType = outputTypeFromConfig(config)
  let grants = grantsFromConfig(config)
  let runtime = newJsAppRuntime(category, outputType, source, settingsKeysFromConfig(config),
                                jsAppSourceNameFromSources(sources), sources, grants.assets)
  runtime.frameGrant = grants.frame
  when not defined(frameosEmbedded):
    runtime.filesGrant = filesGrantFromConfig(config)
  runtime.codeGrant = grants.code
  runtime.storeGrant = grants.store
  runtime.microphoneGrant = grants.microphone
  runtime.reload = reload
  var byteIterFields: seq[string] = @[]
  let fields = config{"fields"}
  if not fields.isNil and fields.kind == JArray:
    for field in fields.elems:
      let capabilities = if field.kind == JObject: field{"capabilities"} else: nil
      if not capabilities.isNil and capabilities.kind == JObject and capabilities.hasKey("byteIter"):
        byteIterFields.add(field.strAt("name"))
      let link = field.strAt("settingsKey")
      if link.len > 0:
        runtime.settingsFields.add((field.strAt("name"), link))
  let app = DynamicJsApp(
    nodeId: node.id,
    nodeName: node.data.strAt("name", keyword),
    appKeyword: keyword,
    scene: scene,
    frameConfig: scene.frameConfig,
    configJson: runtimeConfigFromNode(config, node.data{"config"}),
    runtime: runtime,
    events: config{"events"},
    byteIterFields: byteIterFields
  )
  when not defined(frameosEmbedded):
    app.trackDynamicJsApp()
  return app

proc isDynamicJsApp*(app: AppRoot): bool =
  app of DynamicJsApp

proc releaseJsAppRuntime*(app: AppRoot) =
  ## Close a JS app node's interpreter as its scene is torn down.
  ##
  ## Scene cleanup has to call this explicitly. Dropping the app object is not
  ## enough — JsAppRuntime owns raw QuickJS pointers and has no destructor —
  ## and `liveJsRuntimes` holds a reference to every runtime it has ever
  ## readied, so nothing about dropping the scene makes one collectable.
  ## The cost is per NODE, not per scene: the bundled Weather scene builds four
  ## (~148 KB of PSRAM each, measured with -d:memProbe), so a frame cycling
  ## between two JS scenes used to shed a few hundred KB per switch and reboot
  ## itself after about seven.
  if not app.isNil and not app.scene.isNil:
    # Its scroll layers (utils/svg_frames.nim) with it: a scene list closed
    # kept 800 KB the scene after it needed.
    forgetScrollLayersOf(app.scene.id.string & ":" & $app.nodeId.int)
  if not (app of DynamicJsApp):
    return
  when not defined(frameosEmbedded):
    untrackDynamicJsApp(DynamicJsApp(app))
  if not app.scene.isNil:
    forgetUiTarget(app.scene.id.string, app.nodeId.int, cast[pointer](app), keepLayout = app.scene.systemApp)
  let runtime = DynamicJsApp(app).runtime
  if runtime.isNil:
    return
  if not runtime.graph.isNil:
    # The scene goes, and what its nodes keep.
    runtime.graph.saved = ""
    runtime.graph.held.setLen(0)
    if not runtime.ready: runtime.closeFetchedStreams()
  # Never pull the rug from under a runtime that is mid-call; scene teardown
  # runs between renders, so this is belt-and-braces.
  if jsRuntimeStack.contains(runtime):
    return
  let live = liveJsRuntimes.find(runtime)
  if live >= 0:
    liveJsRuntimes.delete(live)
  teardownJsRuntime(runtime)

proc setDynamicJsAppField*(app: AppRoot, field: string, value: Value) =
  let dynamicApp = DynamicJsApp(app)
  if dynamicApp.configJson.isNil or dynamicApp.configJson.kind != JObject:
    dynamicApp.configJson = %*{}
  var nextValue: JsonNode
  if value.kind == fkSpool and field in dynamicApp.byteIterFields:
    # Declared `byteIter`: the bytes stay out of the interpreter. A plain
    # string on the same edge still arrives as a string, which openLines reads
    # the same way.
    dynamicApp.runtime.spoolFields[field] = value.sp
    nextValue = objectOf({"__frameosType": "streamRef", "spool": field})
  else:
    dynamicApp.runtime.spoolFields.del(field)
    nextValue = dynamicApp.runtime.jsAppValueToJson(value)
  if dynamicApp.configJson.hasKey(field):
    dynamicApp.runtime.releaseReplacedImageRef(dynamicApp.configJson[field], nextValue)
  dynamicApp.configJson[field] = nextValue

# The app prelude: the frameos.* API glue, the Proxy views of app.config /
# state / frame / context, and the scene's apps by key. Evaluated once in a
# context that has the scene prelude already (runtime.setUpSceneContext: the
# JSX factory and memo()), the scene's own, which its JS apps share. Compiled
# on the device (~102 ms of a SenseCAP frame for 6.4 KB of both preludes,
# docs/realtime-rendering.md), or loaded as the bytecode
# tools/prelude_bytecode.nim wrote into the firmware image (evalAppPrelude).

const appJsPrelude* = compactJs("""
  "use strict";
  const __appReplacer = (k, v) =>
    (typeof v === 'bigint') ? { __bigint: v.toString() } : v;
  globalThis.__frameosAppStringify = (v) => JSON.stringify(v, __appReplacer);
  globalThis.__frameosSpecRest = (s) => { var r = { ...s }; delete r.svg; return r; };
  const __frameosUnwrap = (v) => (v && v.__frameosUndef === true) ? undefined : v;
  // app.config, app.state and app.frame are plain frozen objects the
  // runtime makes when they are first read and again when what they show
  // moved (app_runtime.nim buildValuesView, buildFrameView); a value that
  // moves by itself is a getter of the runtime's, and so is one that is an
  // object or an array, handing out a copy each read.
  // context: one object an app keeps, its values the call's (the arguments
  // of __frameosInvoke after the key and the name, contextArgs), set where
  // they changed; the payload, nextSleep and the canvas are read when read.
  const __frameosContextKeys = ["event", "hasImage", "payload", "loopIndex", "loopKey", "nextSleep", "round",
    "image", "imageWidth", "imageHeight", "targetWidth", "targetHeight", "targetFit", "repainting", "cornerRadius"];
  const __frameosImage = { enumerable: true, configurable: true,
    get: () => __frameosUnwrap(jsGetAppContext("image")) };
  // httpRequest's answer (an object, its body a string of its own), its
  // "name: value" header lines as an object: names in lower case, a repeated
  // one joined with ", " as the web's Headers does.
  const __frameosAnswer = (a) => {
    var h = {};
    if (typeof a.headers !== "string") return a;
    for (var line of a.headers.split("\n")) {
      var i = line.indexOf(":"), k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
      if (i > 0) h[k] = k in h ? h[k] + ", " + v : v;
    }
    a.headers = h;
    return a;
  };
  // What every asset and stream call below shares.
  const __frameosAsset = (op, path, data = "") => __frameosUnwrap(jsAssets(op, String(path || ""), data));
  const __frameosStream = (op, options) => __frameosUnwrap(jsStreams(op, options));
  const __frameosStreamId = (ref) => (ref && ref.id) || ref;
  const __frameosVideo = (op, o) => JSON.parse(jsVideo(op, o) || "null");
  // frameos.frame and frameos.code: arg as JSON text when json is true, else the
  // plain string; JSON text back, "" is null and "!" a reason to throw.
  const __frameosOp = (fn, name, op, arg, json) => {
    var r = fn(String(op), json ? JSON.stringify(arg || {}, __appReplacer) : String(arg ?? ""));
    if (r[0] === "!") throw new Error("frameos." + name + ": " + r.slice(1));
    return JSON.parse(r || "null");
  };
  const frameos = {
    image: (spec = {}) => ({ __frameosType: "image", ...spec }),
    svg: (svg, spec = {}) => ({ __frameosType: "image", svg, ...spec }),
    node: (nodeId) => ({ __frameosType: "node", nodeId }),
    scene: (sceneId) => ({ __frameosType: "scene", sceneId }),
    color: (color) => ({ __frameosType: "color", color }),
    log: (...args) => jsAppLog("log", args),
    error: (...args) => jsAppLog("error", args),
    setNextSleep: (seconds) => jsSetNextSleep(Number(seconds || 0)),
    dispatch: (event, payload) => jsDispatch(String(event || ""), payload || {}),
    store: () => JSON.parse(jsStore() || "null"),
    accelerometer: () => {
      var r = jsAccelerometer();
      if (!r) return null;
      var v = r.split(" ");
      return { x: v[0] / 1000, y: v[1] / 1000, z: v[2] / 1000 };
    },
    climate: (add) => {
      var r = jsClimate();
      if (!r) return null;
      var v = r.split(" "), t = v[0] / 100, c = t + (Number(add) || 0), e = (x) => Math.exp(17.62 * x / (243.12 + x));
      return { temperature: c, humidity: Math.min(100, v[1] / 100 * e(t) / e(c)) };
    },
    tone: (notes, ms) => jsTone(notes == null ? "" : Array.isArray(notes)
      ? notes.map((n) => (Array.isArray(n) ? n[0] + ":" + n[1] : "")).join(",")
      : notes + ":" + (ms ?? 200)),
    storeAction: (action, args) => jsStoreAction(String(action || ""), JSON.stringify(args || {}, __appReplacer)) === true,
    frame: (op, arg) => __frameosOp(jsFrame, "frame", op, arg, op === "apply"),
    favourites: (ids) => __frameosOp(jsFrame, "favourites", "favourites", ids, !!ids),
    code: (op, arg, j = op === "ask" || op === "save") => __frameosOp(jsCode, "code", op, j ? { ...arg, action: op } : arg, j),
    transfer: (op, arg) => typeof jsTransfer == "function" ? __frameosOp(jsTransfer, "transfer", op, arg, true) : null,
    measureText: (texts, o = {}) => texts.length
      ? jsMeasureText(texts.join("\n"), String(o.className || ""), Number(o.width || 0)).split(" ").map(Number)
      : [],
    measure: (content, o = {}, s = jsMeasure(content, Number(o.width || 0)), i = s.indexOf(" ")) =>
      ({ width: +s.slice(0, i), height: +s.slice(i + 1) }),
    qr: (text, s = jsQr(String(text ?? "")), i = s.indexOf(" ")) =>
      i < 0 ? null : { size: +s.slice(0, i), path: s.slice(i + 1) },
    qrImage: jsPaint.bind(null, 8),
    fetchText: (url) => jsFetchText(String(url || "")),
    fetchJson: (url) => jsFetchJson(String(url || "")),
    httpRequest: (url, options) => __frameosAnswer(jsHttpRequest(String(url || ""), options || {})),
    fetchImage: (url, options) => jsFetchImage(String(url || ""), options || {}) || { image: null },
    releaseImage: (ref) => jsReleaseImage(Number(((ref && ref.image) || ref || {}).id || 0)) === true,
    hasImage: (ref) => jsReleaseImage(-Number(((ref && ref.image) || ref || {}).id || 0)) === true,
    keepImage: (ref) => jsReleaseImage(Number(((ref && ref.image) || ref || {}).id || 0) + 0.5) === true,
    placeImage: jsPaint.bind(null, 7),
    picture: jsPaint.bind(null, 5),
    copyImage: jsPaint.bind(null, 6),
    canvas: (key, width, height, color) => jsCanvas(key == null && !width ? "" : String(key || "canvas"),
      { width: Number(width || 0), height: Number(height || 0), color: String(color || "") }),
    draw: jsPaint.bind(null, 0),
    clear: jsPaint.bind(null, 1),
    fade: jsPaint.bind(null, 2),
    text: jsPaint.bind(null, 3),
    splitBox: jsPaint.bind(null, 4),
    video: (key, o) => __frameosVideo("play", { ...o, key: String(key || "video") }),
    audio: (key, o) => __frameosVideo("audio", { ...o, key: String(key || "audio") }),
    record: (key, o) => __frameosVideo("record", { ...o, key: String(key || "record") }),
    stopRecord: (key) => __frameosVideo("stopRecord", { key: String(key || "record") }),
    seekVideo: (v, at) => __frameosVideo("seek", { id: (v && v.id) || 0, at: Number(at || 0) }) === true,
    releaseVideo: (v) => __frameosVideo("release", { id: (v && v.id) || 0 }) === true,
    videoInfo: (src, o) => __frameosVideo("info", { ...o, src: String(src || "") }),
    videoFrame: (src, o) => __frameosVideo("frame", { ...o, src: String(src || "") }),
    pixels: (cells, palette, options) => ({ __frameosType: "pixels", cells, palette, options: options || {} }),
    ops: {
      map: (dst, src, table, start, end) => jsTypedOps(0, dst, src, table, start ?? 0, end ?? -1) === true,
      add: (dst, a, b, start, end) => jsTypedOps(1, dst, a, b, start ?? 0, end ?? -1) === true,
      sub: (dst, a, b, start, end) => jsTypedOps(2, dst, a, b, start ?? 0, end ?? -1) === true,
      mul: (dst, a, b, start, end) => jsTypedOps(3, dst, a, b, start ?? 0, end ?? -1) === true,
      convolve: (dst, src, width, kernel, shift) => jsTypedOps(4, dst, src, width, kernel, shift ?? 0) === true,
    },
    listAssets: (dir, options) =>
      __frameosAsset("list", dir, options || "") || (options && options.strict ? null : []),
    assetExists: (path, options) => __frameosAsset("exists", path, options || "") === true,
    assetSize: (path, options) => __frameosAsset("size", path, options || "") ?? -1,
    readAsset: (path, options) => __frameosAsset("read", path, options || "") ?? null,
    writeAsset: (path, data, o) => __frameosAsset(o && o.text ? "writeText" : "write", path, String(data ?? "")) === true,
    appendAsset: (path, data, o) => __frameosAsset(o && o.text ? "appendText" : "append", path, String(data ?? "")) === true,
    deleteAsset: (path, options) => __frameosAsset("delete", path, options || "") === true,
    makeAssetFolder: (path, options) =>
      __frameosAsset("mkdir", String(path || ""), options || "") === true,
    loadAssetImage: (path, options) => __frameosAsset("image", path, options || "") ?? null,
    openAssetStream: (path, mode) => __frameosStream("openAsset", { path: String(path || ""), mode: String(mode || "r") }) ?? null,
    createStream: (base64) => __frameosStream("create", { base64: String(base64 || "") }) ?? null,
    fetchStream: (url, o) => __frameosStream("fetch", { ...o, url: String(url || "") }) ?? null,
    streamRead: (ref, length) => __frameosStream("read", { id: __frameosStreamId(ref), length }) ?? null,
    streamWrite: (ref, base64) => __frameosStream("write", { id: __frameosStreamId(ref), base64: String(base64 || "") }) === true,
    streamAtEnd: (ref) => __frameosStream("atEnd", { id: __frameosStreamId(ref) }) === true,
    streamRewind: (ref) => __frameosStream("rewind", { id: __frameosStreamId(ref) }) === true,
    streamClose: (ref) => __frameosStream("close", { id: __frameosStreamId(ref) }) === true,
    openLines: (source, options) => __frameosUnwrap(jsOpenLines(
      typeof source === "string" ? source : "",
      { ...options, source: typeof source === "string" ? null : source }
    )) ?? null,
    nextLine: (ref) => jsNextLine(__frameosStreamId(ref)),
    nextBlock: (ref, stop) => jsNextBlock(__frameosStreamId(ref), String(stop || "")),
    timeZone: (name) => __frameosUnwrap(jsTimeZoneInfo(String(name || ""))),
    getSetting: (...path) => __frameosUnwrap(jsGetSetting(path.flat().map((p) => String(p)))),
    setState: (key, value) => jsSetState(String(key || ""), value === undefined ? null : value),
    remember: (key, value) => jsRemember(
      String(key || ""),
      JSON.stringify(value === undefined ? null : value, __appReplacer)
    ) === true,
    recall: (key) => {
      var kept = jsRecall(String(key || ""));
      return kept ? JSON.parse(kept) : undefined;
    },
  };
  // console.log and friends, so an app written like any other JavaScript
  // logs like frameos.log: strings as they are, the rest as JSON, one line
  // per call. warn is a log line that says so; error goes to the error log.
  const console = {
    log: frameos.log, info: frameos.log, debug: frameos.log, error: frameos.error,
    warn: (...args) => jsAppLog("warn", args),
  };
  // btoa / atob and UTF-8's TextEncoder / TextDecoder, as the web has them (jsText).
  globalThis.btoa = (s) => jsText(0, String(s));
  globalThis.atob = (s) => jsText(1, String(s));
  // Functions, not classes: a third less bytecode in the firmware.
  globalThis.TextEncoder = function () { this.encoding = "utf-8"; this.encode = (s = "") => new Uint8Array(jsText(2, String(s))); };
  globalThis.TextDecoder = function (l = "utf-8") {
    if (String(l).toLowerCase().replace("-", "") !== "utf8") throw new RangeError("TextDecoder: utf-8 only");
    this.encoding = "utf-8";
    this.decode = (b) => b == null ? "" : jsText(3, ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
  };
  // Async (docs/async-js.md, js_async.nim): promises the host settles by id
  // between renders. Where nothing pumps them (jsAsyncMode() false: the
  // preview, a board that sleeps) fetch blocks and settles at once.
  const __waits = new Map();
  const __wait = (kind, arg, options, resolve, reject) => {
    var id = jsAsyncStart(kind, arg, options);
    if (id > 0) __waits.set(id, [resolve, reject]);
    else reject(new Error(kind + " could not start"));
    return id;
  };
  const __later = (kind, arg, options) => new Promise((ok, no) => __wait(kind, arg, options, ok, no));
  // An answer comes as JSON text or as an object (a fetch's, its body a string
  // of its own); one that cannot be read rejects rather than waits for ever.
  globalThis.__frameosSettle = (id, text, failed) => {
    var w = __waits.get(id);
    if (!w) return;
    __waits.delete(id);
    if (failed) return w[1](new Error(text));
    try { w[0](typeof text !== "string" ? text : text ? JSON.parse(text) : undefined); } catch (e) { w[1](e); }
  };
  const __fetchInit = (init) => ({ method: init.method, headers: init.headers, timeoutMs: init.timeoutMs,
    chunkBytes: init.chunkBytes, slim: init.slim,
    body: init.body == null || typeof init.body === "string" ? init.body : JSON.stringify(init.body) });
  const __response = (url, a) => {
    if (!a.status) throw new TypeError("fetch failed: " + (a.error || url));
    var body = a.body ?? "", h = a.headers || {};
    return { ok: a.status > 199 && a.status < 300, status: a.status, statusText: "", url: a.url || url, redirected: false,
      headers: { get: (n) => h[String(n).toLowerCase()] ?? null, has: (n) => String(n).toLowerCase() in h,
        forEach: (f) => Object.keys(h).forEach((k) => f(h[k], k)) },
      text: async () => body, json: async () => JSON.parse(body) };
  };
  // A response in pieces, fetch(url, { onChunk }) (docs/async-js.md): the
  // host hands each piece of the body here (js_async.nim), the first with
  // the answer's head: the URL it came from if another than asked, and its
  // headers a line each. What it returns: whether to go on reading.
  const __chunks = new Map();
  let __chunkSeq = 0;
  globalThis.__frameosChunk = (id, text, status, head, bytes, done, error) => {
    var c = __chunks.get(id);
    if (!c) return false;
    var info = c[1], h = info.headers;
    info.status = status;
    if (head) {
      var lines = head.split("\n");
      if (lines[0]) info.url = lines[0];
      for (var line of lines.slice(1)) {
        var at = line.indexOf(":"), k = line.slice(0, at).trim().toLowerCase(), v = line.slice(at + 1).trim();
        if (at > 0) h[k] = k in h ? h[k] + (k === "set-cookie" ? "\n" : ", ") + v : v;
      }
      // HTML the runtime slims on the way (docs/html-slim.md): "html" when the pieces are.
      info.slim = h["frameos-slim"] || "";
      delete h["frameos-slim"];
    }
    var go = false;
    try {
      if (!status) throw new TypeError("fetch failed: " + (error || info.url));
      info.bytes = bytes; info.done = done;
      if (error) info.error = error;
      // Aborted in onChunk: its entry is gone, and so is the reading.
      go = c[0](text, info) !== false && !done && __chunks.has(id);
    } catch (e) { __chunks.delete(id); c[3](e); return false; }
    if (!go && __chunks.delete(id)) c[2](info);
    return go;
  };
  globalThis.fetch = (input, init = {}) => {
    var url = String((input && input.url) || input || ""), o = __fetchInit(init), s = init.signal;
    return new Promise((ok, no) => {
      if (s && s.aborted) return no(s.reason);
      if (typeof init.onChunk === "function") {
        var c = [init.onChunk, { status: 0, url, headers: {}, done: false, bytes: 0 }, ok, no];
        if (!jsAsyncMode()) {
          // Nothing pumps promises: every piece is handed over in this call
          // (an ESP32's I/O task is asked as ever, and answers in it).
          const id = jsAsyncStart("stream", url, o) || -(++__chunkSeq);
          __chunks.set(id, c);
          jsFetchStream(url, o, id);
          if (__chunks.delete(id)) no(new TypeError("fetch failed: " + url));
          return;
        }
        const id = jsAsyncStart("stream", url, o);
        if (!id) return no(new Error("fetch could not start"));
        __chunks.set(id, c);
        // Aborted: rejected now, and the host stops reading.
        if (s) s.addEventListener("abort", () => { if (__chunks.delete(id)) { jsAsyncCancel(id); no(s.reason); } });
        return;
      }
      if (!jsAsyncMode()) return ok(__frameosAnswer(jsHttpRequest(url, o)));
      const id = __wait("fetch", url, o, ok, no);
      // Aborted while in flight: rejected now, its answer dropped when it comes.
      if (s && id) s.addEventListener("abort", () => { if (__waits.delete(id)) { jsAsyncCancel(id); no(s.reason); } });
    }).then((a) => __response(url, a));
  };
  // What an app asks before its first request: a runtime without it ignores onChunk.
  fetch.chunks = true;
  // AbortController and AbortSignal, as far as fetch and timers go:
  // fetch(url, { signal: AbortSignal.timeout(5000) }) rejects with a
  // TimeoutError after 5 s, controller.abort() with an AbortError.
  const __abortError = (name, message) => Object.assign(new Error(message), { name });
  class AbortSignal {
    constructor() { this.aborted = false; this.reason = undefined; this.onabort = null; this.__on = []; }
    addEventListener(type, fn) { if (type === "abort") this.__on.push(fn); }
    removeEventListener(type, fn) { this.__on = this.__on.filter((f) => f !== fn); }
    throwIfAborted() { if (this.aborted) throw this.reason; }
    static abort(reason) { var c = new AbortController(); c.abort(reason); return c.signal; }
    static timeout(ms) {
      var c = new AbortController();
      setTimeout(() => c.abort(__abortError("TimeoutError", "The operation timed out.")), ms);
      return c.signal;
    }
    static any(signals) {
      var c = new AbortController();
      for (const s of signals) {
        if (s.aborted) { c.abort(s.reason); break; }
        s.addEventListener("abort", () => c.abort(s.reason));
      }
      return c.signal;
    }
  }
  class AbortController {
    constructor() { this.signal = new AbortSignal(); }
    abort(reason) {
      var s = this.signal;
      if (s.aborted) return;
      s.aborted = true;
      s.reason = reason === undefined ? __abortError("AbortError", "This operation was aborted") : reason;
      for (var fn of [...s.__on, s.onabort]) if (typeof fn === "function") fn({ type: "abort", target: s });
    }
  }
  globalThis.queueMicrotask = (fn) => { Promise.resolve().then(fn); };
  globalThis.AbortSignal = AbortSignal;
  globalThis.AbortController = AbortController;
  const __timers = new Map();
  let __timerSeq = 0;
  const __timer = (fn, ms, args, every) => {
    var t = ++__timerSeq, s = String(Math.max(every ? 10 : 0, Number(ms) || 0) / 1000);
    var arm = () => {
      var id = __wait("sleep", s, "", () => {
        if (!__timers.has(t)) return;
        if (every) arm(); else __timers.delete(t);
        fn(...args);
      }, () => __timers.delete(t));
      if (id) __timers.set(t, id);
    };
    arm();
    return t;
  };
  globalThis.setTimeout = (fn, ms, ...args) => __timer(fn, ms, args, false);
  globalThis.setInterval = (fn, ms, ...args) => __timer(fn, ms, args, true);
  globalThis.clearTimeout = globalThis.clearInterval = (t) => {
    var id = __timers.get(t);
    __timers.delete(t);
    if (id) { __waits.delete(id); jsAsyncCancel(id); }
  };
  frameos.sleep = (seconds) => __later("sleep", String(Number(seconds) || 0), "");
  const __fetched = new Map();
  frameos.useFetch = (url, init = {}) => {
    url = String(url || "");
    var key = url + " " + JSON.stringify(init, __appReplacer);
    var s = __fetched.get(key);
    if (s && (s.loading || !(init.maxAge > 0) || Date.now() - s.at < init.maxAge * 1000)) return s;
    if (!s) {
      if (__fetched.size >= 32) __fetched.delete(__fetched.keys().next().value);
      __fetched.set(key, s = { data: undefined, error: undefined, status: 0, ok: false });
    }
    s.loading = true;
    var take = (r, body) => {
      s.status = r.status; s.ok = r.ok; s.error = undefined;
      s.data = init.as === "text" ? body : JSON.parse(body);
    };
    var fail = (e) => { s.error = (e && e.message) || String(e); };
    var end = () => { s.loading = false; s.at = Date.now(); };
    if (!jsAsyncMode()) {
      try {
        var a = __frameosAnswer(jsHttpRequest(url, __fetchInit(init)));
        take(__response(url, a), a.body ?? "");
      } catch (e) { fail(e); }
      end();
    } else {
      fetch(url, init).then((r) => r.text().then((b) => take(r, b))).then(undefined, fail)
        .then(() => { end(); frameos.dispatch("render"); });
    }
    return s;
  };
  // The scene's JS apps, by key (app_runtime.nim appKey): they share its
  // context, each with its module, the app object its functions get
  // and the handlers of its last UI (js_runtime/jsx.nim).
  const __frameosApps = globalThis.__frameosApps = Object.create(null);
  globalThis.__frameosAddApp = (key, module) => {
    __frameosApps[key] = { module, missing: {}, handlers: [], app: {
      get nodeId() { return __frameosUnwrap(jsGetAppMeta("nodeId")); },
      get nodeName() { return __frameosUnwrap(jsGetAppMeta("nodeName")); },
      get category() { return __frameosUnwrap(jsGetAppMeta("category")); },
      // The views (app_runtime.nim syncAppViews), made when first read and
      // kept in the hidden slots below until what they show moves.
      get config() { return this.__c ?? (jsGetAppMeta("config"), this.__c) ?? {}; },
      get state() { return this.__s ?? (jsGetAppMeta("state"), this.__s) ?? {}; },
      get frame() { return this.__f ?? (jsGetAppMeta("frame"), this.__f) ?? {}; },
      log: frameos.log,
      logError: frameos.error,
    }, context: {
      event: undefined, hasImage: undefined,
      get payload() { return __frameosUnwrap(jsGetAppContext("payload")); },
      loopIndex: undefined, loopKey: undefined,
      get nextSleep() { return __frameosUnwrap(jsGetAppContext("nextSleep")); },
    }, shown: [] };
    var hidden = { writable: true, value: undefined };
    Object.defineProperties(__frameosApps[key].app, { __c: hidden, __s: hidden, __f: hidden });
  };
  globalThis.__frameosDropApp = (key) => { delete __frameosApps[key]; };
  // A node in a flow calls run(), a node feeding a field calls get(). An app
  // without the one its node needs does nothing, so say so, once.
  globalThis.__frameosInvoke = (key, name, ...v) => {
    var a = __frameosApps[key];
    if (!a) return undefined;
    var o = a.context, was = a.shown;
    v.forEach((x, i) => {
      if (i == 2 || i == 5 || x === was[i]) return;
      was[i] = x;
      var k = __frameosContextKeys[i];
      // What the canvas and the target say is there when they are; repainting and cornerRadius always are.
      if (i > 6 && i < 13 && !x) delete o[k];
      else Object.defineProperty(o, k, i == 7 ? __frameosImage : { enumerable: true, configurable: true, writable: false, value: x });
    });
    var mod = (a.module && a.module.default) || a.module || {};
    var fn = mod[name];
    if (typeof fn === "function") {
      var r = fn(a.app, a.context);
      // An async init() goes on between renders (docs/async-js.md): a throw
      // in it, or a rejection nobody caught, is the app's log line.
      if (name === "init" && r && typeof r.then === "function")
        r.then(undefined, (e) => frameos.error("init() failed: " + ((e && e.message) || String(e))));
      return r;
    }
    if (name !== "init" && !a.missing[name]) {
      a.missing[name] = true;
      jsAppLog("error", [name === "run"
        ? "This app has no run(), so it does nothing in a flow: a node after an event calls run(app, context), and get() only when its output feeds a field."
        : name === "onEvent"
        ? "This app lists events in its config.json and has no onEvent()."
        : "This app has no get(), so its output is empty: a node feeding a field calls get(app, context), and run() only in a flow."]);
    }
    return undefined;
  };
  """)


when defined(frameosPreludeBytecode):
  # The preludes as bytecode, written by tools/prelude_bytecode.nim for this
  # exact QuickJS (embedded/esp32/build_nim.sh runs it). A module from another
  # engine version or an older prelude is refused here, not on the device.
  import assets/prelude_bytecode
  import frameos/js_runtime/prelude_checksum
  const quickjsVersionInTree = staticRead(
    currentSourcePath().parentDir.parentDir.parentDir.parentDir / "quickjs" / "VERSION").strip()
  static:
    doAssert preludeBytecodeQuickjsVersion == quickjsVersionInTree,
      "src/assets/prelude_bytecode.nim was written for QuickJS " & preludeBytecodeQuickjsVersion &
      " and the tree has " & quickjsVersionInTree & ": rerun tools/prelude_bytecode.nim"
    doAssert appPreludeSourceChecksum == preludeChecksum(appJsPrelude),
      "src/assets/prelude_bytecode.nim is stale (appJsPrelude changed): rerun tools/prelude_bytecode.nim"

proc evalAppPrelude(js: QuickJS) =
  ## The prelude into a fresh context: the bytecode built into the image when
  ## there is one (a load, not a compile), else the source. Not both: the
  ## source in the image as a fallback was 10 KB of the ESP32's flash for a
  ## load the checks above make sure of (an engine that refuses it raises).
  when defined(frameosPreludeBytecode):
    discard js.evalBytecode(appPreludeBytecode.toOpenArrayByte(0, appPreludeBytecode.high))
  else:
    discard js.eval(appJsPrelude)
  when not defined(frameosEmbedded):
    # The snapshot harness pins the clock (utils/frame_time.nim), for the
    # JavaScript apps too: a clock or a calendar's "today" renders the same
    # picture on every run (e2e/makesnapshots.py also sets TZ=UTC).
    let pinned = frameEpochPinned()
    if pinned > 0:
      discard js.eval("Date.now=()=>" & $(pinned * 1000) & ";")

proc registerAppNatives(js: var QuickJS) =
  ## The bridge the app prelude calls, into a context. Tables, not a call
  ## each: 35 inline registrations were 875 bytes of the ESP32 image.
  const
    natives1 = [("jsSetNextSleep", NimFunction1(jsSetNextSleep)), ("jsRecall", jsRecall),
      ("jsFetchText", jsFetchText), ("jsFetchJson", jsFetchJson), ("jsReleaseImage", jsReleaseImage),
      ("jsNextLine", jsNextLine),
      ("jsTimeZoneInfo", jsTimeZoneInfo), ("jsGetSetting", jsGetSetting), ("jsGetAppMeta", jsGetAppMeta),
      ("jsGetAppContext", jsGetAppContext), ("jsAsyncCancel", jsAsyncCancel),
      ("jsTone", jsTone), ("jsQr", jsQr)]
    natives2 = [("jsAppLog", NimFunction2(jsAppLog)), ("jsDispatch", jsDispatch), ("jsMeasure", jsMeasure),
      ("jsStoreAction", jsStoreAction), ("jsFrame", jsFrame), ("jsCode", jsCode), ("jsSetState", jsSetState),
      ("jsRemember", jsRemember), ("jsHttpRequest", jsHttpRequest), ("jsText", jsText),
      ("jsFetchImage", jsFetchImage),
      ("jsCanvas", jsCanvas),
      ("jsVideo", jsVideo), ("jsStreams", jsStreams), ("jsOpenLines", jsOpenLines), ("jsNextBlock", jsNextBlock)]
  js.setModuleLoader(jsAppModuleLoader, jsAppModuleNormalize)
  js.registerBound(jsGetAppView)
  for (name, fn) in natives1:
    js.registerFunction(name, fn)
  for (name, fn) in natives2:
    js.registerFunction(name, fn)
  js.registerFunction("jsStore", jsStore)
  js.registerFunction("jsAccelerometer", jsAccelerometer)
  js.registerFunction("jsClimate", jsClimate)
  js.registerFunction("jsAsyncMode", jsAsyncMode)
  js.registerFunction("jsAssets", jsAssets)
  js.registerFunction("jsAsyncStart", jsAsyncStart)
  js.registerFunction("jsFetchStream", jsFetchStream)
  js.registerFunction("jsTypedOps", jsTypedOps)
  js.registerFunction("jsMeasureText", jsMeasureText)
  js.registerFunction("jsPaint", jsPaint)
  js.registerFunction("jsGraph", jsGraph)
  when not defined(frameosEmbedded):
    js.registerFunction("jsTransfer", jsTransfer)
  probe(phPrelude):
    evalAppPrelude(js)

const
  CollectionHoldRoomBytes = 2 * 1024 * 1024
  CollectionHoldHeapBytes = 1024 * 1024
    ## A module's compile puts its runtime's collections off (ensureReady)
    ## with this much render memory free and a JS heap under this size.

proc sceneContextFor(scene: FrameScene): InterpretedFrameScene =
  ## The scene whose context an app of `scene` runs in, set up
  ## (runtime.ensureSceneJs). nil when there is none: no interpreted scene.
  if scene.isNil or not (scene of InterpretedFrameScene):
    return nil
  let host = InterpretedFrameScene(scene)
  ensureSceneJs(host)
  let ctx = host.js.context
  for known in appContexts:
    if known.context == ctx:
      return host
  registerAppNatives(host.js)
  appContexts.add((host.js.runtime, ctx))
  host

const SystemAppsBytecode* = defined(frameosPreludeBytecode)
  ## Whether the system apps' main files are bytecode (an ESP32's image,
  ## tools/prelude_bytecode.nim) or their source (system/apps.nim).

proc ensureReady(runtime: JsAppRuntime, frameConfig: FrameConfig, scene: FrameScene) =
  ## The app's module evaluated where it runs: its scene's context, which the
  ## scene's program and other JS apps share (one QuickJS a scene, not one
  ## an app node), or, with no interpreted scene, a QuickJS of its own that
  ## joins the scene's heap budget (runtime.sceneHeapBudgetFor).
  if runtime.ready:
    return
  when not defined(frameosEmbedded):
    if not frameConfig.isNil and not runsAsEmbedded():
      runtime.keptPixelBudget = MaxKeptImages * frameos_apps.renderWidth(frameConfig) *
        frameos_apps.renderHeight(frameConfig)
  if runtime.source.len == 0 and not runtime.reload.isNil:
    # Started again (a teardown after a render, memory running short): its
    # files read again, from where its scene's JSON lives.
    runtime.sources = runtime.reload()
    runtime.source = jsAppSourceFromSources(runtime.sources)
    if runtime.source.len == 0:
      failJs("The app's files could not be read again: " & runtime.sourceName)
  defer:
    # Compiled (or not): QuickJS keeps no source, so neither does the app.
    if not runtime.reload.isNil:
      runtime.source = ""
      runtime.sources = nil
  let sceneId = if scene.isNil: "" else: scene.id.string
  runtime.sceneId = sceneId
  let host = sceneContextFor(scene)
  inc nextJsAppKey
  runtime.appKey = nextJsAppKey
  if host.isNil:
    when defined(frameosEmbedded):
      # Reclaim the other nodes' interpreters before building this one.
      evictIdleJsRuntimes(runtime)
    when defined(memProbe): memProbe("    newQuickJS BEFORE")
    runtime.js = newQuickJS(sceneJsConfig(frameConfig, sceneId))
    when defined(memProbe): memProbe("    newQuickJS AFTER")
    setUpSceneContext(runtime.js)
    registerAppNatives(runtime.js)
    runtime.modulePrefix = ""
  else:
    runtime.js = host.js
    runtime.host = host
    runtime.modulePrefix = "#" & $runtime.appKey & "/"
  if not liveJsRuntimes.contains(runtime):
    liveJsRuntimes.add(runtime)
  # The test harness, when this runtime runs an app's tests (app_tests.nim):
  # after the prelude so it can wrap `frameos`, before the module so the
  # module's describe() calls land in it.
  if runtime.extraPrelude.len > 0:
    discard runtime.js.eval(runtime.extraPrelude, "frameos-test-harness.js")
  # Named after the real file so `./helper` resolves beside it and error
  # locations read `app.ts:12:3` (appText takes the prefix off).
  let filename = runtime.modulePrefix & runtime.sourceName
  when defined(memProbe): memProbe("      prelude done, module src=" & $runtime.source.len & "B BEFORE")

  # Evaluate the source as a real ES module — TypeScript and JSX included,
  # the bundled QuickJS parses both — and hand its namespace to the
  # prelude's registry. Nothing is generated, so error locations are the
  # app's own lines and no line map is kept.
  let ctx = runtime.js.context
  var namespace: JSValue
  # What a module's compile allocates stays, so a collection in the middle
  # of it walks the heap and frees nothing: two of them in the first scene
  # start after a boot, where the heap passes QuickJS's first 256 KB (39 ms
  # of a SenseCAP's 1.73 s, docs/scene-apps.md "Where the app runs"). Held on an ESP32 with
  # memory to spare and a small heap: short of memory, or with a megabyte
  # that may be garbage, a pass is worth what it frees.
  var held: csize_t
  when defined(frameosEmbedded):
    if availableRenderHeadroomBytes() >= CollectionHoldRoomBytes:
      held = runtime.js.holdCollections(CollectionHoldHeapBytes)
  try:
    probe(phCompile):
      try:
        if not runtime.graph.isNil:
          namespace = runtime.graphNamespace()
        elif not host.isNil and host.systemApp and SystemAppsBytecode:
          # A system app's main file is the image's own bytecode
          # (tools/prelude_bytecode.nim): read, not compiled (docs/system-apps.md).
          namespace = runtime.js.evalModuleNamespaceBytecode(
            runtime.source.toOpenArrayByte(0, runtime.source.high), filename)
        else:
          namespace = runtime.js.evalModuleNamespace(runtime.source, filename, quicktsFlagsFor(runtime.sourceName))
      finally:
        runtime.js.releaseCollections(held)
  except CatchableError as error:
    let message = runtime.appText(error.msg)
    if runtime.host.isNil:
      runtime.js.close()
    forgetJsApp(runtime)
    failJs(message)
  let key = JS_NewInt32(ctx, runtime.appKey.int32)
  let added = callGlobalFunction(ctx, "__frameosAddApp", [key, namespace])
  JS_FreeValue(ctx, key)
  JS_FreeValue(ctx, namespace)
  if JS_IsException(added) != 0:
    JS_FreeValue(ctx, added)
    failJs("Could not install the app module: " & runtime.sourceName)
  JS_FreeValue(ctx, added)
  when defined(memProbe): memProbe("      module eval AFTER")
  # A new app object: its app.config, app.state and app.frame are made at
  # its first call, whatever an interpreter before it was shown.
  runtime.configView = JsonView()
  runtime.stateView = JsonView()
  runtime.frameView = FrameView()
  runtime.ready = true

proc defaultImageWidth(owner: AppRoot, context: ExecutionContext, spec: JsonNode): int =
  ## The width a picture is made at: what `spec` says, else the canvas's of
  ## this render, else the frame's. `spec` nil where there is none to ask.
  if not spec.isNil and spec.kind == JObject and spec.hasKey("width"):
    return fieldInt(spec["width"]).int
  if context.hasImage and not context.image.isNil:
    return context.image.width
  return frameos_apps.renderWidth(owner.frameConfig)

proc defaultImageHeight(owner: AppRoot, context: ExecutionContext, spec: JsonNode): int =
  if not spec.isNil and spec.kind == JObject and spec.hasKey("height"):
    return fieldInt(spec["height"]).int
  if context.hasImage and not context.image.isNil:
    return context.image.height
  return frameos_apps.renderHeight(owner.frameConfig)

proc colorWithOpacity(spec: JsonNode): Color =
  var color = parseHtmlColor(spec.strAt("color", "#000000"))
  let rawOpacity =
    if spec.hasKey("opacity") and spec["opacity"].kind != JNull:
      fieldFloat(spec["opacity"])
    else:
      1.0
  let opacity = min(1.0, max(0.0, rawOpacity))
  color.a = opacity.float32
  return color

proc svgStretchesOnto*(fit: string, requestedWidth, requestedHeight, offeredWidth, offeredHeight: int): bool =
  ## Whether an SVG asked for at one size and drawn by its consumer onto an
  ## offered target of another is the SVG drawn at the offer's size: the
  ## consumer stretches it, or covers or contains with it at the offer's own
  ## aspect. pixie scales an SVG's root to the size it is drawn at, x and y
  ## each by its own factor, as a stretch does.
  if requestedWidth <= 0 or requestedHeight <= 0 or offeredWidth <= 0 or offeredHeight <= 0:
    return false
  case fit
  of "stretch": true
  of "cover", "contain":
    requestedWidth.int64 * offeredHeight.int64 == offeredWidth.int64 * requestedHeight.int64
  else: false

# What an app's picture is drawn from: a UI's display list where there is
# one, else its own `<svg>`. One proc for both and these two to tell them
# apart: as a generic over the two, svgIntoOfferedTarget was in the image
# twice, 1.5 KB each (docs/esp32-image-size.md).

proc drawOnto(svg: SvgNode, list: DisplayList, target: Image, owed: var Option[Color], frame = false,
    wholeFrame = false): bool {.noinline.} =
  ## Into `target`, over what is there. `frame`: as the panel's frame, which
  ## repaints only what changed where that holds (utils/svg_frames.nim).
  if frame:
    if list.isNil: renderSvgFrame(svg, target, owed, wholeFrame) else: renderListFrame(list, target, owed, wholeFrame)
  elif list.isNil: renderSvgIntoTarget(svg, target, owed)
  else: renderListIntoTarget(list, target, owed)

proc drawIntoWithDegrade(svg: SvgNode, list: DisplayList, target: Image, owed: var Option[Color]): bool {.noinline.} =
  if list.isNil: renderSvgIntoTargetWithDegrade(svg, target, owed)
  else: renderListIntoTargetWithDegrade(list, target, owed)

proc svgIntoOfferedTarget(owner: AppRoot, context: ExecutionContext, svg: SvgNode, list: DisplayList,
    requestedWidth, requestedHeight: int): Image =
  ## Rasterizes an SVG, or a UI's display list (`list`, when there is one),
  ## into the target the scene offered this node, when there is one of the
  ## size the scene asked for; nil when the caller should rasterize standalone.
  ##
  ## Paint the cell directly first. The target is the cell of the live
  ## canvas or the chain's scratch — it exists already, so rendering into it
  ## costs the SVG's own paths and the paint strips pixie sizes to the budget,
  ## and nothing the size of the cell. The raster bound
  ## (boundedRequestedDimensions) assumes a fresh full-size buffer, which this
  ## path never allocates, so it is not consulted here: it is what left the
  ## E1004's hourly chart at 286x229 in a 1200x960 cell (2026-09-05) — 2 MB of
  ## free PSRAM with an 848 KB largest block put the bound at the 65,536-pixel
  ## floor, the size mismatch skipped the into-target render, and a
  ## `render/image` placed with "center" drew the capped raster as-is.
  ##
  ## Only when pixie refuses the direct render (a budget refusal inside a
  ## fill) does this step down the same ladder as a decode: the bounded
  ## raster, then half and a quarter of it, each stretched onto the target.
  ## Soft beats tiny, and the render:degraded line says which frames are soft.
  let (offeredWidth, offeredHeight) = owner.offeredDecodeTargetSize(context)
  if (svg.isNil and list.isNil) or offeredWidth <= 0 or offeredHeight <= 0:
    return nil
  let sized = offeredWidth == requestedWidth and offeredHeight == requestedHeight
  if sized or svgStretchesOnto(context.decodeTargetScalingMode, requestedWidth, requestedHeight,
      offeredWidth, offeredHeight):
    # A target of the size asked for, or (not `sized`) asked for at another
    # size and placed so that the picture is that size stretched onto the
    # offer: drawn at the offer's size, it is the same picture (the SVG's root
    # scaled as vectors, sharper even), with nothing allocated for it. An app
    # that draws at `app.frame.width` in a window or a split's cell is the
    # case: a Big typographic clock in a Windows 98 window asked for 800x480
    # RGBX, 1.5 MB, that the reTerminal E1002 did not have, and aborted out of
    # memory (2026-11-16).
    #
    # The live canvas may still owe the scene's background: an SVG that begins
    # with a full-canvas opaque rect waives it (a whole pass over the canvas
    # saved), any other pays it first (renderSvgIntoTarget).
    let target = owner.takeDecodeTarget(context, deferBackground = true).image
    if not target.isNil:
      var owed = takeOwedBackground(context, target)
      # At the size asked for, an LCD's buffer that only this SVG draws
      # repaints just what changed (utils/svg_frames.nim); anything else, and
      # a refusal there, as before.
      var rendered = drawOnto(svg, list, target, owed, sized, context.wholeFrame)
      if drawDropped:
        # Given up for a press (imageFromJsx): nothing to draw again.
        result = target
      else:
        if not rendered and releaseRenderMemory():
          # A kept interpreter held what the fill needed: it goes, the frame stays.
          rendered = drawOnto(svg, list, target, owed, sized, context.wholeFrame)
        if not rendered:
          rendered = drawIntoWithDegrade(svg, list, target, owed)
        if owed.isSome:
          # Nothing could be drawn: the consumer paints over a background.
          payBackground(target, owed.get())
        if rendered:
          result = target
  else:
    # An offer of some other size (a cell that was scaled): only a
    # raster of exactly that size can claim it.
    # The bound walks the PSRAM heap on an ESP32, so it is worked out only
    # here and where the SVG is rasterized standalone, never per frame for
    # a target of the requested size.
    let (rasterWidth, rasterHeight) = boundedRequestedDimensions(requestedWidth, requestedHeight)
    if offeredWidth == rasterWidth and offeredHeight == rasterHeight:
      let target = owner.takeDecodeTarget(context).image
      var owed = none(Color)
      if not target.isNil and drawOnto(svg, list, target, owed):
        result = target

proc imageFromSpec(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, spec: JsonNode): Image =
  ## What an app handed back as its picture, as an Image; nil for what is
  ## none. One way out: a `return` at each kind let go of every local of the
  ## proc again (docs/esp32-image-size.md).
  if spec.isNil or spec.kind == JNull:
    discard
  elif spec.kind == JString:
    var data = spec.getStr()
    if data.startsWith("data:"):
      result = decodeDataUrl(data)
    elif data.startsWith("<svg") or data.startsWith("<?xml") or data.contains("<svg"):
      let requestedWidth = defaultImageWidth(owner, context, nil)
      let requestedHeight = defaultImageHeight(owner, context, nil)
      let root = svgRoot(data)
      result = svgIntoOfferedTarget(owner, context, root, nil, requestedWidth, requestedHeight)
      if result.isNil:
        let (svgWidth, svgHeight) = boundedRequestedDimensions(requestedWidth, requestedHeight)
        let image = decodeSvgWithFallback(root, svgWidth, svgHeight)
        result =
          if image.isSome: image.get()
          # Bounded by the SVG's declared size (decodeImageWithDisplayBounds
          # parses it), never rasterized at whatever viewBox it asks for.
          else: decodeImageWithDisplayBounds(data)
    else:
      result = decodeImageWithDisplayBounds(data)
  elif spec.kind == JObject and spec.strAt("type") == "image":
    let props = spec{"props"}
    if props.kind == JObject:
      var imageSpec = props
      imageSpec.put("__frameosType", "image")
      result = imageFromSpec(runtime, owner, context, imageSpec)
  else:
    case spec.strAt("__frameosType")
    of "imageRef":
      result = runtime.images.getOrDefault(spec.intAt("id"), nil)
    of "image":
      if spec.hasKey("svg"):
        when defined(memProbe): memProbe("    svg decode src=" & $spec["svg"].getStr().len & "B BEFORE")
        # The spec's width/height are scene-requested: bounded like a decode.
        let requestedWidth = defaultImageWidth(owner, context, spec)
        let requestedHeight = defaultImageHeight(owner, context, spec)
        # The same `intoTarget` handshake as the plain-canvas branch below: an
        # SVG panel is the common shape for a JS render app, and rasterizing it
        # into the target the scene offered is what keeps a full-size second
        # image off the heap.
        # Rasterize into whatever target was offered, including the live canvas.
        #
        # On a target the chain owns (freshly transparent) this is bit-identical
        # to rendering standalone and drawing the result. On the live canvas it
        # is equal only in exact arithmetic: compositing each path onto existing
        # content rounds differently at every path than compositing onto
        # transparency does before one final blend. Source-over is associative,
        # 8-bit is not, and a six-colour dither turns a one-unit nudge near a
        # threshold into a flipped cell.
        #
        # Measured on a 7.3" PhotoPainter, that difference is 2.8% of pixels, of
        # which 5,417 flip one way and 5,415 flip back — the grain rearranges and
        # the mean colour over the changed area is identical. Weighed against
        # 1.48MB of PSRAM and 5.2s per render on a frame with ~6.6MB free, the
        # call was to take the memory (docs/value-pipeline.md).
        # `.str`, not getStr: the markup is not copied on its way to the parser.
        let svgNode = spec["svg"]
        let root = if svgNode.kind == JString: svgRoot(svgNode.str) else: nil
        result = svgIntoOfferedTarget(owner, context, root, nil, requestedWidth, requestedHeight)
        if not result.isNil:
          when defined(memProbe): memProbe("    svg decode AFTER (into target)")
        else:
          let (svgWidth, svgHeight) = boundedRequestedDimensions(requestedWidth, requestedHeight)
          let image = decodeSvgWithFallback(root, svgWidth, svgHeight)
          when defined(memProbe): memProbe("    svg decode AFTER")
          if image.isSome:
            result = image.get()
          else:
            let reason = svgDecodeError(spec["svg"].getStr(), svgWidth, svgHeight)
            frameos_apps.logError(owner, "JS app returned an SVG that failed to render: " &
              (if reason.len > 0: reason else: "unknown error") & " — check for unescaped & < > \" in text, unsupported tags (defs, use, image, filter, mask, clipPath, style, radialGradient) and gradients without gradientUnits=\"userSpaceOnUse\"")
      elif spec.hasKey("dataUrl"):
        result = decodeDataUrl(spec["dataUrl"].getStr())
      elif spec.hasKey("base64"):
        var decoded = spec["base64"].getStr().decode()
        # decodeImageWithDisplayBounds bounds an SVG by its declared size too.
        result = decodeImageWithDisplayBounds(decoded)
      else:
        let (width, height) = boundedRequestedDimensions(
          defaultImageWidth(owner, context, spec), defaultImageHeight(owner, context, spec))
        # The consumer's half of `intoTarget`, for a JS app that asked for a plain
        # canvas: when the scene offered this node a target of exactly the size
        # we were about to allocate, draw into that instead. The JS drawing calls
        # composite onto it exactly as they would onto a fresh canvas that was
        # afterwards drawn over the same pixels — which is why this is sound, and
        # why it is limited to this branch. An SVG, a data URL or an
        # explicitly-sized image is a different picture, and leaves the target
        # unclaimed for the interpreter to discard.
        let hasFill = spec.hasKey("color")
        var fillColor: Color
        if hasFill:
          fillColor = colorWithOpacity(spec)
        # A fill is a SET, not a composite: on the live render canvas it is only
        # what a canvas of its own would have given when the color is opaque
        # — a semi-transparent fill would replace the scene's pixels where the
        # materialized path composites over them.
        let fillSafe = not hasFill or fillColor.a >= 1.0
        let (offeredWidth, offeredHeight) = owner.offeredDecodeTargetSize(context)
        if fillSafe and offeredWidth == width and offeredHeight == height:
          result = owner.takeDecodeTarget(context).image
        if result.isNil:
          result = newImage(width, height)
        if hasFill:
          result.fill(fillColor)
    else:
      discard

proc callJsxHandler(runtime: JsAppRuntime, owner: AppRoot, handler: int, name: string,
    event: JsonNode, hit: UiHit) =
  ## Runs an onClick (onLongPress, ...) of the UI's last render in its app,
  ## with the bridge set up as for get(). An interpreter released since then
  ## took its handlers with it: nothing runs, and the render that follows
  ## draws the UI afresh.
  if not runtime.ready:
    return
  let
    ctx = runtime.js.context
    configJson = if owner of DynamicJsApp: DynamicJsApp(owner).configJson else: newJObject()
  runtime.midCall:
    # The handler straight from the app's list, its event built here: no
    # JSON text to parse, no JavaScript in between, and `e.target` (a copy
    # of the event, as React's) only where the docs promise one: a field's
    # edit and a box's scroll. The way through the prelude's __frameosHandle
    # (the payload as JSON text, parsed, spread twice) was 1.5 to 2 ms of a
    # tap on the SenseCAP Indicator, for a handler that ran in 0.1.
    # In a tree the node names its element, whose handler is the function it
    # has now (jsx_native.nim frameos_tree_handler).
    let entry = runtime.appEntry()
    let handlers = if jsIsObject(entry): JS_GetPropertyStr(ctx, entry, "tree") else: jsUndefined(ctx)
    let fn = treeHandler(ctx, handlers, handler)
    JS_FreeValue(ctx, handlers)
    JS_FreeValue(ctx, entry)
    if JS_IsFunction(ctx, fn) == 0:
      JS_FreeValue(ctx, fn)
      return
    proc eventObject(): JSValue =
      result = if not event.isNil and event.kind == JObject: jsonToJS(ctx, event) else: JS_NewObject(ctx)
      discard JS_SetPropertyStr(ctx, result, "type", nimStringToJS(ctx, name))
      const names = ["localX", "localY", "width", "height"]
      for i in 0 .. 3:
        discard JS_SetPropertyStr(ctx, result, names[i].cstring, nimFloatToJS(ctx, hit[i]))
    var e = eventObject()
    if name in ["change", "input", "keyDown", "scroll"]:
      discard JS_SetPropertyStr(ctx, e, "target", eventObject())
    var returned: JSValue
    let marks = signalMarks()
    let sets = stateSets
    # A handler may want memory (a link's page fetched): a box at rest lets
    # its rings go before any handler but its own scroll's, as before a get()
    # anything else asked for. A tap on a list made one at its press: the
    # Browser's next page did not fit beside it on an 800x480 board.
    if name != "scroll" and not owner.scene.isNil:
      let at = uiTarget(owner.scene.id.string, owner.nodeId.int, create = false)
      if at.isNil or not at.inMotion:
        forgetScrollLayersOf(owner.scene.id.string & ":" & $owner.nodeId.int)
    withAppEnv(ctx, runtime, owner, configJson,
        ExecutionContext(scene: owner.scene, event: name, payload: event, loopKey: ".", nextSleep: -1)):
      handlerRunning = true
      returned = JS_Call(ctx, fn, jsUndefined(ctx), 1, addr e)
      handlerRunning = false
    JS_FreeValue(ctx, e)
    JS_FreeValue(ctx, fn)
    if not owner.scene.isNil:
      let target = uiTarget(owner.scene.id.string, owner.nodeId.int, create = false)
      if not target.isNil:
        let refused = JS_IsException(returned) == 0 and jsIsBool(returned) and
          not toNimBool(ctx, returned)
        # Signals set: the components that read them may do (partialRender).
        # Nothing set: what changed is anyone's guess, get() runs, and so it
        # does for the scene's state set, which get() reads, with signals or
        # without (a window let go: its drag's signal and its place in the
        # state). A scroll handler that returns false and set none changed
        # nothing get() reads: the box scrolls on the tree it has (a list
        # whose rows built still cover what shows, docs/jsx-ui.md "Scrolling
        # and clipping").
        if JS_IsException(returned) == 0 and signalMarks() != marks and stateSets == sets:
          target.partial = true
        elif not (refused and name == "scroll"):
          target.full = true
          if name != "scroll":
            target.otherAsked = true
        # A pointer handler that returns false asks for no render: what it
        # changed shows with the next one (docs/jsx-ui.md "Events").
        target.declined = refused and (name.startsWith("pointer") or
          name == "scroll" and signalMarks() == marks)
    if JS_IsException(returned) != 0:
      frameos_apps.logError(owner, "JS app handler failed: " &
        runtime.appText(jsExceptionDetails(ctx).message))
    JS_FreeValue(ctx, returned)

proc keepUiRegions(runtime: JsAppRuntime, owner: AppRoot, sceneId: string,
    regions: var seq[UiRegion], x, y: int, scale: float32) =
  ## What the pointer can do to the UI just drawn with its corner at x, y,
  ## `scale` canvas pixels to each of its own.
  let target = uiTarget(sceneId, owner.nodeId.int)
  target.owner = cast[pointer](owner)
  target.regions = move(regions)
  target.offsetX = x.float32
  target.offsetY = y.float32
  target.scale = scale
  when defined(frameosWasm):
    if not owner.scene.isNil:
      target.sceneX = owner.scene.canvasX.float32
      target.sceneY = owner.scene.canvasY.float32
  # Into the app that drew these regions, every render: the scene can be
  # loaded again since the last one (a switch away and back), with a new app.
  target.call = proc(handler: int, name: string, event: JsonNode, hit: UiHit) {.closure, raises: [].} =
    try:
      runtime.callJsxHandler(owner, handler, name, event, hit)
    except Exception:
      discard # a handler's failure is logged; one in the logging has nowhere to go

var embeddedSceneRenderer*: proc(owner: FrameScene, nodeId: NodeId, index: int, sceneId, props: string,
    x, y: float32, visible: array[4, float32], width, height: int, asHole: bool, context: ExecutionContext): Image {.nimcall.}
  ## Set by the interpreter: a `<Scene>`'s or `<yield />`'s picture, or with
  ## `asHole` the scene itself drawn into the canvas (non-nil when it was).
  ## (`x`, `y`) is where it lands in the owner's canvas and `visible` the part
  ## of that which shows (left, top, right, bottom), for the pointer.

var embeddedYieldReady*: proc(owner: FrameScene): bool {.nimcall.}
  ## Set by the interpreter: whether `owner` is a layout with a scene to wrap.

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

when defined(frameosEmbedded):
  {.push fieldChecks: off.} # a display list's items read by their kind (ui/display_list.nim)

proc fillSceneImages(owner: AppRoot, context: ExecutionContext, list: DisplayList, scale: float32,
    holes: var UiHoles) =
  ## The layout left each `<Scene>` a picture to fill (it could not know the
  ## size before): the scenes run here, each at the size it got, a hole
  ## straight into the canvas. In paint order, a box that scrolls included
  ## (ui/display_list.nim `slots`); only for a UI whose JSX held a scene.
  var index = 0
  for (item, x, y, clip) in list.slots:
    if item.scene.len == 0:
      continue
    # A hole, a layout seen on its own, a scene that is gone: nothing to show,
    # not a picture stretched across the bounds of every window around it.
    var image: Image
    if not embeddedSceneRenderer.isNil:
      let
        w = item.w
        h = item.h
        at = holes.indexAt(x, y)
      if at >= 0:
        template hole: untyped = holes.items[at]
        let box = [hole.left.float32, hole.top.float32, hole.right.float32, hole.bottom.float32]
        # Nothing to put there: the chrome paints where it would have been.
        hole.clean = not embeddedSceneRenderer(owner.scene, owner.nodeId, index, item.scene, item.sceneProps,
          box[0], box[1], box, int(hole.right - hole.left), int(hole.bottom - hole.top), true, context).isNil
      else:
        image = embeddedSceneRenderer(owner.scene, owner.nodeId, index, item.scene, item.sceneProps,
          x * scale, y * scale,
          [max(x, clip[0]) * scale, max(y, clip[1]) * scale, min(x + w, clip[2]) * scale, min(y + h, clip[3]) * scale],
          round(w * scale).int, round(h * scale).int, false, context)
    inc index
    # What it draws changed: its version moves on, which a kept frame compares.
    item.setPicture(image)

when defined(frameosEmbedded):
  {.pop.}

proc placed(v, scale: float32, limit: int): int =
  clamp(round(v * scale).int, 0, limit)

proc holesOf(owner: AppRoot, context: ExecutionContext, target: UiTarget,
    requestedWidth, requestedHeight: int, regionScale: float32): UiHoles =
  ## Where this UI's embedded scenes can be holes in the canvas the scene
  ## offered: its whole render this one node, drawn at the canvas's own size.
  if owner.scene.isNil or not context.wholeFrame or not context.hasImage or context.image.isNil or
      context.decodeTargetImage != context.image or
      requestedWidth != context.image.width or requestedHeight != context.image.height:
    return
  result = seekHoles(target.memo, target.input, not embeddedYieldReady.isNil and embeddedYieldReady(owner.scene))
  for i in 0 ..< result.count:
    template h: untyped = result.items[i]
    h.left = placed(h.x, regionScale, requestedWidth).int32
    h.top = placed(h.y, regionScale, requestedHeight).int32
    h.right = placed(h.x + h.w, regionScale, requestedWidth).int32
    h.bottom = placed(h.y + h.h, regionScale, requestedHeight).int32
    if h.right <= h.left or h.bottom <= h.top:
      h.clean = false
    # Past the canvas's edge, any of the four (a window dragged half off a
    # desktop): clamped, the scene would be squeezed into what shows. A
    # picture is cut instead.
    if h.x < 0 or h.y < 0 or round((h.x + h.w) * regionScale).int > requestedWidth or
        round((h.y + h.h) * regionScale).int > requestedHeight:
      h.clean = false

proc noteHoles(scene: FrameScene, holes: UiHoles) =
  ## Holes that moved, came or went leave nothing the canvas can be trusted
  ## with: the chrome has painted where they were.
  var key = 0
  for i in 0 ..< holes.count:
    template h: untyped = holes.items[i]
    if h.clean:
      key = key !& h.left.int !& h.top.int !& h.right.int !& h.bottom.int
  scene.holesMoved = key != scene.holesKey
  if scene.holesMoved:
    scene.holesKey = key
    # The chrome's own records stay: its next render repaints where the holes
    # were (svg_frames.nim renderListAround).
    forgetPanelRegions(keepChrome = true)

var renderDropAsked*: proc(): bool {.nimcall, gcsafe, raises: [].}
  ## The host's, while it renders into its panel's own buffer: a press, a
  ## release or a key is waiting (an ESP32's touch and button queues). A UI's
  ## render that is about to draw then draws nothing (`renderDropped`): the
  ## host shows nothing new and its next pass answers the press, with what
  ## this one laid out kept (docs/jsx-ui.md "A render dropped for a tap").
var
  renderDropped* {.threadvar.}: bool ## this render was dropped (takeRenderDropped)
  lastRenderDropped {.threadvar.}: bool ## ... and the one before: never two in a row

proc takeRenderDropped*(): bool =
  ## Whether the render that just ran was dropped for a press, once.
  result = renderDropped
  renderDropped = false

proc setRefs(runtime: JsAppRuntime, ctx: ptr JSContext, tree: JSValueConst, target: UiTarget) =
  ## The boxes the layout gave the elements with a `ref` (jsx.nim refAttr),
  ## set on their refs before the effects run, as React sets `ref.current`
  ## at its commit: `{x, y, width, height}` in the UI's pixels, where its
  ## scrolling boxes show the element. A function ref is called with it.
  for (id, box) in refBoxes(target.memo):
    let r = treeHandler(ctx, tree, id)
    if jsIsObject(r):
      var o = JS_NewObject(ctx)
      const names = ["x", "y", "width", "height"]
      for i in 0 .. 3:
        discard JS_SetPropertyStr(ctx, o, names[i].cstring, nimFloatToJS(ctx, box[i]))
      if JS_IsFunction(ctx, r) != 0:
        let returned = JS_Call(ctx, r, jsUndefined(ctx), 1, addr o)
        if JS_IsException(returned) != 0:
          JS_FreeValue(ctx, JS_GetException(ctx))
        JS_FreeValue(ctx, returned)
        JS_FreeValue(ctx, o)
      else:
        discard JS_SetPropertyStr(ctx, r, "current", o)
    JS_FreeValue(ctx, r)

proc imageFromJsx(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, root: SvgNode): Image =
  ## A JSX tree an app returned: an `<svg>` drawn as it is, anything else a
  ## UI laid out at the size of the image asked for (ui/layout.nim) and drawn
  ## as the SVG that makes. The same road as `frameos.svg` from there: into
  ## the target the scene offered when there is one, repainting only what
  ## changed on an LCD, else rasterized on its own.
  ##
  ## A UI's handlers, hover: and active: classes leave regions behind for the
  ## pointer (ui/events.nim), placed where the UI lands in the canvas: the
  ## offered cell's corner, or the canvas's when the UI is the canvas's size.
  ##
  ## At render scale 2 (render_scale.nim) a UI is laid out at half the size
  ## and the `<svg width height>` that makes is drawn at the full size: pixie
  ## stretches the root to the target as vectors. An app's own `<svg>` was
  ## made for the size the app was told, so it is stretched the same way.
  let
    requestedWidth = defaultImageWidth(owner, context, nil)
    requestedHeight = defaultImageHeight(owner, context, nil)
    scale = runtime.jsxScale(owner)
    layoutWidth = scaledLength(requestedWidth, scale)
    layoutHeight = scaledLength(requestedHeight, scale)
    # What the pointer is divided by: the layout's rounded size, exactly. In
    # float32, as UiTarget keeps it (a double is a library call on an ESP32-S3).
    regionScale = requestedWidth.float32 / max(layoutWidth, 1).float32
    rowScale = requestedHeight.float32 / max(layoutHeight, 1).float32
    sceneId = if owner.scene.isNil: "" else: owner.scene.id.string
  var
    svg = root # an app's own <svg>, drawn as it is
    list: DisplayList # a UI, as its layout's display list
    regions: seq[UiRegion]
    layers: seq[UiLayer]
    keptTree: SvgNode
  # The canvas the UI is drawn into, whose format a scroll layer takes.
  let layerCanvas =
    if not context.decodeTargetImage.isNil: context.decodeTargetImage
    elif context.hasImage: context.image
    else: nil
  # Put in `lastJsx` only as this returns. The callers hand over `lastJsx`
  # itself as `root`, which ORC borrows: replaced there mid-way, `root` was
  # its last owner's and was freed, and every later `root.tag` read freed
  # memory (a SenseCAP Indicator's Guru Meditation in Tap counter on a
  # desktop, the hardware bench, 2026-11-19).
  defer:
    if not keptTree.isNil:
      runtime.lastJsx = keptTree
  let target = uiTarget(sceneId, owner.nodeId.int, create = root.tag != "svg")
  if root.tag != "svg":
    # Where a change costs a refresh no press shows, a drag counts whole and
    # pictures come in the render (ui/events.nim); on paper the keyboard and
    # a select take its look (ui/keyboard.nim). The frame's panel, as
    # `app.frame.fast` and `paper` say it.
    let device = if owner.frameConfig.isNil: "" else: owner.frameConfig.device
    target.input.slow = not panelIsFast(device)
    target.input.paper = panelIsPaper(device)
    # A UI that is a round panel's whole canvas keeps its keyboard on the glass,
    # and one on glass with rounded corners its keys and scroll bars clear of
    # them, in a room of the canvas that reaches one of them too (a layout's
    # hole: frameos_apps.canvasCorners, as `context.cornerRadius` says them).
    let whole = not owner.frameConfig.isNil and
      requestedWidth == frameos_apps.renderWidth(owner.frameConfig) and
      requestedHeight == frameos_apps.renderHeight(owner.frameConfig)
    target.input.round = whole and panelIsRound(device)
    let corners =
      if owner.frameConfig.isNil: 0'f32
      elif context.hasImage and not context.image.isNil:
        cornerRadiusAt(frameos_apps.canvasCorners(owner.frameConfig, context.image), scale).float32
      elif whole: cornerRadiusAt(glassCorners(device, requestedWidth, requestedHeight), scale).float32
      else: 0'f32
    # A box that scrolls keeps its content's pixels as a layer once it moves
    # (a finger on it, a glide) where a scroll shows at once (a fast panel)
    # and the canvas takes a copy of them (utils/svg_frames.nim
    # drawScrollLayer), within the copy budget, until a whole get() at rest:
    # memory is the scene's for what it does next. A box never moved has none.
    # A finger on one that has not moved it yet: its ring made now and drawn
    # between frames (svg_frames.nim scrollLayersIdle), so the first move
    # copies rows rather than drawing them all.
    let layersOffered = scrollLayersOn and (target.moving or target.pressingScroller or
      hasScrollLayers(sceneId & ":" & $owner.nodeId.int)) and
      not target.input.slow and not layerCanvas.isNil and layerCanvas.format in {pfRgbx, pfRgb565}
    var laidOut = root
    try:
      # Inside a layout a field's keyboard is the frame's (KeyboardDock): its
      # corner here is where the last render put this UI in the scene's canvas.
      motionNow = motionClock()
      for pass in 0 .. 2:
        offerLayers(layersOffered, rowScale)
        regions.setLen(0)
        list = layoutUiDocked(laidOut, layoutWidth, layoutHeight, target.input, regions, target.memo, sceneId,
          regionScale, target.offsetX, target.offsetY, corners)
        layers = takeLayers()
        offerLayers(false)
        if target.focusNew(regions) and frameKeyboard.front != sceneId and frameKeyboard.around != sceneId:
          # A field that came up with the keyboard: laid out again with it. In a
          # layout the keyboard is the frame's, and so is the pass that
          # follows (interpreter.runEvent).
          continue
        if not runtime.jsxMemo.refs:
          break
        # A tree with refs: its refs get the boxes just laid out, then its
        # effects run (jsx.nim treeAfterLayout); what they set is laid out
        # again before anything is drawn, as React renders again before the
        # paint after a layout effect.
        let
          ctx = runtime.js.context
          entry = runtime.appEntry()
          tree = treeValue(ctx, entry)
        JS_FreeValue(ctx, entry)
        var state = 0
        var fresh = laidOut
        withAppEnv(ctx, runtime, owner, runtime.liveConfig, context):
          runtime.setRefs(ctx, tree, target)
          state = treeAfterLayout(ctx, tree, addr runtime.images, addr runtime.jsxMemo, fresh)
        JS_FreeValue(ctx, tree)
        if state < 0:
          JS_FreeValue(ctx, JS_GetException(ctx))
          frameos_apps.logError(owner, "JS app: an effect failed after the layout")
          break
        if state == 2:
          # An effect set get()'s own state: the next render runs it.
          runtime.motionDue = true
          break
        if state != 3:
          break
        laidOut = fresh
        keptTree = fresh
      if layoutMotionLive() and not target.input.slow:
        # A transition under way, an animation: the next frame is due, drawn
        # from this tree (gets), on a fast panel only (a slow one drew the end).
        runtime.motionDue = true
        target.motion = true
      when defined(frameosWasm):
        if textsSeenOn:
          target.texts = takeTextsSeen()
    except CatchableError as error:
      frameos_apps.logError(owner, "JS app returned a UI that failed to lay out: " & error.msg)
      return nil
    # A tree that says what the last one said was laid out as the last one
    # (ui/layout.nim build): that one is the tree to keep for the pointer's
    # render, and this equal copy goes.
    let kept = target.memo.source
    if laidOut != root:
      # Its effects changed it after the layout: the tree laid out is the one.
      keptTree = if kept.isNil: laidOut else: kept
    elif not kept.isNil and kept != root and runtime.lastJsx == root:
      keptTree = kept
  # `<img src="https://…">`: each picture at the size it got, here or on its
  # way (a slow panel fetches it now: one refresh with every picture).
  if runtime.jsxMemo.sawUrl and not list.isNil:
    runtime.fillUrlImages(owner, context, list, regionScale, target.input.slow)
  # Its videos: the frame due now, at the size each `<img>` got (js_video.nim).
  when defined(frameosWasm):
    if runtime.videos.len > 0 and not list.isNil:
      runtime.fillVideos(owner, context, list, regionScale)
  elif not defined(frameosEmbedded):
    if runtime.videos.len > 0 and not list.isNil:
      runtime.fillVideos(owner, context, list, regionScale,
        runtime.videoSpots(owner, context, target, requestedWidth, requestedHeight, regionScale))
  # The scenes it embeds, each drawn now that its size is known. The offered
  # target comes after: its corner moves the slots only when it is a cell.
  let firstSlot = if owner.scene.isNil: 0 else: owner.scene.slots.len
  var holes: UiHoles
  var aroundHolesOf: Image
  if runtime.jsxMemo.sawScene and not list.isNil:
    holes = holesOf(owner, context, target, requestedWidth, requestedHeight, regionScale)
    for i in 0 ..< holes.count:
      if holes.items[i].clean:
        # Before the first scene runs: the target can be taken once.
        aroundHolesOf = owner.takeDecodeTarget(context, deferBackground = true).image
        break
    if aroundHolesOf.isNil:
      holes = UiHoles()
    if not owner.scene.isNil:
      noteHoles(owner.scene, holes)
    fillSceneImages(owner, context, list, regionScale, holes)
  if not target.isNil and not list.isNil:
    # Its boxes that scroll as layers, now that what they hold has its
    # pictures: each drawn where it changed, its picture in the frame.
    let layersOf = sceneId & ":" & $owner.nodeId.int
    let prebuild = not target.moving and target.pressingScroller and not hasScrollLayers(layersOf)
    beginScrollLayers(layersOf)
    for layer in layers:
      var wanted = 0
      probe(phLayer):
        wanted = drawScrollLayer(layersOf, layer.key, list, layer.group, layer.vx, layer.vy, layer.vw,
          layer.vh, layer.sy, layer.maxY, layer.backdrop, layerCanvas, layerBytesLeft(), prebuild, layer.cx,
          regionScale, rowScale)
      if wanted > 0 and not runtime.layerRefused:
        # No room for its ring: drawn as before, and said once.
        runtime.layerRefused = true
        frameos_apps.log(owner, "render:layer:refused " & $wanted & " bytes, room " & $layerBytesLeft() &
          ", largest block " & $availableRenderBytes())
      elif wanted == 0:
        runtime.layerRefused = false
    endScrollLayers(layersOf)
  var intoTarget: Image
  if aroundHolesOf.isNil and context.wholeFrame and not renderDropAsked.isNil and not lastRenderDropped and
      panelFrameActive() and renderDropAsked():
    # A press, a release or a key came while this ran: nothing is drawn, and
    # the host's next pass answers it. What it read and laid out stays, its
    # regions included, as a render that drew would leave them (the handlers
    # are this tree's): the panel and its kept frame are what change only
    # once a render draws. Never two in a row, so a stream of taps still
    # shows a picture.
    renderDropped = true
    lastRenderDropped = true
    rhythmPassDropped()
    dropPanelFrame()
    let (dropTarget, _) = owner.takeDecodeTarget(context, deferBackground = true)
    if not dropTarget.isNil:
      discard takeOwedBackground(context, dropTarget) # it holds the last frame, whole
    intoTarget = dropTarget
  elif not aroundHolesOf.isNil:
    lastRenderDropped = false
    # The chrome around the holes, the scenes straight into them: no picture of
    # them to make, none to composite, and what is not due stays.
    var boxes: seq[PixelBox]
    for i in 0 ..< holes.count:
      template h: untyped = holes.items[i]
      if h.clean:
        boxes.add((h.left.int, h.top.int, int(h.right - h.left), int(h.bottom - h.top)))
    var owed = takeOwedBackground(context, aroundHolesOf)
    probe(phDraw):
      if not renderListAround(list, aroundHolesOf, boxes, owed) and
          not (releaseRenderMemory() and renderListAround(list, aroundHolesOf, boxes, owed)):
        frameos_apps.logError(owner, "JS app: JSX failed to render around its scenes")
    intoTarget = aroundHolesOf
  else:
    # A UI's items come back from the layout where they did not change. The
    # draw too is given up for a press that comes while it runs, into a
    # buffer nobody sees yet: its record goes (renderKept keeps none of a
    # draw that failed), so the next render into it draws it whole.
    let droppable = not list.isNil and context.wholeFrame and not renderDropAsked.isNil and
      not lastRenderDropped and panelFrameActive()
    lastRenderDropped = false
    drawDropped = false
    if droppable:
      drawDropAsked = renderDropAsked
    try:
      probe(phDraw):
        intoTarget = svgIntoOfferedTarget(owner, context, svg, list, requestedWidth, requestedHeight)
    finally:
      drawDropAsked = nil
    if drawDropped:
      drawDropped = false
      renderDropped = true
      lastRenderDropped = true
      rhythmPassDropped()
  # One way out from here on: a `return` is every local above let go again,
  # and the `defer`'s body with them.
  if not intoTarget.isNil:
    if intoTarget.width == requestedWidth and intoTarget.height == requestedHeight:
      let
        localX = (intoTarget.origin mod max(intoTarget.stride, 1)) - (if owner.scene.isNil: 0 else: owner.scene.canvasX.int)
        localY = (intoTarget.origin div max(intoTarget.stride, 1)) - (if owner.scene.isNil: 0 else: owner.scene.canvasY.int)
      if not owner.scene.isNil:
        for i in firstSlot ..< owner.scene.slots.len:
          owner.scene.slots[i].x += localX.float32
          owner.scene.slots[i].y += localY.float32
          for edge in 0 .. 3:
            owner.scene.slots[i].visible[edge] += (if edge mod 2 == 0: localX.float32 else: localY.float32)
      if regions.len > 0 or not target.isNil:
        probe(phRegions):
          runtime.keepUiRegions(owner, sceneId, regions, localX, localY, regionScale)
    result = intoTarget
  else:
    let (svgWidth, svgHeight) = boundedRequestedDimensions(requestedWidth, requestedHeight)
    let image = if list.isNil: decodeSvgWithFallback(svg, svgWidth, svgHeight)
                else: decodeListWithFallback(list, svgWidth, svgHeight)
    if image.isSome:
      let (canvasWidth, canvasHeight) =
        if context.hasImage and not context.image.isNil: (context.image.width, context.image.height)
        else: (frameos_apps.renderWidth(owner.frameConfig), frameos_apps.renderHeight(owner.frameConfig))
      if svgWidth == canvasWidth and svgHeight == canvasHeight and (regions.len > 0 or not target.isNil):
        runtime.keepUiRegions(owner, sceneId, regions, 0, 0, regionScale)
      result = image.get()
    else:
      frameos_apps.logError(owner, "JS app returned JSX that failed to render: " &
        (if list.isNil: svgDecodeError(svg, svgWidth, svgHeight) else: "no room to draw its UI"))

{.pop.}

const NoPicture = "This app's get() returned no picture"

# What an app handed back, as `T`. A frame asks a scene's app for its picture
# and nothing else (`Image`: interpreter.runSceneApp, a render app's run, a
# picture of a graph's own app), and what is no picture raises there. A test
# of a data app asks for a `Value` of any kind (`get`, under -d:testing): the
# kinds are in no frame's build.
template gotPicture(T: typedesc, image: Image) =
  return (when T is Image: image else: VImage(image))

template gotOther(T: typedesc, value: untyped) =
  when T is Image: failValue(NoPicture)
  else: return value

proc gotten[T: Image | Value](runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, payload: JsonNode,
    expectedType: string): T =
  if payload.isNil or payload.kind == JNull:
    gotOther(T, if expectedType.len > 0: valueFromJsonByType(newJNull(), expectedType) else: VNone())

  if payload.kind == JObject:
    case payload.strAt("__frameosType")
    of "imageRef", "image":
      gotPicture(T, imageFromSpec(runtime, owner, context, payload))
    of "node":
      gotOther(T, VNode(NodeId(payload.intAt("nodeId"))))
    of "scene":
      gotOther(T, VScene(SceneId(payload.strAt("sceneId"))))
    of "color":
      gotOther(T, VColor(parseHtmlColor(payload.strAt("color", "#000000"))))
    else:
      discard
    if payload.strAt("type") == "image":
      gotPicture(T, imageFromSpec(runtime, owner, context, payload))

  if expectedType == "image":
    gotPicture(T, imageFromSpec(runtime, owner, context, payload))
  when T is Image:
    failValue(NoPicture)
  else:
    if expectedType.len > 0:
      return valueFromJsonByType(payload, expectedType)

    case payload.kind
    of JString:
      return VString(payload.getStr())
    of JBool:
      return VBool(payload.getBool())
    of JInt:
      return VInt(payload.getBiggestInt().int64)
    of JFloat:
      return VFloat(payload.getFloat())
    of JObject, JArray:
      return VJson(payload)
    else:
      return VNone()

proc svgImageSpecFromJs(ctx: ptr JSContext, payload: JSValueConst): JsonNode =
  ## A `frameos.svg(...)` spec read straight off the object: the markup is
  ## copied out as a string and only the small rest of the spec goes through
  ## JSON. Stringifying a 4 KB SVG and parsing it back cost a 480x480 frame
  ## 12 ms on an ESP32. nil when `payload` is not such a spec.
  if not jsIsObject(payload):
    return nil
  let kind = JS_GetPropertyStr(ctx, payload, "__frameosType")
  defer: JS_FreeValue(ctx, kind)
  if not jsIsString(kind) or toNimString(ctx, kind) != "image":
    return nil
  let svg = JS_GetPropertyStr(ctx, payload, "svg")
  defer: JS_FreeValue(ctx, svg)
  if not jsIsString(svg):
    return nil
  # Read off the object, the markup with it (one copy, runtime.jsPlainToJson):
  # stringifying a 4 KB SVG and parsing it back cost a 480x480 frame 12 ms
  # on an ESP32. A spec holding something stringify has a way of its own
  # with goes through it without the markup.
  result = jsPlainToJson(ctx, payload)
  if not result.isNil and result.kind == JObject:
    return
  let rest = callGlobalFunction(ctx, "__frameosSpecRest", [payload])
  defer: JS_FreeValue(ctx, rest)
  if JS_IsException(rest) != 0:
    JS_FreeValue(ctx, JS_GetException(ctx))
    result = nil # not `return nil`, which would keep what it holds for good
    return
  result = jsValueToJson(ctx, rest, AppStringify)
  if result.kind != JObject:
    result = nil
    return
  result.put("svg", toNimStringLen(ctx, svg))

proc readPalette(ctx: ptr JSContext, value: JSValueConst, palette: var PixelPalette): int =
  ## A palette of 0xRRGGBB numbers, an Array or a Uint32Array, into all 256
  ## entries: past its end, black. How many colors it had (256 at most: no
  ## cell can name another). Read off the object, no JSON: an app that cycles
  ## its colors hands a new palette over every frame.
  result = min(jsOptionInt(ctx, value, "length", 0), 256)
  for i in 0 ..< 256:
    var v: int32 = 0
    if i < result:
      let entry = JS_GetPropertyUint32(ctx, value, i.uint32)
      if jsIsNumber(entry):
        discard JS_ToInt32(ctx, addr v, entry)
      JS_FreeValue(ctx, entry)
    palette[i] = rgbx(uint8((v shr 16) and 255), uint8((v shr 8) and 255), uint8(v and 255), 255)

proc writeCells(image: Image, cells, known: Cells; width, height, ps: int; palette: PixelPalette;
    recolored: ptr Recolored; anyRecolored: bool) =
  ## Cells as `ps` squares of their palette's colors from the image's corner;
  ## with `known` (the cells the image holds) only those whose index or color
  ## changed. An RGB565 image (an LCD's) takes pixel_ops' -O2 loop with the
  ## palette packed once; anything else goes a pixel at a time through pixie's
  ## setPixel, so every format stores what it always does (sixteen greys
  ## dithered by place), which e-paper and a Pi never notice and the
  ## firmware's flash does.
  if image.format == pfRgb565:
    var colors: Palette565
    for i in 0 ..< 256:
      colors[i] = rgbxToRgb565(palette[i])
    blitCells16(cast[ptr UncheckedArray[uint16]](image.pixelAddr(image.dataIndex(0, 0))), image.stride, cells, known, width,
      height, ps, addr colors, recolored, anyRecolored)
    return
  for sy in 0 ..< height:
    let src = cast[Cells](addr cells[sy * width])
    let old = if known.isNil: nil else: cast[Cells](addr known[sy * width])
    if not old.isNil and not anyRecolored and equalMem(src, old, width):
      continue
    for sx in 0 ..< width:
      let index = src[sx]
      if old.isNil or index != old[sx] or recolored[index]:
        for y in sy * ps ..< sy * ps + ps:
          for x in sx * ps ..< sx * ps + ps:
            image.setPixel(image.dataIndex(x, y), palette[index])

const MaxPixelFrameBytes = 256 * 1024
  ## The largest frame of cells a panel buffer keeps a copy of: three buffers
  ## of a 480x480 panel at one pixel a cell are 691 KB of PSRAM already.

proc imageFromPixels(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext,
    payload: JSValueConst): tuple[isPixels: bool, image: Image] =
  ## `return frameos.pixels(cells, palette, {width, height, pixelSize})`, the
  ## 8-bit palette mode: a frame of cells, each one byte, an index into a
  ## palette of up to 256 0xRRGGBB colors, every cell a `pixelSize` square
  ## (`width` x `height` cells, the frame over `pixelSize` by default). It is
  ## written straight into the target the scene offered (the panel's own
  ## buffer on an LCD), with no canvas to copy from and no JSX to lay out, and
  ## an app never sees how the panel stores a pixel. A grid that covers the
  ## target waives the background it owes; one that stops short pays it. Each
  ## panel buffer remembers its cells and palette, so only the cells whose
  ## index or color changed cross the PSRAM bus: an app that animates by
  ## cycling its palette writes only the cells of the colors that moved. A
  ## grid larger than the frame is a picture of its own, for the next node to
  ## scale.
  let ctx = runtime.js.context
  let kind = JS_GetPropertyStr(ctx, payload, "__frameosType")
  defer: JS_FreeValue(ctx, kind)
  if not jsIsString(kind) or toNimString(ctx, kind) != "pixels":
    return (false, nil)
  result.isPixels = true
  let
    cellsValue = JS_GetPropertyStr(ctx, payload, "cells")
    paletteValue = JS_GetPropertyStr(ctx, payload, "palette")
    options = JS_GetPropertyStr(ctx, payload, "options")
  defer:
    JS_FreeValue(ctx, options)
    JS_FreeValue(ctx, paletteValue)
    JS_FreeValue(ctx, cellsValue)
  let
    frameWidth = defaultImageWidth(owner, context, nil)
    frameHeight = defaultImageHeight(owner, context, nil)
    # At a render scale above 1 (render_scale.nim) a .tsx app sized its grid
    # for the canvas it was told, the panel over the scale: a cell is the
    # scale's square of the panel, so the grid covers the panel as the rest of
    # the app's picture does. A whole scale (every automatic one) keeps each
    # cell whole; a fraction rounds up, and a grid past the panel is a picture
    # of its own. At 2 on the reTerminal E1003 the games drew in the top-left
    # quarter (the UX bench, 2026-11-27).
    scale = runtime.jsxScale(owner)
    asked = clamp(jsOptionInt(ctx, options, "pixelSize", 1), 1, 64)
    scaled = asked.float * max(scale, 1.0)
    ps = if scaled - float(int(scaled)) > 1e-6: int(scaled) + 1 else: int(scaled)
    width = jsOptionInt(ctx, options, "width", frameWidth div ps)
    height = jsOptionInt(ctx, options, "height", frameHeight div ps)
  var palette: PixelPalette
  # The palette and the options before the cells: reading them can run the
  # app's code (a getter, a proxy), which can detach or resize the cells'
  # buffer, and the cells are a pointer into it. Nothing below calls into
  # JavaScript.
  let
    colors = readPalette(ctx, paletteValue, palette)
    (cells, byteLen) = jsBytes(ctx, cellsValue)
  # One constant message: the numbers in one were a kilobyte of firmware.
  if cells.isNil or colors == 0 or width <= 0 or height <= 0 or
      width.int64 * height.int64 > byteLen.int64 or width * ps > 4096 or height * ps > 4096:
    frameos_apps.logError(owner, "frameos.pixels(cells, palette, options) needs a typed array of width x height cells and a palette")
    return
  let fits = width * ps <= frameWidth and height * ps <= frameHeight
  var target: Image = nil
  let (offeredWidth, offeredHeight) = owner.offeredDecodeTargetSize(context)
  if fits and offeredWidth == frameWidth and offeredHeight == frameHeight:
    target = owner.takeDecodeTarget(context, deferBackground = true).image
  if target.isNil:
    let
      like = pictureFormatLike(context)
      pictureWidth = if fits: frameWidth else: width * ps
      pictureHeight = if fits: frameHeight else: height * ps
    target = if like.isNil: newImage(pictureWidth, pictureHeight) else: newImageLike(like, pictureWidth, pictureHeight)
  result.image = target
  let owed = takeOwedBackground(context, target)
  var (panel, frame) = takePanelPixelFrame(target, context.wholeFrame)
  let count = width * height
  var
    known: Cells = nil
    recolored: Recolored
    anyRecolored = false
  # A grid that stops short of the target's edges leaves a margin the
  # background owed must fill. The buffer's record says what it holds there:
  # the same background, painted when its cells were, needs nothing. Only a
  # margin nobody knows is painted, and then the whole target, cells and all.
  # Most panels a cell size never divides (466 px, the round AMOLED: 58 cells
  # of 8 are 464), and painting it all every frame cost Sand 20 ms of 70.
  let short = width * ps != target.width or height * ps != target.height
  let margin = if owed.isSome and short: owed else: none(Color)
  if panel and frame.width == width and frame.height == height and frame.size == ps and frame.cells.len == count and
      (margin.isNone or frame.margin == margin):
    known = cast[Cells](addr frame.cells[0])
    for i in 0 ..< 256:
      if frame.palette[i] != palette[i]:
        recolored[i] = true
        anyRecolored = true
  elif margin.isSome:
    payBackground(target, margin.get())
  writeCells(target, cells, known, width, height, ps, palette, addr recolored, anyRecolored)
  if panel and count <= MaxPixelFrameBytes:
    if known.isNil:
      # A new record, never the old one cut to size: a seq keeps its capacity
      # when it shrinks.
      frame = PixelFrame(width: width, height: height, size: ps, cells: newSeqUninit[uint8](count))
    copyMem(addr frame.cells[0], cells, count)
    frame.palette = palette
    # The background the margin holds now (painted, or known to be there
    # already); none when no background was owed, which leaves it unknown.
    frame.margin = margin
    keepPanelPixelFrame(move frame)

type JsAppError* = object of CatchableError
  ## A JS app's get() threw. The message is the JS error's; the mapped stack
  ## is already logged.

proc raiseJsFailure(runtime: JsAppRuntime, owner: AppRoot, fnName: string,
    details = jsExceptionDetails(runtime.js.context)) =
  ## The exception pending in the app's context (or `details`, where the
  ## caller read it already), logged as its `fnName` failing and raised as a
  ## JsAppError.
  let message = runtime.appText(details.message)
  frameos_apps.logError(owner, &"JS app {fnName} failed: " & message)
  if details.stack.len > 0:
    frameos_apps.log(owner, objectOf({
      "event": "jsApp:error",
      "nodeId": owner.nodeId.int,
      "nodeName": owner.nodeName,
      "stack": runtime.appText(details.stack)
    }))
  raise newException(JsAppError, message)

proc readTree(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext,
    element: JSValueConst): int =
  ## `element` read into the tree the app keeps (what get() returned;
  ## undefined: only the components marked since), its effects run, and the
  ## nodes of what changed into `lastJsx`. 0 done, 1 get() is to run (its own
  ## state was set), 2 get() is to run again before anything is drawn (an
  ## effect set its state), -1 a component threw, its exception pending.
  let
    ctx = runtime.js.context
    entry = runtime.appEntry()
    tree = treeValue(ctx, entry)
  JS_FreeValue(ctx, entry)
  # The components run where they stand and their outputs read in one go
  # (jsx.nim treeRead): what get() and the reading take, one phase.
  var root: SvgNode
  withAppEnv(ctx, runtime, owner, configJson, context):
    probe(phGet):
      result = treeRead(ctx, tree, element, addr runtime.images, addr runtime.jsxMemo, root)
  if result in [0, 2]:
    runtime.lastJsx = root
  JS_FreeValue(ctx, tree)

proc overOwnCanvas(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext) =
  ## JSX from an app that painted the canvas of this render itself
  ## (frameos.canvas()): drawn over what it painted, whichever reader read
  ## it. The canvas is offered again as it stands, with no background owed,
  ## and as no frame that only this tree draws (svg_frames.nim would repaint
  ## its damage against the last tree, over pixels the app has since drawn).
  if not runtime.boxCanvas.isNil and not context.isNil and context.fitByApp and
      context.decodeTargetImage.isNil:
    context.decodeTargetImage = runtime.boxCanvas
    context.decodeTargetNodeId = owner.nodeId
    context.wholeFrame = false

proc invoke(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext, fnName: string,
    raiseOnError = false): JSValue

proc gotten[T: Image | Value](runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, payload: JSValueConst,
    expectedType: string, spent: ptr bool = nil): T =
  ## `spent`: the caller owns `payload` and lets it go here once it has been
  ## read, where that is before the work it asks for; set when it went.
  let ctx = runtime.js.context

  if jsIsUndefined(payload) or jsIsNull(payload):
    gotOther(T, if expectedType.len > 0: valueFromJsonByType(newJNull(), expectedType) else: VNone())

  if expectedType in ["image", ""] and jsIsObject(payload):
    # JSX (`<svg>`, `<div className="flex">`) read straight off the objects
    # the prelude's __frameosJsx made. `<image>` is the plain canvas spec it
    # has always been.
    let tag = jsxTag(ctx, payload)
    if tag != "image" and tag != "svg" and treeElement(ctx, payload):
      # A UI: what get() returned read into the tree the app keeps, each
      # component run where it stands (an app without the tree ran them where
      # they are written, and get() is its one component), and the nodes of
      # what changed are read again (jsx.nim treeRead). An `<svg>` is a
      # drawing, read and let go as ever.
      runtime.lastDrawing = nil
      var state = runtime.readTree(owner, runtime.liveConfig, context, payload)
      if not spent.isNil:
        JS_FreeValue(ctx, payload)
        spent[] = true
      # An effect set get()'s own state: get() again before anything is
      # drawn, as React renders again before a layout effect's paint.
      var again = 0
      while state == 2 and again < 3:
        inc again
        let next = runtime.invoke(owner, runtime.liveConfig, context, "get", raiseOnError = true)
        state = runtime.readTree(owner, runtime.liveConfig, context, next)
        JS_FreeValue(ctx, next)
      if state < 0:
        runtime.raiseJsFailure(owner, "get")
      runtime.overOwnCanvas(owner, context)
      gotPicture(T, runtime.imageFromJsx(owner, context, runtime.lastJsx))
    if tag.len > 0 and tag != "image":
      when defined(memProbe): memProbe("    jsx walk BEFORE")
      let before = runtime.lastDrawing
      probe(phWalk):
        # An <svg>: a drawing (jsx.nim jsxDrawing), its components' hooks
        # their first state, and no UI read before stays to be spliced into.
        # Read against the drawing before: what says the same is the node it
        # was, which its kept parse knows the elements of.
        runtime.lastJsx = jsxDrawing(ctx, payload, addr runtime.images, before)
        treeDrawn(addr runtime.jsxMemo)
        runtime.jsxMemo.handlers = 0
      when defined(memProbe): memProbe("    jsx walk AFTER")
      if not spent.isNil:
        # What get() returned goes before its tree is drawn: the tree is the
        # walker's own now, and the strings the objects held (a map's paths,
        # a third of a megabyte) are memory the drawing is short of on an
        # ESP32.
        JS_FreeValue(ctx, payload)
        spent[] = true
      runtime.overOwnCanvas(owner, context)
      # Taken by the render that draws it (svg_frames.renderSvgFrame), and
      # let go after it where none did.
      jsxDrawn = true
      jsxDrawingFrom = before
      let image = runtime.imageFromJsx(owner, context, runtime.lastJsx)
      jsxDrawn = false
      jsxDrawingFrom = nil
      runtime.lastDrawing = if drawingHeld(runtime.lastJsx): runtime.lastJsx else: nil
      when defined(memProbe): memProbe("    jsx image AFTER")
      gotPicture(T, image)
    let pixels = runtime.imageFromPixels(owner, context, payload)
    if pixels.isPixels:
      if pixels.image.isNil:
        gotOther(T, valueFromJsonByType(newJNull(), expectedType))
      gotPicture(T, pixels.image)

  if expectedType == "image" or jsIsObject(payload) or JS_IsArray(ctx, payload) != 0:
    let svgSpec = svgImageSpecFromJs(ctx, payload)
    if not svgSpec.isNil:
      return gotten[T](runtime, owner, context, svgSpec, expectedType)
    return gotten[T](runtime, owner, context, appValueToJson(ctx, payload), expectedType)

  when T is Image:
    failValue(NoPicture)
  else:
    if expectedType.len > 0:
      if expectedType in ["string", "text"]:
        return VString(toNimString(ctx, payload))
      return valueFromJsonByType(appValueToJson(ctx, payload), expectedType)

    if jsIsString(payload):
      return VString(toNimString(ctx, payload))
    if jsIsBool(payload):
      return VBool(toNimBool(ctx, payload))
    if jsIsNumber(payload):
      let f = toNimFloat(ctx, payload)
      if f >= low(int64).float64 and f <= high(int64).float64:
        let i = f.int64
        if i.float64 == f:
          return VInt(i)
      return VFloat(f)
    if jsIsBigInt(ctx, payload):
      try:
        return VInt(toNimInt64Ext(ctx, payload))
      except CatchableError:
        return VString(toNimString(ctx, payload))

    gotten[T](runtime, owner, context, appValueToJson(ctx, payload), expectedType)

proc invoke(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext, fnName: string,
    raiseOnError: bool): JSValue =
  ensureReady(runtime, owner.frameConfig, owner.scene)
  let ctx = runtime.js.context
  var args: array[17, JSValue]
  for value in args.mitems: value = jsUndefined(ctx)
  args[0] = JS_NewInt32(ctx, runtime.appKey.int32)
  args[1] = nimStringToJS(ctx, fnName)
  defer:
    for value in args: JS_FreeValue(ctx, value)

  runtime.liveConfig = configJson
  # Callers hold the runtime on jsRuntimeStack (midCall) for as long as they
  # hold the value this returns.
  when defined(memProbe): memProbe("    js invoke " & fnName & " BEFORE")
  var details: tuple[message: string, stack: string]
  # In an app that keeps a tree get() is its root component: its hooks and
  # signal reads are the root's.
  var
    tree = jsUndefined(ctx)
    above: pointer
  let asRoot = fnName == "get"
  if asRoot:
    let entry = runtime.appEntry()
    tree = treeValue(ctx, entry)
    JS_FreeValue(ctx, entry)
  defer:
    if asRoot:
      JS_FreeValue(ctx, tree)
  withAppEnv(ctx, runtime, owner, configJson, context):
    try:
      contextArgs(ctx, borrowed(currentEnv), args)
      probe(phGet):
        if asRoot:
          above = treeEnter(ctx, tree)
        try:
          result = callGlobalFunction(ctx, "__frameosInvoke", args)
        finally:
          if asRoot:
            treeLeave(above)
        if JS_IsException(result) != 0:
          # Read now: the checkpoint below runs under a deadline of its own,
          # and arming that forgets which clock stopped this call (a runaway
          # app said a bare "interrupted").
          details = jsExceptionDetails(ctx)
        # The microtask checkpoint at the end of a call, as a browser has at
        # the end of a task: the callbacks of promises the call settled run
        # now, while the bridge still knows whose call it is (a `fetch` that
        # blocked where nothing pumps, docs/async-js.md, settles at once).
        runtime.js.runPendingJobs()
    finally:
      runtime.closeLineStreams()
      when defined(memProbe): memProbe("    js invoke " & fnName & " AFTER")

  if JS_IsException(result) != 0:
    JS_FreeValue(ctx, result)
    try:
      runtime.raiseJsFailure(owner, fnName, details)
    except JsAppError:
      if raiseOnError:
        raise
    return jsNull(ctx)

proc callAppGlobalForText*(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode,
    context: ExecutionContext, fnName: string): string =
  ## Call a global JavaScript function (not a module export) in the app's
  ## context, the bridge set up as for `get`, and hand back what it returned
  ## as text. The test harness returns its report this way (app_tests.nim). A
  ## throw, or a module that does not load, is a JsAppError.
  try:
    ensureReady(runtime, owner.frameConfig, owner.scene)
  except CatchableError as error:
    raise newException(JsAppError, error.msg)
  let ctx = runtime.js.context
  runtime.midCall:
    var payload: JSValue
    withAppEnv(ctx, runtime, owner, configJson, context):
      payload = callGlobalFunction(ctx, fnName, [])
    defer: JS_FreeValue(ctx, payload)
    if JS_IsException(payload) != 0:
      let details = jsExceptionDetails(ctx)
      raise newException(JsAppError, runtime.appText(details.message))
    return toNimString(ctx, payload)

proc init*(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode) =
  if runtime.initialized:
    return
  let context = ExecutionContext(
    scene: owner.scene,
    event: "init",
    payload: %*{},
    hasImage: false,
    loopIndex: 0,
    loopKey: ".",
    nextSleep: -1
  )
  runtime.midCall:
    let payload = runtime.invoke(owner, configJson, context, "init")
    JS_FreeValue(runtime.js.context, payload)
  runtime.initialized = true

proc partialRender(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext): Image =
  ## Only the components a handler marked (their state, a signal they read)
  ## run again, where they stand: no get(), no walk of what did not change.
  ## nil when a whole get() is needed (get() is one of them).
  let ctx = runtime.js.context
  var state: int
  runtime.midCall:
    state = runtime.readTree(owner, configJson, context, jsUndefined(ctx))
    if state < 0:
      # What threw throws again in the whole get() this falls back to,
      # which fails the node with it.
      JS_FreeValue(ctx, JS_GetException(ctx))
  if state != 0:
    return nil
  runtime.imageFromJsx(owner, context, runtime.lastJsx)

when defined(testing):
  proc lastJsxForTests*(runtime: JsAppRuntime): SvgNode = runtime.lastJsx
    ## The node tree the last render read: the tests look at which nodes stayed.
  proc lastDrawingForTests*(runtime: JsAppRuntime): SvgNode = runtime.lastDrawing
    ## The drawing the next is read against (nil: none).

proc ownSleepLeft(runtime: JsAppRuntime): float =
  ## What is left of the sleep the last whole get() asked for, in seconds; -1
  ## when it asked for none.
  if runtime.ownSleep < 0:
    return -1
  max(runtime.ownSleep - millisSince(runtime.ownSleepAt).float / 1000, 0)

proc keepOwnSleep(runtime: JsAppRuntime, context: ExecutionContext): bool =
  ## A render that runs no get(): the sleep get() asked for goes on counting
  ## down (true), as if get() had asked again. False once it ran out: the
  ## render get() wanted then is due, so a whole get() it is.
  let left = runtime.ownSleepLeft()
  if left < 0:
    return true
  if left <= 0:
    return false
  context.nextSleep = left
  true

proc lastGetHolds(runtime: JsAppRuntime, scene: FrameScene): bool =
  ## Whether the tree of the last whole get() may be drawn again without one:
  ## within the sleep that get() asked for (keepOwnSleep counts it down), or,
  ## where it asked for none, within the scene's own interval. A desktop's
  ## get() asks to sleep to the next minute of its clock and the layout's
  ## interval is a second: a press on a window's title bar a second after
  ## that get() ran it again (150 to 230 ms on the Advance 7.0").
  runtime.ownSleepLeft() >= 0 or
    millisSince(runtime.lastJsxAt).float < ownRefreshInterval(scene) * 1000

proc gets[T: Image | Value](runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext): T =
  ## The app's `get()`, as a picture or as a `Value` (`gotten`).
  probe(phInit):
    runtime.init(owner, configJson)
  var scrollAsked = false ## the whole get() below was asked by a box's onScroll alone
  if not owner.scene.isNil:
    let target = uiTarget(owner.scene.id.string, owner.nodeId.int, create = false)
    # A handler ran since the last render and changed what get() reads: no
    # pointer's render after it may lay the old tree out again.
    let handled = not target.isNil and target.full
    let typing = not target.isNil and target.input.keyboard and target.input.focus > 0
    # And a layout whose own field has the keyboard, which docked takes its
    # rows off the layout's canvas (interpreter.placeKeys): laid out from the
    # tree of the whole panel, its last lines ran into one another.
    let keysMoved = typing != runtime.lastJsxTyping and (owner.scene.systemApp or
      (not frameKeyboard.desktop and frameKeyboard.around == owner.scene.id.string))
    runtime.lastJsxTyping = typing
    if not target.isNil and (target.partial or target.full):
      # Handlers ran since the last render: when every one set signals and
      # nothing else asks for a new tree (the same config, a render sooner
      # than the scene's own interval), the components that read them alone.
      scrollAsked = target.full and not target.otherAsked
      let partial = target.partial and not target.full
      target.partial = false
      target.full = false
      if partial and not keysMoved and not target.inputOnly and not runtime.lastJsx.isNil and
          runtime.lastJsxConfig == configJson and
          runtime.lastGetHolds(owner.scene) and runtime.keepOwnSleep(context):
        let image = runtime.partialRender(owner, configJson, context)
        if not image.isNil:
          runtime.lastJsxAt = getMonoTime()
          gotPicture(T, image)
    if not target.isNil and (target.inputOnly or target.motion):
      # A frame of motion under way is laid out from the last tree like the
      # pointer's render: no get(), the same rules.
      target.inputOnly = false
      target.motion = false
      # Only the pointer asked for this render: the last tree with the new
      # pointer, while nothing else can have changed what get() returns (the
      # same config, a render sooner than the scene's own interval).
      if not handled and not keysMoved and not runtime.lastJsx.isNil and runtime.lastJsxConfig == configJson and
          runtime.lastGetHolds(owner.scene) and runtime.keepOwnSleep(context):
        gotPicture(T, runtime.imageFromJsx(owner, context, runtime.lastJsx))
  try:
    runtime.midCall:
      # A throw fails the node, as a raising Nim app does: the interpreter then
      # defaults the consumer's arg or paints the error into its image, and the
      # node cache keeps nothing. It used to hand the consumer null instead,
      # which the cache then served until it expired.
      # The tree of the render before goes before the next is made: only the
      # pointer's render above reads it, and get() and its drawing want the
      # memory (a map's tree held a third of a megabyte while the next map
      # was fetched and parsed). So do its scroll layers, unless a box is
      # moving (a Browser's page opened by a tap ran out beside one).
      runtime.lastJsx = nil
      # The drawing before only while a kept frame holds it (the next is read
      # against it): never a tree kept for that alone.
      if not drawingHeld(runtime.lastDrawing):
        runtime.lastDrawing = nil
      if not owner.scene.isNil:
        # Kept through a get() only a box's own scroll asked for (a list
        # building the rows it scrolled to, as it came to rest), or while a
        # box moves: drawn again whole, the scene list's worst frame was 250 ms.
        let target = uiTarget(owner.scene.id.string, owner.nodeId.int, create = false)
        # A finger on the box that has not moved it yet (inside a tap's slop)
        # keeps the ring its press made.
        if target.isNil or not (target.moving or target.pressingScroller or scrollAsked):
          forgetScrollLayersOf(owner.scene.id.string & ":" & $owner.nodeId.int)
        if not target.isNil:
          target.otherAsked = false
      # What get() itself asks of the sleep, for the renders that run no get()
      # (keepOwnSleep); the render's own as before, the last word winning.
      let before = context.nextSleep
      context.nextSleep = -1
      defer:
        runtime.ownSleep = context.nextSleep
        runtime.ownSleepAt = getMonoTime()
        if context.nextSleep < 0:
          context.nextSleep = before
      let payload = runtime.invoke(owner, configJson, context, "get", raiseOnError = true)
      var spent = false
      defer:
        if not spent:
          JS_FreeValue(runtime.js.context, payload)
      result = gotten[T](runtime, owner, context, payload, runtime.outputType, addr spent)
      if not runtime.lastJsx.isNil:
        runtime.lastJsxConfig = copy(configJson)
        runtime.lastJsxAt = getMonoTime()
      return
  finally:
    runtime.clearTransientImages()

proc askMotionFrame(runtime: JsAppRuntime, context: ExecutionContext) =
  ## The render drew motion under way: its next frame is a frame away.
  if runtime.motionDue:
    motionFramesAsked = true
    if not context.isNil:
      context.nextSleep = if context.nextSleep < 0: MotionFrameSeconds else: min(context.nextSleep, MotionFrameSeconds)

proc picture*(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext): Image =
  ## The picture the app's `get()` returns: what a frame asks of a scene's
  ## app. One that returns anything else raises.
  runtime.motionDue = false
  result = gets[Image](runtime, owner, configJson, context)
  runtime.askMotionFrame(context)

proc onEvent*(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext): bool =
  ## The app's `onEvent` (true: it asks to be drawn again).
  runtime.init(owner, configJson)
  try:
    runtime.midCall:
      let payload = runtime.invoke(owner, configJson, context, "onEvent")
      defer: JS_FreeValue(runtime.js.context, payload)
      result = jsIsBool(payload) and toNimBool(runtime.js.context, payload)
  finally:
    runtime.clearTransientImages()

when defined(testing):
  # What a test asks of an app by itself. No frame does: a scene's own apps
  # are called by the graph interpreter, in JavaScript.
  proc get*(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext): Value =
    ## The app's `get()`, whatever kind of value it returns.
    runtime.motionDue = false
    result = gets[Value](runtime, owner, configJson, context)
    runtime.askMotionFrame(context)

  proc run*(runtime: JsAppRuntime, owner: AppRoot, configJson: JsonNode, context: ExecutionContext,
      isEvent = false): bool {.discardable.} =
    ## `run`, or with `isEvent` the app's `onEvent`.
    if isEvent:
      return runtime.onEvent(owner, configJson, context)
    runtime.init(owner, configJson)
    try:
      runtime.midCall:
        let payload = runtime.invoke(owner, configJson, context, "run")
        defer: JS_FreeValue(runtime.js.context, payload)
        if runtime.category == "render":
          let value = gotten[Value](runtime, owner, context, payload, "image")
          if value.kind == fkImage and not value.asImage().isNil:
            let drawn = value.asImage()
            context.image.draw(drawn)
            # A render app's image lands at the origin, its own size.
            applyAutoFitToDrawn(context.image, 0, 0, min(drawn.width, context.image.width),
              min(drawn.height, context.image.height), drawn)
    finally:
      runtime.clearTransientImages()

include frameos/js_runtime/js_graph

proc dynamicJsAppSubscribes*(app: AppRoot): bool =
  app.isDynamicJsApp() and not DynamicJsApp(app).events.isNil and DynamicJsApp(app).events.kind == JArray

proc dynamicJsAppHears*(app: AppRoot, event: string): bool =
  ## By name, or through "*" (the contract says which events that takes). An
  ## app's own render and init are its get() and init(), nothing it is told.
  if event == evRender or event == evInit:
    return false
  let everything = eventPolicy(event).heardByAll
  for item in DynamicJsApp(app).events.elems:
    if item.kind == JString and (item.str == event or (everything and item.str == "*")):
      return true

proc onEventDynamicJsApp*(app: AppRoot, context: ExecutionContext): bool =
  let dynamicApp = DynamicJsApp(app)
  dynamicApp.runtime.onEvent(dynamicApp, dynamicApp.configJson, context)

proc pictureOfDynamicJsApp*(app: AppRoot, context: ExecutionContext): Image =
  ## The picture of a scene's app (interpreter.runSceneApp).
  let dynamicApp = DynamicJsApp(app)
  probe(phApp):
    result = dynamicApp.runtime.picture(dynamicApp, dynamicApp.configJson, context)

when defined(testing):
  proc getDynamicJsApp*(app: AppRoot, context: ExecutionContext): Value =
    let dynamicApp = DynamicJsApp(app)
    probe(phApp):
      result = dynamicApp.runtime.get(dynamicApp, dynamicApp.configJson, context)

  proc getDynamicJsAppField*(app: AppRoot, field: string, fieldType: string): Value =
    let dynamicApp = DynamicJsApp(app)
    if dynamicApp.configJson.isNil or dynamicApp.configJson.kind != JObject:
      return valueFromJsonByType(newJNull(), fieldType)
    if not dynamicApp.configJson.hasKey(field):
      return valueFromJsonByType(newJNull(), fieldType)
    let context = ExecutionContext(
      scene: dynamicApp.scene,
      event: "field",
      payload: %*{},
      hasImage: false,
      loopIndex: 0,
      loopKey: ".",
      nextSleep: -1
    )
    gotten[Value](dynamicApp.runtime, dynamicApp, context, dynamicApp.configJson[field], fieldType)
